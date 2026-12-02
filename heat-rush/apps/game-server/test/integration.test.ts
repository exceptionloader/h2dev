import { GameClient, quantizeYaw, type InputSample } from '@heatrush/client-core';
import { GRAYBOX_LEVEL } from '@heatrush/content';
import { Button, KickReason, MAX_CLIENT_MESSAGE_BYTES } from '@heatrush/protocol';
import { RawClient, malformedSamples } from '@heatrush/redteam';
import { issueTicket } from '@heatrush/session';
import { MOVE, SimWorld } from '@heatrush/sim';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import WebSocket from 'ws';
import { MemoryTelemetry, startGameServer, type GameServer } from '../src/index';
import { SECRET } from './helpers';

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));
const ticket = (uid: string, name = uid): string => issueTicket({ uid, name, secret: SECRET });

const NEUTRAL: InputSample = { moveX: 0, moveZ: 0, yaw: 0, pitch: 0, buttons: 0 };

interface Driven {
  client: GameClient;
  input: InputSample;
  stop(): void;
}

let server: GameServer;
let telemetry: MemoryTelemetry;
let world: SimWorld;
let url: string;
const driven: Driven[] = [];

beforeAll(async () => {
  world = await SimWorld.create(GRAYBOX_LEVEL);
});

afterAll(() => {
  world.dispose();
});

beforeEach(async () => {
  telemetry = new MemoryTelemetry();
  server = await startGameServer({
    host: '127.0.0.1',
    port: 0,
    path: '/ws',
    sessionSecret: SECRET,
    maxPlayers: 16,
    levelId: GRAYBOX_LEVEL.id,
    allowedOrigins: null,
    telemetry,
  });
  url = `ws://127.0.0.1:${server.port}/ws`;
});

afterEach(async () => {
  for (const entry of driven.splice(0)) entry.stop();
  await server.close();
});

/** Startet einen echten GameClient und ruft update() im angegebenen Abstand auf. */
function drive(uid: string, name: string, intervalMs = 5): Driven {
  const socket = new WebSocket(url);
  const client = new GameClient({ socket, ticket: ticket(uid, name), world });
  const entry: Driven = {
    client,
    input: { ...NEUTRAL },
    stop: () => {
      clearInterval(timer);
      client.close();
    },
  };
  const timer = setInterval(() => client.update(performance.now(), () => entry.input), intervalMs);
  driven.push(entry);
  return entry;
}

async function waitUntil(condition: () => boolean, timeoutMs = 3000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!condition()) {
    if (Date.now() > deadline) throw new Error('Zeitüberschreitung beim Warten');
    await sleep(10);
  }
}

describe('Ehrlicher Client über echten WebSocket', () => {
  it('sagt die eigene Bewegung ohne Korrekturen vorher und stimmt mit dem Server überein', async () => {
    const a = drive('100', 'Anna');
    await waitUntil(() => a.client.status === 'playing');
    await waitUntil(() => a.client.stats.snapshotsReceived > 3);

    // 1,5 Sekunden sprinten und dabei springen, dann stehen bleiben
    a.input = {
      moveX: 40,
      moveZ: 127,
      yaw: quantizeYaw(Math.PI / 2),
      pitch: 0,
      buttons: Button.Sprint,
    };
    await sleep(700);
    a.input = { ...a.input, buttons: Button.Sprint | Button.Jump };
    await sleep(100);
    a.input = { ...a.input, buttons: Button.Sprint };
    await sleep(700);
    a.input = { ...NEUTRAL };
    await sleep(500);

    const serverState = server.shard.getPlayerByUid('100')!.state;
    const predicted = a.client.predictedState;
    expect(a.client.stats.corrections).toBe(0);
    expect(predicted.x).toBeCloseTo(serverState.x, 3);
    expect(predicted.y).toBeCloseTo(serverState.y, 3);
    expect(predicted.z).toBeCloseTo(serverState.z, 3);
    // Die Figur hat sich wirklich bewegt (Spawn 0 liegt bei x = 0).
    expect(serverState.x).toBeGreaterThan(5);
    expect(serverState.x).toBeLessThan(MOVE.sprintSpeed * 1.6);
    expect(a.client.stats.rttMs).toBeGreaterThan(0);
    expect(telemetry.violations()).toHaveLength(0);
    expect(telemetry.count('audit_fail')).toBe(0);
  });

  it('zeigt zwei Clients einander mit Namen und interpolierten Positionen', async () => {
    const a = drive('100', 'Anna');
    const b = drive('200', 'Ben');
    await waitUntil(() => a.client.status === 'playing' && b.client.status === 'playing');
    b.input = { moveX: 0, moveZ: 127, yaw: 0, pitch: 0, buttons: 0 };
    await waitUntil(() => a.client.getRemoteEntities(performance.now()).length === 1);
    await sleep(400);

    const seenByA = a.client.getRemoteEntities(performance.now());
    expect(seenByA).toHaveLength(1);
    expect(seenByA[0]!.id).toBe(b.client.playerId);
    expect(a.client.getName(seenByA[0]!.id)).toBe('Ben');

    // Die interpolierte Position liegt leicht hinter der echten (Darstellungsverzögerung).
    const serverB = server.shard.getPlayerByUid('200')!.state;
    expect(Math.abs(seenByA[0]!.z - serverB.z)).toBeLessThan(2);
    expect(seenByA[0]!.z).toBeLessThanOrEqual(serverB.z + 1e-3);

    b.stop();
    await waitUntil(() => a.client.getRemoteEntities(performance.now()).length === 0);
    expect(a.client.getName(seenByA[0]!.id)).toBeUndefined();
  });

  it('bleibt auch bei ruckelnder Bildrate spielbar (update nur alle 120 ms)', async () => {
    const a = drive('100', 'Anna', 120);
    await waitUntil(() => a.client.status === 'playing');
    a.input = { moveX: 0, moveZ: 127, yaw: quantizeYaw(Math.PI / 2), pitch: 0, buttons: 0 };
    await sleep(1500);
    a.input = { ...NEUTRAL };
    await sleep(600);
    const serverState = server.shard.getPlayerByUid('100')!.state;
    expect(serverState.x).toBeGreaterThan(3);
    expect(a.client.predictedState.x).toBeCloseTo(serverState.x, 2);
    expect(a.client.status).toBe('playing');
    expect(telemetry.violations()).toHaveLength(0);
  });

  it('meldet einen Rauswurf mit Grund an die Anwendung', async () => {
    const first = drive('100', 'Anna');
    await waitUntil(() => first.client.status === 'playing');
    const second = drive('100', 'Anna');
    await waitUntil(() => first.client.status === 'closed');
    expect(first.client.cause).toEqual({ kind: 'kicked', reason: KickReason.Replaced });
    await waitUntil(() => second.client.status === 'playing');
  });
});

