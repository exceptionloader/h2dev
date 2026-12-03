import type { TileSource } from '@heatrush/client-core';
import { encodeTile, type BoxDef, type LevelDef, type TileRef } from '@heatrush/content';
import { SimWorld, TILE, tileKey, tileOf } from '@heatrush/sim';
import { afterEach, describe, expect, it } from 'vitest';
import {
  CityTiles,
  HttpTileSource,
  TILE_NOTICE_MS,
  assetPath,
  isTileFileName,
  type FetchLike,
} from '../src/world/tiles';

/** Ein Boden pro Kachel, damit jede Kachel echte Bytes hat. */
function groundOf(tx: number, tz: number): BoxDef[] {
  const x = -1024 + tx * 128 + 64;
  const z = -1024 + tz * 128 + 64;
  return [{ id: `g${tx}_${tz}`, kind: 'ground', center: [x, -0.5, z], halfExtents: [64, 0.5, 64] }];
}

const BYTES = new Map<string, Uint8Array>();
const TILES: TileRef[] = [];
for (let tz = 0; tz < 16; tz++) {
  for (let tx = 0; tx < 16; tx++) {
    const bytes = encodeTile(groundOf(tx, tz));
    const file = `${tx}_${tz}.0a1b2c3d.bin`;
    BYTES.set(file, bytes);
    TILES.push({ tx, tz, file, bytes: bytes.length });
  }
}

const LEVEL: LevelDef = {
  id: 4,
  name: 'Kachel-Test',
  killY: -20,
  spawns: [
    { position: [0, 0, 0], yaw: 0, side: 'crew' },
    { position: [10, 0, 0], yaw: 0, side: 'police' },
  ],
  boxes: [],
  tiled: {
    tilesX: 16,
    tilesZ: 16,
    originX: -1024,
    originZ: -1024,
    manifestHash: '0a1b2c3d'.repeat(8),
    tiles: TILES,
  },
};

/** Antwortet wie der eigene Ursprung, merkt sich jede angefragte URL. */
function fakeOrigin(overrides: Record<string, Uint8Array | number> = {}) {
  const requested: string[] = [];
  const fetcher: FetchLike = (url) => {
    requested.push(url);
    const file = url.split('/').pop() ?? '';
    const override = overrides[file];
    if (typeof override === 'number') {
      return Promise.resolve({
        ok: false,
        status: override,
        arrayBuffer: () => Promise.resolve(new ArrayBuffer(0)),
      });
    }
    const bytes = override ?? BYTES.get(file);
    if (!bytes) {
      return Promise.resolve({
        ok: false,
        status: 404,
        arrayBuffer: () => Promise.resolve(new ArrayBuffer(0)),
      });
    }
    const copy = bytes.slice();
    return Promise.resolve({
      ok: true,
      status: 200,
      arrayBuffer: () => Promise.resolve(copy.buffer),
    });
  };
  return { requested, fetcher };
}

async function settle(): Promise<void> {
  for (let i = 0; i < 5; i++) await new Promise((resolve) => setTimeout(resolve, 0));
}

const worlds: SimWorld[] = [];
async function tiledWorld(): Promise<SimWorld> {
  const world = await SimWorld.createTiled(LEVEL);
  worlds.push(world);
  return world;
}

afterEach(() => {
  for (const world of worlds.splice(0)) world.dispose();
});

function ringKeys(x: number, z: number, ring: number): number[] {
  const center = tileOf(x, z);
  const keys: number[] = [];
  for (let tz = center.tz - ring; tz <= center.tz + ring; tz++) {
    for (let tx = center.tx - ring; tx <= center.tx + ring; tx++) {
      if (tx >= 0 && tz >= 0 && tx < 16 && tz < 16) keys.push(tileKey(tx, tz));
    }
  }
  return keys.sort((a, b) => a - b);
}

describe('Kachel-Ring', () => {
  it('holt 7 × 7 Kacheln im Voraus und ist mit 5 × 5 spielbereit', async () => {
    const world = await tiledWorld();
    const origin = fakeOrigin();
    const tiles = new CityTiles(world, LEVEL, new HttpTileSource(LEVEL.id, origin.fetcher));
    tiles.update(0, 0, 0);
    expect(tiles.ready(0, 0)).toBe(false);
    expect(origin.requested).toHaveLength((2 * TILE.prefetch + 1) ** 2);
    await settle();
    expect(tiles.ready(0, 0)).toBe(true);
    expect(tiles.loaded).toBe(49);
    // Jede Kachel nur einmal angefragt, auch wenn der Frame danach noch einmal fragt.
    tiles.update(0, 0, 16);
    await settle();
    expect(origin.requested).toHaveLength(49);
    // Die Kollision stimmt: Unter der Figur liegt Boden.
    expect(world.raycast(3, 5, 3, 0, -1, 0, 10)).not.toBeNull();
  });

  it('entlädt Kacheln hinter der Figur und lädt die vor ihr', async () => {
    const world = await tiledWorld();
    const origin = fakeOrigin();
    const tiles = new CityTiles(world, LEVEL, new HttpTileSource(LEVEL.id, origin.fetcher));
    tiles.update(0, 0, 0);
    await settle();
    // Vier Kacheln nach Osten: Der alte Rand im Westen fällt heraus.
    const x = 4 * TILE.size;
    tiles.update(x, 0, 100);
    await settle();
    tiles.update(x, 0, 200);
    expect(tiles.ready(x, 0)).toBe(true);
    const loaded: number[] = [];
    for (let tz = 0; tz < 16; tz++) {
      for (let tx = 0; tx < 16; tx++) if (world.hasTile(tx, tz)) loaded.push(tileKey(tx, tz));
    }
    expect(loaded).toEqual(ringKeys(x, 0, TILE.prefetch));
    expect(world.hasTile(tileOf(0, 0).tx - 3, tileOf(0, 0).tz)).toBe(false);
  });

  it('bleibt am Rand des Rasters im Raster', async () => {
    const world = await tiledWorld();
    const origin = fakeOrigin();
    const tiles = new CityTiles(world, LEVEL, new HttpTileSource(LEVEL.id, origin.fetcher));
    tiles.update(-1020, -1020, 0);
    await settle();
    expect(origin.requested).toHaveLength(16);
    expect(tiles.ready(-1020, -1020)).toBe(true);
  });
});

