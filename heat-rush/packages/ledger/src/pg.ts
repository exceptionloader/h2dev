// PgLedger: alle Buchungen in PostgreSQL (Entwurf M4, 5.3 bis 5.5). Jede Buchung ist genau eine
// Transaktion unter Read Committed. Ablauf (5.4): Schlüssel eintragen, Konten in aufsteigender ID
// sperren, Items mit Zustandsbedingung ändern, Einträge und Bewegungen schreiben, Ergebnis speichern.
import { randomInt } from 'node:crypto';
import { Pool, type PoolClient, type PoolConfig } from 'pg';
import {
  actorSubject,
  checkSellShape,
  isAccountId,
  isIdemKey,
  isUuid,
  payloadHash,
  qtyOf,
  vehicleSkus,
  seizeReward,
  TX_KIND,
  validateOp,
  type Asset,
  type SystemAccount,
} from './common';

export type { Asset, SystemAccount } from './common';
import type {
  AccountView,
  ApiError,
  BuyOutcome,
  EnterResult,
  InventoryLine,
  LedgerApi,
  LedgerClient,
  LockerView,
  RejectReason,
  SellOutcome,
  ShardOp,
  ShardOutcome,
  ShardResult,
  VerifyReport,
} from './contract';
import {
  ECONOMY,
  fencePeriod,
  fencePeriodLeft,
  fencePrice,
  isShopSku,
  repeatFactorPct,
  repForValue,
  salaryMinutes,
  scaledValue,
  SHOP_OFFERS,
} from './rules';
import { verifyLedger } from './verify';

export interface LedgerAlarm {
  kind: 'key_reuse' | 'constraint' | 'linked_accounts' | 'verify';
  detail: Record<string, unknown>;
}

/** Stellen in einer Buchung, an denen der Chaos-Test die Verbindung kappt (nur Tests). */
export type TestPoint = 'afterKey' | 'beforeCommit' | 'afterCommit';

export interface PgLedgerOptions {
  /** Uhr in Millisekunden. Alle Zeitfenster rechnen mit ihr, damit Tests Stunden überspringen. */
  clock?: () => number;
  /** Zufall für die Hehler-Faktoren, [min, max). Standard: node:crypto. */
  random?: (min: number, maxExclusive: number) => number;
  onAlarm?: (alarm: LedgerAlarm) => void;
  testHook?: (point: TestPoint, client: PoolClient) => Promise<void> | void;
}

interface Entry {
  account: number;
  asset: Asset;
  amount: number;
}

type Body<T> = { ok: true; data: T; rewarded?: boolean } | { ok: false; stored: unknown };

type Db = PoolClient;

// Fehler, nach denen PostgreSQL die Transaktion sicher zurückgerollt hat: sofort wiederholen.
const RETRY_INSIDE = new Set(['40001', '40P01']);

const POOL_ROLES: ReadonlySet<string> = new Set(['hr_shard', 'hr_api']);

/**
 * Pool mit den Zeitgrenzen aus 5.3. `role` setzt die Datenbank-Rolle schon beim Anmelden, als
 * Startparameter: Sie gilt ab der ersten Abfrage, und darf der Login-Benutzer sie nicht annehmen,
 * scheitert die Verbindung (fail closed), statt mit seinen eigenen Rechten weiterzulaufen.
 */
export function createLedgerPool(
  url: string,
  options: { max?: number; role?: 'hr_shard' | 'hr_api'; applicationName?: string } = {},
): Pool {
  const config: PoolConfig = {
    connectionString: url,
    max: options.max ?? 4,
    application_name: options.applicationName ?? 'heatrush-ledger',
    statement_timeout: 2000,
    lock_timeout: 1000,
    idle_in_transaction_session_timeout: 5000,
    connectionTimeoutMillis: 5000,
  };
  if (options.role !== undefined) {
    // Der Name steht ohne Maskierung in den Startparametern: nur die beiden festen Rollen.
    if (!POOL_ROLES.has(options.role)) throw new Error('Unbekannte Rolle für den Ledger-Pool');
    // pg nimmt `options` aus der Adresse vor dem aus der Konfiguration: Die Rolle fiele still weg.
    if (/[?&]options=/i.test(url)) {
      throw new Error(
        'Mit einer Rolle darf die Datenbank-Adresse keinen Parameter options enthalten',
      );
    }
    config.options = `-c role=${options.role}`;
  }
  const pool = new Pool(config);
  // Ein Verbindungsabbruch einer ruhenden Verbindung darf den Prozess nie beenden (8.5).
  pool.on('error', () => undefined);
  return pool;
}

export class PgLedger implements LedgerClient, LedgerApi {
  private readonly clock: () => number;
  private readonly random: (min: number, maxExclusive: number) => number;
  private systemIds: Map<SystemAccount, number> | undefined;

  constructor(
    readonly pool: Pool,
    private readonly options: PgLedgerOptions = {},
  ) {
    this.clock = options.clock ?? Date.now;
    this.random = options.random ?? randomInt;
  }

  private alarm(kind: LedgerAlarm['kind'], detail: Record<string, unknown>): void {
    this.options.onAlarm?.({ kind, detail });
  }

  // ---------------------------------------------------------------------------------------------
  // Rahmen einer Buchung

  /**
   * Führt eine Buchung genau einmal aus. Kommt der Schlüssel schon vor, liefert sie das gespeicherte
   * Ergebnis (bei anderem Inhalt `keyReuse`). Wirft nur, wenn der Ausgang offen ist (Verbindung,
   * Zeitüberschreitung): Dann wiederholt der Aufrufer mit demselben Schlüssel.
   */
  private async book<T>(
    spec: {
      idem: string;
      kind: string;
      payload: unknown;
      roundId: string | null;
      actor: number | null;
      subject: number | null;
      keyReuse: unknown;
    },
    body: (db: Db, txId: number, now: Date) => Promise<Body<T>>,
  ): Promise<unknown> {
    for (let attempt = 0; ; attempt++) {
      try {
        return await this.bookOnce(spec, body);
      } catch (err) {
        const code = (err as { code?: string }).code;
        if (attempt < 4 && code !== undefined && RETRY_INSIDE.has(code)) continue;
        throw err;
      }
    }
  }

