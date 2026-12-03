import {
  NPC_OUTFITS,
  VEHICLE_PAINTS,
  decodeTile,
  encodeTile,
  type BoxDef,
  type LevelDef,
} from '@heatrush/content';
import { POLICE_OUTFIT_MIN, VEHICLE_PAINT_COUNT } from '@heatrush/protocol';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  CHASE,
  SimWorld,
  Surface,
  TILE,
  TILE_GRID,
  chaseCameraPosition,
  isTileInGrid,
  tileKey,
  tileOf,
  tileOrigin,
  tileRing,
  tilesAround,
} from '../src/index';
import { rng, wallLevel, yawDeg } from './helpers';

/** Ein Level in Kacheln ohne eigene Quader, Spawns in der Mitte der Karte. */
function tiledLevel(): LevelDef {
  return {
    id: 901,
    name: 'Kacheltest',
    killY: -25,
    spawns: [
      { position: [0, 0.05, 0], yaw: 0, side: 'crew' },
      { position: [4, 0.05, 0], yaw: 0, side: 'police' },
    ],
    boxes: [],
    tiled: {
      tilesX: 16,
      tilesZ: 16,
      originX: -1024,
      originZ: -1024,
      manifestHash: '0'.repeat(64),
      tiles: [],
    },
  };
}

/** Boden einer Kachel (Oberseite y = 0) und eine Wand in ihrer Mitte. */
function tileBoxes(tx: number, tz: number, kind: BoxDef['kind'] = 'road'): BoxDef[] {
  const o = tileOrigin(tx, tz);
  const cx = o.x + TILE.size / 2;
  const cz = o.z + TILE.size / 2;
  return [
    { id: `g${tx}_${tz}`, kind, center: [cx, -0.5, cz], halfExtents: [64, 0.5, 64] },
    { id: `w${tx}_${tz}`, kind: 'wall', center: [cx + 20, 2, cz], halfExtents: [0.5, 2, 4] },
    { id: `d${tx}_${tz}`, kind: 'deco', center: [cx - 20, 2, cz], halfExtents: [2, 2, 2] },
  ];
}

describe('Abgleich von Inhalt und Protokoll', () => {
  it('hat so viele Lackierungen wie die Leitung trägt und Passanten nur in Crew-Outfits', () => {
    expect(VEHICLE_PAINTS).toHaveLength(VEHICLE_PAINT_COUNT);
    expect(Math.max(...NPC_OUTFITS)).toBeLessThan(POLICE_OUTFIT_MIN);
  });
});

describe('Kacheln: Raster', () => {
  it('teilt die Karte in 16 × 16 Kacheln zu 128 m ab (-1024, -1024)', () => {
    expect(TILE).toEqual({ size: 128, keep: 2, prefetch: 3 });
    expect(TILE_GRID).toEqual({ originX: -1024, originZ: -1024, tilesX: 16, tilesZ: 16 });
    expect(tileOf(-1024, -1024)).toEqual({ tx: 0, tz: 0 });
    expect(tileOf(-896.0001, -1024)).toEqual({ tx: 0, tz: 0 });
    expect(tileOf(-896, -1024)).toEqual({ tx: 1, tz: 0 });
    expect(tileOf(0, 0)).toEqual({ tx: 8, tz: 8 });
    expect(tileOf(1023.9, 1023.9)).toEqual({ tx: 15, tz: 15 });
    // Außerhalb des Rasters gibt es eine Kachel, aber keinen Inhalt.
    expect(tileOf(-1025, 1024)).toEqual({ tx: -1, tz: 16 });
    expect(isTileInGrid(-1, 0) || isTileInGrid(16, 0) || isTileInGrid(0.5, 0)).toBe(false);
    expect(isTileInGrid(0, 0) && isTileInGrid(15, 15)).toBe(true);
    expect(tileOrigin(8, 8)).toEqual({ x: 0, z: 0 });
  });

  it('vergibt jeder Kachel eine eigene Nummer', () => {
    const keys = new Set<number>();
    for (let tz = 0; tz < 16; tz++) for (let tx = 0; tx < 16; tx++) keys.add(tileKey(tx, tz));
    expect(keys.size).toBe(256);
  });

  it('nennt 5 × 5 Kacheln zum Halten und 7 × 7 zum Vorausladen, am Rand weniger', () => {
    expect(tileRing(0, 0, TILE.keep)).toHaveLength(25);
    expect(tileRing(0, 0, TILE.prefetch)).toHaveLength(49);
    expect(tileRing(-1000, -1000, TILE.keep)).toHaveLength(9);
    expect(tilesAround(0, 0, 1)).toEqual([
      { tx: 7, tz: 7 },
      { tx: 8, tz: 7 },
      { tx: 7, tz: 8 },
      { tx: 8, tz: 8 },
    ]);
    expect(tilesAround(60, 60, 1)).toEqual([{ tx: 8, tz: 8 }]);
  });
});

