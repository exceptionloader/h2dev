import {
  ActionKind,
  EventType,
  ExtractPhase,
  HidePhase,
  InputDevice,
  LEAD_UNKNOWN,
  OTHER_ACTIONS_PER_SECOND,
  ObjectKind,
  ObjectState,
  PROTOCOL_VERSION,
  PlayerStatus,
  ProtocolError,
  RoundPhase,
  StateFlag,
  TAKE_ACTIONS_PER_SECOND,
  TICK_MS,
  TICK_RATE,
  VEHICLE_ACTIONS_PER_SECOND,
  VIEW_DELAY_UNITS_PER_TICK,
  decodeServerMessage,
  encodeClientMessage,
  isValidActionParams,
  packEnv,
  type ActionCode,
  type EnvMessage,
  type CharacterState,
  type Faction,
  type KickReason,
  type ObjectRecord,
  type RoundMessage,
  type SelfState,
  type ServerEvent,
  type SnapshotMessage,
  type TeamMarker,
  type VehicleRecordState,
  type WelcomeMessage,
} from '@heatrush/protocol';
import { levelHashOf } from '@heatrush/content';
import {
  FULL_SPEED_SCALE,
  dayPhaseAt,
  loadSpeedScale,
  nightQ8,
  substituteInput,
  type EnvState,
  type SimInput,
  type SimWorld,
  type StepMods,
} from '@heatrush/sim';
import { SnapshotInterpolator, type RemoteEntity } from './interpolation';
import { SnapshotState } from './snapshot';
import {
  VehicleInterpolator,
  VehiclePredictor,
  obstaclesNear,
  type DriveContext,
  type RemoteVehicle,
  type VehiclePredictionStats,
  type VehicleRenderState,
} from './vehicle';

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
  /**
   * Ziel für "interagieren" (0 = keins): das Handle einer Entität (RemoteEntity.id) oder die ID
   * eines Welt-Objekts. Die Shard-ID einer Figur kennt der Client nicht.
   */
  target: number;
}

/**
 * Stammdaten eines Teammitglieds, wie der Server sie mitgeteilt hat. Fremde haben keinen Namen.
 * Die Seite gehört nie dazu: Ob jemand Polizist ist, zeigt nur seine Uniform
 * (isPoliceOutfit(unpackLook(entity.look).outfit)).
 */
export interface PlayerInfo {
  name: string;
}

export type ClientStatus = 'connecting' | 'authenticating' | 'playing' | 'closed';

/**
 * Stand der Runde aus der letzten Nachricht Round (seit M4). Der Server schickt sie nach Welcome
 * und bei jedem Phasenwechsel. crew und police sind nur die Zahl der Figuren je Seite.
 */
export type RoundInfo = Omit<RoundMessage, 'type'>;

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
  /** Neue Nachricht Round: nach Welcome und bei jedem Phasenwechsel der Runde. */
  onRound?: (round: Readonly<RoundInfo>) => void;
  /**
   * Seit M5: neue Nachricht Env (nach Welcome, beim Beginn eines Wetterwechsels, alle 900
   * Ticks). Tageszeit und Übergang dazwischen rechnet der Client mit dayPhaseAt und viewRangeAt.
   */
  onEnv?: (env: Readonly<EnvState>) => void;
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
/**
 * Abstand zum Zeitbudget des Servers für Aktionen: Laufzeitschwankungen können zwei Aktionen
 * beim Server dichter ankommen lassen, als der Client sie geschickt hat. Ein ehrlicher Client
 * soll nie einen Verstoß rate_limit auslösen.
 */
const ACTION_BUDGET_MARGIN = 1.25;

/** Zeitbudget für Aktionen nach der Uhr des Clients (Gegenstück zum Budget im Shard). */
class ActionPacer {
  private tokens: number;
  private lastMs: number | null = null;
  private readonly perMs: number;

  constructor(
    private readonly capacity: number,
    perSecond: number,
  ) {
    this.tokens = capacity;
    this.perMs = perSecond / 1000 / ACTION_BUDGET_MARGIN;
  }

