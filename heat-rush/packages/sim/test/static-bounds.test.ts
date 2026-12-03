/**
 * Abkürzungen der Abfragen in SimWorld (docs/design/M5.md 4.11): die Vorprüfung der festen
 * Geometrie (static-bounds.ts) in castBox und die rohe Rapier-Schnittstelle in raycast. Beide
 * dürfen nur Zeit sparen, nie ein Ergebnis ändern. Geprüft am Raster selbst und an vielen
 * Abfragen um gedrehte Wände, Türen und Kacheln, jeweils mit und ohne Abkürzung.
 */
import type { BoxDef, DoorDef, LevelDef } from '@heatrush/content';
import { DOOR_ID_BASE } from '@heatrush/protocol';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { SimWorld, TILE, tileOrigin } from '../src/index';
import { STATIC_SLACK, StaticBounds } from '../src/static-bounds';
import { rng, wallLevel } from './helpers';

type Quat = [number, number, number, number];
type CastArgs = Parameters<SimWorld['castBox']>;
type RayArgs = Parameters<SimWorld['raycast']>;

/** Drehung um die Hochachse (Grad) als Quaternion. */
function aroundY(deg: number): Quat {
  const half = (deg * Math.PI) / 360;
  return [0, Math.sin(half), 0, Math.cos(half)];
}

/** Drehung um die x-Achse (Grad): eine Rampe. */
function aroundX(deg: number): Quat {
  const half = (deg * Math.PI) / 360;
  return [Math.sin(half), 0, 0, Math.cos(half)];
}

describe('Raster der festen Geometrie (StaticBounds)', () => {
  it('meldet frei nur abseits jedes Quaders, mit Zuschlag an den Kanten', () => {
    const bounds = new StaticBounds();
    bounds.add(1, [0, 0, 0], [1, 1, 1]);
    expect(bounds.size).toBe(1);
    // Berührung genau an der Kante und knapp innerhalb des Zuschlags: nicht frei.
    expect(bounds.overlaps(1, -1, -1, 2, 1, 1)).toBe(true);
    expect(bounds.overlaps(1 + STATIC_SLACK / 2, -1, -1, 2, 1, 1)).toBe(true);
    expect(bounds.overlaps(1 + 2 * STATIC_SLACK, -1, -1, 2, 1, 1)).toBe(false);
    // Über, unter und neben dem Quader ist frei.
    expect(bounds.overlaps(-1, 1.1, -1, 1, 3, 1)).toBe(false);
    expect(bounds.overlaps(-1, -3, -1, 1, -1.1, 1)).toBe(false);
    expect(bounds.overlaps(-1, -1, 40, 1, 1, 41)).toBe(false);
  });

  it('umschließt gedrehte Quader ganz (45° um die Hochachse reicht √2 weit)', () => {
    const bounds = new StaticBounds();
    bounds.add(1, [0, 0, 0], [1, 1, 1], aroundY(45));
    expect(bounds.overlaps(1.4, -1, -0.1, 2, 1, 0.1)).toBe(true);
    expect(bounds.overlaps(1.45, -1, -0.1, 2, 1, 0.1)).toBe(false);
    // Eine Drehung mit Norm über 1 vergrößert den Quader in Rapier: Das Raster wächst mit.
    const scaled = new StaticBounds();
    scaled.add(2, [0, 0, 0], [1, 1, 1], [0, 0, 0, 1.2]);
    expect(scaled.overlaps(1.4, -1, -1, 2, 1, 1)).toBe(true);
  });

  it('lässt Boden und ungültige Quader überall gelten, ungültige Abfragen auch', () => {
    const bounds = new StaticBounds();
    bounds.add(1, [0, -1, 0], [1000, 1, 1000]);
    expect(bounds.overlaps(900, -0.5, -900, 901, 0.5, -899)).toBe(true);
    expect(bounds.overlaps(900, 1, -900, 901, 2, -899)).toBe(false);
    bounds.add(2, [Number.NaN, 0, 0], [1, 1, 1]);
    expect(bounds.overlaps(900, 1, -900, 901, 2, -899)).toBe(true);
    bounds.remove(2);
    expect(bounds.overlaps(900, 1, -900, 901, 2, -899)).toBe(false);
    expect(bounds.overlaps(Number.NaN, 1, 0, 1, 2, 1)).toBe(true);
    expect(bounds.overlaps(0, 1, 0, Number.POSITIVE_INFINITY, 2, 1)).toBe(true);
    // Eine Abfrage über sehr viele Zellen prüft niemand einzeln.
    expect(bounds.overlaps(-5000, 1, -5000, 5000, 2, 5000)).toBe(true);
  });

  it('nimmt entladene Quader heraus und ersetzt eine doppelte ID', () => {
    const bounds = new StaticBounds();
    bounds.add(5, [100, 0, 100], [2, 2, 2]);
    expect(bounds.overlaps(99, -1, 99, 101, 1, 101)).toBe(true);
    bounds.add(5, [-100, 0, -100], [2, 2, 2]);
    expect(bounds.size).toBe(1);
    expect(bounds.overlaps(99, -1, 99, 101, 1, 101)).toBe(false);
    expect(bounds.overlaps(-101, -1, -101, -99, 1, -99)).toBe(true);
    bounds.remove(5);
    bounds.remove(5);
    expect(bounds.size).toBe(0);
    expect(bounds.overlaps(-101, -1, -101, -99, 1, -99)).toBe(false);
  });

  it('findet Quader auch weit draußen, wo die Zellen auf den Rand fallen', () => {
    const bounds = new StaticBounds();
    bounds.add(1, [400_000, 0, -400_000], [2, 2, 2]);
    expect(bounds.overlaps(399_999, -1, -400_001, 400_001, 1, -399_999)).toBe(true);
  });
});

