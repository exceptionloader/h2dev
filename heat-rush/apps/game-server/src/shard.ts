import type { Side } from '@heatrush/content';
import {
  ACTION_OK,
  ActionError,
  Faction,
  KickReason,
  PROTOCOL_VERSION,
  ProtocolError,
  TICK_RATE,
  decodeClientMessage,
  encodeServerMessage,
  packEnv,
  peekHelloVersion,
  type ActionCode,
  type ActionKind,
  type ActionMessage,
  type Env,
  type HelloMessage,
  type InputDevice,
  type InputMessage,
} from '@heatrush/protocol';
import { TicketReplayGuard, verifyTicket } from '@heatrush/session';
import type { SimWorld } from '@heatrush/sim';
import { serverLevelFor } from './content/index';
import type { ServerLevelDef } from './content/types';
import { resolveLimits, type LimitOverrides, type Limits } from './limits';
import type { Connection } from './net/connection';
import type { CaptureSink } from './net/interest';
import { SnapshotWriter } from './net/snapshot';
import { TokenBucket } from './rate-limit';
import type { EnvSystem as EnvApi, InterestSystem as InterestApi } from './systems/api';
import { ArrestSystem } from './systems/arrest';
import { CombatSystem } from './systems/combat';
import { EnvSystem } from './systems/env';
import { HideSystem } from './systems/hide';
import { InteractSystem } from './systems/interact';
import { InterestSystem } from './systems/interest';
import { LifecycleSystem } from './systems/lifecycle';
import { MovementSystem } from './systems/movement';
import { ObjectsSystem } from './systems/objects';
import { SoundSystem } from './systems/sound';
import type { LeaveReason, System } from './systems/system';
import { WantedSystem } from './systems/wanted';
import {
  NullTelemetry,
  type StatName,
  type TelemetrySink,
  type ViolationKind,
  type VisStatsRow,
} from './telemetry';
import { createVisibility } from './visibility/backend';
import { loadPvs } from './visibility/pvs';
import {
  VIS_SLOTS,
  createVisFrame,
  type Pvs,
  type VisFrame,
  type VisibilityBackend,
} from './visibility/types';
import { Player } from './world/player';
import { CryptoRandom, type RandomSource } from './world/random';
import { fillVisFrame } from './world/visframe';
import { World } from './world/world';

type SessionPhase = 'pending' | 'active' | 'closed';

class Session {
  phase: SessionPhase = 'pending';
  player: Player | null = null;
  violationScore = 0;
  readonly inputBucket: TokenBucket;
  readonly actionBucket: TokenBucket;

  constructor(
    readonly conn: Connection,
    readonly connectedTick: number,
    limits: Limits,
  ) {
    this.inputBucket = new TokenBucket(limits.inputBucketCapacity, limits.inputBucketRefillPerTick);
    this.actionBucket = new TokenBucket(
      limits.actionBucketCapacity,
      limits.actionBucketRefillPerTick,
    );
  }
}

/**
 * Was beim Ende einer Verbindung mit der Figur passiert:
 * - hold: Sie bleibt für die Reconnect-Frist stehen (Abbruch, Zeitüberschreitung).
 * - replaced: Eine neue Verbindung desselben Kontos übernimmt sie sofort.
 * - remove: Sie verlässt die Welt sofort (Rauswurf wegen Verstoß, Herunterfahren).
 */
type FigureFate = 'hold' | 'replaced' | { remove: LeaveReason };

function fateOfKick(reason: KickReason): FigureFate {
  switch (reason) {
    case KickReason.Replaced:
      return 'replaced';
    case KickReason.Violation:
    case KickReason.ProtocolError:
      return { remove: 'kicked' };
    case KickReason.Shutdown:
      return { remove: 'shutdown' };
    default:
      return 'hold';
  }
}

export interface SystemOptions {
  /** Wetter und Tageszeit des Shards. Standard: klar und Tag. */
  env?: Env;
}

/**
 * Feste Reihenfolge der Systeme pro Tick (ARCHITECTURE.md 2.3). movement läuft immer zuerst.
 * Neue Spielsysteme werden hier eingetragen. interest steht am Ende und hat keinen eigenen
 * Tick: net ruft interest.update() vor den Snapshots.
 */
