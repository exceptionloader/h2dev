import type { VehicleState } from '@heatrush/protocol';
import { describe, expect, it } from 'vitest';
import {
  VEHICLES,
  VehiclePart,
  rayVsVehicle,
  tireHalfWidth,
  vehicleSpawn,
  wheelPosition,
  type VehicleDef,
} from '../src';
import { yawDeg } from './helpers';

const SEDAN = VEHICLES[2];
const v = (x: number, y: number, z: number) => ({ x, y, z });

/** Limousine mit Bodenpunkt (10, 0, 20), Blick nach +Z, Federn in Ruhelage. */
function parked(yaw = 0, susp = 0.4): VehicleState {
  return { ...vehicleSpawn(v(10, 0, 20), yawDeg(yaw)), susp: [susp, susp, susp, susp] };
}

const EAST = v(1, 0, 0);
const WEST = v(-1, 0, 0);

describe('rayVsVehicle: Teile', () => {
  it('Tür auf Höhe der Karosserie: Body, Distanz bis zur Außenseite', () => {
    const state = parked();
    const y = SEDAN.hull.center.y;
    const hit = rayVsVehicle(v(0, y, 20), EAST, state, SEDAN, 50);
    expect(hit).toEqual({ part: VehiclePart.Body, wheel: -1, distance: expect.any(Number) });
    expect(hit!.distance).toBeCloseTo(10 - SEDAN.hull.half.x, 5);
  });

  it('Seitenscheibe auf Höhe der Kabine: Cabin (der Schuss geht durch, Insassen treffbar)', () => {
    const state = parked();
    const hit = rayVsVehicle(
      v(0, SEDAN.cabin.center.y, 20 + SEDAN.cabin.center.z),
      EAST,
      state,
      SEDAN,
      50,
    );
    expect(hit?.part).toBe(VehiclePart.Cabin);
    expect(hit!.distance).toBeCloseTo(10 - SEDAN.cabin.half.x, 5);
  });

  it('tief auf das Vorderrad: Wheel mit Index, links 0, rechts 1, hinten 2 und 3', () => {
    const state = parked();
    for (const wheel of [0, 1, 2, 3]) {
      const center = wheelPosition(state, SEDAN, wheel);
      const fromLeft = wheel % 2 === 0;
      const origin = v(fromLeft ? 0 : 20, center.y, center.z);
      const hit = rayVsVehicle(origin, fromLeft ? EAST : WEST, state, SEDAN, 50);
      expect(hit).not.toBeNull();
      expect(hit!.part).toBe(VehiclePart.Wheel);
      expect(hit!.wheel).toBe(wheel);
      // Außenseite des Reifens liegt weiter außen als die Karosserie.
      const outer = Math.abs(center.x - 10) + tireHalfWidth(SEDAN);
      expect(hit!.distance).toBeCloseTo(10 - outer, 5);
    }
  });

  it('gleich weit: Karosserie vor Kabine (ein Gleichstand hilft nie dem Schützen)', () => {
    // Kabine so breit wie die Karosserie, Schuss genau auf die Gürtellinie.
    const wide: VehicleDef = {
      ...SEDAN,
      cabin: { center: SEDAN.cabin.center, half: { ...SEDAN.cabin.half, x: SEDAN.hull.half.x } },
    };
    const belt = SEDAN.hull.center.y + SEDAN.hull.half.y;
    const hit = rayVsVehicle(v(0, belt, 20 + SEDAN.cabin.center.z), EAST, parked(), wide, 50);
    expect(hit?.part).toBe(VehiclePart.Body);
  });

  it('gedreht um 90°: die Seiten liegen in ±Z', () => {
    const state = parked(90);
    const hit = rayVsVehicle(v(10, SEDAN.hull.center.y, 0), v(0, 0, 1), state, SEDAN, 50);
    expect(hit?.part).toBe(VehiclePart.Body);
    expect(hit!.distance).toBeCloseTo(20 - SEDAN.hull.half.x, 4);
    // Entlang der Längsachse ist es jetzt länger.
    const along = rayVsVehicle(v(0, SEDAN.hull.center.y, 20), EAST, state, SEDAN, 50);
    expect(along!.distance).toBeCloseTo(10 - SEDAN.hull.half.z, 4);
  });

  it('auf der Seite liegend: von oben (Welt) trifft der Schuss das Dach (Kabine)', () => {
    // 90° um die Längsachse gerollt: oben im Fahrzeug zeigt nach -X.
    const s = Math.SQRT1_2;
    const state: VehicleState = {
      ...parked(),
      qx: 0,
      qy: 0,
      qz: Math.fround(s),
      qw: Math.fround(s),
    };
    const roofX = 10 - (SEDAN.cabin.center.y + SEDAN.cabin.half.y);
    const hit = rayVsVehicle(v(0, 0, 20 + SEDAN.cabin.center.z), EAST, state, SEDAN, 50);
    expect(hit?.part).toBe(VehiclePart.Cabin);
    expect(hit!.distance).toBeCloseTo(roofX, 4);
  });

  it('die Einfederung hebt das Rad: ein Streifschuss unten trifft nur das ausgefederte Rad', () => {
    const loose = parked(0, 0);
    const center = wheelPosition(loose, SEDAN, 0);
    const low = center.y - SEDAN.wheelRadius + 0.02;
    const origin = v(0, low, center.z);
    expect(rayVsVehicle(origin, EAST, loose, SEDAN, 50)?.part).toBe(VehiclePart.Wheel);
    const compressed = parked(0, 1);
    expect(rayVsVehicle(origin, EAST, compressed, SEDAN, 50)).toBeNull();
  });
});

