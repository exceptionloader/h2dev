import {
  CRASH_FORCE_MAX,
  CrimeKind,
  EventType,
  Faction,
  PlayerStatus,
  RoundPhase,
  SoundKind,
} from '@heatrush/protocol';
import {
  BODY,
  VEHICLES,
  collideVehicles,
  isVehicleModelId,
  speedOf,
  vehicleSpawn,
  wheelPosition,
  type VehicleCollision,
  type VehicleQueries,
  type VehicleState,
} from '@heatrush/sim';
import { NpcKind } from '../world/npcs';
import type { Player } from '../world/player';
import type { Vehicle } from '../world/vehicle';
import type { World } from '../world/world';
import type {
  CollisionsApi,
  DamageRule,
  DispatchApi,
  EngagementApi,
  HeatApi,
  InterestSystem,
  MovementApi,
  PedestriansApi,
  PtoolsApi,
  RoundApi,
  SoundSystem,
  SpikeObject,
  TrafficApi,
} from './api';
import type { LifecycleSystem } from './lifecycle';
import { GRID_CELL_SIZE } from './movement';
import { figureInVehicle, type MutablePoint, type VehiclesSystem } from './vehicles';

/** Ramm-Sperrfrist einer Figur (docs/design/M5.md 4.3). */
export interface RamState {
  /** Bis zu diesem Tick betäubt kein Fahrzeug die Figur erneut. */
  immuneUntil: number;
}

declare module '../world/player' {
  interface PlayerComponents {
    ram: RamState;
  }
}

/** Schaden eines Aufpralls (4.3): clamp((impulse / mass − 3) × 6, 0, 40). */
export const CRASH_DAMAGE = Object.freeze({ freeDeltaV: 3, perDeltaV: 6, max: 40 });
/**
 * Ab dieser Tempo-Änderung (m/s) gibt es ein Crash-Ereignis und ein Geräusch, ab den beiden
 * anderen die Stärken 2 und 3. Ein Anlehnen beim Rangieren bleibt still.
 */
const CRASH_EVENT_DV = 2;
const CRASH_FORCE_DV: readonly number[] = [5, 10];
/** Abstand, mit dem collisions eine Figur aus dem Fahrzeug schiebt. */
const PUSH_MARGIN = 0.05;
/** Unter diesem Tempo prüft niemand Nagelgurte (m/s). */
const SPIKE_MIN_SPEED = 0.5;
/** So hoch über dem Gurt darf die Unterkante eines Rads liegen, damit es ihn trifft (m). */
const SPIKE_HEIGHT = 0.5;
/** Protokoll-Einheiten pro Bogenmaß (65536 = 2π). */
const UNITS_PER_RADIAN = 32768 / Math.PI;

/** Stärke des Crash-Ereignisses (1 bis CRASH_FORCE_MAX) zu einer Tempo-Änderung, 0 = still. */
export function crashForce(dv: number): number {
  if (!(dv >= CRASH_EVENT_DV)) return 0;
  let force = 1;
  for (const threshold of CRASH_FORCE_DV) if (dv >= threshold) force++;
  return Math.min(CRASH_FORCE_MAX, force);
}

/** Schaden durch einen Stoß für ein Fahrzeug dieser Masse. */
export function crashDamage(impulse: number, mass: number): number {
  if (!(impulse > 0) || !(mass > 0)) return 0;
  const raw = (impulse / mass - CRASH_DAMAGE.freeDeltaV) * CRASH_DAMAGE.perDeltaV;
  return Math.max(0, Math.min(CRASH_DAMAGE.max, raw));
}

/**
 * System collisions (docs/design/M5.md 4.3). Läuft direkt nach vehicles und nur im Server (8.4):
 * Fahrzeug gegen Fahrzeug, gegen NPC-Fahrzeug, gegen Figur und Radpunkte gegen Nagelgurte. Kein
 * Client besitzt ein Fahrzeug: Stoß, Schaden, Betäubung und Heat entstehen nur hier. Besitzt nur
 * die Ramm-Sperrfristen.
 */
export class CollisionsSystem implements CollisionsApi {
  readonly name = 'collisions';

