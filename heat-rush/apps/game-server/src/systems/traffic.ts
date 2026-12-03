import { speedOf, type VehicleModelId, type VehicleState } from '@heatrush/sim';
import { isPortSolanoContent, type PortSolanoServerDef } from '../content/portsolano.server';
import { TrafficPlan, mix32 } from '../content/plan';
import type { NpcShadowKindRow, NpcShadowRow } from '../telemetry';
import { NPC_SHADOW_PAIRS } from '../visibility/types';
import { NPC_CAPACITY, NPC_REGIONS, NpcFlag, NpcKind, NpcState } from '../world/npcs';
import type { Vehicle } from '../world/vehicle';
import type { World } from '../world/world';
import type { EnvSystem, InterestSystem, PlanPose, TrafficApi, VehiclesApi } from './api';
import type { System } from './system';
import type { VehiclesSystem } from './vehicles';

const TAU = 2 * Math.PI;
/**
 * Höhe, auf die die echte Lage eines NPCs gelegt wird, der die Welt verlassen hat (gestohlenes
 * Parkauto, siehe release). Kein Betrachter hat dorthin Sichtlinie: Wer die Plan-Lage sieht,
 * bekommt Removed, wer sie nicht sieht, behält den Schatten (Schattenregel 4.4).
 */
export const NPC_GONE_Y = -10_000;
/** Vorausschau beim Bremsen: mindestens so weit, sonst Tempo × diese Zeit (Sekunden). */
const BRAKE_MIN_LOOKAHEAD = 8;
const BRAKE_LOOKAHEAD_SECONDS = 1.2;
/** Halbe Spurbreite für "steht in der Spur" (Meter). */
const LANE_HALF_WIDTH = 2.2;
/** Unter diesem Tempo (m/s) zählt ein voll simuliertes NPC-Fahrzeug als ruhig. */
const CALM_SPEED = 0.5;
/** Spalten der Schatten-Telemetrie je Art (drainShadowStats), Zeile 0 Fahrzeuge, 1 Passanten. */
const SHADOW_COUNT = 0;
const SHADOW_ENDED = 1;
const SHADOW_TICKS_SUM = 2;
const SHADOW_TICKS_MAX = 3;
const SHADOW_REJECTED = 4;
const SHADOW_COLUMNS = 5;

/** Protokoll-Einheiten (65536 = 360°) aus rad, 0 = +z wie im Fahrplan. */
export function yawUnitsOf(rad: number): number {
  const turns = rad / TAU;
  return Math.round((turns - Math.floor(turns)) * 65_536) & 0xffff;
}

/** Fahrtrichtung (rad, 0 = +z, π/2 = +x) aus der Lage eines Fahrzeugs. */
export function headingOf(state: VehicleState): number {
  const { qx, qy, qz, qw } = state;
  return Math.atan2(2 * (qw * qy + qx * qz), 1 - 2 * (qx * qx + qy * qy));
}

/**
 * System traffic (docs/design/M5.md 4.4): NPC-Verkehr nach Fahrplan und Schattenregel. Besitzt
 * die NPC-Fahrzeuge im NpcStore (kind Car) und die 48 Schatten-Plätze, die pedestrians mitbenutzt.
 *
 * - Fahrplan: reine Funktion aus Tick und einem Startwert, den init aus world.random zieht (der
 *   Shard lebt eine Runde). Kein Spieler ändert ihn.
 * - Aktivierung alle updateEveryTicks Ticks: Ein Plan-Fahrzeug wird instanziiert, wenn seine
 *   Plan-Lage in einer 64-m-Zelle höchstens 200 m von einer Figur liegt und das Kontingent der
 *   Zelle frei ist. Die Reihenfolge kommt aus einem Hash des Startwerts, also nur aus dem Plan.
 *   Erst bei 120 fahrenden endet die Auswahl (gemeinsamer Schnitt über alle Zellen).
 * - Störung (immer mit einem Spieler als Ursache) nur mit freiem Schatten-Platz: Bremsen vor
 *   einem Fahrzeug in der Spur und Rückkehr mit 130 %, oder volle Simulation nach einem Treffer.
 */
export class TrafficSystem implements TrafficApi {
  readonly name = 'traffic';

