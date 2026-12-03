import type { VehicleState } from '@heatrush/protocol';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  NEUTRAL_VEHICLE_INPUT,
  FULL_VEHICLE_MODS,
  SimWorld,
  VEHICLES,
  VEHICLE_COLLISION,
  VEHICLE_LIMITS,
  collideVehicles,
  isValidVehicleState,
  obbsOverlap,
  pushOut,
  speedOf,
  vehicleObb,
  vehicleSpawn,
  type VehicleDef,
  type VehicleModelId,
} from '../src';
import { rng, wallLevel, yawDeg } from './helpers';

// Gelände: Boden mit Oberseite y = 0, Wand mit der Westseite bei x = 5 (x 5..6, z -10..10).
let world: SimWorld;

beforeAll(async () => {
  world = await SimWorld.create(wallLevel());
});

afterAll(() => {
  world.dispose();
});

/** Fahrzeug am Bodenpunkt (x, 0, z) mit Blick yaw (Grad) und Tempo. */
function car(
  x: number,
  z: number,
  yaw = 0,
  velocity: { vx?: number; vz?: number; wy?: number } = {},
): VehicleState {
  return {
    ...vehicleSpawn({ x, y: 0, z }, yawDeg(yaw)),
    vx: Math.fround(velocity.vx ?? 0),
    vz: Math.fround(velocity.vz ?? 0),
    wy: Math.fround(velocity.wy ?? 0),
  };
}

const SEDAN = VEHICLES[2];
const COMPACT = VEHICLES[1];
const TRUCK = VEHICLES[6];
const BARRIER = VEHICLES[7];

/** Impuls m·v in der Ebene. */
const momentum = (state: VehicleState, def: VehicleDef) => [
  def.mass * state.vx,
  def.mass * state.vz,
];

/** Dreht (x, y, z) mit der Lage des Zustands. */
function rotate(state: VehicleState, x: number, y: number, z: number): [number, number, number] {
  const { qx, qy, qz, qw } = state;
  const cx = qy * z - qz * y + qw * x;
  const cy = qz * x - qx * z + qw * y;
  const cz = qx * y - qy * x + qw * z;
  return [x + 2 * (qy * cz - qz * cy), y + 2 * (qz * cx - qx * cz), z + 2 * (qx * cy - qy * cx)];
}

/**
 * Steckt die Karosserie (Quader wie in simulateVehicle) tiefer als tolerance in statischer
 * Geometrie? Geprüft mit dem um tolerance verkleinerten Quader.
 */
function inGeometry(state: VehicleState, def: VehicleDef, tolerance = 0.02): boolean {
  const bottom = def.hull.center.y - def.hull.half.y;
  const [ox, oy, oz] = rotate(state, 0, (bottom + 2 * def.half.y) / 2, 0);
  const hit = world.castBox(
    { x: state.x + ox, y: state.y + oy, z: state.z + oz },
    {
      x: def.half.x - tolerance,
      y: def.half.y - bottom / 2 - tolerance,
      z: def.half.z - tolerance,
    },
    { x: state.qx, y: state.qy, z: state.qz, w: state.qw },
    0,
    -1,
    0,
    1e-3,
  );
  return hit !== null && hit.distance <= 0;
}

describe('collideVehicles: wann es einen Stoß gibt', () => {
  it('ohne Überschneidung im Grundriss: null', () => {
    expect(collideVehicles(car(0, 0), SEDAN, car(1.9, 0), SEDAN)).toBeNull();
    expect(collideVehicles(car(0, 0), SEDAN, car(0, 4.7), SEDAN)).toBeNull();
  });

  it('übereinander (Fahrzeug auf dem Dach): kein seitlicher Stoß', () => {
    const below = car(0, 0);
    const above = { ...car(0.3, 0.5), y: Math.fround(1.6) };
    expect(collideVehicles(below, SEDAN, above, SEDAN)).toBeNull();
    expect(obbsOverlap(vehicleObb(below, SEDAN), vehicleObb(above, SEDAN))).toBe(false);
  });

  it('zwei unbewegliche Fahrzeuge (Sperre gegen Sperre, fixedA und fixedB): null', () => {
    expect(collideVehicles(car(0, 0), BARRIER, car(1, 0), BARRIER)).toBeNull();
    expect(
      collideVehicles(car(0, 0), SEDAN, car(1, 0), SEDAN, { fixedA: true, fixedB: true }),
    ).toBeNull();
  });

  it('ungültige Zustände stoßen nie (NaN, Tempo über der Grenze, kaputte Quaternion)', () => {
    const good = car(0, 0);
    const overlapping = car(1, 0);
    expect(collideVehicles({ ...good, vx: Number.NaN }, SEDAN, overlapping, SEDAN)).toBeNull();
    expect(collideVehicles(good, SEDAN, { ...overlapping, x: Infinity }, SEDAN)).toBeNull();
    expect(collideVehicles({ ...good, vz: 46 }, SEDAN, overlapping, SEDAN)).toBeNull();
    expect(collideVehicles(good, SEDAN, { ...overlapping, qw: 3 }, SEDAN)).toBeNull();
  });

  it('obbsOverlap ist symmetrisch und erkennt gedrehte Quader', () => {
    const a = vehicleObb(car(0, 0, 45), SEDAN);
    const b = vehicleObb(car(2, 2, -45), SEDAN);
    const c = vehicleObb(car(4, 4, 45), SEDAN);
    expect(obbsOverlap(a, b)).toBe(true);
    expect(obbsOverlap(b, a)).toBe(true);
    expect(obbsOverlap(a, c)).toBe(false);
    expect(obbsOverlap(a, { ...b, x: Number.NaN })).toBe(false);
  });
});

