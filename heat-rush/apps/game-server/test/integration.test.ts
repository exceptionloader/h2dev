import type { Socket } from 'node:net';
import { Worker } from 'node:worker_threads';
import {
  GameClient,
  quantizePitch,
  quantizeYaw,
  type GameClientOptions,
  type InputSample,
} from '@heatrush/client-core';
import { GRAYBOX_LEVEL } from '@heatrush/content';
import {
  ActionError,
  ActionKind,
  BAG_ID_BASE,
  Button,
  EntityFlag,
  Faction,
  InputDevice,
  KickReason,
  M4_OBJECTS_PER_KIND,
  MAX_CLIENT_MESSAGE_BYTES,
  PITCH_LIMIT,
  PROTOCOL_VERSION,
  PlayerStatus,
  encodeClientMessage,
  isHandle,
  isPoliceOutfit,
  unpackLook,
  type ActionCode,
} from '@heatrush/protocol';
import { RawClient, brokenFrames, malformedSamples, rawUpgrade } from '@heatrush/redteam';
import { issueTicket, type TicketSide } from '@heatrush/session';
import { LOADOUTS, MOVE, SimWorld } from '@heatrush/sim';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import WebSocket from 'ws';
import {
  MemoryTelemetry,
  startGameServer,
  type GameServer,
  type GameServerOptions,
} from '../src/index';
import { SECRET } from './helpers';

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));
const ticket = (uid: string, name = uid, side: TicketSide = 'crew', party = 0): string =>
  issueTicket({ uid, name, secret: SECRET, side, party });

const NEUTRAL: InputSample = {
  moveX: 0,
  moveZ: 0,
  yaw: 0,
  pitch: 0,
  buttons: 0,
  slot: 0,
  target: 0,
};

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
    requireDiscordTickets: false,
    telemetry,
  });
  url = `ws://127.0.0.1:${server.port}/ws`;
});

afterEach(async () => {
  for (const entry of driven.splice(0)) entry.stop();
  await server.close();
});

interface DriveOptions {
  /** Abstand zwischen zwei update()-Aufrufen in Millisekunden. */
  intervalMs?: number;
  side?: TicketSide;
  /** Party im Ticket (0 = allein). Gleiche Seite und gleiche Party: ein Team. */
  party?: number;
  client?: Partial<Pick<GameClientOptions, 'device' | 'onEvent' | 'onActionResult'>>;
}

