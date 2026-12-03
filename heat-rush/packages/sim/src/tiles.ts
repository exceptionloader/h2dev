/*
 * Kollisions-Kacheln großer Karten (docs/design/M5.md 3.1, 8.4). Eine Kachel ist 128 × 128 m.
 * Server und Client laden dieselben Kacheln (packages/content, tile.ts). Der Client hält 5 × 5
 * Kacheln um die Figur (keep = 2) und lädt einen Ring mehr im Voraus (prefetch = 3).
 */

export const TILE = Object.freeze({
  /** Kantenlänge in Metern. */
  size: 128,
  /** Ring, der geladen bleiben muss: 2 → 5 × 5 Kacheln. */
  keep: 2,
  /** Ring, der im Voraus geladen wird: 3 → 7 × 7 Kacheln. */
  prefetch: 3,
});

/** Raster der Kacheln (LevelDef.tiled): 16 × 16 Kacheln ab (-1024, -1024). */
export const TILE_GRID = Object.freeze({
  originX: -1024,
  originZ: -1024,
  tilesX: 16,
  tilesZ: 16,
});

export interface TileCoord {
  tx: number;
  tz: number;
}

/**
 * Kachel, in der ein Punkt liegt. Außerhalb des Rasters liefert die Funktion trotzdem eine
 * Kachel (dann ohne Inhalt): isTileInGrid prüft das.
 */
export function tileOf(x: number, z: number): TileCoord {
  return {
    tx: Math.floor((x - TILE_GRID.originX) / TILE.size),
    tz: Math.floor((z - TILE_GRID.originZ) / TILE.size),
  };
}

export function isTileInGrid(tx: number, tz: number): boolean {
  return (
    Number.isInteger(tx) &&
    Number.isInteger(tz) &&
    tx >= 0 &&
    tz >= 0 &&
    tx < TILE_GRID.tilesX &&
    tz < TILE_GRID.tilesZ
  );
}

/** Eindeutige Zahl einer Kachel im Raster (für Maps und Mengen). */
export function tileKey(tx: number, tz: number): number {
  return tz * TILE_GRID.tilesX + tx;
}

/** Ecke mit den kleinsten Koordinaten und Kantenlänge einer Kachel. */
export function tileOrigin(tx: number, tz: number): { x: number; z: number } {
  return { x: TILE_GRID.originX + tx * TILE.size, z: TILE_GRID.originZ + tz * TILE.size };
}

/**
 * Alle Kacheln im Raster, die das Quadrat [x - margin, x + margin] × [z - margin, z + margin]
 * berühren, zeilenweise sortiert.
 */
export function tilesAround(x: number, z: number, margin: number): TileCoord[] {
  const low = tileOf(x - margin, z - margin);
  const high = tileOf(x + margin, z + margin);
  const out: TileCoord[] = [];
  for (let tz = Math.max(0, low.tz); tz <= Math.min(TILE_GRID.tilesZ - 1, high.tz); tz++) {
    for (let tx = Math.max(0, low.tx); tx <= Math.min(TILE_GRID.tilesX - 1, high.tx); tx++) {
      out.push({ tx, tz });
    }
  }
  return out;
}

/** Kacheln eines Rings um die Kachel eines Punkts: ring 2 → 5 × 5 (TILE.keep), 3 → 7 × 7. */
export function tileRing(x: number, z: number, ring: number): TileCoord[] {
  const center = tileOf(x, z);
  const out: TileCoord[] = [];
  for (let tz = center.tz - ring; tz <= center.tz + ring; tz++) {
    for (let tx = center.tx - ring; tx <= center.tx + ring; tx++) {
      if (isTileInGrid(tx, tz)) out.push({ tx, tz });
    }
  }
  return out;
}
