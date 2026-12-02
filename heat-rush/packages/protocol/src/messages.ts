/**
 * Alle Nachrichten zwischen Client und Server (Protokoll Version 2, siehe docs/design/M2.md).
 *
 * Wichtig für den Anti-Cheat: Es gibt eine feste, kleine Liste von Nachrichtentypen.
 * Der Client kann nur EINGABEN und WÜNSCHE (Aktionen) senden. Es existiert keine Nachricht, mit
 * der ein Client eine Position, einen Treffer, Geld oder einen anderen Spielzustand behaupten
 * könnte.
 */
import { ByteReader, ByteWriter, ProtocolError } from './codec';
import {
  BUTTON_MASK,
  ENTITY_FLAG_MASK,
  ENTITY_PITCH_MAX,
  EventType,
  MAX_CLIENT_MESSAGE_BYTES,
  MAX_EVENTS_PER_MESSAGE,
  MAX_HEAT,
  MAX_NAME_CHARS,
  MAX_SNAPSHOT_ENTITIES,
  MAX_TICKET_BYTES,
  MOVE_AXIS_MAX,
  PITCH_LIMIT,
  SELF_FLAG_MASK,
  STATE_FLAG_MASK,
  WEAPON_SLOTS,
  isActionCode,
  isActionKind,
  isArrestKind,
  isFaction,
  isHitZone,
  isInputDevice,
  isKickReason,
  isPlayerStatus,
  isShotImpact,
  isValidLook,
  type ActionCode,
  type ActionKind,
  type ArrestKind,
  type Faction,
  type HitZone,
  type InputDevice,
  type KickReason,
  type PlayerStatus,
  type ShotImpact,
} from './constants';

export const ClientOp = {
  Hello: 0x01,
  Input: 0x02,
  Action: 0x03,
} as const;

export const ServerOp = {
  Welcome: 0x81,
  Snapshot: 0x82,
  PlayerInfo: 0x83,
  Kick: 0x84,
  Events: 0x85,
  ActionResult: 0x86,
} as const;

/** Autoritativer Bewegungszustand einer Spielfigur. Alle Werte sind exakt als float32 darstellbar. */
export interface CharacterState {
  /** Position der Füße in Metern. */
  x: number;
  y: number;
  z: number;
  /** Geschwindigkeit in m/s. */
  vx: number;
  vy: number;
  vz: number;
  /** Bitmaske aus StateFlag. */
  flags: number;
}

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
  /** Entität für "interagieren" (0 = keine). Ob sie erreichbar ist, prüft allein der Server. */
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
  /** Shard-interne ID. Die Discord-ID anderer Spieler wird nie übertragen. */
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
  state: CharacterState;
}

/**
 * Eigener Zustand im Snapshot. Nur der Spieler selbst bekommt diese Werte. Lebenspunkte,
 * Munition, Heat und Feuerstoß-Zähler anderer Spieler werden nie übertragen.
 */
export interface SelfState {
  /** Autoritativer Bewegungszustand nach dem Tick des Snapshots. */
  state: CharacterState;
  health: number;
  status: PlayerStatus;
  /** Verbleibende Ticks des Status (0, wenn unbegrenzt). */
  statusTicks: number;
  /** Fahndungsstufe 0 bis MAX_HEAT. */
  heat: number;
  /** Waffen-Slot, den der Server gerade als gewählt führt. */
  slot: number;
  /** Munition im Magazin und in Reserve für den gewählten Slot. */
  ammo: number;
  reserve: number;
  /** Schuss-Zähler im laufenden Feuerstoß (bestimmt den Rückstoß). */
  burst: number;
  /** Bitmaske aus SelfFlag. */
  flags: number;
}

/** Was andere von einer Spielfigur sehen: nur, was für die Darstellung nötig ist. */
export interface PlayerEntity {
  id: number;
  x: number;
  y: number;
  z: number;
  yaw: number;
  /** Blick vertikal in ±ENTITY_PITCH_MAX Schritten (siehe packEntityPitch). */
  pitch: number;
  /** Bitmaske aus EntityFlag. */
  flags: number;
  status: PlayerStatus;
  /** Sichtbarer Waffen-Slot und Seite (siehe packLook). */
  look: number;
}

export interface SnapshotMessage {
  type: 'snapshot';
  /** Server-Tick, zu dem dieser Zustand gehört. Alle Eingaben bis zu diesem Tick sind verarbeitet. */
  tick: number;
  /**
   * Vorlauf der Eingaben dieses Clients in Ticks: neueste empfangene Eingabe minus aktueller
   * Server-Tick. Negativ heißt, die Eingaben kommen zu spät an. LEAD_UNKNOWN, solange der
   * Server noch keine Eingabe erhalten hat. Der Client regelt damit sein Simulationstempo.
   */
  lead: number;
  /** Autoritativer Zustand der eigenen Spielfigur nach diesem Tick. */
  self: SelfState;
  /** Andere Spielfiguren, die dieser Client sehen darf. */
  entities: PlayerEntity[];
}

