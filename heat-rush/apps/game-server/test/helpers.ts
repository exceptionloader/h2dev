import { GRAYBOX_LEVEL, type LevelDef } from '@heatrush/content';
import {
  ActionKind,
  InputDevice,
  PROTOCOL_VERSION,
  SelfField,
  applyEntityRecord,
  decodeServerMessage,
  dequantizePos,
  emptySelfState,
  encodeClientMessage,
  mergeSelf,
  unpackLook,
  unpackPose,
  unpackYaw8,
  type ActionMessage,
  type ActionResultMessage,
  type Activity,
  type EntityState,
  type EnvMessage,
  type EventsMessage,
  type InputMessage,
  type KickMessage,
  type ObjectRecord,
  type PlayerInfoMessage,
  type PlayerStatus,
  type SelfState,
  type ServerMessage,
  type SnapshotMessage,
  type TeamMarker,
  type WelcomeMessage,
} from '@heatrush/protocol';
import type { MemoryLedger } from '@heatrush/ledger';
import { issueTicket, type TicketSide } from '@heatrush/session';
import { createMemoryLedgerQueue } from '../src/ledger/memory';
// Nur für den Typ von player.comp.interest (Zuordnung von Handles in Tests).
import type {} from '../src/systems/interest';
import { serverContentFor } from '../src/content/loop.server';
import { SimWorld } from '@heatrush/sim';
import {
  MemoryTelemetry,
  OpenPvs,
  SeededRandom,
  Shard,
  VIS_SLOTS,
  VisBit,
  VisFlag,
  emptyVisStats,
  recordObjectIds,
  type Connection,
  type InterestSystem,
  type Player,
  type Pvs,
  type ShardOptions,
  type System,
  type VisFrame,
  type VisRow,
  type VisStats,
  type VisibilityBackend,
  type World,
} from '../src/index';

export const SECRET = 'test-secret-test-secret-test-secret-1234';

/**
 * Eine fremde Figur, wie ein Client sie nach einem Snapshot hält, in lesbaren Einheiten: Meter
 * und Protokoll-Winkel. id ist das Handle oder der Team-Platz dieses Clients, nie die Shard-ID.
 */
export interface SeenEntity {
  id: number;
  x: number;
  y: number;
  z: number;
  /** Protokoll-Yaw (uint16), auf 256 Schritte gerundet. */
  yaw: number;
  /** Blick vertikal (int16), auf 16 Stufen gerundet. */
  pitch: number;
  /** Bitmaske aus EntityFlag. */
  flags: number;
  /** Übertragungsstufe 0 bis 3. */
  tier: number;
  status: PlayerStatus;
  /** Rohwert (siehe unpackLook), dazu ausgepackt: */
  look: number;
  weapon: number;
  outfit: number;
  heat: number;
  activity: Activity;
  left: number;
}

/**
 * Ein Snapshot, aufgelöst zu dem Stand, den der Client danach hält: der ganze eigene Zustand
 * und alle Figuren, nicht nur das Delta dieses Pakets. Tests prüfen damit, was ein Client weiß,
 * unabhängig davon, wie der Server es auf Pakete verteilt. raw ist das Paket selbst.
 */
export interface ResolvedSnapshot {
  type: 'snapshot';
  tick: number;
  lead: number;
  self: SelfState;
  /** Alle Figuren, die der Client nach diesem Snapshot hält. */
  readonly entities: SeenEntity[];
  /** Zuletzt gemeldeter Zustand aller Türen und Container. */
  readonly objects: ObjectRecord[];
  /** Teammitglieder ohne Sichtkontakt. */
  readonly team: TeamMarker[];
  raw: SnapshotMessage;
}

function toSeen(id: number, state: EntityState): SeenEntity {
  const pose = unpackPose(state.pose);
  const look = unpackLook(state.look);
  return {
    id,
    x: dequantizePos(state.x),
    y: dequantizePos(state.y),
    z: dequantizePos(state.z),
    yaw: unpackYaw8(state.yaw),
    pitch: pose.pitch,
    flags: pose.flags,
    tier: pose.tier,
    status: state.status,
    look: state.look,
    weapon: look.weapon,
    outfit: look.outfit,
    heat: look.heat,
    activity: state.activity,
    left: state.left,
  };
}

