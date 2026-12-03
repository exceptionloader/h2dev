import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { defineConfig, loadEnv, type Plugin, type ProxyOptions } from 'vite';

/** Die Datei .env liegt im Wurzelverzeichnis des Monorepos (../..), egal von wo Vite startet. */
const ENV_DIR = fileURLToPath(new URL('../..', import.meta.url));

/**
 * Ordner, aus denen der Dev-Server Dateien ausliefern darf. Ohne diese Liste gibt Vite jede
 * Datei des Workspaces unter /@fs/ heraus (Konzept, Anti-Cheat-Doku, Red-Team-Werkzeuge), und
 * über einen Tunnel für Discord ist der Dev-Server öffentlich. Ein neues Workspace-Paket, das
 * der Client importiert, muss hier ergänzt werden.
 */
export const CLIENT_SOURCE_DIRS = [
  'apps/client',
  'packages/protocol',
  'packages/sim',
  'packages/content',
  'packages/client-core',
  'node_modules',
] as const;

/**
 * Standard-Adresse von Dev-Server und Vorschau: nur der eigene Rechner. Sie leiten /api und /ws
 * an API und Game-Server weiter. Auf allen Schnittstellen wäre die Entwickler-Anmeldung damit
 * aus dem ganzen Netz erreichbar, obwohl die API selbst nur auf 127.0.0.1 lauscht.
 */
export const DEFAULT_DEV_HOST = '127.0.0.1';

/**
 * Adresse, auf der Dev-Server und Vorschau lauschen. DEV_HOST nur setzen, wenn der Dev-Server
 * bewusst im Netz erreichbar sein soll. Ein Tunnel braucht das nicht, er verbindet sich selbst
 * mit 127.0.0.1.
 */
export function devServerHost(devEnv: Readonly<Record<string, string | undefined>>): string {
  return devEnv.DEV_HOST?.trim() || DEFAULT_DEV_HOST;
}

/** Absolute Pfade der Ordner aus CLIENT_SOURCE_DIRS unterhalb der Wurzel des Monorepos. */
export function devServerFsAllow(root: string): string[] {
  return CLIENT_SOURCE_DIRS.map((dir) => join(root, dir));
}

const SERVER_PACKAGES = [
  '@heatrush/session',
  '@heatrush/anticheat',
  '@heatrush/game-server',
  '@heatrush/api',
  // Werkzeuge des Servers (M3): Bake der Sichtbarkeits-Tabellen und Auswertung der Mitschnitte.
  '@heatrush/pvs-bake',
  '@heatrush/fogcheck',
  // Ledger (M4): Buchführung, Preise, Formeln und Datenbank-Treiber.
  '@heatrush/ledger',
  '@heatrush/pgtest',
];
const SERVER_PATHS = [
  '/apps/game-server/',
  '/apps/api/',
  '/packages/session/',
  '/packages/anticheat/',
  // Fog-of-War (M3): schon von '/apps/game-server/' erfasst, hier noch einmal beim Namen
  // genannt, damit ein späterer Umzug dieser Ordner sie nicht versehentlich freigibt.
  '/game-server/src/visibility/',
  '/game-server/src/content/',
  '/game-server/data/',
  '/tools/pvs-bake/',
  '/tools/fogcheck/',
  // M4: Ledger, Warteschlange und der Wegwerf-Server der Tests.
  '/packages/ledger/',
  '/game-server/src/ledger/',
  '/tools/pgtest/',
];
/** Gebackene Sichtbarkeits-Tabellen, egal wo sie liegen. */
const SERVER_FILES = /\.pvs(\?.*)?$/;

/** Gehört dieser Import zum Server? Dann bricht der Build ab (siehe forbidServerImports). */
export function isServerCode(id: string): boolean {
  const normalized = id.replaceAll('\\', '/');
  return (
    SERVER_PACKAGES.some((name) => normalized === name || normalized.startsWith(`${name}/`)) ||
    SERVER_PATHS.some((path) => normalized.includes(path)) ||
    SERVER_FILES.test(normalized)
  );
}

