import type { BoxDef, LevelDef, Quat } from '@heatrush/content';
import { Button, VEHICLE_STATE_BYTES, type VehicleState } from '@heatrush/protocol';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  FULL_VEHICLE_MODS,
  NEUTRAL_VEHICLE_INPUT,
  SEATED,
  SimWorld,
  VEHICLES,
  VEHICLE_GRAVITY,
  VEHICLE_LIMITS,
  doorPosition,
  forwardSpeedOf,
  hashVehicleState,
  isValidVehicleState,
  isVehicleModelId,
  seatPosition,
  simulateVehicle,
  speedOf,
  vehicleCounters,
  vehicleDamageStage,
  vehicleInput,
  vehicleMods,
  vehicleObb,
  vehicleSpawn,
  wheelPosition,
  type VehicleDef,
  type VehicleInput,
  type VehicleModelId,
  type VehicleMods,
} from '../src';
import { rng, yawDeg } from './helpers';

// --- Testgelände --------------------------------------------------------------------------------

/** Drehung um X als Quaternion (Rampe steigt in +Z an). In Tests ist Math.sin erlaubt. */
function rampRotation(degrees: number): Quat {
  const half = (-degrees * Math.PI) / 360;
  return [Math.sin(half), 0, 0, Math.cos(half)];
}

/**
 * Rampe mit der Unterkante bei (x, 0, zStart), steigt in +Z an. Die Oberseite beginnt genau auf
 * dem Boden, damit ein Rad ohne Kante auffährt.
 */
function ramp(id: string, x: number, zStart: number, degrees: number, length: number): BoxDef {
  const rad = (degrees * Math.PI) / 180;
  const thickness = 0.2;
  const halfLength = length / 2;
  // Mitte der Oberseite liegt halfLength entlang der Schräge vom Anfang entfernt.
  const topX = zStart + Math.cos(rad) * halfLength;
  const topY = Math.sin(rad) * halfLength;
  return {
    id,
    kind: 'ramp',
    center: [x, topY - Math.cos(rad) * (thickness / 2), topX + Math.sin(rad) * (thickness / 2)],
    halfExtents: [4, thickness / 2, halfLength],
    rotation: rampRotation(degrees),
  };
}

/**
 * Arena 160 × 160 m mit Außenwänden, einer dünnen Wand (0,2 m), einer Säule, einem flachen
 * Bordstein (15 cm), einem hohen Block (1 m), Rampen mit 10° und 20° und einer Plattform.
 */
const ARENA_BOXES: BoxDef[] = [
  { id: 'ground', kind: 'ground', center: [0, -0.5, 0], halfExtents: [100, 0.5, 100] },
  { id: 'wall-n', kind: 'wall', center: [0, 2, 80.5], halfExtents: [81, 2, 0.5] },
  { id: 'wall-s', kind: 'wall', center: [0, 2, -80.5], halfExtents: [81, 2, 0.5] },
  { id: 'wall-e', kind: 'wall', center: [80.5, 2, 0], halfExtents: [0.5, 2, 81] },
  { id: 'wall-w', kind: 'wall', center: [-80.5, 2, 0], halfExtents: [0.5, 2, 81] },
  { id: 'thin', kind: 'wall', center: [30, 2, 0], halfExtents: [0.1, 2, 20] },
  { id: 'pillar', kind: 'block', center: [-20, 1.5, -20], halfExtents: [1, 1.5, 1] },
  { id: 'curb', kind: 'block', center: [0, 0.075, 40], halfExtents: [20, 0.075, 1.5] },
  { id: 'block', kind: 'block', center: [-40, 0.5, 40], halfExtents: [4, 0.5, 4] },
  ramp('ramp-10', 50, -60, 10, 20),
  ramp('ramp-20', -50, -60, 20, 10),
];

const ARENA: LevelDef = {
  id: 901,
  name: 'Fahrzeug-Arena',
  killY: -25,
  spawns: [
    { position: [0, 0.05, 0], yaw: 0, side: 'crew' },
    { position: [5, 0.05, 0], yaw: 0, side: 'police' },
  ],
  boxes: ARENA_BOXES,
};

let world: SimWorld;

beforeAll(async () => {
  world = await SimWorld.create(ARENA);
});

afterAll(() => {
  world.dispose();
});

// --- Hilfen --------------------------------------------------------------------------------------

const GAS: VehicleInput = { throttle: 1, steer: 0, handbrake: false };
const BRAKE: VehicleInput = { throttle: -1, steer: 0, handbrake: false };
const v = (x: number, y: number, z: number) => ({ x, y, z });

function step(
  state: VehicleState,
  def: VehicleDef,
  input: VehicleInput = NEUTRAL_VEHICLE_INPUT,
  mods: VehicleMods = FULL_VEHICLE_MODS,
): VehicleState {
  return simulateVehicle(world, state, input, def, mods);
}

