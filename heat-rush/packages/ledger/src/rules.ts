// Gemeinsame Wirtschafts-Regeln (Entwurf M4, Abschnitt 3.3). Reine Funktionen ohne Ein- und
// Ausgabe, benutzt von Shard, API, PgLedger und MemoryLedger. Nur Server: Werte und Tabellen gehören
// nicht ins Client-Paket (8.2, „Gegen den Dumper“).

/** Startwerte (Entwurf 10.3). Ändern heißt: Balance-Test und Telemetrie neu ansehen. */
export const ECONOMY = {
  /** Grundprämie pro Heat-Stufe (Kapitel 6). */
  bountyBase: 300,
  /** Anteil des sichergestellten Werts bei Verhaftung und Tasche, nach einem K. o. der halbe Satz. */
  seizePct: 20,
  seizePctAfterKo: 10,
  /** Ruf für eine Verhaftung. */
  arrestRep: 10,
  /** Gehalt pro aktiver Minute und Obergrenze pro Runde (Kapitel 3, 4.10). */
  salaryPerMinute: 60,
  salaryMaxMinutes: 40,
  /** Entschädigung nach einem Absturz und Grenze pro Konto in 24 Stunden (5.5, ENTSCHEIDUNGEN M4-5). */
  compensationCash: 500,
  compensationMaxPerDay: 3,
  /** Höchstens so viele Items pro Delikt-Eintrag, so viel Wert pro Item (5.4, Abschnitt 7 „Ledger“). */
  maxItemsPerCrime: 12,
  maxItemValue: 50_000,
  /** Hehler: Länge einer Preisperiode und Spanne des Faktors in Basispunkten (5.1). */
  fencePeriodSeconds: 1800,
  fenceMinBp: 8000,
  fenceMaxBp: 12_000,
  /** Höchstens so viele Items in einer Schließfach-Antwort, so viele pro Verkauf. */
  lockerMaxItems: 500,
  sellMaxItems: 50,
  /** Eine Runde ohne Lebenszeichen gilt nach dieser Zeit als abgestürzt (5.5). */
  staleRoundMs: 60_000,
  /** Fenster der sinkenden Erträge (8.5) und der Paar-Grenze (Kapitel 6). */
  repeatWindowMs: 3_600_000,
  pairWindowMs: 86_400_000,
  compensationWindowMs: 86_400_000,
} as const;

/**
 * Höchste Delikt-Art (CrimeKind aus @heatrush/protocol): 1 bis 6 seit M4, 7 Taschendiebstahl und
 * 8 Autodiebstahl seit M5 (docs/design/M5.md 5.2). Dieselbe Grenze prüft sql/005_m5.sql.
 */
export const CRIME_KIND_MAX = 8;

/** Item-Kategorie vehicle (M5 5.2): eigene Zeile in fence_prices, Item-Art 0x100 + Modell. */
export const VEHICLE_ITEM_CATEGORY = 6;

/** Laden (5.1, ENTSCHEIDUNGEN M4-3). Preise stehen nur im Server. */
export const SHOP_OFFERS = {
  'tool.prybar': { price: 800, maxQty: 1 },
  'tool.prybar.charge': { price: 150, maxQty: 10 },
  // Seit M5 (docs/design/M5.md 5.1): eigene Fahrzeuge, je Modell höchstens eines. Der Shard holt
  // sie in der Garage (Modelle 1 und 2); weg sind sie nie, ein Wrack kostet nur die Runde.
  'vehicle.compact': { price: 2500, maxQty: 1 },
  'vehicle.sedan': { price: 6000, maxQty: 1 },
} as const;
export type ShopSku = keyof typeof SHOP_OFFERS;

export function isShopSku(sku: string): sku is ShopSku {
  return Object.prototype.hasOwnProperty.call(SHOP_OFFERS, sku);
}

/** Präfix der Fahrzeug-SKUs (5.2): enter liefert alle SKUs des Kontos mit diesem Präfix. */
export const VEHICLE_SKU_PREFIX = 'vehicle.';

export function isVehicleSku(sku: string): boolean {
  return sku.startsWith(VEHICLE_SKU_PREFIX) && isShopSku(sku);
}