  private world!: World;
  private content: PortSolanoServerDef | undefined;
  private plan: TrafficPlan | undefined;
  private seed = 0;
  /** spawn mit Lack und NPC-Index steht in VehiclesSystem, noch nicht in VehiclesApi (api.ts). */
  private vehicles: (VehiclesApi & Pick<VehiclesSystem, 'spawn'>) | undefined;
  private interest: InterestSystem | undefined;
  private env: EnvSystem | undefined;
  /** NPC-Index je Plan-Fahrzeug und je Parkplatz, -1: nicht instanziiert. */
  private planNpc = new Int32Array(0);
  private spotNpc = new Int32Array(0);
  /** Parkplatz in dieser Runde geleert (gestohlen): Er wird nie wieder belegt. */
  private spotGone = new Uint8Array(0);
  /** Plan-Fahrzeuge und Parkplätze nach Vorrang (Hash des Startwerts), fest für die Runde. */
  private order = new Int32Array(0);
  private spotOrder = new Int32Array(0);
  /** Pro NPC: Rückstand auf den Plan in Ticks (Bremsen), Ruhe-Ticks, Beginn der Störung. */
  private readonly lag = new Float64Array(NPC_CAPACITY);
  private readonly calm = new Int32Array(NPC_CAPACITY);
  private readonly blocked = new Uint8Array(NPC_CAPACITY);
  /** Pro NPC: hat die Welt verlassen (gestohlen), wartet nur noch auf das Ende des Schattens. */
  private readonly gone = new Uint8Array(NPC_CAPACITY);
  /** Inhaber je Schatten-Platz (NPC-Index), -1: frei. */
  private readonly shadowOwner = new Int16Array(NPC_SHADOW_PAIRS).fill(-1);
  private shadowCount = 0;
  /**
   * Telemetrie npc_shadow (4.11): Beginn und Art je Schatten-Platz, dazu Zähler je Art seit dem
   * letzten Abholen. Am Platz statt am NPC, weil displaceNpc den NPC-Index wechselt. Nur
   * hochzählen, nichts anlegen: Das läuft im Tick.
   */
  private readonly shadowSince = new Int32Array(NPC_SHADOW_PAIRS);
  private readonly shadowPedestrian = new Uint8Array(NPC_SHADOW_PAIRS);
  private readonly shadowStats = new Float64Array(2 * SHADOW_COLUMNS);
  private readonly activeCells = new Set<number>();
  private readonly cellCount = new Map<number, number>();
  private readonly pose: PlanPose = { x: 0, y: 0, z: 0, yaw: 0, speed: 0 };
  private readonly ref = { kind: 'npc' as const, id: 0 };
  private driving = 0;
  private parked = 0;
  private wantedBuffer = new Uint8Array(0);
  private wantedSpotBuffer = new Uint8Array(0);
  private cellsBuffer = new Float64Array(0);
  private readonly cellUsed = new Map<number, number>();

  init(world: World): void {
    this.world = world;
    this.vehicles = world.findSystem<VehiclesApi & Pick<VehiclesSystem, 'spawn'>>('vehicles');
    this.interest = world.findSystem<InterestSystem>('interest');
    this.env = world.findSystem<EnvSystem>('env');
    const content = world.content;
    if (!isPortSolanoContent(content)) return;
    const limits = world.limits.traffic;
    this.content = content;
    // Der geheime Startwert der Runde: nur hier gezogen, nie gesendet.
    this.seed = world.random.int(0x7fff_ffff);
    // Jedes Plan-Fahrzeug und jeder Parkplatz hat einen festen Platz im NpcStore (npcs.ts): Mehr
    // Einträge, als der Bereich fasst, nimmt der Plan nicht auf.
    const spots = Math.min(content.parking.length, limits.parkingSpots, NPC_REGIONS.parked.size);
    const planned = Math.min(limits.planVehicles, NPC_REGIONS.driving.size);
    this.plan = new TrafficPlan(content.laneGraph, this.seed, planned, spots);
    this.planNpc = new Int32Array(planned).fill(-1);
    this.spotNpc = new Int32Array(spots).fill(-1);
    this.spotGone = new Uint8Array(spots);
    this.order = byPriority(planned, this.seed ^ 0x7a11);
    this.spotOrder = byPriority(spots, this.seed ^ 0x9a3b);
  }

  tick(tick: number): void {
    if (!this.plan) return;
    const npcs = this.world.npcs;
    // Gestörte NPC-Fahrzeuge in jedem Tick (höchstens 48), alle anderen im Takt der Auswahl.
    for (let pair = 0; pair < NPC_SHADOW_PAIRS; pair++) {
      const npc = this.shadowOwner[pair]!;
      if (npc < 0 || npcs.kind[npc] !== NpcKind.Car) continue;
      this.advanceDisturbed(npc, tick);
    }
    const every = Math.max(1, this.world.limits.traffic.updateEveryTicks);
    if (tick % every === 0) this.sweep(tick);
  }

  // -------------------------------------------------------------------------
  // TrafficApi
  // -------------------------------------------------------------------------

  planAt(npc: number, tick: number, out: PlanPose): boolean {
    if (!this.isCar(npc) || !this.plan || !Number.isFinite(tick)) return false;
    const index = this.world.npcs.plan[npc]!;
    if (this.world.npcs.flags[npc]! & NpcFlag.Parked) {
      const spot = this.content?.parking[index];
      if (!spot) return false;
      out.x = spot.position[0];
      out.y = spot.position[1];
      out.z = spot.position[2];
      out.yaw = spot.yaw;
      out.speed = 0;
      return true;
    }
    return this.plan.poseAt(index, tick, out);
  }

  isDisturbed(npc: number): boolean {
    return this.isCar(npc) && this.world.npcs.state[npc] !== NpcState.Plan;
  }

  onHit(npc: number, vehicle: Vehicle, impulse: number): void {
    if (!this.isCar(npc) || !this.vehicles || !(impulse > 0)) return;
    const npcs = this.world.npcs;
    // Schon voll simuliert, gestohlen oder geparkt: Ein geparktes Fahrzeug bleibt stehen (es
    // kostet keine Simulation, 4.4), ein gestohlenes ist kein NPC mehr.
    if (npcs.flags[npc]! & (NpcFlag.Simulated | NpcFlag.Parked) || this.gone[npc]) return;
    if (vehicle.npc === npc) return;
    const limits = this.world.limits;
    let simulated = 0;
    for (const other of this.world.vehicles.values()) if (other.origin === 'npc') simulated++;
    if (simulated >= Math.min(limits.traffic.maxSimulated, limits.vehicle.maxSimulatedNpc)) {
      this.world.stats.add('npc_sim_full');
      return;
    }
    if (npcs.shadowPair[npc]! < 0 && !this.takeShadow(npc)) return;
    const model = npcs.model[npc]! as VehicleModelId;
    const real = this.vehicles.spawn(
      model,
      { x: npcs.x[npc]!, y: npcs.y[npc]!, z: npcs.z[npc]! },
      yawUnitsOf(npcs.yaw[npc]!),
      'npc',
      { paint: npcs.paint[npc]!, npc },
    );
    if (!real) {
      this.world.stats.add('npc_sim_full');
      if (npcs.state[npc] === NpcState.Plan) this.freeShadow(npc);
      return;
    }
    npcs.vehicle[npc] = real.id;
    npcs.flags[npc]! |= NpcFlag.Simulated;
    this.begin(npc, this.world.tick);
    this.calm[npc] = 0;
  }

