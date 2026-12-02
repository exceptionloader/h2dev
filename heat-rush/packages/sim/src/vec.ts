/**
 * Punkt oder Richtung in Metern. Linkshändiges System wie in Babylon.js: +Y ist oben,
 * Yaw 0 blickt nach +Z, +X ist dabei rechts.
 *
 * Ein CharacterState passt strukturell (x, y, z sind die Füße) und kann direkt übergeben werden.
 * Nicht zu verwechseln mit `Vec3` aus `@heatrush/content`: Das ist ein Tupel für Level-Daten.
 */
export interface Vec3 {
  readonly x: number;
  readonly y: number;
  readonly z: number;
}
