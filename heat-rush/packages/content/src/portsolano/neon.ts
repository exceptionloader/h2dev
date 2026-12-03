import { CLOSET_INSET, type MapBuilder, type Side4 } from './builder';
import { atm, building, denseBlock, garage, kiosk, neonSign, pick, tree } from './blocks';
import { cellHash, cellPad, padOf, plainCells, SUPERBLOCKS, type PadRect } from './layout';
import { Mat } from './materials';

/**
 * Neonmeile (Kapitel 5): dichte Bebauung mit Leuchtschildern, das Casino Golden Tide, Clubs mit
 * Innenraum, Juweliere, Kioske und Geldautomaten. Der ganze Bezirk ist nachts beleuchtet.
 */

const DISTRICT = 3;
const FACADE_MATS = [Mat.Plaster, Mat.Brick, Mat.Glass, Mat.Dark, Mat.Concrete] as const;
const NEON_MATS = [Mat.NeonPink, Mat.NeonCyan, Mat.NeonGreen, Mat.Gold] as const;

/** Clubs mit Innenraum (Tür zur Straße im Süden und zur Gasse im Norden). */
export const NEON_CLUB_CELLS: readonly { i: number; j: number }[] = Object.freeze([
  { i: 3, j: 7 },
  { i: 5, j: 9 },
  { i: 7, j: 7 },
  { i: 8, j: 10 },
]);
/** Kioske und Geldautomaten der Neonmeile. */
export const NEON_KIOSK_CELLS: readonly { i: number; j: number }[] = Object.freeze([
  { i: 4, j: 9 },
  { i: 6, j: 6 },
]);
export const NEON_ATM_CELLS: readonly { i: number; j: number }[] = Object.freeze([
  { i: 7, j: 9 },
  { i: 4, j: 6 },
]);

function inList(list: readonly { i: number; j: number }[], i: number, j: number): boolean {
  return list.some((c) => c.i === i && c.j === j);
}

/** Club: Halle mit Tanzfläche, Bar und zwei Schränken, Leuchtschild über der Tür. */
function club(b: MapBuilder, i: number, j: number, p: PadRect): void {
  const x0 = p.x0 + 4;
  const x1 = p.x1 - 4;
  const z0 = p.z0 + 4;
  const z1 = (p.z0 + p.z1) / 2 + 6;
  b.hall('nc', DISTRICT, x0, x1, z0, z1, 9, Mat.Dark, ['s', 'n'], false);
  b.aabb('nb', 'block', Mat.Wood, 0, x0 + 2, x0 + 3.2, 0, 1.1, z0 + 6, z1 - 6);
  b.closet(x1 - CLOSET_INSET, z0 + 5, 'w');
  b.closet(x1 - CLOSET_INSET, z1 - 5, 'w');
  neonSign(b, (x0 + x1) / 2, 4, z0, 's', pick(NEON_MATS, i, j, 1));
  // Hinter dem Club zwei Häuser zur Nordstraße.
  const xm = (p.x0 + p.x1) / 2;
  building(b, p.x0 + 1, xm - 2, z1 + 4, p.z1 - 1, 14, pick(FACADE_MATS, i, j, 2));
  building(b, xm + 2, p.x1 - 1, z1 + 4, p.z1 - 1, 18, pick(FACADE_MATS, i, j, 3));
}

