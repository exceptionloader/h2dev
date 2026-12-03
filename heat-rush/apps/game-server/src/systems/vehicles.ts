import { VEHICLE_SKUS } from '@heatrush/content';
import {
  ACTION_OK,
  ActionError,
  ActionKind,
  Activity,
  Button,
  EventType,
  Faction,
  GarageType,
  PlayerStatus,
  RoundPhase,
  SeatFlag,
  VehicleDamageCause as WireDamageCause,
  type ActionCode,
  type ActionMessage,
  type DriveState,
  type SeatState,
  type SelfState,
} from '@heatrush/protocol';
import {
  BODY,
  CONTROLLER,
  NEUTRAL_VEHICLE_INPUT,
  Surface,
  VEHICLES,
  dayPhaseAt,
  doorPosition,
  forwardSpeedOf,
  inZone,
  isValidVehicleState,
  isVehicleModelId,
  nightQ8,
  obbsOverlap,
  speedOf,
  vehicleDamageStage,
  vehicleInput,
  vehicleMods,
  vehicleObb,
  vehicleSpawn,
  type Quat4,
  type Vec3,
  type VehicleDef,
  type VehicleModelId,
  type VehicleState,
} from '@heatrush/sim';
import { VEHICLE_SLOTS, VEHICLE_SLOT_BASE } from '../visibility/types';
import { sameTeam, type Player } from '../world/player';
import {
  VEHICLE_HISTORY_TICKS,
  VEHICLE_SEATS,
  type EntityRef,
  type Vehicle,
  type VehicleOrigin,
} from '../world/vehicle';
import type { World } from '../world/world';
import {
  isPlayerTarget,
  type CancelReason,
  type DenyReason,
  type EjectReason,
  type EnvSystem,
  type ExtractionApi,
  type GarageObject,
  type HeatApi,
  type InteractDenied,
  type InteractStart,
  type InteractSystem,
  type InteractTarget,
  type InterestSystem,
  type MovementApi,
  type RoundApi,
  type VehicleDamageCause,
  type VehicleEntity,
  type VehicleTarget,
  type VehiclesApi,
} from './api';
import type { LifecycleSystem } from './lifecycle';
import type { LeaveReason } from './system';

/** Modus einer Interaktion am Fahrzeug: selbst einsteigen oder street (Kurzschließen, Sicherstellen). */
type VehicleMode = 'enter' | 'street';

/** Was vehicles pro Figur führt (docs/design/M5.md 4.2). */
export interface RideState {
  /** Interact war im letzten Tick gedrückt: Nur eine neue Flanke heißt im Fahrzeug "aussteigen". */
  held: boolean;
  /** In diesem Tick wird der Ausstieg versucht (der Tick nach der Flanke), -1: keiner. */
  exitTick: number;
  /**
   * Modus der laufenden Interaktion an einem Fahrzeug, null: keine. Er wechselt nie mittendrin:
   * Sonst schlösse ein 20-Ticks-Einstieg, der unterwegs zum Kurzschließen wird, nach 20 statt
   * 150 Ticks kurz.
   */
  mode: VehicleMode | null;
  modeVehicle: number;
  modeTick: number;
  /** Zuletzt geschriebene Self-Felder. Sie werden nur ersetzt, nie verändert (diffSelf). */
  seat: SeatState | null;
  drive: DriveState | null;
}

declare module '../world/player' {
  interface PlayerComponents {
    ride: RideState;
  }
}

/**
 * Was street (4.6) zu Fahrzeugen beisteuert, die man nicht einfach betritt: Kurzschließen eines
 * fremden zivilen Fahrzeugs, Sicherstellen von Diebesgut. interact kennt pro Art genau einen
 * Handler, für 'vehicle' ist das vehicles. street meldet sich mit setStreetHook an und bekommt
 * jedes Fahrzeug ohne Insassen, das dem Spieler nicht gehört.
 */
export interface VehicleStreetHook {
  begin(player: Player, target: VehicleTarget): InteractStart | InteractDenied;
  complete(player: Player, target: VehicleTarget): void;
  cancel?(player: Player, target: VehicleTarget, reason: CancelReason): void;
  /** Zielpunkt für Reichweite und Sicht. Ohne: die Fahrertür. */
  aimPoint?(player: Player, target: VehicleTarget): Vec3;
}

/** Was ein Fahrzeug beim Anlegen außer Modell, Lage und Herkunft mitbekommt. */
export interface VehicleSpawnExtras {
  /** Lack 0 bis 15 (größere Werte werden auf 4 Bit gekürzt). */
  paint?: number;
  /** Index des NPCs in world.npcs, nur für origin 'npc' (traffic). */
  npc?: number;
}

/** Ein Punkt, den die Hilfsfunktionen beschreiben (ohne Allokation). */
export interface MutablePoint {
  x: number;
  y: number;
  z: number;
}

/** Garagen-Fahrzeug und Abklingzeit eines Kontos. Hängt am Konto, überlebt also einen Rauswurf. */
interface GarageRecord {
  vehicle: number;
  readyTick: number;
}

/** So weit neben der Seite (und hinter dem Heck) sucht der Server den Ausstiegspunkt. */
const EXIT_GAP = 0.45;
/** Figur-Quader beim Aussteigen: oberhalb der Stufenhöhe, damit ein Bordstein nicht sperrt. */
const EXIT_HALF: Vec3 = Object.freeze({
  x: BODY.halfWidth,
  y: BODY.halfHeight - CONTROLLER.stepHeight / 2,
  z: BODY.halfWidth,
});
/** Mitte dieses Quaders über dem Fußpunkt. */
const EXIT_LIFT = BODY.halfHeight + CONTROLLER.stepHeight / 2;
/** Boden unter einem Ausstiegspunkt: so weit darüber beginnt der Strahl, so weit darunter darf er liegen. */
const GROUND_PROBE = 1.2;
const GROUND_DROP = 1.5;
/** Abstand der Füße zum gefundenen Boden. */
const FEET_LIFT = 0.02;
/** Höchstens so hoch über dem Dach steht eine Figur beim Ausstieg nach oben. */
const ROOF_LIFT = 0.05;
const IDENTITY: Quat4 = Object.freeze({ x: 0, y: 0, z: 0, w: 1 });
/**
 * Unter waterY minus diesem Wert ist ein Fahrzeug im Wasser (Bodenpunkt). Ein Rad, das kurz in
 * eine Pfütze am Kai taucht, zählt so nicht.
 */
export const WATER_DEPTH = 0.25;
/** Abräumen prüft nur alle so viele Ticks: Die Fristen liegen bei 600 Ticks und mehr. */
const CLEAR_INTERVAL_TICKS = 30;
/** Stellplatz einer Garage: In diesem Umkreis zählt ein abgestelltes Fahrzeug als Sperre. */
const GARAGE_PAD_RANGE = 5;
/** Um eine Sperre (Modell 7) herum gilt die Stelle als Sperrfläche. */
const BLOCK_SITE_RANGE = 10;
/** Suchradius für Figuren und Fahrzeuge auf einem Stellplatz. */
const PAD_SEARCH = 8;
/** Ab dieser Dunkelheit brennen Scheinwerfer (4.2: nightQ8 > 64). */
const HEADLIGHT_Q8 = 64;
/** Protokoll-Einheiten pro Bogenmaß (65536 = 2π). */
const UNITS_PER_RADIAN = 32768 / Math.PI;

