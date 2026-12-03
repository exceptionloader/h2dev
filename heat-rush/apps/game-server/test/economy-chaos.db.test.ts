/**
 * Wirtschafts-Chaos (docs/design/M4.md 1.3 "economy-chaos", 8.3): 40 Bots spielen über Shard und
 * API, bis mindestens 10.000 Buchungen im Ledger stehen. Dabei brechen Verbindungen ab (auch
 * länger als die Reconnect-Frist), die Hälfte der Räuber sendet jede Aktion doppelt, die
 * Verbindung zur Datenbank "reißt" vor und nach dem Commit (die Warteschlange wiederholt mit
 * demselben Schlüssel), und jeder Verkauf und Kauf geht zweimal gleichzeitig mit demselben
 * Schlüssel an die API, dazu ein Verkauf derselben Items unter neuem Schlüssel.
 *
 * Danach: verifyLedger ist sauber, und ein Referenzmodell, das jede Buchung genau einmal anwendet,
 * kommt auf dieselben Kontostände (Cash, Ruf, Rang) und denselben Zustand jedes Items wie
 * PostgreSQL. Startwert fest (HR_CHAOS_SEED überschreibt ihn), bei einem Fehler ausgegeben.
 *
 * Shard im Testprozess (Zeitraffer-Inhalt aus tools/redteam/src/chaos-server.ts), API als
 * Kindprozess mit LEDGER=pg, beide gegen dieselbe Datenbank. Läuft im Vitest-Projekt db.
 */
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { isDeepStrictEqual } from 'node:util';
import {
  ChaosRunner,
  apiCall,
  startApiChild,
  uidOfTicket,
  type ChaosMemberDef,
} from '@heatrush/redteam';
import {
  PgLedger,
  SHOP_OFFERS,
  verifyLedger,
  type LedgerClient,
  type ShardOp,
  type ShardOutcome,
} from '@heatrush/ledger';
import { createTestDatabase, type TestDatabase } from '@heatrush/ledger/testing';
import { afterAll, beforeAll, describe, expect, it, onTestFailed } from 'vitest';
import { copSpots, createChaosShard } from '../../../tools/redteam/src/chaos-server';
import { ClientLedgerQueue } from '../src/ledger/queue';
import { SECRET } from './helpers';

const HERE = dirname(fileURLToPath(import.meta.url));
const API_DIR = resolve(HERE, '../../api');
const SEED = Number(process.env.HR_CHAOS_SEED ?? 0x4d34_c4a0) >>> 0;
const TARGET_BOOKINGS = 10_000;
const ROUND_TICKS = 12_000;
const ROBBERS = 32;
const COPS = 8;

let db: TestDatabase;
let api: { url: string; stop(): Promise<void> } | null = null;
let apiUrl = '';

/** xorshift32: alle Würfe des Tests hängen am Startwert. */
function seeded(seed: number): () => number {
  let state = seed >>> 0 || 1;
  return () => {
    state ^= state << 13;
    state ^= state >>> 17;
    state ^= state << 5;
    return (state >>> 0) / 0x100000000;
  };
}

/** UUID v4 aus dem Zufall des Tests (Idempotenz-Schlüssel der API). */
function uuid(random: () => number): string {
  const hex = Array.from({ length: 32 }, () => Math.floor(random() * 16).toString(16));
  hex[12] = '4';
  hex[16] = ((parseInt(hex[16]!, 16) & 0x3) | 0x8).toString(16);
  const s = hex.join('');
  return `${s.slice(0, 8)}-${s.slice(8, 12)}-${s.slice(12, 16)}-${s.slice(16, 20)}-${s.slice(20)}`;
}

type Reply = Awaited<ReturnType<typeof apiCall>>;

function call(
  method: 'GET' | 'POST',
  path: string,
  session: string | null,
  body?: unknown,
): Promise<Reply> {
  return apiCall(apiUrl, method, path, session, body);
}

