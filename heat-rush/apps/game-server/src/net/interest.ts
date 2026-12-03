import type { WorldObject } from '../systems/api';
import type { Player } from '../world/player';
import type { Vehicle } from '../world/vehicle';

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
 *
 * Seit M5 (docs/design/M5.md 4.9) für Fahrzeuge und NPCs:
 * - own: das Fahrzeug, in dem der Betrachter sitzt
 * - occupant: Ein Insasse wird übertragen, also auch sein Fahrzeug
 * - plan: NPC auf dem Fahrplan, nach Entfernung und PVS (ohne Strahl)
 * - real: gestörter NPC, echte Lage mit Sichtlinie (Schattenregel)
 * - shadow: gestörter NPC, Plan-Lage für den, der ihn schon hatte und den Plan nicht sieht
 */
export type InterestReason =
  | 'team'
  | 'forced'
  | 'invalid'
  | 'potential'
  | 'linger'
  | 'fallback'
  | 'workerDown'
  | 'own'
  | 'occupant'
  | 'plan'
  | 'real'
  | 'shadow';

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

/** Seit M5: ein Spielerfahrzeug, das ein Betrachter in diesem Tick bekommt. */
export interface InterestVehicleEntry {
  vehicle: Vehicle;
  /** Handle 256..49151 dieses Betrachters (aus demselben Vorrat wie die Figuren). */
  handle: number;
  /** Übertragungsstufe 0 oder 1. */
  tier: number;
  /** Neu oder wieder übertragen: Der Datensatz muss voll sein. */
  fresh: boolean;
  reason: InterestReason;
}

/**
 * Seit M5: ein NPC (Passant oder NPC-Fahrzeug), den ein Betrachter in diesem Tick bekommt. Ein
 * Schatten zeigt die Plan-Lage, sonst gilt die echte Lage (4.4 Schattenregel).
 */
export interface InterestNpcEntry {
  /** Index in World.npcs und die Generation, für die der Eintrag gilt. */
  index: number;
  generation: number;
  handle: number;
  /** Übertragungsstufe 2 oder 3. */
  tier: number;
  fresh: boolean;
  reason: InterestReason;
  /** true: Plan-Lage (Schatten), false: echte Lage. */
  shadow: boolean;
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
  /**
   * IDs der Welt-Ziele (Taschen, Hubschrauber, seit M5 Nagelgurte), die der Betrachter in diesem
   * Tick bekommt.
   */
  readonly worldTargets: readonly number[];
  readonly team: readonly InterestTeamEntry[];
  /**
   * Seit M5: IDs der Kameras, die der Betrachter in diesem Tick neu bekommen darf (Regel aus M4
   * 4.4: PVS-Zelle in Sicht und näher als fog.nearRange). Geprüft nur in seinen langsamen Ticks
   * (fog.slowIntervalTicks), sonst leer. Kameras sind fest im Level und verschwinden nie: Wer
   * eine hat, behält sie. Optional wie vehicles: Fehlt das Feld, bekommt er keine.
   */
  readonly cameras?: readonly number[];
  /**
   * Seit M5: Spielerfahrzeuge und NPCs. Optional, damit Mitschnitte und Tests aus M3/M4 gültig
   * bleiben: Fehlt das Feld, bekommt der Betrachter keine.
   */
  readonly vehicles?: readonly InterestVehicleEntry[];
  readonly npcs?: readonly InterestNpcEntry[];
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
  cameras: Object.freeze([]),
  vehicles: Object.freeze([]),
  npcs: Object.freeze([]),
});
