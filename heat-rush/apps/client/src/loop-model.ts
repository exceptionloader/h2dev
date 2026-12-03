import type { RoundInfo } from '@heatrush/client-core';
import {
  CRIME_KINDS,
  CRIME_TARGET_TYPES,
  EXTRACTION_NAMES,
  OUTFITS,
  SHOP_SKUS,
  VEHICLE_NAMES,
  VEHICLE_PAINT_NAMES,
  VEHICLE_PAINTS,
  type Side,
  type TextKey,
} from '@heatrush/content';
import {
  BAG_STATE_REACHABLE,
  BookingCode,
  BookingOp,
  CARRY_UNITS_PER_KG,
  CarryFlag,
  CrimeTargetPhase,
  CrimeTargetType,
  ExtractPhase,
  ExtractPointFlag,
  IncidentState,
  LootLostReason,
  MAX_HEAT,
  PayoutFlag,
  PayoutReason,
  PlayerStatus,
  RoundPhase,
  SEEN_AGE_NONE,
  TICK_RATE,
  dequantizeMarker,
  dequantizePos,
  isPoliceOutfit,
  unpackCrimeTargetState,
  type BagRecord,
  type BookingEvent,
  type CarryState,
  type CrimeTargetRecord,
  type ExtractState,
  type IncidentEvent,
  type LootLostEvent,
  type PayoutEvent,
  type SelfState,
} from '@heatrush/protocol';
import { FULL_SPEED_SCALE, loadSpeedScale, type Vec3 } from '@heatrush/sim';
import type { ApiFailure } from './account';
import { msg, type Message } from './i18n';
import type { IconName } from './icons';
import type { InteractHint } from './interact-model';

/*
 * Anzeige des Crime-Loops (M4) als reine Daten: Runde, Beute, Extraction, Einsatz und Meldungen.
 * Alles stammt aus dem, was der Server diesem Spieler geschickt hat. Nichts hier entscheidet
 * etwas: Ob ein Wunsch (Nehmen, Ablegen, Extraction) wirkt, sagt allein der Server.
 */

/** Übersetzt einen Schlüssel für einen Platzhalter in einem anderen Text. */
export type Translate = (key: TextKey) => string;

// ---------------------------------------------------------------------------
// Runde
// ---------------------------------------------------------------------------

export interface RoundClock {
  readonly minutes: number;
  /** Zweistellig ("05"). */
  readonly seconds: string;
}

/** Restzeit der Runde als Uhr. null ohne Runde. */
export function roundClock(ticksLeft: number | null): RoundClock | null {
  if (ticksLeft === null || !Number.isFinite(ticksLeft)) return null;
  const total = Math.max(0, Math.ceil(ticksLeft / TICK_RATE));
  return { minutes: Math.floor(total / 60), seconds: String(total % 60).padStart(2, '0') };
}

export type RoundBannerKind = 'final' | 'ended' | 'aborted';

export interface RoundBanner {
  readonly kind: RoundBannerKind;
  readonly lines: readonly Message[];
}

/**
 * Balken über die ganze Breite: ab der Schlussphase mit Restzeit in Minuten (aufgerundet), bei
 * Beute zusätzlich die Warnung, dass sie am Ende verfällt (Kapitel 3). Danach Ende oder Abbruch.
 */
export function roundBanner(
  round: Readonly<RoundInfo> | null,
  ticksLeft: number | null,
  carrying: boolean,
): RoundBanner | null {
  if (!round) return null;
  switch (round.phase) {
    case RoundPhase.Final: {
      const minutes = Math.max(1, Math.ceil(Math.max(0, ticksLeft ?? 0) / (TICK_RATE * 60)));
      const lines = [msg('round.final', { minutes })];
      if (carrying) lines.push(msg('round.finalLoot'));
      return { kind: 'final', lines };
    }
    case RoundPhase.Ended:
      return { kind: 'ended', lines: [msg('round.ended')] };
    case RoundPhase.Aborted:
      return { kind: 'aborted', lines: [msg('round.aborted')] };
    default:
      return null;
  }
}

