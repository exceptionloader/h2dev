import { describe, expect, it } from 'vitest';
import {
  CRIME_KINDS,
  CRIME_TARGET_TYPES,
  EXTRACTION_NAMES,
  FOGTEST_LEVEL,
  GRAYBOX_LEVEL,
  ITEMS,
  LOOP_LEVEL,
  LOOP_MARKS,
  SHOP_SKUS,
  VEHICLE_SKUS,
  getLevel,
  isTextKey,
  type BoxDef,
  type LevelDef,
  type Vec3,
} from '../src/index';

interface Aabb {
  min: Vec3;
  max: Vec3;
}

/** Hülle eines achsenparallelen Quaders. Gedrehte Rampen überspringen die Prüfungen hier. */
function hull(box: Pick<BoxDef, 'center' | 'halfExtents'>): Aabb {
  const [cx, cy, cz] = box.center;
  const [hx, hy, hz] = box.halfExtents;
  return { min: [cx - hx, cy - hy, cz - hz], max: [cx + hx, cy + hy, cz + hz] };
}

function overlaps(a: Aabb, b: Aabb): boolean {
  return [0, 1, 2].every((axis) => a.min[axis]! < b.max[axis]! && a.max[axis]! > b.min[axis]!);
}

function inside(point: Vec3, zone: { center: Vec3; halfExtents: Vec3 }): boolean {
  return [0, 1, 2].every(
    (axis) => Math.abs(point[axis]! - zone.center[axis]!) <= zone.halfExtents[axis]!,
  );
}

const newBoxes = LOOP_LEVEL.boxes.filter(
  (box) => !FOGTEST_LEVEL.boxes.some((old) => old.id === box.id),
);

describe('Kioskviertel', () => {
  it('ist Level 3 und lässt Blockviertel und Graybox unverändert', () => {
    expect(LOOP_LEVEL.id).toBe(3);
    expect(LOOP_LEVEL.name).toBe('Kioskviertel');
    expect(getLevel(3)).toBe(LOOP_LEVEL);
    expect(getLevel(2)).toBe(FOGTEST_LEVEL);
    expect(getLevel(1)).toBe(GRAYBOX_LEVEL);
    expect(FOGTEST_LEVEL.boxes.some((box) => box.id.startsWith('kiosk'))).toBe(false);
  });

  it('hat Gebäudeteile für 2 Kioske, 1 Tankstelle mit 2 Zapfsäulen und 2 Geldautomaten', () => {
    expect(newBoxes.map((box) => box.id).sort()).toEqual([
      'atm-a',
      'atm-b',
      'gas-counter',
      'gas-pump-1',
      'gas-pump-2',
      'kiosk-a',
      'kiosk-b',
    ]);
    expect(LOOP_MARKS.kiosks).toHaveLength(2);
    expect(LOOP_MARKS.atms).toHaveLength(2);
    expect(LOOP_MARKS.gasPumps).toHaveLength(2);
    const ids = LOOP_LEVEL.boxes.map((box) => box.id);
    expect(new Set(ids).size).toBe(ids.length);
  });

  it('stellt die neuen Teile frei: Sie stecken in keiner Wand und in keinem anderen Teil', () => {
    const others = LOOP_LEVEL.boxes.filter((box) => !box.rotation && box.id !== 'ground');
    for (const box of newBoxes) {
      // Etwas kleiner: Anlehnen an eine Wand (Geldautomat) ist erlaubt, Hineinragen nicht.
      const shape = hull(box);
      const inner: Aabb = {
        min: [shape.min[0] + 0.01, shape.min[1] + 0.01, shape.min[2] + 0.01],
        max: [shape.max[0] - 0.01, shape.max[1] - 0.01, shape.max[2] - 0.01],
      };
      const hit = others.filter((other) => other.id !== box.id && overlaps(inner, hull(other)));
      expect(
        hit.map((other) => other.id),
        box.id,
      ).toEqual([]);
      // Alles steht auf dem Boden und in den Grenzen der Karte.
      expect(shape.min[1], box.id).toBeCloseTo(0, 6);
      expect(inside(box.center, LOOP_LEVEL.bounds!), box.id).toBe(true);
    }
  });

  it('lehnt jeden Geldautomaten an eine Außenwand', () => {
    for (const mark of LOOP_MARKS.atms) {
      const box = newBoxes.find((candidate) =>
        inside(candidate.center, { center: mark, halfExtents: [0.01, 2, 0.01] }),
      )!;
      expect(box).toBeDefined();
      const shape = hull(box);
      const touching = LOOP_LEVEL.boxes.filter(
        (other) =>
          other.kind === 'wall' &&
          overlaps(
            {
              min: [shape.min[0] - 0.02, 0.5, shape.min[2]],
              max: [shape.max[0] + 0.02, 1.5, shape.max[2]],
            },
            hull(other),
          ),
      );
      expect(touching.length, box.id).toBeGreaterThan(0);
    }
  });

  it('übernimmt Spawns, Türen, Verstecke und Schutzzonen aus dem Blockviertel', () => {
    expect(LOOP_LEVEL.spawns).toEqual(FOGTEST_LEVEL.spawns);
    expect(LOOP_LEVEL.doors).toEqual(FOGTEST_LEVEL.doors);
    expect(LOOP_LEVEL.hideSpots).toEqual(FOGTEST_LEVEL.hideSpots);
    expect(LOOP_LEVEL.safeZones).toEqual(FOGTEST_LEVEL.safeZones);
  });
});

