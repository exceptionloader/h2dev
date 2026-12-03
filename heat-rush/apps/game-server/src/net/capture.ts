import { PROTOCOL_VERSION, isWeather, type Weather } from '@heatrush/protocol';
import type { EnvState } from '@heatrush/sim';
import type { EnvSystem } from '../systems/env';
import type { Player } from '../world/player';
import type { World } from '../world/world';
import type { CaptureSink, InterestReason, InterestView } from './interest';

/**
 * Mitschnitt für die Abnahme von M3 und später für Replays (docs/design/M3.md 4.4, 4.5, 8.3):
 * das Interest-Protokoll des Servers ("wer bekam wen, und warum"), jedes Byte, das an einen
 * Client ging, und pro Tick die Lage aller Figuren. tools/fogcheck vergleicht die drei: kein
 * Byte über eine Figur ohne Eintrag, und keine Position einer Figur, die nicht übertragen wurde.
 *
 * Der Recorder läuft im Tick und schreibt dort nur in vorbereitete Puffer: keine Datei, kein
 * Warten. Wer mitschneidet, holt die vollen Puffer zwischen zwei Ticks mit drain() ab und legt
 * sie ab (Datei *.hrcap: Kopf, dann Datensätze, alle Zahlen Little Endian).
 *
 * Der Mitschnitt enthält Shard-IDs, Konten und die Lage verborgener Figuren. Er verlässt den
 * Server nie in Richtung eines Clients.
 */

/** Kennung am Anfang jeder Mitschnitt-Datei und Version des Formats. */
export const CAPTURE_MAGIC = 0x50435248; // "HRCP"
/**
 * Seit M5 gibt es die Arten Others (Fahrzeuge und NPCs) und Env (Wetter und Tageszeit) als
 * eigene Datensätze, dazu im Frame je ein Bit für mitgeführtes Licht (4) und für den Sitz in
 * einem Fahrzeug (8). In älteren Mitschnitten sind beide 0. Die bisherigen Datensätze
 * sind unverändert, ein älterer Mitschnitt liest sich weiter, darum bleibt die Version
 * (docs/OFFEN.md). Ein älterer Leser bricht an einer neuen Art mit "Unbekannter Datensatz" ab.
 */
export const CAPTURE_VERSION = 1;
const HEADER_BYTES = 12;

/** Arten von Datensätzen im Mitschnitt. */
export const CaptureKind = {
  /** Lage aller Figuren und Zustand der Türen, einmal pro Tick vor den anderen Datensätzen. */
  Frame: 1,
  /** Ergebnis von interest.update() für einen Betrachter. */
  Interest: 2,
  /** Eine Nachricht an einen Client, Byte für Byte. */
  Sent: 3,
  /**
   * Seit M5: Fahrzeuge und NPCs aus demselben interest.update(), direkt nach dem Datensatz
   * Interest des Betrachters. Fehlt, wenn er keine bekommt.
   */
  Others: 4,
  /**
   * Seit M5: Wetter und Tageszeit wie in der Nachricht Env, direkt nach dem ersten Frame und
   * nach jedem Frame, vor dem sich die Umgebung geändert hat. Gilt ab diesem Tick.
   */
  Env: 5,
} as const;

/** Gründe im Mitschnitt, in der Reihenfolge von InterestReason. Der Index + 1 steht in der Datei. */
export const CAPTURE_REASONS: readonly InterestReason[] = Object.freeze([
  'team',
  'forced',
  'invalid',
  'potential',
  'linger',
  'fallback',
  'workerDown',
  // Seit M5: Fahrzeuge und NPCs (Datensatz Others).
  'own',
  'occupant',
  'plan',
  'real',
  'shadow',
]);

