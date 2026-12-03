import { takeTicks, type VoidReason } from '@heatrush/ledger';
import {
  ACTION_OK,
  ActionError,
  ActionKind,
  Activity,
  BAG_ID_BASE,
  BAG_STATE_REACHABLE,
  BookingCode,
  BookingOp,
  CARRY_FLAG_MASK,
  CarryFlag,
  EventType,
  Faction,
  LootLostReason,
  M4_OBJECTS_PER_KIND,
  MAX_CARRY_ITEMS,
  PlayerStatus,
  type ActionCode,
  type ActionMessage,
  type CarryState,
  type SelfState,
} from '@heatrush/protocol';
import { CARRY, lootTier, type Vec3 } from '@heatrush/sim';
import { LOOT_TYPES } from '../content/loop.server';
import type { LedgerOutcome } from '../ledger/types';
import type { LootRunEnd } from '../telemetry';
import type { Player } from '../world/player';
import type { World } from '../world/world';
import {
  isPlayerTarget,
  type BagObject,
  type BountyApi,
  type CarrySummary,
  type DropCause,
  type EntityView,
  type ExtractionApi,
  type HeatApi,
  type InteractDenied,
  type InteractStart,
  type InteractSystem,
  type InteractTarget,
  type InterestSystem,
  type LootApi,
  type RoundApi,
  type TargetObject,
} from './api';
import type { BagSeizeInfo, LootBagSeizure } from './bounty';
import type { CrimeSystem } from './crime';
import type { ObjectsSystem } from './objects';
import { roundRunning } from './round';
import type { LeaveReason } from './system';

/** Ein getragenes Stück, gebucht im Ledger. */
export interface CarriedItem {
  /** Item-ID im Ledger (UUID). */
  itemId: string;
  item: number;
  value: number;
  /** In 0,1 kg und 0,1 l wie Self.Carry. */
  weight: number;
  volume: number;
  reported: boolean;
  /**
   * So viele Ticks lag das Stück schon in Taschen am Boden. Die Frist von 3 Minuten zählt über
   * alle Taschen: Ablegen und Aufheben verlängern sie nicht (docs/design/M4.md 4.7).
   */
  groundTicks?: number;
}

/** Ein Stück, dessen Platz reserviert ist und dessen Buchung mintLoot aussteht. */
interface PendingTake {
  source: 'crime' | 'container';
  /** Objekt-ID des Behälters und Platz. */
  id: number;
  slot: number;
  item: number;
  category: number;
  baseValue: number;
  weight: number;
  volume: number;
  reported: boolean;
  /** Delikt-Eintrag im Ledger. 0: Container, dessen Eintrag objects erst anlegt. */
  crimeEventId: number;
  /** Buchung mintLoot, 0 = wartet noch auf den Delikt-Eintrag des Containers. */
  opSeq: number;
  /** Ort beim Ablauf von Take: Dort entsteht die Tasche, wenn der Nehmende beim Commit fehlt. */
  at: Vec3;
}

export interface LootState {
  items: CarriedItem[];
  weight: number;
  volume: number;
  value: number;
  hot: boolean;
  reported: boolean;
  locked: boolean;
  /** Eine Aktion Take läuft (startAction). */
  taking: boolean;
  /** Ein Stück wartet auf seine Buchung. Es läuft immer nur ein Stück zur selben Zeit. */
  pending: PendingTake | null;
  /** Tick des letzten DropLoot (einmal pro 150 Ticks). */
  lastDrop: number;
  /** Beginn des Beute-Laufs (Telemetrie loot_run), -1 = keiner. */
  runStart: number;
  /** Schaden während des Laufs: Paare aus Tick und Betrag, nur die letzten 10 Sekunden. */
  hits: number[];
  lastHealth: number;
  /** Zuletzt gesendetes Self.Carry. Wird nie verändert, nur ersetzt. */
  wire: CarryState;
}

declare module '../world/player' {
  interface PlayerComponents {
    loot: LootState;
  }
}

/** Eine Tasche (Kiste ab CARRY.crateVolume) am Boden. */
interface Bag {
  readonly object: BagObject;
  readonly items: CarriedItem[];
  readonly value: number;
  readonly volume: number;
  readonly ownerUid: string;
  readonly ownerAccount: number;
  readonly ownerParty: number;
  /** Heat des Trägers, als die Tasche entstand (Prämie bei Sicherstellung). */
  readonly heat: number;
  readonly afterPoliceKo: boolean;
  readonly createdTick: number;
  readonly expireTick: number;
  /** Polizist, dessen Buchung seize aussteht. Solange ist die Tasche gesperrt. */
  seizer: Player | null;
}

/** Ausstehende mintLoot-Buchung: Wem das Stück gehört, auch wenn er inzwischen fort ist. */
interface Mint {
  player: Player;
  take: PendingTake;
}