/**
 * Stammdaten eines anderen Spielers. Bewusst ohne die Seite: Wer Polizist ist, erkennt man nur
 * an dem, was man sieht (Uniform-Bit in PlayerEntity.look), nie an einem eigenen Datenfeld.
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

/** Ein Schuss. Für den Schützen selbst ist e* der echte Einschlag. */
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

/** Geht nur an den Schützen. */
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

export type ServerEvent =
  ShotEvent | HitConfirmEvent | DamageEvent | DiedEvent | ArrestedEvent | StunnedEvent;

export interface EventsMessage {
  type: 'events';
  /** Server-Tick, in dem die Ereignisse passiert sind. */
  tick: number;
  /** Höchstens MAX_EVENTS_PER_MESSAGE, ältere zuerst. */
  events: ServerEvent[];
}

export interface ActionResultMessage {
  type: 'actionResult';
  /** Nummer aus der zugehörigen Action. */
  requestId: number;
  /** ACTION_OK oder ein Fehlercode aus ActionError. */
  code: ActionCode;
}

export type ServerMessage =
  | WelcomeMessage
  | SnapshotMessage
  | PlayerInfoMessage
  | KickMessage
  | EventsMessage
  | ActionResultMessage;

const CHARACTER_STATE_BYTES = 25;
const SELF_STATE_BYTES = CHARACTER_STATE_BYTES + 11;
const PLAYER_ENTITY_BYTES = 20;
/** Größtes Ereignis (Shot) samt Typ-Byte. */
const MAX_EVENT_BYTES = 29;

function writeState(writer: ByteWriter, state: CharacterState): void {
  writer
    .f32(state.x)
    .f32(state.y)
    .f32(state.z)
    .f32(state.vx)
    .f32(state.vy)
    .f32(state.vz)
    .u8(state.flags);
}

function readState(reader: ByteReader): CharacterState {
  const x = reader.f32();
  const y = reader.f32();
  const z = reader.f32();
  const vx = reader.f32();
  const vy = reader.f32();
  const vz = reader.f32();
  const flags = reader.u8();
  if ((flags & ~STATE_FLAG_MASK) !== 0) throw new ProtocolError('Unbekannte Zustands-Flags');
  return { x, y, z, vx, vy, vz, flags };
}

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

function readStatus(reader: ByteReader): PlayerStatus {
  const status = reader.u8();
  if (!isPlayerStatus(status)) throw new ProtocolError('Unbekannter Status');
  return status;
}

function writeSelf(writer: ByteWriter, self: SelfState): void {
  writeState(writer, self.state);
  writer
    .u8(self.health)
    .u8(self.status)
    .u16(self.statusTicks)
    .u8(self.heat)
    .u8(self.slot)
    .u8(self.ammo)
    .u16(self.reserve)
    .u8(self.burst)
    .u8(self.flags);
}

function readSelf(reader: ByteReader): SelfState {
  const state = readState(reader);
  const health = reader.u8();
  const status = readStatus(reader);
  const statusTicks = reader.u16();
  const heat = reader.u8();
  const slot = reader.u8();
  const ammo = reader.u8();
  const reserve = reader.u16();
  const burst = reader.u8();
  const flags = reader.u8();
  if (heat > MAX_HEAT) throw new ProtocolError('Heat außerhalb des Bereichs');
  if (slot >= WEAPON_SLOTS) throw new ProtocolError('Unbekannter Waffen-Slot');
  if ((flags & ~SELF_FLAG_MASK) !== 0)
    throw new ProtocolError('Unbekannte Flags im eigenen Zustand');
  return { state, health, status, statusTicks, heat, slot, ammo, reserve, burst, flags };
}

function writeEntity(writer: ByteWriter, entity: PlayerEntity): void {
  writer
    .u16(entity.id)
    .f32(entity.x)
    .f32(entity.y)
    .f32(entity.z)
    .u16(entity.yaw)
    .i8(entity.pitch)
    .u8(entity.flags)
    .u8(entity.status)
    .u8(entity.look);
}

function readEntity(reader: ByteReader): PlayerEntity {
  const id = reader.u16();
  const x = reader.f32();
  const y = reader.f32();
  const z = reader.f32();
  const yaw = reader.u16();
  const pitch = reader.i8();
  const flags = reader.u8();
  const status = readStatus(reader);
  const look = reader.u8();
  if (pitch < -ENTITY_PITCH_MAX) throw new ProtocolError('Pitch außerhalb des Bereichs');
  if ((flags & ~ENTITY_FLAG_MASK) !== 0) throw new ProtocolError('Unbekannte Entitäts-Flags');
  if (!isValidLook(look)) throw new ProtocolError('Ungültiges Aussehen');
  return { id, x, y, z, yaw, pitch, flags, status, look };
}

