import { CLOSET_INSET, yawQuat, type MapBuilder } from './builder';
import { building, garage, gasStation, heightOf, pick } from './blocks';
import {
  cellHash,
  cellPad,
  padOf,
  plainCells,
  SPECIAL_CELLS,
  SUPERBLOCKS,
  type PadRect,
} from './layout';
import { Mat } from './materials';

/**
 * Eisenwerk (Kapitel 5): Industriehallen, Schornsteine, der Bahn-Rangierhof mit Lokschuppen und
 * Güterzug, die Raffinerie, der Schrottplatz, eine Tankstelle und der Crew-Spawn Eisenwerk.
 */

const DISTRICT = 4;
const SHED_MATS = [Mat.Rust, Mat.Steel, Mat.Concrete, Mat.Brick] as const;

/** Gleis des Güterzugs im Rangierhof (z der Gleismitte) und die Ladestraße südlich davon. */
export const FREIGHT_TRACK_Z = -296;
export const FREIGHT_TRAIN_X: readonly [number, number] = Object.freeze([600, 800]) as readonly [
  number,
  number,
];
/** Lokschuppen: Hülle des Wahrzeichens Rangierhof. */
export const ENGINE_SHED: PadRect = Object.freeze({ x0: 600, x1: 680, z0: -440, z1: -400 });

/** Industrieblock: eine Halle (jede dritte mit Innenraum) und Nebengebäude, ein Schornstein. */
function works(b: MapBuilder, i: number, j: number, p: PadRect): void {
  const xm = (p.x0 + p.x1) / 2;
  const zm = (p.z0 + p.z1) / 2;
  const mat = pick(SHED_MATS, i, j, 1);
  if (cellHash(i, j, 2) % 3 === 0) {
    const x0 = p.x0 + 4;
    const x1 = p.x1 - 4;
    const z1 = zm + 4;
    b.hall('ih', DISTRICT, x0, x1, p.z0 + 4, z1, 10, mat, ['s', 'w']);
    b.closet(x1 - CLOSET_INSET, p.z0 + 10, 'w');
    b.aabb('im', 'block', Mat.Steel, 0, xm - 6, xm + 6, 0, 2.2, zm - 8, zm - 2);
    b.crate(x0 + 3, z1 - 3, 'e');
  } else {
    building(b, p.x0 + 4, p.x1 - 4, p.z0 + 4, zm + 4, heightOf(i, j, 3, 8, 14), mat);
  }
  // Nebengebäude im Norden mit Lücke für eine Zufahrt, Schornstein in jedem zweiten Block.
  building(
    b,
    p.x0 + 4,
    xm - 4,
    zm + 10,
    p.z1 - 4,
    heightOf(i, j, 4, 5, 9),
    pick(SHED_MATS, i, j, 5),
  );
  building(
    b,
    xm + 4,
    p.x1 - 4,
    zm + 10,
    p.z1 - 4,
    heightOf(i, j, 6, 5, 9),
    pick(SHED_MATS, i, j, 7),
  );
  if (cellHash(i, j, 8) % 2 === 0) {
    b.aabb('is', 'block', Mat.Brick, 2, xm - 1.5, xm + 1.5, 0, 30, zm + 6, zm + 9);
  }
}

