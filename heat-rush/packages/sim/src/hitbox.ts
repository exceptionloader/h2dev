import type { TextKey } from '@heatrush/content';
import { cosQ16, sinQ16 } from './trig';
import type { Vec3 } from './vec';

/**
 * Trefferzonen. Die Zahlen sind dieselben wie im Protokoll (Ereignis HitConfirm, Feld `zone`):
 * 1 Kopf, 2 Rumpf, 3 Beine. Sie stehen hier noch einmal, weil die Regeln in diesem Paket ohne
 * die Nachrichten auskommen sollen. Wer eine Seite ändert, ändert die andere mit.
 */
export const HitZone = {
  Head: 1,
  Torso: 2,
  Legs: 3,
} as const;
export type HitZone = (typeof HitZone)[keyof typeof HitZone];

export function isHitZone(value: unknown): value is HitZone {
  return value === HitZone.Head || value === HitZone.Torso || value === HitZone.Legs;
}

/** Schlüssel der Zonen-Namen in den Sprachdateien. */
export const HIT_ZONE_NAME_KEYS: Readonly<Record<HitZone, TextKey>> = Object.freeze({
  [HitZone.Head]: 'zone.head',
  [HitZone.Torso]: 'zone.torso',
  [HitZone.Legs]: 'zone.legs',
});

export interface HitboxDef {
  zone: HitZone;
  /** Unterkante und Oberkante über den Füßen. */
  minY: number;
  maxY: number;
  /** Halbe Breite (quer zur Blickrichtung) und halbe Tiefe (in Blickrichtung). */
  halfWidth: number;
  halfDepth: number;
}

/**
 * Drei Quader relativ zu den Füßen, gedreht mit dem Yaw der Figur. Sie sind unabhängig vom
 * Kollisionskörper der Bewegung (BODY), liegen aber bei jeder Drehung vollständig in ihm.
 * Deshalb ragt nie eine Trefferzone in oder durch eine Wand, an der die Figur steht.
 *
 * Reihenfolge: Bei exakt gleicher Distanz gewinnt die frühere Zone. Das ist die mit dem
 * geringeren Schaden, ein Gleichstand geht nie zugunsten des Schützen aus.
 */
export const HITBOXES: readonly HitboxDef[] = Object.freeze([
  Object.freeze({ zone: HitZone.Legs, minY: 0, maxY: 0.85, halfWidth: 0.2, halfDepth: 0.16 }),
  Object.freeze({ zone: HitZone.Torso, minY: 0.85, maxY: 1.5, halfWidth: 0.26, halfDepth: 0.16 }),
  Object.freeze({ zone: HitZone.Head, minY: 1.5, maxY: 1.8, halfWidth: 0.13, halfDepth: 0.13 }),
]);

/** Die Waffe sitzt vor der rechten Schulter. Von hier geht der Schuss aus, nie von der Kamera. */
export const MUZZLE = { height: 1.4, right: 0.25, forward: 0.45 } as const;
/** Höhe der Brust über den Füßen (oberer Rumpf, knapp unter der Mündung). */
export const CHEST_HEIGHT = 1.3;
/** Höhe der Kopfmitte über den Füßen. */
export const HEAD_HEIGHT = 1.65;

/** Unterhalb dieses Betrags gilt eine Richtungskomponente als parallel zur Quaderfläche. */
const PARALLEL = 1e-12;

/**
 * Schnitt eines Strahls mit einem Intervall auf einer Achse. Schränkt [near, far] ein und
 * liefert false, wenn der Strahl das Intervall verfehlt.
 */
function clipAxis(
  origin: number,
  direction: number,
  min: number,
  max: number,
  range: { near: number; far: number },
): boolean {
  if (Math.abs(direction) < PARALLEL) return origin >= min && origin <= max;
  let t0 = (min - origin) / direction;
  let t1 = (max - origin) / direction;
  if (t0 > t1) {
    const swap = t0;
    t0 = t1;
    t1 = swap;
  }
  if (t0 > range.near) range.near = t0;
  if (t1 < range.far) range.far = t1;
  return range.near <= range.far;
}

