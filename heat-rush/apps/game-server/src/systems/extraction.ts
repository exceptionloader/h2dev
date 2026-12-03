import {
  ACTION_OK,
  ACTIVE_EXTRACTION_POINTS,
  ActionError,
  ActionKind,
  Activity,
  BookingCode,
  BookingOp,
  EventType,
  ExtractPhase,
  ExtractPointFlag,
  Faction,
  PayoutReason,
  PlayerStatus,
  quantizeMarker,
  type ActionCode,
  type ActionMessage,
  type ExtractState as ExtractWire,
  type KnownPoint,
  type SelfState,
} from '@heatrush/protocol';
import { ROUND, extractionTicks, speedOf } from '@heatrush/sim';
import { isLoopContent, type ExtractionPointDef } from '../content/loop.server';
import type { LedgerOutcome } from '../ledger/types';
import type { LootRunEnd } from '../telemetry';
import { sameTeam, type Player } from '../world/player';
import type { World } from '../world/world';
import type {
  DispatchApi,
  EntityView,
  ExtractionApi,
  HeatApi,
  InteractSystem,
  LootApi,
  MovementApi,
  RoundApi,
  Vehicle,
  VehiclesApi,
} from './api';
import { roundRunning } from './round';
import type { StreetSystem } from './streetcrime';
import type { LeaveReason } from './system';

export interface ExtractState {
  /** Punkt der laufenden Extraction, 0 = keine. */
  point: number;
  progress: number;
  phase: ExtractPhase;
  /** Tick der letzten Meldung an dispatch (an irgendeinem Punkt), -1 = keine. */
  lastReport: number;
  /** Tick der letzten Meldung je Punkt (Index = Punkt): höchstens eine pro Punkt und 60 s. */
  reports?: number[];
  /** Ausstehende Buchung extract, 0 oder fehlt = keine. */
  opSeq?: number;
  /** Seit M5: Diebesgut auf Rädern dieser Extraction (Vehicle.id), 0 oder fehlt = keins. */
  vehicle?: number;
  /** Zuletzt gesendetes Self.Extract. Wird nie verändert, nur ersetzt. */
  wire?: ExtractWire;
}

declare module '../world/player' {
  interface PlayerComponents {
    extract: ExtractState;
  }
}

/** Was extraction von lifecycle braucht. */
interface LifeSource {
  statusOf(player: Player): PlayerStatus;
  setStatus(target: Player, status: PlayerStatus, ticks?: number): boolean;
}

/** Was loot zusätzlich zur Schnittstelle anbietet: Ende des Beute-Laufs für die Telemetrie. */
interface RunEnd {
  endRun?(player: Player, end: LootRunEnd): void;
}

/** Ohne Beute kennt der Spieler keinen Punkt (Kapitel 5). Wird nie verändert. */
const NO_POINTS: KnownPoint[] = [];

const EMPTY_WIRE: ExtractWire = Object.freeze({
  point: 0,
  phase: ExtractPhase.None,
  left: 0,
  points: NO_POINTS,
});

/**
 * Extraction (docs/design/M4.md 4.8). Besitzt die 6 Punkte des Levels, die 4 aktiven dieser
 * Runde (beim Start aus world.random) und den Stand jeder Figur.
 *
 * - Start mit der Aktion Extract. Wer keine Beute trägt, bekommt InvalidState, bevor der Punkt
 *   angesehen wird. Alle Bedingungen am Punkt ergeben dasselbe Denied: Ein Prober lernt nichts.
 * - progress zählt pro Tick in der Zone. Verlassen der Zone, Statuswechsel (Betäubung, K. o.,
 *   Verhaftung, Ergeben) brechen ab, Bewegung in der Zone, Schüsse und Schaden nicht.
 * - Fertig nach extractionTicks(Heat) und frühestens 90 Ticks nach der letzten eigenen Wirkung.
 *   Dann wird die Beute gesperrt und extract gebucht. Erst nach dem Commit verschwindet die Figur.
 */