function writeEvent(writer: ByteWriter, event: ServerEvent): void {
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
  }
}

function readEvent(reader: ByteReader): ServerEvent {
  const type = reader.u8();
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
      const impact = reader.u8();
      if (!isShotImpact(impact)) throw new ProtocolError('Unbekannte Einschlag-Art');
      return { type: EventType.Shot, shooter, weapon, ox, oy, oz, ex, ey, ez, impact };
    }
    case EventType.HitConfirm: {
      const zone = reader.u8();
      const lethal = readFlag(reader, 'lethal');
      if (!isHitZone(zone)) throw new ProtocolError('Unbekannte Trefferzone');
      return { type: EventType.HitConfirm, zone, lethal };
    }
    case EventType.Damage: {
      const amount = reader.u8();
      const fromYaw = reader.u16();
      return { type: EventType.Damage, amount, fromYaw };
    }
    case EventType.Died:
      return { type: EventType.Died, victim: reader.u16() };
    case EventType.Arrested: {
      const suspect = reader.u16();
      const kind = reader.u8();
      if (!isArrestKind(kind)) throw new ProtocolError('Unbekannte Art der Verhaftung');
      return { type: EventType.Arrested, suspect, kind };
    }
    case EventType.Stunned:
      return { type: EventType.Stunned, victim: reader.u16() };
    default:
      throw new ProtocolError(`Unbekannter Ereignistyp ${type}`);
  }
}

export function encodeServerMessage(message: ServerMessage): Uint8Array {
  switch (message.type) {
    case 'welcome': {
      const writer = new ByteWriter(16 + CHARACTER_STATE_BYTES);
      writer
        .u8(ServerOp.Welcome)
        .u16(message.protocolVersion)
        .u16(message.playerId)
        .u8(message.tickRate)
        .u32(message.serverTick)
        .u16(message.levelId)
        .u16(message.yaw)
        .u8(message.faction)
        .u8(message.resumed ? 1 : 0);
      writeState(writer, message.state);
      return writer.finish();
    }
    case 'snapshot': {
      if (message.entities.length > MAX_SNAPSHOT_ENTITIES) {
        throw new ProtocolError('Zu viele Entitäten im Snapshot');
      }
      const writer = new ByteWriter(
        7 + SELF_STATE_BYTES + message.entities.length * PLAYER_ENTITY_BYTES,
      );
      writer.u8(ServerOp.Snapshot).u32(message.tick).i8(message.lead);
      writeSelf(writer, message.self);
      writer.u8(message.entities.length);
      for (const entity of message.entities) writeEntity(writer, entity);
      return writer.finish();
    }
    case 'playerInfo': {
      const writer = new ByteWriter(16 + message.name.length * 4);
      writer
        .u8(ServerOp.PlayerInfo)
        .u16(message.id)
        .string(message.name, MAX_NAME_CHARS * 4);
      return writer.finish();
    }
    case 'kick':
      return new ByteWriter(2).u8(ServerOp.Kick).u8(message.reason).finish();
    case 'events': {
      if (message.events.length > MAX_EVENTS_PER_MESSAGE) {
        throw new ProtocolError('Zu viele Ereignisse in einem Paket');
      }
      const writer = new ByteWriter(6 + message.events.length * MAX_EVENT_BYTES);
      writer.u8(ServerOp.Events).u32(message.tick).u8(message.events.length);
      for (const event of message.events) writeEvent(writer, event);
      return writer.finish();
    }
    case 'actionResult':
      return new ByteWriter(4)
        .u8(ServerOp.ActionResult)
        .u16(message.requestId)
        .u8(message.code)
        .finish();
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
        state,
      };
    }
    case ServerOp.Snapshot: {
      const tick = reader.u32();
      const lead = reader.i8();
      const self = readSelf(reader);
      const count = reader.u8();
      const entities: PlayerEntity[] = [];
      for (let i = 0; i < count; i++) entities.push(readEntity(reader));
      reader.expectEnd();
      return { type: 'snapshot', tick, lead, self, entities };
    }
    case ServerOp.PlayerInfo: {
      const id = reader.u16();
      const name = reader.string(MAX_NAME_CHARS * 4);
      reader.expectEnd();
      return { type: 'playerInfo', id, name };
    }
    case ServerOp.Kick: {
      const reason = reader.u8();
      reader.expectEnd();
      if (!isKickReason(reason)) throw new ProtocolError('Unbekannter Kick-Grund');
      return { type: 'kick', reason };
    }
    case ServerOp.Events: {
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
    default:
      throw new ProtocolError(`Unbekannter Nachrichtentyp 0x${op.toString(16)}`);
  }
}