/** Startet einen echten GameClient und ruft update() im angegebenen Abstand auf. */
function drive(uid: string, name: string, options: DriveOptions = {}): Driven {
  const intervalMs = options.intervalMs ?? 5;
  const socket = new WebSocket(url);
  const client = new GameClient({
    socket,
    ticket: ticket(uid, name, options.side, options.party),
    world,
    ...options.client,
  });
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
      ...NEUTRAL,
      moveX: 40,
      moveZ: 127,
      yaw: quantizeYaw(Math.PI / 2),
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

  it('zeigt zwei Clients eines Teams einander mit Namen und interpolierten Positionen', async () => {
    const a = drive('100', 'Anna', { party: 5 });
    const b = drive('200', 'Ben', { party: 5 });
    await waitUntil(() => a.client.status === 'playing' && b.client.status === 'playing');
    b.input = { ...NEUTRAL, moveZ: 127 };
    await waitUntil(() => a.client.getRemoteEntities(performance.now()).length === 1);
    await sleep(400);

    const seenByA = a.client.getRemoteEntities(performance.now());
    expect(seenByA).toHaveLength(1);
    // Ein Teammitglied hat einen festen Platz ab 1 und einen Namen. Seine Shard-ID erfährt A nie.
    expect(seenByA[0]!.id).toBe(1);
    expect(a.client.getName(seenByA[0]!.id)).toBe('Ben');

    // Die interpolierte Position liegt leicht hinter der echten (Darstellungsverzögerung).
    const serverB = server.shard.getPlayerByUid('200')!.state;
    expect(Math.abs(seenByA[0]!.z - serverB.z)).toBeLessThan(2);
    // (Positionen anderer kommen in 1/64 m an: bis 8 mm Rundung.)
    expect(seenByA[0]!.z).toBeLessThanOrEqual(serverB.z + 0.01);

    // Bricht die Verbindung ab, bleibt die Figur für die Reconnect-Frist stehen (M2.md 3.1):
    // Niemand entkommt per Disconnect. A sieht sie weiter, still an derselben Stelle.
    b.stop();
    await waitUntil(() => server.shard.getPlayerByUid('200')!.connected === false);
    await sleep(300);
    const standing = server.shard.getPlayerByUid('200')!.state;
    await sleep(300);
    const later = a.client.getRemoteEntities(performance.now());
    expect(later.map((entity) => entity.id)).toEqual([seenByA[0]!.id]);
    expect(later[0]!.z).toBeCloseTo(standing.z, 1);
    expect(Math.abs(later[0]!.z - standing.z)).toBeLessThanOrEqual(1 / 128 + 1e-6);
    expect(server.shard.getPlayerByUid('200')!.state.z).toBeCloseTo(standing.z, 6);
    expect(a.client.getName(seenByA[0]!.id)).toBe('Ben');
  });

  it('bleibt auch bei ruckelnder Bildrate spielbar (update nur alle 120 ms)', async () => {
    const a = drive('100', 'Anna', { intervalMs: 120 });
    await waitUntil(() => a.client.status === 'playing');
    a.input = { ...NEUTRAL, moveZ: 127, yaw: quantizeYaw(Math.PI / 2) };
    await sleep(1500);
    a.input = { ...NEUTRAL };
    await sleep(600);
    const serverState = server.shard.getPlayerByUid('100')!.state;
    expect(serverState.x).toBeGreaterThan(3);
    expect(a.client.predictedState.x).toBeCloseTo(serverState.x, 2);
    expect(a.client.status).toBe('playing');
    expect(telemetry.violations()).toHaveLength(0);
  });

  it('meldet Seite und Eingabegerät an und bekommt die Seite aus dem Ticket zurück', async () => {
    const cop = drive('300', 'Clara', { side: 'police', client: { device: InputDevice.Touch } });
    const robber = drive('400', 'Dana');
    await waitUntil(() => cop.client.status === 'playing' && robber.client.status === 'playing');
    expect(cop.client.faction).toBe(Faction.Police);
    expect(cop.client.resumed).toBe(false);
    expect(robber.client.faction).toBe(Faction.Crew);
    expect(server.shard.getPlayerByUid('300')!.faction).toBe(Faction.Police);
    expect(server.shard.getPlayerByUid('300')!.device).toBe(InputDevice.Touch);
    expect(server.shard.getPlayerByUid('400')!.device).toBe(InputDevice.MouseKeyboard);

    // Der Räuber sieht den Polizisten als Polizisten, mit Slot und Blickwinkel aus dessen Eingabe.
    const pitch = quantizePitch(0.5);
    cop.input = { ...NEUTRAL, pitch, slot: 2, buttons: Button.Aim };
    const rifle = LOADOUTS.police[2]!;
    await waitUntil(() => {
      const seen = robber.client.getRemoteEntities(performance.now())[0];
      return seen !== undefined && unpackLook(seen.look).weapon === rifle;
    });
    await sleep(200);
    const seen = robber.client.getRemoteEntities(performance.now())[0]!;
    // Ein Fremder hat nur ein Handle, weder seine Shard-ID noch einen Namen.
    expect(isHandle(seen.id)).toBe(true);
    expect(seen.id).not.toBe(cop.client.playerId);
    expect(robber.client.getPlayerInfo(seen.id)).toBeUndefined();
    // Die Seite ist kein Datenfeld: Den Polizisten zeigt seine Uniform (Outfit ab 32).
    expect(unpackLook(seen.look)).toMatchObject({ weapon: rifle, loot: 0, hot: false, heat: 0 });
    expect(isPoliceOutfit(unpackLook(seen.look).outfit)).toBe(true);
    expect(seen.status).toBe(PlayerStatus.Alive);
    expect(seen.flags & EntityFlag.Grounded).toBe(EntityFlag.Grounded);
    expect(seen.flags & EntityFlag.Aiming).toBe(EntityFlag.Aiming);
    // Der Blickwinkel anderer kommt in 16 Stufen an: höchstens eine halbe Stufe Abweichung.
    expect(Math.abs(seen.pitch - pitch)).toBeLessThanOrEqual(PITCH_LIMIT / 7 / 2 + 1);

    // Der eigene Zustand kommt vollständig vom Server.
    await waitUntil(() => cop.client.self?.slot === 2);
    expect(cop.client.self).toMatchObject({ health: 100, status: PlayerStatus.Alive, heat: 0 });
    // Nach einem Ruckler der Testmaschine gelten Tasten kurz als losgelassen, deshalb warten.
    await waitUntil(() => server.shard.getPlayerByUid('300')!.buttons === Button.Aim);
    expect(telemetry.violations()).toHaveLength(0);
  });

  it('beantwortet jede Aktion mit einem ActionResult', async () => {
    const results: [number, ActionCode][] = [];
    const a = drive('100', 'Anna', {
      client: { onActionResult: (requestId, code) => results.push([requestId, code]) },
    });
    // Vor der Anmeldung geht nichts raus.
    expect(a.client.sendAction(ActionKind.Respawn)).toBeNull();
    await waitUntil(() => a.client.status === 'playing');
    const first = a.client.sendAction(ActionKind.Respawn);
    // Seit Protokoll 4 sendet der Client keine Aktion, deren a und b nicht zur Art passen: Der
    // Server trennte ihn sonst wegen Protokollfehler.
    expect(a.client.sendAction(ActionKind.Respawn, 7, 9)).toBeNull();
    const second = a.client.sendAction(ActionKind.Respawn);
    expect([first, second]).toEqual([1, 2]);
    await waitUntil(() => results.length === 2);
    // Respawn geht nur nach dem Tod. Die Antwort nennt den Grund, und niemand fliegt raus.
    expect(results).toEqual([
      [1, ActionError.InvalidState],
      [2, ActionError.InvalidState],
    ]);
    await sleep(100);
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

describe('Reconnect über echten WebSocket (M2.md 3.1)', () => {
  it('übergibt die Figur nach einem Verbindungsabbruch der neuen Verbindung, ohne neuen Spawn', async () => {
    const first = drive('500', 'Rena');
    await waitUntil(() => first.client.status === 'playing');
    first.input = {
      ...NEUTRAL,
      moveZ: 127,
      yaw: quantizeYaw(Math.PI / 2),
      buttons: Button.Sprint,
    };
    await sleep(600);
    first.input = { ...NEUTRAL };
    await sleep(300);
    const playerId = first.client.playerId;
    // Die Leitung reißt ab, ohne Rauswurf.
    first.stop();
    await waitUntil(() => server.shard.getPlayerByUid('500')?.connected === false);
    expect(server.shard.playerCount).toBe(1);
    const held = { ...server.shard.getPlayerByUid('500')!.state };
    expect(held.x).toBeGreaterThan(2);
    await sleep(200);

    const second = drive('500', 'Rena');
    await waitUntil(() => second.client.status === 'playing');
    expect(second.client.resumed).toBe(true);
    expect(second.client.playerId).toBe(playerId);
    // Die Figur steht, wo die alte Verbindung sie verlassen hat, nicht am Spawn.
    expect(second.client.predictedState.x).toBeCloseTo(held.x, 3);
    expect(second.client.predictedState.z).toBeCloseTo(held.z, 3);
    await waitUntil(() => second.client.stats.snapshotsReceived > 5);
    second.input = { ...NEUTRAL, moveZ: 127, yaw: quantizeYaw(Math.PI / 2) };
    await waitUntil(() => server.shard.getPlayerByUid('500')!.state.x > held.x + 1);
    expect(server.shard.getPlayerByUid('500')!.connected).toBe(true);
    expect(server.shard.playerCount).toBe(1);
    expect(telemetry.violations()).toHaveLength(0);
  });

  it('übergibt die Figur auch einer zweiten Anmeldung bei noch offener Verbindung', async () => {
    const first = await RawClient.connect({ url });
    first.sendHello(ticket('600', 'Ole'));
    expect(await first.waitFor(() => first.welcome() !== undefined)).toBe(true);
    const second = await RawClient.connect({ url });
    second.sendHello(ticket('600', 'Ole'));
    expect(await second.waitFor(() => second.welcome() !== undefined)).toBe(true);
    expect(await first.waitForClose()).toBe(true);
    expect(first.kick()?.reason).toBe(KickReason.Replaced);
    expect(second.welcome()).toMatchObject({
      resumed: true,
      playerId: first.welcome()!.playerId,
    });
    expect(server.shard.playerCount).toBe(1);
    second.close();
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

  it('sagt einem Client mit alter Protokollversion, dass er veraltet ist', async () => {
    // Ein Hello im Format der Version 1: Opcode, Version, Längenfeld, Ticket (ohne Geräte-Byte).
    const old = await RawClient.connect({ url });
    const oldTicket = new TextEncoder().encode(ticket('alt'));
    const bytes = new Uint8Array(5 + oldTicket.length);
    const view = new DataView(bytes.buffer);
    view.setUint8(0, 0x01);
    view.setUint16(1, 1, true);
    view.setUint16(3, oldTicket.length, true);
    bytes.set(oldTicket, 5);
    old.sendRaw(bytes);
    expect(await old.waitForClose()).toBe(true);
    expect(old.kick()?.reason).toBe(KickReason.BadVersion);

    // Dasselbe mit dem heutigen Format und einer künftigen Versionsnummer
    const future = await RawClient.connect({ url });
    future.sendHello(ticket('neu'), PROTOCOL_VERSION + 1);
    expect(await future.waitForClose()).toBe(true);
    expect(future.kick()?.reason).toBe(KickReason.BadVersion);
    expect(server.shard.playerCount).toBe(0);
  });

  it('nimmt die Seite nur aus dem Ticket: Kein Feld des Clients ändert sie', async () => {
    const raw = await RawClient.connect({ url });
    raw.sendHello(ticket('rob', 'Rob', 'crew'), PROTOCOL_VERSION, InputDevice.Gamepad);
    expect(await raw.waitFor(() => raw.welcome() !== undefined)).toBe(true);
    expect(raw.welcome()!.faction).toBe(Faction.Crew);
    // Ein Cheat-Menü probiert alles durch, was das Protokoll hergibt. Aktionen nur so oft, wie
    // das Zeitbudget für Aktionen am Stück erlaubt (10), sonst verfallen sie ohne Antwort. Seit
    // Protokoll 4 ist die letzte Taschen-ID die höchste gültige Ziel-ID, und a und b einer
    // Aktion sind je Art geprüft (Respawn: beide 0).
    for (let i = 0; i < 20; i++) {
      raw.sendInput({
        buttons: 0xff,
        slot: 3,
        target: BAG_ID_BASE + M4_OBJECTS_PER_KIND - 1,
        viewDelay: 255,
      });
      if (i % 2 === 0) raw.sendAction();
      await sleep(35);
    }
    expect(await raw.waitFor(() => raw.actionResults().length === 10)).toBe(true);
    expect(raw.closed).toBe(false);
    expect(server.shard.getPlayerByUid('rob')!.faction).toBe(Faction.Crew);
    expect(raw.actionResults().every((result) => result.code === ActionError.InvalidState)).toBe(
      true,
    );
    raw.close();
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

  it('lässt das größte echte Ticket durch den Transport und schneidet bei 966 Bytes ab', async () => {
    // Echtes Ticket mit allen Angaben in voller Länge, wie es der API-Server ausstellen kann.
    const full = await RawClient.connect({ url });
    full.sendHello(
      issueTicket({
        uid: '9'.repeat(64),
        name: '🚓'.repeat(32),
        secret: SECRET,
        side: 'police',
        instanceId: 'i'.repeat(128),
      }),
    );
    expect(await full.waitFor(() => full.welcome() !== undefined)).toBe(true);
    expect(full.welcome()!.faction).toBe(Faction.Police);
    full.close();

    // Genau an der Grenze nimmt der Transport die Nachricht noch an (der Shard lehnt das
    // unsinnige Ticket dann ab), ein Byte darüber trennt schon der Transport.
    expect(MAX_CLIENT_MESSAGE_BYTES).toBe(966);
    const atLimit = await RawClient.connect({ url });
    atLimit.sendHello('x'.repeat(MAX_CLIENT_MESSAGE_BYTES - 6));
    expect(await atLimit.waitForClose()).toBe(true);
    expect(atLimit.kick()?.reason).toBe(KickReason.AuthFailed);
    const over = await RawClient.connect({ url });
    over.sendRaw(new Uint8Array(MAX_CLIENT_MESSAGE_BYTES + 1));
    expect(await over.waitForClose()).toBe(true);
    // Vom Transport getrennt: Der Shard hat die Nachricht nie gesehen und nichts geantwortet.
    expect(over.kick()).toBeUndefined();
    expect(over.closeCode).toBe(1009);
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
    // Abgelehnt hat schon der Transport (1009: zu groß), nicht erst der Decoder des Shards.
    // Fiele die Grenze des Transports weg, schlüge diese Prüfung an.
    expect(big.closeCode).toBe(1009);
    expect(big.kick()).toBeUndefined();
    expect(telemetry.violations('malformed')).toHaveLength(0);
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
      expect(player.earlyInputs).toBeGreaterThan(50);
    } else {
      // Bereits wegen des Verstoßes getrennt
      expect(raw.kick()?.reason).toBe(KickReason.Violation);
    }
    raw.close();
  });
});

/** Startet einen zweiten Server mit eigenen Grenzwerten und räumt ihn nach dem Test wieder ab. */
async function withServer(
  options: Partial<GameServerOptions>,
  run: (extra: GameServer, extraTelemetry: MemoryTelemetry) => Promise<void>,
): Promise<void> {
  const extraTelemetry = new MemoryTelemetry();
  const extra = await startGameServer({
    host: '127.0.0.1',
    port: 0,
    path: '/ws',
    sessionSecret: SECRET,
    maxPlayers: 16,
    levelId: GRAYBOX_LEVEL.id,
    allowedOrigins: null,
    requireDiscordTickets: false,
    telemetry: extraTelemetry,
    ...options,
  });
  try {
    await run(extra, extraTelemetry);
  } finally {
    await extra.close();
  }
}

/**
 * Fängt Ausnahmen ab, die sonst den Prozess beenden würden. In Produktion beendet eine solche
 * Ausnahme den Shard und trennt alle Spieler. Der Test soll das als klaren Fehlschlag zeigen.
 */
function captureUncaught(): { errors: unknown[]; restore(): void } {
  const previous = process.listeners('uncaughtException');
  process.removeAllListeners('uncaughtException');
  const errors: unknown[] = [];
  const capture = (error: unknown): void => {
    errors.push(error);
  };
  process.on('uncaughtException', capture);
  return {
    errors,
    restore() {
      process.off('uncaughtException', capture);
      for (const listener of previous) process.on('uncaughtException', listener);
    },
  };
}

async function healthz(port: number): Promise<{ ok: boolean; players: number; tick: number }> {
  const response = await fetch(`http://127.0.0.1:${port}/healthz`);
  expect(response.status).toBe(200);
  return (await response.json()) as { ok: boolean; players: number; tick: number };
}

describe('Angriffe ohne Ticket über echten WebSocket', () => {
  it('übersteht kaputte Frames auf einer Verbindung, die der Shard abgelehnt hat', async () => {
    const uncaught = captureUncaught();
    try {
      // Ohne Warteplatz lehnt der Shard jede neue Verbindung sofort ab. Auch für eine solche
      // Verbindung muss der Transport Fehler abfangen: Sie ist noch offen und kann senden.
      await withServer({ limits: { maxPendingConnections: 0 } }, async (extra) => {
        const sockets: Socket[] = [];
        for (const frame of brokenFrames()) {
          // Einmal sofort nach dem Handshake, einmal etwas später
          const immediate = await rawUpgrade({ port: extra.port });
          immediate.write(frame.bytes);
          const late = await rawUpgrade({ port: extra.port });
          sockets.push(immediate, late);
          await sleep(60);
          late.write(frame.bytes);
        }
        await sleep(300);
        expect(uncaught.errors).toEqual([]);
        const health = await healthz(extra.port);
        expect(health.ok).toBe(true);
        expect(health.tick).toBeGreaterThan(5);
        expect(extra.shard.pendingConnections).toBe(0);
        for (const socket of sockets) socket.destroy();
      });
    } finally {
      uncaught.restore();
    }
  });

  it('übersteht kaputte Frames, wenn alle Warteplätze von stummen Verbindungen belegt sind', async () => {
    const uncaught = captureUncaught();
    try {
      await withServer({ limits: { maxPendingConnections: 3 } }, async (extra) => {
        const silent: Socket[] = [];
        for (let i = 0; i < 3; i++) silent.push(await rawUpgrade({ port: extra.port }));
        await waitUntil(() => extra.shard.pendingConnections === 3);

        // Weitere Verbindungen, die sofort oder etwas später Unsinn schicken
        const attackers: Socket[] = [];
        for (const frame of brokenFrames()) {
          const immediate = await rawUpgrade({ port: extra.port });
          immediate.write(frame.bytes);
          const late = await rawUpgrade({ port: extra.port });
          attackers.push(immediate, late);
          await sleep(60);
          late.write(frame.bytes);
        }
        // Auch die verdrängten Verbindungen sind noch offen und können Unsinn schicken.
        for (const socket of silent) socket.write(brokenFrames()[0]!.bytes);
        await sleep(300);

        expect(uncaught.errors).toEqual([]);
        expect((await healthz(extra.port)).ok).toBe(true);
        expect(extra.shard.pendingConnections).toBeLessThanOrEqual(3);

        // Der Shard nimmt weiter Spieler auf.
        const honest = await RawClient.connect({ url: `ws://127.0.0.1:${extra.port}/ws` });
        honest.sendHello(ticket('nach-dem-angriff'));
        expect(await honest.waitFor(() => honest.welcome() !== undefined)).toBe(true);
        honest.close();
        for (const socket of [...silent, ...attackers]) socket.destroy();
      });
    } finally {
      uncaught.restore();
    }
  });

  it('lässt ehrliche Spieler herein, während ein Angreifer alle Warteplätze besetzt hält', async () => {
    await withServer({ limits: { maxPendingConnections: 8 } }, async (extra) => {
      const sockets: Socket[] = [];
      const open = (): void => {
        rawUpgrade({ port: extra.port }).then(
          (socket) => sockets.push(socket),
          () => undefined,
        );
      };
      // Der Angreifer hält acht stumme Verbindungen und öffnet alle 5 ms eine weitere, um jeden
      // frei werdenden Platz sofort wieder zu belegen. Er braucht dafür kein Ticket.
      for (let i = 0; i < 8; i++) open();
      const refill = setInterval(open, 5);
      try {
        await waitUntil(() => extra.shard.pendingConnections === 8);
        let welcomed = 0;
        for (let i = 0; i < 12; i++) {
          const honest = await RawClient.connect({ url: `ws://127.0.0.1:${extra.port}/ws` });
          honest.sendHello(ticket(`ehrlich-${i}`));
          if (await honest.waitFor(() => honest.welcome() !== undefined, 1000)) welcomed++;
          await sleep(20);
        }
        expect(welcomed).toBe(12);
        expect(extra.shard.playerCount).toBe(12);
        expect(extra.shard.pendingConnections).toBeLessThanOrEqual(8);
      } finally {
        clearInterval(refill);
        for (const socket of sockets) socket.destroy();
      }
    });
  });
});

describe('Server im Rückstand', () => {
  interface SteadyClient {
    kicked: number | null;
    stop(): Promise<void>;
  }

  /** Ehrlicher Client mit fester Uhr in einem eigenen Thread (siehe fixtures/steady-client.mjs). */
  async function startSteadyClient(uid: string, lead: number): Promise<SteadyClient> {
    const worker = new Worker(new URL('./fixtures/steady-client.mjs', import.meta.url), {
      workerData: {
        url,
        lead,
        hello: encodeClientMessage({
          type: 'hello',
          protocolVersion: PROTOCOL_VERSION,
          device: InputDevice.MouseKeyboard,
          ticket: ticket(uid),
        }),
        input: encodeClientMessage({
          type: 'input',
          tick: 1,
          ackTick: 0,
          viewDelay: 48,
          moveX: 0,
          moveZ: 127,
          yaw: 16384,
          pitch: 0,
          buttons: Button.Sprint,
          slot: 0,
          target: 0,
        }),
      },
    });
    const client: SteadyClient = {
      kicked: null,
      stop: async () => {
        await worker.terminate();
      },
    };
    await new Promise<void>((resolve, reject) => {
      worker.once('error', reject);
      worker.on('message', (message: { type: string; reason?: number }) => {
        if (message.type === 'playing') resolve();
        if (message.type === 'kick') client.kicked = message.reason ?? -1;
      });
    });
    return client;
  }

  /** Hält die Ereignisschleife dieses Prozesses an (wie eine lange Garbage Collection). */
  const block = (durationMs: number): void => {
    const until = performance.now() + durationMs;
    while (performance.now() < until) {
      // absichtlich leer
    }
  };

  it('rechnet einem ehrlichen Client den eigenen Stillstand nicht als zu frühe Eingaben an', async () => {
    const steady = await startSteadyClient('fest', 2);
    try {
      await sleep(800);
      const view = server.shard.getPlayerByUid('fest')!;
      expect(view.earlyInputs).toBe(0);
      // Der Prozess steht zweimal fast eine halbe Sekunde, der Client sendet derweil weiter.
      for (let i = 0; i < 2; i++) {
        block(450);
        await sleep(600);
      }
      // Seine Eingaben waren nach der Uhr pünktlich: Nichts davon ist "zu früh", nichts ein Verstoß.
      expect(view.earlyInputs).toBe(0);
      expect(telemetry.violations()).toEqual([]);
      expect(steady.kicked).toBeNull();
      expect(server.shard.getPlayerByUid('fest')).toBeDefined();
    } finally {
      await steady.stop();
    }
  });

  it('liest nach einem langsamen Tick erst die wartenden Eingaben, bevor es Ticks nachholt', async () => {
    const steady = await startSteadyClient('fest', 2);
    try {
      await sleep(800);
      const view = server.shard.getPlayerByUid('fest')!;
      const lateBefore = view.lateInputs;
      // Viermal dauert ein einzelner Tick 200 ms. Die Eingaben für die folgenden Ticks liegen
      // danach schon im Socket. Holt der Server die Ticks nach, ohne sie vorher zu lesen,
      // verfallen sie alle als "zu spät" (vor der Korrektur: drei pro langsamem Tick).
      const shard = server.shard;
      const original = shard.tick.bind(shard);
      let slowTicks = 0;
      let nextSlowAt = shard.currentTick + 5;
      shard.tick = () => {
        if (slowTicks < 4 && shard.currentTick >= nextSlowAt) {
          slowTicks++;
          nextSlowAt = shard.currentTick + 12;
          block(200);
        }
        original();
      };
      await waitUntil(() => slowTicks === 4, 5000);
      await sleep(500);
      expect(telemetry.count('tick_slow')).toBeGreaterThanOrEqual(4);
      expect(view.lateInputs - lateBefore).toBeLessThanOrEqual(4);
      expect(view.earlyInputs).toBe(0);
      expect(telemetry.violations()).toEqual([]);
      expect(steady.kicked).toBeNull();
    } finally {
      await steady.stop();
    }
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
      requireDiscordTickets: false,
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

  it('nimmt mit requireDiscordTickets keine Tickets der Entwickler-Anmeldung an', async () => {
    await withServer({ requireDiscordTickets: true }, async (extra, extraTelemetry) => {
      const extraUrl = `ws://127.0.0.1:${extra.port}/ws`;
      const dev = await RawClient.connect({ url: extraUrl });
      dev.sendHello(ticket('dev:0123456789ab', 'Gast'));
      expect(await dev.waitForClose()).toBe(true);
      expect(dev.kick()?.reason).toBe(KickReason.AuthFailed);
      expect(extraTelemetry.events).toContainEqual(
        expect.objectContaining({ type: 'auth_failed', error: 'not_discord_ticket' }),
      );
      const discord = await RawClient.connect({ url: extraUrl });
      discord.sendHello(
        issueTicket({ uid: '112233445566778899', name: 'Mara', secret: SECRET, instanceId: 'i-1' }),
      );
      expect(await discord.waitFor(() => discord.welcome() !== undefined)).toBe(true);
      discord.close();
    });
  });

  it('antwortet auf /healthz und lehnt andere Pfade ab', async () => {
    const health = await fetch(`http://127.0.0.1:${server.port}/healthz`);
    expect(health.status).toBe(200);
    expect(await health.json()).toMatchObject({ ok: true, players: 0, figures: 0 });
    const other = await fetch(`http://127.0.0.1:${server.port}/admin`);
    expect(other.status).toBe(404);
    await expect(
      RawClient.connect({ url: `ws://127.0.0.1:${server.port}/other` }),
    ).rejects.toThrow();
  });
});
