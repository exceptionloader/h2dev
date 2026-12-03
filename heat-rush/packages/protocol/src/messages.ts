/**
 * Alle Nachrichten zwischen Client und Server (Protokoll Version 5, siehe docs/design/M3.md,
 * docs/design/M4.md und docs/design/M5.md).
 * Der Snapshot steht in snapshot.ts.
 *
 * Wichtig für den Anti-Cheat: Es gibt eine feste, kleine Liste von Nachrichtentypen.
 * Der Client kann nur EINGABEN und WÜNSCHE (Aktionen) senden. Es existiert keine Nachricht, mit
 * der ein Client eine Position, einen Treffer, Geld oder einen anderen Spielzustand behaupten
 * könnte.
 */
import { ByteReader, ByteWriter, ProtocolError } from './codec';
import {
  BUTTON_MASK,
  CRASH_FORCE_MAX,
  EventType,
  HitZone,
  VEHICLE_MODEL_MAX,
  VEHICLE_PAINT_COUNT,
  WEATHER_RAMP_TICKS,
  ID_SELF,
  MAX_CLIENT_MESSAGE_BYTES,
  MAX_CONTENTS_ITEMS,
  MAX_EVENTS_BYTES,
  MAX_EVENTS_PER_MESSAGE,
  MAX_NAME_CHARS,
  MAX_TICKET_BYTES,
  MAX_CARRY_ITEMS,
  MAX_HEAT,
  EXTRACTION_POINTS,
  MOVE_AXIS_MAX,
  PAYOUT_FLAG_MASK,
  PITCH_LIMIT,
  SEEN_AGE_NONE,
  SOUND_SECTORS,
  SOUND_VOLUME_MAX,
  WEAPON_SLOTS,
  isActionCode,
  isActionKind,
  isArrestKind,
  isBookingCode,
  isBookingOp,
  isContainerId,
  isCrimeKind,
  isCrimeTargetId,
  isEntityId,
  isFaction,
  isFeedKind,
  isHitZone,
  isIncidentState,
  isInputDevice,
  isKickReason,
  isLootLostReason,
  isPayoutReason,
  isRoundPhase,
  isShotImpact,
  isSoundKind,
  isSoundRange,
  isTargetId,
  isHandle,
  isTeamSlot,
  isValidActionParams,
  isVehicleDamageCause,
  isWeather,
  type ActionCode,
  type ActionKind,
  type ArrestKind,
  type BookingCode,
  type BookingOp,
  type CrimeKind,
  type Faction,
  type FeedKind,
  type IncidentState,
  type InputDevice,
  type KickReason,
  type LootLostReason,
  type PayoutReason,
  type RoundPhase,
  type ShotImpact,
  type SoundKind,
  type SoundRange,
  type VehicleDamageCause,
  type Weather,
} from './constants';
import { SNAPSHOT_OP, decodeSnapshot, encodeSnapshot, type SnapshotMessage } from './snapshot';
import { CHARACTER_STATE_BYTES, readState, writeState, type CharacterState } from './state';

export const ClientOp = {
  Hello: 0x01,
  Input: 0x02,
  Action: 0x03,
} as const;

export const ServerOp = {
  Welcome: 0x81,
  Snapshot: SNAPSHOT_OP,
  PlayerInfo: 0x83,
  Kick: 0x84,
  Events: 0x85,
  ActionResult: 0x86,
  /** Seit M4: Phase und Ende der Runde. */
  Round: 0x87,
  /** Seit M5: Tageszeit und Wetter. */
  Env: 0x88,
} as const;

// ---------------------------------------------------------------------------
// Client -> Server
// ---------------------------------------------------------------------------

export interface HelloMessage {
  type: 'hello';
  protocolVersion: number;
  /** Eingabegerät des Spielers. Nur eine Angabe für die Auswertung, kein Recht. */
  device: InputDevice;
  /** Kurzlebiges, signiertes Sitzungs-Ticket vom API-Server. */
  ticket: string;
}

export interface InputMessage {
  type: 'input';
  /**
   * Server-Tick, für den diese Eingabe gilt. Der Server simuliert jede Eingabe genau in dem
   * Tick, den sie nennt. Der Client läuft dem Server deshalb ein paar Ticks voraus.
   */
  tick: number;
  /** Tick des letzten Snapshots, den der Client verarbeitet hat (0 = noch keiner). */
  ackTick: number;
  /**
   * Wie weit hinter ackTick der Client andere Spieler gerade darstellt, in 1/16 Tick (0..255).
   * Der Server glaubt dem Wert nur in engen Grenzen (Lag Compensation).
   */
  viewDelay: number;
  /** Seitwärts (-127..127, rechts positiv). */
  moveX: number;
  /** Vorwärts (-127..127, vorwärts positiv). */
  moveZ: number;
  /** Blickrichtung horizontal, 65536 Einheiten = 360°. */
  yaw: number;
  /** Blickrichtung vertikal, 16384 Einheiten = 90°, begrenzt auf ±PITCH_LIMIT. Positiv = nach oben. */
  pitch: number;
  /** Bitmaske aus Button (uint16). */
  buttons: number;
  /** Gewählter Waffen-Slot, 0 bis WEAPON_SLOTS - 1. */
  slot: number;
  /**
   * Ziel für "interagieren": 0 = keins, sonst ein Handle, ein Team-Platz oder die ID eines
   * Welt-Objekts (siehe isTargetId). Der Server löst nur IDs auf, die er genau diesem Client
   * übertragen hat. Ob das Ziel erreichbar ist, prüft allein der Server.
   */
  target: number;
}

