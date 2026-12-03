import {
  Activity,
  BookingCode,
  BookingOp,
  CrimeKind,
  EventType,
  Faction,
  LootLostReason,
  MAX_HEAT,
  PlayerStatus,
  SoundKind,
  TICK_RATE,
} from '@heatrush/protocol';
import {
  VEHICLES,
  doorPosition,
  vehicleSpawn,
  type Vec3,
  type VehicleModelId,
} from '@heatrush/sim';
import { LOOT_TYPES } from '../content/loop.server';
import { districtAt } from '../content/plan/map';
import { isPortSolanoContent } from '../content/portsolano.server';
import type { LedgerOutcome } from '../ledger/types';
import { NpcFlag, NpcKind, NpcState } from '../world/npcs';
import type { Player } from '../world/player';
import type { Vehicle } from '../world/vehicle';
import type { World } from '../world/world';
import {
  isPlayerTarget,
  type BountyApi,
  type CancelReason,
  type DispatchApi,
  type HeatApi,
  type InteractDenied,
  type InteractStart,
  type InteractSystem,
  type InteractTarget,
  type InterestSystem,
  type NpcTarget,
  type PedestriansApi,
  type RoundApi,
  type SoundSystem,
  type StreetApi,
  type VehicleEntity,
  type VehicleTarget,
  type VehiclesApi,
} from './api';
import type { CarriedItem, LootSystem } from './loot';
import { PED_CHEST, type PedestriansSystem } from './pedestrians';
import { roundRunning } from './round';
import type { LeaveReason, System } from './system';
import { yawUnitsOf, type TrafficSystem } from './traffic';
import type { VehiclesSystem } from './vehicles';

/** Taschendiebstahl eines Spielers (docs/design/M5.md 4.6). */
export interface StreetState {
  /** Tick des letzten Taschendiebstahls, -1: keiner. */
  lastPickTick: number;
}

declare module '../world/player' {
  interface PlayerComponents {
    street: StreetState;
  }
}

/**
 * Grundwert eines gestohlenen Parkautos vor den sinkenden Erträgen (nur im Server, Abschnitt 7
 * "Wert vorhersagen"). Modelle ohne Eintrag lassen sich nicht stehlen.
 */
export const VEHICLE_VALUE: Readonly<Partial<Record<VehicleModelId, number>>> = Object.freeze({
  1: 1500,
  2: 3000,
  3: 2000,
  4: 6000,
});
/** Item-Art eines Fahrzeugs im Ledger: 0x100 + Modell. */
export const VEHICLE_ITEM_BASE = 0x100;
/** Kategorie vehicle im Ledger (nach den Kategorien 1 bis 5 aus M4). */
export const VEHICLE_CATEGORY = 6;
/** Beute-Art des Taschendiebstahls: Bargeld (LOOT_TYPES 1). */
export const PICK_ITEM = 1;
/** Volumen eines gestohlenen Geldbündels (0,1 l). */
const PICK_VOLUME = 1;
/** Quell-ID des Autoalarms für sound.noiseAt: außerhalb aller Objekt-IDs. */
const ALARM_SOURCE_BASE = 0x7f00_0000;

/** Was vehicles von street für leere, fremde Fahrzeuge braucht (setStreetHook, M5-D). */
interface StreetVehicleHook {
  begin(player: Player, target: VehicleTarget): InteractStart | InteractDenied;
  complete(player: Player, target: VehicleTarget): void;
  cancel?(player: Player, target: VehicleTarget, reason: CancelReason): void;
  aimPoint?(player: Player, target: VehicleTarget): Vec3;
}

/** Was bounty für die Sicherstellung eines Diebesguts auf Rädern braucht. */
export interface VehicleSeizeInfo {
  itemId: string;
  ownerUid: string;
  ownerAccount: number;
  /** Heat des letzten Fahrers aus dem Team, als er es zuletzt fuhr. */
  heat: number;
  afterPoliceKo: boolean;
  position: Vec3;
}

/** Diebesgut auf Rädern: was street zu vehicle.loot weiß, aber nicht ins Fahrzeug gehört. */
interface LootRecord {
  vehicle: Vehicle;
  /** Item-ID im Ledger (UUID), leer solange mintLoot aussteht. */
  itemId: string;
  thiefUid: string;
  thiefAccount: number;
  faction: number;
  party: number;
  /** Discord-ID des letzten Fahrers aus dem Team und seine Heat dabei. */
  driverUid: string;
  heat: number;
  afterPoliceKo: boolean;
  /** Discord-ID -> letzter Tick als Insasse (Verhaftung nach dem Aussteigen, 4.6). */
  lastSeen: Map<string, number>;
  /** Buchung, die das Fahrzeug sperrt: extract oder seize. */
  lock: 'extract' | 'seize' | null;
  mintSeq: number;
}

/** Ein laufendes oder gebuchtes Kurzschließen. */
interface Hotwire {
  player: Player;
  /** Parkauto (NPC) oder Spielerfahrzeug. */
  npc: number;
  generation: number;
  vehicle: Vehicle | null;
  district: number;
  alarm: boolean;
  opSeq: number;
}

/** Ein laufender oder gebuchter Taschendiebstahl. */
interface Pick {
  player: Player;
  npc: number;
  generation: number;
  district: number;
  value: number;
  /** Der Passant hat den Griff bemerkt (pickNoticePct): Alarm in der Telemetrie. */
  noticed: boolean;
  at: Vec3;
  opSeq: number;
}

interface Alarm {
  vehicle: Vehicle | null;
  x: number;
  y: number;
  z: number;
  until: number;
  next: number;
  source: number;
}

type Booking =
  | { kind: 'hotwire'; hotwire: Hotwire }
  | { kind: 'pick'; pick: Pick }
  | { kind: 'pickMint'; pick: Pick }
  | { kind: 'vehicleMint'; record: LootRecord };

const DENIED_BUSY: InteractDenied = Object.freeze({ denied: 'busy' });
const DENIED_STATE: InteractDenied = Object.freeze({ denied: 'state' });
const DENIED_TARGET: InteractDenied = Object.freeze({ denied: 'target' });