/** 8.5: 100, 84, 68, 52, 36, ab der 5. Wiederholung in der Stunde 20 Prozent. */
export function repeatFactorPct(previousInHour: number): number {
  const n = Math.max(0, Math.floor(previousInHour));
  return Math.max(20, 100 - 16 * n);
}

/** Mindestzeit pro Stück in Ticks, Gewicht in 0,1 kg: 1 kg = 20 Ticks, 10 kg = 65 Ticks (8.5). */
export function takeTicks(weight: number): number {
  const w = Math.max(0, Math.floor(weight));
  return Math.min(120, Math.max(15, 15 + Math.floor(w / 2)));
}

export type BountyKind = 'arrest' | 'kill' | 'bag';

/**
 * Kapitel 6: Verhaftung 300 × Heat plus 20 % des sichergestellten Werts. K. o. die Hälfte der
 * Grundprämie, ohne Wertanteil (die Tasche zählt getrennt, nach einem K. o. durch die Polizei mit
 * 10 %). So bringt ein Kill mit Sicherstellung die Hälfte einer Verhaftung. Bei Heat 0 immer 0.
 */
export function bountyCash(
  kind: BountyKind,
  heat: number,
  seizedValue: number,
  afterPoliceKo: boolean,
): number {
  const h = Math.min(5, Math.max(0, Math.floor(heat)));
  if (h === 0) return 0;
  const value = Math.max(0, Math.floor(seizedValue));
  switch (kind) {
    case 'arrest':
      return ECONOMY.bountyBase * h + Math.floor((value * ECONOMY.seizePct) / 100);
    case 'kill':
      return Math.floor((ECONOMY.bountyBase * h) / 2);
    case 'bag':
      return Math.floor(
        (value * (afterPoliceKo ? ECONOMY.seizePctAfterKo : ECONOMY.seizePct)) / 100,
      );
  }
}

/** Kapitel 6, 8.10a: dasselbe Paar bekommt in 24 Stunden 100 %, dann 50 %, danach nichts. */
export function pairFactorPct(rewardsInLast24h: number): number {
  if (rewardsInLast24h <= 0) return 100;
  if (rewardsInLast24h === 1) return 50;
  return 0;
}

/** Ruf nach Wert: 5 unter 1.000, 15 unter 5.000, 40 unter 20.000, sonst 100. */
export function repForValue(value: number): number {
  if (value < 1000) return 5;
  if (value < 5000) return 15;
  if (value < 20_000) return 40;
  return 100;
}

/** Rangpunkte der Polizei: 10 × Heat plus Wert / 500 (4.10). */
export function rankForSeize(heat: number, value: number): number {
  const h = Math.min(5, Math.max(0, Math.floor(heat)));
  return 10 * h + Math.floor(Math.max(0, value) / 500);
}

/** Hehlerpreis: floor(baseValue × factorBp / 10000). */
export function fencePrice(baseValue: number, factorBp: number): number {
  return Math.floor((baseValue * factorBp) / 10_000);
}

/** Wert eines Items nach den sinkenden Erträgen des Delikts. */
export function scaledValue(baseValue: number, factorPct: number): number {
  return Math.floor((baseValue * factorPct) / 100);
}

/** Preisperiode des Hehlers zu einem Zeitpunkt (Millisekunden seit 1970). */
export function fencePeriod(nowMs: number): number {
  return Math.floor(nowMs / 1000 / ECONOMY.fencePeriodSeconds);
}

/** Sekunden bis zum Ende der Periode. */
export function fencePeriodLeft(nowMs: number): number {
  const end = (fencePeriod(nowMs) + 1) * ECONOMY.fencePeriodSeconds * 1000;
  return Math.max(0, Math.ceil((end - nowMs) / 1000));
}

/** Gehalt für aktive Minuten, mit der Obergrenze pro Runde und dem schon Bezahlten. */
export function salaryMinutes(activeMinutes: number, alreadyPaid: number): number {
  const want = Math.max(0, Math.floor(activeMinutes));
  return Math.max(0, Math.min(want, ECONOMY.salaryMaxMinutes - alreadyPaid));
}
