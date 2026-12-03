import { describe, expect, it } from 'vitest';
import { canonicalJson, payloadHash, seizeReward, validateOp } from '../src/common';
import type { ShardOp } from '../src/contract';
import {
  bountyCash,
  ECONOMY,
  fencePeriod,
  fencePeriodLeft,
  fencePrice,
  pairFactorPct,
  rankForSeize,
  repeatFactorPct,
  repForValue,
  salaryMinutes,
  scaledValue,
  takeTicks,
} from '../src/rules';

const ROUND = '00000000-0000-4000-8000-000000000001';
const ITEM = '00000000-0000-4000-8000-0000000000aa';

describe('Regeln der Wirtschaft (Entwurf 3.3)', () => {
  it('sinkende Erträge: 100, 84, 68, 52, 36, ab der fünften Wiederholung 20 Prozent', () => {
    expect([0, 1, 2, 3, 4, 5, 6, 50].map(repeatFactorPct)).toEqual([
      100, 84, 68, 52, 36, 20, 20, 20,
    ]);
    expect(repeatFactorPct(-3)).toBe(100);
  });

  it('Mindestzeit pro Stück hängt am Gewicht und bleibt zwischen 15 und 120 Ticks', () => {
    expect(takeTicks(0)).toBe(15);
    expect(takeTicks(10)).toBe(20); // 1 kg
    expect(takeTicks(100)).toBe(65); // 10 kg
    expect(takeTicks(1000)).toBe(120);
    expect(takeTicks(-5)).toBe(15);
    for (let w = 0; w < 400; w++) {
      expect(Number.isInteger(takeTicks(w))).toBe(true);
      expect(takeTicks(w + 1)).toBeGreaterThanOrEqual(takeTicks(w));
    }
  });

  it('Prämie: Verhaftung 300 × Heat plus 20 %, K. o. die Hälfte, Tasche 20 % oder 10 %', () => {
    expect(bountyCash('arrest', 2, 1000, false)).toBe(600 + 200);
    expect(bountyCash('kill', 3, 5000, false)).toBe(450);
    expect(bountyCash('bag', 2, 1000, false)).toBe(200);
    expect(bountyCash('bag', 2, 1000, true)).toBe(100);
    // Ein Kill mit Sicherstellung bringt die Hälfte einer Verhaftung (Kapitel 6).
    const arrest = bountyCash('arrest', 4, 3000, false);
    const kill = bountyCash('kill', 4, 3000, false) + bountyCash('bag', 4, 3000, true);
    expect(kill * 2).toBe(arrest);
  });

  it('Bei Heat 0 gibt es nie eine Prämie', () => {
    for (const kind of ['arrest', 'kill', 'bag'] as const) {
      expect(bountyCash(kind, 0, 50_000, false)).toBe(0);
    }
  });

  it('Paar-Grenze: 100 %, 50 %, danach nichts', () => {
    expect([0, 1, 2, 3, 10].map(pairFactorPct)).toEqual([100, 50, 0, 0, 0]);
  });

  it('Ruf nach Wert in vier Stufen', () => {
    expect([0, 999, 1000, 4999, 5000, 19_999, 20_000].map(repForValue)).toEqual([
      5, 5, 15, 15, 40, 40, 100,
    ]);
  });

  it('Hehlerpreis, Rangpunkte, Wert nach Faktor und Gehalt rechnen ganzzahlig', () => {
    expect(fencePrice(1001, 8000)).toBe(800);
    expect(fencePrice(1000, 12_000)).toBe(1200);
    expect(rankForSeize(3, 1499)).toBe(32);
    expect(scaledValue(333, 84)).toBe(279);
    expect(salaryMinutes(50, 0)).toBe(40);
    expect(salaryMinutes(10, 35)).toBe(5);
    expect(salaryMinutes(10, 40)).toBe(0);
  });

  it('Hehler-Perioden dauern 1.800 s', () => {
    const t = 1_800_000 * 1000 + 1;
    expect(fencePeriod(t)).toBe(1000);
    expect(fencePeriodLeft(t)).toBe(1800);
    expect(fencePeriod(t + 1_799_998)).toBe(1000);
    expect(fencePeriod(t + 1_799_999)).toBe(1001);
  });

  it('Prämie einer Sicherstellung: Anspruch, Kürzung und verknüpfte Konten', () => {
    const op: Extract<ShardOp, { kind: 'seize' }> = {
      kind: 'seize',
      roundId: ROUND,
      copId: 1,
      suspectId: 2,
      itemIds: [],
      bounty: 'arrest',
      heat: 2,
      eligible: true,
      afterPoliceKo: false,
    };
    expect(seizeReward(op, 1000, 0, false)).toEqual({
      cash: 800,
      rep: 25,
      rank: 22,
      flags: 0,
      rewarded: true,
    });
    expect(seizeReward(op, 1000, 1, false)).toMatchObject({ cash: 400, flags: 1 });
    expect(seizeReward(op, 1000, 2, false)).toMatchObject({ cash: 0, rep: 0, rank: 0, flags: 3 });
    expect(seizeReward(op, 1000, 0, true)).toMatchObject({ cash: 0, flags: 3, rewarded: false });
    expect(seizeReward({ ...op, eligible: false }, 1000, 0, false)).toMatchObject({
      cash: 0,
      flags: 2,
    });
    expect(seizeReward({ ...op, copId: null }, 1000, 0, false)).toMatchObject({ flags: 2 });
    expect(seizeReward({ ...op, heat: 0 }, 1000, 0, false)).toMatchObject({ flags: 2 });
  });

  it('Konstanten aus Entwurf 10.3', () => {
    expect(ECONOMY.maxItemsPerCrime).toBe(12);
    expect(ECONOMY.maxItemValue).toBe(50_000);
    expect(ECONOMY.compensationCash).toBe(500);
  });
});