const WIRE_CAUSE: Readonly<Record<VehicleDamageCause, WireDamageCause>> = Object.freeze({
  shot: WireDamageCause.Shot,
  crash: WireDamageCause.Impact,
  spike: WireDamageCause.Spike,
  water: WireDamageCause.Water,
});

/**
 * System vehicles (docs/design/M5.md 4.2). Besitzt alle Fahrzeuge der Welt: Anlegen, Schritt pro
 * Tick, Historie für das Zurückspulen, Schlafen, Schaden, Sitze, Ein- und Aussteigen, Garage,
 * Wasser und Abräumen. Der Client schickt nur seine Eingabe: Jeder Zustand, jeder Sitz und jeder
 * Ausstiegspunkt entsteht hier.
 */
export class VehiclesSystem implements VehiclesApi {
  readonly name = 'vehicles';
  readonly actions = [ActionKind.CallVehicle] as const;

  private world!: World;
  private movement!: MovementApi;
  private interact!: InteractSystem;
  private interest!: InterestSystem;
  private life: LifecycleSystem | undefined;
  private heat: HeatApi | undefined;
  private env: EnvSystem | undefined;
  private round: RoundApi | undefined;
  private extraction: ExtractionApi | undefined;
  private street: VehicleStreetHook | undefined;
  private nextId = 1;
  /** Belegte Plätze im Sichtbarkeits-Frame (Index relativ zu VEHICLE_SLOT_BASE). */
  private readonly slotUsed = new Uint8Array(VEHICLE_SLOTS);
  /** Ticks, die ein Fahrzeug ohne Fahrer unter der Schlafgrenze stand. */
  private readonly stillTicks = new Map<number, number>();
  /** Letzter gültiger Zustand am Boden über Wasser (Wasser: Insassen kommen hier heraus). */
  private readonly lastDry = new Map<number, VehicleState>();
  /** Tick, an dem ein Fahrzeug zum Wrack wurde. */
  private readonly wreckedAt = new Map<number, number>();
  private readonly garages = new Map<string, GarageRecord>();
  /** Erlaubte Modelle je Konto als Bitmaske (Bit = Modell), aus den SKUs von enter. */
  private readonly skus = new Map<string, number>();
  private readonly garageObjects: GarageObject[] = [];
  private readonly occupantsOut: Player[] = [];
  private readonly nearOut: Vehicle[] = [];
  private readonly evict: Vehicle[] = [];
  private readonly ref: { kind: 'vehicle'; id: number } = { kind: 'vehicle', id: 0 };
  private readonly aim: MutablePoint = { x: 0, y: 0, z: 0 };
  private readonly scratchA: MutablePoint = { x: 0, y: 0, z: 0 };
  private readonly scratchB: MutablePoint = { x: 0, y: 0, z: 0 };
  private lightTick = -1;
  private lightsOn = false;

  init(world: World): void {
    this.world = world;
    this.movement = world.system<MovementApi>('movement');
    this.interact = world.system<InteractSystem>('interact');
    this.interest = world.system<InterestSystem>('interest');
    this.life = world.findSystem<LifecycleSystem>('lifecycle');
    this.heat = world.findSystem<HeatApi>('heat');
    this.env = world.findSystem<EnvSystem>('env');
    this.round = world.findSystem<RoundApi>('round');
    this.extraction = world.findSystem<ExtractionApi>('extraction');
    for (const object of world.objects.values()) {
      if (object.kind === 'garage') this.garageObjects.push(object);
    }
    // Einziger Handler für Fahrzeuge. Was hier nicht einsteigen darf, geht an street.
    this.interact.register('vehicle', {
      begin: (player, target) => this.beginVehicle(player, target),
      complete: (player, target) => this.completeVehicle(player, target),
      cancel: (player, target, reason) => this.cancelVehicle(player, target, reason),
      aimPoint: (player, target) => this.vehicleAimPoint(player, target),
    });
  }

  /** street meldet hier Kurzschließen und Sicherstellen an (4.6). Ohne Hook: abgelehnt. */
  setStreetHook(hook: VehicleStreetHook): void {
    this.street = hook;
  }

  /**
   * Fahrzeug-SKUs eines Kontos aus der Buchung enter (5.2). Ohne Aufruf hat das Konto keine:
   * Die Garage gibt Modell 1 und 2 dann nicht heraus.
   */
  setVehicleSkus(player: Player, skus: readonly string[]): void {
    let mask = 0;
    for (const [model, sku] of Object.entries(VEHICLE_SKUS)) {
      if (sku !== undefined && skus.includes(sku)) mask |= 1 << Number(model);
    }
    this.skus.set(player.uid, mask);
  }

  onJoin(player: Player, resumed: boolean): void {
    if (resumed) return;
    player.comp.ride = {
      held: false,
      exitTick: -1,
      mode: null,
      modeVehicle: 0,
      modeTick: -1,
      seat: null,
      drive: null,
    };
    // Rauswurf und neue Anmeldung: Das Garagen-Fahrzeug gehört wieder dem Konto.
    const record = this.garages.get(player.uid);
    const vehicle = record ? this.world.vehicles.get(record.vehicle) : undefined;
    if (vehicle && vehicle.owner === 0) vehicle.owner = player.id;
  }

  onLeave(player: Player, _reason: LeaveReason): void {
    // Nach 1.800 Ticks ohne Verbindung (M4 4.3) oder beim Abmelden: Der Sitz wird frei. Bis dahin
    // blieb die Figur sitzen, und das Fahrzeug rollte ohne Fahrer aus (driverOf).
    if (player.mount !== null) this.eject(player, 'leave');
    // Eine Player.id kann später ein anderer bekommen: Besitz hängt nie an einer alten ID.
    for (const vehicle of this.world.vehicles.values()) {
      if (vehicle.owner === player.id) vehicle.owner = 0;
    }
  }

  onAction(player: Player, action: ActionMessage): ActionCode {
    if (action.kind !== ActionKind.CallVehicle) return ActionError.Unsupported;
    return this.callVehicle(player, action.a, action.b);
  }

  vehicleOf(player: Player): Vehicle | undefined {
    if (player.mount === null) return undefined;
    return this.world.vehicles.get(player.mount.vehicle);
  }

  occupants(vehicle: Vehicle): readonly Player[] {
    const out = this.occupantsOut;
    out.length = 0;
    for (const id of vehicle.seats) {
      if (id === 0) continue;
      const player = this.world.players.get(id);
      if (player) out.push(player);
    }
    return out;
  }

