import {
  Activity,
  BookingCode,
  BookingOp,
  CrimeTargetPhase,
  CrimeTargetType,
  EventType,
  Faction,
  MAX_CONTENTS_ITEMS,
  SoundKind,
  TICK_RATE,
  isCrimeTargetId,
  packCrimeTargetState,
  type CrimeKind,
  type SelfState,
} from '@heatrush/protocol';
import { LOOT_TYPES, isLoopContent, type CrimeTypeDef } from '../content/loop.server';
import { rejectReasonOf } from '../ledger/queue';
import type { LedgerOutcome } from '../ledger/types';
import type { Player } from '../world/player';
import type { World } from '../world/world';
import {
  isPlayerTarget,
  type CancelReason,
  type CrimeApi,
  type CrimeSlot,
  type CrimeTargetObject,
  type DispatchApi,
  type HeatApi,
  type HeatCause,
  type InteractDenied,
  type InteractStart,
  type InteractSystem,
  type InteractTarget,
  type PedestriansApi,
  type RoundApi,
  type SoundSystem,
} from './api';
import { roundRunning } from './round';
import type { LeaveReason } from './system';

/**
 * Was der Server über Brecheisen und Ladungen eines Spielers weiß (Self.Gear). Die Wahrheit steht
 * im Ledger: openCrime zieht die Ladung in derselben Buchung ab, die das Delikt anlegt. Dieser
 * Stand spart nur aussichtslose Versuche und füllt die Anzeige.
 */
export interface GearState {
  /** Besitzt ein Brecheisen. null = unbekannt (noch keine Antwort aus dem Ledger). */
  prybar: boolean | null;
  /** Ladungen im Server-Inventar. null = unbekannt. */
  charges: number | null;
  /** openCrime lehnte mit no_charge ab: kein Geldautomat bis zur nächsten Angabe aus enter. */
  noCharge: boolean;
}

declare module '../world/player' {
  interface PlayerComponents {
    gear: GearState;
  }
}

/** Phase eines Delikt-Ziels im Server. Opening (Buchung steht aus) zeigt der Client als Breaking. */
type Phase = 'ready' | 'breaking' | 'opening' | 'open' | 'empty';

/** Ein Platz eines offenen Ziels. */
interface Slot {
  readonly item: number;
  readonly category: number;
  readonly baseValue: number;
  readonly weight: number;
  readonly volume: number;
  /** Gebucht und genommen: Contents zeigt item 0, die Plätze verschieben sich nicht. */
  taken: boolean;
  /** Ein Nehmender wartet auf mintLoot. Niemand sonst bekommt den Platz. */
  reserved: boolean;
}

/** Laufzeit-Zustand eines Delikt-Ziels (docs/design/M4.md 4.6). */
interface Target {
  readonly object: CrimeTargetObject;
  readonly rules: CrimeTypeDef;
  /** Interaktion Aufbrechen mit der Dauer dieser Art. */
  readonly start: InteractStart;
  phase: Phase;
  /** Wer gerade aufbricht. Ein Ziel hat höchstens einen Bearbeiter. */
  by: Player | null;
  /** Wer zuletzt aufgebrochen hat: bekommt Contents nach dem Commit. */
  opener: Player | null;
  /** Tick, an dem der verzögerte Alarm auslöst, -1 = keiner geplant. */
  alarmAt: number;
  /** Alarm-Bit und Alarm-Ton bis zu diesem Tick (stiller Alarm: nie). */
  alarmUntil: number;
  nextSound: number;
  /** Der Alarm hat ausgelöst: Täter sind gemeldet, jedes Stück trägt das Merkmal. */
  reported: boolean;
  /** Alle, die seit Breaking aufgebrochen oder genommen haben. */
  readonly suspects: Set<Player>;
  slots: Slot[];
  crimeEventId: number;
  /** Ausstehende Buchung openCrime, 0 = keine. */
  opSeq: number;
  openUntil: number;
  restockTick: number;
}

const DENIED_BUSY: InteractDenied = Object.freeze({ denied: 'busy' });
const DENIED_STATE: InteractDenied = Object.freeze({ denied: 'state' });
const DENIED_TARGET: InteractDenied = Object.freeze({ denied: 'target' });

const HEAT_CAUSE: Readonly<Record<CrimeTargetType, HeatCause>> = {
  [CrimeTargetType.Kiosk]: 'kiosk',
  [CrimeTargetType.GasStation]: 'gasStation',
  [CrimeTargetType.Atm]: 'atm',
};