/**
 * System street (docs/design/M5.md 4.6): Autodiebstahl und Taschendiebstahl. Besitzt
 * vehicle.loot und player.comp.street.
 *
 * - Kurzschließen: nur Crew, an einem leeren zivilen Fahrzeug, das nicht dem eigenen Team gehört,
 *   Interact 150 Ticks an der Fahrertür. Parkautos sind NPCs (Handler npc), Spielerfahrzeuge
 *   kommen über den Handler vehicle von vehicles (beginVehicle, completeVehicle). Danach
 *   openCrime (Art 8, car:<Bezirk>). Erst nach dem Commit übernimmt der Dieb das Steuer, und nur
 *   ein Parkauto wird mit mintLoot zum Item.
 * - Taschendiebstahl: nur Crew, Handler npc, 60 Ticks, 1,5 m, Passant auf dem Plan, noch nicht
 *   bestohlen, Dieb nicht in seinem Blickfeld, Platz in CARRY. Der Passant bleibt dabei stehen
 *   (pedestrians.hold). Inhalt erst beim Abschluss, im Inventar erst nach dem Commit.
 * - Diebesgut auf Rädern fährt nur das Team des Diebs. Extraction, Sicherstellung, Verhaftung
 *   und Verfall nach 5.400 Ticks ohne Team. Jede Buchung sperrt das Fahrzeug (lock).
 */
export class StreetSystem implements StreetApi {
  readonly name = 'street';

  private world!: World;
  private vehicles!: VehiclesApi;
  private interact: InteractSystem | undefined;
  private interest: InterestSystem | undefined;
  private round: RoundApi | undefined;
  private heat: HeatApi | undefined;
  private dispatch: DispatchApi | undefined;
  private sound: SoundSystem | undefined;
  private traffic: TrafficSystem | undefined;
  private pedestrians: (PedestriansApi & Partial<PedestriansSystem>) | undefined;
  private loot: LootSystem | undefined;
  private hotwireStart!: InteractStart;
  private pickStart!: InteractStart;
  private seizeStart!: InteractStart;
  /** Diebesgut je Vehicle.id. */
  private readonly records = new Map<number, LootRecord>();
  /** Laufendes Kurzschließen und Taschendiebstahl je Player.id. */
  private readonly hotwires = new Map<number, Hotwire>();
  private readonly picks = new Map<number, Pick>();
  /** Gebuchte Kurzschlüsse, deren openCrime aussteht (Ziel bleibt reserviert). */
  private readonly booked = new Set<Hotwire>();
  private readonly bookings = new Map<number, Booking>();
  private readonly alarms: Alarm[] = [];
  /** Figuren mit der Untergrenze reportedVehicle. */
  private readonly floored = new Set<Player>();
  /** Polizisten, die gerade sicherstellen (Player.id -> Vehicle.id). */
  private readonly seizing = new Map<number, number>();
  private nextLootId = 1;
  private readonly aim = { x: 0, y: 0, z: 0 };

  init(world: World): void {
    this.world = world;
    this.vehicles = world.system<VehiclesApi>('vehicles');
    this.interact = world.findSystem<InteractSystem>('interact');
    this.interest = world.findSystem<InterestSystem>('interest');
    this.round = world.findSystem<RoundApi>('round');
    this.heat = world.findSystem<HeatApi>('heat');
    this.dispatch = world.findSystem<DispatchApi>('dispatch');
    this.sound = world.findSystem<SoundSystem>('sound');
    this.traffic = world.findSystem<TrafficSystem>('traffic');
    this.pedestrians = world.findSystem<PedestriansApi & Partial<PedestriansSystem>>('pedestrians');
    this.loot = world.findSystem<LootSystem>('loot');
    const limits = world.limits;
    this.hotwireStart = Object.freeze({
      ticks: limits.street.hotwireTicks,
      activity: Activity.Hotwire,
      range: limits.vehicle.doorRange,
    });
    this.pickStart = Object.freeze({
      ticks: limits.street.pickTicks,
      activity: Activity.Pickpocket,
      range: limits.street.pickRange,
    });
    this.seizeStart = Object.freeze({
      ticks: limits.street.seizeTicks,
      activity: Activity.Bag,
      range: limits.vehicle.doorRange,
    });
    // Spielerfahrzeuge: vehicles hat den einzigen Handler vehicle und gibt jedes leere, fremde
    // Fahrzeug an street weiter (Kurzschließen, Sicherstellen).
    const hookable = this.vehicles as VehiclesApi & {
      setStreetHook?(hook: StreetVehicleHook): void;
    };
    hookable.setStreetHook?.({
      begin: (player, target) => this.beginVehicle(player, target) ?? DENIED_STATE,
      complete: (player, target) => {
        this.completeVehicle(player, target);
      },
      cancel: (player, target, reason) => {
        this.cancelVehicle(player, target, reason);
      },
      aimPoint: (player, target) =>
        this.vehicleAim(player, target) ??
        doorPosition(target.vehicle.state, target.vehicle.def, 0),
    });
    this.interact?.register('npc', {
      begin: (player, target) => this.beginNpc(player, target),
      complete: (player, target) => this.completeNpc(player, target),
      cancel: (player, target, reason) => this.cancelNpc(player, target, reason),
      aimPoint: (player, target) => this.aimNpc(player, target),
    });
  }

  onJoin(player: Player, resumed: boolean): void {
    if (resumed) return;
    player.comp.street = { lastPickTick: -1 };
  }

  onLeave(player: Player, _reason: LeaveReason): void {
    this.dropRunning(player);
    this.seizing.delete(player.id);
    if (this.floored.delete(player)) this.heat?.setFloor(player, 'reportedVehicle', 0);
  }

  onLedger(outcome: LedgerOutcome): void {
    const booking = this.bookings.get(outcome.opSeq);
    if (!booking) return;
    this.bookings.delete(outcome.opSeq);
    switch (booking.kind) {
      case 'hotwire':
        this.hotwireBooked(booking.hotwire, outcome);
        return;
      case 'pick':
        this.pickBooked(booking.pick, outcome);
        return;
      case 'pickMint':
        this.pickMinted(booking.pick, outcome);
        return;
      case 'vehicleMint':
        this.vehicleMinted(booking.record, outcome);
        return;
    }
  }

  tick(tick: number): void {
    this.noticeStarts();
    this.trackRecords(tick);
    this.trackFloors();
    for (let i = this.alarms.length - 1; i >= 0; i--) {
      const alarm = this.alarms[i]!;
      if (tick >= alarm.until) {
        this.alarms.splice(i, 1);
        continue;
      }
      if (tick < alarm.next) continue;
      alarm.next = tick + TICK_RATE;
      const vehicle = alarm.vehicle;
      if (vehicle && this.world.vehicles.get(vehicle.id) === vehicle) {
        alarm.x = vehicle.state.x;
        alarm.y = vehicle.state.y;
        alarm.z = vehicle.state.z;
      }
      this.sound?.noiseAt(alarm.source, alarm, SoundKind.Alarm);
    }
  }

