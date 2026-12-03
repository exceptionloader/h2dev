import { Weather } from '@heatrush/protocol';
import { DAY, HAZE_END, VIEW_RANGE, WEATHER, steadyEnv } from '@heatrush/sim';
import { describe, expect, it } from 'vitest';
import { clockOf, daytimeKey, skyState, weatherKey } from '../src/world/sky';

describe('Himmel aus der Nachricht Env', () => {
  it('ist mittags hell und nachts dunkel, mit Licht erst ab der Dämmerung', () => {
    const noon = skyState(steadyEnv(Weather.Clear, Math.floor(DAY.duskFrom / 2)), 0);
    const night = skyState(steadyEnv(Weather.Clear, DAY.midnight), 0);
    expect(noon.night).toBe(0);
    expect(night.night).toBe(1);
    expect(noon.sunIntensity).toBeGreaterThan(night.sunIntensity * 4);
    expect(noon.sun.y).toBeLessThan(-0.8);
    expect(noon.lights).toBe(false);
    expect(night.lights).toBe(true);
    expect(night.color[2]).toBeLessThan(noon.color[2]);
  });

  it('rechnet die Tageszeit mit dem Tick weiter wie der Server', () => {
    const env = steadyEnv(Weather.Clear, 0, 1000);
    expect(skyState(env, 1000).dayPhase).toBe(0);
    expect(skyState(env, 1000 + DAY.ticks / 2).dayPhase).toBe(32768);
  });

  it('lässt Figuren vor der Sichtweite des Servers ausblenden, die Stadt dahinter dunstig', () => {
    const clear = skyState(steadyEnv(Weather.Clear, 0), 0);
    expect(clear.range).toBe(VIEW_RANGE.clear);
    expect(clear.fogEnd).toBeGreaterThan(HAZE_END * VIEW_RANGE.clear);
    const fog = skyState(steadyEnv(Weather.Fog, 0), 0);
    expect(fog.range).toBe(VIEW_RANGE.fog);
    expect(fog.fogEnd).toBeLessThan(clear.fogEnd);
    expect(fog.fog).toBe(1);
  });

  it('mischt das Wetter über den Übergang, ohne zu springen', () => {
    const env = {
      tick: 0,
      dayPhase: 0,
      weather: Weather.Rain,
      from: Weather.Clear,
      rampLeft: WEATHER.rampTicks,
    };
    const start = skyState(env, 0);
    const middle = skyState(env, WEATHER.rampTicks / 2);
    const end = skyState(env, WEATHER.rampTicks);
    expect(start.rain).toBe(0);
    expect(middle.rain).toBeCloseTo(0.5, 1);
    expect(end.rain).toBe(1);
    expect(middle.range).toBeLessThan(start.range);
    expect(middle.range).toBeGreaterThan(end.range);
  });

  it('nennt Tageszeit, Uhrzeit und Wetter über Schlüssel', () => {
    expect(daytimeKey(0)).toBe('daytime.day');
    expect(daytimeKey(DAY.duskFrom)).toBe('daytime.dusk');
    expect(daytimeKey(DAY.nightFrom)).toBe('daytime.night');
    expect(daytimeKey(DAY.dawnFrom)).toBe('daytime.dawn');
    expect(clockOf(0)).toEqual({ hours: '06', minutes: '00' });
    expect(clockOf(32768)).toEqual({ hours: '18', minutes: '00' });
    expect(weatherKey(Weather.Rain)).toBe('weather.rain');
    expect(weatherKey(Weather.Fog)).toBe('weather.fog');
    expect(weatherKey(Weather.Clear)).toBe('weather.clear');
    expect(weatherKey(99)).toBe('weather.clear');
  });
});