describe('collideVehicles: Impuls, Anteil, Grenzen', () => {
  it('Frontalstoß gleich schwerer Fahrzeuge: Impuls bleibt erhalten, Stoßzahl 0,2, je 50 %', () => {
    // Nord gegen Süd, Fronten 10 cm ineinander.
    const a = car(0, 0, 0, { vz: 8 });
    const b = car(0, 4.5, 180, { vz: -8 });
    const result = collideVehicles(a, SEDAN, b, SEDAN);
    expect(result).not.toBeNull();
    const hit = result!;
    expect(hit.nz).toBeCloseTo(1, 6);
    expect(hit.shareA).toBeCloseTo(0.5, 6);
    const before = momentum(a, SEDAN);
    const after = [
      momentum(hit.a, SEDAN)[0]! + momentum(hit.b, SEDAN)[0]!,
      momentum(hit.a, SEDAN)[1]! + momentum(hit.b, SEDAN)[1]!,
    ];
    const total = [before[0]! + momentum(b, SEDAN)[0]!, before[1]! + momentum(b, SEDAN)[1]!];
    expect(after[0]).toBeCloseTo(total[0]!, 1);
    expect(after[1]).toBeCloseTo(total[1]!, 1);
    // Trennen mit 0,2 der Annäherung: 16 m/s aufeinander zu, danach 3,2 m/s auseinander.
    expect(hit.b.vz - hit.a.vz).toBeCloseTo(0.2 * 16, 3);
    expect(hit.impulse).toBeCloseTo(SEDAN.mass * 9.6, 0);
    // Getrennt bis auf den Rest unterhalb von slop.
    expect(hit.b.z - hit.a.z).toBeGreaterThan(4.6 - VEHICLE_COLLISION.slop - 1e-4);
  });

  it('Rammer: Wer allein fährt, trägt 100 % der Annäherung bei; 12 gegen 4 m/s sind 75 %', () => {
    const still = car(0, 4.5, 180);
    const rammer = collideVehicles(car(0, 0, 0, { vz: 10 }), SEDAN, still, SEDAN)!;
    expect(rammer.shareA).toBe(1);
    expect(rammer.shareA).toBeGreaterThanOrEqual(VEHICLE_COLLISION.rammerShare);
    const rammed = collideVehicles(still, SEDAN, car(0, 0, 0, { vz: 10 }), SEDAN)!;
    expect(rammed.shareA).toBe(0);
    const both = collideVehicles(
      car(0, 0, 0, { vz: 12 }),
      SEDAN,
      car(0, 4.5, 180, { vz: -4 }),
      SEDAN,
    )!;
    expect(both.shareA).toBeCloseTo(0.75, 6);
    // Ohne Annäherung (nur Überschneidung, zum Beispiel nach einem Spawn): je 50 %, kein Impuls.
    const resting = collideVehicles(car(0, 0), SEDAN, car(0, 4.0, 180), SEDAN)!;
    expect(resting.shareA).toBe(0.5);
    expect(resting.impulse).toBe(0);
  });

  it('mit 45 m/s frontal (Kompakt gegen Lkw): höchstens 12 m/s Tempo-Änderung, gleicher Impuls', () => {
    const a = car(0, 0, 0, { vz: 44.9 });
    const b = car(0, 5.6, 180, { vz: -44.9 });
    const hit = collideVehicles(a, COMPACT, b, TRUCK)!;
    const dvA = Math.hypot(hit.a.vx - a.vx, hit.a.vz - a.vz);
    const dvB = Math.hypot(hit.b.vx - b.vx, hit.b.vz - b.vz);
    expect(dvA).toBeLessThanOrEqual(VEHICLE_COLLISION.maxDeltaV + 1e-4);
    expect(dvA).toBeGreaterThan(VEHICLE_COLLISION.maxDeltaV - 0.01);
    expect(dvB).toBeLessThan(dvA);
    // Derselbe Impuls auf beiden Seiten.
    expect(COMPACT.mass * dvA).toBeCloseTo(TRUCK.mass * dvB, -1);
    expect(hit.impulse).toBeCloseTo(COMPACT.mass * dvA, -1);
    expect(speedOf(hit.a)).toBeLessThanOrEqual(VEHICLE_LIMITS.hardSpeed);
    expect(speedOf(hit.b)).toBeLessThanOrEqual(VEHICLE_LIMITS.hardSpeed);
  });

  it('Stoß an der Ecke dreht höchstens um 3 rad/s und nie um die Längs- oder Querachse', () => {
    // Seitlicher Treffer am Heck: großer Hebel.
    const a = car(-2.75, 2, 90, { vx: 40 });
    const b = car(0, 0, 0);
    const hit = collideVehicles(a, COMPACT, b, SEDAN)!;
    expect(Math.abs(hit.b.wy - b.wy)).toBeGreaterThan(0.1);
    expect(Math.abs(hit.b.wy - b.wy)).toBeLessThanOrEqual(VEHICLE_COLLISION.maxDeltaW + 1e-4);
    expect(Math.abs(hit.a.wy - a.wy)).toBeLessThanOrEqual(VEHICLE_COLLISION.maxDeltaW + 1e-4);
    expect(hit.b.wx).toBe(0);
    expect(hit.b.wz).toBe(0);
  });

  it('die Sperre (Modell 7) und fixedB bewegen sich nie, der Rammer prallt ab', () => {
    const barrier = car(0, 3.1, 90);
    const a = car(0, 0, 0, { vz: 6 });
    const hit = collideVehicles(a, SEDAN, barrier, BARRIER)!;
    expect(hit.b).toEqual(barrier);
    expect(hit.a.vz).toBeLessThan(0);
    expect(hit.a.z).toBeLessThan(a.z);
    // Ein NPC-Fahrzeug ohne freien Platz wirkt genauso (Entwurf 4.4).
    const npc = car(0, 5.95, 180);
    const blocked = collideVehicles(a, SEDAN, npc, TRUCK, { fixedB: true })!;
    expect(blocked.b).toEqual(npc);
    // Umgekehrt als a: Die Sperre bleibt stehen, das Fahrzeug b weicht.
    const reversed = collideVehicles(barrier, BARRIER, a, SEDAN)!;
    expect(reversed.a).toEqual(barrier);
  });

  it('mit 40 m/s gegen eine Sperre: kommt nie hindurch, steht nach wenigen Ticks', () => {
    // Schritt für Schritt wie im Server: fahren (hier nur Ortsänderung), dann stoßen.
    const barrier = car(0, 10, 90);
    let a = car(0, 0, 0, { vz: 40 });
    for (let tick = 0; tick < 30; tick++) {
      a = { ...a, z: Math.fround(a.z + a.vz / 30), x: Math.fround(a.x + a.vx / 30) };
      const hit = collideVehicles(a, SEDAN, barrier, BARRIER);
      if (hit) a = hit.a;
      expect(a.z).toBeLessThan(barrier.z);
    }
    expect(a.vz).toBeLessThanOrEqual(0);
  });

  it('Trennen nach Massenanteil: der Leichtere weicht mehr', () => {
    const a = car(0, 0);
    const b = car(0, 3.9, 180);
    const hit = collideVehicles(a, COMPACT, b, TRUCK)!;
    const moveA = Math.abs(hit.a.z - a.z);
    const moveB = Math.abs(hit.b.z - b.z);
    expect(moveA).toBeGreaterThan(moveB);
    expect(moveA / moveB).toBeCloseTo(TRUCK.mass / COMPACT.mass, 1);
  });
});