/** Was loot von lifecycle braucht. */
interface LifeSource {
  statusOf(player: Player): PlayerStatus;
  breakProtection?(player: Player): void;
}

const EMPTY_WIRE: CarryState = Object.freeze({
  items: 0,
  weight: 0,
  volume: 0,
  value: 0,
  flags: 0,
});

/** Der Zielpunkt einer Tasche liegt knapp über dem Boden, sonst träfe der Sichtstrahl den Boden. */
const BAG_HEIGHT = 0.25;
/** Schaden zählt für loot_run so lange vor dem Ende (10 Sekunden). */
const HIT_WINDOW_TICKS = 300;

const DENIED_BUSY: InteractDenied = Object.freeze({ denied: 'busy' });
const DENIED_STATE: InteractDenied = Object.freeze({ denied: 'state' });
const DENIED_TARGET: InteractDenied = Object.freeze({ denied: 'target' });

const LOST_REASON: Readonly<Record<DropCause, LootLostReason | null>> = {
  knockout: LootLostReason.Knockout,
  drop: LootLostReason.Dropped,
  disconnect: null,
  lateCommit: null,
};

const RUN_END: Readonly<Record<DropCause, LootRunEnd | null>> = {
  knockout: 'knockout',
  drop: 'dropped',
  disconnect: 'disconnect',
  lateCommit: null,
};

/**
 * Beute (docs/design/M4.md 4.7). Besitzt die getragene Beute jeder Figur und die Taschen am
 * Boden. Der Client nennt nur Behälter und Platz. Was ein Stück wert ist, ob es passt und ob es
 * ankommt, entscheiden Server und Datenbank:
 *
 * - Take: Crew, handlungsfähig, Ziel über interest.resolve, 2 m, Sicht, Behälter offen, Platz
 *   belegt und frei, Grenzen aus CARRY. Dann startAction mit takeTicks(Gewicht), ein Stück zur
 *   selben Zeit. Bei Ablauf: Platz reservieren, mintLoot. Erst nach dem Commit liegt das Stück im
 *   Inventar. Die Grenze gilt beim Start und beim Commit.
 * - Taschen: nur das Team des Trägers hebt auf, nur die Polizei stellt sicher. Nach 3 Minuten am
 *   Boden verfällt die Beute (voidItems).
 */
export class LootSystem implements LootApi, LootBagSeizure {
  readonly name = 'loot';
  readonly actions = [ActionKind.Take, ActionKind.DropLoot] as const;
  private world!: World;
  private interact!: InteractSystem;
  private interest!: InterestSystem;
  private round: RoundApi | undefined;
  private heat: HeatApi | undefined;
  private life: LifeSource | undefined;
  private crime: CrimeSystem | undefined;
  private objects: ObjectsSystem | undefined;
  private readonly bags = new Map<number, Bag>();
  /** Taschen-ID -> Tick des Verschwindens. Erst nach bagIdReuseTicks wieder frei. */
  private readonly retired = new Map<number, number>();
  private readonly mints = new Map<number, Mint>();

  init(world: World): void {
    this.world = world;
    this.interact = world.system<InteractSystem>('interact');
    this.interest = world.system<InterestSystem>('interest');
    this.round = world.findSystem<RoundApi>('round');
    this.heat = world.findSystem<HeatApi>('heat');
    this.life = world.findSystem<LifeSource & { name: string }>('lifecycle');
    this.crime = world.findSystem<CrimeSystem>('crime');
    this.objects = world.findSystem<ObjectsSystem>('objects');
    this.interact.register('bag', {
      begin: (player, target) => this.beginBag(player, target),
      complete: (player, target) => this.completeBag(player, target),
    });
  }

  onJoin(player: Player, resumed: boolean): void {
    if (resumed) return;
    player.comp.loot = {
      items: [],
      weight: 0,
      volume: 0,
      value: 0,
      hot: false,
      reported: false,
      locked: false,
      taking: false,
      pending: null,
      lastDrop: Number.NEGATIVE_INFINITY,
      runStart: -1,
      hits: [],
      lastHealth: 0,
      wire: EMPTY_WIRE,
    };
  }

  onLeave(player: Player, reason: LeaveReason): void {
    const loot = player.comp.loot;
    // Wartet das Stück noch auf den Delikt-Eintrag, ist nichts gebucht: Platz wieder frei.
    if (loot.pending && loot.pending.opSeq === 0) this.release(loot.pending);
    loot.pending = null;
    loot.taking = false;
    // Gesperrte Beute gehört der ausstehenden Buchung (extract, seize).
    if (loot.locked || loot.items.length === 0 || reason === 'shutdown') return;
    // Kapitel 9: Mit Heat ≥ 1 hat heat die Beute schon als Tasche abgelegt. Was jetzt noch
    // getragen wird, verfällt (Heat 0, Prompt Kapitel 9).
    const items = loot.items;
    this.endRun(player, 'disconnect');
    this.clear(player);
    this.voidItems(items, 'disconnect');
  }