  writeVehicle(viewer: Player, vehicle: Vehicle, out: VehicleEntity): void {
    const record = this.records.get(vehicle.id);
    if (record && this.inTeam(viewer, record)) out.mine = true;
    // Nur ein Polizist, der es jetzt sicherstellen darf: Kein Byte unterscheidet sonst fremdes
    // Diebesgut von einem gewöhnlichen Auto (Abschnitt 7 "Fahrzeug-ESP").
    out.seizable = this.seizable(viewer, vehicle);
  }

  // -------------------------------------------------------------------------
  // StreetApi
  // -------------------------------------------------------------------------

  lootVehicleOf(player: Player): Vehicle | undefined {
    const vehicle = this.vehicles.vehicleOf(player);
    if (vehicle?.loot) return vehicle;
    // Zuletzt verlassen: das Diebesgut seines Teams, in dem er zuletzt saß.
    let best: LootRecord | undefined;
    let bestTick = -1;
    for (const record of this.records.values()) {
      const seen = record.lastSeen.get(player.uid);
      if (seen !== undefined && seen > bestTick && this.inTeam(player, record)) {
        best = record;
        bestTick = seen;
      }
    }
    return best?.vehicle;
  }

  seizable(cop: Player, vehicle: Vehicle): boolean {
    if (cop.faction !== Faction.Police || this.statusOf(cop) !== PlayerStatus.Alive) return false;
    const record = this.records.get(vehicle.id);
    const loot = vehicle.loot;
    if (!record || !loot || loot.pending || !loot.reported || record.lock !== null) return false;
    if (vehicle.locked || this.world.vehicles.get(vehicle.id) !== vehicle) return false;
    return vehicle.seats.every((id) => id === 0);
  }

  onArrest(_suspect: Player): void {
    // Die Item-ID geht in dieselbe Buchung seize wie die getragene Beute: bounty holt sie mit
    // claimForArrest. Hier ist nichts mehr zu tun (die Sitze leert arrest mit vehicles.eject).
  }

  onExtracted(vehicle: Vehicle): void {
    // Die Buchung extract ist durch: Das Fahrzeug verlässt die Welt.
    this.records.delete(vehicle.id);
    if (vehicle.loot) vehicle.loot = null;
    vehicle.locked = false;
    this.vehicles.despawn(vehicle);
  }

  // -------------------------------------------------------------------------
  // Für extraction, bounty und traffic
  // -------------------------------------------------------------------------

  /** Das Diebesgut des eigenen Teams, das player gerade fährt (Fahrersitz), sonst undefined. */
  driverLootVehicle(player: Player): Vehicle | undefined {
    const mount = player.mount;
    if (mount === null || mount.seat !== 0) return undefined;
    const vehicle = this.world.vehicles.get(mount.vehicle);
    const record = vehicle ? this.records.get(vehicle.id) : undefined;
    if (!vehicle || !record || !vehicle.loot || vehicle.loot.pending) return undefined;
    return this.inTeam(player, record) ? vehicle : undefined;
  }

  /**
   * Sperrt das Diebesgut für die Buchung extract und liefert seine Item-ID. undefined: schon
   * gesperrt, noch nicht geprägt oder kein Diebesgut.
   */
  lockForExtract(vehicle: Vehicle): string | undefined {
    const record = this.records.get(vehicle.id);
    if (!record || record.lock !== null || !vehicle.loot || vehicle.loot.pending) return undefined;
    record.lock = 'extract';
    vehicle.locked = true;
    return record.itemId;
  }

  /** Die Buchung extract wurde abgelehnt. gone: Das Item ist nicht mehr im Umlauf (Konflikt). */
  unlockExtract(vehicle: Vehicle, gone: boolean): void {
    const record = this.records.get(vehicle.id);
    if (!record || record.lock !== 'extract') return;
    if (gone) {
      this.forget(record);
      return;
    }
    record.lock = null;
    vehicle.locked = false;
  }

  /**
   * Für bounty.onVehicleSeized: sperrt das Diebesgut und liefert, was die Buchung seize braucht.
   * undefined, wenn es nicht (mehr) sichergestellt werden kann.
   */
  claimForSeize(cop: Player, vehicle: Vehicle): VehicleSeizeInfo | undefined {
    if (!this.seizable(cop, vehicle)) return undefined;
    const record = this.records.get(vehicle.id)!;
    record.lock = 'seize';
    vehicle.locked = true;
    return this.seizeInfo(record);
  }

  /**
   * Verhaftung (4.6): Sitzt der Verhaftete im Diebesgut seines Teams oder hat er es in den
   * letzten 300 Ticks in 15 m verlassen, geht es in dieselbe Buchung seize. Sperrt es.
   */
  claimForArrest(suspect: Player): (VehicleSeizeInfo & { vehicle: Vehicle }) | undefined {
    const limits = this.world.limits.street;
    const tick = this.world.tick;
    for (const record of this.records.values()) {
      const vehicle = record.vehicle;
      if (record.lock !== null || !vehicle.loot || vehicle.loot.pending) continue;
      if (!this.inTeam(suspect, record)) continue;
      const inside = vehicle.seats.includes(suspect.id);
      const seen = record.lastSeen.get(suspect.uid);
      const dx = vehicle.state.x - suspect.state.x;
      const dz = vehicle.state.z - suspect.state.z;
      const recent =
        seen !== undefined &&
        tick - seen <= limits.arrestRecentTicks &&
        dx * dx + dz * dz <= limits.arrestRange * limits.arrestRange;
      if (!inside && !recent) continue;
      record.lock = 'seize';
      vehicle.locked = true;
      return { ...this.seizeInfo(record), vehicle };
    }
    return undefined;
  }

  /**
   * Ausgang der Buchung seize. removed: Das Item ist nicht mehr im Umlauf (Commit oder
   * Konflikt), das Fahrzeug verschwindet und der Dieb bekommt LootLost 6. Sonst wird es frei.
   */
  finishSeize(vehicleId: number, removed: boolean): void {
    const record = this.records.get(vehicleId);
    if (!record || record.lock !== 'seize') return;
    if (!removed) {
      record.lock = null;
      record.vehicle.locked = false;
      return;
    }
    this.lost(record, LootLostReason.VehicleSeized);
    this.records.delete(vehicleId);
    record.vehicle.loot = null;
    record.vehicle.locked = false;
    this.vehicles.despawn(record.vehicle);
  }

