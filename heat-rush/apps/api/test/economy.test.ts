// Routen aus docs/design/M4.md 5.2 mit MemoryLedger: Schließfach, Hehler, Laden, Beitritt und die
// Zeilen „Hehler“ und „API“ aus Abschnitt 7. Gleichzeitigkeit gegen echtes PostgreSQL steht in
// economy.db.test.ts.
import { randomUUID } from 'node:crypto';
import { fencePeriod, fencePrice, MemoryLedger, SHOP_OFFERS } from '@heatrush/ledger';
import { verifyTicket } from '@heatrush/session';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { API_LIMITS, ROUND_SECONDS, type RoundDirectory, type RoundRecord } from '../src/index';
import { ROUND } from '../../../packages/sim/src/round';
import { TICK_RATE } from '../../../packages/protocol/src/constants';
import { call, devApp, devLogin, FakeClock, ShardDriver, type Login } from './economy-helpers';
import { closeApps, SECRET, type TestApp } from './helpers';

const FACTOR_BP = 9000;

let clock: FakeClock;
let ledger: MemoryLedger;
let test: TestApp;

beforeEach(() => {
  clock = new FakeClock();
  ledger = new MemoryLedger({ clock: clock.now, random: () => FACTOR_BP });
  test = devApp({ ledger, now: clock.now });
});

afterEach(async () => {
  await closeApps();
});

async function shard(): Promise<ShardDriver> {
  return new ShardDriver(ledger, await ledger.openRound('shard-test', 'test'));
}

const sell = (login: Login, itemIds: string[], extra: object = {}, idem = randomUUID()) =>
  call(test, login.session, 'POST', '/api/fence/sell', {
    idem,
    period: fencePeriod(clock.ms),
    item_ids: itemIds,
    ...extra,
  });

const buy = (login: Login, sku: string, qty: number, idem = randomUUID()) =>
  call(test, login.session, 'POST', '/api/shop/buy', { idem, sku, qty });

