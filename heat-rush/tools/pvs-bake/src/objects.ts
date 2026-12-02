import type { LevelDef } from '@heatrush/content';
import type { PvsGrid, ServerLevelDef } from './server';

/** Ein Objekt mit Datensatz im Snapshot (Tür, Container) und die Punkte, an denen der Bake es prüft. */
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

/** Alle Türen und Container eines Levels in der Reihenfolge von recordObjectIds(). */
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
  return objects;
}