  private world!: World;
  private vehicles!: VehiclesSystem;
  private movement!: MovementApi;
  private interest!: InterestSystem;
  private life: LifecycleSystem | undefined;
  private engagement: EngagementApi | undefined;
  private heat: HeatApi | undefined;
  private dispatch: DispatchApi | undefined;
  private sound: SoundSystem | undefined;
  private ptools: PtoolsApi | undefined;
  private traffic: TrafficApi | undefined;
  private pedestrians: PedestriansApi | undefined;
  private round: RoundApi | undefined;
  /** Raster der Fahrzeuge (32 m) und der nicht simulierten NPC-Fahrzeuge, in jedem Tick neu. */
  private readonly grid = new Map<number, Vehicle[]>();
  private readonly npcGrid = new Map<number, number[]>();
  private readonly spareVehicles: Vehicle[][] = [];
  private readonly spareNpcs: number[][] = [];
  /**
   * Fahrzeuge dieses Ticks in der Reihenfolge von world.vehicles, dazu ihr Umkreis. Wie alle
   * Listen hier mit eigenem Zähler statt length = 0: Im Haufen (4.11) entstünde sonst jeden Tick
   * neuer Speicher, und eine Speicherbereinigung mitten in collisions sprengt das p99.
   */
  private readonly list: (Vehicle | null)[] = [];
  private listCount = 0;
  private radii = new Float64Array(64);
  /** Paare dieses Ticks: a, dann b oder ein NPC-Index (b null), Abstand im Quadrat. */
  private pairCount = 0;
  private readonly pairA: (Vehicle | null)[] = [];
  private readonly pairB: (Vehicle | null)[] = [];
  private pairNpc = new Int32Array(256);
  private pairDist = new Float64Array(256);
  /** Reihenfolge der Paare (nahe zuerst) und Puffer zum Sortieren. */
  private order = new Int32Array(256);
  private orderScratch = new Int32Array(256);
  private readonly local: MutablePoint = { x: 0, y: 0, z: 0 };
  /**
   * Crash dieses Ticks je Fahrzeug mit der stärksten Stufe: ein Ereignis und ein Geräusch pro
   * Fahrzeug und Tick. Im Haufen stößt ein Fahrzeug mit vielen anderen zugleich; je Paar ein
   * Ereignis wären bis zu 512 pro Tick an dieselben Zeugen, ohne neue Information.
   */
  private readonly crashes = new Map<Vehicle, number>();
  /** Optionen für collideVehicles, pro Paar neu beschrieben statt neu angelegt (256 Paare, 4.11). */
  private collide!: { fixedA: boolean; fixedB: boolean; world: VehicleQueries };
  private readonly suspects: Player[] = [];
  /** Figuren an einem Fahrzeug: movement.near gilt nur bis zum nächsten Aufruf. */
  private readonly nearby: Player[] = [];

  init(world: World): void {
    this.world = world;
    this.collide = { fixedA: false, fixedB: false, world: world.sim };
    this.vehicles = world.system<VehiclesSystem>('vehicles');
    this.movement = world.system<MovementApi>('movement');
    this.interest = world.system<InterestSystem>('interest');
    this.life = world.findSystem<LifecycleSystem>('lifecycle');
    this.engagement = world.findSystem<EngagementApi>('engagement');
    this.heat = world.findSystem<HeatApi>('heat');
    this.dispatch = world.findSystem<DispatchApi>('dispatch');
    this.sound = world.findSystem<SoundSystem>('sound');
    this.ptools = world.findSystem<PtoolsApi>('ptools');
    this.traffic = world.findSystem<TrafficApi>('traffic');
    this.pedestrians = world.findSystem<PedestriansApi>('pedestrians');
    this.round = world.findSystem<RoundApi>('round');
  }

  onJoin(player: Player, resumed: boolean): void {
    if (resumed) return;
    player.comp.ram = { immuneUntil: 0 };
  }

  isRamImmune(player: Player): boolean {
    const ram = player.comp.ram as RamState | undefined;
    return ram !== undefined && this.world.tick < ram.immuneUntil;
  }