/**
 * Serverseitiger Code (Ticket-Signatur, Anti-Cheat, Sichtbarkeits-Tabellen, Server-Daten der
 * Level) darf nie im Client-Bundle landen.
 * Der Build bricht ab, sobald irgendein Modul so etwas importiert, auch indirekt.
 */
function forbidServerImports(): Plugin {
  const fail = (what: string, importer: string | undefined): never => {
    throw new Error(
      `[forbid-server-imports] "${what}" ist serverseitiger Code und darf nicht in den ` +
        `Client gelangen (importiert von ${importer ?? 'unbekannt'}).`,
    );
  };
  return {
    name: 'forbid-server-imports',
    enforce: 'pre',
    resolveId(source, importer) {
      if (isServerCode(source)) fail(source, importer);
      return null;
    },
    // Zweites Netz: Relative Pfade wie "../session/src" verraten sich erst nach dem Auflösen.
    load(id) {
      if (isServerCode(id)) fail(id, undefined);
      return null;
    },
  };
}

const stripProxyPrefix = (path: string): string => path.replace(/^\/\.proxy/, '');

function port(raw: string | undefined, fallback: number): number {
  const value = Number(raw);
  return Number.isInteger(value) && value > 0 && value < 65536 ? value : fallback;
}

export default defineConfig(({ mode }) => {
  // Nur Variablen mit dem Präfix DEV_ laden: Geheimnisse aus .env bleiben hier außen vor.
  const devEnv = loadEnv(mode, ENV_DIR, 'DEV_');
  // DEV_API_PORT und DEV_GAME_PORT: abweichende Ports der lokalen Server (z. B. im Rauchtest).
  const apiTarget = `http://127.0.0.1:${port(devEnv.DEV_API_PORT, 3001)}`;
  const gameTarget = `ws://127.0.0.1:${port(devEnv.DEV_GAME_PORT, 3002)}`;
  // "/.proxy/..." ist der Pfad, den der Client in Discord benutzt. So funktioniert die Activity
  // in der Entwicklung auch über einen Tunnel direkt auf diesen Dev-Server.
  const proxy: Record<string, ProxyOptions> = {
    '/api': { target: apiTarget },
    '/ws': { target: gameTarget, ws: true },
    '/.proxy/api': { target: apiTarget, rewrite: stripProxyPrefix },
    '/.proxy/ws': { target: gameTarget, ws: true, rewrite: stripProxyPrefix },
  };
  // DEV_ALLOWED_HOSTS (kommagetrennt) erlaubt den Hostnamen eines Tunnels für Tests in Discord.
  const tunnelHosts = (devEnv.DEV_ALLOWED_HOSTS ?? '')
    .split(',')
    .map((name) => name.trim())
    .filter((name) => name.length > 0);
  const host = devServerHost(devEnv);

  return {
    // In den Client gelangen nur Variablen mit dem Präfix VITE_ (Standard von Vite).
    envDir: ENV_DIR,
    plugins: [forbidServerImports()],
    server: {
      port: 5173,
      strictPort: true,
      host,
      allowedHosts: tunnelHosts,
      proxy,
      fs: { strict: true, allow: devServerFsAllow(ENV_DIR) },
    },
    preview: { port: 4173, strictPort: true, host, allowedHosts: tunnelHosts, proxy },
    // Rapier (WASM als Base64 eingebettet) braucht keinen Eintrag in optimizeDeps: Vite findet
    // es beim Start über die verlinkten Workspace-Pakete und bündelt es für den Dev-Server vor.
    build: {
      target: 'es2022',
      // Source-Maps werden nie ausgeliefert: Sie würden den lesbaren Quelltext mitliefern.
      sourcemap: false,
      // Rapier bettet sein WASM als Base64 ein (rund 4 MB). Als eigener Brocken bleibt es im
      // Cache des Browsers, wenn sich nur der Spielcode ändert.
      chunkSizeWarningLimit: 4500,
      rollupOptions: {
        output: {
          manualChunks: (id) =>
            id.includes('rapier3d-deterministic-compat') ? 'rapier' : undefined,
        },
      },
    },
  };
});
