import {
  DOOR_ID_BASE as CONTENT_DOOR_ID_BASE,
  CONTAINER_ID_BASE as CONTENT_CONTAINER_ID_BASE,
  FOGTEST_LEVEL,
  FOGTEST_MARKS,
  HIDE_SPOT_ID_BASE as CONTENT_HIDE_SPOT_ID_BASE,
  MAX_OCCLUDERS,
  OBJECTS_PER_KIND as CONTENT_OBJECTS_PER_KIND,
  type DoorDef,
  type LevelDef,
} from '@heatrush/content';
import {
  Button,
  CONTAINER_ID_BASE,
  DOOR_ID_BASE,
  HIDE_SPOT_ID_BASE,
  OBJECTS_PER_KIND,
  StateFlag,
  type CharacterState,
} from '@heatrush/protocol';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  BODY,
  CAMERA,
  SimWorld,
  bodyOverlapsBox,
  cameraPosition,
  type SimInput,
} from '../src/index';
import { wallLevel, yawDeg } from './helpers';

/**
 * Testgelände: die Wand aus wallLevel (x 5..6, z -10..10) mit einer Türöffnung bei z -0,7..0,7
 * bis 2,2 m Höhe, darin eine Tür. Eine zweite, frei stehende Tür steht bei x = -8.
 */
const DOOR = DOOR_ID_BASE;
const FREE_DOOR = DOOR_ID_BASE + 1;

function doorLevel(closed: boolean): LevelDef {
  const base = wallLevel();
  const doors: DoorDef[] = [
    { id: DOOR, center: [5.5, 1.1, 0], halfExtents: [0.1, 1.1, 0.7], closed },
    { id: FREE_DOOR, center: [-8, 1.1, 0], halfExtents: [0.1, 1.1, 0.7], closed: true },
  ];
  return {
    ...base,
    boxes: [
      base.boxes[0]!,
      { id: 'wall-a', kind: 'wall', center: [5.5, 2, -5.35], halfExtents: [0.5, 2, 4.65] },
      { id: 'wall-b', kind: 'wall', center: [5.5, 2, 5.35], halfExtents: [0.5, 2, 4.65] },
      { id: 'lintel', kind: 'wall', center: [5.5, 3.1, 0], halfExtents: [0.5, 0.9, 0.7] },
    ],
    doors,
  };
}

const EAST: SimInput = { moveX: 0, moveZ: 127, yaw: yawDeg(90), buttons: 0 };

function standing(x: number, z = 0): CharacterState {
  return { x, y: 0, z, vx: 0, vy: 0, vz: 0, flags: StateFlag.Grounded };
}

function walk(world: SimWorld, from: CharacterState, input: SimInput, ticks: number) {
  let state = from;
  for (let i = 0; i < ticks; i++) state = world.step(state, input);
  return state;
}

