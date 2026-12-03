// API gegen echtes PostgreSQL 16 (docs/design/M4.md 5.1 bis 5.5, Abschnitt 7 „Hehler“ und „API“).
// Die API bucht mit der Rolle hr_api, der nachgestellte Shard mit hr_shard: So prüft der Test auch,
// dass die Rechte der API für jede Route und den Job abortStaleRounds reichen.
import { randomUUID } from 'node:crypto';
import { fencePeriod, fencePrice, PgLedger, verifyLedger } from '@heatrush/ledger';
import { createTestDatabase, type TestDatabase } from '@heatrush/ledger/testing';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { LedgerJobs, PgRoundDirectory, ROUND_SECONDS, type JobLog } from '../src/index';
import { call, devApp, devLogin, FakeClock, ShardDriver, type Login } from './economy-helpers';
import { closeApps, type TestApp } from './helpers';

let db: TestDatabase;
// Eine Uhr für die ganze Datei, die nur vorwärts läuft: Runden früherer Tests werden so nie jünger.
const clock = new FakeClock();
let apiLedger: PgLedger;
let shardLedger: PgLedger;

beforeAll(async () => {
  db = await createTestDatabase({ max: 4 });
  // Faktor 1,0: Der Hehlerpreis ist der Grundwert, die Erwartungen bleiben lesbar.
  const options = { clock: clock.now, random: () => 10_000 };
  apiLedger = new PgLedger(db.poolAs('hr_api', 8), options);
  shardLedger = new PgLedger(db.poolAs('hr_shard', 4), options);
}, 60_000);

afterAll(async () => {
  await closeApps();
  await db?.drop();
});

function app(shardId: string | null = null): TestApp {
  return devApp({
    ledger: apiLedger,
    rounds: new PgRoundDirectory(apiLedger.pool, shardId),
    now: clock.now,
  });
}

async function shard(shardId = `shard-${randomUUID().slice(0, 8)}`): Promise<ShardDriver> {
  return new ShardDriver(shardLedger, await shardLedger.openRound(shardId, 'test'));
}

const sellBody = (itemIds: string[]) => ({
  idem: randomUUID(),
  period: fencePeriod(clock.ms),
  item_ids: itemIds,
});

describe('Loop über HTTP mit PostgreSQL', () => {
  it('Extraction im Shard, Schließfach, Verkauf um genau den Hehlerpreis', async () => {
    const test = app();
    const alice = await devLogin(test, { name: 'Alice' });
    const ids = await (await shard()).lockerFor(alice.uid, [450, 300, 1200]);

    const locker = await call(test, alice.session, 'GET', '/api/locker');
    expect(locker.statusCode).toBe(200);
    const items = locker.json<{ items: { id: string; price: number }[] }>().items;
    expect(items.map((i) => i.id).sort()).toEqual([...ids].sort());
    const prices = items.reduce((sum, item) => sum + item.price, 0);
    expect(prices).toBe(fencePrice(450, 10_000) + 300 + 1200);

    const sold = await call(test, alice.session, 'POST', '/api/fence/sell', sellBody(ids));
    expect(sold.statusCode).toBe(200);
    expect(sold.json()).toEqual({ sold: 3, cash: prices, balance: prices });
    const me = await call(test, alice.session, 'GET', '/api/me');
    expect(me.json()).toMatchObject({ name: 'Alice', cash: prices, in_city: false });
    expect((await verifyLedger(db.pool)).ok).toBe(true);
  });
});

describe('Gleichzeitigkeit (Abschnitt 7 „Hehler“ und „API“)', () => {
  it('50 parallele Verkäufe desselben Items buchen einmal', async () => {
    const test = app();
    const alice = await devLogin(test);
    const [id] = await (await shard()).lockerFor(alice.uid, [800]);
    const responses = await Promise.all(
      Array.from({ length: 50 }, () =>
        call(test, alice.session, 'POST', '/api/fence/sell', sellBody([id ?? ''])),
      ),
    );
    const status = (code: number) => responses.filter((r) => r.statusCode === code);
    // 20 Schreibanfragen pro Minute erreichen die Datenbank, genau eine davon verkauft.
    expect(status(200)).toHaveLength(1);
    expect(status(409)).toHaveLength(19);
    expect(status(409).every((r) => r.json<{ error: string }>().error === 'conflict')).toBe(true);
    expect(status(429)).toHaveLength(30);
    expect(await apiLedger.balance(await accountOf(alice))).toBe(800);
    expect((await verifyLedger(db.pool)).ok).toBe(true);
  });

  it('20 parallele Käufe mit Guthaben für genau einen', async () => {
    const test = app();
    const alice = await devLogin(test);
    const ids = await (await shard()).lockerFor(alice.uid, [150]);
    const account = await accountOf(alice);
    // Guthaben 150: genau eine Ladung.
    const sold = await apiLedger.sell(account, randomUUID(), fencePeriod(clock.ms), ids);
    expect(sold).toMatchObject({ ok: true, balance: 150 });
    const responses = await Promise.all(
      Array.from({ length: 20 }, () =>
        call(test, alice.session, 'POST', '/api/shop/buy', {
          idem: randomUUID(),
          sku: 'tool.prybar.charge',
          qty: 1,
        }),
      ),
    );
    const ok = responses.filter((r) => r.statusCode === 200);
    expect(ok).toHaveLength(1);
    expect(ok[0]?.json()).toEqual({
      balance: 0,
      inventory: [{ sku: 'tool.prybar.charge', qty: 1 }],
    });
    const rest = responses.filter((r) => r.statusCode !== 200);
    expect(rest.map((r) => r.json<{ error: string }>().error)).toEqual(
      Array.from({ length: 19 }, () => 'insufficient'),
    );
    expect(await apiLedger.balance(account)).toBe(0);
    expect((await verifyLedger(db.pool)).ok).toBe(true);
  });

  it('dieselbe idem parallel: ein Kauf, alle Antworten gleich', async () => {
    const test = app();
    const alice = await devLogin(test);
    const ids = await (await shard()).lockerFor(alice.uid, [1000]);
    await apiLedger.sell(await accountOf(alice), randomUUID(), fencePeriod(clock.ms), ids);
    const idem = randomUUID();
    const responses = await Promise.all(
      Array.from({ length: 10 }, () =>
        call(test, alice.session, 'POST', '/api/shop/buy', {
          idem,
          sku: 'tool.prybar.charge',
          qty: 2,
        }),
      ),
    );
    for (const r of responses) {
      expect(r.statusCode).toBe(200);
      expect(r.json()).toEqual({
        balance: 700,
        inventory: [{ sku: 'tool.prybar.charge', qty: 2 }],
      });
    }
  });
});