/** Stand eines Clients nach einem bestimmten Snapshot. */
interface ClientTables {
  entities: Map<number, EntityState>;
  objects: Map<number, ObjectRecord>;
  team: Map<number, TeamMarker>;
}

function applyTo(tables: ClientTables, message: SnapshotMessage): void {
  for (const handle of message.removed) {
    tables.entities.delete(handle);
    // Removed mit einem Team-Platz nimmt auch dessen Marker weg (das Mitglied hat die Welt verlassen).
    tables.team.delete(handle);
  }
  for (const record of message.entities) {
    tables.entities.set(
      record.handle,
      applyEntityRecord(tables.entities.get(record.handle), record),
    );
    tables.team.delete(record.handle);
  }
  for (const record of message.objects) tables.objects.set(record.id, record);
  for (const marker of message.team) tables.team.set(marker.slot, marker);
}

const emptyTables = (): ClientTables => ({
  entities: new Map(),
  objects: new Map(),
  team: new Map(),
});

export class FakeConnection implements Connection {
  /** Jede Nachricht des Servers, wie der Decoder des Clients sie liest. */
  readonly sent: ServerMessage[] = [];
  /** Bytes aller Nachrichten zusammen und der größten (für Budget-Prüfungen). */
  totalBytes = 0;
  maxMessageBytes = 0;
  closed = false;
  buffered = 0;
  /** Höchste Tick-Nummer, die diese Verbindung in einer Eingabe geschickt hat. */
  lastTick = 0;
  /** Letzte requestId, die diese Verbindung in einer Aktion geschickt hat. */
  lastRequestId = 0;

  // Stand, den ein Client aus den Deltas aufbaut, nach dem letzten Snapshot.
  private selfState: SelfState = emptySelfState();
  // Der Server sendet das Feld Status nur bei einem Wechsel. Dazwischen zählt der Client die
  // Restzeit selbst herunter (docs/design/M3.md 2.3), ausgehend vom letzten gesendeten Wert.
  private statusBase = 0;
  private statusTick = 0;
  private readonly live = emptyTables();
  private readonly raws: SnapshotMessage[] = [];
  private readonly resolved: ResolvedSnapshot[] = [];
  // Stand nach dem Snapshot mit der Nummer replayIndex, für Fragen nach älteren Snapshots.
  private replay = emptyTables();
  private replayIndex = -1;

  /**
   * Dekodiert jede Nachricht des Servers mit dem strengen Decoder des Clients. Schickt der
   * Server etwas Ungültiges, scheitert der Test hier. Snapshots werden wie im Client auf den
   * gehaltenen Stand angewendet: Ein Delta für eine unbekannte Figur scheitert ebenfalls hier.
   */
  send(bytes: Uint8Array): void {
    const message = decodeServerMessage(bytes);
    this.sent.push(message);
    this.totalBytes += bytes.byteLength;
    if (bytes.byteLength > this.maxMessageBytes) this.maxMessageBytes = bytes.byteLength;
    if (message.type !== 'snapshot') return;
    applyTo(this.live, message);
    this.selfState = mergeSelf(this.selfState, message.selfMask, message.self);
    if ((message.selfMask & SelfField.Status) !== 0) {
      this.statusBase = this.selfState.statusTicks;
      this.statusTick = message.tick;
    } else {
      this.selfState.statusTicks = Math.max(0, this.statusBase - (message.tick - this.statusTick));
    }
    const index = this.raws.length;
    this.raws.push(message);
    // In lesbare Form kommt der Stand erst, wenn ein Test danach fragt: Lasttests fragen nie.
    const tablesAt = (): ClientTables => this.tablesAt(index);
    let entities: SeenEntity[] | undefined;
    let objects: ObjectRecord[] | undefined;
    let team: TeamMarker[] | undefined;
    this.resolved.push({
      type: 'snapshot',
      tick: message.tick,
      lead: message.lead,
      self: this.selfState,
      get entities(): SeenEntity[] {
        entities ??= [...tablesAt().entities].map(([id, state]) => toSeen(id, state));
        return entities;
      },
      get objects(): ObjectRecord[] {
        objects ??= [...tablesAt().objects.values()];
        return objects;
      },
      get team(): TeamMarker[] {
        team ??= [...tablesAt().team.values()];
        return team;
      },
      raw: message,
    });
  }

