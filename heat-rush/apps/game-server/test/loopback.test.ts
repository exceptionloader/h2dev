import { GameClient, type InputSample, type SocketLike } from '@heatrush/client-core';
import { GRAYBOX_LEVEL } from '@heatrush/content';
import { Button, PITCH_LIMIT, PlayerStatus, TICK_MS } from '@heatrush/protocol';
import { issueTicket } from '@heatrush/session';
import { SimWorld } from '@heatrush/sim';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { MemoryTelemetry, Shard, type Connection } from '../src/index';
import { SECRET } from './helpers';

/**
 * Netzwerk im Zeitraffer: Client und Shard laufen im selben Prozess an einer virtuellen Uhr.
 * Dazwischen liegt eine Leitung mit einstellbarer Verzögerung und Schwankung, die sich wie TCP
 * verhält (nichts geht verloren, die Reihenfolge bleibt, nach einem Hänger kommt alles auf einmal).
 * So lassen sich Minuten Spielzeit in Sekunden prüfen, und jeder Lauf ist reproduzierbar.
 */
interface LinkOptions {
  /** Verzögerung pro Richtung in Millisekunden. */
  delayMs: number;
  /** Zufällige zusätzliche Verzögerung pro Nachricht (0 bis jitterMs). */
  jitterMs: number;
  /** Zeiträume [von, bis) in Millisekunden, in denen die Leitung hängt. */
  stalls?: [number, number][];
  /** Faktor für die Uhr des Clients (1.01 = läuft 1 % zu schnell). */
  clientClockRate?: number;
  /** Abstand zwischen zwei Frames des Clients in Millisekunden. */
  frameMs?: number;
}

interface Queued {
  at: number;
  bytes: Uint8Array;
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

function rng(seedInit: number): () => number {
  let seed = seedInit;
  return () => {
    seed ^= seed << 13;
    seed ^= seed >>> 17;
    seed ^= seed << 5;
    return (seed >>> 0) / 0x100000000;
  };
}

class Simulation {
  now = 0;
  readonly telemetry = new MemoryTelemetry();
  readonly shard: Shard;
  readonly client: GameClient;
  private readonly toServer: Queued[] = [];
  private readonly toClient: Queued[] = [];
  private readonly random = rng(0xfeed);
  private readonly connection: Connection;
  private readonly socket: SocketLike;
  private closedByServer = false;
  private lastToServerAt = 0;
  private lastToClientAt = 0;
  private nextTickAt = TICK_MS;
  private nextFrameAt = 0;
  input: InputSample = { ...NEUTRAL };

  constructor(
    serverWorld: SimWorld,
    clientWorld: SimWorld,
    private readonly options: LinkOptions,
  ) {
    this.shard = new Shard({
      world: serverWorld,
      sessionSecret: SECRET,
      maxPlayers: 8,
      telemetry: this.telemetry,
      now: () => this.now,
    });

    this.connection = {
      send: (bytes) => this.enqueue(this.toClient, bytes, 'client'),
      close: () => {
        this.closedByServer = true;
      },
      bufferedAmount: () => 0,
    };
    this.shard.onConnect(this.connection);

    this.socket = {
      binaryType: 'arraybuffer',
      readyState: 1,
      send: (bytes) => this.enqueue(this.toServer, bytes, 'server'),
      close: () => undefined,
      onopen: null,
      onmessage: null,
      onclose: null,
      onerror: null,
    };
    this.client = new GameClient({
      socket: this.socket,
      ticket: issueTicket({ uid: 'loop', name: 'Loop', secret: SECRET, now: 0 }),
      world: clientWorld,
      now: () => this.clientNow(),
    });
  }

  private clientNow(): number {
    return this.now * (this.options.clientClockRate ?? 1);
  }

  private stalledUntil(at: number): number {
    for (const [from, to] of this.options.stalls ?? []) {
      if (at >= from && at < to) return to;
    }
    return at;
  }

  private enqueue(queue: Queued[], bytes: Uint8Array, target: 'server' | 'client'): void {
    let at = this.now + this.options.delayMs + this.random() * this.options.jitterMs;
    at = this.stalledUntil(at);
    // Reihenfolge wie bei TCP: Nichts überholt eine frühere Nachricht.
    if (target === 'server') {
      at = Math.max(at, this.lastToServerAt);
      this.lastToServerAt = at;
    } else {
      at = Math.max(at, this.lastToClientAt);
      this.lastToClientAt = at;
    }
    queue.push({ at, bytes: bytes.slice() });
  }