  onRespawn(player: Player): void {
    // Wer neu einsteigt, trägt nichts. Ist beim K. o. etwas übrig geblieben, verfällt es.
    const loot = player.comp.loot;
    if (loot.locked || loot.items.length === 0) return;
    const items = loot.items;
    this.endRun(player, 'voided');
    this.clear(player);
    this.voidItems(items, 'death');
  }

  onAction(player: Player, action: ActionMessage): ActionCode {
    if (action.kind === ActionKind.DropLoot) return this.dropAction(player);
    if (action.kind === ActionKind.Take) return this.takeAction(player, action.a, action.b);
    return ActionError.Unsupported;
  }

  onLedger(outcome: LedgerOutcome): void {
    if (outcome.op.kind !== 'mintLoot') return;
    const mint = this.mints.get(outcome.opSeq);
    if (!mint) return;
    this.mints.delete(outcome.opSeq);
    this.committed(mint, outcome);
  }

  tick(tick: number): void {
    for (const player of this.world.players.values()) {
      const loot = player.comp.loot;
      const pending = loot.pending;
      if (pending !== null && pending.opSeq === 0) this.awaitContainer(player, pending, false);
      if (loot.items.length === 0) continue;
      // Wer K. o. ist, trägt nichts mehr: Die Beute fällt als Tasche (auch wenn lifecycle sie
      // nicht selbst ablegt).
      if (this.statusOf(player) === PlayerStatus.Dead) {
        this.dropAll(player, 'knockout');
        continue;
      }
      this.trackDamage(player, tick);
    }
    for (const bag of this.bags.values()) {
      if (bag.seizer === null && tick >= bag.expireTick) this.expire(bag);
    }
    if (tick % 300 === 0) {
      const reuse = this.world.limits.loot.bagIdReuseTicks;
      for (const [id, at] of this.retired) if (tick - at >= reuse) this.retired.delete(id);
    }
  }

  writeSelf(player: Player, out: SelfState): void {
    const loot = player.comp.loot;
    const items = Math.min(MAX_CARRY_ITEMS, loot.items.length);
    // Ohne Stücke gibt es nichts zu wiegen, zu bewerten oder zu sperren (Protokoll: alles 0).
    if (items === 0) {
      loot.wire = EMPTY_WIRE;
      out.carry = EMPTY_WIRE;
      return;
    }
    const flags =
      ((loot.hot ? CarryFlag.Hot : 0) | (loot.locked ? CarryFlag.Locked : 0)) & CARRY_FLAG_MASK;
    const weight = clampInt(loot.weight, 0xffff);
    const volume = clampInt(loot.volume, 0xffff);
    const value = clampInt(loot.value, 0xffff_ffff);
    const wire = loot.wire;
    if (
      wire.items !== items ||
      wire.weight !== weight ||
      wire.volume !== volume ||
      wire.value !== value ||
      wire.flags !== flags
    ) {
      loot.wire = { items, weight, volume, value, flags };
    }
    out.carry = loot.wire;
  }

  writeEntity(_viewer: Player, target: Player, out: EntityView): void {
    const loot = target.comp.loot;
    if (loot.items.length === 0) return;
    // Fremde sehen nur die grobe Stufe und das Merkmal heiße Ware, nie Wert oder Zahl.
    out.loot = lootTier(loot.volume);
    out.hot = loot.hot;
  }

  // -------------------------------------------------------------------------
  // LootApi
  // -------------------------------------------------------------------------

  carried(player: Player): CarrySummary {
    const loot = player.comp.loot;
    return {
      items: loot.items.length,
      weight: loot.weight,
      volume: loot.volume,
      value: loot.value,
      hot: loot.hot,
      reported: loot.reported,
      locked: loot.locked,
    };
  }

  isHot(player: Player): boolean {
    return player.comp.loot.hot;
  }

  dropAll(player: Player, cause: DropCause): void {
    const loot = player.comp.loot;
    if (loot.locked || loot.items.length === 0) return;
    const items = loot.items;
    const value = loot.value;
    const runEnd = RUN_END[cause];
    if (runEnd) this.endRun(player, runEnd);
    this.clear(player);
    this.createBag(player, player.state, items, cause);
    const reason = LOST_REASON[cause];
    if (reason !== null) this.lost(player, reason, items.length, value);
  }

  lock(player: Player): void {
    player.comp.loot.locked = true;
  }

  unlock(player: Player): void {
    player.comp.loot.locked = false;
  }

  removeAll(player: Player): void {
    this.endRun(player, 'seized');
    this.clear(player);
  }

  forfeit(player: Player, reason: LootLostReason): void {
    const loot = player.comp.loot;
    if (loot.locked || loot.items.length === 0) return;
    const items = loot.items;
    const value = loot.value;
    this.endRun(player, 'voided');
    this.clear(player);
    this.lost(player, reason, items.length, value);
    this.voidItems(items, voidReasonOf(reason));
  }

