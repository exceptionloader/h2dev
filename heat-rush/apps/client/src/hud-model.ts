import { pitchToRadians } from '@heatrush/client-core';
import type { Side } from '@heatrush/content';
import { Faction, InputDevice, MAX_HEAT, PlayerStatus, TICK_RATE } from '@heatrush/protocol';
import { spreadAngle, weaponInSlot, type WeaponDef } from '@heatrush/sim';
import type { TextKey } from './i18n';

/** Kleinste Lücke des Fadenkreuzes in Pixeln, damit die Mitte immer frei bleibt. */
export const CROSSHAIR_MIN_GAP = 3;
/** Größte Lücke: Dahinter sagt das Fadenkreuz nichts mehr aus und verdeckt nur das Bild. */
export const CROSSHAIR_MAX_GAP = 160;

export const STATUS_KEYS: Readonly<Record<PlayerStatus, TextKey>> = Object.freeze({
  [PlayerStatus.Alive]: 'status.alive',
  [PlayerStatus.Dead]: 'status.dead',
  [PlayerStatus.Stunned]: 'status.stunned',
  [PlayerStatus.Surrendering]: 'status.surrendering',
  [PlayerStatus.Surrendered]: 'status.surrendered',
  [PlayerStatus.Cuffed]: 'status.cuffed',
  [PlayerStatus.Jailed]: 'status.jailed',
  [PlayerStatus.Extracted]: 'status.extracted',
});

export const DEVICE_KEYS: Readonly<Record<InputDevice, TextKey>> = Object.freeze({
  [InputDevice.MouseKeyboard]: 'device.mouseKeyboard',
  [InputDevice.Touch]: 'device.touch',
  [InputDevice.Gamepad]: 'device.gamepad',
});

export function sideOf(faction: Faction | null): Side | null {
  if (faction === null) return null;
  return faction === Faction.Police ? 'police' : 'crew';
}

/** Anteil der Lebensleiste, 0 bis 1. Der Wert kommt vom Server und wird trotzdem begrenzt. */
export function healthFraction(health: number): number {
  if (!(health > 0)) return 0; // auch NaN
  return Math.min(1, health / 100);
}

/** Wie viele der fünf Heat-Punkte gefüllt sind. */
export function heatLevel(heat: number): number {
  if (!(heat > 0)) return 0;
  return Math.min(MAX_HEAT, Math.floor(heat));
}

/** Restzeit eines Status in ganzen Sekunden (aufgerundet), null bei unbegrenztem Status. */
export function statusSeconds(statusTicks: number): number | null {
  if (!(statusTicks > 0)) return null;
  return Math.ceil(statusTicks / TICK_RATE);
}

/** Waffe im Slot der eigenen Seite, undefined bei leerem Slot oder unbekannter Seite. */
export function weaponFor(side: Side | null, slot: number): WeaponDef | undefined {
  return side === null ? undefined : weaponInSlot(side, slot);
}

/**
 * Halbe Öffnung des Fadenkreuzes in Pixeln: der Streukegel der Waffe (öffentlicher Wert aus
 * `packages/sim`), auf den Bildschirm projiziert. Ohne Waffe bleibt die kleinste Lücke.
 *
 * @param fovY vertikaler Öffnungswinkel der Kamera in Bogenmaß
 * @param viewportHeight Höhe des Bildes in CSS-Pixeln
 */
export function crosshairGap(
  weapon: WeaponDef | undefined,
  burst: number,
  fovY: number,
  viewportHeight: number,
): number {
  if (!weapon || !(viewportHeight > 0) || !(fovY > 0)) return CROSSHAIR_MIN_GAP;
  const spread = pitchToRadians(spreadAngle(weapon, burst));
  const gap = ((viewportHeight / 2) * Math.tan(spread)) / Math.tan(fovY / 2);
  if (!Number.isFinite(gap)) return CROSSHAIR_MIN_GAP;
  return Math.max(CROSSHAIR_MIN_GAP, Math.min(CROSSHAIR_MAX_GAP, gap));
}
