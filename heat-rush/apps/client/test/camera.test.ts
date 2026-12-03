import { GRAYBOX_LEVEL } from '@heatrush/content';
import { Button, PITCH_LIMIT, type CharacterState } from '@heatrush/protocol';
import { CAMERA, SimWorld, cameraPosition, type Vec3 } from '@heatrush/sim';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  AIM_BLEND_MS,
  CameraRig,
  HIDE_SELF_DISTANCE,
  cameraPose,
  chaseCameraPose,
} from '../src/camera';

let world: SimWorld;
beforeAll(async () => {
  world = await SimWorld.create(GRAYBOX_LEVEL);
});
afterAll(() => world.dispose());

/** Freie Fläche im Nordosten des Testgeländes. */
const OPEN: Vec3 = { x: 30, y: 0.05, z: 30 };
/** Direkt nördlich der langen Wand (z 7,75 bis 8,25), Rücken zur Wand bei Blick nach Norden. */
const AT_WALL: Vec3 = { x: 16, y: 0.05, z: 8.7 };
const YAW_NORTH = 0;

function pivotOf(feet: Vec3): Vec3 {
  return { x: feet.x, y: feet.y + CAMERA.pivotHeight, z: feet.z };
}

/** Ob eine Kugel knapp unter Kameragröße an dieser Stelle in Geometrie steckt. */
function insideGeometry(position: Vec3): boolean {
  // castSphere ist auf 1 bis 2 cm genau, deshalb die Kugel um 3 cm kleiner.
  const hit = world.castSphere(
    position.x,
    position.y,
    position.z,
    0,
    1,
    0,
    CAMERA.radius - 0.03,
    0.001,
  );
  return hit !== null;
}

/** Ob zwischen Drehpunkt und Kamera Geometrie liegt (dann sähe die Kamera durch eine Wand). */
function blocked(feet: Vec3, camera: Vec3): boolean {
  const pivot = pivotOf(feet);
  const dx = camera.x - pivot.x;
  const dy = camera.y - pivot.y;
  const dz = camera.z - pivot.z;
  const distance = Math.hypot(dx, dy, dz);
  if (distance < 1e-6) return false;
  return world.raycast(pivot.x, pivot.y, pivot.z, dx, dy, dz, distance) !== null;
}