describe('Runde aus rounds und round_players', () => {
  it('nach Minute 25 nur Teilnehmer, Seite fest, /api/me mit Restzeit', async () => {
    const shardId = `join-${randomUUID().slice(0, 8)}`;
    const round = await shard(shardId);
    const test = app(shardId);
    clock.advance((ROUND_SECONDS.joinUntil + 1) * 1000);
    // Die Runde soll trotz der vorgespulten Uhr leben: Lebenszeichen wie vom Shard.
    expect(await shardLedger.heartbeat(round.roundId)).toBe('ok');
    const alice = await devLogin(test);
    const bob = await devLogin(test);
    await round.enter(bob.uid, 'police');
    const endsIn = ROUND_SECONDS.length - ROUND_SECONDS.joinUntil - 1;

    const closed = await call(test, alice.session, 'POST', '/api/join', { side: 'crew' });
    expect(closed.statusCode).toBe(409);
    expect(closed.json()).toEqual({ error: 'round_closed', retry_in_s: endsIn });
    expect(
      (await call(test, bob.session, 'POST', '/api/join', { side: 'police' })).statusCode,
    ).toBe(200);
    expect((await call(test, bob.session, 'POST', '/api/join', { side: 'crew' })).json()).toEqual({
      error: 'side_locked',
    });
    const me = await call(test, bob.session, 'GET', '/api/me');
    expect(me.json()).toMatchObject({
      in_city: true,
      round: { phase: 'running', joinable: true, ends_in_s: endsIn, side: 'police' },
    });
    // Ein anderer Shard kennt diese Runde nicht: Dann entscheidet nur der Shard selbst.
    const other = app('anderer-shard');
    const carol = await devLogin(other);
    expect(
      (await call(other, carol.session, 'POST', '/api/join', { side: 'crew' })).statusCode,
    ).toBe(200);
  });
});

describe('Job abortStaleRounds (5.5)', () => {
  it('bricht abgestürzte Runden ab, entschädigt jeden einmal und lässt lebende Runden stehen', async () => {
    const test = app();
    const alice = await devLogin(test);
    const bob = await devLogin(test);
    const crashed = await shard();
    const aliceAccount = await crashed.enter(alice.uid, 'crew');
    await crashed.enter(bob.uid, 'police');
    const [carried] = await crashed.loot(aliceAccount, [900]);
    clock.advance(61_000);
    const alive = await shard();

    const lines: object[] = [];
    const log: JobLog = {
      info: (obj) => void lines.push(obj),
      warn: (obj) => void lines.push(obj),
      error: (obj) => void lines.push(obj),
    };
    const jobs = new LedgerJobs(apiLedger, log, clock.now);
    expect(await jobs.abortStaleRounds()).toBeGreaterThanOrEqual(1);
    expect(await jobs.abortStaleRounds()).toBe(0);
    expect(lines).toContainEqual(expect.objectContaining({ type: 'rounds_aborted' }));

    const state = async (sql: string, params: unknown[]) =>
      (await db.pool.query<{ state: string }>(sql, params)).rows[0]?.state;
    expect(await state('SELECT state FROM rounds WHERE id = $1', [crashed.roundId])).toBe(
      'aborted',
    );
    expect(await state('SELECT state FROM rounds WHERE id = $1', [alive.roundId])).toBe('running');
    // Getragene Beute verfällt für alle, niemand bekommt sie ins Schließfach.
    expect(await state('SELECT state FROM items WHERE id = $1', [carried])).toBe('void');
    for (const login of [alice, bob]) {
      const me = await call(test, login.session, 'GET', '/api/me');
      expect(me.json()).toMatchObject({
        cash: 500,
        in_city: false,
        notices: [{ kind: 'compensation', cash: 500 }],
      });
    }
    expect(await jobs.verify()).toBe(true);
  });
});

async function accountOf(login: Login): Promise<number> {
  const r = await db.pool.query<{ id: string }>('SELECT id FROM accounts WHERE discord_uid = $1', [
    login.uid,
  ]);
  return Number(r.rows[0]?.id);
}
