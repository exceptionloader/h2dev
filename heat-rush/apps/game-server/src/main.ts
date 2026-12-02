import { loadConfig } from './config';
import { startGameServer } from './server';

const config = loadConfig();
const server = await startGameServer(config);
console.log(
  JSON.stringify({
    ts: Date.now(),
    type: 'listening',
    port: server.port,
    path: config.path,
    maxPlayers: config.maxPlayers,
    originCheck: config.allowedOrigins !== null,
  }),
);

let closing = false;
const shutdown = (): void => {
  if (closing) return;
  closing = true;
  void server.close().then(() => process.exit(0));
};
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