export interface CaptureFigure {
  /** Shard-ID. */
  id: number;
  visSlot: number;
  connected: boolean;
  /** Absichtlich nicht in der Welt (Versteck, Zelle, tot): wird Fremden nie übertragen. */
  detached: boolean;
  /**
   * Seit M5: Licht, das die Figur mit sich trägt (Mündungsfeuer, Scheinwerfer), siehe
   * EnvSystem.carriesLight. Ob sie in einer beleuchteten Zone steht, steht nicht hier.
   */
  light: boolean;
  /**
   * Seit M5: sitzt in einem Fahrzeug (player.mount). Dann liegen die Blickpunkte am Fahrzeug
   * (docs/design/M5.md 4.9), die Lage ist der Sitzpunkt.
   */
  seated: boolean;
  /** 0 Crew, 1 Polizei. */
  faction: number;
  party: number;
  /** Fußpunkt in Metern, wie der Server ihn führt (float32). */
  x: number;
  y: number;
  z: number;
  /** Blickrichtung in Protokoll-Einheiten. */
  yaw: number;
  pitch: number;
  /** Vom Server gemessene Umlaufzeit in Millisekunden (für den Vorhalt). */
  rttMs: number;
}

export interface CaptureFrame {
  kind: typeof CaptureKind.Frame;
  tick: number;
  figures: CaptureFigure[];
  /** IDs der Türen, die in diesem Tick geschlossen sind. */
  closedDoors: number[];
}

export interface CaptureInterest {
  kind: typeof CaptureKind.Interest;
  tick: number;
  /** Shard-ID des Betrachters. */
  viewer: number;
  entities: {
    target: number;
    handle: number;
    tier: number;
    fresh: boolean;
    reason: InterestReason;
  }[];
  /**
   * Objekt-IDs in Sicht: Türen, Container und Delikt-Ziele aus dem PVS, dahinter die Welt-Ziele
   * (Taschen, Hubschrauber, Nagelgurte), die der Betrachter in diesem Tick bekommt, und seit M5
   * die Kameras, die er in diesem Tick neu bekommen darf (InterestView.cameras).
   */
  objects: number[];
  team: { target: number; slot: number }[];
}

/** Seit M5: Fahrzeuge und NPCs eines Betrachters aus demselben interest.update(). */
export interface CaptureOthers {
  kind: typeof CaptureKind.Others;
  tick: number;
  viewer: number;
  /** Spielerfahrzeuge (Vehicle.id). */
  vehicles: {
    id: number;
    handle: number;
    tier: number;
    fresh: boolean;
    reason: InterestReason;
  }[];
  /** NPCs (Index im NpcStore) und ob der Betrachter den Schatten bekommt. */
  npcs: {
    index: number;
    generation: number;
    handle: number;
    tier: number;
    fresh: boolean;
    shadow: boolean;
    reason: InterestReason;
  }[];
}

/** Seit M5: Wetter und Tageszeit ab diesem Tick (Felder wie in der Nachricht Env). */
export interface CaptureEnv {
  kind: typeof CaptureKind.Env;
  tick: number;
  env: EnvState;
}

/** Bytes eines Datensatzes Env. */
export const CAPTURE_ENV_BYTES = 15;

/** Bytes eines Fahrzeugs und eines NPCs im Datensatz Others. */
export const CAPTURE_VEHICLE_BYTES = 7;
export const CAPTURE_NPC_BYTES = 9;

export interface CaptureSent {
  kind: typeof CaptureKind.Sent;
  tick: number;
  /** Shard-ID des Empfängers. */
  viewer: number;
  bytes: Uint8Array;
}

export type CaptureRecord =
  CaptureFrame | CaptureInterest | CaptureSent | CaptureOthers | CaptureEnv;

const FIGURE_BYTES = 24;
const DEFAULT_CHUNK_BYTES = 1 << 20;
/** Größter einzelner Datensatz: ein Frame mit 128 Figuren und allen Türen. */
const MAX_RECORD_BYTES = 1 << 16;

/**
 * Schneidet mit. Als ShardOptions.capture übergeben, danach einmal bind(world) aufrufen: Erst
 * dann stehen auch die Lage aller Figuren und die Türen im Mitschnitt.
 */