/** Was ein offener Platz zum Nehmen hergibt, ohne ihn zu reservieren (loot prüft beim Start). */
export interface SlotPeek {
  item: number;
  weight: number;
  volume: number;
}

/**
 * Delikte (docs/design/M4.md 4.6). Besitzt die Delikt-Ziele des Levels mit ihrem Zustand
 * `Ready -> Breaking -> Opening -> Open -> Empty -> Ready` und den Stand der Brecheisen-Ladungen.
 *
 * - Aufbrechen ist die gehaltene Interaktion aus M3 (Art 'crimeTarget'): nur Crew, ein
 *   Bearbeiter pro Ziel, Dauer, Reichweite, Sicht und Bewegung prüft interact in jedem Tick.
 * - Nach Ablauf bucht openCrime den Delikt-Eintrag (und zieht beim Geldautomaten die Ladung ab).
 *   Erst nach dem Commit ist das Ziel offen und der Inhalt gewürfelt. Ein Abbruch davor kostet
 *   nichts und bringt nichts.
 * - Der Alarm meldet alle Täter an heat und dispatch, auch die, die später noch nehmen.
 */
export class CrimeSystem implements CrimeApi {
  readonly name = 'crime';
  private world!: World;
  private interact!: InteractSystem;
  private round: RoundApi | undefined;
  private heat: HeatApi | undefined;
  private dispatch: DispatchApi | undefined;
  private sound: SoundSystem | undefined;
  private pedestrians: PedestriansApi | undefined;
  private readonly targets = new Map<number, Target>();
  /** Eine Interaktion von 1 Tick: Contents eines offenen Ziels an den, der es anwählt. */
  private peek!: InteractStart;

  init(world: World): void {
    this.world = world;
    this.interact = world.system<InteractSystem>('interact');
    this.round = world.findSystem<RoundApi>('round');
    this.heat = world.findSystem<HeatApi>('heat');
    this.dispatch = world.findSystem<DispatchApi>('dispatch');
    this.sound = world.findSystem<SoundSystem>('sound');
    this.pedestrians = world.findSystem<PedestriansApi>('pedestrians');
    const range = world.limits.crime.range;
    this.peek = Object.freeze({ ticks: 1, activity: Activity.Open, range });
    const content = world.content;
    for (const object of world.objects.values()) {
      if (object.kind !== 'crimeTarget' || !isLoopContent(content)) continue;
      const rules = content.crimeTypes[object.def.type];
      this.targets.set(object.id, {
        object,
        rules,
        start: Object.freeze({ ticks: rules.breakTicks, activity: Activity.Break, range }),
        phase: 'ready',
        by: null,
        opener: null,
        alarmAt: -1,
        alarmUntil: 0,
        nextSound: 0,
        reported: false,
        suspects: new Set(),
        slots: [],
        crimeEventId: 0,
        opSeq: 0,
        openUntil: 0,
        restockTick: 0,
      });
    }
    this.interact.register('crimeTarget', {
      begin: (player, target) => this.begin(player, target),
      complete: (player, target) => this.complete(player, target),
      cancel: (player, target, reason) => this.cancelled(player, target, reason),
    });
  }

  onJoin(player: Player, resumed: boolean): void {
    if (resumed) return;
    player.comp.gear = { prybar: null, charges: null, noCharge: false };
  }

  onLeave(player: Player, _reason: LeaveReason): void {
    for (const target of this.targets.values()) {
      target.suspects.delete(player);
      if (target.by === player) this.backToReady(target);
      if (target.opener === player) target.opener = null;
    }
  }

  onLedger(outcome: LedgerOutcome): void {
    if (outcome.op.kind !== 'openCrime') return;
    const target = this.targets.get(outcome.tag);
    if (!target || target.opSeq !== outcome.opSeq || target.phase !== 'opening') return;
    target.opSeq = 0;
    const opener = this.present(target.opener);
    const result = outcome.result;
    if (!result.ok || result.data.kind !== 'openCrime') {
      // Abgelehnt (keine Ladung, Runde zu): Das Ziel ist wieder bereit, nichts ist verbraucht.
      if (opener && rejectReasonOf(result) === 'no_charge') opener.comp.gear.noCharge = true;
      target.phase = 'ready';
      target.by = null;
      target.opener = null;
      if (opener) this.booking(opener, BookingCode.Rejected);
      return;
    }
    const data = result.data;
    const tick = this.world.tick;
    if (opener) {
      const gear = opener.comp.gear;
      gear.charges = data.charges;
      if (target.rules.needsPrybar) gear.prybar = true;
    }
    target.crimeEventId = data.crimeEventId;
    target.phase = 'open';
    target.by = null;
    target.openUntil = tick + this.world.limits.crime.openTicks;
    target.restockTick = tick + target.rules.restockTicks;
    target.slots = this.roll(target.rules);
    if (opener) {
      this.booking(opener, BookingCode.Booked);
      this.sendContents(opener, target);
    }
  }