  private async bookOnce<T>(
    spec: {
      idem: string;
      kind: string;
      payload: unknown;
      roundId: string | null;
      actor: number | null;
      subject: number | null;
      keyReuse: unknown;
    },
    body: (db: Db, txId: number, now: Date) => Promise<Body<T>>,
  ): Promise<unknown> {
    const hash = payloadHash(spec.payload);
    const now = new Date(this.clock());
    const db = await this.pool.connect();
    // Ein Abbruch zwischen zwei Anweisungen meldet pg als Ereignis am Client. Ohne Empfänger
    // würde es den Prozess beenden. Der Fehler kommt ohnehin bei der nächsten Anweisung an.
    const swallow = (): void => undefined;
    db.on('error', swallow);
    let broken: Error | undefined;
    try {
      await db.query('BEGIN');
      const inserted = await db.query<{ id: string }>(
        `INSERT INTO ledger_tx (idem_key, payload_hash, kind, round_id, actor, subject, created_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7)
         ON CONFLICT (idem_key) DO NOTHING RETURNING id`,
        [spec.idem, hash, spec.kind, spec.roundId, spec.actor, spec.subject, now],
      );
      const row = inserted.rows[0];
      if (row === undefined) {
        // Wiederholung oder gleichzeitiges Duplikat: Der eindeutige Index hat gewartet, bis die erste
        // Transaktion fertig war. Ihr Ergebnis gilt.
        const prev = await db.query<{ payload_hash: Buffer; result: unknown }>(
          'SELECT payload_hash, result FROM ledger_tx WHERE idem_key = $1',
          [spec.idem],
        );
        await db.query('COMMIT');
        const p = prev.rows[0];
        if (p === undefined) throw new Error('ledger_tx verschwunden');
        if (!p.payload_hash.equals(hash)) {
          this.alarm('key_reuse', { idem: spec.idem, kind: spec.kind });
          return spec.keyReuse;
        }
        return p.result;
      }
      const txId = Number(row.id);
      await this.options.testHook?.('afterKey', db);
      await db.query('SAVEPOINT booking');
      let outcome: Body<T>;
      try {
        outcome = await body(db, txId, now);
        // Verzögerte Prüfungen (Summe 0) hier auslösen: Eine Verletzung wird so eine gespeicherte
        // Ablehnung statt eines Fehlers, den die Warteschlange ewig wiederholen würde.
        await db.query('SET CONSTRAINTS ALL IMMEDIATE');
      } catch (err) {
        const code = (err as { code?: string }).code ?? '';
        if (!isDeterministicError(code)) throw err;
        this.alarm('constraint', { idem: spec.idem, kind: spec.kind, code, message: String(err) });
        outcome = { ok: false, stored: constraintOutcome(spec.kind) };
      }
      let stored: unknown;
      let rewarded = false;
      if (outcome.ok) {
        stored = outcome.data;
        rewarded = outcome.rewarded ?? false;
      } else {
        await db.query('ROLLBACK TO SAVEPOINT booking');
        stored = outcome.stored;
      }
      await db.query('UPDATE ledger_tx SET result = $2, rewarded = $3 WHERE id = $1', [
        txId,
        JSON.stringify(stored),
        rewarded,
      ]);
      await this.options.testHook?.('beforeCommit', db);
      await db.query('COMMIT');
      await this.options.testHook?.('afterCommit', db);
      return stored;
    } catch (err) {
      broken = err as Error;
      await db.query('ROLLBACK').catch(() => undefined);
      throw err;
    } finally {
      db.removeListener('error', swallow);
      // Nach einem Fehler ist der Zustand der Verbindung unbekannt: verwerfen.
      db.release(broken);
    }
  }

  private async systemAccount(db: Db, name: SystemAccount): Promise<number> {
    if (this.systemIds === undefined) {
      const rows = await db.query<{ id: string; name: SystemAccount }>(
        "SELECT id, name FROM ledger_accounts WHERE kind <> 'player'",
      );
      this.systemIds = new Map(rows.rows.map((r) => [r.name, Number(r.id)]));
    }
    const id = this.systemIds.get(name);
    if (id === undefined) throw new Error(`Systemkonto ${name} fehlt`);
    return id;
  }

  private async playerAccount(db: Db, accountId: number): Promise<number> {
    // Erst lesen: INSERT ... ON CONFLICT verbraucht bei jedem Aufruf einen Wert der Sequenz.
    const sql = 'SELECT id FROM ledger_accounts WHERE owner = $1';
    let row = (await db.query<{ id: string }>(sql, [accountId])).rows[0];
    if (row === undefined) {
      await db.query(
        `INSERT INTO ledger_accounts (kind, owner, name) VALUES ('player', $1, $2)
         ON CONFLICT DO NOTHING`,
        [accountId, `player:${accountId}`],
      );
      row = (await db.query<{ id: string }>(sql, [accountId])).rows[0];
    }
    if (row === undefined) throw new Error(`Ledger-Konto für ${accountId} fehlt`);
    return Number(row.id);
  }

  /** Schreibt Einträge sortiert nach Konto: Alle Buchungen sperren Salden in derselben Reihenfolge. */
  private async post(db: Db, txId: number, entries: Entry[]): Promise<void> {
    const merged = new Map<string, Entry>();
    for (const e of entries) {
      if (e.amount === 0) continue;
      const key = `${e.account}:${e.asset}`;
      const prev = merged.get(key);
      if (prev === undefined) merged.set(key, { ...e });
      else prev.amount += e.amount;
    }
    const list = [...merged.values()]
      .filter((e) => e.amount !== 0)
      .sort((a, b) => a.account - b.account || a.asset.localeCompare(b.asset));
    if (list.length === 0) return;
    await db.query(
      `INSERT INTO ledger_entries (tx_id, account_id, asset, amount)
       SELECT $1, a, s, m FROM unnest($2::bigint[], $3::text[], $4::bigint[]) WITH ORDINALITY AS t(a, s, m, o)
       ORDER BY o`,
      [txId, list.map((e) => e.account), list.map((e) => e.asset), list.map((e) => e.amount)],
    );
  }

  /** Überweisung von einem System- an ein Spielerkonto (oder umgekehrt bei negativem Betrag). */
  private async mint(
    db: Db,
    from: SystemAccount,
    toPlayerLedger: number,
    asset: Asset,
    amount: number,
  ): Promise<Entry[]> {
    if (amount === 0) return [];
    const sys = await this.systemAccount(db, from);
    return [
      { account: sys, asset, amount: -amount },
      { account: toPlayerLedger, asset, amount },
    ];
  }

  private async roundState(
    db: Db,
    roundId: string,
    lock: 'KEY SHARE' | 'UPDATE',
  ): Promise<'running' | 'closed' | 'aborted' | undefined> {
    const r = await db.query<{ state: 'running' | 'closed' | 'aborted' }>(
      `SELECT state FROM rounds WHERE id = $1 FOR ${lock}`,
      [roundId],
    );
    return r.rows[0]?.state;
  }

  private async lockAccounts(db: Db, ids: number[]): Promise<Map<number, string | null>> {
    const sorted = [...new Set(ids)].sort((a, b) => a - b);
    const out = new Map<number, string | null>();
    if (sorted.length === 0) return out;
    const r = await db.query<{ id: string; city_round: string | null }>(
      'SELECT id, city_round FROM accounts WHERE id = ANY($1::bigint[]) ORDER BY id FOR UPDATE',
      [sorted],
    );
    for (const row of r.rows) out.set(Number(row.id), row.city_round);
    return out;
  }

