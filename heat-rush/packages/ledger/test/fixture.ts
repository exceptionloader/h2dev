// Gemeinsame Bausteine der Ledger-Tests: Uhr, Zufall und kleine Abläufe, die für PgLedger und
// MemoryLedger gleich aussehen.
import { expect } from 'vitest';
import type { ShardOp, ShardOutcome, ShardResult } from '../src/contract';
import type { MemoryLedger } from '../src/memory';
import type { PgLedger } from '../src/pg';

export type AnyLedger = PgLedger | MemoryLedger;

/** Feste Startzeit, damit Perioden und Zeitfenster in jedem Lauf gleich liegen. */
export const T0 = Date.UTC(2026, 11, 2, 12, 0, 0);

export class FakeClock {
  ms = T0;
  readonly now = (): number => this.ms;
  advance(ms: number): void {
    this.ms += ms;
  }
}

/** Kleiner deterministischer Zufall (mulberry32) für Test-Abläufe und Hehler-Faktoren. */
export function seeded(seed: number): {
  next(): number;
  int(min: number, maxExclusive: number): number;
  pick<T>(list: readonly T[]): T;
} {
  let a = seed >>> 0;
  const next = (): number => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  return {
    next,
    int: (min, maxExclusive) => min + Math.floor(next() * (maxExclusive - min)),
    pick: <T>(list: readonly T[]): T => {
      const v = list[Math.floor(next() * list.length)];
      if (v === undefined) throw new Error('leere Liste');
      return v;
    },
  };
}

/** Schickt Buchungen einer Runde mit fortlaufenden Schlüsseln, wie die Warteschlange des Shards. */
export class RoundDriver {
  private seq = 0;
  constructor(
    readonly ledger: AnyLedger,
    readonly roundId: string,
  ) {}

  key(): string {
    return `${this.roundId}:${++this.seq}`;
  }

  exec(op: ShardOp, idem = this.key()): Promise<ShardOutcome> {
    return this.ledger.exec(idem, op);
  }

  async ok<K extends ShardResult['kind']>(
    op: ShardOp & { kind: K },
  ): Promise<Extract<ShardResult, { kind: K }>> {
    const out = await this.exec(op);
    if (!out.ok) throw new Error(`Buchung ${op.kind} abgelehnt: ${JSON.stringify(out)}`);
    return out.data as Extract<ShardResult, { kind: K }>;
  }

  async enter(uid: string, side: 'crew' | 'police' = 'crew'): Promise<number> {
    return (await this.ok({ kind: 'enter', roundId: this.roundId, uid, side })).accountId;
  }

  async crime(accountId: number, targetKey = 'kiosk:1', useCharge = false): Promise<number> {
    const r = await this.ok({
      kind: 'openCrime',
      roundId: this.roundId,
      accountId,
      targetKey,
      crime: 1,
      tick: 100,
      reported: true,
      useCharge,
    });
    return r.crimeEventId;
  }

  async mint(crimeEventId: number, baseValue = 300, category = 1): Promise<string> {
    const r = await this.ok({
      kind: 'mintLoot',
      roundId: this.roundId,
      crimeEventId,
      itemType: 1,
      category,
      baseValue,
    });
    return r.itemId;
  }

  /** Ein Delikt mit `n` Stücken für ein Konto. */
  async loot(accountId: number, n: number, baseValue = 300, targetKey?: string): Promise<string[]> {
    const crime = await this.crime(accountId, targetKey ?? `t:${accountId}:${this.seq}`);
    const ids: string[] = [];
    for (let i = 0; i < n; i++) ids.push(await this.mint(crime, baseValue));
    return ids;
  }
}

export function expectOk(out: ShardOutcome): ShardResult {
  expect(out.ok, JSON.stringify(out)).toBe(true);
  if (!out.ok) throw new Error('abgelehnt');
  return out.data;
}