  /** Lässt die virtuelle Zeit um durationMs laufen. */
  run(durationMs: number, onFrame?: (elapsedMs: number) => void): void {
    const end = this.now + durationMs;
    const start = this.now;
    const frameMs = this.options.frameMs ?? 1000 / 60;
    while (this.now < end) {
      this.now += 1;
      while (this.toServer.length > 0 && this.toServer[0]!.at <= this.now) {
        this.shard.onMessage(this.connection, this.toServer.shift()!.bytes, true);
      }
      while (this.now >= this.nextTickAt) {
        this.shard.tick();
        this.nextTickAt += TICK_MS;
      }
      while (this.toClient.length > 0 && this.toClient[0]!.at <= this.now) {
        const { bytes } = this.toClient.shift()!;
        const handler = this.socket.onmessage as ((event: { data: unknown }) => void) | null;
        handler?.({
          data: bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength),
        });
      }
      if (this.now >= this.nextFrameAt) {
        this.nextFrameAt += frameMs;
        onFrame?.(this.now - start);
        this.client.update(this.clientNow(), () => this.input);
      }
    }
  }

  get kicked(): boolean {
    return this.closedByServer;
  }

  get serverState() {
    return this.shard.getPlayerByUid('loop')!;
  }
}

/** Abwechslungsreiche Eingaben: alle zwei Sekunden neue Richtung, gelegentlich springen. */
function wander(sim: Simulation): (elapsedMs: number) => void {
  const random = rng(0xabcdef);
  let nextChangeAt = 0;
  return (elapsedMs) => {
    if (elapsedMs < nextChangeAt) return;
    nextChangeAt = elapsedMs + 2000;
    const moveX = Math.floor(random() * 255) - 127;
    const yaw = Math.floor(random() * 65536);
    const movement = (random() < 0.5 ? Button.Sprint : 0) | (random() < 0.3 ? Button.Jump : 0);
    // Die Felder für den Kampf wechseln mit, aus dem Yaw abgeleitet statt neu gewürfelt: So
    // bleibt die Folge der Bewegungen dieselbe wie vor Protokoll Version 2. Die Bewegung darf
    // sich durch diese Felder nicht ändern.
    const combat =
      ((yaw & 4) !== 0 ? Button.Fire : 0) |
      ((yaw & 8) !== 0 ? Button.Aim : 0) |
      ((yaw & 16) !== 0 ? Button.Reload : 0) |
      ((yaw & 32) !== 0 ? Button.Interact : 0);
    sim.input = {
      moveX,
      moveZ: 127,
      yaw,
      pitch: (yaw % (2 * PITCH_LIMIT + 1)) - PITCH_LIMIT,
      buttons: movement | combat,
      slot: yaw & 3,
      target: yaw >> 6,
    };
  };
}

