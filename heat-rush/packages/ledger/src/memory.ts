// MemoryLedger: dieselben Regeln wie PgLedger im Speicher (Entwurf M4, 4.1 „Fassungen“). Für das
// Test-Gerüst des Shards (createHarness) und als Referenzmodell im Chaos-Test, das jede Buchung genau
// einmal anwendet. Prüfreihenfolge und Ergebnisse folgen PgLedger Zeile für Zeile: memory.test.ts
// vergleicht beide.
//
// Atomarität ohne Transaktion: Jede Buchung prüft zuerst alles und ändert erst danach den Zustand.
import { randomInt, randomUUID } from 'node:crypto';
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
import type {
  AccountView,
  ApiError,
  BuyOutcome,
  InventoryLine,
  LedgerApi,
  LedgerClient,
  LockerView,
  RejectReason,
  SellOutcome,
  ShardOp,
  ShardOutcome,
  ShardResult,
  Side,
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

export interface MemoryLedgerOptions {
  clock?: () => number;
  random?: (min: number, maxExclusive: number) => number;
  /** Item-IDs: Standard randomUUID. Tests können feste IDs vergeben. */
  uuid?: () => string;
}

type RoundState = 'running' | 'closed' | 'aborted';
type ItemState = 'in_play' | 'locker' | 'sold' | 'seized' | 'void';

interface Account {
  id: number;
  uid: string;
  epoch: number;
  cityRound: string | null;
}
interface Round {
  id: string;
  shardId: string;
  state: RoundState;
  startedAt: number;
  heartbeatAt: number;
}
interface RoundPlayer {
  side: Side;
  salaryMinutes: number;
}
interface Tx {
  id: number;
  hash: string;
  kind: string;
  roundId: string | null;
  actor: number | null;
  subject: number | null;
  rewarded: boolean;
  result: unknown;
  createdAt: number;
}
interface Entry {
  tx: number;
  account: string;
  asset: Asset;
  amount: number;
}
interface CrimeEvent {
  roundId: string;
  accountId: number;
  targetKey: string;
  factorPct: number;
  createdAt: number;
}
interface Item {
  id: string;
  type: number;
  category: number;
  value: number;
  state: ItemState;
  holder: number | null;
  roundId: string | null;
  crimeEventId: number;
  createdAt: number;
  seq: number;
}
interface ItemMove {
  tx: number;
  item: string;
  from: ItemState | null;
  to: ItemState;
  fromHolder: number | null;
  toHolder: number | null;
}

type Body<T> = { ok: true; data: T; rewarded?: boolean } | { ok: false; stored: unknown };

function playerKey(accountId: number): string {
  return `player:${accountId}`;
}

export class MemoryLedger implements LedgerClient, LedgerApi {
  private readonly clock: () => number;
  private readonly random: (min: number, maxExclusive: number) => number;
  private readonly uuid: () => string;

  private nextAccount = 1;
  private nextTx = 1;
  private nextCrime = 1;
  private nextItemSeq = 1;
  private readonly accounts = new Map<number, Account>();
  private readonly byUid = new Map<string, number>();
  private readonly rounds = new Map<string, Round>();
  private readonly roundPlayers = new Map<string, RoundPlayer>();
  private readonly txs = new Map<string, Tx>();
  private readonly entries: Entry[] = [];
  private readonly balances = new Map<string, number>();
  private readonly crimes = new Map<number, CrimeEvent>();
  private readonly items = new Map<string, Item>();
  private readonly moves: ItemMove[] = [];
  private readonly inventoryQty = new Map<string, number>();
  private readonly fence = new Map<string, number>();
  private readonly links = new Set<string>();

  constructor(options: MemoryLedgerOptions = {}) {
    this.clock = options.clock ?? Date.now;
    this.random = options.random ?? randomInt;
    this.uuid = options.uuid ?? randomUUID;
  }

  // ---------------------------------------------------------------------------------------------
  // Rahmen

  private book<T>(
    spec: {
      idem: string;
      kind: string;
      payload: unknown;
      roundId: string | null;
      actor: number | null;
      subject: number | null;
      keyReuse: unknown;
    },
    body: (txId: number, now: number) => Body<T>,
  ): unknown {
    const hash = payloadHash(spec.payload).toString('hex');
    const prev = this.txs.get(spec.idem);
    if (prev !== undefined) return prev.hash === hash ? prev.result : spec.keyReuse;
    const now = this.clock();
    const txId = this.nextTx++;
    const tx: Tx = {
      id: txId,
      hash,
      kind: spec.kind,
      roundId: spec.roundId,
      actor: spec.actor,
      subject: spec.subject,
      rewarded: false,
      result: null,
      createdAt: now,
    };
    const outcome = body(txId, now);
    if (outcome.ok) {
      tx.result = outcome.data;
      tx.rewarded = outcome.rewarded ?? false;
    } else {
      tx.result = outcome.stored;
    }
    this.txs.set(spec.idem, tx);
    return tx.result;
  }

  private post(txId: number, list: { account: string; asset: Asset; amount: number }[]): void {
    for (const e of list) {
      if (e.amount === 0) continue;
      this.entries.push({ tx: txId, ...e });
      const key = `${e.account}:${e.asset}`;
      this.balances.set(key, (this.balances.get(key) ?? 0) + e.amount);
    }
  }

  private mint(
    from: SystemAccount,
    accountId: number,
    asset: Asset,
    amount: number,
  ): { account: string; asset: Asset; amount: number }[] {
    if (amount === 0) return [];
    return [
      { account: from, asset, amount: -amount },
      { account: playerKey(accountId), asset, amount },
    ];
  }

  private inPlay(roundId: string, ids: string[]): { count: number; value: number } | undefined {
    let value = 0;
    for (const id of ids) {
      const item = this.items.get(id);
      if (item === undefined || item.state !== 'in_play' || item.roundId !== roundId) {
        return undefined;
      }
      value += item.value;
    }
    return { count: ids.length, value };
  }

  private move(
    txId: number,
    ids: string[],
    to: Exclude<ItemState, 'in_play'>,
    toHolder: number | null,
  ): void {
    for (const id of ids) {
      const item = this.items.get(id);
      if (item === undefined) continue;
      this.moves.push({
        tx: txId,
        item: id,
        from: item.state,
        to,
        fromHolder: item.holder,
        toHolder,
      });
      item.state = to;
      item.holder = toHolder;
      item.roundId = null;
    }
  }

  private inventory(accountId: number): InventoryLine[] {
    const out: InventoryLine[] = [];
    for (const sku of Object.keys(SHOP_OFFERS).sort()) {
      const qty = this.inventoryQty.get(`${accountId}:${sku}`) ?? 0;
      if (qty > 0) out.push({ sku, qty });
    }
    return out;
  }

  private ensureAccount(uid: string): number {
    const known = this.byUid.get(uid);
    if (known !== undefined) return known;
    const id = this.nextAccount++;
    this.accounts.set(id, { id, uid, epoch: 0, cityRound: null });
    this.byUid.set(uid, id);
    return id;
  }

  // ---------------------------------------------------------------------------------------------
  // Shard

  exec(idem: string, op: ShardOp): Promise<ShardOutcome> {
    return Promise.resolve(this.execSync(idem, op));
  }

  /** Synchron für das Test-Gerüst des Shards (feste Ticks ohne Ereignisschleife). */
  execSync(idem: string, op: ShardOp): ShardOutcome {
    if (!isIdemKey(idem)) return { ok: false, error: 'rejected', reason: 'invalid' };
    const { actor, subject } = actorSubject(op);
    const kind = (op as { kind?: unknown }).kind;
    const txKind = typeof kind === 'string' && kind in TX_KIND ? TX_KIND[op.kind] : 'invalid';
    const stored = this.book(
      {
        idem,
        kind: txKind,
        payload: op,
        roundId: isUuid(op.roundId) ? op.roundId : null,
        actor,
        subject,
        keyReuse: { ok: false, error: 'rejected', reason: 'key_reuse' } satisfies ShardOutcome,
      },
      (txId, now) => this.shardBody(txId, now, op),
    );
    const s = stored as Record<string, unknown>;
    return 'kind' in s ? { ok: true, data: s as unknown as ShardResult } : (s as ShardOutcome);
  }

  private shardBody(txId: number, now: number, op: ShardOp): Body<ShardResult> {
    const invalid = validateOp(op);
    if (invalid !== undefined) return { ok: false, stored: invalid };
    const round = this.rounds.get(op.roundId);
    if (round?.state === 'aborted') return reject('round_aborted');
    if (round === undefined) return rejectWith('round_closed');
    const state = round.state;
    switch (op.kind) {
      case 'enter':
        return this.enter(op, state);
      case 'openCrime':
        return this.openCrime(now, op, state);
      case 'mintLoot':
        return this.mintLoot(txId, now, op, state);
      case 'extract':
        return this.extract(txId, op);
      case 'seize':
        return this.seize(txId, now, op);
      case 'voidItems': {
        const items = this.inPlay(op.roundId, op.itemIds);
        if (items === undefined) return reject('conflict');
        this.move(txId, op.itemIds, 'void', null);
        return { ok: true, data: { kind: 'voidItems', items: items.count, value: items.value } };
      }
      case 'leave':
        return this.leave(txId, op, state);
      case 'closeRound':
        return this.closeRound(txId, op, state);
    }
  }

  private enter(op: Extract<ShardOp, { kind: 'enter' }>, state: RoundState): Body<ShardResult> {
    if (state !== 'running') return rejectWith('round_closed');
    const known = this.byUid.get(op.uid);
    if (known !== undefined) {
      const acc = this.accounts.get(known);
      const city = acc?.cityRound ?? null;
      if (city !== null && city !== op.roundId && this.rounds.get(city)?.state === 'running') {
        return rejectWith('in_other_round');
      }
      const rp = this.roundPlayers.get(`${op.roundId}:${known}`);
      if (rp !== undefined && rp.side !== op.side) return rejectWith('side_locked');
    }
    const accountId = this.ensureAccount(op.uid);
    const key = `${op.roundId}:${accountId}`;
    if (!this.roundPlayers.has(key)) {
      this.roundPlayers.set(key, { side: op.side, salaryMinutes: 0 });
    }
    const acc = this.accounts.get(accountId);
    if (acc !== undefined) acc.cityRound = op.roundId;
    const inv = this.inventory(accountId);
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

  private openCrime(
    now: number,
    op: Extract<ShardOp, { kind: 'openCrime' }>,
    state: RoundState,
  ): Body<ShardResult> {
    if (state !== 'running') return rejectWith('round_closed');
    if (!this.accounts.has(op.accountId)) return rejectWith('unknown_account');
    if (!this.roundPlayers.has(`${op.roundId}:${op.accountId}`)) return rejectWith('not_in_round');
    let prev = 0;
    for (const c of this.crimes.values()) {
      if (
        c.accountId === op.accountId &&
        c.targetKey === op.targetKey &&
        c.createdAt > now - ECONOMY.repeatWindowMs
      ) {
        prev++;
      }
    }
    const factorPct = repeatFactorPct(prev);
    const inv = this.inventory(op.accountId);
    let charges = qtyOf(inv, 'tool.prybar.charge');
    if (op.useCharge) {
      if (qtyOf(inv, 'tool.prybar') < 1 || charges < 1) return rejectWith('no_charge');
      charges -= 1;
      this.inventoryQty.set(`${op.accountId}:tool.prybar.charge`, charges);
    }
    const crimeEventId = this.nextCrime++;
    this.crimes.set(crimeEventId, {
      roundId: op.roundId,
      accountId: op.accountId,
      targetKey: op.targetKey,
      factorPct,
      createdAt: now,
    });
    return { ok: true, data: { kind: 'openCrime', crimeEventId, factorPct, charges } };
  }

  private mintLoot(
    txId: number,
    now: number,
    op: Extract<ShardOp, { kind: 'mintLoot' }>,
    state: RoundState,
  ): Body<ShardResult> {
    if (state !== 'running') return rejectWith('round_closed');
    const crime = this.crimes.get(op.crimeEventId);
    if (crime === undefined || crime.roundId !== op.roundId) return rejectWith('unknown_crime');
    let n = 0;
    for (const item of this.items.values()) if (item.crimeEventId === op.crimeEventId) n++;
    if (n >= ECONOMY.maxItemsPerCrime) return rejectWith('limit');
    const value = scaledValue(op.baseValue, crime.factorPct);
    const id = this.uuid();
    this.items.set(id, {
      id,
      type: op.itemType,
      category: op.category,
      value,
      state: 'in_play',
      holder: null,
      roundId: op.roundId,
      crimeEventId: op.crimeEventId,
      createdAt: now,
      seq: this.nextItemSeq++,
    });
    this.moves.push({
      tx: txId,
      item: id,
      from: null,
      to: 'in_play',
      fromHolder: null,
      toHolder: null,
    });
    return { ok: true, data: { kind: 'mintLoot', itemId: id, value } };
  }

  private extract(txId: number, op: Extract<ShardOp, { kind: 'extract' }>): Body<ShardResult> {
    const acc = this.accounts.get(op.accountId);
    if (acc === undefined) return rejectWith('unknown_account');
    if (op.itemIds.length === 0) return rejectWith('empty');
    const items = this.inPlay(op.roundId, op.itemIds);
    if (items === undefined) return reject('conflict');
    this.move(txId, op.itemIds, 'locker', op.accountId);
    const rep = repForValue(items.value);
    this.post(txId, this.mint('mint:rep', op.accountId, 'rep', rep));
    if (acc.cityRound === op.roundId) acc.cityRound = null;
    return { ok: true, data: { kind: 'extract', items: items.count, value: items.value, rep } };
  }

  private seize(
    txId: number,
    now: number,
    op: Extract<ShardOp, { kind: 'seize' }>,
  ): Body<ShardResult> {
    const ids = op.copId === null ? [op.suspectId] : [op.copId, op.suspectId];
    if (ids.some((id) => !this.accounts.has(id))) return rejectWith('unknown_account');
    const items = this.inPlay(op.roundId, op.itemIds);
    if (items === undefined) return reject('conflict');
    this.move(txId, op.itemIds, 'seized', null);
    let pairPrev = 0;
    let linked = false;
    if (op.copId !== null && op.eligible && op.heat >= 1) {
      const a = Math.min(op.copId, op.suspectId);
      const b = Math.max(op.copId, op.suspectId);
      linked = this.links.has(`${a}:${b}`);
      for (const tx of this.txs.values()) {
        if (
          tx.kind === 'seize' &&
          tx.actor === op.copId &&
          tx.subject === op.suspectId &&
          tx.rewarded &&
          tx.createdAt > now - ECONOMY.pairWindowMs
        ) {
          pairPrev++;
        }
      }
    }
    const reward = seizeReward(op, items.value, pairPrev, linked);
    if (op.copId !== null && reward.rewarded) {
      this.post(txId, [
        ...this.mint('mint:bounty', op.copId, 'cash', reward.cash),
        ...this.mint('mint:rep', op.copId, 'rep', reward.rep),
        ...this.mint('mint:rep', op.copId, 'rank', reward.rank),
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

  private leave(
    txId: number,
    op: Extract<ShardOp, { kind: 'leave' }>,
    state: RoundState,
  ): Body<ShardResult> {
    const acc = this.accounts.get(op.accountId);
    if (acc === undefined) return rejectWith('unknown_account');
    const rp = this.roundPlayers.get(`${op.roundId}:${op.accountId}`);
    if (rp === undefined) return rejectWith('not_in_round');
    let cash = 0;
    if (rp.side === 'police' && state === 'running') {
      const minutes = salaryMinutes(op.activeMinutes, rp.salaryMinutes);
      if (minutes > 0) {
        cash = minutes * ECONOMY.salaryPerMinute;
        rp.salaryMinutes += minutes;
        this.post(txId, this.mint('mint:salary', op.accountId, 'cash', cash));
      }
    }
    if (acc.cityRound === op.roundId) acc.cityRound = null;
    return { ok: true, data: { kind: 'leave', cash } };
  }

  private closeRound(
    txId: number,
    op: Extract<ShardOp, { kind: 'closeRound' }>,
    state: RoundState,
  ): Body<ShardResult> {
    if (state !== 'running') return rejectWith('round_closed');
    const voided = this.voidRound(txId, op.roundId);
    const salaries: { accountId: number; cash: number }[] = [];
    for (const s of [...op.salaries].sort((a, b) => a.accountId - b.accountId)) {
      const rp = this.roundPlayers.get(`${op.roundId}:${s.accountId}`);
      if (rp === undefined || rp.side !== 'police') continue;
      const minutes = salaryMinutes(s.activeMinutes, rp.salaryMinutes);
      if (minutes <= 0) continue;
      const cash = minutes * ECONOMY.salaryPerMinute;
      rp.salaryMinutes += minutes;
      this.post(txId, this.mint('mint:salary', s.accountId, 'cash', cash));
      salaries.push({ accountId: s.accountId, cash });
    }
    this.clearCity(op.roundId);
    const round = this.rounds.get(op.roundId);
    if (round !== undefined) round.state = 'closed';
    return { ok: true, data: { kind: 'closeRound', voided, salaries } };
  }

  private voidRound(txId: number, roundId: string): number {
    const ids = [...this.items.values()]
      .filter((i) => i.state === 'in_play' && i.roundId === roundId)
      .map((i) => i.id);
    this.move(txId, ids, 'void', null);
    return ids.length;
  }

  private clearCity(roundId: string): void {
    for (const acc of this.accounts.values()) if (acc.cityRound === roundId) acc.cityRound = null;
  }

  heartbeat(roundId: string): Promise<'ok' | 'aborted'> {
    const round = this.rounds.get(roundId);
    if (round === undefined || round.state !== 'running') return Promise.resolve('aborted');
    round.heartbeatAt = this.clock();
    return Promise.resolve('ok');
  }

  // ---------------------------------------------------------------------------------------------
  // Runden

  openRoundSync(shardId: string, build: string): string {
    void build;
    const now = this.clock();
    for (const r of [...this.rounds.values()]) {
      if (r.shardId === shardId && r.state === 'running') this.abortRoundSync(r.id, now, false);
    }
    const id = randomUUID();
    this.rounds.set(id, { id, shardId, state: 'running', startedAt: now, heartbeatAt: now });
    return id;
  }

  openRound(shardId: string, build: string): Promise<string> {
    return Promise.resolve(this.openRoundSync(shardId, build));
  }

  abortStaleRounds(now: number): Promise<number> {
    const stale = [...this.rounds.values()]
      .filter((r) => r.state === 'running' && r.heartbeatAt < now - ECONOMY.staleRoundMs)
      .sort((a, b) => a.startedAt - b.startedAt);
    let count = 0;
    for (const r of stale) if (this.abortRoundSync(r.id, now, true)) count++;
    return Promise.resolve(count);
  }

  abortRound(roundId: string, nowMs: number, onlyIfStale: boolean): Promise<boolean> {
    return Promise.resolve(this.abortRoundSync(roundId, nowMs, onlyIfStale));
  }

  abortRoundSync(roundId: string, nowMs: number, onlyIfStale: boolean): boolean {
    const round = this.rounds.get(roundId);
    if (round === undefined || round.state !== 'running') return false;
    if (onlyIfStale && !(round.heartbeatAt < nowMs - ECONOMY.staleRoundMs)) return false;
    const txId = this.nextTx++;
    const tx: Tx = {
      id: txId,
      hash: payloadHash({ kind: 'abortRound', roundId }).toString('hex'),
      kind: 'abort_round',
      roundId,
      actor: null,
      subject: null,
      rewarded: false,
      result: null,
      createdAt: nowMs,
    };
    this.txs.set(`abort:${roundId}`, tx);
    const voided = this.voidRound(txId, roundId);
    this.clearCity(roundId);
    const players = [...this.roundPlayers.keys()]
      .filter((k) => k.startsWith(`${roundId}:`))
      .map((k) => Number(k.slice(roundId.length + 1)))
      .sort((a, b) => a - b);
    const compensated: number[] = [];
    for (const accountId of players) {
      const key = playerKey(accountId);
      let prev = 0;
      for (const e of this.entries) {
        if (e.account !== key || e.asset !== 'cash' || e.amount <= 0) continue;
        const t = this.txById(e.tx);
        if (t?.kind === 'abort_round' && t.createdAt > nowMs - ECONOMY.compensationWindowMs) {
          prev++;
        }
      }
      if (prev >= ECONOMY.compensationMaxPerDay) continue;
      this.post(txId, this.mint('mint:compensation', accountId, 'cash', ECONOMY.compensationCash));
      compensated.push(accountId);
    }
    round.state = 'aborted';
    tx.result = { kind: 'abortRound', voided, compensated };
    return true;
  }

  private txIndex: Map<number, Tx> | undefined;
  private txById(id: number): Tx | undefined {
    // Index nur bei Bedarf neu: Abbrüche sind selten.
    if (this.txIndex === undefined || this.txIndex.size !== this.txs.size) {
      this.txIndex = new Map([...this.txs.values()].map((t) => [t.id, t]));
    }
    return this.txIndex.get(id);
  }

  // ---------------------------------------------------------------------------------------------
  // API

  login(uid: string): Promise<{ accountId: number; epoch: number }> {
    if (typeof uid !== 'string' || uid.length < 1 || uid.length > 64) {
      return Promise.reject(new Error('ungültige uid'));
    }
    const known = this.byUid.get(uid);
    if (known !== undefined) {
      const acc = this.accounts.get(known);
      if (acc !== undefined) acc.epoch += 1;
      return Promise.resolve({ accountId: known, epoch: acc?.epoch ?? 0 });
    }
    return Promise.resolve({ accountId: this.ensureAccount(uid), epoch: 0 });
  }

  sessionEpoch(accountId: number): Promise<number | undefined> {
    return Promise.resolve(this.accounts.get(accountId)?.epoch);
  }

  account(accountId: number): Promise<AccountView | undefined> {
    const acc = this.accounts.get(accountId);
    if (acc === undefined) return Promise.resolve(undefined);
    const key = playerKey(accountId);
    const now = this.clock();
    const notices: AccountView['notices'] = [];
    for (const e of this.entries) {
      if (e.account !== key || e.asset !== 'cash' || e.amount <= 0) continue;
      const t = this.txById(e.tx);
      if (t?.kind !== 'abort_round' || !(t.createdAt > now - ECONOMY.compensationWindowMs)) {
        continue;
      }
      notices.push({
        kind: 'compensation',
        cash: e.amount,
        roundId: t.roundId ?? '',
        at: t.createdAt,
      });
    }
    notices.sort((a, b) => b.at - a.at);
    return Promise.resolve({
      accountId,
      cash: this.balances.get(`${key}:cash`) ?? 0,
      rep: this.balances.get(`${key}:rep`) ?? 0,
      rank: this.balances.get(`${key}:rank`) ?? 0,
      inCity: acc.cityRound !== null && this.rounds.get(acc.cityRound)?.state === 'running',
      cityRound: acc.cityRound,
      notices,
    });
  }

  private fenceFactors(period: number, categories: number[]): Map<number, number> {
    const unique = [...new Set(categories)].sort((a, b) => a - b);
    // Wie PgLedger: ein Wurf pro Kategorie, auch wenn der Faktor schon feststeht.
    const draws = unique.map(() => this.random(ECONOMY.fenceMinBp, ECONOMY.fenceMaxBp + 1));
    const out = new Map<number, number>();
    unique.forEach((c, i) => {
      const key = `${period}:${c}`;
      if (!this.fence.has(key)) this.fence.set(key, draws[i] ?? ECONOMY.fenceMinBp);
      out.set(c, this.fence.get(key) ?? ECONOMY.fenceMinBp);
    });
    return out;
  }

  locker(accountId: number): Promise<LockerView> {
    const now = this.clock();
    const period = fencePeriod(now);
    const items = [...this.items.values()]
      .filter((i) => i.state === 'locker' && i.holder === accountId)
      .sort((a, b) => a.createdAt - b.createdAt || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
      .slice(0, ECONOMY.lockerMaxItems);
    const factors = this.fenceFactors(
      period,
      items.map((i) => i.category),
    );
    return Promise.resolve({
      period,
      expiresInS: fencePeriodLeft(now),
      items: items.map((i) => ({
        id: i.id,
        type: i.type,
        category: i.category,
        baseValue: i.value,
        price: fencePrice(i.value, factors.get(i.category) ?? ECONOMY.fenceMinBp),
      })),
      inventory: isAccountId(accountId) ? this.inventory(accountId) : [],
    });
  }

  sell(accountId: number, idem: string, period: number, itemIds: string[]): Promise<SellOutcome> {
    if (!isAccountId(accountId) || !isIdemKey(idem)) {
      return Promise.resolve({ ok: false, error: 'invalid' });
    }
    const ids = Array.isArray(itemIds) ? itemIds.filter(isUuid) : [];
    if (ids.length > 0 && ids.length <= ECONOMY.sellMaxItems) {
      const cats: number[] = [];
      for (const id of ids) {
        const item = this.items.get(id);
        if (item !== undefined) cats.push(item.category);
      }
      this.fenceFactors(fencePeriod(this.clock()), cats);
    }
    const stored = this.book(
      {
        idem: `api:${accountId}:${idem}`,
        kind: 'sell',
        payload: { kind: 'sell', accountId, period, itemIds },
        roundId: null,
        actor: accountId,
        subject: null,
        keyReuse: { ok: false, error: 'key_reuse' } satisfies SellOutcome,
      },
      (txId, now) => this.sellBody(txId, now, accountId, period, itemIds),
    );
    return Promise.resolve(stored as SellOutcome);
  }

  private sellBody(
    txId: number,
    now: number,
    accountId: number,
    period: number,
    itemIds: string[],
  ): Body<SellOutcome> {
    const fail = (error: ApiError): Body<SellOutcome> => ({
      ok: false,
      stored: { ok: false, error } satisfies SellOutcome,
    });
    const shape = checkSellShape(period, itemIds);
    if (shape !== undefined) return fail(shape);
    const acc = this.accounts.get(accountId);
    if (acc === undefined) return fail('unknown_account');
    if (this.inCity(acc)) return fail('in_city');
    if (period !== fencePeriod(now)) return fail('price_changed');
    let cash = 0;
    for (const id of itemIds) {
      const item = this.items.get(id);
      if (item === undefined || item.state !== 'locker' || item.holder !== accountId) {
        return fail('conflict');
      }
    }
    for (const id of itemIds) {
      const item = this.items.get(id);
      const bp = item === undefined ? undefined : this.fence.get(`${period}:${item.category}`);
      if (item === undefined || bp === undefined) return fail('price_changed');
      cash += fencePrice(item.value, bp);
    }
    this.move(txId, itemIds, 'sold', null);
    this.post(txId, this.mint('mint:fence', accountId, 'cash', cash));
    const balance = this.balances.get(`${playerKey(accountId)}:cash`) ?? 0;
    return { ok: true, data: { ok: true, sold: itemIds.length, cash, balance } };
  }

  buy(accountId: number, idem: string, sku: string, qty: number): Promise<BuyOutcome> {
    if (!isAccountId(accountId) || !isIdemKey(idem)) {
      return Promise.resolve({ ok: false, error: 'invalid' });
    }
    const stored = this.book(
      {
        idem: `api:${accountId}:${idem}`,
        kind: 'buy',
        payload: { kind: 'buy', accountId, sku, qty },
        roundId: null,
        actor: accountId,
        subject: null,
        keyReuse: { ok: false, error: 'key_reuse' } satisfies BuyOutcome,
      },
      (txId) => this.buyBody(txId, accountId, sku, qty),
    );
    return Promise.resolve(stored as BuyOutcome);
  }

  private buyBody(txId: number, accountId: number, sku: string, qty: number): Body<BuyOutcome> {
    const fail = (error: ApiError): Body<BuyOutcome> => ({
      ok: false,
      stored: { ok: false, error } satisfies BuyOutcome,
    });
    if (!isShopSku(sku) || !Number.isInteger(qty) || qty < 1 || qty > 10) return fail('invalid');
    const acc = this.accounts.get(accountId);
    if (acc === undefined) return fail('unknown_account');
    if (this.inCity(acc)) return fail('in_city');
    const offer = SHOP_OFFERS[sku];
    const key = `${accountId}:${sku}`;
    const have = this.inventoryQty.get(key) ?? 0;
    if (have + qty > offer.maxQty) return fail('limit');
    const price = offer.price * qty;
    const balance = this.balances.get(`${playerKey(accountId)}:cash`) ?? 0;
    if (balance < price) return fail('insufficient');
    this.post(txId, [
      { account: playerKey(accountId), asset: 'cash', amount: -price },
      { account: 'sink:shop', asset: 'cash', amount: price },
    ]);
    this.inventoryQty.set(key, have + qty);
    return {
      ok: true,
      data: { ok: true, balance: balance - price, inventory: this.inventory(accountId) },
    };
  }

  private inCity(acc: Account): boolean {
    return acc.cityRound !== null && this.rounds.get(acc.cityRound)?.state === 'running';
  }

  // ---------------------------------------------------------------------------------------------
  // Prüfung und Einblick (Tests)

  verify(): Promise<VerifyReport> {
    const problems: string[] = [];
    const perAsset = new Map<string, number>();
    const perTx = new Map<string, number>();
    const perAccount = new Map<string, number>();
    for (const e of this.entries) {
      perAsset.set(e.asset, (perAsset.get(e.asset) ?? 0) + e.amount);
      perTx.set(`${e.tx}:${e.asset}`, (perTx.get(`${e.tx}:${e.asset}`) ?? 0) + e.amount);
      const k = `${e.account}:${e.asset}`;
      perAccount.set(k, (perAccount.get(k) ?? 0) + e.amount);
    }
    for (const [asset, sum] of perAsset) {
      if (sum !== 0)
        problems.push(`Summe aller Einträge pro Posten ist nicht 0: ${asset} (${sum})`);
    }
    for (const [k, sum] of perTx) {
      if (sum !== 0) problems.push(`Buchung nicht ausgeglichen: ${k} (${sum})`);
    }
    const keys = new Set([...perAccount.keys(), ...this.balances.keys()]);
    for (const k of keys) {
      const a = this.balances.get(k) ?? 0;
      const b = perAccount.get(k) ?? 0;
      if (a !== b)
        problems.push(`Saldo weicht von der Summe der Einträge ab: ${k} (${a} statt ${b})`);
      if (k.startsWith('player:') && b < 0) problems.push(`Spielerkonto im Minus: ${k} (${b})`);
    }
    const lastMove = new Map<string, ItemMove>();
    for (const m of this.moves) {
      const prev = lastMove.get(m.item);
      if ((prev === undefined && m.from !== null) || (prev !== undefined && prev.to !== m.from)) {
        problems.push(`Bewegungen eines Items bilden keine Kette: ${m.item}`);
      }
      lastMove.set(m.item, m);
    }
    let inPlay = 0;
    for (const item of this.items.values()) {
      const m = lastMove.get(item.id);
      if (m === undefined || m.to !== item.state || m.toHolder !== item.holder) {
        problems.push(`Zustand des Items passt nicht zur letzten Bewegung: ${item.id}`);
      }
      if (item.state === 'in_play') {
        inPlay++;
        const r = item.roundId === null ? undefined : this.rounds.get(item.roundId);
        if (r?.state !== 'running') {
          problems.push(`Item im Umlauf in einer Runde, die nicht läuft: ${item.id}`);
        }
      }
      if (!this.crimes.has(item.crimeEventId)) {
        problems.push(`Item ohne Delikt-Eintrag: ${item.id}`);
      }
    }
    for (const tx of this.txs.values()) {
      if (tx.result === null) problems.push(`Buchung ohne Ergebnis: ${tx.id}`);
    }
    for (const acc of this.accounts.values()) {
      if (acc.cityRound !== null && this.rounds.get(acc.cityRound)?.state !== 'running') {
        problems.push(`Konto in der Stadt einer Runde, die nicht läuft: ${acc.id}`);
      }
    }
    return Promise.resolve({
      ok: problems.length === 0,
      problems,
      stats: {
        tx: this.txs.size,
        entries: this.entries.length,
        items: this.items.size,
        inPlay,
      },
    });
  }

  /** Kontostand eines Spielers. */
  balance(accountId: number, asset: Asset = 'cash'): Promise<number> {
    return Promise.resolve(this.balances.get(`${playerKey(accountId)}:${asset}`) ?? 0);
  }

  /** Verknüpft zwei Konten (Tests; in Produktion füllt M6 party_links). */
  linkAccounts(a: number, b: number): void {
    this.links.add(`${Math.min(a, b)}:${Math.max(a, b)}`);
  }

  /** Stand eines Items (Tests und Invarianten-Prüfung des Shards). */
  itemState(
    id: string,
  ): { state: ItemState; holder: number | null; roundId: string | null } | undefined {
    const item = this.items.get(id);
    return item === undefined
      ? undefined
      : { state: item.state, holder: item.holder, roundId: item.roundId };
  }

  /** Alle Items einer Runde, die noch im Umlauf sind (m4-invariants). */
  inPlayIds(roundId: string): string[] {
    return [...this.items.values()]
      .filter((i) => i.state === 'in_play' && i.roundId === roundId)
      .map((i) => i.id);
  }

  /** Salden aller Konten, Schlüssel `player:<id>:<asset>` oder `<system>:<asset>` (Chaos-Test). */
  balanceSheet(): Map<string, number> {
    return new Map(this.balances);
  }

  /** Inventar-Mengen nach `<accountId>:<sku>` (Chaos-Test). */
  inventorySheet(): Map<string, number> {
    return new Map([...this.inventoryQty].filter(([, q]) => q > 0));
  }
}

function reject(error: 'conflict' | 'round_aborted'): Body<never> {
  return { ok: false, stored: { ok: false, error } satisfies ShardOutcome };
}

function rejectWith(reason: RejectReason): Body<never> {
  return { ok: false, stored: { ok: false, error: 'rejected', reason } satisfies ShardOutcome };
}
