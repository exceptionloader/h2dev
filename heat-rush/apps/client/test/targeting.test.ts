import type { RemoteEntity } from '@heatrush/client-core';
import { GRAYBOX_LEVEL, type LevelDef } from '@heatrush/content';
import {
  CONTAINER_ID_BASE,
  DOOR_ID_BASE,
  HIDE_SPOT_ID_BASE,
  PlayerStatus,
} from '@heatrush/protocol';
import { INTERACT, SimWorld, viewDirection, type Vec3 } from '@heatrush/sim';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { cameraPose } from '../src/camera';
import {
  TARGET_RANGE,
  findFigure,
  findObject,
  findTarget,
  type ObjectTarget,
} from '../src/targeting';

/**
 * Eine Wand quer bei z = 5 mit einer Türöffnung in der Mitte (x von -0,7 bis 0,7). Die Tür
 * darin ist zu Beginn geschlossen.
 */
const DOOR_ID = DOOR_ID_BASE;
const ROOM: LevelDef = {
  id: 900,
  name: 'Raum mit Tür',
  killY: -20,
  spawns: [
    { position: [0, 0.05, 0], yaw: 0, side: 'crew' },
    { position: [0, 0.05, 10], yaw: 32768, side: 'police' },
  ],
  boxes: [
    { id: 'ground', kind: 'ground', center: [0, -0.5, 0], halfExtents: [20, 0.5, 20] },
    { id: 'wall-w', kind: 'wall', center: [-5.35, 2, 5], halfExtents: [4.65, 2, 0.1] },
    { id: 'wall-e', kind: 'wall', center: [5.35, 2, 5], halfExtents: [4.65, 2, 0.1] },
    { id: 'lintel', kind: 'wall', center: [0, 3.1, 5], halfExtents: [0.7, 0.9, 0.1] },
  ],
  doors: [{ id: DOOR_ID, center: [0, 1.1, 5], halfExtents: [0.7, 1.1, 0.1], closed: true }],
};
const DOOR: ObjectTarget = {
  id: DOOR_ID,
  kind: 'door',
  point: { x: 0, y: 1.1, z: 5 },
  halfExtents: { x: 0.7, y: 1.1, z: 0.1 },
};

let world: SimWorld;
let room: SimWorld;
beforeAll(async () => {
  world = await SimWorld.create(GRAYBOX_LEVEL);
  room = await SimWorld.create(ROOM);
});
afterAll(() => {
  world.dispose();
  room.dispose();
});

const SELF: Vec3 = { x: 30, y: 0.05, z: 30 };
const YAW_NORTH = 0;
const YAW_EAST = 16384;

function entity(id: number, x: number, z: number, y = 0.05): RemoteEntity {
  return {
    id,
    x,
    y,
    z,
    yaw: 32768,
    pitch: 0,
    flags: 1,
    status: PlayerStatus.Alive,
    look: 0,
    activity: 0,
    left: 0,
    tier: 0,
  };
}

/** Figur unter dem Fadenkreuz, wenn die eigene Figur bei `self` steht und so blickt. */
function target(remotes: RemoteEntity[], self: Vec3 = SELF, yaw = YAW_NORTH, pitch = 0): number {
  const camera = cameraPose(world, self, yaw, pitch, 0);
  return findFigure(world, camera, viewDirection(yaw, pitch), self, remotes)?.id ?? 0;
}

/** Objekt im Blick im Raum mit der Tür. */
function object(objects: ObjectTarget[], self: Vec3, yaw = YAW_NORTH, pitch = 0): number {
  const camera = cameraPose(room, self, yaw, pitch, 0);
  return findObject(room, camera, viewDirection(yaw, pitch), self, objects)?.id ?? 0;
}