/**
 * Punktetafel (Tab): das eigene Team mit Namen, die Gegenseite nur als Zahl (8.2). Die Zahlen
 * erneuert der Server höchstens alle 10 Sekunden.
 */
export function scoreboardLines(round: Readonly<RoundInfo> | null, side: Side | null): Message[] {
  if (!round) return [];
  const crew = msg('round.scoreCrew', { count: round.crew });
  const police = msg('round.scorePolice', { count: round.police });
  return side === 'police' ? [police, crew] : [crew, police];
}

// ---------------------------------------------------------------------------
// Heat
// ---------------------------------------------------------------------------

/** Text zur Heat-Stufe. Kein Grund und kein Hinweis, warum sie hält oder sinkt (8.2). */
export function heatText(heat: number): Message {
  const level = Math.max(0, Math.min(MAX_HEAT, Math.floor(heat) || 0));
  return level === 0 ? msg('heat.none') : msg('heat.level', { level });
}

// ---------------------------------------------------------------------------
// Beute
// ---------------------------------------------------------------------------

export interface CarryView {
  readonly items: number;
  /** Gewicht in kg (eine Nachkommastelle). */
  readonly kilograms: number;
  readonly value: number;
  readonly hot: boolean;
  readonly locked: boolean;
  /** Das Gewicht bremst (dieselbe Regel wie in der Vorhersage, packages/sim). */
  readonly heavy: boolean;
}

/** Getragene Beute für die Anzeige. null, wenn nichts getragen wird. */
export function carryView(carry: Readonly<CarryState> | undefined): CarryView | null {
  if (!carry || !(carry.items > 0)) return null;
  return {
    items: carry.items,
    kilograms: Math.round((carry.weight / CARRY_UNITS_PER_KG) * 10) / 10,
    value: carry.value,
    hot: (carry.flags & CarryFlag.Hot) !== 0,
    locked: (carry.flags & CarryFlag.Locked) !== 0,
    heavy: loadSpeedScale(carry.weight) < FULL_SPEED_SCALE,
  };
}

/**
 * Ob der Knopf "Beute ablegen" zu sehen ist: Beute da, Figur lebt, keine Buchung offen. Was der
 * Server daraus macht (Abklingzeit, Sperre), entscheidet er selbst.
 */
export function canDropLoot(self: Readonly<SelfState> | null): boolean {
  if (!self || self.status !== PlayerStatus.Alive) return false;
  if (!(self.carry.items > 0) || (self.carry.flags & CarryFlag.Locked) !== 0) return false;
  return self.extract.phase === ExtractPhase.None;
}

/** Plätze eines Inhalts, die noch belegt sind (0 = genommen, die Plätze verschieben sich nicht). */
export function takeableSlots(items: readonly number[] | undefined): number[] {
  const slots: number[] = [];
  if (!items) return slots;
  items.forEach((item, slot) => {
    if (item > 0) slots.push(slot);
  });
  return slots;
}

// ---------------------------------------------------------------------------
// Extraction
// ---------------------------------------------------------------------------

export interface ExtractMark {
  readonly id: number;
  readonly name: TextKey;
  /** Mitte in Metern. Die Höhe nennt der Server nicht. */
  readonly x: number;
  readonly z: number;
  readonly radius: number;
  readonly smallOnly: boolean;
  readonly footOnly: boolean;
}

function pointName(id: number): TextKey {
  return Object.hasOwn(EXTRACTION_NAMES, id)
    ? EXTRACTION_NAMES[id as keyof typeof EXTRACTION_NAMES]
    : 'extract.start';
}

/**
 * Bekannte aktive Punkte. Der Server nennt sie nur, solange der Spieler Beute trägt (Kapitel 5,
 * 8.2): Ohne Beute ist die Liste leer und der Client kennt keinen Punkt.
 */