export class ExtractionSystem implements ExtractionApi {
  readonly name = 'extraction';
  readonly actions = [ActionKind.Extract] as const;
  private world!: World;
  private points: readonly ExtractionPointDef[] = [];
  private readonly active = new Set<number>();
  /** Die aktiven Punkte, wie Self.Extract sie nennt. */
  private known: KnownPoint[] = [];
  private loot: (LootApi & RunEnd) | undefined;
  private heat: HeatApi | undefined;
  private dispatch: DispatchApi | undefined;
  private round: RoundApi | undefined;
  private life: LifeSource | undefined;
  private interact: InteractSystem | undefined;
  private movement: MovementApi | undefined;
  private vehicles: VehiclesApi | undefined;
  /** opSeq -> Figur der ausstehenden Buchung extract. */
  private readonly bookings = new Map<number, Player>();

  init(world: World): void {
    this.world = world;
    this.points = isLoopContent(world.content) ? world.content.extractionPoints : [];
    this.loot = world.findSystem<LootApi & RunEnd>('loot');
    this.heat = world.findSystem<HeatApi>('heat');
    this.dispatch = world.findSystem<DispatchApi>('dispatch');
    this.round = world.findSystem<RoundApi>('round');
    this.life = world.findSystem<LifeSource & { name: string }>('lifecycle');
    this.interact = world.findSystem<InteractSystem>('interact');
    this.movement = world.findSystem<MovementApi>('movement');
    this.vehicles = world.findSystem<VehiclesApi>('vehicles');
    // 4 von 6 zufällig: Fisher-Yates mit dem Zufall der Welt. Die Auswahl wechselt jede Runde.
    const ids = this.points.map((point) => point.id as number);
    for (let i = ids.length - 1; i > 0; i--) {
      const j = world.random.int(i + 1);
      [ids[i], ids[j]] = [ids[j]!, ids[i]!];
    }
    this.activate(ids.slice(0, ACTIVE_EXTRACTION_POINTS));
  }

  /** Legt die aktiven Punkte der Runde fest (in init gezogen; Tests setzen sie direkt). */
  private activate(ids: readonly number[]): void {
    this.active.clear();
    for (const id of ids) this.active.add(id);
    this.known = this.points
      .filter((point) => this.active.has(point.id))
      .map((point) =>
        Object.freeze({
          id: point.id,
          x: quantizeMarker(point.center[0]),
          z: quantizeMarker(point.center[2]),
          radius: Math.max(0, Math.min(255, Math.round(point.radius))),
          flags:
            (point.footOnly ? ExtractPointFlag.FootOnly : 0) |
            (point.smallOnly ? ExtractPointFlag.SmallOnly : 0),
        }),
      );
  }

  onJoin(player: Player, resumed: boolean): void {
    if (resumed) return;
    player.comp.extract = {
      point: 0,
      progress: 0,
      phase: ExtractPhase.None,
      lastReport: -1,
      reports: [],
      opSeq: 0,
      vehicle: 0,
      wire: EMPTY_WIRE,
    };
  }

  onLeave(player: Player, _reason: LeaveReason): void {
    // Eine ausstehende Buchung läuft weiter (die Beute ist gesperrt). Ein Lauf endet.
    const state = player.comp.extract;
    if (state.phase === ExtractPhase.Running) this.stop(player);
  }

  onRespawn(player: Player): void {
    const state = player.comp.extract;
    if (state.phase === ExtractPhase.Running) this.stop(player);
  }