/** Ein Wunsch außerhalb der Eingabe-Frames (Menüs, Wiedereinstieg). Der Server antwortet mit ActionResult. */
export interface ActionMessage {
  type: 'action';
  /** Vom Client gewählte Nummer. Der Server schickt sie in der Antwort zurück. */
  requestId: number;
  kind: ActionKind;
  /** Zwei Parameter (uint32), deren Bedeutung von kind abhängt. */
  a: number;
  b: number;
}

export type ClientMessage = HelloMessage | InputMessage | ActionMessage;

export const INPUT_MESSAGE_BYTES = 21;
export const ACTION_MESSAGE_BYTES = 12;

export function encodeClientMessage(message: ClientMessage): Uint8Array {
  const writer = new ByteWriter(32);
  switch (message.type) {
    case 'hello':
      writer
        .u8(ClientOp.Hello)
        .u16(message.protocolVersion)
        .u8(message.device)
        .string(message.ticket, MAX_TICKET_BYTES);
      break;
    case 'input':
      writer
        .u8(ClientOp.Input)
        .u32(message.tick)
        .u32(message.ackTick)
        .u8(message.viewDelay)
        .i8(message.moveX)
        .i8(message.moveZ)
        .u16(message.yaw)
        .i16(message.pitch)
        .u16(message.buttons)
        .u8(message.slot)
        .u16(message.target);
      break;
    case 'action':
      writer
        .u8(ClientOp.Action)
        .u16(message.requestId)
        .u8(message.kind)
        .u32(message.a)
        .u32(message.b);
      break;
  }
  return writer.finish();
}

/**
 * Liest nur die Versionsnummer eines Hello, ohne den Rest zu prüfen. Opcode und Version stehen
 * in jeder Protokollversion an derselben Stelle. So kann der Server einem veralteten Client
 * "falsche Version" sagen, obwohl er dessen Hello nicht mehr dekodieren kann.
 * Liefert null, wenn die Bytes kein Hello sind.
 */
export function peekHelloVersion(bytes: Uint8Array): number | null {
  if (bytes.byteLength < 3 || bytes[0] !== ClientOp.Hello) return null;
  return bytes[1]! | (bytes[2]! << 8);
}

/**
 * Dekodiert und validiert eine Client-Nachricht.
 * Wirft ProtocolError bei jeder Abweichung vom Schema. Der Server behandelt das als Kick-Grund.
 */
export function decodeClientMessage(bytes: Uint8Array): ClientMessage {
  if (bytes.byteLength === 0) throw new ProtocolError('Leere Nachricht');
  if (bytes.byteLength > MAX_CLIENT_MESSAGE_BYTES) throw new ProtocolError('Nachricht zu groß');
  const reader = new ByteReader(bytes);
  const op = reader.u8();
  switch (op) {
    case ClientOp.Hello: {
      const protocolVersion = reader.u16();
      const device = reader.u8();
      const ticket = reader.string(MAX_TICKET_BYTES);
      reader.expectEnd();
      if (!isInputDevice(device)) throw new ProtocolError('Unbekanntes Eingabegerät');
      return { type: 'hello', protocolVersion, device, ticket };
    }
    case ClientOp.Input: {
      if (bytes.byteLength !== INPUT_MESSAGE_BYTES)
        throw new ProtocolError('Falsche Länge für Input');
      const tick = reader.u32();
      const ackTick = reader.u32();
      // Jeder Wert 0..255 ist formal gültig. Ob er plausibel ist, entscheidet der Server.
      const viewDelay = reader.u8();
      const moveX = reader.i8();
      const moveZ = reader.i8();
      const yaw = reader.u16();
      const pitch = reader.i16();
      const buttons = reader.u16();
      const slot = reader.u8();
      const target = reader.u16();
      reader.expectEnd();
      if (tick === 0) throw new ProtocolError('tick muss größer als 0 sein');
      if (moveX < -MOVE_AXIS_MAX || moveZ < -MOVE_AXIS_MAX) {
        throw new ProtocolError('Bewegungsachse außerhalb des Bereichs');
      }
      if (pitch < -PITCH_LIMIT || pitch > PITCH_LIMIT)
        throw new ProtocolError('Pitch außerhalb des Bereichs');
      if ((buttons & ~BUTTON_MASK) !== 0) throw new ProtocolError('Unbekannte Tasten-Bits');
      if (slot >= WEAPON_SLOTS) throw new ProtocolError('Unbekannter Waffen-Slot');
      if (!isTargetId(target)) throw new ProtocolError('Ziel im reservierten Bereich');
      return {
        type: 'input',
        tick,
        ackTick,
        viewDelay,
        moveX,
        moveZ,
        yaw,
        pitch,
        buttons,
        slot,
        target,
      };
    }
    case ClientOp.Action: {
      if (bytes.byteLength !== ACTION_MESSAGE_BYTES)
        throw new ProtocolError('Falsche Länge für Action');
      const requestId = reader.u16();
      const kind = reader.u8();
      const a = reader.u32();
      const b = reader.u32();
      reader.expectEnd();
      if (!isActionKind(kind)) throw new ProtocolError('Unbekannte Aktion');
      if (!isValidActionParams(kind, a, b)) {
        throw new ProtocolError('Parameter außerhalb des Bereichs der Aktion');
      }
      return { type: 'action', requestId, kind, a, b };
    }
    default:
      throw new ProtocolError(`Unbekannter Nachrichtentyp 0x${op.toString(16)}`);
  }
}

// ---------------------------------------------------------------------------
// Server -> Client
// ---------------------------------------------------------------------------

