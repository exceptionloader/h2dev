import type { BoxKind } from '../level';
import { sideNormal, type Fixture, type GarageMark, type MapBuilder, type Side4 } from './builder';
import { cellHash, type PadRect } from './layout';
import { Mat } from './materials';

/**
 * Bausteine, aus denen die Bezirke ihre Blöcke füllen: Bodenplatten, Gebäudehüllen, Kioske,
 * Geldautomaten, Tankstellen, Garagen, Bäume. Gebäude ohne Innenraum sind volle Quader: Darin
 * kann niemand stehen, und die Tabelle der Sichtbarkeit braucht dort keine Zellen.
 */

/** Bodenplatte eines Blocks (Oberkante 0, bis zum Grund). */
export function pad(
  b: MapBuilder,
  p: PadRect,
  kind: BoxKind = 'sidewalk',
  mat: number = Mat.Sidewalk,
): void {
  b.slab('pd', kind, mat, 1, p.x0, p.x1, p.z0, p.z1, 0, -3);
}

/** Gebäudehülle von Boden bis height. Ab 12 m Höhe gehört sie zur Silhouette des Bezirks. */
export function building(
  b: MapBuilder,
  x0: number,
  x1: number,
  z0: number,
  z1: number,
  height: number,
  mat: number,
  roofMat: number = Mat.Roof,
): void {
  b.aabb('bd', 'block', mat, height >= 12 ? 2 : 1, x0, x1, 0, height, z0, z1);
  // Dachaufbau nur als Darstellung: bricht die Kante, kostet keine Kollision.
  if (x1 - x0 > 4 && z1 - z0 > 4) {
    b.aabb('ru', 'deco', roofMat, 0, x0 + 1, x1 - 1, height, height + 0.6, z0 + 1, z1 - 1);
  }
}

/** Höhe aus dem festen Hash eines Blocks zwischen min und max (ganze Meter). */
export function heightOf(i: number, j: number, salt: number, min: number, max: number): number {
  return min + (cellHash(i, j, salt) % (max - min + 1));
}

/** Wählt aus einer Liste nach dem Hash eines Blocks. */
export function pick<T>(list: readonly T[], i: number, j: number, salt: number): T {
  return list[cellHash(i, j, salt) % list.length]!;
}

/**
 * Kiosk als Bude: Theke vorn (Seite side zeigt zur Straße), dahinter der geschlossene Verkaufsraum.
 * (x, z): Mitte der Thekenfront am Boden.
 */
export function kiosk(b: MapBuilder, district: number, x: number, z: number, side: Side4): Fixture {
  const n = sideNormal(side);
  const along = n.dx === 0;
  const counterX = x - n.dx * 0.4;
  const counterZ = z - n.dz * 0.4;
  b.box(
    'kc',
    'block',
    Mat.Wood,
    0,
    [counterX, 0.5, counterZ],
    along ? [1.5, 0.5, 0.4] : [0.4, 0.5, 1.5],
  );
  const backX = x - n.dx * 2.1;
  const backZ = z - n.dz * 2.1;
  b.box(
    'kb',
    'block',
    Mat.Terracotta,
    1,
    [backX, 1.4, backZ],
    along ? [1.8, 1.4, 1.3] : [1.3, 1.4, 1.8],
  );
  b.box(
    'ks',
    'deco',
    Mat.NeonGreen,
    0,
    [backX, 3.0, backZ],
    along ? [1.8, 0.2, 1.3] : [1.3, 0.2, 1.8],
  );
  const fixture: Fixture = {
    stand: [Math.fround(x + n.dx * 0.9), 0, Math.fround(z + n.dz * 0.9)],
    face: [Math.fround(counterX), Math.fround(1.05), Math.fround(counterZ)],
    yaw: n.yaw,
    district,
  };
  b.marks.kiosks.push(fixture);
  return fixture;
}

/**
 * Geldautomat an einer Außenwand. (x, z): Punkt auf der Wandfläche am Boden, side: Richtung,
 * in die die Wand nach außen zeigt.
 */
export function atm(b: MapBuilder, district: number, x: number, z: number, side: Side4): Fixture {
  const n = sideNormal(side);
  const cx = x + n.dx * 0.3;
  const cz = z + n.dz * 0.3;
  b.box('at', 'block', Mat.Steel, 0, [cx, 1, cz], n.dx === 0 ? [0.4, 1, 0.3] : [0.3, 1, 0.4]);
  const fixture: Fixture = {
    stand: [Math.fround(x + n.dx * 1.4), 0, Math.fround(z + n.dz * 1.4)],
    face: [Math.fround(x + n.dx * 0.65), Math.fround(1.3), Math.fround(z + n.dz * 0.65)],
    yaw: n.yaw,
    district,
  };
  b.marks.atms.push(fixture);
  return fixture;
}

