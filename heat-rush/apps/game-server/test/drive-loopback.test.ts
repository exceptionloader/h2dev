/**
 * Fahren im Zeitraffer (docs/design/M5.md 6, 7 "Fahren", 8.4): Client und Shard im selben Prozess
 * an einer virtuellen Uhr, dazwischen eine Leitung wie TCP. Der Client sagt sein Fahrzeug mit
 * seiner eigenen SimWorld vorher und gleicht mit Self.Drive ab.
 */
import { GameClient, type InputSample, type SocketLike } from '@heatrush/client-core';
import { GRAYBOX_LEVEL, type BoxDef, type LevelDef } from '@heatrush/content';
import { Button, MOVE_AXIS_MAX, TICK_MS, type VehicleState } from '@heatrush/protocol';
import { issueTicket } from '@heatrush/session';
import { SimWorld } from '@heatrush/sim';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { MemoryTelemetry, Shard, type Connection, type Player } from '../src/index';
import type { VehiclesSystem } from '../src/systems/vehicles';
import type { Vehicle } from '../src/world/vehicle';
import { SECRET } from './helpers';

const FLOOR: BoxDef = {
  id: 'floor',
  kind: 'ground',
  center: [0, -1, 0],
  halfExtents: [600, 1, 600],
};

/** Ebene ohne Hindernis: Hier zählt nur, ob Vorhersage und Server gleich rechnen. */
const FLAT: LevelDef = {
  ...GRAYBOX_LEVEL,
  boxes: [FLOOR],
  bounds: { center: [0, 40, 0], halfExtents: [600, 80, 600] },
  safeZones: [],
};

interface Link {
  delayMs: number;
  jitterMs: number;
  /** Zeiträume [von, bis), in denen der Weg zum Server hängt. */
  upStalls?: [number, number][];
}

interface Queued {
  at: number;
  bytes: Uint8Array;
}

function rng(seedInit: number): () => number {
  let seed = seedInit;
  return () => {
    seed ^= seed << 13;
    seed ^= seed >>> 17;
    seed ^= seed << 5;
    return (seed >>> 0) / 0x100000000;
  };
}

const NEUTRAL: InputSample = {
  moveX: 0,
  moveZ: 0,
  yaw: 0,
  pitch: 0,
  buttons: 0,
  slot: 0,
  target: 0,
};

class Drive {
  now = 0;
  readonly shard: Shard;
  readonly client: GameClient;
  input: InputSample = { ...NEUTRAL };
  onServerTick: (() => void) | null = null;
  private readonly toServer: Queued[] = [];
  private readonly toClient: Queued[] = [];
  private readonly random = rng(0xd71e);
  private readonly connection: Connection;
  private readonly socket: SocketLike;
  private lastUp = 0;
  private lastDown = 0;
  private nextTickAt = TICK_MS;
  private nextFrameAt = 0;

  constructor(
    serverWorld: SimWorld,
    clientWorld: SimWorld,
    readonly link: Link,
  ) {
    this.shard = new Shard({
      sim: serverWorld,
      sessionSecret: SECRET,
      maxPlayers: 8,
      telemetry: new MemoryTelemetry(),
      now: () => this.now,
    });
    this.connection = {
      send: (bytes) => this.enqueue(this.toClient, bytes, false),
      close: () => undefined,
      bufferedAmount: () => 0,
    };
    this.shard.onConnect(this.connection);
    this.socket = {
      binaryType: 'arraybuffer',
      readyState: 1,
      send: (bytes) => this.enqueue(this.toServer, bytes, true),
      close: () => undefined,
      onopen: null,
      onmessage: null,
      onclose: null,
      onerror: null,
    };
    this.client = new GameClient({
      socket: this.socket,
      ticket: issueTicket({ uid: 'driver', name: 'Fahrer', secret: SECRET, now: 0 }),
      world: clientWorld,
      now: () => this.now,
    });
  }

  private enqueue(queue: Queued[], bytes: Uint8Array, up: boolean): void {
    let at = this.now + this.link.delayMs + this.random() * this.link.jitterMs;
    if (up) {
      for (const [from, to] of this.link.upStalls ?? []) if (at >= from && at < to) at = to;
      at = Math.max(at, this.lastUp);
      this.lastUp = at;
    } else {
      at = Math.max(at, this.lastDown);
      this.lastDown = at;
    }
    queue.push({ at, bytes: bytes.slice() });
  }

  run(durationMs: number, onFrame?: (elapsedMs: number) => void): void {
    const start = this.now;
    const end = this.now + durationMs;
    while (this.now < end) {
      this.now += 1;
      while (this.toServer.length > 0 && this.toServer[0]!.at <= this.now) {
        this.shard.onMessage(this.connection, this.toServer.shift()!.bytes, true);
      }
      while (this.now >= this.nextTickAt) {
        this.shard.tick();
        this.nextTickAt += TICK_MS;
        this.onServerTick?.();
      }
      while (this.toClient.length > 0 && this.toClient[0]!.at <= this.now) {
        const { bytes } = this.toClient.shift()!;
        const handler = this.socket.onmessage as ((event: { data: unknown }) => void) | null;
        handler?.({
          data: bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength),
        });
      }
      if (this.now >= this.nextFrameAt) {
        this.nextFrameAt += 1000 / 60;
        onFrame?.(this.now - start);
        this.client.update(this.now, () => this.input);
      }
    }
  }

  get player(): Player {
    return this.shard.getPlayerByUid('driver')!;
  }

  /** Setzt den Spieler auf den Fahrersitz eines neuen Fahrzeugs neben ihm (Abkürzung). */
  board(): Vehicle {
    const vehicles = this.shard.world.system<VehiclesSystem>('vehicles');
    const state = this.player.state;
    const car = vehicles.spawn(1, { x: state.x + 4, y: 0, z: state.z }, 0, 'owned');
    if (!car) throw new Error('Kein Fahrzeug');
    car.owner = this.player.id;
    expect(vehicles.board(this.player, car, 0)).toBe(true);
    return car;
  }
}

