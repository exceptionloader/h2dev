/**
 * Level-Daten, die Client und Server teilen (nur statische Geometrie und Spawns).
 * Hier stehen KEINE geheimen Server-Daten (keine Loot-Tabellen, keine Event-Zeitpläne).
 */

export type Vec3 = readonly [x: number, y: number, z: number];
/** Quaternion als [x, y, z, w]. */
export type Quat = readonly [x: number, y: number, z: number, w: number];

export type BoxKind = 'ground' | 'wall' | 'block' | 'ramp' | 'stairs' | 'platform';

export interface BoxDef {
  id: string;
  kind: BoxKind;
  center: Vec3;
  halfExtents: Vec3;
  /**
   * Drehung als Quaternion mit festen Zahlen-Literalen.
   * Bewusst keine Winkel, die erst zur Laufzeit mit Math.sin/cos umgerechnet werden:
   * Diese Funktionen liefern je nach JavaScript-Engine minimal andere Ergebnisse, und die
   * Kollisionsgeometrie muss auf Client und Server bitgleich sein.
   */
  rotation?: Quat;
}

export interface SpawnPoint {
  position: Vec3;
  /** Blickrichtung in Protokoll-Einheiten (65536 = 360°). */
  yaw: number;
}

export interface LevelDef {
  id: number;
  name: string;
  /** Fällt eine Spielfigur unter diese Höhe, setzt der Server sie an einen Spawn zurück. */
  killY: number;
  spawns: readonly SpawnPoint[];
  boxes: readonly BoxDef[];
}

export const IDENTITY_QUAT: Quat = [0, 0, 0, 1];
