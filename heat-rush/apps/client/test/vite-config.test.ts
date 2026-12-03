import { createHash } from 'node:crypto';
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { createServer as createHttpServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, isAbsolute, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { PORT_SOLANO, buildPortSolano, tileSource, type TiledOutput } from '@heatrush/content';
import {
  build,
  createServer,
  type ConfigEnv,
  type UserConfig,
  type UserConfigFnObject,
} from 'vite';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import config, {
  CLIENT_SOURCE_DIRS,
  CSP_CHECK_MODE,
  DEFAULT_DEV_HOST,
  MAP_CACHE_CONTROL,
  MAP_LEVEL,
  buildInput,
  devServerFsAllow,
  devServerHost,
  isServerCode,
  mapFilePath,
  mapFileValid,
  mapFiles,
  publicMapFiles,
} from '../vite.config';

const ROOT = fileURLToPath(new URL('../../..', import.meta.url));
const ENV: ConfigEnv = { command: 'serve', mode: 'test', isSsrBuild: false, isPreview: false };

/** Liegt `path` in einem der erlaubten Ordner? So entscheidet auch Vite (Präfix-Vergleich). */
function allowed(allow: readonly string[], path: string): boolean {
  return allow.some((dir) => {
    const rest = relative(dir, path);
    return rest === '' || (!rest.startsWith('..') && !isAbsolute(rest));
  });
}

function resolveConfig(): UserConfig {
  return (config as UserConfigFnObject)(ENV) as UserConfig;
}

describe('Dev-Server: Adresse', () => {
  const saved = process.env.DEV_HOST;
  afterEach(() => {
    if (saved === undefined) delete process.env.DEV_HOST;
    else process.env.DEV_HOST = saved;
  });

  it('lauscht ohne DEV_HOST nur auf dem eigenen Rechner', () => {
    // Auf allen Schnittstellen wäre die Entwickler-Anmeldung über den Proxy aus dem Netz da.
    expect(DEFAULT_DEV_HOST).toBe('127.0.0.1');
    expect(devServerHost({})).toBe('127.0.0.1');
    expect(devServerHost({ DEV_HOST: '' })).toBe('127.0.0.1');
    expect(devServerHost({ DEV_HOST: '   ' })).toBe('127.0.0.1');
  });

  it('übernimmt DEV_HOST nur als bewusste Ausnahme', () => {
    expect(devServerHost({ DEV_HOST: ' 192.168.1.20 ' })).toBe('192.168.1.20');
  });

  it('setzt dieselbe Adresse für Dev-Server und Vorschau, nie "alle Schnittstellen"', () => {
    // Werte aus process.env haben bei loadEnv Vorrang vor einer lokalen .env.
    process.env.DEV_HOST = '127.0.0.2';
    const resolved = resolveConfig();
    expect(resolved.server?.host).toBe('127.0.0.2');
    expect(resolved.preview?.host).toBe('127.0.0.2');
    delete process.env.DEV_HOST;
    const fallback = resolveConfig();
    expect(fallback.server?.host).not.toBe(true);
    expect(fallback.preview?.host).not.toBe(true);
  });
});

describe('Dev-Server: freigegebene Ordner', () => {
  const allow = resolveConfig().server?.fs?.allow ?? [];

  it('gibt nur die Ordner des Clients und seiner Pakete frei', () => {
    expect(resolveConfig().server?.fs?.strict).toBe(true);
    expect(allow).toEqual(devServerFsAllow(ROOT));
    expect(allow).toHaveLength(CLIENT_SOURCE_DIRS.length);
    for (const dir of [
      'apps/client/src/main.ts',
      'packages/sim/src/index.ts',
      'packages/protocol/src/index.ts',
      'packages/content/i18n/de.json',
      'packages/client-core/src/index.ts',
      'node_modules/.pnpm/vite/package.json',
    ]) {
      expect(allowed(allow, join(ROOT, dir)), dir).toBe(true);
    }
  });

  it('liefert Konzept, Doku, Werkzeuge und Server-Code nicht aus', () => {
    // Über einen Tunnel für Discord ist der Dev-Server öffentlich erreichbar.
    for (const file of [
      'GAME_DEV_PROMPT.md',
      'docs/ANTICHEAT.md',
      'tools/redteam/src/index.ts',
      'pnpm-lock.yaml',
      '.env',
      'apps/game-server/package.json',
      'apps/api/src/config.ts',
      'packages/session/src/index.ts',
    ]) {
      expect(allowed(allow, join(ROOT, file)), file).toBe(false);
    }
    expect(allowed(allow, ROOT)).toBe(false);
  });
});

describe('Build: serverseitiger Code (seit M4 auch das Ledger)', () => {
  it('bricht bei Ledger, Warteschlange und Test-Datenbank ab, auch über relative Pfade', () => {
    for (const id of [
      '@heatrush/ledger',
      '@heatrush/ledger/testing',
      '@heatrush/pgtest',
      '/repo/packages/ledger/src/index.ts',
      'C:\\repo\\packages\\ledger\\src\\pg.ts',
      '/repo/apps/game-server/src/ledger/queue.ts',
      '/repo/apps/game-server/src/content/loop.server.ts',
      '/repo/tools/pgtest/src/index.ts',
    ]) {
      expect(isServerCode(id), id).toBe(true);
    }
  });

  it('lässt die Pakete des Clients durch', () => {
    for (const id of [
      '@heatrush/client-core',
      '@heatrush/protocol',
      '@heatrush/sim',
      '/repo/packages/content/src/loop.ts',
    ]) {
      expect(isServerCode(id), id).toBe(false);
    }
  });
});

describe('Karten-Dateien (Kacheln und Darstellungs-Kacheln, M5)', () => {
  let dir = '';
  let mapDir = '';
  let map: TiledOutput;

  beforeAll(() => {
    dir = mkdtempSync(join(tmpdir(), 'hr-vite-map-'));
    mapDir = join(dir, 'mapgen');
    map = tileSource(buildPortSolano(true).boxes, (bytes) =>
      createHash('sha256').update(bytes).digest('hex'),
    );
    for (const { ref, bytes } of map.tiles) write(join(mapDir, 'tiles/4', ref.file), bytes);
    for (const { ref, bytes } of map.chunks) write(join(mapDir, 'chunks/4', ref.file), bytes);
    // Server-Daten liegen in der Wirklichkeit daneben: Manifest für TILES_DIR, PVS, Fahrspuren.
    write(join(mapDir, 'tiles/4/manifest.json'), map.manifest);
    write(join(mapDir, 'tiles/4/4.pvs'), Buffer.from('HRPV geheim'));
    write(join(mapDir, 'chunks/4/lanes.bin'), Buffer.from('laneGraph'));
    write(join(dir, 'site/index.html'), '<!doctype html><html><body></body></html>');
  });
  afterAll(() => rmSync(dir, { recursive: true, force: true }));

  function write(path: string, bytes: Uint8Array | string): void {
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, bytes);
  }

  it('liefert genau die Dateien aus dem Manifest des Client-Pakets, für Port Solano', () => {
    const files = publicMapFiles();
    expect(MAP_LEVEL).toBe(PORT_SOLANO.id);
    expect(files.filter((file) => file.folder === 'tiles')).toHaveLength(256);
    expect(files.filter((file) => file.folder === 'chunks')).toHaveLength(map.chunks.length);
    // Die Quelle ergibt dieselben Namen wie das Manifest im Repo.
    expect(files.map(mapFilePath).sort()).toEqual(
      [
        ...map.tiles.map(({ ref }) => `tiles/4/${ref.file}`),
        ...map.chunks.map(({ ref }) => `chunks/4/${ref.file}`),
      ].sort(),
    );
    for (const file of files) expect(file.file).toMatch(/^[A-Za-z0-9_-]+(\.[A-Za-z0-9_]+)*\.bin$/);
  });

  it('erkennt veraltete Dateien an Größe und Hash im Namen', () => {
    const file = publicMapFiles()[0]!;
    const bytes = map.tiles.find(({ ref }) => ref.file === file.file)!.bytes;
    expect(mapFileValid(file, bytes)).toBe(true);
    const changed = Uint8Array.from(bytes);
    changed[changed.length - 1] = (changed[changed.length - 1]! + 1) & 0xff;
    expect(mapFileValid(file, changed)).toBe(false);
    expect(mapFileValid(file, bytes.subarray(1))).toBe(false);
  });

  it('der Dev-Server beantwortet eine Kachel-Adresse mit Cache für immer, Server-Daten nie', async () => {
    const vite = await createServer({
      configFile: false,
      root: join(dir, 'site'),
      logLevel: 'silent',
      server: { middlewareMode: true },
      plugins: [mapFiles({ sourceDir: mapDir })],
    });
    // Port 0: Das System wählt einen freien Port (über 32768, keiner der festen Ports).
    const http = createHttpServer(vite.middlewares);
    await new Promise<void>((done) => http.listen(0, '127.0.0.1', done));
    const { port } = http.address() as AddressInfo;
    const get = (path: string) => fetch(`http://127.0.0.1:${port}${path}`);
    try {
      const tile = map.tiles[17]!;
      const response = await get(`/tiles/4/${tile.ref.file}`);
      expect(response.status).toBe(200);
      expect(response.headers.get('cache-control')).toBe(MAP_CACHE_CONTROL);
      expect(new Uint8Array(await response.arrayBuffer())).toEqual(tile.bytes);
      const chunk = map.chunks[0]!;
      const chunkResponse = await get(`/chunks/4/${chunk.ref.file}?v=1`);
      expect(chunkResponse.status).toBe(200);
      expect(new Uint8Array(await chunkResponse.arrayBuffer())).toEqual(chunk.bytes);
      for (const path of [
        '/tiles/4/manifest.json',
        '/tiles/4/4.pvs',
        '/chunks/4/lanes.bin',
        '/tiles/4/..%2F..%2Ftiles%2F4%2F4.pvs',
        '/tiles/3/0_0.00000000.bin',
        '/tiles/4/',
      ]) {
        const denied = await get(path);
        expect(denied.status, path).toBe(404);
        expect((await denied.arrayBuffer()).byteLength, path).toBe(0);
      }
    } finally {
      await new Promise<void>((done) => http.close(() => done()));
      await vite.close();
    }
  });

  it('der Build kopiert alle 256 Kacheln und die Bezirks-Kacheln nach dist, keine Server-Datei', async () => {
    const outDir = join(dir, 'dist');
    await build({
      configFile: false,
      root: join(dir, 'site'),
      logLevel: 'silent',
      build: { outDir, emptyOutDir: true },
      plugins: [mapFiles({ sourceDir: mapDir, rebuild: () => undefined })],
    });
    const tiles = readdirSync(join(outDir, 'tiles/4')).sort();
    const chunks = readdirSync(join(outDir, 'chunks/4')).sort();
    expect(tiles).toEqual(map.tiles.map(({ ref }) => ref.file).sort());
    expect(chunks).toEqual(map.chunks.map(({ ref }) => ref.file).sort());
    for (const { ref, bytes } of map.tiles) {
      expect(new Uint8Array(readFileSync(join(outDir, 'tiles/4', ref.file)))).toEqual(bytes);
    }
    const all = readdirSync(outDir, { recursive: true }).map(String);
    expect(all.filter((name) => /manifest\.json|\.pvs|lanes/.test(name))).toEqual([]);
  });

  it('bricht den Build ab, wenn eine Kachel fehlt oder veraltet ist (statt eine Stadt ohne Kollision)', async () => {
    const stale = join(dir, 'stale');
    for (const { ref, bytes } of map.tiles.slice(1)) write(join(stale, 'tiles/4', ref.file), bytes);
    for (const { ref, bytes } of map.chunks) write(join(stale, 'chunks/4', ref.file), bytes);
    const first = map.tiles[0]!;
    write(join(stale, 'tiles/4', first.ref.file), first.bytes.subarray(1));
    let rebuilt = 0;
    await expect(
      build({
        configFile: false,
        root: join(dir, 'site'),
        logLevel: 'silent',
        build: { outDir: join(dir, 'dist-stale'), emptyOutDir: true },
        plugins: [mapFiles({ sourceDir: stale, rebuild: () => void rebuilt++ })],
      }),
    ).rejects.toThrow(/Karten-Dateien/);
    // Erst ein Versuch, die Karte neu zu bauen (pnpm map:build), dann der Abbruch.
    expect(rebuilt).toBe(1);
  });

  it('hängt die Kacheln in jeden Modus ein; nur der Produktions-Build hat index.html als Eingang', () => {
    const names = (resolveConfig().plugins ?? []).flat().map((plugin) =>
      plugin && typeof plugin === 'object' && 'name' in plugin ? plugin.name : null,
    );
    expect(names).toContain('heatrush-map-files');
    expect(names).toContain('forbid-server-imports');
    expect(buildInput('production')).toBeUndefined();
    expect(resolveConfig().build?.rollupOptions?.input).toBeUndefined();
    expect(Object.keys(buildInput(CSP_CHECK_MODE) ?? {})).toEqual(['csp-check']);
  });
});