  tick(tick: number): void {
    // Neue Bearbeiter: interact hat die Interaktion in diesem Tick begonnen (begin ändert nichts).
    // Wer im selben Tick als Zweiter kam, wird abgebrochen: Ein Ziel hat einen Bearbeiter.
    for (const player of this.world.players.values()) {
      const state = player.comp.interact;
      if (state.targetKind !== 'crimeTarget' || state.activity !== Activity.Break) continue;
      const object = state.target;
      if (object === null || isPlayerTarget(object)) continue;
      const target = this.targets.get(object.id);
      if (!target || target.by === player) continue;
      if (target.phase === 'ready') this.startBreaking(target, player, tick);
      else this.interact.cancel(player, 'target');
    }
    for (const target of this.targets.values()) this.advance(target, tick);
  }

  writeSelf(player: Player, out: SelfState): void {
    const charges = player.comp.gear.charges ?? 0;
    out.charges = Math.max(0, Math.min(255, charges));
  }

  // -------------------------------------------------------------------------
  // Für andere Systeme
  // -------------------------------------------------------------------------

  targetOf(id: number): CrimeTargetObject | undefined {
    if (!isCrimeTargetId(id)) return undefined;
    const object = this.world.objects.get(id);
    return object?.kind === 'crimeTarget' ? object : undefined;
  }

  /**
   * Zustand für den ObjectRecord (Art 3): Phase in Bits 0..1, Bit 2 solange der hörbare Alarm
   * läuft. Opening zeigt Breaking: Wie lange die Buchung dauert, geht niemanden etwas an.
   */
  stateOf(id: number): number | undefined {
    const target = this.targets.get(id);
    if (!target) return undefined;
    const phase =
      target.phase === 'ready'
        ? CrimeTargetPhase.Ready
        : target.phase === 'open'
          ? CrimeTargetPhase.Open
          : target.phase === 'empty'
            ? CrimeTargetPhase.Empty
            : CrimeTargetPhase.Breaking;
    return packCrimeTargetState(phase, this.world.tick < target.alarmUntil);
  }

  /** Inhalt eines offenen Ziels wie in Contents (0 = genommen), sonst undefined. */
  contentsOf(id: number): number[] | undefined {
    const target = this.targets.get(id);
    if (!target || target.phase !== 'open') return undefined;
    return target.slots.map((slot) => (slot.taken ? 0 : slot.item));
  }

  /** Ein belegter, nicht reservierter Platz eines offenen Ziels. Ändert nichts. */
  peekSlot(id: number, slot: number): SlotPeek | undefined {
    const found = this.openSlot(id, slot);
    if (!found) return undefined;
    return { item: found.item, weight: found.weight, volume: found.volume };
  }

  takeSlot(player: Player, id: number, slot: number): CrimeSlot | undefined {
    const target = this.targets.get(id);
    const found = this.openSlot(id, slot);
    if (!target || !found) return undefined;
    found.reserved = true;
    // Wer nimmt, ist Täter: nach dem Alarm sofort gemeldet (Abschnitt 4.6 "Alarm").
    this.addSuspect(target, player);
    return {
      item: found.item,
      category: found.category,
      baseValue: found.baseValue,
      weight: found.weight,
      volume: found.volume,
      crimeEventId: target.crimeEventId,
      reported: target.reported,
    };
  }

  releaseSlot(id: number, slot: number): void {
    const found = this.targets.get(id)?.slots[slot];
    if (found?.reserved) found.reserved = false;
  }

  confirmSlot(id: number, slot: number): void {
    const found = this.targets.get(id)?.slots[slot];
    if (!found?.reserved) return;
    found.reserved = false;
    found.taken = true;
  }

  /**
   * Stand aus dem Ledger (Ergebnis von enter, M4-C): Brecheisen und Ladungen. Löscht die Sperre
   * nach no_charge, denn kaufen kann man nur außerhalb der Stadt.
   */
  setGear(player: Player, prybar: boolean, charges: number): void {
    player.comp.gear = { prybar, charges: Math.max(0, Math.floor(charges)), noCharge: false };
  }

