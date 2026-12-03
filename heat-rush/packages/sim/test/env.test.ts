import { DAY_PHASE_UNITS, Weather, packEnv } from '@heatrush/protocol';
import { describe, expect, it } from 'vitest';
import {
  DAY,
  HAZE_END,
  VIEW_RANGE,
  WEATHER,
  dayPhaseAt,
  displayRange,
  fogQ8,
  nightQ8,
  rainQ8,
  steadyEnv,
  viewRangeAt,
  type EnvState,
} from '../src/index';

describe('Tageszeit', () => {
  it('dauert 40 Minuten mit Dämmerung ab Minute 22, Nacht ab 25 und Morgen ab 38', () => {
    expect(DAY.ticks).toBe(40 * 60 * 30);
    const minute = (phase: number): number => (phase / DAY_PHASE_UNITS) * 40;
    expect(minute(DAY.duskFrom)).toBeCloseTo(22, 2);
    expect(minute(DAY.nightFrom)).toBeCloseTo(25, 2);
    expect(minute(DAY.dawnFrom)).toBeCloseTo(38, 2);
  });

  it('rechnet die Tageszeit ab der letzten Nachricht weiter, auch über Mitternacht', () => {
    const env = steadyEnv(Weather.Clear, 0, 1000);
    expect(dayPhaseAt(env, 1000)).toBe(0);
    expect(dayPhaseAt(env, 1000 + DAY.ticks / 2)).toBe(DAY_PHASE_UNITS / 2);
    expect(dayPhaseAt(env, 1000 + DAY.ticks)).toBe(0);
    expect(dayPhaseAt(env, 1000 - DAY.ticks / 4)).toBe((DAY_PHASE_UNITS * 3) / 4);
    const late = steadyEnv(Weather.Clear, 65000, 0);
    expect(dayPhaseAt(late, 900)).toBe((65000 + 819) % DAY_PHASE_UNITS);
    for (let tick = 0; tick < DAY.ticks; tick += 997) {
      const phase = dayPhaseAt(env, tick);
      expect(Number.isInteger(phase) && phase >= 0 && phase < DAY_PHASE_UNITS).toBe(true);
    }
  });

  it('wird stetig dunkel und wieder hell', () => {
    expect(nightQ8(0)).toBe(0);
    expect(nightQ8(DAY.duskFrom - 1)).toBe(0);
    expect(nightQ8(DAY.nightFrom)).toBe(256);
    expect(nightQ8(DAY.dawnFrom - 1)).toBe(256);
    expect(nightQ8(DAY_PHASE_UNITS - 1)).toBeLessThanOrEqual(1);
    let previous = 0;
    for (let phase = DAY.duskFrom; phase <= DAY.nightFrom; phase += 17) {
      const value = nightQ8(phase);
      expect(value).toBeGreaterThanOrEqual(previous);
      expect(value - previous).toBeLessThanOrEqual(2);
      previous = value;
    }
  });
});

describe('Wetter und Sichtweite', () => {
  const ramp = (from: Weather, weather: Weather): EnvState => ({
    tick: 0,
    dayPhase: 0,
    weather,
    from,
    rampLeft: WEATHER.rampTicks,
  });

  it('mischt Regen und Nebel über 900 Ticks', () => {
    const env = ramp(Weather.Clear, Weather.Rain);
    expect(rainQ8(env, 0)).toBe(0);
    expect(rainQ8(env, 450)).toBe(128);
    expect(rainQ8(env, 900)).toBe(256);
    expect(rainQ8(env, 5000)).toBe(256);
    expect(fogQ8(env, 450)).toBe(0);
    const fogToRain = ramp(Weather.Fog, Weather.Rain);
    expect(fogQ8(fogToRain, 450) + rainQ8(fogToRain, 450)).toBe(256);
    expect(rainQ8(steadyEnv(Weather.Rain, 0), 0)).toBe(256);
    expect(WEATHER.rainGripLoss).toBe(64);
  });

  it('schrumpft die Sichtweite stetig von 250 auf 120 m und nachts ohne Licht auf 60 m', () => {
    const env = ramp(Weather.Clear, Weather.Fog);
    expect(viewRangeAt(env, 0, true)).toBe(VIEW_RANGE.clear);
    expect(viewRangeAt(env, 900, true)).toBe(VIEW_RANGE.fog);
    let previous: number = VIEW_RANGE.clear;
    for (let tick = 0; tick <= 900; tick += 9) {
      const range = viewRangeAt(env, tick, true);
      expect(range).toBeLessThanOrEqual(previous);
      expect(previous - range).toBeLessThan(2);
      previous = range;
    }
    const night = steadyEnv(Weather.Clear, DAY.nightFrom + 100);
    expect(viewRangeAt(night, 0, false)).toBe(VIEW_RANGE.nightUnlit);
    expect(viewRangeAt(night, 0, true)).toBe(VIEW_RANGE.clear);
    const dusk = steadyEnv(Weather.Clear, (DAY.duskFrom + DAY.nightFrom) / 2);
    const half = viewRangeAt(dusk, 0, false);
    expect(half).toBeGreaterThan(VIEW_RANGE.nightUnlit);
    expect(half).toBeLessThan(VIEW_RANGE.clear);
  });

  it('stellt 90 % der Sichtweite dar, auch in der alten Form mit dem gepackten Byte', () => {
    const env = steadyEnv(Weather.Rain, 0);
    expect(displayRange(env, 0, true)).toBeCloseTo(HAZE_END * VIEW_RANGE.rain);
    expect(displayRange(packEnv({ weather: Weather.Fog, night: true }))).toBeCloseTo(
      0.9 * VIEW_RANGE.fog,
    );
  });
});
