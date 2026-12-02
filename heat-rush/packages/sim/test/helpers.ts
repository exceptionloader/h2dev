import type { BoxDef, LevelDef } from '@heatrush/content';

/** Fester Pseudozufall für Tests (xorshift32). Jeder Lauf prüft dieselben Fälle. */
export function rng(seedInit: number): () => number {
  let seed = seedInit;
  return () => {
    seed ^= seed << 13;
    seed ^= seed >>> 17;
    seed ^= seed << 5;
    return (seed >>> 0) / 0x100000000;
  };
}

/** Grad in Protokoll-Einheiten (65536 = 360°). */
export const yawDeg = (deg: number): number => Math.round((deg / 360) * 65536) & 0xffff;
/** Grad in Protokoll-Einheiten mit Vorzeichen (für Pitch). */
export const pitchDeg = (deg: number): number => Math.round((deg / 360) * 65536);

/**
 * Kleines Testgelände mit bekannten Maßen: Boden mit Oberseite y = 0 und eine Wand, deren
 * Westseite bei x = 5 liegt (x 5..6, y 0..4, z -10..10).
 */
export function wallLevel(extraBoxes: readonly BoxDef[] = []): LevelDef {
  return {
    id: 900,
    name: 'Test',
    killY: -25,
    spawns: [
      { position: [0, 0.05, 0], yaw: 0, side: 'crew' },
      { position: [-5, 0.05, 0], yaw: 0, side: 'police' },
    ],
    boxes: [
      { id: 'ground', kind: 'ground', center: [0, -0.5, 0], halfExtents: [60, 0.5, 60] },
      { id: 'wall', kind: 'wall', center: [5.5, 2, 0], halfExtents: [0.5, 2, 10] },
      ...extraBoxes,
    ],
  };
}
