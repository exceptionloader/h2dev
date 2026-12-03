/**
 * Clients für das Fog-of-War (docs/design/M3.md 8.2). Ein Cheat-Client weiß genau das, was in
 * den Bytes des Servers steht, und nichts sonst. FogClient baut daraus denselben Stand wie ein
 * ehrlicher Client (Figuren nach Handle, Türen und Container, Team-Marker, eigener Zustand).
 * EspClient hebt zusätzlich jedes Byte auf und durchsucht es nach Positionen.
 *
 * Die Clients kennen keinen Transport: receive() nimmt die Bytes des Servers, attach() bekommt
 * die Funktion zum Senden. Der Test-Harness des Servers und echte WebSockets (rig.ts) benutzen
 * sie gleich.
 */
import {
  ActionKind,
  EventType,
  InputDevice,
  PROTOCOL_VERSION,
  POS_UNIT,
  ProtocolError,
  SelfField,
  VehicleField,
  applyEntityRecord,
  applyVehicleRecord,
  decodeServerMessage,
  dequantizePos,
  emptySelfState,
  encodeClientMessage,
  isBagId,
  isHelicopterId,
  mergeSelf,
  type ActionMessage,
  type ActionResultMessage,
  type EntityState,
  type EnvMessage,
  type InputMessage,
  type KickMessage,
  type ObjectRecord,
  type SelfState,
  type ServerEvent,
  type ServerMessage,
  type SnapshotMessage,
  type TeamMarker,
  type VehicleRecordState,
  type WelcomeMessage,
} from '@heatrush/protocol';
import type { Point } from './combat';

/** Felder eines Eingabe-Frames. Was fehlt, ist neutral. */
export type InputFields = Partial<Omit<InputMessage, 'type'>>;

export interface FogClientOptions {
  /**
   * Wie viele Ticks vor dem zuletzt gesehenen Server-Tick eine Eingabe ohne eigene Tick-Nummer
   * liegt. 1 passt zum Gleichschritt (rig.ts: Eingabe, dann Tick), 3 zu echter Zeit.
   */
  inputLead?: number;
  /** Jedes Ereignis behalten (events). Standard: aus, Lasttests brauchen sie nicht. */
  keepEvents?: boolean;
}

export interface ReceivedEvent {
  /** Tick des Events-Pakets. */
  tick: number;
  event: ServerEvent;
}

/**
 * Stand eines Clients aus den Nachrichten des Servers. Jede Nachricht geht durch den strengen
 * Decoder: Schickt der Server etwas Ungültiges, zählt protocolErrors (ein ehrlicher Client
 * trennte hier die Verbindung).
 */
export class FogClient {
  welcome: WelcomeMessage | null = null;
  kicked: KickMessage | null = null;
  closed = false;
  /** Tick des letzten Snapshots (0 = noch keiner). */
  tick = 0;
  lead = 0;
  snapshots = 0;
  self: SelfState = emptySelfState();
  /** Fremde Figuren nach Handle oder Team-Platz, in Leitungs-Einheiten. */
  readonly entities = new Map<number, EntityState>();
  /** Seit M5: Fahrzeuge nach Handle (auch das eigene), in Leitungs-Einheiten. */
  readonly vehicles = new Map<number, VehicleRecordState>();
  /** Seit M5: letzte Nachricht Env (Tageszeit und Wetter). */
  env: EnvMessage | null = null;
  /** Zuletzt gemeldeter Zustand von Türen und Containern nach Objekt-ID. */
  readonly objects = new Map<number, ObjectRecord>();
  readonly team = new Map<number, TeamMarker>();
  /** Namen nach Team-Platz. Fremde haben keinen Namen auf der Leitung. */
  readonly names = new Map<number, string>();
  /** Inhalt geöffneter Container nach Objekt-ID. */
  readonly contents = new Map<number, readonly number[]>();
  readonly actionResults: ActionResultMessage[] = [];
  readonly events: ReceivedEvent[] = [];
  bytesReceived = 0;
  messagesReceived = 0;
  protocolErrors = 0;
  /** Tick-Nummer der zuletzt gesendeten Eingabe. */
  lastSentTick = 0;
  /** Wird für jedes Ereignis aufgerufen, auch ohne keepEvents. */
  onEvent: ((event: ServerEvent, tick: number) => void) | null = null;
  /** Wird nach jedem angewendeten Snapshot aufgerufen. */
  onSnapshot: ((snapshot: SnapshotMessage) => void) | null = null;

