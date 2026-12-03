import type { BoxDef, TileRef } from '../level';
import { encodeTile } from '../tile';
import type { MapBox } from './builder';
import {
  DISTRICT_IDS,
  DISTRICT_INFO,
  TILE_ORIGIN,
  TILE_SIZE,
  TILES_PER_SIDE,
  districtAt,
} from './layout';
import { encodeRenderChunk, RENDER_LODS } from './render-chunk';

/**
 * Zerlegt die Quelle in Kollisions-Kacheln und Darstellungs-Kacheln und schreibt das Manifest
 * (docs/design/M5.md 3.2). Der Hash kommt von außen (node:crypto in tools/mapgen und in Tests):
 * Das Paket content läuft auch im Browser und bringt keine eigene Hash-Funktion mit.
 *
 * Regeln: Ein Quader gehört der Kachel, in der seine Mitte liegt, und ragt höchstens
 * TILE_MAX_OVERHANG Meter über sie hinaus. Kollisions-Kacheln enthalten nur Quader mit
 * Kollision (deco nicht), Darstellungs-Kacheln alle Quader eines Bezirks ab ihrer Stufe.
 */

export const TILE_MAX_OVERHANG = 64;
/** Name der Level-Kennung im Manifest und in den Pfaden (tiles/4/…, chunks/4/…). */
export const PORT_SOLANO_ID = 4;

export interface ChunkRef {
  district: number;
  chunk: string;
  lod: number;
  file: string;
  bytes: number;
}

export interface TiledOutput {
  tiles: { ref: TileRef; bytes: Uint8Array }[];
  chunks: { ref: ChunkRef; bytes: Uint8Array }[];
  /** Kanonisches Manifest (JSON ohne Leerraum, feste Reihenfolge). */
  manifest: Uint8Array;
  manifestHash: string;
}

export type Sha256Hex = (bytes: Uint8Array) => string;

/** Kachel einer Mitte (wie tileOf in packages/sim). */
export function tileIndexOf(x: number, z: number): { tx: number; tz: number } {
  return {
    tx: Math.floor((x - TILE_ORIGIN) / TILE_SIZE),
    tz: Math.floor((z - TILE_ORIGIN) / TILE_SIZE),
  };
}

/** Achsenparallele Hülle eines Quaders (mit Drehung). */
export function boxHull(box: BoxDef): {
  min: [number, number, number];
  max: [number, number, number];
} {
  const [cx, cy, cz] = box.center;
  const [hx, hy, hz] = box.halfExtents;
  let ex = hx;
  let ey = hy;
  let ez = hz;
  if (box.rotation) {
    const [x, y, z, w] = box.rotation;
    const m = [
      1 - 2 * (y * y + z * z),
      2 * (x * y - z * w),
      2 * (x * z + y * w),
      2 * (x * y + z * w),
      1 - 2 * (x * x + z * z),
      2 * (y * z - x * w),
      2 * (x * z - y * w),
      2 * (y * z + x * w),
      1 - 2 * (x * x + y * y),
    ];
    ex = Math.abs(m[0]!) * hx + Math.abs(m[1]!) * hy + Math.abs(m[2]!) * hz;
    ey = Math.abs(m[3]!) * hx + Math.abs(m[4]!) * hy + Math.abs(m[5]!) * hz;
    ez = Math.abs(m[6]!) * hx + Math.abs(m[7]!) * hy + Math.abs(m[8]!) * hz;
  }
  return { min: [cx - ex, cy - ey, cz - ez], max: [cx + ex, cy + ey, cz + ez] };
}

/** Wie weit ragt ein Quader über seine Kachel hinaus (0, wenn er ganz darin liegt)? */
export function tileOverhang(box: BoxDef): number {
  const { tx, tz } = tileIndexOf(box.center[0], box.center[2]);
  const x0 = TILE_ORIGIN + tx * TILE_SIZE;
  const z0 = TILE_ORIGIN + tz * TILE_SIZE;
  const hull = boxHull(box);
  return Math.max(
    0,
    x0 - hull.min[0],
    hull.max[0] - (x0 + TILE_SIZE),
    z0 - hull.min[2],
    hull.max[2] - (z0 + TILE_SIZE),
  );
}

