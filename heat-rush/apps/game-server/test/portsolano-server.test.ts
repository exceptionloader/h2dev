import { PORT_SOLANO, PORT_SOLANO_MARKS, levelHashOf } from '@heatrush/content';
import { Button, PlayerStatus } from '@heatrush/protocol';
import { RawClient } from '@heatrush/redteam';
import { issueTicket, type TicketSide } from '@heatrush/session';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  PORT_SOLANO_PVS_FILE,
  ensurePortSolanoPvs,
  portSolanoTilesDir,
} from '../../../tools/bots/src/portsolano';
import {
  MemoryTelemetry,
  SeededRandom,
  WorkerVisibility,
  startGameServer,
  type GameServer,
  type HeatSystem,
  type InterestSystem,
  type LifecycleSystem,
  type Player,
} from '../src/index';
import { CUFFED_TICKS, CUFF_HOLD_TICKS } from '../src/systems/arrest';
import { SECRET } from './helpers';

/**
 * Port Solano startet als echter Server (docs/design/M5.md 1.3 und 9, OFFEN.md M5-A): Level 4
 * mit Kacheln aus map:build, gebackener Tabelle und dem echten Sichtbarkeits-Worker, der seine
 * Welt selbst aus TILES_DIR baut. Ohne das bleiben bots:drive --url, perf:load und der
 * Rauchtest auf Port Solano blockiert.
 *
 * Die Ticks laufen von Hand (autoTick: false), mit einer kurzen Pause dazwischen, damit der
 * Worker rechnen kann und die Nachrichten der Sockets ankommen.
 */

let server: GameServer;
const clients: RawClient[] = [];

const pause = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

beforeAll(async () => {
  const tilesDir = portSolanoTilesDir();
  // Bäckt nur, wenn die Tabelle fehlt oder nicht mehr zu Karte und Server-Daten passt.
  ensurePortSolanoPvs();
  server = await startGameServer({
    host: '127.0.0.1',
    port: 0,
    path: '/ws',
    sessionSecret: SECRET,
    maxPlayers: 8,
    levelId: PORT_SOLANO.id,
    allowedOrigins: null,
    requireDiscordTickets: false,
    telemetry: new MemoryTelemetry(),
    pvsFile: PORT_SOLANO_PVS_FILE,
    tilesDir,
    visibilityWorker: true,
    autoTick: false,
    random: new SeededRandom(0x4e0),
  });
}, 120_000);

afterAll(async () => {
  for (const client of clients) client.close();
  await server?.close();
});

/** Ein Tick mit Pause davor: Eingaben und Ergebnisse des Workers kommen asynchron. */
async function tick(count = 1): Promise<void> {
  for (let i = 0; i < count; i++) {
    await pause(2);
    server.shard.tick();
    server.shard.pumpLedger();
  }
}

/** Wartet tickend, bis die Bedingung gilt. */
async function tickUntil(condition: () => boolean, limit = 300): Promise<boolean> {
  for (let i = 0; i < limit && !condition(); i++) await tick();
  return condition();
}

async function join(uid: string, side: TicketSide): Promise<{ client: RawClient; player: Player }> {
  const client = await RawClient.connect({ url: `ws://127.0.0.1:${server.port}/ws` });
  clients.push(client);
  client.sendHello(issueTicket({ uid, name: uid, secret: SECRET, side }));
  expect(await tickUntil(() => server.shard.getPlayerByUid(uid) !== undefined)).toBe(true);
  expect(await client.waitFor(() => client.welcome() !== undefined)).toBe(true);
  return { client, player: server.shard.getPlayerByUid(uid)! };
}

/**
 * Sendet eine Eingabe für den nächsten Tick über den Socket und wartet, bis der Server sie hat.
 * So zählt eine Haltezeit tick-genau, ohne dass der Test auf die Uhr angewiesen ist.
 */
async function inputFor(
  client: RawClient,
  player: Player,
  fields: { buttons?: number; target?: number },
): Promise<void> {
  const next = server.shard.currentTick + 1;
  client.sendInput({ ...fields, tick: next });
  for (let i = 0; i < 500 && player.lastReceivedTick < next; i++) await pause(1);
  expect(player.lastReceivedTick).toBe(next);
}

describe('Port Solano als Server (Level 4)', () => {
  it('startet mit Kacheln, Tabelle und echtem Worker und meldet sich gesund', async () => {
    expect(server.shard.world.visibility).toBeInstanceOf(WorkerVisibility);
    const response = await fetch(`http://127.0.0.1:${server.port}/healthz`);
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ ok: true, players: 0 });
  });

  it('nimmt einen Spieler über WebSocket auf: Welcome nennt Level 4 und den Hash von Port Solano', async () => {
    const { client } = await join('besucher', 'crew');
    const welcome = client.welcome()!;
    expect(welcome.levelId).toBe(4);
    expect(welcome.levelHash).toBe(levelHashOf(PORT_SOLANO));
    expect(welcome.levelHash).not.toBe(0);
    await tick(3);
    expect(client.latestSnapshot()).toBeDefined();
    const health = (await (await fetch(`http://127.0.0.1:${server.port}/healthz`)).json()) as {
      players: number;
    };
    expect(health.players).toBe(1);
  }, 30_000);

  it('setzt einen Verhafteten in eine Zelle des PSPD-Hauptquartiers, nicht an einen Spawn', async () => {
    const cop = await join('streife', 'police');
    const robber = await join('taeter', 'crew');
    // Vor der Wache auf offener Straße, 1,5 m auseinander (Testabkürzung statt hinlaufen).
    const spawn = PORT_SOLANO.spawns.find((s) => s.side === 'police')!;
    const [x, y, z] = spawn.position;
    cop.player.state = { x, y, z, vx: 0, vy: 0, vz: 0, flags: 0 };
    robber.player.state = { x: x + 1.5, y, z, vx: 0, vy: 0, vz: 0, flags: 0 };
    const world = server.shard.world;
    world.system<HeatSystem>('heat').setHeat(robber.player, 1);
    expect(world.system<LifecycleSystem>('lifecycle').stun(robber.player, 600)).toBe(true);
    // Der Polizist bekommt den Räuber erst, wenn der Worker die Sichtlinie gerechnet hat.
    const interest = world.system<InterestSystem>('interest');
    expect(await tickUntil(() => interest.handleOf(cop.player, robber.player) !== 0)).toBe(true);

    for (let i = 0; i < CUFF_HOLD_TICKS + CUFFED_TICKS + 2; i++) {
      const target = interest.handleOf(cop.player, robber.player);
      await inputFor(cop.client, cop.player, { buttons: Button.Interact, target });
      await inputFor(robber.client, robber.player, {});
      await tick();
      if (robber.player.comp.life.status === PlayerStatus.Jailed) break;
    }
    expect(robber.player.comp.life.status).toBe(PlayerStatus.Jailed);
    const cells = PORT_SOLANO_MARKS.jailCells;
    expect(cells.length).toBeGreaterThan(0);
    const { state } = robber.player;
    const cell = cells.find(
      (c) =>
        c.position[0] === Math.fround(state.x) &&
        c.position[1] === Math.fround(state.y) &&
        c.position[2] === Math.fround(state.z),
    );
    expect(cell).toBeDefined();
    expect(robber.player.yaw).toBe(cell!.yaw & 0xffff);
    expect(robber.player.detached).toBe(true);
    // Weit weg vom Spawn der Polizei: Die Zelle liegt im Zellentrakt der Wache.
    expect(Math.hypot(state.x - x, state.z - z)).toBeGreaterThan(5);
  }, 60_000);
});
