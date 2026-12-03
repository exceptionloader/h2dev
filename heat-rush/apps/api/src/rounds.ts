/**
 * Was die API über die laufende Runde weiß (docs/design/M4.md 5.1, 5.2): Sie liest nur die Tabellen
 * `rounds` und `round_players`. Maßgeblich bleibt der Shard (`round.canJoin`, Buchung `enter`).
 * `/api/join` prüft hier nur, damit ein Spieler nicht erst nach dem Laden der Welt hinausfliegt.
 */
import type { createLedgerPool } from '@heatrush/ledger';

/** Pool aus @heatrush/ledger. Die Typen von pg liegen dort, nicht in der API. */
export type LedgerPool = ReturnType<typeof createLedgerPool>;

/**
 * Ablauf einer Runde in Sekunden. Gleich `ROUND` aus packages/sim (Ticks bei 30 Hz): 40 Minuten,
 * Beitritt bis Minute 25, Schlussphase ab Minute 35. Hier als Kopie, weil die API das Simulations-
 * Paket samt Physik nicht einbinden soll. `rounds.test.ts` prüft, dass beide übereinstimmen.
 */
export const ROUND_SECONDS = { length: 2400, joinUntil: 1500, finalFrom: 2100 } as const;

export type Side = 'crew' | 'police';

export interface RoundRecord {
  roundId: string;
  /** Start der Runde in Millisekunden seit 1970 (`rounds.started_at`, vor dem ersten Tick). */
  startedAt: number;
  /** Seite des Kontos in dieser Runde, wenn es schon eingestiegen ist (`round_players`). */
  side: Side | null;
}

export interface RoundDirectory {
  /**
   * Die Runde, die für dieses Konto gilt: die laufende, in der es schon steht, sonst die neueste
   * laufende (des konfigurierten Shards). null, wenn keine läuft.
   */
  current(accountId: number): Promise<RoundRecord | null>;
}

/** Ohne Datenbank (LEDGER=memory) kennt die API keine Runde. Dann entscheidet nur der Shard. */
export const NO_ROUNDS: RoundDirectory = { current: () => Promise.resolve(null) };

export class PgRoundDirectory implements RoundDirectory {
  constructor(
    private readonly pool: LedgerPool,
    private readonly shardId: string | null,
  ) {}

  async current(accountId: number): Promise<RoundRecord | null> {
    // Eine Anfrage mit festen Parametern: Ohne konfigurierten Shard gilt jede laufende Runde.
    const r = await this.pool.query<{ id: string; started_at: Date; side: Side | null }>(
      `SELECT r.id, r.started_at, rp.side FROM rounds r
       LEFT JOIN round_players rp ON rp.round_id = r.id AND rp.account_id = $1
       WHERE r.state = 'running' AND ($2::text IS NULL OR r.shard_id = $2::text)
       ORDER BY (rp.side IS NOT NULL) DESC, r.started_at DESC, r.id
       LIMIT 1`,
      [accountId, this.shardId],
    );
    const row = r.rows[0];
    if (row === undefined) return null;
    return { roundId: row.id, startedAt: row.started_at.getTime(), side: row.side };
  }
}

export interface RoundStatus {
  /** 'running' bis Minute 35, danach 'final' (Schlussphase, Kapitel 3). */
  phase: 'running' | 'final';
  /** Neue Spieler bis Minute 25. Wer schon in der Runde steht, darf bis zum Ende zurück. */
  joinable: boolean;
  endsInS: number;
  /** Seite, auf der dieses Konto die Runde spielt, oder null vor dem ersten Einstieg. */
  side: Side | null;
}

export function describeRound(round: RoundRecord, nowMs: number): RoundStatus {
  const elapsedS = Math.max(0, Math.floor((nowMs - round.startedAt) / 1000));
  const endsInS = Math.max(0, ROUND_SECONDS.length - elapsedS);
  const member = round.side !== null;
  return {
    phase: elapsedS >= ROUND_SECONDS.finalFrom ? 'final' : 'running',
    joinable: endsInS > 0 && (member || elapsedS <= ROUND_SECONDS.joinUntil),
    endsInS,
    side: round.side,
  };
}