describe('collideVehicles: Trennen gegen Wände (Angriff: Fahrzeug durch eine Wand drücken)', () => {
  it('ein Lkw schiebt einen Kompaktwagen nicht in die Wand: der Lkw weicht stattdessen', () => {
    // Kompaktwagen quer 3 cm vor der Wand (x 5), Lkw steckt 1 m tief in seiner Westseite.
    const half = COMPACT.half.z;
    const small = car(5 - 0.03 - half, 0, 90);
    const truck = car(small.x - half - TRUCK.half.z + 1, 0, 90, { vx: 20 });
    const hit = collideVehicles(truck, TRUCK, small, COMPACT, { world })!;
    expect(inGeometry(hit.b, COMPACT, 0)).toBe(false);
    expect(hit.b.x + half).toBeLessThanOrEqual(5);
    // Ohne world (nur zum Vergleich) landete der Kompaktwagen in der Wand.
    const blind = collideVehicles(truck, TRUCK, small, COMPACT)!;
    expect(inGeometry(blind.b, COMPACT, 0)).toBe(true);
    // Der Lkw ist zurückgewichen.
    expect(hit.a.x).toBeLessThan(truck.x - 0.5);
  });

  it('eingeklemmt zwischen Wand und Sperre: nichts bewegt sich in die Wand', () => {
    const half = COMPACT.half.z;
    const small = car(5 - 0.03 - half, 0, 90);
    const barrier = car(small.x - half - BARRIER.half.x + 0.5, 0, 0);
    const hit = collideVehicles(barrier, BARRIER, small, COMPACT, { world });
    expect(hit).not.toBeNull();
    expect(hit!.a).toEqual(barrier);
    expect(inGeometry(hit!.b, COMPACT, 0)).toBe(false);
  });

  it('30 Fahrzeuge auf einem Haufen an der Wand: kein NaN, kein Tempo über 45 m/s, keine Karosserie in der Wand', () => {
    const next = rng(0x5eed);
    const models: VehicleModelId[] = [];
    let cars: VehicleState[] = [];
    for (let i = 0; i < 30; i++) {
      const model = (1 + Math.floor(next() * 7)) as VehicleModelId;
      models.push(model);
      // Startpunkte frei von der Wand, aber dicht beieinander und kreuz und quer.
      cars.push(car(-9 + next() * 9, -6 + next() * 12, next() * 360));
    }
    let collisions = 0;
    for (let tick = 0; tick < 200; tick++) {
      cars = cars.map((state, i) => {
        const def = VEHICLES[models[i]!];
        if (def.cls === 'barrier') return state;
        const input =
          tick % 40 < 30
            ? { throttle: next() * 2 - 1, steer: next() * 2 - 1, handbrake: next() < 0.2 }
            : NEUTRAL_VEHICLE_INPUT;
        return world.stepVehicle(state, input, def, FULL_VEHICLE_MODS);
      });
      for (let i = 0; i < cars.length; i++) {
        for (let j = i + 1; j < cars.length; j++) {
          const hit = collideVehicles(
            cars[i]!,
            VEHICLES[models[i]!],
            cars[j]!,
            VEHICLES[models[j]!],
            {
              world,
            },
          );
          if (!hit) continue;
          collisions++;
          cars[i] = hit.a;
          cars[j] = hit.b;
        }
      }
      for (let i = 0; i < cars.length; i++) {
        const state = cars[i]!;
        const def = VEHICLES[models[i]!];
        expect(isValidVehicleState(state)).toBe(true);
        expect(speedOf(state)).toBeLessThanOrEqual(VEHICLE_LIMITS.hardSpeed);
        expect(inGeometry(state, def)).toBe(false);
      }
    }
    expect(collisions).toBeGreaterThan(100);
  });
});

