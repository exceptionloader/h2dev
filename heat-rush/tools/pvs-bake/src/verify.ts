/**
 * Prüft eine gebackene Tabelle gegen die Physik (docs/design/M3.md 8.1, "konservativ"): Zwei
 * zufällige Figuren an möglichen Positionen, ein Blickpunkt der einen, ein Körperpunkt der
 * anderen. Ist die Strecke dazwischen frei, muss die Tabelle das Zellpaar erlauben.
 *
 * Die Positionen sind unabhängig von den Stichproben des Bakes gewählt: beliebige Punkte statt
 * des 0,5-m-Gitters, eigener Startwert. Eine zweite Zählung verschiebt Blick- und Zielpunkt
 * zusätzlich seitlich, wie es Kamera, Vorhalt und Zielverbreiterung zur Laufzeit tun (4.2).
 */
import type { LevelDef } from '@heatrush/content';
import { BODY, CAMERA, SimWorld, VIEW_RANGE } from '@heatrush/sim';
import { EYE_MAX, EYE_MIN, TARGET_MAX, TARGET_MIN } from './cells';
import { Geometry } from './geometry';
import { Rng } from './random';
import type { BakedPvs } from './server';

export interface VerifyOptions {
  level: LevelDef;
  pvs: BakedPvs;
  /** So viele Punktpaare mit freier Sicht werden geprüft. */
  pairs: number;
  seed?: number;
  /** Größter Abstand der Paare. Standard: die größte Sichtweite (250 m). */
  maxDistance?: number;
}

export interface VerifyViolation {
  viewer: [number, number, number];
  target: [number, number, number];
  viewerCell: number;
  targetCell: number;
  /** true: Der Verstoß trat nur mit seitlich verschobenen Punkten auf. */
  displaced: boolean;
}

export interface VerifyResult {
  /** Paare mit freier Sicht zwischen unverschobenen Punkten. */
  tested: number;
  /** Davon von der Tabelle ausgeschlossen. Muss 0 sein. */
  violations: number;
  /** Paare mit freier Sicht zwischen seitlich verschobenen Punkten. */
  displacedTested: number;
  displacedViolations: number;
  /** Positionen, an denen eine Figur stehen kann, die aber keine gültige Zelle haben. Muss 0 sein. */
  invalidPositions: number;
  /** Die ersten Verstöße zum Nachsehen. */
  examples: VerifyViolation[];
  attempts: number;
}

/** Größte seitliche Verschiebung eines Blickpunkts: Kamera-Abstand, Schulter und größter Vorhalt. */
const VIEW_SHIFT = 5.5;
/** Größte seitliche Verschiebung eines Zielpunkts (Verbreiterung, 4.2 Punkt 4). */
const TARGET_SHIFT = 1.3;
const JUMP_HEIGHT = 1.18;
/** Bis zu dieser Höhe über einer Fläche werden fallende Figuren angenommen. */
const FALL_HEIGHT = 8;

interface Placed {
  x: number;
  y: number;
  z: number;
  /** Decke über der Figur. */
  ceiling: number;
  /** Steht oder springt: Diese Position muss eine gültige Zelle haben. */
  reachable: boolean;
}

