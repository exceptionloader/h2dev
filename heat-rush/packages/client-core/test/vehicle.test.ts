import type { LevelDef } from '@heatrush/content';
import {
  ANGLE_UNITS_PER_TURN,
  MOVE_AXIS_MAX,
  VEHICLE_TILT_MAX,
  Weather,
  type VehicleState,
} from '@heatrush/protocol';
import {
  SimWorld,
  VEHICLES,
  steadyEnv,
  vehicleInput,
  vehicleMods,
  vehicleSpawn,
  type SimInput,
} from '@heatrush/sim';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  VEHICLE_RECONCILE,
  VehicleInterpolator,
  VehiclePredictor,
  exceeds,
  quaternionAngle,
  vehicleQuaternion,
  type DriveContext,
  type VehicleWorld,
} from '../src/vehicle';

/** Vorhersage und Abgleich des eigenen Fahrzeugs (docs/design/M5.md 6 und 8.4). */

const FLAT: LevelDef = {
  id: 902,
  name: 'Fahrschule',
  killY: -25,
  spawns: [
    { position: [0, 0.05, 0], yaw: 0, side: 'crew' },
    { position: [5, 0.05, 0], yaw: 0, side: 'police' },
  ],
  boxes: [
    { id: 'ground', kind: 'ground', center: [0, -0.5, 0], halfExtents: [200, 0.5, 200] },
    { id: 'wall', kind: 'wall', center: [0, 2, 60], halfExtents: [20, 2, 0.5] },
  ],
};

let world: SimWorld;

beforeAll(async () => {
  world = await SimWorld.create(FLAT);
});

afterAll(() => {
  world.dispose();
});

const MODEL = 1;
const DEF = VEHICLES[MODEL];

function context(overrides: Partial<DriveContext> = {}): DriveContext {
  return {
    model: MODEL,
    health: 100,
    tires: 0,
    env: null,
    obstacles: [],
    control: true,
    stopped: false,
    ...overrides,
  };
}

const GAS: SimInput = { moveX: 0, moveZ: MOVE_AXIS_MAX, yaw: 0, buttons: 0 };
const GAS_RIGHT: SimInput = { moveX: MOVE_AXIS_MAX, moveZ: MOVE_AXIS_MAX, yaw: 0, buttons: 0 };

/** Der Server rechnet wie vehicles.ts: stepVehicle mit vehicleMods, ohne fremde Fahrzeuge. */
function serverStep(state: VehicleState, input: SimInput, health = 100, rain = 0): VehicleState {
  return world.stepVehicle(state, vehicleInput(input), DEF, vehicleMods(DEF, health, 0, rain));
}

function shifted(state: VehicleState, dx: number): VehicleState {
  return { ...state, x: state.x + dx };
}

/** Um die Hochachse gedreht (Grad). */
function turned(state: VehicleState, degrees: number): VehicleState {
  const half = (degrees * Math.PI) / 360;
  const s = Math.sin(half);
  const c = Math.cos(half);
  // (0, s, 0, c) · q
  const { qx, qy, qz, qw } = state;
  return {
    ...state,
    qx: c * qx + s * qz,
    qy: c * qy + s * qw,
    qz: c * qz - s * qx,
    qw: c * qw - s * qy,
  };
}

/** Fährt n Ticks: Client sagt vorher, der Server rechnet dieselben Eingaben. */
function drive(
  predictor: VehiclePredictor,
  start: VehicleState,
  ticks: number,
  input: SimInput,
  firstTick = 1,
): VehicleState[] {
  const server: VehicleState[] = [];
  let state = start;
  for (let i = 0; i < ticks; i++) {
    predictor.advance(firstTick + i, input, context());
    state = serverStep(state, input);
    server.push(state);
  }
  return server;
}

