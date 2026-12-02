import type { KickReason } from '@heatrush/protocol';
import {
  PROTOCOL_VERSION,
  ProtocolError,
  TICK_MS,
  TICK_RATE,
  decodeServerMessage,
  encodeClientMessage,
  type CharacterState,
  type SnapshotMessage,
  type WelcomeMessage,
} from '@heatrush/protocol';
import type { SimInput, SimWorld } from '@heatrush/sim';
import { SnapshotInterpolator, type RemoteEntity } from './interpolation';

/** Kleinster gemeinsamer Nenner von Browser-WebSocket und der Node-Bibliothek "ws". */
export interface SocketLike {
  binaryType: string;
  readonly readyState: number;
  send(data: Uint8Array): void;
  close(code?: number, reason?: string): void;
  onopen: ((event: never) => void) | null;
  onmessage: ((event: never) => void) | null;
  onclose: ((event: never) => void) | null;
  onerror: ((event: never) => void) | null;
}

/** Eine abgetastete Eingabe in Protokoll-Einheiten (siehe quantize.ts). */
export interface InputSample {
  moveX: number;
  moveZ: number;
  yaw: number;
  pitch: number;
  buttons: number;
}

export type ClientStatus = 'connecting' | 'authenticating' | 'playing' | 'closed';

export type CloseCause =
  | { kind: 'kicked'; reason: KickReason }
  | { kind: 'incompatible'; detail: string }
  | { kind: 'protocol_error'; detail: string }
  | { kind: 'connection_lost' }
  | { kind: 'closed_by_client' };

export interface ClientStats {
  /** Wie oft die Vorhersage vom Server korrigiert wurde. */
  corrections: number;
  /** Größte Korrektur in Metern. */
  maxCorrection: number;
  /** Geschätzte Umlaufzeit Eingabe -> Bestätigung in Millisekunden. */
  rttMs: number;
  /** Eingaben, die der Server noch nicht bestätigt hat. */
  pendingInputs: number;
  /** Letzter vom Server gemeldeter Rückstau an Eingaben. */
  backlog: number;
  snapshotsReceived: number;
  inputsSent: number;
  lastSnapshotTick: number;
  /** true, solange keine Snapshots ankommen und die Vorhersage deshalb pausiert. */
  stalled: boolean;
}

export interface GameClientOptions {
  socket: SocketLike;
  ticket: string;
  /** Simulationswelt für die Vorhersage. Muss dasselbe Level wie der Server nutzen. */
  world: SimWorld;
  onStatus?: (status: ClientStatus) => void;
  onClose?: (cause: CloseCause) => void;
  /** Uhr in Millisekunden. Muss dieselbe Zeitbasis sein wie nowMs in update(). Standard: performance.now(). */
  now?: () => number;
}

export interface LocalRenderState {
  x: number;
  y: number;
  z: number;
  flags: number;
}

interface PendingInput {
  seq: number;
  input: SimInput;
  /** Vorhergesagter Zustand nach dieser Eingabe. */
  after: CharacterState;
  sentAtMs: number;
}

const MAX_TICKS_PER_UPDATE = 5;
const MAX_PENDING_INPUTS = 90;
const POSITION_EPSILON = 1e-3;
const VELOCITY_EPSILON = 1e-2;
/** Sichtbare Korrekturen werden über diese Zeit ausgeblendet. */
const SMOOTHING_TIME_MS = 100;
/** Größere Abweichungen werden sofort übernommen (z. B. Respawn). */
const SNAP_DISTANCE = 3;
const TICK_SKIP_COOLDOWN_MS = 500;
/**
 * Kommt so lange kein Snapshot an, gilt die Verbindung als gestört. Der Client erzeugt dann
 * keine neuen Eingaben mehr. Sonst würden sie sich aufstauen und nach dem Hänger auf einmal
 * beim Server eintreffen, der die meisten davon verwirft.
 */
const STALL_TIMEOUT_MS = 500;

function statesMatch(a: CharacterState, b: CharacterState): boolean {
  return (
    a.flags === b.flags &&
    Math.abs(a.x - b.x) <= POSITION_EPSILON &&
    Math.abs(a.y - b.y) <= POSITION_EPSILON &&
    Math.abs(a.z - b.z) <= POSITION_EPSILON &&
    Math.abs(a.vx - b.vx) <= VELOCITY_EPSILON &&
    Math.abs(a.vy - b.vy) <= VELOCITY_EPSILON &&
    Math.abs(a.vz - b.vz) <= VELOCITY_EPSILON
  );
}

