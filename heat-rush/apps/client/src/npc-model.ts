/*
 * Regeln für Passanten und volle Figuren ohne Browser (docs/design/M5.md 6, Kapitel 10):
 * höchstens 24 voll animierte Figuren, Spieler zuerst, nach Abstand. Welche Figur ein Passant
 * ist, sagt der Client nur aus dem, was ohnehin jeder sieht (Stufe und Aussehen): Ein Spieler
 * kann in der Menge untertauchen (Entwurf 10.2 Frage 2).
 */
import { NPC_MIN_TIER, isNpcLook, isPoliceOutfit, unpackLook } from '@heatrush/protocol';

/** Kapitel 10: nie mehr voll animierte Figuren als das, egal welches Profil. */
export const MAX_FULL_FIGURES = 24;

export interface FigureCandidate {
  id: number;
  x: number;
  y: number;
  z: number;
  tier: number;
  look: number;
}

/**
 * Sieht die Entität wie ein Passant aus? Passanten kommen nur mit Stufe 2 oder 3 und tragen
 * weder Waffe noch Beute noch Heat. Ein Spieler mit leeren Händen in der Ferne fällt genauso
 * darunter: Er wird dann wie ein Passant gezeichnet, mehr nicht.
 */
export function looksLikePedestrian(entity: Pick<FigureCandidate, 'tier' | 'look'>): boolean {
  return entity.tier >= NPC_MIN_TIER && isNpcLook(entity.look);
}

/**
 * Welche Figuren voll animiert werden: zuerst Spieler, dann Passanten, jeweils die nächsten.
 * limit kommt aus dem Qualitätsprofil und wird auf MAX_FULL_FIGURES begrenzt.
 */
export function pickFullFigures(
  candidates: readonly FigureCandidate[],
  eye: { x: number; y: number; z: number },
  limit: number,
): Set<number> {
  const cap = Math.max(0, Math.min(MAX_FULL_FIGURES, Math.floor(limit)));
  const ranked = candidates
    .map((entity) => ({
      id: entity.id,
      pedestrian: looksLikePedestrian(entity),
      distance: Math.hypot(entity.x - eye.x, entity.y - eye.y, entity.z - eye.z),
    }))
    .sort((a, b) =>
      a.pedestrian === b.pedestrian ? a.distance - b.distance : a.pedestrian ? 1 : -1,
    );
  return new Set(ranked.slice(0, cap).map((entry) => entry.id));
}

/** Kleidung der vereinfachten Figuren: feste Farben pro Outfit, Polizei immer im Blau. */
export function outfitColor(look: number): [number, number, number] {
  const { outfit } = unpackLook(look);
  if (isPoliceOutfit(outfit)) return [0.13, 0.24, 0.52];
  const hue = ((outfit * 47) % 360) / 360;
  const s = 0.45;
  const l = 0.45;
  const k = (n: number) => (n + hue * 12) % 12;
  const a = s * Math.min(l, 1 - l);
  const f = (n: number) => l - a * Math.max(-1, Math.min(k(n) - 3, Math.min(9 - k(n), 1)));
  return [f(0), f(8), f(4)];
}
