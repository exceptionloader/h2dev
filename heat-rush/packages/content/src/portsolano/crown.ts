import type { MapBuilder } from './builder';
import { atm, building, garage, heightOf, pick, tree } from './blocks';
import { cellPad, padOf, plainCells, SUPERBLOCKS } from './layout';
import { Mat } from './materials';

/**
 * Kronenviertel (Kapitel 5): Hochhäuser des Finanzdistrikts mit Durchgängen dazwischen, das
 * Bankhochhaus Kronenturm auf seinem Platz, Wechselstuben mit Geldautomaten. Die vielen Kameras
 * stehen nur im Server.
 */

const DISTRICT = 1;
const TOWER_MATS = [Mat.Glass, Mat.Concrete, Mat.Steel, Mat.White] as const;

/** Blöcke mit Geldautomat einer Wechselstube (Westwand des westlichen Turms). */
export const CROWN_ATM_CELLS: readonly { i: number; j: number }[] = Object.freeze([
  { i: 12, j: 9 },
  { i: 9, j: 12 },
  { i: 13, j: 14 },
]);

/** Kronenturm: Hülle des Bankhochhauses (Heist-Ort, Innenraum in M6). */
export const CROWN_TOWER = Object.freeze({ x0: 28, x1: 68, z0: 244, z1: 284, height: 96 });

function towers(b: MapBuilder, i: number, j: number): void {
  const p = cellPad(i, j);
  const xm = (p.x0 + p.x1) / 2;
  b.aabb(
    'kt',
    'block',
    pick(TOWER_MATS, i, j, 1),
    2,
    p.x0 + 3,
    xm - 4,
    0,
    heightOf(i, j, 2, 20, 34),
    p.z0 + 6,
    p.z1 - 6,
  );
  b.aabb(
    'kt',
    'block',
    pick(TOWER_MATS, i, j, 3),
    2,
    xm + 4,
    p.x1 - 3,
    0,
    heightOf(i, j, 4, 12, 26),
    p.z0 + 6,
    p.z1 - 6,
  );
  // Vordach am Durchgang und Bäume auf dem Platz (Darstellung).
  b.aabb('kv', 'deco', Mat.Glass, 0, xm - 4, xm + 4, 4, 4.2, p.z0 + 6, p.z0 + 12);
  tree(b, xm, p.z0 + 3, 6);
  tree(b, xm, p.z1 - 3, 6);
  if (CROWN_ATM_CELLS.some((c) => c.i === i && c.j === j)) {
    atm(b, DISTRICT, p.x0 + 3, (p.z0 + p.z1) / 2, 'w');
    b.light(p.x0 - 6, p.x0 + 6, p.z0, p.z1);
  }
}

function crownTower(b: MapBuilder): void {
  const p = padOf(SUPERBLOCKS.crownTower);
  const t = CROWN_TOWER;
  b.aabb('kk', 'block', Mat.Glass, 2, t.x0, t.x1, 0, t.height, t.z0, t.z1);
  b.aabb('kc', 'deco', Mat.Gold, 2, t.x0 + 6, t.x1 - 6, t.height, t.height + 8, t.z0 + 6, t.z1 - 6);
  b.marks.landmarks.push({
    nameKey: 'place.crownTower',
    center: [
      Math.fround((t.x0 + t.x1) / 2),
      Math.fround(t.height / 2),
      Math.fround((t.z0 + t.z1) / 2),
    ],
    halfExtents: [
      Math.fround((t.x1 - t.x0) / 2),
      Math.fround(t.height / 2),
      Math.fround((t.z1 - t.z0) / 2),
    ],
  });
  // Platz: Brunnen im Westen, Bänke als halbhohe Deckung, Bäume, Crew-Garage im Osten.
  b.aabb('kb', 'block', Mat.White, 0, p.x0 + 14, p.x0 + 26, 0, 0.8, p.z0 + 20, p.z1 - 20);
  b.aabb('kw', 'deco', Mat.Water, 0, p.x0 + 14.4, p.x0 + 25.6, 0.8, 0.85, p.z0 + 20.4, p.z1 - 20.4);
  for (const z of [p.z0 + 4, p.z1 - 4]) {
    for (let x = p.x0 + 6; x < t.x0 - 4; x += 10) tree(b, x, z, 6);
    b.aabb('kn', 'block', Mat.Wood, 0, t.x0 - 12, t.x0 - 6, 0, 0.5, z - 0.4, z + 0.4);
  }
  building(b, t.x1 + 8, p.x1 - 2, p.z0 + 4, p.z1 - 30, 10, Mat.Concrete);
  garage(b, DISTRICT, 1, p.x1 - 10, p.z1 - 14, 'w');
  b.light(p.x0, p.x1, p.z0, p.z1, -1, 14);
}

/** Baut das Kronenviertel außer Straßen und Bodenplatten. */
export function buildCrown(b: MapBuilder): void {
  for (const { i, j } of plainCells(DISTRICT)) towers(b, i, j);
  crownTower(b);
}