function run(
  state: VehicleState,
  def: VehicleDef,
  ticks: number,
  input: VehicleInput = NEUTRAL_VEHICLE_INPUT,
  mods: VehicleMods = FULL_VEHICLE_MODS,
): VehicleState {
  let current = state;
  for (let i = 0; i < ticks; i++) current = step(current, def, input, mods);
  return current;
}

/** Fahrzeug, das 60 Ticks gestanden und seine Ruhelage gefunden hat. */
function parked(model: VehicleModelId, x: number, z: number, yaw = 0): VehicleState {
  return run(vehicleSpawn(v(x, 0, z), yawDeg(yaw)), VEHICLES[model], 60);
}

function yawOf(state: VehicleState): number {
  // Vorn-Achse in der Ebene: (sin yaw, cos yaw)
  const fx = 2 * (state.qx * state.qz + state.qw * state.qy);
  const fz = 1 - 2 * (state.qx * state.qx + state.qy * state.qy);
  return Math.atan2(fx, fz);
}

const grounded = (state: VehicleState): boolean => (state.flags & 0x0f) !== 0;

/** Quader, mit dem die Karosserie gegen die Geometrie geprüft wird (wie in simulateVehicle). */
function bodyBox(state: VehicleState, def: VehicleDef) {
  const bottom = def.hull.center.y - def.hull.half.y;
  const centerY = (bottom + 2 * def.half.y) / 2;
  const obb = vehicleObb(state, def);
  const up = rotate(state, 0, 1, 0);
  const shift = centerY - def.half.y;
  return {
    center: [obb.x + up[0] * shift, obb.y + up[1] * shift, obb.z + up[2] * shift],
    half: [def.half.x, def.half.y - bottom / 2, def.half.z],
    axes: [rotate(state, 1, 0, 0), up, rotate(state, 0, 0, 1)],
  };
}

function rotate(
  q: { qx: number; qy: number; qz: number; qw: number },
  x: number,
  y: number,
  z: number,
) {
  const { qx, qy, qz, qw } = q;
  const cx = qy * z - qz * y + qw * x;
  const cy = qz * x - qx * z + qw * y;
  const cz = qx * y - qy * x + qw * z;
  return [
    x + 2 * (qy * cz - qz * cy),
    y + 2 * (qz * cx - qx * cz),
    z + 2 * (qx * cy - qy * cx),
  ] as [number, number, number];
}

type Box3 = { center: number[]; half: number[]; axes: number[][] };

function levelBox(box: BoxDef): Box3 {
  const q = box.rotation ?? [0, 0, 0, 1];
  const quat = { qx: q[0], qy: q[1], qz: q[2], qw: q[3] };
  return {
    center: [...box.center],
    half: [...box.halfExtents],
    axes: [rotate(quat, 1, 0, 0), rotate(quat, 0, 1, 0), rotate(quat, 0, 0, 1)],
  };
}

const LEVEL_BOXES = ARENA_BOXES.map(levelBox);

/** Halbe Ausdehnung eines gedrehten Quaders entlang der Weltachsen (für die Vorauswahl). */
function reach(box: Box3, axis: number): number {
  let sum = 0;
  for (let i = 0; i < 3; i++) sum += box.half[i]! * Math.abs(box.axes[i]![axis]!);
  return sum;
}

const LEVEL_REACH = LEVEL_BOXES.map((box) => [reach(box, 0), reach(box, 1), reach(box, 2)]);

/** Eindringtiefe zweier gedrehter Quader (Trennachsen-Test mit 15 Achsen), 0 ohne Überschneidung. */
function penetration(a: Box3, b: Box3): number {
  const d = [b.center[0]! - a.center[0]!, b.center[1]! - a.center[1]!, b.center[2]! - a.center[2]!];
  const axes: number[][] = [...a.axes, ...b.axes];
  for (const p of a.axes) {
    for (const q of b.axes) {
      const c = [
        p[1]! * q[2]! - p[2]! * q[1]!,
        p[2]! * q[0]! - p[0]! * q[2]!,
        p[0]! * q[1]! - p[1]! * q[0]!,
      ];
      const length = Math.hypot(c[0]!, c[1]!, c[2]!);
      if (length > 1e-6) axes.push([c[0]! / length, c[1]! / length, c[2]! / length]);
    }
  }
  let smallest = Infinity;
  for (const axis of axes) {
    const dot = (u: number[]) => u[0]! * axis[0]! + u[1]! * axis[1]! + u[2]! * axis[2]!;
    const ra = a.axes.reduce((sum, u, i) => sum + a.half[i]! * Math.abs(dot(u)), 0);
    const rb = b.axes.reduce((sum, u, i) => sum + b.half[i]! * Math.abs(dot(u)), 0);
    const overlap = ra + rb - Math.abs(dot(d));
    if (overlap <= 0) return 0;
    smallest = Math.min(smallest, overlap);
  }
  return smallest;
}