  /**
   * Sperrt Items, die in dieser Runde im Umlauf sind. Fehlt eines: `undefined` (conflict).
   * Die Datenbank entscheidet so jeden Ausgang genau einmal (5.5).
   */
  private async lockInPlay(
    db: Db,
    roundId: string,
    itemIds: string[],
  ): Promise<{ count: number; value: number } | undefined> {
    if (itemIds.length === 0) return { count: 0, value: 0 };
    const r = await db.query<{ id: string; base_value: number }>(
      `SELECT id, base_value FROM items
       WHERE id = ANY($1::uuid[]) AND state = 'in_play' AND round_id = $2
       ORDER BY id FOR UPDATE`,
      [itemIds, roundId],
    );
    if (r.rows.length !== itemIds.length) return undefined;
    return { count: r.rows.length, value: r.rows.reduce((s, x) => s + x.base_value, 0) };
  }

  private async moveItems(
    db: Db,
    txId: number,
    itemIds: string[],
    from: 'in_play' | 'locker',
    to: 'locker' | 'seized' | 'void' | 'sold',
    fromHolder: number | null,
    toHolder: number | null,
  ): Promise<void> {
    if (itemIds.length === 0) return;
    await db.query(
      `UPDATE items SET state = $2, holder = $3, round_id = NULL WHERE id = ANY($1::uuid[])`,
      [itemIds, to, toHolder],
    );
    await db.query(
      `INSERT INTO item_moves (tx_id, item_id, from_state, to_state, from_holder, to_holder)
       SELECT $1, i, $3, $4, $5, $6 FROM unnest($2::uuid[]) AS t(i)`,
      [txId, itemIds, from, to, fromHolder, toHolder],
    );
  }

  // ---------------------------------------------------------------------------------------------
  // Shard

  async exec(idem: string, op: ShardOp): Promise<ShardOutcome> {
    if (!isIdemKey(idem)) return { ok: false, error: 'rejected', reason: 'invalid' };
    const { actor, subject } = actorSubject(op);
    const kind = (op as { kind?: unknown }).kind;
    const txKind = typeof kind === 'string' && kind in TX_KIND ? TX_KIND[op.kind] : 'invalid';
    const keyReuse: ShardOutcome = { ok: false, error: 'rejected', reason: 'key_reuse' };
    const stored = await this.book(
      {
        idem,
        kind: txKind,
        payload: op,
        roundId: isUuid(op.roundId) ? op.roundId : null,
        actor,
        subject,
        keyReuse,
      },
      (db, txId, now) => this.shardBody(db, txId, now, op),
    );
    return toOutcome(stored);
  }

  private async shardBody(
    db: Db,
    txId: number,
    now: Date,
    op: ShardOp,
  ): Promise<Body<ShardResult>> {
    const invalid = validateOp(op);
    if (invalid !== undefined) return { ok: false, stored: invalid };
    // Runde zuerst sperren (geteilt). Abbruch und Abschluss sperren sie exklusiv und warten, bis
    // laufende Buchungen fertig sind: Keine Buchung sieht eine halb abgebrochene Runde.
    const lock = op.kind === 'closeRound' ? 'UPDATE' : 'KEY SHARE';
    const state = await this.roundState(db, op.roundId, lock);
    if (state === 'aborted') return reject('round_aborted');
    if (state === undefined) return rejectWith('round_closed');
    switch (op.kind) {
      case 'enter':
        return this.enter(db, now, op, state);
      case 'openCrime':
        return this.openCrime(db, now, op, state);
      case 'mintLoot':
        return this.mintLoot(db, txId, now, op, state);
      case 'extract':
        return this.extract(db, txId, op);
      case 'seize':
        return this.seize(db, txId, now, op);
      case 'voidItems':
        return this.voidItems(db, txId, op);
      case 'leave':
        return this.leave(db, txId, op, state);
      case 'closeRound':
        return this.closeRound(db, txId, now, op, state);
    }
  }

  private async enter(
    db: Db,
    now: Date,
    op: Extract<ShardOp, { kind: 'enter' }>,
    state: string,
  ): Promise<Body<ShardResult>> {
    if (state !== 'running') return rejectWith('round_closed');
    const accountId = await this.ensureAccount(db, op.uid, now);
    const city = (await this.lockAccounts(db, [accountId])).get(accountId) ?? null;
    if (city !== null && city !== op.roundId) {
      const other = await db.query<{ state: string }>('SELECT state FROM rounds WHERE id = $1', [
        city,
      ]);
      // Eine Figur ist nur in einer laufenden Runde zugleich (8.5, zweiter Shard).
      if (other.rows[0]?.state === 'running') return rejectWith('in_other_round');
    }
    const rp = await db.query<{ side: string }>(
      'SELECT side FROM round_players WHERE round_id = $1 AND account_id = $2',
      [op.roundId, accountId],
    );
    const known = rp.rows[0];
    if (known !== undefined) {
      // Die Seite gilt für die ganze Runde (Kapitel 4).
      if (known.side !== op.side) return rejectWith('side_locked');
    } else {
      await db.query(
        'INSERT INTO round_players (round_id, account_id, side, entered_at) VALUES ($1, $2, $3, $4)',
        [op.roundId, accountId, op.side, now],
      );
    }
    await db.query('UPDATE accounts SET city_round = $2 WHERE id = $1', [accountId, op.roundId]);
    const inv = await this.inventory(db, accountId);
    return {
      ok: true,
      data: {
        kind: 'enter',
        accountId,
        prybar: qtyOf(inv, 'tool.prybar') > 0,
        charges: qtyOf(inv, 'tool.prybar.charge'),
        vehicles: vehicleSkus(inv),
      },
    };
  }

  private async ensureAccount(db: Db, uid: string, now: Date): Promise<number> {
    const sql = 'SELECT id FROM accounts WHERE discord_uid = $1';
    let row = (await db.query<{ id: string }>(sql, [uid])).rows[0];
    if (row === undefined) {
      await db.query(
        'INSERT INTO accounts (discord_uid, created_at) VALUES ($1, $2) ON CONFLICT (discord_uid) DO NOTHING',
        [uid, now],
      );
      row = (await db.query<{ id: string }>(sql, [uid])).rows[0];
    }
    if (row === undefined) throw new Error('Konto fehlt nach dem Anlegen');
    const id = Number(row.id);
    await this.playerAccount(db, id);
    return id;
  }

  private async inventory(db: Db, accountId: number): Promise<InventoryLine[]> {
    const r = await db.query<{ sku: string; qty: number }>(
      'SELECT sku, qty FROM inventory WHERE account_id = $1 AND qty > 0 ORDER BY sku',
      [accountId],
    );
    return r.rows.map((x) => ({ sku: x.sku, qty: x.qty }));
  }

