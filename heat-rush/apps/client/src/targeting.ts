import type { RemoteEntity } from '@heatrush/client-core';
import { CAMERA, rayVsCharacter, type SimWorld, type Vec3 } from '@heatrush/sim';

/**
 * Bis zu diesem Abstand von der eigenen Figur gilt eine andere Figur als erreichbar. Der Server
 * hat eigene, engere Grenzen (zum Beispiel 2,5 m für Handschellen) und prüft sie selbst.
 */
export const INTERACT_RANGE = 3;

/**
 * Die Figur unter dem Fadenkreuz für "interagieren", oder 0.
 *
 * Der Strahl geht von der Kamera durch das Fadenkreuz gegen die Trefferquader der anderen
 * Figuren, so wie sie gerade dargestellt werden. Gemessen wird der Abstand von der eigenen
 * Figur (Kopfhöhe), nicht von der Kamera: Die sitzt gut 2 m dahinter. Figuren zwischen Kamera
 * und eigener Figur zählen nicht, und eine Wand vor dem Ziel verdeckt es.
 *
 * Das Ergebnis ist nur ein Wunsch im Eingabe-Frame. Ob das Ziel gültig ist (Abstand, freie
 * Sicht, Status), entscheidet der Server.
 *
 * @param camera Position der Kamera
 * @param dir Blickrichtung als Einheitsvektor
 * @param self Fußposition der eigenen Figur
 * @param selfId eigene Spieler-ID (wird nie Ziel), null wenn unbekannt
 */
export function findTarget(
  world: SimWorld,
  camera: Vec3,
  dir: Vec3,
  self: Vec3,
  remotes: readonly RemoteEntity[],
  selfId: number | null,
): number {
  const pivotX = self.x;
  const pivotY = self.y + CAMERA.pivotHeight;
  const pivotZ = self.z;
  // Stelle auf dem Strahl, die der eigenen Figur am nächsten liegt. Davor liegt nur der Raum
  // zwischen Kamera und Figur.
  const along = Math.max(
    0,
    (pivotX - camera.x) * dir.x + (pivotY - camera.y) * dir.y + (pivotZ - camera.z) * dir.z,
  );
  const maxDistance = along + INTERACT_RANGE;

  let bestId = 0;
  let bestDistance = Infinity;
  for (const entity of remotes) {
    if (entity.id === selfId || entity.id <= 0) continue;
    const hit = rayVsCharacter(camera, dir, entity, entity.yaw, maxDistance);
    if (!hit || hit.distance < along || hit.distance >= bestDistance) continue;
    const reach = Math.hypot(
      camera.x + dir.x * hit.distance - pivotX,
      camera.y + dir.y * hit.distance - pivotY,
      camera.z + dir.z * hit.distance - pivotZ,
    );
    if (reach > INTERACT_RANGE) continue;
    bestId = entity.id;
    bestDistance = hit.distance;
  }
  if (bestId === 0) return 0;
  const wall = world.raycast(camera.x, camera.y, camera.z, dir.x, dir.y, dir.z, bestDistance);
  return wall === null ? bestId : 0;
}