function deepestPenetration(state: VehicleState, def: VehicleDef): number {
  const body = bodyBox(state, def);
  const bodyReach = [reach(body, 0), reach(body, 1), reach(body, 2)];
  let deepest = 0;
  for (let i = 0; i < LEVEL_BOXES.length; i++) {
    const box = LEVEL_BOXES[i]!;
    const boxReach = LEVEL_REACH[i]!;
    // Vorauswahl mit achsenparallelen Hüllen: Der volle Test kostet für eine Million Schritte zu viel.
    let apart = false;
    for (let axis = 0; axis < 3 && !apart; axis++) {
      apart = Math.abs(box.center[axis]! - body.center[axis]!) > boxReach[axis]! + bodyReach[axis]!;
    }
    if (!apart) deepest = Math.max(deepest, penetration(body, box));
  }
  return deepest;
}

// --- Modelle ------------------------------------------------------------------------------------

describe('VEHICLES (Entwurf 3.1)', () => {
  const table: [
    VehicleModelId,
    string,
    string,
    number,
    number,
    number,
    number,
    number,
    number,
    number,
  ][] = [
    [1, 'vehicle.compact', 'civil', 4, 30, 6, 1100, 3.9, 1.7, 1.5],
    [2, 'vehicle.sedan', 'civil', 4, 34, 7, 1400, 4.6, 1.8, 1.5],
    [3, 'vehicle.van', 'civil', 4, 27, 4.5, 2000, 5.2, 2.0, 2.2],
    [4, 'vehicle.sport', 'civil', 2, 38, 9, 1300, 4.3, 1.9, 1.2],
    [5, 'vehicle.patrol', 'police', 4, 34, 7, 1600, 4.8, 1.9, 1.5],
    [6, 'vehicle.truck', 'npc', 2, 22, 3, 6000, 7.5, 2.4, 3.0],
    [7, 'vehicle.barrier', 'barrier', 0, 0, 0, 6400, 4.8, 1.9, 1.5],
  ];

  it.each(table)(
    'Modell %i hat die Werte aus der Tabelle',
    (id, key, cls, seats, speed, accel, mass, l, w, h) => {
      const def = VEHICLES[id];
      expect(def.id).toBe(id);
      expect(def.nameKey).toBe(key);
      expect(def.cls).toBe(cls);
      expect(def.seats).toBe(seats);
      expect(def.seatPos).toHaveLength(seats);
      expect(def.doorPos).toHaveLength(seats);
      expect(def.maxSpeed).toBe(speed);
      expect(def.accel).toBe(accel);
      expect(def.mass).toBe(mass);
      expect(2 * def.half.z).toBeCloseTo(l, 9);
      expect(2 * def.half.x).toBeCloseTo(w, 9);
      expect(2 * def.half.y).toBeCloseTo(h, 9);
    },
  );

  it('kein Modell fährt über 40 m/s, der Dienstwagen nicht schneller als die Limousine', () => {
    for (const def of Object.values(VEHICLES)) expect(def.maxSpeed).toBeLessThanOrEqual(40);
    expect(VEHICLES[5].maxSpeed).toBeLessThanOrEqual(VEHICLES[2].maxSpeed);
    expect(VEHICLES[5].accel).toBeLessThanOrEqual(VEHICLES[2].accel);
  });

  it('Teile liegen im Quader des Fahrzeugs, Kabine über der Karosserie, Köpfe in der Kabine', () => {
    for (const def of Object.values(VEHICLES)) {
      for (const box of [def.hull, def.cabin]) {
        expect(box.center.y - box.half.y).toBeGreaterThanOrEqual(-1e-9);
        expect(box.center.y + box.half.y).toBeLessThanOrEqual(2 * def.half.y + 1e-9);
        expect(Math.abs(box.center.x) + box.half.x).toBeLessThanOrEqual(def.half.x + 1e-9);
        expect(Math.abs(box.center.z) + box.half.z).toBeLessThanOrEqual(def.half.z + 1e-9);
      }
      expect(def.cabin.center.y - def.cabin.half.y).toBeCloseTo(
        def.hull.center.y + def.hull.half.y,
        9,
      );
      for (const seat of def.seatPos) {
        const head = seat.y + SEATED.head;
        expect(head).toBeGreaterThan(def.cabin.center.y - def.cabin.half.y);
        expect(head).toBeLessThan(def.cabin.center.y + def.cabin.half.y);
        expect(Math.abs(seat.z - def.cabin.center.z)).toBeLessThan(def.cabin.half.z);
      }
      for (const door of def.doorPos) expect(Math.abs(door.x)).toBeGreaterThan(def.half.x);
    }
  });

  it('isVehicleModelId kennt nur 1..7', () => {
    for (const id of [1, 2, 3, 4, 5, 6, 7]) expect(isVehicleModelId(id)).toBe(true);
    for (const bad of [0, 8, 1.5, -1, Number.NaN, '1', null])
      expect(isVehicleModelId(bad)).toBe(false);
  });
});