export function extractMarks(extract: Readonly<ExtractState> | undefined): ExtractMark[] {
  if (!extract) return [];
  return extract.points.map((point) => ({
    id: point.id,
    name: pointName(point.id),
    x: dequantizeMarker(point.x),
    z: dequantizeMarker(point.z),
    radius: point.radius,
    smallOnly: (point.flags & ExtractPointFlag.SmallOnly) !== 0,
    footOnly: (point.flags & ExtractPointFlag.FootOnly) !== 0,
  }));
}

/** Rand innerhalb der Zone, damit der Knopf nicht an der Kante flackert (Meter). */
const ZONE_MARGIN = 0.25;

/** Punkt, in dessen Zone die Füße stehen (waagerecht), sonst null. */
export function markAt(feet: Vec3, marks: readonly ExtractMark[]): ExtractMark | null {
  for (const mark of marks) {
    const distance = Math.hypot(feet.x - mark.x, feet.z - mark.z);
    if (distance <= Math.max(0, mark.radius - ZONE_MARGIN)) return mark;
  }
  return null;
}

/**
 * Ob der Knopf "Extraction starten" zu sehen ist: lebend, mit Beute, keine Extraction läuft, in
 * der Zone eines bekannten Punktes. Alle übrigen Bedingungen prüft der Server und antwortet für
 * jede mit demselben Denied.
 */
export function extractCandidate(self: Readonly<SelfState> | null, feet: Vec3): ExtractMark | null {
  if (!self || self.status !== PlayerStatus.Alive || !(self.carry.items > 0)) return null;
  if (self.extract.phase !== ExtractPhase.None) return null;
  return markAt(feet, extractMarks(self.extract));
}

export interface ExtractProgress {
  readonly point: number;
  readonly booking: boolean;
  readonly seconds: number;
  readonly text: Message;
}

/** Laufende Extraction: Balken mit Restzeit, danach "Wird gutgeschrieben". */
export function extractProgress(
  extract: Readonly<ExtractState> | undefined,
): ExtractProgress | null {
  if (!extract || extract.phase === ExtractPhase.None) return null;
  if (extract.phase === ExtractPhase.Booking) {
    return { point: extract.point, booking: true, seconds: 0, text: msg('extract.booking') };
  }
  const seconds = Math.max(0, Math.ceil(extract.left / TICK_RATE));
  return {
    point: extract.point,
    booking: false,
    seconds,
    text: msg('extract.running', { seconds }),
  };
}

// ---------------------------------------------------------------------------
// Ziele: Delikt-Ziele und Taschen
// ---------------------------------------------------------------------------

/** Was der Client über die eigene Ausrüstung weiß: Ladungen aus Self.Gear, Brecheisen aus dem Schließfach. */
export interface GearKnowledge {
  readonly charges: number;
  /** null: unbekannt (Schließfach noch nicht geladen). */
  readonly prybar: boolean | null;
}

export function crimeTargetIcon(type: number): IconName {
  return type === CrimeTargetType.Atm ? 'atm' : 'register';
}

function crimeTargetName(type: number): TextKey {
  return Object.hasOwn(CRIME_TARGET_TYPES, type)
    ? CRIME_TARGET_TYPES[type]!.nameKey
    : 'crime.targetKiosk';
}

/**
 * Hinweis an einem Delikt-Ziel. Polizisten brechen nicht auf. Am Geldautomaten sagt der Hinweis,
 * was fehlt (Brecheisen oder Ladung), damit niemand umsonst davor steht (6a). Ob es wirklich
 * fehlt, prüft der Server mit der Buchung.
 */
export function crimeTargetHint(
  record: Readonly<CrimeTargetRecord>,
  side: Side | null,
  gear: GearKnowledge,
): InteractHint | null {
  const { phase } = unpackCrimeTargetState(record.state);
  const name = msg(crimeTargetName(record.targetType));
  const icon = crimeTargetIcon(record.targetType);
  switch (phase) {
    case CrimeTargetPhase.Ready:
    case CrimeTargetPhase.Breaking: {
      if (side !== 'crew') return null;
      if (record.targetType === CrimeTargetType.Atm) {
        if (gear.prybar === false) return { action: msg('crime.needPrybar'), name, icon };
        if (gear.charges <= 0) return { action: msg('crime.needCharge'), name, icon };
      }
      return { action: msg('interact.hintBreak'), name, icon };
    }
    case CrimeTargetPhase.Open:
      return { action: msg('interact.hintTake'), name, icon };
    case CrimeTargetPhase.Empty:
      return { action: msg('crime.empty'), name, icon };
  }
}