  onAction(player: Player, action: ActionMessage): ActionCode {
    const state = player.comp.extract;
    // Erst die eigene Lage, dann die Beute, dann alles andere: Wer nichts trägt, erfährt nichts
    // über die Punkte (Abschnitt 7 "Extraction").
    if (player.faction !== Faction.Crew || this.statusOf(player) !== PlayerStatus.Alive) {
      return ActionError.InvalidState;
    }
    const carried = this.loot?.carried(player);
    // Seit M5 (4.6): Wer das Diebesgut seines Teams fährt, hat auch ohne getragene Beute etwas
    // abzugeben.
    const lootVehicle = this.street()?.driverLootVehicle(player);
    if (!carried || (carried.items === 0 && !lootVehicle) || !roundRunning(this.round)) {
      return ActionError.InvalidState;
    }
    if (state.phase !== ExtractPhase.None || carried.locked) return ActionError.Busy;
    if (lootVehicle?.locked) return ActionError.Busy;
    // Ein Stück, das noch genommen oder gebucht wird, gehört schon zur Beute.
    const loot = player.comp.loot;
    if (loot.taking || loot.pending !== null) return ActionError.Busy;
    const ledger = this.world.ledger;
    if (!ledger.healthy()) return ActionError.Unavailable;
    if (ledger.busy(player)) return ActionError.Busy;
    const point = this.points.find((candidate) => candidate.id === action.a);
    if (
      !point ||
      !this.active.has(point.id) ||
      !this.inZone(player, point) ||
      !this.fitsPoint(carried.weight, carried.volume, point) ||
      !this.fitsVehicle(player, point, lootVehicle) ||
      this.interact?.canAct(player) === false
    ) {
      return ActionError.Denied;
    }
    state.point = point.id;
    state.progress = 0;
    state.phase = ExtractPhase.Running;
    state.vehicle = lootVehicle?.id ?? 0;
    this.reportStart(player, point.id);
    return ACTION_OK;
  }

  onLedger(outcome: LedgerOutcome): void {
    if (outcome.op.kind !== 'extract') return;
    const player = this.bookings.get(outcome.opSeq);
    if (!player) return;
    this.bookings.delete(outcome.opSeq);
    const present = this.world.players.get(player.id) === player;
    const state = player.comp.extract;
    if (state.opSeq !== outcome.opSeq) return;
    state.opSeq = 0;
    state.phase = ExtractPhase.None;
    state.point = 0;
    state.progress = 0;
    const vehicle = this.bookedVehicle(state);
    state.vehicle = 0;
    const result = outcome.result;
    const loot = this.loot;
    if (!result.ok || result.data.kind !== 'extract') {
      const gone = !result.ok && result.error === 'conflict';
      if (gone) {
        // Die Items sind nicht mehr im Umlauf: Der Shard übernimmt den Stand der Datenbank.
        loot?.removeAll(player);
      } else {
        loot?.unlock(player);
      }
      if (vehicle) this.street()?.unlockExtract(vehicle, gone);
      if (present) this.notify(player, BookingCode.Rejected);
      return;
    }
    loot?.endRun?.(player, 'extracted');
    loot?.removeAll(player);
    // Das Fahrzeug verschwindet erst nach dem Commit (Abschnitt 7 "Dupe"). Insassen steigen aus.
    if (vehicle) this.street()?.onExtracted(vehicle);
    if (!present) return;
    if (player.mount !== null) this.vehicles?.eject(player, 'leave');
    this.heat?.clear(player);
    this.movement?.detach(player, player.state);
    this.life?.setStatus(player, PlayerStatus.Extracted, ROUND.reentryTicks);
    this.notify(player, BookingCode.Booked);
    this.world.emit({
      event: {
        type: EventType.Payout,
        reason: PayoutReason.Extraction,
        cash: 0,
        rep: Math.max(0, Math.min(0xffff, result.data.rep)),
        rank: 0,
        flags: 0,
      },
      to: { kind: 'player', id: player.id },
    });
  }

  tick(tick: number): void {
    for (const player of this.world.players.values()) {
      const state = player.comp.extract;
      if (state.phase !== ExtractPhase.Running) continue;
      const point = this.points.find((candidate) => candidate.id === state.point);
      if (!point || !this.stillValid(player, point)) {
        this.stop(player);
        continue;
      }
      state.progress++;
      // Mit dem Heat des laufenden Ticks: Steigt er auf 4, gelten 1.200 Ticks.
      if (state.progress < extractionTicks(this.heatOf(player))) continue;
      // Wer eben gewirkt hat, verschwindet nicht sofort (8.4 Regel 1).
      const lastEffect = this.interact?.lastEffectTick(player) ?? Number.NEGATIVE_INFINITY;
      if (tick - lastEffect < this.world.limits.extract.effectDelayTicks) continue;
      this.book(player);
    }
  }