describe('rayVsVehicle: daneben und kaputte Werte', () => {
  it('über das Dach, vorbei, zu kurz, weg vom Fahrzeug: null', () => {
    const state = parked();
    expect(rayVsVehicle(v(0, 2 * SEDAN.half.y + 0.05, 20), EAST, state, SEDAN, 50)).toBeNull();
    expect(rayVsVehicle(v(0, 0.8, 20 + SEDAN.half.z + 0.1), EAST, state, SEDAN, 50)).toBeNull();
    expect(rayVsVehicle(v(0, 0.8, 20), EAST, state, SEDAN, 5)).toBeNull();
    expect(rayVsVehicle(v(0, 0.8, 20), WEST, state, SEDAN, 50)).toBeNull();
  });

  it('Ursprung im Fahrzeug: Distanz 0 im Teil, in dem er liegt', () => {
    const state = parked();
    const inCabin = rayVsVehicle(
      v(10, SEDAN.cabin.center.y, 20 + SEDAN.cabin.center.z),
      EAST,
      state,
      SEDAN,
      50,
    );
    expect(inCabin).toEqual({ part: VehiclePart.Cabin, wheel: -1, distance: 0 });
    const inHull = rayVsVehicle(v(10, SEDAN.hull.center.y, 20), EAST, state, SEDAN, 50);
    expect(inHull).toEqual({ part: VehiclePart.Body, wheel: -1, distance: 0 });
  });

  it('NaN, unendliche Werte, kaputte Quaternion, Richtung 0: kein Treffer', () => {
    const state = parked();
    const origin = v(0, SEDAN.hull.center.y, 20);
    expect(rayVsVehicle(v(Number.NaN, 0.8, 20), EAST, state, SEDAN, 50)).toBeNull();
    expect(rayVsVehicle(origin, v(Infinity, 0, 0), state, SEDAN, 50)).toBeNull();
    expect(rayVsVehicle(origin, EAST, { ...state, qw: Number.NaN }, SEDAN, 50)).toBeNull();
    expect(
      rayVsVehicle(origin, EAST, { ...state, qx: 0, qy: 0, qz: 0, qw: 0 }, SEDAN, 50),
    ).toBeNull();
    expect(rayVsVehicle(origin, EAST, { ...state, x: Number.NaN }, SEDAN, 50)).toBeNull();
    expect(rayVsVehicle(origin, v(0, 0, 0), state, SEDAN, 50)).toBeNull();
    expect(rayVsVehicle(origin, EAST, state, SEDAN, Number.NaN)).toBeNull();
    expect(rayVsVehicle(origin, EAST, state, SEDAN, -1)).toBeNull();
  });

  it('jedes Modell: ein Schuss von der Seite auf Türhöhe trifft die Karosserie', () => {
    for (const def of Object.values(VEHICLES)) {
      const state = { ...vehicleSpawn(v(0, 0, 0), 0), susp: [0.4, 0.4, 0.4, 0.4] } as VehicleState;
      const hit = rayVsVehicle(v(-10, def.hull.center.y, def.hull.center.z), EAST, state, def, 50);
      expect(hit?.part).toBe(VehiclePart.Body);
    }
  });
});