/**
 * Hinweis an einer Tasche, nur wenn der Server sagt, dass dieser Spieler sie aufheben (Team)
 * oder sicherstellen (Polizei) darf (Bit 0). Sonst ist sie kein Ziel.
 */
export function bagHint(record: Readonly<BagRecord>, side: Side | null): InteractHint | null {
  if ((record.state & BAG_STATE_REACHABLE) === 0 || side === null) return null;
  return {
    action: msg(side === 'police' ? 'interact.hintSeize' : 'interact.hintBag'),
    name: msg(record.tier === 2 ? 'bag.crate' : 'bag.bag'),
    icon: 'bag',
  };
}

/** Zielpunkt eines Datensatzes in Metern (dieselbe Stelle, die der Server prüft). */
export function recordPoint(record: { x: number; y: number; z: number }): Vec3 {
  return { x: dequantizePos(record.x), y: dequantizePos(record.y), z: dequantizePos(record.z) };
}

// ---------------------------------------------------------------------------
// Kleidung
// ---------------------------------------------------------------------------

const CREW_OUTFITS: readonly number[] = Object.keys(OUTFITS)
  .map(Number)
  .filter((outfit) => !isPoliceOutfit(outfit))
  .sort((a, b) => a - b);

/**
 * Welche Kleidung der Client als nächste wünscht. Der Server nennt die eigene Kleidung nicht im
 * eigenen Zustand: Der Client merkt sich, was zuletzt fertig gewechselt wurde. Liegt er falsch,
 * lehnt der Server ab (gleiche Kleidung) und der nächste Wunsch nimmt die andere.
 */
export class OutfitTracker {
  private current = CREW_OUTFITS[0] ?? 0;
  private wanted: number | null = null;

  /** Neue Verbindung: Eingestiegen wird mit der Standardkleidung. */
  reset(): void {
    this.current = CREW_OUTFITS[0] ?? 0;
    this.wanted = null;
  }

  /** Kleidung für den nächsten Wunsch. */
  next(): number {
    const index = CREW_OUTFITS.indexOf(this.current);
    const next = CREW_OUTFITS[(index + 1) % Math.max(1, CREW_OUTFITS.length)] ?? 0;
    this.wanted = next;
    return next;
  }

  /** Der Server hat den Wunsch abgelehnt, weil es dieselbe Kleidung war: weiterzählen. */
  rejected(): void {
    if (this.wanted !== null) this.current = this.wanted;
    this.wanted = null;
  }

  /** Der Wechsel ist durchgelaufen (die Aktivität endete mit voller Zeit). */
  finished(): void {
    if (this.wanted !== null) this.current = this.wanted;
    this.wanted = null;
  }

  /** Abgebrochen (Bewegung, Treffer): Es bleibt die alte Kleidung. */
  cancelled(): void {
    this.wanted = null;
  }
}

// ---------------------------------------------------------------------------
// Ereignisse: Einsatz, Gutschrift, Verlust, Buchung
// ---------------------------------------------------------------------------

/**
 * Seit M5: Taschendiebstahl (7) und Autodiebstahl (8). Solange CRIME_KINDS in packages/content
 * sie nicht nennt, stehen die Namen hier (die Texte gibt es schon in beiden Sprachen).
 */
const STREET_CRIME_KEYS: Readonly<Record<number, TextKey>> = Object.freeze({
  7: 'crime.kindPickpocket',
  8: 'crime.kindCarTheft',
});

export function crimeKindName(crime: number): TextKey {
  if (Object.hasOwn(CRIME_KINDS, crime)) return CRIME_KINDS[crime]!.nameKey;
  return Object.hasOwn(STREET_CRIME_KEYS, crime) ? STREET_CRIME_KEYS[crime]! : 'crime.kindShots';
}