export async function verifyPvs(options: VerifyOptions): Promise<VerifyResult> {
  const { level, pvs } = options;
  const grid = pvs.grid;
  const maxDistance = options.maxDistance ?? VIEW_RANGE.clear;
  const rng = new Rng(options.seed ?? 0x5eed);
  const geometry = new Geometry(level);
  const sim = await SimWorld.create({ ...level, doors: [] });
  const result: VerifyResult = {
    tested: 0,
    violations: 0,
    displacedTested: 0,
    displacedViolations: 0,
    invalidPositions: 0,
    examples: [],
    attempts: 0,
  };
  const minX = grid.originX;
  const minZ = grid.originZ;
  const sizeX = grid.columns * grid.cellSize;
  const sizeZ = grid.rows * grid.cellSize;
  const bottom = grid.layers[0]!;

  /** Eine Figur an einer möglichen Position bei (x, z): meist stehend, sonst springend oder fallend. */
  const place = (x: number, z: number): Placed | null => {
    const count = geometry.verticalSolids(x, z);
    if (count === 0) return null;
    // Freie Abschnitte über Geometrie, in denen eine Figur Platz hat.
    const solids = geometry.solids;
    const pick = rng.below(count);
    const floor = solids[pick * 2 + 1]!;
    const ceiling = pick + 1 < count ? solids[(pick + 1) * 2]! : grid.top;
    if (floor < bottom || ceiling - floor < 2 * BODY.halfHeight + 0.1) return null;
    let y = floor + 0.02;
    const mode = rng.next();
    if (mode > 0.75) {
      // In der Luft: beim Sprung, oder im Fall von einer höheren Fläche bis hierher. Ob es
      // dort eine höhere Fläche gibt, weiß diese Prüfung nicht: Ein fallender Punkt ohne
      // gültige Zelle ist deshalb kein Fehler.
      const room = ceiling - floor - 2 * BODY.halfHeight - 0.05;
      const lift = mode > 0.9 ? Math.min(room, FALL_HEIGHT) : Math.min(room, JUMP_HEIGHT);
      y += rng.next() * Math.max(0, lift);
    }
    if (sim.isInsideGeometry(x, y, z)) return null;
    return { x, y, z, ceiling, reachable: mode <= 0.9 };
  };

  /** Verschiebt einen Punkt waagerecht um bis zu reach, von Wänden begrenzt wie zur Laufzeit. */
  const shift = (x: number, y: number, z: number, reach: number): [number, number] => {
    const angle = rng.next() * Math.PI * 2;
    const dx = Math.cos(angle);
    const dz = Math.sin(angle);
    const wanted = rng.next() * reach;
    const hit = sim.castSphere(x, y, z, dx, 0, dz, CAMERA.radius, wanted, 'sight');
    const travel = hit ? Math.min(hit.distance, wanted) : wanted;
    return [x + dx * travel, z + dz * travel];
  };

  const free = (
    ax: number,
    ay: number,
    az: number,
    bx: number,
    by: number,
    bz: number,
  ): boolean => {
    const dx = bx - ax;
    const dy = by - ay;
    const dz = bz - az;
    const distance = Math.sqrt(dx * dx + dy * dy + dz * dz);
    return distance > 1e-6 && sim.raycast(ax, ay, az, dx, dy, dz, distance) === null;
  };

  const limit = options.pairs * 400;
  try {
    while (result.tested < options.pairs && result.attempts < limit) {
      result.attempts++;
      const viewer = place(minX + rng.next() * sizeX, minZ + rng.next() * sizeZ);
      if (viewer === null) continue;
      // Die Hälfte der Ziele liegt nah: Dort entscheidet sich das Spiel.
      const range = rng.next() < 0.5 ? Math.min(48, maxDistance) : maxDistance;
      const angle = rng.next() * Math.PI * 2;
      const distance = Math.sqrt(rng.next()) * range;
      const tx = viewer.x + Math.cos(angle) * distance;
      const tz = viewer.z + Math.sin(angle) * distance;
      if (tx < minX || tx > minX + sizeX || tz < minZ || tz > minZ + sizeZ) continue;
      const target = place(tx, tz);
      if (target === null) continue;

      const viewerCell = pvs.cellOf(viewer.x, viewer.y, viewer.z);
      const targetCell = pvs.cellOf(target.x, target.y, target.z);
      if (viewerCell < 0 || targetCell < 0) {
        if (viewerCell < 0 && viewer.reachable) result.invalidPositions++;
        if (targetCell < 0 && target.reachable) result.invalidPositions++;
        continue;
      }

      const eyeY = Math.min(
        viewer.y + EYE_MIN + rng.next() * (EYE_MAX - EYE_MIN),
        viewer.ceiling - 0.05,
      );
      const bodyY = Math.min(
        target.y + TARGET_MIN + rng.next() * (TARGET_MAX - TARGET_MIN),
        target.ceiling - 0.05,
      );
      const dx = target.x - viewer.x;
      const dy = bodyY - eyeY;
      const dz = target.z - viewer.z;
      if (dx * dx + dy * dy + dz * dz > maxDistance * maxDistance) continue;
      const allowed = pvs.canSee(viewerCell, targetCell);
      const record = (displaced: boolean): void => {
        if (result.examples.length < 10) {
          result.examples.push({
            viewer: [viewer.x, viewer.y, viewer.z],
            target: [target.x, target.y, target.z],
            viewerCell,
            targetCell,
            displaced,
          });
        }
      };

      if (free(viewer.x, eyeY, viewer.z, target.x, bodyY, target.z)) {
        result.tested++;
        if (!allowed) {
          result.violations++;
          record(false);
        }
        continue;
      }
      // Keine direkte Sicht: dieselben Figuren mit verschobenem Blick- und Zielpunkt. Der
      // Blickpunkt startet am Drehpunkt der Kamera, der Zielpunkt an der Brust.
      const pivotY = Math.min(viewer.y + CAMERA.pivotHeight, viewer.ceiling - 0.05);
      const [ex, ez] = shift(viewer.x, pivotY, viewer.z, VIEW_SHIFT);
      const chestY = Math.min(target.y + BODY.halfHeight + 0.3, target.ceiling - 0.05);
      const [bx, bz] = shift(target.x, chestY, target.z, TARGET_SHIFT);
      if (free(ex, pivotY, ez, bx, chestY, bz)) {
        result.displacedTested++;
        if (!allowed) {
          result.displacedViolations++;
          record(true);
        }
      }
    }
  } finally {
    sim.dispose();
  }
  return result;
}
