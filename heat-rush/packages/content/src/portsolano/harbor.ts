import { CLOSET_INSET, type MapBuilder } from './builder';
import { building, garage, kiosk, pick } from './blocks';
import {
  SEA_FLOOR_Y,
  SPECIAL_CELLS,
  STREET_HALF,
  STREET_X,
  STREET_Z,
  SUPERBLOCKS,
  WATER_Y,
  cellHash,
  cellPad,
  padOf,
  plainCells,
  type PadRect,
} from './layout';
import { Mat } from './materials';

/**
 * Alter Hafen (Kapitel 5): Hafenbecken, Containerterminal, Lagerhallen mit Innenraum und engen
 * Gassen, Fischmarkt, Schmugglerboote am Steg, das Containerschiff Marisol am Kai, der
 * Crew-Spawn Hafen und das Revier Hafen.
 */

const DISTRICT = 2;
const CONTAINER_MATS = [
  Mat.ContainerRed,
  Mat.ContainerBlue,
  Mat.ContainerGreen,
  Mat.ContainerYellow,
] as const;
const WAREHOUSE_MATS = [Mat.Brick, Mat.Rust, Mat.Concrete, Mat.Steel] as const;

/** Wasserfläche des Hafenbeckens zwischen den Kaistraßen. */
export const BASIN_WATER: PadRect = Object.freeze({
  x0: STREET_X[1]! + STREET_HALF,
  x1: STREET_X[3]! - STREET_HALF,
  z0: STREET_Z[0]! - STREET_HALF,
  z1: STREET_Z[2]! - STREET_HALF,
});

/** Steg der Schmugglerboote am Nordkai des Beckens (befahrbar, 8 m breit). */
export const SMUGGLER_JETTY: PadRect = Object.freeze({
  x0: -764,
  x1: -756,
  z0: -720,
  z1: BASIN_WATER.z1,
});

/** Rumpf des Containerschiffs Marisol am Ostkai (Heist-Ort, Innenraum in M6). */
export const MARISOL_HULL: PadRect = Object.freeze({ x0: -690, x1: -666, z0: -850, z1: -730 });
const MARISOL_DECK = 7;

function basin(b: MapBuilder): void {
  const w = BASIN_WATER;
  b.slab('ws', 'deco', Mat.Water, 2, w.x0, w.x1, w.z0, w.z1, WATER_Y, WATER_Y - 0.1);
  // Steg auf Pfählen bis zum Grund, Oberkante bündig mit dem Kai.
  const j = SMUGGLER_JETTY;
  b.aabb('hj', 'ground', Mat.Wood, 1, j.x0, j.x1, SEA_FLOOR_Y, 0, j.z0, j.z1);
  for (const z of [j.z0 + 1, j.z0 + 14, j.z0 + 27]) {
    b.box('hp', 'deco', Mat.Wood, 0, [j.x0 - 0.2, 0.5, z], [0.2, 0.5, 0.2]);
    b.box('hp', 'deco', Mat.Wood, 0, [j.x1 + 0.2, 0.5, z], [0.2, 0.5, 0.2]);
  }
  // Zwei Schmugglerboote: eines am Ende des Stegs, eines an seiner Westseite.
  b.aabb('hb', 'block', Mat.White, 1, j.x1 + 0.6, j.x1 + 5.6, -1.5, 1.2, j.z0 + 2, j.z0 + 16);
  b.aabb('hc', 'deco', Mat.Dark, 0, j.x1 + 1.6, j.x1 + 4.6, 1.2, 2.6, j.z0 + 8, j.z0 + 13);
  b.aabb('hb', 'block', Mat.Wood, 1, j.x0 - 5, j.x0 - 0.6, -1.5, 1, j.z0 + 18, j.z0 + 30);
  // Marisol: Rumpf bis zum Grund, Deck, Aufbau am Heck, Container an Deck.
  const m = MARISOL_HULL;
  b.aabb('ms', 'block', Mat.Police, 2, m.x0, m.x1, SEA_FLOOR_Y, MARISOL_DECK, m.z0, m.z1);
  b.aabb(
    'ms',
    'block',
    Mat.White,
    2,
    m.x0 + 2,
    m.x1 - 2,
    MARISOL_DECK,
    MARISOL_DECK + 12,
    m.z0,
    m.z0 + 16,
  );
  for (let z = m.z0 + 20; z + 13 <= m.z1 - 4; z += 14) {
    const mat = CONTAINER_MATS[(z - m.z0) % CONTAINER_MATS.length]!;
    b.aabb('mc', 'deco', mat, 1, m.x0 + 2, m.x1 - 2, MARISOL_DECK, MARISOL_DECK + 5.2, z, z + 12.2);
  }
  // Hülle des Heist-Orts ist der Rumpf (Laderäume in M6), ohne den Aufbau.
  b.marks.landmarks.push({
    nameKey: 'place.marisol',
    center: [
      Math.fround((m.x0 + m.x1) / 2),
      Math.fround((SEA_FLOOR_Y + MARISOL_DECK) / 2),
      Math.fround((m.z0 + m.z1) / 2),
    ],
    halfExtents: [
      Math.fround((m.x1 - m.x0) / 2),
      Math.fround((MARISOL_DECK - SEA_FLOOR_Y) / 2),
      Math.fround((m.z1 - m.z0) / 2),
    ],
  });
  // Gangway als Darstellung, Licht am Kai.
  b.aabb('mg', 'deco', Mat.Steel, 0, m.x1, BASIN_WATER.x1, 0, 0.1, -792, -790);
  b.light(m.x1 - 4, BASIN_WATER.x1 + 8, m.z0, m.z1);
}

