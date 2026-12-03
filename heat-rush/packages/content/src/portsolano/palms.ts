import { COS_5, RAMP_5_UP_Z, SIN_5, yawDir, yawQuat, type MapBuilder } from './builder';
import { atm, building, garage, heightOf, pick, tree } from './blocks';
import {
  cellHash,
  cellPad,
  padOf,
  plainCells,
  PLATEAU_Y,
  ROAD_HALF,
  SUPERBLOCKS,
  type PadRect,
} from './layout';
import { Mat } from './materials';

/**
 * Palmhügel (Kapitel 5): Villen hinter Hecken und Mauern, die Villa Lacroix, das Privat-Helipad
 * auf einem Plateau mit Rampe und der Park mit der kurvigen Fluchtstraße.
 */

const DISTRICT = 5;
const VILLA_MATS = [Mat.Villa, Mat.Plaster, Mat.White, Mat.Terracotta] as const;

/** Plateau mit dem Helipad, Oberkante PLATEAU_Y. Die Rampe steigt von Süden mit 5°. */
export const HELIPAD_PLATEAU: PadRect = Object.freeze({ x0: 600, x1: 712, z0: 712, z1: 824 });
export const HELIPAD_CENTER: readonly [number, number] = Object.freeze([656, 776]) as readonly [
  number,
  number,
];
/** Rampe: Breite in x, Länge über Grund (Steigung 5° auf PLATEAU_Y Meter). */
export const HELIPAD_RAMP = Object.freeze({ x0: 644, x1: 668, run: PLATEAU_Y * (COS_5 / SIN_5) });

/** Villa Lacroix: Hülle (Heist-Ort, Innenraum in M6). */
export const VILLA_LACROIX: PadRect & { height: number } = Object.freeze({
  x0: -176,
  x1: -96,
  z0: 720,
  z1: 784,
  height: 14,
});

export const PALMS_ATM_CELLS: readonly { i: number; j: number }[] = Object.freeze([
  { i: 4, j: 13 },
]);

/** Zwei Villen mit Garten, Hecke an der Straße, Pool als Darstellung. */
function villas(b: MapBuilder, i: number, j: number, p: PadRect): void {
  const xm = (p.x0 + p.x1) / 2;
  const zm = (p.z0 + p.z1) / 2;
  const mat = pick(VILLA_MATS, i, j, 1);
  building(b, p.x0 + 8, xm - 6, p.z0 + 10, zm + 6, heightOf(i, j, 2, 6, 9), mat, Mat.Terracotta);
  building(
    b,
    xm + 6,
    p.x1 - 8,
    zm - 6,
    p.z1 - 10,
    heightOf(i, j, 3, 6, 9),
    pick(VILLA_MATS, i, j, 4),
    Mat.Terracotta,
  );
  b.aabb('pp', 'deco', Mat.Water, 0, xm + 8, xm + 20, 0, 0.05, p.z0 + 8, p.z0 + 16);
  b.aabb('pp', 'deco', Mat.Water, 0, xm - 20, xm - 8, 0, 0.05, p.z1 - 16, p.z1 - 8);
  // Hecken an zwei Seiten, mit Einfahrt in der Mitte (halbhoch: Deckung, kein Sichtschutz).
  const hedge = (x0: number, x1: number, z0: number, z1: number): void =>
    b.aabb('ph', 'block', Mat.Hedge, 0, x0, x1, 0, 1.4, z0, z1);
  hedge(p.x0 + 1, xm - 5, p.z0 + 1, p.z0 + 2);
  hedge(xm + 5, p.x1 - 1, p.z1 - 2, p.z1 - 1);
  for (const [x, z] of [
    [p.x0 + 4, zm],
    [p.x1 - 4, zm],
    [xm, p.z0 + 5],
    [xm, p.z1 - 5],
  ] as const) {
    tree(b, x, z, 8 + (cellHash(i, j, Math.round(x)) % 4));
  }
  if (cellHash(i, j, 9) % 4 === 0) b.crate(xm, zm, 'n');
}

