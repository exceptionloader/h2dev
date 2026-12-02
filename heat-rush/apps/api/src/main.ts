import { buildApp } from './app';
import { loadConfig, type ApiConfig } from './config';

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

const app = buildApp(config);
await app.listen({ host: config.host, port: config.port });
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
  }),
);

let closing = false;
const shutdown = (): void => {
  if (closing) return;
  closing = true;
  // Falls offene Verbindungen das Schließen aufhalten, nach kurzer Frist trotzdem beenden.
  setTimeout(() => process.exit(1), 5_000).unref();
  void app.close().then(() => process.exit(0));
};
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