  parkedAt(spot: number): number {
    if (!Number.isInteger(spot) || spot < 0 || spot >= this.spotNpc.length) return -1;
    return this.spotNpc[spot]!;
  }

  release(npc: number): void {
    if (!this.isCar(npc) || this.gone[npc]) return;
    const npcs = this.world.npcs;
    const index = npcs.plan[npc]!;
    if (npcs.flags[npc]! & NpcFlag.Parked) {
      // Der Platz bleibt für die Runde leer: Das Auto ist gestohlen.
      if (index >= 0 && index < this.spotNpc.length) {
        this.spotGone[index] = 1;
        if (this.spotNpc[index] === npc) this.spotNpc[index] = -1;
        this.parked--;
      }
    } else if (index >= 0 && this.planNpc[index] === npc) {
      this.planNpc[index] = -1;
      this.driving--;
    }
    // Die Lage bleibt bis zum nächsten Tick stehen (vehicles.adopt liest sie). Danach verlässt
    // der NPC die Welt: Wer die Plan-Lage sieht, bekommt Removed, wer nicht, den Schatten.
    this.gone[npc] = 1;
    if (npcs.shadowPair[npc]! < 0 && !this.takeShadow(npc)) {
      // Kein Schatten frei: Der NPC verschwindet sofort für alle (zählt npc_shadow_full).
      this.remove(npc);
      return;
    }
    if (npcs.state[npc] === NpcState.Plan) this.begin(npc, this.world.tick);
  }

  // -------------------------------------------------------------------------
  // Schatten-Plätze (gemeinsam mit pedestrians)
  // -------------------------------------------------------------------------

  /** Freie Schatten-Plätze. pedestrians fragt vor einer Störung (ändert nichts). */
  freeShadows(): number {
    return this.world.limits.traffic.maxShadows - this.shadowCount;
  }

  /**
   * Gibt dem NPC einen Schatten-Platz (Paar aus echter Lage und Plan-Lage). false, wenn keiner frei
   * ist: Dann beginnt keine Störung (Zähler npc_shadow_full).
   */
  takeShadow(npc: number): boolean {
    const npcs = this.world.npcs;
    if (!npcs.isLive(npc)) return false;
    if (npcs.shadowPair[npc]! >= 0) return true;
    const max = Math.min(NPC_SHADOW_PAIRS, this.world.limits.traffic.maxShadows);
    const row = npcs.kind[npc] === NpcKind.Pedestrian ? SHADOW_COLUMNS : 0;
    if (this.shadowCount < max) {
      for (let pair = 0; pair < max; pair++) {
        if (this.shadowOwner[pair] !== -1) continue;
        this.shadowOwner[pair] = npc;
        npcs.shadowPair[npc] = pair;
        this.shadowCount++;
        this.shadowSince[pair] = this.world.tick;
        this.shadowPedestrian[pair] = row === 0 ? 0 : 1;
        this.shadowStats[row + SHADOW_COUNT]!++;
        return true;
      }
    }
    this.world.stats.add('npc_shadow_full');
    this.shadowStats[row + SHADOW_REJECTED]!++;
    return false;
  }

  /** Gibt den Schatten-Platz des NPCs frei (Rückkehr auf den Plan, Entfernen). */
  freeShadow(npc: number): void {
    const npcs = this.world.npcs;
    if (npc < 0 || npc >= NPC_CAPACITY) return;
    const pair = npcs.shadowPair[npc]!;
    if (pair < 0) return;
    if (this.shadowOwner[pair] === npc) {
      this.shadowOwner[pair] = -1;
      this.shadowCount--;
      const row = this.shadowPedestrian[pair] === 1 ? SHADOW_COLUMNS : 0;
      const ticks = Math.max(0, this.world.tick - this.shadowSince[pair]!);
      const stats = this.shadowStats;
      stats[row + SHADOW_ENDED]!++;
      stats[row + SHADOW_TICKS_SUM]! += ticks;
      if (ticks > stats[row + SHADOW_TICKS_MAX]!) stats[row + SHADOW_TICKS_MAX] = ticks;
    }
    npcs.shadowPair[npc] = -1;
  }

  /**
   * Telemetrie npc_shadow (4.11) seit dem letzten Abholen, je Art: begonnene Störungen, beim
   * Abholen gestörte, beendete mit ihrer Dauer, abgelehnte (kein Schatten-Platz frei). Ohne NPC-
   * Index und ohne Ort. Danach stehen die Zähler auf 0. Zwischen zwei Ticks (Shard.drainStats).
   */
  drainShadowStats(): NpcShadowRow {
    let activeCars = 0;
    let activePedestrians = 0;
    for (let pair = 0; pair < NPC_SHADOW_PAIRS; pair++) {
      if (this.shadowOwner[pair] === -1) continue;
      if (this.shadowPedestrian[pair] === 1) activePedestrians++;
      else activeCars++;
    }
    const row = (base: number, active: number): NpcShadowKindRow => ({
      count: this.shadowStats[base + SHADOW_COUNT]!,
      active,
      ended: this.shadowStats[base + SHADOW_ENDED]!,
      ticksSum: this.shadowStats[base + SHADOW_TICKS_SUM]!,
      ticksMax: this.shadowStats[base + SHADOW_TICKS_MAX]!,
      rejected: this.shadowStats[base + SHADOW_REJECTED]!,
    });
    const out = {
      vehicle: row(0, activeCars),
      pedestrian: row(SHADOW_COLUMNS, activePedestrians),
    };
    this.shadowStats.fill(0);
    return out;
  }