  tick(tick: number): void {
    // Nach dem Ende der Runde steht alles: Es gibt nichts zu stoßen.
    const phase = this.round?.phase();
    if (phase === RoundPhase.Ended || phase === RoundPhase.Aborted) return;
    if (this.world.vehicles.size === 0) return;
    this.buildGrids();
    this.collectPairs();
    this.resolvePairs();
    this.flushCrashes();
    this.figures(tick);
    this.spikes();
    this.releaseGrids();
  }

  // -------------------------------------------------------------------------
  // Paare
  // -------------------------------------------------------------------------

  private buildGrids(): void {
    let count = 0;
    for (const vehicle of this.world.vehicles.values()) {
      if (count === this.radii.length) this.radii = grownFloat64(this.radii);
      this.list[count] = vehicle;
      this.radii[count] = radiusOf(vehicle.def.half.x, vehicle.def.half.z);
      count++;
      const key = cellKey(vehicle.state.x, vehicle.state.z);
      let cell = this.grid.get(key);
      if (!cell) {
        cell = this.spareVehicles.pop() ?? [];
        this.grid.set(key, cell);
      }
      cell.push(vehicle);
    }
    this.listCount = count;
    const npcs = this.world.npcs;
    if (npcs.count(NpcKind.Car) === 0) return;
    for (let index = 0; index < npcs.capacity; index++) {
      // Voll simulierte NPC-Fahrzeuge stehen schon in world.vehicles.
      if (npcs.kind[index] !== NpcKind.Car || npcs.vehicle[index] !== 0) continue;
      const key = cellKey(npcs.x[index]!, npcs.z[index]!);
      let cell = this.npcGrid.get(key);
      if (!cell) {
        cell = this.spareNpcs.pop() ?? [];
        this.npcGrid.set(key, cell);
      }
      cell.push(index);
    }
  }

  private releaseGrids(): void {
    // Keine Verweise auf abgeräumte Fahrzeuge über den Tick hinaus.
    for (let k = 0; k < this.listCount; k++) this.list[k] = null;
    this.listCount = 0;
    for (let k = 0; k < this.pairCount; k++) {
      this.pairA[k] = null;
      this.pairB[k] = null;
    }
    this.pairCount = 0;
    for (const cell of this.grid.values()) {
      cell.length = 0;
      this.spareVehicles.push(cell);
    }
    this.grid.clear();
    for (const cell of this.npcGrid.values()) {
      cell.length = 0;
      this.spareNpcs.push(cell);
    }
    this.npcGrid.clear();
  }

  /**
   * Paare mit überlappenden Umkreisen, mindestens ein waches Fahrzeug pro Paar. Zählschleifen statt
   * for-of und der Abstand von Hand: Iteratoren und Zahl-Rückgaben legen im heißen Pfad Speicher an.
   */
  private collectPairs(): void {
    this.pairCount = 0;
    const npcs = this.world.npcs;
    const list = this.list;
    const radii = this.radii;
    for (let k = 0; k < this.listCount; k++) {
      const a = list[k]!;
      const as = a.state;
      const ax = as.x;
      const ay = as.y;
      const az = as.z;
      const ra = radii[k]!;
      const cx = Math.floor(ax / GRID_CELL_SIZE);
      const cz = Math.floor(az / GRID_CELL_SIZE);
      for (let dx = -1; dx <= 1; dx++) {
        for (let dz = -1; dz <= 1; dz++) {
          const key = gridKey(cx + dx, cz + dz);
          const cell = this.grid.get(key);
          if (cell) {
            for (let m = 0; m < cell.length; m++) {
              const b = cell[m]!;
              // Jedes Paar einmal, und schlafende Fahrzeuge stoßen nicht miteinander.
              if (b.id <= a.id || (!a.awake && !b.awake)) continue;
              // Umkreise (und die Höhen grob) müssen sich überschneiden.
              const bs = b.state;
              const ddx = bs.x - ax;
              const ddz = bs.z - az;
              const distSq = ddx * ddx + ddz * ddz;
              const reach = ra + radiusOf(b.def.half.x, b.def.half.z);
              if (distSq > reach * reach) continue;
              if (Math.abs(bs.y - ay) > reach) continue;
              this.addPair(a, b, -1, distSq);
            }
          }
          if (!a.awake || a.origin === 'block') continue;
          const npcCell = this.npcGrid.get(key);
          if (!npcCell) continue;
          for (let m = 0; m < npcCell.length; m++) {
            const index = npcCell[m]!;
            const model = npcs.model[index];
            if (!isVehicleModelId(model)) continue;
            const def = VEHICLES[model];
            const dxn = npcs.x[index]! - ax;
            const dzn = npcs.z[index]! - az;
            const reach = ra + radiusOf(def.half.x, def.half.z);
            const distSq = dxn * dxn + dzn * dzn;
            if (distSq > reach * reach) continue;
            if (Math.abs(npcs.y[index]! - ay) > 2 * Math.max(a.def.half.y, def.half.y) + 1) {
              continue;
            }
            this.addPair(a, null, index, distSq);
          }
        }
      }
    }
  }

