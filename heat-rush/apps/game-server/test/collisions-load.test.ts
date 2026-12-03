/**
 * Zeitbudget von collisions (docs/design/M5.md 4.11: ≤ 1,0 ms im p99 bei höchstens 256 Paaren).
 * Läuft als eigenes Projekt allein (vitest.config.ts, TIMING_TESTS): Neben anderen Testdateien
 * misst man die Nachbarn mit.
 *
 * Der schlimmste Fall im Spiel: 30 Fahrzeuge auf einem Haufen (Massenkarambolage an einer
 * Kreuzung). Alle 10 Ticks wird der Haufen neu gestapelt, damit er nicht auseinanderfliegt und die
 * Messung bei 256 Paaren pro Tick bleibt. Gemessen wird nur collisions.tick, nach dem Aufwärmen
 * des JIT.
 */
import { GRAYBOX_LEVEL, type BoxDef, type LevelDef } from '@heatrush/content';
import { isValidVehicleState, speedOf, vehicleSpawn } from '@heatrush/sim';
import { describe, expect, it } from 'vitest';
import { serverContentFor } from '../src/content/loop.server';
import type { InterestSystem } from '../src/systems/api';
import type { CollisionsSystem } from '../src/systems/collisions';
import type { VehiclesSystem } from '../src/systems/vehicles';
import { recordObjectIds } from '../src/visibility/pvs';
import { OpenPvs } from '../src/visibility/types';
import type { Vehicle } from '../src/world/vehicle';
import { createHarness } from './helpers';

const FLOOR: BoxDef = {
  id: 'floor',
  kind: 'ground',
  center: [0, -1, 0],
  halfExtents: [400, 1, 400],
};

/**
 * Häuserzeile am Rand der Kreuzung (Fassade 10 m von der Mitte): Was aus dem Haufen fliegt,
 * landet an ihr, also rechnet collisions auch die Abfragen gegen statische Geometrie (Trennen nie
 * durch eine Wand).
 */
const WALL: BoxDef = {
  id: 'wall',
  kind: 'wall',
  center: [11, 3, 0],
  halfExtents: [1, 3, 30],
};

const LEVEL: LevelDef = {
  ...GRAYBOX_LEVEL,
  boxes: [FLOOR, WALL],
  bounds: { center: [0, 40, 0], halfExtents: [400, 80, 400] },
  safeZones: [],
};

const PILE = 30;
const RESTACK_TICKS = 10;
const WARMUP_TICKS = 300;
const MEASURED_TICKS = 1500;
/** Budget aus 4.11. Nie lockern: Hält collisions es nicht, ist der Code zu langsam. */
const BUDGET_P99_MS = 1.0;

function stats(durations: readonly number[]): { p50: number; p99: number; max: number } {
  const sorted = [...durations].sort((a, b) => a - b);
  return {
    p50: sorted[Math.floor(sorted.length * 0.5)]!,
    p99: sorted[Math.floor(sorted.length * 0.99)]!,
    max: sorted[sorted.length - 1]!,
  };
}

describe('Last: collisions (4.11)', () => {
  it('30 Fahrzeuge auf einem Haufen, alle 10 Ticks neu gestapelt: p99 ≤ 1,0 ms bei 256 Paaren pro Tick', async () => {
    const content = serverContentFor(LEVEL.id, LEVEL.killY);
    const h = await createHarness({
      level: LEVEL,
      content,
      pvs: new OpenPvs(LEVEL, recordObjectIds(LEVEL, content)),
      visible: () => true,
    });
    try {
      h.system<InterestSystem>('interest').seesVehicle = () => true;
      const vehicles = h.system<VehiclesSystem>('vehicles');
      const pile: Vehicle[] = [];
      for (let i = 0; i < PILE; i++) {
        const vehicle = vehicles.spawn(
          (1 + (i % 5)) as 1 | 2 | 3 | 4 | 5,
          { x: 0, y: 0, z: 0 },
          0,
          'owned',
        );
        if (!vehicle) throw new Error('Kein Fahrzeug');
        pile.push(vehicle);
      }
      /** Alle auf den Haufen: Ringe um die Kreuzung, jedes mit Tempo in eine eigene Richtung. */
      const restack = (round: number): void => {
        pile.forEach((vehicle, i) => {
          const angle = (i / PILE) * 2 * Math.PI + round * 0.37;
          const radius = 0.5 + (i % 5) * 0.8;
          const yaw = (i * 7919 + round * 4111) & 0xffff;
          const state = vehicleSpawn(
            { x: radius * Math.sin(angle), y: 0, z: radius * Math.cos(angle) },
            yaw,
          );
          const speed = 6 + ((i + round) % 9);
          const heading = (yaw / 65536) * 2 * Math.PI;
          vehicle.state = {
            ...state,
            vx: Math.fround(Math.sin(heading) * speed),
            vz: Math.fround(Math.cos(heading) * speed),
          };
          vehicle.awake = true;
        });
      };

      const system = h.system<CollisionsSystem>('collisions');
      const tick = system.tick.bind(system);
      const times: number[] = [];
      let measuring = false;
      system.tick = (t: number): void => {
        const start = performance.now();
        tick(t);
        if (measuring) times.push(performance.now() - start);
      };

      let full = 0;
      let maxSpeed = 0;
      const total = WARMUP_TICKS + MEASURED_TICKS;
      for (let i = 0; i < total; i++) {
        if (i % RESTACK_TICKS === 0) restack(i / RESTACK_TICKS);
        measuring = i >= WARMUP_TICKS;
        const overflow = h.world.stats.get('collision_overflow_total');
        h.ticks(1);
        // Mehr Kandidaten als 256: Der Tick hat genau 256 Paare gerechnet.
        if (measuring && h.world.stats.get('collision_overflow_total') > overflow) full++;
        for (const vehicle of pile) {
          expect(isValidVehicleState(vehicle.state)).toBe(true);
          maxSpeed = Math.max(maxSpeed, speedOf(vehicle.state));
        }
      }
      const result = stats(times);
      console.info(
        `collisions-load: ${times.length} Ticks, davon ${full} mit 256 Paaren, ` +
          `p50 ${result.p50.toFixed(3)} ms, p99 ${result.p99.toFixed(3)} ms, ` +
          `max ${result.max.toFixed(3)} ms`,
      );
      expect(times).toHaveLength(MEASURED_TICKS);
      expect(maxSpeed).toBeLessThanOrEqual(45);
      // Die Messung gilt dem vollen Budget: Jedes neue Stapeln ergibt einen Tick mit 256 Paaren,
      // also liegen mindestens 10 % der Ticks dort und bestimmen das p99.
      expect(full).toBeGreaterThanOrEqual(MEASURED_TICKS / RESTACK_TICKS);
      expect(result.p99).toBeLessThanOrEqual(BUDGET_P99_MS);
    } finally {
      h.dispose();
    }
  });
});