  private async openCrime(
    db: Db,
    now: Date,
    op: Extract<ShardOp, { kind: 'openCrime' }>,
    state: string,
  ): Promise<Body<ShardResult>> {
    if (state !== 'running') return rejectWith('round_closed');
    // Konto sperren: Zählung der Wiederholungen und Abzug der Ladung laufen nacheinander.
    const locked = await this.lockAccounts(db, [op.accountId]);
    if (!locked.has(op.accountId)) return rejectWith('unknown_account');
    const member = await db.query(
      'SELECT 1 FROM round_players WHERE round_id = $1 AND account_id = $2',
      [op.roundId, op.accountId],
    );
    if (member.rowCount === 0) return rejectWith('not_in_round');
    const prev = await db.query<{ n: number }>(
      `SELECT count(*)::int AS n FROM crime_events
       WHERE account_id = $1 AND target_key = $2 AND created_at > $3`,
      [op.accountId, op.targetKey, new Date(now.getTime() - ECONOMY.repeatWindowMs)],
    );
    const factorPct = repeatFactorPct(prev.rows[0]?.n ?? 0);
    const inv = await this.inventory(db, op.accountId);
    let charges = qtyOf(inv, 'tool.prybar.charge');
    if (op.useCharge) {
      // Die Ladung geht in derselben Buchung weg, die das Delikt anlegt (Abschnitt 7 „Aufbrechen“).
      if (qtyOf(inv, 'tool.prybar') < 1 || charges < 1) return rejectWith('no_charge');
      await db.query(
        "UPDATE inventory SET qty = qty - 1 WHERE account_id = $1 AND sku = 'tool.prybar.charge'",
        [op.accountId],
      );
      charges -= 1;
    }
    const ins = await db.query<{ id: string }>(
      `INSERT INTO crime_events (round_id, account_id, target_key, kind, tick, factor_pct, reported, created_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8) RETURNING id`,
      [op.roundId, op.accountId, op.targetKey, op.crime, op.tick, factorPct, op.reported, now],
    );
    return {
      ok: true,
      data: { kind: 'openCrime', crimeEventId: Number(ins.rows[0]?.id), factorPct, charges },
    };
  }

  private async mintLoot(
    db: Db,
    txId: number,
    now: Date,
    op: Extract<ShardOp, { kind: 'mintLoot' }>,
    state: string,
  ): Promise<Body<ShardResult>> {
    if (state !== 'running') return rejectWith('round_closed');
    // Delikt sperren: Die Grenze von 12 Items pro Delikt hält auch bei gleichzeitigen Buchungen.
    const ce = await db.query<{ round_id: string; factor_pct: number }>(
      'SELECT round_id, factor_pct FROM crime_events WHERE id = $1 FOR UPDATE',
      [op.crimeEventId],
    );
    const crime = ce.rows[0];
    if (crime === undefined || crime.round_id !== op.roundId) return rejectWith('unknown_crime');
    const n = await db.query<{ n: number }>(
      'SELECT count(*)::int AS n FROM items WHERE crime_event_id = $1',
      [op.crimeEventId],
    );
    if ((n.rows[0]?.n ?? 0) >= ECONOMY.maxItemsPerCrime) return rejectWith('limit');
    const value = scaledValue(op.baseValue, crime.factor_pct);
    const ins = await db.query<{ id: string }>(
      `INSERT INTO items (item_type, category, base_value, state, round_id, crime_event_id, created_at)
       VALUES ($1, $2, $3, 'in_play', $4, $5, $6) RETURNING id`,
      [op.itemType, op.category, value, op.roundId, op.crimeEventId, now],
    );
    const itemId = ins.rows[0]?.id ?? '';
    await db.query(
      `INSERT INTO item_moves (tx_id, item_id, from_state, to_state, from_holder, to_holder)
       VALUES ($1, $2, NULL, 'in_play', NULL, NULL)`,
      [txId, itemId],
    );
    return { ok: true, data: { kind: 'mintLoot', itemId, value } };
  }

  private async extract(
    db: Db,
    txId: number,
    op: Extract<ShardOp, { kind: 'extract' }>,
  ): Promise<Body<ShardResult>> {
    const locked = await this.lockAccounts(db, [op.accountId]);
    if (!locked.has(op.accountId)) return rejectWith('unknown_account');
    if (op.itemIds.length === 0) return rejectWith('empty');
    const items = await this.lockInPlay(db, op.roundId, op.itemIds);
    if (items === undefined) return reject('conflict');
    await this.moveItems(db, txId, op.itemIds, 'in_play', 'locker', null, op.accountId);
    const rep = repForValue(items.value);
    const player = await this.playerAccount(db, op.accountId);
    await this.post(db, txId, await this.mint(db, 'mint:rep', player, 'rep', rep));
    await db.query('UPDATE accounts SET city_round = NULL WHERE id = $1 AND city_round = $2', [
      op.accountId,
      op.roundId,
    ]);
    return { ok: true, data: { kind: 'extract', items: items.count, value: items.value, rep } };
  }

  private async seize(
    db: Db,
    txId: number,
    now: Date,
    op: Extract<ShardOp, { kind: 'seize' }>,
  ): Promise<Body<ShardResult>> {
    const ids = op.copId === null ? [op.suspectId] : [op.copId, op.suspectId];
    const locked = await this.lockAccounts(db, ids);
    if (ids.some((id) => !locked.has(id))) return rejectWith('unknown_account');
    const items = await this.lockInPlay(db, op.roundId, op.itemIds);
    if (items === undefined) return reject('conflict');
    await this.moveItems(db, txId, op.itemIds, 'in_play', 'seized', null, null);

    let pairPrev = 0;
    let linked = false;
    if (op.copId !== null && op.eligible && op.heat >= 1) {
      const a = Math.min(op.copId, op.suspectId);
      const b = Math.max(op.copId, op.suspectId);
      const link = await db.query(
        'SELECT 1 FROM party_links WHERE account_a = $1 AND account_b = $2',
        [a, b],
      );
      linked = (link.rowCount ?? 0) > 0;
      // Das Konto des Polizisten ist gesperrt: Zwei gleichzeitige Prämien desselben Paars zählen
      // nacheinander.
      const prev = await db.query<{ n: number }>(
        `SELECT count(*)::int AS n FROM ledger_tx
         WHERE actor = $1 AND subject = $2 AND kind = 'seize' AND rewarded AND created_at > $3`,
        [op.copId, op.suspectId, new Date(now.getTime() - ECONOMY.pairWindowMs)],
      );
      pairPrev = prev.rows[0]?.n ?? 0;
    }
    const reward = seizeReward(op, items.value, pairPrev, linked);
    if (linked) this.alarm('linked_accounts', { copId: op.copId, suspectId: op.suspectId });
    if (op.copId !== null && reward.rewarded) {
      const cop = await this.playerAccount(db, op.copId);
      await this.post(db, txId, [
        ...(await this.mint(db, 'mint:bounty', cop, 'cash', reward.cash)),
        ...(await this.mint(db, 'mint:rep', cop, 'rep', reward.rep)),
        ...(await this.mint(db, 'mint:rep', cop, 'rank', reward.rank)),
      ]);
    }
    return {
      ok: true,
      rewarded: reward.rewarded,
      data: {
        kind: 'seize',
        items: items.count,
        value: items.value,
        cash: reward.cash,
        rep: reward.rep,
        rank: reward.rank,
        flags: reward.flags,
      },
    };
  }