/**
 * Fahrzeug der letzten Sichtung (Incident.seenModel und seenPaint, seit M5): Modell und Lack als
 * Text und Farbfeld. 'foot': zu Fuß gesehen. null: keine Sichtung oder Modell unbekannt.
 */
export type SeenVehicle =
  'foot' | { readonly model: TextKey; readonly paint: TextKey; readonly color: string };

export function seenVehicle(event: IncidentEvent): SeenVehicle | null {
  if (event.seenAge === SEEN_AGE_NONE) return null;
  if (event.seenModel === 0) return 'foot';
  if (!Object.hasOwn(VEHICLE_NAMES, event.seenModel)) return null;
  const paint = Math.max(0, Math.min(VEHICLE_PAINTS.length - 1, event.seenPaint | 0));
  return {
    model: VEHICLE_NAMES[event.seenModel as keyof typeof VEHICLE_NAMES],
    paint: VEHICLE_PAINT_NAMES[paint] ?? 'vehicle.paintWhite',
    color: VEHICLE_PAINTS[paint] ?? '#ffffff',
  };
}

export interface IncidentCard {
  readonly crime: TextKey;
  readonly heat: number;
  /** Ort des Alarms in Metern. */
  readonly alarm: { readonly x: number; readonly z: number };
  /** Letzte erlaubte Sichtung mit Alter in Sekunden, null ohne. */
  readonly seen: { readonly x: number; readonly z: number; readonly seconds: number } | null;
  /** Seit M5: Fahrzeug der letzten Sichtung (seenVehicle). */
  readonly vehicle: SeenVehicle | null;
  /** Gemeldeter Extraction-Punkt, null ohne. */
  readonly extract: {
    readonly id: number;
    readonly name: TextKey;
    readonly x: number;
    readonly z: number;
  } | null;
  readonly ended: boolean;
}

/** So lange bleibt eine beendete Einsatz-Karte stehen. */
export const INCIDENT_ENDED_MS = 6000;

/**
 * Einsatz-Karte eines zugeteilten Polizisten. Sie zeigt nur, was im Ereignis Incident steht: nie
 * Zahl oder Position der Täter, nur Alarm-Ort, letzte erlaubte Sichtung und gemeldeten Punkt.
 */
export class IncidentBoard {
  private card: { event: IncidentEvent; atMs: number } | null = null;
  private endedAtMs: number | null = null;

  /** Ein Ereignis Incident. Liefert die Meldung für die Zeile oben, sonst null. */
  apply(event: IncidentEvent, nowMs: number, tr: Translate): Message | null {
    this.card = { event, atMs: nowMs };
    if (event.state === IncidentState.Ended) {
      this.endedAtMs = nowMs;
      return msg('dispatch.ended');
    }
    this.endedAtMs = null;
    if (event.state === IncidentState.New) {
      return msg('dispatch.new', { crime: tr(crimeKindName(event.crime)) });
    }
    return null;
  }

  view(nowMs: number): IncidentCard | null {
    const card = this.card;
    if (!card) return null;
    if (this.endedAtMs !== null && nowMs - this.endedAtMs > INCIDENT_ENDED_MS) {
      this.card = null;
      this.endedAtMs = null;
      return null;
    }
    const event = card.event;
    const elapsed = Math.max(0, Math.floor((nowMs - card.atMs) / 1000));
    const point = event.extract;
    return {
      crime: crimeKindName(event.crime),
      heat: Math.max(0, Math.min(MAX_HEAT, event.heat)),
      alarm: { x: dequantizeMarker(event.x), z: dequantizeMarker(event.z) },
      seen:
        event.seenAge === SEEN_AGE_NONE
          ? null
          : {
              x: dequantizeMarker(event.seenX),
              z: dequantizeMarker(event.seenZ),
              seconds: event.seenAge + elapsed,
            },
      vehicle: seenVehicle(event),
      extract:
        point >= 1 && point <= 6
          ? {
              id: point,
              name: pointName(point),
              x: dequantizeMarker(event.exX),
              z: dequantizeMarker(event.exZ),
            }
          : null,
      ended: this.endedAtMs !== null,
    };
  }

