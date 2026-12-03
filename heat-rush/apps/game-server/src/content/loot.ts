import type { LootTable } from './types';

/**
 * Beute-Tabellen der Container. Sie stehen nur im Server: Der Inhalt eines Containers entsteht
 * erst beim Öffnen aus world.random und geht nur an den Spieler, der geöffnet hat.
 *
 * Eine Tabelle bestimmt nur, welche Gegenstände wie oft vorkommen: Das Gewicht eines Eintrags ist
 * seine Seltenheit. Wert, Kategorie, Gewicht und Volumen eines Stücks kommen aus LOOT_TYPES in
 * loop.server.ts (seit M4): systems/loot.ts würfelt den Wert beim Herausnehmen aus world.random
 * zwischen minValue und maxValue, höchstens limits.crime.maxItemValue.
 *
 * Die Mischung der beiden Tabellen ist für die Container des Blockviertels von Hand gesetzt.
 */
// TODO(HR) M6: Beute-Tabellen des Auftraggebers je Ort (Level-Editor). Port Solano nutzt bis
// dahin dieselben beiden Tabellen.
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