  forfeitAll(): void {
    // Rundenende: closeRound bucht alles, was noch im Umlauf ist, als verfallen. Hier geht es
    // nur um den Stand im Shard und die Meldung an die Träger.
    for (const player of this.world.players.values()) {
      const loot = player.comp.loot;
      if (loot.locked || loot.items.length === 0) continue;
      const count = loot.items.length;
      const value = loot.value;
      this.endRun(player, 'roundOver');
      this.clear(player);
      this.lost(player, LootLostReason.RoundEnd, count, value);
    }
    for (const bag of [...this.bags.values()]) {
      if (bag.seizer === null) this.removeBag(bag);
    }
  }

  weightOf(player: Player): number {
    return player.comp.loot.weight;
  }

  /** Beendet den Beute-Lauf mit diesem Grund (extraction ruft das vor removeAll). */
  endRun(player: Player, end: LootRunEnd): void {
    const loot = player.comp.loot;
    if (loot.runStart < 0) return;
    const tick = this.world.tick;
    let damage = 0;
    for (let i = 0; i + 1 < loot.hits.length; i += 2) {
      if (tick - loot.hits[i]! <= HIT_WINDOW_TICKS) damage += loot.hits[i + 1]!;
    }
    this.world.telemetry.emit({
      type: 'loot_run',
      tick,
      uid: player.uid,
      startTick: loot.runStart,
      items: loot.items.length,
      value: loot.value,
      end,
      damage,
    });
    loot.runStart = -1;
    loot.hits = [];
  }

  // -------------------------------------------------------------------------
  // Taschen für interest, net und bounty
  // -------------------------------------------------------------------------

  /** Tasche mit dieser ID, undefined für eine unbekannte (interest löst darüber auf). */
  bagOf(id: number): BagObject | undefined {
    return this.bags.get(id)?.object;
  }

  /** Alle Taschen am Boden (net schreibt daraus die ObjectRecords der Art 5). */
  bagObjects(): IterableIterator<BagObject> {
    return Array.from(this.bags.values(), (bag) => bag.object).values();
  }

  /** BagRecord.state für diesen Betrachter: Bit 0, wenn er aufheben oder sicherstellen darf. */
  bagState(viewer: Player, id: number): number {
    const bag = this.bags.get(id);
    if (!bag) return 0;
    return viewer.faction === Faction.Police || this.mayPickUp(viewer, bag)
      ? BAG_STATE_REACHABLE
      : 0;
  }

  bagSeizeInfo(bagId: number): BagSeizeInfo | undefined {
    const bag = this.bags.get(bagId);
    if (!bag) return undefined;
    return {
      itemIds: bag.items.map((item) => item.itemId),
      value: bag.value,
      ownerUid: bag.ownerUid,
      ownerAccount: bag.ownerAccount,
      heat: bag.heat,
      afterPoliceKo: bag.afterPoliceKo,
    };
  }

  finishBagSeize(bagId: number, removed: boolean): void {
    const bag = this.bags.get(bagId);
    if (!bag) return;
    const seizer = bag.seizer;
    bag.seizer = null;
    if (!removed) return;
    this.world.telemetry.emit({
      type: 'bag_pickup',
      tick: this.world.tick,
      uid: seizer?.uid ?? '',
      from: bag.ownerUid,
      bag: bag.object.id,
      items: bag.items.length,
      value: bag.value,
      seized: true,
    });
    this.removeBag(bag);
  }

  // -------------------------------------------------------------------------
  // Take
  // -------------------------------------------------------------------------

  private takeAction(player: Player, id: number, slot: number): ActionCode {
    const loot = player.comp.loot;
    if (
      player.faction !== Faction.Crew ||
      this.statusOf(player) !== PlayerStatus.Alive ||
      !roundRunning(this.round)
    ) {
      return ActionError.InvalidState;
    }
    // Ein Stück zur selben Zeit: laufende Aktion, ausstehende Buchung, gesperrte Beute.
    if (
      loot.taking ||
      loot.pending !== null ||
      loot.locked ||
      this.interact.busy(player) ||
      this.extracting(player)
    ) {
      return ActionError.Busy;
    }
    if (!this.world.ledger.healthy()) return ActionError.Unavailable;
    const target = this.interest.resolve(player, id);
    if (target === undefined) {
      // Wie bei Interact: Eine ID, die dieser Client nie bekam, ist geraten.
      if (!this.interest.wasKnown(player, id)) {
        this.world.stats.add('target_unknown');
        this.world.violate(
          player,
          'target_unknown',
          this.world.limits.violationWeights.targetUnknown,
          `take=${id}`,
        );
      }
      return ActionError.Denied;
    }
    if (isPlayerTarget(target)) return ActionError.Denied;
    const peek = this.peek(target, slot);
    if (!peek) return ActionError.Denied;
    if (!fits(loot, 1, peek.volume)) return ActionError.Full;
    const denied = this.interact.startAction(
      player,
      target,
      {
        ticks: takeTicks(peek.weight),
        activity: Activity.Take,
        range: this.world.limits.crime.range,
      },
      () => this.takeDone(player, target, slot),
      () => {
        loot.taking = false;
      },
    );
    if (denied !== null) return denied === 'busy' ? ActionError.Busy : ActionError.Denied;
    loot.taking = true;
    return ACTION_OK;
  }