describe('Ziel für "interagieren": Figuren', () => {
  it('ist ohne andere Figuren 0', () => {
    expect(target([])).toBe(0);
  });

  it('ist die Figur unter dem Fadenkreuz in Reichweite', () => {
    // Das Fadenkreuz liegt 0,5 m rechts der eigenen Figur (Schulterkamera).
    expect(target([entity(700, 30.5, 31.8)])).toBe(700);
  });

  it('ist 0, wenn die Figur weiter als 2,2 m entfernt steht', () => {
    expect(TARGET_RANGE).toBe(2.2);
    expect(target([entity(700, 30.5, 32)])).toBe(700);
    expect(target([entity(700, 30.5, 32.6)])).toBe(0);
    expect(target([entity(700, 30.5, 40)])).toBe(0);
  });

  it('ist 0, wenn die Figur neben dem Fadenkreuz steht', () => {
    expect(target([entity(700, 31.5, 31.8)])).toBe(0);
    expect(target([entity(700, 29.5, 31.8)])).toBe(0);
  });

  it('nimmt von zwei Figuren die nähere', () => {
    expect(target([entity(800, 30.5, 32), entity(700, 30.5, 31.4)])).toBe(700);
    expect(target([entity(700, 30.5, 31.4), entity(800, 30.5, 32)])).toBe(700);
  });

  it('zählt keine Figur zwischen Kamera und eigener Figur', () => {
    // Die Kamera steht bei z = 27,8. Diese Figur steht hinter dem Spieler im Bild.
    expect(target([entity(700, 30.5, 29)])).toBe(0);
  });

  it('wählt Team-Plätze und Handles, aber keine ungültige ID', () => {
    // Die eigene Figur steht seit Protokoll 3 nicht mehr in der Liste (ID_SELF ist 0).
    expect(target([entity(1, 30.5, 31.8)])).toBe(1);
    expect(target([entity(0, 30.5, 31.8)])).toBe(0);
    expect(target([entity(-3, 30.5, 31.8)])).toBe(0);
    expect(target([entity(Number.NaN, 30.5, 31.8)])).toBe(0);
  });

  it('sieht nicht durch eine Wand', () => {
    // Die lange Wand liegt bei z = 8. Spieler südlich davon, Ziel direkt dahinter.
    const south: Vec3 = { x: 16, y: 0.05, z: 7.2 };
    expect(target([entity(700, 16.5, 8.8)], south)).toBe(0);
    // Dieselbe Entfernung ohne Wand dazwischen trifft.
    expect(target([entity(700, 30.5, 31.6)])).toBe(700);
  });

  it('sieht nicht durch eine geschlossene Tür, durch eine offene schon', () => {
    const before: Vec3 = { x: 0, y: 0.05, z: 4.2 };
    const behind = [entity(700, 0.5, 5.7)];
    const pick = (): number => {
      const camera = cameraPose(room, before, YAW_NORTH, 0, 0);
      return findFigure(room, camera, viewDirection(YAW_NORTH, 0), before, behind)?.id ?? 0;
    };
    expect(pick()).toBe(0);
    room.setOccluder(DOOR_ID, false);
    expect(pick()).toBe(700);
    room.setOccluder(DOOR_ID, true);
  });

  it('folgt dem vertikalen Blick', () => {
    const near = [entity(700, 30.5, 31.5)];
    expect(target(near, SELF, YAW_NORTH, 0)).toBe(700);
    expect(target(near, SELF, YAW_NORTH, 9000)).toBe(0);
  });

  it('trifft in jede Blickrichtung, nicht nur nach Norden', () => {
    // Blick nach Osten (+X): rechts ist dann -Z.
    expect(target([entity(700, 31.8, 29.5)], SELF, YAW_EAST)).toBe(700);
    expect(target([entity(700, 31.8, 30.5)], SELF, YAW_EAST)).toBe(0);
  });
});

