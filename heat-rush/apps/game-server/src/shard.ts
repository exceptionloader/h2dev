import type { Side } from '@heatrush/content';
import {
  ActionError,
  EntityFlag,
  Faction,
  KickReason,
  LEAD_MAX,
  LEAD_MIN,
  LEAD_UNKNOWN,
  MAX_SNAPSHOT_ENTITIES,
  PROTOCOL_VERSION,
  PlayerStatus,
  ProtocolError,
  StateFlag,
  TICK_DT,
  TICK_RATE,
  VIEW_DELAY_UNITS_PER_TICK,
  decodeClientMessage,
  encodeServerMessage,
  packEntityPitch,
  packLook,
  peekHelloVersion,
  type ActionMessage,
  type CharacterState,
  type HelloMessage,
  type InputDevice,
  type InputMessage,
  type PlayerEntity,
  type SelfState,
} from '@heatrush/protocol';
import { TicketReplayGuard, verifyTicket } from '@heatrush/session';
import {
  CONTROLLER,
  MAX_INPUT_REPEATS,
  MOVE,
  substituteInput,
  type SimInput,
  type SimWorld,
} from '@heatrush/sim';
import { DEFAULT_LIMITS, type Limits } from './limits';
import { TokenBucket } from './rate-limit';
import { NullTelemetry, type TelemetrySink, type ViolationKind } from './telemetry';

/** Was der Shard von einer Netzwerkverbindung braucht. Die Transportschicht implementiert das. */
export interface Connection {
  send(bytes: Uint8Array): void;
  close(): void;
  /** Bytes, die noch im Sendepuffer warten. */
  bufferedAmount(): number;
}

/**
 * Entscheidet, welche Spielfiguren ein Client übertragen bekommt.
 * In M1 sind alle sichtbar. Ab M3 ersetzt Fog-of-War diese Regel (Sichtlinien, Verstecke).
 */
export interface InterestPolicy {
  isRelevant(viewer: PlayerView, target: PlayerView): boolean;
}

export const ALL_VISIBLE: InterestPolicy = { isRelevant: () => true };

/** Lesbare Sicht auf einen Spieler (für Tests, Interest-Regeln und spätere Systeme). */
export interface PlayerView {
  readonly id: number;
  readonly uid: string;
  readonly name: string;
  /** Geprüfte Discord-Activity-Instanz (Grundlage für Partys ab M6), sonst null. */
  readonly instanceId: string | null;
  /** Seite des Spielers. Stammt nur aus dem Ticket, nie aus einer Nachricht des Clients. */
  readonly faction: Faction;
  /**
   * Eingabegerät, das der Client beim Anmelden genannt hat. Ungeprüfte Angabe: Sie dient nur
   * der Auswertung (Anti-Cheat) und gibt keine Rechte.
   */
  readonly device: InputDevice;
  readonly state: Readonly<CharacterState>;
  readonly yaw: number;
  readonly pitch: number;
  /**
   * Tasten (Bitmaske aus Button), die im zuletzt simulierten Tick galten. Fehlt die Eingabe,
   * gelten sie wie die Bewegung noch wenige Ticks weiter und danach als losgelassen.
   */
  readonly buttons: number;
  /** Gewählter Waffen-Slot aus der letzten simulierten Eingabe. */
  readonly slot: number;
  /** Ziel-Entität für "interagieren" aus der letzten simulierten Eingabe (0 = keine). */
  readonly target: number;
  /**
   * Vom Client gemeldete Darstellungsverzögerung in 1/16 Tick. Nur eine Behauptung: Wer sie
   * benutzt (Lag Compensation), muss sie gegen den eigenen Wert des Servers prüfen.
   */
  readonly viewDelay: number;
  /** Letzter Tick, in dem eine echte Eingabe des Clients simuliert wurde. */
  readonly lastAppliedTick: number;
  readonly rttMs: number;
  /** Eingaben, die zu spät kamen (ihr Tick war schon simuliert) und verfielen. */
  readonly lateInputs: number;
  /** Eingaben, die zu weit in der Zukunft lagen und verfielen. */
  readonly earlyInputs: number;
  /** Aktionen, die der Server mit einem Fehlercode beantwortet hat. */
  readonly rejectedActions: number;
}

const RTT_RING = 64;
/** Darstellungsverzögerung, solange der Client noch nichts gemeldet hat: 3 Ticks. */
const DEFAULT_VIEW_DELAY = 3 * VIEW_DELAY_UNITS_PER_TICK;

