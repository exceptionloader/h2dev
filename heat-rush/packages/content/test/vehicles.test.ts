import { describe, expect, it } from 'vitest';
import {
  BOX_KINDS,
  GARAGE_KINDS,
  NPC_OUTFITS,
  VEHICLE_NAMES,
  VEHICLE_PAINTS,
  VEHICLE_PAINT_NAMES,
  VEHICLE_SKUS,
  isBoxKind,
  isTextKey,
  translate,
} from '../src/index';

// Dieselben Zahlen wie VEHICLE_PAINT_COUNT und POLICE_OUTFIT_MIN im Protokoll. Die Level-Daten
// kommen ohne das Protokoll aus, den Abgleich prüft packages/sim (test/tiles.test.ts).
const VEHICLE_PAINT_COUNT = 16;
const POLICE_OUTFIT_MIN = 32;

describe('Fahrzeuge (öffentliche Daten)', () => {
  it('hat 16 Lackierungen mit Farbe und Namen, so viele wie die Leitung trägt', () => {
    expect(VEHICLE_PAINTS).toHaveLength(VEHICLE_PAINT_COUNT);
    expect(VEHICLE_PAINT_NAMES).toHaveLength(VEHICLE_PAINT_COUNT);
    for (const color of VEHICLE_PAINTS) expect(color).toMatch(/^#[0-9a-f]{6}$/);
    expect(new Set(VEHICLE_PAINTS).size).toBe(VEHICLE_PAINTS.length);
    for (const key of VEHICLE_PAINT_NAMES) expect(isTextKey(key), key).toBe(true);
  });

  it('nennt jedes Modell nach seiner Art, ohne Marke', () => {
    expect(Object.keys(VEHICLE_NAMES)).toEqual(['1', '2', '3', '4', '5', '6', '7']);
    expect(translate('de', VEHICLE_NAMES[1])).toBe('Kompaktwagen');
    expect(translate('en', VEHICLE_NAMES[5])).toBe('Patrol car');
  });

  it('kleidet Passanten nie in eine Uniform der Polizei', () => {
    expect(NPC_OUTFITS.length).toBeGreaterThan(0);
    for (const outfit of NPC_OUTFITS) {
      expect(Number.isInteger(outfit) && outfit >= 0 && outfit < POLICE_OUTFIT_MIN).toBe(true);
    }
  });

  it('kennt Garagen der Crew und der Polizei und die Freischaltungen der Garage', () => {
    expect(translate('de', GARAGE_KINDS[1].nameKey)).toBe('Crew-Garage');
    expect(translate('de', GARAGE_KINDS[2].nameKey)).toBe('Polizei-Garage');
    expect(VEHICLE_SKUS).toEqual({ 1: 'vehicle.compact', 2: 'vehicle.sedan' });
  });

  it('kennt die neuen Quader-Arten in fester Reihenfolge (Nummer in den Kacheln)', () => {
    expect(BOX_KINDS).toEqual([
      'ground',
      'wall',
      'block',
      'ramp',
      'stairs',
      'platform',
      'road',
      'sidewalk',
      'soft',
      'water',
      'deco',
    ]);
    expect(isBoxKind('water') && !isBoxKind('lava') && !isBoxKind(3)).toBe(true);
  });
});
