import { MAX_SNAPSHOT_BYTES } from '@heatrush/protocol';
import { beforeAll, describe, expect, it } from 'vitest';
import {
  DRIVE_BUDGETS,
  describeDriveLoad,
  ensurePortSolanoPvs,
  portSolanoTilesDir,
  runDriveLoad,
  writeMeasurement,
  type DriveLoadResult,
} from '../../../tools/bots/src/index';
import { resolveLimits } from '../src/index';
import { SECRET } from './helpers';

/**
 * Abnahme "Lasttest wiederholen mit 80 fahrenden Bots und vollem NPC-Verkehr" (docs/design/M5.md
 * 1.3, 4.11, 8.3): Port Solano, Neonmeile bei Nacht (dichtester Bezirk), echter Worker mit
 * gebackener Tabelle, 120 fahrende und 80 geparkte NPC-Fahrzeuge, 200 Passanten, bis zu 20 voll
 * simulierte NPC-Fahrzeuge. Jeder Bot sitzt am Steuer und fährt die Fahrspuren des Bezirks ab.
 *
 * Wie fog-load.test.ts (Entscheidung M3-7) prüft der erste Test das Budget mit der Spielerzahl,
 * mit der ein Shard startet (MAX_PLAYERS 48, Kapitel 10). Der zweite misst 80 Bots: Hält der Shard
 * das Budget damit nicht, sinkt die Spielerzahl, nicht die Tick-Rate und keine Prüfung (4.11). Die
 * Messwerte stehen in docs/M5.md. LOAD_DRIVE_TICKS stellt die Länge ein, LOAD_DRIVE_PLAYERS die
 * Zahl der Bots im ersten Test.
 *
 * Läuft allein in einer eigenen Gruppe (vitest.config.ts, TIMING_TESTS). Fehlt die Tabelle
 * apps/game-server/data/4.pvs, bäckt beforeAll sie einmal (einige Minuten, danach nie wieder).
 */
const TICKS = Number(process.env.LOAD_DRIVE_TICKS ?? 1800);
const SHARD_PLAYERS = Number(process.env.LOAD_DRIVE_PLAYERS ?? 48);
const FULL_PLAYERS = 80;

beforeAll(() => {
  portSolanoTilesDir();
  ensurePortSolanoPvs();
}, 900_000);

/** Was in jedem Lauf gilt, egal wie schnell die Maschine ist. */
function expectHealthy(result: DriveLoadResult): void {
  expect(result.kicks).toBe(0);
  expect(result.protocolErrors).toBe(0);
  // Die Fahrer fahren wirklich (im Mittel über 100 m), der Verkehr läuft voll.
  expect(result.meanDistance).toBeGreaterThan(100);
  expect(result.npc.driving).toBe(resolveLimits().traffic.maxDriving);
  expect(result.npc.pedestrians).toBe(resolveLimits().ped.maxInstances);
  expect(result.npc.simulated).toBeLessThanOrEqual(resolveLimits().vehicle.maxSimulatedNpc);
  // Budget des Snapshots (Kapitel 9: 1.000 Byte) und hartes Budget von 30 kB/s pro Client.
  expect(result.maxSnapshotBytes).toBeLessThanOrEqual(MAX_SNAPSHOT_BYTES + 64);
  expect(result.maxBytesPerClientSecond).toBeLessThan(30_000);
  // Die Sichtbarkeit fällt nie aus, das Strahlen-Budget gilt immer.
  expect(result.vis.workerRestarts).toBe(0);
  expect(result.counters.vis_worker_down ?? 0).toBe(0);
  expect(result.raysPerSecond).toBeLessThanOrEqual(60_000);
  // Ungültige Fahrzeugzustände ersetzt der Server, sie entstehen aber beim Fahren nicht.
  expect(result.counters.vehicle_state_invalid ?? 0).toBe(0);
  expect(result.counters.invisible_damage_total ?? 0).toBe(0);
}

describe('Last mit Fahrzeugen (Port Solano, Neonmeile bei Nacht, echter Worker)', () => {
  it(
    `${SHARD_PLAYERS} fahrende Bots mit vollem NPC-Verkehr: Tick p50 ≤ 10 ms, p99 ≤ 20 ms, Anteile nach 4.11`,
    // Zeiten hängen an der Maschine: Weitere Versuche fangen Ausreißer durch andere Prozesse ab.
    { timeout: 900_000, retry: 1 },
    async () => {
      const result = await runDriveLoad({ secret: SECRET, players: SHARD_PLAYERS, ticks: TICKS });
      console.log(describeDriveLoad(`${SHARD_PLAYERS} fahrende Bots`, result));
      writeMeasurement(`load-drive-${SHARD_PLAYERS}`, result);

      expectHealthy(result);
      expect(result.tick.p50).toBeLessThanOrEqual(10);
      expect(result.tick.p99).toBeLessThanOrEqual(20);
      // Jeder Anteil im 99. Perzentil unter seinem Budget (die Liste nennt, was es reißt).
      const over = Object.entries(DRIVE_BUDGETS)
        .filter(([group, budget]) => result.shares[group]!.p99 > budget.p99)
        .map(
          ([group, budget]) => `${group} ${result.shares[group]!.p99.toFixed(2)} > ${budget.p99}`,
        );
      expect(over).toEqual([]);
    },
  );

  it(
    `misst ${FULL_PLAYERS} fahrende Bots: nichts fällt aus, Zeiten im Bericht`,
    { timeout: 900_000 },
    async () => {
      const result = await runDriveLoad({
        secret: SECRET,
        players: FULL_PLAYERS,
        ticks: Math.min(TICKS, 1800),
      });
      console.log(describeDriveLoad(`${FULL_PLAYERS} fahrende Bots`, result));
      writeMeasurement(`load-drive-${FULL_PLAYERS}`, result);

      expectHealthy(result);
    },
  );
});