class Player implements PlayerView {
  state: CharacterState;
  yaw: number;
  pitch = 0;
  buttons = 0;
  slot = 0;
  target = 0;
  viewDelay = DEFAULT_VIEW_DELAY;

  /**
   * Eingaben für kommende Ticks, nach Tick-Nummer. Höchstens maxFutureTicks Einträge, im
   * Rückstand des Servers zusätzlich maxBacklogTicks.
   */
  readonly inputs = new Map<number, InputMessage>();
  /** Höchste Tick-Nummer, die der Client bisher geschickt hat (0 = noch keine). */
  lastReceivedTick = 0;
  lastAppliedTick = 0;
  lateInputs = 0;
  earlyInputs = 0;
  rejectedActions = 0;
  /** Letzte echte Eingabe. Wird wiederholt, wenn für einen Tick keine vorliegt. */
  lastInput: SimInput;
  /** Ticks in Folge ohne Eingabe. */
  missedTicks = 0;
  /** Server-Tick, in dem zuletzt irgendein Eingabe-Frame ankam (für die Zeitüberschreitung). */
  lastInputTick: number;
  /**
   * Bis zu diesem Tick zählen zu frühe Eingaben nicht als Verstoß: Der Client hat sich gerade
   * erst angemeldet, oder der Server hat ihm selbst einen Rückstand gemeldet (siehe
   * Limits.earlyGraceTicks).
   */
  earlyGraceUntilTick = 0;

  lastSentSnapshotTick: number;
  lastAckedTick: number;
  lastAckProgressTick: number;
  rttMs = 0;
  private readonly sentTicks = new Uint32Array(RTT_RING);
  private readonly sentTimes = new Float64Array(RTT_RING);

  /** IDs der Spieler, deren Stammdaten (Name) dieser Client bereits kennt. */
  readonly known = new Set<number>();

  constructor(
    readonly id: number,
    readonly uid: string,
    readonly name: string,
    readonly instanceId: string | null,
    readonly faction: Faction,
    readonly device: InputDevice,
    /** Seite in der Schreibweise der Level-Daten, dazu der wievielte Spawn dieser Seite. */
    readonly side: Side,
    readonly spawnIndex: number,
    state: CharacterState,
    yaw: number,
    tick: number,
  ) {
    this.state = state;
    this.yaw = yaw;
    this.lastInput = { moveX: 0, moveZ: 0, yaw, buttons: 0 };
    this.lastInputTick = tick;
    this.lastSentSnapshotTick = tick;
    this.lastAckedTick = tick;
    this.lastAckProgressTick = tick;
  }

  recordSnapshotSent(tick: number, nowMs: number): void {
    this.lastSentSnapshotTick = tick;
    const slot = tick % RTT_RING;
    this.sentTicks[slot] = tick;
    this.sentTimes[slot] = nowMs;
  }

  recordAck(ackTick: number, serverTick: number, nowMs: number): void {
    this.lastAckedTick = ackTick;
    this.lastAckProgressTick = serverTick;
    const slot = ackTick % RTT_RING;
    if (this.sentTicks[slot] === ackTick) {
      const sample = Math.max(0, nowMs - this.sentTimes[slot]!);
      this.rttMs = this.rttMs === 0 ? sample : this.rttMs * 0.9 + sample * 0.1;
    }
  }
}

type SessionPhase = 'pending' | 'active' | 'closed';

class Session {
  phase: SessionPhase = 'pending';
  player: Player | null = null;
  violationScore = 0;
  readonly inputBucket: TokenBucket;

  constructor(
    readonly conn: Connection,
    readonly connectedTick: number,
    limits: Limits,
  ) {
    this.inputBucket = new TokenBucket(limits.inputBucketCapacity, limits.inputBucketRefillPerTick);
  }
}

export interface ShardOptions {
  world: SimWorld;
  sessionSecret: string;
  maxPlayers: number;
  telemetry?: TelemetrySink;
  /** Uhr in Millisekunden. Wird nur für Ticket-Ablauf und Latenzmessung benutzt. */
  now?: () => number;
  limits?: Partial<Limits>;
  interest?: InterestPolicy;
  /**
   * Wie viele Ticks nach der Uhr fällig, aber noch nicht simuliert sind. Die Tick-Schleife
   * liefert das (siehe server.ts). Ohne Angabe gilt 0: tick() wird dann von außen im Takt
   * aufgerufen (Tests).
   */
  ticksBehind?: () => number;
  /**
   * Nur Tickets aus der Discord-Anmeldung annehmen (Produktion): Die Konto-ID muss eine
   * Discord-ID sein und das Ticket eine geprüfte Activity-Instanz nennen. Tickets der
   * Entwickler-Anmeldung ("dev:...") und Tickets ohne Instanz werden abgelehnt. Standard: false.
   */
  requireDiscordTickets?: boolean;
}