function distance(a: VehicleState, b: VehicleState): number {
  return Math.hypot(a.x - b.x, a.y - b.y, a.z - b.z);
}

describe('drive-loopback: Vorhersage des eigenen Fahrzeugs', () => {
  let serverWorld: SimWorld;
  let clientWorld: SimWorld;

  beforeAll(async () => {
    serverWorld = await SimWorld.create(FLAT);
    clientWorld = await SimWorld.create(FLAT);
  });

  afterAll(() => {
    serverWorld.dispose();
    clientWorld.dispose();
  });

  it('5 Minuten Fahrt ohne Störung: höchstens 1 Korrektur pro Minute', () => {
    const drive = new Drive(serverWorld, clientWorld, { delayMs: 40, jitterMs: 10 });
    drive.run(1000);
    expect(drive.client.status).toBe('playing');
    const car = drive.board();
    // Gas mit wechselnder Lenkung, immer nach rechts: Kreise verschiedener Größe, die in der
    // Ebene bleiben. Gelegentlich Bremse und Rückwärtsgang.
    const random = rng(0x5eed);
    let nextChangeAt = 0;
    drive.run(5 * 60_000, (elapsed) => {
      if (elapsed < nextChangeAt) return;
      nextChangeAt = elapsed + 1500;
      const roll = random();
      drive.input = {
        ...NEUTRAL,
        moveZ: roll < 0.1 ? -MOVE_AXIS_MAX : MOVE_AXIS_MAX,
        moveX: 40 + Math.floor(random() * (MOVE_AXIS_MAX - 40)),
      };
    });
    expect(Math.hypot(car.state.x, car.state.z)).toBeLessThan(500);
    const stats = drive.client.vehicleStats;
    console.log(
      `Fahrt 5 min: ${stats.corrections} Korrekturen, größte ${stats.maxCorrection.toFixed(3)} m, ` +
        `höchstens ${stats.maxReplay} Ticks neu gerechnet`,
    );
    expect(stats.corrections).toBeLessThanOrEqual(5);
    expect(stats.maxReplay).toBeLessThanOrEqual(30);
    expect(stats.tileMisses).toBe(0);

    // Stillstand mit Handbremse: Vorhersage und Server stimmen überein.
    drive.input = { ...NEUTRAL, buttons: Button.Handbrake };
    drive.run(8000);
    expect(Math.hypot(car.state.vx, car.state.vz)).toBeLessThan(0.05);
    const predicted = drive.client.getOwnVehicleRenderState(drive.now);
    expect(predicted).not.toBeNull();
    expect(Math.hypot(predicted!.x - car.state.x, predicted!.z - car.state.z)).toBeLessThan(0.1);
  });

  it('Lag-Switch: Ein Hänger der Leitung bringt keinen Meter (Red-Team LagDriver)', () => {
    // Zwei Läufe mit derselben Fahrt. Im zweiten hängt der Weg zum Server eine Sekunde lang,
    // während der Fahrer Vollgas gibt: Der Server wiederholt 3 Ticks, dann rollt das Fahrzeug aus.
    // Die zurückgehaltenen Eingaben kommen danach an und verfallen.
    const travelled = (stall: boolean): { during: number; maxStep: number } => {
      const drive = new Drive(serverWorld, clientWorld, {
        delayMs: 40,
        jitterMs: 0,
        ...(stall ? { upStalls: [[5000, 6000]] as [number, number][] } : {}),
      });
      drive.run(1000);
      const car = drive.board();
      drive.input = { ...NEUTRAL, moveZ: MOVE_AXIS_MAX };
      let previous: VehicleState = car.state;
      let maxStep = 0;
      let atStart: VehicleState | null = null;
      let atEnd: VehicleState | null = null;
      drive.onServerTick = () => {
        maxStep = Math.max(maxStep, distance(previous, car.state));
        previous = car.state;
        if (drive.now >= 5000 && atStart === null) atStart = car.state;
        if (drive.now >= 7000 && atEnd === null) atEnd = car.state;
      };
      drive.run(7000);
      return { during: distance(atStart!, atEnd!), maxStep };
    };
    const honest = travelled(false);
    const lagged = travelled(true);
    console.log(
      `Lag-Switch: ehrlich ${honest.during.toFixed(2)} m, mit Hänger ${lagged.during.toFixed(2)} m`,
    );
    expect(lagged.during).toBeLessThan(honest.during);
    // Kein Sprung nach dem Hänger: nie mehr als das Höchsttempo in einem Tick.
    expect(lagged.maxStep).toBeLessThanOrEqual(honest.maxStep + 1e-6);
  });
});