/**
 * Tankstelle in einem Block: Dach auf vier Stützen über zwei Zapfsäulen, dahinter der Laden mit
 * Kasse am Fenster. side: Seite des Blocks zur Straße.
 */
export function gasStation(b: MapBuilder, district: number, p: PadRect, side: Side4): void {
  const cx = (p.x0 + p.x1) / 2;
  const cz = (p.z0 + p.z1) / 2;
  const n = sideNormal(side);
  // Zapfsäulen 12 m vor der Mitte zur Straße hin, quer zur Straße nebeneinander.
  const fx = cx + n.dx * 12;
  const fz = cz + n.dz * 12;
  const px = n.dz !== 0 ? 4 : 0;
  const pz = n.dx !== 0 ? 4 : 0;
  const pumps = [
    [fx - px, fz - pz],
    [fx + px, fz + pz],
  ] as const;
  for (const [x, z] of pumps) {
    b.box('gp', 'block', Mat.White, 0, [x, 0.7, z], n.dz !== 0 ? [0.4, 0.7, 0.6] : [0.6, 0.7, 0.4]);
  }
  // Dach über den Säulen, Stützen an den Ecken.
  const halfW = 9;
  const halfD = 6;
  const hx = n.dz !== 0 ? halfW : halfD;
  const hz = n.dz !== 0 ? halfD : halfW;
  b.box('gc', 'platform', Mat.White, 1, [fx, 5.2, fz], [hx, 0.25, hz]);
  for (const sx of [-1, 1]) {
    for (const sz of [-1, 1]) {
      b.box(
        'gs',
        'block',
        Mat.Steel,
        0,
        [fx + sx * (hx - 0.5), 2.475, fz + sz * (hz - 0.5)],
        [0.25, 2.475, 0.25],
      );
    }
  }
  b.light(fx - hx - 4, fx + hx + 4, fz - hz - 4, fz + hz + 4);
  // Laden hinter der Mitte, Kasse am Fenster zur Straße hin.
  const shopX = cx - n.dx * 10;
  const shopZ = cz - n.dz * 10;
  const sx = n.dz !== 0 ? 10 : 6;
  const sz = n.dx !== 0 ? 10 : 6;
  building(b, shopX - sx, shopX + sx, shopZ - sz, shopZ + sz, 5, Mat.Plaster);
  const front = n.dz !== 0 ? shopZ + n.dz * sz : shopX + n.dx * sx;
  const counterFace = kiosk(
    b,
    district,
    n.dz !== 0 ? shopX : front + n.dx * 0.8,
    n.dz !== 0 ? front + n.dz * 0.8 : shopZ,
    side,
  );
  // Die Kasse der Tankstelle ist kein Kiosk: aus der Liste der Kioske nehmen.
  b.marks.kiosks.pop();
  b.marks.gasStations.push({
    counter: counterFace,
    pumps: pumps.map(([x, z]) => [Math.fround(x), 0, Math.fround(z)] as const),
  });
}

/**
 * Garage als geschlossene Hülle mit Tor zur Seite side. (x, z): Mitte des Tors am Boden. Der
 * Stellplatz liegt davor, der Bedienpunkt an einer Säule neben dem Tor.
 */
export function garage(
  b: MapBuilder,
  district: number,
  type: 1 | 2,
  x: number,
  z: number,
  side: Side4,
): GarageMark {
  const n = sideNormal(side);
  const along = n.dz !== 0;
  const cx = x - n.dx * 4.5;
  const cz = z - n.dz * 4.5;
  b.box(
    'ga',
    'block',
    type === 2 ? Mat.Police : Mat.Concrete,
    1,
    [cx, 2, cz],
    along ? [3.5, 2, 4.5] : [4.5, 2, 3.5],
  );
  b.box(
    'gt',
    'deco',
    Mat.Dark,
    0,
    [x + n.dx * 0.02, 1.6, z + n.dz * 0.02],
    along ? [2.8, 1.6, 0.02] : [0.02, 1.6, 2.8],
  );
  // Säule mit dem Bedienfeld rechts neben dem Tor (von vorn gesehen).
  const sideX = along ? 4.2 * (n.dz > 0 ? 1 : -1) : 0;
  const sideZ = along ? 0 : 4.2 * (n.dx > 0 ? -1 : 1);
  const postX = x + sideX + n.dx * 0.3;
  const postZ = z + sideZ + n.dz * 0.3;
  b.box('gq', 'block', Mat.Steel, 0, [postX, 0.6, postZ], [0.25, 0.6, 0.25]);
  const mark: GarageMark = {
    type,
    terminal: [Math.fround(postX + n.dx * 0.3), 1, Math.fround(postZ + n.dz * 0.3)],
    bay: [Math.fround(x + n.dx * 4.5), 0, Math.fround(z + n.dz * 4.5)],
    bayYaw: n.yaw,
    district,
  };
  b.marks.garages.push(mark);
  return mark;
}