  /**
   * Verdrängt einen gestörten NPC (Fahrzeug oder Passant) von seinem Plan-Platz auf den
   * Ausweich-Platz seines Schatten-Paars (npcs.ts). Schatten-Platz und voll simuliertes Fahrzeug
   * ziehen mit. Liefert den neuen Index, -1 ohne Schatten-Paar oder wenn der Platz belegt ist.
   * Die Felder des Besitzers (traffic, pedestrians) zieht der Aufrufer selbst um.
   */
  displaceNpc(npc: number): number {
    const npcs = this.world.npcs;
    if (!npcs.isLive(npc)) return -1;
    const pair = npcs.shadowPair[npc]!;
    if (pair < 0 || pair >= NPC_REGIONS.displaced.size) return -1;
    const to = NPC_REGIONS.displaced.base + pair;
    if (!npcs.move(npc, to)) return -1;
    if (this.shadowOwner[pair] === npc) this.shadowOwner[pair] = to;
    const vehicle = this.world.vehicles.get(npcs.vehicle[to]!);
    if (vehicle && vehicle.npc === npc) vehicle.npc = to;
    return to;
  }

  /** Bekommt irgendein Betrachter diesen NPC (echte Lage oder Schatten) gerade übertragen? */
  observed(npc: number): boolean {
    const interest = this.interest;
    if (!interest) return false;
    this.ref.id = npc;
    for (const viewer of this.world.players.values()) {
      if (interest.handleOfRef(viewer, this.ref) !== 0) return true;
    }
    return false;
  }

  /** Instanziierte fahrende und geparkte NPC-Fahrzeuge (Tests, Telemetrie). */
  counts(): { driving: number; parked: number; simulated: number; shadows: number } {
    let simulated = 0;
    for (const vehicle of this.world.vehicles.values()) if (vehicle.origin === 'npc') simulated++;
    return { driving: this.driving, parked: this.parked, simulated, shadows: this.shadowCount };
  }

  /** NPC-Index eines Plan-Fahrzeugs, -1: nicht instanziiert (Tests). */
  npcOfPlan(index: number): number {
    return this.planNpc[index] ?? -1;
  }

  /** Ist das Plan-Fahrzeug index bei tick nach dem Plan in einer aktiven Zelle? (Tests) */
  planCellActive(index: number, tick: number): boolean {
    if (!this.plan || !this.plan.poseAt(index, tick, this.pose)) return false;
    this.markActiveCells();
    return this.activeCells.has(this.cellOf(this.pose.x, this.pose.z));
  }

  // -------------------------------------------------------------------------
  // Auswahl und Plan-Lage
  // -------------------------------------------------------------------------

  private sweep(tick: number): void {
    const plan = this.plan!;
    const content = this.content!;
    const limits = this.world.limits.traffic;
    const npcs = this.world.npcs;
    this.markActiveCells();
    const density = this.env?.isNight() ? content.npcDensity.night : content.npcDensity.day;
    const counts = this.cellCount;
    counts.clear();
    const maxDriving = Math.min(limits.maxDriving, NPC_CAPACITY);
    const pose = this.pose;
    const wanted = this.wanted(plan.count);
    const cells = this.cellBuffer(plan.count);
    // Die Auswahl ist eine reine Funktion des Plans: Gestörte stehen mit ihrer Plan-Lage darin wie
    // ungestörte und belegen ihren Platz im Kontingent ihrer Plan-Zelle. Sonst rückte für sie ein
    // anderes Plan-Fahrzeug nach, und ein Betrachter ohne Sichtlinie bekäme im Tick nach der
    // Störung ein neues Fahrzeug (Befund NpcSonar).
    for (let index = 0; index < plan.count; index++) {
      plan.poseAt(index, tick, pose);
      const cell = this.cellOf(pose.x, pose.z);
      cells[index] = this.activeCells.has(cell) ? cell : -1;
    }
    selectByQuota(
      this.order,
      cells,
      (index) => density[plan.circuit(index)!.district].cars,
      maxDriving,
      counts,
      this.cellUsed,
      wanted,
    );
    for (let index = 0; index < plan.count; index++) {
      const npc = this.planNpc[index]!;
      if (npc < 0) continue;
      if (!wanted[index]) {
        // Was der Plan nicht mehr will, endet wie ohne Störung. Ein Gestörter bleibt als Waise
        // für die, die ihn mit Sichtlinie sehen, hat aber keine Plan-Lage mehr (kein Schatten).
        if (npcs.state[npc] === NpcState.Plan) this.remove(npc);
        else this.drop(npc);
        continue;
      }
      if (npcs.state[npc] !== NpcState.Plan) continue;
      this.placeOnPlan(npc, index, tick);
      this.checkLane(npc);
    }
    for (let index = 0; index < plan.count; index++) {
      // Nur zur Sicherheit: Die Auswahl nennt höchstens maxDriving, Waisen zählen nicht mit.
      if (this.driving >= maxDriving) break;
      if (this.planNpc[index]! < 0 && wanted[index]) this.spawnPlan(index, tick);
    }
    this.sweepParked();
    // Gestohlene Parkautos: Der Schatten endet, sobald ihn niemand mehr bekommt.
    for (let pair = 0; pair < NPC_SHADOW_PAIRS; pair++) {
      const npc = this.shadowOwner[pair]!;
      if (npc >= 0 && this.gone[npc] && !this.observed(npc)) this.remove(npc);
    }
  }