  /**
   * Legt ein Fahrzeug an. Spielerfahrzeuge (alles außer 'npc') bekommen einen Platz im
   * Sichtbarkeits-Frame. NPC-Fahrzeuge laufen über die Schatten-Plätze von traffic (4.4) und
   * bekommen ihn erst mit adopt.
   */
  spawn(
    model: VehicleModelId,
    pos: Vec3,
    yaw: number,
    origin: VehicleOrigin,
    extras?: VehicleSpawnExtras,
  ): Vehicle | undefined {
    const def = VEHICLES[model];
    if (def === undefined) return undefined;
    if (!Number.isFinite(pos.x) || !Number.isFinite(pos.y) || !Number.isFinite(pos.z)) {
      return undefined;
    }
    if (!Number.isFinite(yaw)) return undefined;
    const limits = this.world.limits.vehicle;
    if (origin === 'npc') {
      if (this.countNpc() >= limits.maxSimulatedNpc) return undefined;
    } else if (!this.playerRoom()) {
      return undefined;
    }
    const paint = extras?.paint ?? 0;
    const npc = extras?.npc ?? -1;
    const state = vehicleSpawn(pos, Math.round(yaw) & 0xffff);
    const history: VehicleState[] = [];
    for (let i = 0; i < VEHICLE_HISTORY_TICKS; i++) history.push(state);
    const vehicle: Vehicle = {
      id: this.nextId++,
      def,
      state,
      lastValid: state,
      history,
      historyTick: new Int32Array(VEHICLE_HISTORY_TICKS).fill(-1),
      origin,
      owner: 0,
      team: null,
      health: def.health,
      tires: 0,
      siren: false,
      paint: Number.isInteger(paint) ? paint & 15 : 0,
      seats: new Array<number>(VEHICLE_SEATS).fill(0),
      awake: true,
      lastUsedTick: this.world.tick,
      loot: null,
      locked: false,
      visSlot: origin === 'npc' ? -1 : this.takeSlot(),
      npc: origin === 'npc' && Number.isInteger(npc) && npc >= 0 ? npc : -1,
    };
    // Ab dem ersten Tick zurückspulbar: Ein Schuss im Tick des Anlegens trifft es dort.
    const slot = this.world.tick % VEHICLE_HISTORY_TICKS;
    vehicle.historyTick[slot] = this.world.tick;
    this.world.addVehicle(vehicle);
    this.interest.refreshVehicle(vehicle);
    return vehicle;
  }

  despawn(vehicle: Vehicle): void {
    if (this.world.vehicles.get(vehicle.id) !== vehicle) return;
    for (const player of [...this.occupants(vehicle)]) this.eject(player, 'despawn');
    if (vehicle.visSlot >= VEHICLE_SLOT_BASE) {
      this.slotUsed[vehicle.visSlot - VEHICLE_SLOT_BASE] = 0;
      vehicle.visSlot = -1;
    }
    this.stillTicks.delete(vehicle.id);
    this.lastDry.delete(vehicle.id);
    this.wreckedAt.delete(vehicle.id);
    this.world.removeVehicle(vehicle);
  }

  /**
   * Setzt die Figur aus dem Fahrzeug. Dieselbe Punktsuche wie beim Aussteigen. Im Wasser vom
   * letzten Stand an Land aus, notfalls an die Tür der letzten gültigen Lage. Die Figur steigt in
   * jedem Fall aus: Ein Hinauswurf (K. o., Handschellen) darf nie scheitern.
   */
  eject(player: Player, reason: EjectReason): void {
    const mount = player.mount;
    if (mount === null) return;
    const vehicle = this.world.vehicles.get(mount.vehicle);
    if (!vehicle) {
      // Das Fahrzeug gibt es nicht mehr: Die Figur bleibt, wo ihr Sitz zuletzt war.
      const { x, y, z } = player.state;
      this.movement.unmount(player, { x, y, z }, player.input.yaw);
      this.afterLeave(player);
      return;
    }
    const dry = reason === 'water' ? this.lastDry.get(vehicle.id) : undefined;
    const base = dry ?? vehicle.state;
    let at = this.exitPoint(base, vehicle.def, mount.seat);
    if (at === null && base !== vehicle.lastValid) {
      at = this.exitPoint(vehicle.lastValid, vehicle.def, mount.seat);
    }
    if (at === null) {
      const fallback = dry ?? vehicle.lastValid;
      const door = doorPosition(fallback, vehicle.def, mount.seat);
      at = { x: door.x, y: fallback.y, z: door.z };
    }
    this.leave(player, vehicle, mount.seat, at);
  }

  /**
   * Schaden an der Karosserie. fromYaw ist die Richtung, aus der er kam (nur für das Ereignis an
   * die Insassen). Ganze Punkte: Ein Bruchteil zählt als voller Punkt.
   */
  applyDamage(vehicle: Vehicle, amount: number, cause: VehicleDamageCause, fromYaw = 0): void {
    // Nur endliche, positive Werte: Ein Fehler im Aufrufer heilt nie.
    if (!Number.isFinite(amount) || !(amount > 0)) return;
    if (vehicle.health <= 0 || this.world.vehicles.get(vehicle.id) !== vehicle) return;
    const applied = Math.min(vehicle.health, Math.ceil(amount));
    vehicle.health -= applied;
    vehicle.awake = true;
    if (vehicle.health <= 0) this.wreckedAt.set(vehicle.id, this.world.tick);
    const yaw = Number.isFinite(fromYaw) ? Math.round(fromYaw) & 0xffff : 0;
    for (const id of vehicle.seats) {
      if (id === 0) continue;
      this.world.emit({
        event: {
          type: EventType.VehicleDamage,
          amount: Math.min(0xff, applied),
          fromYaw: yaw,
          cause: WIRE_CAUSE[cause],
        },
        to: { kind: 'player', id },
      });
    }
  }

  burstTire(vehicle: Vehicle, wheel: number): void {
    if (!Number.isInteger(wheel) || wheel < 0 || wheel > 3) return;
    vehicle.tires |= 1 << wheel;
    vehicle.awake = true;
  }

  rewind(vehicle: Vehicle, viewTick: number): VehicleState | undefined {
    if (!Number.isInteger(viewTick) || viewTick < 0) return undefined;
    const slot = viewTick % VEHICLE_HISTORY_TICKS;
    if (vehicle.historyTick[slot] !== viewTick) return undefined;
    return vehicle.history[slot];
  }

  near(x: number, z: number, radius: number): readonly Vehicle[] {
    const out = this.nearOut;
    out.length = 0;
    const radiusSq = radius * radius;
    for (const vehicle of this.world.vehicles.values()) {
      const dx = vehicle.state.x - x;
      const dz = vehicle.state.z - z;
      if (dx * dx + dz * dz <= radiusSq) out.push(vehicle);
    }
    return out;
  }

  /**
   * Ein NPC-Fahrzeug wird Spielerfahrzeug (Kurzschließen, nach traffic.release). Ein voll
   * simuliertes behält sein Fahrzeug, ein geparktes entsteht an seiner Stelle neu.
   */
  adopt(npc: number): Vehicle | undefined {
    const store = this.world.npcs;
    if (!Number.isInteger(npc) || npc < 0 || npc >= store.capacity) return undefined;
    const simulatedId = store.vehicle[npc] ?? 0;
    const simulated = simulatedId !== 0 ? this.world.vehicles.get(simulatedId) : undefined;
    if (simulated) {
      if (simulated.origin !== 'npc') return simulated.origin === 'taken' ? simulated : undefined;
      if (simulated.def.cls !== 'civil') return undefined;
      // Ab jetzt ein Spielerfahrzeug: Es zählt zur Obergrenze und braucht einen Sicht-Platz.
      if (!this.playerRoom()) return undefined;
      simulated.origin = 'taken';
      simulated.npc = -1;
      simulated.visSlot = this.takeSlot();
      this.interest.refreshVehicle(simulated);
      return simulated;
    }
    const model = store.model[npc];
    if (!isVehicleModelId(model) || VEHICLES[model].cls !== 'civil') return undefined;
    const pos = { x: store.x[npc] ?? NaN, y: store.y[npc] ?? NaN, z: store.z[npc] ?? NaN };
    const yaw = Math.round((store.yaw[npc] ?? 0) * UNITS_PER_RADIAN) & 0xffff;
    return this.spawn(model, pos, yaw, 'taken', { paint: store.paint[npc] ?? 0 });
  }