/** Form einer Discord-Konto-ID (Snowflake): nur Ziffern. */
const DISCORD_USER_ID = /^\d{5,25}$/;

/**
 * Ein Shard: die autoritative Spielwelt für bis zu maxPlayers Spieler.
 *
 * Grundregeln (Anti-Cheat):
 * - Clients senden nur Eingaben. Positionen, Geschwindigkeiten und alle anderen Zustände
 *   berechnet ausschließlich dieser Server.
 * - Pro Tick wird pro Spieler genau ein Schritt simuliert, mit der Eingabe für genau diesen Tick.
 * - Jede Nachricht wird strikt validiert. Formatfehler führen sofort zur Trennung.
 *
 * Der Shard kennt keine Sockets und keine Timer. tick() wird von außen aufgerufen. Dadurch
 * ist das Verhalten in Tests vollständig reproduzierbar.
 */
export class Shard {
  private readonly world: SimWorld;
  private readonly secret: string;
  private readonly maxPlayers: number;
  private readonly telemetry: TelemetrySink;
  private readonly now: () => number;
  private readonly limits: Limits;
  private readonly interest: InterestPolicy;
  private readonly ticksBehind: () => number;
  private readonly requireDiscordTickets: boolean;

  /** Verbindungen in der Reihenfolge ihres Eintreffens (eine Map behält sie bei). */
  private readonly sessions = new Map<Connection, Session>();
  private readonly players = new Map<number, Player>();
  private readonly playersByUid = new Map<string, Session>();
  private readonly replayGuard = new TicketReplayGuard();
  private pendingCount = 0;
  private nextPlayerId = 1;
  /** Pro Seite ein eigener Zähler: Crew und Polizei verteilen sich getrennt auf ihre Spawns. */
  private readonly nextSpawn: Record<Side, number> = { crew: 0, police: 0 };
  private tickCount = 0;
  /** Bis zu diesem Tick zählen zu frühe Eingaben bei niemandem: Der Server war im Rückstand. */
  private serverLateGraceUntilTick = 0;

  constructor(options: ShardOptions) {
    this.world = options.world;
    this.secret = options.sessionSecret;
    this.maxPlayers = options.maxPlayers;
    this.telemetry = options.telemetry ?? new NullTelemetry();
    this.now = options.now ?? Date.now;
    this.limits = {
      ...DEFAULT_LIMITS,
      ...options.limits,
      violationWeights: { ...DEFAULT_LIMITS.violationWeights, ...options.limits?.violationWeights },
    };
    this.interest = options.interest ?? ALL_VISIBLE;
    this.ticksBehind = options.ticksBehind ?? (() => 0);
    this.requireDiscordTickets = options.requireDiscordTickets ?? false;
    if (this.maxPlayers > MAX_SNAPSHOT_ENTITIES + 1) {
      throw new Error(`maxPlayers darf höchstens ${MAX_SNAPSHOT_ENTITIES + 1} sein`);
    }
  }

  get currentTick(): number {
    return this.tickCount;
  }

  get playerCount(): number {
    return this.players.size;
  }

  get pendingConnections(): number {
    return this.pendingCount;
  }

  getPlayers(): PlayerView[] {
    return [...this.players.values()];
  }

  getPlayerByUid(uid: string): PlayerView | undefined {
    return this.playersByUid.get(uid)?.player ?? undefined;
  }

  // -------------------------------------------------------------------------
  // Ereignisse aus der Transportschicht
  // -------------------------------------------------------------------------

  /**
   * Liefert false, wenn die Verbindung sofort abgelehnt wurde. Die Transportschicht muss auch
   * dann noch Fehler dieser Verbindung abfangen: Sie ist offen, bis sie wirklich geschlossen ist.
   */
  onConnect(conn: Connection): boolean {
    // Sind alle Warteplätze belegt, fliegt die Verbindung raus, die am längsten stumm geblieben
    // ist, nicht die neue. Sonst könnte jemand ohne Ticket mit ein paar offenen Verbindungen die
    // Anmeldung für alle sperren. Ein echter Client sendet sein Hello sofort.
    if (this.pendingCount >= this.limits.maxPendingConnections) this.evictOldestPending();
    if (this.pendingCount >= this.limits.maxPendingConnections) {
      conn.close();
      return false;
    }
    this.sessions.set(conn, new Session(conn, this.tickCount, this.limits));
    this.pendingCount++;
    return true;
  }