describe('Winkel der Leitung', () => {
  it('kehrt die Rechnung des Servers um: Y(yaw) · X(−pitch) · Z(roll)', () => {
    for (const [yaw, pitch, roll] of [
      [0, 0, 0],
      [16384, 0, 0],
      [40000, 20, -15],
      [12345, -60, 90],
      [65000, 100, 3],
    ] as const) {
      const q = vehicleQuaternion(yaw, pitch, roll);
      // Dieselben Formeln wie quantizeVehicle im Server (apps/game-server/src/net/delta.ts).
      const fx = 2 * (q.x * q.z + q.w * q.y);
      const fy = 2 * (q.y * q.z - q.w * q.x);
      const fz = 1 - 2 * (q.x * q.x + q.y * q.y);
      const ry = 2 * (q.x * q.y + q.w * q.z);
      const uy = 1 - 2 * (q.x * q.x + q.z * q.z);
      const toUnits = VEHICLE_TILT_MAX / (Math.PI / 2);
      const back = Math.round((Math.atan2(fx, fz) / (2 * Math.PI)) * ANGLE_UNITS_PER_TURN) & 0xffff;
      expect(Math.min(Math.abs(back - yaw), 65536 - Math.abs(back - yaw))).toBeLessThanOrEqual(1);
      expect(Math.round(Math.asin(fy) * toUnits)).toBe(pitch);
      expect(Math.round(Math.atan2(ry, uy) * toUnits)).toBe(roll);
    }
  });

  it('Yaw 0 schaut nach +z, ein Viertel nach +x', () => {
    const quarter = vehicleQuaternion(ANGLE_UNITS_PER_TURN / 4, 0, 0);
    const fx = 2 * (quarter.x * quarter.z + quarter.w * quarter.y);
    const fz = 1 - 2 * (quarter.x * quarter.x + quarter.y * quarter.y);
    expect(fx).toBeCloseTo(1, 6);
    expect(fz).toBeCloseTo(0, 6);
    expect(quaternionAngle(vehicleQuaternion(0, 0, 0), { x: 0, y: 0, z: 0, w: 1 })).toBe(0);
  });
});