export interface WelcomeMessage {
  type: 'welcome';
  protocolVersion: number;
  /**
   * Shard-interne ID der eigenen Figur. Nur der Spieler selbst erfährt sie. Die Shard-ID eines
   * Fremden verlässt den Server nie: Andere Figuren haben Handles oder Team-Plätze.
   */
  playerId: number;
  tickRate: number;
  serverTick: number;
  levelId: number;
  /** Blickrichtung der Figur (65536 Einheiten = 360°). */
  yaw: number;
  /** Seite, auf der dieser Spieler spielt. Stammt aus dem Ticket. */
  faction: Faction;
  /** true: Die Verbindung hat eine Figur übernommen, die schon in der Welt stand (Reconnect). */
  resumed: boolean;
  /**
   * Seit Protokoll 5: die ersten 4 Byte des SHA-256 über das Kachel-Manifest des Levels (als
   * uint32, Big Endian gelesen). Passt er nicht zu den Kacheln des Clients, zeigt der Client
   * "Neue Version, bitte neu laden" und trennt (Prompt Kapitel 10). 0 für Level ohne Kacheln.
   * Wetter und Tageszeit stehen seitdem in der Nachricht Env.
   */
  levelHash: number;
  state: CharacterState;
}

/**
 * Seit M5: Tageszeit und Wetter (docs/design/M5.md 2.3). Geht an jeden nach Welcome, an alle beim
 * Beginn eines Wetterwechsels und alle 900 Ticks. Das nächste Wetter steht nie darin: Ein Client
 * erfährt einen Wechsel erst, wenn er beginnt.
 */
export interface EnvMessage {
  type: 'env';
  /** Tick, zu dem dayPhase gilt. */
  tick: number;
  /** Tageszeit bei tick: 65536 Einheiten = ein Zyklus (DAY in packages/sim). */
  dayPhase: number;
  /** Wetter, zu dem der laufende Übergang führt (oder das gerade gilt). */
  weather: Weather;
  /** Wetter vor dem Übergang. Ohne Übergang (rampLeft = 0) gleich weather. */
  from: Weather;
  /** Verbleibende Ticks des Übergangs bei tick, 0..WEATHER_RAMP_TICKS. */
  rampLeft: number;
}

/**
 * Name eines Teammitglieds. id ist sein fester Team-Platz (1..15). Fremde haben keinen Namen
 * auf der Leitung (Prompt 8.2), und die Seite ist nie ein Datenfeld.
 */
export interface PlayerInfoMessage {
  type: 'playerInfo';
  id: number;
  name: string;
}

export interface KickMessage {
  type: 'kick';
  reason: KickReason;
}

/**
 * Ein Schuss. Für den Schützen selbst ist e* der echte Einschlag. shooter ist ein Handle oder
 * Team-Platz des Empfängers, ID_SELF steht für seine eigene Figur. Wem das Opfer nicht
 * übertragen wird, der bekommt als Ende den Einschlag in der Welt dahinter (impact nie
 * Character).
 */
export interface ShotEvent {
  type: typeof EventType.Shot;
  shooter: number;
  weapon: number;
  /** Mündung */
  ox: number;
  oy: number;
  oz: number;
  /** Ende der Schussbahn */
  ex: number;
  ey: number;
  ez: number;
  impact: ShotImpact;
}

/**
 * Geht nur an den Schützen, und nur, wenn ihm das Opfer übertragen wird. Seit M5 auch Karosserie
 * (4) und Reifen (5) eines übertragenen Fahrzeugs, dann ist lethal immer false.
 */
export interface HitConfirmEvent {
  type: typeof EventType.HitConfirm;
  zone: HitZone;
  lethal: boolean;
}

/** Geht nur an den Getroffenen. Nennt die Richtung, nie die Position des Schützen. */
export interface DamageEvent {
  type: typeof EventType.Damage;
  amount: number;
  fromYaw: number;
}

export interface DiedEvent {
  type: typeof EventType.Died;
  victim: number;
}

export interface ArrestedEvent {
  type: typeof EventType.Arrested;
  suspect: number;
  kind: ArrestKind;
}

export interface StunnedEvent {
  type: typeof EventType.Stunned;
  victim: number;
}

/**
 * Ein Geräusch, dessen Quelle dem Hörer nicht übertragen wird. Nennt nur einen Sektor und eine
 * grobe Entfernung, nie eine Koordinate und nie die Quelle.
 */
export interface SoundEvent {
  type: typeof EventType.Sound;
  kind: SoundKind;
  /** Richtung zur Quelle in 22,5°-Schritten (0 = Norden/+Z, im Uhrzeigersinn). */
  sector: number;
  range: SoundRange;
  /** 1 leise bis SOUND_VOLUME_MAX laut. */
  volume: number;
}

/**
 * Inhalt eines Containers oder (seit M4) eines offenen Delikt-Ziels. Geht nur an den Spieler, der
 * ihn geöffnet oder aus Reichweite angewählt hat. Ein genommener Platz hat item = 0, die Plätze
 * verschieben sich nicht (Take nennt den Platz).
 */
export interface ContentsEvent {
  type: typeof EventType.Contents;
  object: number;
  /** Höchstens MAX_CONTENTS_ITEMS Einträge (ITEMS in packages/content), 0 = leerer Platz. */
  items: number[];
}

/** Meldung an Beteiligte und ihr Team: Spielnamen, kein Ort. */
export interface FeedEvent {
  type: typeof EventType.Feed;
  kind: FeedKind;
  actor: string;
  subject: string;
}