  private readonly inputLead: number;
  private readonly keepEvents: boolean;
  private sender: ((bytes: Uint8Array) => void) | null = null;
  private statusBase = 0;
  private statusTick = 0;
  private lastRequestId = 0;

  constructor(options: FogClientOptions = {}) {
    this.inputLead = options.inputLead ?? 1;
    this.keepEvents = options.keepEvents ?? false;
  }

  /** Verbindet den Client mit einem Transport: send bringt Bytes zum Server. */
  attach(send: (bytes: Uint8Array) => void): this {
    this.sender = send;
    return this;
  }

  /** Bytes vom Server. */
  receive(bytes: Uint8Array): void {
    this.bytesReceived += bytes.byteLength;
    this.messagesReceived++;
    let message: ServerMessage;
    try {
      message = decodeServerMessage(bytes);
    } catch (error) {
      if (!(error instanceof ProtocolError)) throw error;
      this.protocolErrors++;
      return;
    }
    this.recorded(bytes, message);
    switch (message.type) {
      case 'welcome':
        this.welcome = message;
        this.tick = 0;
        this.entities.clear();
        this.vehicles.clear();
        this.objects.clear();
        this.team.clear();
        this.self = { ...emptySelfState(), state: message.state };
        break;
      case 'env':
        this.env = message;
        break;
      case 'snapshot':
        this.applySnapshot(message);
        break;
      case 'events':
        for (const event of message.events) {
          if (event.type === EventType.Contents) this.contents.set(event.object, event.items);
          if (this.keepEvents) this.events.push({ tick: message.tick, event });
          this.onEvent?.(event, message.tick);
        }
        break;
      case 'playerInfo':
        this.names.set(message.id, message.name);
        break;
      case 'actionResult':
        this.actionResults.push(message);
        break;
      case 'kick':
        this.kicked = message;
        break;
    }
  }

  /** Für Unterklassen: jede gültige Nachricht mit ihren Bytes, vor dem Anwenden. */
  protected recorded(_bytes: Uint8Array, _message: ServerMessage): void {
    // Der einfache Client hebt nichts auf.
  }

  private applySnapshot(message: SnapshotMessage): void {
    try {
      for (const handle of message.removed) {
        this.entities.delete(handle);
        this.vehicles.delete(handle);
        this.team.delete(handle);
        // Seit M4 stehen hier auch verschwundene Taschen und der Hubschrauber.
        if (isBagId(handle) || isHelicopterId(handle)) this.objects.delete(handle);
      }
      for (const record of message.entities) {
        this.entities.set(
          record.handle,
          applyEntityRecord(this.entities.get(record.handle), record),
        );
        this.team.delete(record.handle);
      }
      for (const record of message.vehicles) {
        this.vehicles.set(
          record.handle,
          applyVehicleRecord(this.vehicles.get(record.handle), record),
        );
      }
    } catch (error) {
      // Ein Delta ohne Basis: Der Stand passt nicht mehr zum Server.
      if (!(error instanceof ProtocolError)) throw error;
      this.protocolErrors++;
    }
    for (const record of message.objects) this.objects.set(record.id, record);
    for (const marker of message.team) this.team.set(marker.slot, marker);
    this.self = mergeSelf(this.self, message.selfMask, message.self);
    // Der Server sendet die Restzeit nur bei einem Wechsel, dazwischen zählt der Client selbst.
    if ((message.selfMask & SelfField.Status) !== 0) {
      this.statusBase = this.self.statusTicks;
      this.statusTick = message.tick;
    } else {
      this.self.statusTicks = Math.max(0, this.statusBase - (message.tick - this.statusTick));
    }
    this.tick = message.tick;
    this.lead = message.lead;
    this.snapshots++;
    this.applied(message);
    this.onSnapshot?.(message);
  }

