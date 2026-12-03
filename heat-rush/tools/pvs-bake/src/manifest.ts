/**
 * Manifest eines Bakes (docs/design/M3.md 4.3): der Hash der Geometrie pro Kachel von 128 m und
 * die Rohergebnisse aller Zellen. Mit ihm rechnet der nächste Lauf nur die Zellen neu, deren
 * Fenster eine geänderte Kachel berührt.
 *
 * Das Manifest ist ein Zwischenspeicher neben der PVS-Datei. Es wird nie ausgeliefert, und ein
 * fehlendes oder unpassendes Manifest kostet nur Rechenzeit.
 */
import { createHash } from 'node:crypto';
import type { BakeParams } from './core';
import type { Geometry } from './geometry';
import type { BakeObject } from './objects';
import type { PvsGrid } from './server';

/** Kantenlänge einer Kachel in Metern. */
export const TILE_SIZE = 128;
const MANIFEST_MAGIC = 'HRPM';
/** Steigt mit jeder Änderung am Verfahren, die Rohergebnisse verändert. */
export const BAKE_VERSION = 1;
const HASH_BYTES = 32;

export interface Manifest {
  /** Hash über alles, was für jede Zelle gilt: Verfahren, Stellgrößen, Raster. */
  settings: Uint8Array;
  tilesX: number;
  tilesZ: number;
  /** Pro Kachel 32 Byte. */
  tiles: Uint8Array;
  /** Rohe Bitsets aller Zellen vor Erweiterung um den Nachbar-Ring, wie in der PVS-Datei geordnet. */
  rows: Uint8Array;
  /** Pro Zelle die roh sichtbaren Objekte. */
  objects: number[][];
}

function sha256(text: string): Uint8Array {
  return new Uint8Array(createHash('sha256').update(text, 'utf8').digest());
}

export function settingsHash(levelId: number, grid: PvsGrid, params: BakeParams): Uint8Array {
  return sha256(JSON.stringify({ version: BAKE_VERSION, levelId, grid, params, tile: TILE_SIZE }));
}

export function tileCounts(grid: PvsGrid): {
  tilesX: number;
  tilesZ: number;
  cellsPerTile: number;
} {
  const cellsPerTile = Math.max(1, Math.round(TILE_SIZE / grid.cellSize));
  return {
    tilesX: Math.ceil(grid.columns / cellsPerTile),
    tilesZ: Math.ceil(grid.rows / cellsPerTile),
    cellsPerTile,
  };
}

/**
 * Hash der Geometrie jeder Kachel: alle Quader, die in die Kachel ragen, und alle Objekte, deren
 * Mitte in ihr liegt. Ein Quader über mehrere Kacheln zählt in jeder.
 */
export function tileHashes(
  grid: PvsGrid,
  geometry: Geometry,
  objects: readonly BakeObject[],
): Uint8Array {
  const { tilesX, tilesZ, cellsPerTile } = tileCounts(grid);
  const size = cellsPerTile * grid.cellSize;
  const parts: string[][] = Array.from({ length: tilesX * tilesZ }, () => []);
  const tileRange = (min: number, max: number, origin: number, count: number): [number, number] => [
    Math.max(0, Math.floor((min - 1 - origin) / size)),
    Math.min(count - 1, Math.floor((max + 1 - origin) / size)),
  ];
  for (const box of geometry.boxes) {
    const [x0, x1] = tileRange(box.minX, box.maxX, grid.originX, tilesX);
    const [z0, z1] = tileRange(box.minZ, box.maxZ, grid.originZ, tilesZ);
    const text = JSON.stringify([
      box.cx,
      box.cy,
      box.cz,
      box.hx,
      box.hy,
      box.hz,
      box.axes ? Array.from(box.axes) : null,
    ]);
    for (let tz = z0; tz <= z1; tz++) {
      for (let tx = x0; tx <= x1; tx++) parts[tz * tilesX + tx]!.push(text);
    }
  }
  for (const object of objects) {
    const tx = Math.min(tilesX - 1, Math.floor(object.column / cellsPerTile));
    const tz = Math.min(tilesZ - 1, Math.floor(object.row / cellsPerTile));
    parts[tz * tilesX + tx]!.push(JSON.stringify([object.id, Array.from(object.points)]));
  }
  const hashes = new Uint8Array(tilesX * tilesZ * HASH_BYTES);
  parts.forEach((list, tile) => hashes.set(sha256(list.join('\n')), tile * HASH_BYTES));
  return hashes;
}