  private sweepParked(): void {
    const content = this.content!;
    const plan = this.plan!;
    const limits = this.world.limits.traffic;
    const npcs = this.world.npcs;
    const wanted = this.wantedSpots(this.spotNpc.length);
    wanted.fill(0);
    let budget = Math.min(limits.maxParked, NPC_CAPACITY);
    for (let k = 0; k < this.spotOrder.length && budget > 0; k++) {
      const spot = this.spotOrder[k]!;
      if (this.spotGone[spot]) continue;
      const def = content.parking[spot]!;
      if (!this.activeCells.has(this.cellOf(def.position[0], def.position[2]))) continue;
      wanted[spot] = 1;
      budget--;
    }
    for (let spot = 0; spot < this.spotNpc.length; spot++) {
      const npc = this.spotNpc[spot]!;
      // Ein Parkauto, an dem gerade jemand kurzschließt, bleibt (street hält es).
      if (npc >= 0 && !wanted[spot] && npcs.state[npc] === NpcState.Plan && !this.holds(npc)) {
        this.remove(npc);
      }
    }
    for (let spot = 0; spot < this.spotNpc.length; spot++) {
      if (this.spotNpc[spot]! >= 0 || !wanted[spot] || this.spotGone[spot]) continue;
      // Fester Platz je Parkplatz: Welcher Index ein Parkauto bekommt, hängt nur vom Plan ab.
      const created = npcs.allocAt(NPC_REGIONS.parked.base + spot, NpcKind.Car);
      if (created < 0) continue;
      const def = content.parking[spot]!;
      npcs.flags[created] = NpcFlag.Parked;
      npcs.plan[created] = spot;
      npcs.model[created] = plan.parkedModel[spot]!;
      npcs.paint[created] = plan.parkedPaint[spot]!;
      npcs.since[created] = this.world.tick;
      npcs.x[created] = npcs.planX[created] = def.position[0];
      npcs.y[created] = npcs.planY[created] = def.position[1];
      npcs.z[created] = npcs.planZ[created] = def.position[2];
      npcs.yaw[created] = npcs.planYaw[created] = def.yaw;
      npcs.speed[created] = 0;
      this.resetNpc(created);
      this.spotNpc[spot] = created;
      this.parked++;
    }
  }

  /** street meldet Parkautos, an denen gerade kurzgeschlossen wird (dürfen nicht verschwinden). */
  private holds(npc: number): boolean {
    const street = this.world.findSystem<System & { holdsNpc?(npc: number): boolean }>('street');
    return street?.holdsNpc?.(npc) === true;
  }

  private spawnPlan(index: number, tick: number): void {
    const npcs = this.world.npcs;
    const plan = this.plan!;
    const slot = NPC_REGIONS.driving.base + index;
    // Der feste Platz ist noch vom selben Plan-Fahrzeug belegt, das gestört zurückblieb (der Plan
    // hatte es fallen lassen und will es jetzt wieder): Es weicht aus, der Plan bekommt seinen
    // Platz. So sieht ein Betrachter ohne Sichtlinie dasselbe wie ohne Störung.
    if (npcs.kind[slot] === NpcKind.Car && npcs.plan[slot] === index) this.displace(slot);
    const npc = npcs.allocAt(slot, NpcKind.Car);
    if (npc < 0) return;
    npcs.plan[npc] = index;
    npcs.model[npc] = plan.model[index]!;
    npcs.paint[npc] = plan.paint[index]!;
    npcs.since[npc] = tick;
    this.resetNpc(npc);
    this.planNpc[index] = npc;
    this.driving++;
    this.placeOnPlan(npc, index, tick);
  }

  private placeOnPlan(npc: number, index: number, tick: number): void {
    const npcs = this.world.npcs;
    const pose = this.pose;
    this.plan!.poseAt(index, tick, pose);
    npcs.x[npc] = npcs.planX[npc] = pose.x;
    npcs.y[npc] = npcs.planY[npc] = pose.y;
    npcs.z[npc] = npcs.planZ[npc] = pose.z;
    npcs.yaw[npc] = npcs.planYaw[npc] = pose.yaw;
    npcs.speed[npc] = pose.speed;
  }

  /** Ein Fahrzeug in der eigenen Spur voraus? Dann beginnt das Bremsen (mit Schatten-Platz). */
  private checkLane(npc: number): void {
    const npcs = this.world.npcs;
    if (npcs.flags[npc]! & (NpcFlag.Parked | NpcFlag.Simulated) || this.gone[npc]) return;
    const blocked = this.obstacleAhead(npc, npcs.speed[npc]!);
    this.blocked[npc] = blocked ? 1 : 0;
    if (!blocked || npcs.state[npc] !== NpcState.Plan) return;
    if (!this.takeShadow(npc)) return;
    this.begin(npc, this.world.tick);
  }

