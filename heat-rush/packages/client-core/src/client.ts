import {
  InputDevice,
  LEAD_UNKNOWN,
  PROTOCOL_VERSION,
  PlayerStatus,
  ProtocolError,
  TICK_MS,
  TICK_RATE,
  VIEW_DELAY_UNITS_PER_TICK,
  decodeServerMessage,
  encodeClientMessage,
  type ActionCode,
  type ActionKind,
  type CharacterState,
  type Faction,
  type KickReason,
  type SelfState,
  type ServerEvent,
  type SnapshotMessage,
  type WelcomeMessage,
} from '@heatrush/protocol';
import { substituteInput, type SimInput, type SimWorld } from '@heatrush/sim';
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
  /** Bitmaske aus Button (16 Bit). Tasten sind Zustände, Flanken erkennt der Server. */
  buttons: number;
  /** Gewählter Waffen-Slot, 0 bis WEAPON_SLOTS - 1. */
  slot: number;
  /** Entität für "interagieren" (0 = keine). */
  target: number;
}

/**
 * Stammdaten eines anderen Spielers, wie der Server sie mitgeteilt hat. Die Seite gehört nicht
 * dazu: Ob jemand Polizist ist, zeigt nur seine Uniform (unpackLook(entity.look).faction).
 */
export interface PlayerInfo {
  name: string;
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
  /** Zeit von einer Eingabe bis zu ihrer Bestätigung in Millisekunden (enthält den Vorlauf). */
  rttMs: number;
  /** Eingaben, die der Server noch nicht bestätigt hat. */
  pendingInputs: number;
  /** Letzter vom Server gemeldeter Vorlauf der Eingaben in Ticks (null = noch unbekannt). */
  lead: number | null;
  /** Angestrebter Vorlauf in Ticks. */
  leadTarget: number;
  /** Wie oft die Tick-Uhr hart neu gestellt wurde (nach Hängern oder beim Start). */
  resyncs: number;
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
  /** Eingabegerät, das beim Anmelden genannt wird. Standard: Maus und Tastatur. */
  device?: InputDevice;
  onStatus?: (status: ClientStatus) => void;
  onClose?: (cause: CloseCause) => void;
  /**
   * Wird für jedes Ereignis des Servers aufgerufen (Schuss, Treffer, Schaden, ...), in der
   * Reihenfolge des Servers. tick ist der Server-Tick, in dem es passiert ist.
   */
  onEvent?: (event: ServerEvent, tick: number) => void;
  /** Antwort des Servers auf eine Aktion aus sendAction(). */
  onActionResult?: (requestId: number, code: ActionCode) => void;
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
  /** Server-Tick, für den diese Eingabe gilt. */
  tick: number;
  /**
   * Die Eingabe, wie sie beim Server ankommt. Was davon in die Bewegung eingeht, hängt vom
   * Status der Figur ab (siehe effectiveInput).
   */
  input: SimInput;
  /** Vorhergesagter Zustand nach diesem Tick. */
  after: CharacterState;
  sentAtMs: number;
  /**
   * true: Dieser Tick wurde übersprungen und nie gesendet. Der Server ersetzt ihn nach derselben
   * Regel (substituteInput), deshalb steht hier die Ersatz-Eingabe.
   */
  synthetic: boolean;
}

const MAX_TICKS_PER_UPDATE = 5;
const MAX_PENDING_INPUTS = 90;
const POSITION_EPSILON = 1e-3;
const VELOCITY_EPSILON = 1e-2;
/** Sichtbare Korrekturen werden über diese Zeit ausgeblendet. */
const SMOOTHING_TIME_MS = 100;
/** Größere Abweichungen werden sofort übernommen (z. B. Respawn). */
const SNAP_DISTANCE = 3;
/**
 * Kommt so lange kein Snapshot an, gilt die Verbindung als gestört. Der Client erzeugt dann
 * keine neuen Eingaben mehr. Sie kämen ohnehin zu spät beim Server an und würden verfallen.
 * Ausnahme: Solange ein empfangener Snapshot noch nicht bestätigt ist, sendet der Client weiter
 * (siehe update()).
 */
const STALL_TIMEOUT_MS = 500;

