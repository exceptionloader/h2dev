import { createLedgerPool, PgLedger, type LedgerAlarm } from '@heatrush/ledger';
import { buildApp, type AppDeps } from './app';
import { loadConfig, type ApiConfig } from './config';
import { LedgerJobs } from './jobs';
import { PgRoundDirectory, type LedgerPool } from './rounds';

let config: ApiConfig;
try {
  // NODE_ENV einzeln nennen: Im gebauten Server ersetzt tsup genau diesen Ausdruck durch
  // "production" (tsup.config.ts). Ein gebauter Server ist damit immer ein Produktionsserver.
  config = loadConfig({ ...process.env, NODE_ENV: process.env.NODE_ENV });
} catch (error) {
  // Verständliche Meldung statt Stacktrace: Hier liegt fast immer ein Fehler in der .env vor.
  console.error(`Konfigurationsfehler: ${error instanceof Error ? error.message : String(error)}`);
  process.exit(1);
}

// Alarme des Ledgers (Schlüssel mit anderem Inhalt, Befund von verifyLedger) als eigene Logzeile,
// damit die Überwachung sie findet. Bis die App steht, schreibt console, danach ihr Logger.
let alarmLog = (entry: LedgerAlarm): void =>
  console.error(JSON.stringify({ ts: Date.now(), type: 'ledger_alarm', ...entry }));

let pool: LedgerPool | null = null;
const deps: AppDeps = {};
if (config.ledger === 'pg') {
  // databaseUrl ist bei LEDGER=pg immer gesetzt (config.ts prüft das).
  // Die API arbeitet nur mit den Rechten von hr_api (Entwurf 5.3): Sie legt keine Items an.
  pool = createLedgerPool(config.databaseUrl ?? '', {
    max: 8,
    role: 'hr_api',
    applicationName: 'hr-api',
  });
  deps.ledger = new PgLedger(pool, { onAlarm: (entry) => alarmLog(entry) });
  deps.rounds = new PgRoundDirectory(pool, config.shardId);
}

const app = buildApp(config, deps);
alarmLog = (entry) => app.log.error({ type: 'ledger_alarm', ...entry }, 'Ledger-Alarm');
// Absturz-Regel und Prüfung laufen nur mit echter Datenbank: Das Ledger im Speicher kennt keine
// fremden Runden.
const jobs = deps.ledger === undefined ? null : new LedgerJobs(deps.ledger, app.log);

await app.listen({ host: config.host, port: config.port });
jobs?.start();
const address = app.server.address();
// Bewusst nur unkritische Felder: Geheimnisse aus der Konfiguration gehören nie ins Log.
console.log(
  JSON.stringify({
    ts: Date.now(),
    type: 'listening',
    host: config.host,
    port: typeof address === 'object' && address !== null ? address.port : config.port,
    authMode: config.authMode,
    originCheck: config.allowedOrigins !== null,
    ledger: config.ledger,
  }),
);

let closing = false;
const shutdown = (): void => {
  if (closing) return;
  closing = true;
  // Falls offene Verbindungen das Schließen aufhalten, nach kurzer Frist trotzdem beenden.
  setTimeout(() => process.exit(1), 5_000).unref();
  void (async () => {
    await jobs?.stop();
    await app.close();
    await pool?.end();
    process.exit(0);
  })();
};
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
