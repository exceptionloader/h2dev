import type { RemoteEntity } from '@heatrush/client-core';
import {
  CAMERA,
  INTERACT,
  headPosition,
  inReach,
  rayVsCharacter,
  type SimWorld,
  type Vec3,
} from '@heatrush/sim';

/**
 * Bis zu diesem Abstand von der eigenen Figur gilt eine andere Figur als erreichbar (Entwurf M3,
 * Abschnitt 6). Der Server prüft enger (2 m von Fuß zu Fuß) und selbst. Die 0,2 m darüber
 * gleichen aus, dass andere Figuren hier rund 100 ms verzögert dargestellt werden.
 */
export const TARGET_RANGE = 2.2;
/**
 * Objekte stehen still: Für sie gilt dieselbe Reichweite wie im Server, minus diesem Rand. So
 * zeigt der Hinweis kein Ziel an, das der Server gleich wegen der Entfernung ablehnt.
 */
export const OBJECT_RANGE_MARGIN = 0.05;

export type ObjectTargetKind =
  'door' | 'hideSpot' | 'container' | 'crimeTarget' | 'bag' | 'garage' | 'spike' | 'vehicle';
export type TargetKind = 'player' | ObjectTargetKind;

/** Ein Welt-Objekt, das sich anwählen lässt. */
export interface ObjectTarget {
  /** Objekt-ID auf der Leitung. Nur IDs, die der Server gemeldet hat oder die im Level stehen. */
  readonly id: number;
  readonly kind: ObjectTargetKind;
  /** Zielpunkt, derselbe wie im Server: Mitte der Tür, Front des Verstecks, Lage des Containers. */
  readonly point: Vec3;
  /** Halbe Kantenlängen einer Tür (achsenparallel). Eine geschlossene Tür verdeckt sich nicht selbst. */
  readonly halfExtents?: Vec3;
}

export interface Target {
  readonly id: number;
  readonly kind: TargetKind;
  /** Abstand von der eigenen Figur (Kopfhöhe) in Metern. */
  readonly distance: number;
}

/** So weit darf der Zielpunkt eines Objekts neben dem Fadenkreuz liegen (Meter). */
const PICK_RADIUS: Readonly<Record<ObjectTargetKind, number>> = Object.freeze({
  door: 0.9,
  hideSpot: 0.8,
  container: 0.6,
  // Seit M4: Kasse und Automat sind größer als ein Container, eine Tasche liegt am Boden.
  crimeTarget: 0.7,
  bag: 0.6,
  // Seit M5: Garagentor, Nagelgurt quer über die Spur, Fahrzeug (Zielpunkt in der Mitte).
  garage: 1.6,
  spike: 1.2,
  vehicle: 1.8,
});
/** Der Strahl zur Tür endet an ihr selbst. So viel früher darf er treffen (Meter). */
const DOOR_HIT_SLACK = 0.1;

/**
 * Stelle auf dem Blickstrahl, die der eigenen Figur am nächsten liegt. Davor liegt nur der Raum
 * zwischen Kamera und Figur (die Kamera sitzt gut 2 m hinter ihr).
 */
function pivotAlong(camera: Vec3, dir: Vec3, self: Vec3): number {
  return Math.max(
    0,
    (self.x - camera.x) * dir.x +
      (self.y + CAMERA.pivotHeight - camera.y) * dir.y +
      (self.z - camera.z) * dir.z,
  );
}

/**
 * Die Figur unter dem Fadenkreuz in Reichweite, oder null.
 *
 * Der Strahl geht von der Kamera durch das Fadenkreuz gegen die Trefferquader der Figuren, so
 * wie sie gerade dargestellt werden. Gemessen wird der Abstand von der eigenen Figur (Kopfhöhe),
 * nicht von der Kamera. Figuren zwischen Kamera und eigener Figur zählen nicht, und eine Wand
 * (auch eine geschlossene Tür) vor dem Ziel verdeckt es.
 *
 * @param camera Position der Kamera
 * @param dir Blickrichtung als Einheitsvektor
 * @param self Fußposition der eigenen Figur
 * @param figures Figuren, die als Ziel in Frage kommen (RemoteEntity.id ist Handle oder Team-Platz)
 */
