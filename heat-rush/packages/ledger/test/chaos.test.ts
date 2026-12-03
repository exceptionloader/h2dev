// Abnahme M4, Kriterium 2 (a) (Entwurf 1.3): „Nach 10.000 zufälligen Transaktionen mit
// Verbindungsabbrüchen und doppelten Nachrichten stimmt die Ledger-Summe.“
//
// 10.000 Buchungen aller Arten auf 40 Konten (4 Shards mit je 10 Spielern, parallel) gegen
// PostgreSQL. Dabei: Abbruch vor dem Senden, Abbruch nach dem Commit vor der Antwort,
// pg_terminate_backend mitten in der Transaktion, gleichzeitige Duplikate, alte Schlüssel mit
// gleichem und mit anderem Inhalt. Danach verifyLedger() und Vergleich mit dem Referenzmodell
// (MemoryLedger), das jede Buchung genau einmal anwendet.
import { isDeepStrictEqual } from 'node:util';
import { Pool } from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { ShardOp } from '../src/contract';
import { MemoryLedger } from '../src/memory';
import { PgLedger } from '../src/pg';
import { createTestDatabase, type TestDatabase } from '../src/testing';
import { compareFinal, memorySystemSheet, systemSheet } from './compare';
import { FakeClock, seeded } from './fixture';
import { applyClock, Executor, Generator, type StepLedger } from './generator';

const SEED = Number(process.env.HR_CHAOS_SEED ?? 20_261_202);
const LANES = 4;
const PLAYERS_PER_LANE = 10;
const BOOKINGS = 10_000;

let db: TestDatabase;
let admin: Pool;

beforeAll(async () => {
  db = await createTestDatabase({ max: 16 });
  admin = new Pool({ connectionString: db.url, max: 2 });
  admin.on('error', () => undefined);
}, 60_000);

afterAll(async () => {
  await admin?.end();
  await db?.drop();
});

type Fault = 'none' | 'lostAfterCommit' | 'killAfterKey' | 'killBeforeCommit';

interface ChaosStats {
  lostBeforeSend: number;
  lostAfterCommit: number;
  killed: number;
  duplicates: number;
  retries: number;
  oldKeys: number;
  keyReuse: number;
}

/**
 * Stellt Buchungen wie eine unzuverlässige Leitung zu: Jede Störung endet mit einer Wiederholung
 * unter demselben Schlüssel, so wie die Warteschlange des Shards und der Client der API es tun.
 */
class ChaosLedger implements StepLedger {
  fault: Fault = 'none';
  readonly pg: PgLedger;

  constructor(
    pool: Pool,
    clock: FakeClock,
    private readonly rnd: ReturnType<typeof seeded>,
    readonly stats: ChaosStats,
  ) {
    this.pg = new PgLedger(pool, {
      clock: clock.now,
      random: () => 9500,
      testHook: async (point, client) => {
        const f = this.fault;
        if (f === 'lostAfterCommit' && point === 'afterCommit') {
          this.fault = 'none';
          this.stats.lostAfterCommit++;
          throw new Error('Antwort nach dem Commit verloren');
        }
        if (
          (f === 'killAfterKey' && point === 'afterKey') ||
          (f === 'killBeforeCommit' && point === 'beforeCommit')
        ) {
          this.fault = 'none';
          this.stats.killed++;
          const pid = (client as unknown as { processID: number }).processID;
          await admin.query('SELECT pg_terminate_backend($1)', [pid]);
        }
      },
    });
  }

  private async retrying<T>(call: () => Promise<T>): Promise<T> {
    for (let attempt = 0; ; attempt++) {
      try {
        return await call();
      } catch (err) {
        this.stats.retries++;
        if (attempt > 30) throw err;
        if (attempt > 2) await new Promise((r) => setTimeout(r, 10));
      }
    }
  }

  private async chaotic<T>(call: () => Promise<T>): Promise<T> {
    const roll = this.rnd.next();
    if (roll < 0.03) {
      // Abbruch vor dem Senden: Der erste Versuch verlässt den Prozess nie.
      this.stats.lostBeforeSend++;
      this.stats.retries++;
    } else if (roll < 0.08) this.fault = 'lostAfterCommit';
    else if (roll < 0.1) this.fault = 'killAfterKey';
    else if (roll < 0.12) this.fault = 'killBeforeCommit';
    else if (roll < 0.22) {
      const n = 2 + Math.floor(this.rnd.next() * 2);
      this.stats.duplicates += n - 1;
      const outs = await Promise.all(Array.from({ length: n }, () => this.retrying(call)));
      for (const o of outs) {
        if (!isDeepStrictEqual(o, outs[0])) {
          throw new Error(`Duplikate liefern Verschiedenes: ${JSON.stringify(outs)}`);
        }
      }
      return outs[0] as T;
    }
    try {
      return await this.retrying(call);
    } finally {
      this.fault = 'none';
    }
  }

  exec(idem: string, op: ShardOp) {
    return this.chaotic(() => this.pg.exec(idem, op));
  }
  sell(accountId: number, idem: string, period: number, itemIds: string[]) {
    return this.chaotic(() => this.pg.sell(accountId, idem, period, itemIds));
  }
  buy(accountId: number, idem: string, sku: string, qty: number) {
    return this.chaotic(() => this.pg.buy(accountId, idem, sku, qty));
  }
  openRound(shardId: string, build: string) {
    return this.retrying(() => this.pg.openRound(shardId, build));
  }
  async abortRound(roundId: string, nowMs: number, onlyIfStale: boolean) {
    // Zwei Aufräumer zugleich (API-Job und openRound): genau einer bricht ab.
    const outs = await Promise.all([
      this.retrying(() => this.pg.abortRound(roundId, nowMs, onlyIfStale)),
      this.retrying(() => this.pg.abortRound(roundId, nowMs, onlyIfStale)),
    ]);
    if (outs[0] && outs[1]) throw new Error('Runde zweimal abgebrochen');
    return outs[0] || outs[1];
  }
}

