// MemoryLedger gegen PgLedger: dieselbe Folge liefert dieselben Ergebnisse und denselben Endstand
// (Entwurf M4, 8.1). Dazu die Teile, die nur der Speicher braucht (synchron für createHarness).
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { MemoryLedger } from '../src/memory';
import { PgLedger } from '../src/pg';
import { createTestDatabase, type TestDatabase } from '../src/testing';
import { compareFinal, memorySystemSheet, systemSheet } from './compare';
import { FakeClock, RoundDriver } from './fixture';
import { applyClock, Executor, Generator } from './generator';

let db: TestDatabase;

beforeAll(async () => {
  db = await createTestDatabase();
}, 60_000);

afterAll(async () => {
  await db?.drop();
});

/** Zufall mit fester Folge: Beide Fassungen würfeln gleich oft in derselben Reihenfolge. */
function counterRandom(): (min: number, max: number) => number {
  let n = 0;
  return (min, max) => min + ((n++ * 7919) % (max - min));
}

describe('MemoryLedger liefert dasselbe wie PgLedger', () => {
  it('1.500 zufällige Buchungen mit Angriffen: jedes Ergebnis und der Endstand sind gleich', async () => {
    const seed = Number(process.env.HR_LEDGER_SEED ?? 4711);
    const clock = new FakeClock();
    const mem = new MemoryLedger({ clock: clock.now, random: counterRandom() });
    const pg = new PgLedger(db.pool, { clock: clock.now, random: counterRandom() });
    const memExec = new Executor(mem, 'equal');
    const pgExec = new Executor(pg, 'equal');
    memExec.clockNow = clock.now;
    pgExec.clockNow = clock.now;
    const gen = new Generator(seed, 'eq', 12);
    const kinds = new Map<string, number>();
    for (let i = 0; gen.bookings < 1500; i++) {
      const step = gen.next();
      applyClock(step, clock);
      const expected = await memExec.run(step);
      const actual = await pgExec.run(step);
      expect(actual, `Startwert ${seed}, Schritt ${i}: ${JSON.stringify(step)}`).toEqual(expected);
      gen.observe(step, expected);
      const label = `${step.t}:${outcomeLabel(expected)}`;
      kinds.set(label, (kinds.get(label) ?? 0) + 1);
    }
    await compareFinal(pg, pgExec, mem, memExec, `Startwert ${seed}`);
    expect(await systemSheet(pg)).toEqual(memorySystemSheet([mem]));
    expect((await mem.verify()).problems).toEqual([]);
    expect((await pg.verify()).problems).toEqual([]);
    // Die Folge deckt jede Buchungsart mit Erfolg und die wichtigsten Ablehnungen ab.
    for (const needed of [
      'enter:ok',
      'enter:side_locked',
      'crime:ok',
      'crime:no_charge',
      'mint:ok',
      'mint:value',
      'extract:ok',
      'extract:conflict',
      'seize:ok',
      'void:ok',
      'leave:ok',
      'close:ok',
      'sell:ok',
      'sell:conflict',
      'buy:ok',
      'buy:insufficient',
    ]) {
      expect(
        kinds.get(needed) ?? 0,
        `${needed} kommt nicht vor: ${JSON.stringify([...kinds])}`,
      ).toBeGreaterThan(0);
    }
  }, 120_000);
});

function outcomeLabel(out: unknown): string {
  if (out === true || out === false || typeof out === 'string') return String(out);
  const o = out as { ok?: boolean; error?: string; reason?: string; kind?: string };
  if (o.kind !== undefined || o.ok === true) return 'ok';
  return o.reason ?? o.error ?? '?';
}

describe('MemoryLedger allein', () => {
  it('execSync bucht sofort und liefert bei Wiederholung dasselbe', () => {
    const mem = new MemoryLedger();
    const roundId = mem.openRoundSync('harness', 'test');
    const enter = mem.execSync(`${roundId}:1`, { kind: 'enter', roundId, uid: 'a', side: 'crew' });
    expect(enter).toMatchObject({ ok: true, data: { kind: 'enter', accountId: 1 } });
    expect(
      mem.execSync(`${roundId}:1`, { kind: 'enter', roundId, uid: 'a', side: 'crew' }),
    ).toEqual(enter);
    expect(
      mem.execSync(`${roundId}:1`, { kind: 'enter', roundId, uid: 'b', side: 'crew' }),
    ).toEqual({ ok: false, error: 'rejected', reason: 'key_reuse' });
  });

  it('Item-Bewegungen und Runden für die Invarianten des Shards', async () => {
    const clock = new FakeClock();
    const mem = new MemoryLedger({ clock: clock.now });
    const r = new RoundDriver(mem, await mem.openRound('inv', 'test'));
    const acc = await r.enter('crew-1');
    const items = await r.loot(acc, 3);
    expect(mem.inPlayIds(r.roundId).sort()).toEqual([...items].sort());
    await r.ok({ kind: 'extract', roundId: r.roundId, accountId: acc, itemIds: [items[0] ?? ''] });
    expect(mem.itemState(items[0] ?? '')).toEqual({ state: 'locker', holder: acc, roundId: null });
    expect(mem.inPlayIds(r.roundId)).toHaveLength(2);
    // Runde ohne Lebenszeichen: abgebrochen, Rest verfällt, Entschädigung.
    clock.advance(61_000);
    expect(await mem.abortStaleRounds(clock.now())).toBe(1);
    expect(mem.inPlayIds(r.roundId)).toEqual([]);
    expect(await mem.balance(acc)).toBe(500);
    expect(await mem.heartbeat(r.roundId)).toBe('aborted');
    expect((await mem.verify()).problems).toEqual([]);
  });

  it('verknüpfte Konten bekommen keine Prämie', async () => {
    const mem = new MemoryLedger();
    const r = new RoundDriver(mem, await mem.openRound('links', 'test'));
    const cop = await r.enter('cop', 'police');
    const crew = await r.enter('crew');
    mem.linkAccounts(cop, crew);
    const out = await r.ok({
      kind: 'seize',
      roundId: r.roundId,
      copId: cop,
      suspectId: crew,
      itemIds: [],
      bounty: 'arrest',
      heat: 3,
      eligible: true,
      afterPoliceKo: false,
    });
    expect(out).toMatchObject({ cash: 0, flags: 3 });
  });

  it('Anmeldung, Epoche und Ansicht des Kontos', async () => {
    const mem = new MemoryLedger();
    const a = await mem.login('x');
    const b = await mem.login('x');
    expect(b).toEqual({ accountId: a.accountId, epoch: 1 });
    expect(await mem.sessionEpoch(a.accountId)).toBe(1);
    expect(await mem.account(a.accountId)).toMatchObject({ cash: 0, inCity: false, notices: [] });
    expect(await mem.sell(a.accountId, randomUUID(), 0, [])).toEqual({
      ok: false,
      error: 'invalid',
    });
  });
});
