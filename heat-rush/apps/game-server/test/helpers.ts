import { GRAYBOX_LEVEL } from '@heatrush/content';
import {
  ActionKind,
  InputDevice,
  PROTOCOL_VERSION,
  decodeServerMessage,
  encodeClientMessage,
  type ActionMessage,
  type ActionResultMessage,
  type EventsMessage,
  type InputMessage,
  type KickMessage,
  type PlayerInfoMessage,
  type ServerMessage,
  type SnapshotMessage,
  type WelcomeMessage,
} from '@heatrush/protocol';
import { issueTicket, type TicketSide } from '@heatrush/session';
import { SimWorld } from '@heatrush/sim';
import {
  MemoryTelemetry,
  SeededRandom,
  Shard,
  type Connection,
  type Player,
  type ShardOptions,
  type System,
  type World,
} from '../src/index';

export const SECRET = 'test-secret-test-secret-test-secret-1234';

export class FakeConnection implements Connection {
  readonly sent: ServerMessage[] = [];
  closed = false;
  buffered = 0;
  /** Höchste Tick-Nummer, die diese Verbindung in einer Eingabe geschickt hat. */
  lastTick = 0;
  /** Letzte requestId, die diese Verbindung in einer Aktion geschickt hat. */
  lastRequestId = 0;

  /**
   * Dekodiert jede Nachricht des Servers mit dem strengen Decoder des Clients. Schickt der
   * Server etwas Ungültiges, scheitert der Test hier.
   */
  send(bytes: Uint8Array): void {
    this.sent.push(decodeServerMessage(bytes));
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

  snapshots(): SnapshotMessage[] {
    return this.sent.filter((m): m is SnapshotMessage => m.type === 'snapshot');
  }

  lastSnapshot(): SnapshotMessage | undefined {
    return this.snapshots().at(-1);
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

export interface JoinOptions {
  /** Seite im Ticket. Standard: crew. */
  side?: TicketSide;
  /** Eingabegerät im Hello. Standard: Maus und Tastatur. */
  device?: InputDevice;
}

export interface Harness {
  shard: Shard;
  /** Die Spielwelt des Shards (Tick, Spieler, Systeme, Ereignis-Ausgang). */
  world: World;
  /** Geometrie und Bewegung des Levels. */
  sim: SimWorld;
  telemetry: MemoryTelemetry;
  clock: { now: number };
  /** Ein System des Shards, z. B. h.system<LifecycleSystem>('lifecycle'). */
  system<T extends System>(name: string): T;
  /** Die Figur eines Kontos. Wirft, wenn es keine gibt. */
  player(uid: string): Player;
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
export async function createHarness(options: Partial<ShardOptions> = {}): Promise<Harness> {
  const sim = await SimWorld.create(GRAYBOX_LEVEL);
  const telemetry = new MemoryTelemetry();
  const clock = { now: 1_000_000 };
  const shard = new Shard({
    sim,
    sessionSecret: SECRET,
    maxPlayers: 80,
    telemetry,
    now: () => clock.now,
    random: new SeededRandom(0x5eed),
    ...options,
  });

  const harness: Harness = {
    shard,
    world: shard.world,
    sim,
    telemetry,
    clock,
    system<T extends System>(name: string): T {
      return shard.world.system<T>(name);
    },
    player(uid) {
      const player = shard.getPlayerByUid(uid);
      if (!player) throw new Error(`Keine Figur für Konto ${uid}`);
      return player;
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
      });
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
      }
    },
    dispose() {
      sim.dispose();
    },
  };
  return harness;
}