/**
 * Seit M4: Lagebild eines Einsatzes. Geht nur an zugeteilte Polizisten (to: player). Nennt den
 * Ort des Alarms und die letzte erlaubte Sichtung, nie Zahl oder Position der Täter (Prompt 8.2).
 * Orte in 0,5 m (quantizeMarker).
 */
export interface IncidentEvent {
  type: typeof EventType.Incident;
  state: IncidentState;
  crime: CrimeKind;
  heat: number;
  x: number;
  z: number;
  seenX: number;
  seenZ: number;
  /** Alter der Sichtung in Sekunden, SEEN_AGE_NONE = keine Sichtung. */
  seenAge: number;
  /** Gemeldeter Extraction-Punkt 1..6, 0 = keiner. */
  extract: number;
  exX: number;
  exZ: number;
  /**
   * Seit M5: Modell (1..7) des Fahrzeugs bei der letzten erlaubten Sichtung, 0 = zu Fuß oder
   * unbekannt. So wirkt ein Fahrzeugwechsel (Prompt Kapitel 6) auch für Menschen.
   */
  seenModel: number;
  /** Seit M5: Lack 0..15 dazu, 0 ohne Modell. */
  seenPaint: number;
}

/** Seit M4: Gutschrift nach dem Commit. Geht nur an den Empfänger. */
export interface PayoutEvent {
  type: typeof EventType.Payout;
  reason: PayoutReason;
  cash: number;
  rep: number;
  rank: number;
  /** Bitmaske aus PayoutFlag. */
  flags: number;
}

/** Seit M4: getragene Beute verloren. Geht nur an den früheren Träger. */
export interface LootLostEvent {
  type: typeof EventType.LootLost;
  reason: LootLostReason;
  items: number;
  value: number;
}

/** Seit M4: Stand einer Buchung, die der Spieler ausgelöst hat. */
export interface BookingEvent {
  type: typeof EventType.Booking;
  op: BookingOp;
  code: BookingCode;
}

/**
 * Seit M5: Aufprall eines Fahrzeugs. Geht an die Zeugen dieses Fahrzeugs, vehicle ist sein Handle
 * beim Empfänger. Der andere Beteiligte steht nicht darin.
 */
export interface CrashEvent {
  type: typeof EventType.Crash;
  vehicle: number;
  /** 1 leicht bis CRASH_FORCE_MAX schwer. */
  force: number;
}

/** Seit M5: Schaden am eigenen Fahrzeug. Geht nur an die Insassen, nennt nur eine Richtung. */
export interface VehicleDamageEvent {
  type: typeof EventType.VehicleDamage;
  amount: number;
  fromYaw: number;
  cause: VehicleDamageCause;
}

export type ServerEvent =
  | ShotEvent
  | HitConfirmEvent
  | DamageEvent
  | DiedEvent
  | ArrestedEvent
  | StunnedEvent
  | SoundEvent
  | ContentsEvent
  | FeedEvent
  | IncidentEvent
  | PayoutEvent
  | LootLostEvent
  | BookingEvent
  | CrashEvent
  | VehicleDamageEvent;

export interface EventsMessage {
  type: 'events';
  /** Server-Tick, in dem die Ereignisse passiert sind. */
  tick: number;
  /** Höchstens MAX_EVENTS_PER_MESSAGE und zusammen höchstens MAX_EVENTS_BYTES, ältere zuerst. */
  events: ServerEvent[];
}

export interface ActionResultMessage {
  type: 'actionResult';
  /** Nummer aus der zugehörigen Action. */
  requestId: number;
  /** ACTION_OK oder ein Fehlercode aus ActionError. */
  code: ActionCode;
}

/**
 * Seit M4: Phase der Runde. Geht an jeden nach Welcome und an alle bei einem Phasenwechsel.
 * crew und police (Punktetafel) erneuert der Server höchstens alle 300 Ticks: Von der Gegenseite
 * gibt es nur die Anzahl (Prompt 8.2), träge und ohne Namen oder Status.
 */
export interface RoundMessage {
  type: 'round';
  phase: RoundPhase;
  /** Tick, an dem die Runde endet. */
  endTick: number;
  /** true: Ein Beitritt ist noch möglich (bis Minute 25). */
  joinOpen: boolean;
  crew: number;
  police: number;
}

export type ServerMessage =
  | WelcomeMessage
  | SnapshotMessage
  | PlayerInfoMessage
  | KickMessage
  | EventsMessage
  | ActionResultMessage
  | RoundMessage
  | EnvMessage;

/** Opcode, Tick und Anzahl eines Events-Pakets. */
export const EVENTS_HEADER_BYTES = 6;
const NAME_MAX_BYTES = MAX_NAME_CHARS * 4;
const textEncoder = new TextEncoder();

function readFlag(reader: ByteReader, name: string): boolean {
  const value = reader.u8();
  if (value > 1) throw new ProtocolError(`${name} muss 0 oder 1 sein`);
  return value === 1;
}

function readFaction(reader: ByteReader): Faction {
  const faction = reader.u8();
  if (!isFaction(faction)) throw new ProtocolError('Unbekannte Seite');
  return faction;
}

/** Entität in einem Ereignis: die eigene Figur des Empfängers, ein Team-Platz oder ein Handle. */
function isEventEntity(id: number): boolean {
  return id === ID_SELF || isEntityId(id);
}

function readEventEntity(reader: ByteReader): number {
  const id = reader.u16();
  if (!isEventEntity(id)) throw new ProtocolError('Ungültige Entität in einem Ereignis');
  return id;
}