  private async voidItems(
    db: Db,
    txId: number,
    op: Extract<ShardOp, { kind: 'voidItems' }>,
  ): Promise<Body<ShardResult>> {
    const items = await this.lockInPlay(db, op.roundId, op.itemIds);
    if (items === undefined) return reject('conflict');
    await this.moveItems(db, txId, op.itemIds, 'in_play', 'void', null, null);
    return { ok: true, data: { kind: 'voidItems', items: items.count, value: items.value } };
  }

  private async leave(
    db: Db,
    txId: number,
    op: Extract<ShardOp, { kind: 'leave' }>,
    state: string,
  ): Promise<Body<ShardResult>> {
    const locked = await this.lockAccounts(db, [op.accountId]);
    if (!locked.has(op.accountId)) return rejectWith('unknown_account');
    const rp = await db.query<{ side: string; salary_minutes: number }>(
      'SELECT side, salary_minutes FROM round_players WHERE round_id = $1 AND account_id = $2 FOR UPDATE',
      [op.roundId, op.accountId],
    );
    const row = rp.rows[0];
    if (row === undefined) return rejectWith('not_in_round');
    let cash = 0;
    // Gehalt nur für die Polizei und nur in einer laufenden Runde: Nach dem Abschluss hat
    // closeRound schon gezahlt.
    if (row.side === 'police' && state === 'running') {
      const minutes = salaryMinutes(op.activeMinutes, row.salary_minutes);
      if (minutes > 0) {
        cash = minutes * ECONOMY.salaryPerMinute;
        await db.query(
          'UPDATE round_players SET salary_minutes = salary_minutes + $3 WHERE round_id = $1 AND account_id = $2',
          [op.roundId, op.accountId, minutes],
        );
        const player = await this.playerAccount(db, op.accountId);
        await this.post(db, txId, await this.mint(db, 'mint:salary', player, 'cash', cash));
      }
    }
    await db.query('UPDATE accounts SET city_round = NULL WHERE id = $1 AND city_round = $2', [
      op.accountId,
      op.roundId,
    ]);
    return { ok: true, data: { kind: 'leave', cash } };
  }

  private async closeRound(
    db: Db,
    txId: number,
    now: Date,
    op: Extract<ShardOp, { kind: 'closeRound' }>,
    state: string,
  ): Promise<Body<ShardResult>> {
    if (state !== 'running') return rejectWith('round_closed');
    const voided = await this.voidRound(db, txId, op.roundId);
    const players = await db.query<{ account_id: string; side: string; salary_minutes: number }>(
      'SELECT account_id, side, salary_minutes FROM round_players WHERE round_id = $1',
      [op.roundId],
    );
    const byAccount = new Map(players.rows.map((r) => [Number(r.account_id), r]));
    const city = await db.query<{ id: string }>('SELECT id FROM accounts WHERE city_round = $1', [
      op.roundId,
    ]);
    await this.lockAccounts(db, [
      ...city.rows.map((r) => Number(r.id)),
      ...op.salaries.map((s) => s.accountId),
    ]);
    const salaries: { accountId: number; cash: number }[] = [];
    const entries: Entry[] = [];
    for (const s of [...op.salaries].sort((a, b) => a.accountId - b.accountId)) {
      const rp = byAccount.get(s.accountId);
      if (rp === undefined || rp.side !== 'police') continue;
      const minutes = salaryMinutes(s.activeMinutes, rp.salary_minutes);
      if (minutes <= 0) continue;
      const cash = minutes * ECONOMY.salaryPerMinute;
      await db.query(
        'UPDATE round_players SET salary_minutes = salary_minutes + $3 WHERE round_id = $1 AND account_id = $2',
        [op.roundId, s.accountId, minutes],
      );
      const player = await this.playerAccount(db, s.accountId);
      entries.push(...(await this.mint(db, 'mint:salary', player, 'cash', cash)));
      salaries.push({ accountId: s.accountId, cash });
    }
    await this.post(db, txId, entries);
    await db.query('UPDATE accounts SET city_round = NULL WHERE city_round = $1', [op.roundId]);
    await db.query("UPDATE rounds SET state = 'closed', closed_at = $2 WHERE id = $1", [
      op.roundId,
      now,
    ]);
    return { ok: true, data: { kind: 'closeRound', voided: voided.count, salaries } };
  }

  /** Alle Items der Runde, die noch im Umlauf sind, verfallen (Rundenende und Abbruch). */
  private async voidRound(db: Db, txId: number, roundId: string): Promise<{ count: number }> {
    const r = await db.query<{ id: string }>(
      `SELECT id FROM items WHERE round_id = $1 AND state = 'in_play' ORDER BY id FOR UPDATE`,
      [roundId],
    );
    const ids = r.rows.map((x) => x.id);
    await this.moveItems(db, txId, ids, 'in_play', 'void', null, null);
    return { count: ids.length };
  }

  async heartbeat(roundId: string): Promise<'ok' | 'aborted'> {
    if (!isUuid(roundId)) return 'aborted';
    const r = await this.pool.query(
      "UPDATE rounds SET heartbeat_at = $2 WHERE id = $1 AND state = 'running' RETURNING id",
      [roundId, new Date(this.clock())],
    );
    return (r.rowCount ?? 0) > 0 ? 'ok' : 'aborted';
  }

  // ---------------------------------------------------------------------------------------------
  // Runden: Start und Absturz-Regel (5.5)

  /** Bricht ältere laufende Runden dieses Shards ab und legt eine neue an. Liefert ihre ID. */
  async openRound(shardId: string, build: string): Promise<string> {
    const running = await this.pool.query<{ id: string }>(
      "SELECT id FROM rounds WHERE shard_id = $1 AND state = 'running'",
      [shardId],
    );
    for (const r of running.rows) await this.abortRound(r.id, this.clock(), false);
    const now = new Date(this.clock());
    const ins = await this.pool.query<{ id: string }>(
      `INSERT INTO rounds (shard_id, build, state, started_at, heartbeat_at)
       VALUES ($1, $2, 'running', $3, $3) RETURNING id`,
      [shardId, build, now],
    );
    const id = ins.rows[0]?.id;
    if (id === undefined) throw new Error('Runde nicht angelegt');
    return id;
  }