  /** Gegenstand, Gewicht und Volumen eines freien Platzes, ohne etwas zu ändern. */
  private peek(target: TargetObject, slot: number): { weight: number; volume: number } | undefined {
    if (target.kind === 'crimeTarget') return this.crime?.peekSlot(target.id, slot);
    if (target.kind !== 'container') return undefined;
    const item = this.objects?.peekSlot(target.id, slot);
    return item === undefined ? undefined : LOOT_TYPES[item];
  }

  /** Die Mindestzeit ist um: Platz reservieren und buchen. */
  private takeDone(player: Player, target: TargetObject, slot: number): void {
    const loot = player.comp.loot;
    loot.taking = false;
    if (!roundRunning(this.round) || loot.pending !== null) return;
    const take = this.reserve(player, target, slot);
    if (!take) return;
    // Die Grenze noch einmal: Seit dem Start kann eine Tasche dazugekommen sein.
    if (!fits(loot, 1, take.volume)) {
      this.release(take);
      return;
    }
    loot.pending = take;
    this.booking(player, BookingCode.Pending);
    if (take.source === 'crime') this.mint(player, take, take.crimeEventId);
    else this.awaitContainer(player, take, true);
  }

  private reserve(player: Player, target: TargetObject, slot: number): PendingTake | undefined {
    const at = { x: player.state.x, y: player.state.y, z: player.state.z };
    if (target.kind === 'crimeTarget') {
      const found = this.crime?.takeSlot(player, target.id, slot);
      if (!found) return undefined;
      return {
        source: 'crime',
        id: target.id,
        slot,
        item: found.item,
        category: found.category,
        baseValue: found.baseValue,
        weight: found.weight,
        volume: found.volume,
        reported: found.reported,
        crimeEventId: found.crimeEventId,
        opSeq: 0,
        at,
      };
    }
    if (target.kind !== 'container' || !this.objects) return undefined;
    const item = this.objects.reserveSlot(target.id, slot);
    const type = item === undefined ? undefined : LOOT_TYPES[item];
    if (item === undefined || !type) {
      if (item !== undefined) this.objects.releaseSlot(target.id, slot);
      return undefined;
    }
    // Der Wert entsteht erst beim Nehmen: Vorher gibt es ihn nirgends.
    const span = Math.max(0, type.maxValue - type.minValue);
    const baseValue = Math.min(
      this.world.limits.crime.maxItemValue,
      type.minValue + this.world.random.int(span + 1),
    );
    return {
      source: 'container',
      id: target.id,
      slot,
      item,
      category: type.category,
      baseValue,
      weight: type.weight,
      volume: type.volume,
      // Behälter lösen keinen Alarm aus (Art 6).
      reported: false,
      crimeEventId: 0,
      opSeq: 0,
      at,
    };
  }

  /**
   * Container: Erst der Delikt-Eintrag (der erste Griff bucht openCrime), dann mintLoot. first:
   * gleich nach dem Reservieren, sonst die Prüfung in jedem Tick. Ist der Eintrag danach
   * verschwunden, wurde openCrime abgelehnt: Das Stück kommt nicht.
   */
  private awaitContainer(player: Player, take: PendingTake, first: boolean): void {
    const objects = this.objects;
    const event = !objects
      ? -1
      : first
        ? objects.crimeEventFor(player, take.id)
        : (objects.crimeEventOf(take.id) ?? -1);
    if (event === 0) return;
    if (event > 0) {
      this.mint(player, take, event);
      return;
    }
    this.release(take);
    player.comp.loot.pending = null;
    this.booking(player, BookingCode.Rejected);
  }

  private mint(player: Player, take: PendingTake, crimeEventId: number): void {
    take.opSeq = this.world.ledger.submit(
      this.name,
      {
        kind: 'mintLoot',
        roundId: this.round?.roundId() ?? '',
        crimeEventId,
        itemType: take.item,
        category: take.category,
        baseValue: take.baseValue,
      },
      player.id,
    );
    this.mints.set(take.opSeq, { player, take });
  }

