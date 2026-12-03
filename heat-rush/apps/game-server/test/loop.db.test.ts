/**
 * Abnahme "Loop" (docs/design/M4.md 1.3 Zeile 1, 8.3): echte WebSockets, echte API, echtes
 * PostgreSQL, das echte Kioskviertel. Die Bots kennen nur, was ein Client weiß (NavGrid aus den
 * öffentlichen Level-Daten, alles andere aus den Bytes des Servers).
 *
 * Lauf 1: Ein Räuber bricht Kiosk A auf, nimmt die Beute, hat Heat ≥ 1, ein Polizist wird
 * zugeteilt (Incident), der Räuber extrahiert, das Schließfach zeigt die Stücke, und der Verkauf
 * hebt das Cash um genau den Hehler-Preis. Den Verkauf schickt SellRacer gleichzeitig mit vielen
 * Schlüsseln: Genau einer bucht.
 * Lauf 2: Tankstelle (Heat 2), der Räuber ergibt sich vor dem Polizisten, der ihn festnimmt. Die
 * Beute ist sichergestellt, der Polizist bekommt eine Prämie.
 *
 * Der Server tickt im Gleichschritt mit den Clients (lockstep): schneller als Echtzeit, aber mit
 * jedem Byte über einen echten Socket. Läuft im Vitest-Projekt db.
 */
import { randomUUID } from 'node:crypto';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { LOOP_LEVEL } from '@heatrush/content';
import { PgLedger, verifyLedger } from '@heatrush/ledger';
import { createTestDatabase, type TestDatabase } from '@heatrush/ledger/testing';
import {
  CrimeTargetType,
  EventType,
  PayoutReason,
  PlayerStatus,
  type PayoutEvent,
} from '@heatrush/protocol';
import {
  CopBot,
  CrimeBot,
  FogClient,
  NavGrid,
  apiCall,
  connectWs,
  lockstep,
  sellRace,
  startApiChild,
  uidOfTicket,
  yieldIo,
  type WsLink,
} from '@heatrush/redteam';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { LOOP_SERVER } from '../src/content/loop.server';
import { ClientLedgerQueue } from '../src/ledger/queue';
import { startGameServer, type GameServer } from '../src/server';
import { MemoryTelemetry } from '../src/telemetry';
import { SeededRandom } from '../src/world/random';
import { SECRET } from './helpers';

const HERE = dirname(fileURLToPath(import.meta.url));
const API_DIR = resolve(HERE, '../../api');
const KIOSK_A = LOOP_SERVER.crimeTargets.find((t) => t.type === CrimeTargetType.Kiosk)!.id;
const GAS_TARGET = LOOP_SERVER.crimeTargets.find((t) => t.type === CrimeTargetType.GasStation)!;
const GAS = GAS_TARGET.id;

let db: TestDatabase;
let api: { url: string; stop(): Promise<void> } | null = null;
let server: GameServer | null = null;
let queue: ClientLedgerQueue;
const links: WsLink[] = [];

interface Account {
  uid: string;
  ticket: string;
  session: string;
}

async function login(name: string, side: 'crew' | 'police'): Promise<Account> {
  const reply = await apiCall(api!.url, 'POST', '/api/dev-login', null, { name, side });
  expect(reply.status, JSON.stringify(reply.body)).toBe(200);
  const ticket = String(reply.body.ticket);
  return { uid: uidOfTicket(ticket), ticket, session: String(reply.body.session) };
}

beforeAll(async () => {
  db = await createTestDatabase();
  api = await startApiChild(API_DIR, { secret: SECRET, databaseUrl: db.url, shardId: 'loop' });
  const pg = new PgLedger(db.poolAs('hr_shard'));
  const roundId = await pg.openRound('loop', 'loop-test');
  queue = new ClientLedgerQueue({ client: pg, roundId });
  server = await startGameServer({
    host: '127.0.0.1',
    port: 0,
    path: '/ws',
    sessionSecret: SECRET,
    maxPlayers: 8,
    levelId: LOOP_LEVEL.id,
    allowedOrigins: null,
    requireDiscordTickets: false,
    pvsFile: null,
    visibilityWorker: false,
    autoTick: false,
    telemetry: new MemoryTelemetry(),
    random: new SeededRandom(0x10_0b),
    ledgerQueue: queue,
    heartbeat: () => pg.heartbeat(roundId),
  });
}, 60_000);

