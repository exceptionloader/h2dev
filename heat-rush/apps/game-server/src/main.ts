import { createWriteStream } from 'node:fs';
import { hostname } from 'node:os';
import { JsonLinesShotSink } from '@heatrush/anticheat';
import {
  MemoryLedger,
  PgLedger,
  createLedgerPool,
  verifyLedger,
  type LedgerAlarm,
} from '@heatrush/ledger';
import { loadConfig, type GameServerConfig } from './config';
import { installFatalHandlers } from './fatal';
import { ClientLedgerQueue } from './ledger/queue';
import { DEFAULT_LIMITS } from './limits';
import { startGameServer, type GameServer } from './server';
import type { ShardEnd } from './systems/round';

let config: GameServerConfig;
try {
  // NODE_ENV einzeln nennen: Im gebauten Server ersetzt tsup genau diesen Ausdruck durch
  // "production" (tsup.config.ts). Ein gebauter Server ist damit immer ein Produktionsserver.
  config = loadConfig({ ...process.env, NODE_ENV: process.env.NODE_ENV });
} catch (error) {
  // Verständliche Meldung statt Stacktrace: Hier liegt fast immer ein Fehler in der .env vor.
  console.error(`Konfigurationsfehler: ${error instanceof Error ? error.message : String(error)}`);
  process.exit(1);
}
const production = process.env.NODE_ENV === 'production';

/** Eine Zeile für den Betrieb (stdout, JSON wie die Telemetrie). */
function log(entry: Record<string, unknown>): void {
  console.log(JSON.stringify({ ts: Date.now(), ...entry }));
}

/** Alarm für den Betrieb (stderr): Nie an einen Client, immer an einen Menschen. */
function alarm(entry: Record<string, unknown>): void {
  console.error(JSON.stringify({ ts: Date.now(), ...entry }));
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

// Kennung des Shards im Ledger: openRound bricht ältere laufende Runden derselben Kennung ab
// (docs/design/M4.md 5.5). Sie muss also über Neustarts gleich bleiben (Hostname des Containers).
const shardId = (process.env.SHARD_ID ?? '').trim().slice(0, 64) || hostname().slice(0, 64);
const build = (process.env.BUILD_ID ?? '').trim().slice(0, 64) || 'dev';

// Das Ledger lebt so lange wie der Prozess. Mit LEDGER=memory (nur Entwicklung) bleiben Konten
// so über mehrere Runden erhalten, bis der Prozess endet.
const onAlarm = (entry: LedgerAlarm): void => alarm({ type: 'ledger_alarm', ...entry });
let pool: ReturnType<typeof createLedgerPool> | null = null;
let ledger: PgLedger | MemoryLedger;
if (config.ledger === 'pg') {
  // databaseUrl ist bei LEDGER=pg immer gesetzt (config.ts prüft das).
  // Die Rolle gilt ab der ersten Abfrage (Entwurf 5.3): Der Shard bucht nur mit den Rechten von
  // hr_shard, auch wenn das Login mehr dürfte. Ohne Mitgliedschaft startet er nicht.
  pool = createLedgerPool(config.databaseUrl ?? '', {
    max: DEFAULT_LIMITS.ledger.connections,
    role: 'hr_shard',
    applicationName: 'hr-shard',
  });
  ledger = new PgLedger(pool, { onAlarm });
} else {
  ledger = new MemoryLedger();
}

// Vor dem Start: Auch ein Fehler beim Hochfahren endet mit einer Logzeile und Code 1.
let server: GameServer | null = null;
installFatalHandlers({
  shutdown: () => server?.shard.shutdown(),
  tick: () => server?.shard.currentTick ?? 0,
});

// Erste Schuss-Telemetrie (M2): jeder Schuss als JSON-Zeile, ausgewertet ab M7.
const shotLog = config.shotLogFile ? createWriteStream(config.shotLogFile, { flags: 'a' }) : null;
let shotLogFailed = false;
// Eine volle Platte oder ein falscher Pfad kostet nur die Aufzeichnung, nie den Shard.
shotLog?.on('error', (error) => {
  if (shotLogFailed) return;
  shotLogFailed = true;
  alarm({ type: 'shot_log_failed', error: error.message });
});
const shots = new JsonLinesShotSink((chunk) => {
  if (!shotLog) process.stdout.write(chunk);
  else if (!shotLogFailed) shotLog.write(chunk);
});

let closing = false;
const shutdown = (): void => {
  if (closing) return;
  closing = true;
  void (async () => {
    await server?.close();
    await pool?.end().catch(() => undefined);
    process.exit(0);
  })();
};
// Vor der ersten Runde und der Meldung "listening": Wer auf sie wartet und sofort ein Signal
// schickt, trifft sonst einen Prozess ohne Signalbehandlung.
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);

/**
 * Eine Runde: openRound vor dem ersten Tick, dann der Shard bis zum Ende (docs/design/M4.md 4.2).
 * Liefert, wie sie endete. Nach einem regulären Ende prüft verifyLedger das ganze Ledger.
 */
async function playRound(): Promise<ShardEnd> {
  const roundId = await ledger.openRound(shardId, build);
  const queue = new ClientLedgerQueue({ client: ledger, roundId });
  const running = await startGameServer({
    ...config,
    shots,
    ledgerQueue: queue,
    heartbeat: () =>
      ledger.heartbeat(roundId).catch((error: unknown) => {
        alarm({ type: 'heartbeat_failed', roundId, error: errorText(error) });
        throw error;
      }),
  });
  server = running;
  log({
    type: 'listening',
    port: running.port,
    path: config.path,
    maxPlayers: config.maxPlayers,
    levelId: config.levelId,
    originCheck: config.allowedOrigins !== null,
    pvs: config.pvsFile ?? 'off',
    visibilityWorker: config.visibilityWorker === true,
    ledger: config.ledger,
    shardId,
    roundId,
  });

  const end = await running.finished;
  log({ type: 'round_end', roundId, reason: end.reason, code: end.code });
  if (end.reason === 'over') {
    // Außerhalb jedes Ticks: Der Shard ist schon leer. Ein Fehler ist ein Alarm, die Runde ist
    // trotzdem gebucht.
    try {
      const report = pool ? await verifyLedger(pool) : await ledger.verify();
      if (!report.ok) alarm({ type: 'ledger_alarm', kind: 'verify', detail: report.problems });
    } catch (error) {
      alarm({ type: 'ledger_alarm', kind: 'verify', detail: errorText(error) });
    }
  }
  if (!closing) await running.close();
  return end;
}

// In Produktion endet der Prozess mit der Runde (Code 0 regulär, 1 nach Abbruch), der Betrieb
// startet ihn neu. In der Entwicklung beginnt gleich die nächste Runde im selben Prozess.
for (;;) {
  const end = await playRound();
  if (closing) break;
  if (production || end.code !== 0) {
    await pool?.end().catch(() => undefined);
    process.exit(end.code);
  }
}
