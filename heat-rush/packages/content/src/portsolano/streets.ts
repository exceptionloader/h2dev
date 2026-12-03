import type { MapBuilder } from './builder';
import {
  COLUMNS,
  ROAD_HALF,
  ROWS,
  STREET_HALF,
  STREET_X,
  STREET_Z,
  hasNode,
  hasStreetX,
  hasStreetZ,
} from './layout';
import { Mat } from './materials';

/**
 * Straßennetz: Fahrbahn und Gehwege jedes Straßenstücks, Kreuzungen, Mittellinien, Laternen und
 * ihr Licht.
 * Alles liegt bündig auf Höhe 0, damit Figuren und Fahrzeuge an keiner Kante hängen bleiben.
 * Die Böden der Blöcke legen die Bezirke selbst.
 */
export function buildStreets(b: MapBuilder): void {
  // Nord-Süd-Straßen.
  for (let i = 0; i <= COLUMNS; i++) {
    const x = STREET_X[i]!;
    for (let j = 0; j < ROWS; j++) {
      if (!hasStreetX(i, j)) continue;
      const z0 = STREET_Z[j]! + STREET_HALF;
      const z1 = STREET_Z[j + 1]! - STREET_HALF;
      b.slab('rx', 'road', Mat.Asphalt, 1, x - ROAD_HALF, x + ROAD_HALF, z0, z1, 0, -3);
      b.slab('wx', 'sidewalk', Mat.Sidewalk, 1, x - STREET_HALF, x - ROAD_HALF, z0, z1, 0, -3);
      b.slab('wx', 'sidewalk', Mat.Sidewalk, 1, x + ROAD_HALF, x + STREET_HALF, z0, z1, 0, -3);
      b.aabb('mx', 'deco', Mat.Marking, 0, x - 0.1, x + 0.1, 0, 0.02, z0 + 2, z1 - 2);
    }
  }
  // Ost-West-Straßen.
  for (let j = 0; j <= ROWS; j++) {
    const z = STREET_Z[j]!;
    for (let i = 0; i < COLUMNS; i++) {
      if (!hasStreetZ(i, j)) continue;
      const x0 = STREET_X[i]! + STREET_HALF;
      const x1 = STREET_X[i + 1]! - STREET_HALF;
      b.slab('rz', 'road', Mat.Asphalt, 1, x0, x1, z - ROAD_HALF, z + ROAD_HALF, 0, -3);
      b.slab('wz', 'sidewalk', Mat.Sidewalk, 1, x0, x1, z - STREET_HALF, z - ROAD_HALF, 0, -3);
      b.slab('wz', 'sidewalk', Mat.Sidewalk, 1, x0, x1, z + ROAD_HALF, z + STREET_HALF, 0, -3);
      b.aabb('mz', 'deco', Mat.Marking, 0, x0 + 2, x1 - 2, 0, 0.02, z - 0.1, z + 0.1);
    }
  }
  // Kreuzungen und Laternen (nur Darstellung) an ihrer Nordost-Ecke.
  for (let j = 0; j <= ROWS; j++) {
    for (let i = 0; i <= COLUMNS; i++) {
      if (!hasNode(i, j)) continue;
      const x = STREET_X[i]!;
      const z = STREET_Z[j]!;
      b.slab(
        'nd',
        'road',
        Mat.Asphalt,
        1,
        x - STREET_HALF,
        x + STREET_HALF,
        z - STREET_HALF,
        z + STREET_HALF,
        0,
        -3,
      );
      b.box('lp', 'deco', Mat.Steel, 0, [x + 7.2, 2.5, z + 7.2], [0.12, 2.5, 0.12]);
      // Jede zweite Kreuzung ist nachts beleuchtet (Schachbrett): Dazwischen bleibt es dunkel.
      if ((i + j) % 2 === 0) b.light(x - 12, x + 12, z - 12, z + 12, -1, 8);
    }
  }
}