/**
 * Netzwerk-Client ohne Darstellung: Verbindung, Vorhersage der eigenen Bewegung
 * (Client-Side Prediction), Abgleich mit dem Server (Reconciliation) und Interpolation der
 * anderen Spieler.
 *
 * Die Klasse hängt weder vom Browser noch von Babylon.js ab. Der Browser-Client und die
 * automatisierten Tests benutzen exakt denselben Code.
 *
 * Wichtig: Die Vorhersage ist nur Komfort. Maßgeblich ist immer der Zustand vom Server.
 */
export class GameClient {
  private readonly socket: SocketLike;
  private readonly world: SimWorld;
  private readonly options: GameClientOptions;
  private readonly now: () => number;
  private readonly interpolator = new SnapshotInterpolator();
  private readonly names = new Map<number, string>();

  private currentStatus: ClientStatus = 'connecting';
  private closeCause: CloseCause | null = null;
  private welcome: WelcomeMessage | null = null;

  private seq = 0;
  private pending: PendingInput[] = [];
  private predicted: CharacterState = { x: 0, y: 0, z: 0, vx: 0, vy: 0, vz: 0, flags: 0 };
  private previous: CharacterState = this.predicted;
  private ackedSeq = 0;
  private predictedAtAck: CharacterState | null = null;

  private lastUpdateMs: number | null = null;
  private accumulatorMs = 0;
  private lastTickSkipMs = -Infinity;
  private pendingTickSkip = false;
  private lastSnapshotAtMs: number | null = null;

  // Sichtbarer Versatz nach einer Korrektur, wird zeitlich ausgeblendet
  private offsetX = 0;
  private offsetY = 0;
  private offsetZ = 0;
  private lastRenderMs: number | null = null;

  readonly stats: ClientStats = {
    corrections: 0,
    maxCorrection: 0,
    rttMs: 0,
    pendingInputs: 0,
    backlog: 0,
    snapshotsReceived: 0,
    inputsSent: 0,
    lastSnapshotTick: 0,
    stalled: false,
  };

  constructor(options: GameClientOptions) {
    this.options = options;
    this.socket = options.socket;
    this.world = options.world;
    this.now = options.now ?? (() => performance.now());

    this.socket.binaryType = 'arraybuffer';
    this.socket.onopen = () => this.handleOpen();
    this.socket.onmessage = (event: { data: unknown }) => this.handleMessage(event.data);
    this.socket.onclose = () => this.finish({ kind: 'connection_lost' });
    this.socket.onerror = () => this.finish({ kind: 'connection_lost' });
    // Falls die Verbindung beim Erzeugen des Clients schon offen ist
    if (this.socket.readyState === 1) this.handleOpen();
  }

  get status(): ClientStatus {
    return this.currentStatus;
  }

  get playerId(): number | null {
    return this.welcome?.playerId ?? null;
  }

  /** Blickrichtung am Spawn (Protokoll-Yaw). */
  get spawnYaw(): number {
    return this.welcome?.yaw ?? 0;
  }

  get cause(): CloseCause | null {
    return this.closeCause;
  }

  /** Vorhergesagter Zustand der eigenen Figur nach dem letzten lokalen Tick. */
  get predictedState(): Readonly<CharacterState> {
    return this.predicted;
  }

  getName(id: number): string | undefined {
    return this.names.get(id);
  }

  // -------------------------------------------------------------------------
  // Verbindung
  // -------------------------------------------------------------------------

  private setStatus(status: ClientStatus): void {
    if (this.currentStatus === status) return;
    this.currentStatus = status;
    this.options.onStatus?.(status);
  }

  private handleOpen(): void {
    if (this.currentStatus !== 'connecting') return;
    this.setStatus('authenticating');
    this.socket.send(
      encodeClientMessage({
        type: 'hello',
        protocolVersion: PROTOCOL_VERSION,
        ticket: this.options.ticket,
      }),
    );
  }

  private finish(cause: CloseCause): void {
    if (this.currentStatus === 'closed') return;
    this.closeCause = cause;
    this.setStatus('closed');
    this.socket.onopen = null;
    this.socket.onmessage = null;
    this.socket.onclose = null;
    this.socket.onerror = null;
    try {
      this.socket.close();
    } catch {
      // bereits geschlossen
    }
    this.options.onClose?.(cause);
  }