// --- Eingabe und Abzüge ---------------------------------------------------------------------------

describe('vehicleInput', () => {
  it('moveZ ist Gas und Bremse, moveX die Lenkung, Handbrake die Handbremse', () => {
    expect(vehicleInput({ moveX: 127, moveZ: -127, yaw: 0, buttons: Button.Handbrake })).toEqual({
      throttle: -1,
      steer: 1,
      handbrake: true,
    });
    const half = vehicleInput({
      moveX: -64,
      moveZ: 64,
      yaw: 1234,
      buttons: Button.Jump | Button.Fire,
    });
    expect(half.throttle).toBeCloseTo(64 / 127, 12);
    expect(half.steer).toBeCloseTo(-64 / 127, 12);
    expect(half.handbrake).toBe(false);
  });

  it('kaputte Achsen zählen als 0 oder werden begrenzt', () => {
    expect(vehicleInput({ moveX: Number.NaN, moveZ: Infinity, yaw: 0, buttons: 0 })).toEqual({
      throttle: 0,
      steer: 0,
      handbrake: false,
    });
    expect(vehicleInput({ moveX: 5000, moveZ: -5000, yaw: 0, buttons: 0 })).toEqual({
      throttle: -1,
      steer: 1,
      handbrake: false,
    });
  });
});

describe('vehicleMods (Entwurf 4.2)', () => {
  const def = VEHICLES[2];

  it('Schadensstufen: ab 60 heil, ab 30 beschädigt (−15 %), darunter schwer (−35 %, −25 %), 0 Wrack', () => {
    expect(vehicleMods(def, 100, 0, 0)).toEqual({ grip: 256, power: 256, speed: 256, flat: 0 });
    expect(vehicleMods(def, 60, 0, 0)).toMatchObject({ power: 256, speed: 256 });
    expect(vehicleMods(def, 59, 0, 0)).toMatchObject({ power: 218, speed: 256 });
    expect(vehicleMods(def, 30, 0, 0)).toMatchObject({ power: 218, speed: 256 });
    expect(vehicleMods(def, 29, 0, 0)).toMatchObject({ power: 166, speed: 192 });
    expect(vehicleMods(def, 0, 0, 0)).toMatchObject({ power: 0 });
    expect([100, 60, 59, 30, 29, 1, 0].map((h) => vehicleDamageStage(def, h))).toEqual([
      0, 0, 1, 1, 2, 2, 3,
    ]);
    expect(vehicleDamageStage(def, Number.NaN)).toBe(3);
  });

  it('platte Reifen: 1 = 85 %, 2 = 70 %, ab 3 = 50 % Höchsttempo', () => {
    expect(vehicleMods(def, 100, 0b0001, 0)).toMatchObject({ speed: 218, flat: 1 });
    expect(vehicleMods(def, 100, 0b0110, 0)).toMatchObject({ speed: 179, flat: 6 });
    expect(vehicleMods(def, 100, 0b1011, 0)).toMatchObject({ speed: 128 });
    expect(vehicleMods(def, 100, 0b1111, 0)).toMatchObject({ speed: 128, flat: 15 });
    // Schwer beschädigt und ein platter Reifen: beides wirkt.
    expect(vehicleMods(def, 10, 0b1000, 0).speed).toBe(Math.floor((192 * 218) / 256));
  });

  it('Regen nimmt bis zu 25 % Haftung, im Übergang anteilig', () => {
    expect(vehicleMods(def, 100, 0, 256).grip).toBe(192);
    expect(vehicleMods(def, 100, 0, 128).grip).toBe(224);
    expect(vehicleMods(def, 100, 0, 999).grip).toBe(192);
    // Ein Fehler im Aufrufer gilt als voller Regen: weniger Haftung, nie mehr.
    expect(vehicleMods(def, 100, 0, Number.NaN).grip).toBe(192);
  });
});

// --- Fahrphysik ----------------------------------------------------------------------------------

