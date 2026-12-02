/**
 * Alle Nachrichten zwischen Client und Server.
 *
 * Wichtig für den Anti-Cheat: Es gibt eine feste, kleine Liste von Nachrichtentypen.
 * Der Client kann nur EINGABEN senden. Es existiert keine Nachricht, mit der ein Client
 * eine Position, einen Treffer, Geld oder einen anderen Spielzustand behaupten könnte.
 */
import { ByteReader, ByteWriter, ProtocolError } from './codec';
import {
  BUTTON_MASK,
  MAX_CLIENT_MESSAGE_BYTES,
  MAX_NAME_CHARS,
  MAX_SNAPSHOT_ENTITIES,
  MAX_TICKET_BYTES,
  MOVE_AXIS_MAX,
  PITCH_LIMIT,
  STATE_FLAG_MASK,
  isKickReason,
  type KickReason,
} from './constants';

export const ClientOp = {
  Hello: 0x01,
  Input: 0x02,
} as const;

export const ServerOp = {
  Welcome: 0x81,
  Snapshot: 0x82,
  PlayerInfo: 0x83,
  Kick: 0x84,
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
  /** Seitwärts (-127..127, rechts positiv). */
  moveX: number;
  /** Vorwärts (-127..127, vorwärts positiv). */
  moveZ: number;
  /** Blickrichtung horizontal, 65536 Einheiten = 360°. */
  yaw: number;
  /** Blickrichtung vertikal, 16384 Einheiten = 90°, begrenzt auf ±PITCH_LIMIT. Positiv = nach oben. */
  pitch: number;
  /** Bitmaske aus Button. */
  buttons: number;
}

export type ClientMessage = HelloMessage | InputMessage;

export const INPUT_MESSAGE_BYTES = 16;

export function encodeClientMessage(message: ClientMessage): Uint8Array {
  const writer = new ByteWriter(32);
  switch (message.type) {
    case 'hello':
      writer
        .u8(ClientOp.Hello)
        .u16(message.protocolVersion)
        .string(message.ticket, MAX_TICKET_BYTES);
      break;
    case 'input':
      writer
        .u8(ClientOp.Input)
        .u32(message.tick)
        .u32(message.ackTick)
        .i8(message.moveX)
        .i8(message.moveZ)
        .u16(message.yaw)
        .i16(message.pitch)
        .u8(message.buttons);
      break;
  }
  return writer.finish();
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
      const ticket = reader.string(MAX_TICKET_BYTES);
      reader.expectEnd();
      return { type: 'hello', protocolVersion, ticket };
    }
    case ClientOp.Input: {
      if (bytes.byteLength !== INPUT_MESSAGE_BYTES)
        throw new ProtocolError('Falsche Länge für Input');
      const tick = reader.u32();
      const ackTick = reader.u32();
      const moveX = reader.i8();
      const moveZ = reader.i8();
      const yaw = reader.u16();
      const pitch = reader.i16();
      const buttons = reader.u8();
      reader.expectEnd();
      if (tick === 0) throw new ProtocolError('tick muss größer als 0 sein');
      if (moveX < -MOVE_AXIS_MAX || moveZ < -MOVE_AXIS_MAX) {
        throw new ProtocolError('Bewegungsachse außerhalb des Bereichs');
      }
      if (pitch < -PITCH_LIMIT || pitch > PITCH_LIMIT)
        throw new ProtocolError('Pitch außerhalb des Bereichs');
      if ((buttons & ~BUTTON_MASK) !== 0) throw new ProtocolError('Unbekannte Tasten-Bits');
      return { type: 'input', tick, ackTick, moveX, moveZ, yaw, pitch, buttons };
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
  /** Blickrichtung am Spawn (65536 Einheiten = 360°). */
  yaw: number;
  state: CharacterState;
}

export interface SnapshotEntity {
  id: number;
  x: number;
  y: number;
  z: number;
  yaw: number;
  flags: number;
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
  state: CharacterState;
  /** Andere Spielfiguren, die dieser Client sehen darf. */
  entities: SnapshotEntity[];
}

export interface PlayerInfoMessage {
  type: 'playerInfo';
  id: number;
  name: string;
}

export interface KickMessage {
  type: 'kick';
  reason: KickReason;
}

export type ServerMessage = WelcomeMessage | SnapshotMessage | PlayerInfoMessage | KickMessage;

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

export function encodeServerMessage(message: ServerMessage): Uint8Array {
  switch (message.type) {
    case 'welcome': {
      const writer = new ByteWriter(48);
      writer
        .u8(ServerOp.Welcome)
        .u16(message.protocolVersion)
        .u16(message.playerId)
        .u8(message.tickRate)
        .u32(message.serverTick)
        .u16(message.levelId)
        .u16(message.yaw);
      writeState(writer, message.state);
      return writer.finish();
    }
    case 'snapshot': {
      if (message.entities.length > MAX_SNAPSHOT_ENTITIES) {
        throw new ProtocolError('Zu viele Entitäten im Snapshot');
      }
      const writer = new ByteWriter(40 + message.entities.length * 17);
      writer.u8(ServerOp.Snapshot).u32(message.tick).i8(message.lead);
      writeState(writer, message.state);
      writer.u8(message.entities.length);
      for (const entity of message.entities) {
        writer
          .u16(entity.id)
          .f32(entity.x)
          .f32(entity.y)
          .f32(entity.z)
          .u16(entity.yaw)
          .u8(entity.flags);
      }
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
  }
}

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
        state,
      };
    }
    case ServerOp.Snapshot: {
      const tick = reader.u32();
      const lead = reader.i8();
      const state = readState(reader);
      const count = reader.u8();
      const entities: SnapshotEntity[] = [];
      for (let i = 0; i < count; i++) {
        const id = reader.u16();
        const x = reader.f32();
        const y = reader.f32();
        const z = reader.f32();
        const yaw = reader.u16();
        const flags = reader.u8();
        entities.push({ id, x, y, z, yaw, flags });
      }
      reader.expectEnd();
      return { type: 'snapshot', tick, lead, state, entities };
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
    default:
      throw new ProtocolError(`Unbekannter Nachrichtentyp 0x${op.toString(16)}`);
  }
}
