import { PITCH_LIMIT } from '@heatrush/protocol';
import { describe, expect, it } from 'vitest';
import {
  MAX_DEVIATION_ANGLE,
  WEAPONS,
  applyAngles,
  deviate,
  recoilOffset,
  spreadAngle,
  viewDirection,
  type Vec3,
} from '../src/index';
import { rng } from './helpers';

const toRad = (units: number): number => (units / 65536) * Math.PI * 2;
const length = (a: Vec3): number => Math.hypot(a.x, a.y, a.z);
const dot = (a: Vec3, b: Vec3): number => a.x * b.x + a.y * b.y + a.z * b.z;
const angleBetween = (a: Vec3, b: Vec3): number =>
  Math.acos(Math.min(1, dot(a, b) / (length(a) * length(b))));

/** Zwei Achsen senkrecht zu einer Richtung, unabhängig von der Rechnung in aim.ts. */
function planeOf(dir: Vec3): { e1: Vec3; e2: Vec3 } {
  const helper = Math.abs(dir.y) < 0.9 ? { x: 0, y: 1, z: 0 } : { x: 1, y: 0, z: 0 };
  const cross = (a: Vec3, b: Vec3): Vec3 => ({
    x: a.y * b.z - a.z * b.y,
    y: a.z * b.x - a.x * b.z,
    z: a.x * b.y - a.y * b.x,
  });
  const raw = cross(helper, dir);
  const scale = 1 / length(raw);
  const e1 = { x: raw.x * scale, y: raw.y * scale, z: raw.z * scale };
  return { e1, e2: cross(dir, e1) };
}

describe('applyAngles', () => {
  it('lässt Winkel ohne Auslenkung unverändert', () => {
    expect(applyAngles(0, 0, 0, 0)).toEqual({ yaw: 0, pitch: 0 });
    expect(applyAngles(12345, -678, 0, 0)).toEqual({ yaw: 12345, pitch: -678 });
    expect(applyAngles(65535, PITCH_LIMIT, 0, 0)).toEqual({ yaw: 65535, pitch: PITCH_LIMIT });
  });

  it('addiert die Auslenkung', () => {
    expect(applyAngles(1000, 200, 24, 140)).toEqual({ yaw: 1024, pitch: 340 });
    expect(applyAngles(1000, 200, -24, -140)).toEqual({ yaw: 976, pitch: 60 });
  });

  it('lässt den Yaw in beide Richtungen umlaufen', () => {
    expect(applyAngles(65535, 0, 1, 0).yaw).toBe(0);
    expect(applyAngles(65530, 0, 10, 0).yaw).toBe(4);
    expect(applyAngles(0, 0, -1, 0).yaw).toBe(65535);
    expect(applyAngles(5, 0, -10, 0).yaw).toBe(65531);
    expect(applyAngles(0, 0, 65536 * 3 + 7, 0).yaw).toBe(7);
    expect(applyAngles(0, 0, -65536 * 3 - 7, 0).yaw).toBe(65529);
  });

  it('begrenzt den Pitch an der Grenze des Protokolls', () => {
    expect(applyAngles(0, PITCH_LIMIT - 10, 0, 50).pitch).toBe(PITCH_LIMIT);
    expect(applyAngles(0, PITCH_LIMIT, 0, 1).pitch).toBe(PITCH_LIMIT);
    expect(applyAngles(0, -PITCH_LIMIT + 10, 0, -50).pitch).toBe(-PITCH_LIMIT);
    expect(applyAngles(0, 0, 0, 1e9).pitch).toBe(PITCH_LIMIT);
    expect(applyAngles(0, 0, 0, -1e9).pitch).toBe(-PITCH_LIMIT);
    // Der Pitch läuft nie um: Auch der größte Rückstoß kippt den Blick nicht nach hinten.
    expect(applyAngles(0, PITCH_LIMIT, 0, 65536).pitch).toBe(PITCH_LIMIT);
  });

  it('liefert immer ganze Zahlen', () => {
    expect(applyAngles(100.4, 10.4, 0.2, 0.2)).toEqual({ yaw: 101, pitch: 11 });
    expect(applyAngles(100, 10, 0.4, -0.4)).toEqual({ yaw: 100, pitch: 10 });
    const zero = applyAngles(0, -0.2, 0, 0);
    expect(Object.is(zero.pitch, 0)).toBe(true);
  });

  it('behandelt unbrauchbare Werte wie 0', () => {
    expect(applyAngles(NaN, NaN, NaN, NaN)).toEqual({ yaw: 0, pitch: 0 });
    expect(applyAngles(500, 100, NaN, Infinity)).toEqual({ yaw: 500, pitch: 100 });
    expect(applyAngles(Infinity, -Infinity, 3, 4)).toEqual({ yaw: 3, pitch: 4 });
  });

  it('liefert für beliebige Eingaben gültige Protokoll-Winkel (Fuzzing)', () => {
    const next = rng(0xa11ce);
    for (let i = 0; i < 20000; i++) {
      const result = applyAngles(
        (next() - 0.5) * 1e6,
        (next() - 0.5) * 1e5,
        (next() - 0.5) * 1e6,
        (next() - 0.5) * 1e5,
      );
      expect(Number.isInteger(result.yaw)).toBe(true);
      expect(result.yaw).toBeGreaterThanOrEqual(0);
      expect(result.yaw).toBeLessThanOrEqual(65535);
      expect(Number.isInteger(result.pitch)).toBe(true);
      expect(Math.abs(result.pitch)).toBeLessThanOrEqual(PITCH_LIMIT);
    }
  });

  it('ergibt zusammen mit dem Rückstoß die Schussrichtung: höher als der Blick', () => {
    const smg = WEAPONS[2];
    const offset = recoilOffset(smg, 6);
    const aim = applyAngles(8000, 300, offset.yaw, offset.pitch);
    expect(aim).toEqual({ yaw: 8000 + offset.yaw, pitch: 300 + offset.pitch });
    expect(viewDirection(aim.yaw, aim.pitch).y).toBeGreaterThan(viewDirection(8000, 300).y);
  });
});