  /** Ergebnis von mintLoot. */
  private committed(mint: Mint, outcome: LedgerOutcome): void {
    const { player, take } = mint;
    const present = this.world.players.get(player.id) === player;
    const loot = player.comp.loot;
    if (present && loot.pending === take) loot.pending = null;
    const result = outcome.result;
    if (!result.ok || result.data.kind !== 'mintLoot') {
      this.release(take);
      if (present) this.booking(player, BookingCode.Rejected);
      return;
    }
    if (take.source === 'crime') this.crime?.confirmSlot(take.id, take.slot);
    else this.objects?.confirmSlot(take.id, take.slot);
    const item: CarriedItem = {
      itemId: result.data.itemId,
      item: take.item,
      value: result.data.value,
      weight: take.weight,
      volume: take.volume,
      reported: take.reported,
    };
    if (!present) {
      // Fort ohne Figur: Das Stück hat keinen Träger und verfällt sofort.
      this.voidItems([item], 'disconnect');
      return;
    }
    this.booking(player, BookingCode.Booked);
    // Nach dem Rundenende verfällt alles mit closeRound. Ein Stück kommt nicht mehr an.
    if (!roundRunning(this.round)) return;
    if (
      this.statusOf(player) === PlayerStatus.Alive &&
      !loot.locked &&
      fits(loot, 1, item.volume)
    ) {
      this.add(player, [item]);
      this.sendContents(player, take);
      return;
    }
    // K. o., verhaftet oder voll: Das Stück fällt als Tasche an den Ort des Nehmens.
    this.createBag(player, take.at, [item], 'lateCommit');
  }

  private release(take: PendingTake): void {
    if (take.source === 'crime') this.crime?.releaseSlot(take.id, take.slot);
    else this.objects?.releaseSlot(take.id, take.slot);
  }

  /** Neuer Stand des Behälters an den Nehmenden: Sein Platz zeigt jetzt item 0. */
  private sendContents(player: Player, take: PendingTake): void {
    const items =
      take.source === 'crime'
        ? (this.crime?.contentsOf(take.id) ?? null)
        : (this.objects?.contentsOf(take.id) ?? null);
    if (items === null) return;
    this.world.emit({
      event: { type: EventType.Contents, object: take.id, items },
      to: { kind: 'player', id: player.id },
    });
  }

  /**
   * Seit M5 (street, Taschendiebstahl): Passen so viele Stücke mit diesem Volumen noch in die
   * Grenzen aus CARRY (ein ausstehendes Stück zählt mit)? Gesperrte Beute nimmt nichts auf.
   */
  fitsMore(player: Player, items: number, volume: number): boolean {
    const loot = player.comp.loot;
    return !loot.locked && !loot.taking && fits(loot, items, volume);
  }

  /**
   * Seit M5 (street): Ein gebuchtes Stück aus einem Straßendelikt kommt an. Wie nach mintLoot
   * beim Nehmen: ins Inventar, wenn die Figur lebt, nicht gesperrt ist und es passt, sonst als
   * Tasche an den Ort der Tat.
   */
  receive(player: Player, item: CarriedItem, at: Vec3): void {
    const loot = player.comp.loot;
    if (
      this.statusOf(player) === PlayerStatus.Alive &&
      !loot.locked &&
      fits(loot, 1, item.volume)
    ) {
      this.add(player, [item]);
      return;
    }
    this.createBag(player, at, [item], 'lateCommit');
  }

  // -------------------------------------------------------------------------
  // Tragen
  // -------------------------------------------------------------------------

  /** Legt gebuchte Stücke ins Inventar (nach mintLoot oder beim Aufheben einer Tasche). */
  private add(player: Player, items: readonly CarriedItem[]): void {
    const loot = player.comp.loot;
    const wasReported = loot.reported;
    if (loot.runStart < 0) {
      loot.runStart = this.world.tick;
      loot.hits = [];
      loot.lastHealth = lifeOf(player)?.health ?? 0;
    }
    loot.items = [...loot.items, ...items];
    this.recount(loot);
    // Kapitel 6: Wer Beute aufnimmt, verliert den Spawn-Schutz.
    this.life?.breakProtection?.(player);
    // Gemeldete Beute hält Heat 1, auch beim neuen Träger sofort (Abschnitt 7 "Heat").
    if (loot.reported && !wasReported) this.heat?.setFloor(player, 'reportedLoot', 1);
  }

  /** Leert das Inventar. Ablegen senkt die Stufe nicht, löscht nur die Untergrenze. */
  private clear(player: Player): void {
    const loot = player.comp.loot;
    const wasReported = loot.reported;
    loot.items = [];
    loot.locked = false;
    this.recount(loot);
    if (wasReported) this.heat?.setFloor(player, 'reportedLoot', 0);
  }

  private recount(loot: LootState): void {
    let weight = 0;
    let volume = 0;
    let value = 0;
    let reported = false;
    for (const item of loot.items) {
      weight += item.weight;
      volume += item.volume;
      value += item.value;
      if (item.reported) reported = true;
    }
    loot.weight = weight;
    loot.volume = volume;
    loot.value = value;
    loot.reported = reported;
    loot.hot = value > this.world.limits.loot.hotValue;
  }