describe('Feindliche Clients über echten WebSocket', () => {
  it('trennt bei kaputten und erfundenen Nachrichten', async () => {
    for (const sample of malformedSamples()) {
      const raw = await RawClient.connect({ url });
      raw.sendHello(ticket(`m-${sample.name}`));
      expect(await raw.waitFor(() => raw.welcome() !== undefined), sample.name).toBe(true);
      raw.sendRaw(sample.bytes);
      expect(await raw.waitForClose(), sample.name).toBe(true);
      expect(raw.kick()?.reason, sample.name).toBe(KickReason.ProtocolError);
    }
    expect(server.shard.playerCount).toBe(0);
  });

  it('lehnt gefälschte Tickets ab', async () => {
    const raw = await RawClient.connect({ url });
    raw.sendHello(
      issueTicket({
        uid: 'admin',
        name: 'Admin',
        secret: 'falsches-geheimnis-falsches-geheimnis-00',
      }),
    );
    expect(await raw.waitForClose()).toBe(true);
    expect(raw.kick()?.reason).toBe(KickReason.AuthFailed);
    expect(server.shard.playerCount).toBe(0);
  });

  it('trennt bei Text-Frames und bei übergroßen Nachrichten', async () => {
    const text = await RawClient.connect({ url });
    text.sendText('{"cmd":"teleport","x":0,"y":100,"z":0}');
    expect(await text.waitForClose()).toBe(true);
    expect(text.kick()?.reason).toBe(KickReason.ProtocolError);

    const big = await RawClient.connect({ url });
    big.sendRaw(new Uint8Array(MAX_CLIENT_MESSAGE_BYTES + 1));
    expect(await big.waitForClose()).toBe(true);
    expect(server.shard.pendingConnections).toBe(0);
  });

  it('bewegt einen Speedhack-Client nicht schneller als einen ehrlichen', async () => {
    const raw = await RawClient.connect({ url });
    raw.sendHello(ticket('speed'));
    expect(await raw.waitFor(() => raw.welcome() !== undefined)).toBe(true);
    const start = { ...server.shard.getPlayerByUid('speed')!.state };
    const startedAt = performance.now();
    // 1,5 Sekunden lang rund 150 Eingaben pro Sekunde statt 30
    while (performance.now() - startedAt < 1500 && !raw.closed) {
      for (let i = 0; i < 5; i++) {
        raw.sendInput({ moveZ: 127, yaw: quantizeYaw(Math.PI / 2), buttons: Button.Sprint });
      }
      await sleep(33);
    }
    const elapsed = (performance.now() - startedAt) / 1000;
    const player = server.shard.getPlayerByUid('speed');
    if (player) {
      const distance = Math.hypot(player.state.x - start.x, player.state.z - start.z);
      expect(distance).toBeLessThanOrEqual(MOVE.sprintSpeed * (elapsed + 0.3));
      expect(player.droppedInputs).toBeGreaterThan(50);
    } else {
      // Bereits wegen des Verstoßes getrennt
      expect(raw.kick()?.reason).toBe(KickReason.Violation);
    }
    raw.close();
  });
});

describe('Transport', () => {
  it('lehnt fremde Origins ab, wenn eine Liste gesetzt ist', async () => {
    const strict = await startGameServer({
      host: '127.0.0.1',
      port: 0,
      path: '/ws',
      sessionSecret: SECRET,
      maxPlayers: 4,
      levelId: GRAYBOX_LEVEL.id,
      allowedOrigins: ['https://123.discordsays.com'],
      telemetry: new MemoryTelemetry(),
    });
    const strictUrl = `ws://127.0.0.1:${strict.port}/ws`;
    try {
      await expect(
        RawClient.connect({ url: strictUrl, origin: 'https://evil.example' }),
      ).rejects.toThrow();
      await expect(RawClient.connect({ url: strictUrl })).rejects.toThrow();
      const ok = await RawClient.connect({ url: strictUrl, origin: 'https://123.discordsays.com' });
      ok.sendHello(ticket('ok'));
      expect(await ok.waitFor(() => ok.welcome() !== undefined)).toBe(true);
      ok.close();
    } finally {
      await strict.close();
    }
  });

  it('antwortet auf /healthz und lehnt andere Pfade ab', async () => {
    const health = await fetch(`http://127.0.0.1:${server.port}/healthz`);
    expect(health.status).toBe(200);
    expect(await health.json()).toMatchObject({ ok: true, players: 0 });
    const other = await fetch(`http://127.0.0.1:${server.port}/admin`);
    expect(other.status).toBe(404);
    await expect(
      RawClient.connect({ url: `ws://127.0.0.1:${server.port}/other` }),
    ).rejects.toThrow();
  });
});
