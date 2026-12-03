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
 * Fahrzeuge (seit M5, docs/design/M5.md 4.2 und 4.6). Einsteigen hält Interact enterTicks lang
 * an einer Tür (höchstens doorRange zum Türpunkt), Kurzschließen hotwireTicks an der Fahrertür.
 * Ein- und Aussteigen nur bis zu den genannten Tempi in m/s.
 */
export const VEHICLE_ACT = Object.freeze({
  enterTicks: 20,
  hotwireTicks: 150,
  doorRange: 2.0,
  enterMaxSpeed: 2,
  exitMaxSpeed: 8,
});

/**
 * Vorhalt der Sichtbarkeit für einen Betrachter im Fahrzeug (Prompt 8.2): zwischen min und max
 * Metern entlang der Fahrtrichtung. Mehr als 16 m bräuchte ein Fahrzeug über 40 m/s.
 */
export const VEHICLE_REACH = Object.freeze({ min: 1, max: 16 });

/**
 * Weitere Zeiten und Reichweiten der Straße (seit M5). Der Client braucht sie für Hinweise
 * und den Fortschrittsring, entscheiden tut allein der Server.
 */
export const STREET_ACT = Object.freeze({
  /** Taschendiebstahl: Interact halten, höchstens so weit vom Passanten. */
  pickpocketTicks: 60,
  pickpocketRange: 1.5,
  /** Sicherstellen eines gemeldeten Diebesguts auf Rädern durch die Polizei. */
  seizeVehicleTicks: 90,
  /** Fahrzeug aus der Garage rufen. */
  garageTicks: 60,
  garageRange: 2.0,
  /** Nagelgurt auslegen (zu Fuß) und wann er scharf ist. */
  spikeLayTicks: 60,
  spikeArmTicks: 30,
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