describe('Schaltbare Verdecker (Türen)', () => {
  let world: SimWorld;

  beforeAll(async () => {
    world = await SimWorld.create(doorLevel(true));
  });
  afterAll(() => world.dispose());

  it('übernimmt den Startzustand aus den Level-Daten', async () => {
    expect(world.occluderIds()).toEqual([DOOR, FREE_DOOR]);
    expect(world.isOccluderActive(DOOR)).toBe(true);
    const open = await SimWorld.create(doorLevel(false));
    expect(open.isOccluderActive(DOOR)).toBe(false);
    expect(open.raycast(0, 1, 0, 1, 0, 0, 20)).toBeNull();
    open.dispose();
  });

  it('blockiert geschlossen den Strahl und gibt ihn offen frei, sofort und in beide Richtungen', () => {
    world.setOccluder(DOOR, true);
    const closed = world.raycast(0, 1, 0, 1, 0, 0, 20);
    expect(closed?.distance).toBeCloseTo(5.4, 4);
    expect(closed?.nx).toBeCloseTo(-1, 6);
    expect(world.raycast(12, 1, 0, -1, 0, 0, 10)?.distance).toBeCloseTo(6.4, 4);
    world.setOccluder(DOOR, false);
    expect(world.raycast(0, 1, 0, 1, 0, 0, 20)).toBeNull();
    expect(world.raycast(12, 1, 0, -1, 0, 0, 10)).toBeNull();
    // Neben der Öffnung steht weiter die Wand.
    expect(world.raycast(0, 1, 2, 1, 0, 0, 20)?.distance).toBeCloseTo(5, 4);
    world.setOccluder(DOOR, true);
    expect(world.raycast(0, 1, 0, 1, 0, 0, 20)?.distance).toBeCloseTo(5.4, 4);
  });

  it('blockiert geschlossen die geschobene Kugel und damit die Kamera', () => {
    world.setOccluder(DOOR, true);
    const hit = world.castSphere(0, 1, 0, 1, 0, 0, CAMERA.radius, 20);
    expect(hit).not.toBeNull();
    expect(hit!.distance).toBeGreaterThan(5.1);
    expect(hit!.distance).toBeLessThan(5.25);
    // Eine Figur steht dicht hinter der Tür und schaut von ihr weg: Die Kamera bleibt davor.
    const feet = { x: 6.2, y: 0, z: 0 };
    const camera = cameraPosition(world, feet, yawDeg(90), 0, false);
    expect(camera.x).toBeGreaterThan(5.6);
    world.setOccluder(DOOR, false);
    expect(world.castSphere(0, 1, 0, 1, 0, 0, CAMERA.radius, 20)).toBeNull();
    // Ist die Tür offen, reicht die Kamera durch die Öffnung nach hinten.
    const through = cameraPosition(world, feet, yawDeg(90), 0, true);
    expect(through.x).toBeLessThan(5.4);
    world.setOccluder(DOOR, true);
  });

  it('meldet einen Ursprung in einer geschlossenen Tür als sofort blockiert', () => {
    world.setOccluder(DOOR, true);
    expect(world.raycast(5.5, 1, 0, 1, 0, 0, 5)?.distance).toBe(0);
    expect(world.castSphere(5.5, 1, 0, 0, 0, 1, 0.2, 5)?.distance).toBe(0);
    world.setOccluder(DOOR, false);
    expect(world.raycast(5.5, 1, 0, 1, 0, 0, 5)).toBeNull();
    world.setOccluder(DOOR, true);
  });

  it('hält eine Figur vor der geschlossenen Tür auf und lässt sie durch die offene laufen', () => {
    world.setOccluder(DOOR, true);
    const stopped = walk(world, standing(3), EAST, 60);
    expect(stopped.x).toBeLessThan(5.4 - BODY.halfWidth);
    expect(stopped.x).toBeGreaterThan(4.9);
    expect(world.isInsideGeometry(stopped.x, stopped.y, stopped.z)).toBe(false);
    world.setOccluder(DOOR, false);
    const through = walk(world, standing(3), EAST, 60);
    expect(through.x).toBeGreaterThan(8);
    // Sprinten und Springen ändern daran nichts.
    world.setOccluder(DOOR, true);
    let state = standing(3);
    for (let i = 0; i < 90; i++) {
      state = world.step(state, {
        ...EAST,
        buttons: Button.Sprint | (i % 20 < 10 ? Button.Jump : 0),
      });
      expect(state.x).toBeLessThan(5.4 - BODY.halfWidth);
    }
  });

  it('rechnet mit demselben Türzustand bitgleich (Vorhersage des Clients)', async () => {
    const other = await SimWorld.create(doorLevel(false));
    world.setOccluder(DOOR, false);
    let a = standing(3, 0.2);
    let b = standing(3, 0.2);
    for (let i = 0; i < 120; i++) {
      // Mitten im Lauf schließt die Tür, in beiden Welten im selben Tick.
      if (i === 40) {
        world.setOccluder(DOOR, true);
        other.setOccluder(DOOR, true);
      }
      const input: SimInput = {
        moveX: i % 30 < 15 ? 40 : -40,
        moveZ: 127,
        yaw: yawDeg(90),
        buttons: 0,
      };
      a = world.step(a, input);
      b = other.step(b, input);
      expect(a).toEqual(b);
    }
    other.dispose();
  });

  it('unterscheidet die Lagen: Eine geschlossene Tür blockiert solid und sight', () => {
    world.setOccluder(DOOR, true);
    expect(world.raycast(0, 1, 0, 1, 0, 0, 20, 'solid')?.distance).toBeCloseTo(5.4, 4);
    expect(world.raycast(0, 1, 0, 1, 0, 0, 20, 'sight')?.distance).toBeCloseTo(5.4, 4);
    expect(world.castSphere(0, 1, 0, 1, 0, 0, 0.2, 20, 'sight')).not.toBeNull();
    world.setOccluder(DOOR, false);
    expect(world.raycast(0, 1, 0, 1, 0, 0, 20, 'sight')).toBeNull();
    expect(world.castSphere(0, 1, 0, 1, 0, 0, 0.2, 20, 'sight')).toBeNull();
    // Die Wand daneben steht in beiden Lagen.
    expect(world.raycast(0, 1, 2, 1, 0, 0, 20, 'sight')?.distance).toBeCloseTo(5, 4);
    world.setOccluder(DOOR, true);
  });

  it('zählt Änderungen und lässt gleiches Schalten folgenlos', () => {
    const before = world.occluderRevision;
    world.setOccluder(DOOR, world.isOccluderActive(DOOR));
    expect(world.occluderRevision).toBe(before);
    world.setOccluder(DOOR, !world.isOccluderActive(DOOR));
    expect(world.occluderRevision).toBe(before + 1);
    world.setOccluder(DOOR, !world.isOccluderActive(DOOR));
    expect(world.occluderRevision).toBe(before + 2);
  });

  it('schaltet jede Tür für sich', () => {
    world.setOccluder(DOOR, true);
    world.setOccluder(FREE_DOOR, false);
    expect(world.raycast(-5, 1, 0, -1, 0, 0, 20)).toBeNull();
    expect(world.raycast(0, 1, 0, 1, 0, 0, 20)).not.toBeNull();
    world.setOccluder(FREE_DOOR, true);
    expect(world.raycast(-5, 1, 0, -1, 0, 0, 20)?.distance).toBeCloseTo(2.9, 4);
  });

  it('lehnt unbekannte IDs ab, statt still nichts zu tun', () => {
    expect(() => world.setOccluder(DOOR + 7, true)).toThrow(/Unbekannter Verdecker/);
    expect(() => world.setOccluder(0, false)).toThrow(/Unbekannter Verdecker/);
    expect(world.isOccluderActive(DOOR + 7)).toBe(false);
  });

  it('lehnt doppelte IDs und zu viele Verdecker beim Laden ab', async () => {
    const level = doorLevel(true);
    const twice = { ...level, doors: [level.doors![0]!, level.doors![0]!] };
    await expect(SimWorld.create(twice)).rejects.toThrow(/doppelt/);
    const many = {
      ...level,
      doors: Array.from({ length: MAX_OCCLUDERS + 1 }, (_, i) => ({
        ...level.doors![0]!,
        id: DOOR_ID_BASE + i,
      })),
    };
    await expect(SimWorld.create(many)).rejects.toThrow(/Verdecker/);
  });

  it('klemmt niemanden ein: bodyOverlapsBox erkennt eine Figur im Tür-Quader', () => {
    const center = { x: 5.5, y: 1.1, z: 0 };
    const half = { x: 0.1, y: 1.1, z: 0.7 };
    expect(bodyOverlapsBox({ x: 5.5, y: 0, z: 0 }, center, half)).toBe(true);
    expect(bodyOverlapsBox({ x: 5.1, y: 0, z: 0.9 }, center, half)).toBe(true);
    // Knapp daneben, mit Sicherheitsabstand: frei.
    expect(bodyOverlapsBox({ x: 5.4 - BODY.halfWidth - 0.03, y: 0, z: 0 }, center, half)).toBe(
      false,
    );
    expect(bodyOverlapsBox({ x: 5.5, y: 0, z: 0.7 + BODY.halfWidth + 0.03 }, center, half)).toBe(
      false,
    );
    // Über und unter der Tür: frei.
    expect(bodyOverlapsBox({ x: 5.5, y: 2.3, z: 0 }, center, half)).toBe(false);
    expect(bodyOverlapsBox({ x: 5.5, y: -1.9, z: 0 }, center, half)).toBe(false);
    // Wer laut dieser Prüfung frei steht, steckt nach dem Schließen wirklich nicht in der Tür.
    world.setOccluder(DOOR, false);
    for (let x = 4.6; x <= 6.4; x += 0.01) {
      const feet = { x, y: 0, z: 0.1 };
      if (bodyOverlapsBox(feet, center, half)) continue;
      world.setOccluder(DOOR, true);
      expect(world.isInsideGeometry(feet.x, feet.y, feet.z), String(x)).toBe(false);
      world.setOccluder(DOOR, false);
    }
    world.setOccluder(DOOR, true);
  });
});

