import type { RemoteEntity } from '@heatrush/client-core';
import {
  CAMERA,
  MAX_WEAPON_RANGE,
  applyAngles,
  cameraPosition,
  chestPosition,
  muzzlePosition,
  rayVsCharacter,
  viewDirection,
  type SimWorld,
  type Vec3,
} from '@heatrush/sim';

/**
 * Der Zielpunkt liegt selbst auf einer Fläche. Ein Hindernis zählt erst, wenn es so weit vor dem
 * Zielpunkt liegt (Meter). Sonst meldete jede Wand, auf die man zielt, sich selbst als Deckung.
 */
export const BLOCK_TOLERANCE = 0.05;

export interface AimTrace {
  /** Kamera, wie der Server sie für den Zielpunkt rechnet (mit Rückstoß). */
  readonly camera: Vec3;
  readonly dir: Vec3;
  /** Punkt unter dem Fadenkreuz: erste Wand oder Figur hinter der eigenen Figur. */
  readonly aimPoint: Vec3;
  readonly muzzle: Vec3;
  /**
   * true: Zwischen Mündung und Zielpunkt (oder zwischen Brust und Mündung) liegt Geometrie.
   * Ein Schuss träfe dann diese Wand, nicht das, worauf das Fadenkreuz zeigt.
   */
  readonly blocked: boolean;
  /** Wo der Schuss stattdessen auf die Wand träfe, null ohne Hindernis. */
  readonly blockPoint: Vec3 | null;
}

function along(origin: Vec3, dir: Vec3, distance: number): Vec3 {
  return {
    x: origin.x + dir.x * distance,
    y: origin.y + dir.y * distance,
    z: origin.z + dir.z * distance,
  };
}

/**
 * Rechnet den Weg eines Schusses so nach, wie der Server ihn rechnet (docs/design/M2.md 3.4),
 * nur ohne die geheime Streuung: Zielpunkt über einen Strahl von der Kamera durch das
 * Fadenkreuz, Schuss von der Mündung zu diesem Punkt.
 *
 * Das Ergebnis ist reine Anzeige (Fadenkreuz "blockiert", Endpunkt der kosmetischen Spur). Den
 * echten Schuss rechnet der Server mit seiner eigenen Kamera und seinen Figuren.
 *
 * @param feet Fußposition der eigenen Figur
 * @param yaw Blickrichtung aus dem Eingabe-Frame (Protokoll-Einheiten, ohne Rückstoß)
 * @param recoil Auslenkung durch den Rückstoß (recoilOffset)
 * @param bodies andere Figuren, so wie sie gerade dargestellt werden
 */
export function traceAim(
  world: SimWorld,
  feet: Vec3,
  yaw: number,
  pitch: number,
  recoil: { yaw: number; pitch: number },
  aiming: boolean,
  bodies: readonly RemoteEntity[],
  selfId: number | null,
): AimTrace {
  const aim = applyAngles(yaw, pitch, recoil.yaw, recoil.pitch);
  const camera = cameraPosition(world, feet, aim.yaw, aim.pitch, aiming);
  const dir = viewDirection(aim.yaw, aim.pitch);
  // Was zwischen Kamera und eigener Figur liegt, zählt nicht (wie beim Server).
  const skip = Math.max(
    0,
    (feet.x - camera.x) * dir.x +
      (feet.y + CAMERA.pivotHeight - camera.y) * dir.y +
      (feet.z - camera.z) * dir.z,
  );
  const start = along(camera, dir, skip);
  const wall = world.raycast(start.x, start.y, start.z, dir.x, dir.y, dir.z, MAX_WEAPON_RANGE);
  let distance = wall ? wall.distance : MAX_WEAPON_RANGE;
  for (const body of bodies) {
    if (body.id === selfId) continue;
    const hit = rayVsCharacter(start, dir, body, body.yaw, distance);
    if (hit && hit.distance < distance) distance = hit.distance;
  }
  const aimPoint = along(start, dir, distance);
  const muzzle = muzzlePosition(feet, yaw);

  // Steht die Figur mit der Mündung in einer Wand, trifft jeder Schuss diese Wand.
  const chest = chestPosition(feet);
  const reach = Math.hypot(muzzle.x - chest.x, muzzle.y - chest.y, muzzle.z - chest.z);
  const inWall = world.raycast(
    chest.x,
    chest.y,
    chest.z,
    muzzle.x - chest.x,
    muzzle.y - chest.y,
    muzzle.z - chest.z,
    reach,
  );
  if (inWall) {
    const t = inWall.distance / reach;
    return {
      camera,
      dir,
      aimPoint,
      muzzle,
      blocked: true,
      blockPoint: {
        x: chest.x + (muzzle.x - chest.x) * t,
        y: chest.y + (muzzle.y - chest.y) * t,
        z: chest.z + (muzzle.z - chest.z) * t,
      },
    };
  }

  const dx = aimPoint.x - muzzle.x;
  const dy = aimPoint.y - muzzle.y;
  const dz = aimPoint.z - muzzle.z;
  const length = Math.hypot(dx, dy, dz);
  let blockPoint: Vec3 | null = null;
  if (length > BLOCK_TOLERANCE) {
    const hit = world.raycast(muzzle.x, muzzle.y, muzzle.z, dx, dy, dz, length - BLOCK_TOLERANCE);
    if (hit)
      blockPoint = along(muzzle, { x: dx / length, y: dy / length, z: dz / length }, hit.distance);
  }
  return { camera, dir, aimPoint, muzzle, blocked: blockPoint !== null, blockPoint };
}
