import type { TextKey } from '../i18n';
import type { ZoneDef } from '../level';

/**
 * Grundriss von Port Solano (Prompt Kapitel 5, docs/design/M5.md 3.2): ein Straßenraster über
 * 2 × 2 km mit Blöcken zwischen den Straßen, die Bezirke als Rechtecke aus Blöcken, Wasser und
 * zusammengelegte Blöcke für große Anlagen. Nur feste Zahlen: Daraus rechnen die Module der
 * Bezirke ihre Quader, der Server seine Fahrspuren und Gehwege.
 *
 * Achsen: x nach Osten, z nach Norden, y nach oben. Blickrichtung 0 = Norden, 16384 = Osten.
 * Die Karte reicht von -1024 bis 1024 auf beiden Achsen (16 × 16 Kacheln zu 128 m).
 */

/** Mittellinien der Nord-Süd-Straßen (West nach Ost). Spalte i liegt zwischen STREET_X[i] und [i + 1]. */
export const STREET_X: readonly number[] = Object.freeze([
  -944, -848, -752, -656, -560, -464, -384, -304, -224, -144, -48, 48, 144, 224, 304, 384, 464, 560,
  656, 752, 848, 944,
]);

/** Mittellinien der Ost-West-Straßen (Süd nach Nord). Reihe j liegt zwischen STREET_Z[j] und [j + 1]. */
export const STREET_Z: readonly number[] = Object.freeze([
  -864, -768, -672, -576, -480, -384, -304, -224, -144, -48, 48, 144, 224, 304, 384, 464, 560, 656,
  752, 848, 928,
]);

/** Spalten und Reihen der Blöcke. */
export const COLUMNS = STREET_X.length - 1;
export const ROWS = STREET_Z.length - 1;

/** Halbe Breite einer Straße samt Gehwegen, der Fahrbahn und Abstand der Spurmitte zur Mitte. */
export const STREET_HALF = 8;
export const ROAD_HALF = 5.5;
export const LANE_OFFSET = 2.75;

/** Wasserspiegel (LevelDef.waterY), Oberkante des Grunds unter Wasser und Unterkante des Landes. */
export const WATER_Y = -0.5;
export const SEA_FLOOR_Y = -3;
export const LAND_BOTTOM_Y = -4;

/** Höhe des Plateaus mit dem Helipad auf dem Palmhügel. */
export const PLATEAU_Y = 4;

/**
 * Grenzen, in denen sich Figuren aufhalten können (LevelDef.bounds, Raster der Sichtbarkeit).
 * Die Oberkante liegt unter den Dächern der Hochhäuser: Dort kann niemand stehen, und das Raster
 * der Sichtbarkeit braucht keine Zellen dafür.
 */
export const MAP_BOUNDS: ZoneDef = Object.freeze({
  center: [0, 12, 0] as const,
  halfExtents: [1024, 24, 1024] as const,
});

export type DistrictId = 1 | 2 | 3 | 4 | 5 | 6 | 7;

/** Die Bezirke aus Kapitel 5 mit Namen und Darstellungs-Kachel. */
export const DISTRICT_INFO: Readonly<Record<DistrictId, { nameKey: TextKey; chunk: string }>> =
  Object.freeze({
    1: { nameKey: 'district.crown', chunk: 'crown' },
    2: { nameKey: 'district.oldHarbor', chunk: 'harbor' },
    3: { nameKey: 'district.neonMile', chunk: 'neon' },
    4: { nameKey: 'district.ironworks', chunk: 'ironworks' },
    5: { nameKey: 'district.palmHills', chunk: 'palms' },
    6: { nameKey: 'district.southside', chunk: 'south' },
    7: { nameKey: 'district.headquarters', chunk: 'headquarters' },
  });

export const DISTRICT_IDS: readonly DistrictId[] = Object.freeze([1, 2, 3, 4, 5, 6, 7]);

/** Fläche eines Bezirks als Rechtecke [x0, x1, z0, z1]. Sie überdecken die Karte lückenlos. */
export const DISTRICT_RECTS: Readonly<Record<DistrictId, readonly (readonly number[])[]>> =
  Object.freeze({
    7: [[-144, 144, -144, 144]],
    1: [
      [-304, 464, 144, 560],
      [144, 464, -144, 144],
    ],
    3: [[-656, -144, -304, 144]],
    2: [
      [-1024, -304, -1024, -304],
      [-1024, -656, -304, 144],
    ],
    6: [
      [-144, 464, -1024, -144],
      [-304, -144, -1024, -304],
    ],
    4: [[464, 1024, -1024, 560]],
    5: [
      [-1024, 1024, 560, 1024],
      [-1024, -304, 144, 560],
    ],
  });