interface Lane {
  name: string;
  clock: FakeClock;
  mem: MemoryLedger;
  memExec: Executor;
  chaos: ChaosLedger;
  pgExec: Executor;
  gen: Generator;
}

async function runLane(lane: Lane, quota: number, rnd: ReturnType<typeof seeded>): Promise<void> {
  for (let i = 0; lane.gen.bookings < quota; i++) {
    const step = lane.gen.next();
    applyClock(step, lane.clock);
    const expected = await lane.memExec.run(step);
    const actual = await lane.pgExec.run(step);
    if (!isDeepStrictEqual(actual, expected)) {
      throw new Error(
        `Startwert ${SEED}, ${lane.name}, Schritt ${i} ${JSON.stringify(step)}: ` +
          `PostgreSQL ${JSON.stringify(actual)}, Referenz ${JSON.stringify(expected)}`,
      );
    }
    lane.gen.observe(step, expected);
    // Alte Schlüssel mitten im Lauf: gleicher Inhalt liefert das gespeicherte Ergebnis.
    const history = lane.pgExec.history;
    if (history.length > 10 && rnd.next() < 0.02) {
      const old = history[Math.floor(rnd.next() * history.length)];
      if (old !== undefined) {
        lane.chaos.stats.oldKeys++;
        const again = lane.pgExec.normalize(await lane.chaos.pg.exec(old.idem, old.op), {
          t: 'advance',
          ms: 0,
        });
        if (!isDeepStrictEqual(again, old.out)) {
          throw new Error(
            `Startwert ${SEED}, ${lane.name}: alter Schlüssel ${old.idem} liefert ` +
              `${JSON.stringify(again)} statt ${JSON.stringify(old.out)}`,
          );
        }
      }
    }
  }
  // Alte Schlüssel mit anderem Inhalt: key_reuse, nichts wird gebucht.
  for (const old of lane.pgExec.history.slice(0, 20)) {
    // Anderer Inhalt unter altem Schlüssel: hier eine andere Runde.
    const tampered = { ...old.op, roundId: '00000000-0000-4000-8000-000000000000' } as ShardOp;
    const out = await lane.chaos.pg.exec(old.idem, tampered);
    expect(out, `Startwert ${SEED}: ${old.idem}`).toEqual({
      ok: false,
      error: 'rejected',
      reason: 'key_reuse',
    });
    lane.chaos.stats.keyReuse++;
  }
}

describe('Chaos-Test des Ledgers (Abnahme 1.3 a)', () => {
  it('10.000 Buchungen mit Abbrüchen und Duplikaten: Summe stimmt, jede Buchung genau einmal', async () => {
    const stats: ChaosStats = {
      lostBeforeSend: 0,
      lostAfterCommit: 0,
      killed: 0,
      duplicates: 0,
      retries: 0,
      oldKeys: 0,
      keyReuse: 0,
    };
    const lanes: Lane[] = [];
    for (let l = 0; l < LANES; l++) {
      const clock = new FakeClock();
      const mem = new MemoryLedger({ clock: clock.now, random: () => 9500 });
      const chaos = new ChaosLedger(db.pool, clock, seeded(SEED * 31 + l), stats);
      const name = `lane${l}`;
      const memExec = new Executor(mem, name);
      const pgExec = new Executor(chaos, name);
      memExec.clockNow = clock.now;
      pgExec.clockNow = clock.now;
      lanes.push({
        name,
        clock,
        mem,
        memExec,
        chaos,
        pgExec,
        gen: new Generator(SEED + l, name, PLAYERS_PER_LANE),
      });
    }
    await Promise.all(
      lanes.map((lane, l) => runLane(lane, BOOKINGS / LANES, seeded(SEED * 7 + l))),
    );

    const report = await lanes[0]?.chaos.pg.verify();
    expect(report?.problems, `Startwert ${SEED}`).toEqual([]);
    expect(report?.stats.tx ?? 0).toBeGreaterThanOrEqual(BOOKINGS);
    for (const lane of lanes) {
      expect((await lane.mem.verify()).problems).toEqual([]);
      await compareFinal(
        lane.chaos.pg,
        lane.pgExec,
        lane.mem,
        lane.memExec,
        `Startwert ${SEED}, ${lane.name}`,
      );
    }
    // Ledger-Summe: Die Systemkonten tragen genau die Gegenbuchungen der Referenz.
    expect(await systemSheet(lanes[0]?.chaos.pg as PgLedger)).toEqual(
      memorySystemSheet(lanes.map((l) => l.mem)),
    );
    // Jede Item-ID genau einmal, genauso viele Items wie in der Referenz.
    const items = await db.pool.query<{ n: number; d: number }>(
      'SELECT count(*)::int AS n, count(DISTINCT id)::int AS d FROM items',
    );
    let minted = 0;
    for (const lane of lanes) minted += (await lane.mem.verify()).stats.items;
    expect(items.rows[0]).toEqual({ n: minted, d: minted });
    // Jede Störung kam wirklich vor.
    expect(stats.lostBeforeSend).toBeGreaterThan(50);
    expect(stats.lostAfterCommit).toBeGreaterThan(50);
    expect(stats.killed).toBeGreaterThan(50);
    expect(stats.duplicates).toBeGreaterThan(200);
    expect(stats.oldKeys).toBeGreaterThan(50);
    expect(stats.keyReuse).toBe(LANES * 20);
  }, 300_000);
});