/** Dichter Block: 3 × 2 Häuser mit Leuchtschildern an den Straßenseiten. */
function strip(b: MapBuilder, i: number, j: number, p: PadRect): void {
  const kioskHere = inList(NEON_KIOSK_CELLS, i, j);
  const atmHere = inList(NEON_ATM_CELLS, i, j);
  const lots = denseBlock(
    b,
    i,
    j,
    p,
    FACADE_MATS,
    8,
    22,
    (column, row) => kioskHere && column === 0 && row === 0,
  );
  for (const lot of lots) {
    if (kioskHere && lot.column === 0 && lot.row === 0) continue;
    const side: Side4 = lot.row === 0 ? 's' : 'n';
    const z = side === 's' ? lot.z0 : lot.z1;
    neonSign(
      b,
      (lot.x0 + lot.x1) / 2,
      4 + (cellHash(i, j, lot.column) % 4),
      z,
      side,
      pick(NEON_MATS, i, j, 10 + lot.column + 3 * lot.row),
    );
  }
  // Pflanzkübel vor jedem Haus und Poller in den Gassen: Deckung auf der Meile.
  for (const lot of lots) {
    if (kioskHere && lot.column === 0 && lot.row === 0) continue;
    const z = lot.row === 0 ? p.z0 + 0.1 : p.z1 - 0.9;
    for (const x of [lot.x0 + 2, lot.x1 - 3])
      b.aabb('np', 'block', Mat.Hedge, 0, x, x + 1, 0, 0.8, z, z + 0.8);
    if (lot.column < 2) {
      const alley = lot.x1 + 2;
      const zb = lot.row === 0 ? lot.z0 + 1 : lot.z1 - 1.3;
      b.aabb('nq', 'block', Mat.Steel, 0, alley - 0.15, alley + 0.15, 0, 1, zb, zb + 0.3);
    }
  }
  const first = lots[0];
  if (kioskHere && first) {
    // Kiosk auf dem freien Grundstück in der Südwest-Ecke, Theke zur Südstraße.
    kiosk(b, DISTRICT, (first.x0 + first.x1) / 2, p.z0 + 1, 's');
    tree(b, first.x0 + 3, first.z1 - 4, 5);
  }
  if (atmHere && first) {
    // Automat an der Westwand des Hauses in der Südwest-Ecke.
    atm(b, DISTRICT, first.x0, (first.z0 + first.z1) / 2, 'w');
  }
}

/** Casino Golden Tide: große Hülle (Heist-Ort, Innenraum in M6), Vorplatz mit Brunnen. */
function goldenTide(b: MapBuilder): void {
  const p = padOf(SUPERBLOCKS.goldenTide);
  const x0 = p.x0 + 16;
  const x1 = p.x1 - 16;
  const z0 = p.z0 + 22;
  const z1 = p.z1 - 4;
  const height = 24;
  b.aabb('gt', 'block', Mat.Gold, 2, x0, x1, 0, height, z0, z1);
  b.aabb(
    'gr',
    'deco',
    Mat.NeonPink,
    1,
    x0 - 0.2,
    x1 + 0.2,
    height - 2,
    height - 1,
    z0 - 0.2,
    z1 + 0.2,
  );
  b.marks.landmarks.push({
    nameKey: 'place.goldenTide',
    center: [Math.fround((x0 + x1) / 2), Math.fround(height / 2), Math.fround((z0 + z1) / 2)],
    halfExtents: [Math.fround((x1 - x0) / 2), Math.fround(height / 2), Math.fround((z1 - z0) / 2)],
  });
  // Vordach über dem Eingang, Brunnen auf dem Platz.
  const xm = (x0 + x1) / 2;
  b.aabb('gv', 'platform', Mat.Gold, 1, xm - 12, xm + 12, 5, 5.4, z0 - 8, z0);
  b.aabb('gb', 'block', Mat.White, 0, xm - 4, xm + 4, 0, 0.8, p.z0 + 6, p.z0 + 12);
  b.aabb('gw', 'deco', Mat.Water, 0, xm - 3.6, xm + 3.6, 0.8, 0.85, p.z0 + 6.4, p.z0 + 11.6);
  for (const x of [p.x0 + 6, p.x1 - 6]) tree(b, x, p.z0 + 10, 7);
  // Crew-Garage am Westrand des Platzes, Tor nach Süden.
  garage(b, DISTRICT, 1, p.x0 + 6, p.z0 + 22, 's');
}

/** Baut die Neonmeile außer Straßen und Bodenplatten. */
export function buildNeon(b: MapBuilder): void {
  for (const { i, j } of plainCells(DISTRICT)) {
    const p = cellPad(i, j);
    if (inList(NEON_CLUB_CELLS, i, j)) club(b, i, j, p);
    else strip(b, i, j, p);
    // Nachts leuchtet die ganze Meile.
    b.light(p.x0 - 8, p.x1 + 8, p.z0 - 8, p.z1 + 8, -1, 14);
  }
  goldenTide(b);
  const g = padOf(SUPERBLOCKS.goldenTide);
  b.light(g.x0 - 8, g.x1 + 8, g.z0 - 8, g.z1 + 8, -1, 14);
}