  private addPair(a: Vehicle, b: Vehicle | null, npc: number, distSq: number): void {
    const n = this.pairCount++;
    if (n === this.pairDist.length) {
      this.pairNpc = grownInt32(this.pairNpc);
      this.pairDist = grownFloat64(this.pairDist);
    }
    this.pairA[n] = a;
    this.pairB[n] = b;
    this.pairNpc[n] = npc;
    this.pairDist[n] = distSq;
  }

  /** Höchstens maxPairsPerTick Paare, nahe zuerst. Der Rest kommt im nächsten Tick wieder. */
  private resolvePairs(): void {
    const count = this.pairCount;
    if (count === 0) return;
    if (count > this.order.length) {
      this.order = new Int32Array(this.pairDist.length);
      this.orderScratch = new Int32Array(this.pairDist.length);
    }
    const order = this.order;
    for (let i = 0; i < count; i++) order[i] = i;
    const max = this.world.limits.collision.maxPairsPerTick;
    if (count > max) {
      this.sortByDistance(count);
      this.world.stats.add('collision_overflow_total', count - max);
    }
    const limit = Math.min(count, max);
    for (let k = 0; k < limit; k++) {
      const i = order[k]!;
      const a = this.pairA[i];
      const b = this.pairB[i];
      // Ein Stoß weiter oben kann ein Fahrzeug abgeräumt haben (Wasser, Hinauswurf).
      if (!a || this.world.vehicles.get(a.id) !== a) continue;
      if (b) {
        if (this.world.vehicles.get(b.id) !== b) continue;
        this.vehicleVsVehicle(a, b);
      } else {
        this.vehicleVsNpc(a, this.pairNpc[i]!);
      }
    }
  }

  /**
   * Sortiert order[0..count) nach Abstand, bei Gleichstand nach Index: dieselbe Reihenfolge wie
   * sort((i, j) => dist[i] - dist[j] || i - j), aber ohne neuen Speicher (Mergesort von unten über
   * zwei feste Puffer).
   */
  private sortByDistance(count: number): void {
    const dist = this.pairDist;
    let from = this.order;
    let to = this.orderScratch;
    for (let width = 1; width < count; width *= 2) {
      for (let low = 0; low < count; low += 2 * width) {
        const mid = Math.min(low + width, count);
        const high = Math.min(low + 2 * width, count);
        let i = low;
        let j = mid;
        let k = low;
        while (i < mid && j < high) {
          const left = from[i]!;
          const right = from[j]!;
          const diff = dist[right]! - dist[left]!;
          // right vor left wie beim Vergleich oben: kleinerer Abstand, sonst kleinerer Index.
          if (diff < 0 || (!(diff > 0) && right < left)) {
            to[k++] = right;
            j++;
          } else {
            to[k++] = left;
            i++;
          }
        }
        while (i < mid) to[k++] = from[i++]!;
        while (j < high) to[k++] = from[j++]!;
      }
      const swap = from;
      from = to;
      to = swap;
    }
    if (from !== this.order) for (let i = 0; i < count; i++) this.order[i] = from[i]!;
  }

  // -------------------------------------------------------------------------
  // Fahrzeug gegen Fahrzeug
  // -------------------------------------------------------------------------