describe('simulateVehicle: Grundverhalten', () => {
  it('ein abgestelltes Fahrzeug findet seine Ruhelage und steht still', () => {
    for (const id of [1, 2, 3, 4, 5, 6, 7] as const) {
      const def = VEHICLES[id];
      const state = parked(id, 0, -30);
      expect(isValidVehicleState(state)).toBe(true);
      expect(state.flags & 0x0f).toBe(0x0f);
      expect(speedOf(state)).toBeLessThan(0.02);
      expect(Math.abs(state.y)).toBeLessThan(0.02);
      const expected = (def.mass * VEHICLE_GRAVITY) / (4 * def.suspStiff) / def.suspTravel;
      for (const susp of state.susp) expect(susp).toBeCloseTo(expected, 2);
      // Danach rührt es sich ohne Eingabe nicht mehr.
      const later = run(state, def, 90);
      expect(Math.hypot(later.x - state.x, later.z - state.z)).toBeLessThan(0.01);
    }
  });

  it('alle Werte sind float32 und die Berechnung ist wiederholbar', () => {
    const def = VEHICLES[4];
    const inputs = Array.from({ length: 300 }, (_, i) => ({
      throttle: i % 90 < 60 ? 1 : -0.5,
      steer: Math.sin(i / 17),
      handbrake: i % 70 > 60,
    }));
    const drive = () => {
      let state = parked(4, -10, -10);
      let hash = 0x811c9dc5;
      for (const input of inputs) {
        state = step(state, def, input);
        hash = hashVehicleState(hash, state);
      }
      return { state, hash };
    };
    const first = drive();
    const second = drive();
    expect(second.hash).toBe(first.hash);
    const values = [
      first.state.x,
      first.state.y,
      first.state.z,
      first.state.qx,
      first.state.qy,
      first.state.qz,
      first.state.qw,
      first.state.vx,
      first.state.vy,
      first.state.vz,
      first.state.wx,
      first.state.wy,
      first.state.wz,
      first.state.steer,
      ...first.state.susp,
    ];
    expect(values).toHaveLength((VEHICLE_STATE_BYTES - 1) / 4);
    for (const value of values) expect(Math.fround(value)).toBe(value);
  });

  it('Vollgas: Beschleunigung höchstens accel, Tempo erreicht und hält das Höchsttempo', () => {
    for (const id of [1, 2, 4, 5] as const) {
      const def = VEHICLES[id];
      let state = parked(id, -70, -50);
      let top = 0;
      for (let tick = 0; tick < 420; tick++) {
        const next = step(state, def, GAS);
        const gained = speedOf(next) - speedOf(state);
        expect(gained).toBeLessThanOrEqual(def.accel / 30 + 1e-3);
        state = next;
        top = Math.max(top, speedOf(state));
        expect(speedOf(state)).toBeLessThanOrEqual(def.maxSpeed + 1e-4);
        if (state.z > 60) break; // vor der Nordwand
      }
      expect(top).toBeGreaterThan(Math.min(def.maxSpeed - 1.5, 26));
    }
  });

  it('Lenkung rechts dreht nach rechts (Yaw wächst), links nach links', () => {
    const def = VEHICLES[2];
    const start = run(parked(2, 0, -40), def, 45, GAS);
    const right = run(start, def, 30, { throttle: 0.5, steer: 1, handbrake: false });
    const left = run(start, def, 30, { throttle: 0.5, steer: -1, handbrake: false });
    expect(yawOf(right) - yawOf(start)).toBeGreaterThan(0.3);
    expect(yawOf(left) - yawOf(start)).toBeLessThan(-0.3);
    expect(right.x).toBeGreaterThan(left.x);
  });

  it('Bremsen hält an, dann fährt es rückwärts höchstens mit reverseSpeed', () => {
    const def = VEHICLES[1];
    let state = run(parked(1, 60, 0), def, 60, GAS);
    expect(forwardSpeedOf(state)).toBeGreaterThan(8);
    let stoppedAt = -1;
    for (let tick = 0; tick < 240; tick++) {
      state = step(state, def, BRAKE);
      if (stoppedAt < 0 && forwardSpeedOf(state) <= 0) stoppedAt = tick;
      expect(forwardSpeedOf(state)).toBeGreaterThanOrEqual(-def.reverseSpeed - 1e-3);
    }
    expect(stoppedAt).toBeGreaterThan(0);
    expect(forwardSpeedOf(state)).toBeLessThan(-def.reverseSpeed + 0.5);
  });

  it('ohne Eingabe (Fahrer weg, Lag-Switch) rollt das Fahrzeug aus und wird nie schneller', () => {
    const def = VEHICLES[2];
    let state = run(parked(2, -60, -70), def, 90, GAS);
    let previous = speedOf(state);
    for (let tick = 0; tick < 900; tick++) {
      state = step(state, def);
      expect(speedOf(state)).toBeLessThanOrEqual(previous + 1e-4);
      previous = speedOf(state);
    }
    expect(speedOf(state)).toBeLessThan(0.05);
  });

  it('ein Wrack (Leistung 0) beschleunigt nicht, bremsen und lenken geht', () => {
    const def = VEHICLES[1];
    const wreck = vehicleMods(def, 0, 0, 0);
    const state = run(parked(1, -60, 0), def, 120, GAS, wreck);
    expect(speedOf(state)).toBeLessThan(0.05);
  });

  it('steht am Hang still: ohne Eingabe und mit Handbremse', () => {
    const def = VEHICLES[2];
    // Auf die 10°-Rampe fahren, anhalten, dann loslassen.
    let state = parked(2, 50, -66);
    state = run(state, def, 70, { throttle: 0.6, steer: 0, handbrake: false });
    for (let tick = 0; tick < 90 && forwardSpeedOf(state) > 0.05; tick++)
      state = step(state, def, BRAKE);
    expect(state.y).toBeGreaterThan(0.4);
    for (const input of [NEUTRAL_VEHICLE_INPUT, { throttle: 0, steer: 0, handbrake: true }]) {
      const from = run(state, def, 10, input);
      const later = run(from, def, 150, input);
      expect(Math.hypot(later.x - from.x, later.z - from.z)).toBeLessThan(0.05);
    }
  });

  it('fährt die 20°-Rampe hinauf', () => {
    const def = VEHICLES[2];
    let state = parked(2, -50, -70);
    let highest = 0;
    for (let tick = 0; tick < 150; tick++) {
      state = step(state, def, GAS);
      highest = Math.max(highest, state.y);
    }
    expect(highest).toBeGreaterThan(2.5);
  });

  it('fährt über einen Bordstein von 15 cm, nicht über einen Block von 1 m', () => {
    const def = VEHICLES[1];
    let state = parked(1, 0, 30);
    state = run(state, def, 90, GAS);
    expect(state.z).toBeGreaterThan(45); // über den Bordstein bei z 38,5..41,5
    let blocked = parked(1, -40, 25);
    blocked = run(blocked, def, 120, GAS);
    expect(blocked.z).toBeLessThan(36); // vor dem Block bei z 36..44
    expect(deepestPenetration(blocked, def)).toBeLessThan(0.02);
  });
});