describe('collideVehicles: Fuzzing', () => {
  it('20.000 zufällige Paare: gültig, Grenzen eingehalten, Impuls erhalten', () => {
    const next = rng(0xc0111de);
    let hits = 0;
    for (let i = 0; i < 20_000; i++) {
      const modelA = (1 + Math.floor(next() * 7)) as VehicleModelId;
      const modelB = (1 + Math.floor(next() * 7)) as VehicleModelId;
      const defA = VEHICLES[modelA];
      const defB = VEHICLES[modelB];
      const speed = () => (next() * 2 - 1) * 31;
      const a = car(0, 0, next() * 360, { vx: speed(), vz: speed(), wy: (next() * 2 - 1) * 5.9 });
      const b = car(next() * 8 - 4, next() * 8 - 4, next() * 360, {
        vx: speed(),
        vz: speed(),
        wy: (next() * 2 - 1) * 5.9,
      });
      const options = { fixedA: next() < 0.05, fixedB: next() < 0.05 };
      const hit = collideVehicles(a, defA, b, defB, options);
      if (!hit) continue;
      hits++;
      expect(isValidVehicleState(hit.a)).toBe(true);
      expect(isValidVehicleState(hit.b)).toBe(true);
      expect(hit.shareA).toBeGreaterThanOrEqual(0);
      expect(hit.shareA).toBeLessThanOrEqual(1);
      expect(Math.hypot(hit.nx, hit.nz)).toBeCloseTo(1, 5);
      for (const [before, after] of [
        [a, hit.a],
        [b, hit.b],
      ] as const) {
        expect(Math.hypot(after.vx - before.vx, after.vz - before.vz)).toBeLessThanOrEqual(
          VEHICLE_COLLISION.maxDeltaV + 1e-3,
        );
        expect(Math.abs(after.wy - before.wy)).toBeLessThanOrEqual(
          VEHICLE_COLLISION.maxDeltaW + 1e-3,
        );
        expect(after.vy).toBe(before.vy);
      }
      const fixedA = options.fixedA || defA.cls === 'barrier';
      const fixedB = options.fixedB || defB.cls === 'barrier';
      if (fixedA) expect(hit.a).toEqual(a);
      if (fixedB) expect(hit.b).toEqual(b);
      if (!fixedA && !fixedB) {
        // Gleicher Impuls auf beiden Seiten (bis auf die Rundung auf float32).
        const px = defA.mass * (hit.a.vx - a.vx) + defB.mass * (hit.b.vx - b.vx);
        const pz = defA.mass * (hit.a.vz - a.vz) + defB.mass * (hit.b.vz - b.vz);
        expect(Math.abs(px)).toBeLessThan(0.05);
        expect(Math.abs(pz)).toBeLessThan(0.05);
      }
    }
    expect(hits).toBeGreaterThan(3_000);
  });

  it('nahe der harten Grenze: kein Stoß macht ein Fahrzeug schneller als 45 m/s oder 6 rad/s', () => {
    const next = rng(0xfa57);
    for (let i = 0; i < 5_000; i++) {
      const direction = next() * Math.PI * 2;
      const a = car(0, 0, next() * 360, {
        vx: Math.sin(direction) * 44.99,
        vz: Math.cos(direction) * 44.99,
        wy: 5.99,
      });
      const b = car(next() * 6 - 3, next() * 6 - 3, next() * 360, {
        vx: -a.vx,
        vz: -a.vz,
        wy: -5.99,
      });
      const hit = collideVehicles(a, COMPACT, b, COMPACT);
      if (!hit) continue;
      expect(speedOf(hit.a)).toBeLessThanOrEqual(VEHICLE_LIMITS.hardSpeed);
      expect(speedOf(hit.b)).toBeLessThanOrEqual(VEHICLE_LIMITS.hardSpeed);
      expect(Math.abs(hit.a.wy)).toBeLessThanOrEqual(VEHICLE_LIMITS.maxAngular);
      expect(Math.abs(hit.b.wy)).toBeLessThanOrEqual(VEHICLE_LIMITS.maxAngular);
    }
  });
});