  private trackDamage(player: Player, tick: number): void {
    const loot = player.comp.loot;
    const health = lifeOf(player)?.health ?? 0;
    if (health < loot.lastHealth) loot.hits.push(tick, loot.lastHealth - health);
    loot.lastHealth = health;
    while (loot.hits.length >= 2 && tick - loot.hits[0]! > HIT_WINDOW_TICKS) loot.hits.splice(0, 2);
  }

  // -------------------------------------------------------------------------
  // DropLoot und Taschen
  // -------------------------------------------------------------------------

  private dropAction(player: Player): ActionCode {
    const loot = player.comp.loot;
    if (
      player.faction !== Faction.Crew ||
      this.statusOf(player) !== PlayerStatus.Alive ||
      loot.items.length === 0
    ) {
      return ActionError.InvalidState;
    }
    if (loot.locked || loot.taking || this.extracting(player)) return ActionError.Busy;
    const tick = this.world.tick;
    if (tick - loot.lastDrop < this.world.limits.loot.dropCooldownTicks)
      return ActionError.TooEarly;
    if (!this.interact.canAct(player)) return ActionError.Denied;
    loot.lastDrop = tick;
    this.dropAll(player, 'drop');
    return ACTION_OK;
  }

  private createBag(owner: Player, at: Vec3, items: CarriedItem[], cause: DropCause): void {
    const id = this.newBagId();
    if (id < 0) {
      // Alle 1.024 IDs belegt: Ohne Tasche gibt es keinen Ort für die Beute. Sie verfällt.
      this.voidItems(items, 'other');
      return;
    }
    const tick = this.world.tick;
    let ground = 0;
    let value = 0;
    let volume = 0;
    for (const item of items) {
      ground = Math.max(ground, item.groundTicks ?? 0);
      value += item.value;
      volume += item.volume;
    }
    const tier = lootTier(volume) === 2 ? 2 : 1;
    const object: BagObject = Object.freeze({
      kind: 'bag',
      id,
      position: Object.freeze({ x: at.x, y: at.y + BAG_HEIGHT, z: at.z }),
      tier,
    });
    const killer = this.world.players.get(lifeOf(owner)?.lastDamageFrom ?? 0);
    this.bags.set(id, {
      object,
      items,
      value,
      volume,
      ownerUid: owner.uid,
      ownerAccount: this.round?.accountOf(owner) ?? 0,
      ownerParty: owner.party,
      heat: this.heat?.heatOf(owner) ?? 0,
      afterPoliceKo: cause === 'knockout' && killer?.faction === Faction.Police,
      createdTick: tick,
      expireTick: tick + Math.max(1, this.world.limits.loot.bagTicks - ground),
      seizer: null,
    });
    this.interest.addWorldTarget(id, object.position);
    this.world.telemetry.emit({
      type: 'bag_drop',
      tick,
      uid: owner.uid,
      bag: id,
      items: items.length,
      value,
      cause,
    });
  }

  private removeBag(bag: Bag): void {
    const id = bag.object.id;
    if (this.bags.get(id) !== bag) return;
    this.bags.delete(id);
    this.retired.set(id, this.world.tick);
    this.interest.removeWorldTarget(id);
  }

  /** Nach 3 Minuten am Boden verfällt die Beute (Kapitel 6). */
  private expire(bag: Bag): void {
    this.removeBag(bag);
    this.voidItems(bag.items, 'bag_expired');
    for (const player of this.world.players.values()) {
      if (player.uid !== bag.ownerUid) continue;
      this.lost(player, LootLostReason.BagExpired, bag.items.length, bag.value);
      break;
    }
  }

  /**
   * Zufällige ID aus 0xF800..0xFBFF: Eine laufende Nummer würde die Zahl der Taschen verraten.
   * Eine verschwundene ID ist erst nach bagIdReuseTicks wieder frei. -1, wenn alle belegt sind.
   */
  private newBagId(): number {
    const random = this.world.random;
    for (let attempt = 0; attempt < 16; attempt++) {
      const id = BAG_ID_BASE + random.int(M4_OBJECTS_PER_KIND);
      if (this.bagIdFree(id)) return id;
    }
    const start = random.int(M4_OBJECTS_PER_KIND);
    for (let i = 0; i < M4_OBJECTS_PER_KIND; i++) {
      const id = BAG_ID_BASE + ((start + i) % M4_OBJECTS_PER_KIND);
      if (this.bagIdFree(id)) return id;
    }
    return -1;
  }

  private bagIdFree(id: number): boolean {
    if (this.bags.has(id)) return false;
    const gone = this.retired.get(id);
    return gone === undefined || this.world.tick - gone >= this.world.limits.loot.bagIdReuseTicks;
  }

