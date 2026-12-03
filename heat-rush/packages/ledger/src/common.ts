// Gemeinsame Prüfungen von PgLedger und MemoryLedger. Beide müssen für dieselbe Folge dasselbe
// liefern (Entwurf 8.1), deshalb stehen Eingabeprüfung und Fingerabdruck nur hier.
import { createHash } from 'node:crypto';
import type { ApiError, InventoryLine, ShardOp, ShardOutcome } from './contract';
import {
  bountyCash,
  CRIME_KIND_MAX,
  ECONOMY,
  isVehicleSku,
  pairFactorPct,
  rankForSeize,
  repForValue,
} from './rules';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

export function isUuid(v: unknown): v is string {
  return typeof v === 'string' && UUID.test(v);
}

function isInt(v: unknown, min: number, max: number): v is number {
  return typeof v === 'number' && Number.isInteger(v) && v >= min && v <= max;
}

export function isAccountId(v: unknown): v is number {
  return isInt(v, 1, Number.MAX_SAFE_INTEGER);
}

function isText(v: unknown, max: number): v is string {
  return typeof v === 'string' && v.length >= 1 && v.length <= max;
}

/** Ein Schlüssel kommt nur vom Server. Trotzdem begrenzt, damit ein Fehler die Tabelle nicht flutet. */
export function isIdemKey(v: unknown): v is string {
  return isText(v, 160);
}

/** Kanonisches JSON: Schlüssel sortiert. Derselbe Inhalt ergibt denselben Fingerabdruck. */
export function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value) ?? 'null';
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  const obj = value as Record<string, unknown>;
  const keys = Object.keys(obj)
    .filter((k) => obj[k] !== undefined)
    .sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalJson(obj[k])}`).join(',')}}`;
}

export function payloadHash(payload: unknown): Buffer {
  return createHash('sha256').update(canonicalJson(payload)).digest();
}

/** Spalte ledger_tx.kind pro Buchungsart. */
export const TX_KIND: Record<ShardOp['kind'], string> = {
  enter: 'enter',
  openCrime: 'open_crime',
  mintLoot: 'mint_loot',
  extract: 'extract',
  seize: 'seize',
  voidItems: 'void',
  leave: 'leave',
  closeRound: 'close_round',
};

const REJECT_INVALID: ShardOutcome = { ok: false, error: 'rejected', reason: 'invalid' };
const CONFLICT: ShardOutcome = { ok: false, error: 'conflict' };
const VOID_REASONS = new Set(['disconnect', 'bag_expired', 'round_end', 'death', 'other']);
const BOUNTY_KINDS = new Set(['arrest', 'kill', 'bag']);

/**
 * Item-Listen: Eine ID, die keine UUID ist oder doppelt vorkommt, kann nicht „im Umlauf“ sein.
 * Das ist derselbe Ausgang wie ein Item in falschem Zustand: `conflict`.
 */
function checkItems(ids: unknown, max: number): ShardOutcome | undefined {
  if (!Array.isArray(ids) || ids.length > max) return REJECT_INVALID;
  const seen = new Set<string>();
  for (const id of ids) {
    if (!isUuid(id) || seen.has(id)) return CONFLICT;
    seen.add(id);
  }
  return undefined;
}

/**
 * Prüft Form und Wertebereich einer Buchung. Liefert die Ablehnung oder undefined. Fachliche Regeln
 * (Runde, Konto, Zustand der Items) prüfen die Fassungen danach in derselben Reihenfolge.
 */
