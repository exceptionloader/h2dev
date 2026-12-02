import { fileURLToPath } from 'node:url';
import { ESLint } from 'eslint';
import { describe, expect, it } from 'vitest';

/**
 * Prüft die ESLint-Regeln, die den Determinismus der Simulation und den Zufall im Server
 * schützen. In der flachen ESLint-Konfiguration überschreibt ein späterer Block die Optionen
 * einer Regel vollständig. Ein neuer Block kann die Verbote also unbemerkt aushebeln.
 */
const root = fileURLToPath(new URL('../../../', import.meta.url));
const eslint = new ESLint({ cwd: root });

async function lint(file: string, code: string): Promise<{ rule: string; message: string }[]> {
  const results = await eslint.lintText(code, { filePath: `${root}${file}` });
  expect(results).toHaveLength(1);
  return results[0]!.messages.map((message) => ({
    rule: message.ruleId ?? 'fatal',
    message: message.message,
  }));
}

const SERVER_FILES = [
  'packages/sim/src/example.ts',
  'apps/game-server/src/example.ts',
  'apps/game-server/src/systems/example.ts',
  'apps/api/src/example.ts',
];

describe('ESLint: kein Math.random in Simulation und Server', () => {
  it('verbietet Math.random in packages/sim, apps/game-server und apps/api', async () => {
    for (const file of SERVER_FILES) {
      const messages = await lint(file, 'export const value = Math.random();\n');
      expect(messages, file).toHaveLength(1);
      expect(messages[0]!.rule, file).toBe('no-restricted-properties');
      // Die Meldung nennt den Ersatz.
      expect(messages[0]!.message, file).toContain('world.random');
      expect(messages[0]!.message, file).toContain('node:crypto');
    }
  });

  it('fängt auch die Umwege über Klammern und Destrukturierung', async () => {
    for (const file of SERVER_FILES) {
      for (const code of [
        "export const value = Math['random']();\n",
        'const { random } = Math;\nexport const value = random();\n',
      ]) {
        const messages = await lint(file, code);
        expect(
          messages.some((message) => message.rule === 'no-restricted-properties'),
          `${file}: ${code}`,
        ).toBe(true);
      }
    }
  });

  it('lässt Math.random im Client und in Tests zu (nur Kosmetik und Testdaten)', async () => {
    for (const file of [
      'apps/client/src/example.ts',
      'packages/client-core/src/example.ts',
      'packages/sim/test/example.test.ts',
      'apps/game-server/test/example.test.ts',
      'apps/api/test/example.test.ts',
    ]) {
      expect(await lint(file, 'export const value = Math.random();\n'), file).toEqual([]);
    }
  });
});

describe('ESLint: nur bitgleiche Mathematik in packages/sim', () => {
  const sim = 'packages/sim/src/example.ts';

  it('verbietet weiterhin die Funktionen, die je nach Engine anders runden', async () => {
    for (const name of [
      'sin',
      'cos',
      'tan',
      'asin',
      'acos',
      'atan',
      'atan2',
      'pow',
      'exp',
      'log',
      'hypot',
      'cbrt',
    ]) {
      const messages = await lint(sim, `export const value = Math.${name}(0.5, 2);\n`);
      expect(messages, name).toHaveLength(1);
      expect(messages[0]!.rule, name).toBe('no-restricted-properties');
      expect(messages[0]!.message, name).toContain('bitgleich');
    }
  });

  it('verbietet den Operator ** und **=', async () => {
    const power = await lint(sim, 'export const value = 2 ** 0.5;\n');
    expect(power.map((message) => message.rule)).toEqual(['no-restricted-syntax']);
    const assign = await lint(sim, 'let value = 2;\nvalue **= 0.5;\nexport { value };\n');
    expect(assign.map((message) => message.rule)).toEqual(['no-restricted-syntax']);
  });

  it('erlaubt die exakten Funktionen', async () => {
    const code =
      [
        'export const value = [',
        '  Math.sqrt(2), Math.fround(0.1), Math.abs(-1), Math.min(1, 2), Math.max(1, 2),',
        '  Math.floor(1.5), Math.ceil(1.5), Math.round(1.5), Math.trunc(1.5), Math.sign(-2),',
        '  1 + 2 - 3 * 4 / 5,',
        '];',
      ].join('\n') + '\n';
    expect(await lint(sim, code)).toEqual([]);
  });

  it('gilt nicht im Server: Dort ist Trigonometrie erlaubt, nur der Zufall nicht', async () => {
    for (const file of ['apps/game-server/src/example.ts', 'apps/api/src/example.ts']) {
      expect(await lint(file, 'export const value = Math.sin(1) + Math.hypot(3, 4);\n')).toEqual(
        [],
      );
    }
  });
});

describe('ESLint: kein Server-Code im Client (Fog-of-War)', () => {
  const CLIENT_FILES = ['apps/client/src/example.ts', 'packages/client-core/src/example.ts'];

  it('verbietet dem Client Sichtbarkeits-Tabellen und Server-Daten der Level, auch über relative Pfade', async () => {
    for (const file of CLIENT_FILES) {
      for (const source of [
        '@heatrush/game-server',
        '../../game-server/src/visibility/types',
        '../../../apps/game-server/src/visibility/pvs',
        '../../../apps/game-server/src/content/loot',
        '../../../apps/game-server/src/content/fogtest.server',
        '../../../apps/game-server/data/2.pvs',
        './level.pvs',
        './level.pvs?url',
        '@heatrush/pvs-bake',
        '@heatrush/fogcheck',
        '../../../tools/pvs-bake/src/index',
        '../../../tools/fogcheck/src/reference',
      ]) {
        const messages = await lint(file, `import data from '${source}';\nexport { data };\n`);
        expect(
          messages.map((message) => message.rule),
          `${file}: ${source}`,
        ).toContain('no-restricted-imports');
      }
    }
  });

  it('lässt dem Client die öffentlichen Pakete und dem Server seine eigenen Ordner', async () => {
    for (const file of CLIENT_FILES) {
      for (const source of ['@heatrush/content', '@heatrush/sim', '@heatrush/protocol']) {
        const messages = await lint(file, `import * as data from '${source}';\nexport { data };\n`);
        expect(messages, `${file}: ${source}`).toEqual([]);
      }
    }
    const server = await lint(
      'apps/game-server/src/systems/example.ts',
      "import { VisBit } from '../visibility/types';\nimport { LOOT_TABLES } from '../content/loot';\nexport { LOOT_TABLES, VisBit };\n",
    );
    expect(server).toEqual([]);
  });
});