  /**
   * Setzt die Figur auf einen freien Sitz, ohne Interact (street nach dem Kurzschließen, 4.6).
   * Dieselben Folgen wie beim Einsteigen. false, wenn Figur, Sitz oder Fahrzeug nicht passen.
   */
  board(player: Player, vehicle: Vehicle, seat: number): boolean {
    if (this.world.players.get(player.id) !== player || player.detached) return false;
    if (this.world.vehicles.get(vehicle.id) !== vehicle) return false;
    if (player.mount !== null) return false;
    if (this.life && this.life.statusOf(player) !== PlayerStatus.Alive) return false;
    if (!Number.isInteger(seat) || seat < 0 || seat >= Math.min(vehicle.def.seats, VEHICLE_SEATS)) {
      return false;
    }
    if (vehicle.seats[seat] !== 0 || vehicle.locked || vehicle.health <= 0) return false;
    this.enter(player, vehicle, seat);
    return true;
  }

  /**
   * Ersetzt den Zustand nach einem Stoß (collisions). Ein ungültiger Zustand wird nie
   * übernommen. Historie dieses Ticks und Sitze der Insassen folgen.
   */
  replaceState(vehicle: Vehicle, state: VehicleState): boolean {
    if (!isValidVehicleState(state)) return false;
    vehicle.state = state;
    vehicle.lastValid = state;
    vehicle.awake = true;
    this.stillTicks.delete(vehicle.id);
    const tick = this.world.tick;
    const slot = tick % VEHICLE_HISTORY_TICKS;
    if (vehicle.historyTick[slot] === tick) vehicle.history[slot] = state;
    this.seatOccupants(vehicle);
    return true;
  }

  /** Fahrer mit Status Alive und Verbindung, sonst undefined (dann rollt das Fahrzeug aus). */
  driverOf(vehicle: Vehicle): Player | undefined {
    const id = vehicle.seats[0]!;
    if (id === 0) return undefined;
    const player = this.world.players.get(id);
    if (!player || !player.connected) return undefined;
    if (player.comp.life?.status !== PlayerStatus.Alive) return undefined;
    return player;
  }

  /**
   * Gehört das Fahrzeug dem Spieler oder seinem Team, ist es Diebesgut seines Teams oder ein
   * Dienstwagen für einen Polizisten? Diebesgut fährt nur das Team des Diebs (4.6).
   */
  isMine(player: Player, vehicle: Vehicle): boolean {
    const loot = vehicle.loot;
    if (loot !== null) {
      if (loot.thief === player.id) return true;
      return (
        loot.team.party !== 0 &&
        loot.team.faction === player.faction &&
        loot.team.party === player.party
      );
    }
    if (vehicle.owner !== 0 && vehicle.owner === player.id) return true;
    const team = vehicle.team;
    if (
      team !== null &&
      team.party !== 0 &&
      team.faction === player.faction &&
      team.party === player.party
    ) {
      return true;
    }
    return vehicle.origin === 'service' && player.faction === Faction.Police;
  }

  // -------------------------------------------------------------------------
  // Tick
  // -------------------------------------------------------------------------

  tick(tick: number): void {
    const world = this.world;
    // (1) Ausstiege, vor dem Schritt: Wer aussteigt, fährt in diesem Tick nicht mehr mit.
    this.updateExits(tick);
    const rain = this.env?.rain() ?? 0;
    // Nach dem Ende der Runde steht alles (docs/design/M5.md 4.10, M4 4.2).
    const phase = this.round?.phase();
    const stopped = phase === RoundPhase.Ended || phase === RoundPhase.Aborted;
    const waterY = world.level.waterY;
    const slot = tick % VEHICLE_HISTORY_TICKS;
    for (const vehicle of world.vehicles.values()) {
      if (!vehicle.awake && !stopped && vehicle.seats[0] !== 0 && this.driverOf(vehicle)) {
        // Ein Fahrer kam zurück (Reconnect) oder wurde wieder handlungsfähig.
        vehicle.awake = true;
      }
      if (vehicle.awake) {
        if (stopped) {
          vehicle.state = { ...vehicle.state, vx: 0, vy: 0, vz: 0, wx: 0, wy: 0, wz: 0 };
          vehicle.awake = false;
        } else {
          this.step(vehicle, rain);
        }
      }
      // (3) Historie für alle Fahrzeuge: Auch ein geparktes muss ein Schuss zurückgespult treffen.
      vehicle.history[slot] = vehicle.state;
      vehicle.historyTick[slot] = tick;
      if (vehicle.awake) {
        // (5) Insassen an den Sitz setzen.
        this.seatOccupants(vehicle);
        // (6) Wasser.
        if (waterY !== undefined && vehicle.state.y < waterY - WATER_DEPTH) {
          this.drown(vehicle);
        } else if (
          (vehicle.state.flags & 0xf) !== 0 &&
          (waterY === undefined || vehicle.state.y >= waterY)
        ) {
          this.lastDry.set(vehicle.id, vehicle.state);
        }
      }
      if (this.hasOccupant(vehicle)) vehicle.lastUsedTick = tick;
    }
    // (7) Abräumen.
    if (!stopped && tick % CLEAR_INTERVAL_TICKS === 0) this.clearUp(tick);
  }

  writeSelf(player: Player, out: SelfState): void {
    const ride = player.comp.ride;
    const vehicle = this.vehicleOf(player);
    if (!vehicle || player.mount === null) {
      ride.seat = null;
      ride.drive = null;
      return;
    }
    this.ref.id = vehicle.id;
    const handle = this.interest.handleOfRef(player, this.ref);
    // Ohne Handle kennt der Client das Fahrzeug nicht: Dann bleibt es bei Self.State (Sitz).
    if (handle === 0) return;
    let flags = 0;
    if (this.isMine(player, vehicle)) flags |= SeatFlag.Mine;
    if (vehicle.loot !== null) flags |= SeatFlag.Loot;
    if (vehicle.siren) flags |= SeatFlag.Siren;
    const seatIndex = player.mount.seat;
    let seat = ride.seat;
    if (
      seat === null ||
      seat.vehicle !== handle ||
      seat.seat !== seatIndex ||
      seat.model !== vehicle.def.id ||
      seat.flags !== flags
    ) {
      seat = { vehicle: handle, seat: seatIndex, model: vehicle.def.id, flags };
      ride.seat = seat;
    }
    out.seat = seat;
    if (seatIndex !== 0) {
      ride.drive = null;
      return;
    }
    const health = Math.max(0, Math.min(100, Math.ceil(vehicle.health)));
    let drive = ride.drive;
    if (
      drive === null ||
      drive.state !== vehicle.state ||
      drive.health !== health ||
      drive.tires !== vehicle.tires
    ) {
      drive = { state: vehicle.state, health, tires: vehicle.tires };
      ride.drive = drive;
    }
    out.drive = drive;
  }

