/**
 * Namen für Outfits, Gegenstände und Container-Arten. Nichts Geheimes: Werte, Gewichte und
 * Beute-Tabellen liegen nur im Server (apps/game-server/src/content).
 */
import type { TextKey } from './i18n';
import type { Side } from './level';

export interface OutfitDef {
  nameKey: TextKey;
  /** Wem das Outfit gehört. Uniformen (32 bis 63) trägt nur die Polizei. */
  side: Side;
}

/** Outfits 0 bis 31 gehören der Crew, 32 bis 63 sind Uniformen der Polizei. */
export const POLICE_OUTFIT_MIN = 32;
export const OUTFIT_COUNT = 64;

// TODO(HR) M8: echte Outfits (Kosmetik-Shop). Bis dahin zwei Platzhalter pro Seite.
export const OUTFITS: Readonly<Record<number, OutfitDef>> = Object.freeze({
  0: { nameKey: 'outfit.crewStreet', side: 'crew' },
  1: { nameKey: 'outfit.crewHoodie', side: 'crew' },
  32: { nameKey: 'outfit.policePatrol', side: 'police' },
  33: { nameKey: 'outfit.policeTactical', side: 'police' },
});

/** Outfit, mit dem eine Seite einsteigt. */
export function defaultOutfit(side: Side): number {
  return side === 'police' ? POLICE_OUTFIT_MIN : 0;
}

export interface ItemDef {
  nameKey: TextKey;
}

/**
 * Gegenstände und Beute-Arten, nur mit Namen. Werte, Gewichte, Volumen und Kategorien stehen
 * nur im Server (apps/game-server/src/content/loop.server.ts), Preise nur in der API.
 */
export const ITEMS: Readonly<Record<number, ItemDef>> = Object.freeze({
  1: { nameKey: 'item.cash' },
  2: { nameKey: 'item.jewelry' },
  3: { nameKey: 'item.watch' },
  4: { nameKey: 'item.phone' },
  5: { nameKey: 'item.laptop' },
  6: { nameKey: 'item.goldBar' },
  7: { nameKey: 'item.documents' },
  8: { nameKey: 'item.painting' },
  // Seit M4: Beute aus den kleinen Delikten (Prompt Kapitel 5).
  9: { nameKey: 'item.cashBundle' },
  10: { nameKey: 'item.cigarettes' },
  11: { nameKey: 'item.lottoTickets' },
  12: { nameKey: 'item.cashCassette' },
});

export type ContainerSize = 'small' | 'large';

export interface ContainerKindDef {
  nameKey: TextKey;
  /** Bestimmt, wie lange das Öffnen dauert (INTERACT.containerTicks in packages/sim). */
  size: ContainerSize;
}

export const CONTAINER_KINDS: Readonly<Record<number, ContainerKindDef>> = Object.freeze({
  1: { nameKey: 'container.register', size: 'small' },
  2: { nameKey: 'container.locker', size: 'small' },
  3: { nameKey: 'container.crate', size: 'large' },
  4: { nameKey: 'container.safe', size: 'large' },
});

export interface NameDef {
  nameKey: TextKey;
}

/**
 * Arten der Delikt-Ziele (CrimeTargetRecord.targetType). Nur Namen: Dauer, Inhalt, Alarm und
 * Nachfüllzeit stehen im Server.
 */
export const CRIME_TARGET_TYPES: Readonly<Record<number, NameDef>> = Object.freeze({
  1: { nameKey: 'crime.targetKiosk' },
  2: { nameKey: 'crime.targetGasStation' },
  3: { nameKey: 'crime.targetAtm' },
});

/**
 * Arten eines Delikts wie in Incident.crime (1 bis 5, seit M5 auch 7 Taschendiebstahl und 8
 * Autodiebstahl). Art 6 (Behälter) gibt es nur im Ledger.
 */
export const CRIME_KINDS: Readonly<Record<number, NameDef>> = Object.freeze({
  1: { nameKey: 'crime.kindKiosk' },
  2: { nameKey: 'crime.kindGasStation' },
  3: { nameKey: 'crime.kindAtm' },
  4: { nameKey: 'crime.kindShots' },
  5: { nameKey: 'crime.kindAssault' },
  7: { nameKey: 'crime.kindPickpocket' },
  8: { nameKey: 'crime.kindCarTheft' },
});

export type ExtractionPointId = 1 | 2 | 3 | 4 | 5 | 6;

/**
 * Namen der 6 Extraction-Punkte (Prompt Kapitel 5). Bewusst ohne Lage: Die steht nur im Server
 * und kommt erst über Self.Extract, wenn der Spieler Beute trägt (Prompt 8.2).
 */
export const EXTRACTION_NAMES: Readonly<Record<ExtractionPointId, TextKey>> = Object.freeze({
  1: 'extract.pointTunnel',
  2: 'extract.pointBridge',
  3: 'extract.pointBoat',
  4: 'extract.pointTrain',
  5: 'extract.pointHelipad',
  6: 'extract.pointSewer',
});

/**
 * Waren im kleinen Laden (M4, seit M5 die beiden Fahrzeuge für die Garage, gleich VEHICLE_SKUS).
 * Preise und Grenzen nennt nur die API (GET /api/shop).
 */
export const SHOP_SKUS: Readonly<Record<string, NameDef>> = Object.freeze({
  'tool.prybar': { nameKey: 'shop.prybar' },
  'tool.prybar.charge': { nameKey: 'shop.prybarCharge' },
  'vehicle.compact': { nameKey: 'shop.vehicleCompact' },
  'vehicle.sedan': { nameKey: 'shop.vehicleSedan' },
});
