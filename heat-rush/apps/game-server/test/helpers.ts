import { GRAYBOX_LEVEL } from '@heatrush/content';
import {
  PROTOCOL_VERSION,
  decodeServerMessage,
  encodeClientMessage,
  type InputMessage,
  type KickMessage,
  type PlayerInfoMessage,
  type ServerMessage,
  type SnapshotMessage,
  type WelcomeMessage,
} from '@heatrush/protocol';
import { issueTicket } from '@heatrush/session';
import { SimWorld } from '@heatrush/sim';
import { MemoryTelemetry, Shard, type Connection, type ShardOptions } from '../src/index';

export const SECRET = 'test-secret-test-secret-test-secret-1234';

export class FakeConnection implements Connection {
  readonly sent: ServerMessage[] = [];
  closed = false;
  buffered = 0;
  private seq = 0;

  send(bytes: Uint8Array): void {
    this.sent.push(decodeServerMessage(bytes));
  }

  close(): void {
    this.closed = true;
  }

  bufferedAmount(): number {
    return this.buffered;
  }

  nextSeq(): number {
    return ++this.seq;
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
}

export interface Harness {
  shard: Shard;
  world: SimWorld;
  telemetry: MemoryTelemetry;
  clock: { now: number };
  connect(): FakeConnection;
  join(uid: string, name?: string): FakeConnection;
  /** Sendet einen Eingabe-Frame mit fortlaufender Nummer und bestätigt den letzten Snapshot. */
  input(conn: FakeConnection, fields?: Partial<Omit<InputMessage, 'type'>>): void;
  ticks(count: number, perTick?: (tick: number) => void): void;
  dispose(): void;
}

export async function createHarness(options: Partial<ShardOptions> = {}): Promise<Harness> {
  const world = await SimWorld.create(GRAYBOX_LEVEL);
  const telemetry = new MemoryTelemetry();
  const clock = { now: 1_000_000 };
  const shard = new Shard({
    world,
    sessionSecret: SECRET,
    maxPlayers: 80,
    telemetry,
    now: () => clock.now,
    ...options,
  });

  const harness: Harness = {
    shard,
    world,
    telemetry,
    clock,
    connect() {
      const conn = new FakeConnection();
      shard.onConnect(conn);
      return conn;
    },
    join(uid, name = uid) {
      const conn = harness.connect();
      const ticket = issueTicket({ uid, name, secret: SECRET, now: clock.now });
      shard.onMessage(
        conn,
        encodeClientMessage({ type: 'hello', protocolVersion: PROTOCOL_VERSION, ticket }),
        true,
      );
      return conn;
    },
    input(conn, fields = {}) {
      shard.onMessage(
        conn,
        encodeClientMessage({
          type: 'input',
          seq: fields.seq ?? conn.nextSeq(),
          ackTick: fields.ackTick ?? conn.lastSnapshot()?.tick ?? 0,
          moveX: fields.moveX ?? 0,
          moveZ: fields.moveZ ?? 0,
          yaw: fields.yaw ?? 0,
          pitch: fields.pitch ?? 0,
          buttons: fields.buttons ?? 0,
        }),
        true,
      );
    },
    ticks(count, perTick) {
      for (let i = 0; i < count; i++) {
        perTick?.(i);
        clock.now += 1000 / 30;
        shard.tick();
      }
    },
    dispose() {
      world.dispose();
    },
  };
  return harness;
}
