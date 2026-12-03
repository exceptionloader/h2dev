import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  defineConfig,
  loadEnv,
  type Connect,
  type Plugin,
  type ProxyOptions,
  type UserConfig,
} from 'vite';
// Nur das erzeugte Manifest (Namen, Größen), kein Code der Karte: Es steht ohnehin im Client-Paket.
import {
  PORT_SOLANO_CHUNKS,
  PORT_SOLANO_TILES,
} from '../../packages/content/src/portsolano/manifest';

/** Die Datei .env liegt im Wurzelverzeichnis des Monorepos (../..), egal von wo Vite startet. */
const ENV_DIR = fileURLToPath(new URL('../..', import.meta.url));
/** Ordner des Clients (Wurzel von Vite). */
const CLIENT_DIR = fileURLToPath(new URL('.', import.meta.url));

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
  // M5: Werkzeuge für Karte und Bots, Fahrpläne und Stellen von Port Solano. tools/perf fehlt
  // absichtlich: Die Messszene (bench.html) läuft nur im Dev-Server und nie im Produktions-Build.
  '/tools/mapgen/',
  '/tools/bots/',
  '/game-server/src/content/plan/',
];
/**
 * Gebackene Sichtbarkeits-Tabellen, egal wo sie liegen, und seit M5 jede Datei mit
 * Server-Inhalt eines Levels (portsolano.server.ts und künftige *.server.ts).
 */
const SERVER_FILES = /(\.pvs|\.server\.ts)(\?.*)?$/;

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

/** Hierhin schreibt `pnpm map:build` die Kacheln (docs/design/M5.md 3.2). */
export const MAP_DIST = join(ENV_DIR, 'tools/mapgen/dist');
/** Der Hash steht im Dateinamen: Eine neue Karte hat neue Namen, alte Kopien veralten nie. */
export const MAP_CACHE_CONTROL = 'public, max-age=31536000, immutable';

/** Eine öffentliche Karten-Datei, wie der Client sie lädt (world/tiles.ts, world/chunks.ts). */
export interface MapFile {
  folder: 'tiles' | 'chunks';
  level: number;
  file: string;
  bytes: number;
}

/** Level, dessen Kacheln ausgeliefert werden (PORT_SOLANO_ID, im Test gegen das Level geprüft). */
export const MAP_LEVEL = 4;

/**
 * Alles, was Dev-Server, Vorschau und Build von der Karte ausliefern: genau die Dateien aus dem
 * Manifest des Client-Pakets. Server-Daten (manifest.json für TILES_DIR, 4.pvs, Fahrspuren,
 * Stellen, Fahrpläne) stehen nicht darin und gelangen so nie in den Client.
 */
export function publicMapFiles(): MapFile[] {
  return [
    ...PORT_SOLANO_TILES.map((ref) => ({
      folder: 'tiles' as const,
      level: MAP_LEVEL,
      file: ref.file,
      bytes: ref.bytes,
    })),
    ...PORT_SOLANO_CHUNKS.map((ref) => ({
      folder: 'chunks' as const,
      level: MAP_LEVEL,
      file: ref.file,
      bytes: ref.bytes,
    })),
  ];
}

/** Pfad relativ zur Wurzel der Seite, wie in assetPath (world/tiles.ts). */
export function mapFilePath(file: MapFile): string {
  return `${file.folder}/${file.level}/${file.file}`;
}

/**
 * Passt der Inhalt zum Manifest? Größe wie dort, und der Name trägt die ersten 8 Zeichen des
 * SHA-256 (tiling.ts). Eine veraltete Datei aus einem älteren map:build wird so nie mit einem
 * Jahr Cache ausgeliefert.
 */
export function mapFileValid(file: MapFile, bytes: Uint8Array): boolean {
  if (bytes.byteLength !== file.bytes) return false;
  const parts = file.file.split('.');
  const hash = parts[parts.length - 2] ?? '';
  return createHash('sha256').update(bytes).digest('hex').startsWith(hash) && hash.length === 8;
}

function readMapFile(dir: string, file: MapFile): Uint8Array | null {
  try {
    const bytes = readFileSync(join(dir, mapFilePath(file)));
    return mapFileValid(file, bytes) ? bytes : null;
  } catch {
    return null;
  }
}

export interface MapFilesOptions {
  /** Quelle der Dateien (Standard: tools/mapgen/dist). */
  sourceDir?: string;
  /** false: Der Build kopiert nichts (Prüfseite für perf:csp). */
  copy?: boolean;
  /** Baut fehlende Dateien (Standard: pnpm map:build). */
  rebuild?: () => void;
}