describe('Schließfach und Hehler', () => {
  it('zeigt extrahierte Items mit dem Hehlerpreis der Periode, nichts von anderen', async () => {
    const alice = await devLogin(test, { name: 'Alice' });
    const bob = await devLogin(test, { name: 'Bob' });
    const round = await shard();
    const ids = await round.lockerFor(alice.uid, [300, 1000]);
    await round.lockerFor(bob.uid, [500]);

    const response = await call(test, alice.session, 'GET', '/api/locker');
    expect(response.statusCode).toBe(200);
    expect(response.headers['cache-control']).toBe('no-store');
    const body = response.json<{
      period: number;
      expires_in_s: number;
      items: { id: string; type: number; base_value: number; price: number }[];
      inventory: unknown[];
    }>();
    expect(body.period).toBe(fencePeriod(clock.ms));
    expect(body.expires_in_s).toBeGreaterThan(0);
    expect(body.expires_in_s).toBeLessThanOrEqual(1800);
    expect(body.items.map((item) => item.id).sort()).toEqual([...ids].sort());
    for (const item of body.items) {
      expect(Object.keys(item).sort()).toEqual(['base_value', 'id', 'price', 'type']);
      expect(item.price).toBe(fencePrice(item.base_value, FACTOR_BP));
    }
    expect(body.inventory).toEqual([]);
  });

  it('der Verkauf erhöht das Cash-Konto um genau den Hehlerpreis', async () => {
    const alice = await devLogin(test);
    const ids = await (await shard()).lockerFor(alice.uid, [300, 1000, 457]);
    const expected = [300, 1000, 457].reduce((sum, v) => sum + fencePrice(v, FACTOR_BP), 0);

    const response = await sell(alice, ids);
    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({ sold: 3, cash: expected, balance: expected });

    const me = await call(test, alice.session, 'GET', '/api/me');
    expect(me.json<{ cash: number }>().cash).toBe(expected);
    const locker = await call(test, alice.session, 'GET', '/api/locker');
    expect(locker.json<{ items: unknown[] }>().items).toEqual([]);
  });

  it('dasselbe Item zweimal: der zweite Verkauf ist conflict, das Konto wächst einmal', async () => {
    const alice = await devLogin(test);
    const [id] = await (await shard()).lockerFor(alice.uid, [500]);
    expect((await sell(alice, [id ?? ''])).statusCode).toBe(200);
    const again = await sell(alice, [id ?? '']);
    expect(again.statusCode).toBe(409);
    expect(again.json()).toEqual({ error: 'conflict' });
    const me = await call(test, alice.session, 'GET', '/api/me');
    expect(me.json<{ cash: number }>().cash).toBe(fencePrice(500, FACTOR_BP));
  });

  it('Wiederholung mit derselben idem liefert dasselbe Ergebnis, anderer Inhalt ist key_reuse', async () => {
    const alice = await devLogin(test);
    const ids = await (await shard()).lockerFor(alice.uid, [400, 600]);
    const idem = randomUUID();
    const first = await sell(alice, [ids[0] ?? ''], {}, idem);
    // Netzfehler beim Client: Er wiederholt dieselbe Anfrage mit derselben idem.
    const retry = await sell(alice, [ids[0] ?? ''], {}, idem);
    expect(first.statusCode).toBe(200);
    expect(retry.statusCode).toBe(200);
    expect(retry.json()).toEqual(first.json());
    // Alter Schlüssel mit neuem Inhalt: abgelehnt, nichts gebucht.
    const reuse = await sell(alice, [ids[1] ?? ''], {}, idem);
    expect(reuse.statusCode).toBe(409);
    expect(reuse.json()).toEqual({ error: 'key_reuse' });
    const locker = await call(test, alice.session, 'GET', '/api/locker');
    expect(locker.json<{ items: { id: string }[] }>().items.map((i) => i.id)).toEqual([ids[1]]);
  });

  it('Schlüssel gelten pro Konto: dieselbe idem eines anderen Kontos ist ein neuer Verkauf', async () => {
    const alice = await devLogin(test);
    const bob = await devLogin(test);
    const round = await shard();
    const a = await round.lockerFor(alice.uid, [300]);
    const b = await round.lockerFor(bob.uid, [700]);
    const idem = randomUUID();
    expect((await sell(alice, a, {}, idem)).json()).toMatchObject({ sold: 1 });
    expect((await sell(bob, b, {}, idem)).json()).toMatchObject({
      sold: 1,
      cash: fencePrice(700, FACTOR_BP),
    });
  });

  it('fremde und noch getragene Beute lässt sich nicht verkaufen, auch nicht gemischt', async () => {
    const alice = await devLogin(test);
    const bob = await devLogin(test);
    const round = await shard();
    const own = await round.lockerFor(alice.uid, [300]);
    const foreign = await round.lockerFor(bob.uid, [900]);
    const bobAccount = await round.enter(bob.uid);
    const carried = await round.loot(bobAccount, [800]);
    // Bob ist wieder in der Stadt: Seine Items im Umlauf gehören niemandem außerhalb des Shards.
    for (const ids of [foreign, carried, [...own, ...foreign], [randomUUID()]]) {
      const response = await sell(alice, ids);
      expect(response.statusCode).toBe(409);
      expect(response.json()).toEqual({ error: 'conflict' });
    }
    // Alles oder nichts: Alices eigenes Item liegt noch im Schließfach.
    const locker = await call(test, alice.session, 'GET', '/api/locker');
    expect(locker.json<{ items: { id: string }[] }>().items.map((i) => i.id)).toEqual(own);
    expect((await call(test, alice.session, 'GET', '/api/me')).json()).toMatchObject({ cash: 0 });
  });

  it('nach dem Periodenwechsel gilt der alte Preis nicht mehr: price_changed', async () => {
    // Kurz vor dem Ende einer Periode anmelden: Die Sitzung gilt 30 Minuten, eine Periode auch.
    clock.ms = (fencePeriod(clock.ms) + 1) * 1800 * 1000 - 60_000;
    const alice = await devLogin(test);
    const ids = await (await shard()).lockerFor(alice.uid, [300]);
    const period = fencePeriod(clock.ms);
    // Bis zum Ende der Periode vorspulen.
    clock.ms = (period + 1) * 1800 * 1000;
    const stale = await sell(alice, ids, { period });
    expect(stale.statusCode).toBe(409);
    expect(stale.json()).toEqual({ error: 'price_changed' });
    const locker = await call(test, alice.session, 'GET', '/api/locker');
    expect(locker.json<{ period: number }>().period).toBe(period + 1);
    expect((await sell(alice, ids, { period: period + 1 })).statusCode).toBe(200);
  });

  it('in der Stadt sind Verkaufen und Kaufen gesperrt (in_city)', async () => {
    const alice = await devLogin(test);
    const round = await shard();
    const ids = await round.lockerFor(alice.uid, [300]);
    await round.enter(alice.uid);
    const me = await call(test, alice.session, 'GET', '/api/me');
    expect(me.json<{ in_city: boolean }>().in_city).toBe(true);
    expect((await sell(alice, ids)).json()).toEqual({ error: 'in_city' });
    const charge = await buy(alice, 'tool.prybar.charge', 1);
    expect(charge.statusCode).toBe(409);
    expect(charge.json()).toEqual({ error: 'in_city' });
  });

  it('lehnt jede Anfrage außerhalb des Schemas ab, auch mit Preis oder Betrag', async () => {
    const alice = await devLogin(test);
    const ids = await (await shard()).lockerFor(alice.uid, [300]);
    const id = ids[0] ?? '';
    const period = fencePeriod(clock.ms);
    const bad: object[] = [
      { idem: randomUUID(), period, item_ids: ids, price: 99_999 },
      { idem: randomUUID(), period, item_ids: ids, cash: 1 },
      { idem: randomUUID(), period, item_ids: ids, account: 1 },
      { idem: randomUUID(), period, item_ids: [] },
      { idem: randomUUID(), period, item_ids: [id, id] },
      { idem: randomUUID(), period, item_ids: Array.from({ length: 51 }, () => randomUUID()) },
      { idem: randomUUID(), period, item_ids: ['kein-uuid'] },
      { idem: randomUUID(), period, item_ids: [id.toUpperCase()] },
      { idem: randomUUID(), period: -1, item_ids: ids },
      { idem: randomUUID(), period: 1.5, item_ids: ids },
      { idem: randomUUID(), period: String(period), item_ids: ids },
      { idem: 'abc', period, item_ids: ids },
      { period, item_ids: ids },
      { idem: randomUUID(), item_ids: ids },
    ];
    for (const payload of bad) {
      const response = await call(test, alice.session, 'POST', '/api/fence/sell', payload);
      expect(response.statusCode, JSON.stringify(payload).slice(0, 80)).toBe(400);
      expect(response.json()).toEqual({ error: 'bad_request' });
    }
    for (const payload of [
      { idem: randomUUID(), sku: 'tool.prybar', qty: 0 },
      { idem: randomUUID(), sku: 'tool.prybar', qty: 11 },
      { idem: randomUUID(), sku: 'tool.prybar', qty: 1, price: 1 },
      { idem: randomUUID(), sku: 'gold', qty: 1 },
      { idem: randomUUID(), sku: 'tool.prybar', qty: '1' },
    ]) {
      const response = await call(test, alice.session, 'POST', '/api/shop/buy', payload);
      expect(response.statusCode, JSON.stringify(payload)).toBe(400);
    }
    for (const url of ['/api/me?account=2', '/api/locker?account=2', '/api/shop?x=1']) {
      expect((await call(test, alice.session, 'GET', url)).statusCode, url).toBe(400);
    }
    // Nichts davon hat etwas gebucht.
    expect((await call(test, alice.session, 'GET', '/api/me')).json()).toMatchObject({ cash: 0 });
  });
});