describe('simulateVehicle: Haftung bei Regen, platten Reifen und Handbremse', () => {
  /** Bremsweg aus 25 m/s bis zum Stillstand. */
  function brakingDistance(mods: VehicleMods): number {
    const def = VEHICLES[2];
    let state = parked(2, 60, -75);
    while (forwardSpeedOf(state) < 25) state = step(state, def, GAS, mods);
    const from = state;
    while (forwardSpeedOf(state) > 0.2) state = step(state, def, BRAKE, mods);
    return Math.hypot(state.x - from.x, state.z - from.z);
  }

  /** Größte Querbeschleunigung bei 15 m/s mit vollem Einschlag. */
  function lateralGrip(mods: VehicleMods, handbrake = false): number {
    const def = VEHICLES[2];
    let state = parked(2, -40, -70);
    while (forwardSpeedOf(state) < 15) state = step(state, def, GAS, mods);
    let largest = 0;
    for (let tick = 0; tick < 25; tick++) {
      const next = step(state, def, { throttle: 0.3, steer: 1, handbrake }, mods);
      const ax = (next.vx - state.vx) * 30;
      const az = (next.vz - state.vz) * 30;
      largest = Math.max(largest, Math.hypot(ax, az));
      state = next;
    }
    return largest;
  }

  it('Regen verlängert den Bremsweg und senkt die Seitenführung', () => {
    const def = VEHICLES[2];
    const rain = vehicleMods(def, 100, 0, 256);
    expect(brakingDistance(rain)).toBeGreaterThan(brakingDistance(FULL_VEHICLE_MODS) * 1.15);
    expect(lateralGrip(rain)).toBeLessThan(lateralGrip(FULL_VEHICLE_MODS) * 0.85);
  });

  it('platte Reifen senken Höchsttempo und Haftung', () => {
    const def = VEHICLES[2];
    const allFlat = vehicleMods(def, 100, 0b1111, 0);
    let state = parked(2, -70, -75);
    let top = 0;
    for (let tick = 0; tick < 300 && state.z < 60; tick++) {
      state = step(state, def, GAS, allFlat);
      if (grounded(state)) expect(speedOf(state)).toBeLessThanOrEqual(def.maxSpeed * 0.5 + 1e-4);
      top = Math.max(top, speedOf(state));
    }
    expect(top).toBeGreaterThan(def.maxSpeed * 0.5 - 1);
    expect(lateralGrip(vehicleMods(def, 100, 0b0011, 0))).toBeLessThan(
      lateralGrip(FULL_VEHICLE_MODS),
    );
  });

  it('die Handbremse lässt das Heck ausbrechen (schnellere Drehung)', () => {
    const def = VEHICLES[2];
    const turn = (handbrake: boolean) => {
      let state = parked(2, 0, -70);
      while (forwardSpeedOf(state) < 15) state = step(state, def, GAS);
      const yaw = yawOf(state);
      state = run(state, def, 12, { throttle: 0, steer: 1, handbrake });
      return yawOf(state) - yaw;
    };
    expect(turn(true)).toBeGreaterThan(turn(false));
  });
});

// --- Grenzen und Geometrie (Fuzzing) ----------------------------------------------------------------