describe('Ziel für "interagieren": Türen, Verstecke, Container', () => {
  const AT_DOOR: Vec3 = { x: 0, y: 0.05, z: 3.6 };

  it('wählt die Tür im Blick und in Reichweite, auch wenn sie zu ist', () => {
    // Der Strahl vom Kopf zur Türmitte endet an der Tür selbst: Das ist freie Sicht auf sie.
    expect(room.isOccluderActive(DOOR_ID)).toBe(true);
    expect(object([DOOR], AT_DOOR)).toBe(DOOR_ID);
    room.setOccluder(DOOR_ID, false);
    expect(object([DOOR], AT_DOOR)).toBe(DOOR_ID);
    room.setOccluder(DOOR_ID, true);
  });

  it('wählt nichts außerhalb der Reichweite des Servers (2 m waagerecht)', () => {
    expect(INTERACT.range).toBe(2);
    expect(object([DOOR], { x: 0, y: 0.05, z: 3.1 })).toBe(DOOR_ID);
    expect(object([DOOR], { x: 0, y: 0.05, z: 2.9 })).toBe(0);
    // Durch eine Decke hindurch reicht niemand: mehr als 1,5 m über der Körpermitte.
    const high: ObjectTarget = { ...DOOR, point: { x: 0, y: 3.2, z: 5 } };
    expect(object([high], AT_DOOR, YAW_NORTH, 6000)).toBe(0);
  });

  it('wählt nichts, was nicht im Blick liegt', () => {
    expect(object([DOOR], AT_DOOR, YAW_EAST)).toBe(0);
    expect(object([DOOR], AT_DOOR, 32768)).toBe(0);
  });

  it('wählt kein Objekt hinter einer Wand, und eine Wand vor der Tür verdeckt auch sie', () => {
    // Ein Container am Boden direkt hinter der Wand, genau unter dem Fadenkreuz (die Kamera
    // sitzt 0,5 m rechts der Figur): nah genug, aber ohne freie Sicht vom Kopf.
    const DOWN = -5500;
    const hidden: ObjectTarget = {
      id: CONTAINER_ID_BASE,
      kind: 'container',
      point: { x: 3.5, y: 0.5, z: 5.6 },
    };
    expect(object([hidden], { x: 3, y: 0.05, z: 4.2 }, YAW_NORTH, DOWN)).toBe(0);
    // Derselbe Abstand auf derselben Seite der Wand: anwählbar.
    const open: ObjectTarget = { ...hidden, point: { x: 2.5, y: 0.5, z: 5.6 } };
    expect(object([open], { x: 3, y: 0.05, z: 7 }, 32768, DOWN)).toBe(CONTAINER_ID_BASE);
    // Eine "Tür", deren Mitte hinter der Wand liegt: Der Strahl endet weit vor ihr.
    const fake: ObjectTarget = { ...DOOR, id: DOOR_ID + 1, point: { x: 3, y: 1.1, z: 5.9 } };
    expect(object([fake], { x: 3, y: 0.05, z: 4.2 })).toBe(0);
  });

  it('wählt von zwei Objekten das nähere', () => {
    const spot: ObjectTarget = {
      id: HIDE_SPOT_ID_BASE,
      kind: 'hideSpot',
      point: { x: 0.3, y: 1.5, z: 4.4 },
    };
    expect(object([DOOR, spot], AT_DOOR)).toBe(HIDE_SPOT_ID_BASE);
    expect(object([spot, DOOR], AT_DOOR)).toBe(HIDE_SPOT_ID_BASE);
  });

  it('nennt nur IDs aus der übergebenen Liste: Was der Server nicht gemeldet hat, fehlt darin', () => {
    expect(object([], AT_DOOR)).toBe(0);
    const camera = cameraPose(room, AT_DOOR, YAW_NORTH, 0, 0);
    expect(findTarget(room, camera, viewDirection(YAW_NORTH, 0), AT_DOOR, [], [])).toBeNull();
  });

  it('nimmt zwischen Figur und Objekt, was näher an der eigenen Figur liegt', () => {
    const camera = cameraPose(room, AT_DOOR, YAW_NORTH, 0, 0);
    const dir = viewDirection(YAW_NORTH, 0);
    const close = [entity(700, 0.5, 4.3)];
    expect(findTarget(room, camera, dir, AT_DOOR, close, [DOOR])).toMatchObject({
      id: 700,
      kind: 'player',
    });
    expect(findTarget(room, camera, dir, AT_DOOR, [], [DOOR])).toMatchObject({
      id: DOOR_ID,
      kind: 'door',
    });
  });
});