  /**
   * speed ist das Tempo laut Plan an der echten Lage: Ein stehender NPC schaut so weit voraus wie
   * beim Anhalten, sonst rollte er an, sähe das Hindernis wieder und stünde erneut (Ruckeln).
   */
  private obstacleAhead(npc: number, speed: number): boolean {
    const npcs = this.world.npcs;
    const x = npcs.x[npc]!;
    const z = npcs.z[npc]!;
    const yaw = npcs.yaw[npc]!;
    const fx = Math.sin(yaw);
    const fz = Math.cos(yaw);
    const lookahead = Math.max(BRAKE_MIN_LOOKAHEAD, speed * BRAKE_LOOKAHEAD_SECONDS);
    const ahead = (ox: number, oz: number): boolean => {
      const dx = ox - x;
      const dz = oz - z;
      const along = dx * fx + dz * fz;
      if (!(along > 0.5) || along > lookahead) return false;
      return Math.abs(dx * fz - dz * fx) <= LANE_HALF_WIDTH;
    };
    for (const vehicle of this.vehicles?.near(x, z, lookahead + 3) ?? []) {
      if (vehicle.npc === npc) continue;
      if (ahead(vehicle.state.x, vehicle.state.z)) return true;
    }
    // Ein bremsender NPC voraus bremst auch den Hintermann (die Ursache bleibt ein Spieler).
    for (let pair = 0; pair < NPC_SHADOW_PAIRS; pair++) {
      const other = this.shadowOwner[pair]!;
      if (other < 0 || other === npc || npcs.kind[other] !== NpcKind.Car || this.gone[other]) {
        continue;
      }
      if (npcs.flags[other]! & NpcFlag.Simulated) continue;
      if (ahead(npcs.x[other]!, npcs.z[other]!)) return true;
    }
    return false;
  }

  // -------------------------------------------------------------------------
  // Störung
  // -------------------------------------------------------------------------

  /**
   * Der Plan will ein gestörtes Plan-Fahrzeug nicht mehr: Es wird zur Waise. Es zählt nicht mehr zu
   * den 120 und endet, sobald es zurück wäre oder niemand es mehr bekommt (höchstens 48, eines je
   * Schatten-Paar). Ohne Plan-Lage zeigt es keinen Schatten: Wer es nur auf dem Plan hatte, bekommt
   * Removed wie ohne Störung.
   */
  private drop(npc: number): void {
    const index = this.world.npcs.plan[npc]!;
    if (index >= 0 && index < this.planNpc.length && this.planNpc[index] === npc) {
      this.planNpc[index] = -1;
      this.driving--;
    }
    this.hidePlan(npc);
  }

  /** Plan-Lage einer Waise: außerhalb der Welt, kein Betrachter bekommt dort einen Schatten. */
  private hidePlan(npc: number): void {
    const npcs = this.world.npcs;
    npcs.planX[npc] = npcs.x[npc]!;
    npcs.planY[npc] = NPC_GONE_Y;
    npcs.planZ[npc] = npcs.z[npc]!;
  }

  /** Eine Waise auf dem festen Platz ihres Plan-Fahrzeugs macht dem neuen Zwilling Platz. */
  private displace(npc: number): void {
    const npcs = this.world.npcs;
    if (npcs.state[npc] === NpcState.Plan || !this.orphan(npc)) return;
    const to = this.displaceNpc(npc);
    if (to < 0) return;
    this.lag[to] = this.lag[npc]!;
    this.calm[to] = this.calm[npc]!;
    this.blocked[to] = this.blocked[npc]!;
    this.gone[to] = this.gone[npc]!;
    this.resetNpc(npc);
  }

  /** Gestört und ohne eigenen Plan-Platz (verdrängt oder gestohlen): kehrt nie auf den Plan. */
  private orphan(npc: number): boolean {
    const index = this.world.npcs.plan[npc]!;
    if (this.world.npcs.flags[npc]! & NpcFlag.Parked) {
      return index < 0 || index >= this.spotNpc.length || this.spotNpc[index] !== npc;
    }
    return index < 0 || index >= this.planNpc.length || this.planNpc[index] !== npc;
  }

  private begin(npc: number, tick: number): void {
    const npcs = this.world.npcs;
    npcs.state[npc] = NpcState.Disturbed;
    npcs.since[npc] = tick;
    this.lag[npc] = 0;
  }

  private advanceDisturbed(npc: number, tick: number): void {
    const npcs = this.world.npcs;
    const limits = this.world.limits.traffic;
    if (this.gone[npc]) {
      // Gestohlen: Die echte Lage liegt außerhalb der Welt, die Plan-Lage bleibt der Parkplatz.
      npcs.y[npc] = NPC_GONE_Y;
      npcs.speed[npc] = 0;
      return;
    }
    const overdue = tick - npcs.since[npc]! >= limits.returnTimeoutTicks;
    if (npcs.flags[npc]! & NpcFlag.Simulated) {
      this.followSimulated(npc, tick, overdue);
      return;
    }
    const index = npcs.plan[npc]!;
    if (npcs.flags[npc]! & NpcFlag.Parked || index < 0) {
      this.toPlan(npc);
      return;
    }
    // Bremsen: Die echte Lage bleibt stehen, der Rückstand wächst. Danach holt sie mit bis zu
    // 130 % Tempo auf, bis der Rückstand weg ist.
    if (this.blocked[npc]) this.lag[npc]! += 1;
    else this.lag[npc]! -= Math.max(0, limits.returnSpeedPct - 100) / 100;
    if (this.lag[npc]! <= 0 && !this.blocked[npc]) {
      // Ein verdrängter NPC hat einen Zwilling auf dem Plan: Er endet hier, statt doppelt zu fahren.
      if (this.orphan(npc)) {
        this.remove(npc);
        return;
      }
      this.toPlan(npc);
      this.placeOnPlan(npc, index, tick);
      return;
    }
    if (overdue && !this.observed(npc)) {
      this.world.stats.add('npc_return_timeout');
      this.remove(npc);
      return;
    }
    const pose = this.pose;
    const orphan = this.orphan(npc);
    this.plan!.poseAt(index, tick, pose);
    npcs.planX[npc] = pose.x;
    npcs.planY[npc] = pose.y;
    npcs.planZ[npc] = pose.z;
    npcs.planYaw[npc] = pose.yaw;
    this.plan!.poseAt(index, tick - this.lag[npc]!, pose);
    npcs.x[npc] = pose.x;
    npcs.y[npc] = pose.y;
    npcs.z[npc] = pose.z;
    npcs.yaw[npc] = pose.yaw;
    npcs.speed[npc] = this.blocked[npc] ? 0 : pose.speed;
    if (orphan) this.hidePlan(npc);
    // Hinter einem Hindernis prüft das Bremsen in jedem Tick neu, ob die Spur frei ist.
    // pose ist die Plan-Lage beim Rückstand: ihr Tempo ist das Tempo beim Anhalten.
    this.blocked[npc] = this.obstacleAhead(npc, pose.speed) ? 1 : 0;
  }