  /** Stand nach dem Snapshot mit dieser Nummer, durch erneutes Anwenden der Pakete. */
  private tablesAt(index: number): ClientTables {
    if (index === this.raws.length - 1) return this.live;
    if (index < this.replayIndex) {
      this.replay = emptyTables();
      this.replayIndex = -1;
    }
    while (this.replayIndex < index) applyTo(this.replay, this.raws[++this.replayIndex]!);
    return this.replay;
  }

  close(): void {
    this.closed = true;
  }

  bufferedAmount(): number {
    return this.buffered;
  }

  welcome(): WelcomeMessage | undefined {
    return this.sent.find((m): m is WelcomeMessage => m.type === 'welcome');
  }

  kick(): KickMessage | undefined {
    return this.sent.find((m): m is KickMessage => m.type === 'kick');
  }

  /** Seit M5: alle Nachrichten Env in der Reihenfolge des Empfangs (die erste kommt nach Welcome). */
  envs(): EnvMessage[] {
    return this.sent.filter((m): m is EnvMessage => m.type === 'env');
  }

  /** Seit M5: die letzte Nachricht Env. */
  env(): EnvMessage | undefined {
    return this.envs().at(-1);
  }

  /** Alle Snapshots, jeweils aufgelöst zum Stand des Clients danach. */
  snapshots(): ResolvedSnapshot[] {
    return this.resolved;
  }

  lastSnapshot(): ResolvedSnapshot | undefined {
    return this.resolved.at(-1);
  }

  /** Die Figur mit diesem Handle im Stand nach dem letzten Snapshot. */
  entity(handle: number): SeenEntity | undefined {
    const state = this.live.entities.get(handle);
    return state ? toSeen(handle, state) : undefined;
  }

  playerInfos(): PlayerInfoMessage[] {
    return this.sent.filter((m): m is PlayerInfoMessage => m.type === 'playerInfo');
  }

  actionResults(): ActionResultMessage[] {
    return this.sent.filter((m): m is ActionResultMessage => m.type === 'actionResult');
  }

  events(): EventsMessage[] {
    return this.sent.filter((m): m is EventsMessage => m.type === 'events');
  }
}

/**
 * Sichtbarkeit nach Drehbuch (Test-Hilfe für interest und net): Der Test legt fest, welcher
 * Betrachter welches Ziel wie sieht. Es werden keine Strahlen gerechnet.
 *
 * Ohne Angabe sieht jeder jeden (Potential und Los). rule ersetzt diese Vorgabe, set() legt
 * einzelne Paare fest und hat Vorrang. Mit lagTicks lässt sich eine alte Zeile nachstellen
 * (langsamer Worker), mit down ein ausgefallener: Dann bleibt die letzte Zeile stehen.
 */
export class ScriptedVisibility implements VisibilityBackend {
  /** Bits für Paare ohne eigene Angabe. */
  defaultBits: number = VisBit.Potential | VisBit.Los;
  /** Ersetzt defaultBits: liefert die Bits für ein Paar aus Slots (Player.visSlot). */
  rule: ((viewerSlot: number, targetSlot: number, frame: VisFrame) => number) | null = null;
  /** So viele Ticks hängt die gelieferte Zeile hinter dem letzten Frame her. */
  lagTicks = 0;
  /** true: Der "Worker" liefert nichts mehr, die letzte Zeile bleibt mit ihrem alten Tick stehen. */
  down = false;
  /** Der zuletzt übergebene Frame (derselbe, den der Shard füllt). */
  frame: VisFrame | null = null;
  /** Zahl der Aufrufe von submit(). */
  submits = 0;
  disposed = false;
  private readonly pairs = new Map<number, number>();
  private readonly state = new Uint8Array(VIS_SLOTS);
  private readonly result: VisRow = { tick: -1, state: this.state };
  private rowTick = -1;
  private pending = emptyVisStats();