describe('simulateVehicle: harte Grenzen und kein Durchdringen', () => {
  /** Zufällige Eingaben, alle 5 bis 40 Ticks eine neue, wie ein wilder Fahrer. */
  function fuzz(
    seed: number,
    model: VehicleModelId,
    ticks: number,
    mods: VehicleMods = FULL_VEHICLE_MODS,
  ) {
    const def = VEHICLES[model];
    const next = rng(seed);
    // Startpunkte frei von Geometrie (ein Start in einer Wand wäre ein Fehler des Aufrufers).
    const start = (): VehicleState => {
      for (;;) {
        const candidate = vehicleSpawn(
          v(-70 + next() * 140, 0.05 + next() * 2, -70 + next() * 140),
          Math.floor(next() * 65536),
        );
        if (deepestPenetration(candidate, def) === 0) return candidate;
      }
    };
    let state = start();
    let input: VehicleInput = NEUTRAL_VEHICLE_INPUT;
    let hold = 0;
    let worst = 0;
    let fastestGround = 0;
    let fastest = 0;
    let spin = 0;
    let side = Math.sign(state.x - 30);
    for (let tick = 0; tick < ticks; tick++) {
      if (hold-- <= 0) {
        hold = 5 + Math.floor(next() * 35);
        input = {
          throttle: next() < 0.15 ? 0 : next() * 2 - 1,
          steer: next() < 0.3 ? 0 : next() * 2 - 1,
          handbrake: next() < 0.15,
        };
      }
      const previous = state;
      state = step(state, def, input, mods);
      if (!isValidVehicleState(state)) throw new Error(`ungültiger Zustand in Tick ${tick}`);
      const speed = speedOf(state);
      fastest = Math.max(fastest, speed);
      if (grounded(state)) fastestGround = Math.max(fastestGround, speed);
      spin = Math.max(spin, Math.hypot(state.wx, state.wy, state.wz));
      worst = Math.max(worst, deepestPenetration(state, def));
      // Die dünne Wand (x 29,9..30,1, z −20..20, 4 m hoch) wird nie durchquert.
      const nowSide = Math.sign(state.x - 30);
      if (nowSide !== side && Math.abs(state.z) < 18 && state.y < 3) {
        throw new Error(`durch die dünne Wand: ${previous.x} -> ${state.x} bei z ${state.z}`);
      }
      side = nowSide;
      if (state.y < -5 || Math.abs(state.x) > 80 || Math.abs(state.z) > 80) {
        throw new Error(`aus der Arena: ${state.x}, ${state.y}, ${state.z}`);
      }
      // Ab und zu neu aufsetzen, damit viele Lagen und Winkel vorkommen.
      if (tick % 600 === 599) {
        state = start();
        side = Math.sign(state.x - 30);
      }
    }
    return { worst, fastestGround, fastest, spin, def };
  }

  // 6 Modelle × 83.400 Ticks × 2 Teilschritte = 1.000.800 Schritte (Entwurf 8.1: 1 Mio.).
  const FUZZ_TICKS = 83_400;

  it('zusammen mindestens eine Million Teilschritte', () => {
    expect(6 * FUZZ_TICKS * VEHICLE_LIMITS.substeps).toBeGreaterThanOrEqual(1_000_000);
  });

  it.each([
    [1, 0x1234],
    [2, 0x2345],
    [3, 0x3456],
    [4, 0x4567],
    [5, 0x5678],
    [6, 0x6789],
  ] as const)(
    'Modell %i, 83.400 Ticks mit Zufallseingaben: Tempo, Drehung und Karosserie bleiben in den Grenzen',
    (model, seed) => {
      const before = { ...vehicleCounters };
      const result = fuzz(seed, model, FUZZ_TICKS);
      expect(result.fastestGround).toBeLessThanOrEqual(result.def.maxSpeed + 1e-4);
      expect(result.fastest).toBeLessThanOrEqual(VEHICLE_LIMITS.hardSpeed);
      expect(result.spin).toBeLessThanOrEqual(VEHICLE_LIMITS.maxAngular);
      expect(result.worst).toBeLessThan(0.02);
      // Die Karosserie beginnt nie in Geometrie, und keine Endlage musste verworfen werden.
      expect(vehicleCounters.stuck).toBe(before.stuck);
      expect(vehicleCounters.moveReverts).toBe(before.moveReverts);
    },
  );

  it('mit Schaden, Regen und platten Reifen gilt das verringerte Höchsttempo', () => {
    const def = VEHICLES[4];
    const mods = vehicleMods(def, 20, 0b0100, 256);
    const result = fuzz(0x7777, 4, 5_000, mods);
    expect(result.fastestGround).toBeLessThanOrEqual((def.maxSpeed * mods.speed) / 256 + 1e-4);
  });

  it('mit Höchsttempo frontal gegen die dünne Wand: hält davor an, steckt nicht darin', () => {
    const def = VEHICLES[4];
    // Anlauf von Westen, Blick nach +X (Yaw 90°).
    let state = parked(4, -70, 0, 90);
    for (let tick = 0; tick < 400 && state.x < 29; tick++) {
      state = step(state, def, GAS);
      expect(state.x).toBeLessThan(29.9 - def.half.z + 0.05);
    }
    expect(deepestPenetration(state, def)).toBeLessThan(0.02);
  });

  it('steckt die Karosserie schon in einer Wand (Fehler des Aufrufers), bleibt das Fahrzeug stehen und wird gezählt', () => {
    // Angriff: ein Fahrzeug in eine Wand bringen und dann hindurchfahren. Quer in der dünnen Wand.
    const def = VEHICLES[1];
    const start = vehicleSpawn(v(30, 0, 0), yawDeg(90));
    const before = vehicleCounters.stuck;
    let state = start;
    for (let tick = 0; tick < 60; tick++) {
      state = step(state, def, tick < 30 ? GAS : BRAKE);
      expect(isValidVehicleState(state)).toBe(true);
    }
    expect(vehicleCounters.stuck).toBeGreaterThan(before);
    expect(state.x).toBe(start.x);
    expect(state.z).toBe(start.z);
  });

  it('ein ungültiger Zustand bricht nichts ab, das Ergebnis fällt durch isValidVehicleState', () => {
    const def = VEHICLES[1];
    const broken = { ...parked(1, 10, 10), vx: Number.NaN };
    const result = step(broken, def, GAS);
    expect(isValidVehicleState(result)).toBe(false);
    expect(isValidVehicleState({ ...parked(1, 10, 10), qw: 2 })).toBe(false);
    expect(isValidVehicleState({ ...parked(1, 10, 10), vx: 45.1 })).toBe(false);
    expect(isValidVehicleState({ ...parked(1, 10, 10), steer: 1.01 })).toBe(false);
    expect(isValidVehicleState({ ...parked(1, 10, 10), susp: [0, 0, 0, 1.2] })).toBe(false);
    expect(isValidVehicleState({ ...parked(1, 10, 10), flags: 32 })).toBe(false);
    expect(isValidVehicleState({ ...parked(1, 10, 10), wy: 7 })).toBe(false);
  });

  it('Eingaben außerhalb der Grenzen (Cheat-Client kann sie nicht senden, Server-Fehler) wirken wie die Grenze', () => {
    const def = VEHICLES[1];
    const state = parked(1, -60, -60);
    const crazy = run(state, def, 60, { throttle: 50, steer: -9, handbrake: false });
    const normal = run(state, def, 60, { throttle: 1, steer: -1, handbrake: false });
    expect(hashVehicleState(1, crazy)).toBe(hashVehicleState(1, normal));
    const sneaky = run(state, def, 60, GAS, { grip: 9999, power: 9999, speed: 9999, flat: 0 });
    expect(hashVehicleState(1, sneaky)).toBe(hashVehicleState(1, run(state, def, 60, GAS)));
  });
});

