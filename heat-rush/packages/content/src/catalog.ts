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

// TODO(HR) M4: echte Gegenstände mit Werten im Server. Bis dahin Platzhalter-Namen.
export const ITEMS: Readonly<Record<number, ItemDef>> = Object.freeze({
  1: { nameKey: 'item.cash' },
  2: { nameKey: 'item.jewelry' },
  3: { nameKey: 'item.watch' },
  4: { nameKey: 'item.phone' },
  5: { nameKey: 'item.laptop' },
  6: { nameKey: 'item.goldBar' },
  7: { nameKey: 'item.documents' },
  8: { nameKey: 'item.painting' },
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