export class CaptureRecorder implements CaptureSink {
  private world: World | null = null;
  private env: EnvSystem | undefined;
  /** Zuletzt geschriebene Umgebung. EnvSystem ersetzt das Objekt bei jedem Wechsel. */
  private lastEnv: EnvState | null = null;
  private chunk: Uint8Array;
  private view: DataView;
  private offset = 0;
  private readonly full: Uint8Array[] = [];
  private frameTick = -1;
  /** Bytes aller Datensätze seit dem Start (ohne Kopf). */
  totalBytes = 0;

  /**
   * @param levelId Level des Shards, steht im Kopf der Datei
   * @param chunkBytes Größe eines Puffers. Ein voller Puffer wartet auf drain().
   */
  constructor(
    private readonly levelId: number,
    private readonly chunkBytes = DEFAULT_CHUNK_BYTES,
  ) {
    if (chunkBytes < MAX_RECORD_BYTES) throw new RangeError('Puffer für den Mitschnitt zu klein');
    this.chunk = new Uint8Array(chunkBytes);
    this.view = new DataView(this.chunk.buffer);
  }

  /** Kopf der Datei. Er steht einmal vor allen Datensätzen. */
  header(): Uint8Array {
    const bytes = new Uint8Array(HEADER_BYTES);
    const view = new DataView(bytes.buffer);
    view.setUint32(0, CAPTURE_MAGIC, true);
    view.setUint16(4, CAPTURE_VERSION, true);
    view.setUint16(6, PROTOCOL_VERSION, true);
    view.setUint32(8, this.levelId, true);
    return bytes;
  }

  /** Gibt dem Recorder die Welt: Ab jetzt beginnt jeder Tick mit der Lage aller Figuren. */
  bind(world: World): void {
    this.world = world;
    this.env = world.findSystem<EnvSystem>('env');
    this.lastEnv = null;
  }

  interest(tick: number, viewer: Player, view: InterestView): void {
    this.frame(tick);
    const vehicles = view.vehicles ?? [];
    const npcs = view.npcs ?? [];
    const cameras = view.cameras ?? [];
    const size =
      1 +
      4 +
      2 +
      1 +
      view.entities.length * 7 +
      2 +
      (view.objects.length + view.worldTargets.length + cameras.length) * 2 +
      1 +
      view.team.length * 3;
    let out = this.reserve(size);
    let at = this.offset;
    out.setUint8(at, CaptureKind.Interest);
    out.setUint32(at + 1, tick, true);
    out.setUint16(at + 5, viewer.id, true);
    out.setUint8(at + 7, view.entities.length);
    at += 8;
    for (const entry of view.entities) {
      out.setUint16(at, entry.target.id, true);
      out.setUint16(at + 2, entry.handle, true);
      out.setUint8(at + 4, entry.tier);
      out.setUint8(at + 5, entry.fresh ? 1 : 0);
      out.setUint8(at + 6, CAPTURE_REASONS.indexOf(entry.reason) + 1);
      at += 7;
    }
    // Welt-Ziele und Kameras stehen mit in der Objektliste: Ohne sie meldete tools/fogcheck jede
    // Tasche, jeden Gurt, den Hubschrauber und jede Kamera als Objekt ohne Sicht, und ein Leck
    // dort fiele nicht auf.
    out.setUint16(at, view.objects.length + view.worldTargets.length + cameras.length, true);
    at += 2;
    for (const object of view.objects) {
      out.setUint16(at, object.id, true);
      at += 2;
    }
    for (const id of view.worldTargets) {
      out.setUint16(at, id, true);
      at += 2;
    }
    for (const id of cameras) {
      out.setUint16(at, id, true);
      at += 2;
    }
    out.setUint8(at, view.team.length);
    at += 1;
    for (const member of view.team) {
      out.setUint16(at, member.target.id, true);
      out.setUint8(at + 2, member.slot);
      at += 3;
    }
    this.commit(at);
    if (vehicles.length === 0 && npcs.length === 0) return;
    // Seit M5: Fahrzeuge und NPCs, damit tools/fogcheck auch ihre Handles zuordnen kann.
    // Art, Tick, Betrachter, dann je eine Zahl und die Einträge.
    out = this.reserve(
      11 + vehicles.length * CAPTURE_VEHICLE_BYTES + npcs.length * CAPTURE_NPC_BYTES,
    );
    at = this.offset;
    out.setUint8(at, CaptureKind.Others);
    out.setUint32(at + 1, tick, true);
    out.setUint16(at + 5, viewer.id, true);
    at += 7;
    out.setUint16(at, vehicles.length, true);
    at += 2;
    for (const entry of vehicles) {
      out.setUint16(at, entry.vehicle.id, true);
      out.setUint16(at + 2, entry.handle, true);
      out.setUint8(at + 4, entry.tier);
      out.setUint8(at + 5, entry.fresh ? 1 : 0);
      out.setUint8(at + 6, CAPTURE_REASONS.indexOf(entry.reason) + 1);
      at += CAPTURE_VEHICLE_BYTES;
    }
    out.setUint16(at, npcs.length, true);
    at += 2;
    for (const entry of npcs) {
      out.setUint16(at, entry.index, true);
      out.setUint16(at + 2, entry.generation, true);
      out.setUint16(at + 4, entry.handle, true);
      out.setUint8(at + 6, entry.tier);
      out.setUint8(at + 7, (entry.fresh ? 1 : 0) | (entry.shadow ? 2 : 0));
      out.setUint8(at + 8, CAPTURE_REASONS.indexOf(entry.reason) + 1);
      at += CAPTURE_NPC_BYTES;
    }
    this.commit(at);
  }