export function createSystems(options: SystemOptions = {}): System[] {
  return [
    new MovementSystem(),
    new LifecycleSystem(),
    new WantedSystem(),
    new CombatSystem(),
    new ArrestSystem(),
    new EnvSystem(options.env),
    new InteractSystem(),
    new HideSystem(),
    new ObjectsSystem(),
    new SoundSystem(),
    new InterestSystem(),
  ];
}

/** Verdichtete Zähler eines Shards seit dem letzten Abholen (siehe Shard.drainStats). */
export interface ShardStats {
  tick: number;
  players: number;
  counters: Partial<Record<StatName, number>>;
  vis: VisStatsRow;
}

export interface ShardOptions {
  /** Statische Geometrie und Bewegung des Levels. */
  sim: SimWorld;
  sessionSecret: string;
  maxPlayers: number;
  telemetry?: TelemetrySink;
  /** Uhr in Millisekunden. Wird nur für Ticket-Ablauf und Latenzmessung benutzt. */
  now?: () => number;
  limits?: LimitOverrides;
  /** Wetter und Tageszeit des Shards (M3: fest für die ganze Runde). Standard: klar und Tag. */
  env?: Env;
  /** Server-Daten des Levels (Container, Höhenlagen). Standard: die zum Level gehörenden. */
  content?: ServerLevelDef;
  /**
   * Tabelle "welche Zelle kann welche sehen". Standard: "alles möglich" (OpenPvs). Der
   * Produktionsserver lädt die gebackene Datei (server.ts).
   */
  pvs?: Pvs;
  /**
   * Sichtbarkeitsberechnung. Standard: die Berechnung im Haupt-Thread (deterministisch, für
   * Tests). Der Produktionsserver übergibt die Fassung mit Worker. Der Shard gibt sie in
   * shutdown() frei.
   */
  visibility?: VisibilityBackend;
  /**
   * Mitschnitt von Interest-Protokoll und gesendeten Bytes (pnpm fog:capture, Abnahmetests, ab
   * M7 Replays). Ohne Angabe wird nichts mitgeschnitten.
   */
  capture?: CaptureSink;
  /** Zufallsquelle der Welt. Standard: kryptografisch. Tests setzen SeededRandom. */
  random?: RandomSource;
  /** Weitere Systeme nach den festen aus createSystems() (nur für Tests). */
  extraSystems?: readonly System[];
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
 * So lange bleibt ein freigegebener Platz der Sichtbarkeitsberechnung gesperrt (1 Sekunde). Der
 * VisFrame nennt pro Platz keine Generation: Der Durchlauf erkennt einen neuen Spieler auf einem
 * alten Platz nur an einem Frame, in dem der Platz leer war. In einer Sekunde sieht er viele
 * Frames. Ohne Sperre könnte ein Ergebnis der alten Figur kurz für die neue gelten.
 */
export const VIS_SLOT_REUSE_TICKS = TICK_RATE;

/**
 * Ein Shard: Verbindungen, Anmeldung, Verstöße und die feste Reihenfolge der Systeme für bis zu
 * maxPlayers Figuren. Die Spielwelt selbst liegt in World, die Mechaniken in den Systemen.
 *
 * Grundregeln (Anti-Cheat):
 * - Clients senden nur Eingaben und Wünsche. Jede Wirkung entscheidet der Server.
 * - Pro Tick wird pro Spieler genau ein Schritt simuliert, mit der Eingabe für genau diesen Tick.
 * - Jede Nachricht wird strikt validiert. Formatfehler führen sofort zur Trennung.
 *
 * Der Shard kennt keine Sockets und keine Timer. tick() wird von außen aufgerufen. Dadurch
 * ist das Verhalten in Tests vollständig reproduzierbar.
 */
export class Shard {
  readonly world: World;
  private readonly secret: string;
  private readonly maxPlayers: number;
  private readonly telemetry: TelemetrySink;
  private readonly now: () => number;
  private readonly limits: Limits;
  private readonly ticksBehind: () => number;
  private readonly requireDiscordTickets: boolean;
  private readonly snapshots: SnapshotWriter;
  private readonly interest: InterestApi;
  private readonly env: EnvApi;
  private readonly visFrame: VisFrame = createVisFrame();
  /** Belegte Plätze der Sichtbarkeitsberechnung (Player.visSlot). */
  private readonly usedSlots = new Uint8Array(VIS_SLOTS);
  /** Frühester Tick, ab dem ein freigegebener Platz neu vergeben wird (VIS_SLOT_REUSE_TICKS). */
  private readonly slotReusableAt = new Float64Array(VIS_SLOTS);
  /** Aktionsart -> zuständiges System. */
  private readonly actionRoutes = new Map<ActionKind, System>();