describe('Schutzzonen', () => {
  const levels: LevelDef[] = [GRAYBOX_LEVEL, FOGTEST_LEVEL, LOOP_LEVEL];

  it('gibt es in jedem Level für beide Seiten, und jeder Spawn liegt in der Zone seiner Seite', () => {
    for (const level of levels) {
      const zones = level.safeZones ?? [];
      expect(zones.map((zone) => zone.side).sort(), level.name).toEqual(['crew', 'police']);
      for (const spawn of level.spawns) {
        const own = zones.filter((zone) => zone.side === spawn.side);
        expect(
          own.some((zone) => inside(spawn.position, zone)),
          `${level.name} ${spawn.side}`,
        ).toBe(true);
      }
    }
  });

  it('überschneiden sich nie: Keine Seite steht in der Schutzzone der anderen', () => {
    for (const level of levels) {
      const [a, b] = level.safeZones ?? [];
      expect(overlaps(hull(a!), hull(b!)), level.name).toBe(false);
    }
  });
});

describe('Katalog für M4', () => {
  it('nennt für jede Beute-Art, jedes Ziel, jedes Delikt und jede Ware einen echten Text', () => {
    for (const def of [
      ...Object.values(ITEMS),
      ...Object.values(CRIME_TARGET_TYPES),
      ...Object.values(CRIME_KINDS),
      ...Object.values(SHOP_SKUS),
    ]) {
      expect(isTextKey(def.nameKey), def.nameKey).toBe(true);
    }
    for (const key of Object.values(EXTRACTION_NAMES)) expect(isTextKey(key), key).toBe(true);
  });

  it('kennt genau die Delikte 1 bis 5, 7 und 8, die Ziel-Arten 1 bis 3 und 6 Extraction-Punkte', () => {
    // Art 6 (Behälter) gibt es nur im Ledger. 7 und 8 seit M5 (Taschen- und Autodiebstahl).
    expect(Object.keys(CRIME_KINDS).map(Number)).toEqual([1, 2, 3, 4, 5, 7, 8]);
    expect(Object.keys(CRIME_TARGET_TYPES).map(Number)).toEqual([1, 2, 3]);
    expect(Object.keys(EXTRACTION_NAMES).map(Number)).toEqual([1, 2, 3, 4, 5, 6]);
    expect(Object.keys(ITEMS).map(Number)).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12]);
    expect(Object.keys(SHOP_SKUS).sort()).toEqual([
      'tool.prybar',
      'tool.prybar.charge',
      'vehicle.compact',
      'vehicle.sedan',
    ]);
    // Jedes käufliche Fahrzeug steht im Laden, sonst zeigt der Client das Angebot nicht.
    for (const sku of Object.values(VEHICLE_SKUS)) expect(Object.keys(SHOP_SKUS)).toContain(sku);
  });

  it('verrät im öffentlichen Paket keine Werte, Preise oder Lagen', () => {
    // Nur Namen: Alles andere steht im Server (Prompt 8.2).
    for (const table of [ITEMS, CRIME_TARGET_TYPES, CRIME_KINDS, SHOP_SKUS]) {
      for (const def of Object.values(table)) expect(Object.keys(def)).toEqual(['nameKey']);
    }
    for (const key of Object.values(EXTRACTION_NAMES)) expect(typeof key).toBe('string');
  });
});
