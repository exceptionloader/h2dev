import { isNpcLook } from '@heatrush/protocol';
import { isVehicleModelId, nightQ8, rainQ8, dayPhaseAt } from '@heatrush/sim';
import { describe, expect, it } from 'vitest';
import {
  BENCH_ENV,
  BENCH_LOAD,
  benchFigures,
  benchResult,
  benchVehicles,
  benchViewpoints,
  type BenchSample,
} from '../src/bench-model';
import { MAX_FULL_FIGURES, looksLikePedestrian, pickFullFigures } from '../src/npc-model';
import { QUALITY_PROFILES } from '../src/quality';
import { PORT_SOLANO } from '../src/world/portsolano';

const sample = (drawCalls: number, triangles: number, fullFigures = 24): BenchSample => ({
  viewpoint: 0,
  drawCalls,
  triangles,
  fullFigures,
  crowd: 0,
  vehicles: 100,
  rainDrops: 0,
  frameMs: 16,
});

describe('Messszene', () => {
  const points = benchViewpoints(PORT_SOLANO.districts ?? []);

  it('hat zwölf feste Blickpunkte in der Stadt', () => {
    expect(points).toHaveLength(BENCH_LOAD.viewpoints);
    expect(benchViewpoints(PORT_SOLANO.districts ?? [])).toEqual(points);
    for (const point of points) {
      expect(Number.isFinite(point.x + point.y + point.z + point.yaw)).toBe(true);
    }
  });

  it('steht auf Augenhöhe über der Straße, nicht unter ihr', () => {
    // Die Bezirks-Quader reichen 20 m unter die Straße. Die Spawns zeigen, wo sie liegt.
    const street = Math.max(...PORT_SOLANO.spawns.map((spawn) => spawn.position[1]));
    for (const point of points) {
      expect(point.y).toBeGreaterThan(street + 1);
      expect(point.y).toBeLessThan(street + 3);
    }
  });

  it('belegt jedes Bild wie Kapitel 10: 79 Figuren, 100 Passanten, 100 Fahrzeuge', () => {
    const view = points[3]!;
    const figures = benchFigures(view);
    const pedestrians = figures.filter((entity) => looksLikePedestrian(entity));
    // Die eigene Figur ist die 79.
    expect(figures.length - pedestrians.length + 1).toBe(BENCH_LOAD.figures);
    expect(pedestrians).toHaveLength(BENCH_LOAD.pedestrians);
    expect(pedestrians.every((entity) => isNpcLook(entity.look))).toBe(true);
    expect(new Set(figures.map((entity) => entity.id)).size).toBe(figures.length);
    const vehicles = benchVehicles(view);
    expect(vehicles).toHaveLength(BENCH_LOAD.playerVehicles + BENCH_LOAD.npcVehicles);
    expect(vehicles.every((vehicle) => isVehicleModelId(vehicle.model))).toBe(true);
    // Fest und ohne Zufall: zweimal dasselbe Bild.
    expect(benchFigures(view)).toEqual(figures);
    expect(benchVehicles(view)).toEqual(vehicles);
  });

  it('zeigt höchstens 24 volle Figuren, Spieler zuerst', () => {
    const view = points[0]!;
    const figures = benchFigures(view);
    for (const profile of [QUALITY_PROFILES.low, QUALITY_PROFILES.medium]) {
      const full = pickFullFigures(figures, view, profile.fullFigures - 1);
      expect(full.size + 1).toBeLessThanOrEqual(MAX_FULL_FIGURES);
      for (const id of full) {
        const entity = figures.find((candidate) => candidate.id === id)!;
        expect(looksLikePedestrian(entity)).toBe(false);
      }
    }
  });

  it('misst bei Regen in der Nacht', () => {
    const phase = dayPhaseAt(BENCH_ENV, BENCH_ENV.tick);
    expect(nightQ8(phase)).toBeGreaterThanOrEqual(128);
    expect(rainQ8(BENCH_ENV, BENCH_ENV.tick)).toBeGreaterThan(0);
  });

  it('wertet die Budgets aus: low 300 und 500.000, medium 800 und 1,5 Mio.', () => {
    expect(benchResult('low', [sample(300, 500_000)]).pass).toBe(true);
    expect(benchResult('low', [sample(301, 10)]).pass).toBe(false);
    expect(benchResult('low', [sample(10, 500_001)]).pass).toBe(false);
    expect(benchResult('medium', [sample(800, 1_500_000), sample(20, 20)]).maxDrawCalls).toBe(800);
    expect(benchResult('medium', [sample(801, 1)]).pass).toBe(false);
    // Mehr als 24 volle Figuren fällt immer durch, auch ohne Budget.
    expect(benchResult('high', [sample(10, 10, 25)]).pass).toBe(false);
    expect(benchResult('medium', []).pass).toBe(false);
  });
});