  tryTake(nowMs: number): boolean {
    if (this.lastMs !== null) {
      const elapsed = Math.max(0, nowMs - this.lastMs);
      this.tokens = Math.min(this.capacity, this.tokens + elapsed * this.perMs);
    }
    this.lastMs = nowMs;
    if (this.tokens < 1) return false;
    this.tokens -= 1;
    return true;
  }
}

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
  /** Seit M5: fremde Fahrzeuge (interpoliert) und das eigene als Fahrer (vorhergesagt). */
  private readonly vehicleTracks = new VehicleInterpolator();
  private readonly drive: VehiclePredictor;
  /** Namen der Teammitglieder nach Team-Platz (1 bis 15). */
  private readonly infos = new Map<number, PlayerInfo>();
  /** Der Stand aus den Delta-Snapshots: Entitäten nach Handle, Objekte, Team-Marker. */
  private readonly snapshots = new SnapshotState();
  /** Inhalt der Container, die dieser Spieler geöffnet hat, nach Objekt-ID. */
  private readonly contents = new Map<number, readonly number[]>();

  private currentStatus: ClientStatus = 'connecting';
  private closeCause: CloseCause | null = null;
  private welcome: WelcomeMessage | null = null;
  private selfState: SelfState | null = null;
  private roundState: RoundInfo | null = null;
  private lastRequestId = 0;
  // Ein Platz weniger als der Server erlaubt, damit Schwankungen nie über sein Budget führen.
  private readonly takePacer = new ActionPacer(
    Math.max(1, TAKE_ACTIONS_PER_SECOND - 1),
    TAKE_ACTIONS_PER_SECOND,
  );
  private readonly otherPacer = new ActionPacer(1, OTHER_ACTIONS_PER_SECOND);
  /** Seit M5: CallVehicle, Siren, Roadblock und SpikeStrip, jede mit eigenem Budget wie im Server. */
  private readonly vehiclePacers = new Map<ActionKind, ActionPacer>();
  private envValue: EnvState | null = null;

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
    this.drive = new VehiclePredictor(this.world);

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
   * Wetter und Nacht als gepacktes Byte wie in M3 (unpackEnv, displayRange), seit M5 aus der
   * Nachricht Env zum letzten Snapshot: Nacht heißt nightQ8 ≥ 128. 0 vor der ersten Env.
   */
  get env(): number {
    const env = this.envValue;
    if (env === null) return 0;
    const tick = Math.max(env.tick, this.stats.lastSnapshotTick);
    return packEnv({ weather: env.weather, night: nightQ8(dayPhaseAt(env, tick)) >= 128 });
  }

  /** Seit M5: Stand aus der letzten Nachricht Env, null vor der ersten. */
  get envState(): Readonly<EnvState> | null {
    return this.envValue;
  }

  /** Seit M5: Fahrzeuge, die dieser Client übertragen bekommt, nach Handle. */
  getVehicles(): ReadonlyMap<number, VehicleRecordState> {
    return this.snapshots.vehicles;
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

  /** Stand der Runde aus der letzten Nachricht Round. null, bis die erste angekommen ist. */
  get round(): Readonly<RoundInfo> | null {
    return this.roundState;
  }

  /**
   * Ticks bis zum Ende der Runde, gemessen am letzten Snapshot. null ohne Round. Die Uhr im HUD
   * rechnet damit, nie mit der eigenen Systemzeit.
   */
  get roundTicksLeft(): number | null {
    if (this.roundState === null) return null;
    return Math.max(0, this.roundState.endTick - this.stats.lastSnapshotTick);
  }

  /** Vorhergesagter Zustand der eigenen Figur nach dem letzten lokalen Tick. */
  get predictedState(): Readonly<CharacterState> {
    return this.predicted;
  }

  /** Name zu einem Team-Platz (RemoteEntity.id 1 bis 15). Fremde haben keinen Namen. */
  getName(id: number): string | undefined {
    return this.infos.get(id)?.name;
  }

  /** Stammdaten (Name) eines Teammitglieds nach Team-Platz. */
  getPlayerInfo(id: number): Readonly<PlayerInfo> | undefined {
    return this.infos.get(id);
  }

  /** Zuletzt gemeldeter Zustand der Türen und Container, die dieser Client je gesehen hat. */
  getObjects(): ReadonlyMap<number, ObjectRecord> {
    return this.snapshots.objects;
  }

  /** Teammitglieder ohne Sichtkontakt: grobe Lage (TEAM_MARKER_UNIT) und Status. */
  getTeamMarkers(): ReadonlyMap<number, TeamMarker> {
    return this.snapshots.team;
  }

  /**
   * Inhalt eines Containers (Nummern aus ITEMS in packages/content), den dieser Spieler selbst
   * geöffnet hat. undefined: nie geöffnet. Den Inhalt fremder oder geschlossener Container
   * kennt der Client nicht, der Server schickt ihn erst nach dem Öffnen und nur dem Öffnenden.
   */
  getContents(objectId: number): readonly number[] | undefined {
    return this.contents.get(objectId);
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
   * Schickt einen Wunsch außerhalb der Eingabe-Frames (Wiedereinstieg, seit M4 Nehmen, Ablegen,
   * Extraction, Kleidungswechsel). Liefert die requestId, unter der onActionResult die Antwort
   * meldet, oder null, wenn nichts gesendet wurde: keine Verbindung zum Spiel, a und b passen
   * nicht zur Art (der Server trennte sonst wegen Protokollfehler) oder das Zeitbudget der Art
   * ist gerade erschöpft (später erneut versuchen). Ob die Aktion wirkt, entscheidet allein der
   * Server.
   */
  sendAction(kind: ActionKind, a = 0, b = 0): number | null {
    if (this.currentStatus !== 'playing') return null;
    if (!isValidActionParams(kind, a, b)) return null;
    const pacer = this.pacerFor(kind);
    if (pacer && !pacer.tryTake(this.now())) return null;
    this.lastRequestId = this.lastRequestId >= REQUEST_ID_MAX ? 1 : this.lastRequestId + 1;
    const requestId = this.lastRequestId;
    this.socket.send(encodeClientMessage({ type: 'action', requestId, kind, a, b }));
    return requestId;
  }

  /** Ein Stück aus einem offenen Behälter oder Delikt-Ziel nehmen (Platz 0 bis 11). */
  take(objectId: number, slot: number): number | null {
    return this.sendAction(ActionKind.Take, objectId, slot);
  }

  /** Die ganze getragene Beute als Tasche ablegen. */
  dropLoot(): number | null {
    return this.sendAction(ActionKind.DropLoot);
  }

  /** Extraction an dem Punkt beginnen, in dessen Zone die Figur steht (1 bis 6). */
  extract(point: number): number | null {
    return this.sendAction(ActionKind.Extract, point);
  }

  /** Kleidung wechseln (nur Crew, Outfit 0 bis 31). */
  changeOutfit(outfit: number): number | null {
    return this.sendAction(ActionKind.ChangeOutfit, outfit);
  }

  /** Seit M5: ein Fahrzeug an einer Garage bereitstellen (Modell 1 bis 5). */
  callVehicle(garage: number, model: number): number | null {
    return this.sendAction(ActionKind.CallVehicle, garage, model);
  }

  /** Seit M5: Sirene und Blaulicht (nur am Steuer eines Dienstwagens). */
  setSiren(on: boolean): number | null {
    return this.sendAction(ActionKind.Siren, on ? 1 : 0);
  }

  /** Seit M5: Straßensperre an einer Stelle aus Self.Police anfordern. */
  requestRoadblock(site: number): number | null {
    return this.sendAction(ActionKind.Roadblock, site);
  }

  /** Seit M5: Nagelgurt vor der Figur legen (zu Fuß). */
  laySpikeStrip(): number | null {
    return this.sendAction(ActionKind.SpikeStrip);
  }

  /**
   * Zeitbudget der Art: Take eigenes, die übrigen Arten aus M4 ein gemeinsames, Respawn keins,
   * seit M5 jede Fahrzeug- und Polizei-Aktion ein eigenes.
   */
  private pacerFor(kind: ActionKind): ActionPacer | null {
    switch (kind) {
      case ActionKind.Respawn:
        return null;
      case ActionKind.Take:
        return this.takePacer;
      case ActionKind.DropLoot:
      case ActionKind.Extract:
      case ActionKind.ChangeOutfit:
        return this.otherPacer;
      case ActionKind.CallVehicle:
      case ActionKind.Siren:
      case ActionKind.Roadblock:
      case ActionKind.SpikeStrip: {
        let pacer = this.vehiclePacers.get(kind);
        if (!pacer) {
          pacer = new ActionPacer(1, VEHICLE_ACTIONS_PER_SECOND);
          this.vehiclePacers.set(kind, pacer);
        }
        return pacer;
      }
    }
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
        if (this.currentStatus !== 'playing') break;
        try {
          this.handleSnapshot(message);
        } catch (error) {
          // Ein Delta für eine Entität, die dieser Client nicht hält: Der Stand ist kaputt.
          if (!(error instanceof ProtocolError)) throw error;
          this.finish({ kind: 'protocol_error', detail: error.message });
        }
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
          if (event.type === EventType.Contents) this.contents.set(event.object, event.items);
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
      case 'round':
        if (this.currentStatus !== 'playing') break;
        this.handleRound(message);
        break;
      case 'env':
        if (this.currentStatus !== 'playing') break;
        this.handleEnv(message);
        break;
    }
  }

  private handleEnv(message: EnvMessage): void {
    this.envValue = {
      tick: message.tick,
      dayPhase: message.dayPhase,
      weather: message.weather,
      from: message.from,
      rampLeft: message.rampLeft,
    };
    this.options.onEnv?.(this.envValue);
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
    // Seit M5: Kacheln einer anderen Version. Der Client zeigt „Neue Version, bitte neu laden“.
    if (message.levelHash !== levelHashOf(this.world.level)) {
      this.finish({ kind: 'incompatible', detail: 'level_hash' });
      return;
    }
    this.welcome = message;
    // Die Simulationswelt kann von einer früheren Verbindung stammen: Türen zurück auf den
    // Stand der Level-Daten. Was davon abweicht, meldet der Server, sobald die Tür in Sicht ist.
    for (const door of this.world.level.doors ?? []) {
      if (this.world.occluderIds().includes(door.id)) this.world.setOccluder(door.id, door.closed);
    }
    this.predicted = message.state;
    this.previous = message.state;
    this.lastRealInput = { moveX: 0, moveZ: 0, yaw: message.yaw, buttons: 0 };
    this.drive.clear();
    this.vehicleTracks.clear();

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

  private handleRound(message: RoundMessage): void {
    const wasStopped = this.roundStopped();
    this.roundState = {
      phase: message.phase,
      endTick: message.endTick,
      joinOpen: message.joinOpen,
      crew: message.crew,
      police: message.police,
    };
    // Steht ab jetzt alles still, waren die offenen Ticks mit Bewegung vorhergesagt.
    if (wasStopped !== this.roundStopped() && this.pending.length > 0) {
      const confirmed = this.selfState?.state;
      if (confirmed) this.rebase(this.stats.lastSnapshotTick, confirmed, false);
    }
    this.options.onRound?.(this.roundState);
  }

  /** Runde beendet oder abgebrochen: Alle Figuren stehen (docs/design/M4.md 4.2). */
  private roundStopped(): boolean {
    const phase = this.roundState?.phase;
    return phase === RoundPhase.Ended || phase === RoundPhase.Aborted;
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

  /**
   * Nimmt der Server die Figur aus der Welt, simuliert er sie nicht mehr: Sie steht ohne
   * Geschwindigkeit und ohne Bodenkontakt an ihrem Platz (im Versteck am Anker, in der Zelle,
   * tot nach kurzer Zeit). Die Vorhersage rechnet dann ebenfalls nicht, sonst wiche sie in
   * jedem Tick vom Server ab.
   *
   * Für das Versteck gibt es ein Feld (hidePhase). Für Tod und Zelle gibt es keins: Dort zeigt
   * es der Zustand selbst. Eine Figur, die nicht lebt und noch simuliert wird, steht am Boden
   * oder fällt, sie schwebt nie reglos.
   */
  private frozen(): boolean {
    const self = this.selfState;
    if (self === null) return false;
    if (self.hidePhase === HidePhase.Hidden) return true;
    // Seit M5: Insassen werden nicht als Figur simuliert, ihre Lage ist der Sitz. Das Fahrzeug
    // des Fahrers sagt VehiclePredictor vorher (vehicle.ts).
    if (self.seat.vehicle !== 0) return true;
    // Seit M4: Steht die Buchung der Extraction aus, ist die Figur unbeweglich. Nach der
    // Extraction ist sie aus der Welt, und nach dem Ende der Runde steht alles.
    if (self.extract.phase === ExtractPhase.Booking) return true;
    if (self.status === PlayerStatus.Extracted) return true;
    if (this.roundStopped()) return true;
    if (self.status === PlayerStatus.Alive) return false;
    const state = self.state;
    return (
      state.vx === 0 && state.vy === 0 && state.vz === 0 && (state.flags & StateFlag.Grounded) === 0
    );
  }

  /** Ein Tick der eigenen Figur, wie der Server ihn rechnet. */
  private predict(state: CharacterState, input: SimInput): CharacterState {
    if (this.frozen()) return state;
    const mods = this.stepMods();
    return mods
      ? this.world.step(state, this.effectiveInput(input), mods)
      : this.world.step(state, this.effectiveInput(input));
  }

  /**
   * Abwandlungen der Bewegung aus dem eigenen Zustand (seit M4): Getragene Beute macht langsamer
   * (loadSpeedScale aus packages/sim, dieselbe Rechnung wie im Server). null: volle Geschwindigkeit.
   */
  private stepMods(): StepMods | null {
    const weight = this.selfState?.carry.weight ?? 0;
    const speedScale = loadSpeedScale(weight);
    return speedScale === FULL_SPEED_SCALE ? null : { speedScale };
  }

  /** Simuliert einen Tick der eigenen Figur und merkt ihn für den späteren Abgleich. */
  private advance(input: SimInput, nowMs: number, synthetic: boolean): void {
    this.previous = this.predicted;
    this.predicted = this.predict(this.predicted, input);
    this.drive.advance(this.clientTick, this.effectiveInput(input), this.driveContext(nowMs));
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

    const wasAlive = this.selfState === null || this.selfState.status === PlayerStatus.Alive;
    const wasFrozen = this.frozen();
    const wasScale = this.stepMods()?.speedScale ?? FULL_SPEED_SCALE;
    // Jeder Snapshot ist ein Delta gegen den Stand, den dieser Client hält (snapshot.ts). Passt
    // er nicht dazu, wirft apply(), und die Verbindung endet: Der Stand wäre kaputt.
    const changes = this.snapshots.apply(snapshot);
    for (const record of changes.objects) this.applyObject(record);
    this.interpolator.push(snapshot.tick, changes.removed, changes.updated, nowMs);
    this.vehicleTracks.push(snapshot.tick, changes.removed, changes.vehicles);
    const self = this.snapshots.self!;
    this.selfState = self;
    // Seit M5: Abgleich des eigenen Fahrzeugs. Self.Drive gilt nur für den Fahrer.
    const driving = self.seat.vehicle !== 0 && self.seat.seat === 0;
    this.drive.reconcile(
      snapshot.tick,
      driving ? self.seat.vehicle : 0,
      driving ? self.drive.state : null,
      this.driveContext(nowMs),
      nowMs,
    );
    const isAlive = self.status === PlayerStatus.Alive;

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

    const hideChanged = wasFrozen !== this.frozen();
    const scaleChanged = wasScale !== (this.stepMods()?.speedScale ?? FULL_SPEED_SCALE);
    if (!(expected && statesMatch(expected, self.state))) {
      // Nimmt der Server die Figur aus der Welt oder stellt er sie wieder hinein (Versteck,
      // Zelle, Tod), versetzt er sie: Das ist kein Fehler der Vorhersage.
      this.rebase(snapshot.tick, self.state, expected !== null && !hideChanged);
    } else if ((wasAlive !== isAlive || hideChanged || scaleChanged) && this.pending.length > 0) {
      // Der Status hat gewechselt, die Figur ist jetzt aus der Welt genommen (oder wieder da),
      // oder die Last hat sich geändert: Die offenen Ticks wurden mit der falschen Annahme
      // vorhergesagt (mit Tasten statt ohne, mit Bewegung statt ohne, mit anderem Tempo). Das ist
      // keine Korrektur der Bewegung, der bestätigte Tick stimmte ja.
      this.rebase(snapshot.tick, self.state, false);
    }
    this.steer(snapshot, nowMs);
  }

  /**
   * Türen schaltet der Client auch in seiner eigenen Simulation: So sagt er die Bewegung mit
   * demselben Türzustand vorher wie der Server.
   */
  private applyObject(record: ObjectRecord): void {
    if (record.kind !== ObjectKind.Door) return;
    const closed = record.state === ObjectState.Closed;
    // Eine Tür, die das Level dieses Clients nicht kennt, ändert nichts an der Vorhersage.
    if (this.world.occluderIds().includes(record.id)) this.world.setOccluder(record.id, closed);
  }

  /** Vorhersage war falsch oder nicht prüfbar: vom Server-Zustand aus neu vorhersagen. */
  private rebase(
    snapshotTick: number,
    serverState: CharacterState,
    countAsCorrection: boolean,
  ): void {
    const before = this.predicted;
    let state = serverState;

    // Ticks zwischen dem Snapshot und der ersten eigenen Eingabe (direkt nach dem Verbinden):
    // Der Server rechnet dort ohne Tasten. Die Vorhersage tut dasselbe.
    const first = this.pending[0];
    const lastTick = first ? first.tick - 1 : this.clientTick;
    const gap = Math.min(Math.max(0, lastTick - snapshotTick), MAX_PENDING_INPUTS);
    const idle: SimInput = { moveX: 0, moveZ: 0, yaw: this.lastRealInput.yaw, buttons: 0 };
    for (let i = 0; i < gap; i++) state = this.predict(state, idle);

    for (const entry of this.pending) {
      // Mit dem Status aus diesem Snapshot: Er gilt für die offenen Ticks als beste Annahme.
      state = this.predict(state, entry.input);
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

  /**
   * Seit M5: interpolierte fremde Fahrzeuge für den aktuellen Frame. Das eigene Fahrzeug fehlt,
   * solange es vorhergesagt wird (getOwnVehicleRenderState).
   */
  getRemoteVehicles(nowMs: number): RemoteVehicle[] {
    return this.vehicleTracks.sample(
      this.interpolator.estimateServerTick(nowMs),
      this.drive.vehicle,
    );
  }

  /** Seit M5: das eigene Fahrzeug als Fahrer (vorhergesagt und geglättet), sonst null. */
  getOwnVehicleRenderState(nowMs: number): VehicleRenderState | null {
    return this.drive.render(this.accumulatorMs / TICK_MS, nowMs);
  }

  /** Seit M5: Zähler der Fahrzeug-Vorhersage (Korrekturen, neu gerechnete Ticks, tile_miss). */
  get vehicleStats(): Readonly<VehiclePredictionStats> {
    return this.drive.stats;
  }

  /**
   * Was die Fahrzeug-Vorhersage aus dem letzten Snapshot weiß: Modell, Zustand, Reifen, Wetter
   * und die fremden Fahrzeuge an ihrer dargestellten Stelle.
   */
  private driveContext(nowMs: number): DriveContext {
    const self = this.selfState;
    const state = this.drive.state;
    const obstacles =
      state === null
        ? []
        : obstaclesNear(
            this.vehicleTracks.sample(
              this.interpolator.estimateServerTick(nowMs),
              this.drive.vehicle,
            ),
            state.x,
            state.z,
          );
    return {
      model: self?.seat.model ?? 0,
      health: self?.drive.health ?? 0,
      tires: self?.drive.tires ?? 0,
      env: this.envValue,
      obstacles,
      control: self === null || self.status === PlayerStatus.Alive,
      stopped: this.roundStopped(),
    };
  }
}
