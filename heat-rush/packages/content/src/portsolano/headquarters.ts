import { CLOSET_INSET, WALL_HALF, YAW_SOUTH, type MapBuilder } from './builder';
import { building, denseBlock, garage, tree } from './blocks';
import { cellPad, plainCells, SPECIAL_CELLS } from './layout';
import { Mat } from './materials';

/**
 * PSPD-Hauptquartier im Zentrum (Kapitel 5): Wache mit Zellentrakt für Verhaftete, Spawn der
 * Polizei auf dem Vorplatz, Polizei-Garagen in den Blöcken links und rechts, Amtsgebäude ringsum.
 */

const DISTRICT = 7;

/** Halle der Wache (Grenzen innen an den Wänden) und Zellentrakt an ihrer Nordwand. */
export const HQ_HALL = Object.freeze({ x0: -32, x1: 32, z0: -6, z1: 36, height: 10 });
export const JAIL = Object.freeze({
  /** Gitterwand mit den Zellentüren (Mitte der Wand in z). */
  frontZ: 31.6,
  /** Westrand und Breite einer Zelle, Zahl der Zellen. */
  x0: -12,
  cellWidth: 4,
  count: 6,
  height: 3,
});

function headquarters(b: MapBuilder): void {
  const h = HQ_HALL;
  b.hall('hq', DISTRICT, h.x0, h.x1, h.z0, h.z1, h.height, Mat.Police, ['s', 'e', 'w']);
  // Zellentrakt: Gitterwand mit einer Tür pro Zelle, Trennwände, Fußpunkt in jeder Zelle.
  const back = h.z1 - 2 * WALL_HALF;
  const front = JAIL.frontZ;
  const x1 = JAIL.x0 + JAIL.count * JAIL.cellWidth;
  const openings = [];
  for (let k = 0; k < JAIL.count; k++) {
    openings.push({ at: JAIL.x0 + (k + 0.5) * JAIL.cellWidth, closed: true });
  }
  b.wall('hj', Mat.Steel, 'x', front, JAIL.x0, x1, JAIL.height, openings);
  for (let k = 0; k <= JAIL.count; k++) {
    const x = JAIL.x0 + k * JAIL.cellWidth;
    b.aabb(
      'hj',
      'wall',
      Mat.Steel,
      1,
      x - WALL_HALF,
      x + WALL_HALF,
      0,
      JAIL.height,
      front + WALL_HALF,
      back,
    );
  }
  for (let k = 0; k < JAIL.count; k++) {
    const x = JAIL.x0 + (k + 0.5) * JAIL.cellWidth;
    b.marks.jailCells.push({
      position: [Math.fround(x), Math.fround(0.05), Math.fround((front + WALL_HALF + back) / 2)],
      yaw: YAW_SOUTH,
    });
  }
  // Wachraum: Tresen vor dem Eingang, Schränke an den Seitenwänden.
  b.aabb('ht', 'block', Mat.Wood, 0, -6, 6, 0, 1.1, h.z0 + 8, h.z0 + 9);
  b.closet(h.x0 + CLOSET_INSET, h.z0 + 6, 'e');
  b.closet(h.x1 - CLOSET_INSET, h.z0 + 6, 'w');
  b.marks.stations.push({
    nameKey: 'place.headquarters',
    center: [0, 0, Math.fround((h.z0 + h.z1) / 2)],
  });
  b.spawnGroup('police', 0, -22);
  for (const x of [-30, 30]) tree(b, x, -34, 7);
  b.light(-40, 40, -40, 40, -1, 14);
}

/** Polizei-Hof: drei Garagen mit Toren nach Süden, Verwaltungsbau im Norden. */
function policeYard(b: MapBuilder, i: number, j: number): void {
  const p = cellPad(i, j);
  for (const dx of [20, 40, 60]) garage(b, DISTRICT, 2, p.x0 + dx, (p.z0 + p.z1) / 2 + 4, 's');
  building(b, p.x0 + 4, p.x1 - 4, p.z1 - 22, p.z1 - 4, 12, Mat.Concrete);
  b.light(p.x0, p.x1, p.z0, p.z1);
}

/** Baut das Hauptquartier und die Amtsgebäude ringsum außer Straßen und Bodenplatten. */
export function buildHeadquarters(b: MapBuilder): void {
  headquarters(b);
  const { i, j } = SPECIAL_CELLS.headquarters;
  policeYard(b, i - 1, j);
  policeYard(b, i + 1, j);
  for (const cell of plainCells(DISTRICT)) {
    if (cell.j === j) continue;
    const p = cellPad(cell.i, cell.j);
    if (cell.i === i && cell.j === j - 1) {
      // Vorplatz südlich der Wache: frei, mit Bäumen und Fahnenmasten (Sicht auf den Eingang).
      for (let x = p.x0 + 8; x < p.x1; x += 16) tree(b, x, p.z1 - 6, 7);
      for (const x of [-12, 0, 12])
        b.box('hf', 'deco', Mat.White, 0, [x, 6, p.z1 - 12], [0.1, 6, 0.1]);
      b.light(p.x0, p.x1, p.z0, p.z1);
      continue;
    }
    denseBlock(b, cell.i, cell.j, p, [Mat.Concrete, Mat.White, Mat.Plaster], 10, 18);
  }
}