/** Bytes eines Ereignisses samt Typ-Byte. Der Server plant damit sein Budget pro Tick. */
export function eventSize(event: ServerEvent): number {
  switch (event.type) {
    case EventType.Shot:
      return 29;
    case EventType.HitConfirm:
      return 3;
    case EventType.Damage:
      return 4;
    case EventType.Died:
      return 3;
    case EventType.Arrested:
      return 4;
    case EventType.Stunned:
      return 3;
    case EventType.Sound:
      return 5;
    case EventType.Contents:
      return 4 + event.items.length * 2;
    case EventType.Feed:
      return 6 + textEncoder.encode(event.actor).length + textEncoder.encode(event.subject).length;
    case EventType.Incident:
      return 20;
    case EventType.Payout:
      return 11;
    case EventType.LootLost:
      return 7;
    case EventType.Booking:
      return 3;
    case EventType.Crash:
      return 4;
    case EventType.VehicleDamage:
      return 5;
  }
}

function isU8(value: number): boolean {
  return Number.isInteger(value) && value >= 0 && value <= 0xff;
}

function isU16(value: number): boolean {
  return Number.isInteger(value) && value >= 0 && value <= 0xffff;
}

function isU32(value: number): boolean {
  return Number.isInteger(value) && value >= 0 && value <= 0xffffffff;
}

function isI16(value: number): boolean {
  return Number.isInteger(value) && value >= -0x8000 && value <= 0x7fff;
}

function checkIncident(event: IncidentEvent): void {
  if (!isIncidentState(event.state)) throw new ProtocolError('Unbekannter Zustand eines Einsatzes');
  if (!isCrimeKind(event.crime)) throw new ProtocolError('Unbekannte Art eines Delikts');
  if (!Number.isInteger(event.heat) || event.heat < 0 || event.heat > MAX_HEAT) {
    throw new ProtocolError('Heat außerhalb des Bereichs');
  }
  for (const value of [event.x, event.z, event.seenX, event.seenZ, event.exX, event.exZ]) {
    if (!isI16(value)) throw new ProtocolError('Ort außerhalb des Bereichs');
  }
  if (!isU8(event.seenAge)) throw new ProtocolError('Alter der Sichtung außerhalb des Bereichs');
  // Ohne Sichtung und ohne Punkt stehen die Orte auf 0: Ein leeres Feld trägt nichts.
  if (event.seenAge === SEEN_AGE_NONE && (event.seenX !== 0 || event.seenZ !== 0)) {
    throw new ProtocolError('Ort einer Sichtung ohne Sichtung');
  }
  if (!Number.isInteger(event.extract) || event.extract < 0 || event.extract > EXTRACTION_POINTS) {
    throw new ProtocolError('Unbekannter Extraction-Punkt');
  }
  if (event.extract === 0 && (event.exX !== 0 || event.exZ !== 0)) {
    throw new ProtocolError('Ort eines Extraction-Punkts ohne Punkt');
  }
  if (!isU8(event.seenModel) || event.seenModel > VEHICLE_MODEL_MAX) {
    throw new ProtocolError('Unbekanntes Fahrzeug-Modell einer Sichtung');
  }
  if (!isU8(event.seenPaint) || event.seenPaint >= VEHICLE_PAINT_COUNT) {
    throw new ProtocolError('Unbekannter Lack einer Sichtung');
  }
  // Ein Fahrzeug gibt es nur zu einer Sichtung, einen Lack nur zu einem Fahrzeug.
  if (event.seenModel !== 0 && event.seenAge === SEEN_AGE_NONE) {
    throw new ProtocolError('Fahrzeug einer Sichtung ohne Sichtung');
  }
  if (event.seenModel === 0 && event.seenPaint !== 0) {
    throw new ProtocolError('Lack ohne Fahrzeug');
  }
}

