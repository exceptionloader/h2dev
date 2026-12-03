import { CLOSET_INSET, type MapBuilder } from './builder';
import { atm, building, garage, gasStation, heightOf, kiosk, pick, tree } from './blocks';
import { cellPad, plainCells, SPECIAL_CELLS, type PadRect } from './layout';
import { Mat } from './materials';

/**
 * Südstadt (Kapitel 5): Wohnblöcke mit Vorgärten und Gassen, Kioske, Tankstellen und
 * Geldautomaten für Einsteiger, der Crew-Spawn Süd und der Ausgang des Abwasserkanals an der
 * Küste.
 */

const DISTRICT = 6;
const HOUSE_MATS = [Mat.Plaster, Mat.Brick, Mat.Terracotta, Mat.Villa] as const;

/** Blöcke mit Kiosk (Platz in der Südwest-Ecke) und mit Geldautomat (an der Westwand). */
export const SOUTH_KIOSK_CELLS: readonly { i: number; j: number }[] = Object.freeze([
  { i: 9, j: 2 },
  { i: 11, j: 6 },
  { i: 8, j: 4 },
  { i: 14, j: 4 },
]);
export const SOUTH_ATM_CELLS: readonly { i: number; j: number }[] = Object.freeze([
  { i: 12, j: 6 },
  { i: 9, j: 0 },
  { i: 15, j: 5 },
  { i: 7, j: 1 },
]);

/**
 * Abwasserkanal-Ausgang: ummauerter Hof an der Küstenstraße mit Pollern zur Straße hin. Die
 * Lücken zwischen den Pollern (1,2 m) lassen Figuren durch und kein Fahrzeug (das schmalste ist
 * 1,7 m breit): Der Punkt ist nur zu Fuß erreichbar, auch geometrisch.
 */
export const SEWER_YARD: PadRect = Object.freeze({ x0: 416, x1: 431.6, z0: -856, z1: -844 });
export const SEWER_BOLLARD_GAP = 1.2;

function inList(list: readonly { i: number; j: number }[], i: number, j: number): boolean {
  return list.some((c) => c.i === i && c.j === j);
}

/**
 * Wohnblock: vier Ecken mit je zwei Häusern, Gassen von 6 m im Kreuz, 2 m Vorgarten. Die Ecke
 * plaza bleibt frei (Kiosk, Bäume).
 */
function houses(b: MapBuilder, i: number, j: number, p: PadRect, plaza: number): void {
  const xm = (p.x0 + p.x1) / 2;
  const zm = (p.z0 + p.z1) / 2;
  const quads = [
    [p.x0 + 2, xm - 3, p.z0 + 2, zm - 3],
    [xm + 3, p.x1 - 2, p.z0 + 2, zm - 3],
    [p.x0 + 2, xm - 3, zm + 3, p.z1 - 2],
    [xm + 3, p.x1 - 2, zm + 3, p.z1 - 2],
  ] as const;
  quads.forEach(([x0, x1, z0, z1], q) => {
    if (q === plaza) {
      tree(b, (x0 + x1) / 2 + 6, (z0 + z1) / 2 + 6);
      return;
    }
    const split = (x0 + x1) / 2;
    building(
      b,
      x0,
      split - 0.5,
      z0,
      z1,
      heightOf(i, j, 10 + q, 6, 12),
      pick(HOUSE_MATS, i, j, 20 + q),
    );
    building(
      b,
      split + 0.5,
      x1,
      z0,
      z1,
      heightOf(i, j, 30 + q, 6, 12),
      pick(HOUSE_MATS, i, j, 40 + q),
    );
  });
  // Bäume in den Gassen (nur Darstellung).
  tree(b, xm, p.z0 + 1, 5);
  tree(b, xm, p.z1 - 1, 5);
}

function crewSpawn(b: MapBuilder): void {
  const { i, j } = SPECIAL_CELLS.crewSouth;
  const p = cellPad(i, j);
  const cx = (p.x0 + p.x1) / 2;
  const cz = (p.z0 + p.z1) / 2;
  // Unterschlupf im Norden, Garagen an der Ostseite, der Spawn im Hof davor.
  building(b, p.x0 + 4, p.x1 - 4, p.z1 - 16, p.z1 - 2, 8, Mat.Brick);
  garage(b, DISTRICT, 1, p.x1 - 12, p.z0 + 22, 'w');
  garage(b, DISTRICT, 1, p.x1 - 12, p.z0 + 38, 'w');
  b.spawnGroup('crew', cx - 10, cz - 4);
  b.light(p.x0, p.x1, p.z0, p.z1);
}