describe('Kacheln in der SimWorld', () => {
  let tiled: SimWorld;

  beforeAll(async () => {
    tiled = await SimWorld.createTiled(tiledLevel());
  });

  afterAll(() => tiled.dispose());

  it('lehnt ein Level ohne Kacheln oder mit eigenen Quadern ab', async () => {
    await expect(SimWorld.createTiled(wallLevel())).rejects.toThrow(/keine Kacheln/);
    const mixed = { ...tiledLevel(), boxes: wallLevel().boxes };
    await expect(SimWorld.createTiled(mixed)).rejects.toThrow(/keine eigenen Quader/);
  });

  it('baut ein Level in Kacheln nie als leere Welt ohne Kacheln (sonst sähe jeder durch die Häuser)', async () => {
    await expect(SimWorld.create(tiledLevel())).rejects.toThrow(/createTiled/);
  });

  it('trifft ohne geladene Kachel nichts und nach dem Laden die Geometrie aus der Kachel', () => {
    expect(tiled.hasTile(8, 8)).toBe(false);
    expect(tiled.tilesReady(64, 64, 10)).toBe(false);
    expect(tiled.raycast(64, 3, 64, 0, -1, 0, 10)).toBeNull();
    // Wie auf der Leitung: über encodeTile und decodeTile.
    tiled.loadTile(8, 8, decodeTile(encodeTile(tileBoxes(8, 8))));
    expect(tiled.hasTile(8, 8)).toBe(true);
    expect(tiled.tilesReady(64, 64, 10)).toBe(true);
    // Der Rand reicht in die Nachbarn, die fehlen noch.
    expect(tiled.tilesReady(64, 64, 70)).toBe(false);
    const ground = tiled.raycast(64, 3, 64, 0, -1, 0, 10);
    expect(ground!.distance).toBeCloseTo(3, 5);
    expect(ground!.surface).toBe(Surface.Road);
    const wall = tiled.raycast(64, 1, 64, 1, 0, 0, 100);
    expect(wall!.distance).toBeCloseTo(19.5, 4);
    expect(wall!.surface).toBe(Surface.Hard);
    // deco hat keine Kollision.
    expect(tiled.raycast(64, 1, 64, -1, 0, 0, 100)).toBeNull();
    expect(tiled.loadedTiles).toBe(1);
  });

  it('ersetzt eine Kachel beim erneuten Laden und vergisst sie beim Entladen', () => {
    tiled.loadTile(8, 8, tileBoxes(8, 8, 'soft'));
    expect(tiled.raycast(64, 3, 64, 0, -1, 0, 10)!.surface).toBe(Surface.Soft);
    expect(tiled.loadedTiles).toBe(1);
    tiled.unloadTile(8, 8);
    expect(tiled.hasTile(8, 8)).toBe(false);
    expect(tiled.raycast(64, 3, 64, 0, -1, 0, 10)).toBeNull();
    // Entladen einer fehlenden Kachel und außerhalb des Rasters ist kein Fehler.
    tiled.unloadTile(8, 8);
    tiled.unloadTile(-1, 99);
    expect(() => tiled.loadTile(16, 0, [])).toThrow(/außerhalb/);
  });

  it('meldet Wasser als Untergrund 3', () => {
    tiled.loadTile(3, 3, tileBoxes(3, 3, 'water'));
    const o = tileOrigin(3, 3);
    expect(tiled.raycast(o.x + 64, 3, o.z + 64, 0, -1, 0, 10)!.surface).toBe(Surface.Water);
    tiled.unloadTile(3, 3);
  });

  it('liefert in einer Teil-Welt aus 5 × 5 Kacheln dieselben Abfragen wie in der ganzen Welt', async () => {
    const whole = await SimWorld.createTiled(tiledLevel());
    for (let tz = 0; tz < 16; tz++) {
      for (let tx = 0; tx < 16; tx++) whole.loadTile(tx, tz, tileBoxes(tx, tz));
    }
    const part = await SimWorld.createTiled(tiledLevel());
    for (const { tx, tz } of tileRing(64, 64, TILE.keep)) part.loadTile(tx, tz, tileBoxes(tx, tz));
    const next = rng(77);
    for (let i = 0; i < 300; i++) {
      const ox = 64 + (next() - 0.5) * 120;
      const oz = 64 + (next() - 0.5) * 120;
      const dx = next() - 0.5;
      const dz = next() - 0.5;
      const query = [ox, 1, oz, dx, -0.2, dz, 60] as const;
      expect(part.raycast(...query), JSON.stringify(query)).toEqual(whole.raycast(...query));
    }
    whole.dispose();
    part.dispose();
  });
});