  /**
   * Bricht Runden ab, deren Lebenszeichen älter als 60 s ist. Läuft in der API alle 15 s; die
   * Advisory-Sperre sorgt dafür, dass nur ein Prozess zugleich aufräumt.
   */
  async abortStaleRounds(now: number): Promise<number> {
    const db = await this.pool.connect();
    const swallow = (): void => undefined;
    db.on('error', swallow);
    let count = 0;
    let broken: Error | undefined;
    try {
      const got = await db.query<{ ok: boolean }>('SELECT pg_try_advisory_lock($1) AS ok', [
        ABORT_LOCK,
      ]);
      if (got.rows[0]?.ok !== true) return 0;
      try {
        const stale = await db.query<{ id: string }>(
          "SELECT id FROM rounds WHERE state = 'running' AND heartbeat_at < $1 ORDER BY started_at",
          [new Date(now - ECONOMY.staleRoundMs)],
        );
        for (const r of stale.rows) {
          if (await this.abortRound(r.id, now, true)) count++;
        }
      } finally {
        await db.query('SELECT pg_advisory_unlock($1)', [ABORT_LOCK]);
      }
    } catch (err) {
      broken = err as Error;
      throw err;
    } finally {
      db.removeListener('error', swallow);
      db.release(broken);
    }
    return count;
  }

  /**
   * Absturz-Regel: alle Items im Umlauf verfallen, Runde abgebrochen, city_round geleert, jeder
   * Teilnehmer bekommt dieselbe Entschädigung (höchstens 3-mal in 24 Stunden). Es wird nie ein
   * älterer Stand wiederhergestellt. Liefert, ob diese Runde jetzt abgebrochen wurde.
   */
  async abortRound(roundId: string, nowMs: number, onlyIfStale: boolean): Promise<boolean> {
    const now = new Date(nowMs);
    const db = await this.pool.connect();
    const swallow = (): void => undefined;
    db.on('error', swallow);
    let broken: Error | undefined;
    try {
      await db.query('BEGIN');
      const r = await db.query<{ state: string; heartbeat_at: Date }>(
        'SELECT state, heartbeat_at FROM rounds WHERE id = $1 FOR UPDATE',
        [roundId],
      );
      const round = r.rows[0];
      const stale =
        round !== undefined && round.heartbeat_at.getTime() < nowMs - ECONOMY.staleRoundMs;
      if (round === undefined || round.state !== 'running' || (onlyIfStale && !stale)) {
        await db.query('ROLLBACK');
        return false;
      }
      const ins = await db.query<{ id: string }>(
        `INSERT INTO ledger_tx (idem_key, payload_hash, kind, round_id, created_at)
         VALUES ($1, $2, 'abort_round', $3, $4) RETURNING id`,
        [`abort:${roundId}`, payloadHash({ kind: 'abortRound', roundId }), roundId, now],
      );
      const txId = Number(ins.rows[0]?.id);
      const voided = await this.voidRound(db, txId, roundId);
      const players = await db.query<{ account_id: string }>(
        'SELECT account_id FROM round_players WHERE round_id = $1 ORDER BY account_id',
        [roundId],
      );
      const playerIds = players.rows.map((p) => Number(p.account_id));
      const city = await db.query<{ id: string }>('SELECT id FROM accounts WHERE city_round = $1', [
        roundId,
      ]);
      await this.lockAccounts(db, [...playerIds, ...city.rows.map((c) => Number(c.id))]);
      await db.query('UPDATE accounts SET city_round = NULL WHERE city_round = $1', [roundId]);
      const entries: Entry[] = [];
      const compensated: number[] = [];
      for (const accountId of playerIds) {
        const player = await this.playerAccount(db, accountId);
        const prev = await db.query<{ n: number }>(
          `SELECT count(*)::int AS n FROM ledger_entries e JOIN ledger_tx t ON t.id = e.tx_id
           WHERE t.kind = 'abort_round' AND e.account_id = $1 AND e.asset = 'cash' AND e.amount > 0
             AND t.created_at > $2`,
          [player, new Date(nowMs - ECONOMY.compensationWindowMs)],
        );
        if ((prev.rows[0]?.n ?? 0) >= ECONOMY.compensationMaxPerDay) continue;
        entries.push(
          ...(await this.mint(db, 'mint:compensation', player, 'cash', ECONOMY.compensationCash)),
        );
        compensated.push(accountId);
      }
      await this.post(db, txId, entries);
      await db.query("UPDATE rounds SET state = 'aborted', closed_at = $2 WHERE id = $1", [
        roundId,
        now,
      ]);
      await db.query('UPDATE ledger_tx SET result = $2 WHERE id = $1', [
        txId,
        JSON.stringify({ kind: 'abortRound', voided: voided.count, compensated }),
      ]);
      await db.query('COMMIT');
      return true;
    } catch (err) {
      broken = err as Error;
      await db.query('ROLLBACK').catch(() => undefined);
      throw err;
    } finally {
      db.removeListener('error', swallow);
      db.release(broken);
    }
  }

  // ---------------------------------------------------------------------------------------------
  // API: Konto, Schließfach, Hehler, Laden

  /** Anmeldung: legt das Konto an und beendet alte Sitzungen (epoch + 1, Kapitel 4). */
  async login(uid: string): Promise<{ accountId: number; epoch: number }> {
    if (!isTextUid(uid)) throw new Error('ungültige uid');
    const now = new Date(this.clock());
    let r = await this.pool.query<{ id: string; session_epoch: number }>(
      'UPDATE accounts SET session_epoch = session_epoch + 1 WHERE discord_uid = $1 RETURNING id, session_epoch',
      [uid],
    );
    if (r.rows[0] === undefined) {
      r = await this.pool.query<{ id: string; session_epoch: number }>(
        `INSERT INTO accounts (discord_uid, created_at) VALUES ($1, $2)
         ON CONFLICT (discord_uid) DO UPDATE SET session_epoch = accounts.session_epoch + 1
         RETURNING id, session_epoch`,
        [uid, now],
      );
    }
    const row = r.rows[0];
    if (row === undefined) throw new Error('Konto nicht angelegt');
    const accountId = Number(row.id);
    await this.pool.query(
      `INSERT INTO ledger_accounts (kind, owner, name)
       SELECT 'player', $1::bigint, $2
       WHERE NOT EXISTS (SELECT 1 FROM ledger_accounts WHERE owner = $1::bigint)
       ON CONFLICT DO NOTHING`,
      [accountId, `player:${accountId}`],
    );
    return { accountId, epoch: row.session_epoch };
  }