  close(): void {
    this.finish({ kind: 'closed_by_client' });
  }

  private handleMessage(data: unknown): void {
    if (this.currentStatus === 'closed') return;
    let bytes: Uint8Array;
    if (data instanceof ArrayBuffer) bytes = new Uint8Array(data);
    else if (ArrayBuffer.isView(data))
      bytes = new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
    else {
      this.finish({ kind: 'protocol_error', detail: 'Textnachricht vom Server' });
      return;
    }

    let message;
    try {
      message = decodeServerMessage(bytes);
    } catch (error) {
      if (!(error instanceof ProtocolError)) throw error;
      this.finish({ kind: 'protocol_error', detail: error.message });
      return;
    }

    switch (message.type) {
      case 'welcome':
        this.handleWelcome(message);
        break;
      case 'snapshot':
        if (this.currentStatus === 'playing') this.handleSnapshot(message);
        break;
      case 'playerInfo':
        this.names.set(message.id, message.name);
        break;
      case 'kick':
        this.finish({ kind: 'kicked', reason: message.reason });
        break;
    }
  }

  private handleWelcome(message: WelcomeMessage): void {
    if (this.currentStatus !== 'authenticating') return;
    if (message.protocolVersion !== PROTOCOL_VERSION || message.tickRate !== TICK_RATE) {
      this.finish({ kind: 'incompatible', detail: 'Protokollversion oder Tickrate passt nicht' });
      return;
    }
    if (message.levelId !== this.world.level.id) {
      this.finish({ kind: 'incompatible', detail: `Server nutzt Level ${message.levelId}` });
      return;
    }
    this.welcome = message;
    this.predicted = message.state;
    this.previous = message.state;
    this.predictedAtAck = message.state;
    this.ackedSeq = 0;
    this.setStatus('playing');
  }

  // -------------------------------------------------------------------------
  // Vorhersage
  // -------------------------------------------------------------------------

  /**
   * Einmal pro Frame aufrufen. Führt die fälligen Simulations-Ticks aus: Eingabe abtasten,
   * an den Server senden und lokal vorhersagen.
   */
  update(nowMs: number, sampleInput: () => InputSample): void {
    if (this.currentStatus !== 'playing') {
      this.lastUpdateMs = nowMs;
      return;
    }
    if (this.lastUpdateMs === null) this.lastUpdateMs = nowMs;
    const elapsed = Math.max(0, nowMs - this.lastUpdateMs);
    this.lastUpdateMs = nowMs;

    if (this.lastSnapshotAtMs === null) this.lastSnapshotAtMs = nowMs;
    this.stats.stalled = nowMs - this.lastSnapshotAtMs > STALL_TIMEOUT_MS;
    if (this.stats.stalled) {
      this.accumulatorMs = 0;
      return;
    }
    this.accumulatorMs += elapsed;

    // Der Server meldet Rückstau: einen Tick auslassen, damit die Uhren wieder zusammenpassen.
    if (this.pendingTickSkip && this.accumulatorMs >= TICK_MS) {
      this.accumulatorMs -= TICK_MS;
      this.pendingTickSkip = false;
    }

    let ticks = 0;
    while (this.accumulatorMs >= TICK_MS && ticks < MAX_TICKS_PER_UPDATE) {
      this.accumulatorMs -= TICK_MS;
      ticks++;
      this.runTick(nowMs, sampleInput());
    }
    // Nach einer langen Pause (Tab im Hintergrund) nicht alles nachholen.
    if (this.accumulatorMs >= TICK_MS) this.accumulatorMs = this.accumulatorMs % TICK_MS;
  }

  private runTick(nowMs: number, sample: InputSample): void {
    this.seq++;
    const input: SimInput = {
      moveX: sample.moveX,
      moveZ: sample.moveZ,
      yaw: sample.yaw,
      buttons: sample.buttons,
    };
    this.socket.send(
      encodeClientMessage({
        type: 'input',
        seq: this.seq,
        ackTick: this.stats.lastSnapshotTick,
        moveX: sample.moveX,
        moveZ: sample.moveZ,
        yaw: sample.yaw,
        pitch: sample.pitch,
        buttons: sample.buttons,
      }),
    );
    this.stats.inputsSent++;

    this.previous = this.predicted;
    this.predicted = this.world.step(this.predicted, input);
    this.pending.push({ seq: this.seq, input, after: this.predicted, sentAtMs: nowMs });
    if (this.pending.length > MAX_PENDING_INPUTS) this.pending.shift();
    this.stats.pendingInputs = this.pending.length;
  }