/** Baum als reine Darstellung (Stamm und Krone ohne Kollision). */
export function tree(b: MapBuilder, x: number, z: number, height = 6): void {
  b.box('tt', 'deco', Mat.Wood, 0, [x, height / 3, z], [0.25, height / 3, 0.25]);
  b.box('tc', 'deco', Mat.Hedge, 0, [x, height * 0.75, z], [1.6, height * 0.25, 1.6]);
}

/** Leuchtschild an einer Fassade (nur Darstellung). */
export function neonSign(
  b: MapBuilder,
  x: number,
  y: number,
  z: number,
  side: Side4,
  mat: number,
): void {
  const n = sideNormal(side);
  b.box(
    'ns',
    'deco',
    mat,
    0,
    [x + n.dx * 0.15, y, z + n.dz * 0.15],
    n.dz !== 0 ? [3, 0.6, 0.1] : [0.1, 0.6, 3],
  );
}

/**
 * Wohnblock der Südstadt: vier Ecken mit je zwei Häusern, Gassen von 6 m im Kreuz, 2 m Vorgarten.
 */
export function perimeterHouses(
  b: MapBuilder,
  i: number,
  j: number,
  p: PadRect,
  mats: readonly number[],
  minHeight: number,
  maxHeight: number,
): void {
  const xm = (p.x0 + p.x1) / 2;
  const zm = (p.z0 + p.z1) / 2;
  const quads = [
    [p.x0 + 2, xm - 3, p.z0 + 2, zm - 3],
    [xm + 3, p.x1 - 2, p.z0 + 2, zm - 3],
    [p.x0 + 2, xm - 3, zm + 3, p.z1 - 2],
    [xm + 3, p.x1 - 2, zm + 3, p.z1 - 2],
  ] as const;
  quads.forEach(([x0, x1, z0, z1], q) => {
    const split = (x0 + x1) / 2;
    building(
      b,
      x0,
      split,
      z0,
      z1,
      heightOf(i, j, 10 + q, minHeight, maxHeight),
      pick(mats, i, j, 20 + q),
    );
    building(
      b,
      split,
      x1,
      z0,
      z1,
      heightOf(i, j, 30 + q, minHeight, maxHeight),
      pick(mats, i, j, 40 + q),
    );
  });
}

/** Block mit dichter Bebauung: 3 × 2 Häuser, Gassen von 4 m. */
export function denseBlock(
  b: MapBuilder,
  i: number,
  j: number,
  p: PadRect,
  mats: readonly number[],
  minHeight: number,
  maxHeight: number,
  skip: (column: number, row: number) => boolean = () => false,
): { x0: number; x1: number; z0: number; z1: number; column: number; row: number }[] {
  const lots: { x0: number; x1: number; z0: number; z1: number; column: number; row: number }[] =
    [];
  const width = (p.x1 - p.x0 - 2 - 2 * 4) / 3;
  const depth = (p.z1 - p.z0 - 2 - 4) / 2;
  for (let row = 0; row < 2; row++) {
    for (let column = 0; column < 3; column++) {
      const x0 = p.x0 + 1 + column * (width + 4);
      const z0 = p.z0 + 1 + row * (depth + 4);
      const lot = { x0, x1: x0 + width, z0, z1: z0 + depth, column, row };
      lots.push(lot);
      if (skip(column, row)) continue;
      const salt = column + 3 * row;
      building(
        b,
        x0,
        x0 + width,
        z0,
        z0 + depth,
        heightOf(i, j, salt, minHeight, maxHeight),
        pick(mats, i, j, 50 + salt),
      );
    }
  }
  return lots;
}