  async sessionEpoch(accountId: number): Promise<number | undefined> {
    if (!isAccountId(accountId)) return undefined;
    const r = await this.pool.query<{ session_epoch: number }>(
      'SELECT session_epoch FROM accounts WHERE id = $1',
      [accountId],
    );
    return r.rows[0]?.session_epoch;
  }

  async account(accountId: number): Promise<AccountView | undefined> {
    if (!isAccountId(accountId)) return undefined;
    const a = await this.pool.query<{ city_round: string | null; running: boolean | null }>(
      `SELECT a.city_round, r.state = 'running' AS running FROM accounts a
       LEFT JOIN rounds r ON r.id = a.city_round WHERE a.id = $1`,
      [accountId],
    );
    const acc = a.rows[0];
    if (acc === undefined) return undefined;
    const bal = await this.pool.query<{ asset: Asset; amount: string }>(
      `SELECT b.asset, b.amount FROM balances b JOIN ledger_accounts l ON l.id = b.account_id
       WHERE l.owner = $1`,
      [accountId],
    );
    const amount = (asset: Asset): number =>
      Number(bal.rows.find((b) => b.asset === asset)?.amount ?? 0);
    const now = this.clock();
    const notes = await this.pool.query<{ amount: string; round_id: string; created_at: Date }>(
      `SELECT e.amount, t.round_id, t.created_at FROM ledger_entries e
       JOIN ledger_tx t ON t.id = e.tx_id JOIN ledger_accounts l ON l.id = e.account_id
       WHERE l.owner = $1 AND t.kind = 'abort_round' AND e.asset = 'cash' AND e.amount > 0
         AND t.created_at > $2
       ORDER BY t.created_at DESC, t.id DESC`,
      [accountId, new Date(now - ECONOMY.compensationWindowMs)],
    );
    return {
      accountId,
      cash: amount('cash'),
      rep: amount('rep'),
      rank: amount('rank'),
      inCity: acc.city_round !== null && acc.running === true,
      cityRound: acc.city_round,
      notices: notes.rows.map((n) => ({
        kind: 'compensation' as const,
        cash: Number(n.amount),
        roundId: n.round_id,
        at: n.created_at.getTime(),
      })),
    };
  }

  /** Faktoren der Periode, beim ersten Zugriff gewürfelt (5.1). Eigene Transaktion: Ein
   * abgelehnter Verkauf darf keinen neuen Wurf erzwingen. */
  private async fenceFactors(period: number, categories: number[]): Promise<Map<number, number>> {
    const unique = [...new Set(categories)].sort((a, b) => a - b);
    if (unique.length > 0) {
      await this.pool.query(
        `INSERT INTO fence_prices (period, category, factor_bp)
         SELECT $1, c, f FROM unnest($2::smallint[], $3::int[]) AS t(c, f)
         ON CONFLICT (period, category) DO NOTHING`,
        [period, unique, unique.map(() => this.random(ECONOMY.fenceMinBp, ECONOMY.fenceMaxBp + 1))],
      );
    }
    const r = await this.pool.query<{ category: number; factor_bp: number }>(
      'SELECT category, factor_bp FROM fence_prices WHERE period = $1 AND category = ANY($2::smallint[])',
      [period, unique],
    );
    return new Map(r.rows.map((x) => [x.category, x.factor_bp]));
  }

  async locker(accountId: number): Promise<LockerView> {
    const now = this.clock();
    const period = fencePeriod(now);
    const items = await this.pool.query<{
      id: string;
      item_type: number;
      category: number;
      base_value: number;
    }>(
      `SELECT id, item_type, category, base_value FROM items
       WHERE holder = $1 AND state = 'locker' ORDER BY created_at, id LIMIT $2`,
      [isAccountId(accountId) ? accountId : 0, ECONOMY.lockerMaxItems],
    );
    const factors = await this.fenceFactors(
      period,
      items.rows.map((i) => i.category),
    );
    const inv = isAccountId(accountId)
      ? (
          await this.pool.query<{ sku: string; qty: number }>(
            'SELECT sku, qty FROM inventory WHERE account_id = $1 AND qty > 0 ORDER BY sku',
            [accountId],
          )
        ).rows.map((x) => ({ sku: x.sku, qty: x.qty }))
      : [];
    return {
      period,
      expiresInS: fencePeriodLeft(now),
      items: items.rows.map((i) => ({
        id: i.id,
        type: i.item_type,
        category: i.category,
        baseValue: i.base_value,
        price: fencePrice(i.base_value, factors.get(i.category) ?? ECONOMY.fenceMinBp),
      })),
      inventory: inv,
    };
  }

  async sell(
    accountId: number,
    idem: string,
    period: number,
    itemIds: string[],
  ): Promise<SellOutcome> {
    if (!isAccountId(accountId) || !isIdemKey(idem)) return { ok: false, error: 'invalid' };
    // Kategorien vorab, damit die Faktoren in einer eigenen Transaktion feststehen.
    const ids = Array.isArray(itemIds) ? itemIds.filter(isUuid) : [];
    if (ids.length > 0 && ids.length <= ECONOMY.sellMaxItems) {
      const cats = await this.pool.query<{ category: number }>(
        'SELECT DISTINCT category FROM items WHERE id = ANY($1::uuid[])',
        [ids],
      );
      await this.fenceFactors(
        fencePeriod(this.clock()),
        cats.rows.map((c) => c.category),
      );
    }
    const stored = await this.book(
      {
        idem: apiKey(accountId, idem),
        kind: 'sell',
        payload: { kind: 'sell', accountId, period, itemIds },
        roundId: null,
        actor: accountId,
        subject: null,
        keyReuse: { ok: false, error: 'key_reuse' } satisfies SellOutcome,
      },
      (db, txId, now) => this.sellBody(db, txId, now, accountId, period, itemIds),
    );
    return stored as SellOutcome;
  }

  private async sellBody(
    db: Db,
    txId: number,
    now: Date,
    accountId: number,
    period: number,
    itemIds: string[],
  ): Promise<Body<SellOutcome>> {
    const fail = (error: ApiError): Body<SellOutcome> => ({
      ok: false,
      stored: { ok: false, error } satisfies SellOutcome,
    });
    const shape = checkSellShape(period, itemIds);
    if (shape !== undefined) return fail(shape);
    const locked = await this.lockAccounts(db, [accountId]);
    if (!locked.has(accountId)) return fail('unknown_account');
    if (await this.inCity(db, locked.get(accountId) ?? null)) return fail('in_city');
    if (period !== fencePeriod(now.getTime())) return fail('price_changed');
    const r = await db.query<{ id: string; category: number; base_value: number }>(
      `SELECT id, category, base_value FROM items
       WHERE id = ANY($1::uuid[]) AND state = 'locker' AND holder = $2 ORDER BY id FOR UPDATE`,
      [itemIds, accountId],
    );
    // Alle oder keines: Ein fremdes, getragenes oder schon verkauftes Item kippt den ganzen Verkauf.
    if (r.rows.length !== itemIds.length) return fail('conflict');
    const f = await db.query<{ category: number; factor_bp: number }>(
      'SELECT category, factor_bp FROM fence_prices WHERE period = $1',
      [period],
    );
    const factors = new Map(f.rows.map((x) => [x.category, x.factor_bp]));
    let cash = 0;
    for (const item of r.rows) {
      const bp = factors.get(item.category);
      if (bp === undefined) return fail('price_changed');
      cash += fencePrice(item.base_value, bp);
    }
    await this.moveItems(db, txId, itemIds, 'locker', 'sold', accountId, null);
    const player = await this.playerAccount(db, accountId);
    await this.post(db, txId, await this.mint(db, 'mint:fence', player, 'cash', cash));
    const balance = await this.cashOf(db, player);
    return {
      ok: true,
      data: { ok: true, sold: itemIds.length, cash, balance },
    };
  }