  /** Verbindungen in der Reihenfolge ihres Eintreffens (eine Map behält sie bei). */
  private readonly sessions = new Map<Connection, Session>();
  /** Figuren nach Konto, auch solche ohne Verbindung (Reconnect-Frist). */
  private readonly playersByUid = new Map<string, Player>();
  /** Verbindung, die eine Figur gerade steuert. */
  private readonly sessionByPlayer = new Map<number, Session>();
  private readonly replayGuard = new TicketReplayGuard();
  private pendingCount = 0;
  private nextPlayerId = 1;
  /** Pro Seite ein eigener Zähler: Crew und Polizei verteilen sich getrennt auf ihre Spawns. */
  private readonly nextSpawn: Record<Side, number> = { crew: 0, police: 0 };
  /** Bis zu diesem Tick zählen zu frühe Eingaben bei niemandem: Der Server war im Rückstand. */
  private serverLateGraceUntilTick = 0;

  constructor(options: ShardOptions) {
    this.secret = options.sessionSecret;
    this.maxPlayers = options.maxPlayers;
    this.telemetry = options.telemetry ?? new NullTelemetry();
    this.now = options.now ?? Date.now;
    this.limits = resolveLimits(options.limits);
    this.ticksBehind = options.ticksBehind ?? (() => 0);
    this.requireDiscordTickets = options.requireDiscordTickets ?? false;
    // Jede Figur braucht einen Platz in der Sichtbarkeitsberechnung.
    if (this.maxPlayers > VIS_SLOTS) {
      throw new Error(`maxPlayers darf höchstens ${VIS_SLOTS} sein`);
    }
    const level = options.sim.level;
    const content = options.content ?? serverLevelFor(level.id, level.killY);
    const pvs = options.pvs ?? loadPvs({ level, content, file: null });
    this.world = new World({
      sim: options.sim,
      random: options.random ?? new CryptoRandom(),
      telemetry: this.telemetry,
      limits: this.limits,
      now: this.now,
      content,
      pvs,
      visibility:
        options.visibility ??
        createVisibility({ mode: 'inline', sim: options.sim, pvs, limits: this.limits }),
      ...(options.capture ? { capture: options.capture } : {}),
      onViolation: (player, kind, weight, detail) => {
        const session = this.sessionByPlayer.get(player.id);
        if (session) this.addViolation(session, kind, weight, detail);
      },
    });
    const systems = [
      ...createSystems(options.env === undefined ? {} : { env: options.env }),
      ...(options.extraSystems ?? []),
    ];
    for (const system of systems) {
      for (const kind of system.actions ?? []) {
        if (this.actionRoutes.has(kind)) {
          throw new Error(`Aktion ${kind} gehört schon einem anderen System`);
        }
        this.actionRoutes.set(kind, system);
      }
    }
    this.world.installSystems(systems);
    this.interest = this.world.system<InterestApi>('interest');
    this.env = this.world.system<EnvApi>('env');
    this.snapshots = new SnapshotWriter(this.world);
  }

  get currentTick(): number {
    return this.world.tick;
  }

  /** Figuren in der Welt, auch solche, deren Verbindung gerade weg ist. */
  get playerCount(): number {
    return this.world.players.size;
  }

  /** Figuren, die gerade eine Verbindung steuert. */
  get connectedCount(): number {
    return this.sessionByPlayer.size;
  }

  get pendingConnections(): number {
    return this.pendingCount;
  }

  getPlayers(): Player[] {
    return [...this.world.players.values()];
  }