describe('deviate', () => {
  const FORWARD: Vec3 = { x: 0, y: 0, z: 1 };

  it('lässt die Richtung bei Winkel 0 unverändert', () => {
    expect(deviate(FORWARD, 0, 0.7, 0.3)).toEqual(FORWARD);
    expect(deviate(FORWARD, -50, 0.7, 0.3)).toEqual(FORWARD);
    expect(deviate(FORWARD, NaN, 0.7, 0.3)).toEqual(FORWARD);
    // weniger als eine Einheit ist kein Kegel
    expect(deviate(FORWARD, 0.9, 0.7, 0.3)).toEqual(FORWARD);
  });

  it('trifft mit roll01 = 0 genau die Mitte', () => {
    const result = deviate(FORWARD, 500, 0, 0.42);
    expect(result.x).toBeCloseTo(0, 12);
    expect(result.y).toBeCloseTo(0, 12);
    expect(result.z).toBeCloseTo(1, 12);
  });

  it('liefert immer einen Einheitsvektor, auch aus einer nicht normierten Richtung', () => {
    const next = rng(0x5eed5);
    for (let i = 0; i < 5000; i++) {
      const scale = 0.01 + next() * 50;
      const raw = { x: next() - 0.5, y: next() - 0.5, z: next() - 0.5 };
      const dir = { x: raw.x * scale, y: raw.y * scale, z: raw.z * scale };
      const result = deviate(dir, Math.floor(next() * 1000), next(), next());
      expect(Math.abs(length(result) - 1)).toBeLessThan(1e-12);
    }
    const scaled = deviate({ x: 0, y: 0, z: 25 }, 0, 0, 0);
    expect(scaled).toEqual(FORWARD);
  });

  it('ist deterministisch: gleiche Werte, gleiches Ergebnis', () => {
    const dir = viewDirection(12345, 2000);
    const a = deviate(dir, 520, 0.6180339, 0.1415926);
    const b = deviate(dir, 520, 0.6180339, 0.1415926);
    expect(b).toEqual(a);
    expect(deviate(dir, 520, 0.6180339, 0.1415927)).not.toEqual(a);
    expect(deviate(dir, 520, 0.6180338, 0.1415926)).not.toEqual(a);
  });

  it('bleibt mit 10.000 Schüssen im Kegel und verteilt sie gleichmäßig über die Scheibe', () => {
    for (const [angleUnits, seed, yaw, pitch] of [
      [520, 0x1001, 0, 0],
      [70, 0x2002, 23456, 9000],
      [900, 0x3003, 40000, -15000],
      [8, 0x4004, 5000, PITCH_LIMIT],
    ] as const) {
      const next = rng(seed);
      const dir = viewDirection(yaw, pitch);
      const { e1, e2 } = planeOf(dir);
      const limit = Math.tan(toRad(angleUnits));
      const samples = 10000;
      let inner = 0;
      const quadrants = [0, 0, 0, 0];
      const rings = [0, 0, 0, 0, 0];
      let sumA = 0;
      let sumB = 0;
      let widest = 0;
      for (let i = 0; i < samples; i++) {
        const shot = deviate(dir, angleUnits, next(), next());
        expect(Math.abs(length(shot) - 1)).toBeLessThan(1e-12);
        // nie außerhalb des Kegels
        expect(angleBetween(shot, dir)).toBeLessThanOrEqual(toRad(angleUnits) + 1e-9);
        // Punkt auf der Scheibe in 1 m Entfernung
        const along = dot(shot, dir);
        const a = dot(shot, e1) / along;
        const b = dot(shot, e2) / along;
        const radius = Math.hypot(a, b);
        expect(radius).toBeLessThanOrEqual(limit + 1e-12);
        widest = Math.max(widest, radius);
        // Die innere Scheibe mit halber Fläche hat den Radius limit / Wurzel 2.
        if (radius <= limit / Math.SQRT2) inner++;
        quadrants[(a >= 0 ? 0 : 1) + (b >= 0 ? 0 : 2)]!++;
        // fünf Ringe gleicher Fläche
        rings[Math.min(4, Math.floor(((radius * radius) / (limit * limit)) * 5))]!++;
        sumA += a;
        sumB += b;
      }
      const label = `Kegel ${angleUnits}`;
      // Gleichmäßig über die Fläche: je die Hälfte innen und außen, je ein Viertel pro Quadrant,
      // je ein Fünftel pro Ring. Bei 10.000 Schüssen liegt die Zufallsschwankung unter 2 Punkten.
      expect(inner / samples, label).toBeGreaterThan(0.48);
      expect(inner / samples, label).toBeLessThan(0.52);
      for (const count of quadrants) {
        expect(count / samples, label).toBeGreaterThan(0.23);
        expect(count / samples, label).toBeLessThan(0.27);
      }
      for (const count of rings) {
        expect(count / samples, label).toBeGreaterThan(0.18);
        expect(count / samples, label).toBeLessThan(0.22);
      }
      // kein Drall in eine Richtung und der Kegel wird bis zum Rand genutzt
      expect(Math.abs(sumA / samples), label).toBeLessThan(limit * 0.02);
      expect(Math.abs(sumB / samples), label).toBeLessThan(limit * 0.02);
      expect(widest, label).toBeGreaterThan(limit * 0.99);
    }
  });

  it('lenkt mit roll01 kurz vor 1 fast um den vollen Winkel ab, aber nie darüber', () => {
    const dir = viewDirection(3000, -4000);
    for (const turn of [0, 0.1, 0.25, 0.5, 0.75, 0.999]) {
      const shot = deviate(dir, 640, 0.999999, turn);
      const angle = angleBetween(shot, dir);
      expect(angle).toBeLessThanOrEqual(toRad(640));
      expect(angle).toBeGreaterThan(toRad(640) * 0.999);
    }
  });

  it('dreht die Ablenkung mit turn01 einmal um die Achse', () => {
    const dir = viewDirection(0, 0);
    const { e1, e2 } = planeOf(dir);
    const at = (turn: number): { a: number; b: number } => {
      const shot = deviate(dir, 500, 0.5, turn);
      return { a: dot(shot, e1), b: dot(shot, e2) };
    };
    const zero = at(0);
    const quarter = at(0.25);
    const half = at(0.5);
    const threeQuarters = at(0.75);
    // gegenüberliegende Richtungen heben sich auf, benachbarte stehen senkrecht
    expect(half.a).toBeCloseTo(-zero.a, 9);
    expect(half.b).toBeCloseTo(-zero.b, 9);
    expect(threeQuarters.a).toBeCloseTo(-quarter.a, 9);
    expect(threeQuarters.b).toBeCloseTo(-quarter.b, 9);
    expect(zero.a * quarter.a + zero.b * quarter.b).toBeCloseTo(0, 9);
    expect(Math.hypot(zero.a, zero.b)).toBeCloseTo(Math.hypot(quarter.a, quarter.b), 9);
    expect(Math.hypot(zero.a, zero.b)).toBeGreaterThan(0.01);
  });

  it('bleibt bei steilem Blick stabil, auch senkrecht nach oben und unten', () => {
    const next = rng(0x7e57);
    const axes: Vec3[] = [
      { x: 0, y: 1, z: 0 },
      { x: 0, y: -1, z: 0 },
      { x: 1, y: 0, z: 0 },
      { x: -1, y: 0, z: 0 },
      { x: 0, y: 0, z: -1 },
      viewDirection(100, PITCH_LIMIT),
      viewDirection(100, -PITCH_LIMIT),
      { x: 1e-9, y: 1, z: 1e-9 },
    ];
    for (const dir of axes) {
      for (let i = 0; i < 200; i++) {
        const shot = deviate(dir, 700, next(), next());
        expect(Number.isFinite(shot.x + shot.y + shot.z)).toBe(true);
        expect(Math.abs(length(shot) - 1)).toBeLessThan(1e-12);
        expect(angleBetween(shot, dir)).toBeLessThanOrEqual(toRad(700) + 1e-9);
      }
    }
  });

  it('begrenzt Zufallswerte außerhalb von 0 bis 1 auf den Kegel', () => {
    const dir = viewDirection(20000, 1000);
    for (const roll of [1, 1.5, 100, Infinity]) {
      for (const turn of [-3, 0.3, 1, 7.5, Infinity]) {
        const shot = deviate(dir, 400, roll, turn);
        expect(Number.isFinite(shot.x + shot.y + shot.z)).toBe(true);
        expect(angleBetween(shot, dir)).toBeLessThanOrEqual(toRad(400) + 1e-9);
      }
    }
    // Negative und unbrauchbare Werte ergeben die Mitte, nie einen Punkt außerhalb.
    for (const roll of [-1, -Infinity, NaN]) {
      expect(angleBetween(deviate(dir, 400, roll, 0.3), dir)).toBeLessThan(1e-7);
    }
    expect(angleBetween(deviate(dir, 400, 0.5, NaN), dir)).toBeLessThanOrEqual(toRad(400));
  });

  it('begrenzt unsinnig große Kegel auf 45°', () => {
    expect(MAX_DEVIATION_ANGLE).toBe(8192);
    const dir = viewDirection(0, 0);
    const next = rng(0x4545);
    for (const angle of [8192, 16384, 30000, 65536, 1e12, Infinity]) {
      for (let i = 0; i < 200; i++) {
        const shot = deviate(dir, angle, next(), next());
        expect(Number.isFinite(shot.x + shot.y + shot.z)).toBe(true);
        expect(angleBetween(shot, dir)).toBeLessThanOrEqual(Math.PI / 4 + 1e-9);
      }
    }
  });

  it('gibt eine Richtung ohne Länge unverändert zurück, statt etwas zu erfinden', () => {
    expect(deviate({ x: 0, y: 0, z: 0 }, 500, 0.5, 0.5)).toEqual({ x: 0, y: 0, z: 0 });
    const broken = deviate({ x: NaN, y: 0, z: 1 }, 500, 0.5, 0.5);
    expect(Number.isNaN(broken.x)).toBe(true);
    const infinite = deviate({ x: Infinity, y: 0, z: 0 }, 500, 0.5, 0.5);
    expect(infinite.x).toBe(Infinity);
  });

  it('verändert die übergebene Richtung nicht', () => {
    const dir = Object.freeze({ x: 0.6, y: 0, z: 0.8 });
    deviate(dir, 500, 0.4, 0.9);
    expect(dir).toEqual({ x: 0.6, y: 0, z: 0.8 });
  });

  it('streut mit den Werten jeder Waffe höchstens so weit, wie ihr Fadenkreuz zeigt', () => {
    const next = rng(0xf1f1);
    const dir = viewDirection(777, 333);
    for (const weapon of Object.values(WEAPONS)) {
      for (const burst of [0, 1, 5, 30]) {
        const cone = spreadAngle(weapon, burst);
        for (let i = 0; i < 300; i++) {
          const shot = deviate(dir, cone, next(), next());
          expect(angleBetween(shot, dir)).toBeLessThanOrEqual(toRad(cone) + 1e-9);
        }
      }
    }
  });
});