describe('Laden', () => {
  it('nennt Preise und Höchstmengen nur aus dem Server', async () => {
    const alice = await devLogin(test);
    const response = await call(test, alice.session, 'GET', '/api/shop');
    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({
      offers: [
        { sku: 'tool.prybar', price: SHOP_OFFERS['tool.prybar'].price, max_qty: 1 },
        { sku: 'tool.prybar.charge', price: SHOP_OFFERS['tool.prybar.charge'].price, max_qty: 10 },
        // Seit M5 (docs/design/M5.md 5.1): eigene Fahrzeuge, je Modell eines.
        { sku: 'vehicle.compact', price: 2500, max_qty: 1 },
        { sku: 'vehicle.sedan', price: 6000, max_qty: 1 },
      ],
    });
  });

  it('Fahrzeuge: je Modell eines, nur mit Guthaben, der nächste Beitritt meldet sie dem Shard', async () => {
    const alice = await devLogin(test);
    // 8.500 Cash vom Hehler (Faktor 0,9): genug für beide Fahrzeuge, nicht für ein zweites.
    const ids = await (await shard()).lockerFor(alice.uid, [5000, 4445]);
    await sell(alice, ids);
    expect((await call(test, alice.session, 'GET', '/api/me')).json()).toMatchObject({
      cash: 8500,
    });
    expect((await buy(alice, 'vehicle.compact', 2)).json()).toEqual({ error: 'limit' });
    expect((await buy(alice, 'vehicle.van', 1)).statusCode).toBe(400);
    const compact = await buy(alice, 'vehicle.compact', 1);
    expect(compact.json()).toEqual({
      balance: 6000,
      inventory: [{ sku: 'vehicle.compact', qty: 1 }],
    });
    expect((await buy(alice, 'vehicle.compact', 1)).json()).toEqual({ error: 'limit' });
    const sedan = await buy(alice, 'vehicle.sedan', 1);
    expect(sedan.json()).toEqual({
      balance: 0,
      inventory: [
        { sku: 'vehicle.compact', qty: 1 },
        { sku: 'vehicle.sedan', qty: 1 },
      ],
    });
    // Die Buchung enter des Shards liefert die Fahrzeug-SKUs (5.2), sortiert.
    const next = await shard();
    const entered = await next.ok({
      kind: 'enter',
      roundId: next.roundId,
      uid: alice.uid,
      side: 'crew',
    });
    expect(entered.vehicles).toEqual(['vehicle.compact', 'vehicle.sedan']);
    // In der Stadt ist der Laden zu, auch für Fahrzeuge.
    expect((await buy(alice, 'vehicle.sedan', 1)).json()).toEqual({ error: 'in_city' });
  });

  it('kauft nur mit Guthaben und nur bis zur Höchstmenge', async () => {
    const alice = await devLogin(test);
    // 3.000 Cash vom Hehler (Faktor 0,9).
    const ids = await (await shard()).lockerFor(alice.uid, [2000, 1334]);
    const cash = fencePrice(2000, FACTOR_BP) + fencePrice(1334, FACTOR_BP);
    expect(cash).toBe(3000);
    const tooMuch = await buy(alice, 'tool.prybar', 1);
    expect(tooMuch.json()).toEqual({ error: 'insufficient' });
    await sell(alice, ids);

    const prybar = await buy(alice, 'tool.prybar', 1);
    expect(prybar.statusCode).toBe(200);
    expect(prybar.json()).toEqual({
      balance: 2200,
      inventory: [{ sku: 'tool.prybar', qty: 1 }],
    });
    expect((await buy(alice, 'tool.prybar', 1)).json()).toEqual({ error: 'limit' });
    const charges = await buy(alice, 'tool.prybar.charge', 9);
    expect(charges.json()).toEqual({
      balance: 2200 - 9 * 150,
      inventory: [
        { sku: 'tool.prybar', qty: 1 },
        { sku: 'tool.prybar.charge', qty: 9 },
      ],
    });
    expect((await buy(alice, 'tool.prybar.charge', 2)).json()).toEqual({ error: 'limit' });
    const locker = await call(test, alice.session, 'GET', '/api/locker');
    expect(locker.json<{ inventory: unknown }>().inventory).toEqual([
      { sku: 'tool.prybar', qty: 1 },
      { sku: 'tool.prybar.charge', qty: 9 },
    ]);
  });
});