/** Bezirk eines Punkts. Rand und Wasser gehören zum Bezirk ihres Rechtecks. */
export function districtAt(x: number, z: number): DistrictId {
  for (const id of DISTRICT_IDS) {
    for (const rect of DISTRICT_RECTS[id]) {
      if (x >= rect[0]! && x < rect[1]! && z >= rect[2]! && z < rect[3]!) return id;
    }
  }
  // Der Rand der Karte (x = 1024 oder z = 1024) gehört zum Bezirk links davon.
  return districtAt(Math.min(x, 1023.5), Math.min(z, 1023.5));
}

/** Bezirk eines Blocks (nach seiner Mitte). */
export function cellDistrict(i: number, j: number): DistrictId {
  return districtAt(cellCenterX(i), cellCenterZ(j));
}

export function cellCenterX(i: number): number {
  return (STREET_X[i]! + STREET_X[i + 1]!) / 2;
}

export function cellCenterZ(j: number): number {
  return (STREET_Z[j]! + STREET_Z[j + 1]!) / 2;
}

/** Rechteck aus Blöcken: Spalten i0..i1 - 1, Reihen j0..j1 - 1. */
export interface CellRect {
  i0: number;
  j0: number;
  i1: number;
  j1: number;
}

/** Fläche zwischen den Gehwegen [x0, x1] × [z0, z1]. */
export interface PadRect {
  x0: number;
  x1: number;
  z0: number;
  z1: number;
}

/** Fläche eines Blocks oder eines Rechtecks aus Blöcken zwischen den umgebenden Straßen. */
export function padOf(rect: CellRect): PadRect {
  return {
    x0: STREET_X[rect.i0]! + STREET_HALF,
    x1: STREET_X[rect.i1]! - STREET_HALF,
    z0: STREET_Z[rect.j0]! + STREET_HALF,
    z1: STREET_Z[rect.j1]! - STREET_HALF,
  };
}

export function cellPad(i: number, j: number): PadRect {
  return padOf({ i0: i, j0: j, i1: i + 1, j1: j + 1 });
}

/** Hafenbecken: Blöcke unter Wasser. Es öffnet sich nach Süden ins Meer. */
export const HARBOR_BASIN: CellRect = Object.freeze({ i0: 1, j0: 0, i1: 3, j1: 2 });

export function isWaterCell(i: number, j: number): boolean {
  if (i < 0 || j < 0 || i >= COLUMNS || j >= ROWS) return true;
  const b = HARBOR_BASIN;
  return i >= b.i0 && i < b.i1 && j >= b.j0 && j < b.j1;
}

/**
 * Zusammengelegte Blöcke für große Anlagen. Zwischen ihren Blöcken liegt keine Straße. Jedes
 * gehört genau einem Bezirk.
 */
export const SUPERBLOCKS = Object.freeze({
  /** Containerterminal östlich des Hafenbeckens. */
  terminal: { i0: 3, j0: 0, i1: 6, j1: 2 },
  /** Rangierhof mit Lokschuppen und Güterzug. */
  railyard: { i0: 17, j0: 4, i1: 20, j1: 7 },
  /** Raffinerie. */
  refinery: { i0: 17, j0: 10, i1: 19, j1: 13 },
  /** Schrottplatz. */
  scrapyard: { i0: 19, j0: 0, i1: 21, j1: 2 },
  /** Casino Golden Tide. */
  goldenTide: { i0: 5, j0: 8, i1: 7, j1: 9 },
  /** Platz mit dem Kronenturm. */
  crownTower: { i0: 10, j0: 12, i1: 12, j1: 13 },
  /** Villa Lacroix. */
  villaLacroix: { i0: 8, j0: 17, i1: 10, j1: 19 },
  /** Plateau mit dem Privat-Helipad. */
  helipad: { i0: 17, j0: 17, i1: 19, j1: 19 },
  /** Park mit der kurvigen Fluchtstraße. */
  park: { i0: 3, j0: 17, i1: 6, j1: 19 },
} satisfies Record<string, CellRect>);

export type SuperblockName = keyof typeof SUPERBLOCKS;

const SUPERBLOCK_NAMES = Object.keys(SUPERBLOCKS) as SuperblockName[];

/** Das zusammengelegte Rechteck, zu dem ein Block gehört, oder null. */
export function superblockOf(i: number, j: number): SuperblockName | null {
  for (const name of SUPERBLOCK_NAMES) {
    const r = SUPERBLOCKS[name];
    if (i >= r.i0 && i < r.i1 && j >= r.j0 && j < r.j1) return name;
  }
  return null;
}