  reset(): void {
    this.card = null;
    this.endedAtMs = null;
  }
}

const PAYOUT_KEYS: Readonly<Record<PayoutReason, TextKey>> = Object.freeze({
  [PayoutReason.Extraction]: 'payout.extraction',
  [PayoutReason.Arrest]: 'payout.arrest',
  [PayoutReason.Knockout]: 'payout.knockout',
  [PayoutReason.Seizure]: 'payout.seizure',
  [PayoutReason.Salary]: 'payout.salary',
});

/** Gutschrift als Meldungen: Grund, Betrag und, bei flags, warum gekürzt oder ohne Prämie. */
export function payoutMessages(event: PayoutEvent): Message[] {
  const lines = [
    msg(Object.hasOwn(PAYOUT_KEYS, event.reason) ? PAYOUT_KEYS[event.reason] : 'payout.salary'),
    msg('payout.amount', { cash: event.cash, rep: event.rep }),
  ];
  if ((event.flags & PayoutFlag.Reduced) !== 0) lines.push(msg('payout.reduced'));
  if ((event.flags & PayoutFlag.NoBounty) !== 0) lines.push(msg('payout.noBounty'));
  return lines;
}

const LOOT_LOST_KEYS: Readonly<Record<LootLostReason, TextKey>> = Object.freeze({
  [LootLostReason.Knockout]: 'lootlost.knockout',
  [LootLostReason.Arrested]: 'lootlost.arrested',
  [LootLostReason.RoundEnd]: 'lootlost.roundEnd',
  [LootLostReason.Dropped]: 'lootlost.dropped',
  [LootLostReason.BagExpired]: 'lootlost.bagExpired',
  [LootLostReason.VehicleSeized]: 'lootlost.vehicleSeized',
  [LootLostReason.VehicleExpired]: 'lootlost.vehicleExpired',
});

export function lootLostMessages(event: LootLostEvent): Message[] {
  return [
    msg(
      Object.hasOwn(LOOT_LOST_KEYS, event.reason)
        ? LOOT_LOST_KEYS[event.reason]
        : 'lootlost.dropped',
    ),
    msg('lootlost.summary', { items: event.items, value: event.value }),
  ];
}

const BOOKING_REJECTED: Readonly<Record<BookingOp, TextKey>> = Object.freeze({
  [BookingOp.Take]: 'booking.takeRejected',
  [BookingOp.Break]: 'booking.breakRejected',
  [BookingOp.Extract]: 'booking.extractRejected',
  [BookingOp.Enter]: 'booking.enterRejected',
  [BookingOp.Hotwire]: 'booking.hotwireRejected',
});

/** Stand einer eigenen Buchung als Meldung, null wenn es nichts zu sagen gibt. */
export function bookingMessage(event: BookingEvent): Message | null {
  switch (event.code) {
    case BookingCode.Pending:
      return msg('booking.pending');
    case BookingCode.Rejected:
      return msg(
        Object.hasOwn(BOOKING_REJECTED, event.op) ? BOOKING_REJECTED[event.op] : 'booking.rejected',
      );
    case BookingCode.Booked:
      return event.op === BookingOp.Extract ? msg('extract.done') : null;
    default:
      return null;
  }
}

/** Eigene Bilanz einer Runde für das Endbild: nur, was dieser Client selbst gemeldet bekam. */
export class RoundSummary {
  cash = 0;
  rep = 0;
  payouts = 0;
  lostItems = 0;
  lostValue = 0;

  addPayout(event: PayoutEvent): void {
    this.cash += Math.max(0, event.cash);
    this.rep += Math.max(0, event.rep);
    this.payouts++;
  }

  addLoss(event: LootLostEvent): void {
    // Abgelegte Beute ist nicht verloren: Sie liegt als Tasche da und kann wieder aufgehoben werden.
    if (event.reason === LootLostReason.Dropped) return;
    this.lostItems += Math.max(0, event.items);
    this.lostValue += Math.max(0, event.value);
  }

