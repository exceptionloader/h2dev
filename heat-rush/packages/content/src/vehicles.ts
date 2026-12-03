import type { TextKey } from './i18n';

/**
 * Öffentliche Daten zu Fahrzeugen (seit M5, docs/design/M5.md 3.2). Die Fahrphysik steht in
 * packages/sim (VEHICLES), die Werte als Diebesgut nur im Server.
 */

/**
 * Die 16 Lackierungen als Farbe (sRGB, hex). Der Index ist VehicleLook.paint auf der Leitung.
 * Lackierungen als Kosmetik kommen erst mit M8: Bis dahin wählt der Server sie.
 */
export const VEHICLE_PAINTS: readonly string[] = Object.freeze([
  '#f2f2ee',
  '#1c1d21',
  '#a9adb3',
  '#5d6168',
  '#c4282d',
  '#2f66c9',
  '#1f2d55',
  '#2f8a4c',
  '#8fd14f',
  '#f2c230',
  '#ec7a1c',
  '#7b45b5',
  '#ee8fb8',
  '#6b4429',
  '#d8c7a0',
  '#22a6a1',
]);

/** Namen der Lackierungen in derselben Reihenfolge (Einsatz-Lagebild: „rote Limousine“). */
export const VEHICLE_PAINT_NAMES: readonly TextKey[] = Object.freeze([
  'vehicle.paintWhite',
  'vehicle.paintBlack',
  'vehicle.paintSilver',
  'vehicle.paintGray',
  'vehicle.paintRed',
  'vehicle.paintBlue',
  'vehicle.paintNavy',
  'vehicle.paintGreen',
  'vehicle.paintLime',
  'vehicle.paintYellow',
  'vehicle.paintOrange',
  'vehicle.paintPurple',
  'vehicle.paintPink',
  'vehicle.paintBrown',
  'vehicle.paintBeige',
  'vehicle.paintTeal',
]);

/** Name jedes Modells 1..7 (VehicleModelId in packages/sim). */
export const VEHICLE_NAMES: Readonly<Record<1 | 2 | 3 | 4 | 5 | 6 | 7, TextKey>> = Object.freeze({
  1: 'vehicle.compact',
  2: 'vehicle.sedan',
  3: 'vehicle.van',
  4: 'vehicle.sport',
  5: 'vehicle.patrol',
  6: 'vehicle.truck',
  7: 'vehicle.barrier',
});

/**
 * Outfits der Passanten, nur aus dem Bereich der Crew (0..31): Ein Passant sieht nie wie ein
 * Polizist aus. Spieler können dieselben Outfits tragen und in der Menge untertauchen.
 */
export const NPC_OUTFITS: readonly number[] = Object.freeze([
  1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19, 20,
]);

/** Arten von Garagen (GarageType im Protokoll): 1 Crew, 2 Polizei. */
export const GARAGE_KINDS: Readonly<Record<1 | 2, { nameKey: TextKey }>> = Object.freeze({
  1: Object.freeze({ nameKey: 'garage.crew' as TextKey }),
  2: Object.freeze({ nameKey: 'garage.police' as TextKey }),
});

/**
 * Freischaltungen im Laden (5.2): Ohne diese SKU ruft ein Spieler das Modell nicht aus der
 * Garage. Der Streifenwagen (5) braucht keine, er gehört der Polizei.
 */
export const VEHICLE_SKUS: Readonly<Partial<Record<1 | 2 | 3 | 4 | 5, string>>> = Object.freeze({
  1: 'vehicle.compact',
  2: 'vehicle.sedan',
});