  sent(tick: number, viewer: Player, bytes: Uint8Array): void {
    this.frame(tick);
    const out = this.reserve(1 + 4 + 2 + 2 + bytes.byteLength);
    const at = this.offset;
    out.setUint8(at, CaptureKind.Sent);
    out.setUint32(at + 1, tick, true);
    out.setUint16(at + 5, viewer.id, true);
    out.setUint16(at + 7, bytes.byteLength, true);
    this.chunk.set(bytes, at + 9);
    this.commit(at + 9 + bytes.byteLength);
  }

  /**
   * Alle vollen Puffer und der angefangene, in Reihenfolge. Danach ist der Recorder leer. Nur
   * zwischen zwei Ticks aufrufen.
   */
  drain(): Uint8Array[] {
    const chunks = this.full.splice(0);
    if (this.offset > 0) {
      chunks.push(this.chunk.slice(0, this.offset));
      this.offset = 0;
    }
    return chunks;
  }

  /** Lage aller Figuren und Türen, einmal pro Tick vor dem ersten anderen Datensatz. */
  private frame(tick: number): void {
    if (this.frameTick === tick) return;
    this.frameTick = tick;
    const world = this.world;
    if (!world) return;
    const doors = world.sim.occluderIds();
    const env = this.env;
    const out = this.reserve(1 + 4 + 1 + world.players.size * FIGURE_BYTES + 2 + doors.length * 2);
    let at = this.offset;
    out.setUint8(at, CaptureKind.Frame);
    out.setUint32(at + 1, tick, true);
    out.setUint8(at + 5, world.players.size);
    at += 6;
    for (const player of world.players.values()) {
      out.setUint16(at, player.id, true);
      out.setUint8(at + 2, player.visSlot);
      out.setUint8(
        at + 3,
        (player.connected ? 1 : 0) |
          (player.detached ? 2 : 0) |
          (env !== undefined && env.carriesLight(player) ? 4 : 0) |
          (player.mount !== null ? 8 : 0),
      );
      out.setUint8(at + 4, player.faction);
      out.setUint16(at + 5, player.party, true);
      out.setFloat32(at + 7, player.state.x, true);
      out.setFloat32(at + 11, player.state.y, true);
      out.setFloat32(at + 15, player.state.z, true);
      out.setUint16(at + 19, player.yaw, true);
      out.setInt16(at + 21, player.pitch, true);
      out.setUint8(at + 23, Math.min(0xff, Math.round(player.rttMs / 4)));
      at += FIGURE_BYTES;
    }
    const countAt = at;
    at += 2;
    let closed = 0;
    for (const id of doors) {
      if (!world.sim.isOccluderActive(id)) continue;
      out.setUint16(at, id, true);
      at += 2;
      closed++;
    }
    out.setUint16(countAt, closed, true);
    this.commit(at);
    const state = env?.current();
    if (state !== undefined && state !== this.lastEnv) {
      this.lastEnv = state;
      this.writeEnv(tick, state);
    }
  }