  writeVehicle(viewer: Player, vehicle: Vehicle, out: VehicleEntity): void {
    out.speed = forwardSpeedOf(vehicle.state);
    out.steer = vehicle.state.steer;
    out.paint = vehicle.paint & 15;
    out.flat = vehicle.tires & 15;
    out.damage = vehicleDamageStage(vehicle.def, vehicle.health);
    out.light = vehicle.health > 0 && this.driverOf(vehicle) !== undefined && this.dark();
    out.mine = this.isMine(viewer, vehicle);
    // Shard-IDs: net übersetzt sie in Handles des Betrachters.
    out.seats[0] = vehicle.seats[0] ?? 0;
    out.seats[1] = vehicle.seats[1] ?? 0;
    out.seats[2] = vehicle.seats[2] ?? 0;
    out.seats[3] = vehicle.seats[3] ?? 0;
  }

  // -------------------------------------------------------------------------
  // Schritt, Wasser, Abräumen
  // -------------------------------------------------------------------------

  private step(vehicle: Vehicle, rain: number): void {
    const world = this.world;
    const limits = world.limits.vehicle;
    const driver = this.driverOf(vehicle);
    const input =
      driver !== undefined && vehicle.health > 0
        ? vehicleInput(driver.input)
        : NEUTRAL_VEHICLE_INPUT;
    const mods = vehicleMods(vehicle.def, vehicle.health, vehicle.tires, rain);
    const next = world.sim.stepVehicle(vehicle.state, input, vehicle.def, mods);
    if (isValidVehicleState(next) && this.inBounds(next)) {
      vehicle.state = next;
      vehicle.lastValid = next;
    } else {
      // Zurück auf den letzten gültigen Zustand, ohne Tempo: nie ein Sprung nach vorn.
      vehicle.state = { ...vehicle.lastValid, vx: 0, vy: 0, vz: 0, wx: 0, wy: 0, wz: 0 };
      world.stats.add('vehicle_state_invalid');
    }
    if (driver === undefined && speedOf(vehicle.state) < limits.sleepSpeed) {
      const still = (this.stillTicks.get(vehicle.id) ?? 0) + 1;
      if (still >= limits.sleepTicks) {
        vehicle.awake = false;
        this.stillTicks.delete(vehicle.id);
      } else {
        this.stillTicks.set(vehicle.id, still);
      }
    } else {
      this.stillTicks.delete(vehicle.id);
    }
  }

  /** Innerhalb der Grenzen des Levels (waagerecht) und über killY. */
  private inBounds(state: VehicleState): boolean {
    const level = this.world.level;
    if (state.y < level.killY) return false;
    const bounds = level.bounds;
    if (bounds === undefined) return true;
    return (
      Math.abs(state.x - bounds.center[0]) <= bounds.halfExtents[0] &&
      Math.abs(state.z - bounds.center[2]) <= bounds.halfExtents[2]
    );
  }

  /** Insassen werden nicht als Figur simuliert: Ihre Lage ist der Sitz. */
  private seatOccupants(vehicle: Vehicle): void {
    for (let seat = 0; seat < VEHICLE_SEATS; seat++) {
      const id = vehicle.seats[seat]!;
      if (id === 0) continue;
      const player = this.world.players.get(id);
      if (player?.mount?.vehicle === vehicle.id) this.movement.mount(player, vehicle, seat);
    }
  }

  private hasOccupant(vehicle: Vehicle): boolean {
    for (const id of vehicle.seats) if (id !== 0) return true;
    return false;
  }

  /**
   * Fahrzeug im Wasser (4.2 Schritt 6): Es wird zum Wrack, die Insassen kommen an Land heraus,
   * wo das Fahrzeug zuletzt stand. Nie an einen Spawn (Abschnitt 7: Wasser als Fluchtweg).
   */
  private drown(vehicle: Vehicle): void {
    if (vehicle.health > 0) this.applyDamage(vehicle, vehicle.health, 'water');
    if (!this.hasOccupant(vehicle)) return;
    for (const player of [...this.occupants(vehicle)]) this.eject(player, 'water');
  }

  /** Abräumen (4.2): Wracks, verlassene Fahrzeuge, Sperrflächen. */
  private clearUp(tick: number): void {
    const limits = this.world.limits.vehicle;
    const list = this.evict;
    list.length = 0;
    for (const vehicle of this.world.vehicles.values()) {
      // NPC-Fahrzeuge räumt traffic, Sperren ptools. Diebesgut und gesperrte Fahrzeuge hängen an
      // einer Buchung: Sie verfallen nur über street.
      if (vehicle.origin === 'npc' || vehicle.origin === 'block') continue;
      if (vehicle.loot !== null || vehicle.locked || this.hasOccupant(vehicle)) continue;
      const wrecked = this.wreckedAt.get(vehicle.id);
      if (wrecked !== undefined && tick - wrecked >= limits.wreckClearTicks) {
        list.push(vehicle);
        continue;
      }
      const empty = tick - vehicle.lastUsedTick;
      if (empty >= limits.blockedClearTicks && this.inBlockedArea(vehicle)) {
        list.push(vehicle);
        continue;
      }
      if (empty >= limits.emptyClearTicks && !this.teamNear(vehicle, limits.emptyTeamRange)) {
        list.push(vehicle);
      }
    }
    for (const vehicle of list) this.despawn(vehicle);
    list.length = 0;
  }

  /**
   * Sperrflächen (4.2): Garagen-Ausfahrt, Schutzzone, 15 m um einen der 6 Extraction-Punkte und
   * die Stelle einer Straßensperre.
   */
  inBlockedArea(vehicle: Vehicle): boolean {
    const { x, y, z } = vehicle.state;
    for (const garage of this.garageObjects) {
      const pad = garage.def.pad.position;
      const dx = pad.x - x;
      const dz = pad.z - z;
      if (dx * dx + dz * dz <= GARAGE_PAD_RANGE * GARAGE_PAD_RANGE) return true;
    }
    const point = this.scratchA;
    point.x = x;
    point.y = y;
    point.z = z;
    for (const zone of this.world.level.safeZones ?? []) if (inZone(zone, point)) return true;
    if (this.extraction?.near(x, z, this.world.limits.vehicle.extractionBlockRange)) return true;
    for (const other of this.world.vehicles.values()) {
      if (other === vehicle || other.origin !== 'block') continue;
      const dx = other.state.x - x;
      const dz = other.state.z - z;
      if (dx * dx + dz * dz <= BLOCK_SITE_RANGE * BLOCK_SITE_RANGE) return true;
    }
    return false;
  }

  /** Steht der Besitzer oder ein Mitglied seines Teams im Umkreis? */
  private teamNear(vehicle: Vehicle, range: number): boolean {
    const team = vehicle.team;
    for (const player of this.movement.near(vehicle.state.x, vehicle.state.z, range)) {
      if (player.id === vehicle.owner) return true;
      if (
        team !== null &&
        team.party !== 0 &&
        team.faction === player.faction &&
        team.party === player.party
      ) {
        return true;
      }
    }
    return false;
  }

  private countNpc(): number {
    let count = 0;
    for (const vehicle of this.world.vehicles.values()) if (vehicle.origin === 'npc') count++;
    return count;
  }

  /** Platz für ein weiteres Spielerfahrzeug, notfalls weicht das am längsten leere. */
  private playerRoom(): boolean {
    let players = 0;
    for (const vehicle of this.world.vehicles.values()) if (vehicle.origin !== 'npc') players++;
    return players < this.world.limits.vehicle.maxPlayerVehicles || this.evictLongestEmpty();
  }