describe('GET /api/me', () => {
  it('liefert nur das eigene Konto, ohne Runde und Meldungen, wenn es keine gibt', async () => {
    const alice = await devLogin(test, { name: 'Alice' });
    const response = await call(test, alice.session, 'GET', '/api/me');
    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({
      name: 'Alice',
      cash: 0,
      rep: 0,
      rank_points: 0,
      in_city: false,
      round: null,
      notices: [],
    });
  });

  it('meldet nach einem Absturz die Entschädigung und keine Runde', async () => {
    const alice = await devLogin(test);
    const round = await shard();
    const account = await round.enter(alice.uid);
    await round.loot(account, [300]);
    clock.advance(61_000);
    expect(await ledger.abortStaleRounds(clock.ms)).toBe(1);
    const me = (await call(test, alice.session, 'GET', '/api/me')).json();
    expect(me).toMatchObject({ cash: 500, in_city: false, round: null });
    expect(me).toHaveProperty('notices', [{ kind: 'compensation', cash: 500 }]);
  });
});

/** Runde nach Wunsch des Tests, statt sie aus PostgreSQL zu lesen. */
class FakeRounds implements RoundDirectory {
  record: RoundRecord | null = null;
  current(): Promise<RoundRecord | null> {
    return Promise.resolve(this.record);
  }
}

