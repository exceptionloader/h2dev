// Ein- und Ausgaben der Buchungen (Entwurf M4, Abschnitte 4.1 und 5.4), so wie PgLedger und
// MemoryLedger sie umsetzen. Konten-IDs sind Zahlen (bigserial, im Spiel weit unter 2^53),
// Item-IDs UUIDs, Runden-IDs UUIDs.
import type { BountyKind, ShopSku } from './rules';

export type Side = 'crew' | 'police';
export type VoidReason = 'disconnect' | 'bag_expired' | 'round_end' | 'death' | 'other';

export type ShardOp =
  | { kind: 'enter'; roundId: string; uid: string; side: Side }
  | {
      kind: 'openCrime';
      roundId: string;
      accountId: number;
      targetKey: string;
      /** 1 Kiosk, 2 Tankstelle, 3 Geldautomat, 6 Behälter (Incident.crime, 6 nur im Ledger). */
      crime: number;
      tick: number;
      reported: boolean;
      useCharge: boolean;
    }
  | {
      kind: 'mintLoot';
      roundId: string;
      crimeEventId: number;
      itemType: number;
      category: number;
      baseValue: number;
    }
  | { kind: 'extract'; roundId: string; accountId: number; itemIds: string[] }
  | {
      kind: 'seize';
      roundId: string;
      /** null: Der Server verhaftet selbst und niemand hat Anspruch (4.10). */
      copId: number | null;
      suspectId: number;
      itemIds: string[];
      bounty: BountyKind;
      heat: number;
      eligible: boolean;
      afterPoliceKo: boolean;
    }
  | { kind: 'voidItems'; roundId: string; itemIds: string[]; reason: VoidReason }
  | { kind: 'leave'; roundId: string; accountId: number; activeMinutes: number }
  | {
      kind: 'closeRound';
      roundId: string;
      salaries: { accountId: number; activeMinutes: number }[];
    };

export type ShardOpKind = ShardOp['kind'];

export interface EnterResult {
  kind: 'enter';
  accountId: number;
  prybar: boolean;
  charges: number;
  /**
   * Seit M5 (docs/design/M5.md 5.2): die Fahrzeug-SKUs des Kontos, sortiert (`vehicle.compact`,
   * `vehicle.sedan`), leer ohne Käufe. Der Shard merkt sie für die Runde (Garage). Pflicht: Nur
   * über dieses Feld erreichen gekaufte Fahrzeuge den Shard.
   */
  vehicles: readonly string[];
}
export interface OpenCrimeResult {
  kind: 'openCrime';
  crimeEventId: number;
  factorPct: number;
  charges: number;
}
export interface MintLootResult {
  kind: 'mintLoot';
  itemId: string;
  /** Wert nach den sinkenden Erträgen, so wie er in der Datenbank steht. */
  value: number;
}
export interface ExtractResult {
  kind: 'extract';
  items: number;
  value: number;
  rep: number;
}
export interface SeizeResult {
  kind: 'seize';
  items: number;
  value: number;
  cash: number;
  rep: number;
  rank: number;
  /** Payout.flags: 1 gekürzt (Paar-Grenze, verknüpfte Konten), 2 keine Prämie. */
  flags: number;
}
export interface VoidResult {
  kind: 'voidItems';
  items: number;
  value: number;
}
export interface LeaveResult {
  kind: 'leave';
  cash: number;
}
export interface CloseRoundResult {
  kind: 'closeRound';
  voided: number;
  salaries: { accountId: number; cash: number }[];
}

export type ShardResult =
  | EnterResult
  | OpenCrimeResult
  | MintLootResult
  | ExtractResult
  | SeizeResult
  | VoidResult
  | LeaveResult
  | CloseRoundResult;

/**
 * Gründe einer endgültigen Ablehnung. Nur für den Shard und die Telemetrie, nie an den Client
 * (dort nur `Denied` ohne Angabe, 2.2).
 */
export type RejectReason =
  | 'invalid'
  | 'round_closed'
  | 'side_locked'
  | 'in_other_round'
  | 'not_in_round'
  | 'unknown_account'
  | 'unknown_crime'
  | 'no_charge'
  | 'limit'
  | 'value'
  | 'empty'
  | 'key_reuse'
  | 'constraint';

export type ShardOutcome =
  | { ok: true; data: ShardResult }
  | { ok: false; error: 'rejected'; reason: RejectReason }
  | { ok: false; error: 'conflict' | 'round_aborted' };

export interface LedgerClient {
  /** Bucht genau einmal pro Schlüssel. Wirft nur bei Fehlern, nach denen der Ausgang offen ist. */
  exec(idem: string, op: ShardOp): Promise<ShardOutcome>;
  heartbeat(roundId: string): Promise<'ok' | 'aborted'>;
}

export interface LockerItem {
  id: string;
  type: number;
  category: number;
  baseValue: number;
  price: number;
}
export interface InventoryLine {
  sku: string;
  qty: number;
}
export interface LockerView {
  period: number;
  expiresInS: number;
  items: LockerItem[];
  inventory: InventoryLine[];
}

export type ApiError =
  | 'in_city'
  | 'price_changed'
  | 'conflict'
  | 'key_reuse'
  | 'insufficient'
  | 'limit'
  | 'invalid'
  | 'unknown_account';

export type SellOutcome =
  { ok: true; sold: number; cash: number; balance: number } | { ok: false; error: ApiError };
export type BuyOutcome =
  { ok: true; balance: number; inventory: InventoryLine[] } | { ok: false; error: ApiError };

export interface AccountView {
  accountId: number;
  cash: number;
  rep: number;
  rank: number;
  /** Die Figur ist in einer laufenden Runde in der Stadt: Verkaufen und Kaufen gesperrt (8.5). */
  inCity: boolean;
  cityRound: string | null;
  /** Entschädigungen der letzten 24 Stunden (5.5), neueste zuerst. */
  notices: { kind: 'compensation'; cash: number; roundId: string; at: number }[];
}

export interface VerifyReport {
  ok: boolean;
  problems: string[];
  stats: { tx: number; entries: number; items: number; inPlay: number };
}

export interface LedgerApi {
  locker(accountId: number): Promise<LockerView>;
  sell(accountId: number, idem: string, period: number, itemIds: string[]): Promise<SellOutcome>;
  buy(accountId: number, idem: string, sku: ShopSku | string, qty: number): Promise<BuyOutcome>;
  abortStaleRounds(now: number): Promise<number>;
  verify(): Promise<VerifyReport>;
}
