import { defineConfig } from 'vitest/config';

/**
 * Tests mit Datenbank (docs/design/M4.md 8.1): Sie laufen nur im Projekt `db` (pnpm test:db, Teil
 * von pnpm verify). Das globale Setup startet dafür ein PostgreSQL 16 pro Testlauf (tools/pgtest),
 * jede Datei legt sich darin eine eigene Datenbank an. Neue Tests mit Datenbank heißen
 * `*.db.test.ts`, die Tests des Ledgers aus M4-B stehen einzeln in der Liste.
 */
const DB_TESTS = [
  '**/test/**/*.db.test.ts',
  'packages/ledger/test/pg.test.ts',
  'packages/ledger/test/memory.test.ts',
  'packages/ledger/test/chaos.test.ts',
  'tools/pgtest/test/**/*.test.ts',
];

/**
 * Zeitmessungen (Lasttests mit Budget): Sie sagen nur etwas, wenn nichts anderes auf der Maschine
 * rechnet. Neben den übrigen Testdateien lag der Lasttest von M4 auf 4 Kernen über seinem Budget,
 * allein hielt er es deutlich. Jede Datei ist deshalb ein eigenes Projekt in einer eigenen Gruppe:
 * Vitest startet eine Gruppe erst, wenn die vorige fertig ist. Zuerst laufen alle übrigen Tests
 * (Gruppe 0), danach jeder Lasttest allein. `pnpm test` nennt alle diese Projekte.
 */
const TIMING_TESTS = [
  { name: 'load', file: 'apps/game-server/test/load.test.ts' },
  { name: 'fog-load', file: 'apps/game-server/test/fog-load.test.ts' },
  // Seit M5: Fahrzeuge, NPCs und Sichtbarkeit unter Last (docs/design/M5.md 4.11, Paket M5-I).
  { name: 'load-drive', file: 'apps/game-server/test/load-drive.test.ts' },
  // Weitere Dateien mit Zeit-Budget: Neben dem Rest der Suite schwankten ihre Messungen mit der
  // Last der Nachbarn statt mit dem eigenen Code (Integration M5, Gruppe C).
  { name: 'combat-load', file: 'apps/game-server/test/combat-load.test.ts' },
  { name: 'capture', file: 'apps/game-server/test/capture.test.ts' },
  { name: 'map-reach', file: 'apps/game-server/test/map-reach.test.ts' },
  { name: 'collisions-load', file: 'apps/game-server/test/collisions-load.test.ts' },
];

const ALL_TESTS = [
  'packages/*/test/**/*.test.ts',
  'apps/*/test/**/*.test.ts',
  'tools/*/test/**/*.test.ts',
];

export default defineConfig({
  test: {
    testTimeout: 20_000,
    hookTimeout: 20_000,
    pool: 'forks',
    projects: [
      {
        extends: true,
        test: {
          name: 'unit',
          include: ALL_TESTS,
          exclude: [
            '**/node_modules/**',
            '**/dist/**',
            ...DB_TESTS,
            ...TIMING_TESTS.map((timing) => timing.file),
          ],
        },
      },
      ...TIMING_TESTS.map((timing, index) => ({
        extends: true,
        test: {
          name: timing.name,
          include: [timing.file],
          sequence: { groupOrder: index + 1 },
        },
      })),
      {
        extends: true,
        test: {
          name: 'db',
          include: DB_TESTS,
          exclude: ['**/node_modules/**', '**/dist/**'],
          globalSetup: ['tools/pgtest/src/global-setup.ts'],
          // Ein PostgreSQL für alle Dateien: Mehr parallele Dateien als Kerne bremsen nur.
          maxWorkers: 2,
          minWorkers: 1,
          testTimeout: 60_000,
          hookTimeout: 60_000,
        },
      },
    ],
  },
});