/** Gehören zwei benachbarte Blöcke zur selben Fläche (kein Straßenstück dazwischen)? */
function sameArea(i: number, j: number, k: number, l: number): boolean {
  if (isWaterCell(i, j) && isWaterCell(k, l)) return true;
  const a = superblockOf(i, j);
  return a !== null && a === superblockOf(k, l);
}

/**
 * Gibt es das Straßenstück auf der Nord-Süd-Linie STREET_X[i] zwischen den Kreuzungen j und
 * j + 1? Ja, wenn die beiden Blöcke links und rechts davon verschieden sind und einer davon Land ist.
 */
export function hasStreetX(i: number, j: number): boolean {
  if (j < 0 || j >= ROWS || i < 0 || i > COLUMNS) return false;
  return !sameArea(i - 1, j, i, j);
}

/** Dasselbe für die Ost-West-Linie STREET_Z[j] zwischen den Kreuzungen i und i + 1. */
export function hasStreetZ(i: number, j: number): boolean {
  if (i < 0 || i >= COLUMNS || j < 0 || j > ROWS) return false;
  return !sameArea(i, j - 1, i, j);
}

/** Gibt es die Kreuzung (STREET_X[i], STREET_Z[j])? Ja, wenn mindestens ein Straßenstück an ihr endet. */
export function hasNode(i: number, j: number): boolean {
  return hasStreetX(i, j - 1) || hasStreetX(i, j) || hasStreetZ(i - 1, j) || hasStreetZ(i, j);
}

/** Kleiner, fester Hash für Abwechslung zwischen den Blöcken (keine Zufallsquelle). */
export function cellHash(i: number, j: number, salt = 0): number {
  let h = (i * 73856093) ^ (j * 19349663) ^ (salt * 83492791);
  h = Math.imul(h ^ (h >>> 13), 0x5bd1e995);
  return (h ^ (h >>> 15)) >>> 0;
}

/**
 * Blöcke mit festen Aufgaben (Spawns, Wachen, Tankstellen, Garagen). Die Module der Bezirke
 * füllen sie selbst, die allgemeine Bebauung lässt sie aus.
 */
export const SPECIAL_CELLS = Object.freeze({
  /** Crew-Spawns (Kapitel 5: Südstadt, Alter Hafen, Eisenwerk). */
  crewSouth: { i: 12, j: 3 },
  crewHarbor: { i: 5, j: 3 },
  crewIronworks: { i: 17, j: 8 },
  /** PSPD-Hauptquartier (Mitte) und die beiden Reviere. */
  headquarters: { i: 10, j: 9 },
  stationHarbor: { i: 4, j: 5 },
  stationSouth: { i: 14, j: 1 },
  /** Tankstellen. */
  gasSouthA: { i: 10, j: 5 },
  gasSouthB: { i: 13, j: 7 },
  gasIronworks: { i: 16, j: 2 },
  /** Ausgang des Abwasserkanals an der Küste der Südstadt. */
  sewer: { i: 15, j: 0 },
  /** Fischmarkt im Alten Hafen. */
  fishMarket: { i: 0, j: 2 },
  /** Parkplätze (je 50 Stellplätze, lots.ts). Nur Blöcke mit 96 m Breite. */
  lotSouthA: { i: 11, j: 4 },
  lotSouthB: { i: 9, j: 1 },
  lotHarbor: { i: 0, j: 4 },
  lotIronworks: { i: 16, j: 9 },
  lotCrown: { i: 9, j: 13 },
  lotPalms: { i: 2, j: 12 },
} satisfies Record<string, { i: number; j: number }>);

export type SpecialCellName = keyof typeof SPECIAL_CELLS;

const SPECIAL_NAMES = Object.keys(SPECIAL_CELLS) as SpecialCellName[];

export function specialCellAt(i: number, j: number): SpecialCellName | null {
  for (const name of SPECIAL_NAMES) {
    const cell = SPECIAL_CELLS[name];
    if (cell.i === i && cell.j === j) return name;
  }
  return null;
}

/** Alle Landblöcke eines Bezirks, die weder zusammengelegt noch besonders sind, zeilenweise. */
export function plainCells(district: DistrictId): { i: number; j: number }[] {
  const out: { i: number; j: number }[] = [];
  for (let j = 0; j < ROWS; j++) {
    for (let i = 0; i < COLUMNS; i++) {
      if (isWaterCell(i, j) || superblockOf(i, j) !== null || specialCellAt(i, j) !== null)
        continue;
      if (cellDistrict(i, j) === district) out.push({ i, j });
    }
  }
  return out;
}

/** Kachel-Raster (wie TILE und TILE_GRID in packages/sim). */
export const TILE_SIZE = 128;
export const TILE_ORIGIN = -1024;
export const TILES_PER_SIDE = 16;