  private vehicleVsVehicle(a: Vehicle, b: Vehicle): void {
    // Sperren und NPC-Fahrzeuge ohne Platz sind unbewegliche Hindernisse (Modell 7 immer).
    const fixedA = a.origin === 'block';
    const fixedB = b.origin === 'block';
    const options = this.collide;
    options.fixedA = fixedA;
    options.fixedB = fixedB;
    options.world = this.world.sim;
    const result = collideVehicles(a.state, a.def, b.state, b.def, options);
    if (!result) return;
    if (!fixedA && result.a !== a.state) this.vehicles.replaceState(a, result.a);
    if (!fixedB && result.b !== b.state) this.vehicles.replaceState(b, result.b);
    if (!(result.impulse > 0)) return;
    const share = this.world.limits.collision.ramShare;
    // Rammer ist, wer mindestens 60 % der Annäherung beiträgt. Liegen beide über 40 %, sind es
    // beide: Jeder nimmt dann seinen eigenen Schaden.
    const aRams = result.shareA > 1 - share;
    const bRams = result.shareA < share;
    this.crashSide(a, b, result, aRams, 1);
    this.crashSide(b, a, result, bRams, -1);
  }

  /**
   * Folgen eines Stoßes für victim (der andere ist other). sign: +1, wenn die Normale von victim
   * zu other zeigt.
   */
  private crashSide(
    victim: Vehicle,
    other: Vehicle,
    result: VehicleCollision,
    rams: boolean,
    sign: number,
  ): void {
    this.announceCrash(victim, result.impulse / victim.def.mass);
    if (!this.takesDamage(victim)) return;
    const damage = crashDamage(result.impulse, victim.def.mass);
    if (!(damage > 0)) return;
    const fromYaw = yawOf(sign * result.nx, sign * result.nz);
    if (rams) {
      // Der Rammer nimmt seinen Schaden immer (4.3).
      this.vehicles.applyDamage(victim, damage, 'crash', fromYaw);
      return;
    }
    const driver = this.driverOf(other);
    // Ohne Fahrer hat niemand gerammt: Ein ausrollendes leeres Auto ist keine Waffe.
    if (driver === undefined) return;
    const rule: DamageRule = this.engagement?.mayDamageVehicle(driver, victim, 'ram') ?? 'none';
    if (rule !== 'none') this.vehicles.applyDamage(victim, damage, 'crash', fromYaw);
    else if (driver.faction === Faction.Police && this.allInnocent(victim)) {
      this.world.stats.add('police_ram_innocent');
    }
    this.world.telemetry.emit({
      type: 'ram',
      tick: this.world.tick,
      uid: driver.uid,
      victim: this.firstOccupant(victim)?.uid ?? null,
      vehicle: other.id,
      impulse: Math.round(result.impulse),
      claim: rule,
    });
    if (driver.faction === Faction.Crew && this.hasPolice(victim)) this.assault(driver, other);
  }

  /** Ein Fahrzeug gegen ein nicht simuliertes NPC-Fahrzeug: Das steht fest wie eine Wand. */
  private vehicleVsNpc(a: Vehicle, index: number): void {
    const npcs = this.world.npcs;
    const model = npcs.model[index];
    if (!isVehicleModelId(model)) return;
    const def = VEHICLES[model];
    const yaw = Math.round(npcs.yaw[index]! * UNITS_PER_RADIAN) & 0xffff;
    const other: VehicleState = vehicleSpawn(
      { x: npcs.x[index]!, y: npcs.y[index]!, z: npcs.z[index]! },
      yaw,
    );
    const options = this.collide;
    options.fixedA = false;
    options.fixedB = true;
    options.world = this.world.sim;
    const result = collideVehicles(a.state, a.def, other, def, options);
    if (!result) return;
    if (result.a !== a.state) this.vehicles.replaceState(a, result.a);
    if (!(result.impulse > 0)) return;
    this.announceCrash(a, result.impulse / a.def.mass);
    const damage = crashDamage(result.impulse, a.def.mass);
    if (damage > 0 && this.takesDamage(a)) {
      this.vehicles.applyDamage(a, damage, 'crash', yawOf(result.nx, result.nz));
    }
    // Der Verkehr entscheidet, ob der NPC gestört wird (Schattenregel 4.4).
    this.traffic?.onHit(index, a, result.impulse);
  }

  /** Sperren, NPC-Fahrzeuge und Wracks nehmen keinen Schaden. */
  private takesDamage(vehicle: Vehicle): boolean {
    if (vehicle.origin === 'block' || vehicle.origin === 'npc') return false;
    return vehicle.def.cls !== 'barrier' && vehicle.health > 0;
  }