function station(b: MapBuilder): void {
  const { i, j } = SPECIAL_CELLS.stationSouth;
  const p = cellPad(i, j);
  const cx = (p.x0 + p.x1) / 2;
  // Wache im Norden des Blocks, Spawn davor, Polizei-Garage an der Westseite.
  b.hall('ws', DISTRICT, p.x0 + 6, p.x1 - 6, p.z1 - 26, p.z1 - 4, 7, Mat.Police, ['s', 'n']);
  b.closet(p.x0 + 6 + CLOSET_INSET, p.z1 - 12, 'e');
  b.closet(p.x1 - 6 - CLOSET_INSET, p.z1 - 12, 'w');
  b.spawnGroup('police', cx, p.z0 + 26);
  garage(b, DISTRICT, 2, p.x0 + 10, p.z0 + 12, 'e');
  b.marks.stations.push({
    nameKey: 'place.stationSouth',
    center: [Math.fround(cx), 0, Math.fround((p.z0 + p.z1) / 2)],
  });
  b.light(p.x0, p.x1, p.z0, p.z1);
}

function sewer(b: MapBuilder): void {
  const { i, j } = SPECIAL_CELLS.sewer;
  const p = cellPad(i, j);
  const y = SEWER_YARD;
  // Pumpwerk dahinter, der Hof ist nur von der Küstenstraße her offen.
  building(b, p.x0 + 4, p.x1 - 4, y.z1 + 8, y.z1 + 32, 7, Mat.Concrete);
  b.aabb('sw', 'wall', Mat.Concrete, 1, y.x0 - 0.4, y.x0, 0, 2.5, y.z0, y.z1 + 0.4);
  b.aabb('sw', 'wall', Mat.Concrete, 1, y.x1, y.x1 + 0.4, 0, 2.5, y.z0, y.z1 + 0.4);
  b.aabb('sw', 'wall', Mat.Concrete, 1, y.x0, y.x1, 0, 2.5, y.z1, y.z1 + 0.4);
  // Poller 0,4 m dick mit Lücken von 1,2 m über die ganze Breite der Südseite.
  const step = 0.4 + SEWER_BOLLARD_GAP;
  for (let x = y.x0 + SEWER_BOLLARD_GAP; x + 0.4 <= y.x1 - SEWER_BOLLARD_GAP + 1e-9; x += step) {
    b.aabb('sb', 'block', Mat.ContainerYellow, 0, x, x + 0.4, 0, 1, y.z0, y.z0 + 0.4);
  }
  // Auslass: Rohr in der Rückwand (nur Darstellung) und eine Kiste als Versteck.
  const xm = (y.x0 + y.x1) / 2;
  b.aabb('so', 'deco', Mat.Dark, 0, xm - 1.5, xm + 1.5, 0, 2, y.z1 - 0.05, y.z1);
  b.crate(y.x1 - 1.4, y.z1 - 2, 'w');
}

/** Baut die Südstadt außer Straßen und Bodenplatten. */
export function buildSouth(b: MapBuilder): void {
  for (const { i, j } of plainCells(DISTRICT)) {
    const p = cellPad(i, j);
    const hasKiosk = inList(SOUTH_KIOSK_CELLS, i, j);
    houses(b, i, j, p, hasKiosk ? 0 : -1);
    if (hasKiosk) {
      // Kiosk in der freien Südwest-Ecke, Theke zur Weststraße.
      const zq = (p.z0 + 2 + (p.z0 + p.z1) / 2 - 3) / 2;
      kiosk(b, DISTRICT, p.x0 + 1, zq, 'w');
      b.light(p.x0 - 4, (p.x0 + p.x1) / 2, p.z0 - 4, (p.z0 + p.z1) / 2);
    }
    if (inList(SOUTH_ATM_CELLS, i, j)) {
      // Automat an der Westwand des Hauses in der Nordwest-Ecke.
      const zq = ((p.z0 + p.z1) / 2 + 3 + p.z1 - 2) / 2;
      atm(b, DISTRICT, p.x0 + 2, zq, 'w');
    }
  }
  const a = SPECIAL_CELLS.gasSouthA;
  gasStation(b, DISTRICT, cellPad(a.i, a.j), 's');
  const c = SPECIAL_CELLS.gasSouthB;
  gasStation(b, DISTRICT, cellPad(c.i, c.j), 'n');
  crewSpawn(b);
  station(b);
  sewer(b);
}
