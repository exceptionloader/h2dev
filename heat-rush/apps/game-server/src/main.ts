import { createWriteStream } from 'node:fs';
import { JsonLinesShotSink } from '@heatrush/anticheat';
import { loadConfig, type GameServerConfig } from './config';
import { installFatalHandlers } from './fatal';
import { startGameServer, type GameServer } from './server';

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
  console.error(JSON.stringify({ ts: Date.now(), type: 'shot_log_failed', error: error.message }));
});
const shots = new JsonLinesShotSink((chunk) => {
  if (!shotLog) process.stdout.write(chunk);
  else if (!shotLogFailed) shotLog.write(chunk);
});

server = await startGameServer({ ...config, shots });
const running = server;

let closing = false;
const shutdown = (): void => {
  if (closing) return;
  closing = true;
  void running.close().then(() => process.exit(0));
};
// Vor der Meldung "listening": Wer auf sie wartet und sofort ein Signal schickt, trifft sonst
// einen Prozess ohne Signalbehandlung.
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);

console.log(
  JSON.stringify({
    ts: Date.now(),
    type: 'listening',
    port: running.port,
    path: config.path,
    maxPlayers: config.maxPlayers,
    levelId: config.levelId,
    originCheck: config.allowedOrigins !== null,
    pvs: config.pvsFile ?? 'off',
    visibilityWorker: config.visibilityWorker === true,
  }),
);