/**
 * LedgerClient des Shards mit Aufzeichnung und künstlichen Abbrüchen: Vor dem Senden oder nach dem
 * Commit wirft er wie eine gerissene Verbindung, die Warteschlange wiederholt mit demselben
 * Schlüssel. Jede Wiederholung muss dasselbe Ergebnis liefern.
 */
class RecordingLedger implements LedgerClient {
  readonly outcomes = new Map<string, { op: ShardOp; outcome: ShardOutcome }>();
  readonly mismatches: string[] = [];
  calls = 0;
  cutBefore = 0;
  cutAfter = 0;

  /**
   * @param commitMs Dauer jeder Buchung bis zur Antwort (Messbericht docs/M4.md: Commit p99 laut
   *   Entwurf ≤ 50 ms). Gemessen ohne die simulierten Abbrüche.
   */
  constructor(
    private readonly inner: LedgerClient,
    private readonly random: () => number,
    private readonly cutRate: number,
    private readonly commitMs: number[] = [],
  ) {}

  async exec(idem: string, op: ShardOp): Promise<ShardOutcome> {
    this.calls++;
    if (this.random() < this.cutRate) {
      this.cutBefore++;
      throw new Error('simulierter Abbruch vor dem Senden');
    }
    const startedAt = performance.now();
    const outcome = await this.inner.exec(idem, op);
    this.commitMs.push(performance.now() - startedAt);
    const known = this.outcomes.get(idem);
    if (!known) this.outcomes.set(idem, { op, outcome });
    else if (!isDeepStrictEqual(known.op, op) || !isDeepStrictEqual(known.outcome, outcome)) {
      this.mismatches.push(idem);
    }
    if (this.random() < this.cutRate) {
      this.cutAfter++;
      throw new Error('simulierter Abbruch nach dem Commit');
    }
    return outcome;
  }

  heartbeat(roundId: string): Promise<'ok' | 'aborted'> {
    return this.inner.heartbeat(roundId);
  }
}

type ItemState = 'in_play' | 'locker' | 'sold' | 'seized' | 'void';

/** Referenzmodell: wendet jede Buchung genau einmal an, mit den Ergebnissen des Ledgers. */
class Model {
  readonly cash = new Map<number, number>();
  readonly rep = new Map<number, number>();
  readonly rank = new Map<number, number>();
  readonly items = new Map<string, { state: ItemState; round: string }>();
  readonly accountOf = new Map<string, number>();
  readonly problems: string[] = [];

  private add(map: Map<number, number>, account: number, amount: number): void {
    map.set(account, (map.get(account) ?? 0) + amount);
  }

  private move(ids: readonly string[], to: ItemState, from: ItemState, idem: string): void {
    for (const id of ids) {
      const item = this.items.get(id);
      if (!item || item.state !== from) {
        this.problems.push(`${idem}: Item ${id} ist ${item?.state ?? 'unbekannt'}, nicht ${from}`);
        continue;
      }
      item.state = to;
    }
  }

  shard(idem: string, op: ShardOp, outcome: ShardOutcome): void {
    if (!outcome.ok) return;
    const data = outcome.data;
    switch (data.kind) {
      case 'enter':
        if (op.kind === 'enter') this.accountOf.set(op.uid, data.accountId);
        return;
      case 'openCrime':
        return;
      case 'mintLoot':
        this.items.set(data.itemId, { state: 'in_play', round: op.roundId });
        return;
      case 'extract':
        if (op.kind !== 'extract') return;
        this.move(op.itemIds, 'locker', 'in_play', idem);
        this.add(this.rep, op.accountId, data.rep);
        return;
      case 'seize':
        if (op.kind !== 'seize') return;
        this.move(op.itemIds, 'seized', 'in_play', idem);
        if (op.copId !== null) {
          this.add(this.cash, op.copId, data.cash);
          this.add(this.rep, op.copId, data.rep);
          this.add(this.rank, op.copId, data.rank);
        }
        return;
      case 'voidItems':
        if (op.kind === 'voidItems') this.move(op.itemIds, 'void', 'in_play', idem);
        return;
      case 'leave':
        if (op.kind === 'leave') this.add(this.cash, op.accountId, data.cash);
        return;
      case 'closeRound': {
        for (const salary of data.salaries) this.add(this.cash, salary.accountId, salary.cash);
        let voided = 0;
        for (const item of this.items.values()) {
          if (item.round === op.roundId && item.state === 'in_play') {
            item.state = 'void';
            voided++;
          }
        }
        if (voided !== data.voided) {
          this.problems.push(`closeRound: Modell ${voided} verfallen, Ledger ${data.voided}`);
        }
        return;
      }
    }
  }