describe('POST /api/join', () => {
  let rounds: FakeRounds;
  beforeEach(() => {
    rounds = new FakeRounds();
    test = devApp({ ledger, now: clock.now, rounds });
  });

  const join = (login: Login, side: string) =>
    call(test, login.session, 'POST', '/api/join', { side });

  it('stellt ein Ticket mit Seite, Name und Party der Sitzung aus', async () => {
    const alice = await devLogin(test, { name: 'Alice', party: 7 });
    const response = await join(alice, 'police');
    expect(response.statusCode).toBe(200);
    expect(Object.keys(response.json())).toEqual(['ticket']);
    const ticket = verifyTicket(response.json<{ ticket: string }>().ticket, SECRET, clock.ms);
    expect(ticket.ok && ticket.claims).toMatchObject({
      uid: alice.uid,
      name: 'Alice',
      side: 'police',
      party: 7,
    });
    // Kein Feld der Anfrage wählt Konto, Party, Name oder Instanz.
    for (const payload of [
      { side: 'crew', party: 1 },
      { side: 'crew', uid: 'x' },
      { side: 'crew', name: 'Mallory' },
      { side: 'gangster' },
      {},
    ]) {
      const bad = await call(test, alice.session, 'POST', '/api/join', payload);
      expect(bad.statusCode, JSON.stringify(payload)).toBe(400);
    }
  });

  it('nach Minute 25 nur noch für Teilnehmer der Runde, die Seite gilt die ganze Runde', async () => {
    const alice = await devLogin(test);
    rounds.record = { roundId: randomUUID(), startedAt: clock.ms, side: null };
    clock.advance(ROUND_SECONDS.joinUntil * 1000);
    expect((await join(alice, 'crew')).statusCode).toBe(200);
    clock.advance(1000);
    const closed = await join(alice, 'crew');
    expect(closed.statusCode).toBe(409);
    expect(closed.json()).toEqual({
      error: 'round_closed',
      retry_in_s: ROUND_SECONDS.length - ROUND_SECONDS.joinUntil - 1,
    });
    // Wiedereinstieg nach einer Extraction oder Reconnect: erlaubt, aber nur auf der eigenen Seite.
    rounds.record.side = 'crew';
    expect((await join(alice, 'crew')).statusCode).toBe(200);
    const locked = await join(alice, 'police');
    expect(locked.statusCode).toBe(409);
    expect(locked.json()).toEqual({ error: 'side_locked' });
    // Nach dem Ende kommt niemand mehr hinein. Die Sitzung gilt nur 30 Minuten: neu anmelden.
    clock.ms = rounds.record.startedAt + ROUND_SECONDS.length * 1000;
    const later = await devLogin(test);
    expect((await join(later, 'crew')).json()).toEqual({ error: 'round_closed', retry_in_s: 1 });
  });

  it('/api/me zeigt Phase, Beitritt und Restzeit der Runde', async () => {
    const alice = await devLogin(test);
    rounds.record = { roundId: randomUUID(), startedAt: clock.ms - 100_000, side: 'police' };
    const running = (await call(test, alice.session, 'GET', '/api/me')).json();
    expect(running).toMatchObject({
      round: {
        phase: 'running',
        joinable: true,
        ends_in_s: ROUND_SECONDS.length - 100,
        side: 'police',
      },
    });
    clock.ms = rounds.record.startedAt + ROUND_SECONDS.finalFrom * 1000;
    rounds.record.side = null;
    const later = await devLogin(test);
    const final = (await call(test, later.session, 'GET', '/api/me')).json();
    expect(final).toMatchObject({
      round: { phase: 'final', joinable: false, ends_in_s: 300, side: null },
    });
  });

  it('die Zeiten in Sekunden stimmen mit ROUND aus packages/sim überein', () => {
    expect(ROUND_SECONDS).toEqual({
      length: ROUND.ticks / TICK_RATE,
      joinUntil: ROUND.joinUntilTick / TICK_RATE,
      finalFrom: ROUND.finalFromTick / TICK_RATE,
    });
  });
});