  /** Für Unterklassen: nach jedem angewendeten Snapshot. */
  protected applied(_message: SnapshotMessage): void {
    // Der einfache Client führt kein Buch.
  }

  sendRaw(bytes: Uint8Array): void {
    this.sender?.(bytes);
  }

  hello(ticket: string, device: InputDevice = InputDevice.MouseKeyboard): void {
    this.sendRaw(
      encodeClientMessage({ type: 'hello', protocolVersion: PROTOCOL_VERSION, device, ticket }),
    );
  }

  /**
   * Sendet einen Eingabe-Frame und liefert seine Tick-Nummer. Ohne tick: inputLead Ticks nach
   * dem letzten Snapshot und immer höher als die vorige. Ohne ackTick wird ehrlich bestätigt.
   */
  input(fields: InputFields = {}): number {
    const base = this.tick > 0 ? this.tick : (this.welcome?.serverTick ?? 0);
    const tick = fields.tick ?? Math.max(this.lastSentTick + 1, base + this.inputLead);
    this.lastSentTick = Math.max(this.lastSentTick, tick);
    this.sendRaw(
      encodeClientMessage({
        type: 'input',
        tick,
        ackTick: fields.ackTick ?? this.tick,
        viewDelay: fields.viewDelay ?? 48,
        moveX: fields.moveX ?? 0,
        moveZ: fields.moveZ ?? 0,
        yaw: fields.yaw ?? 0,
        pitch: fields.pitch ?? 0,
        buttons: fields.buttons ?? 0,
        slot: fields.slot ?? 0,
        target: fields.target ?? 0,
      }),
    );
    return tick;
  }

  /** Sendet eine Aktion (ohne Angaben: Respawn) und liefert ihre requestId. */
  action(fields: Partial<Omit<ActionMessage, 'type'>> = {}): number {
    const requestId = fields.requestId ?? (this.lastRequestId = (this.lastRequestId + 1) & 0xffff);
    this.sendRaw(
      encodeClientMessage({
        type: 'action',
        requestId,
        kind: fields.kind ?? ActionKind.Respawn,
        a: fields.a ?? 0,
        b: fields.b ?? 0,
      }),
    );
    return requestId;
  }

  /** Eigene Fußposition laut Server. */
  position(): Point {
    const state = this.self.state;
    return { x: state.x, y: state.y, z: state.z };
  }

  /** Fußposition einer fremden Figur in Metern, wie dieser Client sie hält. */
  entityPosition(handle: number): Point | undefined {
    const state = this.entities.get(handle);
    if (!state) return undefined;
    return { x: dequantizePos(state.x), y: dequantizePos(state.y), z: dequantizePos(state.z) };
  }
}

// ---------------------------------------------------------------------------------------------
// Suche nach Positionen in Rohbytes
// ---------------------------------------------------------------------------------------------

/** Wie eine gefundene Position kodiert war. */
export type PositionEncoding = 'i24' | 'f32';

export interface PositionTarget extends Point {
  /** Frei wählbare Kennung, kommt im Treffer zurück. */
  id: number;
}

export interface PositionHit {
  /** Kennung des Ziels (PositionTarget.id). */
  id: number;
  /** Stelle in den durchsuchten Bytes. */
  offset: number;
  encoding: PositionEncoding;
  /** Die gelesene Position in Metern. */
  x: number;
  y: number;
  z: number;
}

/** Toleranz der Suche: 2 Schritte der Leitung (rund 3 cm) in jeder Achse. */
export const POSITION_TOLERANCE_UNITS = 2;

/**
 * Durchsucht Bytes nach Positionen, so wie das Protokoll sie kodieren kann: als i24/i16/i24 in
 * 1/64 m (Datensatz einer Figur oder eines Containers) und als drei f32 hintereinander (eigener
 * Zustand, Schuss-Spuren). Gesucht wird an JEDER Byte-Stelle, ohne Rücksicht auf den Aufbau der
 * Nachricht: So fällt auch ein Feld auf, das der Decoder gar nicht kennt.
 *
 * Mit drei Achsen und enger Toleranz ist ein zufälliger Treffer praktisch ausgeschlossen (rund
 * 1e-12 pro Stelle und Ziel).
 */
