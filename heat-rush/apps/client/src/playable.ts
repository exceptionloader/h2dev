/*
 * Signal "spielbar" für die Ladezeit (docs/design/M5.md 1.3 Zeile 2): Der Client setzt einmal pro
 * Seitenaufruf eine Marke in die Performance-Zeitleiste, sobald alle vier Bedingungen gelten.
 * pnpm perf:load liest sie über die Performance-API. Nur eine Marke: kein Zugang über window,
 * keine Debug-Funktion (8.5), und sie verrät nichts, was der Spieler nicht ohnehin sieht.
 */

/** Name der Marke (performance.getEntriesByName). */
export const PLAYABLE_MARK = 'heatrush:playable';

/** Kollisions-Kacheln um die Figur bis "spielbar": Ring 1, also 3 × 3. */
export const PLAYABLE_TILE_RING = 1;

/** Was in einem Bild für "spielbar" gelten muss. */
export interface PlayableConditions {
  /** Der erste Snapshot ist verarbeitet (eigener Zustand bekannt). */
  snapshot: boolean;
  /** Die 3 × 3 Kollisions-Kacheln um die Figur sind geladen (ohne Kacheln immer true). */
  tiles: boolean;
  /** Die Darstellungs-Kachel des Bezirks unter der Figur ist geladen (ohne Bezirke true). */
  district: boolean;
  /** Eingabe frei: kein Menü, keine Einstellungen, keine Meldung über dem Spiel. */
  input: boolean;
}

export function isPlayable(conditions: PlayableConditions): boolean {
  return conditions.snapshot && conditions.tiles && conditions.district && conditions.input;
}

/**
 * Setzt die Marke beim ersten Bild, in dem alles gilt, und danach nie wieder: Ein Neuverbinden
 * oder eine zweite Runde misst keine Ladezeit mehr.
 */
export class PlayableMark {
  private reached = false;

  constructor(
    private readonly mark: (name: string) => void = (name) => {
      performance.mark(name);
    },
  ) {}

  get done(): boolean {
    return this.reached;
  }

  /** Einmal pro Bild. true genau in dem Bild, in dem die Marke gesetzt wurde. */
  update(conditions: PlayableConditions): boolean {
    if (this.reached || !isPlayable(conditions)) return false;
    this.reached = true;
    this.mark(PLAYABLE_MARK);
    return true;
  }
}
