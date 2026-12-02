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

server = await startGameServer(config);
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
    originCheck: config.allowedOrigins !== null,
  }),
);
