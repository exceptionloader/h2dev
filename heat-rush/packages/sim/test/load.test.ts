import { GRAYBOX_LEVEL } from '@heatrush/content';
import { Button, CARRY_UNITS_PER_KG, type CharacterState } from '@heatrush/protocol';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  CARRY,
  FULL_SPEED_SCALE,
  MOVE,
  SimWorld,
  loadSpeedScale,
  type SimInput,
  type StepMods,
} from '../src/index';
import { rng, yawDeg } from './helpers';

describe('loadSpeedScale', () => {
  it('ist für jedes Gewicht von 0 bis 6553,5 kg ganzzahlig, in 154..256 und monoton fallend', () => {
    let previous = FULL_SPEED_SCALE;
    for (let weight = 0; weight <= 0xffff; weight++) {
      const scale = loadSpeedScale(weight);
      expect(Number.isInteger(scale)).toBe(true);
      expect(scale).toBeLessThanOrEqual(previous);
      expect(scale).toBeGreaterThanOrEqual(CARRY.minScale);
      previous = scale;
    }
  });

  it('bremst erst über 10 kg und bei 40 kg und mehr auf 60 %', () => {
    expect(CARRY_UNITS_PER_KG).toBe(10);
    expect(loadSpeedScale(0)).toBe(256);
    expect(loadSpeedScale(CARRY.slowFrom)).toBe(256);
    expect(loadSpeedScale(CARRY.slowFrom + 3)).toBe(255);
    expect(loadSpeedScale(250)).toBe(205);
    expect(loadSpeedScale(CARRY.slowFull - 1)).toBe(155);
    expect(loadSpeedScale(CARRY.slowFull)).toBe(CARRY.minScale);
    expect(loadSpeedScale(0xffff)).toBe(CARRY.minScale);
    expect(CARRY.minScale / 256).toBeCloseTo(0.6, 2);
  });

  it('macht aus kaputten Werten nie einen Vorteil', () => {
    for (const weight of [-1, -1e9, Number.NaN, Number.NEGATIVE_INFINITY]) {
      expect(loadSpeedScale(weight)).toBe(FULL_SPEED_SCALE);
    }
    expect(loadSpeedScale(Number.POSITIVE_INFINITY)).toBe(CARRY.minScale);
  });
});

describe('step mit Beute (StepMods)', () => {
  let world: SimWorld;
  let second: SimWorld;

  beforeAll(async () => {
    world = await SimWorld.create(GRAYBOX_LEVEL);
    second = await SimWorld.create(GRAYBOX_LEVEL);
  });

  afterAll(() => {
    world.dispose();
    second.dispose();
  });

  const open: CharacterState = { x: 30, y: 0.02, z: -30, vx: 0, vy: 0, vz: 0, flags: 0 };
  const run = (input: SimInput, mods: StepMods | undefined, ticks: number): CharacterState => {
    let state = open;
    for (let i = 0; i < ticks; i++) state = world.step(state, input, mods);
    return state;
  };
  const forward: SimInput = { moveX: 0, moveZ: 127, yaw: yawDeg(90), buttons: 0 };

  it('läuft ohne mods und mit 256 bitgleich wie bisher', () => {
    const sprint = { ...forward, buttons: Button.Sprint };
    for (const input of [forward, sprint]) {
      expect(run(input, { speedScale: 256 }, 40)).toEqual(run(input, undefined, 40));
    }
  });

  it('skaliert Geh- und Sprinttempo mit dem Faktor', () => {
    const scale = loadSpeedScale(CARRY.slowFull);
    const walking = run(forward, { speedScale: scale }, 30);
    expect(Math.hypot(walking.vx, walking.vz)).toBeCloseTo((MOVE.walkSpeed * scale) / 256, 3);
    const sprinting = run({ ...forward, buttons: Button.Sprint }, { speedScale: scale }, 30);
    expect(Math.hypot(sprinting.vx, sprinting.vz)).toBeCloseTo((MOVE.sprintSpeed * scale) / 256, 3);
  });

  it('wird mit ungültigem Faktor nie schneller als ohne Beute', () => {
    const plain = run({ ...forward, buttons: Button.Sprint }, undefined, 30);
    for (const speedScale of [257, 1000, 255.5, Number.NaN, Number.POSITIVE_INFINITY]) {
      const state = run({ ...forward, buttons: Button.Sprint }, { speedScale }, 30);
      expect(state, String(speedScale)).toEqual(plain);
    }
    // Negative Werte zählen als Stillstand, nicht als Rückwärtslauf.
    const stopped = run(forward, { speedScale: -5 }, 30);
    expect(stopped).toEqual(run(forward, { speedScale: 0 }, 30));
    expect(Math.hypot(stopped.vx, stopped.vz)).toBeLessThan(1e-3);
    expect(Math.abs(stopped.x - open.x)).toBeLessThan(1e-3);
  });

  it('ist deterministisch: zwei Welten liefern mit wechselndem Gewicht bitgleiche Zustände', () => {
    const next = rng(0xbeef);
    let a = world.spawnState(1);
    let b = second.spawnState(1);
    for (let i = 0; i < 1500; i++) {
      const input: SimInput = {
        moveX: Math.floor(next() * 255) - 127,
        moveZ: Math.floor(next() * 255) - 127,
        yaw: Math.floor(next() * 65536),
        buttons: next() < 0.3 ? Button.Sprint : next() < 0.1 ? Button.Jump : 0,
      };
      const mods: StepMods = { speedScale: loadSpeedScale(Math.floor(next() * 600)) };
      const hold = 1 + Math.floor(next() * 10);
      for (let j = 0; j < hold; j++) {
        a = world.step(a, input, mods);
        b = second.step(b, input, mods);
      }
      expect(b).toEqual(a);
    }
  });
});