function checkEvent(event: ServerEvent): void {
  switch (event.type) {
    case EventType.Shot:
      if (!isEventEntity(event.shooter)) throw new ProtocolError('Ungültiger Schütze');
      if (!isShotImpact(event.impact)) throw new ProtocolError('Unbekannte Einschlag-Art');
      break;
    case EventType.HitConfirm:
      if (!isHitZone(event.zone)) throw new ProtocolError('Unbekannte Trefferzone');
      // Ein Fahrzeug stirbt nicht: Ein Treffer an Karosserie oder Reifen ist nie tödlich.
      if (event.lethal && (event.zone === HitZone.Body || event.zone === HitZone.Tire)) {
        throw new ProtocolError('Tödlicher Treffer an einem Fahrzeug');
      }
      break;
    case EventType.Damage:
      break;
    case EventType.Died:
    case EventType.Stunned:
      if (!isEventEntity(event.victim)) throw new ProtocolError('Ungültiges Opfer');
      break;
    case EventType.Arrested:
      if (!isEventEntity(event.suspect)) throw new ProtocolError('Ungültiger Verdächtiger');
      if (!isArrestKind(event.kind)) throw new ProtocolError('Unbekannte Art der Verhaftung');
      break;
    case EventType.Sound:
      if (!isSoundKind(event.kind)) throw new ProtocolError('Unbekannte Art eines Geräuschs');
      if (!Number.isInteger(event.sector) || event.sector < 0 || event.sector >= SOUND_SECTORS) {
        throw new ProtocolError('Sektor außerhalb des Bereichs');
      }
      if (!isSoundRange(event.range)) throw new ProtocolError('Unbekannte Entfernungsstufe');
      if (!Number.isInteger(event.volume) || event.volume < 1 || event.volume > SOUND_VOLUME_MAX) {
        throw new ProtocolError('Lautstärke außerhalb des Bereichs');
      }
      break;
    case EventType.Contents:
      if (!isContainerId(event.object) && !isCrimeTargetId(event.object)) {
        throw new ProtocolError('Inhalt ohne Behälter');
      }
      if (event.items.length > MAX_CONTENTS_ITEMS) throw new ProtocolError('Zu viele Einträge');
      for (const item of event.items) {
        // 0 ist ein genommener Platz (seit M4).
        if (!isU16(item)) throw new ProtocolError('Ungültiger Gegenstand');
      }
      break;
    case EventType.Feed:
      if (!isFeedKind(event.kind)) throw new ProtocolError('Unbekannte Art einer Meldung');
      break;
    case EventType.Incident:
      checkIncident(event);
      break;
    case EventType.Payout:
      if (!isPayoutReason(event.reason)) throw new ProtocolError('Unbekannter Grund einer Zahlung');
      if (!isU32(event.cash) || !isU16(event.rep) || !isU16(event.rank)) {
        throw new ProtocolError('Betrag außerhalb des Bereichs');
      }
      if (!isU8(event.flags) || (event.flags & ~PAYOUT_FLAG_MASK) !== 0) {
        throw new ProtocolError('Unbekannte Flags einer Zahlung');
      }
      break;
    case EventType.LootLost:
      if (!isLootLostReason(event.reason)) throw new ProtocolError('Unbekannter Grund');
      if (!Number.isInteger(event.items) || event.items < 0 || event.items > MAX_CARRY_ITEMS) {
        throw new ProtocolError('Zu viele Stücke');
      }
      if (!isU32(event.value)) throw new ProtocolError('Wert außerhalb des Bereichs');
      break;
    case EventType.Booking:
      if (!isBookingOp(event.op)) throw new ProtocolError('Unbekannte Buchung');
      if (!isBookingCode(event.code)) throw new ProtocolError('Unbekannter Stand einer Buchung');
      break;
    case EventType.Crash:
      // Fahrzeuge haben nur Handles, auch das eigene (docs/design/M5.md 2.1).
      if (!isHandle(event.vehicle)) throw new ProtocolError('Ungültiges Fahrzeug');
      if (!Number.isInteger(event.force) || event.force < 1 || event.force > CRASH_FORCE_MAX) {
        throw new ProtocolError('Stärke eines Aufpralls außerhalb des Bereichs');
      }
      break;
    case EventType.VehicleDamage:
      if (!isU8(event.amount) || event.amount === 0) {
        throw new ProtocolError('Schaden außerhalb des Bereichs');
      }
      if (!isU16(event.fromYaw)) throw new ProtocolError('Richtung außerhalb des Bereichs');
      if (!isVehicleDamageCause(event.cause)) throw new ProtocolError('Unbekannte Schadensursache');
      break;
  }
}

function writeEvent(writer: ByteWriter, event: ServerEvent): void {
  checkEvent(event);
  writer.u8(event.type);
  switch (event.type) {
    case EventType.Shot:
      writer
        .u16(event.shooter)
        .u8(event.weapon)
        .f32(event.ox)
        .f32(event.oy)
        .f32(event.oz)
        .f32(event.ex)
        .f32(event.ey)
        .f32(event.ez)
        .u8(event.impact);
      break;
    case EventType.HitConfirm:
      writer.u8(event.zone).u8(event.lethal ? 1 : 0);
      break;
    case EventType.Damage:
      writer.u8(event.amount).u16(event.fromYaw);
      break;
    case EventType.Died:
      writer.u16(event.victim);
      break;
    case EventType.Arrested:
      writer.u16(event.suspect).u8(event.kind);
      break;
    case EventType.Stunned:
      writer.u16(event.victim);
      break;
    case EventType.Sound:
      writer.u8(event.kind).u8(event.sector).u8(event.range).u8(event.volume);
      break;
    case EventType.Contents:
      writer.u16(event.object).u8(event.items.length);
      for (const item of event.items) writer.u16(item);
      break;
    case EventType.Feed:
      writer
        .u8(event.kind)
        .string(event.actor, NAME_MAX_BYTES)
        .string(event.subject, NAME_MAX_BYTES);
      break;
    case EventType.Incident:
      writer
        .u8(event.state)
        .u8(event.crime)
        .u8(event.heat)
        .i16(event.x)
        .i16(event.z)
        .i16(event.seenX)
        .i16(event.seenZ)
        .u8(event.seenAge)
        .u8(event.extract)
        .i16(event.exX)
        .i16(event.exZ)
        .u8(event.seenModel)
        .u8(event.seenPaint);
      break;
    case EventType.Payout:
      writer.u8(event.reason).u32(event.cash).u16(event.rep).u16(event.rank).u8(event.flags);
      break;
    case EventType.LootLost:
      writer.u8(event.reason).u8(event.items).u32(event.value);
      break;
    case EventType.Booking:
      writer.u8(event.op).u8(event.code);
      break;
    case EventType.Crash:
      writer.u16(event.vehicle).u8(event.force);
      break;
    case EventType.VehicleDamage:
      writer.u8(event.amount).u16(event.fromYaw).u8(event.cause);
      break;
  }
}