  /** K. o. durch die Polizei (bounty): Das Diebesgut des Opfers gilt als gemeldet (4.6). */
  reportByKnockout(victim: Player): void {
    const vehicle = this.lootVehicleOf(victim);
    const record = vehicle ? this.records.get(vehicle.id) : undefined;
    if (!vehicle?.loot || !record) return;
    vehicle.loot.reported = true;
    record.afterPoliceKo = true;
  }

  /** Hält street dieses Parkauto gerade (Kurzschließen läuft oder ist gebucht)? */
  holdsNpc(npc: number): boolean {
    for (const hotwire of this.hotwires.values()) if (hotwire.npc === npc) return true;
    for (const hotwire of this.booked) if (hotwire.npc === npc) return true;
    return false;
  }

  /** Diebesgut im Spiel (Tests). */
  lootVehicles(): Vehicle[] {
    return [...this.records.values()].map((record) => record.vehicle);
  }

  /** Item-ID im Ledger (Tests, extraction). */
  itemIdOf(vehicle: Vehicle): string | undefined {
    const id = this.records.get(vehicle.id)?.itemId;
    return id === '' ? undefined : id;
  }

  // -------------------------------------------------------------------------
  // Handler vehicle (Spielerfahrzeuge). vehicles ruft das aus seinem Handler auf, bevor es
  // Einsteigen prüft (es gibt pro Ziel-Art genau einen Handler).
  // -------------------------------------------------------------------------

  /**
   * Kurzschließen eines fremden Spielerfahrzeugs oder Sicherstellen von Diebesgut. null: Das ist
   * Sache von vehicles (Einsteigen). Ändert nichts.
   */
  beginVehicle(player: Player, target: VehicleTarget): InteractStart | InteractDenied | null {
    const vehicle = target.vehicle;
    if (player.faction === Faction.Police) {
      const seizing = this.seizing.get(player.id);
      if (seizing === vehicle.id)
        return this.seizable(player, vehicle) ? this.seizeStart : DENIED_STATE;
      return this.seizable(player, vehicle) ? this.seizeStart : null;
    }
    if (!this.needsHotwire(player, vehicle)) return null;
    const running = this.hotwires.get(player.id);
    if (running && running.vehicle === vehicle) return this.hotwireStart;
    if (this.hotwireTaken(vehicle, -1, player)) return DENIED_BUSY;
    return this.mayHotwire(player) && vehicle.def.cls === 'civil'
      ? this.hotwireStart
      : DENIED_STATE;
  }

  /** Abschluss. false: Sache von vehicles. */
  completeVehicle(player: Player, target: VehicleTarget): boolean {
    const vehicle = target.vehicle;
    if (player.faction === Faction.Police) {
      if (this.seizing.get(player.id) !== vehicle.id) return false;
      this.seizing.delete(player.id);
      if (!this.seizable(player, vehicle)) return true;
      this.world.findSystem<BountyApi>('bounty')?.onVehicleSeized(player, vehicle);
      return true;
    }
    const running = this.hotwires.get(player.id);
    if (!running || running.vehicle !== vehicle) return false;
    this.hotwires.delete(player.id);
    if (!this.needsHotwire(player, vehicle) || !this.mayHotwire(player)) return true;
    this.bookHotwire(running);
    return true;
  }

  /** Abbruch. false: Sache von vehicles. */
  cancelVehicle(player: Player, target: VehicleTarget, _reason: CancelReason): boolean {
    if (this.seizing.get(player.id) === target.vehicle.id) {
      this.seizing.delete(player.id);
      return true;
    }
    const running = this.hotwires.get(player.id);
    if (!running || running.vehicle !== target.vehicle) return false;
    this.hotwires.delete(player.id);
    return true;
  }

  /** Zielpunkt: die Fahrertür beim Kurzschließen, sonst null (vehicles wählt die Tür). */
  vehicleAim(player: Player, target: VehicleTarget): Vec3 | null {
    if (player.faction === Faction.Police) return null;
    if (!this.needsHotwire(player, target.vehicle)) return null;
    return doorPosition(target.vehicle.state, target.vehicle.def, 0);
  }

  /** Ein fremdes, leeres, ziviles Spielerfahrzeug ohne Diebesgut: nur mit Kurzschließen. */
  private needsHotwire(player: Player, vehicle: Vehicle): boolean {
    if (player.faction !== Faction.Crew || vehicle.origin === 'npc') return false;
    if (vehicle.loot !== null || vehicle.locked) return false;
    if (vehicle.owner === player.id) return false;
    const team = vehicle.team;
    if (team && team.faction === player.faction) {
      if (team.party !== 0 && team.party === player.party) return false;
      if (team.party === 0 && vehicle.owner === player.id) return false;
    }
    return vehicle.seats.every((id) => id === 0);
  }

  // -------------------------------------------------------------------------
  // Handler npc (Parkautos und Passanten)
  // -------------------------------------------------------------------------

  private beginNpc(player: Player, target: InteractTarget): InteractStart | InteractDenied {
    const npc = this.npcOf(target);
    if (npc < 0) return DENIED_TARGET;
    const npcs = this.world.npcs;
    if (npcs.kind[npc] === NpcKind.Pedestrian) return this.beginPick(player, npc);
    // Ein Parkauto, nichts anderes: Fahrende NPCs sind nicht leer.
    if (!(npcs.flags[npc]! & NpcFlag.Parked) || npcs.state[npc] !== NpcState.Plan) {
      return DENIED_STATE;
    }
    const running = this.hotwires.get(player.id);
    if (running && running.npc === npc) return this.hotwireStart;
    if (this.hotwireTaken(null, npc, player)) return DENIED_BUSY;
    const model = npcs.model[npc]! as VehicleModelId;
    if (VEHICLES[model]?.cls !== 'civil' || VEHICLE_VALUE[model] === undefined) return DENIED_STATE;
    if (!this.mayHotwire(player) || !this.mayTakeLoot(player)) return DENIED_STATE;
    return this.hotwireStart;
  }