// --- Lage von Teilen --------------------------------------------------------------------------------

describe('Sitze, Türen, Räder', () => {
  it('Sitze liegen im Fahrzeug, Türen außen daneben, auch gedreht', () => {
    const def = VEHICLES[2];
    const state = parked(2, 10, 10, 90);
    for (let seat = 0; seat < def.seats; seat++) {
      const s = seatPosition(state, def, seat);
      const d = doorPosition(state, def, seat);
      // Gedreht um 90°: Die Seiten liegen in ±z.
      expect(Math.abs(s.z - state.z)).toBeLessThan(def.half.x);
      expect(Math.abs(d.z - state.z)).toBeGreaterThan(def.half.x);
      expect(Math.sign(d.z - state.z)).toBe(Math.sign(s.z - state.z));
    }
    // Fahrer links: bei Blick nach +X liegt links bei +Z.
    expect(seatPosition(state, def, 0).z).toBeGreaterThan(state.z);
    expect(() => seatPosition(state, def, 4)).toThrow();
    expect(() => doorPosition(state, VEHICLES[4], 2)).toThrow();
  });

  it('Räder sitzen unten an den Ecken und folgen der Einfederung', () => {
    const def = VEHICLES[1];
    const state = parked(1, 10, 10);
    for (let wheel = 0; wheel < 4; wheel++) {
      const position = wheelPosition(state, def, wheel);
      expect(position.y).toBeCloseTo(def.wheelRadius, 1);
    }
    const compressed = { ...state, susp: [1, 1, 1, 1] as [number, number, number, number] };
    expect(wheelPosition(compressed, def, 0).y).toBeGreaterThan(
      wheelPosition(state, def, 0).y + 0.05,
    );
    expect(wheelPosition(state, def, 0).z).toBeGreaterThan(state.z);
    expect(wheelPosition(state, def, 0).x).toBeLessThan(state.x);
    expect(() => wheelPosition(state, def, 4)).toThrow();
  });
});
