import { YAW_NORTH, YAW_SOUTH, type MapBuilder } from './builder';
import { tree } from './blocks';
import { cellDistrict, cellPad, SPECIAL_CELLS, type DistrictId } from './layout';
import { Mat } from './materials';

/**
 * Parkplätze: je 50 Stellplätze in zwei Reihen an einer Fahrgasse, offen zur Straße (alles liegt
 * bündig auf Höhe 0). Die Markierung ist öffentliche Geometrie. Welches Fahrzeug wo steht,
 * entscheidet nur der Server (Fahrplan).
 */

export const LOT_CELLS = Object.freeze([
  SPECIAL_CELLS.lotSouthA,
  SPECIAL_CELLS.lotSouthB,
  SPECIAL_CELLS.lotHarbor,
  SPECIAL_CELLS.lotIronworks,
  SPECIAL_CELLS.lotCrown,
  SPECIAL_CELLS.lotPalms,
]);

/** Breite eines Stellplatzes, Stellplätze pro Reihe, Abstand der Reihenmitte zur Gassenmitte. */
export const LOT_SPOT_WIDTH = 2.8;
export const LOT_SPOTS_PER_ROW = 25;
export const LOT_ROW_OFFSET = 5.75;

export interface LotSpot {
  /** Mitte des Stellplatzes am Boden. */
  x: number;
  z: number;
  /** Richtung des Fahrzeugs in Protokoll-Einheiten (zur Fahrgasse hin). */
  yaw: number;
  district: DistrictId;
}

/** Die 50 Stellplätze eines Parkplatz-Blocks, Reihe Süd zuerst, jeweils von West nach Ost. */
export function lotSpots(i: number, j: number): LotSpot[] {
  const p = cellPad(i, j);
  const cz = (p.z0 + p.z1) / 2;
  const district = cellDistrict(i, j);
  const out: LotSpot[] = [];
  for (const [dz, yaw] of [
    [-LOT_ROW_OFFSET, YAW_NORTH],
    [LOT_ROW_OFFSET, YAW_SOUTH],
  ] as const) {
    for (let k = 0; k < LOT_SPOTS_PER_ROW; k++) {
      out.push({
        x: Math.fround(p.x0 + 5 + LOT_SPOT_WIDTH * (k + 0.5)),
        z: Math.fround(cz + dz),
        yaw,
        district,
      });
    }
  }
  return out;
}

export function buildLots(b: MapBuilder): void {
  for (const { i, j } of LOT_CELLS) {
    const p = cellPad(i, j);
    const cz = (p.z0 + p.z1) / 2;
    // Trennlinien der Stellplätze (Darstellung) in beiden Reihen.
    for (let k = 0; k <= LOT_SPOTS_PER_ROW; k++) {
      const x = p.x0 + 5 + LOT_SPOT_WIDTH * k;
      for (const dz of [-LOT_ROW_OFFSET, LOT_ROW_OFFSET]) {
        b.aabb(
          'lm',
          'deco',
          Mat.Marking,
          0,
          x - 0.06,
          x + 0.06,
          0,
          0.02,
          cz + dz - 2.5,
          cz + dz + 2.5,
        );
      }
    }
    // Bäume und Lampen an den Rändern, ein Kassenhäuschen in der Ecke.
    for (let x = p.x0 + 8; x < p.x1 - 4; x += 16) {
      tree(b, x, p.z0 + 4, 6);
      tree(b, x + 8, p.z1 - 4, 6);
    }
    b.aabb('lh', 'block', Mat.White, 1, p.x1 - 4, p.x1 - 1, 0, 2.6, cz - 1.5, cz + 1.5);
    b.light(p.x0, p.x1, cz - 12, cz + 12);
  }
}