  private completeNpc(player: Player, target: InteractTarget): void {
    const npc = this.npcOf(target);
    if (npc < 0) return;
    if (this.world.npcs.kind[npc] === NpcKind.Pedestrian) {
      this.completePick(player, npc);
      return;
    }
    const running = this.hotwires.get(player.id);
    if (!running || running.npc !== npc) return;
    this.hotwires.delete(player.id);
    if (!this.mayHotwire(player) || !this.mayTakeLoot(player)) return;
    this.bookHotwire(running);
  }

  private cancelNpc(player: Player, target: InteractTarget, _reason: CancelReason): void {
    const npc = this.npcOf(target);
    const pick = this.picks.get(player.id);
    if (pick && pick.npc === npc && pick.opSeq === 0) {
      this.picks.delete(player.id);
      this.pedestrians?.unhold?.(npc);
    }
    const hotwire = this.hotwires.get(player.id);
    if (hotwire && hotwire.npc === npc) this.hotwires.delete(player.id);
  }

  /** Brust eines Passanten, Fahrertür eines Parkautos. */
  private aimNpc(_player: Player, target: InteractTarget): Vec3 {
    const npc = this.npcOf(target);
    const aim = this.aim;
    if (npc < 0) {
      if (!isPlayerTarget(target)) {
        aim.x = target.position.x;
        aim.y = target.position.y;
        aim.z = target.position.z;
      }
      return aim;
    }
    const npcs = this.world.npcs;
    if (npcs.kind[npc] === NpcKind.Pedestrian) {
      aim.x = npcs.x[npc]!;
      aim.y = npcs.y[npc]! + PED_CHEST;
      aim.z = npcs.z[npc]!;
      return aim;
    }
    const model = npcs.model[npc]! as VehicleModelId;
    const def = VEHICLES[model];
    const at = { x: npcs.x[npc]!, y: npcs.y[npc]!, z: npcs.z[npc]! };
    if (!def) return Object.assign(aim, at);
    return Object.assign(aim, doorPosition(vehicleSpawn(at, yawUnitsOf(npcs.yaw[npc]!)), def, 0));
  }

  private npcOf(target: InteractTarget): number {
    if (isPlayerTarget(target) || target.kind !== 'npc') return -1;
    const npc = (target as NpcTarget).index;
    const npcs = this.world.npcs;
    if (!npcs.isLive(npc) || npcs.generation[npc] !== (target as NpcTarget).generation) return -1;
    return npc;
  }

  // -------------------------------------------------------------------------
  // Kurzschließen
  // -------------------------------------------------------------------------

  /** Crew, Runde läuft, Konto bekannt, Ledger gesund, keine andere Buchung, nichts anderes. */
  private mayHotwire(player: Player): boolean {
    if (player.faction !== Faction.Crew || player.mount !== null) return false;
    if (!roundRunning(this.round) || this.round?.accountOf(player) === undefined) return false;
    const ledger = this.world.ledger;
    if (!ledger.healthy() || ledger.busy(player)) return false;
    for (const hotwire of this.booked) if (hotwire.player === player) return false;
    return !this.picks.has(player.id);
  }

  /** Höchstens ein Diebesgut pro Spieler und 24 im Shard. */
  private mayTakeLoot(player: Player): boolean {
    if (this.records.size >= this.world.limits.street.maxLootVehicles) return false;
    for (const record of this.records.values()) {
      if (record.thiefUid === player.uid) return false;
    }
    return true;
  }

  /** Arbeitet schon jemand anderes an diesem Ziel (läuft oder gebucht)? */
  private hotwireTaken(vehicle: Vehicle | null, npc: number, player: Player): boolean {
    const same = (h: Hotwire): boolean =>
      h.player !== player && (vehicle ? h.vehicle === vehicle : h.npc === npc);
    for (const hotwire of this.hotwires.values()) if (same(hotwire)) return true;
    for (const hotwire of this.booked)
      if (hotwire.vehicle === vehicle && hotwire.npc === npc) {
        return true;
      }
    return false;
  }

  /** Neue Interaktionen aus interact (begin ändert nichts): Halten, Zeugen, Reservierung. */
  private noticeStarts(): void {
    for (const player of this.world.players.values()) {
      const state = player.comp.interact;
      const target = state.target;
      if (target === null || isPlayerTarget(target)) continue;
      if (state.activity === Activity.Hotwire) {
        if (this.hotwires.get(player.id)) continue;
        this.startHotwire(player, target);
      } else if (state.activity === Activity.Pickpocket) {
        if (this.picks.has(player.id)) continue;
        this.startPick(player, target);
      } else if (state.activity === Activity.Bag && target.kind === 'vehicle') {
        if (player.faction === Faction.Police) this.seizing.set(player.id, target.vehicle.id);
      }
    }
  }

  private startHotwire(player: Player, target: Exclude<InteractTarget, Player>): void {
    let npc = -1;
    let vehicle: Vehicle | null = null;
    let at: Vec3;
    if (target.kind === 'npc') {
      npc = this.npcOf(target);
      if (npc < 0) return;
      at = this.aimNpc(player, target);
    } else if (target.kind === 'vehicle') {
      vehicle = target.vehicle;
      at = vehicle.state;
    } else {
      return;
    }
    // Zwei im selben Tick: Der Zweite wird abgebrochen (ein Bearbeiter pro Ziel).
    if (this.hotwireTaken(vehicle, npc, player)) {
      this.interact?.cancel(player, 'target');
      return;
    }
    this.hotwires.set(player.id, {
      player,
      npc,
      generation: npc >= 0 ? this.world.npcs.generation[npc]! : 0,
      vehicle,
      district: this.districtOf(npc, at),
      alarm: false,
      opSeq: 0,
    });
    // Wer sieht, wie jemand an einer Tür hantiert, ist schon beim Beginn Zeuge (4.6).
    this.pedestrians?.witnessAct(player, 'carTheft', { x: at.x, y: at.y, z: at.z });
  }

  private bookHotwire(hotwire: Hotwire): void {
    const player = hotwire.player;
    const account = this.round?.accountOf(player);
    if (account === undefined) return;
    // Alarm zu 40 % beim Abschluss, aus dem Zufall der Welt.
    hotwire.alarm = this.world.random.int(100) < this.world.limits.street.alarmPct;
    if (hotwire.alarm) this.alarm(hotwire);
    hotwire.opSeq = this.world.ledger.submit(
      this.name,
      {
        kind: 'openCrime',
        roundId: this.round?.roundId() ?? '',
        accountId: account,
        targetKey: `car:${hotwire.district}`,
        crime: CrimeKind.CarTheft,
        tick: this.world.tick,
        reported: hotwire.alarm,
        useCharge: false,
      },
      player.id,
    );
    this.booked.add(hotwire);
    this.bookings.set(hotwire.opSeq, { kind: 'hotwire', hotwire });
    this.booking(player, BookingOp.Hotwire, BookingCode.Pending);
  }

