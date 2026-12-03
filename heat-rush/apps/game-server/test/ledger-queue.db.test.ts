/**
 * Warteschlange, Beitritt und Rundenende gegen echtes PostgreSQL (docs/design/M4.md 4.1, 4.2,
 * 8.1 "Eigene Tests mit MemoryLedger und mit PgLedger"). Läuft im Vitest-Projekt db.
 */
import {
  PgLedger,
  verifyLedger,
  type LedgerClient,
  type ShardOp,
  type ShardOutcome,
} from '@heatrush/ledger';
import { createTestDatabase, type TestDatabase } from '@heatrush/ledger/testing';
import { KickReason, RoundPhase } from '@heatrush/protocol';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { ClientLedgerQueue } from '../src/ledger/queue';
import type { RoundApi } from '../src/systems/api';
import type { BountySystem } from '../src/systems/bounty';
import { createHarness, type Harness } from './helpers';

let db: TestDatabase;
let ledger: PgLedger;

beforeAll(async () => {
  db = await createTestDatabase();
  // Der Shard bucht mit den Rechten von hr_shard, wie in Produktion.
  ledger = new PgLedger(db.poolAs('hr_shard'));
});

afterAll(async () => {
  await db?.drop();
});

/** Gibt Antworten aus PostgreSQL Zeit und pumpt dazwischen, bis cond gilt. */
async function until(h: Harness, cond: () => boolean, label: string): Promise<void> {
  const start = Date.now();
  while (!cond()) {
    if (Date.now() - start > 10_000) throw new Error(`Zeitüberschreitung: ${label}`);
    await new Promise<void>((resolve) => setTimeout(resolve, 5));
    h.shard.pumpLedger();
  }
}

/** Ein Tick mit Wartezeit danach, damit Antworten aus PostgreSQL ankommen können. */
async function tickAndWait(
  h: Harness,
  queue: ClientLedgerQueue,
  count: number,
  perTick?: () => void,
): Promise<void> {
  for (let i = 0; i < count; i++) {
    h.ticks(1, perTick);
    await until(h, () => queue.inFlight() === 0, 'offene Buchungen');
  }
}

async function cityRound(uid: string): Promise<string | null | undefined> {
  const { rows } = await db.pool.query<{ city_round: string | null }>(
    'SELECT city_round FROM accounts WHERE discord_uid = $1',
    [uid],
  );
  return rows[0]?.city_round;
}

describe('Ledger-Warteschlange mit PgLedger', () => {
  let h: Harness | undefined;
  afterEach(() => {
    h?.dispose();
    h = undefined;
    vi.restoreAllMocks();
  });

  it('bucht enter vor Welcome und leave beim Gehen in PostgreSQL', async () => {
    const roundId = await ledger.openRound('shard-db-1', 'test');
    const queue = new ClientLedgerQueue({ client: ledger, roundId });
    h = await createHarness({ ledger: queue, limits: { reconnectHoldTicks: 1 } });
    const conn = h.join('anna', 'Anna');
    expect(conn.welcome()).toBeUndefined();
    await until(h, () => conn.welcome() !== undefined, 'Welcome');
    const player = h.playerOf(conn);
    expect(h.system<RoundApi>('round').accountOf(player)).toBeGreaterThan(0);
    expect(await cityRound('anna')).toBe(roundId);

    h.disconnect(conn);
    await tickAndWait(h, queue, 3);
    expect(h.shard.playerCount).toBe(0);
    expect(await cityRound('anna')).toBeNull();
    expect((await verifyLedger(db.pool)).ok).toBe(true);
  });

  it('lehnt die zweite Seite in derselben Runde in der Datenbank ab (SideLocked)', async () => {
    const roundId = await ledger.openRound('shard-db-2', 'test');
    // Das Konto steht schon als Polizist in der Runde (z. B. aus einem früheren Prozess).
    const pre = await ledger.exec(`${roundId}:extern`, {
      kind: 'enter',
      roundId,
      uid: 'bert',
      side: 'police',
    });
    expect(pre.ok).toBe(true);
    await ledger.exec(`${roundId}:extern-leave`, {
      kind: 'leave',
      roundId,
      accountId: pre.ok && pre.data.kind === 'enter' ? pre.data.accountId : 0,
      activeMinutes: 0,
    });
    const queue = new ClientLedgerQueue({ client: ledger, roundId });
    h = await createHarness({ ledger: queue });
    const conn = h.join('bert', 'Bert');
    await until(h, () => conn.kick() !== undefined, 'Kick');
    expect(conn.kick()?.reason).toBe(KickReason.SideLocked);
    expect(h.shard.playerCount).toBe(0);
  });

  it('wiederholt nach Abbruch nach dem Commit mit demselben Schlüssel und bucht einmal', async () => {
    const roundId = await ledger.openRound('shard-db-3', 'test');
    let attempts = 0;
    const lossy: LedgerClient = {
      exec(idem: string, op: ShardOp): Promise<ShardOutcome> {
        attempts++;
        const answer = ledger.exec(idem, op);
        // Erster Versuch: Commit in PostgreSQL, dann ist die Verbindung weg.
        return attempts === 1 ? answer.then(() => Promise.reject(new Error('reset'))) : answer;
      },
      heartbeat: (id) => ledger.heartbeat(id),
    };
    const queue = new ClientLedgerQueue({ client: lossy, roundId, limits: { retryBaseMs: 1 } });
    h = await createHarness({ ledger: queue });
    const conn = h.join('carla', 'Carla');
    await until(h, () => conn.welcome() !== undefined, 'Welcome nach Wiederholung');
    expect(attempts).toBe(2);
    expect(h.telemetry.count('ledger_retry')).toBe(1);
    const { rows } = await db.pool.query<{ n: string }>(
      "SELECT count(*) AS n FROM ledger_tx WHERE kind = 'enter' AND round_id = $1",
      [roundId],
    );
    expect(Number(rows[0]?.n)).toBe(1);
    expect((await verifyLedger(db.pool)).ok).toBe(true);
  });

  it('schließt die Runde mit closeRound und Gehalt, danach stimmt das Ledger', async () => {
    const roundId = await ledger.openRound('shard-db-4', 'test');
    const queue = new ClientLedgerQueue({ client: ledger, roundId });
    h = await createHarness({
      ledger: queue,
      round: { ticks: 40, joinUntilTick: 20, finalFromTick: 30 },
    });
    const harness = h;
    const cop = h.join('olga', 'Olga', { side: 'police' });
    await until(h, () => cop.welcome() !== undefined, 'Welcome');
    vi.spyOn(h.system<BountySystem>('bounty'), 'activeMinutes').mockReturnValue(4);
    const keep = (): void => {
      if (!cop.closed) harness.input(cop);
    };
    await tickAndWait(h, queue, 45, keep);
    expect(h.system<RoundApi>('round').phase()).toBe(RoundPhase.Ended);
    await tickAndWait(h, queue, 160, keep);
    expect(cop.kick()?.reason).toBe(KickReason.RoundOver);
    expect(h.shard.finished()).toEqual({ code: 0, reason: 'over' });
    const { rows } = await db.pool.query<{ state: string }>(
      'SELECT state FROM rounds WHERE id = $1',
      [roundId],
    );
    expect(rows[0]?.state).toBe('closed');
    expect(await cityRound('olga')).toBeNull();
    const olga = await ledger.login('olga');
    expect(await ledger.balance(olga.accountId)).toBe(4 * 60);
    expect((await verifyLedger(db.pool)).ok).toBe(true);
  });
});
