/**
 * Ledger im Speicher für Entwicklung und Tests (LEDGER=memory, createHarness): dieselben Regeln wie
 * PostgreSQL (MemoryLedger aus packages/ledger), synchron gebucht in pump(). In Produktion startet
 * der Server damit nicht (config.ts).
 *
 * NUR SERVERSEITIG.
 */
import { MemoryLedger, type MemoryLedgerOptions } from '@heatrush/ledger';
import type { LedgerLimits } from '../limits';
import { ClientLedgerQueue } from './queue';

export interface MemoryLedgerQueue {
  ledger: MemoryLedger;
  queue: ClientLedgerQueue;
  /** Die eben eröffnete Runde. */
  roundId: string;
}

export interface MemoryLedgerQueueOptions extends MemoryLedgerOptions {
  /** Ein vorhandenes Ledger (mehrere Shards gegen dasselbe Ledger). Sonst ein neues. */
  ledger?: MemoryLedger;
  shardId?: string;
  build?: string;
  limits?: Partial<LedgerLimits>;
  /** Uhr der Warteschlange in Millisekunden. */
  now?: () => number;
}

/** Eröffnet eine Runde in einem MemoryLedger und liefert die Warteschlange dazu. */
export function createMemoryLedgerQueue(options: MemoryLedgerQueueOptions = {}): MemoryLedgerQueue {
  const {
    ledger: given,
    shardId = 'shard-dev',
    build = 'dev',
    limits,
    now,
    ...ledgerOptions
  } = options;
  const ledger = given ?? new MemoryLedger(ledgerOptions);
  const roundId = ledger.openRoundSync(shardId, build);
  const queue = new ClientLedgerQueue({
    client: ledger,
    roundId,
    ...(limits ? { limits } : {}),
    ...(now ? { now } : {}),
  });
  return { ledger, queue, roundId };
}