function villaLacroix(b: MapBuilder): void {
  const p = padOf(SUPERBLOCKS.villaLacroix);
  const v = VILLA_LACROIX;
  b.aabb('vl', 'block', Mat.Villa, 2, v.x0, v.x1, 0, v.height, v.z0, v.z1);
  b.aabb(
    'vr',
    'deco',
    Mat.Terracotta,
    2,
    v.x0 - 1,
    v.x1 + 1,
    v.height,
    v.height + 1.2,
    v.z0 - 1,
    v.z1 + 1,
  );
  b.marks.landmarks.push({
    nameKey: 'place.villaLacroix',
    center: [
      Math.fround((v.x0 + v.x1) / 2),
      Math.fround(v.height / 2),
      Math.fround((v.z0 + v.z1) / 2),
    ],
    halfExtents: [
      Math.fround((v.x1 - v.x0) / 2),
      Math.fround(v.height / 2),
      Math.fround((v.z1 - v.z0) / 2),
    ],
  });
  // Mauer um das Grundstück mit Tor nach Süden (privater Sicherheitsdienst in M6).
  const wall = (x0: number, x1: number, z0: number, z1: number): void =>
    b.slab('vm', 'wall', Mat.Villa, 1, x0, x1, z0, z1, 3, 0);
  const xm = (p.x0 + p.x1) / 2;
  wall(p.x0 + 2, xm - 5, p.z0 + 2, p.z0 + 2.4);
  wall(xm + 5, p.x1 - 2, p.z0 + 2, p.z0 + 2.4);
  wall(p.x0 + 2, p.x0 + 2.4, p.z0 + 2.4, p.z1 - 2);
  wall(p.x1 - 2.4, p.x1 - 2, p.z0 + 2.4, p.z1 - 2);
  wall(p.x0 + 2.4, p.x1 - 2.4, p.z1 - 2.4, p.z1 - 2);
  // Garten: Pool, Hecken, Bäume, Pförtnerhaus am Tor.
  b.aabb('vp', 'deco', Mat.Water, 0, v.x1 + 10, v.x1 + 34, 0, 0.05, v.z0 + 10, v.z1 - 10);
  b.aabb('vh', 'block', Mat.Hedge, 0, p.x0 + 12, v.x0 - 8, 0, 1.4, v.z0 - 20, v.z0 - 19);
  building(b, xm + 8, xm + 16, p.z0 + 6, p.z0 + 12, 4, Mat.White);
  for (let x = p.x0 + 10; x < p.x1 - 8; x += 18) tree(b, x, p.z1 - 8, 10);
  b.crate(p.x0 + 8, (p.z0 + p.z1) / 2, 'e');
  b.light(p.x0, p.x1, p.z0, p.z1);
}