  private evictOldestPending(): void {
    for (const session of this.sessions.values()) {
      if (session.phase !== 'pending') continue;
      this.kick(session, KickReason.Timeout, 'pending_evicted');
      return;
    }
  }

  onMessage(conn: Connection, data: Uint8Array, isBinary: boolean): void {
    const session = this.sessions.get(conn);
    if (!session || session.phase === 'closed') return;

    if (!isBinary) {
      this.reportViolation(session, 'text_frame', 0);
      this.kick(session, KickReason.ProtocolError, 'text_frame');
      return;
    }

    // Zeitbudget vor dem Dekodieren prüfen: mehr Nachrichten, als Zeit vergangen ist
    // (Speedhack, Flooding), werden verworfen und gezählt.
    if (session.phase === 'active' && !session.inputBucket.tryTake()) {
      this.addViolation(session, 'rate_limit', this.limits.violationWeights.rateLimit);
      return;
    }

    let message;
    try {
      message = decodeClientMessage(data);
    } catch (error) {
      if (!(error instanceof ProtocolError)) throw error;
      // Ein veralteter Client schickt ein Hello, das dieser Server nicht mehr lesen kann. Er soll
      // "falsche Version" hören und nicht "Protokollfehler", damit er zum Neuladen auffordert.
      const helloVersion = session.phase === 'pending' ? peekHelloVersion(data) : null;
      if (helloVersion !== null && helloVersion !== PROTOCOL_VERSION) {
        this.kick(session, KickReason.BadVersion, `version ${helloVersion}`);
        return;
      }
      this.reportViolation(session, 'malformed', 0, error.message);
      this.kick(session, KickReason.ProtocolError, 'malformed');
      return;
    }

    switch (message.type) {
      case 'hello':
        this.handleHello(session, message);
        break;
      case 'input':
        this.handleInput(session, message);
        break;
      case 'action':
        this.handleAction(session, message);
        break;
    }
  }

  onDisconnect(conn: Connection): void {
    const session = this.sessions.get(conn);
    if (!session || session.phase === 'closed') return;
    this.closeSession(session, 'disconnect');
  }

  // -------------------------------------------------------------------------
  // Anmeldung
  // -------------------------------------------------------------------------

  private handleHello(session: Session, message: HelloMessage): void {
    if (session.phase !== 'pending') {
      this.reportViolation(session, 'duplicate_hello', 0);
      this.kick(session, KickReason.ProtocolError, 'duplicate_hello');
      return;
    }
    if (message.protocolVersion !== PROTOCOL_VERSION) {
      this.kick(session, KickReason.BadVersion, `version ${message.protocolVersion}`);
      return;
    }

    const now = this.now();
    const result = verifyTicket(message.ticket, this.secret, now);
    if (!result.ok) {
      this.telemetry.emit({ type: 'auth_failed', tick: this.tickCount, error: result.error });
      this.kick(session, KickReason.AuthFailed, result.error);
      return;
    }
    if (
      this.requireDiscordTickets &&
      (!DISCORD_USER_ID.test(result.claims.uid) || result.claims.iid === undefined)
    ) {
      // Gültig signiert, aber nicht aus der Discord-Anmeldung mit Instanzprüfung: ein Ticket der
      // Entwickler-Anmeldung oder eines API-Servers mit abgeschalteter Prüfung. Beides darf in
      // Produktion nie ins Spiel, auch wenn der API-Server falsch konfiguriert ist.
      this.telemetry.emit({
        type: 'auth_failed',
        tick: this.tickCount,
        error: 'not_discord_ticket',
      });
      this.kick(session, KickReason.AuthFailed, 'not_discord_ticket');
      return;
    }
    if (!this.replayGuard.redeem(result.claims, now)) {
      this.telemetry.emit({ type: 'auth_failed', tick: this.tickCount, error: 'ticket_reused' });
      this.kick(session, KickReason.AuthFailed, 'ticket_reused');
      return;
    }
    const { uid, name } = result.claims;
    const instanceId = result.claims.iid ?? null;
    // Die Seite steht nur im signierten Ticket. Der Client kann sie hier nicht wählen.
    const side: Side = result.claims.side;
    const faction = side === 'police' ? Faction.Police : Faction.Crew;

    // Ein Konto, eine Spielfigur: Eine neue Anmeldung ersetzt die alte Verbindung.
    const existing = this.playersByUid.get(uid);
    if (existing) this.kick(existing, KickReason.Replaced, 'replaced');

    if (this.players.size >= this.maxPlayers) {
      this.kick(session, KickReason.ServerFull, 'full');
      return;
    }

    const id = this.allocatePlayerId();
    // Jede Seite hat eigene Spawns. Niemand steigt am Sammelpunkt der Gegenseite ein.
    const spawnIndex = this.nextSpawn[side]++;
    const player = new Player(
      id,
      uid,
      name,
      instanceId,
      faction,
      message.device,
      side,
      spawnIndex,
      this.world.spawnStateFor(side, spawnIndex),
      this.world.spawnYawFor(side, spawnIndex),
      this.tickCount,
    );
    // Die Tick-Uhr des Clients ist am Anfang nur geschätzt (aus einer einzigen Laufzeitmessung
    // beim Verbindungsaufbau). Kam sein Hello verzögert an, liegt er zu weit vorn, bis die erste
    // Rückmeldung ihn korrigiert. Das ist kein Speedhack.
    player.earlyGraceUntilTick = this.tickCount + this.limits.earlyGraceTicks;
    session.player = player;
    session.phase = 'active';
    this.pendingCount--;
    this.players.set(id, player);
    this.playersByUid.set(uid, session);

    session.conn.send(
      encodeServerMessage({
        type: 'welcome',
        protocolVersion: PROTOCOL_VERSION,
        playerId: id,
        tickRate: TICK_RATE,
        serverTick: this.tickCount,
        levelId: this.world.level.id,
        yaw: player.yaw,
        faction: player.faction,
        // Reconnect kommt mit dem Umbau in Welt und Systeme. Bis dahin ist jede Figur neu.
        resumed: false,
        state: player.state,
      }),
    );
    this.telemetry.emit({ type: 'join', tick: this.tickCount, uid, playerId: id });
  }

