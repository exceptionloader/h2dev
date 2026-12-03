import { MemoryShotSink } from '@heatrush/anticheat';
import { GameClient, type InputSample, type SocketLike } from '@heatrush/client-core';
import { GRAYBOX_LEVEL } from '@heatrush/content';
import {
  Button,
  InputDevice,
  PROTOCOL_VERSION,
  TICK_MS,
  decodeServerMessage,
  encodeClientMessage,
} from '@heatrush/protocol';
import { issueTicket } from '@heatrush/session';
import { CAMERA, SimWorld, cameraPosition, type Vec3 } from '@heatrush/sim';
import { anglesTo, type Angles } from '@heatrush/redteam';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  MemoryTelemetry,
  SeededRandom,
  Shard,
  type Connection,
  type InterestSystem,
} from '../src/index';
import type { CombatSystem } from '../src/systems/combat';
import { SECRET } from './helpers';

const CHEST = 1.2;

/** Fester Pseudozufall für die Schwankung der Leitung: Jeder Lauf geht gleich aus. */
function seededJitter(seedInit: number): () => number {
  let seed = seedInit;
  return () => {
    seed ^= seed << 13;
    seed ^= seed >>> 17;
    seed ^= seed << 5;
    return (seed >>> 0) / 0x100000000;
  };
}

/** Winkel, mit denen das Fadenkreuz der Kamera genau auf point zeigt. */
function aimAt(sim: SimWorld, feet: Vec3, point: Vec3): Angles {
  let angles = anglesTo({ x: feet.x, y: feet.y + CAMERA.pivotHeight, z: feet.z }, point);
  for (let i = 0; i < 8; i++) {
    angles = anglesTo(cameraPosition(sim, feet, angles.yaw, angles.pitch, false), point);
  }
  return angles;
}

interface Queued {
  at: number;
  bytes: Uint8Array;
}

/**
 * Ein ehrlicher Schütze (echter GameClient) über eine Leitung mit fester Laufzeit und
 * Schwankung, wie TCP sie liefert: Die Reihenfolge bleibt, die Abstände nicht. Er zielt mit
 * der Pistole genau auf die Stelle, an der sein Client das Ziel darstellt, und drückt alle
 * 14 Ticks ab (der Rückstoß hat sich dann erholt). Das Ziel sprintet 10 m vor ihm quer hin
 * und her.
 */