  async buy(accountId: number, idem: string, sku: string, qty: number): Promise<BuyOutcome> {
    if (!isAccountId(accountId) || !isIdemKey(idem)) return { ok: false, error: 'invalid' };
    const stored = await this.book(
      {
        idem: apiKey(accountId, idem),
        kind: 'buy',
        payload: { kind: 'buy', accountId, sku, qty },
        roundId: null,
        actor: accountId,
        subject: null,
        keyReuse: { ok: false, error: 'key_reuse' } satisfies BuyOutcome,
      },
      (db, txId) => this.buyBody(db, txId, accountId, sku, qty),
    );
    return stored as BuyOutcome;
  }

  private async buyBody(
    db: Db,
    txId: number,
    accountId: number,
    sku: string,
    qty: number,
  ): Promise<Body<BuyOutcome>> {
    const fail = (error: ApiError): Body<BuyOutcome> => ({
      ok: false,
      stored: { ok: false, error } satisfies BuyOutcome,
    });
    if (!isShopSku(sku) || !Number.isInteger(qty) || qty < 1 || qty > 10) return fail('invalid');
    const locked = await this.lockAccounts(db, [accountId]);
    if (!locked.has(accountId)) return fail('unknown_account');
    if (await this.inCity(db, locked.get(accountId) ?? null)) return fail('in_city');
    const offer = SHOP_OFFERS[sku];
    const inv = await this.inventory(db, accountId);
    if (qtyOf(inv, sku) + qty > offer.maxQty) return fail('limit');
    const player = await this.playerAccount(db, accountId);
    const price = offer.price * qty;
    const balance = await this.cashOf(db, player);
    // Das Konto ist gesperrt: Parallele Käufe sehen nacheinander den echten Kontostand.
    if (balance < price) return fail('insufficient');
    const sink = await this.systemAccount(db, 'sink:shop');
    await this.post(db, txId, [
      { account: player, asset: 'cash', amount: -price },
      { account: sink, asset: 'cash', amount: price },
    ]);
    await db.query(
      `INSERT INTO inventory AS i (account_id, sku, qty) VALUES ($1, $2, $3)
       ON CONFLICT (account_id, sku) DO UPDATE SET qty = i.qty + EXCLUDED.qty`,
      [accountId, sku, qty],
    );
    return {
      ok: true,
      data: { ok: true, balance: balance - price, inventory: await this.inventory(db, accountId) },
    };
  }

  private async inCity(db: Db, cityRound: string | null): Promise<boolean> {
    if (cityRound === null) return false;
    const r = await db.query<{ state: string }>('SELECT state FROM rounds WHERE id = $1', [
      cityRound,
    ]);
    // Zeigt city_round auf eine Runde, die nicht mehr läuft, ist die Figur nicht in der Stadt.
    return r.rows[0]?.state === 'running';
  }

  private async cashOf(db: Db, ledgerAccount: number): Promise<number> {
    const r = await db.query<{ amount: string }>(
      "SELECT amount FROM balances WHERE account_id = $1 AND asset = 'cash'",
      [ledgerAccount],
    );
    return Number(r.rows[0]?.amount ?? 0);
  }

  async verify(): Promise<VerifyReport> {
    const report = await verifyLedger(this.pool);
    if (!report.ok) this.alarm('verify', { problems: report.problems.slice(0, 20) });
    return report;
  }

  /** Für Tests und Werkzeuge: Kontostand eines Spielers. */
  async balance(accountId: number, asset: Asset = 'cash'): Promise<number> {
    const r = await this.pool.query<{ amount: string }>(
      `SELECT b.amount FROM balances b JOIN ledger_accounts l ON l.id = b.account_id
       WHERE l.owner = $1 AND b.asset = $2`,
      [accountId, asset],
    );
    return Number(r.rows[0]?.amount ?? 0);
  }
}

// -----------------------------------------------------------------------------------------------

const ABORT_LOCK = 0x4852_4142; // "HRAB"

function isTextUid(v: unknown): v is string {
  return typeof v === 'string' && v.length >= 1 && v.length <= 64;
}

/** Schlüssel der API gelten pro Konto: Der Schlüssel eines anderen Kontos ist hier ein neuer. */
function apiKey(accountId: number, idem: string): string {
  return `api:${accountId}:${idem}`;
}

function reject(error: 'conflict' | 'round_aborted'): Body<never> {
  return { ok: false, stored: { ok: false, error } satisfies ShardOutcome };
}

function rejectWith(reason: RejectReason): Body<never> {
  return { ok: false, stored: { ok: false, error: 'rejected', reason } satisfies ShardOutcome };
}

function toOutcome(stored: unknown): ShardOutcome {
  const s = stored as { ok?: unknown; error?: unknown } | null;
  if (s !== null && typeof s === 'object' && 'kind' in s) {
    // Ein vor M5 gespeichertes enter (Wiederholung derselben Buchung) kennt keine Fahrzeuge. Die
    // Schnittstelle sagt "immer eine Liste": Damals hatte kein Konto Fahrzeuge.
    if (s.kind === 'enter' && !Array.isArray((s as { vehicles?: unknown }).vehicles)) {
      return { ok: true, data: { ...(s as EnterResult), vehicles: [] } };
    }
    return { ok: true, data: s as ShardResult };
  }
  return s as ShardOutcome;
}

/** Fehler, die sich bei Wiederholung nicht ändern: Integritäts- und Prüf-Verletzungen. */
function isDeterministicError(code: string): boolean {
  return code.startsWith('23') || code === 'P0001' || code === '42501' || code.startsWith('22');
}

function constraintOutcome(kind: string): unknown {
  if (kind === 'sell' || kind === 'buy') return { ok: false, error: 'conflict' };
  return { ok: false, error: 'rejected', reason: 'constraint' } satisfies ShardOutcome;
}
