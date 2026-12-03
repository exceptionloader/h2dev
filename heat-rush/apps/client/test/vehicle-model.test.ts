import type { RemoteVehicle, VehicleRenderState } from '@heatrush/client-core';
import { SeatFlag, emptyDrive, packVehicleLook, type VehicleRecordState } from '@heatrush/protocol';
import { VEHICLES } from '@heatrush/sim';
import { describe, expect, it } from 'vitest';
import {
  cooldownSeconds,
  damageStage,
  driveHud,
  flatTires,
  kmh,
  modelName,
  nearestDoor,
  nearestSite,
  paintOf,
  vehicleFrames,
  vehicleHint,
  vehiclePoint,
} from '../src/vehicle-model';

const LOOK = (mine: boolean) =>
  packVehicleLook({
    paint: 3,
    siren: false,
    light: false,
    flat: 0,
    damage: 0,
    tier: 0,
    mine,
    seizable: false,
  });

const remote = (id: number, x: number): RemoteVehicle => ({
  id,
  model: 2,
  x,
  y: 0,
  z: 0,
  qx: 0,
  qy: 0,
  qz: 0,
  qw: 1,
  speed: 0,
  steer: 0,
  look: LOOK(false),
  seats: [0, 300, 0, 0],
  tier: 0,
});

describe('Fahranzeige', () => {
  it('zeigt Tempo in km/h und den Zustand in vier Stufen wie der Server', () => {
    expect(kmh(10)).toBe(36);
    expect(kmh(-5)).toBe(18);
    expect(kmh(Number.NaN)).toBe(0);
    expect([100, 60, 59, 30, 29, 1, 0, -3, Number.NaN].map(damageStage)).toEqual([
      0, 0, 1, 1, 2, 2, 3, 3, 3,
    ]);
  });

  it('liest platte Reifen und Sirene nur aus den Bits des Servers', () => {
    expect(flatTires(0b0101)).toEqual([true, false, true, false]);
    expect(flatTires(0xff)).toEqual([true, true, true, true]);
    expect(flatTires(1.5)).toEqual([false, false, false, false]);
    const hud = driveHud(
      { vehicle: 300, seat: 0, model: 5, flags: SeatFlag.Siren },
      { ...emptyDrive(), health: 45, tires: 2 },
      12,
    );
    expect(hud).toMatchObject({ seatKey: 'drive.driver', model: 'vehicle.patrol', stage: 1 });
    expect(hud?.siren).toBe(true);
    expect(hud?.flat).toEqual([false, true, false, false]);
    // Mitfahrer bekommen kein Drive: kein Tempo, kein Zustand.
    const passenger = driveHud({ vehicle: 300, seat: 2, model: 2, flags: 0 }, null, 12);
    expect(passenger).toMatchObject({
      seatKey: 'drive.passenger',
      seat: 3,
      speed: null,
      stage: null,
    });
    expect(driveHud({ vehicle: 0, seat: 0, model: 0, flags: 0 }, null, 0)).toBeNull();
  });

  it('nennt unbekannte Modelle und Lacke nicht falsch', () => {
    expect(modelName(0)).toBeNull();
    expect(modelName(99)).toBeNull();
    expect(modelName(Number.NaN)).toBeNull();
    expect(paintOf(99).key).toBe(paintOf(0).key);
  });

  it('zeigt „Einsteigen“ nur bei Mine, sonst „Kurzschließen“', () => {
    expect(vehicleHint(LOOK(true))).toBe('vehicle.hintEnter');
    expect(vehicleHint(LOOK(false))).toBe('vehicle.hintHotwire');
  });

  it('rundet Abklingzeiten auf ganze Sekunden auf', () => {
    expect(cooldownSeconds(0)).toBe(0);
    expect(cooldownSeconds(1)).toBe(1);
    expect(cooldownSeconds(2700)).toBe(90);
  });
});

describe('Fahrzeuge für die Szene', () => {
  it('nimmt fremde Fahrzeuge interpoliert und das eigene aus der Vorhersage', () => {
    const own: VehicleRenderState = {
      handle: 400,
      model: 5,
      x: 10,
      y: 0,
      z: 0,
      qx: 0,
      qy: 0,
      qz: 0,
      qw: 1,
      speed: 4,
      steer: 0,
      predicted: true,
    };
    const record = { look: LOOK(true), seats: [0, 301, 0, 0] } as unknown as VehicleRecordState;
    const frames = vehicleFrames([remote(300, 0)], own, new Map([[400, record]]));
    expect(frames.map((frame) => frame.id)).toEqual([300, 400]);
    expect(frames[1]).toMatchObject({ x: 10, model: 5, look: LOOK(true), seats: [0, 301, 0, 0] });
    // Ohne Datensatz: leerer Lack, keine Mitfahrer.
    expect(vehicleFrames([], own, new Map())[0]).toMatchObject({ look: 0, seats: [0, 0, 0, 0] });
    expect(vehicleFrames([], null, new Map())).toEqual([]);
  });

  it('dreht Punkte wie der Server und findet die nächste Tür in 2 m', () => {
    // 90° um Y: +Z (vorn) zeigt nach +X.
    const turned = { x: 0, y: 0, z: 0, qx: 0, qy: Math.SQRT1_2, qz: 0, qw: Math.SQRT1_2 };
    const point = vehiclePoint(turned, { x: 0, y: 0, z: 1 });
    expect(point.x).toBeCloseTo(1);
    expect(point.z).toBeCloseTo(0);
    const frame = { ...remote(300, 0), seats: [0, 0, 0, 0] as const };
    const door = VEHICLES[2].doorPos[0]!;
    const near = nearestDoor(frame, { x: door.x - 0.5, y: 0, z: door.z }, 2);
    expect(near?.x).toBeCloseTo(door.x);
    expect(nearestDoor(frame, { x: 40, y: 0, z: 0 }, 2)).toBeNull();
    expect(nearestDoor({ ...frame, model: 7 }, { x: 0, y: 0, z: 0 }, 2)).toBeNull();
  });

  it('wählt die nächste Sperrstelle nur aus der Liste des Servers', () => {
    const sites = [
      { id: 7, x: 200, z: 0, yaw: 0 },
      { id: 9, x: 20, z: 20, yaw: 0 },
    ];
    expect(nearestSite(sites, 0, 0)?.site.id).toBe(9);
    expect(nearestSite(sites, 0, 0)?.distance).toBeCloseTo(Math.hypot(10, 10));
    expect(nearestSite([], 0, 0)).toBeNull();
  });
});