function runDuel(
  serverWorld: SimWorld,
  clientWorld: SimWorld,
  delayMs: number,
  jitterMs: number,
  seed: number,
) {
  let now = 0;
  const telemetry = new MemoryTelemetry();
  const shard = new Shard({
    sim: serverWorld,
    sessionSecret: SECRET,
    maxPlayers: 8,
    telemetry,
    now: () => now,
    // Fester Zufall für die Streuung der Waffe, damit jeder Lauf gleich ausgeht.
    random: new SeededRandom(seed),
  });
  const combat = shard.world.system<CombatSystem>('combat');
  const shots = new MemoryShotSink();
  combat.setShotSink(shots);
  const random = seededJitter(seed);
  const toServer: Queued[] = [];
  const toClient: Queued[] = [];
  let lastUp = 0;
  let lastDown = 0;
  let kicked = false;
  const connection: Connection = {
    send: (bytes) => {
      lastDown = Math.max(now + delayMs + random() * jitterMs, lastDown);
      toClient.push({ at: lastDown, bytes: bytes.slice() });
    },
    close: () => {
      kicked = true;
    },
    bufferedAmount: () => 0,
  };
  shard.onConnect(connection);
  const socket: SocketLike = {
    binaryType: 'arraybuffer',
    readyState: 1,
    send: (bytes) => {
      lastUp = Math.max(now + delayMs + random() * jitterMs, lastUp);
      toServer.push({ at: lastUp, bytes: bytes.slice() });
    },
    close: () => undefined,
    onopen: null,
    onmessage: null,
    onclose: null,
    onerror: null,
  };
  const client = new GameClient({
    socket,
    // Schütze und Bot in derselben Crew: Seit M4 fängt nur die eigene Crew die Kugel ab, ohne
    // Schaden zu nehmen. Räuber fremder Crews ließe sie durchfliegen (engagement).
    ticket: issueTicket({ uid: 'shooter', name: 'Schütze', secret: SECRET, now: 0, party: 1 }),
    world: clientWorld,
    now: () => now,
  });

  // Ziel: Bot derselben Seite ohne Laufzeit. Er nimmt keinen Schaden, die Trefferzone steht
  // trotzdem im Schuss-Datensatz.
  let botAck = 0;
  const bot: Connection = {
    send: (bytes) => {
      const message = decodeServerMessage(bytes);
      if (message.type === 'snapshot') botAck = message.tick;
    },
    close: () => undefined,
    bufferedAmount: () => 0,
  };
  shard.onConnect(bot);
  shard.onMessage(
    bot,
    encodeClientMessage({
      type: 'hello',
      protocolVersion: PROTOCOL_VERSION,
      device: InputDevice.MouseKeyboard,
      ticket: issueTicket({ uid: 'bot', name: 'Bot', secret: SECRET, now: 0, party: 1 }),
    }),
    true,
  );

  let botTick = 0;
  let input: InputSample = { moveX: 0, moveZ: 0, yaw: 0, pitch: 0, buttons: 0, slot: 0, target: 0 };
  let nextTickAt = TICK_MS;
  let nextFrameAt = 0;
  let measuring = false;
  const run = (durationMs: number): void => {
    const end = now + durationMs;
    while (now < end) {
      now += 1;
      while (toServer.length > 0 && toServer[0]!.at <= now) {
        shard.onMessage(connection, toServer.shift()!.bytes, true);
      }
      while (now >= nextTickAt) {
        const tick = shard.currentTick;
        // Der Bot wechselt alle 2 Sekunden die Richtung.
        const east = Math.floor((tick + 2) / 60) % 2 === 0;
        botTick = Math.max(botTick + 1, tick + 2);
        shard.onMessage(
          bot,
          encodeClientMessage({
            type: 'input',
            tick: botTick,
            ackTick: botAck,
            viewDelay: 48,
            moveX: 0,
            moveZ: 127,
            yaw: east ? 16384 : 49152,
            pitch: 0,
            buttons: Button.Sprint,
            slot: 0,
            target: 0,
          }),
          true,
        );
        shard.tick();
        nextTickAt += TICK_MS;
        // Nur damit die Munition für die ganze Messung reicht.
        const shooter = shard.getPlayerByUid('shooter');
        if (shooter) shooter.comp.combat.slots[0]!.reserve = 48;
      }
      while (toClient.length > 0 && toClient[0]!.at <= now) {
        const { bytes } = toClient.shift()!;
        const handler = socket.onmessage as ((event: { data: unknown }) => void) | null;
        handler?.({
          data: bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength),
        });
      }
      if (now >= nextFrameAt) {
        nextFrameAt += 1000 / 60;
        // Der Client kennt das Ziel nur unter seinem Handle. Welches das ist, weiß der Server.
        const botPlayer = shard.getPlayerByUid('bot');
        const shooterPlayer = shard.getPlayerByUid('shooter');
        const handle =
          botPlayer && shooterPlayer
            ? shard.world.system<InterestSystem>('interest').handleOf(shooterPlayer, botPlayer)
            : 0;
        const seen = client.getRemoteEntities(now).find((entity) => entity.id === handle);
        if (seen && measuring) {
          const aim = aimAt(clientWorld, client.predictedState, {
            x: seen.x,
            y: seen.y + CHEST,
            z: seen.z,
          });
          input = { ...input, ...aim };
        }
        client.update(now, (tick) => ({
          ...input,
          buttons: measuring && tick % 14 === 0 ? Button.Fire : 0,
        }));
      }
    }
  };

  run(1500);
  // Schütze bei (40, 15) mit Blick nach Norden, das Ziel läuft bei z = 25 quer.
  const shooter = shard.getPlayerByUid('shooter')!;
  const target = shard.getPlayerByUid('bot')!;
  shooter.state = { x: 40, y: 0.05, z: 15, vx: 0, vy: 0, vz: 0, flags: 0 };
  target.state = { x: 40, y: 0.05, z: 25, vx: 0, vy: 0, vz: 0, flags: 0 };
  run(1500);
  measuring = true;
  run(40_000);

  const records = shots.shots;
  const hits = records.filter((shot) => shot.zone !== 0).length;
  return {
    kicked,
    violations: telemetry.violations().length,
    shots: records.length,
    hitRate: hits / records.length,
    backtracks: combat.viewTickBacktracks,
    ahead: combat.viewTickAhead,
    ackRegressions: shooter.ackRegressions,
    rttMs: shooter.rttMs,
  };
}

describe('Ehrlicher Schütze auf unruhiger Leitung (Prompt 8.3)', () => {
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

  it('trifft bei 150 ms RTT und 0 bis 33 ms Schwankung ein quer laufendes Ziel, ohne Verstoß und ohne Backtracking-Signal', () => {
    const lines: string[] = [];
    for (const [jitterMs, seed] of [
      [0, 0xfeed],
      [20, 0xfeed],
      [33, 0xfeed],
      [33, 0xbeef],
    ] as const) {
      const result = runDuel(serverWorld, clientWorld, 75, jitterMs, seed);
      const label = `Schwankung ${jitterMs} ms, Startwert ${seed.toString(16)}`;
      lines.push(
        `${label}: ${result.shots} Schüsse, Trefferquote ${result.hitRate.toFixed(3)}, zu neu gemeldet ${result.ahead}, zu alt gemeldet ${result.backtracks}`,
      );
      expect(result.kicked, label).toBe(false);
      expect(result.violations, label).toBe(0);
      expect(result.shots, label).toBeGreaterThan(60);
      expect(result.rttMs, label).toBeGreaterThanOrEqual(150);
      // Was der Spieler auf dem Bildschirm trifft, trifft er auch auf dem Server.
      expect(result.hitRate, label).toBeGreaterThanOrEqual(0.95);
      // Ein ehrlicher Client meldet höchstens einen zu neuen Sicht-Tick, nie einen zu alten:
      // Das Signal für M7 bleibt leer. Seine Bestätigungen laufen nie zurück.
      expect(result.backtracks, label).toBe(0);
      expect(result.ackRegressions, label).toBe(0);
    }
    console.log(lines.join('\n'));
  }, 60_000);
});