describe('Herkunft der Kacheln', () => {
  it('fragt nur relative URLs vom eigenen Ursprung an', async () => {
    const world = await tiledWorld();
    const origin = fakeOrigin();
    const tiles = new CityTiles(world, LEVEL, new HttpTileSource(LEVEL.id, origin.fetcher));
    tiles.update(200, -300, 0);
    await settle();
    expect(origin.requested.length).toBeGreaterThan(0);
    for (const url of origin.requested) {
      expect(url).toMatch(/^tiles\/4\/\d+_\d+\.[0-9a-f]{8}\.bin$/);
    }
  });

  it('lehnt Dateinamen ab, die aus dem Ordner oder zu einem anderen Ursprung führen', async () => {
    for (const name of [
      '../index.html',
      '..',
      '.hidden.bin',
      'a/b.bin',
      'a\\b.bin',
      'https://cdn.example.com/x.bin',
      '//cdn.example.com/x.bin',
      '%2e%2e.bin',
      'x.bin?y=1',
      '',
      'x.js',
    ]) {
      expect(isTileFileName(name), name).toBe(false);
      expect(() => assetPath('tiles', 4, name)).toThrow();
    }
    expect(isTileFileName('3_7.1a2b3c4d.bin')).toBe(true);
    expect(assetPath('chunks', 4, 'neon.0.1a2b3c4d.bin')).toBe('chunks/4/neon.0.1a2b3c4d.bin');

    const origin = fakeOrigin();
    const source = new HttpTileSource(4, origin.fetcher);
    await expect(
      source.fetch({ tx: 0, tz: 0, file: 'https://cdn.example.com/x.bin', bytes: 10 }),
    ).rejects.toThrow();
    expect(origin.requested).toEqual([]);
  });

  it('verwirft abgeschnittene, kaputte und fehlende Kacheln und versucht es erneut', async () => {
    const world = await tiledWorld();
    const center = tileOf(0, 0);
    const name = (tx: number, tz: number) => `${tx}_${tz}.0a1b2c3d.bin`;
    const good = BYTES.get(name(center.tx, center.tz))!;
    const broken = good.slice();
    broken[0] = 0x58; // Kennung kaputt, Größe stimmt
    const origin = fakeOrigin({
      [name(center.tx, center.tz)]: good.slice(0, good.length - 1),
      [name(center.tx + 1, center.tz)]: broken,
      [name(center.tx - 1, center.tz)]: 503,
    });
    const tiles = new CityTiles(world, LEVEL, new HttpTileSource(LEVEL.id, origin.fetcher));
    tiles.update(0, 0, 0);
    await settle();
    expect(tiles.misses).toBe(3);
    expect(world.hasTile(center.tx, center.tz)).toBe(false);
    expect(world.hasTile(center.tx + 1, center.tz)).toBe(false);
    expect(world.hasTile(center.tx - 1, center.tz)).toBe(false);
    expect(tiles.ready(0, 0)).toBe(false);
    // Der nächste Frame zeigt den Hinweis und fragt die fehlenden Kacheln erneut an.
    const before = origin.requested.length;
    tiles.update(0, 0, 10);
    expect(tiles.notice).toBe('failed');
    expect(origin.requested.length - before).toBe(3);
  });

  it('zeigt „Karte wird geladen“ erst, wenn die Kachel unter der Figur länger fehlt', async () => {
    const world = await tiledWorld();
    let release: (() => void) | null = null;
    const slow: TileSource = {
      fetch: (tile) =>
        new Promise((resolve) => {
          const done = () => resolve(BYTES.get(tile.file)!);
          if (release === null) release = done;
          else {
            const previous = release;
            release = () => {
              previous();
              done();
            };
          }
        }),
    };
    const tiles = new CityTiles(world, LEVEL, slow);
    tiles.update(0, 0, 0);
    expect(tiles.notice).toBe('none');
    tiles.update(0, 0, TILE_NOTICE_MS - 1);
    expect(tiles.notice).toBe('none');
    tiles.update(0, 0, TILE_NOTICE_MS);
    expect(tiles.notice).toBe('loading');
    (release as (() => void) | null)?.();
    await settle();
    tiles.update(0, 0, TILE_NOTICE_MS + 16);
    expect(tiles.notice).toBe('none');
  });
});
