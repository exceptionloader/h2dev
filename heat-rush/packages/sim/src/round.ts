/**
 * Gemeinsame Regeln des Crime-Loops (M4), die Client und Server gleich rechnen müssen.
 * Nichts davon ist geheim: Werte und Tabellen der Beute stehen nur im Server.
 *
 * Alles hier ist ganzzahlig oder reine Grundrechenart. So kommen Vorhersage im Client und
 * Simulation im Server auf jeder JavaScript-Engine zum selben Ergebnis. Ob ein Fußpunkt in einer
 * Zone steht (Schutzzone, Extraction-Punkt), prüft inZone aus env.ts.
 */

/** Ablauf einer Runde in Ticks bei 30 Hz (Prompt Kapitel 3: 40 Minuten, Beitritt bis Minute 25). */
export const ROUND = {
  /** Länge einer Runde: 40 Minuten. */
  ticks: 72000,
  /** Bis hier nimmt die Runde neue Spieler auf (Minute 25). */
  joinUntilTick: 45000,
  /** Ab hier Schlussphase: die letzten 5 Minuten, allen deutlich angezeigt. */
  finalFromTick: 63000,
  /** Wartezeit nach einer Extraction bis zum Wiedereinstieg (60 s). */
  reentryTicks: 1800,
} as const;

/** Extraction (Prompt Kapitel 5): 20 s in der Zone, ab Heat 4 doppelt so lang. */
export const EXTRACT = {
  ticks: 600,
  ticksHighHeat: 1200,
  highHeat: 4,
} as const;

/**
 * Tragen von Beute. Gewicht in 0,1 kg, Volumen in 0,1 l (wie Self.Carry). Ab crateVolume wird
 * abgelegte Beute zur Kiste statt zur Tasche. Langsamer wird man ab slowFrom (10 kg), bei slowFull
 * (40 kg) und darüber läuft man mit minScale (Q8, 154 = 60 %).
 */
export const CARRY = {
  maxItems: 12,
  maxVolume: 600,
  crateVolume: 300,
  slowFrom: 100,
  slowFull: 400,
  minScale: 154,
} as const;

/** Volle Geschwindigkeit in Q8. */
export const FULL_SPEED_SCALE = 256;

/**
 * Faktor für das Lauftempo aus dem Gewicht der Beute, in Q8 (256 = 100 %). Ganzzahlig und
 * monoton fallend: Bis slowFrom 256, dann linear bis minScale bei slowFull, darüber minScale.
 * Ungültige Werte (NaN, negativ) zählen als leer, damit ein kaputter Wert nie bremst oder
 * beschleunigt.
 */
export function loadSpeedScale(weight: number): number {
  if (!(weight > CARRY.slowFrom)) return FULL_SPEED_SCALE;
  if (weight >= CARRY.slowFull) return CARRY.minScale;
  const drop = FULL_SPEED_SCALE - CARRY.minScale;
  return (
    FULL_SPEED_SCALE -
    Math.floor(((weight - CARRY.slowFrom) * drop) / (CARRY.slowFull - CARRY.slowFrom))
  );
}

/** Art der abgelegten Beute: 0 nichts, 1 Tasche, 2 Kiste (ab CARRY.crateVolume). */
export type LootTier = 0 | 1 | 2;

export function lootTier(volume: number): LootTier {
  if (!(volume > 0)) return 0;
  return volume >= CARRY.crateVolume ? 2 : 1;
}

/** Dauer einer Extraction bei diesem Heat. */
export function extractionTicks(heat: number): number {
  return heat >= EXTRACT.highHeat ? EXTRACT.ticksHighHeat : EXTRACT.ticks;
}

/** Wenigstens so viele Polizisten bekommt jeder Einsatz. */
export const MIN_DISPATCH = 2;

/**
 * Soll-Größe eines Einsatzes (Prompt Kapitel 6): bei n Verdächtigen ceil(n × 3 / 2), ab Heat 4
 * n × 2, bei Heat 5 ceil(n × 5 / 2). Immer mindestens 2. Nur ganze Zahlen.
 */
export function dispatchSize(suspects: number, heat: number): number {
  const n = suspects > 0 ? Math.floor(suspects) : 0;
  let size: number;
  if (heat >= 5) size = Math.floor((n * 5 + 1) / 2);
  else if (heat >= 4) size = n * 2;
  else size = Math.floor((n * 3 + 1) / 2);
  return size > MIN_DISPATCH ? size : MIN_DISPATCH;
}