  private allocatePlayerId(): number {
    for (let attempts = 0; attempts < 0xffff; attempts++) {
      const id = this.nextPlayerId;
      this.nextPlayerId = this.nextPlayerId >= 0xffff ? 1 : this.nextPlayerId + 1;
      if (!this.players.has(id)) return id;
    }
    throw new Error('Keine freie Spieler-ID');
  }

  // -------------------------------------------------------------------------
  // Eingaben
  // -------------------------------------------------------------------------

  private handleInput(session: Session, message: InputMessage): void {
    const player = session.player;
    if (session.phase !== 'active' || !player) {
      this.reportViolation(session, 'input_before_hello', 0);
      this.kick(session, KickReason.ProtocolError, 'input_before_hello');
      return;
    }

    // Bestätigung des letzten Snapshots. Ein Client kann keinen Tick bestätigen, den der
    // Server ihm noch gar nicht geschickt hat.
    if (message.ackTick > player.lastSentSnapshotTick) {
      this.addViolation(session, 'ack_invalid', this.limits.violationWeights.ackInvalid);
      if (session.phase !== 'active') return;
    } else if (message.ackTick > player.lastAckedTick) {
      player.recordAck(message.ackTick, this.tickCount, this.now());
    }

    // Tick-Nummern müssen streng aufsteigen (Schutz vor Wiederholungen).
    if (message.tick <= player.lastReceivedTick) {
      this.addViolation(session, 'seq_replay', this.limits.violationWeights.seqReplay);
      return;
    }
    player.lastReceivedTick = message.tick;
    player.lastInputTick = this.tickCount;

    if (message.tick <= this.tickCount) {
      // Zu spät: Dieser Tick ist schon simuliert. Das passiert auch ehrlichen Clients nach einem
      // Netzwerkhänger und ist kein Verstoß. Es bringt aber auch nichts: Vergangene Ticks
      // werden nie nachgeholt.
      player.lateInputs++;
      return;
    }
    // Erst mit dem Tick-Zähler vergleichen. Die Uhr wird nur gelesen, wenn es darauf ankommt.
    if (
      message.tick > this.tickCount + this.limits.maxFutureTicks &&
      message.tick > this.tickCount + this.backlog() + this.limits.maxFutureTicks
    ) {
      // Zu weit voraus: Der Client läuft schneller als die Server-Uhr (Speedhack) oder seine
      // Uhr ist verstellt. Die Eingabe verfällt in jedem Fall.
      player.earlyInputs++;
      // Als Verstoß zählt sie nur, wenn der Client keinen Anlass hatte, seine Uhr vorzustellen.
      if (
        this.tickCount >= player.earlyGraceUntilTick &&
        this.tickCount >= this.serverLateGraceUntilTick
      ) {
        this.addViolation(session, 'input_early', this.limits.violationWeights.inputEarly);
      }
      return;
    }
    player.inputs.set(message.tick, message);
  }