function readEvent(reader: ByteReader): ServerEvent {
  const type = reader.u8();
  let event: ServerEvent;
  switch (type) {
    case EventType.Shot: {
      const shooter = reader.u16();
      const weapon = reader.u8();
      const ox = reader.f32();
      const oy = reader.f32();
      const oz = reader.f32();
      const ex = reader.f32();
      const ey = reader.f32();
      const ez = reader.f32();
      const impact = reader.u8() as ShotImpact;
      event = { type, shooter, weapon, ox, oy, oz, ex, ey, ez, impact };
      break;
    }
    case EventType.HitConfirm: {
      const zone = reader.u8() as HitZone;
      const lethal = readFlag(reader, 'lethal');
      event = { type, zone, lethal };
      break;
    }
    case EventType.Damage: {
      const amount = reader.u8();
      const fromYaw = reader.u16();
      event = { type, amount, fromYaw };
      break;
    }
    case EventType.Died:
      event = { type, victim: readEventEntity(reader) };
      break;
    case EventType.Arrested: {
      const suspect = reader.u16();
      const kind = reader.u8() as ArrestKind;
      event = { type, suspect, kind };
      break;
    }
    case EventType.Stunned:
      event = { type, victim: readEventEntity(reader) };
      break;
    case EventType.Sound: {
      const kind = reader.u8() as SoundKind;
      const sector = reader.u8();
      const range = reader.u8() as SoundRange;
      const volume = reader.u8();
      event = { type, kind, sector, range, volume };
      break;
    }
    case EventType.Contents: {
      const object = reader.u16();
      const count = reader.u8();
      if (count > MAX_CONTENTS_ITEMS) throw new ProtocolError('Zu viele Einträge');
      const items: number[] = [];
      for (let i = 0; i < count; i++) items.push(reader.u16());
      event = { type, object, items };
      break;
    }
    case EventType.Feed: {
      const kind = reader.u8() as FeedKind;
      const actor = reader.string(NAME_MAX_BYTES);
      const subject = reader.string(NAME_MAX_BYTES);
      event = { type, kind, actor, subject };
      break;
    }
    case EventType.Incident: {
      const state = reader.u8() as IncidentState;
      const crime = reader.u8() as CrimeKind;
      const heat = reader.u8();
      const x = reader.i16();
      const z = reader.i16();
      const seenX = reader.i16();
      const seenZ = reader.i16();
      const seenAge = reader.u8();
      const extract = reader.u8();
      const exX = reader.i16();
      const exZ = reader.i16();
      const seenModel = reader.u8();
      const seenPaint = reader.u8();
      event = {
        type,
        state,
        crime,
        heat,
        x,
        z,
        seenX,
        seenZ,
        seenAge,
        extract,
        exX,
        exZ,
        seenModel,
        seenPaint,
      };
      break;
    }
    case EventType.Payout: {
      const reason = reader.u8() as PayoutReason;
      const cash = reader.u32();
      const rep = reader.u16();
      const rank = reader.u16();
      const flags = reader.u8();
      event = { type, reason, cash, rep, rank, flags };
      break;
    }
    case EventType.LootLost: {
      const reason = reader.u8() as LootLostReason;
      const items = reader.u8();
      const value = reader.u32();
      event = { type, reason, items, value };
      break;
    }
    case EventType.Booking: {
      const op = reader.u8() as BookingOp;
      const code = reader.u8() as BookingCode;
      event = { type, op, code };
      break;
    }
    case EventType.Crash: {
      const vehicle = reader.u16();
      const force = reader.u8();
      event = { type, vehicle, force };
      break;
    }
    case EventType.VehicleDamage: {
      const amount = reader.u8();
      const fromYaw = reader.u16();
      const cause = reader.u8() as VehicleDamageCause;
      event = { type, amount, fromYaw, cause };
      break;
    }
    default:
      throw new ProtocolError(`Unbekannter Ereignistyp ${type}`);
  }
  checkEvent(event);
  return event;
}

/**
 * Kodiert eine Server-Nachricht. Wirft ProtocolError bei Werten, die der Decoder ablehnen
 * würde, und bei Paketen über ihrer Grenze (Snapshot, Events): Der Server hält sein Budget
 * selbst ein, ein Verstoß ist ein Fehler im Server und soll im Test auffallen.
 */
export function encodeServerMessage(message: ServerMessage): Uint8Array {
  switch (message.type) {
    case 'welcome': {
      if (!isU32(message.levelHash)) throw new ProtocolError('Ungültige Kennung des Levels');
      const writer = new ByteWriter(20 + CHARACTER_STATE_BYTES);
      writer
        .u8(ServerOp.Welcome)
        .u16(message.protocolVersion)
        .u16(message.playerId)
        .u8(message.tickRate)
        .u32(message.serverTick)
        .u16(message.levelId)
        .u16(message.yaw)
        .u8(message.faction)
        .u8(message.resumed ? 1 : 0)
        .u32(message.levelHash);
      writeState(writer, message.state);
      return writer.finish();
    }
    case 'snapshot':
      return encodeSnapshot(message);
    case 'playerInfo': {
      if (!isTeamSlot(message.id)) throw new ProtocolError('Name nur für einen Team-Platz');
      const writer = new ByteWriter(16 + message.name.length * 4);
      writer.u8(ServerOp.PlayerInfo).u16(message.id).string(message.name, NAME_MAX_BYTES);
      return writer.finish();
    }
    case 'kick':
      return new ByteWriter(2).u8(ServerOp.Kick).u8(message.reason).finish();
    case 'events': {
      if (message.events.length > MAX_EVENTS_PER_MESSAGE) {
        throw new ProtocolError('Zu viele Ereignisse in einem Paket');
      }
      const writer = new ByteWriter(MAX_EVENTS_BYTES);
      writer.u8(ServerOp.Events).u32(message.tick).u8(message.events.length);
      for (const event of message.events) writeEvent(writer, event);
      if (writer.length > MAX_EVENTS_BYTES) throw new ProtocolError('Events-Paket zu groß');
      return writer.finish();
    }
    case 'actionResult':
      return new ByteWriter(4)
        .u8(ServerOp.ActionResult)
        .u16(message.requestId)
        .u8(message.code)
        .finish();
    case 'round':
      checkRound(message);
      return new ByteWriter(ROUND_MESSAGE_BYTES)
        .u8(ServerOp.Round)
        .u8(message.phase)
        .u32(message.endTick)
        .u8(message.joinOpen ? 1 : 0)
        .u8(message.crew)
        .u8(message.police)
        .finish();
    case 'env':
      checkEnv(message);
      return new ByteWriter(ENV_MESSAGE_BYTES)
        .u8(ServerOp.Env)
        .u32(message.tick)
        .u16(message.dayPhase)
        .u8(message.weather)
        .u8(message.from)
        .u16(message.rampLeft)
        .finish();
  }
}