describe('Geschobener Quader (castBox)', () => {
  let world: SimWorld;
  const identity = { x: 0, y: 0, z: 0, w: 1 };

  beforeAll(async () => {
    world = await SimWorld.create(wallLevel());
  });

  afterAll(() => world.dispose());

  it('hält vor der Wand an und nennt ihre Normale', () => {
    const hit = world.castBox({ x: 0, y: 1, z: 0 }, { x: 1, y: 0.5, z: 2 }, identity, 1, 0, 0, 100);
    expect(hit!.distance).toBeCloseTo(4, 1);
    expect(hit!.nx).toBeCloseTo(-1, 3);
    expect(
      world.castBox({ x: 0, y: 1, z: 0 }, { x: 1, y: 0.5, z: 2 }, identity, -1, 0, 0, 100),
    ).toBeNull();
  });

  it('dreht den Quader: 45° um die Hochachse reicht weiter zur Wand', () => {
    const s = Math.sin(Math.PI / 8);
    const c = Math.cos(Math.PI / 8);
    const turned = world.castBox(
      { x: 0, y: 1, z: 0 },
      { x: 1, y: 0.5, z: 1 },
      { x: 0, y: s, z: 0, w: c },
      1,
      0,
      0,
      100,
    );
    expect(turned!.distance).toBeCloseTo(5 - Math.SQRT2, 1);
  });

  it('meldet Distanz 0, wenn der Quader schon in Geometrie steckt', () => {
    const hit = world.castBox({ x: 5, y: 1, z: 0 }, { x: 1, y: 0.5, z: 1 }, identity, 0, 1, 0, 5);
    expect(hit).toEqual({ distance: 0, nx: -0, ny: -1, nz: -0 });
  });

  it('wertet ungültige Werte als blockiert und zählt sie', () => {
    const before = world.invalidQueries;
    const center = { x: 0, y: 1, z: 0 };
    const half = { x: 1, y: 1, z: 1 };
    expect(world.castBox({ ...center, x: NaN }, half, identity, 1, 0, 0, 5)!.distance).toBe(0);
    expect(world.castBox(center, { ...half, y: 0 }, identity, 1, 0, 0, 5)!.distance).toBe(0);
    expect(world.castBox(center, half, { x: 0, y: 0, z: 0, w: 0 }, 1, 0, 0, 5)!.distance).toBe(0);
    expect(world.castBox(center, half, identity, 0, 0, 0, 5)!.distance).toBe(0);
    expect(world.invalidQueries).toBe(before + 4);
    expect(world.castBox(center, half, identity, 1, 0, 0, 0)).toBeNull();
  });
});

describe('Verfolgerkamera', () => {
  let world: SimWorld;

  beforeAll(async () => {
    world = await SimWorld.create(wallLevel());
  });

  afterAll(() => world.dispose());

  it('steht 6 m hinter und 2,5 m über dem Fahrzeug, in Blickrichtung', () => {
    expect(CHASE).toEqual({ back: 6, up: 2.5, pivotUp: 1.2, radius: 0.2 });
    const camera = chaseCameraPosition(world, { x: 0, y: 0, z: 0 }, 0);
    expect(camera.x).toBeCloseTo(0, 6);
    expect(camera.y).toBeCloseTo(2.5, 6);
    expect(camera.z).toBeCloseTo(-6, 6);
    const east = chaseCameraPosition(world, { x: 0, y: 0, z: 0 }, yawDeg(90));
    expect(east.x).toBeCloseTo(-6, 6);
  });

  it('sieht nie durch eine Wand: Die Wand schiebt die Kamera nach vorn', () => {
    // Blick nach Westen, die Wand bei x = 5 liegt hinter dem Fahrzeug bei x = 3.
    const camera = chaseCameraPosition(world, { x: 3, y: 0, z: 0 }, yawDeg(270));
    expect(camera.x).toBeLessThan(5 - CHASE.radius + 0.05);
    expect(world.raycast(3, 1.2, 0, camera.x - 3, camera.y - 1.2, camera.z, 1)).toBeNull();
  });
});
