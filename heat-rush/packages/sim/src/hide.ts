import type { HideSpotDef } from '@heatrush/content';
import { cosQ16, sinQ16 } from './trig';
import type { Vec3 } from './vec';

/** Näher am Schlitz als dieser Abstand zählt ein Punkt immer als sichtbar. */
const SLIT_NEAR = 1e-6;

/**
 * Liegt ein Punkt im Sichtkegel des Sehschlitzes? Wer in einem Versteck sitzt, sieht nur von
 * slit.origin aus und nur, was waagerecht höchstens halfAngle und senkrecht höchstens halfPitch
 * neben der Richtung des Schlitzes liegt. Ob dazwischen eine Wand steht, prüft der Server
 * zusätzlich mit Strahlen.
 *
 * Gerechnet wird ohne Winkelfunktionen der Engine (nur die Tabellen aus trig.ts): Client und
 * Server kommen bitgleich zum selben Ergebnis.
 */
export function inSlit(spot: HideSpotDef, point: Vec3): boolean {
  const slit = spot.slit;
  const dx = point.x - slit.origin[0];
  const dy = point.y - slit.origin[1];
  const dz = point.z - slit.origin[2];
  if (!Number.isFinite(dx) || !Number.isFinite(dy) || !Number.isFinite(dz)) return false;
  const horizontal = Math.sqrt(dx * dx + dz * dz);
  if (horizontal < SLIT_NEAR && Math.abs(dy) < SLIT_NEAR) return true;

  // Anteil in Richtung des Schlitzes und quer dazu. Yaw 0 blickt nach +Z, 16384 nach +X.
  const forward = dx * sinQ16(slit.yaw) + dz * cosQ16(slit.yaw);
  const sideways = Math.abs(dx * cosQ16(slit.yaw) - dz * sinQ16(slit.yaw));
  if (forward <= 0) return false;
  // |Winkel| <= halfAngle, ohne atan: quer * cos <= vorwärts * sin.
  if (sideways * cosQ16(slit.halfAngle) > forward * sinQ16(slit.halfAngle)) return false;
  return Math.abs(dy) * cosQ16(slit.halfPitch) <= horizontal * sinQ16(slit.halfPitch);
}