  private alarm(hotwire: Hotwire): void {
    const player = hotwire.player;
    const npcs = this.world.npcs;
    const at: Vec3 = hotwire.vehicle
      ? { x: hotwire.vehicle.state.x, y: hotwire.vehicle.state.y, z: hotwire.vehicle.state.z }
      : { x: npcs.x[hotwire.npc]!, y: npcs.y[hotwire.npc]!, z: npcs.z[hotwire.npc]! };
    const tick = this.world.tick;
    this.alarms.push({
      vehicle: hotwire.vehicle,
      ...at,
      until: tick + this.world.limits.street.alarmSoundTicks,
      next: tick,
      source: ALARM_SOURCE_BASE + (hotwire.vehicle?.id ?? 0x10_0000 + hotwire.npc),
    });
    // Erst die Stufe, dann die Meldung: dispatch liest beim Anlegen des Einsatzes die Heat.
    const heat = this.heat?.heatOf(player) ?? 0;
    this.heat?.raiseTo(player, Math.min(MAX_HEAT, Math.max(1, heat + 1)));
    this.dispatch?.report(CrimeKind.CarTheft, at, [player]);
  }

  private hotwireBooked(hotwire: Hotwire, outcome: LedgerOutcome): void {
    this.booked.delete(hotwire);
    const player = hotwire.player;
    const present = this.world.players.get(player.id) === player;
    const result = outcome.result;
    if (!result.ok || result.data.kind !== 'openCrime') {
      if (present) this.booking(player, BookingOp.Hotwire, BookingCode.Rejected);
      return;
    }
    const crimeEventId = result.data.crimeEventId;
    // Das Delikt ist gebucht. Das Fahrzeug bekommt nur, wer noch da ist und am Ziel steht.
    const vehicle =
      present && this.statusOf(player) === PlayerStatus.Alive && player.mount === null
        ? this.takeOver(hotwire)
        : undefined;
    if (!vehicle) {
      if (present) this.booking(player, BookingOp.Hotwire, BookingCode.Rejected);
      return;
    }
    this.board(player, vehicle);
    this.booking(player, BookingOp.Hotwire, BookingCode.Booked);
    this.report('carTheft', hotwire.district, hotwire.alarm);
    if (hotwire.npc < 0) return;
    // Ein Parkauto wird Diebesgut: bis zum Commit von mintLoot ist es pending.
    const model = vehicle.def.id;
    const tick = this.world.tick;
    const record: LootRecord = {
      vehicle,
      itemId: '',
      thiefUid: player.uid,
      thiefAccount: this.round?.accountOf(player) ?? 0,
      faction: player.faction,
      party: player.party,
      driverUid: player.uid,
      heat: this.heat?.heatOf(player) ?? 0,
      afterPoliceKo: false,
      lastSeen: new Map([[player.uid, tick]]),
      lock: null,
      mintSeq: 0,
    };
    vehicle.loot = {
      itemId: 0,
      team: { faction: player.faction, party: player.party },
      thief: player.id,
      reported: hotwire.alarm,
      pending: true,
      expireTick: tick + this.world.limits.street.expireTicks,
    };
    this.records.set(vehicle.id, record);
    for (const alarm of this.alarms)
      if (alarm.vehicle === null && alarm.source === ALARM_SOURCE_BASE + 0x10_0000 + hotwire.npc) {
        alarm.vehicle = vehicle;
      }
    record.mintSeq = this.world.ledger.submit(
      this.name,
      {
        kind: 'mintLoot',
        roundId: this.round?.roundId() ?? '',
        crimeEventId,
        itemType: VEHICLE_ITEM_BASE + model,
        category: VEHICLE_CATEGORY,
        baseValue: VEHICLE_VALUE[model] ?? 0,
      },
      vehicle.id,
    );
    this.bookings.set(record.mintSeq, { kind: 'vehicleMint', record });
  }

  /** Übergabe nach dem Commit: Parkauto aus dem Plan in die Welt, oder das Spielerfahrzeug. */
  private takeOver(hotwire: Hotwire): Vehicle | undefined {
    if (hotwire.vehicle) {
      const vehicle = hotwire.vehicle;
      const free = vehicle.seats.every((id) => id === 0);
      const there = this.world.vehicles.get(vehicle.id) === vehicle;
      return there && free && !vehicle.locked && vehicle.loot === null ? vehicle : undefined;
    }
    const npc = hotwire.npc;
    const npcs = this.world.npcs;
    if (!npcs.isLive(npc) || npcs.generation[npc] !== hotwire.generation) return undefined;
    if (!(npcs.flags[npc]! & NpcFlag.Parked) || npcs.state[npc] !== NpcState.Plan) return undefined;
    // Erst das Fahrzeug, dann die Freigabe: Ohne Platz (120 Spielerfahrzeuge, keins kann weichen)
    // bleibt das Parkauto stehen, das Delikt ist trotzdem gebucht.
    const adopted = this.vehicles.adopt(npc);
    if (!adopted) {
      this.world.stats.add('npc_sim_full');
      return undefined;
    }
    this.traffic?.release(npc);
    return adopted;
  }

  /** Der Dieb sitzt am Steuer: vehicles.board mit allen Folgen des Einsteigens. */
  private board(player: Player, vehicle: Vehicle): void {
    // board steht in VehiclesSystem, noch nicht in VehiclesApi (api.ts).
    const api = this.vehicles as VehiclesApi & { board?: VehiclesSystem['board'] };
    api.board?.(player, vehicle, 0);
  }

  private vehicleMinted(record: LootRecord, outcome: LedgerOutcome): void {
    const vehicle = record.vehicle;
    const result = outcome.result;
    const alive = this.records.get(vehicle.id) === record;
    if (!result.ok || result.data.kind !== 'mintLoot') {
      // Kein Item: Das Fahrzeug bleibt ein gestohlenes Auto ohne Wert.
      if (alive) {
        this.records.delete(vehicle.id);
        vehicle.loot = null;
      }
      return;
    }
    if (!alive || this.world.vehicles.get(vehicle.id) !== vehicle) {
      // Das Fahrzeug ist schon fort: Das Item hat keinen Ort und verfällt.
      this.voidItem(result.data.itemId);
      return;
    }
    record.itemId = result.data.itemId;
    if (vehicle.loot) {
      vehicle.loot.pending = false;
      vehicle.loot.itemId = this.nextLootId++;
    }
  }

