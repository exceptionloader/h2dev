import type { HideSpotDef, LevelDef } from '@heatrush/content';
import { VIS_SLOTS, VisFlag, type Pvs, type VisFrame } from './types';
import { WorldTargetFlag } from './world-targets';

/** Bytes einer Zeile der Vorauswahl: ein Bit pro Ziel-Slot. */
export const VIS_MASK_ROW_BYTES = VIS_SLOTS / 8;
/** Bytes der ganzen Vorauswahl (Betrachter × Ziel). */
export const VIS_MASK_BYTES = VIS_SLOTS * VIS_MASK_ROW_BYTES;

/** Größere Beträge sind keine Koordinaten einer Karte, sondern ein Fehler im aufrufenden Code. */
const MAX_COORDINATE = 1e6;

/** Eine Zahl, mit der sich rechnen lässt (schließt NaN und unendlich aus). */
export function isCoordinate(value: number): boolean {
  return value >= -MAX_COORDINATE && value <= MAX_COORDINATE;
}

/** Steht in der Vorauswahl, dass viewer das Ziel target sehen könnte? */
export function maskAllows(mask: Uint8Array, viewer: number, target: number): boolean {
  return (mask[viewer * VIS_MASK_ROW_BYTES + (target >> 3)]! & (1 << (target & 7))) !== 0;
}

/**
 * Vorauswahl durch das PVS als Bitmatrix: Bit (Betrachter, Ziel) ist gesetzt, wenn beide in
 * einer gültigen Zelle stehen und die Tabelle Sicht zwischen den Zellen nicht ausschließt.
 *
 * Die Matrix füllt immer der Haupt-Thread, auch für den Worker: Die Schnittstelle Pvs gibt ihre
 * Tabelle nicht als teilbaren Puffer heraus, und der Worker soll nichts außer geprüften Zahlen
 * lesen. Gerechnet wird nur, was sich geändert hat: Wechselt eine Figur die Zelle oder ihre
 * Rolle, werden ihre Zeile und ihre Spalte neu gefüllt. Steht alles still oder bleibt jeder in
 * seiner Zelle, kostet ein Tick 128 Aufrufe von cellOf und keinen von canSee.
 */
export class PvsMask {
  readonly bits = new Uint8Array(VIS_MASK_BYTES);
  private readonly cells = new Int32Array(VIS_SLOTS).fill(-1);
  private readonly roles = new Uint8Array(VIS_SLOTS);
  private readonly rowDirty = new Uint8Array(VIS_SLOTS);
  private readonly columnDirty = new Uint8Array(VIS_SLOTS);
  private readonly spots = new Map<number, HideSpotDef>();

  constructor(
    private readonly pvs: Pvs,
    level: LevelDef,
  ) {
    for (const spot of level.hideSpots ?? []) this.spots.set(spot.id, spot);
  }

  /** Bringt die Matrix auf den Stand dieses Frames. */
  update(frame: VisFrame): void {
    const count = Math.max(0, Math.min(VIS_SLOTS, frame.count | 0));
    const { cells, roles, rowDirty, columnDirty, pvs } = this;
    let dirty = false;
    for (let slot = 0; slot < VIS_SLOTS; slot++) {
      const flags = slot < count ? frame.flags[slot]! : 0;
      const role = flags & (VisFlag.Target | VisFlag.Viewer | WorldTargetFlag.Sky);
      let cell = -1;
      if (role !== 0) {
        let x = frame.x[slot]!;
        let y = frame.y[slot]!;
        let z = frame.z[slot]!;
        // Im Versteck zählt der Sehschlitz: Der Fußpunkt steckt in der Geometrie des Schranks
        // und läge damit in keiner gültigen Zelle.
        const spot =
          (flags & VisFlag.Hidden) !== 0 ? this.spots.get(frame.hideSpot[slot]!) : undefined;
        if (spot) {
          x = spot.slit.origin[0];
          y = spot.slit.origin[1];
          z = spot.slit.origin[2];
        }
        if (isCoordinate(x) && isCoordinate(y) && isCoordinate(z)) cell = pvs.cellOf(x, y, z);
      }
      const changed = cell !== cells[slot] || role !== roles[slot];
      rowDirty[slot] = changed ? 1 : 0;
      columnDirty[slot] = changed ? 1 : 0;
      if (changed) dirty = true;
      cells[slot] = cell;
      roles[slot] = role;
    }
    if (!dirty) return;

    const bits = this.bits;
    for (let viewer = 0; viewer < VIS_SLOTS; viewer++) {
      const wholeRow = rowDirty[viewer] === 1;
      const sees = (roles[viewer]! & VisFlag.Viewer) !== 0;
      // Eine Zeile ohne Betrachter ist schon leer: Sie wurde beim letzten Wechsel der Rolle ganz
      // neu gesetzt. Seit M5 hat der Frame 384 Slots, aber nur die Figuren sind Betrachter.
      if (!sees && !wholeRow) continue;
      const from = cells[viewer]!;
      const base = viewer * VIS_MASK_ROW_BYTES;
      for (let target = 0; target < VIS_SLOTS; target++) {
        if (!wholeRow && columnDirty[target] === 0) continue;
        const possible =
          sees &&
          target !== viewer &&
          (roles[target]! & VisFlag.Target) !== 0 &&
          from >= 0 &&
          // Der Hubschrauber steht über jeder Zelle des PVS: Über ihn entscheiden nur Strahlen.
          ((roles[target]! & WorldTargetFlag.Sky) !== 0 ||
            (cells[target]! >= 0 && pvs.canSee(from, cells[target]!)));
        const index = base + (target >> 3);
        const bit = 1 << (target & 7);
        if (possible) bits[index]! |= bit;
        else bits[index]! &= ~bit;
      }
    }
  }
}