  /**
   * Ereignis Crash und Geräusch eines Aufpralls, einmal pro beteiligtem Fahrzeug und Tick (die
   * stärkste Stufe, flushCrashes). Ein Anlehnen beim Rangieren bleibt still. Empfänger sind nur die Zeugen dieses Fahrzeugs (Protokoll,
   * Ereignis 14): Der andere Beteiligte steht nicht darin, sonst verriete der Stoß ein Fahrzeug,
   * das der Betrachter nicht übertragen bekommt. net übersetzt vehicle in das Handle des
   * Empfängers, die Shard-ID verlässt den Server nie.
   */
  private announceCrash(vehicle: Vehicle, dv: number): void {
    const force = crashForce(dv);
    if (force === 0) return;
    if (force > (this.crashes.get(vehicle) ?? 0)) this.crashes.set(vehicle, force);
  }

  /** Nach allen Paaren: je Fahrzeug ein Crash mit der stärksten Stufe, in fester Reihenfolge. */
  private flushCrashes(): void {
    if (this.crashes.size === 0) return;
    for (const [vehicle, force] of this.crashes) {
      // Ein Stoß weiter hinten kann das Fahrzeug abgeräumt haben: Dann sieht es niemand mehr.
      if (this.world.vehicles.get(vehicle.id) !== vehicle) continue;
      this.world.emit({
        event: { type: EventType.Crash, vehicle: vehicle.id, force },
        to: { kind: 'witnesses', of: [{ kind: 'vehicle', id: vehicle.id }] },
      });
      this.sound?.vehicleNoise(vehicle, SoundKind.Crash);
    }
    this.crashes.clear();
  }

  // -------------------------------------------------------------------------
  // Fahrzeug gegen Figur
  // -------------------------------------------------------------------------

  /**
   * Eine Figur hält nie ein Fahrzeug auf (4.3): Liegt ihr Körper im Fahrzeug-Quader, schiebt
   * movement.push sie seitlich hinaus. Kann sie nicht weichen (Wand), verliert das Fahrzeug sein
   * Tempo in ihre Richtung. Rammen betäubt nur nach den Einsatzregeln, höchstens einmal in 240
   * Ticks, und macht nie Schaden an Figuren.
   */
  private figures(tick: number): void {
    const limits = this.world.limits.collision;
    for (const vehicle of this.world.vehicles.values()) {
      const state = vehicle.state;
      const reach = radiusOf(vehicle.def.half.x, vehicle.def.half.z) + BODY.halfWidth;
      const list = this.movement.near(state.x, state.z, reach);
      if (list.length === 0) continue;
      // movement.near gilt nur bis zum nächsten Aufruf, push ruft es heute nicht: trotzdem
      // kopieren (ohne neues Array), damit eine spätere Änderung dort hier nichts verschiebt.
      const figures = this.nearby;
      figures.length = 0;
      for (const figure of list) figures.push(figure);
      for (const figure of figures) {
        if (figure.detached || figure.mount !== null) continue;
        const status = this.life?.statusOf(figure);
        if (status === PlayerStatus.Surrendered || status === PlayerStatus.Cuffed) continue;
        const local = figureInVehicle(state, vehicle.def, figure.state, BODY.halfWidth, this.local);
        if (local === null) continue;
        const localX = local.x;
        this.ram(vehicle, figure, tick, limits.stunSpeed);
        this.pushAside(vehicle, figure, localX);
      }
      figures.length = 0;
    }
  }