/** Testgelände mit gedrehter Mauer, Rampe, schief normierter Drehung und zwei Türen. */
function prefilterLevel(): LevelDef {
  const base = wallLevel();
  const extra: BoxDef[] = [
    {
      id: 'turned',
      kind: 'wall',
      center: [-6, 2, 4],
      halfExtents: [0.4, 2, 5],
      rotation: aroundY(30),
    },
    {
      id: 'ramp',
      kind: 'road',
      center: [0, 0.4, -7],
      halfExtents: [2, 0.2, 3],
      rotation: aroundX(-12),
    },
    {
      id: 'post',
      kind: 'wall',
      center: [-3, 1, -2],
      halfExtents: [0.3, 1, 0.3],
      rotation: [0, 0.38, 0, 0.98],
    },
    { id: 'bin', kind: 'wall', center: [2, 0.6, 5], halfExtents: [0.5, 0.6, 0.5] },
  ];
  const doors: DoorDef[] = [
    { id: DOOR_ID_BASE, center: [-1, 1.1, 8], halfExtents: [0.7, 1.1, 0.1], closed: true },
    {
      id: DOOR_ID_BASE + 1,
      center: [-8, 1.1, -5],
      halfExtents: [0.1, 1.1, 0.7],
      rotation: aroundY(20),
      closed: false,
    },
  ];
  return { ...base, boxes: [...base.boxes, ...extra], doors };
}

/** Zufällige Abfragen nahe der Geometrie: verschiedene Größen, Drehungen, Richtungen, Längen. */
function randomCasts(seed: number, count: number, cx: number, cz: number): CastArgs[] {
  const random = rng(seed);
  const casts: CastArgs[] = [];
  for (let i = 0; i < count; i++) {
    const center = {
      x: cx + (random() - 0.5) * 26,
      y: -0.3 + random() * 5,
      z: cz + (random() - 0.5) * 26,
    };
    const half = { x: 0.2 + random() * 2, y: 0.2 + random() * 1.2, z: 0.2 + random() * 2.5 };
    let rot: { x: number; y: number; z: number; w: number };
    if (i % 3 === 0) {
      const [x, y, z, w] = aroundY(random() * 360);
      rot = { x, y, z, w };
    } else {
      const x = random() - 0.5;
      const y = random() - 0.5;
      const z = random() - 0.5;
      const w = random() - 0.5;
      const n = Math.sqrt(x * x + y * y + z * z + w * w) || 1;
      rot = { x: x / n, y: y / n, z: z / n, w: w / n };
    }
    let dx = random() - 0.5;
    let dy = i % 2 === 0 ? 0 : random() - 0.5;
    let dz = random() - 0.5;
    if (i % 7 === 0) [dx, dy, dz] = [1, 0, 0];
    if (i % 11 === 0) [dx, dy, dz] = [0, -1, 0];
    casts.push([center, half, rot, dx, dy, dz, 0.01 + random() * 8]);
  }
  return casts;
}