  private mayPickUp(player: Player, bag: Bag): boolean {
    if (player.faction !== Faction.Crew) return false;
    // Nur das Team des früheren Trägers, er selbst eingeschlossen (Kapitel 6).
    return player.uid === bag.ownerUid || (bag.ownerParty !== 0 && player.party === bag.ownerParty);
  }

  private beginBag(player: Player, object: InteractTarget): InteractStart | InteractDenied {
    const bag = this.bagFor(object);
    if (!bag) return DENIED_TARGET;
    if (bag.seizer !== null) return DENIED_BUSY;
    const limits = this.world.limits.loot;
    const range = this.world.limits.crime.range;
    if (player.faction === Faction.Police) {
      return { ticks: limits.seizeTicks, activity: Activity.Bag, range };
    }
    if (!this.mayPickUp(player, bag)) return DENIED_TARGET;
    const loot = player.comp.loot;
    if (!roundRunning(this.round)) return DENIED_STATE;
    if (loot.locked || loot.pending !== null || loot.taking || this.extracting(player)) {
      return DENIED_BUSY;
    }
    if (!fits(loot, bag.items.length, bag.volume)) return DENIED_STATE;
    let ticks = 0;
    for (const item of bag.items) ticks += takeTicks(item.weight);
    return { ticks: Math.min(limits.pickupMaxTicks, ticks), activity: Activity.Bag, range };
  }

  private completeBag(player: Player, object: InteractTarget): void {
    const bag = this.bagFor(object);
    // Die erste fertige Interaktion gewinnt: Eine zweite im selben Tick findet keine Tasche mehr.
    if (!bag || 'denied' in this.beginBag(player, object)) return;
    if (player.faction === Faction.Police) {
      bag.seizer = player;
      const bounty = this.world.findSystem<BountyApi>('bounty');
      if (!bounty) {
        bag.seizer = null;
        return;
      }
      bounty.onBagSeized(player, bag.object);
      return;
    }
    const tick = this.world.tick;
    const lying = tick - bag.createdTick;
    for (const item of bag.items) item.groundTicks = (item.groundTicks ?? 0) + lying;
    this.removeBag(bag);
    this.add(player, bag.items);
    this.world.telemetry.emit({
      type: 'bag_pickup',
      tick,
      uid: player.uid,
      from: bag.ownerUid,
      bag: bag.object.id,
      items: bag.items.length,
      value: bag.value,
      seized: false,
    });
  }

  private bagFor(object: InteractTarget): Bag | undefined {
    if (isPlayerTarget(object) || object.kind !== 'bag') return undefined;
    const bag = this.bags.get(object.id);
    return bag?.object === object ? bag : undefined;
  }

  // -------------------------------------------------------------------------

  private voidItems(items: readonly CarriedItem[], reason: VoidReason): void {
    if (items.length === 0 || !this.round) return;
    this.world.ledger.submit(
      this.name,
      {
        kind: 'voidItems',
        roundId: this.round.roundId(),
        itemIds: items.map((item) => item.itemId),
        reason,
      },
      0,
    );
  }

  private lost(player: Player, reason: LootLostReason, items: number, value: number): void {
    this.world.emit({
      event: { type: EventType.LootLost, reason, items: Math.min(255, items), value },
      to: { kind: 'player', id: player.id },
    });
  }

  private booking(player: Player, code: BookingCode): void {
    this.world.emit({
      event: { type: EventType.Booking, op: BookingOp.Take, code },
      to: { kind: 'player', id: player.id },
    });
  }

  private statusOf(player: Player): PlayerStatus {
    return this.life ? this.life.statusOf(player) : PlayerStatus.Alive;
  }

  private extracting(player: Player): boolean {
    return this.world.findSystem<ExtractionApi>('extraction')?.inProgress(player) === true;
  }
}

/** Passt so viel zusätzlich in die Grenzen aus CARRY (Stücke und Volumen)? */
function fits(loot: LootState, items: number, volume: number): boolean {
  const pending = loot.pending;
  const count = loot.items.length + (pending ? 1 : 0) + items;
  const total = loot.volume + (pending ? pending.volume : 0) + volume;
  return count <= CARRY.maxItems && total <= CARRY.maxVolume;
}

function voidReasonOf(reason: LootLostReason): VoidReason {
  switch (reason) {
    case LootLostReason.Knockout:
      return 'death';
    case LootLostReason.RoundEnd:
      return 'round_end';
    case LootLostReason.BagExpired:
      return 'bag_expired';
    default:
      return 'other';
  }
}

/** Lebenspunkte und letzter Angreifer aus lifecycle, nur lesend (fehlt in manchen Tests). */
function lifeOf(player: Player): { health: number; lastDamageFrom: number } | undefined {
  return (player.comp as { life?: { health: number; lastDamageFrom: number } }).life;
}

function clampInt(value: number, max: number): number {
  if (!(value > 0)) return 0;
  return Math.min(max, Math.floor(value));
}