export function validateOp(op: ShardOp): ShardOutcome | undefined {
  if (typeof op !== 'object' || op === null || !isUuid(op.roundId)) return REJECT_INVALID;
  switch (op.kind) {
    case 'enter':
      if (!isText(op.uid, 64) || (op.side !== 'crew' && op.side !== 'police')) {
        return REJECT_INVALID;
      }
      return undefined;
    case 'openCrime':
      if (
        !isAccountId(op.accountId) ||
        !isText(op.targetKey, 64) ||
        !isInt(op.crime, 1, CRIME_KIND_MAX) ||
        !isInt(op.tick, 0, 0x7fff_ffff) ||
        typeof op.reported !== 'boolean' ||
        typeof op.useCharge !== 'boolean'
      ) {
        return REJECT_INVALID;
      }
      return undefined;
    case 'mintLoot':
      if (
        !isAccountId(op.crimeEventId) ||
        !isInt(op.itemType, 1, 65_535) ||
        !isInt(op.category, 0, 255) ||
        !isInt(op.baseValue, 0, Number.MAX_SAFE_INTEGER)
      ) {
        return REJECT_INVALID;
      }
      // Wert-Grenze pro Item (Abschnitt 7 „Ledger“): Ein fehlerhafter Shard prägt keine Millionen.
      if (op.baseValue > ECONOMY.maxItemValue) {
        return { ok: false, error: 'rejected', reason: 'value' };
      }
      return undefined;
    case 'extract':
      if (!isAccountId(op.accountId)) return REJECT_INVALID;
      return checkItems(op.itemIds, ECONOMY.maxItemsPerCrime * 8);
    case 'seize':
      if (
        (op.copId !== null && !isAccountId(op.copId)) ||
        !isAccountId(op.suspectId) ||
        op.copId === op.suspectId ||
        !BOUNTY_KINDS.has(op.bounty) ||
        !isInt(op.heat, 0, 5) ||
        typeof op.eligible !== 'boolean' ||
        typeof op.afterPoliceKo !== 'boolean'
      ) {
        return REJECT_INVALID;
      }
      return checkItems(op.itemIds, ECONOMY.maxItemsPerCrime * 8);
    case 'voidItems':
      if (!VOID_REASONS.has(op.reason)) return REJECT_INVALID;
      return checkItems(op.itemIds, 1000);
    case 'leave':
      if (!isAccountId(op.accountId) || !isInt(op.activeMinutes, 0, 100_000)) {
        return REJECT_INVALID;
      }
      return undefined;
    case 'closeRound': {
      if (!Array.isArray(op.salaries) || op.salaries.length > 1000) return REJECT_INVALID;
      const seen = new Set<number>();
      for (const s of op.salaries) {
        if (
          typeof s !== 'object' ||
          s === null ||
          !isAccountId(s.accountId) ||
          !isInt(s.activeMinutes, 0, 100_000) ||
          seen.has(s.accountId)
        ) {
          return REJECT_INVALID;
        }
        seen.add(s.accountId);
      }
      return undefined;
    }
    default:
      return REJECT_INVALID;
  }
}

/** Wer die Buchung auslöst und wen sie betrifft (Spalten actor und subject, Paar-Grenze). */
export function actorSubject(op: ShardOp): { actor: number | null; subject: number | null } {
  switch (op.kind) {
    case 'openCrime':
    case 'extract':
    case 'leave':
      return { actor: isAccountId(op.accountId) ? op.accountId : null, subject: null };
    case 'seize':
      return {
        actor: isAccountId(op.copId) ? op.copId : null,
        subject: isAccountId(op.suspectId) ? op.suspectId : null,
      };
    default:
      return { actor: null, subject: null };
  }
}

export type Asset = 'cash' | 'rep' | 'rank';
export type SystemAccount =
  'mint:fence' | 'mint:bounty' | 'mint:salary' | 'mint:rep' | 'mint:compensation' | 'sink:shop';

export function checkSellShape(period: number, itemIds: unknown): ApiError | undefined {
  if (!Number.isInteger(period) || period < 0) return 'invalid';
  if (!Array.isArray(itemIds) || itemIds.length < 1 || itemIds.length > ECONOMY.sellMaxItems) {
    return 'invalid';
  }
  const seen = new Set<string>();
  for (const id of itemIds) {
    if (!isUuid(id) || seen.has(id)) return 'invalid';
    seen.add(id);
  }
  return undefined;
}

export function qtyOf(inv: InventoryLine[], sku: string): number {
  return inv.find((l) => l.sku === sku)?.qty ?? 0;
}

/** Fahrzeug-SKUs eines Bestands, sortiert und ohne Doppel (docs/design/M5.md 5.2, enter). */
export function vehicleSkus(inv: InventoryLine[]): string[] {
  const out = new Set<string>();
  for (const line of inv) if (line.qty > 0 && isVehicleSku(line.sku)) out.add(line.sku);
  return [...out].sort();
}

/**
 * Prämie einer Sicherstellung (4.10): Anspruch, Formel, Paar-Grenze und verknüpfte Konten. Ruf und
 * Rang folgen derselben Kürzung, sonst ließe sich der Rang mit abgesprochenen Paaren farmen.
 */
export function seizeReward(
  op: Extract<ShardOp, { kind: 'seize' }>,
  value: number,
  pairPrev: number,
  linked: boolean,
): { cash: number; rep: number; rank: number; flags: number; rewarded: boolean } {
  if (op.copId === null || !op.eligible || op.heat < 1) {
    return { cash: 0, rep: 0, rank: 0, flags: 2, rewarded: false };
  }
  const pct = linked ? 0 : pairFactorPct(pairPrev);
  const baseCash = bountyCash(op.bounty, op.heat, value, op.afterPoliceKo);
  const baseRep =
    (op.bounty === 'arrest' ? ECONOMY.arrestRep : 0) + (value > 0 ? repForValue(value) : 0);
  const baseRank = rankForSeize(op.heat, value);
  const cash = Math.floor((baseCash * pct) / 100);
  const rep = Math.floor((baseRep * pct) / 100);
  const rank = Math.floor((baseRank * pct) / 100);
  const rewarded = cash > 0 || rep > 0 || rank > 0;
  let flags = 0;
  if (pct < 100) flags |= 1;
  if (!rewarded) flags |= 2;
  return { cash, rep, rank, flags, rewarded };
}