describe('Grenzen pro Konto', () => {
  it(`${API_LIMITS.writePerMinute} Schreib- und ${API_LIMITS.readPerMinute} Leseanfragen pro Minute, getrennt pro Konto`, async () => {
    const alice = await devLogin(test);
    const bob = await devLogin(test);
    for (let i = 0; i < API_LIMITS.writePerMinute; i += 1) {
      expect((await buy(alice, 'tool.prybar', 1)).statusCode).toBe(409);
    }
    const limited = await buy(alice, 'tool.prybar', 1);
    expect(limited.statusCode).toBe(429);
    expect(limited.json()).toEqual({ error: 'rate_limited' });
    expect(Number(limited.headers['retry-after'])).toBeGreaterThan(0);
    // Lesen hat einen eigenen Zähler, ein anderes Konto ist nicht betroffen.
    for (let i = 0; i < API_LIMITS.readPerMinute; i += 1) {
      expect((await call(test, alice.session, 'GET', '/api/shop')).statusCode).toBe(200);
    }
    expect((await call(test, alice.session, 'GET', '/api/shop')).statusCode).toBe(429);
    expect((await buy(bob, 'tool.prybar', 1)).statusCode).toBe(409);
    // Nach einer Minute geht es weiter.
    clock.advance(60_000);
    expect((await buy(alice, 'tool.prybar', 1)).statusCode).toBe(409);
  });

  it('eine Flut erfundener Sitzungen sperrt ehrliche Spieler hinter derselben Adresse nicht aus', async () => {
    const alice = await devLogin(test);
    let limited = 0;
    for (let i = 0; i < API_LIMITS.failedAuthPerMinute + 20; i += 1) {
      const response = await call(test, `erfunden.${i}`, 'GET', '/api/me');
      if (response.statusCode === 429) limited += 1;
      else expect(response.statusCode).toBe(401);
    }
    expect(limited).toBe(20);
    expect((await call(test, alice.session, 'GET', '/api/me')).statusCode).toBe(200);
  });
});
