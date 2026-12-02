import type { LootTable } from './types';

/**
 * Beute-Tabellen. Sie stehen nur im Server: Der Inhalt eines Containers entsteht erst beim
 * Öffnen aus world.random und geht nur an den Spieler, der geöffnet hat.
 */
// TODO(HR) M4: echte Tabellen mit Werten und Seltenheiten. Bis dahin Platzhalter.
export const LOOT_TABLES: Readonly<Record<number, LootTable>> = Object.freeze({
  /** Kleinkram: Kasse, Spind */
  1: {
    min: 0,
    max: 4,
    entries: [
      { item: 1, weight: 6 },
      { item: 3, weight: 2 },
      { item: 4, weight: 2 },
      { item: 7, weight: 1 },
    ],
  },
  /** Wertsachen: Kiste, Tresor */
  2: {
    min: 0,
    max: 12,
    entries: [
      { item: 1, weight: 4 },
      { item: 2, weight: 3 },
      { item: 5, weight: 2 },
      { item: 6, weight: 1 },
      { item: 8, weight: 1 },
    ],
  },
});