  private ram(vehicle: Vehicle, figure: Player, tick: number, stunSpeed: number): void {
    const state = vehicle.state;
    const relX = state.vx - figure.state.vx;
    const relZ = state.vz - figure.state.vz;
    if (!(Math.hypot(relX, relZ) > stunSpeed)) return;
    const driver = this.driverOf(vehicle);
    if (driver === undefined || driver === figure || this.isRamImmune(figure)) return;
    const rule = this.engagement?.mayDamage(driver, figure, 0) ?? 'none';
    if (rule === 'none') return;
    const limits = this.world.limits.collision;
    if (!this.life?.stun(figure, limits.stunTicks)) return;
    figure.comp.ram.immuneUntil = tick + limits.ramImmuneTicks;
    // Wer rammt, bleibt für das Opfer sichtbar (Prompt 8.4 Regel 1).
    this.interest.auditDamage(driver, figure);
    this.interest.force(figure, driver, limits.forceTicks);
    this.world.telemetry.emit({
      type: 'ram',
      tick,
      uid: driver.uid,
      victim: figure.uid,
      vehicle: vehicle.id,
      impulse: Math.round(Math.hypot(relX, relZ) * vehicle.def.mass),
      claim: rule,
    });
    if (driver.faction === Faction.Crew && figure.faction === Faction.Police) {
      this.assault(driver, vehicle);
    }
  }

  private pushAside(vehicle: Vehicle, figure: Player, localX: number): void {
    const state = vehicle.state;
    const need = vehicle.def.half.x + BODY.halfWidth + PUSH_MARGIN - Math.abs(localX);
    if (!(need > 0)) return;
    // Rechte Seite des Fahrzeugs (lokal +X) in der Welt, waagerecht.
    let rx = 1 - 2 * (state.qy * state.qy + state.qz * state.qz);
    let rz = 2 * (state.qx * state.qz - state.qw * state.qy);
    const length = Math.hypot(rx, rz);
    if (!(length > 0)) return;
    const side = localX >= 0 ? 1 : -1;
    rx = (rx / length) * side;
    rz = (rz / length) * side;
    const moved = this.movement.push(figure, rx * need, rz * need);
    if (moved >= need - PUSH_MARGIN) return;
    // Die Figur steht an der Wand: Das Fahrzeug verliert sein Tempo in ihre Richtung (r zeigt
    // von der Fahrzeugmitte zur Figur). Fährt es schon von ihr weg, bleibt alles, wie es ist.
    const into = state.vx * rx + state.vz * rz;
    if (!(into > 0)) return;
    this.vehicles.replaceState(vehicle, {
      ...state,
      vx: Math.fround(state.vx - rx * into),
      vz: Math.fround(state.vz - rz * into),
    });
  }

  // -------------------------------------------------------------------------
  // Nagelgurte
  // -------------------------------------------------------------------------

  /** Radpunkte gegen scharfe Gurte. ptools entscheidet, ob der Gurt auf das Fahrzeug wirkt. */
  private spikes(): void {
    const ptools = this.ptools;
    if (!ptools) return;
    const strips = ptools.strips();
    if (strips.length === 0) return;
    const limits = this.world.limits.ptools;
    const half = limits.stripLength / 2;
    for (const vehicle of this.world.vehicles.values()) {
      if (!vehicle.awake || vehicle.tires === 15) continue;
      if (speedOf(vehicle.state) < SPIKE_MIN_SPEED) continue;
      const reach = half + radiusOf(vehicle.def.half.x, vehicle.def.half.z);
      for (const strip of strips) {
        if (!strip.armed) continue;
        const dx = vehicle.state.x - strip.position.x;
        const dz = vehicle.state.z - strip.position.z;
        if (dx * dx + dz * dz > reach * reach) continue;
        this.wheelsOver(vehicle, strip, half, limits.stripWidth / 2);
      }
    }
  }

  private wheelsOver(vehicle: Vehicle, strip: SpikeObject, half: number, halfWidth: number): void {
    const def = vehicle.def;
    let decided: boolean | null = null;
    const sin = Math.sin(strip.yaw);
    const cos = Math.cos(strip.yaw);
    for (let wheel = 0; wheel < 4; wheel++) {
      if ((vehicle.tires & (1 << wheel)) !== 0) continue;
      const at = wheelPosition(vehicle.state, def, wheel);
      const rx = at.x - strip.position.x;
      const rz = at.z - strip.position.z;
      // Längs des Gurts (yaw zeigt quer zur Spur) und quer dazu.
      const along = rx * sin + rz * cos;
      const across = rx * cos - rz * sin;
      if (Math.abs(along) > half || Math.abs(across) > halfWidth + def.wheelRadius) continue;
      if (Math.abs(at.y - def.wheelRadius - strip.position.y) > SPIKE_HEIGHT) continue;
      decided ??= this.ptools!.affects(strip, vehicle);
      if (!decided) return;
      this.vehicles.burstTire(vehicle, wheel);
    }
  }