afterAll(async () => {
  for (const link of links) link.close();
  await server?.close();
  await api?.stop();
  await db?.drop();
});

/** Ein Server-Tick mit Weitergabe der Buchungen (wie server.ts zwischen zwei Ticks). */
function tick(): void {
  server!.shard.tick();
  server!.shard.pumpLedger();
}

/** Verbindet über einen echten Socket und tickt, bis das Welcome da ist (nach enter). */
async function join(client: FogClient, account: Account): Promise<void> {
  links.push(await connectWs(`ws://127.0.0.1:${server!.port}/ws`, client));
  client.hello(account.ticket);
  for (let i = 0; i < 600 && client.welcome === null; i++) {
    tick();
    await new Promise((done) => setTimeout(done, 2));
  }
  expect(client.welcome, 'Welcome nach der Buchung enter').not.toBeNull();
}

type Driver = [FogClient, string, () => ReturnType<CrimeBot['think']>];

/** Spielt im Gleichschritt, bis done() gilt oder max Ticks vorbei sind. */
async function play(drivers: readonly Driver[], max: number, done: () => boolean): Promise<void> {
  const shard = server!.shard;
  const clients = drivers.map(([client]) => client);
  const uids = new Map(drivers.map(([client, uid]) => [client, uid]));
  let finished = false;
  const stats = await lockstep(
    {
      currentTick: () => shard.currentTick,
      tick,
      received: (client) => {
        const player = shard.getPlayerByUid(uids.get(client)!);
        return !player || player.lastReceivedTick >= client.lastSentTick;
      },
    },
    clients,
    max,
    (next) => {
      if (finished) return false;
      for (const [client, , think] of drivers) {
        if (!client.closed && client.welcome) client.input({ ...think(), tick: next });
      }
      return true;
    },
    () => {
      finished = done();
    },
  );
  expect(stats.late).toBeLessThan(max / 10);
}

async function settleLedger(): Promise<void> {
  for (let i = 0; i < 2000 && queue.inFlight() > 0; i++) {
    tick();
    await yieldIo();
  }
}