  writeSelf(player: Player, out: SelfState): void {
    const state = player.comp.extract;
    const carrying =
      (this.loot?.carried(player).items ?? 0) > 0 ||
      this.street()?.driverLootVehicle(player) !== undefined;
    const points = carrying ? this.known : NO_POINTS;
    const left =
      state.phase === ExtractPhase.Running
        ? Math.max(0, Math.min(0xffff, extractionTicks(this.heatOf(player)) - state.progress))
        : 0;
    const wire = state.wire ?? EMPTY_WIRE;
    if (
      wire.point !== state.point ||
      wire.phase !== state.phase ||
      wire.left !== left ||
      wire.points !== points
    ) {
      state.wire = Object.freeze({ point: state.point, phase: state.phase, left, points });
    }
    out.extract = state.wire ?? EMPTY_WIRE;
  }

  writeEntity(viewer: Player, target: Player, out: EntityView): void {
    const state = target.comp.extract;
    // Nur das eigene Team sieht, dass jemand extrahiert (Protokoll 2.4).
    if (state.phase !== ExtractPhase.Running || !sameTeam(viewer, target)) return;
    out.activity = Activity.Extract;
    out.activityTicks = Math.max(0, extractionTicks(this.heatOf(target)) - state.progress);
  }

  // -------------------------------------------------------------------------
  // ExtractionApi
  // -------------------------------------------------------------------------

  isActive(point: number): boolean {
    return this.active.has(point);
  }

  inProgress(player: Player): boolean {
    return player.comp.extract.phase !== ExtractPhase.None;
  }

  /**
   * Steht die Buchung aus? Dann ist die Figur sichtbar, unbeweglich, unverwundbar und kann nicht
   * handeln (wie Surrendered). movement, engagement und interact fragen das ab (M4-F).
   */
  isBooking(player: Player): boolean {
    return player.comp.extract.phase === ExtractPhase.Booking;
  }

  near(x: number, z: number, radius: number): boolean {
    for (const point of this.points) {
      const dx = point.center[0] - x;
      const dz = point.center[2] - z;
      if (dx * dx + dz * dz <= radius * radius) return true;
    }
    return false;
  }

  // -------------------------------------------------------------------------

  private book(player: Player): void {
    const state = player.comp.extract;
    const loot = this.loot;
    const account = this.round?.accountOf(player);
    const ledger = this.world.ledger;
    if (!loot || account === undefined) {
      this.stop(player);
      return;
    }
    // Läuft für das Konto noch eine andere Buchung, wartet die Extraction einen Tick.
    if (!ledger.healthy() || ledger.busy(player)) return;
    const itemIds = carriedIds(player);
    // Das Diebesgut auf Rädern ist ab jetzt gesperrt: Niemand steigt ein, niemand stellt sicher.
    const vehicle = this.bookedVehicle(state);
    const vehicleItem = vehicle ? this.street()?.lockForExtract(vehicle) : undefined;
    if (vehicleItem === undefined) state.vehicle = 0;
    else itemIds.push(vehicleItem);
    if (itemIds.length === 0) {
      this.stop(player);
      return;
    }
    loot.lock(player);
    state.phase = ExtractPhase.Booking;
    state.opSeq = ledger.submit(
      this.name,
      { kind: 'extract', roundId: this.round?.roundId() ?? '', accountId: account, itemIds },
      player.id,
    );
    this.bookings.set(state.opSeq, player);
    this.notify(player, BookingCode.Pending);
  }

  /** Abbruch des Laufs. Eine ausstehende Buchung bricht niemand ab. */
  private stop(player: Player): void {
    const state = player.comp.extract;
    if (state.phase !== ExtractPhase.Running) return;
    state.phase = ExtractPhase.None;
    state.point = 0;
    state.progress = 0;
    state.vehicle = 0;
  }

