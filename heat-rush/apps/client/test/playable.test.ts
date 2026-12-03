import type { TileSource } from '@heatrush/client-core';
import type { LevelDef, TileRef } from '@heatrush/content';
import { SimWorld, tileOf } from '@heatrush/sim';
import { describe, expect, it } from 'vitest';
import {
  PLAYABLE_MARK,
  PLAYABLE_TILE_RING,
  PlayableMark,
  isPlayable,
  type PlayableConditions,
} from '../src/playable';
import { CityTiles } from '../src/world/tiles';

const TILES: TileRef[] = [];
for (let tz = 0; tz < 16; tz++) {
  for (let tx = 0; tx < 16; tx++) TILES.push({ tx, tz, file: `${tx}_${tz}.0a1b2c3d.bin`, bytes: 1 });
}
const LEVEL: LevelDef = {
  id: 4,
  name: 'Spielbar-Test',
  killY: -20,
  spawns: [
    { position: [10, 0, 10], yaw: 0, side: 'crew' },
    { position: [20, 0, 10], yaw: 0, side: 'police' },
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
/** Liefert nie: Die Kacheln legt der Test selbst in die Welt. */
const NEVER: TileSource = { fetch: () => new Promise<Uint8Array>(() => undefined) };

const ALL: PlayableConditions = { snapshot: true, tiles: true, district: true, input: true };

describe('Signal "spielbar" (Ladezeit, perf:load)', () => {
  it('gilt erst, wenn alle vier Bedingungen gleichzeitig erfüllt sind', () => {
    expect(isPlayable(ALL)).toBe(true);
    for (const key of Object.keys(ALL) as (keyof PlayableConditions)[]) {
      expect(isPlayable({ ...ALL, [key]: false }), key).toBe(false);
    }
  });

  it('setzt die Marke genau einmal, im ersten Bild mit allen Bedingungen', () => {
    const marks: string[] = [];
    const signal = new PlayableMark((name) => marks.push(name));
    expect(signal.update({ ...ALL, snapshot: false })).toBe(false);
    expect(signal.update({ ...ALL, tiles: false })).toBe(false);
    expect(signal.update({ ...ALL, district: false })).toBe(false);
    expect(signal.update({ ...ALL, input: false })).toBe(false);
    expect(marks).toEqual([]);
    expect(signal.update(ALL)).toBe(true);
    expect(signal.done).toBe(true);
    // Neu verbinden, Menü zwischen den Runden: keine zweite Ladezeit.
    expect(signal.update({ ...ALL, input: false })).toBe(false);
    expect(signal.update(ALL)).toBe(false);
    expect(marks).toEqual([PLAYABLE_MARK]);
  });

  it('nutzt ohne eigene Funktion die Performance-Zeitleiste', () => {
    performance.clearMarks(PLAYABLE_MARK);
    new PlayableMark().update(ALL);
    expect(performance.getEntriesByName(PLAYABLE_MARK)).toHaveLength(1);
    performance.clearMarks(PLAYABLE_MARK);
  });

  it('braucht 3 × 3 Kollisions-Kacheln um die Figur, nicht die 5 × 5 des Laders', async () => {
    expect(PLAYABLE_TILE_RING).toBe(1);
    const world = await SimWorld.createTiled(LEVEL);
    const tiles = new CityTiles(world, LEVEL, NEVER);
    const at = { x: 10, z: 10 };
    expect(tiles.readyAround(at.x, at.z, PLAYABLE_TILE_RING)).toBe(false);
    const home = tileOf(at.x, at.z);
    for (let dz = -1; dz <= 1; dz++) {
      for (let dx = -1; dx <= 1; dx++) world.loadTile(home.tx + dx, home.tz + dz, []);
    }
    expect(tiles.readyAround(at.x, at.z, PLAYABLE_TILE_RING)).toBe(true);
    // Der Lader hält 5 × 5: Für ihn fehlt noch der äußere Ring.
    expect(tiles.ready(at.x, at.z)).toBe(false);
  });
});
