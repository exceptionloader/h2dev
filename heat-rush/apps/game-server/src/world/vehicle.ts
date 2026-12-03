import type { Faction } from '@heatrush/protocol';
import type { VehicleDef, VehicleState } from '@heatrush/sim';

/*
 * Fahrzeuge und Verweise auf Entitäten (docs/design/M5.md 4.1, 4.2). Die Typen stehen im Kern,
 * weil World, interest, net und mehrere Systeme sie lesen. Ändern darf ein Fahrzeug nur das System
 * vehicles (Lage, Sitze, Schaden) und, für vehicle.loot, das System street.
 */

/**
 * Verweis auf eine Entität der Welt (seit M5). Ersetzt die Spieler-ID dort, wo auch Fahrzeuge
 * und NPCs gemeint sein können: witnesses.of, interest und interact.
 * - player: Player.id
 * - vehicle: Vehicle.id
 * - npc: Index im NpcStore (zusammen mit NpcStore.generation, siehe dort)
 */
export interface EntityRef {
  readonly kind: 'player' | 'vehicle' | 'npc';
  readonly id: number;
}

/**
 * Woher ein Fahrzeug kommt: gekauft und aus der Garage gerufen (owned), Dienstwagen (service),
 * gestohlen (taken), Straßensperre (block) oder ein NPC-Fahrzeug in voller Simulation (npc).
 */
export type VehicleOrigin = 'owned' | 'service' | 'taken' | 'block' | 'npc';

/** Seite und Party, denen ein Fahrzeug zugerechnet wird (wie sameTeam bei Figuren). */
export interface VehicleTeam {
  readonly faction: Faction;
  /** 0 = allein: Dann gehört es nur owner. */
  readonly party: number;
}

/**
 * Diebesgut auf Rädern (4.6, Besitzer street). itemId ist das Item im Ledger (state in_play),
 * solange pending false ist. team ist das Team des Diebs: Nur es darf einsteigen.
 */
export interface VehicleLoot {
  itemId: number;
  team: VehicleTeam;
  /** Player.id des Diebs. */
  thief: number;
  reported: boolean;
  /** mintLoot steht noch aus: Das Fahrzeug ist noch kein Item. */
  pending: boolean;
  /** Tick, an dem es ohne Insassen aus dem Team verfällt (5.400 Ticks ohne Team). */
  expireTick: number;
}

/** So viele Ticks Historie hält jedes Fahrzeug für das Zurückspulen von Treffern (4.2). */
export const VEHICLE_HISTORY_TICKS = 15;
/** Sitze eines Fahrzeugs auf der Leitung und im Server (Fahrer ist Sitz 0). */
export const VEHICLE_SEATS = 4;

/**
 * Ein Fahrzeug (4.2). Höchstens 120 Spielerfahrzeuge und 20 voll simulierte NPC-Fahrzeuge. Die
 * Objekte liegen in einem Pool des Systems vehicles: Kein Feld wird pro Tick neu angelegt.
 */
export interface Vehicle {
  /** Server-interne ID (1..). Auf der Leitung trägt es pro Betrachter ein Handle aus interest. */
  readonly id: number;
  def: VehicleDef;
  /** Zustand nach dem letzten Tick. */
  state: VehicleState;
  /** Letzter Zustand, der isValidVehicleState erfüllte und in den Grenzen lag. */
  lastValid: VehicleState;
  /**
   * Zustände der letzten VEHICLE_HISTORY_TICKS Ticks für rewind (Schüsse mit Sicht-Tick), Platz
   * tick % VEHICLE_HISTORY_TICKS. historyTick nennt den Tick jedes Platzes (-1: leer).
   */
  readonly history: VehicleState[];
  readonly historyTick: Int32Array;
  origin: VehicleOrigin;
  /** Player.id des Besitzers, 0 = keiner (Sperre, NPC, verlassenes Diebesgut). */
  owner: number;
  team: VehicleTeam | null;
  /** 0..def.health. 0 ist ein Wrack. */
  health: number;
  /** Platte Reifen als Bitmaske (Bit 0 vorn links .. Bit 3 hinten rechts). */
  tires: number;
  siren: boolean;
  /** Lack 0..15. */
  paint: number;
  /** Player.id je Sitz, 0 = frei. Länge VEHICLE_SEATS. */
  readonly seats: number[];
  /** Simuliert gerade. Ein schlafendes Fahrzeug kostet keine Rechenzeit. */
  awake: boolean;
  /** Tick der letzten Nutzung (Abräumen nach 9.000 Ticks ohne Team in der Nähe). */
  lastUsedTick: number;
  /** Diebesgut (Besitzer street), sonst null. */
  loot: VehicleLoot | null;
  /** Gesperrt: niemand steigt ein (Buchung extract steht aus, Sperre). */
  locked: boolean;
  /** Platz im Sichtbarkeits-Frame (VEHICLE_SLOT_BASE..), -1: keiner. */
  visSlot: number;
  /** Index im NpcStore, wenn es ein gestörtes NPC-Fahrzeug ist (origin npc), sonst -1. */
  npc: number;
}

/** Wer im Fahrzeug sitzt. Gesetzt nur von movement (mount, unmount). */
export interface PlayerMount {
  /** Vehicle.id */
  readonly vehicle: number;
  /** 0 Fahrer, 1..3 Mitfahrer. */
  readonly seat: number;
}