describe('Abnahme Loop (1.3)', () => {
  const nav = new NavGrid(LOOP_LEVEL);
  const cop = new FogClient({ keepEvents: true });
  let copAccount: Account;

  it('Lauf 1: Kiosk, Heat, Einsatz, Extraction, Schließfach, Verkauf zum Hehler-Preis', async () => {
    copAccount = await login('Polizist', 'police');
    const robberAccount = await login('Räuber', 'crew');
    const robber = new FogClient({ keepEvents: true });
    await join(cop, copAccount);
    await join(robber, robberAccount);
    const crime = new CrimeBot({ seed: 0x100b, nav, targets: [KIOSK_A], reenter: false });
    const patrol = new CopBot({ seed: 7, nav, seize: false, cuff: false });
    let maxHeat = 0;
    let carried = 0;
    await play(
      [
        [robber, robberAccount.uid, () => crime.think(robber)],
        [cop, copAccount.uid, () => patrol.think(cop)],
      ],
      9000,
      () => {
        maxHeat = Math.max(maxHeat, robber.self.heat);
        carried = Math.max(carried, robber.self.carry.items);
        return robber.self.status === PlayerStatus.Extracted;
      },
    );
    await settleLedger();
    const context = `Räuber ${crime.phase} ${JSON.stringify(crime.stats)}`;
    expect(robber.contents.get(KIOSK_A), context).toBeDefined();
    expect(carried, context).toBeGreaterThanOrEqual(2);
    expect(maxHeat, context).toBeGreaterThanOrEqual(1);
    expect(
      cop.events.some((entry) => entry.event.type === EventType.Incident),
      'Der Polizist wurde zugeteilt',
    ).toBe(true);
    expect(robber.self.status, context).toBe(PlayerStatus.Extracted);
    expect(
      robber.events.some(
        (entry) =>
          entry.event.type === EventType.Payout &&
          (entry.event as PayoutEvent).reason === PayoutReason.Extraction,
      ),
    ).toBe(true);

    // Schließfach: genau die getragenen Stücke.
    const locker = await apiCall(api!.url, 'GET', '/api/locker', robberAccount.session);
    expect(locker.status).toBe(200);
    const items = locker.body.items as { id: string; price: number }[];
    expect(items.length).toBe(carried);
    const before = await apiCall(api!.url, 'GET', '/api/me', robberAccount.session);
    const cashBefore = Number((before.body as { cash?: number }).cash ?? 0);
    const price = items.reduce((sum, item) => sum + item.price, 0);

    // SellRacer: 18 gleichzeitige Verkäufe derselben Stücke (Limit 20 Schreibzugriffe pro
    // Minute), davon 4 mit demselben Schlüssel. Genau ein Verkauf bucht.
    const race = await sellRace(
      api!.url,
      robberAccount.session,
      Number(locker.body.period),
      items.map((item) => item.id),
      () => randomUUID(),
      18,
    );
    const sold = race.bodies.filter((_, i) => race.statuses[i] === 200) as { cash: number }[];
    // Antworten mit dem geteilten Schlüssel sind dieselbe Buchung: gleicher Erlös.
    expect(
      new Set(sold.map((body) => JSON.stringify(body))).size,
      JSON.stringify(race.statuses),
    ).toBe(1);
    expect(race.statuses.every((status) => status === 200 || status === 409)).toBe(true);
    expect(sold[0]?.cash).toBe(price);
    const after = await apiCall(api!.url, 'GET', '/api/me', robberAccount.session);
    expect(Number((after.body as { cash?: number }).cash ?? 0) - cashBefore).toBe(price);
    const states = await db.pool.query<{ state: string; n: number }>(
      "SELECT state, count(*)::int AS n FROM items WHERE state <> 'in_play' GROUP BY state",
    );
    expect(states.rows).toEqual([{ state: 'sold', n: carried }]);
  }, 180_000);

  it('Lauf 2: Tankstelle, Ergeben, Festnahme, Sicherstellung und Prämie', async () => {
    const robberAccount = await login('Räuber Zwei', 'crew');
    const robber = new FogClient({ keepEvents: true });
    await join(robber, robberAccount);
    const gas = GAS_TARGET;
    const crime = new CrimeBot({
      seed: 0x200b,
      nav,
      targets: [GAS],
      surrenderChance: 1,
      extractChance: 0,
      reenter: false,
    });
    // Der Polizist wartet vor der Tankstelle und nimmt fest, wer sich ergibt.
    const officer = new CopBot({
      seed: 9,
      nav,
      seize: true,
      cuff: true,
      home: { x: gas.position[0] + 3, z: gas.position[2] + 4 },
    });
    // Nur Auszahlungen aus diesem Lauf.
    const seen = cop.events.length;
    const payouts = (): PayoutEvent[] =>
      cop.events
        .slice(seen)
        .map((entry) => entry.event)
        .filter((event): event is PayoutEvent => event.type === EventType.Payout);
    let carried = 0;
    let surrendered = false;
    const drivers: Driver[] = [
      [robber, robberAccount.uid, () => crime.think(robber)],
      [cop, copAccount.uid, () => officer.think(cop)],
    ];
    await play(drivers, 12_000, () => {
      carried = Math.max(carried, robber.self.carry.items);
      surrendered ||= robber.self.status === PlayerStatus.Surrendered;
      return payouts().length > 0 && robber.self.status === PlayerStatus.Jailed;
    });
    await settleLedger();
    // Ergebnisse, die gerade gebucht wurden, kommen im nächsten Tick als Ereignis an.
    await play(drivers, 5, () => false);
    const context = `Räuber ${crime.phase} ${JSON.stringify(crime.stats)}, Polizist ${JSON.stringify(officer.stats)}`;
    expect(carried, context).toBeGreaterThanOrEqual(1);
    expect(surrendered, context).toBe(true);
    expect(robber.self.status, context).toBe(PlayerStatus.Jailed);
    const arrest = payouts().find((event) => event.reason === PayoutReason.Arrest);
    expect(arrest, `${context}, Auszahlungen ${JSON.stringify(payouts())}`).toBeDefined();
    expect(arrest?.cash ?? 0).toBeGreaterThan(0);
    const seized = await db.pool.query<{ n: number }>(
      "SELECT count(*)::int AS n FROM items WHERE state = 'seized'",
    );
    expect(seized.rows[0]?.n).toBe(carried);
    // Das Konto des Polizisten zeigt genau die gemeldeten Auszahlungen (Prämie, Sicherstellung).
    const me = await apiCall(api!.url, 'GET', '/api/me', copAccount.session);
    const paid = payouts().reduce((sum, event) => sum + event.cash, 0);
    expect(Number((me.body as { cash?: number }).cash ?? 0)).toBe(paid);
    const report = await verifyLedger(db.pool);
    expect(report.problems).toEqual([]);
  }, 180_000);
});