  /** Voll simuliert: echte Lage aus dem Fahrzeug. Nach 300 Ticks Ruhe zurück auf den Plan. */
  private followSimulated(npc: number, tick: number, overdue: boolean): void {
    const npcs = this.world.npcs;
    const vehicle = this.world.vehicles.get(npcs.vehicle[npc]!);
    if (!vehicle || vehicle.npc !== npc) {
      // Das Fahrzeug ist fort (abgeräumt, Wrack im Wasser): Der NPC endet mit ihm.
      this.remove(npc);
      return;
    }
    const state = vehicle.state;
    npcs.x[npc] = state.x;
    npcs.y[npc] = state.y;
    npcs.z[npc] = state.z;
    npcs.yaw[npc] = headingOf(state);
    npcs.speed[npc] = speedOf(state);
    const index = npcs.plan[npc]!;
    if (this.orphan(npc)) this.hidePlan(npc);
    else if (index >= 0 && this.plan!.poseAt(index, tick, this.pose)) {
      npcs.planX[npc] = this.pose.x;
      npcs.planY[npc] = this.pose.y;
      npcs.planZ[npc] = this.pose.z;
      npcs.planYaw[npc] = this.pose.yaw;
    }
    this.calm[npc] = npcs.speed[npc]! < CALM_SPEED ? this.calm[npc]! + 1 : 0;
    const calm = this.calm[npc]! >= this.world.limits.traffic.calmTicks;
    if (!calm && !overdue) return;
    // Zurück auf den Plan nur, wo es niemand sieht: Sonst stünde das Auto plötzlich woanders.
    if (this.observed(npc) || (this.interest && this.vehicleObserved(vehicle))) return;
    if (overdue && !calm) this.world.stats.add('npc_return_timeout');
    this.vehicles?.despawn(vehicle);
    npcs.vehicle[npc] = 0;
    npcs.flags[npc]! &= ~NpcFlag.Simulated;
    if (index >= 0 && this.planNpc[index] === npc) {
      this.toPlan(npc);
      this.placeOnPlan(npc, index, tick);
    } else {
      this.remove(npc);
    }
  }

  private vehicleObserved(vehicle: Vehicle): boolean {
    const interest = this.interest!;
    for (const viewer of this.world.players.values()) {
      if (interest.seesVehicle(viewer, vehicle)) return true;
    }
    return false;
  }

  private toPlan(npc: number): void {
    const npcs = this.world.npcs;
    npcs.state[npc] = NpcState.Plan;
    npcs.since[npc] = this.world.tick;
    this.lag[npc] = 0;
    this.blocked[npc] = 0;
    this.freeShadow(npc);
  }

  /** Nimmt den NPC aus dem Store (und sein voll simuliertes Fahrzeug aus der Welt). */
  private remove(npc: number): void {
    const npcs = this.world.npcs;
    if (!this.isCar(npc)) return;
    const index = npcs.plan[npc]!;
    if (npcs.flags[npc]! & NpcFlag.Parked) {
      if (index >= 0 && this.spotNpc[index] === npc) {
        this.spotNpc[index] = -1;
        this.parked--;
      }
    } else if (index >= 0 && this.planNpc[index] === npc) {
      this.planNpc[index] = -1;
      this.driving--;
    }
    const vehicleId = npcs.vehicle[npc]!;
    if (vehicleId !== 0) {
      const vehicle = this.world.vehicles.get(vehicleId);
      if (vehicle && vehicle.npc === npc) this.vehicles?.despawn(vehicle);
    }
    this.freeShadow(npc);
    this.resetNpc(npc);
    npcs.free(npc);
  }

  private resetNpc(npc: number): void {
    this.lag[npc] = 0;
    this.calm[npc] = 0;
    this.blocked[npc] = 0;
    this.gone[npc] = 0;
  }

  // -------------------------------------------------------------------------

  private markActiveCells(): void {
    const size = this.content?.npcDensity.cellSize ?? 64;
    collectActiveCells(
      this.world,
      size,
      this.world.limits.traffic.activationRange,
      this.activeCells,
    );
  }

  private cellOf(x: number, z: number): number {
    return cellOfPoint(x, z, this.content?.npcDensity.cellSize ?? 64);
  }

  private cellBuffer(count: number): Float64Array {
    if (this.cellsBuffer.length !== count) this.cellsBuffer = new Float64Array(count);
    return this.cellsBuffer;
  }