function helipad(b: MapBuilder): void {
  const p = padOf(SUPERBLOCKS.helipad);
  const h = HELIPAD_PLATEAU;
  // Plateau: Felsblock bis zum Grund, Oberkante PLATEAU_Y (Lauf- und Fahrfläche).
  b.aabb('hp', 'ground', Mat.Rock, 2, h.x0, h.x1, -3, PLATEAU_Y, h.z0, h.z1);
  const [cx, cz] = HELIPAD_CENTER;
  b.aabb(
    'hl',
    'platform',
    Mat.Concrete,
    1,
    cx - 12,
    cx + 12,
    PLATEAU_Y,
    PLATEAU_Y + 0.05,
    cz - 12,
    cz + 12,
  );
  b.aabb(
    'hm',
    'deco',
    Mat.Marking,
    0,
    cx - 4,
    cx + 4,
    PLATEAU_Y + 0.05,
    PLATEAU_Y + 0.07,
    cz - 0.6,
    cz + 0.6,
  );
  b.aabb(
    'hm',
    'deco',
    Mat.Marking,
    0,
    cx - 4,
    cx - 2.8,
    PLATEAU_Y + 0.05,
    PLATEAU_Y + 0.07,
    cz - 5,
    cz + 5,
  );
  b.aabb(
    'hm',
    'deco',
    Mat.Marking,
    0,
    cx + 2.8,
    cx + 4,
    PLATEAU_Y + 0.05,
    PLATEAU_Y + 0.07,
    cz - 5,
    cz + 5,
  );
  // Rampe mit 5° von Süden: Oberseite von (z0 - run, 0) bis (z0, PLATEAU_Y), 0,5 m stark.
  const r = HELIPAD_RAMP;
  const half = 0.25;
  const slope = PLATEAU_Y / SIN_5 / 2;
  b.box(
    'hr',
    'ramp',
    Mat.Asphalt,
    1,
    [(r.x0 + r.x1) / 2, PLATEAU_Y / 2 - half * COS_5, h.z0 - r.run / 2 + half * SIN_5],
    [(r.x1 - r.x0) / 2, half, slope],
    RAMP_5_UP_Z,
  );
  // Geländer am Plateau als Darstellung, Hangar als volles Gebäude.
  b.aabb('hg', 'deco', Mat.Steel, 0, h.x0, h.x1, PLATEAU_Y, PLATEAU_Y + 1, h.z1 - 0.1, h.z1);
  b.aabb(
    'hh',
    'block',
    Mat.White,
    1,
    h.x0 + 4,
    h.x0 + 28,
    PLATEAU_Y,
    PLATEAU_Y + 6,
    h.z1 - 26,
    h.z1 - 4,
  );
  b.light(h.x0, h.x1, h.z0, h.z1, PLATEAU_Y - 1, PLATEAU_Y + 10);
  // Unten: Bäume am Fuß des Plateaus, Garage der Anlage.
  for (let x = p.x0 + 6; x < h.x0 - 4; x += 12) tree(b, x, p.z0 + 6, 9);
  garage(b, DISTRICT, 1, p.x1 - 10, p.z0 + 20, 'w');
}

/** Park mit Teich und der kurvigen Fluchtstraße (Abschnitte mit 30° und 60°). */
function park(b: MapBuilder): void {
  const p = padOf(SUPERBLOCKS.park);
  // Fluchtstraße: drei gedrehte Abschnitte vom Süd- zum Nordrand, Oberkante 0. Jeder Abschnitt
  // ist 6 m länger als nötig, damit die Ecken an den Knicken geschlossen sind.
  const legs: readonly (readonly [number, number])[] = [
    // Länge, Richtung in Schritten zu 15° im Uhrzeigersinn von Norden (2 = 30°, 4 = 60°)
    [72, 2],
    [110, 4],
    [72, 2],
  ];
  let x = p.x0 + 28;
  let z = p.z0;
  for (const [length, steps] of legs) {
    const dir = yawDir(steps);
    const dx = dir.dx * length;
    const dz = dir.dz * length;
    b.box(
      'pr',
      'road',
      Mat.Asphalt,
      1,
      [x + dx / 2, -0.5, z + dz / 2],
      [ROAD_HALF, 0.5, length / 2 + 6],
      yawQuat(steps),
    );
    x += dx;
    z += dz;
  }
  b.aabb('pt', 'deco', Mat.Water, 1, p.x0 + 20, p.x0 + 70, 0, 0.05, p.z1 - 60, p.z1 - 20);
  for (let x = p.x0 + 10; x < p.x1; x += 26) {
    tree(b, x, p.z0 + 8, 9);
    tree(b, x + 13, p.z1 - 8, 9);
  }
  b.aabb('pb', 'block', Mat.Wood, 0, p.x0 + 90, p.x0 + 96, 0, 0.5, p.z1 - 30, p.z1 - 29.2);
  b.crate(p.x1 - 30, p.z0 + 30, 's');
}

/** Baut den Palmhügel außer Straßen und Bodenplatten. */
export function buildPalms(b: MapBuilder): void {
  for (const { i, j } of plainCells(DISTRICT)) {
    const p = cellPad(i, j);
    villas(b, i, j, p);
    if (PALMS_ATM_CELLS.some((c) => c.i === i && c.j === j)) {
      // Automat an der Westwand der südwestlichen Villa.
      atm(b, DISTRICT, p.x0 + 8, (p.z0 + 10 + (p.z0 + p.z1) / 2 + 6) / 2, 'w');
    }
  }
  villaLacroix(b);
  helipad(b);
  park(b);
}
