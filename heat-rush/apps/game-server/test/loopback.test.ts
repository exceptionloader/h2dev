import { GameClient, type InputSample, type SocketLike } from '@heatrush/client-core';
import { GRAYBOX_LEVEL } from '@heatrush/content';
import {
  Button,
  KickReason,
  PITCH_LIMIT,
  PlayerStatus,
  SNAPSHOT_RATE,
  TICK_MS,
} from '@heatrush/protocol';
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
  /** Zusätzliche Verzögerung nur auf dem Weg zum Server (z. B. ausgelasteter Upload). */
  extraUpMs?: number;
  /** Zeiträume [von, bis) in Millisekunden, in denen die Leitung in beiden Richtungen hängt. */
  stalls?: [number, number][];
  /** Zeiträume [von, bis), in denen nur der Weg zum Server hängt (z. B. TCP-Neuübertragung). */
  upStalls?: [number, number][];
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
  private frozenUntil = 0;
  input: InputSample = { ...NEUTRAL };
  /** Wird nach jedem Server-Tick aufgerufen (z. B. um den Weg der Figur zu messen). */
  onServerTick: (() => void) | null = null;

  /**
   * @param link Eigenschaften der Leitung und des Clients. Tests dürfen sie während des Laufs
   *   ändern (z. B. die Verzögerung erhöhen oder die Bildrate senken).
   */
  constructor(
    serverWorld: SimWorld,
    clientWorld: SimWorld,
    readonly link: LinkOptions,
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
    return this.now * (this.link.clientClockRate ?? 1);
  }

  private stalledUntil(at: number, target: 'server' | 'client'): number {
    const windows =
      target === 'server'
        ? [...(this.link.stalls ?? []), ...(this.link.upStalls ?? [])]
        : (this.link.stalls ?? []);
    let until = at;
    for (const [from, to] of windows) {
      if (until >= from && until < to) until = to;
    }
    return until;
  }

  /**
   * Ein einzelner langer Frame: update() läuft erst in gapMs wieder. Nachrichten vom Server
   * werden in der Zwischenzeit weiter verarbeitet (wie bei einem Tab im Hintergrund).
   */
  hitch(gapMs: number): void {
    this.nextFrameAt = Math.max(this.nextFrameAt, this.now + gapMs);
  }

  /**
   * Der Haupt-Thread des Clients steht für durationMs: kein update(), und ankommende
   * Nachrichten warten, bis er wieder läuft (Shader-Kompilierung, Garbage Collection).
   */
  freeze(durationMs: number): void {
    this.frozenUntil = Math.max(this.frozenUntil, this.now + durationMs);
    this.nextFrameAt = Math.max(this.nextFrameAt, this.frozenUntil);
  }

  private enqueue(queue: Queued[], bytes: Uint8Array, target: 'server' | 'client'): void {
    let at = this.now + this.link.delayMs + this.random() * this.link.jitterMs;
    if (target === 'server') at += this.link.extraUpMs ?? 0;
    at = this.stalledUntil(at, target);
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
      if (this.now < this.frozenUntil) continue;
      while (this.toClient.length > 0 && this.toClient[0]!.at <= this.now) {
        const { bytes } = this.toClient.shift()!;
        const handler = this.socket.onmessage as ((event: { data: unknown }) => void) | null;
        handler?.({
          data: bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength),
        });
      }
      if (this.now >= this.nextFrameAt) {
        this.nextFrameAt += this.link.frameMs ?? 1000 / 60;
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

  // ---------------------------------------------------------------------------
  // Regressionen aus der Prüfung von M1 (Befunde netcode-1 bis -4, redteam-3 und -7).
  // Jeder Test stellt einen Fall nach, in dem ein ehrlicher Client früher aus dem Spiel flog,
  // als Cheater gezählt wurde oder seine Eingaben verlor.
  // ---------------------------------------------------------------------------

  /** Regelmäßige Aussetzer: alle everyMs einer von lengthMs, ab Sekunde 10. */
  const dropouts = (everyMs: number, lengthMs: number, totalMs: number): [number, number][] => {
    const windows: [number, number][] = [];
    for (let at = 10_000; at < totalMs; at += everyMs) windows.push([at, at + lengthMs]);
    return windows;
  };

  const summary = (sim: Simulation): string => {
    const violations = sim.telemetry.violations();
    const kick = sim.telemetry.events.find((event) => event.type === 'kick');
    return JSON.stringify({
      kick: kick ?? null,
      violations: violations.length,
      maxScore: Math.max(0, ...violations.map((violation) => violation.score)),
      resyncs: sim.client.stats.resyncs,
      corrections: sim.client.stats.corrections,
      inputsSent: sim.client.stats.inputsSent,
      late: sim.kicked ? null : sim.serverState.lateInputs,
      early: sim.kicked ? null : sim.serverState.earlyInputs,
    });
  };

  const expectHonest = (sim: Simulation, label: string): void => {
    expect(sim.kicked, `${label}: ${summary(sim)}`).toBe(false);
    expect(sim.client.status, label).toBe('playing');
    expect(sim.telemetry.violations(), `${label}: ${summary(sim)}`).toHaveLength(0);
  };

  describe('Tab im Hintergrund und Lücken zwischen update()-Aufrufen (netcode-1)', () => {
    it('bleibt verbunden, wenn update() 3 oder 30 Sekunden lang nur einmal pro Sekunde läuft', () => {
      for (const hiddenMs of [3_000, 30_000]) {
        const label = `${hiddenMs} ms im Hintergrund`;
        const sim = new Simulation(serverWorld, clientWorld, { delayMs: 40, jitterMs: 10 });
        sim.run(10_000, wander(sim));
        // Der Browser drosselt Timer versteckter Seiten auf etwa einen Aufruf pro Sekunde.
        // WebSocket-Nachrichten werden weiter verarbeitet.
        sim.link.frameMs = 1000;
        sim.run(hiddenMs);
        sim.link.frameMs = 1000 / 60;
        sim.run(2_000, wander(sim));
        const sentAfterReturn = sim.client.stats.inputsSent;
        const lateAfterReturn = sim.kicked ? 0 : sim.serverState.lateInputs;
        sim.run(8_000, wander(sim));

        expectHonest(sim, label);
        expect(sim.client.stats.stalled, label).toBe(false);
        // Zwei Sekunden nach der Rückkehr läuft alles wieder normal: volle Eingaberate, nichts
        // kommt mehr zu spät.
        expect(sim.client.stats.inputsSent - sentAfterReturn, label).toBeGreaterThan(230);
        expect(sim.serverState.lateInputs - lateAfterReturn, label).toBe(0);
        settleAndCompare(sim);
      }
    });

    it('verklemmt sich nicht nach einer einzelnen Lücke von 1,2 bis 3 Sekunden', () => {
      for (const gapMs of [1200, 2000, 3000]) {
        const sim = new Simulation(serverWorld, clientWorld, { delayMs: 40, jitterMs: 10 });
        sim.run(10_000, wander(sim));
        sim.hitch(gapMs);
        sim.run(15_000, wander(sim));
        expectHonest(sim, `Lücke ${gapMs} ms`);
        settleAndCompare(sim);
      }
    });

    it('schiebt nach zwei Minuten im Hintergrund die Uhr nicht über die Grenze des Servers', () => {
      // Zwischen zwei Aufrufen von update() kommen 30 Snapshots an, die alle nur einen sinkenden
      // Vorlauf melden: Der Client sendet ja nichts. Fließen sie in die Feinregelung ein, läuft
      // die Uhr danach zu schnell, und Eingaben kommen zu früh an.
      const sim = new Simulation(serverWorld, clientWorld, { delayMs: 40, jitterMs: 10 });
      sim.run(10_000, wander(sim));
      sim.link.frameMs = 1000;
      sim.run(120_000);
      sim.link.frameMs = 1000 / 60;
      sim.run(10_000, wander(sim));
      expectHonest(sim, 'zwei Minuten im Hintergrund');
      // Vorher: über 500 zu frühe Eingaben (in der Schonfrist, deshalb ohne Verstoß).
      expect(sim.serverState.earlyInputs, summary(sim)).toBe(0);
    });

    it('übersteht ein Hello, das 1 bis 3 Sekunden verspätet ankommt', () => {
      for (const delayedMs of [1000, 1500, 3000]) {
        const sim = new Simulation(serverWorld, clientWorld, {
          delayMs: 40,
          jitterMs: 10,
          // Die Leitung hängt beim Verbindungsaufbau (eine TCP-Neuübertragung).
          stalls: [[0, delayedMs]],
        });
        sim.run(delayedMs + 15_000, wander(sim));
        expectHonest(sim, `Hello nach ${delayedMs} ms`);
        settleAndCompare(sim);
      }
    });
  });

  describe('Ruckler des Clients (netcode-2)', () => {
    it('zählt einzelne lange Frames von 250 bis 300 ms nicht als Verstoß', () => {
      const patterns: [delayMs: number, gapMs: number, everyMs: number][] = [
        [20, 250, 2000],
        [20, 280, 2200],
        [40, 250, 2000],
        [40, 250, 3000],
        [100, 300, 2500],
        [100, 250, 2000],
      ];
      for (const [delayMs, gapMs, everyMs] of patterns) {
        const label = `${delayMs} ms pro Richtung, Frame von ${gapMs} ms alle ${everyMs} ms`;
        const sim = new Simulation(serverWorld, clientWorld, { delayMs, jitterMs: 10 });
        const frame = wander(sim);
        sim.run(5_000, frame);
        let hitches = 0;
        while (sim.now < 305_000 && !sim.kicked) {
          sim.hitch(gapMs);
          hitches++;
          sim.run(everyMs, frame);
        }
        expectHonest(sim, label);
        // Während eines langen Frames entstehen keine Eingaben: Diese Ticks ersetzt der Server.
        // Direkt danach holt der Client bis zu fünf Ticks nach, von denen die ältesten nicht mehr
        // rechtzeitig ankommen können. Mehr geht pro Ruckler nicht verloren.
        expect(sim.serverState.lateInputs, `${label}: ${summary(sim)}`).toBeLessThanOrEqual(
          hitches * 3,
        );
      }
    });

    it('zählt auch einen stehenden Haupt-Thread nicht als Verstoß (Nachrichten stauen sich)', () => {
      for (const seed of [1, 2, 3]) {
        const random = rng(seed * 7919);
        const sim = new Simulation(serverWorld, clientWorld, { delayMs: 40, jitterMs: 10 });
        const frame = wander(sim);
        sim.run(5_000, frame);
        while (sim.now < 305_000 && !sim.kicked) {
          sim.freeze(150 + random() * 200);
          sim.run(1000 + random() * 3000, frame);
        }
        expectHonest(sim, `Startwert ${seed}`);
        expect(sim.serverState.lateInputs, `Startwert ${seed}: ${summary(sim)}`).toBeLessThan(
          sim.client.stats.inputsSent * 0.03,
        );
      }
    });

    it('kommt mit 5 FPS zurecht, ohne dass ständig Eingaben zu spät kommen', () => {
      // Bei 5 FPS dauert jeder Frame sechs Ticks: Einer wird jedes Mal übersprungen. Bei 100 ms
      // pro Richtung ist die Antwort des Servers auf einen Frame erst nach dem nächsten da.
      for (const delayMs of [40, 100]) {
        const label = `5 FPS, ${delayMs} ms pro Richtung`;
        const sim = new Simulation(serverWorld, clientWorld, {
          delayMs,
          jitterMs: 10,
          frameMs: 200,
        });
        sim.run(1000);
        const sentBefore = sim.client.stats.inputsSent;
        sim.run(60_000, wander(sim));
        expectHonest(sim, label);
        const sent = sim.client.stats.inputsSent - sentBefore;
        expect(sim.serverState.lateInputs, `${label}: ${summary(sim)}`).toBeLessThan(sent * 0.02);
        expect(sim.client.stats.maxCorrection, label).toBeLessThan(1.5);
      }
    });
  });

  describe('Latenzsprünge und abweichende Uhren (netcode-3)', () => {
    it('verliert nach einem Latenzsprung von 150 ms nur kurz Eingaben', () => {
      const cases: [label: string, change: (sim: Simulation) => void][] = [
        ['beide Richtungen +150 ms', (sim) => (sim.link.delayMs = 190)],
        ['nur zum Server +150 ms', (sim) => (sim.link.extraUpMs = 150)],
        ['beide Richtungen +133 ms', (sim) => (sim.link.delayMs = 173)],
      ];
      for (const [label, change] of cases) {
        const sim = new Simulation(serverWorld, clientWorld, { delayMs: 40, jitterMs: 5 });
        sim.run(20_000, wander(sim));
        const lateBefore = sim.serverState.lateInputs;
        change(sim);
        let late = lateBefore;
        let lastLateAt = 0;
        const frame = wander(sim);
        sim.run(10_000, (elapsedMs) => {
          frame(elapsedMs);
          if (sim.serverState.lateInputs !== late) {
            late = sim.serverState.lateInputs;
            lastLateAt = elapsedMs;
          }
        });
        expectHonest(sim, label);
        // Vorher: rund 3 Sekunden lang kam jede Eingabe zu spät (63 bis 89 verlorene Eingaben).
        expect(late - lateBefore, `${label}: ${summary(sim)}`).toBeLessThan(30);
        expect(lastLateAt, `${label}: ${summary(sim)}`).toBeLessThan(1500);
      }
    });

    it('springt nach einer kurzen Latenzspitze nicht über die Grenze des Servers', () => {
      // Die Laufzeit steigt für 0,3 bis 1 Sekunde um 130 bis 150 ms und fällt dann zurück. Wer
      // die Uhr dabei bis zum vollen Ziel vorstellt, liegt nach der Spitze über 8 Ticks Vorlauf.
      // Bekannte Grenze: Nach einer Spitze von mehreren Sekunden hat der Client auch sein Ziel
      // angehoben. Fällt die Laufzeit dann um mehr als 4 Ticks, kommen einige Eingaben zu früh.
      for (const seed of [21, 22, 23]) {
        const random = rng(seed * 6151);
        const sim = new Simulation(serverWorld, clientWorld, { delayMs: 40, jitterMs: 5 });
        const frame = wander(sim);
        sim.run(10_000, frame);
        for (let spike = 0; spike < 15; spike++) {
          sim.link.delayMs = 40 + 130 + random() * 20;
          sim.run(300 + random() * 700, frame);
          sim.link.delayMs = 40;
          sim.run(5_000 + random() * 5_000, frame);
        }
        expectHonest(sim, `Startwert ${seed}`);
        // Vorher: bis zu 17 zu frühe Eingaben (in der Schonfrist, deshalb ohne Verstoß).
        expect(sim.serverState.earlyInputs, `Startwert ${seed}: ${summary(sim)}`).toBe(0);
      }
    });

    it('gleicht eine um 2 % zu langsame und eine um 3 % zu schnelle Uhr aus', () => {
      const slow = new Simulation(serverWorld, clientWorld, {
        delayMs: 40,
        jitterMs: 10,
        clientClockRate: 0.98,
      });
      slow.run(1000);
      slow.run(120_000, wander(slow));
      expectHonest(slow, 'Uhr 0.98');
      // Vorher blieb der Vorlauf dauerhaft knapp unter 0: Ein Drittel aller Eingaben verfiel.
      expect(slow.serverState.lateInputs, summary(slow)).toBeLessThan(
        slow.client.stats.inputsSent * 0.02,
      );

      const fast = new Simulation(serverWorld, clientWorld, {
        delayMs: 40,
        jitterMs: 10,
        clientClockRate: 1.03,
      });
      fast.run(1000);
      fast.run(120_000, wander(fast));
      expectHonest(fast, 'Uhr 1.03');
      expect(fast.serverState.earlyInputs, summary(fast)).toBe(0);
    });
  });

  describe('Hohe Latenz (netcode-4)', () => {
    it('liefert auch bei 600 und 800 ms Umlaufzeit jeden Snapshot und verliert keine Eingaben', () => {
      for (const delayMs of [200, 300, 400]) {
        const label = `${delayMs} ms pro Richtung`;
        const sim = new Simulation(serverWorld, clientWorld, { delayMs, jitterMs: 10 });
        sim.run(5_000, wander(sim));
        const before = {
          snapshots: sim.client.stats.snapshotsReceived,
          late: sim.serverState.lateInputs,
        };
        sim.run(60_000, wander(sim));
        expectHonest(sim, label);
        const perSecond = (sim.client.stats.snapshotsReceived - before.snapshots) / 60;
        // Vorher brach die Rate ab etwa 490 ms Umlaufzeit auf 1 bis 6 Snapshots pro Sekunde ein.
        expect(perSecond, label).toBeGreaterThan(SNAPSHOT_RATE * 0.98);
        expect(sim.serverState.lateInputs - before.late, `${label}: ${summary(sim)}`).toBe(0);
        expect(sim.client.stats.stalled, label).toBe(false);
      }
    });
  });

  describe('Wiederkehrende Aussetzer der Leitung (redteam-3)', () => {
    it('trennt und zählt keinen ehrlichen Client bei kurzen Aussetzern in beiden Richtungen', () => {
      const patterns: [lengthMs: number, everyMs: number][] = [
        [600, 5_000],
        [600, 10_000],
        [640, 5_000],
        [520, 20_000],
        [300, 2_000],
      ];
      for (const [lengthMs, everyMs] of patterns) {
        const sim = new Simulation(serverWorld, clientWorld, {
          delayMs: 40,
          jitterMs: 10,
          stalls: dropouts(everyMs, lengthMs, 310_000),
        });
        sim.run(1000);
        sim.run(300_000, wander(sim));
        expectHonest(sim, `Aussetzer von ${lengthMs} ms alle ${everyMs} ms`);
      }
    });

    it('trennt und zählt keinen ehrlichen Client, wenn nur der Weg zum Server stockt', () => {
      const patterns: [lengthMs: number, everyMs: number][] = [
        [500, 1_500],
        [600, 2_000],
        [400, 3_000],
      ];
      for (const [lengthMs, everyMs] of patterns) {
        const sim = new Simulation(serverWorld, clientWorld, {
          delayMs: 40,
          jitterMs: 10,
          upStalls: dropouts(everyMs, lengthMs, 310_000),
        });
        sim.run(1000);
        sim.run(300_000, wander(sim));
        expectHonest(sim, `Stau zum Server von ${lengthMs} ms alle ${everyMs} ms`);
      }
    });

    it('zählt auch unregelmäßige kurze Aussetzer von 150 bis 400 ms nicht', () => {
      for (const seed of [11, 12]) {
        const random = rng(seed * 104729);
        const stalls: [number, number][] = [];
        for (let at = 5_000; at < 185_000; at += 1000 + random() * 4000) {
          stalls.push([at, at + 150 + random() * 250]);
        }
        const sim = new Simulation(serverWorld, clientWorld, { delayMs: 40, jitterMs: 10, stalls });
        sim.run(1000);
        sim.run(180_000, wander(sim));
        expectHonest(sim, `Startwert ${seed}`);
      }
    });
  });

  describe('Gemeldete Darstellungsverzögerung (viewDelay) bei einem Snapshot pro Tick', () => {
    /** Alle viewDelay-Werte (in 1/16 Tick), die der Server in 30 Sekunden simuliert hat. */
    const viewDelays = (link: LinkOptions): number[] => {
      const sim = new Simulation(serverWorld, clientWorld, link);
      sim.run(3000, wander(sim));
      const values: number[] = [];
      let lastApplied = 0;
      sim.onServerTick = () => {
        const player = sim.serverState;
        if (player.lastAppliedTick === lastApplied) return;
        lastApplied = player.lastAppliedTick;
        values.push(player.viewDelay);
      };
      sim.run(30_000, wander(sim));
      expect(values.length).toBeGreaterThan(850);
      return values;
    };

    it('liegt auf sauberer Leitung immer zwischen 2 und 3 Ticks (32 bis 48)', () => {
      // Verschiedene Laufzeiten und Bildraten verschieben, wann im Tick ein Snapshot ankommt.
      const all: number[] = [];
      for (const delayMs of [20, 29, 38, 47]) {
        for (const frameMs of [1000 / 60, 1000 / 144, 1000 / 30]) {
          all.push(...viewDelays({ delayMs, jitterMs: 0, frameMs }));
        }
      }
      // Dargestellt wird 3 Ticks hinter der geschätzten Server-Zeit. Der bestätigte Snapshot
      // ist beim Senden der Eingabe bis zu einen Tick alt: Verzögerung zwischen 2 und 3 Ticks.
      expect(Math.min(...all)).toBeGreaterThanOrEqual(32);
      expect(Math.max(...all)).toBeLessThanOrEqual(48);
      // Je nach Laufzeit wird die ganze Spanne genutzt, nicht nur ein Wert.
      expect(Math.max(...all) - Math.min(...all)).toBeGreaterThanOrEqual(12);
    });

    it('sinkt bei schwankender Laufzeit unter 2 Ticks, steigt aber nie über 3', () => {
      const calm = viewDelays({ delayMs: 40, jitterMs: 10 });
      expect(Math.min(...calm)).toBeGreaterThanOrEqual(24);
      expect(Math.max(...calm)).toBeLessThanOrEqual(48);
      // Schwankung von einem ganzen Tick: Der neueste Snapshot ist oft älter als erwartet. Der
      // Client meldet dann Werte bis hinunter zu etwa einem Tick.
      const rough = viewDelays({ delayMs: 40, jitterMs: 33 });
      expect(Math.min(...rough)).toBeLessThan(32);
      expect(Math.min(...rough)).toBeGreaterThanOrEqual(12);
      expect(Math.max(...rough)).toBeLessThanOrEqual(48);
    });
  });

  describe('Zu schnelle Client-Uhr im unveränderten Client (redteam-7)', () => {
    /** Sprintet im Kreis um die Mitte und misst den Weg, den die Figur auf dem Server zurücklegt. */
    const sprintInCircle = (clientClockRate: number): { path: number; sim: Simulation } => {
      const sim = new Simulation(serverWorld, clientWorld, {
        delayMs: 40,
        jitterMs: 10,
        clientClockRate,
      });
      sim.run(1000);
      let path = 0;
      let last: { x: number; z: number } | null = null;
      sim.onServerTick = () => {
        const player = sim.shard.getPlayerByUid('loop');
        if (!player) return;
        if (last) path += Math.hypot(player.state.x - last.x, player.state.z - last.z);
        last = { x: player.state.x, z: player.state.z };
      };
      // Spawn 0 liegt 4 m nördlich der Mitte. Ein Kreis mit 4 m Radius bleibt auf freier Fläche.
      const turnPerMs = 65536 / ((2 * Math.PI * 4) / 7) / 1000;
      sim.run(60_000, () => {
        sim.input = {
          ...NEUTRAL,
          moveZ: 127,
          yaw: Math.floor(16384 + sim.now * turnPerMs) & 0xffff,
          buttons: Button.Sprint,
        };
      });
      return { path, sim };
    };

    it('bringt mit 5 % und 10 % schnellerer Uhr keinen Meter mehr Weg auf dem Server', () => {
      const honest = sprintInCircle(1);
      expectHonest(honest.sim, 'Uhr 1.00');
      // Gegenprobe: Der ehrliche Client sprintet die ganze Zeit (7 m/s über 60 Sekunden).
      expect(honest.path).toBeGreaterThan(410);
      for (const rate of [1.05, 1.1]) {
        const fast = sprintInCircle(rate);
        expect(fast.path, `Uhr ${rate}: ${summary(fast.sim)}`).toBeLessThanOrEqual(honest.path);
        // Der unveränderte Client stellt seine Uhr über die Rückmeldung des Servers selbst nach,
        // bevor er die Grenze von 8 Ticks erreicht. Er wird deshalb weder getrennt noch als
        // Verstoß gezählt, gewinnt aber auch nichts: Er sendet am Ende nicht mehr Eingaben als
        // der ehrliche Client.
        expectHonest(fast.sim, `Uhr ${rate}`);
        expect(fast.sim.client.stats.resyncs, `Uhr ${rate}`).toBeGreaterThan(5);
        expect(fast.sim.client.stats.inputsSent, `Uhr ${rate}`).toBeLessThanOrEqual(
          honest.sim.client.stats.inputsSent + 5,
        );
      }
    });

    it('bewegt die Figur bei doppelt so schneller Uhr gar nicht mehr und trennt nach wenigen Sekunden', () => {
      const fast = sprintInCircle(2);
      expect(fast.sim.kicked, summary(fast.sim)).toBe(true);
      const kick = fast.sim.telemetry.events.find((event) => event.type === 'kick')!;
      expect(kick).toMatchObject({ reason: KickReason.Violation, detail: 'input_early' });
      // Fast alle Eingaben lagen zu weit voraus und verfielen.
      expect(fast.path).toBeLessThan(5);
      expect(kick.tick).toBeLessThan(10 * 30);
    });
  });
});