  get empty(): boolean {
    return this.payouts === 0 && this.lostItems === 0;
  }

  lines(): Message[] {
    const lines = [msg('payout.amount', { cash: this.cash, rep: this.rep })];
    if (this.lostItems > 0) {
      lines.push(msg('lootlost.summary', { items: this.lostItems, value: this.lostValue }));
    }
    return lines;
  }

  reset(): void {
    this.cash = 0;
    this.rep = 0;
    this.payouts = 0;
    this.lostItems = 0;
    this.lostValue = 0;
  }
}

// ---------------------------------------------------------------------------
// Menü zwischen den Einsätzen
// ---------------------------------------------------------------------------

const API_ERROR_KEYS: Readonly<Record<ApiFailure, TextKey>> = Object.freeze({
  network: 'error.serverUnreachable',
  unauthorized: 'menu.errorUnknown',
  rate_limited: 'menu.errorUnknown',
  bad_request: 'menu.errorUnknown',
  in_city: 'menu.inCity',
  price_changed: 'menu.errorPriceChanged',
  conflict: 'menu.errorConflict',
  key_reuse: 'menu.errorUnknown',
  insufficient: 'menu.errorInsufficient',
  limit: 'menu.errorLimit',
  round_closed: 'round.joinClosed',
  side_locked: 'round.kickSideLocked',
  unknown: 'menu.errorUnknown',
});

/** Text zu einem Fehler der API. Codes wie key_reuse sind Alarme für den Betrieb, nicht für den Spieler. */
export function apiErrorKey(error: ApiFailure): TextKey {
  return API_ERROR_KEYS[error];
}

/**
 * Nach diesen Fehlern stimmt das gezeigte Schließfach nicht mehr (anderer Preis, Item schon
 * verkauft): Es wird neu geladen, bevor der Spieler noch einmal wählt.
 */
export function needsLockerReload(error: ApiFailure): boolean {
  return error === 'price_changed' || error === 'conflict';
}

/** Restzeit der Hehler-Periode in ganzen Minuten (aufgerundet), gezählt ab dem Laden. */
export function periodMinutes(expiresInS: number, elapsedMs: number): number {
  const left = Math.max(0, expiresInS - Math.max(0, elapsedMs) / 1000);
  return Math.ceil(left / 60);
}

/**
 * Auswahl beim Hehler. Sie hält nur IDs, die im zuletzt geladenen Schließfach stehen: Nach dem
 * Neuladen fällt weg, was nicht mehr da ist.
 */
export class FenceSelection {
  private readonly ids = new Set<string>();

  toggle(id: string, on: boolean): void {
    if (on) this.ids.add(id);
    else this.ids.delete(id);
  }

  has(id: string): boolean {
    return this.ids.has(id);
  }

  /** Nach dem Laden des Schließfachs: nur behalten, was es noch gibt. */
  retain(available: readonly string[]): void {
    const keep = new Set(available);
    for (const id of [...this.ids]) if (!keep.has(id)) this.ids.delete(id);
  }

  clear(): void {
    this.ids.clear();
  }

  /** Höchstens so viele, wie eine Anfrage verkaufen darf, in fester Reihenfolge. */
  list(max: number): string[] {
    return [...this.ids].sort().slice(0, max);
  }

  get size(): number {
    return this.ids.size;
  }
}

/**
 * SKU eines Ladenartikels über seinen Namen in SHOP_SKUS. So steht die SKU nur einmal in den
 * Daten (packages/content), und der Client vergleicht nie mit einem eigenen Literal.
 */
export function skuNamed(nameKey: TextKey): string | null {
  return Object.keys(SHOP_SKUS).find((sku) => SHOP_SKUS[sku]?.nameKey === nameKey) ?? null;
}

/** Brecheisen und Ladung (für den Hinweis am Geldautomaten und die Anzeige im Laden). */
export const PRYBAR_SKU = skuNamed('shop.prybar');
export const PRYBAR_CHARGE_SKU = skuNamed('shop.prybarCharge');