  private wanted(count: number): Uint8Array {
    if (this.wantedBuffer.length !== count) this.wantedBuffer = new Uint8Array(count);
    return this.wantedBuffer;
  }

  private wantedSpots(count: number): Uint8Array {
    if (this.wantedSpotBuffer.length !== count) this.wantedSpotBuffer = new Uint8Array(count);
    return this.wantedSpotBuffer;
  }

  private isCar(npc: number): boolean {
    return this.world.npcs.isLive(npc) && this.world.npcs.kind[npc] === NpcKind.Car;
  }
}

/** Schlüssel einer Rasterzelle (gegen Überlauf auf ±32.768 Zellen begrenzt). */
function cellKey(cx: number, cz: number): number {
  const x = Math.max(-32_768, Math.min(32_767, cx));
  const z = Math.max(-32_768, Math.min(32_767, cz));
  return (x + 32_768) * 65_536 + (z + 32_768);
}

/** Zelle eines Punkts im Raster der NPC-Dichte. */
export function cellOfPoint(x: number, z: number, size: number): number {
  return cellKey(Math.floor(x / size), Math.floor(z / size));
}

/**
 * Alle Zellen, deren Rechteck höchstens range von einer Figur in der Welt entfernt ist. Damit ist
 * jeder Punkt bis range um jede Figur aktiv: Was ein Betrachter bekommen kann (NPC-Übertragung
 * bis 200 m), hängt nie davon ab, wo andere stehen.
 */
export function collectActiveCells(
  world: World,
  size: number,
  range: number,
  out: Set<number>,
): void {
  out.clear();
  const reach = Math.ceil(range / size);
  for (const player of world.players.values()) {
    if (player.detached) continue;
    const { x, z } = player.state;
    if (!Number.isFinite(x) || !Number.isFinite(z)) continue;
    const cx = Math.floor(x / size);
    const cz = Math.floor(z / size);
    for (let i = cx - reach; i <= cx + reach; i++) {
      const nearX = Math.max(i * size, Math.min(x, (i + 1) * size));
      for (let j = cz - reach; j <= cz + reach; j++) {
        const nearZ = Math.max(j * size, Math.min(z, (j + 1) * size));
        const dx = nearX - x;
        const dz = nearZ - z;
        if (dx * dx + dz * dz <= range * range) out.add(cellKey(i, j));
      }
    }
  }
}

/**
 * Auswahl der Plan-NPCs nach Kontingent (4.4 "Aktivierung"). cells nennt je Plan-Index die aktive
 * Zelle seiner Plan-Lage (-1: nicht aktiv oder gestört). Jede Zelle nimmt bis zu ihrem Kontingent,
 * in der festen Reihenfolge order (Hash des Startwerts). Reicht das Budget nicht für alle, kürzt
 * ein gemeinsamer Faktor jede Zelle gleich: Die Dichte sinkt überall ein wenig, statt dass ganze
 * Zellen nach einer globalen Reihenfolge leer bleiben (Abschnitt 7 "NPC als Sonar", Restrisiko).
 */
export function selectByQuota(
  order: Int32Array,
  cells: Float64Array,
  quotaOf: (index: number) => number,
  budget: number,
  counts: Map<number, number>,
  used: Map<number, number>,
  wanted: Uint8Array,
): void {
  wanted.fill(0);
  counts.clear();
  let total = 0;
  for (let k = 0; k < order.length; k++) {
    const index = order[k]!;
    const cell = cells[index]!;
    if (cell < 0) continue;
    const taken = counts.get(cell) ?? 0;
    if (taken >= quotaOf(index)) continue;
    counts.set(cell, taken + 1);
    wanted[index] = 1;
    total++;
  }
  if (total <= budget) return;
  // Gemeinsamer Faktor: Jede Zelle behält ihren Anteil × Faktor, abgerundet. Was beim Abrunden
  // übrig bleibt, geht an die Zellen mit dem größten Rest (gleicher Rest: kleinerer Schlüssel).
  // So hängt die Kürzung nur von den Zahlen je Zelle ab, nicht von einer globalen Reihenfolge.
  const factor = budget / total;
  const keys = [...counts.keys()];
  let left = budget;
  used.clear();
  for (const cell of keys) {
    const keep = Math.floor(counts.get(cell)! * factor);
    used.set(cell, keep);
    left -= keep;
  }
  const rest = (cell: number): number => counts.get(cell)! * factor - used.get(cell)!;
  keys.sort((a, b) => rest(b) - rest(a) || a - b);
  for (let i = 0; i < keys.length && left > 0; i++, left--) {
    used.set(keys[i]!, used.get(keys[i]!)! + 1);
  }
  // used ist jetzt das gekürzte Kontingent: die ersten nach order behalten ihren Platz.
  for (let k = 0; k < order.length; k++) {
    const index = order[k]!;
    if (!wanted[index]) continue;
    const cell = cells[index]!;
    const keep = used.get(cell)!;
    if (keep <= 0) {
      wanted[index] = 0;
      continue;
    }
    used.set(cell, keep - 1);
  }
}

/** Indizes 0..count-1 nach einem Hash des Startwerts sortiert: Vorrang hängt nur vom Plan ab. */
export function byPriority(count: number, seed: number): Int32Array<ArrayBuffer> {
  const keys = new Float64Array(count);
  const order: number[] = [];
  for (let index = 0; index < count; index++) {
    keys[index] = mix32(seed >>> 0, index);
    order.push(index);
  }
  order.sort((a, b) => keys[a]! - keys[b]! || a - b);
  const out = new Int32Array(count);
  out.set(order);
  return out;
}