export function findFigure(
  world: SimWorld,
  camera: Vec3,
  dir: Vec3,
  self: Vec3,
  figures: readonly RemoteEntity[],
): Target | null {
  const pivotX = self.x;
  const pivotY = self.y + CAMERA.pivotHeight;
  const pivotZ = self.z;
  const along = pivotAlong(camera, dir, self);
  const maxDistance = along + TARGET_RANGE;

  let bestId = 0;
  let bestDistance = Infinity;
  let bestReach = 0;
  for (const entity of figures) {
    if (!(entity.id > 0)) continue;
    const hit = rayVsCharacter(camera, dir, entity, entity.yaw, maxDistance);
    if (!hit || hit.distance < along || hit.distance >= bestDistance) continue;
    const reach = Math.hypot(
      camera.x + dir.x * hit.distance - pivotX,
      camera.y + dir.y * hit.distance - pivotY,
      camera.z + dir.z * hit.distance - pivotZ,
    );
    if (reach > TARGET_RANGE) continue;
    bestId = entity.id;
    bestDistance = hit.distance;
    bestReach = reach;
  }
  if (bestId === 0) return null;
  const wall = world.raycast(camera.x, camera.y, camera.z, dir.x, dir.y, dir.z, bestDistance);
  return wall === null ? { id: bestId, kind: 'player', distance: bestReach } : null;
}

/** Freie Sicht vom Kopf zum Zielpunkt, wie der Server sie prüft (Entwurf M3, 4.6). */
export function seesObject(world: SimWorld, self: Vec3, object: ObjectTarget): boolean {
  const from = headPosition(self);
  const dx = object.point.x - from.x;
  const dy = object.point.y - from.y;
  const dz = object.point.z - from.z;
  const distance = Math.sqrt(dx * dx + dy * dy + dz * dz);
  if (!(distance > 0)) return true;
  const hit = world.raycast(from.x, from.y, from.z, dx, dy, dz, distance);
  if (hit === null) return true;
  const half = object.halfExtents;
  if (object.kind !== 'door' || !half) return false;
  // Der Zielpunkt einer Tür liegt in ihrem Quader: Ist sie zu, endet der Strahl an ihr selbst.
  // Alles, was deutlich davor trifft, verdeckt sie.
  const x = from.x + (dx / distance) * hit.distance - object.point.x;
  const y = from.y + (dy / distance) * hit.distance - object.point.y;
  const z = from.z + (dz / distance) * hit.distance - object.point.z;
  return (
    Math.abs(x) <= half.x + DOOR_HIT_SLACK &&
    Math.abs(y) <= half.y + DOOR_HIT_SLACK &&
    Math.abs(z) <= half.z + DOOR_HIT_SLACK
  );
}

/**
 * Das nächste Objekt im Blick und in Reichweite, oder null. "Im Blick" heißt: Der Strahl durch
 * das Fadenkreuz geht vor der eigenen Figur nah am Zielpunkt vorbei. Reichweite und freie Sicht
 * folgen den Regeln des Servers (inReach, Strahl vom Kopf zum Zielpunkt).
 */
export function findObject(
  world: SimWorld,
  camera: Vec3,
  dir: Vec3,
  self: Vec3,
  objects: readonly ObjectTarget[],
): Target | null {
  const pivotY = self.y + CAMERA.pivotHeight;
  const along = pivotAlong(camera, dir, self);
  const range = INTERACT.range - OBJECT_RANGE_MARGIN;

  let best: ObjectTarget | null = null;
  let bestDistance = Infinity;
  for (const object of objects) {
    const point = object.point;
    if (!inReach(self, point, range)) continue;
    const distance = Math.hypot(point.x - self.x, point.y - pivotY, point.z - self.z);
    if (distance >= bestDistance) continue;
    const px = point.x - camera.x;
    const py = point.y - camera.y;
    const pz = point.z - camera.z;
    // Nächste Stelle des Strahls zum Zielpunkt, aber nie hinter der eigenen Figur.
    const t = Math.max(along, px * dir.x + py * dir.y + pz * dir.z);
    const miss = Math.hypot(px - dir.x * t, py - dir.y * t, pz - dir.z * t);
    if (!(miss <= PICK_RADIUS[object.kind])) continue;
    if (!seesObject(world, self, object)) continue;
    best = object;
    bestDistance = distance;
  }
  return best === null ? null : { id: best.id, kind: best.kind, distance: bestDistance };
}

/**
 * Ziel für "interagieren": das nächste Objekt oder die nächste Figur im Blick (Entwurf M3,
 * Abschnitt 6), oder null.
 *
 * Das Ergebnis ist nur ein Wunsch im Eingabe-Frame. Der Client nennt dabei nie eine ID, die ihm
 * der Server nicht gemeldet hat. Ob das Ziel gültig ist (Abstand, freie Sicht, Zustand),
 * entscheidet der Server.
 */
export function findTarget(
  world: SimWorld,
  camera: Vec3,
  dir: Vec3,
  self: Vec3,
  figures: readonly RemoteEntity[],
  objects: readonly ObjectTarget[],
): Target | null {
  const figure = figures.length > 0 ? findFigure(world, camera, dir, self, figures) : null;
  const object = objects.length > 0 ? findObject(world, camera, dir, self, objects) : null;
  if (figure === null) return object;
  if (object === null) return figure;
  return figure.distance <= object.distance ? figure : object;
}