/** Containerterminal: Stapel in Blöcken mit Fahrgassen, Kräne am Kai, Büro. */
function terminal(b: MapBuilder): void {
  const p = padOf(SUPERBLOCKS.terminal);
  // Büro am Nordrand, Kräne am Westkai (nur Darstellung bis auf die Stützen).
  building(b, p.x1 - 40, p.x1 - 4, p.z1 - 20, p.z1 - 4, 9, Mat.Concrete);
  for (let z = p.z0 + 20; z < p.z1 - 30; z += 50) {
    b.aabb('kr', 'block', Mat.ContainerYellow, 1, p.x0 + 2, p.x0 + 3, 0, 24, z, z + 1);
    b.aabb('kr', 'block', Mat.ContainerYellow, 1, p.x0 + 2, p.x0 + 3, 0, 24, z + 14, z + 15);
    b.aabb('kd', 'deco', Mat.ContainerYellow, 2, p.x0 - 20, p.x0 + 14, 24, 26, z, z + 15);
  }
  // Stapel: je 12,2 × 10,4 m (vier Container nebeneinander), 1 bis 3 hoch, Gassen von 8 m.
  let n = 0;
  for (let z = p.z0 + 8; z + 10.4 <= p.z1 - 26; z += 18.4) {
    for (let x = p.x0 + 20; x + 12.2 <= p.x1 - 6; x += 20.2) {
      const h = 1 + (cellHash(Math.round(x), Math.round(z), 7) % 3);
      const mat = pick(CONTAINER_MATS, Math.round(x), Math.round(z), 8);
      b.aabb('ct', 'block', mat, h >= 2 ? 2 : 1, x, x + 12.2, 0, 2.6 * h, z, z + 10.4);
      n++;
      // Jeder fünfte Stapel hat eine Kiste in der Gasse davor.
      if (n % 5 === 0) b.crate(x + 6, z - 3, 's');
    }
  }
  b.light(p.x0, p.x1, p.z0, p.z1, -1, 14);
}

/** Lagerhalle mit Innenraum im Westen, zwei volle Speicher im Osten, Gasse dazwischen. */
function warehouseBlock(b: MapBuilder, i: number, j: number, p: PadRect): void {
  const xm = (p.x0 + p.x1) / 2;
  const zm = (p.z0 + p.z1) / 2;
  const hx0 = p.x0 + 4;
  const hx1 = xm - 2;
  const hz0 = p.z0 + 6;
  const hz1 = p.z1 - 6;
  const mat = pick(WAREHOUSE_MATS, i, j, 1);
  b.hall('hh', DISTRICT, hx0, hx1, hz0, hz1, 8, mat, ['s', 'e'], cellHash(i, j, 2) % 2 === 0);
  b.closet(hx0 + 4, hz1 - CLOSET_INSET, 's');
  b.closet(hx0 + CLOSET_INSET, hz0 + 6, 'e');
  // Regale in der Halle als halbhohe Deckung.
  b.aabb('hr', 'block', Mat.Wood, 0, hx0 + 6, hx1 - 6, 0, 1.6, zm - 0.6, zm + 0.6);
  building(
    b,
    xm + 4,
    p.x1 - 4,
    p.z0 + 4,
    zm - 3,
    6 + (cellHash(i, j, 3) % 6),
    pick(WAREHOUSE_MATS, i, j, 4),
  );
  building(
    b,
    xm + 4,
    p.x1 - 4,
    zm + 3,
    p.z1 - 4,
    6 + (cellHash(i, j, 5) % 6),
    pick(WAREHOUSE_MATS, i, j, 6),
  );
  b.crate(xm + 1, zm + 8, 'w');
  b.crate(p.x1 - 2, zm, 'w');
}