/** Nur die Felder, die eine Kachel speichert (ohne Material und Stufe der Darstellung). */
export function collisionBox(box: MapBox): BoxDef {
  const out: BoxDef = {
    id: box.id,
    kind: box.kind,
    center: box.center,
    halfExtents: box.halfExtents,
  };
  if (box.rotation) out.rotation = box.rotation;
  return out;
}

/** Die Kollisions-Quader jeder Kachel, zeilenweise (tz, dann tx). */
export function collisionTiles(boxes: readonly MapBox[]): BoxDef[][] {
  const tiles: BoxDef[][] = [];
  for (let index = 0; index < TILES_PER_SIDE * TILES_PER_SIDE; index++) tiles.push([]);
  for (const box of boxes) {
    if (box.kind === 'deco') continue;
    const { tx, tz } = tileIndexOf(box.center[0], box.center[2]);
    if (tx < 0 || tz < 0 || tx >= TILES_PER_SIDE || tz >= TILES_PER_SIDE) {
      throw new Error(`Quader ${box.id} liegt außerhalb des Rasters`);
    }
    const overhang = tileOverhang(box);
    if (overhang > TILE_MAX_OVERHANG) {
      throw new Error(`Quader ${box.id} ragt ${overhang.toFixed(1)} m über seine Kachel hinaus`);
    }
    tiles[tz * TILES_PER_SIDE + tx]!.push(collisionBox(box));
  }
  return tiles;
}

function hash8(sha256: Sha256Hex, bytes: Uint8Array): string {
  return sha256(bytes).slice(0, 8);
}

/** Zerlegt die Quelle und rechnet das Manifest. Gleiche Quader ergeben dieselben Bytes. */
export function tileSource(boxes: readonly MapBox[], sha256: Sha256Hex): TiledOutput {
  const tiles: TiledOutput['tiles'] = [];
  collisionTiles(boxes).forEach((list, index) => {
    const tx = index % TILES_PER_SIDE;
    const tz = Math.floor(index / TILES_PER_SIDE);
    const bytes = encodeTile(list);
    tiles.push({
      ref: { tx, tz, file: `${tx}_${tz}.${hash8(sha256, bytes)}.bin`, bytes: bytes.length },
      bytes,
    });
  });
  const chunks: TiledOutput['chunks'] = [];
  for (const district of DISTRICT_IDS) {
    const own = boxes.filter((box) => districtAt(box.center[0], box.center[2]) === district);
    for (let lod = 0; lod < RENDER_LODS; lod++) {
      const bytes = encodeRenderChunk(
        lod,
        district,
        own.filter((box) => box.detail >= lod),
      );
      const chunk = DISTRICT_INFO[district].chunk;
      chunks.push({
        ref: {
          district,
          chunk,
          lod,
          file: `${chunk}.${lod}.${hash8(sha256, bytes)}.bin`,
          bytes: bytes.length,
        },
        bytes,
      });
    }
  }
  // Feste Reihenfolge der Felder: Das Manifest und damit sein Hash hängen daran.
  const json = JSON.stringify({
    format: 'HRM1',
    level: PORT_SOLANO_ID,
    tilesX: TILES_PER_SIDE,
    tilesZ: TILES_PER_SIDE,
    originX: TILE_ORIGIN,
    originZ: TILE_ORIGIN,
    tiles: tiles.map(({ ref }) => [ref.tx, ref.tz, ref.file, ref.bytes]),
    chunks: chunks.map(({ ref }) => [ref.district, ref.chunk, ref.lod, ref.file, ref.bytes]),
  });
  const manifest = new TextEncoder().encode(json);
  return { tiles, chunks, manifest, manifestHash: sha256(manifest) };
}