  private stillValid(player: Player, point: ExtractionPointDef): boolean {
    if (!roundRunning(this.round) || player.detached) return false;
    if (this.statusOf(player) !== PlayerStatus.Alive) return false;
    const carried = this.loot?.carried(player);
    const state = player.comp.extract;
    // Mit dem Fahrzeug begonnen: Der Fahrer bleibt am Steuer desselben Diebesguts.
    let vehicle: Vehicle | undefined;
    if ((state.vehicle ?? 0) !== 0) {
      vehicle = this.street()?.driverLootVehicle(player);
      if (vehicle?.id !== state.vehicle) return false;
    }
    if (!carried || (carried.items === 0 && !vehicle)) return false;
    if (!this.fitsPoint(carried.weight, carried.volume, point)) return false;
    if (!this.fitsVehicle(player, point, vehicle)) return false;
    // Ein Versteck oder eine ungültige Position: Die Figur wirkt nicht, sie extrahiert auch nicht.
    if (this.interact?.canAct(player) === false) return false;
    return this.inZone(player, point);
  }

  /** Waagerecht im Radius, senkrecht höchstens heightRange vom Boden der Zone. */
  private inZone(player: Player, point: ExtractionPointDef): boolean {
    const at = player.state;
    const dx = at.x - point.center[0];
    const dz = at.z - point.center[2];
    if (dx * dx + dz * dz > point.radius * point.radius) return false;
    return Math.abs(at.y - point.center[1]) <= this.world.limits.extract.heightRange;
  }

  /**
   * Seit M5 (4.6, 4.10): Punkt 6 (footOnly) lehnt Insassen ab. Mit Diebesgut auf Rädern steht
   * das Fahrzeug höchstens mit extractMaxSpeed (1 m/s).
   */
  private fitsVehicle(
    player: Player,
    point: ExtractionPointDef,
    vehicle: Vehicle | undefined,
  ): boolean {
    if (point.footOnly && player.mount !== null) return false;
    if (!vehicle) return true;
    return speedOf(vehicle.state) <= this.world.limits.street.extractMaxSpeed;
  }

  /** Das Diebesgut dieser Extraction, wenn es noch in der Welt ist. */
  private bookedVehicle(state: ExtractState): Vehicle | undefined {
    const id = state.vehicle ?? 0;
    return id === 0 ? undefined : this.world.vehicles.get(id);
  }

  private street(): StreetSystem | undefined {
    const street = this.world.findSystem<StreetSystem>('street');
    return typeof street?.driverLootVehicle === 'function' ? street : undefined;
  }

  /** Punkt 6 (Kanal) nimmt nur kleine Beute: höchstens 10 kg und 30 l. */
  private fitsPoint(weight: number, volume: number, point: ExtractionPointDef): boolean {
    if (!point.smallOnly) return true;
    const limits = this.world.limits.extract;
    return weight <= limits.smallMaxWeight && volume <= limits.smallMaxVolume;
  }

  /** Bei Heat ≥ 1 erfährt der Einsatz den Punkt, pro Spieler und Punkt höchstens alle 60 s. */
  private reportStart(player: Player, point: number): void {
    if (this.heatOf(player) < 1) return;
    const state = player.comp.extract;
    const reports = (state.reports ??= []);
    const last = reports[point] ?? Number.NEGATIVE_INFINITY;
    const tick = this.world.tick;
    if (tick - last < this.world.limits.extract.reportCooldownTicks) return;
    reports[point] = tick;
    state.lastReport = tick;
    this.dispatch?.reportExtraction(player, point);
  }

  private notify(player: Player, code: BookingCode): void {
    this.world.emit({
      event: { type: EventType.Booking, op: BookingOp.Extract, code },
      to: { kind: 'player', id: player.id },
    });
  }

  private heatOf(player: Player): number {
    return this.heat?.heatOf(player) ?? 0;
  }

  private statusOf(player: Player): PlayerStatus {
    return this.life ? this.life.statusOf(player) : PlayerStatus.Alive;
  }
}

/** Item-IDs der getragenen Beute, nur lesend aus der Komponente von loot. */
function carriedIds(player: Player): string[] {
  const items = (player.comp as { loot?: { items?: readonly { itemId?: unknown }[] } }).loot?.items;
  if (!items) return [];
  const ids: string[] = [];
  for (const item of items) if (typeof item.itemId === 'string') ids.push(item.itemId);
  return ids;
}
