import type { ZoneDef } from '@heatrush/content';
import {
  DAY_PHASE_UNITS,
  WEATHER_RAMP_TICKS,
  Weather,
  unpackEnv,
  type EnvMessage,
} from '@heatrush/protocol';
import type { Vec3 } from './vec';

/**
 * Sichtweiten in Metern (Prompt 8.2 Punkt 1). Jenseits davon überträgt der Server eine Figur
 * nicht: "Fullbright" oder "No Fog" im Client zeigen dort nichts, weil nichts ankommt.
 * nightUnlit gilt nachts für Figuren außerhalb beleuchteter Zonen, die nicht gerade schießen.
 */
export const VIEW_RANGE = Object.freeze({
  clear: 250,
  rain: 120,
  fog: 120,
  nightUnlit: 60,
});

/** Der Client blendet zwischen diesen Anteilen der Übertragungsdistanz in Dunst aus. */
export const HAZE_START = 0.8;
export const HAZE_END = 0.9;

/**
 * Tageszeit (seit M5, Prompt Kapitel 5): Ein Tag dauert 72.000 Ticks (40 Minuten). dayPhase
 * zählt 65.536 Einheiten pro Tag ab dem Morgen. Dämmerung ab 55 % (Minute 22), Nacht ab 62,5 %
 * (Minute 25), Morgen ab 95 % (Minute 38).
 */
export const DAY = Object.freeze({
  ticks: 72000,
  duskFrom: 36045,
  nightFrom: 40960,
  dawnFrom: 62259,
  /** Mitte der Nacht: Startwert für einen Shard, der in der Nacht beginnen soll (Tests, M3-Level). */
  midnight: 51609,
});

/** Wetter-Übergang in Ticks und Haftungsverlust bei Regen in Q8 (64 = 25 %). */
export const WEATHER = Object.freeze({
  rampTicks: WEATHER_RAMP_TICKS,
  rainGripLoss: 64,
});

/**
 * Umgebung wie in der Nachricht Env (seit Protokoll 5): Tageszeit und Wetter beim Tick tick.
 * Zwischen zwei Nachrichten rechnen Server und Client mit denselben Funktionen weiter.
 */
export type EnvState = Omit<EnvMessage, 'type'>;

const Q8 = 256;

function mod(value: number, by: number): number {
  const rest = value % by;
  return rest < 0 ? rest + by : rest;
}

/** Tageszeit beim Tick tick, ganzzahlig 0..65535. Ältere Ticks rechnen rückwärts. */
export function dayPhaseAt(env: EnvState, tick: number): number {
  const elapsed = tick - env.tick;
  return mod(env.dayPhase + Math.floor((elapsed * DAY_PHASE_UNITS) / DAY.ticks), DAY_PHASE_UNITS);
}

/** Wie dunkel es ist, in Q8: 0 am Tag, 256 in der Nacht, linear über Dämmerung und Morgen. */
export function nightQ8(dayPhase: number): number {
  const phase = mod(Math.floor(dayPhase), DAY_PHASE_UNITS);
  if (phase < DAY.duskFrom) return 0;
  if (phase < DAY.nightFrom) {
    return Math.floor(((phase - DAY.duskFrom) * Q8) / (DAY.nightFrom - DAY.duskFrom));
  }
  if (phase < DAY.dawnFrom) return Q8;
  return Q8 - Math.floor(((phase - DAY.dawnFrom) * Q8) / (DAY_PHASE_UNITS - DAY.dawnFrom));
}

/** Anteil des neuen Wetters beim Tick tick in Q8 (256 = Übergang fertig). */
function weatherBlendQ8(env: EnvState, tick: number): number {
  const left = Math.max(0, Math.min(WEATHER.rampTicks, env.rampLeft - (tick - env.tick)));
  if (left <= 0) return Q8;
  return Math.floor(((WEATHER.rampTicks - left) * Q8) / WEATHER.rampTicks);
}

function weatherShareQ8(env: EnvState, tick: number, weather: Weather): number {
  const fresh = weatherBlendQ8(env, tick);
  return (env.weather === weather ? fresh : 0) + (env.from === weather ? Q8 - fresh : 0);
}

/** Wie stark es regnet, in Q8 (für die Haftung: vehicleMods, und die Darstellung). */
export function rainQ8(env: EnvState, tick: number): number {
  return weatherShareQ8(env, tick, Weather.Rain);
}

/** Wie dicht der Nebel ist, in Q8. */
export function fogQ8(env: EnvState, tick: number): number {
  return weatherShareQ8(env, tick, Weather.Fog);
}

/** Übertragungsdistanz für beleuchtete Ziele bei diesem Wetter (ohne Übergang). */
export function weatherRange(weather: Weather): number {
  switch (weather) {
    case Weather.Rain:
      return VIEW_RANGE.rain;
    case Weather.Fog:
      return VIEW_RANGE.fog;
    default:
      return VIEW_RANGE.clear;
  }
}

/**
 * Übertragungsdistanz beim Tick tick (Prompt 8.2 Punkt 1): Mischung der Sichtweiten beider
 * Wetter über den Übergang, ohne Licht linear mit nightQ8 hin zu VIEW_RANGE.nightUnlit. So
 * wächst und schrumpft die Sichtweite stetig, und nichts ploppt auf (4.8).
 */
export function viewRangeAt(env: EnvState, tick: number, lit: boolean): number {
  const fresh = weatherBlendQ8(env, tick);
  const range = (weatherRange(env.weather) * fresh + weatherRange(env.from) * (Q8 - fresh)) / Q8;
  if (lit || range <= VIEW_RANGE.nightUnlit) return range;
  const night = nightQ8(dayPhaseAt(env, tick));
  return range - ((range - VIEW_RANGE.nightUnlit) * night) / Q8;
}

/**
 * Bis hierhin stellt der Client Figuren dar: 0,9 × Übertragungsdistanz. Die letzten 10 % bleiben
 * Reserve, damit eine Figur nicht sichtbar an der Grenze aufspringt. Der Dunst beginnt bei 0,8.
 *
 * Seit M5 mit Umgebung, Tick und Licht. Die alte Form mit dem gepackten Byte (packEnv) bleibt
 * für Aufrufer ohne Tageszeit: Sie gilt für ein beleuchtetes Ziel.
 */
export function displayRange(env: EnvState, tick: number, lit: boolean): number;
export function displayRange(env: number): number;
export function displayRange(env: EnvState | number, tick = 0, lit = true): number {
  if (typeof env === 'number') return HAZE_END * weatherRange(unpackEnv(env).weather);
  return HAZE_END * viewRangeAt(env, tick, lit);
}

/** Feste Umgebung ohne Übergang, etwa für Tests und Level ohne Tageszeit. */
export function steadyEnv(weather: Weather, dayPhase: number, tick = 0): EnvState {
  return { tick, dayPhase, weather, from: weather, rampLeft: 0 };
}

/** Liegt ein Punkt in einem achsenparallelen Bereich (beleuchtete Zone, Grenzen des Levels)? */
export function inZone(zone: ZoneDef, point: Vec3): boolean {
  return (
    Math.abs(point.x - zone.center[0]) <= zone.halfExtents[0] &&
    Math.abs(point.y - zone.center[1]) <= zone.halfExtents[1] &&
    Math.abs(point.z - zone.center[2]) <= zone.halfExtents[2]
  );
}
