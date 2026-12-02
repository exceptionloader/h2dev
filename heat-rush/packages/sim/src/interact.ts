import { BODY } from './params';
import type { Vec3 } from './vec';

/**
 * Reichweiten und Zeiten der Interaktionen (Prompt 8.5). Nicht geheim: Der Client braucht sie
 * für Hinweise und den Fortschrittsring. Ob eine Interaktion beginnt, läuft und endet,
 * entscheidet allein der Server, die Dauer zählt nur er.
 *
 * Alle Zeiten in Ticks (30 pro Sekunde), alle Strecken in Metern.
 */
export const INTERACT = Object.freeze({
  /** Größter waagerechter Abstand zum Ziel. */
  range: 2.0,
  /** Größter senkrechter Abstand zwischen Körpermitte und Zielpunkt. */
  heightRange: 1.5,
  /** Wer sich während einer Interaktion weiter bewegt, bricht sie ab. */
  moveCancel: 0.3,
  /** Versteck öffnen oder betreten: leer und belegt dauern gleich lang. */
  hideOpenTicks: 30,
  /** So lange ist eine Figur nach dem Verlassen eines Verstecks sichtbar und wehrlos. */
  hideLeaveTicks: 18,
  /** Frühestens so lange nach dem letzten Schalten lässt sich eine Tür wieder bewegen. */
  doorCooldownTicks: 15,
  /** Öffnen eines Containers nach Größe, leer und voll gleich lang. */
  containerTicks: Object.freeze({ small: 45, large: 90 }),
});

/**
 * Liegt ein Punkt in Reichweite einer Figur? Waagerecht höchstens range, senkrecht höchstens
 * INTERACT.heightRange von der Körpermitte: Durch eine Decke hindurch reicht niemand.
 * Ungültige Werte (NaN) sind nie in Reichweite.
 */
export function inReach(feet: Vec3, point: Vec3, range: number): boolean {
  const dx = point.x - feet.x;
  const dz = point.z - feet.z;
  const dy = point.y - (feet.y + BODY.halfHeight);
  return range >= 0 && dx * dx + dz * dz <= range * range && Math.abs(dy) <= INTERACT.heightRange;
}