  /** Legt die Bits für ein Paar fest (Vorrang vor rule und defaultBits). */
  set(viewer: Player | number, target: Player | number, bits: number): this {
    this.pairs.set(pairKey(slotOf(viewer), slotOf(target)), bits);
    return this;
  }

  /** viewer sieht target nicht. */
  hide(viewer: Player | number, target: Player | number): this {
    return this.set(viewer, target, 0);
  }

  /** Nimmt die Angabe für ein Paar zurück. Ohne Argumente: alle. */
  reset(viewer?: Player | number, target?: Player | number): this {
    if (viewer === undefined || target === undefined) this.pairs.clear();
    else this.pairs.delete(pairKey(slotOf(viewer), slotOf(target)));
    return this;
  }

  /** Zählt für den nächsten Aufruf von stats() mit (z. B. Rückfälle nachstellen). */
  report(stats: Partial<VisStats>): this {
    Object.assign(this.pending, stats);
    return this;
  }

  submit(frame: VisFrame): void {
    this.frame = frame;
    this.submits++;
    this.pending.passes++;
    if (!this.down) this.rowTick = frame.tick - this.lagTicks;
  }

  row(viewerSlot: number): VisRow {
    const frame = this.frame;
    this.result.tick = this.rowTick;
    this.state.fill(0);
    if (!frame) return this.result;
    for (let target = 0; target < frame.count; target++) {
      if (target === viewerSlot || (frame.flags[target]! & VisFlag.Target) === 0) continue;
      const fixed = this.pairs.get(pairKey(viewerSlot, target));
      this.state[target] =
        fixed ?? (this.rule ? this.rule(viewerSlot, target, frame) : this.defaultBits);
    }
    return this.result;
  }

  stats(): VisStats {
    const stats = this.pending;
    this.pending = emptyVisStats();
    return stats;
  }

  dispose(): void {
    this.disposed = true;
  }
}

function slotOf(player: Player | number): number {
  return typeof player === 'number' ? player : player.visSlot;
}

function pairKey(viewerSlot: number, targetSlot: number): number {
  return viewerSlot * VIS_SLOTS + targetSlot;
}

/** Tabelle "alles möglich" für ein Level: Sie schließt nichts aus, die Sichtbarkeit entscheidet allein. */
export function openPvs(level: LevelDef): Pvs {
  return new OpenPvs(level, recordObjectIds(level, serverContentFor(level.id, level.killY)));
}

export interface JoinOptions {
  /** Seite im Ticket. Standard: crew. */
  side?: TicketSide;
  /** Eingabegerät im Hello. Standard: Maus und Tastatur. */
  device?: InputDevice;
  /** Party im Ticket. Standard: 0 (allein). Gleiche Seite und gleiche Party: ein Team. */
  party?: number;
}

export interface HarnessOptions extends Partial<ShardOptions> {
  /** Level des Shards. Standard: das Graybox-Gelände. */
  level?: LevelDef;
  /**
   * Kurzform für eine ScriptedVisibility mit einer Regel nach Figuren: true heißt, viewer kann
   * target sehen (Potential und Los). Nicht zusammen mit visibility.
   */
  visible?: (viewer: Player, target: Player) => boolean;
  /**
   * Ein vorhandenes MemoryLedger (zwei Shards gegen dasselbe Ledger). Ohne ledger eröffnet der
   * Harness darin eine eigene Runde unter shardId.
   */
  sharedLedger?: MemoryLedger;
  /** Kennung des Shards für openRound. Standard: shard-test. */
  shardId?: string;
}