function railyard(b: MapBuilder): void {
  const p = padOf(SUPERBLOCKS.railyard);
  // Gleise als flache Streifen (Darstellung), Schwellen nicht einzeln.
  for (const z of [
    FREIGHT_TRACK_Z,
    FREIGHT_TRACK_Z - 24,
    FREIGHT_TRACK_Z - 48,
    FREIGHT_TRACK_Z - 72,
  ]) {
    b.aabb('rg', 'deco', Mat.Rail, 1, p.x0, p.x1, 0, 0.05, z - 0.8, z + 0.8);
  }
  // Güterzug: Lok und Wagen auf dem nördlichen Gleis, Lücken zwischen den Wagen.
  const [t0, t1] = FREIGHT_TRAIN_X;
  b.aabb(
    'rl',
    'block',
    Mat.Police,
    1,
    t1 - 18,
    t1,
    0,
    4.4,
    FREIGHT_TRACK_Z - 1.6,
    FREIGHT_TRACK_Z + 1.6,
  );
  for (let x = t0; x + 16 <= t1 - 20; x += 18) {
    const mat = pick([Mat.ContainerRed, Mat.Rust, Mat.ContainerBlue] as const, x, 1, 9);
    b.aabb('rw', 'block', mat, 1, x, x + 16, 0, 4, FREIGHT_TRACK_Z - 1.5, FREIGHT_TRACK_Z + 1.5);
  }
  // Ladestraße südlich des Zugs: Rampe als Stufe ist zu hoch, also nur Markierung und Lampen.
  b.aabb(
    'rm',
    'deco',
    Mat.ContainerYellow,
    0,
    t0,
    t1,
    0,
    0.02,
    FREIGHT_TRACK_Z - 8,
    FREIGHT_TRACK_Z - 7.8,
  );
  b.light(t0 - 10, t1 + 10, FREIGHT_TRACK_Z - 20, FREIGHT_TRACK_Z + 6, -1, 10);
  // Abgestellte Wagen auf den anderen Gleisen als Deckung.
  for (const [x, z] of [
    [620, FREIGHT_TRACK_Z - 48],
    [700, FREIGHT_TRACK_Z - 48],
    [760, FREIGHT_TRACK_Z - 72],
  ] as const) {
    b.aabb('rw', 'block', Mat.Rust, 1, x, x + 16, 0, 4, z - 1.5, z + 1.5);
  }
  // Lokschuppen: geschlossene Hülle (Wahrzeichen), Stellwerk, Kisten.
  const s = ENGINE_SHED;
  b.aabb('rs', 'block', Mat.Brick, 2, s.x0, s.x1, 0, 12, s.z0, s.z1);
  b.aabb('rd', 'deco', Mat.Dark, 0, s.x1, s.x1 + 0.05, 0, 6, s.z0 + 6, s.z1 - 6);
  b.marks.landmarks.push({
    nameKey: 'place.railyard',
    center: [Math.fround((s.x0 + s.x1) / 2), 6, Math.fround((s.z0 + s.z1) / 2)],
    halfExtents: [Math.fround((s.x1 - s.x0) / 2), 6, Math.fround((s.z1 - s.z0) / 2)],
  });
  building(b, p.x1 - 30, p.x1 - 10, p.z0 + 10, p.z0 + 24, 9, Mat.Brick);
  b.crate(s.x1 + 6, s.z1 + 4, 'n');
  b.crate(740, FREIGHT_TRACK_Z - 30, 'n');
}

function refinery(b: MapBuilder): void {
  const p = padOf(SUPERBLOCKS.refinery);
  // Tanks als achteckige Säulen aus zwei Quadern (einer um 45° gedreht).
  const tanks: readonly (readonly [number, number, number])[] = [
    [p.x0 + 30, p.z0 + 40, 9],
    [p.x0 + 30, p.z0 + 80, 9],
    [p.x0 + 70, p.z0 + 40, 9],
    [p.x0 + 70, p.z0 + 80, 7],
    [p.x0 + 120, p.z0 + 60, 11],
  ];
  const q45 = yawQuat(3);
  for (const [x, z, r] of tanks) {
    b.box('rt', 'block', Mat.White, 2, [x, 7, z], [r * 0.924, 7, r * 0.383]);
    b.box('rt', 'block', Mat.White, 2, [x, 7, z], [r * 0.383, 7, r * 0.924]);
    if (q45) b.box('rt', 'block', Mat.White, 1, [x, 7, z], [r * 0.653, 7, r * 0.653], q45);
  }
  // Kolonnen und Fackel, Rohrbrücke als Darstellung.
  b.aabb('rk', 'block', Mat.Steel, 2, p.x1 - 40, p.x1 - 34, 0, 34, p.z1 - 60, p.z1 - 54);
  b.aabb('rk', 'block', Mat.Steel, 2, p.x1 - 26, p.x1 - 22, 0, 28, p.z1 - 60, p.z1 - 56);
  b.aabb('rp', 'deco', Mat.Rust, 1, p.x0 + 20, p.x1 - 20, 6, 7, p.z0 + 100, p.z0 + 101);
  building(b, p.x0 + 4, p.x0 + 40, p.z1 - 30, p.z1 - 4, 8, Mat.Concrete);
  // Zaun mit Toren nach Süden und Westen.
  b.slab('rz', 'wall', Mat.Steel, 1, p.x0 + 50, p.x1, p.z0, p.z0 + 0.2, 2.5, 0);
  b.slab('rz', 'wall', Mat.Steel, 1, p.x0, p.x0 + 0.2, p.z0 + 20, p.z1, 2.5, 0);
  b.crate(p.x0 + 50, p.z0 + 60, 'w');
  b.light(p.x0, p.x1, p.z0, p.z1, -1, 14);
}