  // -------------------------------------------------------------------------
  // Interaktion
  // -------------------------------------------------------------------------

  private begin(player: Player, object: InteractTarget): InteractStart | InteractDenied {
    const target = this.targetFor(object);
    if (!target) return DENIED_TARGET;
    switch (target.phase) {
      case 'ready':
        return this.mayBreak(player, target) ? target.start : DENIED_STATE;
      case 'breaking':
        // Der Bearbeiter bekommt in jedem Tick dieselbe Zusage, jeder andere wartet.
        return target.by === player ? target.start : DENIED_BUSY;
      case 'open':
        return this.peek;
      default:
        return DENIED_STATE;
    }
  }

  private complete(player: Player, object: InteractTarget): void {
    const target = this.targetFor(object);
    if (!target) return;
    if (target.phase === 'open') {
      this.sendContents(player, target);
      return;
    }
    if (target.phase !== 'breaking' || target.by !== player) return;
    const account = this.round?.accountOf(player);
    if (!roundRunning(this.round) || account === undefined) {
      this.backToReady(target);
      return;
    }
    const rules = target.rules;
    // Stiller Alarm (Geldautomat): gewürfelt bei Abschluss, ohne Ton und ohne Alarm-Bit.
    if (rules.alarm === 'silent' && this.world.random.int(100) < rules.silentAlarmPct) {
      this.alarm(target, false);
    }
    target.phase = 'opening';
    target.opener = player;
    target.opSeq = this.world.ledger.submit(
      this.name,
      {
        kind: 'openCrime',
        roundId: this.round?.roundId() ?? '',
        accountId: account,
        targetKey: target.object.def.key,
        crime: crimeKindOf(target),
        tick: this.world.tick,
        reported: target.reported,
        useCharge: rules.needsPrybar,
      },
      target.object.id,
    );
    this.booking(player, BookingCode.Pending);
  }

  private cancelled(player: Player, object: InteractTarget, _reason: CancelReason): void {
    const target = this.targetFor(object);
    // Nur der Bearbeiter setzt das Ziel zurück. Ein Zweiter im selben Tick hat es nie gehabt.
    if (target && target.phase === 'breaking' && target.by === player) this.backToReady(target);
  }

  private mayBreak(player: Player, target: Target): boolean {
    if (player.faction !== Faction.Crew || !roundRunning(this.round)) return false;
    if (this.round?.accountOf(player) === undefined) return false;
    const ledger = this.world.ledger;
    if (!ledger.healthy() || ledger.busy(player)) return false;
    if (!target.rules.needsPrybar) return true;
    // Der Geldautomat braucht Brecheisen und Ladung. Unbekannt heißt: Das Ledger entscheidet.
    const gear = player.comp.gear;
    return !gear.noCharge && gear.prybar !== false && gear.charges !== 0;
  }

  private startBreaking(target: Target, player: Player, tick: number): void {
    // Neuer Durchgang erst, wenn der alte Alarm vorbei ist: Wer während des Alarms von Neuem
    // aufbricht, ist sofort gemeldet.
    if (target.reported && tick >= target.alarmUntil) {
      target.reported = false;
      target.suspects.clear();
    }
    target.phase = 'breaking';
    target.by = player;
    this.addSuspect(target, player);
    // Seit M5 (4.5): Passanten mit Sicht auf das Ziel werden Zeugen, schon beim Aufbrechen.
    this.pedestrians?.witnessAct(player, 'crime', target.object.position);
    if (target.reported) return;
    if (target.rules.alarm === 'start') this.alarm(target, true);
    else if (target.rules.alarm === 'delayed') target.alarmAt = tick + target.rules.alarmDelayTicks;
  }

  private backToReady(target: Target): void {
    target.phase = 'ready';
    target.by = null;
    // Ein abgebrochener Versuch vor dem verzögerten Alarm bleibt still.
    target.alarmAt = -1;
  }

  // -------------------------------------------------------------------------
  // Alarm, Zeiten, Inhalt
  // -------------------------------------------------------------------------

