import type { WorldObject } from '../systems/api';
import type { Player } from '../world/player';

/**
 * Warum eine Figur einem Betrachter übertragen wird. Der Grund geht mit jeder Entscheidung ins
 * Interest-Protokoll (Abnahme M3, Auswertung M7).
 * - team: Mitglied des eigenen Teams
 * - forced: erzwungen nach einer Wirkung (Prompt 8.4 Regel 1)
 * - invalid: Figur ohne gültige Position, sichtbar für alle im Umkreis
 * - potential: laut Sichtbarkeitsberechnung möglich (mit Vorhalt)
 * - linger: Nachlauf nach dem letzten "potential"
 * - fallback: Rückfallregel bei Überlast oder alter Zeile (macht einen Abnahmelauf ungültig)
 * - workerDown: Die Berechnung ist ausgefallen, Fehler heißen "sichtbar"
 */
export type InterestReason =
  'team' | 'forced' | 'invalid' | 'potential' | 'linger' | 'fallback' | 'workerDown';

/** Eine Figur, die ein Betrachter in diesem Tick als Entität bekommt. */
export interface InterestEntry {
  target: Player;
  /** Team-Platz (1..15) oder Handle (256..49151) dieses Betrachters für das Ziel. */
  handle: number;
  /** Übertragungsstufe 0 bis 3. */
  tier: number;
  /** Neu oder wieder übertragen: Der Datensatz muss voll sein. */
  fresh: boolean;
  reason: InterestReason;
}

/** Ein Teammitglied ohne Sichtkontakt: nur ein grober Marker. */
export interface InterestTeamEntry {
  target: Player;
  /** Team-Platz 1 bis 15. */
  slot: number;
}

/**
 * Was ein Betrachter in diesem Tick bekommt. Dieselbe Liste entscheidet, wer Zeuge eines
 * Ereignisses ist: Wer eine Figur nicht bekommt, erfährt auch nicht, dass sie schießt.
 * Die Felder gehören dem System interest und gelten bis zu dessen nächstem update().
 */
export interface InterestView {
  readonly entities: readonly InterestEntry[];
  readonly objects: readonly WorldObject[];
  /** IDs der Welt-Ziele (Taschen, Hubschrauber), die der Betrachter in diesem Tick bekommt. */
  readonly worldTargets: readonly number[];
  readonly team: readonly InterestTeamEntry[];
}

/**
 * Mitschnitt für Abnahme und Auswertung (docs/design/M3.md 4.4, 8.3, ab M7 Replays): das
 * Interest-Protokoll des Servers ("wer bekam wen, und warum") und alles, was wirklich an einen
 * Client ging. tools/fogcheck vergleicht beides: Kein Byte über eine Figur ohne Eintrag.
 *
 * Die Senke läuft im Tick und darf dort weder schreiben noch warten: sammeln, außerhalb des
 * Ticks ablegen. Die übergebenen Felder gelten nur für die Dauer des Aufrufs.
 */
export interface CaptureSink {
  /** Nach interest.update(), einmal pro verbundenem Betrachter und Tick. */
  interest(tick: number, viewer: Player, view: InterestView): void;
  /** Jede Nachricht an einen Betrachter, in der Reihenfolge auf der Leitung. */
  sent(tick: number, viewer: Player, bytes: Uint8Array): void;
}

export const EMPTY_INTEREST_VIEW: InterestView = Object.freeze({
  entities: Object.freeze([]),
  objects: Object.freeze([]),
  worldTargets: Object.freeze([]),
  team: Object.freeze([]),
});