  /** Bei voller Obergrenze weicht das am längsten leere Spielerfahrzeug. */
  private evictLongestEmpty(): boolean {
    let oldest: Vehicle | undefined;
    for (const vehicle of this.world.vehicles.values()) {
      if (vehicle.origin === 'npc' || vehicle.origin === 'block') continue;
      if (vehicle.loot !== null || vehicle.locked || this.hasOccupant(vehicle)) continue;
      if (oldest === undefined || vehicle.lastUsedTick < oldest.lastUsedTick) oldest = vehicle;
    }
    if (oldest === undefined) return false;
    this.despawn(oldest);
    return true;
  }

  private dark(): boolean {
    const tick = this.world.tick;
    if (this.lightTick !== tick) {
      this.lightTick = tick;
      const env = this.env?.current();
      this.lightsOn = env !== undefined && nightQ8(dayPhaseAt(env, tick)) > HEADLIGHT_Q8;
    }
    return this.lightsOn;
  }

  // -------------------------------------------------------------------------
  // Ein- und Aussteigen
  // -------------------------------------------------------------------------

  /**
   * Neue Flanke von Interact im Fahrzeug: Im nächsten Tick versucht der Server den Ausstieg. Ein
   * Tick Abstand, damit dieselbe Flanke nicht zugleich eine Interaktion zu Fuß beginnt.
   */
  private updateExits(tick: number): void {
    for (const player of this.world.players.values()) {
      const ride = player.comp.ride;
      const pressed = (player.input.buttons & Button.Interact) !== 0;
      const edge = pressed && !ride.held;
      ride.held = pressed;
      if (player.mount === null) {
        ride.exitTick = -1;
        continue;
      }
      if (ride.exitTick === tick) {
        ride.exitTick = -1;
        this.tryExit(player);
      } else if (edge) {
        ride.exitTick = tick + 1;
      }
    }
  }

  private tryExit(player: Player): void {
    const mount = player.mount;
    if (mount === null) return;
    const vehicle = this.world.vehicles.get(mount.vehicle);
    if (!vehicle) {
      this.eject(player, 'despawn');
      return;
    }
    // Betäubt, gefesselt oder tot steigt niemand selbst aus.
    if (this.life && this.life.statusOf(player) !== PlayerStatus.Alive) return;
    if (speedOf(vehicle.state) > this.world.limits.vehicle.exitMaxSpeed) return;
    const at = this.exitPoint(vehicle.state, vehicle.def, mount.seat);
    if (at === null) {
      // Kein freier Punkt (Wand, Wasser): Die Figur bleibt sitzen.
      this.world.telemetry.emit({
        type: 'vehicle_exit_denied',
        tick: this.world.tick,
        uid: player.uid,
        vehicle: vehicle.id,
      });
      return;
    }
    this.leave(player, vehicle, mount.seat, at);
  }

  private leave(player: Player, vehicle: Vehicle, seat: number, at: Vec3): void {
    if (vehicle.seats[seat] === player.id) vehicle.seats[seat] = 0;
    vehicle.lastUsedTick = this.world.tick;
    // Ohne Fahrer rollt es aus und schläft danach ein.
    vehicle.awake = true;
    this.movement.unmount(player, at, player.input.yaw);
    this.afterLeave(player);
  }

  private afterLeave(player: Player): void {
    const ride = player.comp.ride as RideState | undefined;
    if (ride) {
      ride.exitTick = -1;
      ride.seat = null;
      ride.drive = null;
    }
    // Wer die Welt schon verlassen hat (onLeave), bekommt keinen Datensatz mehr.
    if (this.world.players.get(player.id) !== player) return;
    // Voller Datensatz für alle Beobachter, kein Delta über den Wechsel hinweg (8.4 Regel 3).
    this.interest.refresh(player);
    this.heat?.onSeat(player, null);
  }

  /**
   * Sucht den Ausstiegspunkt (4.2): Türseite des Sitzes, andere Seite, Heck, Dach. Ein Punkt
   * gilt nur, wenn der Figur-Quader vom Sitz aus frei dorthin kommt (castBox), er nicht in
   * Geometrie liegt, eine gültige Sichtbarkeits-Zelle und festen Boden über dem Wasser hat. So
   * steigt niemand durch eine Wand aus, an der er geparkt hat.
   */
  exitPoint(state: VehicleState, def: VehicleDef, seat: number): Vec3 | null {
    const local = def.seatPos[seat] ?? def.seatPos[0];
    if (local === undefined || !isValidVehicleState(state)) return null;
    const side = local.x < 0 ? -1 : 1;
    const outX = def.half.x + EXIT_GAP;
    const start = vehicleToWorld(state, local.x, 0, local.z, this.scratchA);
    const startX = start.x;
    const startY = start.y;
    const startZ = start.z;
    const candidates: readonly (readonly [number, number])[] = [
      [side * outX, local.z],
      [-side * outX, local.z],
      [0, -(def.half.z + EXIT_GAP)],
    ];
    for (const [lx, lz] of candidates) {
      const to = vehicleToWorld(state, lx, 0, lz, this.scratchB);
      const feet = this.sideExit(startX, startY, startZ, to.x, to.y, to.z);
      if (feet !== null) return feet;
    }
    return this.roofExit(state, def, startX, startY, startZ, local.z);
  }

  private sideExit(
    sx: number,
    sy: number,
    sz: number,
    tx: number,
    ty: number,
    tz: number,
  ): Vec3 | null {
    const world = this.world;
    const sim = world.sim;
    const dx = tx - sx;
    const dz = tz - sz;
    const length = Math.hypot(dx, dz);
    if (length > 0) {
      const center = { x: sx, y: sy + EXIT_LIFT, z: sz };
      // Beginnt der Quader schon in Geometrie, ist die Distanz 0: auch dann kein Ausstieg.
      const hit = sim.castBox(center, EXIT_HALF, IDENTITY, dx / length, 0, dz / length, length);
      if (hit !== null) return null;
    }
    const probeY = ty + GROUND_PROBE;
    const ground = sim.raycast(tx, probeY, tz, 0, -1, 0, GROUND_PROBE + GROUND_DROP);
    if (ground === null || ground.surface === Surface.Water) return null;
    const y = probeY - ground.distance + FEET_LIFT;
    const waterY = world.level.waterY;
    if (waterY !== undefined && y < waterY) return null;
    return this.validFeet(tx, y, tz);
  }

  private roofExit(
    state: VehicleState,
    def: VehicleDef,
    sx: number,
    sy: number,
    sz: number,
    seatZ: number,
  ): Vec3 | null {
    const roof = vehicleToWorld(state, 0, 2 * def.half.y + ROOF_LIFT, seatZ, this.scratchB);
    const dx = roof.x - sx;
    const dy = roof.y - sy;
    const dz = roof.z - sz;
    const length = Math.sqrt(dx * dx + dy * dy + dz * dz);
    if (!(length > 0)) return null;
    const center = { x: sx, y: sy + EXIT_LIFT, z: sz };
    const hit = this.world.sim.castBox(
      center,
      EXIT_HALF,
      IDENTITY,
      dx / length,
      dy / length,
      dz / length,
      length,
    );
    if (hit !== null) return null;
    return this.validFeet(roof.x, roof.y, roof.z);
  }

  private validFeet(x: number, y: number, z: number): Vec3 | null {
    const world = this.world;
    if (!Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(z)) return null;
    if (world.sim.isInsideGeometry(x, y, z)) return null;
    if (world.pvs.cellOf(x, y, z) < 0) return null;
    return { x, y, z };
  }