  private advance(target: Target, tick: number): void {
    const phase = target.phase;
    if (target.alarmAt >= 0 && tick >= target.alarmAt) {
      if (phase === 'breaking' || phase === 'opening' || phase === 'open') this.alarm(target, true);
      target.alarmAt = -1;
    }
    if (tick < target.alarmUntil && tick >= target.nextSound) {
      // Höchstens ein Alarm-Ton pro Sekunde und Quelle (Protokoll 2.3).
      target.nextSound = tick + TICK_RATE;
      this.sound?.noiseAt(target.object.id, target.object.position, SoundKind.Alarm);
    }
    if (phase === 'open') {
      if (tick >= target.openUntil || target.slots.every((slot) => slot.taken)) {
        target.phase = 'empty';
      }
    } else if (phase === 'empty' && tick >= target.restockTick) {
      target.phase = 'ready';
      target.slots = [];
      target.crimeEventId = 0;
      target.opener = null;
      if (tick >= target.alarmUntil) {
        target.reported = false;
        target.suspects.clear();
      }
    }
  }

  /** Alarm: meldet alle bisherigen Täter. Hörbar mit Alarm-Bit und Ton, still ohne beides. */
  private alarm(target: Target, audible: boolean): void {
    if (target.reported) return;
    const tick = this.world.tick;
    target.reported = true;
    target.alarmAt = -1;
    if (audible) {
      target.alarmUntil = tick + this.world.limits.crime.alarmTicks;
      target.nextSound = tick;
    }
    const suspects: Player[] = [];
    for (const player of target.suspects) {
      if (this.present(player)) suspects.push(player);
    }
    this.report(target, suspects);
  }

  private addSuspect(target: Target, player: Player): void {
    if (target.suspects.has(player)) return;
    target.suspects.add(player);
    if (target.reported) this.report(target, [player]);
  }

  /** Erst die Stufe, dann die Meldung: dispatch liest beim Anlegen des Einsatzes die Heat. */
  private report(target: Target, suspects: readonly Player[]): void {
    const cause = HEAT_CAUSE[target.object.def.type];
    for (const player of suspects) this.heat?.raise(player, cause);
    this.dispatch?.report(crimeKindOf(target), target.object.position, suspects);
  }

  /** Inhalt würfeln: Zahl, Art und Grundwert je Stück aus world.random. */
  private roll(rules: CrimeTypeDef): Slot[] {
    const random = this.world.random;
    const limits = this.world.limits.crime;
    const cap = Math.min(MAX_CONTENTS_ITEMS, limits.maxItems);
    const min = Math.max(0, Math.min(cap, rules.minItems));
    const max = Math.max(min, Math.min(cap, rules.maxItems));
    const count = min + random.int(max - min + 1);
    const slots: Slot[] = [];
    for (let i = 0; i < count && rules.loot.length > 0; i++) {
      const item = rules.loot[random.int(rules.loot.length)]!;
      const type = LOOT_TYPES[item];
      if (!type) continue;
      const span = Math.max(0, type.maxValue - type.minValue);
      slots.push({
        item,
        category: type.category,
        baseValue: Math.min(limits.maxItemValue, type.minValue + random.int(span + 1)),
        weight: type.weight,
        volume: type.volume,
        taken: false,
        reserved: false,
      });
    }
    return slots;
  }

  private openSlot(id: number, slot: number): Slot | undefined {
    const target = this.targets.get(id);
    if (!target || target.phase !== 'open' || !Number.isInteger(slot)) return undefined;
    const found = target.slots[slot];
    return found && !found.taken && !found.reserved ? found : undefined;
  }

  private sendContents(player: Player, target: Target): void {
    this.world.emit({
      event: {
        type: EventType.Contents,
        object: target.object.id,
        items: target.slots.map((slot) => (slot.taken ? 0 : slot.item)),
      },
      to: { kind: 'player', id: player.id },
    });
  }

  private booking(player: Player, code: BookingCode): void {
    this.world.emit({
      event: { type: EventType.Booking, op: BookingOp.Break, code },
      to: { kind: 'player', id: player.id },
    });
  }

  private targetFor(object: InteractTarget): Target | undefined {
    if (isPlayerTarget(object) || object.kind !== 'crimeTarget') return undefined;
    const target = this.targets.get(object.id);
    return target?.object === object ? target : undefined;
  }

  /** Die Figur, wenn sie noch im Spiel ist (IDs werden nach dem Verlassen neu vergeben). */
  private present(player: Player | null): Player | undefined {
    if (!player) return undefined;
    return this.world.players.get(player.id) === player ? player : undefined;
  }
}

/** Art des Delikts im Ledger und im Lagebild: gleich der Art des Ziels (1 bis 3). */
function crimeKindOf(target: Target): CrimeKind {
  return target.object.def.type as CrimeKind;
}