describe('pushOut (nur Vorhersage im Client)', () => {
  it('schiebt das eigene Fahrzeug aus einem Hindernis und nimmt das Tempo hinein, ohne Impuls', () => {
    const own = car(0, 0, 0, { vz: 10, vx: 2 });
    const other = vehicleObb(car(0, 4.3, 180), SEDAN);
    const out = pushOut(own, SEDAN, [other]);
    expect(obbsOverlap(vehicleObb(out, SEDAN), other)).toBe(false);
    expect(out.vz).toBeLessThanOrEqual(0);
    expect(out.vx).toBeCloseTo(2, 5);
    // Ohne Überschneidung bleibt der Zustand derselbe.
    expect(pushOut(own, SEDAN, [vehicleObb(car(10, 10), SEDAN)])).toBe(own);
    expect(pushOut(own, SEDAN, [])).toBe(own);
  });

  it('mit world schiebt pushOut nicht durch die Wand', () => {
    const half = COMPACT.half.z;
    const own = car(5 - 0.03 - half, 0, 90);
    const obstacle = vehicleObb(car(own.x - half - SEDAN.half.z + 0.8, 0, 90), SEDAN);
    const out = pushOut(own, COMPACT, [obstacle], world);
    expect(inGeometry(out, COMPACT, 0)).toBe(false);
    expect(inGeometry(pushOut(own, COMPACT, [obstacle]), COMPACT, 0)).toBe(true);
  });

  it('kaputte Hindernisse werden übersprungen', () => {
    const own = car(0, 0);
    const broken = { ...vehicleObb(car(0, 1), SEDAN), qw: Number.NaN };
    expect(pushOut(own, SEDAN, [broken])).toBe(own);
  });
});