  // -------------------------------------------------------------------------
  // Taschendiebstahl
  // -------------------------------------------------------------------------

  private beginPick(player: Player, npc: number): InteractStart | InteractDenied {
    const npcs = this.world.npcs;
    const running = this.picks.get(player.id);
    const mine = running !== undefined && running.npc === npc && running.opSeq === 0;
    if (!mine) {
      if (running !== undefined) return DENIED_BUSY;
      for (const pick of this.picks.values()) if (pick.npc === npc) return DENIED_BUSY;
      if (npcs.state[npc] !== NpcState.Plan) return DENIED_STATE;
    }
    if (npcs.flags[npc]! & NpcFlag.Picked) return DENIED_STATE;
    if (!this.mayPick(player)) return DENIED_STATE;
    // Der Passant darf den Dieb nicht kommen sehen: nicht in seinem Blickfeld (±60°).
    const dx = player.state.x - npcs.x[npc]!;
    const dz = player.state.z - npcs.z[npc]!;
    const length = Math.hypot(dx, dz);
    if (length > 0) {
      const yaw = npcs.yaw[npc]!;
      const cos = (dx * Math.sin(yaw) + dz * Math.cos(yaw)) / length;
      if (cos >= Math.cos((this.world.limits.street.pickFovDeg * Math.PI) / 180)) {
        return DENIED_STATE;
      }
    }
    return this.pickStart;
  }

  private mayPick(player: Player): boolean {
    if (player.faction !== Faction.Crew || player.mount !== null) return false;
    if (!roundRunning(this.round) || this.round?.accountOf(player) === undefined) return false;
    const ledger = this.world.ledger;
    if (!ledger.healthy() || ledger.busy(player)) return false;
    if (this.hotwires.has(player.id)) return false;
    return this.loot?.fitsMore(player, 1, PICK_VOLUME) ?? false;
  }

  private startPick(player: Player, target: Exclude<InteractTarget, Player>): void {
    const npc = this.npcOf(target);
    if (npc < 0) return;
    for (const pick of this.picks.values()) {
      if (pick.npc === npc) {
        this.interact?.cancel(player, 'target');
        return;
      }
    }
    // Der Passant bleibt stehen, solange die Hand in seiner Tasche ist (Schattenregel).
    if (!this.pedestrians?.hold?.(npc, this.world.limits.street.pickTicks + 3)) {
      this.interact?.cancel(player, 'target');
      return;
    }
    const npcs = this.world.npcs;
    const at = { x: npcs.x[npc]!, y: npcs.y[npc]!, z: npcs.z[npc]! };
    this.picks.set(player.id, {
      player,
      npc,
      generation: npcs.generation[npc]!,
      district: this.districtOf(-1, at),
      value: 0,
      noticed: false,
      at,
      opSeq: 0,
    });
  }

  private completePick(player: Player, npc: number): void {
    const pick = this.picks.get(player.id);
    if (!pick || pick.npc !== npc || pick.opSeq !== 0) return;
    const npcs = this.world.npcs;
    this.pedestrians?.unhold?.(npc);
    const account = this.round?.accountOf(player);
    if (npcs.flags[npc]! & NpcFlag.Picked || !this.mayPickAgain(player) || account === undefined) {
      this.picks.delete(player.id);
      return;
    }
    // Einmal pro Passant und Runde, auch wenn die Buchung scheitert.
    this.pedestrians?.markPicked(npc);
    const limits = this.world.limits.street;
    const random = this.world.random;
    // Der Inhalt entsteht erst jetzt (4.6), und bemerkt wird es zu 30 %.
    pick.value = limits.pickCashMin + random.int(limits.pickCashMax - limits.pickCashMin + 1);
    pick.noticed = random.int(100) < limits.pickNoticePct;
    if (pick.noticed) this.pedestrians?.witnessAct(player, 'pickpocket', player.state, npc);
    player.comp.street.lastPickTick = this.world.tick;
    pick.at = { x: player.state.x, y: player.state.y, z: player.state.z };
    pick.opSeq = this.world.ledger.submit(
      this.name,
      {
        kind: 'openCrime',
        roundId: this.round?.roundId() ?? '',
        accountId: account,
        targetKey: `pick:${pick.district}`,
        crime: CrimeKind.Pickpocket,
        tick: this.world.tick,
        reported: false,
        useCharge: false,
      },
      player.id,
    );
    this.bookings.set(pick.opSeq, { kind: 'pick', pick });
    this.booking(player, BookingOp.Take, BookingCode.Pending);
  }

  /**
   * Telemetrie street (4.11) nach einem abgeschlossenen Delikt: erst mit der Buchung, damit
   * abgelehnte Versuche die Zählung nach Bezirk nicht aufblähen. Ohne Spieler und ohne Ort.
   */
  private report(kind: 'carTheft' | 'pickpocket', district: number, alarm: boolean): void {
    this.world.telemetry.emit({ type: 'street', tick: this.world.tick, kind, district, alarm });
  }

  /** Beim Abschluss gelten Seite, Runde und CARRY noch (busy nicht: interact lief bis hier). */
  private mayPickAgain(player: Player): boolean {
    if (player.faction !== Faction.Crew || !roundRunning(this.round)) return false;
    return this.loot?.fitsMore(player, 1, PICK_VOLUME) ?? false;
  }

  private pickBooked(pick: Pick, outcome: LedgerOutcome): void {
    const player = pick.player;
    const present = this.world.players.get(player.id) === player;
    const result = outcome.result;
    if (!result.ok || result.data.kind !== 'openCrime') {
      this.picks.delete(player.id);
      if (present) this.booking(player, BookingOp.Take, BookingCode.Rejected);
      return;
    }
    const type = LOOT_TYPES[PICK_ITEM]!;
    pick.opSeq = this.world.ledger.submit(
      this.name,
      {
        kind: 'mintLoot',
        roundId: this.round?.roundId() ?? '',
        crimeEventId: result.data.crimeEventId,
        itemType: PICK_ITEM,
        category: type.category,
        baseValue: pick.value,
      },
      player.id,
    );
    this.bookings.set(pick.opSeq, { kind: 'pickMint', pick });
  }

