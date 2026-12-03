import type { LevelDef } from '@heatrush/content';
import { isLoopContent, type PvsGrid, type ServerLevelDef } from './server';

/**
 * Ein Objekt mit Datensatz im Snapshot (Tür, Container, Delikt-Ziel) und die Punkte, an denen der
 * Bake es prüft.
 */
export interface BakeObject {
  id: number;
  /** Spalte und Reihe des Rasters, in der die Mitte liegt. */
  column: number;
  row: number;
  /** Neun Punkte: Mitte und acht Ecken, leicht nach innen gezogen. x, y, z hintereinander. */
  points: Float64Array;
}

/** Die Ecken liegen bei diesem Anteil der halben Kantenlänge: sicher innerhalb der Türöffnung. */
const CORNER_SCALE = 0.85;
/** Container haben in den Server-Daten keine Größe. Geprüft wird ein Würfel mit dieser halben Kante. */
// TODO(HR) M5: echte Maße der Container, sobald die Level-Daten der Stadt sie liefern.
const CONTAINER_HALF = 0.25;
/**
 * Halbe Kante des Würfels um ein Delikt-Ziel. Klein reicht: Die Mitte ist der Zielpunkt selbst
 * (knapp über der Theke, vor der Front des Geldautomaten), und auf genau diesen Punkt prüft
 * interact Reichweite und Sicht beim Aufbrechen und Nehmen. Wer handeln kann, sieht ihn. Die Ecken
 * machen die Liste nur großzügiger, etwa für einen Blick über die Thekenkante. Ecken in der Theke
 * verwirft der Bake.
 */
const CRIME_TARGET_HALF = 0.25;

function cornerPoints(
  center: readonly [number, number, number],
  half: readonly [number, number, number],
  rotation?: readonly [number, number, number, number],
): Float64Array {
  const points = new Float64Array(27);
  points[0] = center[0];
  points[1] = center[1];
  points[2] = center[2];
  let at = 3;
  for (const sx of [-1, 1]) {
    for (const sy of [-1, 1]) {
      for (const sz of [-1, 1]) {
        let x = sx * half[0];
        let y = sy * half[1];
        let z = sz * half[2];
        if (rotation) {
          // v' = v + 2 q × (q × v + w v), die übliche Drehung eines Vektors mit einem Quaternion.
          const [qx, qy, qz, qw] = rotation;
          const cx = qy * z - qz * y + qw * x;
          const cy = qz * x - qx * z + qw * y;
          const cz = qx * y - qy * x + qw * z;
          x += 2 * (qy * cz - qz * cy);
          y += 2 * (qz * cx - qx * cz);
          z += 2 * (qx * cy - qy * cx);
        }
        points[at++] = center[0] + x;
        points[at++] = center[1] + y;
        points[at++] = center[2] + z;
      }
    }
  }
  return points;
}

/**
 * Alle Türen, Container und Delikt-Ziele eines Levels in der Reihenfolge von recordObjectIds()
 * (apps/game-server/src/visibility/pvs.ts). interest löst ein Objekt nur auf, wenn es in der
 * Objektliste der Zelle des Betrachters steht: Fehlt ein Delikt-Ziel hier, geht an ihm mit
 * gebackener Tabelle weder Aufbrechen noch Take.
 */
export function bakeObjects(level: LevelDef, content: ServerLevelDef, grid: PvsGrid): BakeObject[] {
  const columnOf = (x: number): number =>
    Math.min(grid.columns - 1, Math.max(0, Math.floor((x - grid.originX) / grid.cellSize)));
  const rowOf = (z: number): number =>
    Math.min(grid.rows - 1, Math.max(0, Math.floor((z - grid.originZ) / grid.cellSize)));
  const objects: BakeObject[] = [];
  for (const door of level.doors ?? []) {
    const half: [number, number, number] = [
      door.halfExtents[0] * CORNER_SCALE,
      door.halfExtents[1] * CORNER_SCALE,
      door.halfExtents[2] * CORNER_SCALE,
    ];
    objects.push({
      id: door.id,
      column: columnOf(door.center[0]),
      row: rowOf(door.center[2]),
      points: cornerPoints(door.center, half, door.rotation),
    });
  }
  for (const container of content.containers) {
    objects.push({
      id: container.id,
      column: columnOf(container.position[0]),
      row: rowOf(container.position[2]),
      points: cornerPoints(container.position, [CONTAINER_HALF, CONTAINER_HALF, CONTAINER_HALF]),
    });
  }
  if (isLoopContent(content)) {
    for (const target of content.crimeTargets) {
      objects.push({
        id: target.id,
        column: columnOf(target.position[0]),
        row: rowOf(target.position[2]),
        points: cornerPoints(target.position, [
          CRIME_TARGET_HALF,
          CRIME_TARGET_HALF,
          CRIME_TARGET_HALF,
        ]),
      });
    }
  }
  return objects;
}