describe('Netcode im Zeitraffer', () => {
  let serverWorld: SimWorld;
  let clientWorld: SimWorld;

  beforeAll(async () => {
    serverWorld = await SimWorld.create(GRAYBOX_LEVEL);
    clientWorld = await SimWorld.create(GRAYBOX_LEVEL);
  });

  afterAll(() => {
    serverWorld.dispose();
    clientWorld.dispose();
  });

  const settleAndCompare = (sim: Simulation): void => {
    sim.input = { ...NEUTRAL, pitch: -1234, buttons: Button.Aim, slot: 2, target: 77 };
    sim.run(3000);
    const server = sim.serverState.state;
    const predicted = sim.client.predictedState;
    expect(predicted.x).toBeCloseTo(server.x, 3);
    expect(predicted.y).toBeCloseTo(server.y, 3);
    expect(predicted.z).toBeCloseTo(server.z, 3);
    // Auch die übrigen Felder der Eingabe sind beim Server angekommen, und der eigene Zustand
    // aus dem Snapshot nennt den Slot, den der Server führt.
    expect(sim.serverState).toMatchObject({
      pitch: -1234,
      buttons: Button.Aim,
      slot: 2,
      target: 77,
    });
    expect(sim.client.self).toMatchObject({ slot: 2, health: 100, status: PlayerStatus.Alive });
    // Der letzte Snapshot ist ein paar Ticks alt (Laufzeit). Die Figur steht längst still.
    const confirmed = sim.client.self!.state;
    expect(confirmed.x).toBeCloseTo(server.x, 3);
    expect(confirmed.y).toBeCloseTo(server.y, 3);
    expect(confirmed.z).toBeCloseTo(server.z, 3);
  };

  it('5 Minuten bei 100 ms Umlaufzeit: höchstens eine Korrektur pro Minute, kein Verstoß', () => {
    const sim = new Simulation(serverWorld, clientWorld, { delayMs: 40, jitterMs: 20 });
    sim.run(1000);
    expect(sim.client.status).toBe('playing');
    sim.run(5 * 60_000, wander(sim));

    expect(sim.kicked).toBe(false);
    expect(sim.telemetry.violations()).toHaveLength(0);
    expect(sim.client.stats.corrections).toBeLessThanOrEqual(5);
    expect(sim.serverState.earlyInputs).toBe(0);
    // Fast alle Eingaben kamen rechtzeitig an.
    expect(sim.serverState.lateInputs).toBeLessThan(sim.client.stats.inputsSent * 0.005);
    expect(sim.client.stats.inputsSent).toBeGreaterThan(8900);
    settleAndCompare(sim);
  });

  it('bleibt bei 300 ms Umlaufzeit mit starker Schwankung spielbar', () => {
    const sim = new Simulation(serverWorld, clientWorld, { delayMs: 135, jitterMs: 30 });
    sim.run(2000);
    sim.run(120_000, wander(sim));
    expect(sim.kicked).toBe(false);
    expect(sim.telemetry.violations()).toHaveLength(0);
    // Schwankung über dem Vorlauf führt gelegentlich zu einer verspäteten Eingabe und damit zu
    // einer kleinen Korrektur. Das darf selten bleiben.
    expect(sim.client.stats.corrections).toBeLessThan(40);
    expect(sim.client.stats.maxCorrection).toBeLessThan(1);
    settleAndCompare(sim);
  });

  it('erholt sich von einem Hänger von zwei Sekunden ohne Rauswurf und ohne Verstoß', () => {
    const sim = new Simulation(serverWorld, clientWorld, {
      delayMs: 40,
      jitterMs: 10,
      stalls: [[10_000, 12_000]],
    });
    sim.run(1000);
    sim.run(30_000, wander(sim));
    expect(sim.kicked).toBe(false);
    expect(sim.telemetry.violations()).toHaveLength(0);
    expect(sim.client.stats.resyncs).toBeGreaterThanOrEqual(1);
    const correctionsAfterStall = sim.client.stats.corrections;
    // Danach läuft es wieder ohne Korrekturen.
    sim.run(30_000, wander(sim));
    expect(sim.client.stats.corrections - correctionsAfterStall).toBeLessThanOrEqual(1);
    settleAndCompare(sim);
  });

  it('gleicht eine um 1 % abweichende Client-Uhr aus (zu schnell und zu langsam)', () => {
    for (const rate of [1.01, 0.99]) {
      const sim = new Simulation(serverWorld, clientWorld, {
        delayMs: 40,
        jitterMs: 10,
        clientClockRate: rate,
      });
      sim.run(1000);
      sim.run(180_000, wander(sim));
      expect(sim.kicked, `Uhr ${rate}`).toBe(false);
      expect(sim.telemetry.violations(), `Uhr ${rate}`).toHaveLength(0);
      expect(sim.serverState.earlyInputs, `Uhr ${rate}`).toBe(0);
      expect(sim.client.stats.corrections, `Uhr ${rate}`).toBeLessThanOrEqual(6);
      expect(sim.client.stats.resyncs, `Uhr ${rate}`).toBeLessThanOrEqual(1);
    }
  });

  it('kommt mit einer niedrigen Bildrate von 10 FPS zurecht', () => {
    const sim = new Simulation(serverWorld, clientWorld, {
      delayMs: 40,
      jitterMs: 10,
      frameMs: 100,
    });
    sim.run(1000);
    sim.run(60_000, wander(sim));
    expect(sim.kicked).toBe(false);
    expect(sim.telemetry.violations()).toHaveLength(0);
    expect(sim.client.stats.maxCorrection).toBeLessThan(1);
    settleAndCompare(sim);
  });
});