describe('Vorhersage des eigenen Fahrzeugs', () => {
  it('stimmt ohne Störung mit dem Server überein und korrigiert nie', () => {
    const predictor = new VehiclePredictor(world);
    const start = vehicleSpawn({ x: 0, y: 0, z: 0 }, 0);
    predictor.reconcile(0, 300, start, context(), 0);
    expect(predictor.active).toBe(true);
    let server = start;
    for (let tick = 1; tick <= 300; tick++) {
      const input = tick % 90 < 45 ? GAS : GAS_RIGHT;
      predictor.advance(tick, input, context());
      server = serverStep(server, input);
    }
    // Abgleich am Ende gegen den genauen Zustand des Servers für Tick 300.
    expect(predictor.reconcile(300, 300, server, context(), 1000)).toBe(false);
    expect(predictor.stats.corrections).toBe(0);
    expect(predictor.state).toEqual(server);
  });

  it('gleicht erst ab 10 cm Abweichung ab', () => {
    const predictor = new VehiclePredictor(world);
    const start = vehicleSpawn({ x: 0, y: 0, z: 0 }, 0);
    predictor.reconcile(0, 300, start, context(), 0);
    const server = drive(predictor, start, 20, GAS);
    expect(predictor.reconcile(10, 300, shifted(server[9]!, 0.09), context(), 100)).toBe(false);
    expect(predictor.stats.corrections).toBe(0);
    expect(predictor.reconcile(11, 300, shifted(server[10]!, 0.11), context(), 133)).toBe(true);
    expect(predictor.stats.corrections).toBe(1);
    expect(predictor.stats.maxCorrection).toBeCloseTo(0.11, 5);
    // Nach dem Abgleich rechnet die Vorhersage vom Server-Zustand aus weiter.
    let expected = shifted(server[10]!, 0.11);
    for (let i = 0; i < 9; i++) expected = serverStep(expected, GAS);
    expect(predictor.state).toEqual(expected);
  });

  it('gleicht erst ab 2° Abweichung ab', () => {
    const predictor = new VehiclePredictor(world);
    const start = vehicleSpawn({ x: 0, y: 0, z: 0 }, 0);
    predictor.reconcile(0, 300, start, context(), 0);
    const server = drive(predictor, start, 20, GAS);
    expect(exceeds(server[4]!, turned(server[4]!, 1.9))).toBe(false);
    expect(exceeds(server[4]!, turned(server[4]!, 2.1))).toBe(true);
    expect(predictor.reconcile(5, 300, turned(server[4]!, 1.9), context(), 100)).toBe(false);
    expect(predictor.reconcile(6, 300, turned(server[5]!, 2.1), context(), 133)).toBe(true);
    expect(predictor.stats.corrections).toBe(1);
  });

  it('rechnet in einem Abgleich höchstens 30 Ticks neu', () => {
    const start = vehicleSpawn({ x: 0, y: 0, z: 0 }, 0);
    let calls = 0;
    const counting: VehicleWorld = {
      stepVehicle: (...args) => {
        calls++;
        return world.stepVehicle(...args);
      },
      hasTile: (tx, tz) => world.hasTile(tx, tz),
      raycast: (...args) => world.raycast(...args),
      castBox: (...args) => world.castBox(...args),
      level: world.level,
    };
    const watched = new VehiclePredictor(counting);
    watched.reconcile(0, 300, start, context(), 0);
    const server = drive(watched, start, 60, GAS);
    calls = 0;
    // Der Snapshot für Tick 5 ist falsch, 55 Ticks sind offen: nur die jüngsten 30 zählen.
    expect(watched.reconcile(5, 300, shifted(server[4]!, 1), context(), 200)).toBe(true);
    expect(calls).toBe(VEHICLE_RECONCILE.maxReplayTicks);
    expect(watched.stats.maxReplay).toBe(VEHICLE_RECONCILE.maxReplayTicks);
  });

  it('blendet den Fehler über 120 ms aus und springt bei großen Fehlern', () => {
    const predictor = new VehiclePredictor(world);
    const start = vehicleSpawn({ x: 0, y: 0, z: 0 }, 0);
    predictor.reconcile(0, 300, start, context(), 0);
    const server = drive(predictor, start, 10, GAS);
    const before = predictor.render(1, 1000)!;
    predictor.reconcile(5, 300, shifted(server[4]!, 0.5), context(), 1000);
    const now = predictor.render(1, 1000)!;
    // Im Moment des Abgleichs sieht man noch die alte Stelle.
    expect(now.x).toBeCloseTo(before.x, 5);
    const half = predictor.render(1, 1060)!;
    expect(half.x).toBeGreaterThan(before.x + 0.2);
    expect(half.x).toBeLessThan(before.x + 0.3);
    const done = predictor.render(1, 1120)!;
    expect(done.x).toBeCloseTo(predictor.state!.x, 6);

    // 6 m daneben (Bergung): sofort an der neuen Stelle.
    const far = drive(predictor, server[9]!, 5, GAS, 11);
    predictor.reconcile(12, 300, shifted(far[1]!, 6), context(), 2000);
    expect(predictor.render(1, 2000)!.x).toBeCloseTo(predictor.state!.x, 6);
  });

  it('pausiert ohne Kachel unter dem Fahrzeug und zeigt den Server-Zustand (tile_miss)', () => {
    const missing: VehicleWorld = {
      stepVehicle: (...args) => world.stepVehicle(...args),
      hasTile: () => false,
      raycast: (...args) => world.raycast(...args),
      castBox: (...args) => world.castBox(...args),
      level: world.level,
    };
    const predictor = new VehiclePredictor(missing);
    const start = { ...vehicleSpawn({ x: 0, y: 0, z: 0 }, 0), vz: 10 };
    predictor.reconcile(0, 300, start, context(), 0);
    predictor.advance(1, GAS, context());
    predictor.advance(2, GAS, context());
    expect(predictor.stats.tileMisses).toBe(2);
    const shown = predictor.render(1, 100)!;
    expect(shown.predicted).toBe(false);
    expect(shown.z).toBe(start.z);
    // Der nächste Snapshot wird übernommen, ohne als Korrektur zu zählen.
    const next = { ...start, z: 0.33 };
    expect(predictor.reconcile(1, 300, next, context(), 133)).toBe(true);
    expect(predictor.stats.corrections).toBe(0);
    // Der Übergang zum neuen Server-Zustand ist nach 120 ms abgeschlossen.
    expect(predictor.render(1, 133 + VEHICLE_RECONCILE.blendMs)!.z).toBe(0.33);
    expect(predictor.render(1, 133 + VEHICLE_RECONCILE.blendMs)!.predicted).toBe(false);
  });

  it('übernimmt beim Einsteigen den Server-Zustand und rechnet die schon gesendeten Ticks nach', () => {
    const predictor = new VehiclePredictor(world);
    // Zu Fuß: Eingaben werden gemerkt, aber nichts vorhergesagt.
    for (let tick = 1; tick <= 8; tick++) predictor.advance(tick, GAS, context());
    expect(predictor.active).toBe(false);
    expect(predictor.render(0, 0)).toBeNull();
    const start = vehicleSpawn({ x: 5, y: 0, z: 5 }, 0);
    // Snapshot 3 meldet den Sitz: Die Ticks 4..8 sind schon gesendet.
    expect(predictor.reconcile(3, 301, start, context(), 100)).toBe(true);
    let expected = start;
    for (let i = 0; i < 5; i++) expected = serverStep(expected, GAS);
    expect(predictor.state).toEqual(expected);
    expect(predictor.vehicle).toBe(301);
    expect(predictor.stats.corrections).toBe(0);
    // Aussteigen beendet die Vorhersage.
    predictor.reconcile(4, 0, null, context(), 133);
    expect(predictor.active).toBe(false);
  });

  it('rechnet mit Regen und Schaden wie der Server', () => {
    const predictor = new VehiclePredictor(world);
    const start = vehicleSpawn({ x: 0, y: 0, z: 0 }, 0);
    const env = steadyEnv(Weather.Rain, 0, 0);
    const wet = context({ env, health: 40, tires: 0 });
    predictor.reconcile(0, 300, start, wet, 0);
    let server = start;
    for (let tick = 1; tick <= 60; tick++) {
      predictor.advance(tick, GAS_RIGHT, wet);
      server = serverStep(server, GAS_RIGHT, 40, 256);
    }
    expect(predictor.reconcile(60, 300, server, wet, 2000)).toBe(false);
  });

  it('nimmt einer Figur ohne Kontrolle die Eingabe (das Fahrzeug rollt aus)', () => {
    const predictor = new VehiclePredictor(world);
    const start = { ...vehicleSpawn({ x: 0, y: 0, z: 0 }, 0), vz: 8 };
    predictor.reconcile(0, 300, start, context(), 0);
    let server = start;
    for (let tick = 1; tick <= 30; tick++) {
      predictor.advance(tick, GAS, context({ control: false }));
      server = world.stepVehicle(
        server,
        { throttle: 0, steer: 0, handbrake: false },
        DEF,
        vehicleMods(DEF, 100, 0, 0),
      );
    }
    expect(predictor.state).toEqual(server);
  });
});

describe('Fremde Fahrzeuge', () => {
  it('interpoliert zwischen Ständen und zeigt volle Datensätze sofort', () => {
    const tracks = new VehicleInterpolator();
    const base = {
      model: 1,
      x: 0,
      y: 0,
      z: 0,
      yaw: 0,
      pitch: 0,
      roll: 0,
      speed: 10,
      steer: 0,
      look: 0,
      seats: [0, 0, 0, 0] as [number, number, number, number],
    };
    tracks.push(10, [], [{ handle: 400, state: base, full: true }]);
    tracks.push(11, [], [{ handle: 400, state: { ...base, z: 64, yaw: 1000 }, full: false }]);
    const [middle] = tracks.sample(10.5 + 3);
    expect(middle!.z).toBeCloseTo(0.5, 6);
    expect(middle!.speed).toBe(5);
    const [moved] = tracks.sample(20);
    expect(moved!.z).toBe(1);
    tracks.push(12, [400], []);
    expect(tracks.sample(20)).toEqual([]);
  });
});
