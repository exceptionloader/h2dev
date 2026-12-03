// Vergleich der Endzustände von MemoryLedger (Referenz) und PgLedger über die Namen eines Executors.
import { expect } from 'vitest';
import type { MemoryLedger } from '../src/memory';
import type { PgLedger } from '../src/pg';
import type { Executor } from './generator';

const ASSETS = ['cash', 'rep', 'rank'] as const;

export async function compareFinal(
  pg: PgLedger,
  pgExec: Executor,
  mem: MemoryLedger,
  memExec: Executor,
  context: string,
): Promise<void> {
  // Konten: Salden, Inventar und Schließfach pro uid.
  for (const [uid, memId] of memExec.accounts) {
    const pgId = pgExec.accounts.get(uid);
    expect(pgId, `${context}: Konto ${uid} fehlt in PostgreSQL`).toBeDefined();
    if (pgId === undefined) continue;
    for (const asset of ASSETS) {
      expect(await pg.balance(pgId, asset), `${context}: ${uid} ${asset}`).toBe(
        await mem.balance(memId, asset),
      );
    }
    const pgLocker = await pg.locker(pgId);
    const memLocker = await mem.locker(memId);
    expect(pgLocker.inventory, `${context}: Inventar ${uid}`).toEqual(memLocker.inventory);
    const named = (view: typeof pgLocker, exec: Executor) =>
      view.items
        .map((i) => ({ ...i, id: exec.itemName(i.id) }))
        .sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
    expect(named(pgLocker, pgExec), `${context}: Schließfach ${uid}`).toEqual(
      named(memLocker, memExec),
    );
    const pgView = await pg.account(pgId);
    const memView = await mem.account(memId);
    expect(pgView?.inCity, `${context}: in der Stadt ${uid}`).toBe(memView?.inCity);
  }
  // Items: Zustand und Halter jedes geprägten Stücks.
  const ids = [...pgExec.items.values()];
  const rows = await pg.pool.query<{ id: string; state: string; holder: string | null }>(
    'SELECT id, state, holder FROM items WHERE id = ANY($1::uuid[])',
    [ids],
  );
  const pgItems = new Map(rows.rows.map((r) => [r.id, r]));
  let compared = 0;
  for (const [label, memId] of memExec.items) {
    const m = mem.itemState(memId);
    const pgId = pgExec.items.get(label);
    const p = pgId === undefined ? undefined : pgItems.get(pgId);
    if (m === undefined) {
      expect(p, `${context}: Item ${label} nur in PostgreSQL`).toBeUndefined();
      continue;
    }
    compared++;
    expect(p?.state, `${context}: Item ${label}`).toBe(m.state);
    const memHolder = m.holder === null ? null : nameOf(memExec, m.holder);
    const pgHolder = p === undefined || p.holder === null ? null : nameOf(pgExec, Number(p.holder));
    expect(pgHolder, `${context}: Halter von ${label}`).toBe(memHolder);
  }
  expect(compared).toBeGreaterThan(0);
}

function nameOf(exec: Executor, accountId: number): string | undefined {
  for (const [uid, id] of exec.accounts) if (id === accountId) return uid;
  return undefined;
}

/** Summe der Systemkonten in PostgreSQL, Schlüssel `<name>:<asset>`. */
export async function systemSheet(pg: PgLedger): Promise<Map<string, number>> {
  const r = await pg.pool.query<{ name: string; asset: string; amount: string }>(
    `SELECT l.name, b.asset, b.amount FROM balances b JOIN ledger_accounts l ON l.id = b.account_id
     WHERE l.kind <> 'player' AND b.amount <> 0`,
  );
  return new Map(r.rows.map((x) => [`${x.name}:${x.asset}`, Number(x.amount)]));
}

/** Systemkonten aus einer oder mehreren Referenzen, Schlüssel wie systemSheet. */
export function memorySystemSheet(mems: MemoryLedger[]): Map<string, number> {
  const out = new Map<string, number>();
  for (const mem of mems) {
    for (const [key, amount] of mem.balanceSheet()) {
      if (key.startsWith('player:')) continue;
      out.set(key, (out.get(key) ?? 0) + amount);
    }
  }
  for (const [k, v] of [...out]) if (v === 0) out.delete(k);
  return out;
}