  // -------------------------------------------------------------------------

  /** Fahrer am Steuer (Alive, verbunden), sonst undefined. */
  private driverOf(vehicle: Vehicle): Player | undefined {
    return this.vehicles.driverOf(vehicle);
  }

  private firstOccupant(vehicle: Vehicle): Player | undefined {
    for (const id of vehicle.seats) {
      if (id === 0) continue;
      const player = this.world.players.get(id);
      if (player) return player;
    }
    return undefined;
  }

  private hasPolice(vehicle: Vehicle): boolean {
    for (const id of vehicle.seats) {
      if (id !== 0 && this.world.players.get(id)?.faction === Faction.Police) return true;
    }
    return false;
  }

  /** Haben alle Insassen Heat 0 (und gibt es welche)? */
  private allInnocent(vehicle: Vehicle): boolean {
    let any = false;
    for (const id of vehicle.seats) {
      if (id === 0) continue;
      const occupant = this.world.players.get(id);
      if (!occupant) continue;
      any = true;
      if ((this.heat?.heatOf(occupant) ?? 0) > 0) return false;
    }
    return any;
  }

  /**
   * Ein Räuber rammt die Polizei (Fahrzeug oder zu Fuß): Heat mindestens 1 (Kapitel 6) und eine
   * Meldung. Gemeldet wird die Rasterzelle, nie die genaue Lage.
   */
  private assault(driver: Player, vehicle: Vehicle): void {
    this.heat?.raise(driver, 'ram');
    const cx = (Math.floor(vehicle.state.x / GRID_CELL_SIZE) + 0.5) * GRID_CELL_SIZE;
    const cz = (Math.floor(vehicle.state.z / GRID_CELL_SIZE) + 0.5) * GRID_CELL_SIZE;
    const suspects = this.suspects;
    suspects.length = 0;
    suspects.push(driver);
    this.dispatch?.report(
      CrimeKind.AssaultOnPolice,
      { x: cx, y: vehicle.state.y, z: cz },
      suspects,
    );
    suspects.length = 0;
    this.pedestrians?.witnessAct(driver, 'ram', vehicle.state);
  }
}

function radiusOf(hx: number, hz: number): number {
  return Math.sqrt(hx * hx + hz * hz);
}

function grownFloat64(values: Float64Array<ArrayBuffer>): Float64Array<ArrayBuffer> {
  const grown = new Float64Array(values.length * 2);
  grown.set(values);
  return grown;
}

function grownInt32(values: Int32Array<ArrayBuffer>): Int32Array<ArrayBuffer> {
  const grown = new Int32Array(values.length * 2);
  grown.set(values);
  return grown;
}

/** Zellen je Achse in jede Richtung (32 m × 16384 = gut 500 km): Schlüssel bleiben unter 2^30. */
const GRID_OFFSET = 0x4000;

/**
 * Schlüssel einer Zelle als kleine Ganzzahl (31 Bit): Größere Schlüssel wären Zahl-Objekte, und
 * jede Abfrage im Raster legte eines an. Zellen weit draußen fallen auf den Rand, das kostet dort
 * nur mehr Kandidaten, nie ein verlorenes Paar.
 */
function gridKey(cx: number, cz: number): number {
  const x = cx < -GRID_OFFSET ? -GRID_OFFSET : cx >= GRID_OFFSET ? GRID_OFFSET - 1 : cx;
  const z = cz < -GRID_OFFSET ? -GRID_OFFSET : cz >= GRID_OFFSET ? GRID_OFFSET - 1 : cz;
  return (x + GRID_OFFSET) * 2 * GRID_OFFSET + (z + GRID_OFFSET);
}

function cellKey(x: number, z: number): number {
  return gridKey(Math.floor(x / GRID_CELL_SIZE), Math.floor(z / GRID_CELL_SIZE));
}

/** Richtung (dx, dz) als Yaw in Protokoll-Einheiten. */
function yawOf(dx: number, dz: number): number {
  return Math.round(Math.atan2(dx, dz) * UNITS_PER_RADIAN) & 0xffff;
}
