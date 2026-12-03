/**
 * Kindprozess des Absturz-Tests (docs/design/M4.md 8.3 "crash"): ein Shard mit 12 Bots gegen
 * echtes PostgreSQL, im Zeitraffer, bis der Elternprozess ihn mit SIGKILL beendet.
 *
 * HR_CRASH_AT legt eine feste Stelle fest, an der der Prozess sich selbst mit SIGKILL beendet,
 * sobald die erste passende Buchung (extract oder seize) dort ankommt:
 *   before-send     vor dem Senden an die Datenbank,
 *   after-commit    nach dem Commit, bevor die Warteschlange die Antwort hat,
 *   before-deliver  Antwort in der Warteschlange, aber vor onLedger im nächsten Tick.
 * Gelesen wird HR_CRASH_AT nur mit NODE_ENV=test; ohne startet der Prozess gar nicht.
 *
 * Ausgabe: eine JSON-Zeile pro Ereignis (ready, crash, stats, done) auf stdout.
 */
import type { LedgerClient, ShardOp, ShardOutcome } from '../../../packages/ledger/src/index';
import { PgLedger, createLedgerPool } from '../../../packages/ledger/src/index';
import { ClientLedgerQueue } from '../../../apps/game-server/src/ledger/queue';
import { ChaosRunner, type ChaosMemberDef } from './chaos';
import { copSpots, createChaosShard } from './chaos-server';

export type CrashOp = 'extract' | 'seize';
export type CrashPoint = 'before-send' | 'after-commit' | 'before-deliver';
export interface CrashAt {
  op: CrashOp;
  point: CrashPoint;
}

const CRASH_OPS: readonly CrashOp[] = ['extract', 'seize'];
const CRASH_POINTS: readonly CrashPoint[] = ['before-send', 'after-commit', 'before-deliver'];

/** "extract:after-commit" → { op, point }. Leer: keine feste Stelle. Unsinn: Fehler. */
export function parseCrashAt(value: string | undefined): CrashAt | null {
  if (value === undefined || value === '') return null;
  const [op, point] = value.split(':');
  if (!CRASH_OPS.includes(op as CrashOp) || !CRASH_POINTS.includes(point as CrashPoint)) {
    throw new Error(`HR_CRASH_AT ungültig: ${value}`);
  }
  return { op: op as CrashOp, point: point as CrashPoint };
}

function emit(line: Record<string, unknown>): void {
  process.stdout.write(`${JSON.stringify(line)}\n`);
}

function die(at: CrashAt, idem: string): never {
  emit({ type: 'crash', op: at.op, point: at.point, idem });
  // Kein Aufräumen, kein Flush der Datenbank: genau das soll der Test sehen.
  process.kill(process.pid, 'SIGKILL');
  throw new Error('SIGKILL kam nicht an');
}

/** LedgerClient, der an der festen Stelle den Prozess beendet. */
class CrashingLedger implements LedgerClient {
  /** Die Antwort ist in der Warteschlange: vor dem nächsten Tick sterben. */
  private pending: string | null = null;

  constructor(
    private readonly inner: LedgerClient,
    private readonly at: CrashAt | null,
  ) {}

  async exec(idem: string, op: ShardOp): Promise<ShardOutcome> {
    const at = this.at;
    const hit = at !== null && op.kind === at.op;
    if (hit && at.point === 'before-send') die(at, idem);
    const result = await this.inner.exec(idem, op);
    if (hit && at.point === 'after-commit') die(at, idem);
    if (hit && at.point === 'before-deliver') this.pending = idem;
    return result;
  }

  heartbeat(roundId: string): Promise<'ok' | 'aborted'> {
    return this.inner.heartbeat(roundId);
  }

  /** Vor jedem Tick: Lag eine Antwort bereit, stirbt der Prozess vor ihrem onLedger. */
  beforeTick(): void {
    if (this.pending !== null && this.at !== null) die(this.at, this.pending);
  }
}

export const CRASH_SECRET = 'crash-secret-crash-secret-crash-secret-12';

/** Die 12 Bots: 8 Räuber und 4 Polizisten, dieselben Konten in jedem Lauf. */
export function crashMembers(): ChaosMemberDef[] {
  return [
    ...Array.from({ length: 8 }, (_, i) => ({ uid: `crash-r${i}`, side: 'crew' as const })),
    ...Array.from({ length: 4 }, (_, i) => ({ uid: `crash-c${i}`, side: 'police' as const })),
  ];
}

async function main(): Promise<void> {
  if (process.env.NODE_ENV !== 'test') throw new Error('Nur mit NODE_ENV=test');
  const url = process.env.DATABASE_URL;
  if (!url) throw new Error('DATABASE_URL fehlt');
  const shardId = process.env.SHARD_ID ?? 'crash';
  const seed = Number(process.env.SEED ?? '1') >>> 0;
  const maxTicks = Number(process.env.MAX_TICKS ?? '60000');
  const at = parseCrashAt(process.env.HR_CRASH_AT);
  const pool = createLedgerPool(url, { role: 'hr_shard', max: 4, applicationName: 'hr-crash' });
  const pg = new PgLedger(pool);
  const roundId = await pg.openRound(shardId, 'crash-test');
  const ledger = new CrashingLedger(pg, at);
  const queue = new ClientLedgerQueue({ client: ledger, roundId });
  const chaos = await createChaosShard({
    ledger: queue,
    secret: CRASH_SECRET,
    seed,
    beforeTick: () => ledger.beforeTick(),
  });
  const runner = new ChaosRunner(chaos.host, {
    seed,
    members: crashMembers(),
    copSpots: copSpots(),
    extractChance: 0.5,
    surrenderChance: 0.3,
    disconnectPerTick: 0.0005,
  });
  runner.start();
  emit({ type: 'ready', roundId, pid: process.pid });
  // Lebenszeichen wie server.ts: Ohne würde die API die Runde nach 60 s für abgestürzt halten.
  let beating = false;
  const heartbeat = setInterval(() => {
    if (beating) return;
    beating = true;
    void pg.heartbeat(roundId).finally(() => {
      beating = false;
    });
  }, 2000);
  for (let tick = 1; tick <= maxTicks; tick++) {
    await runner.step();
    if (tick % 600 === 0) {
      emit({ type: 'stats', tick, crime: runner.crimeStats(), cops: runner.copStats() });
    }
  }
  clearInterval(heartbeat);
  emit({ type: 'done', crime: runner.crimeStats(), cops: runner.copStats() });
  runner.close();
  chaos.dispose();
  await pool.end();
}

// Nur als eigener Prozess starten, nicht beim Einbinden (parseCrashAt in Tests).
if (process.argv[1]?.endsWith('crash-child.ts')) {
  main().catch((error: unknown) => {
    emit({ type: 'error', message: error instanceof Error ? error.message : String(error) });
    process.exit(1);
  });
}