/** Kacheln, deren Hash sich gegenüber dem Manifest geändert hat. */
export function changedTiles(previous: Uint8Array, current: Uint8Array): number[] {
  const changed: number[] = [];
  for (let tile = 0; tile * HASH_BYTES < current.length; tile++) {
    for (let index = tile * HASH_BYTES; index < (tile + 1) * HASH_BYTES; index++) {
      if (previous[index] !== current[index]) {
        changed.push(tile);
        break;
      }
    }
  }
  return changed;
}

export function encodeManifest(manifest: Manifest): Uint8Array {
  let objectBytes = 0;
  for (const ids of manifest.objects) objectBytes += 2 + 2 * ids.length;
  const total =
    4 + 2 + HASH_BYTES + 4 + manifest.tiles.length + 8 + manifest.rows.length + objectBytes;
  const bytes = new Uint8Array(total);
  const view = new DataView(bytes.buffer);
  for (let index = 0; index < 4; index++) bytes[index] = MANIFEST_MAGIC.charCodeAt(index);
  view.setUint16(4, BAKE_VERSION, true);
  bytes.set(manifest.settings, 6);
  let offset = 6 + HASH_BYTES;
  view.setUint16(offset, manifest.tilesX, true);
  view.setUint16(offset + 2, manifest.tilesZ, true);
  offset += 4;
  bytes.set(manifest.tiles, offset);
  offset += manifest.tiles.length;
  view.setUint32(offset, manifest.objects.length, true);
  view.setUint32(offset + 4, manifest.rows.length, true);
  offset += 8;
  bytes.set(manifest.rows, offset);
  offset += manifest.rows.length;
  for (const ids of manifest.objects) {
    view.setUint16(offset, ids.length, true);
    offset += 2;
    for (const id of ids) {
      view.setUint16(offset, id, true);
      offset += 2;
    }
  }
  return bytes;
}

/**
 * Liest ein Manifest. Liefert null, wenn die Bytes kein Manifest dieser Fassung sind oder
 * beschädigt wirken: Dann wird einfach alles neu gerechnet.
 */
export function decodeManifest(bytes: Uint8Array): Manifest | null {
  const fixed = 6 + HASH_BYTES + 4;
  if (bytes.length < fixed) return null;
  for (let index = 0; index < 4; index++) {
    if (bytes[index] !== MANIFEST_MAGIC.charCodeAt(index)) return null;
  }
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (view.getUint16(4, true) !== BAKE_VERSION) return null;
  const settings = bytes.slice(6, 6 + HASH_BYTES);
  let offset = 6 + HASH_BYTES;
  const tilesX = view.getUint16(offset, true);
  const tilesZ = view.getUint16(offset + 2, true);
  offset += 4;
  const tileBytes = tilesX * tilesZ * HASH_BYTES;
  if (offset + tileBytes + 8 > bytes.length) return null;
  const tiles = bytes.slice(offset, offset + tileBytes);
  offset += tileBytes;
  const cellCount = view.getUint32(offset, true);
  const rowBytes = view.getUint32(offset + 4, true);
  offset += 8;
  if (offset + rowBytes > bytes.length) return null;
  const rows = bytes.slice(offset, offset + rowBytes);
  offset += rowBytes;
  const objects: number[][] = [];
  for (let cell = 0; cell < cellCount; cell++) {
    if (offset + 2 > bytes.length) return null;
    const count = view.getUint16(offset, true);
    offset += 2;
    if (offset + 2 * count > bytes.length) return null;
    const ids: number[] = [];
    for (let entry = 0; entry < count; entry++) ids.push(view.getUint16(offset + 2 * entry, true));
    offset += 2 * count;
    objects.push(ids);
  }
  if (offset !== bytes.length) return null;
  return { settings, tilesX, tilesZ, tiles, rows, objects };
}