  /** Datensatz Env: Tick, dann die Felder der Nachricht Env. */
  private writeEnv(tick: number, env: EnvState): void {
    const out = this.reserve(CAPTURE_ENV_BYTES);
    const at = this.offset;
    out.setUint8(at, CaptureKind.Env);
    out.setUint32(at + 1, tick, true);
    out.setUint32(at + 5, env.tick, true);
    out.setUint16(at + 9, env.dayPhase, true);
    out.setUint8(at + 11, env.weather);
    out.setUint8(at + 12, env.from);
    out.setUint16(at + 13, env.rampLeft, true);
    this.commit(at + CAPTURE_ENV_BYTES);
  }

  /** Sorgt für size Bytes am Stück im aktuellen Puffer. Ein Datensatz wird nie geteilt. */
  private reserve(size: number): DataView {
    if (size > this.chunkBytes) throw new RangeError('Datensatz größer als ein Puffer');
    if (this.offset + size > this.chunkBytes) {
      this.full.push(this.chunk.subarray(0, this.offset));
      this.chunk = new Uint8Array(this.chunkBytes);
      this.view = new DataView(this.chunk.buffer);
      this.offset = 0;
    }
    return this.view;
  }

  private commit(end: number): void {
    this.totalBytes += end - this.offset;
    this.offset = end;
  }
}

function captureReason(value: number): InterestReason {
  const reason = CAPTURE_REASONS[value - 1];
  if (reason === undefined) throw new Error('Unbekannter Grund im Mitschnitt');
  return reason;
}

function captureWeather(value: number): Weather {
  if (!isWeather(value)) throw new Error('Unbekanntes Wetter im Mitschnitt');
  return value;
}

/** Liest den Kopf einer Mitschnitt-Datei. Wirft, wenn es keine ist. */
export function readCaptureHeader(bytes: Uint8Array): {
  version: number;
  protocolVersion: number;
  levelId: number;
  headerBytes: number;
} {
  if (bytes.byteLength < HEADER_BYTES) throw new Error('Mitschnitt zu kurz');
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (view.getUint32(0, true) !== CAPTURE_MAGIC) throw new Error('Kein Mitschnitt');
  const version = view.getUint16(4, true);
  if (version !== CAPTURE_VERSION) throw new Error(`Unbekannte Version ${version} des Mitschnitts`);
  return {
    version,
    protocolVersion: view.getUint16(6, true),
    levelId: view.getUint32(8, true),
    headerBytes: HEADER_BYTES,
  };
}

/**
 * Liest die Datensätze eines Mitschnitts der Reihe nach (ohne Kopf: bytes beginnt beim ersten
 * Datensatz). Die Bytes einer gesendeten Nachricht zeigen in bytes, sie werden nicht kopiert.
 */