  /**
   * Sitz, den player jetzt einnehmen darf, 'street' für ein fremdes Fahrzeug ohne Insassen
   * (Kurzschließen, Sicherstellen) oder der Grund der Ablehnung. Ändert nichts.
   */
  enterPlan(player: Player, vehicle: Vehicle): number | 'street' | DenyReason {
    if (this.world.vehicles.get(vehicle.id) !== vehicle) return 'target';
    if (player.mount !== null) return 'state';
    if (this.life && this.life.statusOf(player) !== PlayerStatus.Alive) return 'state';
    let occupied = false;
    for (const id of vehicle.seats) {
      if (id === 0) continue;
      occupied = true;
      const occupant = this.world.players.get(id);
      // Zusteigen nur im eigenen Team: Sonst hinge man Fremden Heat an oder fände Schutz.
      if (occupant === undefined || !rideTogether(player, occupant)) return 'state';
    }
    const cls = vehicle.def.cls;
    // Sperre und Lkw betritt niemand, auch nicht über street (kein Sitz, keine Tür).
    if (cls !== 'civil' && cls !== 'police') return 'target';
    // Kurzschließen und Sicherstellen gibt es nur an zivilen Fahrzeugen (4.6).
    if (!occupied && !this.isMine(player, vehicle)) return cls === 'civil' ? 'street' : 'target';
    // Klasse aus dem Ticket: Polizei nur Modell 5, Crew nur zivile Modelle.
    if (cls === 'police' ? player.faction !== Faction.Police : cls !== 'civil') return 'target';
    if (cls === 'civil' && player.faction !== Faction.Crew) return 'target';
    if (vehicle.loot !== null && !this.isMine(player, vehicle)) return 'state';
    if (vehicle.locked || vehicle.health <= 0) return 'state';
    if (speedOf(vehicle.state) > this.world.limits.vehicle.enterMaxSpeed) return 'state';
    // Der Fahrersitz geht zuerst weg.
    for (let seat = 0; seat < vehicle.def.seats && seat < VEHICLE_SEATS; seat++) {
      if (vehicle.seats[seat] === 0) return seat;
    }
    return 'state';
  }

  private beginVehicle(player: Player, target: InteractTarget): InteractStart | InteractDenied {
    if (isPlayerTarget(target) || target.kind !== 'vehicle') return { denied: 'target' };
    const plan = this.enterPlan(player, target.vehicle);
    const mode: VehicleMode | null =
      typeof plan === 'number' ? 'enter' : plan === 'street' ? 'street' : null;
    const ride = player.comp.ride;
    const tick = this.world.tick;
    const continuing =
      ride.mode !== null &&
      ride.modeVehicle === target.vehicle.id &&
      ride.modeTick >= tick - 1 &&
      ride.modeTick <= tick;
    // Die Lage hat sich mitten in der Interaktion geändert: Sie endet, statt umzuschlagen.
    if (continuing && mode !== ride.mode) return { denied: 'state' };
    if (mode === null) {
      ride.mode = null;
      return { denied: plan as DenyReason };
    }
    ride.mode = mode;
    ride.modeVehicle = target.vehicle.id;
    ride.modeTick = tick;
    if (mode === 'street') return this.street ? this.street.begin(player, target) : STREET_MISSING;
    const limits = this.world.limits.vehicle;
    return { ticks: limits.enterTicks, activity: Activity.Open, range: limits.doorRange };
  }

  private completeVehicle(player: Player, target: InteractTarget): void {
    if (isPlayerTarget(target) || target.kind !== 'vehicle') return;
    const ride = player.comp.ride;
    const mode = ride.mode;
    ride.mode = null;
    if (mode === 'street') {
      this.street?.complete(player, target);
      return;
    }
    if (mode !== 'enter') return;
    // Zwei Figuren können im selben Tick fertig werden: alles neu prüfen, der Sitz kann weg sein.
    const seat = this.enterPlan(player, target.vehicle);
    if (typeof seat !== 'number') return;
    this.enter(player, target.vehicle, seat);
  }

  private cancelVehicle(player: Player, target: InteractTarget, reason: CancelReason): void {
    const ride = player.comp.ride;
    const mode = ride.mode;
    ride.mode = null;
    if (mode === 'street' && !isPlayerTarget(target) && target.kind === 'vehicle') {
      this.street?.cancel?.(player, target, reason);
    }
  }

  private vehicleAimPoint(player: Player, target: InteractTarget): Vec3 {
    if (isPlayerTarget(target)) return target.state;
    if (target.kind !== 'vehicle') return target.position;
    const vehicle = target.vehicle;
    if (player.comp.ride.mode === 'street' && this.street?.aimPoint) {
      return this.street.aimPoint(player, target);
    }
    const plan = this.enterPlan(player, vehicle);
    const seat = typeof plan === 'number' ? plan : 0;
    if (vehicle.def.seats === 0) return target.position;
    const door = doorPosition(vehicle.state, vehicle.def, seat);
    const aim = this.aim;
    aim.x = door.x;
    aim.y = door.y;
    aim.z = door.z;
    return aim;
  }

  private enter(player: Player, vehicle: Vehicle, seat: number): void {
    const world = this.world;
    vehicle.seats[seat] = player.id;
    vehicle.lastUsedTick = world.tick;
    vehicle.awake = true;
    this.stillTicks.delete(vehicle.id);
    this.movement.mount(player, vehicle, seat);
    const ride = player.comp.ride;
    ride.exitTick = -1;
    // Voller Datensatz für Figur und Fahrzeug (8.4 Regel 3): Einsteigen ist kein Verschwinden.
    this.interest.refresh(player);
    this.interest.refreshVehicle(vehicle);
    // Kapitel 6: Wer einsteigt, verliert den Spawn-Schutz.
    this.life?.endProtection(player);
    this.heat?.onSeat(player, vehicle);
    world.telemetry.emit({
      type: 'vehicle_enter',
      tick: world.tick,
      uid: player.uid,
      vehicle: vehicle.id,
      seat,
    });
  }

  // -------------------------------------------------------------------------
  // Garage (CallVehicle)
  // -------------------------------------------------------------------------

  private callVehicle(player: Player, garageId: number, model: number): ActionCode {
    const world = this.world;
    if (player.mount !== null || !this.mayCall(player)) return ActionError.InvalidState;
    if (this.interact.busy(player)) return ActionError.Busy;
    // Nur eine Garage, die dieser Client gerade übertragen bekommt: Eine geratene ID ist nichts.
    const target = this.interest.resolve(player, garageId);
    if (target === undefined || isPlayerTarget(target) || target.kind !== 'garage') {
      return ActionError.Denied;
    }
    const garage = target;
    if (!isVehicleModelId(model) || !this.mayCallModel(player, garage, model)) {
      return ActionError.Denied;
    }
    const record = this.garages.get(player.uid);
    if (record !== undefined && world.tick < record.readyTick) return ActionError.Cooldown;
    const old = record ? world.vehicles.get(record.vehicle) : undefined;
    if (old !== undefined && this.hasOccupant(old)) return ActionError.Denied;
    if (!this.padFree(VEHICLES[model], garage, old)) return ActionError.Unavailable;
    const limits = world.limits.vehicle;
    const denied = this.interact.startAction(
      player,
      garage,
      { ticks: limits.garageTicks, activity: Activity.Open, range: limits.garageRange },
      () => this.finishCall(player, garage, model),
    );
    if (denied === null) return ACTION_OK;
    if (denied === 'busy') return ActionError.Busy;
    if (denied === 'state') return ActionError.InvalidState;
    return ActionError.Denied;
  }