export interface Harness {
  shard: Shard;
  /** Die Spielwelt des Shards (Tick, Spieler, Systeme, Ereignis-Ausgang). */
  world: World;
  /** Geometrie und Bewegung des Levels. */
  sim: SimWorld;
  telemetry: MemoryTelemetry;
  /** Die Sichtbarkeit nach Drehbuch, wenn der Harness sie selbst angelegt hat (visible), sonst null. */
  visibility: ScriptedVisibility | null;
  clock: { now: number };
  /**
   * Das Ledger, in dem der Shard bucht (MemoryLedger mit derselben Warteschlange wie in
   * Produktion). null, wenn der Test mit ShardOptions.ledger eine eigene Warteschlange übergab.
   */
  ledger: MemoryLedger | null;
  /** ID der Runde im Ledger. */
  roundId: string;
  /** Ein System des Shards, z. B. h.system<LifecycleSystem>('lifecycle'). */
  system<T extends System>(name: string): T;
  /** Die Figur eines Kontos. Wirft, wenn es keine gibt. */
  player(uid: string): Player;
  /** Die Figur, die diese Verbindung steuert (auch nach einem Abbruch). Wirft, wenn sie nie beitrat. */
  playerOf(conn: FakeConnection): Player;
  /**
   * Handle oder Team-Platz, unter dem viewer das Ziel gerade bekommt (0 = gar nicht). Das ist
   * die ID, die ein Client in Input.target nennt und die in Ereignissen an ihn steht.
   */
  handleOf(viewer: FakeConnection | Player, target: Player): number;
  /** target, wie der Client von viewer es nach seinem letzten Snapshot hält. */
  seen(viewer: FakeConnection, target: Player): SeenEntity | undefined;
  /**
   * Die Figur hinter einem Handle oder Team-Platz von viewer, auch wenn sie ihm gerade nicht
   * mehr übertragen wird. Das weiß nur der Server: Tests ordnen damit Ereignisse zu.
   */
  playerByHandle(viewer: FakeConnection | Player, handle: number): Player | undefined;
  connect(): FakeConnection;
  join(uid: string, name?: string, options?: JoinOptions): FakeConnection;
  /** Die Verbindung bricht ab (ohne Rauswurf). Die Figur bleibt für die Reconnect-Frist. */
  disconnect(conn: FakeConnection): void;
  /**
   * Sendet einen Eingabe-Frame und bestätigt den letzten Snapshot. Ohne tick gilt die Eingabe
   * für zwei Ticks nach dem aktuellen Server-Tick (wie bei einem ehrlichen Client mit Vorlauf).
   */
  input(conn: FakeConnection, fields?: Partial<Omit<InputMessage, 'type'>>): void;
  /** Sendet eine Aktion (ohne Angaben: Respawn) und liefert ihre requestId. */
  action(conn: FakeConnection, fields?: Partial<Omit<ActionMessage, 'type'>>): number;
  ticks(count: number, perTick?: (tick: number) => void): void;
  dispose(): void;
}

/**
 * Shard ohne Sockets und ohne Uhr: Ticks laufen nur über ticks(). Der Zufall ist fest
 * (SeededRandom), damit jeder Lauf gleich ausgeht.
 */