export function* readCapture(bytes: Uint8Array): Generator<CaptureRecord> {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let at = 0;
  while (at < bytes.byteLength) {
    const kind = view.getUint8(at);
    const tick = view.getUint32(at + 1, true);
    if (kind === CaptureKind.Frame) {
      const count = view.getUint8(at + 5);
      at += 6;
      const figures: CaptureFigure[] = [];
      for (let index = 0; index < count; index++) {
        const flags = view.getUint8(at + 3);
        figures.push({
          id: view.getUint16(at, true),
          visSlot: view.getUint8(at + 2),
          connected: (flags & 1) !== 0,
          detached: (flags & 2) !== 0,
          light: (flags & 4) !== 0,
          seated: (flags & 8) !== 0,
          faction: view.getUint8(at + 4),
          party: view.getUint16(at + 5, true),
          x: view.getFloat32(at + 7, true),
          y: view.getFloat32(at + 11, true),
          z: view.getFloat32(at + 15, true),
          yaw: view.getUint16(at + 19, true),
          pitch: view.getInt16(at + 21, true),
          rttMs: view.getUint8(at + 23) * 4,
        });
        at += FIGURE_BYTES;
      }
      const closed = view.getUint16(at, true);
      at += 2;
      const closedDoors: number[] = [];
      for (let index = 0; index < closed; index++) {
        closedDoors.push(view.getUint16(at, true));
        at += 2;
      }
      yield { kind, tick, figures, closedDoors };
    } else if (kind === CaptureKind.Interest) {
      const viewer = view.getUint16(at + 5, true);
      const count = view.getUint8(at + 7);
      at += 8;
      const entities: CaptureInterest['entities'] = [];
      for (let index = 0; index < count; index++) {
        const reason = CAPTURE_REASONS[view.getUint8(at + 6) - 1];
        if (reason === undefined) throw new Error('Unbekannter Grund im Mitschnitt');
        entities.push({
          target: view.getUint16(at, true),
          handle: view.getUint16(at + 2, true),
          tier: view.getUint8(at + 4),
          fresh: view.getUint8(at + 5) !== 0,
          reason,
        });
        at += 7;
      }
      const objectCount = view.getUint16(at, true);
      at += 2;
      const objects: number[] = [];
      for (let index = 0; index < objectCount; index++) {
        objects.push(view.getUint16(at, true));
        at += 2;
      }
      const teamCount = view.getUint8(at);
      at += 1;
      const team: CaptureInterest['team'] = [];
      for (let index = 0; index < teamCount; index++) {
        team.push({ target: view.getUint16(at, true), slot: view.getUint8(at + 2) });
        at += 3;
      }
      yield { kind, tick, viewer, entities, objects, team };
    } else if (kind === CaptureKind.Others) {
      const viewer = view.getUint16(at + 5, true);
      at += 7;
      const vehicleCount = view.getUint16(at, true);
      at += 2;
      const vehicles: CaptureOthers['vehicles'] = [];
      for (let index = 0; index < vehicleCount; index++) {
        vehicles.push({
          id: view.getUint16(at, true),
          handle: view.getUint16(at + 2, true),
          tier: view.getUint8(at + 4),
          fresh: view.getUint8(at + 5) !== 0,
          reason: captureReason(view.getUint8(at + 6)),
        });
        at += CAPTURE_VEHICLE_BYTES;
      }
      const npcCount = view.getUint16(at, true);
      at += 2;
      const npcs: CaptureOthers['npcs'] = [];
      for (let index = 0; index < npcCount; index++) {
        const flags = view.getUint8(at + 7);
        npcs.push({
          index: view.getUint16(at, true),
          generation: view.getUint16(at + 2, true),
          handle: view.getUint16(at + 4, true),
          tier: view.getUint8(at + 6),
          fresh: (flags & 1) !== 0,
          shadow: (flags & 2) !== 0,
          reason: captureReason(view.getUint8(at + 8)),
        });
        at += CAPTURE_NPC_BYTES;
      }
      yield { kind, tick, viewer, vehicles, npcs };
    } else if (kind === CaptureKind.Env) {
      const env: EnvState = {
        tick: view.getUint32(at + 5, true),
        dayPhase: view.getUint16(at + 9, true),
        weather: captureWeather(view.getUint8(at + 11)),
        from: captureWeather(view.getUint8(at + 12)),
        rampLeft: view.getUint16(at + 13, true),
      };
      at += CAPTURE_ENV_BYTES;
      yield { kind, tick, env };
    } else if (kind === CaptureKind.Sent) {
      const viewer = view.getUint16(at + 5, true);
      const length = view.getUint16(at + 7, true);
      at += 9;
      yield { kind, tick, viewer, bytes: bytes.subarray(at, at + length) };
      at += length;
    } else {
      throw new Error(`Unbekannter Datensatz ${kind} im Mitschnitt`);
    }
  }
}
