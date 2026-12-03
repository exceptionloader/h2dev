import { isAbsolute, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { ConfigEnv, UserConfig, UserConfigFnObject } from 'vite';
import { afterEach, describe, expect, it } from 'vitest';
import config, {
  CLIENT_SOURCE_DIRS,
  DEFAULT_DEV_HOST,
  devServerFsAllow,
  devServerHost,
  isServerCode,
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
