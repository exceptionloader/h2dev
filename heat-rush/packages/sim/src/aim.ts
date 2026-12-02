import { PITCH_LIMIT } from '@heatrush/protocol';
import { cosQ16, sinQ16 } from './trig';
import type { Vec3 } from './vec';

/**
 * Größter halber Öffnungswinkel für deviate (45°). Waffen liegen weit darunter. Die Grenze
 * hält den Tangens endlich, falls jemand einen unsinnigen Wert übergibt.
 */
export const MAX_DEVIATION_ANGLE = 8192;

/** Unterhalb dieser Länge gilt ein Vektor als "ohne Richtung". */
const MIN_LENGTH = 1e-9;

function finiteOrZero(value: number): number {
  return Number.isFinite(value) ? value : 0;
}

function clamp01(value: number): number {
  if (!(value > 0)) return 0; // auch NaN
  return value < 1 ? value : 1;
}

/**
 * Addiert eine Auslenkung (zum Beispiel den Rückstoß) auf eine Blickrichtung und liefert wieder
 * gültige Protokoll-Winkel: Yaw läuft um (0..65535), Pitch wird bei ±PITCH_LIMIT begrenzt.
 * Das Ergebnis ist immer ganzzahlig, weil sinQ16/cosQ16 nur ganze Einheiten kennen.
 *
 * Server und Client rechnen damit dieselbe Schussrichtung aus Eingabe plus Rückstoß.
 */
export function applyAngles(
  yaw: number,
  pitch: number,
  dYaw: number,
  dPitch: number,
): { yaw: number; pitch: number } {
  const nextYaw = Math.round(finiteOrZero(yaw) + finiteOrZero(dYaw)) & 0xffff;
  const sum = Math.round(finiteOrZero(pitch) + finiteOrZero(dPitch));
  const nextPitch = Math.max(-PITCH_LIMIT, Math.min(PITCH_LIMIT, sum));
  // Math.round kann -0 liefern. Protokoll-Winkel sind einfache ganze Zahlen.
  return { yaw: nextYaw, pitch: nextPitch === 0 ? 0 : nextPitch };
}

/**
 * Lenkt eine Richtung zufällig innerhalb eines Kegels ab (Streuung).
 *
 * Die Funktion selbst würfelt nicht: `roll01` und `turn01` sind zwei Zahlen aus [0, 1), die der
 * Aufrufer liefert. Der Server übergibt geheimen Zufall aus `world.random`. Der Client kennt
 * diese Werte vor dem Schuss nicht und kann die Abweichung deshalb nicht ausgleichen.
 *
 * Verteilung: gleichmäßig über die Kreisscheibe des Kegels (Schnitt in 1 m Entfernung). Jeder
 * Fleck gleicher Fläche wird gleich oft getroffen, die Mitte wird nicht bevorzugt.
 *
 * @param dir Richtung, muss nicht normiert sein
 * @param angleUnits halber Öffnungswinkel in Protokoll-Einheiten (65536 = 360°)
 * @param roll01 bestimmt den Abstand von der Mitte
 * @param turn01 bestimmt die Richtung der Ablenkung um die Achse
 * @returns Einheitsvektor, höchstens `angleUnits` von `dir` entfernt
 */
export function deviate(dir: Vec3, angleUnits: number, roll01: number, turn01: number): Vec3 {
  const length = Math.sqrt(dir.x * dir.x + dir.y * dir.y + dir.z * dir.z);
  // Ohne Richtung gibt es nichts abzulenken. Der Aufrufer bekommt seinen Wert zurück, und
  // SimWorld.raycast wertet eine solche Richtung als ungültige Abfrage.
  if (!(length > MIN_LENGTH) || !Number.isFinite(length)) return { x: dir.x, y: dir.y, z: dir.z };
  const dx = dir.x / length;
  const dy = dir.y / length;
  const dz = dir.z / length;

  const half = Math.min(MAX_DEVIATION_ANGLE, Math.floor(finiteOrZero(angleUnits)));
  if (half <= 0) return { x: dx, y: dy, z: dz };

  // Radius auf der Scheibe in 1 m Entfernung. Die Wurzel macht die Verteilung flächentreu.
  const radius = (sinQ16(half) / cosQ16(half)) * Math.sqrt(clamp01(roll01));
  // Drehung um die Achse. sinQ16/cosQ16 kennen nur ganze Einheiten, dazwischen wird linear
  // gemischt. So geht nichts vom Zufallswert verloren. Der gemischte Zeiger ist um höchstens
  // ein Milliardstel kürzer als 1, der Schuss bleibt also sicher im Kegel.
  const scaled = clamp01(turn01) * 65536;
  const turn = Math.floor(scaled);
  const mix = scaled - turn;
  const a = radius * (cosQ16(turn) + (cosQ16(turn + 1) - cosQ16(turn)) * mix);
  const b = radius * (sinQ16(turn) + (sinQ16(turn + 1) - sinQ16(turn)) * mix);

  // Zwei Achsen senkrecht zur Richtung. Als Hilfsachse dient die Weltachse, zu der die Richtung
  // am wenigsten parallel ist. So bleibt das Kreuzprodukt auch bei steilem Blick stabil.
  const ax = Math.abs(dx);
  const ay = Math.abs(dy);
  const az = Math.abs(dz);
  let hx = 0;
  let hy = 0;
  let hz = 0;
  if (ay <= ax && ay <= az) hy = 1;
  else if (ax <= az) hx = 1;
  else hz = 1;
  // u = Hilfsachse × Richtung, v = Richtung × u
  let ux = hy * dz - hz * dy;
  let uy = hz * dx - hx * dz;
  let uz = hx * dy - hy * dx;
  const uLength = Math.sqrt(ux * ux + uy * uy + uz * uz);
  ux /= uLength;
  uy /= uLength;
  uz /= uLength;
  const vx = dy * uz - dz * uy;
  const vy = dz * ux - dx * uz;
  const vz = dx * uy - dy * ux;

  const rx = dx + ux * a + vx * b;
  const ry = dy + uy * a + vy * b;
  const rz = dz + uz * a + vz * b;
  const rLength = Math.sqrt(rx * rx + ry * ry + rz * rz);
  return { x: rx / rLength, y: ry / rLength, z: rz / rLength };
}