describe('Schulterkamera', () => {
  it('sitzt im Freien 2,2 m hinter und 0,5 m rechts vom Drehpunkt auf Kopfhöhe', () => {
    const pose = cameraPose(world, OPEN, YAW_NORTH, 0, 0);
    expect(pose.x).toBeCloseTo(OPEN.x + CAMERA.shoulder, 5);
    expect(pose.y).toBeCloseTo(OPEN.y + CAMERA.pivotHeight, 5);
    expect(pose.z).toBeCloseTo(OPEN.z - CAMERA.distance, 5);
    expect(pose.pivotDistance).toBeCloseTo(Math.hypot(CAMERA.shoulder, CAMERA.distance), 5);
  });

  it('rechnet dieselbe Position wie der Server (packages/sim)', () => {
    for (const [yaw, pitch] of [
      [0, 0],
      [12345, 2000],
      [40000, -6000],
      [65535, PITCH_LIMIT],
    ] as const) {
      const far = cameraPosition(world, OPEN, yaw, pitch, false);
      const near = cameraPosition(world, OPEN, yaw, pitch, true);
      expect(cameraPose(world, OPEN, yaw, pitch, 0)).toMatchObject(far);
      expect(cameraPose(world, OPEN, yaw, pitch, 1)).toMatchObject(near);
    }
  });

  it('rückt beim Zielen auf 1,2 m heran', () => {
    const pose = cameraPose(world, OPEN, YAW_NORTH, 0, 1);
    expect(pose.z).toBeCloseTo(OPEN.z - CAMERA.aimDistance, 5);
    expect(pose.x).toBeCloseTo(OPEN.x + CAMERA.shoulder, 5);
  });

  it('liegt im Übergang zwischen beiden Abständen auf derselben Blicklinie', () => {
    const half = cameraPose(world, OPEN, YAW_NORTH, 0, 0.5);
    expect(half.z).toBeCloseTo(OPEN.z - (CAMERA.distance + CAMERA.aimDistance) / 2, 5);
    expect(half.x).toBeCloseTo(OPEN.x + CAMERA.shoulder, 5);
    expect(half.y).toBeCloseTo(OPEN.y + CAMERA.pivotHeight, 5);
  });

  it('begrenzt den Übergangswert auf 0 bis 1', () => {
    expect(cameraPose(world, OPEN, YAW_NORTH, 0, -3)).toEqual(
      cameraPose(world, OPEN, YAW_NORTH, 0, 0),
    );
    expect(cameraPose(world, OPEN, YAW_NORTH, 0, 7)).toEqual(
      cameraPose(world, OPEN, YAW_NORTH, 0, 1),
    );
  });

  it('bleibt vor einer Wand im Rücken der Figur stehen', () => {
    // Ohne Kollision stünde die Kamera bei z = 6,5 und damit südlich der Wand.
    const pose = cameraPose(world, AT_WALL, YAW_NORTH, 0, 0);
    expect(pose.z).toBeGreaterThan(8.25 + CAMERA.radius - 0.03);
    expect(pose.z).toBeLessThan(AT_WALL.z);
    expect(blocked(AT_WALL, pose)).toBe(false);
    expect(insideGeometry(pose)).toBe(false);
  });

  it('kommt der Figur an der Wand so nah, dass die eigene Figur ausgeblendet wird', () => {
    const squeezed = cameraPose(world, AT_WALL, YAW_NORTH, 0, 0);
    expect(squeezed.pivotDistance).toBeLessThan(HIDE_SELF_DISTANCE);
    const free = cameraPose(world, OPEN, YAW_NORTH, 0, 1);
    expect(free.pivotDistance).toBeGreaterThan(HIDE_SELF_DISTANCE);
  });

  it('bleibt auch im Übergang außerhalb der Wand', () => {
    for (let step = 0; step <= 10; step++) {
      const pose = cameraPose(world, AT_WALL, YAW_NORTH, 0, step / 10);
      expect(blocked(AT_WALL, pose), `Übergang ${step / 10}`).toBe(false);
      expect(insideGeometry(pose), `Übergang ${step / 10}`).toBe(false);
    }
  });

  it('taucht beim Blick nach oben nicht in den Boden', () => {
    const pose = cameraPose(world, OPEN, YAW_NORTH, PITCH_LIMIT, 0);
    expect(pose.y).toBeGreaterThan(CAMERA.radius - 0.03);
    expect(insideGeometry(pose)).toBe(false);
  });

  it('gerät auf langen Wegen durch das ganze Gelände nie in oder hinter Geometrie', () => {
    // Fester Pseudo-Zufall, damit ein Fehlschlag wiederholbar ist.
    let seed = 0x2f6e2b1;
    const random = (): number => {
      seed = (Math.imul(seed, 1103515245) + 12345) >>> 0;
      return seed / 0x100000000;
    };
    let checked = 0;
    let squeezed = 0;
    for (let spawn = 0; spawn < GRAYBOX_LEVEL.spawns.length; spawn++) {
      let state: CharacterState = world.spawnState(spawn);
      let yaw = world.spawnYaw(spawn);
      let moveX = 0;
      let moveZ = 127;
      for (let tick = 0; tick < 600; tick++) {
        if (tick % 45 === 0) {
          yaw = Math.floor(random() * 65536);
          moveX = Math.round((random() * 2 - 1) * 127);
          moveZ = Math.round((random() * 2 - 1) * 127);
        }
        const buttons = (random() < 0.05 ? Button.Jump : 0) | Button.Sprint;
        state = world.step(state, { moveX, moveZ, yaw, buttons });
        if (tick % 3 !== 0) continue;
        // Die Kamera dreht unabhängig von der Laufrichtung.
        const viewYaw = Math.floor(random() * 65536);
        const viewPitch = Math.round((random() * 2 - 1) * PITCH_LIMIT);
        const pose = cameraPose(world, state, viewYaw, viewPitch, random());
        const where = `Spawn ${spawn}, Tick ${tick}, Yaw ${viewYaw}, Pitch ${viewPitch}`;
        expect(blocked(state, pose), where).toBe(false);
        expect(insideGeometry(pose), where).toBe(false);
        expect(pose.pivotDistance, where).toBeLessThanOrEqual(
          Math.hypot(CAMERA.shoulder, CAMERA.distance) + 1e-6,
        );
        checked++;
        if (pose.pivotDistance < 2) squeezed++;
      }
    }
    expect(checked).toBe(GRAYBOX_LEVEL.spawns.length * 200);
    // Der Test wäre wertlos, wenn die Kamera nie an eine Wand gekommen wäre.
    expect(squeezed).toBeGreaterThan(50);
    expect(world.invalidQueries).toBe(0);
  });
});