  /**
   * Zahl der Ticks, die nach der Uhr fällig, aber noch nicht simuliert sind, begrenzt auf
   * maxBacklogTicks. Steht der Prozess kurz (Garbage Collection, überlasteter Host), werden die
   * wartenden Eingaben gelesen, bevor der Tick-Zähler aufgeholt hat. Gemessen am stehen
   * gebliebenen Zähler sähen pünktliche Eingaben dann wie ein Speedhack aus.
   *
   * War der Server im Rückstand, beginnt außerdem eine Schonfrist für alle: Nach dem Aufholen
   * sind die Tick-Uhren der Clients kurz durcheinander, und das ist nicht ihre Schuld.
   */
  private backlog(): number {
    const reported = this.ticksBehind();
    // Der Vergleich schließt NaN und negative Werte aus.
    const behind = reported > 0 ? Math.min(this.limits.maxBacklogTicks, Math.floor(reported)) : 0;
    if (behind >= this.limits.serverLateTicks) {
      this.serverLateGraceUntilTick = Math.max(
        this.serverLateGraceUntilTick,
        this.tickCount + behind + this.limits.earlyGraceTicks,
      );
    }
    return behind;
  }

  // -------------------------------------------------------------------------
  // Aktionen
  // -------------------------------------------------------------------------

  /**
   * Eine Aktion ist ein Wunsch, kein Befehl. Der Decoder hat nur die Form geprüft (unbekannte
   * Arten sind dort schon ein Protokollfehler). Ob die Aktion gerade erlaubt ist, entscheidet
   * das zuständige System. Solange es noch keins gibt, lautet jede Antwort "unsupported".
   */
  private handleAction(session: Session, message: ActionMessage): void {
    const player = session.player;
    if (session.phase !== 'active' || !player) {
      this.reportViolation(session, 'action_before_hello', 0);
      this.kick(session, KickReason.ProtocolError, 'action_before_hello');
      return;
    }
    player.rejectedActions++;
    session.conn.send(
      encodeServerMessage({
        type: 'actionResult',
        requestId: message.requestId,
        code: ActionError.Unsupported,
      }),
    );
  }

  // -------------------------------------------------------------------------
  // Simulation
  // -------------------------------------------------------------------------

  /** Simuliert genau einen Server-Tick. */
  tick(): void {
    // Den eigenen Rückstand auch hier festhalten: Nach einem Stillstand läuft manchmal erst
    // dieser Tick, und die wartenden Eingaben werden danach gelesen.
    this.backlog();
    this.tickCount++;
    const tick = this.tickCount;

    for (const session of [...this.sessions.values()]) {
      if (session.phase === 'closed') continue;
      session.inputBucket.refill();
      if (session.violationScore > 0) {
        session.violationScore = Math.max(
          0,
          session.violationScore - this.limits.violationDecayPerTick,
        );
      }
      if (session.phase === 'pending') {
        if (tick - session.connectedTick > this.limits.helloTimeoutTicks) {
          this.kick(session, KickReason.Timeout, 'hello_timeout');
        }
        continue;
      }
      const player = session.player;
      if (!player) continue;

      if (tick - player.lastInputTick > this.limits.inputTimeoutTicks) {
        this.kick(session, KickReason.Timeout, 'input_timeout');
        continue;
      }
      if (
        player.lastSentSnapshotTick > player.lastAckedTick &&
        tick - player.lastAckProgressTick > this.limits.ackKickTicks
      ) {
        this.kick(session, KickReason.Timeout, 'ack_timeout');
        continue;
      }
      this.simulatePlayer(player);
    }

    // Ein Snapshot pro Tick (SNAPSHOT_RATE = TICK_RATE). Ob ein Client ihn bekommt, entscheiden
    // die Pause ohne Bestätigungen und der Sendepuffer in sendSnapshot.
    const nowMs = this.now();
    for (const session of this.sessions.values()) {
      if (session.phase === 'active' && session.player) {
        this.sendSnapshot(session, session.player, nowMs);
      }
    }
  }

