import { levelHashOf, type Side } from '@heatrush/content';
import {
  ACTION_OK,
  ActionError,
  ActionKind,
  Faction,
  KickReason,
  PROTOCOL_VERSION,
  ProtocolError,
  TICK_RATE,
  decodeClientMessage,
  encodeServerMessage,
  peekHelloVersion,
  type ActionCode,
  type ActionMessage,
  type Env,
  type HelloMessage,
  type InputDevice,
  type InputMessage,
  type EnvMessage,
  type RoundMessage,
  RoundPhase,
} from '@heatrush/protocol';
import { TicketReplayGuard, verifyTicket } from '@heatrush/session';
import type { SimWorld } from '@heatrush/sim';
import { serverContentFor } from './content/loop.server';
import type { ServerLevelDef } from './content/types';
import { createMemoryLedgerQueue } from './ledger/memory';
import { ClientLedgerQueue, rejectReasonOf } from './ledger/queue';
import type { LedgerOutcome, ShardLedgerQueue } from './ledger/types';
import { resolveLimits, type LimitOverrides, type Limits } from './limits';
import type { Connection } from './net/connection';
import type { CaptureSink } from './net/interest';
import { SnapshotWriter } from './net/snapshot';
import { TokenBucket } from './rate-limit';
import type { EnvSystem as EnvApi, InterestSystem as InterestApi } from './systems/api';
import { ArrestSystem } from './systems/arrest';
import { BountySystem } from './systems/bounty';
import { CamerasSystem } from './systems/cameras';
import { CollisionsSystem } from './systems/collisions';
import { CombatSystem } from './systems/combat';
import { CrimeSystem } from './systems/crime';
import { DispatchSystem } from './systems/dispatch';
import { EngagementSystem } from './systems/engagement';
import { EnvSystem } from './systems/env';
import { ExtractionSystem } from './systems/extraction';
import { HeatSystem } from './systems/heat';
import { HideSystem } from './systems/hide';
import { InteractSystem } from './systems/interact';
import { InterestSystem } from './systems/interest';
import { LifecycleSystem } from './systems/lifecycle';
import { LootSystem } from './systems/loot';
import { MovementSystem } from './systems/movement';
import { ObjectsSystem } from './systems/objects';
import { PedestriansSystem } from './systems/pedestrians';
import { PtoolsSystem } from './systems/policetools';
import { RoundSystem, type RoundTiming, type ShardEnd } from './systems/round';
import { SoundSystem } from './systems/sound';
import { StreetSystem } from './systems/streetcrime';
import type { LeaveReason, System } from './systems/system';
import { TrafficSystem } from './systems/traffic';
import { VehiclesSystem } from './systems/vehicles';
import {
  emptyNpcShadow,
  NullTelemetry,
  type NpcShadowRow,
  type StatName,
  type TelemetrySink,
  type TickShareRow,
  type ViolationKind,
  type VisStatsRow,
} from './telemetry';
import { createVisibility } from './visibility/backend';
import { loadPvs } from './visibility/pvs';
import {
  PLAYER_VIS_SLOTS,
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

/**
 * pending: noch kein gültiges Hello. joining: Ticket geprüft, die Buchung enter steht aus
 * (docs/design/M4.md 4.1). active: Welcome ist raus, die Verbindung steuert eine Figur.
 */
type SessionPhase = 'pending' | 'joining' | 'active' | 'closed';

/**
 * Ein Beitritt, dessen Buchung enter aussteht. Er gehört zur Discord-ID, nicht zur Verbindung:
 * Kommt dieselbe ID während der Buchung neu, übernimmt die neue Verbindung ihn ohne zweite
 * Buchung. Geht die Verbindung weg, bleibt er ohne Verbindung stehen, bis das Ergebnis kommt.
 */
interface PendingJoin {
  uid: string;
  name: string;
  side: Side;
  party: number;
  instanceId: string | null;
  device: InputDevice;
  opSeq: number;
  /** Verbindung, die auf Welcome wartet. null: aufgegeben (Abbruch, Zeitüberschreitung). */
  session: Session | null;
  /** Tick, seit dem die aktuelle Verbindung wartet (Kick ServerError nach enterTimeoutTicks). */
  since: number;
}

class Session {
  phase: SessionPhase = 'pending';
  player: Player | null = null;
  /** Ausstehender Beitritt dieser Verbindung (Phase joining). */
  join: PendingJoin | null = null;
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
 * Budget in ganzen Einheiten: Eine Aktion kostet TICK_RATE Einheiten, jeder Tick bringt
 * perSecond. So ist nach genau einer Sekunde wieder genau eine Aktion frei. Mit Brüchen (1/30)
 * fehlte nach 30 Ticks ein Hauch, und ein ehrlicher Client verlöre eine Aktion.
 */
class TickBudget {
  private units: number;
  private readonly capacity: number;

  constructor(private readonly perSecond: number) {
    this.capacity = perSecond * TICK_RATE;
    this.units = this.capacity;
  }

  refill(): void {
    this.units = Math.min(this.capacity, this.units + this.perSecond);
  }

  tryTake(): boolean {
    if (this.units < TICK_RATE) return false;
    this.units -= TICK_RATE;
    return true;
  }
}

/**
 * Zeitbudget der Aktionen aus M4 pro Figur (docs/design/M4.md 2.2). Es hängt an der Figur, nicht
 * an der Verbindung: Neu verbinden füllt es nicht auf.
 */
class ActionBudget {
  private readonly take: TickBudget;
  private readonly other: TickBudget;
  /** Seit M5: jede Fahrzeug- und Polizei-Aktion mit eigenem Budget (docs/design/M5.md 2.3). */
  private readonly callVehicle: TickBudget;
  private readonly siren: TickBudget;
  private readonly roadblock: TickBudget;
  private readonly spikeStrip: TickBudget;

  constructor(limits: Limits) {
    this.take = new TickBudget(limits.actionRates.takePerSecond);
    this.other = new TickBudget(limits.actionRates.otherPerSecond);
    const vehicle = limits.actionRates.vehiclePerSecond;
    this.callVehicle = new TickBudget(vehicle);
    this.siren = new TickBudget(vehicle);
    this.roadblock = new TickBudget(vehicle);
    this.spikeStrip = new TickBudget(vehicle);
  }

  refill(): void {
    this.take.refill();
    this.other.refill();
    this.callVehicle.refill();
    this.siren.refill();
    this.roadblock.refill();
    this.spikeStrip.refill();
  }

  /** Respawn hat kein eigenes Budget (nur das allgemeine der Verbindung). */
  tryTake(kind: ActionKind): boolean {
    switch (kind) {
      case ActionKind.Respawn:
        return true;
      case ActionKind.Take:
        return this.take.tryTake();
      case ActionKind.DropLoot:
      case ActionKind.Extract:
      case ActionKind.ChangeOutfit:
        return this.other.tryTake();
      case ActionKind.CallVehicle:
        return this.callVehicle.tryTake();
      case ActionKind.Siren:
        return this.siren.tryTake();
      case ActionKind.Roadblock:
        return this.roadblock.tryTake();
      case ActionKind.SpikeStrip:
        return this.spikeStrip.tryTake();
    }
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
    // Seit M4 auch Runde vorbei oder abgebrochen: Es gibt keine Runde mehr, in die die Figur
    // zurückkönnte.
    case KickReason.Shutdown:
    case KickReason.RoundOver:
    case KickReason.ServerError:
      return { remove: 'shutdown' };
    default:
      return 'hold';
  }
}

export interface SystemOptions {
  /** Wetter und Tageszeit des Shards. Standard: klar und Tag. */
  env?: Env;
  /** Gekürzter Ablauf der Runde (Tests). Standard: ROUND aus packages/sim. */
  round?: Partial<RoundTiming>;
  /** ID der Runde (city_round im Ledger). Standard: eine feste Test-ID. */
  roundId?: string;
}

/**
 * Feste Reihenfolge der Systeme pro Tick (ARCHITECTURE.md 2.3). Vor allen läuft Schritt 0
 * "Ledger-Ergebnisse" (Shard.tick), dann der Bewegungsblock movement, vehicles, collisions,
 * traffic, pedestrians (seit M5, docs/design/M5.md 4.1: Kollisionen nach dem Schritt aller
 * Beteiligten). Neue Spielsysteme werden hier eingetragen. round steht direkt danach, damit alle
 * anderen im selben Tick die neue Phase sehen. interest steht am Ende und hat keinen eigenen
 * Tick: net ruft interest.update() vor den Snapshots.
 */
export function createSystems(options: SystemOptions = {}): System[] {
  return [
    new MovementSystem(),
    new VehiclesSystem(),
    new CollisionsSystem(),
    new TrafficSystem(),
    new PedestriansSystem(),
    new RoundSystem({
      ...(options.round === undefined ? {} : { timing: options.round }),
      ...(options.roundId === undefined ? {} : { roundId: options.roundId }),
    }),
    new LifecycleSystem(),
    new HeatSystem(),
    new CamerasSystem(),
    new EngagementSystem(),
    new CombatSystem(),
    new ArrestSystem(),
    new EnvSystem(options.env),
    new InteractSystem(),
    new HideSystem(),
    new ObjectsSystem(),
    new CrimeSystem(),
    new LootSystem(),
    new ExtractionSystem(),
    new DispatchSystem(),
    new BountySystem(),
    new StreetSystem(),
    new PtoolsSystem(),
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
  /** Seit M5 (4.11): Schattenregel je NPC-Art und Zeitanteile je System. */
  npcShadow: NpcShadowRow;
  tickShare: TickShareRow;
}

/** Pseudo-System für tick_share: alles nach den Systemen (Sichtbarkeit, interest, Snapshots). */
const SHARE_NET = 'net';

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
  /**
   * Gekürzter Ablauf der Runde in Ticks (Tests mit kurzen Runden). Standard: ROUND aus
   * packages/sim (40 Minuten, Beitritt bis Minute 25).
   */
  round?: Partial<RoundTiming>;
  /**
   * ID der Runde (city_round im Ledger), nur zusammen mit ledger. Eine ClientLedgerQueue nennt
   * ihre Runde selbst. Ohne ledger eröffnet der Shard eine Runde im eigenen MemoryLedger.
   */
  roundId?: string;
  /**
   * Warteschlange zum Ledger (main.ts: über PgLedger oder MemoryLedger). Standard: ein eigenes
   * MemoryLedger mit derselben Warteschlange wie in Produktion, synchron gebucht in pumpLedger.
   */
  ledger?: ShardLedgerQueue;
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
  /** Kennung der Level-Geometrie im Welcome (0 ohne Kacheln). */
  private readonly levelHash: number;
  private readonly round: RoundSystem;
  /** Zuletzt an alle gemeldete Phase der Runde (Round bei jedem Wechsel). */
  private sentPhase: RoundPhase;
  /** Wetter und Ausgangswetter der zuletzt an alle geschickten Env (Wechsel erkennen). */
  private sentWeather = -1;
  private sentFrom = -1;
  /** Zeitbudget für Take und für die übrigen neuen Aktionen, pro Figur (docs/design/M4.md 2.2). */
  private readonly actionBudgets = new Map<number, ActionBudget>();
  private readonly visFrame: VisFrame = createVisFrame();
  /** Belegte Plätze der Sichtbarkeitsberechnung (Player.visSlot). */
  private readonly usedSlots = new Uint8Array(VIS_SLOTS);
  /** Frühester Tick, ab dem ein freigegebener Platz neu vergeben wird (VIS_SLOT_REUSE_TICKS). */
  private readonly slotReusableAt = new Float64Array(VIS_SLOTS);
  /** Aktionsart -> zuständiges System. */
  private readonly actionRoutes = new Map<ActionKind, System>();
  /**
   * tick_share (4.11): Summe und Höchstwert in ms je System seit drainStats, Index wie
   * world.systems, dahinter net. Feste Felder statt Map: Das Messen selbst darf im Tick nichts
   * anlegen. shareOf merkt die Systemliste, für die die Felder gelten (installSystems ersetzt sie).
   */
  private shareOf: readonly System[] = [];
  private shareSum = new Float64Array(1);
  private shareMax = new Float64Array(1);
  private shareTicks = 0;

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
  /** Beitritte mit ausstehender Buchung enter, nach Discord-ID und nach opSeq. */
  private readonly joinsByUid = new Map<string, PendingJoin>();
  private readonly joinsBySeq = new Map<number, PendingJoin>();
  /** Ergebnisse, die pumpLedger beim Abholen der Beitritte mitnahm: Sie gehen in Schritt 0. */
  private ledgerInbox: LedgerOutcome[] = [];
  /** Ein Lebenszeichen meldete "aborted": Abbruch in Schritt 0 des nächsten Ticks. */
  private abortRequested = false;
  /** Ende des Shards, nachdem alle getrennt sind (finished()). */
  private ended: ShardEnd | null = null;

  constructor(options: ShardOptions) {
    this.secret = options.sessionSecret;
    this.maxPlayers = options.maxPlayers;
    this.telemetry = options.telemetry ?? new NullTelemetry();
    this.now = options.now ?? Date.now;
    this.limits = resolveLimits(options.limits);
    this.ticksBehind = options.ticksBehind ?? (() => 0);
    this.requireDiscordTickets = options.requireDiscordTickets ?? false;
    // Jede Figur braucht einen Platz in der Sichtbarkeitsberechnung. Seit M4 nur die ersten 80:
    // Die übrigen gehören den Welt-Zielen (Taschen, Hubschrauber, docs/design/M4.md 4.11).
    if (this.maxPlayers > PLAYER_VIS_SLOTS) {
      throw new Error(`maxPlayers darf höchstens ${PLAYER_VIS_SLOTS} sein`);
    }
    const level = options.sim.level;
    const content = options.content ?? serverContentFor(level.id, level.killY);
    const pvs = options.pvs ?? loadPvs({ level, content, file: null });
    // Ohne Angabe bucht der Shard in einem eigenen MemoryLedger, mit derselben Warteschlange wie
    // in Produktion. Die Runde dazu eröffnet er selbst (in Produktion main.ts mit openRound).
    let ledger = options.ledger;
    let roundId = options.roundId;
    if (!ledger) {
      if (roundId !== undefined) throw new Error('ShardOptions.roundId nur zusammen mit ledger');
      const memory = createMemoryLedgerQueue({ clock: this.now, now: this.now });
      ledger = memory.queue;
    }
    if (ledger instanceof ClientLedgerQueue) {
      if (roundId !== undefined && roundId !== ledger.roundId) {
        throw new Error('ShardOptions.roundId passt nicht zur Runde der Warteschlange');
      }
      roundId = ledger.roundId;
    }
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
      ledger,
      onViolation: (player, kind, weight, detail) => {
        const session = this.sessionByPlayer.get(player.id);
        if (session) this.addViolation(session, kind, weight, detail);
      },
    });
    const systems = [
      ...createSystems({
        ...(options.env === undefined ? {} : { env: options.env }),
        ...(options.round === undefined ? {} : { round: options.round }),
        ...(roundId === undefined ? {} : { roundId }),
      }),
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
    this.levelHash = levelHashOf(this.world.level);
    const startEnv = this.env.current();
    this.sentWeather = startEnv.weather;
    this.sentFrom = startEnv.from;
    this.round = this.world.system<RoundSystem>('round');
    this.sentPhase = this.round.announcedPhase();
    this.snapshots = new SnapshotWriter(this.world);
    if (ledger instanceof ClientLedgerQueue) {
      ledger.attach({
        stats: this.world.stats,
        telemetry: this.telemetry,
        tick: () => this.world.tick,
      });
    }
  }

  /** ID der Runde im Ledger. */
  get roundId(): string {
    return this.round.roundId();
  }

  /**
   * Wie der Shard endete (Ende der Runde, Abbruch, closeRound ohne Commit), sobald alle getrennt
   * sind. null, solange er läuft. server.ts beendet daraufhin den Prozess (main.ts).
   */
  finished(): ShardEnd | null {
    return this.ended;
  }

  /**
   * Das Lebenszeichen an die Datenbank meldete "aborted" (docs/design/M4.md 4.2): Die Runde
   * bricht im nächsten Tick ab. Zwischen zwei Ticks aufrufen, nie im Tick.
   */
  abortRound(): void {
    this.abortRequested = true;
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

    // Die Seite steht nur im signierten Ticket. Der Client kann sie hier nicht wählen.
    const side: Side = result.claims.side;
    const claims = {
      uid,
      name,
      side,
      party: result.claims.party ?? 0,
      instanceId: result.claims.iid ?? null,
      device: message.device,
    };

    // Steht für dieses Konto schon eine Buchung enter aus (Reconnect während des Beitritts),
    // übernimmt die neue Verbindung den Beitritt. Eine zweite Buchung gibt es nicht.
    const waiting = this.joinsByUid.get(uid);
    if (waiting) {
      if (waiting.side !== side) {
        this.kick(session, KickReason.SideLocked, 'side_locked');
        return;
      }
      if (waiting.session) this.kick(waiting.session, KickReason.Replaced, 'replaced');
      Object.assign(waiting, { name, party: claims.party, instanceId: claims.instanceId });
      waiting.device = message.device;
      this.waitForEnter(session, waiting);
      return;
    }

    // Beitritt nur bis joinUntilTick, und wer schon in der Runde war, nur auf seiner ersten
    // Seite. Beides rechnet die Runde in Ticks, nicht der Client.
    const join = this.round.canJoin(uid, side);
    if (join !== 'ok') {
      this.kick(
        session,
        join === 'sideLocked' ? KickReason.SideLocked : KickReason.RoundClosed,
        join === 'sideLocked' ? 'side_locked' : 'round_closed',
      );
      return;
    }
    // Wartende Beitritte belegen schon einen Platz: Sonst ließen sich mit vielen gleichzeitigen
    // Anmeldungen mehr Figuren in die Welt holen, als der Shard trägt.
    if (this.world.players.size + this.waitingJoins() >= this.maxPlayers) {
      this.kick(session, KickReason.ServerFull, 'full');
      return;
    }

    // Erst die Buchung, dann Welcome und Spawn (docs/design/M4.md 4.1): Die Datenbank prüft
    // Seite und andere laufende Runden des Kontos über alle Shards hinweg.
    const opSeq = this.world.ledger.submit(
      this.round.name,
      { kind: 'enter', roundId: this.round.roundId(), uid, side },
      0,
    );
    const pending: PendingJoin = { ...claims, opSeq, session: null, since: tick };
    this.joinsByUid.set(uid, pending);
    this.joinsBySeq.set(opSeq, pending);
    this.waitForEnter(session, pending);
    // Gleich weitergeben, nicht erst nach dem nächsten Tick: Hello kommt immer zwischen zwei
    // Ticks an. Antwortet das Ledger sofort (MemoryLedger), kommt Welcome noch in diesem Aufruf.
    this.pumpLedger();
  }

  /** Zahl der Beitritte, auf die gerade eine Verbindung wartet. */
  private waitingJoins(): number {
    let count = 0;
    for (const join of this.joinsByUid.values()) if (join.session) count++;
    return count;
  }

  /** Die Verbindung wartet auf das Ergebnis von enter. Sie zählt nicht mehr als unangemeldet. */
  private waitForEnter(session: Session, join: PendingJoin): void {
    if (session.phase === 'pending') this.pendingCount--;
    session.phase = 'joining';
    session.join = join;
    join.session = session;
    join.since = this.world.tick;
  }

  /**
   * Ergebnis der Buchung enter eines Beitritts. Erst nach dem Commit entsteht die Figur und
   * gehen Welcome und Round raus. Ist niemand mehr da, der wartet, verlässt das Konto die Runde
   * gleich wieder (leave leert city_round, sonst wäre es bis zum Rundenende gesperrt).
   */
  private finishJoin(join: PendingJoin, outcome: LedgerOutcome): void {
    this.joinsBySeq.delete(join.opSeq);
    if (this.joinsByUid.get(join.uid) === join) this.joinsByUid.delete(join.uid);
    const session = join.session;
    join.session = null;
    if (session) session.join = null;
    const result = outcome.result;
    if (!result.ok || result.data.kind !== 'enter') {
      if (!result.ok && result.error === 'round_aborted') this.round.abort();
      if (session) this.kickRejectedJoin(session, outcome);
      return;
    }
    const { accountId, prybar, charges } = result.data;
    this.round.admit(join.uid, join.side, accountId);
    const open = session?.phase === 'joining' && this.round.canJoin(join.uid, join.side) === 'ok';
    if (!session || !open || this.world.players.size >= this.maxPlayers) {
      if (session) {
        const closed = this.round.canJoin(join.uid, join.side) !== 'ok';
        this.kick(
          session,
          closed ? KickReason.RoundClosed : KickReason.ServerFull,
          closed ? 'round_closed' : 'full',
        );
      }
      if (this.round.phase() === RoundPhase.Running || this.round.phase() === RoundPhase.Final) {
        this.world.ledger.submit(
          this.round.name,
          { kind: 'leave', roundId: this.round.roundId(), accountId, activeMinutes: 0 },
          0,
        );
      }
      return;
    }

    const tick = this.world.tick;
    // Jede Seite hat eigene Spawns. Niemand steigt am Sammelpunkt der Gegenseite ein.
    const side = join.side;
    const spawnIndex = this.nextSpawn[side]++;
    const player = new Player({
      id: this.allocatePlayerId(),
      uid: join.uid,
      name: join.name,
      instanceId: join.instanceId,
      faction: side === 'police' ? Faction.Police : Faction.Crew,
      side,
      // Die Party steht nur im signierten Ticket (wie die Seite). Team: gleiche Seite und
      // gleiche Party ungleich 0.
      party: join.party,
      visSlot: this.allocateVisSlot(),
      device: join.device,
      spawnIndex,
      state: this.world.sim.spawnStateFor(side, spawnIndex),
      yaw: this.world.sim.spawnYawFor(side, spawnIndex),
      tick,
    });
    this.world.addPlayer(player);
    this.playersByUid.set(join.uid, player);
    this.attach(session, player, join.device, false);
    // Ausrüstung aus derselben Buchung: Self.Gear stimmt ab dem ersten Snapshot, und der
    // Geldautomat weist einen Spieler ohne Brecheisen oder Ladung sofort ab statt erst nach dem
    // Aufbrechen. Erst nach attach, weil crime.onJoin den Stand als unbekannt anlegt.
    this.world.findSystem<CrimeSystem>('crime')?.setGear(player, prybar, charges);
    // Gekaufte Fahrzeuge aus derselben Buchung (docs/design/M5.md 5.2): Ohne sie gibt die Garage
    // Modell 1 und 2 nicht heraus.
    this.world.findSystem<VehiclesSystem>('vehicles')?.setVehicleSkus(player, result.data.vehicles);
  }

  /** Abgelehnter Beitritt: Grund nur als Kick-Grund, ohne Angaben aus dem Ledger. */
  private kickRejectedJoin(session: Session, outcome: LedgerOutcome): void {
    switch (rejectReasonOf(outcome.result)) {
      case 'side_locked':
        this.kick(session, KickReason.SideLocked, 'side_locked');
        return;
      case 'round_closed':
      case 'not_in_round':
        this.kick(session, KickReason.RoundClosed, 'round_closed');
        return;
      default:
        // Konto in einer anderen laufenden Runde, Abbruch der Runde, Alarm im Ledger: Die
        // Buchung kam nicht durch. Der Client zeigt das offen als Server-Fehler.
        this.kick(session, KickReason.ServerError, 'enter_rejected');
    }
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
    if (session.phase === 'pending') this.pendingCount--;
    session.phase = 'active';
    session.join = null;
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
        levelHash: this.levelHash,
        state: player.state,
      }),
    );
    // Round steht wie Welcome und ActionResult nicht im Mitschnitt: Sie kommt vor dem ersten
    // Interest-Protokoll und nennt keine Figur (nur die Zahl pro Seite).
    session.conn.send(encodeServerMessage(this.roundMessage()));
    // Seit M5: Tageszeit und Wetter nach Welcome und Round (docs/design/M5.md 2.3). Env nennt
    // ebenfalls keine Figur und steht wie Round nicht im Mitschnitt.
    session.conn.send(encodeServerMessage(this.envMessage()));
    if (!this.actionBudgets.has(player.id)) {
      this.actionBudgets.set(player.id, new ActionBudget(this.limits));
    }
    this.telemetry.emit({ type: 'join', tick, uid: player.uid, playerId: player.id, resumed });
  }

  /** Nachricht Round mit der aktuellen Phase und der (träge erneuerten) Punktetafel. */
  private roundMessage(): RoundMessage {
    const score = this.round.scoreboard(this.limits.round.scoreboardTicks);
    return {
      type: 'round',
      phase: this.round.announcedPhase(),
      endTick: this.round.endTick(),
      joinOpen: this.round.joinOpen(),
      // Die Leitung hat ein Byte pro Seite. Mehr als 255 Figuren hat kein Shard.
      crew: Math.min(255, score.crew),
      police: Math.min(255, score.police),
    };
  }

  /** Nachricht Env mit dem Stand von env (nie das nächste Wetter, das kennt nur der Server). */
  private envMessage(): EnvMessage {
    return { type: 'env', ...this.env.current() };
  }

  /**
   * Schickt Env an alle angemeldeten Verbindungen beim Beginn eines Wetterwechsels und alle
   * limits.env.broadcastTicks Ticks. Der Client rechnet Tageszeit und Übergang dazwischen selbst.
   */
  private broadcastEnv(tick: number): void {
    const env = this.env.current();
    const changed = env.weather !== this.sentWeather || env.from !== this.sentFrom;
    if (!changed && tick % this.limits.env.broadcastTicks !== 0) return;
    this.sentWeather = env.weather;
    this.sentFrom = env.from;
    const bytes = encodeServerMessage({ type: 'env', ...env });
    const capture = this.world.capture;
    for (const session of this.sessions.values()) {
      if (session.phase !== 'active' || !session.player) continue;
      session.conn.send(bytes);
      // Env nennt keine Figur. Sie steht trotzdem im Mitschnitt: jedes Byte nach dem Beitritt.
      capture?.sent(tick, session.player, bytes);
    }
  }

  /** Schickt Round an alle angemeldeten Verbindungen, wenn sich die Phase geändert hat. */
  private broadcastRoundPhase(): void {
    const phase = this.round.announcedPhase();
    if (phase === this.sentPhase) return;
    this.sentPhase = phase;
    const bytes = encodeServerMessage(this.roundMessage());
    for (const session of this.sessions.values()) {
      if (session.phase === 'active' && session.player) session.conn.send(bytes);
    }
  }

  /**
   * Zwischen zwei Ticks (server.ts nach jedem Tick): gibt neue Buchungen an das Ledger weiter
   * und sammelt fertige Antworten. Nie im Tick aufrufen. Wartet nie.
   */
  pumpLedger(): void {
    const queue = this.world.ledgerQueue;
    queue.pump();
    // Beitritte entstehen zwischen den Ticks, wie bisher beim Hello: Ist enter gebucht, kommen
    // Welcome und Spawn sofort. Alle anderen Ergebnisse warten auf Schritt 0 des nächsten Ticks.
    if (this.joinsBySeq.size === 0) return;
    for (const outcome of queue.drain()) {
      const join = this.joinsBySeq.get(outcome.opSeq);
      if (join) this.finishJoin(join, outcome);
      else this.ledgerInbox.push(outcome);
    }
  }

  /**
   * Schritt 0 eines Ticks: alle fertigen Buchungen nach opSeq an ihre Besitzer. round_aborted
   * bricht die Runde ab, egal wessen Buchung es traf (docs/design/M4.md 5.5).
   */
  private deliverLedger(): void {
    const drained = this.world.ledgerQueue.drain();
    const outcomes =
      this.ledgerInbox.length === 0
        ? drained
        : [...this.ledgerInbox, ...drained].sort((a, b) => a.opSeq - b.opSeq);
    this.ledgerInbox = [];
    if (this.abortRequested) {
      this.abortRequested = false;
      this.round.abort();
    }
    for (const outcome of outcomes) {
      const join = this.joinsBySeq.get(outcome.opSeq);
      if (join) {
        this.finishJoin(join, outcome);
        continue;
      }
      if (!outcome.result.ok && outcome.result.error === 'round_aborted') this.round.abort();
      this.world.findSystem(outcome.owner)?.onLedger?.(outcome);
    }
  }

  /**
   * Nach dem Ende (Commit von closeRound plus endKickTicks) oder einem Abbruch: alle Verbindungen
   * mit Grund trennen, auch wartende Beitritte. finished() meldet es danach an server.ts.
   */
  private applyRoundEnd(): void {
    const end = this.round.result();
    if (!end || this.ended) return;
    this.ended = end;
    const reason = end.reason === 'over' ? KickReason.RoundOver : KickReason.ServerError;
    const detail = end.reason === 'over' ? 'round_over' : `round_${end.reason}`;
    for (const session of [...this.sessions.values()]) this.kick(session, reason, detail);
    // Auch Figuren ohne Verbindung (Reconnect-Frist) gehen: Es gibt keine Runde mehr, in die sie
    // zurückkönnten. Die Runde läuft nicht mehr, also bucht round dafür kein leave (closeRound
    // oder die Absturz-Regel der Datenbank leeren city_round).
    for (const player of [...this.world.players.values()]) {
      this.removeFigure(player, 'shutdown', detail);
    }
  }

  /**
   * Kleinster freier Platz der Sichtbarkeitsberechnung, der seit VIS_SLOT_REUSE_TICKS frei ist.
   * maxPlayers <= PLAYER_VIS_SLOTS sichert einen freien Platz. Nur wenn alle freien Plätze gerade
   * erst frei wurden (fast 80 Spieler mit Wechseln), kommt der am längsten freie zum Zug.
   */
  private allocateVisSlot(): number {
    const tick = this.world.tick;
    let oldest = -1;
    for (let slot = 0; slot < PLAYER_VIS_SLOTS; slot++) {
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
    // Dazu ein eigenes Zeitbudget pro Figur für die Aktionen aus M4: Take 4, die übrigen 1 pro
    // Sekunde. Ein ehrlicher Client bleibt darunter (client-core hält dasselbe Budget ein).
    const budget = this.actionBudgets.get(player.id);
    if (budget && !budget.tryTake(message.kind)) {
      player.droppedActions++;
      this.addViolation(
        session,
        'rate_limit',
        this.limits.violationWeights.rateLimit,
        'action_kind',
      );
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

    // 0. Ledger-Ergebnisse: Jede seit dem letzten Tick fertige Buchung geht, nach opSeq sortiert,
    // an onLedger des Systems, das sie eingereiht hat. Erst hier ändert sich der Spielzustand.
    this.deliverLedger();
    for (const budget of this.actionBudgets.values()) budget.refill();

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
      if (session.phase === 'joining') {
        // Die Buchung bleibt eingereiht und wird nie aufgegeben. Kommt ihr Commit später, verlässt
        // das Konto die Runde gleich wieder (finishJoin).
        const join = session.join;
        if (join && tick - join.since > this.limits.round.enterTimeoutTicks) {
          this.kick(session, KickReason.ServerError, 'enter_timeout');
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

    // 1. movement, 2. Spielsysteme in fester Reihenfolge (createSystems). Jedes System mit eigener
    // Zeit für tick_share: Ein Budget je System (4.11) prüft man nur, wenn man es misst.
    const systems = this.world.systems;
    if (systems !== this.shareOf) this.resetShare(systems);
    const shareSum = this.shareSum;
    const shareMax = this.shareMax;
    let mark = performance.now();
    for (let i = 0; i < systems.length; i++) {
      systems[i]!.tick?.(tick);
      const now = performance.now();
      const ms = now - mark;
      mark = now;
      shareSum[i]! += ms;
      if (ms > shareMax[i]!) shareMax[i] = ms;
    }
    this.shareTicks++;
    this.broadcastRoundPhase();
    this.applyRoundEnd();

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
    // Seit M5: Env nach den Snapshots des Ticks, damit der Mitschnitt sie nach dem
    // Interest-Protokoll desselben Ticks führt.
    this.broadcastEnv(tick);
    const net = performance.now() - mark;
    const last = shareSum.length - 1;
    shareSum[last]! += net;
    if (net > shareMax[last]!) shareMax[last] = net;
  }

  private resetShare(systems: readonly System[]): void {
    this.shareOf = systems;
    this.shareSum = new Float64Array(systems.length + 1);
    this.shareMax = new Float64Array(systems.length + 1);
    this.shareTicks = 0;
  }

  /** tick_share seit dem letzten Abholen, auf µs gerundet. Danach stehen die Felder auf 0. */
  private drainShare(): TickShareRow {
    const systems: TickShareRow['systems'] = {};
    const round = (ms: number): number => Math.round(ms * 1000) / 1000;
    for (let i = 0; i < this.shareSum.length; i++) {
      const sumMs = round(this.shareSum[i]!);
      if (sumMs === 0) continue;
      const name = i < this.shareOf.length ? this.shareOf[i]!.name : SHARE_NET;
      systems[name] = { sumMs, maxMs: round(this.shareMax[i]!) };
    }
    const row = { ticks: this.shareTicks, systems };
    this.shareSum.fill(0);
    this.shareMax.fill(0);
    this.shareTicks = 0;
    return row;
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
    // Ein wartender Beitritt bleibt ohne Verbindung stehen, bis das Ergebnis von enter kommt.
    if (session.join) {
      if (session.join.session === session) session.join.session = null;
      session.join = null;
    }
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
    this.actionBudgets.delete(player.id);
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
      npcShadow:
        this.world.findSystem<TrafficSystem>('traffic')?.drainShadowStats() ?? emptyNpcShadow(),
      tickShare: this.drainShare(),
    };
  }
}
