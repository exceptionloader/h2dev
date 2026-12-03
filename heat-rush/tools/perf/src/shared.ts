/**
 * Gemeinsames der Budget-Skripte (docs/design/M5.md 1.3, 8.3): Playwright laden, den Dev-Server
 * des Clients starten und sicher beenden, Karten-Dateien aus tools/mapgen/dist ausliefern.
 *
 * Playwright gehört nicht zu den Projekt-Abhängigkeiten (wie beim Rauchtest): Es kommt aus dem
 * Projekt oder aus den globalen Modulen neben dem laufenden Node. Browser nur Chromium.
 */
import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { connect } from 'node:net';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
export const REPO_ROOT = resolve(here, '../../..');
export const MAPGEN_DIST = join(REPO_ROOT, 'tools/mapgen/dist');

/** Nur das, was die Skripte von Playwright brauchen (keine Typen im Projekt). */
export interface PwRoute {
  request(): { url(): string };
  fulfill(response: { status: number; body?: Buffer; contentType?: string }): Promise<void>;
  continue(): Promise<void>;
  abort(): Promise<void>;
}

export interface PwPage {
  goto(url: string, options?: { timeout?: number }): Promise<unknown>;
  waitForFunction(fn: string, arg?: unknown, options?: { timeout?: number }): Promise<unknown>;
  evaluate<T>(fn: string): Promise<T>;
  route(pattern: string, handler: (route: PwRoute) => Promise<void>): Promise<void>;
  on(event: 'pageerror', listener: (error: Error) => void): void;
  on(event: 'console', listener: (message: { type(): string; text(): string }) => void): void;
  on(event: 'request', listener: (request: { url(): string }) => void): void;
}

export interface PwBrowser {
  newContext(options?: Record<string, unknown>): Promise<{ newPage(): Promise<PwPage> }>;
  close(): Promise<void>;
}

export interface PwChromium {
  launch(options?: Record<string, unknown>): Promise<PwBrowser>;
}

export function loadChromium(): PwChromium {
  const require = createRequire(import.meta.url);
  try {
    return (require('playwright') as { chromium: PwChromium }).chromium;
  } catch {
    const globalRoot = join(dirname(dirname(process.execPath)), 'lib', 'node_modules');
    try {
      return (createRequire(join(globalRoot, 'noop.js'))('playwright') as { chromium: PwChromium })
        .chromium;
    } catch {
      console.error(
        'Playwright ist nicht installiert. Lokal installieren (nicht committen):\n' +
          '  pnpm add -Dw playwright && pnpm exec playwright install chromium',
      );
      process.exit(2);
    }
  }
}

/** Software-Rendering wie im Rauchtest: Die Zählwerte hängen nicht an der GPU. */
export const CHROMIUM_ARGS = ['--use-angle=swiftshader', '--enable-unsafe-swiftshader'];

function probe(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = connect({ host: '127.0.0.1', port });
    socket.once('connect', () => {
      socket.destroy();
      resolve(true);
    });
    socket.once('error', () => resolve(false));
  });
}

export async function waitForPort(port: number, open = true, timeoutMs = 60_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while ((await probe(port)) !== open) {
    if (Date.now() > deadline)
      throw new Error(`Port ${port} wurde nicht ${open ? 'erreichbar' : 'frei'}`);
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
}

/**
 * Vite-Dev-Server des Clients in einer eigenen Prozessgruppe: stop() beendet auch die Kinder
 * (pnpm startet Vite als Kindprozess), und kein Port bleibt belegt.
 */
export async function startClient(port: number): Promise<{ stop(): Promise<void> }> {
  if (await probe(port)) throw new Error(`Port ${port} ist belegt (PERF_PORT wählen)`);
  const child: ChildProcess = spawn(
    'pnpm',
    ['exec', 'vite', '--port', String(port), '--strictPort', '--host', '127.0.0.1'],
    {
      cwd: join(REPO_ROOT, 'apps/client'),
      stdio: ['ignore', 'pipe', 'pipe'],
      detached: true,
      env: { ...process.env, DEV_HOST: '127.0.0.1' },
    },
  );
  const log = (chunk: Buffer): void => {
    if (process.env.PERF_VERBOSE) process.stderr.write(`[vite] ${chunk.toString()}`);
  };
  child.stdout?.on('data', log);
  child.stderr?.on('data', log);
  const exited = new Promise<void>((resolve) => child.once('exit', () => resolve()));
  const stop = async (): Promise<void> => {
    if (child.exitCode === null && child.pid !== undefined) {
      try {
        process.kill(-child.pid, 'SIGTERM');
      } catch {
        // Schon beendet.
      }
      await Promise.race([exited, new Promise((resolve) => setTimeout(resolve, 5000))]);
      if (child.exitCode === null) {
        try {
          process.kill(-child.pid, 'SIGKILL');
        } catch {
          // Schon beendet.
        }
      }
    }
    await waitForPort(port, false, 10_000).catch(() => undefined);
  };
  try {
    await waitForPort(port);
  } catch (error) {
    await stop();
    throw error;
  }
  return { stop };
}

/** Baut die Karte (Kacheln und Darstellungs-Kacheln), wenn tools/mapgen/dist fehlt. */
export function ensureMapBuild(): void {
  if (existsSync(join(MAPGEN_DIST, 'chunks/4')) && existsSync(join(MAPGEN_DIST, 'tiles/4'))) return;
  console.log('Karte bauen (pnpm map:build) ...');
  const result = spawnSync('pnpm', ['map:build'], { cwd: REPO_ROOT, stdio: 'inherit' });
  if (result.status !== 0) throw new Error('pnpm map:build ist fehlgeschlagen');
}

/**
 * Liefert /tiles/<level>/… und /chunks/<level>/… aus tools/mapgen/dist (in Produktion kommen sie
 * vom eigenen Ursprung). Zählt Antworten und fehlende Dateien: Ein Lauf ohne Stadt beweist nichts.
 */
export async function serveMap(page: PwPage): Promise<{ served: number; missing: string[] }> {
  const stats = { served: 0, missing: [] as string[] };
  const handler = async (route: PwRoute): Promise<void> => {
    const path = new URL(route.request().url()).pathname;
    const match = /\/((?:tiles|chunks)\/\d+\/[A-Za-z0-9._-]+)$/.exec(path);
    const file = match ? join(MAPGEN_DIST, match[1]!) : null;
    if (!file || !existsSync(file)) {
      stats.missing.push(path);
      await route.fulfill({ status: 404 });
      return;
    }
    stats.served++;
    await route.fulfill({
      status: 200,
      body: readFileSync(file),
      contentType: 'application/octet-stream',
    });
  };
  await page.route('**/tiles/**', handler);
  await page.route('**/chunks/**', handler);
  return stats;
}

/** Schreibt ein Ergebnis nach node_modules/.cache/heatrush (Quelle für docs/M5.md, nicht in git). */
export function writeResult(name: string, result: object): string {
  const file = join(REPO_ROOT, 'node_modules/.cache/heatrush', `${name}.json`);
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, JSON.stringify(result, null, 2));
  return file;
}
