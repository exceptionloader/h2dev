/**
 * Welt-Ziele im Sichtbarkeits-Frame (docs/design/M4.md 4.11): Taschen und der Hubschrauber
 * belegen die Slots WORLD_TARGET_SLOT_BASE bis VIS_SLOTS - 1. Ein Welt-Ziel hat genau einen
 * Zielpunkt (seine Position), keine Zeile und keinen Sehschlitz.
 *
 * NUR SERVERSEITIG.
 */
import { VisFlag, type VisFrame, type VisibilityBackend } from './types';

/**
 * Die Bits der Welt-Ziele in VisFrame.flags. Sie sind in VisFlag definiert, damit es für das
 * Flag-Byte nur eine Quelle gibt und sich keine Bits überschneiden. Der Name bleibt für die
 * bestehenden Aufrufer (interest, pass, pvs-mask).
 */
export const WorldTargetFlag = {
  World: VisFlag.World,
  Sky: VisFlag.Sky,
} as const;

/** Schreibt die Welt-Ziele eines Ticks in den Frame, direkt bevor er berechnet wird. */
export interface WorldTargetWriter {
  writeWorldTargets(frame: VisFrame): void;
}

/** Eine Sichtbarkeitsberechnung, die Welt-Ziele kennt (InlineVisibility, WorkerVisibility). */
export interface WorldTargetHost {
  setWorldTargetWriter(writer: WorldTargetWriter | null): void;
}

export function supportsWorldTargets(
  backend: VisibilityBackend,
): backend is VisibilityBackend & WorldTargetHost {
  return typeof (backend as Partial<WorldTargetHost>).setWorldTargetWriter === 'function';
}