/** Jede Abfrage einmal mit und einmal ohne Vorprüfung. */
function compare(world: SimWorld, casts: readonly CastArgs[]): { hits: number; skipped: number } {
  const skippedBefore = world.castSkipped;
  world.castPrefilter = true;
  const filtered = casts.map((args) => world.castBox(...args));
  const skipped = world.castSkipped - skippedBefore;
  world.castPrefilter = false;
  const full = casts.map((args) => world.castBox(...args));
  world.castPrefilter = true;
  expect(filtered).toEqual(full);
  return { hits: full.filter((hit) => hit !== null).length, skipped };
}

/** Zufällige Strahlen nahe der Geometrie, ein Teil davon aus Geometrie heraus und unbegrenzt. */
function randomRays(seed: number, count: number, cx: number, cz: number): RayArgs[] {
  const random = rng(seed);
  const rays: RayArgs[] = [];
  for (let i = 0; i < count; i++) {
    let dx = random() - 0.5;
    let dy = random() - 0.7;
    let dz = random() - 0.5;
    // Wie die Räder: senkrecht nach unten, kurz.
    if (i % 4 === 0) [dx, dy, dz] = [0, -1, 0];
    const length = i % 9 === 0 ? Number.POSITIVE_INFINITY : 0.2 + random() * 15;
    rays.push([
      cx + (random() - 0.5) * 26,
      -0.6 + random() * 5,
      cz + (random() - 0.5) * 26,
      dx,
      dy,
      dz,
      length,
      i % 5 === 0 ? 'sight' : 'solid',
    ]);
  }
  return rays;
}

/** Jeder Strahl einmal über die rohe Schnittstelle und einmal über Rapiers Hülle. */
function compareRays(world: SimWorld, rays: readonly RayArgs[]): number {
  world.rawRays = true;
  const raw = rays.map((args) => world.raycast(...args));
  world.rawRays = false;
  const wrapped = rays.map((args) => world.raycast(...args));
  world.rawRays = true;
  expect(raw).toEqual(wrapped);
  return wrapped.filter((hit) => hit !== null).length;
}

describe('castBox mit und ohne Vorprüfung', () => {
  let world: SimWorld;

  beforeAll(async () => {
    world = await SimWorld.create(prefilterLevel());
  });

  afterAll(() => world.dispose());

  it('liefert für 3000 geschobene Quader um gedrehte Wände dasselbe und spart dabei Abfragen', () => {
    const { hits, skipped } = compare(world, randomCasts(0x5eed, 3000, 0, 0));
    // Beide Wege kommen vor: Treffer an der Geometrie und Abfragen, die das Raster beantwortet.
    expect(hits).toBeGreaterThan(300);
    expect(skipped).toBeGreaterThan(300);
  });

  it('bleibt gleich, wenn Türen auf- und zugehen (offene Türen bleiben im Raster)', () => {
    const casts = randomCasts(0xd00f, 1500, -3, 2);
    const rays = randomRays(0xd00f, 1500, -3, 2);
    for (const closed of [false, true, false]) {
      world.setOccluder(DOOR_ID_BASE, closed);
      world.setOccluder(DOOR_ID_BASE + 1, !closed);
      compare(world, casts);
      compareRays(world, rays);
    }
  });

  it('raycast über die rohe Schnittstelle: dieselben Treffer, Normalen und Untergründe wie über die Hülle', () => {
    const rays = randomRays(0x7a1, 4000, 0, 0);
    expect(compareRays(world, rays)).toBeGreaterThan(2000);
    // Aus der Wand heraus: Distanz 0 mit der Normale gegen die Richtung, auf beiden Wegen.
    const inside: RayArgs[] = [[5.5, 1, 0, -1, 0, 0, 10, 'solid']];
    compareRays(world, inside);
    expect(world.raycast(...inside[0]!)!.distance).toBe(0);
  });

  it('tastet Quader knapp vor einer Wand ab, ohne Treffer zu verlieren', () => {
    // Westseite der Wand bei x = 5: Quader enden 0 bis 2 cm davor und fahren auf sie zu.
    const random = rng(0xed6e);
    const casts: CastArgs[] = [];
    for (let i = 0; i < 400; i++) {
      const half = { x: 0.5 + random(), y: 0.5, z: 0.5 + random() };
      const gap = random() * 0.02;
      const center = { x: 5 - half.x - gap, y: 1, z: (random() - 0.5) * 16 };
      casts.push([
        center,
        half,
        { x: 0, y: 0, z: 0, w: 1 },
        1,
        0,
        random() - 0.5,
        0.001 + 0.02 * random(),
      ]);
    }
    const { hits } = compare(world, casts);
    expect(hits).toBeGreaterThan(100);
  });
});