/** Angestrebter Vorlauf der Eingaben in Ticks: normal, und höchstens bei unruhiger Verbindung. */
const LEAD_TARGET_MIN = 2;
const LEAD_TARGET_MAX = 4;
/** Nach so langer Zeit ohne zu späte Eingaben sinkt der Vorlauf wieder um einen Tick. */
const LEAD_RELAX_MS = 10_000;
/** Das Simulationstempo wird um höchstens diesen Anteil nachgeregelt. */
const MAX_RATE_ADJUST = 0.02;
/**
 * Liegt der gemeldete Vorlauf über diesem Wert oder unter 0, wird die Tick-Uhr hart neu gestellt
 * statt nachgeregelt. Unter 0 kommt jede Eingabe zu spät an und verfällt. Der Server nimmt
 * höchstens 8 Ticks Vorlauf an: Die Grenze muss darunter bleiben, sonst verfiele in der Lücke
 * dazwischen jede Eingabe als "zu früh", während die Uhr nur um 2 % nachgeregelt würde.
 */
const LEAD_HARD_MAX = 6;
/** So viele Meldungen in Folge muss die Abweichung bestehen (einzelne Ausreißer zählen nicht). */
const HARD_RESYNC_SNAPSHOTS = 3;

/** Gemeldete Darstellungsverzögerung, solange die Interpolation noch nichts weiß: 3 Ticks. */
export const VIEW_DELAY_UNKNOWN = 3 * VIEW_DELAY_UNITS_PER_TICK;
const VIEW_DELAY_MAX = 255;
const REQUEST_ID_MAX = 0xffff;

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
  private readonly infos = new Map<number, PlayerInfo>();

  private currentStatus: ClientStatus = 'connecting';
  private closeCause: CloseCause | null = null;
  private welcome: WelcomeMessage | null = null;
  private selfState: SelfState | null = null;
  private lastRequestId = 0;

  /** Tick-Nummer der letzten erzeugten Eingabe. */
  private clientTick = 0;
  private pending: PendingInput[] = [];
  private predicted: CharacterState = { x: 0, y: 0, z: 0, vx: 0, vy: 0, vz: 0, flags: 0 };
  private previous: CharacterState = this.predicted;
  /** Letzte echt gesendete Eingabe und wie viele Ticks seitdem übersprungen wurden. */
  private lastRealInput: SimInput = { moveX: 0, moveZ: 0, yaw: 0, buttons: 0 };
  private skippedSinceReal = 0;

  private lastUpdateMs: number | null = null;
  private accumulatorMs = 0;
  private rateScale = 1;
  private lastSnapshotAtMs: number | null = null;
  private helloSentAtMs: number | null = null;

  // Regelung des Vorlaufs
  private leadTarget = LEAD_TARGET_MIN;
  private leadSmoothed: number | null = null;
  private lastLateAtMs = -Infinity;
  private offTargetSnapshots = 0;
  /** Rückmeldungen zählen erst wieder, wenn der Server Eingaben ab diesem Tick gesehen hat. */
  private leadBarrierTick = 0;
  /** Neueste eigene Eingabe, deren Empfang der Server bisher gemeldet hat (Tick-Nummer). */
  private serverInputTick = 0;
  /** Snapshot-Tick der letzten Meldung, mit der neue Eingaben beim Server angekommen waren. */
  private lastFreshSnapshotTick = 0;
  /** Snapshot-Tick, den die zuletzt gesendete Eingabe bestätigt hat. */
  private lastAckSentTick = 0;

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
    lead: null,
    leadTarget: LEAD_TARGET_MIN,
    resyncs: 0,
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

  /** Blickrichtung der Figur beim Betreten der Welt (Protokoll-Yaw). */
  get spawnYaw(): number {
    return this.welcome?.yaw ?? 0;
  }

  /** Eigene Seite, wie der Server sie aus dem Ticket übernommen hat. null vor der Anmeldung. */
  get faction(): Faction | null {
    return this.welcome?.faction ?? null;
  }

  /** true: Diese Verbindung hat eine Figur übernommen, die schon in der Welt stand (Reconnect). */
  get resumed(): boolean {
    return this.welcome?.resumed ?? false;
  }

  /**
   * Eigener Zustand aus dem letzten Snapshot: Leben, Status, Heat, Munition. Diese Werte werden
   * nie vorhergesagt, sie kommen immer vom Server. null, solange noch kein Snapshot da ist.
   */
  get self(): Readonly<SelfState> | null {
    return this.selfState;
  }

  get cause(): CloseCause | null {
    return this.closeCause;
  }

  /** Vorhergesagter Zustand der eigenen Figur nach dem letzten lokalen Tick. */
  get predictedState(): Readonly<CharacterState> {
    return this.predicted;
  }

  getName(id: number): string | undefined {
    return this.infos.get(id)?.name;
  }

  /** Stammdaten (Name) eines anderen Spielers, solange er übertragen wird. */
  getPlayerInfo(id: number): Readonly<PlayerInfo> | undefined {
    return this.infos.get(id);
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
    this.helloSentAtMs = this.now();
    this.socket.send(
      encodeClientMessage({
        type: 'hello',
        protocolVersion: PROTOCOL_VERSION,
        device: this.options.device ?? InputDevice.MouseKeyboard,
        ticket: this.options.ticket,
      }),
    );
  }

  /**
   * Schickt einen Wunsch außerhalb der Eingabe-Frames (z. B. Wiedereinstieg). Liefert die
   * requestId, unter der onActionResult die Antwort meldet, oder null, wenn gerade keine
   * Verbindung zum Spiel besteht. Ob die Aktion wirkt, entscheidet allein der Server.
   */
  sendAction(kind: ActionKind, a = 0, b = 0): number | null {
    if (this.currentStatus !== 'playing') return null;
    this.lastRequestId = this.lastRequestId >= REQUEST_ID_MAX ? 1 : this.lastRequestId + 1;
    const requestId = this.lastRequestId;
    this.socket.send(encodeClientMessage({ type: 'action', requestId, kind, a, b }));
    return requestId;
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
        this.infos.set(message.id, { name: message.name });
        break;
      case 'kick':
        this.finish({ kind: 'kicked', reason: message.reason });
        break;
      case 'events':
        if (this.currentStatus !== 'playing') break;
        for (const event of message.events) {
          this.options.onEvent?.(event, message.tick);
          // Ein Callback darf die Verbindung schließen. Danach wird nichts mehr gemeldet.
          if (this.currentStatus !== 'playing') break;
        }
        break;
      case 'actionResult':
        if (this.currentStatus === 'playing') {
          this.options.onActionResult?.(message.requestId, message.code);
        }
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
    this.lastRealInput = { moveX: 0, moveZ: 0, yaw: message.yaw, buttons: 0 };

    // Start der Tick-Uhr: Eine jetzt gesendete Eingabe kommt etwa eine Umlaufzeit nach dem
    // Tick aus der Welcome-Nachricht beim Server an. Dazu kommt der gewünschte Vorlauf.
    // Die Rückmeldung in den Snapshots regelt danach fein nach.
    const nowMs = this.now();
    const handshakeMs = this.helloSentAtMs === null ? 0 : Math.max(0, nowMs - this.helloSentAtMs);
    this.clientTick = message.serverTick + Math.ceil(handshakeMs / TICK_MS) + this.leadTarget + 1;
    this.leadBarrierTick = this.clientTick + 1;
    this.lastSnapshotAtMs = nowMs;
    this.setStatus('playing');
  }

  // -------------------------------------------------------------------------
  // Vorhersage
  // -------------------------------------------------------------------------

  /**
   * Einmal pro Frame aufrufen. Führt die fälligen Simulations-Ticks aus: Eingabe abtasten,
   * an den Server senden und lokal vorhersagen.
   *
   * @param sampleInput liefert die Eingabe für einen Tick. `tick` ist der Server-Tick, für den
   *   sie gilt: Kosmetische Vorhersagen (eigener Schuss, Rückstoß) ordnen sich damit denselben
   *   Ticks zu wie die Snapshots des Servers.
   */
  update(nowMs: number, sampleInput: (tick: number) => InputSample): void {
    if (this.currentStatus !== 'playing') {
      this.lastUpdateMs = nowMs;
      return;
    }
    if (this.lastUpdateMs === null) this.lastUpdateMs = nowMs;
    const elapsed = Math.max(0, nowMs - this.lastUpdateMs);
    this.lastUpdateMs = nowMs;

    if (this.lastSnapshotAtMs === null) this.lastSnapshotAtMs = nowMs;
    // Still wird der Client nur, wenn er alles bestätigt hat, was bei ihm angekommen ist. Die
    // Bestätigung steckt in den Eingaben, und der Server pausiert seine Snapshots, wenn sie
    // ausbleibt. Schwiege der Client auch mit einem unbestätigten Snapshot, warteten nach einer
    // Lücke (Tab im Hintergrund, langer Frame) beide Seiten für immer aufeinander.
    this.stats.stalled =
      nowMs - this.lastSnapshotAtMs > STALL_TIMEOUT_MS &&
      this.stats.lastSnapshotTick === this.lastAckSentTick;
    if (this.stats.stalled) {
      // Die Tick-Uhr bleibt stehen. Nach dem Hänger meldet der Server einen zu kleinen Vorlauf,
      // und die Uhr wird neu gestellt.
      this.accumulatorMs = Math.min(this.accumulatorMs, 0);
      return;
    }
    this.accumulatorMs += elapsed * this.rateScale;

    // Mehr Zeit vergangen, als in einem Frame simuliert wird (langer Frame, Tab im Hintergrund):
    // Die überzähligen Ticks werden als Tick-Nummern übersprungen. Der Server ersetzt sie ohnehin
    // selbst. Bliebe stattdessen die Tick-Uhr zurück, kämen danach alle Eingaben zu spät an.
    const due = Math.floor(this.accumulatorMs / TICK_MS);
    if (due > MAX_TICKS_PER_UPDATE) {
      const skip = Math.min(due - MAX_TICKS_PER_UPDATE, MAX_PENDING_INPUTS / 2);
      this.accumulatorMs -= skip * TICK_MS;
      this.skipTicks(skip, nowMs);
    }

    let ticks = 0;
    while (this.accumulatorMs >= TICK_MS && ticks < MAX_TICKS_PER_UPDATE) {
      this.accumulatorMs -= TICK_MS;
      ticks++;
      this.runTick(nowMs, sampleInput(this.clientTick + 1));
    }
    // Nach einer sehr langen Pause bleibt ein Rest, der weder simuliert noch übersprungen wurde.
    // Die Tick-Uhr hängt dann hinterher und wird über die Rückmeldung des Servers neu gestellt.
    if (this.accumulatorMs >= TICK_MS) this.accumulatorMs = this.accumulatorMs % TICK_MS;
  }

  private runTick(nowMs: number, sample: InputSample): void {
    this.clientTick++;
    const input: SimInput = {
      moveX: sample.moveX,
      moveZ: sample.moveZ,
      yaw: sample.yaw,
      buttons: sample.buttons,
    };
    this.socket.send(
      encodeClientMessage({
        type: 'input',
        tick: this.clientTick,
        ackTick: this.stats.lastSnapshotTick,
        viewDelay: this.viewDelay(nowMs),
        moveX: sample.moveX,
        moveZ: sample.moveZ,
        yaw: sample.yaw,
        pitch: sample.pitch,
        buttons: sample.buttons,
        slot: sample.slot,
        target: sample.target,
      }),
    );
    this.stats.inputsSent++;
    this.lastAckSentTick = this.stats.lastSnapshotTick;
    this.lastRealInput = input;
    this.skippedSinceReal = 0;
    this.advance(input, nowMs, false);
  }

  /**
   * Wie weit hinter dem bestätigten Snapshot die anderen Spieler gerade dargestellt werden, in
   * 1/16 Tick. Der Server spult damit bei einem Schuss die Ziele dorthin zurück, wo dieser
   * Client sie gesehen hat. Er glaubt dem Wert nur in engen Grenzen.
   */
  private viewDelay(nowMs: number): number {
    const renderTick = this.interpolator.renderTick(nowMs);
    if (renderTick === null) return VIEW_DELAY_UNKNOWN;
    const delay = Math.round(
      (this.stats.lastSnapshotTick - renderTick) * VIEW_DELAY_UNITS_PER_TICK,
    );
    return Math.max(0, Math.min(VIEW_DELAY_MAX, delay));
  }

  /**
   * Was von einer Eingabe in die Bewegung eingeht. Lebt die Figur nicht (tot, betäubt, ergeben,
   * gefesselt, in der Zelle), rechnet der Server ohne Tasten weiter. Die Vorhersage tut dasselbe.
   * Gesendet wird trotzdem die echte Eingabe.
   */
  private effectiveInput(input: SimInput): SimInput {
    if (this.selfState === null || this.selfState.status === PlayerStatus.Alive) return input;
    return { moveX: 0, moveZ: 0, yaw: input.yaw, buttons: 0 };
  }

  /** Simuliert einen Tick der eigenen Figur und merkt ihn für den späteren Abgleich. */
  private advance(input: SimInput, nowMs: number, synthetic: boolean): void {
    this.previous = this.predicted;
    this.predicted = this.world.step(this.predicted, this.effectiveInput(input));
    this.pending.push({
      tick: this.clientTick,
      input,
      after: this.predicted,
      sentAtMs: nowMs,
      synthetic,
    });
    if (this.pending.length > MAX_PENDING_INPUTS) this.pending.shift();
    this.stats.pendingInputs = this.pending.length;
  }

  /**
   * Überspringt `count` Tick-Nummern, ohne Eingaben dafür zu senden. Der Server ersetzt diese
   * Ticks nach einer festen Regel (substituteInput). Die Vorhersage rechnet dieselbe Regel nach,
   * damit sie weiter zum Server passt.
   */
  private skipTicks(count: number, nowMs: number): void {
    for (let i = 0; i < count; i++) {
      this.clientTick++;
      this.skippedSinceReal++;
      this.advance(substituteInput(this.lastRealInput, this.skippedSinceReal), nowMs, true);
    }
    // Ohne Übergang weiterrechnen: Die übersprungenen Ticks sollen nicht sichtbar "nachlaufen".
    this.previous = this.predicted;
  }

  /**
   * Stellt die Tick-Uhr um `shift` Ticks vor (positiv) oder hält sie an (negativ).
   *
   * Vorstellen heißt: Tick-Nummern überspringen. Der Server bekommt für diese Ticks keine
   * Eingabe und ersetzt sie nach einer festen Regel. Die Vorhersage rechnet dieselbe Regel
   * nach, damit sie weiter zum Server passt. Zurück geht nicht (Tick-Nummern müssen steigen),
   * deshalb wartet der Client stattdessen entsprechend lange.
   */
  private resync(shift: number, nowMs: number): void {
    this.stats.resyncs++;
    if (shift > 0) {
      this.skipTicks(Math.min(shift, MAX_PENDING_INPUTS / 2), nowMs);
    } else if (shift < 0) {
      this.accumulatorMs += shift * TICK_MS;
    }
    this.leadBarrierTick = this.clientTick + 1;
    this.leadSmoothed = null;
    this.offTargetSnapshots = 0;
    this.rateScale = 1;
  }

  /** Wertet den vom Server gemeldeten Vorlauf aus und regelt das Simulationstempo nach. */
  private steer(snapshot: SnapshotMessage, nowMs: number): void {
    if (snapshot.lead === LEAD_UNKNOWN) return;
    this.stats.lead = snapshot.lead;
    // Der Server kennt die Eingaben nach der letzten Umstellung noch nicht: Meldung ist veraltet.
    if (snapshot.tick + snapshot.lead < this.leadBarrierTick) return;

    // Zu spät angekommene Eingaben: mehr Vorlauf einplanen. Nach ruhiger Zeit wieder weniger.
    if (snapshot.lead <= 0) {
      if (this.leadTarget < LEAD_TARGET_MAX && nowMs - this.lastLateAtMs > 1000) this.leadTarget++;
      this.lastLateAtMs = nowMs;
    } else if (this.leadTarget > LEAD_TARGET_MIN && nowMs - this.lastLateAtMs > LEAD_RELAX_MS) {
      this.leadTarget--;
      this.lastLateAtMs = nowMs;
    }
    this.stats.leadTarget = this.leadTarget;

    // Eine Meldung ohne neu angekommene Eingaben sagt nichts über die Tick-Uhr: Der Vorlauf
    // sinkt dann nur, weil gerade nichts ankommt (eigener langer Frame, kurzer Hänger der
    // Leitung). Die fehlenden Eingaben sind in dem Moment schon unterwegs. Wer darauf die Uhr
    // vorstellt, landet danach zu weit vorn.
    const receivedTick = snapshot.tick + snapshot.lead;
    const fresh = receivedTick > this.serverInputTick;
    if (fresh) {
      this.serverInputTick = receivedTick;
      this.lastFreshSnapshotTick = snapshot.tick;
    }

    const error = this.leadTarget - snapshot.lead;
    if (snapshot.lead < 0 || snapshot.lead > LEAD_HARD_MAX) {
      if (fresh) this.offTargetSnapshots++;
      if (this.offTargetSnapshots >= HARD_RESYNC_SNAPSHOTS) {
        // Vor nur bis zum kleinsten Vorlauf, den Rest regelt das Tempo. Ein Latenzsprung ist oft
        // nach Sekundenbruchteilen vorbei: Wer bis zum vollen Ziel vorspringt, liegt danach über
        // der Grenze des Servers, und seine Eingaben verfallen als zu früh.
        this.resync(snapshot.lead < 0 ? LEAD_TARGET_MIN - snapshot.lead : error, nowMs);
        return;
      }
    } else {
      this.offTargetSnapshots = 0;
    }

    // Seit mehr als einem Frame voller Ticks ist keine neue Eingabe angekommen (Tab im
    // Hintergrund, Hänger): Die Meldung taugt auch nicht für die Feinregelung. Viele solcher
    // Meldungen zwischen zwei Schüben schöben das Tempo sonst dauerhaft nach oben.
    if (!fresh && snapshot.tick - this.lastFreshSnapshotTick > MAX_TICKS_PER_UPDATE) return;

    this.leadSmoothed =
      this.leadSmoothed === null ? snapshot.lead : this.leadSmoothed * 0.9 + snapshot.lead * 0.1;
    const smoothedError = this.leadTarget - this.leadSmoothed;
    // Zu wenig Vorlauf: etwas schneller ticken. Zu viel: etwas langsamer.
    this.rateScale =
      1 + Math.max(-MAX_RATE_ADJUST, Math.min(MAX_RATE_ADJUST, smoothedError * 0.01));
  }

  private handleSnapshot(snapshot: SnapshotMessage): void {
    const nowMs = this.now();
    if (snapshot.tick <= this.stats.lastSnapshotTick) return;
    this.stats.lastSnapshotTick = snapshot.tick;
    this.lastSnapshotAtMs = nowMs;
    this.stats.snapshotsReceived++;

    this.interpolator.push(snapshot.tick, snapshot.entities, nowMs);
    if (this.infos.size > snapshot.entities.length) {
      const present = new Set(snapshot.entities.map((entity) => entity.id));
      for (const id of this.infos.keys()) {
        if (!present.has(id)) this.infos.delete(id);
      }
    }

    const wasAlive = this.selfState === null || this.selfState.status === PlayerStatus.Alive;
    this.selfState = snapshot.self;
    const isAlive = snapshot.self.status === PlayerStatus.Alive;

    // --- Abgleich der eigenen Figur
    // Der Snapshot enthält den Zustand nach Server-Tick T. Alle eigenen Einträge bis T sind
    // damit erledigt. Stimmt die Vorhersage für T, bleibt alles, wie es ist.
    let expected: CharacterState | null = null;
    let dropCount = 0;
    for (const entry of this.pending) {
      if (entry.tick > snapshot.tick) break;
      dropCount++;
      if (entry.tick === snapshot.tick) {
        expected = entry.after;
        if (!entry.synthetic) {
          const sample = Math.max(0, nowMs - entry.sentAtMs);
          this.stats.rttMs =
            this.stats.rttMs === 0 ? sample : this.stats.rttMs * 0.9 + sample * 0.1;
        }
      }
    }
    if (dropCount > 0) this.pending.splice(0, dropCount);
    this.stats.pendingInputs = this.pending.length;

    if (!(expected && statesMatch(expected, snapshot.self.state))) {
      this.rebase(snapshot, expected !== null);
    } else if (wasAlive !== isAlive && this.pending.length > 0) {
      // Der Status hat gewechselt: Die offenen Ticks wurden mit der falschen Annahme
      // vorhergesagt (mit Tasten statt ohne oder umgekehrt). Das ist keine Korrektur der
      // Bewegung, der bestätigte Tick stimmte ja.
      this.rebase(snapshot, false);
    }
    this.steer(snapshot, nowMs);
  }

  /** Vorhersage war falsch oder nicht prüfbar: vom Server-Zustand aus neu vorhersagen. */
  private rebase(snapshot: SnapshotMessage, countAsCorrection: boolean): void {
    const before = this.predicted;
    let state = snapshot.self.state;

    // Ticks zwischen dem Snapshot und der ersten eigenen Eingabe (direkt nach dem Verbinden):
    // Der Server rechnet dort ohne Tasten. Die Vorhersage tut dasselbe.
    const first = this.pending[0];
    const lastTick = first ? first.tick - 1 : this.clientTick;
    const gap = Math.min(Math.max(0, lastTick - snapshot.tick), MAX_PENDING_INPUTS);
    const idle: SimInput = { moveX: 0, moveZ: 0, yaw: this.lastRealInput.yaw, buttons: 0 };
    for (let i = 0; i < gap; i++) state = this.world.step(state, idle);

    for (const entry of this.pending) {
      // Mit dem Status aus diesem Snapshot: Er gilt für die offenen Ticks als beste Annahme.
      state = this.world.step(state, this.effectiveInput(entry.input));
      entry.after = state;
    }
    this.predicted = state;
    this.previous = state;

    const errorX = before.x - state.x;
    const errorY = before.y - state.y;
    const errorZ = before.z - state.z;
    const distance = Math.hypot(errorX, errorY, errorZ);
    if (countAsCorrection) {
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