describe('Übergang beim Zielen', () => {
  it('fährt in der festgelegten Zeit heran und wieder zurück', () => {
    const rig = new CameraRig();
    const far = cameraPose(world, OPEN, YAW_NORTH, 0, 0);
    const near = cameraPose(world, OPEN, YAW_NORTH, 0, 1);
    expect(rig.update(world, OPEN, YAW_NORTH, 0, false, 16)).toEqual(far);
    const half = rig.update(world, OPEN, YAW_NORTH, 0, true, AIM_BLEND_MS / 2);
    expect(half.z).toBeGreaterThan(far.z);
    expect(half.z).toBeLessThan(near.z);
    expect(rig.update(world, OPEN, YAW_NORTH, 0, true, AIM_BLEND_MS)).toEqual(near);
    // Loslassen: zurück auf den normalen Abstand.
    rig.update(world, OPEN, YAW_NORTH, 0, false, AIM_BLEND_MS / 2);
    expect(rig.update(world, OPEN, YAW_NORTH, 0, false, AIM_BLEND_MS)).toEqual(far);
  });

  it('beginnt nach dem Zurücksetzen ohne Übergang', () => {
    const rig = new CameraRig();
    rig.update(world, OPEN, YAW_NORTH, 0, true, AIM_BLEND_MS);
    rig.reset();
    expect(rig.update(world, OPEN, YAW_NORTH, 0, false, 0)).toEqual(
      cameraPose(world, OPEN, YAW_NORTH, 0, 0),
    );
  });

  it('macht bei einer stehenden oder rückwärts laufenden Uhr keinen Sprung', () => {
    const rig = new CameraRig();
    const far = cameraPose(world, OPEN, YAW_NORTH, 0, 0);
    expect(rig.update(world, OPEN, YAW_NORTH, 0, true, 0)).toEqual(far);
    expect(rig.update(world, OPEN, YAW_NORTH, 0, true, -500)).toEqual(far);
    expect(rig.update(world, OPEN, YAW_NORTH, 0, true, Number.NaN)).toEqual(far);
  });
});

describe('Verfolgerkamera', () => {
  it('steht hinter und über dem Fahrzeug und blickt nach unten', () => {
    const vehicle: Vec3 = { x: 30, y: 0, z: 30 };
    const pose = chaseCameraPose(world, vehicle, YAW_NORTH);
    expect(pose.z).toBeLessThan(vehicle.z - 5);
    expect(pose.y).toBeGreaterThan(vehicle.y + 2);
    expect(pose.pitch).toBeLessThan(0);
    expect(pose.pivotDistance).toBeGreaterThan(5);
  });

  it('wird von Wänden nach vorn geschoben und sieht nie durch eine Wand', () => {
    const pose = chaseCameraPose(world, AT_WALL, YAW_NORTH);
    expect(pose.pivotDistance).toBeLessThan(2);
    expect(insideGeometry(pose)).toBe(false);
    expect(pose.pitch).toBeGreaterThanOrEqual(-Math.PI / 3);
  });
});