/** Ein Level in Kacheln ohne eigene Quader, eine Tür in der Kachel 8/8. */
function tiledLevel(): LevelDef {
  return {
    id: 902,
    name: 'Kacheltest Vorprüfung',
    killY: -25,
    spawns: [
      { position: [0, 0.05, 0], yaw: 0, side: 'crew' },
      { position: [4, 0.05, 0], yaw: 0, side: 'police' },
    ],
    boxes: [],
    doors: [
      { id: DOOR_ID_BASE, center: [10, 1.1, 10], halfExtents: [0.7, 1.1, 0.1], closed: true },
    ],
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

/** Boden, eine gedrehte Mauer und ein Pfosten in der Kachel tx/tz. */
function tileBoxes(tx: number, tz: number, turn: number): BoxDef[] {
  const o = tileOrigin(tx, tz);
  const cx = o.x + TILE.size / 2;
  const cz = o.z + TILE.size / 2;
  return [
    { id: `g${tx}_${tz}`, kind: 'road', center: [cx, -0.5, cz], halfExtents: [64, 0.5, 64] },
    {
      id: `w${tx}_${tz}`,
      kind: 'wall',
      center: [cx + 4, 2, cz],
      halfExtents: [0.5, 2, 6],
      rotation: aroundY(turn),
    },
    { id: `p${tx}_${tz}`, kind: 'wall', center: [cx - 5, 1, cz + 3], halfExtents: [0.4, 1, 0.4] },
  ];
}

describe('castBox mit Kacheln', () => {
  let tiled: SimWorld;

  beforeAll(async () => {
    tiled = await SimWorld.createTiled(tiledLevel());
  });

  afterAll(() => tiled.dispose());

  it('bleibt gleich beim Laden, Ersetzen und Entladen von Kacheln', () => {
    const o = tileOrigin(8, 8);
    const cx = o.x + TILE.size / 2;
    const cz = o.z + TILE.size / 2;
    const casts = randomCasts(0x711e, 1500, cx, cz);
    // Ohne Kachel trifft nur die Tür etwas.
    compare(tiled, casts);
    tiled.loadTile(8, 8, tileBoxes(8, 8, 0));
    expect(compare(tiled, casts).hits).toBeGreaterThan(300);
    tiled.loadTile(8, 8, tileBoxes(8, 8, 35));
    compare(tiled, casts);
    tiled.unloadTile(8, 8);
    const empty = compare(tiled, casts);
    expect(empty.skipped).toBeGreaterThan(1000);
  });

  it('raycast bleibt gleich beim Laden, Ersetzen und Entladen von Kacheln', () => {
    const o = tileOrigin(8, 8);
    const rays = randomRays(0x711f, 1500, o.x + TILE.size / 2, o.z + TILE.size / 2);
    compareRays(tiled, rays);
    tiled.loadTile(8, 8, tileBoxes(8, 8, 10));
    expect(compareRays(tiled, rays)).toBeGreaterThan(600);
    tiled.loadTile(8, 8, tileBoxes(8, 8, 50));
    compareRays(tiled, rays);
    tiled.unloadTile(8, 8);
    compareRays(tiled, rays);
  });
});