describe('Eingabeprüfung und Fingerabdruck', () => {
  it('Fingerabdruck hängt nicht an der Reihenfolge der Schlüssel', () => {
    expect(canonicalJson({ b: 1, a: [2, { d: 3, c: 4 }] })).toBe('{"a":[2,{"c":4,"d":3}],"b":1}');
    expect(payloadHash({ a: 1, b: 2 }).equals(payloadHash({ b: 2, a: 1 }))).toBe(true);
    expect(payloadHash({ a: 1 }).equals(payloadHash({ a: 2 }))).toBe(false);
  });

  it('Werte außerhalb des Bereichs sind eine Ablehnung, fremde IDs ein Konflikt', () => {
    const mint: ShardOp = {
      kind: 'mintLoot',
      roundId: ROUND,
      crimeEventId: 1,
      itemType: 1,
      category: 1,
      baseValue: 50_001,
    };
    expect(validateOp(mint)).toEqual({ ok: false, error: 'rejected', reason: 'value' });
    expect(validateOp({ ...mint, baseValue: -1 })).toMatchObject({ reason: 'invalid' });
    expect(validateOp({ ...mint, baseValue: 1.5 })).toMatchObject({ reason: 'invalid' });
    expect(validateOp({ ...mint, roundId: 'x' })).toMatchObject({ reason: 'invalid' });
    const extract: ShardOp = { kind: 'extract', roundId: ROUND, accountId: 1, itemIds: [ITEM] };
    expect(validateOp(extract)).toBeUndefined();
    expect(validateOp({ ...extract, itemIds: [ITEM, ITEM] })).toEqual({
      ok: false,
      error: 'conflict',
    });
    expect(validateOp({ ...extract, itemIds: ["'; DROP TABLE items; --"] })).toEqual({
      ok: false,
      error: 'conflict',
    });
    const seize: ShardOp = {
      kind: 'seize',
      roundId: ROUND,
      copId: 3,
      suspectId: 3,
      itemIds: [],
      bounty: 'arrest',
      heat: 1,
      eligible: true,
      afterPoliceKo: false,
    };
    // Niemand verhaftet sich selbst für eine Prämie.
    expect(validateOp(seize)).toMatchObject({ reason: 'invalid' });
    expect(validateOp({ ...seize, suspectId: 4, heat: 6 })).toMatchObject({ reason: 'invalid' });
    expect(validateOp({ kind: 'nope', roundId: ROUND } as unknown as ShardOp)).toMatchObject({
      reason: 'invalid',
    });
  });
});