  sold(account: number, ids: readonly string[], cash: number, idem: string): void {
    this.move(ids, 'sold', 'locker', idem);
    this.add(this.cash, account, cash);
  }

  bought(account: number, cost: number): void {
    this.add(this.cash, account, -cost);
  }

  balance(map: Map<number, number>, account: number): number {
    return map.get(account) ?? 0;
  }
}

interface Member extends ChaosMemberDef {
  session: string;
}

beforeAll(async () => {
  db = await createTestDatabase({ max: 4 });
  api = await startApiChild(API_DIR, { secret: SECRET, databaseUrl: db.url, shardId: 'chaos' });
  apiUrl = api.url;
}, 60_000);

afterAll(async () => {
  await api?.stop();
  await db?.drop();
});

describe('Wirtschafts-Chaos', () => {
  it('bucht 10.000-mal über Shard und API ohne Verlust und ohne Doppelbuchung', async () => {
    onTestFailed(() => {
      console.error(`economy-chaos: Startwert ${SEED} (HR_CHAOS_SEED=${SEED} wiederholt den Lauf)`);
    });
    const random = seeded(SEED);
    const model = new Model();

    // 40 Konten über die Entwickler-Anmeldung der API.
    const members: Member[] = [];
    for (let i = 0; i < ROBBERS + COPS; i++) {
      const side = i < ROBBERS ? 'crew' : 'police';
      const login = await call('POST', '/api/dev-login', null, { name: `Chaos ${i}`, side });
      expect(login.status, JSON.stringify(login.body)).toBe(200);
      const ticket = String(login.body.ticket);
      members.push({ uid: uidOfTicket(ticket), side, session: String(login.body.session) });
    }

    const apiStats = { sells: 0, sellDuplicates: 0, conflicts: 0, buys: 0, rejected: 0 };
    const recorders: RecordingLedger[] = [];
    const ticks: number[] = [];
    const commitMs: number[] = [];
    let bookings = 0;
    let round = 0;
    while (bookings < TARGET_BOOKINGS && round < 10) {
      round++;
      const pg = new PgLedger(db.poolAs('hr_shard', 4));
      const recorder = new RecordingLedger(pg, random, 0.02, commitMs);
      recorders.push(recorder);
      const roundId = await pg.openRound('chaos', `chaos-${round}`);
      const queue = new ClientLedgerQueue({ client: recorder, roundId });
      const chaos = await createChaosShard({
        ledger: queue,
        secret: SECRET,
        seed: (SEED + round) >>> 0,
        roundTicks: ROUND_TICKS,
      });
      const runner = new ChaosRunner(chaos.host, {
        seed: (SEED ^ (round * 0x2545f491)) >>> 0,
        members,
        copSpots: copSpots(),
        disconnectPerTick: 0.0008,
        // Ein Viertel der Abbrüche dauert länger als die Reconnect-Frist (1800 Ticks): Die Figur
        // geht, ihre Beute verfällt.
        offlineTicks: [20, 2400],
        duplicateShare: 0.5,
        extractChance: 0.2,
        surrenderChance: 0.15,
      });
      runner.start();
      await runner.run(ROUND_TICKS + 1200, () => chaos.shard.finished() !== null);
      runner.close();
      expect(chaos.shard.finished(), `Runde ${round} endete nicht`).not.toBeNull();
      const deadline = Date.now() + 30_000;
      while (queue.inFlight() > 0 && Date.now() < deadline) {
        chaos.shard.pumpLedger();
        await new Promise((done) => setTimeout(done, 5));
      }
      expect(queue.inFlight(), 'offene Buchungen nach dem Rundenende').toBe(0);
      ticks.push(...chaos.tickMs);
      chaos.dispose();
      for (const [idem, entry] of recorder.outcomes) model.shard(idem, entry.op, entry.outcome);
      console.log(
        `Runde ${round}: ${recorder.outcomes.size} Buchungen, ${recorder.calls} Aufrufe, ` +
          `${recorder.cutBefore}+${recorder.cutAfter} Abbrüche, Bots ${JSON.stringify(runner.crimeStats())}, ` +
          `${JSON.stringify(runner.copStats())}, Verbindungen ${JSON.stringify(runner.stats)}`,
      );

      // API: Die Runde ist zu, niemand ist mehr in der Stadt. Jeder Verkauf und Kauf zweimal
      // gleichzeitig mit demselben Schlüssel, dazu derselbe Verkauf unter neuem Schlüssel.
      await Promise.all(
        members.map(async (member) => {
          const account = model.accountOf.get(member.uid);
          if (account === undefined) return;
          const locker = await call('GET', '/api/locker', member.session);
          expect(locker.status).toBe(200);
          const items = locker.body.items as { id: string; price: number }[];
          const period = Number(locker.body.period);
          if (items.length > 0) {
            // Eins bleibt liegen (ab zwei Stücken): Auch der Zustand locker soll vorkommen.
            const selling = items.slice(0, Math.min(50, Math.max(1, items.length - 1)));
            const ids = selling.map((item) => item.id);
            const idem = uuid(random);
            const body = { idem, period, item_ids: ids };
            const [first, second] = await Promise.all([
              call('POST', '/api/fence/sell', member.session, body),
              call('POST', '/api/fence/sell', member.session, body),
            ]);
            expect(first.status, JSON.stringify(first.body)).toBe(200);
            expect(second, 'gleicher Schlüssel, gleiche Antwort').toEqual(first);
            const price = selling.reduce((sum, item) => sum + item.price, 0);
            expect(first.body.cash, 'Erlös = Summe der Preise aus dem Schließfach').toBe(price);
            model.sold(account, ids, Number(first.body.cash), idem);
            apiStats.sells++;
            apiStats.sellDuplicates++;
            // Dieselben Items unter neuem Schlüssel: schon verkauft.
            const again = await call('POST', '/api/fence/sell', member.session, {
              idem: uuid(random),
              period,
              item_ids: ids,
            });
            expect(again.status, JSON.stringify(again.body)).toBe(409);
            apiStats.conflicts++;
          }
          const cash = model.balance(model.cash, account);
          const offer = SHOP_OFFERS['tool.prybar.charge'];
          if (cash >= offer.price) {
            const body = { idem: uuid(random), sku: 'tool.prybar.charge', qty: 1 };
            const [first, second] = await Promise.all([
              call('POST', '/api/shop/buy', member.session, body),
              call('POST', '/api/shop/buy', member.session, body),
            ]);
            expect(second, 'gleicher Schlüssel, gleiche Antwort').toEqual(first);
            if (first.status === 200) {
              model.bought(account, offer.price);
              expect(first.body.balance).toBe(model.balance(model.cash, account));
              apiStats.buys++;
            } else {
              // Volle Ladungen (höchstens 10): abgelehnt, nichts gebucht.
              expect(first.status, JSON.stringify(first.body)).toBe(409);
              apiStats.rejected++;
            }
          }
        }),
      );
      const count = await db.pool.query<{ n: number }>('SELECT count(*)::int AS n FROM ledger_tx');
      bookings = count.rows[0]?.n ?? 0;
    }
    console.log(
      `economy-chaos: ${round} Runden, ${bookings} Buchungen, API ${JSON.stringify(apiStats)}`,
    );

    expect(bookings, `Startwert ${SEED}`).toBeGreaterThanOrEqual(TARGET_BOOKINGS);
    for (const recorder of recorders) {
      expect(recorder.mismatches, 'Wiederholung mit anderem Ergebnis').toEqual([]);
      expect(recorder.cutBefore + recorder.cutAfter).toBeGreaterThan(0);
    }
    expect(model.problems, `Startwert ${SEED}`).toEqual([]);

    const report = await verifyLedger(db.pool);
    expect(report.problems, `Startwert ${SEED}`).toEqual([]);
    expect(report.ok).toBe(true);

    // Kontostände: Modell gegen PostgreSQL.
    const balances = await db.pool.query<{ owner: string; asset: string; amount: string }>(
      `SELECT la.owner, b.asset, b.amount::text
           FROM balances b JOIN ledger_accounts la ON la.id = b.account_id
          WHERE la.kind = 'player'`,
    );
    const stored = new Map<string, number>();
    for (const row of balances.rows) stored.set(`${row.owner}:${row.asset}`, Number(row.amount));
    const accounts = new Set(model.accountOf.values());
    const mismatched: string[] = [];
    for (const account of accounts) {
      for (const [asset, map] of [
        ['cash', model.cash],
        ['rep', model.rep],
        ['rank', model.rank],
      ] as const) {
        const want = model.balance(map, account);
        const got = stored.get(`${account}:${asset}`) ?? 0;
        if (want !== got) mismatched.push(`${account} ${asset}: Modell ${want}, Ledger ${got}`);
      }
    }
    expect(mismatched, `Startwert ${SEED}`).toEqual([]);
    // Es floss wirklich Geld: Prämien, Gehälter und Verkäufe.
    expect([...model.cash.values()].some((value) => value > 0)).toBe(true);
    expect([...model.rep.values()].some((value) => value > 0)).toBe(true);

    // Items: jedes genau einmal, im selben Zustand.
    const items = await db.pool.query<{ id: string; state: string }>('SELECT id, state FROM items');
    expect(items.rows.length).toBe(model.items.size);
    const wrong = items.rows.filter((row) => model.items.get(row.id)?.state !== row.state);
    expect(
      wrong
        .slice(0, 5)
        .map((row) => `${row.id}: ${row.state} statt ${model.items.get(row.id)?.state}`),
      `Startwert ${SEED}`,
    ).toEqual([]);
    const states = new Map<string, number>();
    for (const item of model.items.values())
      states.set(item.state, (states.get(item.state) ?? 0) + 1);
    // Jeder Weg aus dem Umlauf kam vor.
    for (const state of ['locker', 'sold', 'seized', 'void'] as const) {
      expect(states.get(state) ?? 0, `Items im Zustand ${state}`).toBeGreaterThan(0);
    }
    expect(states.get('in_play') ?? 0).toBe(0);

    ticks.sort((a, b) => a - b);
    commitMs.sort((a, b) => a - b);
    console.log(
      `economy-chaos: Items ${JSON.stringify(Object.fromEntries(states))}, Tick Median ` +
        `${ticks[ticks.length >> 1]?.toFixed(2)} ms, 99. Perzentil ` +
        `${ticks[Math.floor(ticks.length * 0.99)]?.toFixed(2)} ms, Commit (${commitMs.length} ` +
        `Buchungen des Shards, 4 Verbindungen) Median ${commitMs[commitMs.length >> 1]?.toFixed(1)} ms, ` +
        `99. Perzentil ${commitMs[Math.floor(commitMs.length * 0.99)]?.toFixed(1)} ms, ` +
        `höchstens ${commitMs[commitMs.length - 1]?.toFixed(1)} ms`,
    );
  }, 900_000);
});