  private handleSnapshot(snapshot: SnapshotMessage): void {
    const nowMs = this.now();
    if (snapshot.tick <= this.stats.lastSnapshotTick) return;
    this.stats.lastSnapshotTick = snapshot.tick;
    this.lastSnapshotAtMs = nowMs;
    this.stats.snapshotsReceived++;
    this.stats.backlog = snapshot.backlog;

    this.interpolator.push(snapshot.tick, snapshot.entities, nowMs);
    if (this.names.size > snapshot.entities.length) {
      const present = new Set(snapshot.entities.map((entity) => entity.id));
      for (const id of this.names.keys()) {
        if (!present.has(id)) this.names.delete(id);
      }
    }

    if (snapshot.backlog >= 2 && nowMs - this.lastTickSkipMs > TICK_SKIP_COOLDOWN_MS) {
      this.pendingTickSkip = true;
      this.lastTickSkipMs = nowMs;
    }

    // --- Abgleich der eigenen Figur
    let expected: CharacterState | null = null;
    if (snapshot.ackSeq === this.ackedSeq) {
      expected = this.predictedAtAck;
    } else {
      let dropCount = 0;
      for (const entry of this.pending) {
        if (entry.seq > snapshot.ackSeq) break;
        dropCount++;
        if (entry.seq === snapshot.ackSeq) {
          expected = entry.after;
          const sample = Math.max(0, nowMs - entry.sentAtMs);
          this.stats.rttMs =
            this.stats.rttMs === 0 ? sample : this.stats.rttMs * 0.9 + sample * 0.1;
        }
      }
      if (dropCount > 0) this.pending.splice(0, dropCount);
      this.ackedSeq = snapshot.ackSeq;
    }
    this.predictedAtAck = snapshot.state;
    this.stats.pendingInputs = this.pending.length;

    if (expected && statesMatch(expected, snapshot.state)) return;

    // Vorhersage war falsch (oder nicht prüfbar): vom Server-Zustand aus alle noch
    // unbestätigten Eingaben erneut simulieren.
    const before = this.predicted;
    let state = snapshot.state;
    for (const entry of this.pending) {
      state = this.world.step(state, entry.input);
      entry.after = state;
    }
    this.predicted = state;
    this.previous = state;

    const errorX = before.x - state.x;
    const errorY = before.y - state.y;
    const errorZ = before.z - state.z;
    const distance = Math.hypot(errorX, errorY, errorZ);
    if (expected) {
      this.stats.corrections++;
      this.stats.maxCorrection = Math.max(this.stats.maxCorrection, distance);
    }
    if (distance > SNAP_DISTANCE) {
      this.offsetX = 0;
      this.offsetY = 0;
      this.offsetZ = 0;
    } else {
      this.offsetX += errorX;
      this.offsetY += errorY;
      this.offsetZ += errorZ;
    }
  }

  // -------------------------------------------------------------------------
  // Darstellung
  // -------------------------------------------------------------------------

  /** Geglättete Position der eigenen Figur für den aktuellen Frame. */
  getLocalRenderState(nowMs: number): LocalRenderState {
    const alpha = Math.max(0, Math.min(1, this.accumulatorMs / TICK_MS));
    if (this.lastRenderMs !== null) {
      const decay = Math.exp(-Math.max(0, nowMs - this.lastRenderMs) / SMOOTHING_TIME_MS);
      this.offsetX *= decay;
      this.offsetY *= decay;
      this.offsetZ *= decay;
    }
    this.lastRenderMs = nowMs;
    return {
      x: this.previous.x + (this.predicted.x - this.previous.x) * alpha + this.offsetX,
      y: this.previous.y + (this.predicted.y - this.previous.y) * alpha + this.offsetY,
      z: this.previous.z + (this.predicted.z - this.previous.z) * alpha + this.offsetZ,
      flags: this.predicted.flags,
    };
  }

  /** Interpolierte Zustände der anderen Spieler für den aktuellen Frame. */
  getRemoteEntities(nowMs: number): RemoteEntity[] {
    return this.interpolator.sample(nowMs);
  }
}
