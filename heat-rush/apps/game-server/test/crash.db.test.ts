/**
 * Absturz-Test (docs/design/M4.md 1.3 "crash", 8.3): Der Shard läuft als Kindprozess mit 12 Bots
 * gegen echtes PostgreSQL und stirbt mit SIGKILL, 20-mal zu zufälligen Zeitpunkten und an je 3
 * festen Stellen für extract und seize (HR_CRASH_AT, nur mit NODE_ENV=test). Nach jedem Absturz
 * räumt abortStaleRounds auf wie die API. Danach gilt jedes Mal:
 *   verifyLedger ist sauber, kein Item ist mehr im Umlauf, jedes Item hat genau einen Ursprung
 *   und höchstens einen Ausgang aus dem Umlauf, und jeder Teilnehmer der abgestürzten Runde
 *   bekommt genau eine Entschädigung.
 * Läuft im Vitest-Projekt db. Startwert fest, bei einem Fehler in der Meldung.
 */
import { spawn, type ChildProcess } from 'node:child_process';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { ECONOMY, PgLedger, verifyLedger } from '@heatrush/ledger';
import { createTestDatabase, type TestDatabase } from '@heatrush/ledger/testing';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

const HERE = dirname(fileURLToPath(import.meta.url));
const SERVER_DIR = resolve(HERE, '..');
const CHILD = resolve(HERE, '../../../tools/redteam/src/crash-child.ts');
const SEED = 0x4d34_0001;
const HOUR = 3_600_000;

let db: TestDatabase;
let ledger: PgLedger;
const children = new Set<ChildProcess>();

beforeAll(async () => {
  db = await createTestDatabase();
  ledger = new PgLedger(db.pool);
});

afterAll(async () => {
  // Kein Kindprozess darf den Test überleben.
  for (const child of children) child.kill('SIGKILL');
  await db?.drop();
});

/** xorshift32: dieselben Zeitpunkte in jedem Lauf. */
function seeded(seed: number): () => number {
  let state = seed >>> 0 || 1;
  return () => {
    state ^= state << 13;
    state ^= state >>> 17;
    state ^= state << 5;
    return (state >>> 0) / 0x100000000;
  };
}

interface ChildRun {
  lines: Record<string, unknown>[];
  roundId: string;
  crashLine: Record<string, unknown> | undefined;
  signal: NodeJS.Signals | null;
  code: number | null;
}

/**
 * Startet den Kindprozess, wartet auf "ready" und beendet ihn nach killAfterMs mit SIGKILL (oder
 * wartet, bis er sich an der festen Stelle selbst beendet).
 */