function fishMarket(b: MapBuilder): void {
  const { i, j } = SPECIAL_CELLS.fishMarket;
  const p = cellPad(i, j);
  const x0 = p.x0 + 10;
  const x1 = p.x1 - 10;
  const z0 = p.z0 + 14;
  const z1 = p.z1 - 26;
  // Offene Markthalle: Dach auf sechs Stützen, Stände darunter.
  b.aabb('fm', 'platform', Mat.Terracotta, 1, x0, x1, 5, 5.3, z0, z1);
  for (const x of [x0, (x0 + x1) / 2, x1 - 0.4]) {
    b.aabb('fp', 'block', Mat.Steel, 0, x, x + 0.4, 0, 5, z0, z0 + 0.4);
    b.aabb('fp', 'block', Mat.Steel, 0, x, x + 0.4, 0, 5, z1 - 0.4, z1);
  }
  for (let x = x0 + 6; x + 4 <= x1 - 4; x += 12) {
    b.aabb('fs', 'block', Mat.Wood, 0, x, x + 4, 0, 1, z0 + 6, z0 + 7.2);
    b.aabb('fs', 'block', Mat.Wood, 0, x, x + 4, 0, 1, z1 - 7.2, z1 - 6);
  }
  b.crate(x0 + 2, (z0 + z1) / 2, 'e');
  b.crate(x1 - 2, (z0 + z1) / 2, 'w');
  // Fischhalle als volles Gebäude im Norden, Fischbude (Kiosk) an der Weststraße.
  building(b, p.x0 + 4, p.x1 - 4, p.z1 - 20, p.z1 - 4, 7, Mat.Plaster);
  kiosk(b, DISTRICT, p.x0 + 1, p.z0 + 6, 'w');
  b.light(p.x0, p.x1, p.z0, p.z1 - 20);
}

function crewSpawn(b: MapBuilder): void {
  const { i, j } = SPECIAL_CELLS.crewHarbor;
  const p = cellPad(i, j);
  const cx = (p.x0 + p.x1) / 2;
  const cz = (p.z0 + p.z1) / 2;
  building(b, p.x0 + 4, p.x1 - 4, p.z1 - 18, p.z1 - 2, 9, Mat.Rust);
  garage(b, DISTRICT, 1, p.x0 + 12, p.z0 + 14, 'e');
  garage(b, DISTRICT, 1, p.x0 + 12, p.z0 + 30, 'e');
  b.spawnGroup('crew', cx + 12, cz - 6);
  b.crate(p.x1 - 2, p.z0 + 6, 'w');
}

function station(b: MapBuilder): void {
  const { i, j } = SPECIAL_CELLS.stationHarbor;
  const p = cellPad(i, j);
  const cx = (p.x0 + p.x1) / 2;
  b.hall('wh', DISTRICT, p.x0 + 6, p.x1 - 6, p.z1 - 22, p.z1 - 4, 7, Mat.Police, ['s', 'n']);
  b.closet(p.x0 + 6 + CLOSET_INSET, p.z1 - 12, 'e');
  b.spawnGroup('police', cx + 6, p.z0 + 16);
  garage(b, DISTRICT, 2, p.x0 + 10, p.z0 + 10, 'e');
  b.marks.stations.push({
    nameKey: 'place.stationHarbor',
    center: [Math.fround(cx), 0, Math.fround((p.z0 + p.z1) / 2)],
  });
  b.light(p.x0, p.x1, p.z0, p.z1);
}

/** Baut den Alten Hafen außer Straßen und Bodenplatten. */
export function buildHarbor(b: MapBuilder): void {
  basin(b);
  terminal(b);
  for (const { i, j } of plainCells(DISTRICT)) warehouseBlock(b, i, j, cellPad(i, j));
  fishMarket(b);
  crewSpawn(b);
  station(b);
}