  private mayCall(player: Player): boolean {
    if (this.life && this.life.statusOf(player) !== PlayerStatus.Alive) return false;
    return this.interact.canAct(player);
  }

  /** Modell 5 nur für Polizei an einer Polizei-Garage, 1 und 2 nur mit SKU an einer Crew-Garage. */
  private mayCallModel(player: Player, garage: GarageObject, model: VehicleModelId): boolean {
    if (model === 5) {
      return player.faction === Faction.Police && garage.def.type === GarageType.Police;
    }
    if (model !== 1 && model !== 2) return false;
    if (player.faction !== Faction.Crew || garage.def.type !== GarageType.Crew) return false;
    return ((this.skus.get(player.uid) ?? 0) & (1 << model)) !== 0;
  }

  /** Stellplatz frei von Figuren und Fahrzeugen (das eigene alte Fahrzeug verschwindet ohnehin). */
  private padFree(def: VehicleDef, garage: GarageObject, old: Vehicle | undefined): boolean {
    const pad = garage.def.pad.position;
    const obb = vehicleObb(vehicleSpawn(pad, garage.def.yaw), def);
    for (const other of this.near(pad.x, pad.z, PAD_SEARCH)) {
      if (other === old) continue;
      if (obbsOverlap(obb, vehicleObb(other.state, other.def))) return false;
    }
    const state = vehicleSpawn(pad, garage.def.yaw);
    for (const figure of this.movement.near(pad.x, pad.z, PAD_SEARCH)) {
      if (figure.detached || figure.mount !== null) continue;
      if (figureInVehicle(state, def, figure.state, BODY.halfWidth, this.scratchA)) return false;
    }
    return true;
  }

  /** Die 60 Ticks sind um: alles erneut prüfen, dann das alte Fahrzeug fort und das neue hin. */
  private finishCall(player: Player, garage: GarageObject, model: VehicleModelId): void {
    const world = this.world;
    if (world.players.get(player.id) !== player || player.mount !== null) return;
    if (!this.mayCallModel(player, garage, model)) return;
    const record = this.garages.get(player.uid);
    if (record !== undefined && world.tick < record.readyTick) return;
    const old = record ? world.vehicles.get(record.vehicle) : undefined;
    if (old !== undefined && this.hasOccupant(old)) return;
    if (!this.padFree(VEHICLES[model], garage, old)) return;
    if (old !== undefined) this.despawn(old);
    const origin: VehicleOrigin = player.faction === Faction.Police ? 'service' : 'owned';
    const vehicle = this.spawn(model, garage.def.pad.position, garage.def.yaw, origin);
    if (!vehicle) return;
    vehicle.owner = player.id;
    vehicle.team = { faction: player.faction, party: player.party };
    // Keine Buchung: Der Besitz geht nie verloren (Kapitel 3), nur die Abklingzeit gilt.
    this.garages.set(player.uid, {
      vehicle: vehicle.id,
      readyTick: world.tick + world.limits.vehicle.garageCooldownTicks,
    });
    world.telemetry.emit({
      type: 'garage_call',
      tick: world.tick,
      uid: player.uid,
      garage: garage.id,
      model,
    });
  }

  private takeSlot(): number {
    for (let i = 0; i < VEHICLE_SLOTS; i++) {
      if (this.slotUsed[i] === 0) {
        this.slotUsed[i] = 1;
        return VEHICLE_SLOT_BASE + i;
      }
    }
    return -1;
  }
}

/** Ohne street gibt es kein Kurzschließen und kein Sicherstellen. */
const STREET_MISSING: InteractDenied = Object.freeze({ denied: 'handler' });

/**
 * Dürfen a und b zusammen fahren? Crew nur im selben Team, Polizisten immer miteinander (der
 * Dienstwagen gehört der ganzen Wache).
 */
export function rideTogether(a: Player, b: Player): boolean {
  if (a.faction === Faction.Police && b.faction === Faction.Police) return a !== b;
  return sameTeam(a, b);
}

/** Lokaler Punkt eines Fahrzeugs (Ursprung Bodenpunkt) in Weltkoordinaten, ohne Allokation. */
export function vehicleToWorld(
  state: VehicleState,
  lx: number,
  ly: number,
  lz: number,
  out: MutablePoint,
): MutablePoint {
  const { qx, qy, qz, qw } = state;
  const cx = qy * lz - qz * ly + qw * lx;
  const cy = qz * lx - qx * lz + qw * ly;
  const cz = qx * ly - qy * lx + qw * lz;
  out.x = state.x + lx + 2 * (qy * cz - qz * cy);
  out.y = state.y + ly + 2 * (qz * cx - qx * cz);
  out.z = state.z + lz + 2 * (qx * cy - qy * cx);
  return out;
}

/** Weltpunkt im Koordinatensystem des Fahrzeugs (Ursprung Bodenpunkt), ohne Allokation. */
export function worldToVehicle(
  state: VehicleState,
  wx: number,
  wy: number,
  wz: number,
  out: MutablePoint,
): MutablePoint {
  const vx = wx - state.x;
  const vy = wy - state.y;
  const vz = wz - state.z;
  // Rückwärts drehen: konjugierte Quaternion.
  const ix = -state.qx;
  const iy = -state.qy;
  const iz = -state.qz;
  const iw = state.qw;
  const cx = iy * vz - iz * vy + iw * vx;
  const cy = iz * vx - ix * vz + iw * vy;
  const cz = ix * vy - iy * vx + iw * vz;
  out.x = vx + 2 * (iy * cz - iz * cy);
  out.y = vy + 2 * (iz * cx - ix * cz);
  out.z = vz + 2 * (ix * cy - iy * cx);
  return out;
}

/** Fahrtrichtung eines Fahrzeugs in Protokoll-Einheiten (65536 = 360°, 0 = +Z). */
export function vehicleYaw(state: VehicleState): number {
  const fx = 2 * (state.qx * state.qz + state.qw * state.qy);
  const fz = 1 - 2 * (state.qx * state.qx + state.qy * state.qy);
  return Math.round(Math.atan2(fx, fz) * UNITS_PER_RADIAN) & 0xffff;
}

/**
 * Liegt der Körper einer Figur (Fußpunkt feet, 1,8 m hoch, Radius margin) im Quader des
 * Fahrzeugs? Liefert dann die lokale Lage in out (x seitlich, z längs), sonst null.
 */
export function figureInVehicle(
  state: VehicleState,
  def: VehicleDef,
  feet: Vec3,
  margin: number,
  out: MutablePoint,
): MutablePoint | null {
  const local = worldToVehicle(state, feet.x, feet.y, feet.z, out);
  if (Math.abs(local.x) >= def.half.x + margin) return null;
  if (Math.abs(local.z) >= def.half.z + margin) return null;
  if (local.y >= 2 * def.half.y || local.y + 2 * BODY.halfHeight <= 0) return null;
  return local;
}

/** Hilfstyp für Tests und collisions: ein Verweis auf ein Fahrzeug als Zeuge oder Ziel. */
export function vehicleRef(vehicle: Vehicle): EntityRef {
  return { kind: 'vehicle', id: vehicle.id };
}