describe('Blockviertel in der Simulation', () => {
  let world: SimWorld;

  beforeAll(async () => {
    world = await SimWorld.create(FOGTEST_LEVEL);
  });
  afterAll(() => world.dispose());

  it('benutzt in den Level-Daten dieselben ID-Bereiche wie das Protokoll', () => {
    expect(CONTENT_DOOR_ID_BASE).toBe(DOOR_ID_BASE);
    expect(CONTENT_HIDE_SPOT_ID_BASE).toBe(HIDE_SPOT_ID_BASE);
    expect(CONTENT_CONTAINER_ID_BASE).toBe(CONTAINER_ID_BASE);
    expect(CONTENT_OBJECTS_PER_KIND).toBe(OBJECTS_PER_KIND);
  });

  it('lässt jeden Spawn und jeden Ausgang eines Verstecks frei', () => {
    for (const spawn of FOGTEST_LEVEL.spawns) {
      const [x, y, z] = spawn.position;
      expect(world.isInsideGeometry(x, y, z)).toBe(false);
    }
    for (const spot of FOGTEST_LEVEL.hideSpots ?? []) {
      const [x, y, z] = spot.exit;
      expect(world.isInsideGeometry(x, y, z), String(spot.id)).toBe(false);
      // Der Anker liegt im Quader des Verstecks: Eine Figur dort ist nicht Teil der Welt.
      expect(world.isInsideGeometry(spot.anchor[0], spot.anchor[1], spot.anchor[2])).toBe(true);
      // Vom Sehschlitz aus ist der Ausgang zu sehen.
      const [ox, oy, oz] = spot.slit.origin;
      expect(world.raycast(ox, oy, oz, x - ox, 0.9 - oy, z - oz, 1)).toBeNull();
    }
  });

  it('schließt mit jeder Tür eine Öffnung und öffnet sie wieder', () => {
    for (const door of FOGTEST_LEVEL.doors ?? []) {
      const [x, y, z] = door.center;
      world.setOccluder(door.id, true);
      expect(world.raycast(x, y, z - 2, 0, 0, 1, 4)?.distance, String(door.id)).toBeCloseTo(1.9, 3);
      world.setOccluder(door.id, false);
      expect(world.raycast(x, y, z - 2, 0, 0, 1, 4), String(door.id)).toBeNull();
      world.setOccluder(door.id, door.closed);
    }
  });

  it('hat einen Raum ohne Öffnung: Kein Strahl aus dem Inneren kommt weiter als bis zur Wand', () => {
    const { inside } = FOGTEST_MARKS.sealedRoom;
    // Auch mit allen Türen offen.
    for (const id of world.occluderIds()) world.setOccluder(id, false);
    let seed = 0x1badb002;
    const next = (): number => {
      seed ^= seed << 13;
      seed ^= seed >>> 17;
      seed ^= seed << 5;
      return (seed >>> 0) / 0x100000000;
    };
    for (const eyeHeight of [0.1, 0.9, 1.6]) {
      for (let i = 0; i < 4000; i++) {
        const dx = 2 * next() - 1;
        const dy = 2 * next() - 1;
        const dz = 2 * next() - 1;
        if (dx * dx + dy * dy + dz * dz < 0.01) continue;
        const hit = world.raycast(inside[0], inside[1] + eyeHeight, inside[2], dx, dy, dz, 500);
        expect(hit).not.toBeNull();
        expect(hit!.distance).toBeLessThan(4.5);
      }
    }
    for (const door of FOGTEST_LEVEL.doors ?? []) world.setOccluder(door.id, door.closed);
  });

  it('hat eine freie Achse von über 300 m und keine zweite', () => {
    const { from, to } = FOGTEST_MARKS.axis;
    expect(world.raycast(from[0], 1.6, from[2], 0, 0, 1, to[2] - from[2])).toBeNull();
    expect(world.raycast(64, 1.6, -190, 0, 0, 1, 380)).not.toBeNull();
    expect(world.raycast(-190, 1.6, 0, 1, 0, 0, 380)).not.toBeNull();
  });

  it('führt über beide Rampen bis aufs Dach', () => {
    // Haus 2/2 (Mitte bei -32/-32): Rampe 1 an der Westwand, Rampe 2 an der Ostwand.
    const cx = -32;
    const cz = -32;
    const north: SimInput = { moveX: 0, moveZ: 127, yaw: 0, buttons: 0 };
    const south: SimInput = { moveX: 0, moveZ: 127, yaw: yawDeg(180), buttons: 0 };
    let state: CharacterState = {
      x: cx - 18.6,
      y: 0,
      z: cz - 6.8,
      vx: 0,
      vy: 0,
      vz: 0,
      flags: StateFlag.Grounded,
    };
    state = walk(world, state, north, 90);
    expect(state.y).toBeCloseTo(3.5, 1);
    expect(state.z).toBeGreaterThan(cz + 3.6);
    expect((state.flags & StateFlag.Grounded) !== 0).toBe(true);
    // Oben quer durchs Obergeschoss zur zweiten Rampe und hinauf.
    state = { ...state, x: cx + 18.6, z: cz + 6.8, vx: 0, vz: 0 };
    expect(world.isInsideGeometry(state.x, state.y, state.z)).toBe(false);
    state = walk(world, state, south, 90);
    expect(state.y).toBeCloseTo(7, 1);
    expect(state.z).toBeLessThan(cz - 3.6);
    expect(world.isInsideGeometry(state.x, state.y, state.z)).toBe(false);
  });

  it('lässt durch das Fensterband im Obergeschoss von Haus zu Haus sehen', () => {
    // Von Haus 2/2 nach Osten zu Haus 3/2, auf Kopfhöhe im Obergeschoss.
    expect(world.raycast(-32 + 10, 3.5 + 1.6, -32 + 12, 1, 0, 0, 44)).toBeNull();
    // Auf Bauchhöhe steht die Fensterbank im Weg.
    expect(world.raycast(-32 + 10, 3.5 + 0.8, -32 + 12, 1, 0, 0, 44)).not.toBeNull();
  });
});
