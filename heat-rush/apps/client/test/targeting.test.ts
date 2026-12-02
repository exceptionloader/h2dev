import type { RemoteEntity } from '@heatrush/client-core';
import { GRAYBOX_LEVEL } from '@heatrush/content';
import { PlayerStatus } from '@heatrush/protocol';
import { SimWorld, viewDirection, type Vec3 } from '@heatrush/sim';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { cameraPose } from '../src/camera';
import { INTERACT_RANGE, findTarget } from '../src/targeting';

let world: SimWorld;
beforeAll(async () => {
  world = await SimWorld.create(GRAYBOX_LEVEL);
});
afterAll(() => world.dispose());

const SELF: Vec3 = { x: 30, y: 0.05, z: 30 };
const SELF_ID = 1;
const YAW_NORTH = 0;

function entity(id: number, x: number, z: number, y = 0.05): RemoteEntity {
  return { id, x, y, z, yaw: 32768, pitch: 0, flags: 1, status: PlayerStatus.Alive, look: 0 };
}

/** Ziel unter dem Fadenkreuz, wenn die eigene Figur bei `self` steht und so blickt. */
function target(remotes: RemoteEntity[], self: Vec3 = SELF, yaw = YAW_NORTH, pitch = 0): number {
  const camera = cameraPose(world, self, yaw, pitch, 0);
  return findTarget(world, camera, viewDirection(yaw, pitch), self, remotes, SELF_ID);
}

describe('Ziel für "interagieren"', () => {
  it('ist ohne andere Figuren 0', () => {
    expect(target([])).toBe(0);
  });

  it('ist die Figur unter dem Fadenkreuz in Reichweite', () => {
    // Das Fadenkreuz liegt 0,5 m rechts der eigenen Figur (Schulterkamera).
    expect(target([entity(7, 30.5, 32)])).toBe(7);
  });

  it('ist 0, wenn die Figur weiter als 3 m entfernt steht', () => {
    expect(INTERACT_RANGE).toBe(3);
    expect(target([entity(7, 30.5, 32.9)])).toBe(7);
    expect(target([entity(7, 30.5, 33.4)])).toBe(0);
    expect(target([entity(7, 30.5, 40)])).toBe(0);
  });

  it('ist 0, wenn die Figur neben dem Fadenkreuz steht', () => {
    expect(target([entity(7, 31.5, 32)])).toBe(0);
    expect(target([entity(7, 29.5, 32)])).toBe(0);
  });

  it('nimmt von zwei Figuren die nähere', () => {
    expect(target([entity(8, 30.5, 32.5), entity(7, 30.5, 31.5)])).toBe(7);
    expect(target([entity(7, 30.5, 31.5), entity(8, 30.5, 32.5)])).toBe(7);
  });

  it('zählt keine Figur zwischen Kamera und eigener Figur', () => {
    // Die Kamera steht bei z = 27,8. Diese Figur steht hinter dem Spieler im Bild.
    expect(target([entity(7, 30.5, 29)])).toBe(0);
  });

  it('wählt nie die eigene Figur und keine ungültige ID', () => {
    expect(target([entity(SELF_ID, 30.5, 32)])).toBe(0);
    expect(target([entity(0, 30.5, 32)])).toBe(0);
    expect(target([entity(-3, 30.5, 32)])).toBe(0);
  });

  it('sieht nicht durch eine Wand', () => {
    // Die lange Wand liegt bei z = 8. Spieler südlich davon, Ziel direkt dahinter.
    const south: Vec3 = { x: 16, y: 0.05, z: 7.2 };
    expect(target([entity(7, 16.5, 8.8)], south)).toBe(0);
    // Dieselbe Entfernung ohne Wand dazwischen trifft.
    expect(target([entity(7, 30.5, 31.6)])).toBe(7);
  });

  it('folgt dem vertikalen Blick', () => {
    // Eine Figur auf dem Boden direkt vor den Füßen: geradeaus geht der Blick über sie hinweg,
    // wenn sie tiefer steht. Hier steht sie auf gleicher Höhe und wird nur beim Blick nach oben verfehlt.
    const near = [entity(7, 30.5, 31.5)];
    expect(target(near, SELF, YAW_NORTH, 0)).toBe(7);
    expect(target(near, SELF, YAW_NORTH, 9000)).toBe(0);
  });

  it('trifft in jede Blickrichtung, nicht nur nach Norden', () => {
    // Blick nach Osten (+X): rechts ist dann -Z.
    expect(target([entity(7, 32, 29.5)], SELF, 16384)).toBe(7);
    expect(target([entity(7, 32, 30.5)], SELF, 16384)).toBe(0);
  });
});