  private pickMinted(pick: Pick, outcome: LedgerOutcome): void {
    const player = pick.player;
    if (this.picks.get(player.id) === pick) this.picks.delete(player.id);
    const present = this.world.players.get(player.id) === player;
    const result = outcome.result;
    if (!result.ok || result.data.kind !== 'mintLoot') {
      if (present) this.booking(player, BookingOp.Take, BookingCode.Rejected);
      return;
    }
    const item: CarriedItem = {
      itemId: result.data.itemId,
      item: PICK_ITEM,
      value: result.data.value,
      weight: this.world.limits.street.pickWeight,
      volume: PICK_VOLUME,
      reported: false,
    };
    if (!present) {
      this.voidItem(item.itemId, 'disconnect');
      return;
    }
    this.booking(player, BookingOp.Take, BookingCode.Booked);
    this.report('pickpocket', pick.district, pick.noticed);
    if (!roundRunning(this.round)) return;
    this.loot?.receive(player, item, pick.at);
  }

  // -------------------------------------------------------------------------
  // Diebesgut im Spiel
  // -------------------------------------------------------------------------

  private trackRecords(tick: number): void {
    const limits = this.world.limits.street;
    for (const record of [...this.records.values()]) {
      const vehicle = record.vehicle;
      const loot = vehicle.loot;
      if (this.world.vehicles.get(vehicle.id) !== vehicle || !loot) {
        // Abgeräumt oder im Wasser: Das Item hat keinen Ort mehr und verfällt.
        this.records.delete(vehicle.id);
        if (record.itemId !== '' && record.lock === null) {
          this.voidItem(record.itemId);
          this.lost(record, LootLostReason.VehicleExpired);
        }
        continue;
      }
      let team = false;
      for (const id of vehicle.seats) {
        if (id === 0) continue;
        const occupant = this.world.players.get(id);
        if (!occupant || !this.inTeam(occupant, record)) continue;
        team = true;
        record.lastSeen.set(occupant.uid, tick);
        if (id === vehicle.seats[0]) {
          record.driverUid = occupant.uid;
          record.heat = this.heat?.heatOf(occupant) ?? 0;
        }
      }
      for (const [uid, seen] of record.lastSeen) {
        if (tick - seen > limits.arrestRecentTicks) record.lastSeen.delete(uid);
      }
      if (team) {
        loot.expireTick = tick + limits.expireTicks;
        continue;
      }
      if (tick < loot.expireTick || record.lock !== null || loot.pending) continue;
      // 5.400 Ticks ohne Insassen aus dem Team: Das Diebesgut verfällt (4.6).
      this.voidItem(record.itemId);
      this.lost(record, LootLostReason.VehicleExpired);
      this.records.delete(vehicle.id);
      vehicle.loot = null;
    }
  }

  /** Wer gemeldetes Diebesgut fährt, hat die Untergrenze Heat 1 (Kapitel 6). */
  private trackFloors(): void {
    for (const player of this.world.players.values()) {
      const vehicle =
        player.mount === null ? undefined : this.world.vehicles.get(player.mount.vehicle);
      const floor = vehicle?.loot?.reported === true && this.records.has(vehicle.id);
      if (floor === this.floored.has(player)) continue;
      if (floor) this.floored.add(player);
      else this.floored.delete(player);
      this.heat?.setFloor(player, 'reportedVehicle', floor ? 1 : 0);
    }
  }

  private seizeInfo(record: LootRecord): VehicleSeizeInfo {
    const state = record.vehicle.state;
    return {
      itemId: record.itemId,
      ownerUid: record.driverUid,
      ownerAccount: record.thiefAccount,
      heat: record.heat,
      afterPoliceKo: record.afterPoliceKo,
      position: { x: state.x, y: state.y, z: state.z },
    };
  }

  private forget(record: LootRecord): void {
    this.records.delete(record.vehicle.id);
    record.vehicle.loot = null;
    record.vehicle.locked = false;
  }

  private lost(record: LootRecord, reason: LootLostReason): void {
    const thief = [...this.world.players.values()].find((p) => p.uid === record.thiefUid);
    if (!thief) return;
    this.world.emit({
      event: {
        type: EventType.LootLost,
        reason,
        items: 1,
        value: 0,
      },
      to: { kind: 'player', id: thief.id },
    });
  }

  private inTeam(player: Player, record: LootRecord): boolean {
    if (player.uid === record.thiefUid) return true;
    return record.party !== 0 && player.party === record.party && player.faction === record.faction;
  }

  // -------------------------------------------------------------------------

  private dropRunning(player: Player): void {
    const pick = this.picks.get(player.id);
    if (pick && pick.opSeq === 0) {
      this.picks.delete(player.id);
      this.pedestrians?.unhold?.(pick.npc);
    }
    this.hotwires.delete(player.id);
  }

  /** Bezirk eines Parkplatzes oder eines Orts (Schlüssel der sinkenden Erträge). */
  private districtOf(npc: number, at: Vec3): number {
    const content = this.world.content;
    if (npc >= 0 && isPortSolanoContent(content) && this.world.npcs.flags[npc]! & NpcFlag.Parked) {
      const spot = content.parking[this.world.npcs.plan[npc]!];
      if (spot) return spot.district;
    }
    if (!isPortSolanoContent(content)) return 0;
    // Die Karte reicht von -1.024 bis 1.024 m. districtAt kennt nur Punkte darin.
    const x = Number.isFinite(at.x) ? Math.min(1023.5, Math.max(-1024, at.x)) : 0;
    const z = Number.isFinite(at.z) ? Math.min(1023.5, Math.max(-1024, at.z)) : 0;
    return districtAt(x, z);
  }

  private voidItem(itemId: string, reason: 'other' | 'disconnect' = 'other'): void {
    if (itemId === '' || !this.round) return;
    this.world.ledger.submit(
      this.name,
      { kind: 'voidItems', roundId: this.round.roundId(), itemIds: [itemId], reason },
      0,
    );
  }

  private booking(player: Player, op: BookingOp, code: BookingCode): void {
    this.world.emit({
      event: { type: EventType.Booking, op, code },
      to: { kind: 'player', id: player.id },
    });
  }

  private statusOf(player: Player): PlayerStatus {
    const life = this.world.findSystem<System & { statusOf(p: Player): PlayerStatus }>('lifecycle');
    return life ? life.statusOf(player) : PlayerStatus.Alive;
  }
}