export const ROUND_MESSAGE_BYTES = 9;
export const ENV_MESSAGE_BYTES = 11;

function checkEnv(message: EnvMessage): void {
  if (!isU32(message.tick)) throw new ProtocolError('Tick außerhalb des Bereichs');
  if (!isU16(message.dayPhase)) throw new ProtocolError('Tageszeit außerhalb des Bereichs');
  if (!isWeather(message.weather) || !isWeather(message.from)) {
    throw new ProtocolError('Unbekanntes Wetter');
  }
  if (!isU16(message.rampLeft) || message.rampLeft > WEATHER_RAMP_TICKS) {
    throw new ProtocolError('Übergang außerhalb des Bereichs');
  }
  // Ohne Übergang trägt from nichts: Es muss dem Wetter gleichen, damit kein Feld Werte schmuggelt.
  if (message.rampLeft === 0 && message.from !== message.weather) {
    throw new ProtocolError('Wetter vor dem Übergang ohne Übergang');
  }
}

function checkRound(message: RoundMessage): void {
  if (!isRoundPhase(message.phase)) throw new ProtocolError('Unbekannte Phase der Runde');
  if (!isU32(message.endTick)) throw new ProtocolError('Ende der Runde außerhalb des Bereichs');
  if (!isU8(message.crew) || !isU8(message.police)) {
    throw new ProtocolError('Zahl der Spieler außerhalb des Bereichs');
  }
}

/**
 * Dekodiert und validiert eine Server-Nachricht. Genauso streng wie der Decoder des Servers:
 * Ein Client soll auch von einem fehlerhaften oder fremden Server keine unsinnigen Werte
 * übernehmen.
 */
export function decodeServerMessage(bytes: Uint8Array): ServerMessage {
  const reader = new ByteReader(bytes);
  const op = reader.u8();
  switch (op) {
    case ServerOp.Welcome: {
      const protocolVersion = reader.u16();
      const playerId = reader.u16();
      const tickRate = reader.u8();
      const serverTick = reader.u32();
      const levelId = reader.u16();
      const yaw = reader.u16();
      const faction = readFaction(reader);
      const resumed = readFlag(reader, 'resumed');
      const levelHash = reader.u32();
      const state = readState(reader);
      reader.expectEnd();
      return {
        type: 'welcome',
        protocolVersion,
        playerId,
        tickRate,
        serverTick,
        levelId,
        yaw,
        faction,
        resumed,
        levelHash,
        state,
      };
    }
    case ServerOp.Snapshot:
      return decodeSnapshot(bytes);
    case ServerOp.PlayerInfo: {
      const id = reader.u16();
      const name = reader.string(NAME_MAX_BYTES);
      reader.expectEnd();
      if (!isTeamSlot(id)) throw new ProtocolError('Name nur für einen Team-Platz');
      return { type: 'playerInfo', id, name };
    }
    case ServerOp.Kick: {
      const reason = reader.u8();
      reader.expectEnd();
      if (!isKickReason(reason)) throw new ProtocolError('Unbekannter Kick-Grund');
      return { type: 'kick', reason };
    }
    case ServerOp.Events: {
      if (bytes.byteLength > MAX_EVENTS_BYTES) throw new ProtocolError('Events-Paket zu groß');
      const tick = reader.u32();
      const count = reader.u8();
      if (count > MAX_EVENTS_PER_MESSAGE) throw new ProtocolError('Zu viele Ereignisse');
      const events: ServerEvent[] = [];
      for (let i = 0; i < count; i++) events.push(readEvent(reader));
      reader.expectEnd();
      return { type: 'events', tick, events };
    }
    case ServerOp.ActionResult: {
      const requestId = reader.u16();
      const code = reader.u8();
      reader.expectEnd();
      if (!isActionCode(code)) throw new ProtocolError('Unbekannter Ergebniscode');
      return { type: 'actionResult', requestId, code };
    }
    case ServerOp.Round: {
      const phase = reader.u8() as RoundPhase;
      const endTick = reader.u32();
      const joinOpen = readFlag(reader, 'joinOpen');
      const crew = reader.u8();
      const police = reader.u8();
      reader.expectEnd();
      const message: RoundMessage = { type: 'round', phase, endTick, joinOpen, crew, police };
      checkRound(message);
      return message;
    }
    case ServerOp.Env: {
      const tick = reader.u32();
      const dayPhase = reader.u16();
      const weather = reader.u8() as Weather;
      const from = reader.u8() as Weather;
      const rampLeft = reader.u16();
      reader.expectEnd();
      const message: EnvMessage = { type: 'env', tick, dayPhase, weather, from, rampLeft };
      checkEnv(message);
      return message;
    }
    default:
      throw new ProtocolError(`Unbekannter Nachrichtentyp 0x${op.toString(16)}`);
  }
}