function runMapBuild(): void {
  console.log('[heatrush-map-files] Karten-Dateien fehlen oder sind veraltet: pnpm map:build');
  const result = spawnSync('pnpm', ['map:build'], { cwd: ENV_DIR, stdio: 'inherit' });
  if (result.status !== 0) throw new Error('pnpm map:build ist fehlgeschlagen');
}

/**
 * Kollisions- und Darstellungs-Kacheln vom eigenen Ursprung (docs/design/M5.md 5): Dev-Server und
 * Vorschau liefern sie unter /tiles/<level>/ und /chunks/<level>/ aus, der Build kopiert sie
 * nach dist. Unter diesen Pfaden gibt es nur Dateien aus dem Manifest, alles andere ist 404
 * (auch keine index.html als Rückfall, die der Client sonst als kaputte Kachel läse).
 */
export function mapFiles(options: MapFilesOptions = {}): Plugin {
  const sourceDir = options.sourceDir ?? MAP_DIST;
  const files = publicMapFiles();
  const byPath = new Map(files.map((file) => [`/${mapFilePath(file)}`, file]));
  let warned = false;
  const handler =
    (dir: () => string): Connect.NextHandleFunction =>
    (req, res, next) => {
      const path = (req.url ?? '').split('?')[0] ?? '';
      if (!/^\/(?:tiles|chunks)\//.test(path)) {
        next();
        return;
      }
      const file = byPath.get(path);
      const bytes = file && (req.method === 'GET' || req.method === 'HEAD') ? readMapFile(dir(), file) : null;
      if (!bytes) {
        if (file && !warned) {
          warned = true;
          console.warn(`[heatrush-map-files] ${path} fehlt oder ist veraltet: pnpm map:build`);
        }
        res.statusCode = 404;
        res.setHeader('Cache-Control', 'no-store');
        res.end();
        return;
      }
      res.statusCode = 200;
      res.setHeader('Content-Type', 'application/octet-stream');
      res.setHeader('Content-Length', String(bytes.byteLength));
      res.setHeader('Cache-Control', MAP_CACHE_CONTROL);
      res.end(req.method === 'HEAD' ? undefined : bytes);
    };
  return {
    name: 'heatrush-map-files',
    configureServer(server) {
      server.middlewares.use(handler(() => sourceDir));
    },
    // Die Vorschau zeigt den Build: Die Dateien kommen aus dist, nicht aus tools/mapgen.
    configurePreviewServer(server) {
      const dist = resolve(server.config.root, server.config.build.outDir);
      server.middlewares.use(handler(() => dist));
    },
    generateBundle() {
      if (options.copy === false) return;
      let missing = files.filter((file) => readMapFile(sourceDir, file) === null);
      if (missing.length > 0) {
        (options.rebuild ?? runMapBuild)();
        missing = files.filter((file) => readMapFile(sourceDir, file) === null);
      }
      if (missing.length > 0) {
        this.error(
          `${missing.length} Karten-Dateien fehlen oder passen nicht zum Manifest ` +
            `(${missing.slice(0, 3).map(mapFilePath).join(', ')}). pnpm map:build ausführen.`,
        );
      }
      for (const file of files) {
        this.emitFile({
          type: 'asset',
          fileName: mapFilePath(file),
          source: readMapFile(sourceDir, file)!,
        });
      }
    },
  };
}

/**
 * Modus der Prüfseite für `pnpm perf:csp` (csp-check.html): eigener Build mit nur dieser Seite.
 * Der Produktions-Build hat nur index.html als Eingang, Messszene und Prüfseite fehlen darin.
 */
export const CSP_CHECK_MODE = 'csp-check';

/** Eingänge des Builds je Modus. undefined: Vite nimmt index.html (Produktion). */
export function buildInput(mode: string): Record<string, string> | undefined {
  return mode === CSP_CHECK_MODE ? { 'csp-check': join(CLIENT_DIR, 'csp-check.html') } : undefined;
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
  const input = buildInput(mode);

  const config: UserConfig = {
    // In den Client gelangen nur Variablen mit dem Präfix VITE_ (Standard von Vite).
    envDir: ENV_DIR,
    plugins: [forbidServerImports(), mapFiles({ copy: mode !== CSP_CHECK_MODE })],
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
        ...(input ? { input } : {}),
        output: {
          manualChunks: (id) =>
            id.includes('rapier3d-deterministic-compat') ? 'rapier' : undefined,
        },
      },
    },
  };
  return config;
});