  getPlayerByUid(uid: string): Player | undefined {
    return this.playersByUid.get(uid);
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
    this.sessions.set(conn, new Session(conn, this.world.tick, this.limits));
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

  /** Die Verbindung ist weg. Die Figur bleibt für die Reconnect-Frist stehen. */
  onDisconnect(conn: Connection): void {
    const session = this.sessions.get(conn);
    if (!session || session.phase === 'closed') return;
    this.closeSession(session, 'disconnect', 'hold');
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

    const tick = this.world.tick;
    const now = this.now();
    const result = verifyTicket(message.ticket, this.secret, now);
    if (!result.ok) {
      this.telemetry.emit({ type: 'auth_failed', tick, error: result.error });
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
      this.telemetry.emit({ type: 'auth_failed', tick, error: 'not_discord_ticket' });
      this.kick(session, KickReason.AuthFailed, 'not_discord_ticket');
      return;
    }
    if (!this.replayGuard.redeem(result.claims, now)) {
      this.telemetry.emit({ type: 'auth_failed', tick, error: 'ticket_reused' });
      this.kick(session, KickReason.AuthFailed, 'ticket_reused');
      return;
    }
    const { uid, name } = result.claims;

    // Ein Konto, eine Figur. Steht sie noch in der Welt (Reconnect oder zweite Anmeldung),
    // übernimmt die neue Verbindung sie, ohne neuen Spawn. Seite, Leben und Heat bleiben: Wer
    // sich mit einem Ticket der anderen Seite neu anmeldet, wechselt so nicht die Seite.
    const existing = this.playersByUid.get(uid);
    if (existing) {
      const previous = this.sessionByPlayer.get(existing.id);
      if (previous) this.kick(previous, KickReason.Replaced, 'replaced');
      this.attach(session, existing, message.device, true);
      return;
    }

    if (this.world.players.size >= this.maxPlayers) {
      this.kick(session, KickReason.ServerFull, 'full');
      return;
    }

    // Die Seite steht nur im signierten Ticket. Der Client kann sie hier nicht wählen.
    const side: Side = result.claims.side;
    // Jede Seite hat eigene Spawns. Niemand steigt am Sammelpunkt der Gegenseite ein.
    const spawnIndex = this.nextSpawn[side]++;
    const player = new Player({
      id: this.allocatePlayerId(),
      uid,
      name,
      instanceId: result.claims.iid ?? null,
      faction: side === 'police' ? Faction.Police : Faction.Crew,
      side,
      // Die Party steht nur im signierten Ticket (wie die Seite). Team: gleiche Seite und
      // gleiche Party ungleich 0.
      party: result.claims.party ?? 0,
      visSlot: this.allocateVisSlot(),
      device: message.device,
      spawnIndex,
      state: this.world.sim.spawnStateFor(side, spawnIndex),
      yaw: this.world.sim.spawnYawFor(side, spawnIndex),
      tick,
    });
    this.world.addPlayer(player);
    this.playersByUid.set(uid, player);
    this.attach(session, player, message.device, false);
  }

  /** Verbindet eine angemeldete Sitzung mit einer Figur und schickt Welcome. */
  private attach(session: Session, player: Player, device: InputDevice, resumed: boolean): void {
    const tick = this.world.tick;
    player.attachConnection(tick, device);
    // Die Tick-Uhr des Clients ist am Anfang nur geschätzt (aus einer einzigen Laufzeitmessung
    // beim Verbindungsaufbau). Kam sein Hello verzögert an, liegt er zu weit vorn, bis die erste
    // Rückmeldung ihn korrigiert. Das ist kein Speedhack.
    player.earlyGraceUntilTick = tick + this.limits.earlyGraceTicks;
    // Verstoß-Punkte hängen an der Figur, nicht an der Verbindung: Neu anmelden setzt sie nicht
    // zurück. Sie bauen sich in der Zwischenzeit nur wie sonst auch ab.
    if (resumed) {
      const elapsed = tick - player.disconnectedAtTick;
      session.violationScore = Math.max(
        0,
        player.carriedViolationScore - elapsed * this.limits.violationDecayPerTick,
      );
    }
    player.carriedViolationScore = 0;
    session.player = player;
    session.phase = 'active';
    this.pendingCount--;
    this.sessionByPlayer.set(player.id, session);
    for (const system of this.world.systems) system.onJoin?.(player, resumed);

    session.conn.send(
      encodeServerMessage({
        type: 'welcome',
        protocolVersion: PROTOCOL_VERSION,
        playerId: player.id,
        tickRate: TICK_RATE,
        serverTick: tick,
        levelId: this.world.level.id,
        yaw: player.yaw,
        faction: player.faction,
        resumed,
        env: packEnv(this.env.current()),
        state: player.state,
      }),
    );
    this.telemetry.emit({ type: 'join', tick, uid: player.uid, playerId: player.id, resumed });
  }

  /**
   * Kleinster freier Platz der Sichtbarkeitsberechnung, der seit VIS_SLOT_REUSE_TICKS frei ist.
   * maxPlayers <= VIS_SLOTS sichert einen freien Platz. Nur wenn alle freien Plätze gerade erst
   * frei wurden (fast 128 Spieler mit Wechseln), kommt der am längsten freie zum Zug.
   */
  private allocateVisSlot(): number {
    const tick = this.world.tick;
    let oldest = -1;
    for (let slot = 0; slot < VIS_SLOTS; slot++) {
      if (this.usedSlots[slot] !== 0) continue;
      const at = this.slotReusableAt[slot]!;
      if (at <= tick) {
        oldest = slot;
        break;
      }
      if (oldest < 0 || at < this.slotReusableAt[oldest]!) oldest = slot;
    }
    if (oldest < 0) throw new Error('Kein freier Platz in der Sichtbarkeitsberechnung');
    this.usedSlots[oldest] = 1;
    return oldest;
  }

  private allocatePlayerId(): number {
    for (let attempts = 0; attempts < 0xffff; attempts++) {
      const id = this.nextPlayerId;
      this.nextPlayerId = this.nextPlayerId >= 0xffff ? 1 : this.nextPlayerId + 1;
      if (!this.world.players.has(id)) return id;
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
    const tick = this.world.tick;

    // Bestätigung des letzten Snapshots. Ein Client kann keinen Tick bestätigen, den der
    // Server ihm noch gar nicht geschickt hat.
    if (message.ackTick > player.lastSentSnapshotTick) {
      this.addViolation(session, 'ack_invalid', this.limits.violationWeights.ackInvalid);
      if (session.phase !== 'active') return;
    } else if (message.ackTick > player.lastAckedTick) {
      player.recordAck(message.ackTick, tick, this.now());
    }
    // Eine Bestätigung, die hinter eine frühere derselben Verbindung zurückfällt, wird gezählt.
    // Sie ist kein Verstoß, aber auch nie ehrlich: TCP hält die Reihenfolge.
    if (message.ackTick < player.highestReportedAck) {
      player.ackRegressions++;
    } else if (message.ackTick <= player.lastSentSnapshotTick) {
      player.highestReportedAck = message.ackTick;
    }

    // Tick-Nummern müssen streng aufsteigen (Schutz vor Wiederholungen).
    if (message.tick <= player.lastReceivedTick) {
      this.addViolation(session, 'seq_replay', this.limits.violationWeights.seqReplay);
      return;
    }
    player.lastReceivedTick = message.tick;
    player.lastInputTick = tick;

    if (message.tick <= tick) {
      // Zu spät: Dieser Tick ist schon simuliert. Das passiert auch ehrlichen Clients nach einem
      // Netzwerkhänger und ist kein Verstoß. Es bringt aber auch nichts: Vergangene Ticks
      // werden nie nachgeholt.
      player.lateInputs++;
      return;
    }
    // Erst mit dem Tick-Zähler vergleichen. Die Uhr wird nur gelesen, wenn es darauf ankommt.
    if (
      message.tick > tick + this.limits.maxFutureTicks &&
      message.tick > tick + this.backlog() + this.limits.maxFutureTicks
    ) {
      // Zu weit voraus: Der Client läuft schneller als die Server-Uhr (Speedhack) oder seine
      // Uhr ist verstellt. Die Eingabe verfällt in jedem Fall.
      player.earlyInputs++;
      // Als Verstoß zählt sie nur, wenn der Client keinen Anlass hatte, seine Uhr vorzustellen.
      if (tick >= player.earlyGraceUntilTick && tick >= this.serverLateGraceUntilTick) {
        this.addViolation(session, 'input_early', this.limits.violationWeights.inputEarly);
      }
      return;
    }
    // Für die Simulation gilt die höchste Bestätigung der Verbindung, nie die rohe Angabe des
    // Frames. Sonst bestätigte ein Cheat nur im Frame eines Schusses einen älteren Snapshot und
    // suchte sich so für jeden Schuss aus, wie weit der Server zurückspult (Prompt 8.3), ohne
    // dass seine gemessene Latenz es zeigt. Nie über dem letzten gesendeten Snapshot.
    const ackTick = Math.min(
      player.lastSentSnapshotTick,
      Math.max(message.ackTick, player.lastAckedTick),
    );
    player.inputs.set(
      message.tick,
      ackTick === message.ackTick ? message : { ...message, ackTick },
    );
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
        this.world.tick + behind + this.limits.earlyGraceTicks,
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
   * das zuständige System gegen seinen Zustandsautomaten. Jede angenommene Aktion bekommt ein
   * ActionResult. Ein Fehlercode ist kein Verstoß, wird aber gezählt.
   */
  private handleAction(session: Session, message: ActionMessage): void {
    const player = session.player;
    if (session.phase !== 'active' || !player) {
      this.reportViolation(session, 'action_before_hello', 0);
      this.kick(session, KickReason.ProtocolError, 'action_before_hello');
      return;
    }
    // Eigenes, kleines Budget: Aktionen beschäftigen Systeme und taugen nicht als Flut.
    if (!session.actionBucket.tryTake()) {
      player.droppedActions++;
      this.addViolation(session, 'rate_limit', this.limits.violationWeights.rateLimit, 'action');
      return;
    }
    const system = this.actionRoutes.get(message.kind);
    const code: ActionCode = system?.onAction?.(player, message) ?? ActionError.Unsupported;
    if (code !== ACTION_OK) {
      player.rejectedActions++;
      this.telemetry.emit({
        type: 'action_rejected',
        tick: this.world.tick,
        uid: player.uid,
        kind: message.kind,
        code,
      });
    }
    session.conn.send(
      encodeServerMessage({ type: 'actionResult', requestId: message.requestId, code }),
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
    const tick = this.world.advanceTick();

    for (const session of [...this.sessions.values()]) {
      if (session.phase === 'closed') continue;
      session.inputBucket.refill();
      session.actionBucket.refill();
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
      }
    }

    // Figuren ohne Verbindung verlassen die Welt nach Ablauf der Reconnect-Frist.
    for (const player of [...this.world.players.values()]) {
      if (!player.connected && tick - player.disconnectedAtTick >= this.limits.reconnectHoldTicks) {
        this.removeFigure(player, 'expired', 'reconnect_expired');
      }
    }

    // 1. movement, 2. Spielsysteme in fester Reihenfolge (createSystems).
    for (const system of this.world.systems) system.tick?.(tick);

    // 3. net. Zuerst die Sichtbarkeit: Der Frame mit dem Stand nach allen Systemen geht an die
    // Berechnung (der Haupt-Thread wartet nie auf sie), dann entscheidet interest aus den
    // letzten fertigen Zeilen, wer in diesem Tick wen bekommt.
    fillVisFrame(this.visFrame, this.world);
    this.world.visibility.submit(this.visFrame);
    this.interest.update(tick);
    const capture = this.world.capture;
    if (capture) {
      for (const session of this.sessions.values()) {
        if (session.phase === 'active' && session.player) {
          capture.interest(tick, session.player, this.interest.view(session.player));
        }
      }
    }

    // Danach ein Snapshot pro Tick und Client (SNAPSHOT_RATE = TICK_RATE) und höchstens ein
    // Events-Paket. Ob ein Client etwas bekommt, entscheiden die Pause ohne Bestätigungen und
    // der Sendepuffer.
    const events = this.world.drainEvents();
    const nowMs = this.now();
    for (const session of this.sessions.values()) {
      if (session.phase === 'active' && session.player) {
        this.snapshots.send(session.conn, session.player, nowMs, events);
      }
    }
    this.snapshots.endTick();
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
      tick: this.world.tick,
      uid: session.player?.uid ?? null,
      kind,
      weight,
      score: session.violationScore,
      ...(detail === undefined ? {} : { detail }),
    });
  }

  private addViolation(
    session: Session,
    kind: ViolationKind,
    weight: number,
    detail?: string,
  ): void {
    session.violationScore += weight;
    this.reportViolation(session, kind, weight, detail);
    if (session.violationScore >= this.limits.violationKickScore) {
      this.kick(session, KickReason.Violation, kind);
    }
  }

  private kick(session: Session, reason: KickReason, detail: string): void {
    if (session.phase === 'closed') return;
    this.telemetry.emit({
      type: 'kick',
      tick: this.world.tick,
      uid: session.player?.uid ?? null,
      reason,
      detail,
    });
    try {
      session.conn.send(encodeServerMessage({ type: 'kick', reason }));
    } catch {
      // Verbindung ist bereits weg.
    }
    this.closeSession(session, detail, fateOfKick(reason));
    session.conn.close();
  }

  private closeSession(session: Session, detail: string, fate: FigureFate): void {
    if (session.phase === 'closed') return;
    if (session.phase === 'pending') this.pendingCount--;
    session.phase = 'closed';
    this.sessions.delete(session.conn);
    const player = session.player;
    if (!player) return;
    if (this.sessionByPlayer.get(player.id) === session) this.sessionByPlayer.delete(player.id);
    if (typeof fate === 'object') {
      this.removeFigure(player, fate.remove, detail);
      return;
    }
    // Die Figur bleibt stehen, ohne Eingaben und angreifbar, damit niemand per Disconnect
    // flieht. Bei "replaced" übernimmt die neue Verbindung sie gleich danach.
    player.detachConnection(this.world.tick, session.violationScore);
    this.telemetry.emit({
      type: 'disconnect',
      tick: this.world.tick,
      uid: player.uid,
      playerId: player.id,
      reason: detail,
    });
  }

  /** Die Figur verlässt die Welt endgültig. */
  private removeFigure(player: Player, reason: LeaveReason, detail: string): void {
    if (!this.world.players.has(player.id)) return;
    const session = this.sessionByPlayer.get(player.id);
    if (session) {
      // Nur beim Herunterfahren hängt noch eine Verbindung an einer Figur, die geht.
      this.sessionByPlayer.delete(player.id);
      session.player = null;
    }
    this.world.removePlayer(player);
    this.usedSlots[player.visSlot] = 0;
    this.slotReusableAt[player.visSlot] = this.world.tick + VIS_SLOT_REUSE_TICKS;
    if (this.playersByUid.get(player.uid) === player) this.playersByUid.delete(player.uid);
    for (const system of this.world.systems) system.onLeave?.(player, reason);
    this.telemetry.emit({
      type: 'leave',
      tick: this.world.tick,
      uid: player.uid,
      playerId: player.id,
      reason: detail,
    });
  }

  /** Trennt alle Verbindungen und leert die Welt (z. B. beim Herunterfahren). */
  shutdown(): void {
    for (const session of [...this.sessions.values()]) {
      this.kick(session, KickReason.Shutdown, 'shutdown');
    }
    for (const player of [...this.world.players.values()]) {
      this.removeFigure(player, 'shutdown', 'shutdown');
    }
    this.world.visibility.dispose();
  }

  /**
   * Holt die Zähler seit dem letzten Aufruf ab und setzt sie zurück. Nie innerhalb eines Ticks
   * aufrufen: server.ts tut es alle Limits.statsIntervalTicks zwischen zwei Ticks und gibt die
   * Zeile an die Telemetrie (ab M7 nach ClickHouse).
   */
  drainStats(): ShardStats {
    return {
      tick: this.world.tick,
      players: this.sessionByPlayer.size,
      counters: this.world.stats.drain(),
      vis: this.world.visibility.stats(),
    };
  }
}
