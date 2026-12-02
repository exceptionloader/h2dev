import type { ZoneDef } from '@heatrush/content';
import { Weather, unpackEnv } from '@heatrush/protocol';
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

/** Übertragungsdistanz für beleuchtete Ziele bei diesem Wetter. */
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
 * Bis hierhin stellt der Client Figuren dar: 0,9 × Übertragungsdistanz. Die letzten 10 % bleiben
 * Reserve, damit eine Figur nicht sichtbar an der Grenze aufspringt. Der Dunst beginnt bei 0,8.
 *
 * @param env Welcome.env (siehe packEnv)
 */
export function displayRange(env: number): number {
  return HAZE_END * weatherRange(unpackEnv(env).weather);
}

/** Liegt ein Punkt in einem achsenparallelen Bereich (beleuchtete Zone, Grenzen des Levels)? */
export function inZone(zone: ZoneDef, point: Vec3): boolean {
  return (
    Math.abs(point.x - zone.center[0]) <= zone.halfExtents[0] &&
    Math.abs(point.y - zone.center[1]) <= zone.halfExtents[1] &&
    Math.abs(point.z - zone.center[2]) <= zone.halfExtents[2]
  );
}