export async function createHarness(options: HarnessOptions = {}): Promise<Harness> {
  const {
    level = GRAYBOX_LEVEL,
    visible,
    sharedLedger,
    shardId = 'shard-test',
    ...shardOptions
  } = options;
  const sim = await SimWorld.create(level);
  const telemetry = new MemoryTelemetry();
  const clock = { now: 1_000_000 };
  const scripted = visible ? new ScriptedVisibility() : null;
  // Ohne eigene Warteschlange bucht der Shard in einem MemoryLedger mit der Uhr des Harness:
  // dieselben Regeln wie PostgreSQL, synchron zwischen zwei Ticks.
  const memory = shardOptions.ledger
    ? null
    : createMemoryLedgerQueue({
        clock: () => clock.now,
        now: () => clock.now,
        shardId,
        ...(sharedLedger ? { ledger: sharedLedger } : {}),
        ...(shardOptions.limits?.ledger ? { limits: shardOptions.limits.ledger } : {}),
      });
  const shard = new Shard({
    sim,
    sessionSecret: SECRET,
    maxPlayers: 80,
    telemetry,
    now: () => clock.now,
    random: new SeededRandom(0x5eed),
    ...(scripted ? { visibility: scripted } : {}),
    ...(memory ? { ledger: memory.queue } : {}),
    ...shardOptions,
  });
  if (scripted && visible) {
    // Slots zu Figuren auflösen: Die Regel des Tests spricht über Spieler, nicht über Slots.
    const bySlot = (slot: number): Player | undefined => {
      for (const player of shard.world.players.values()) {
        if (player.visSlot === slot) return player;
      }
      return undefined;
    };
    scripted.rule = (viewerSlot, targetSlot) => {
      const viewer = bySlot(viewerSlot);
      const target = bySlot(targetSlot);
      return viewer && target && visible(viewer, target) ? VisBit.Potential | VisBit.Los : 0;
    };
  }
  const uidOf = new Map<FakeConnection, string>();
  const interest = shard.world.system<InterestSystem>('interest');

  const harness: Harness = {
    shard,
    world: shard.world,
    sim,
    telemetry,
    visibility: scripted,
    clock,
    ledger: memory?.ledger ?? null,
    roundId: shard.roundId,
    system<T extends System>(name: string): T {
      return shard.world.system<T>(name);
    },
    player(uid) {
      const player = shard.getPlayerByUid(uid);
      if (!player) throw new Error(`Keine Figur für Konto ${uid}`);
      return player;
    },
    playerOf(conn) {
      const uid = uidOf.get(conn);
      if (uid === undefined) throw new Error('Diese Verbindung hat sich nie angemeldet');
      return harness.player(uid);
    },
    handleOf(viewer, target) {
      const player = viewer instanceof FakeConnection ? harness.playerOf(viewer) : viewer;
      return interest.handleOf(player, target);
    },
    seen(viewer, target) {
      const handle = harness.handleOf(viewer, target);
      return handle === 0 ? undefined : viewer.entity(handle);
    },
    playerByHandle(viewer, handle) {
      const player = viewer instanceof FakeConnection ? harness.playerOf(viewer) : viewer;
      for (const entry of player.comp.interest.pool.values()) {
        if (entry.handle === handle) return entry.target;
      }
      return undefined;
    },
    disconnect(conn) {
      shard.onDisconnect(conn);
      conn.closed = true;
    },
    connect() {
      const conn = new FakeConnection();
      shard.onConnect(conn);
      return conn;
    },
    join(uid, name = uid, options = {}) {
      const conn = harness.connect();
      const ticket = issueTicket({
        uid,
        name,
        secret: SECRET,
        now: clock.now,
        ...(options.side === undefined ? {} : { side: options.side }),
        ...(options.party === undefined ? {} : { party: options.party }),
      });
      uidOf.set(conn, uid);
      shard.onMessage(
        conn,
        encodeClientMessage({
          type: 'hello',
          protocolVersion: PROTOCOL_VERSION,
          device: options.device ?? InputDevice.MouseKeyboard,
          ticket,
        }),
        true,
      );
      return conn;
    },
    input(conn, fields = {}) {
      const tick = fields.tick ?? Math.max(conn.lastTick + 1, shard.currentTick + 3);
      conn.lastTick = Math.max(conn.lastTick, tick);
      shard.onMessage(
        conn,
        encodeClientMessage({
          type: 'input',
          tick,
          ackTick: fields.ackTick ?? conn.lastSnapshot()?.tick ?? 0,
          viewDelay: fields.viewDelay ?? 48,
          moveX: fields.moveX ?? 0,
          moveZ: fields.moveZ ?? 0,
          yaw: fields.yaw ?? 0,
          pitch: fields.pitch ?? 0,
          buttons: fields.buttons ?? 0,
          slot: fields.slot ?? 0,
          target: fields.target ?? 0,
        }),
        true,
      );
    },
    action(conn, fields = {}) {
      const requestId =
        fields.requestId ?? (conn.lastRequestId = (conn.lastRequestId + 1) & 0xffff);
      shard.onMessage(
        conn,
        encodeClientMessage({
          type: 'action',
          requestId,
          kind: fields.kind ?? ActionKind.Respawn,
          a: fields.a ?? 0,
          b: fields.b ?? 0,
        }),
        true,
      );
      return requestId;
    },
    ticks(count, perTick) {
      for (let i = 0; i < count; i++) {
        perTick?.(i);
        clock.now += 1000 / 30;
        shard.tick();
        // Wie server.ts: Buchungen zwischen zwei Ticks weitergeben. Die Antworten kommen im
        // nächsten Tick in Schritt 0 an.
        shard.pumpLedger();
      }
    },
    dispose() {
      sim.dispose();
    },
  };
  return harness;
}