function scrapyard(b: MapBuilder): void {
  const p = padOf(SUPERBLOCKS.scrapyard);
  // Schrotthaufen in Reihen, leicht verdreht, Presse und Kran.
  let n = 0;
  for (let z = p.z0 + 16; z < p.z1 - 30; z += 24) {
    for (let x = p.x0 + 16; x < p.x1 - 16; x += 22) {
      // Bis zu 30° nach links oder rechts verdreht (Schritte zu 15°).
      const steps = (cellHash(x, z, 11) % 5) - 2;
      const half = 3 + (cellHash(x, z, 12) % 3);
      b.box(
        'sh',
        'block',
        pick([Mat.Rust, Mat.Steel, Mat.Dark] as const, x, z, 13),
        1,
        [x, 1.5, z],
        [half, 1.5, half * 0.7],
        yawQuat(steps),
      );
      if (++n % 4 === 0) b.crate(x + half + 2, z, 'e');
    }
  }
  b.aabb('sp', 'block', Mat.ContainerYellow, 1, p.x1 - 30, p.x1 - 16, 0, 5, p.z1 - 24, p.z1 - 10);
  b.aabb('sk', 'block', Mat.ContainerYellow, 2, p.x0 + 10, p.x0 + 11, 0, 18, p.z1 - 20, p.z1 - 19);
  building(b, p.x0 + 4, p.x0 + 34, p.z1 - 16, p.z1 - 4, 5, Mat.Rust);
  // Mauer mit Tor nach Westen.
  b.slab('sz', 'wall', Mat.Concrete, 1, p.x0, p.x1, p.z0, p.z0 + 0.3, 3, 0);
  b.slab('sz', 'wall', Mat.Concrete, 1, p.x1 - 0.3, p.x1, p.z0 + 0.3, p.z1, 3, 0);
}

function crewSpawn(b: MapBuilder): void {
  const { i, j } = SPECIAL_CELLS.crewIronworks;
  const p = cellPad(i, j);
  const cx = (p.x0 + p.x1) / 2;
  const cz = (p.z0 + p.z1) / 2;
  // Alte Halle als Crew-Versteck (Ausbau in M6), Garagen an der Westseite.
  building(b, p.x0 + 30, p.x1 - 4, p.z1 - 24, p.z1 - 4, 9, Mat.Rust);
  garage(b, DISTRICT, 1, p.x0 + 10, p.z0 + 14, 'e');
  garage(b, DISTRICT, 1, p.x0 + 10, p.z0 + 30, 'e');
  b.spawnGroup('crew', cx + 14, cz - 12);
  b.crate(p.x1 - 2, p.z0 + 4, 'w');
}

/** Baut das Eisenwerk außer Straßen und Bodenplatten. */
export function buildIronworks(b: MapBuilder): void {
  for (const { i, j } of plainCells(DISTRICT)) works(b, i, j, cellPad(i, j));
  railyard(b);
  refinery(b);
  scrapyard(b);
  crewSpawn(b);
  const g = SPECIAL_CELLS.gasIronworks;
  gasStation(b, DISTRICT, cellPad(g.i, g.j), 'w');
}