/**
 * Prüft einen Strahl gegen die Trefferzonen einer Figur.
 *
 * Der Strahl wird in das Koordinatensystem der Figur gedreht (rechts, oben, vorn). Dort sind
 * die Zonen achsenparallele Quader. Getroffen ist die Zone mit der kleinsten Distanz. Beginnt
 * der Strahl in einer Zone, ist die Distanz 0.
 *
 * @param origin Ursprung des Strahls
 * @param dir Richtung als Einheitsvektor (die Distanz zählt in Längen von `dir`)
 * @param feet Fußposition der Figur (bei Lag Compensation die zurückgespulte)
 * @param yaw Blickrichtung der Figur in Protokoll-Einheiten
 * @param maxDistance Treffer dahinter zählen nicht
 * @returns Zone und Distanz oder null. Ungültige Werte (NaN, unendlich) treffen nie.
 */
export function rayVsCharacter(
  origin: Vec3,
  dir: Vec3,
  feet: Vec3,
  yaw: number,
  maxDistance: number,
): { zone: HitZone; distance: number } | null {
  if (!(maxDistance >= 0)) return null; // auch NaN
  const relX = origin.x - feet.x;
  const relY = origin.y - feet.y;
  const relZ = origin.z - feet.z;
  if (
    !Number.isFinite(relX + relY + relZ) ||
    !Number.isFinite(dir.x + dir.y + dir.z) ||
    !Number.isFinite(yaw)
  ) {
    return null;
  }

  const sin = sinQ16(yaw);
  const cos = cosQ16(yaw);
  // Rechts ist (cos, 0, -sin), vorn ist (sin, 0, cos): dieselbe Konvention wie die Bewegung.
  const ox = relX * cos - relZ * sin;
  const oz = relX * sin + relZ * cos;
  const dx = dir.x * cos - dir.z * sin;
  const dz = dir.x * sin + dir.z * cos;

  let bestZone: HitZone | null = null;
  let bestDistance = Infinity;
  const range = { near: 0, far: 0 };
  for (const box of HITBOXES) {
    range.near = 0;
    range.far = maxDistance;
    if (!clipAxis(relY, dir.y, box.minY, box.maxY, range)) continue;
    if (!clipAxis(ox, dx, -box.halfWidth, box.halfWidth, range)) continue;
    if (!clipAxis(oz, dz, -box.halfDepth, box.halfDepth, range)) continue;
    if (range.near < bestDistance) {
      bestDistance = range.near;
      bestZone = box.zone;
    }
  }
  return bestZone === null ? null : { zone: bestZone, distance: bestDistance };
}

/** Position der Waffenmündung. Hängt nur vom Yaw ab, nicht vom Pitch. */
export function muzzlePosition(feet: Vec3, yaw: number): Vec3 {
  const sin = sinQ16(yaw);
  const cos = cosQ16(yaw);
  return {
    x: feet.x + cos * MUZZLE.right + sin * MUZZLE.forward,
    y: feet.y + MUZZLE.height,
    z: feet.z - sin * MUZZLE.right + cos * MUZZLE.forward,
  };
}

/**
 * Brust der Figur auf ihrer Mittelachse. Liegt immer im Kollisionskörper und damit nie in einer
 * Wand. Von hier prüft der Server, ob zwischen Figur und Mündung Geometrie liegt.
 */
export function chestPosition(feet: Vec3): Vec3 {
  return { x: feet.x, y: feet.y + CHEST_HEIGHT, z: feet.z };
}

/** Kopfmitte der Figur, Ausgangs- und Zielpunkt für Sichtprüfungen (Kopf zu Kopf). */
export function headPosition(feet: Vec3): Vec3 {
  return { x: feet.x, y: feet.y + HEAD_HEIGHT, z: feet.z };
}
