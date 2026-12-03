import { FOGTEST_LEVEL, GRAYBOX_LEVEL, LOOP_LEVEL } from '@heatrush/content';
import {
  ACTIVE_EXTRACTION_POINTS,
  EXTRACTION_POINTS,
  MAX_CARRY_ITEMS,
  TICK_RATE,
} from '@heatrush/protocol';
import { describe, expect, it } from 'vitest';
import {
  CARRY,
  EXTRACT,
  MIN_DISPATCH,
  ROUND,
  dispatchSize,
  extractionTicks,
  inZone,
  lootTier,
} from '../src/index';

describe('Runde (Prompt Kapitel 3)', () => {
  it('dauert 40 Minuten, Beitritt bis Minute 25, Schlussphase in den letzten 5 Minuten', () => {
    expect(ROUND.ticks / TICK_RATE).toBe(40 * 60);
    expect(ROUND.joinUntilTick / TICK_RATE).toBe(25 * 60);
    expect((ROUND.ticks - ROUND.finalFromTick) / TICK_RATE).toBe(5 * 60);
    expect(ROUND.reentryTicks / TICK_RATE).toBe(60);
    expect(ROUND.joinUntilTick).toBeLessThan(ROUND.finalFromTick);
  });
});

describe('Extraction (Prompt Kapitel 5)', () => {
  it('dauert 20 s und ab Heat 4 40 s', () => {
    expect(EXTRACT.ticks / TICK_RATE).toBe(20);
    for (let heat = 0; heat <= 5; heat++) {
      expect(extractionTicks(heat), String(heat)).toBe(heat >= 4 ? 1200 : 600);
    }
  });

  it('passt zu den Grenzen des Protokolls', () => {
    expect(CARRY.maxItems).toBe(MAX_CARRY_ITEMS);
    expect(ACTIVE_EXTRACTION_POINTS).toBeLessThanOrEqual(EXTRACTION_POINTS);
  });
});

describe('lootTier', () => {
  it('ist nichts ohne Volumen, Tasche darunter und Kiste ab 30 l (Volumen in 0,1 l)', () => {
    expect(lootTier(0)).toBe(0);
    expect(lootTier(-1)).toBe(0);
    expect(lootTier(Number.NaN)).toBe(0);
    expect(lootTier(1)).toBe(1);
    expect(lootTier(CARRY.crateVolume - 1)).toBe(1);
    expect(lootTier(CARRY.crateVolume)).toBe(2);
    expect(lootTier(CARRY.maxVolume)).toBe(2);
  });
});

describe('dispatchSize (Prompt Kapitel 6)', () => {
  /** Die Tabelle aus Kapitel 6, unabhängig von der Implementierung ausgeschrieben. */
  function expected(n: number, heat: number): number {
    const exact = heat >= 5 ? (n * 5) / 2 : heat >= 4 ? n * 2 : (n * 3) / 2;
    return Math.max(2, Math.ceil(exact));
  }

  it('stimmt für alle Paare aus 1..8 Verdächtigen und Heat 0..5', () => {
    for (let n = 1; n <= 8; n++) {
      for (let heat = 0; heat <= 5; heat++) {
        const size = dispatchSize(n, heat);
        expect(Number.isInteger(size)).toBe(true);
        expect(size, `${n} bei Heat ${heat}`).toBe(expected(n, heat));
      }
    }
  });

  it('nennt Beispiele aus dem Prompt richtig', () => {
    expect(dispatchSize(1, 1)).toBe(2);
    expect(dispatchSize(3, 2)).toBe(5);
    expect(dispatchSize(3, 4)).toBe(6);
    expect(dispatchSize(3, 5)).toBe(8);
    expect(dispatchSize(4, 5)).toBe(10);
  });

  it('wächst mit Verdächtigen und Heat und ist nie kleiner als 2', () => {
    for (let heat = 0; heat <= 5; heat++) {
      for (let n = 0; n <= 20; n++) {
        expect(dispatchSize(n + 1, heat)).toBeGreaterThanOrEqual(dispatchSize(n, heat));
        if (heat < 5) {
          expect(dispatchSize(n, heat + 1)).toBeGreaterThanOrEqual(dispatchSize(n, heat));
        }
      }
    }
    for (const n of [0, -3, Number.NaN, 0.5]) expect(dispatchSize(n, 3)).toBe(MIN_DISPATCH);
  });
});

describe('Zonen', () => {
  const zone = { center: [10, 2, -4] as const, halfExtents: [3, 3, 2] as const };

  it('zählt Ränder zur Zone und alles daneben nicht', () => {
    expect(inZone(zone, { x: 10, y: 0.05, z: -4 })).toBe(true);
    expect(inZone(zone, { x: 13, y: -1, z: -2 })).toBe(true);
    expect(inZone(zone, { x: 13.001, y: 0, z: -4 })).toBe(false);
    expect(inZone(zone, { x: 10, y: 0, z: -6.001 })).toBe(false);
    expect(inZone(zone, { x: 10, y: 5.5, z: -4 })).toBe(false);
    expect(inZone(zone, { x: Number.NaN, y: 0, z: -4 })).toBe(false);
  });

  it('legt jeden Spawn in die Schutzzone seiner Seite und nie in die der anderen', () => {
    for (const level of [GRAYBOX_LEVEL, FOGTEST_LEVEL, LOOP_LEVEL]) {
      for (const spawn of level.spawns) {
        const [x, y, z] = spawn.position;
        for (const safe of level.safeZones ?? []) {
          expect(inZone(safe, { x, y, z }), `${level.name} ${spawn.side}`).toBe(
            safe.side === spawn.side,
          );
        }
      }
    }
  });
});