export class PositionScanner {
  private readonly byX = new Map<number, number[]>();
  private targets: PositionTarget[] = [];
  private readonly tolerance: number;

  constructor(toleranceUnits = POSITION_TOLERANCE_UNITS) {
    this.tolerance = toleranceUnits;
  }

  /** Legt die gesuchten Positionen fest (ersetzt die vorigen). */
  setTargets(targets: readonly PositionTarget[]): void {
    this.targets = [...targets];
    this.byX.clear();
    for (let index = 0; index < targets.length; index++) {
      const target = targets[index]!;
      if (!Number.isFinite(target.x + target.y + target.z)) continue;
      const center = Math.round(target.x * POS_UNIT);
      for (let offset = -this.tolerance; offset <= this.tolerance; offset++) {
        const key = center + offset;
        const list = this.byX.get(key);
        if (list) list.push(index);
        else this.byX.set(key, [index]);
      }
    }
  }

  /** Alle Treffer in bytes. Ohne Ziele ist die Suche sofort fertig. */
  scan(bytes: Uint8Array, hits: PositionHit[] = []): PositionHit[] {
    if (this.byX.size === 0) return hits;
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const length = bytes.byteLength;
    const tolerance = this.tolerance;
    for (let offset = 0; offset + 8 <= length; offset++) {
      // i24 (Little Endian, mit Vorzeichen), i16, i24
      const raw = bytes[offset]! | (bytes[offset + 1]! << 8) | (bytes[offset + 2]! << 16);
      const qx = (raw << 8) >> 8;
      const fixed = this.byX.get(qx);
      if (fixed) {
        const qy = view.getInt16(offset + 3, true);
        const rawZ = bytes[offset + 5]! | (bytes[offset + 6]! << 8) | (bytes[offset + 7]! << 16);
        const qz = (rawZ << 8) >> 8;
        for (const index of fixed) {
          const target = this.targets[index]!;
          if (
            Math.abs(qx - Math.round(target.x * POS_UNIT)) <= tolerance &&
            Math.abs(qy - Math.round(target.y * POS_UNIT)) <= tolerance &&
            Math.abs(qz - Math.round(target.z * POS_UNIT)) <= tolerance
          ) {
            hits.push({
              id: target.id,
              offset,
              encoding: 'i24',
              x: qx / POS_UNIT,
              y: qy / POS_UNIT,
              z: qz / POS_UNIT,
            });
          }
        }
      }
      if (offset + 12 > length) continue;
      const fx = view.getFloat32(offset, true);
      // Der Vergleich schließt NaN aus.
      if (!(fx > -1e6 && fx < 1e6)) continue;
      const floats = this.byX.get(Math.round(fx * POS_UNIT));
      if (!floats) continue;
      const fy = view.getFloat32(offset + 4, true);
      const fz = view.getFloat32(offset + 8, true);
      const meters = tolerance / POS_UNIT;
      for (const index of floats) {
        const target = this.targets[index]!;
        if (
          Math.abs(fx - target.x) <= meters &&
          Math.abs(fy - target.y) <= meters &&
          Math.abs(fz - target.z) <= meters
        ) {
          hits.push({ id: target.id, offset, encoding: 'f32', x: fx, y: fy, z: fz });
        }
      }
    }
    return hits;
  }
}

/** Sucht eine einzelne Position in bytes (siehe PositionScanner). */
export function findPosition(
  bytes: Uint8Array,
  point: Point,
  toleranceUnits = POSITION_TOLERANCE_UNITS,
): PositionHit[] {
  const scanner = new PositionScanner(toleranceUnits);
  scanner.setTargets([{ id: 0, ...point }]);
  return scanner.scan(bytes);
}

// ---------------------------------------------------------------------------------------------
// ESP
// ---------------------------------------------------------------------------------------------

export interface RawPacket {
  /** Tick des letzten Snapshots, als das Paket ankam (bei einem Snapshot sein eigener). */
  tick: number;
  bytes: Uint8Array;
}

export interface SeenHandle {
  firstTick: number;
  lastTick: number;
  /** Zahl der Datensätze zu diesem Handle. */
  records: number;
}

