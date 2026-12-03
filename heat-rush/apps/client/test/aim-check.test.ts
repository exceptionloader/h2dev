import type { RemoteEntity } from '@heatrush/client-core';
import { GRAYBOX_LEVEL } from '@heatrush/content';
import { LootTier, PlayerStatus, packLook } from '@heatrush/protocol';
import {
  CAMERA,
  SimWorld,
  WEAPONS,
  WeaponId,
  applyAngles,
  cameraPosition,
  muzzlePosition,
  recoilOffset,
  viewDirection,
  type Vec3,
} from '@heatrush/sim';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { traceAim } from '../src/aim-check';

let world: SimWorld;
beforeAll(async () => {
  world = await SimWorld.create(GRAYBOX_LEVEL);
});
afterAll(() => world.dispose());

const NORTH = 0;
const NO_RECOIL = { yaw: 0, pitch: 0 };
/** Freie Fläche, Blick nach Norden bis zur Außenwand (z 59,5). */
const OPEN: Vec3 = { x: 30, y: 0.05, z: 30 };
/**
 * Hinter dem Ostende der langen Wand (x 8 bis 24, z 7,75 bis 8,25): Die Kamera sitzt 0,5 m rechts
 * und sieht an der Wand vorbei, die Mündung (0,25 m rechts) liegt noch hinter ihr.
 */
const CORNER: Vec3 = { x: 23.6, y: 0.05, z: 6 };
/** So dicht vor der langen Wand, dass die Mündung in ihr steckt. */
const MUZZLE_IN_WALL: Vec3 = { x: 16, y: 0.05, z: 7.4 };

function body(id: number, x: number, z: number): RemoteEntity {
  return {
    id,
    x,
    y: 0.05,
    z,
    yaw: 32768,
    pitch: 0,
    flags: 0,
    status: PlayerStatus.Alive,
    // Protokoll 3: Die Seite ist kein Feld mehr, Polizei erkennt man an der Uniform (ab 32).
    look: packLook({ weapon: 0, outfit: 32, loot: LootTier.None, hot: false, heat: 0 }),
    activity: 0,
    left: 0,
    tier: 0,
  };
}

describe('Fadenkreuz: blockierte Schussbahn', () => {
  it('ist im Freien frei und zielt auf die Wand, die die Kamera sieht', () => {
    const trace = traceAim(world, OPEN, NORTH, 0, NO_RECOIL, false, [], 1);
    expect(trace.blocked).toBe(false);
    expect(trace.blockPoint).toBeNull();
    expect(trace.aimPoint.z).toBeCloseTo(59.5, 1);
  });

  it('meldet eine Ecke, an der die Kamera vorbeisieht, die Mündung aber nicht', () => {
    const trace = traceAim(world, CORNER, NORTH, 0, NO_RECOIL, false, [], 1);
    expect(trace.camera.x).toBeGreaterThan(24);
    expect(trace.muzzle.x).toBeLessThan(24);
    expect(trace.aimPoint.z).toBeGreaterThan(50);
    expect(trace.blocked).toBe(true);
    expect(trace.blockPoint!.z).toBeCloseTo(7.75, 2);
  });

  it('meldet eine Mündung in der Wand (Schuss träfe die Wand direkt vor der Figur)', () => {
    const trace = traceAim(world, MUZZLE_IN_WALL, NORTH, 0, NO_RECOIL, false, [], 1);
    expect(trace.blocked).toBe(true);
    expect(trace.blockPoint!.z).toBeLessThan(8);
  });

  it('zielt auf eine Figur vor der Wand und ignoriert die eigene', () => {
    // Genau unter dem Fadenkreuz: Die Kamera sitzt 0,5 m rechts der eigenen Figur.
    const target = body(5, OPEN.x + CAMERA.shoulder, OPEN.z + 10);
    const own = body(1, OPEN.x, OPEN.z);
    const trace = traceAim(world, OPEN, NORTH, 0, NO_RECOIL, false, [own, target], 1);
    expect(trace.aimPoint.z).toBeGreaterThan(OPEN.z + 9.5);
    expect(trace.aimPoint.z).toBeLessThan(OPEN.z + 10);
    expect(trace.blocked).toBe(false);
  });

  it('rechnet Kamera, Blick und Mündung wie der Server, mit Rückstoß', () => {
    const recoil = recoilOffset(WEAPONS[WeaponId.Smg], 4);
    const yaw = 1234;
    const pitch = -300;
    const trace = traceAim(world, OPEN, yaw, pitch, recoil, true, [], 1);
    const aim = applyAngles(yaw, pitch, recoil.yaw, recoil.pitch);
    expect(trace.camera).toEqual(cameraPosition(world, OPEN, aim.yaw, aim.pitch, true));
    expect(trace.dir).toEqual(viewDirection(aim.yaw, aim.pitch));
    // Die Mündung folgt der Figur (Blick aus der Eingabe), nicht dem Rückstoß.
    expect(trace.muzzle).toEqual(muzzlePosition(OPEN, yaw));
    expect(trace.dir.y).toBeGreaterThan(viewDirection(yaw, pitch).y);
  });
});