  private simulatePlayer(player: Player): void {
    const tick = this.tickCount;
    const message = player.inputs.get(tick);
    if (message) {
      player.inputs.delete(tick);
      player.lastInput = {
        moveX: message.moveX,
        moveZ: message.moveZ,
        yaw: message.yaw,
        buttons: message.buttons,
      };
      player.missedTicks = 0;
      player.lastAppliedTick = tick;
      player.yaw = message.yaw;
      player.pitch = message.pitch;
      player.buttons = message.buttons;
      player.slot = message.slot;
      player.target = message.target;
      player.viewDelay = message.viewDelay;
      this.applyStep(player, player.lastInput);
      return;
    }
    // Keine Eingabe für diesen Tick: erst die letzte wiederholen, dann ohne Tasten weiterrechnen.
    // Die Figur wird nie eingefroren. Wer Pakete zurückhält, fällt trotzdem und bleibt angreifbar.
    player.missedTicks++;
    const substitute = substituteInput(player.lastInput, player.missedTicks);
    // Für die Tasten gilt dieselbe Regel wie für die Bewegung: Niemand feuert oder interagiert
    // weiter, nur weil seine Verbindung hängt.
    player.buttons = substitute.buttons;
    if (player.missedTicks > MAX_INPUT_REPEATS) player.target = 0;
    this.applyStep(player, substitute);
  }

  private applyStep(player: Player, input: SimInput): void {
    const before = player.state;
    let after = this.world.step(before, input);

    // Prüfung als Stolperdraht: Die Simulation darf physikalische Grenzen nie verletzen.
    // Passiert es doch, liegt ein Server-Fehler vor. Die Figur bleibt dann stehen.
    const dx = after.x - before.x;
    const dy = after.y - before.y;
    const dz = after.z - before.z;
    const fallSpeed = Math.max(Math.abs(before.vy), Math.abs(after.vy)) + MOVE.gravity * TICK_DT;
    // Die Kollisionslogik darf eine Figur zusätzlich um höchstens den Sicherheitsabstand von
    // einer Fläche wegschieben.
    const slack = CONTROLLER.skin + 1e-3;
    const maxHorizontal = Math.sqrt(MOVE.sprintSpeed ** 2 + fallSpeed ** 2) * TICK_DT + slack;
    const maxVertical = MOVE.terminalSpeed * TICK_DT + CONTROLLER.stepHeight + slack;
    if (Math.hypot(dx, dz) > maxHorizontal || Math.abs(dy) > maxVertical) {
      this.telemetry.emit({
        type: 'audit_fail',
        tick: this.tickCount,
        uid: player.uid,
        detail: `dx=${dx.toFixed(3)} dy=${dy.toFixed(3)} dz=${dz.toFixed(3)}`,
      });
      after = { ...before, vx: 0, vy: 0, vz: 0 };
    }

    if (after.y < this.world.level.killY) {
      after = this.world.spawnStateFor(player.side, player.spawnIndex);
    }
    player.state = after;
  }

  // -------------------------------------------------------------------------
  // Snapshots
  // -------------------------------------------------------------------------

  private sendSnapshot(session: Session, viewer: Player, nowMs: number): void {
    const tick = this.tickCount;
    // Ohne Bestätigungen gibt es keine neuen Snapshots (siehe ackKickTicks für die Trennung).
    // Pausiert wird, wenn etwas unbestätigt ist UND die Bestätigungen stehen geblieben sind.
    // Der bloße Abstand zum bestätigten Tick taugt dafür nicht: Bei hoher, gleichmäßiger Latenz
    // ist er immer groß, und jede Bestätigung gäbe dann nur einen einzigen Snapshot frei. Erst
    // ein sehr großer Abstand pausiert auch bei fortschreitenden Bestätigungen: Die Leitung
    // fließt dann langsamer ab, als der Server sendet, und der Stau wüchse ohne Ende.
    const unackedTicks = viewer.lastSentSnapshotTick - viewer.lastAckedTick;
    if (
      unackedTicks > 0 &&
      (tick - viewer.lastAckProgressTick > this.limits.ackPauseTicks ||
        unackedTicks > this.limits.ackMaxLagTicks)
    ) {
      return;
    }
    if (session.conn.bufferedAmount() > this.limits.maxSendBufferBytes) return;

    const lead =
      viewer.lastReceivedTick === 0
        ? LEAD_UNKNOWN
        : Math.max(LEAD_MIN, Math.min(LEAD_MAX, viewer.lastReceivedTick - tick));
    // Der Client erfährt jetzt, dass seine Eingaben zu spät kommen, und stellt seine Uhr vor.
    // Sind dabei noch ältere Eingaben unterwegs, landet er kurz zu weit vorn (Schonfrist).
    if (lead !== LEAD_UNKNOWN && lead <= 0) {
      viewer.earlyGraceUntilTick = tick + this.limits.earlyGraceTicks;
    }

    const entities: PlayerEntity[] = [];
    let relevantIds: Set<number> | null = null;
    for (const other of this.players.values()) {
      if (other === viewer) continue;
      if (!this.interest.isRelevant(viewer, other)) continue;
      if (entities.length >= MAX_SNAPSHOT_ENTITIES) break;
      if (!viewer.known.has(other.id)) {
        viewer.known.add(other.id);
        // Nur ID und Name. Die Seite geht nie als Datenfeld an andere: Wer Polizist ist, sieht
        // man an der Uniform (PlayerEntity.look), mehr erfährt ein Client nicht.
        session.conn.send(
          encodeServerMessage({ type: 'playerInfo', id: other.id, name: other.name }),
        );
      }
      entities.push(this.entityOf(other));
    }
    // Wer nicht mehr übertragen wird, gilt beim Client wieder als unbekannt.
    if (viewer.known.size > entities.length) {
      relevantIds = new Set(entities.map((entity) => entity.id));
      for (const id of viewer.known) {
        if (!relevantIds.has(id)) viewer.known.delete(id);
      }
    }

    session.conn.send(
      encodeServerMessage({
        type: 'snapshot',
        tick,
        lead,
        self: this.selfOf(viewer),
        entities,
      }),
    );
    viewer.recordSnapshotSent(tick, nowMs);
  }

