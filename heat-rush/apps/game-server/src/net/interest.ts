import type { Player } from '../world/player';

/**
 * Entscheidet, welche Spielfiguren ein Client übertragen bekommt. Dieselbe Regel entscheidet,
 * wer Zeuge eines Ereignisses ist (siehe events.ts): Wer eine Figur nicht bekommt, erfährt auch
 * nicht, dass sie schießt. In M1 und M2 sind alle sichtbar. Ab M3 ersetzt Fog-of-War diese Regel.
 */
export interface InterestPolicy {
  isRelevant(viewer: Player, target: Player): boolean;
}

export const ALL_VISIBLE: InterestPolicy = { isRelevant: () => true };