function runChild(env: Record<string, string>, killAfterMs: number | null): Promise<ChildRun> {
  return new Promise((resolveRun, reject) => {
    const child = spawn(process.execPath, ['--import', 'tsx', CHILD], {
      cwd: SERVER_DIR,
      env: { ...process.env, NODE_ENV: 'test', DATABASE_URL: db.url, ...env },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    children.add(child);
    const lines: Record<string, unknown>[] = [];
    let roundId = '';
    let buffer = '';
    let stderr = '';
    const guard = setTimeout(() => {
      child.kill('SIGKILL');
      reject(new Error(`Kindprozess hängt (${JSON.stringify(env)}): ${stderr.slice(-400)}`));
    }, 90_000);
    child.stderr.on('data', (chunk: Buffer) => {
      stderr += chunk.toString();
    });
    child.stdout.on('data', (chunk: Buffer) => {
      buffer += chunk.toString();
      let index: number;
      while ((index = buffer.indexOf('\n')) >= 0) {
        const text = buffer.slice(0, index);
        buffer = buffer.slice(index + 1);
        let line: Record<string, unknown>;
        try {
          line = JSON.parse(text) as Record<string, unknown>;
        } catch {
          continue;
        }
        lines.push(line);
        if (line.type === 'ready') {
          roundId = String(line.roundId);
          if (killAfterMs !== null) setTimeout(() => child.kill('SIGKILL'), killAfterMs);
        }
      }
    });
    child.on('exit', (code, signal) => {
      clearTimeout(guard);
      children.delete(child);
      if (roundId === '') {
        reject(new Error(`Kindprozess ohne ready beendet (${code}): ${stderr.slice(-800)}`));
        return;
      }
      resolveRun({
        lines,
        roundId,
        crashLine: lines.find((line) => line.type === 'crash'),
        signal,
        code,
      });
    });
  });
}

/** Alle Prüfungen nach dem Aufräumen einer abgestürzten Runde. */
async function checkAfterAbort(roundId: string, context: string): Promise<void> {
  const report = await verifyLedger(db.pool);
  expect(report.problems, context).toEqual([]);
  expect(report.ok, context).toBe(true);

  const inPlay = await db.pool.query<{ n: number }>(
    "SELECT count(*)::int AS n FROM items WHERE state = 'in_play'",
  );
  expect(inPlay.rows[0]?.n, `${context}: Items im Umlauf`).toBe(0);

  // Jedes Item entsteht genau einmal und verlässt den Umlauf höchstens einmal.
  const origins = await db.pool.query<{ id: string; minted: number; left: number }>(
    `SELECT i.id,
            count(*) FILTER (WHERE m.from_state IS NULL)::int AS minted,
            count(*) FILTER (WHERE m.from_state = 'in_play')::int AS left
       FROM items i LEFT JOIN item_moves m ON m.item_id = i.id
      WHERE i.round_id = $1
      GROUP BY i.id
     HAVING count(*) FILTER (WHERE m.from_state IS NULL) <> 1
         OR count(*) FILTER (WHERE m.from_state = 'in_play') <> 1`,
    [roundId],
  );
  expect(origins.rows, `${context}: Items ohne genau einen Ursprung und Ausgang`).toEqual([]);

  const round = await db.pool.query<{ state: string }>('SELECT state FROM rounds WHERE id = $1', [
    roundId,
  ]);
  expect(round.rows[0]?.state, context).toBe('aborted');

  // Genau eine Entschädigung für jeden Teilnehmer, keine für andere.
  const players = await db.pool.query<{ account_id: string }>(
    'SELECT account_id FROM round_players WHERE round_id = $1 ORDER BY account_id',
    [roundId],
  );
  const paid = await db.pool.query<{ owner: string; n: number; cash: string }>(
    `SELECT la.owner, count(*)::int AS n, sum(e.amount)::text AS cash
       FROM ledger_tx t
       JOIN ledger_entries e ON e.tx_id = t.id
       JOIN ledger_accounts la ON la.id = e.account_id
      WHERE t.kind = 'abort_round' AND t.round_id = $1 AND la.kind = 'player' AND e.asset = 'cash'
      GROUP BY la.owner ORDER BY la.owner`,
    [roundId],
  );
  expect(players.rows.length, `${context}: Teilnehmer`).toBeGreaterThan(0);
  expect(
    paid.rows.map((row) => ({ account: row.owner, n: row.n, cash: Number(row.cash) })),
    context,
  ).toEqual(
    players.rows.map((row) => ({
      account: row.account_id,
      n: 1,
      cash: ECONOMY.compensationCash,
    })),
  );
  const accounts = await db.pool.query<{ n: number }>(
    'SELECT count(*)::int AS n FROM accounts WHERE city_round = $1',
    [roundId],
  );
  expect(accounts.rows[0]?.n, `${context}: city_round`).toBe(0);
}

/** Feste Stellen: je 3 für extract und seize. */
const FIXED = [
  'extract:before-send',
  'extract:after-commit',
  'extract:before-deliver',
  'seize:before-send',
  'seize:after-commit',
  'seize:before-deliver',
] as const;
const RANDOM_RUNS = 20;

describe('Absturz des Shards', () => {
  it('verliert und verdoppelt nach 26 SIGKILL nichts und entschädigt jeden Teilnehmer genau einmal', async () => {
    const random = seeded(SEED);
    let run = 0;
    const plan: { crashAt: string | null; killAfterMs: number | null }[] = [
      ...FIXED.map((crashAt) => ({ crashAt, killAfterMs: null })),
      ...Array.from({ length: RANDOM_RUNS }, () => ({
        crashAt: null,
        killAfterMs: 150 + Math.floor(random() * 2500),
      })),
    ];
    for (const step of plan) {
      run++;
      const seed = (SEED + run) >>> 0;
      const context = `Lauf ${run}, Startwert ${seed}, ${step.crashAt ?? `SIGKILL nach ${step.killAfterMs} ms`}`;
      const result = await runChild(
        {
          SHARD_ID: 'crash',
          SEED: String(seed),
          HR_CRASH_AT: step.crashAt ?? '',
        },
        step.killAfterMs,
      );
      expect(result.signal, `${context}: ${JSON.stringify(result.lines.slice(-2))}`).toBe(
        'SIGKILL',
      );
      if (step.crashAt !== null) {
        // Der Prozess starb wirklich an der festen Stelle, nicht vorher.
        expect(result.crashLine, context).toMatchObject({
          op: step.crashAt.split(':')[0],
          point: step.crashAt.split(':')[1],
        });
        const idem = String(result.crashLine?.idem);
        const booked = await db.pool.query<{ n: number }>(
          'SELECT count(*)::int AS n FROM ledger_tx WHERE idem_key = $1',
          [idem],
        );
        // Vor dem Senden ist nichts gebucht, danach genau einmal.
        expect(booked.rows[0]?.n, context).toBe(step.crashAt.endsWith('before-send') ? 0 : 1);
      }
      // Wie die API: Runden ohne Lebenszeichen abbrechen. Jeder Lauf liegt 25 Stunden nach dem
      // vorigen, damit die Grenze von 3 Entschädigungen pro Tag hier nicht greift (die prüft
      // packages/ledger/test/pg.test.ts).
      const now = Date.now() + run * 25 * HOUR + ECONOMY.staleRoundMs + 1000;
      const aborted = await ledger.abortStaleRounds(now);
      expect(aborted, context).toBe(1);
      await checkAfterAbort(result.roundId, context);
    }
    // Nach allen Abstürzen: noch einmal das ganze Ledger.
    const final = await verifyLedger(db.pool);
    expect(final.ok, final.problems.join('; ')).toBe(true);
    const tx = await db.pool.query<{ kind: string; n: number }>(
      'SELECT kind, count(*)::int AS n FROM ledger_tx GROUP BY kind ORDER BY kind',
    );
    console.log(
      `Absturz-Test: ${run} Läufe, Buchungen ${tx.rows.map((row) => `${row.kind}=${row.n}`).join(', ')}`,
    );
  }, 600_000);
});