/**
 * ESP, Radar, Wallhack (Prompt 8.2): liest alles aus, was ankommt, und vergisst nichts. Der
 * Client hebt jedes Byte auf und führt Buch über jedes Handle, das er je gesehen hat. Die
 * Tests prüfen damit, dass der Server nichts schickt, was ein ehrlicher Client nicht sähe: Was
 * nicht in diesen Bytes steht, kann kein Cheat anzeigen, auch keiner mit DMA-Hardware.
 */
export class EspClient extends FogClient {
  /** Jedes Paket des Servers in der Reihenfolge der Leitung. */
  readonly raw: RawPacket[] = [];
  /** Jedes Handle und jeder Team-Platz, zu dem je ein Datensatz kam. */
  readonly seen = new Map<number, SeenHandle>();
  /** Jede Objekt-ID, zu der je ein Datensatz kam. */
  readonly seenObjects = new Set<number>();
  /** Seit M5: jedes Fahrzeug-Handle, zu dem je ein Datensatz kam (Abschnitt 7 "Fahrzeug-ESP"). */
  readonly seenVehicles = new Map<number, SeenHandle>();
  /** Seit M5: jedes Handle, das je als Insasse in Seats stand (0 zählt nicht). */
  readonly seatHandles = new Set<number>();
  /** Größte Zahl gleichzeitig gehaltener Figuren. */
  maxEntities = 0;

  protected override recorded(bytes: Uint8Array, message: ServerMessage): void {
    const tick =
      message.type === 'snapshot' || message.type === 'events' ? message.tick : this.tick;
    this.raw.push({ tick, bytes: bytes.slice() });
    if (message.type !== 'snapshot') return;
    for (const record of message.entities) {
      const entry = this.seen.get(record.handle);
      if (entry) {
        entry.lastTick = message.tick;
        entry.records++;
      } else {
        this.seen.set(record.handle, {
          firstTick: message.tick,
          lastTick: message.tick,
          records: 1,
        });
      }
    }
    for (const record of message.objects) this.seenObjects.add(record.id);
    for (const record of message.vehicles) {
      const entry = this.seenVehicles.get(record.handle);
      if (entry) {
        entry.lastTick = message.tick;
        entry.records++;
      } else {
        this.seenVehicles.set(record.handle, {
          firstTick: message.tick,
          lastTick: message.tick,
          records: 1,
        });
      }
      if ((record.mask & (VehicleField.Full | VehicleField.Seats)) === 0) continue;
      for (const occupant of record.seats) if (occupant !== 0) this.seatHandles.add(occupant);
    }
  }

  protected override applied(_message: SnapshotMessage): void {
    if (this.entities.size > this.maxEntities) this.maxEntities = this.entities.size;
  }

  /**
   * Sucht point in allen aufgehobenen Bytes (oder nur in denen der Ticks from bis to). Ein
   * Treffer heißt: Der Server hat diese Position geschickt, in welchem Feld auch immer.
   */
  findPosition(
    point: Point,
    range: { from?: number; to?: number } = {},
  ): (PositionHit & { tick: number })[] {
    const scanner = new PositionScanner();
    scanner.setTargets([{ id: 0, ...point }]);
    const out: (PositionHit & { tick: number })[] = [];
    for (const packet of this.raw) {
      if (range.from !== undefined && packet.tick < range.from) continue;
      if (range.to !== undefined && packet.tick > range.to) continue;
      for (const hit of scanner.scan(packet.bytes)) out.push({ ...hit, tick: packet.tick });
    }
    return out;
  }

  /** Bytes aller Pakete der Ticks from bis to am Stück (für Vergleiche zweier Läufe). */
  bytesBetween(from: number, to: number): Uint8Array {
    const parts = this.raw.filter((packet) => packet.tick >= from && packet.tick <= to);
    const out = new Uint8Array(parts.reduce((sum, packet) => sum + packet.bytes.byteLength, 0));
    let at = 0;
    for (const packet of parts) {
      out.set(packet.bytes, at);
      at += packet.bytes.byteLength;
    }
    return out;
  }
}