  /**
   * Eigener Zustand für den Snapshot. Leben, Status, Heat und Munition gehören den
   * Spielsystemen, die es noch nicht gibt. Bis dahin stehen hier feste Startwerte.
   */
  private selfOf(player: Player): SelfState {
    return {
      state: player.state,
      health: 100,
      status: PlayerStatus.Alive,
      statusTicks: 0,
      heat: 0,
      slot: player.slot,
      ammo: 0,
      reserve: 0,
      burst: 0,
      flags: 0,
    };
  }

  /** Was andere von dieser Figur sehen: nur, was man ihr ansieht. */
  private entityOf(player: Player): PlayerEntity {
    return {
      id: player.id,
      x: player.state.x,
      y: player.state.y,
      z: player.state.z,
      yaw: player.yaw,
      pitch: packEntityPitch(player.pitch),
      flags: (player.state.flags & StateFlag.Grounded) !== 0 ? EntityFlag.Grounded : 0,
      status: PlayerStatus.Alive,
      look: packLook(player.slot, player.faction),
    };
  }

  // -------------------------------------------------------------------------
  // Verstöße und Trennung
  // -------------------------------------------------------------------------

  private reportViolation(
    session: Session,
    kind: ViolationKind,
    weight: number,
    detail?: string,
  ): void {
    this.telemetry.emit({
      type: 'violation',
      tick: this.tickCount,
      uid: session.player?.uid ?? null,
      kind,
      weight,
      score: session.violationScore,
      ...(detail === undefined ? {} : { detail }),
    });
  }

  private addViolation(session: Session, kind: ViolationKind, weight: number): void {
    session.violationScore += weight;
    this.reportViolation(session, kind, weight);
    if (session.violationScore >= this.limits.violationKickScore) {
      this.kick(session, KickReason.Violation, kind);
    }
  }

  private kick(session: Session, reason: KickReason, detail: string): void {
    if (session.phase === 'closed') return;
    this.telemetry.emit({
      type: 'kick',
      tick: this.tickCount,
      uid: session.player?.uid ?? null,
      reason,
      detail,
    });
    try {
      session.conn.send(encodeServerMessage({ type: 'kick', reason }));
    } catch {
      // Verbindung ist bereits weg.
    }
    this.closeSession(session, detail);
    session.conn.close();
  }

  private closeSession(session: Session, reason: string): void {
    if (session.phase === 'closed') return;
    if (session.phase === 'pending') this.pendingCount--;
    session.phase = 'closed';
    this.sessions.delete(session.conn);
    const player = session.player;
    if (player) {
      this.players.delete(player.id);
      if (this.playersByUid.get(player.uid) === session) this.playersByUid.delete(player.uid);
      for (const other of this.players.values()) other.known.delete(player.id);
      this.telemetry.emit({
        type: 'leave',
        tick: this.tickCount,
        uid: player.uid,
        playerId: player.id,
        reason,
      });
    }
  }

  /** Trennt alle Verbindungen (z. B. beim Herunterfahren). */
  shutdown(): void {
    for (const session of [...this.sessions.values()]) {
      this.kick(session, KickReason.Shutdown, 'shutdown');
    }
  }
}
