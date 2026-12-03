/**
 * Ledger-Warteschlange des Shards (docs/design/M4.md 4.1). Systeme reihen im Tick nur ein
 * (submit). Zwischen zwei Ticks gibt pump() Buchungen an den LedgerClient, Antworten landen in
 * einem Eingangspuffer, und Schritt 0 des nächsten Ticks holt sie mit drain() ab.
 *
 * Regeln:
 * - Schlüssel `<roundId>:<opSeq>`. Ihn erzeugt nur der Server, nie der Client.
 * - Pro Konto (und pro Item, pro Delikt) läuft höchstens eine Buchung zur selben Zeit, in der
 *   Reihenfolge von opSeq. So überholt keine spätere Buchung eine frühere desselben Spielers.
 * - Nach Zeitüberschreitung oder Verbindungsfehler wiederholt die Warteschlange dieselbe Buchung
 *   mit demselben Schlüssel (100, 200, 400 bis 3.200 ms). Sie gibt nie auf: Nach einer
 *   Zeitüberschreitung ist unbekannt, ob der Commit durchging. Genau dort entstünden sonst Dupes.
 * - Eine Buchung endet nur mit Commit, endgültiger Ablehnung oder `round_aborted`.
 *
 * NUR SERVERSEITIG. Kein Teil davon läuft im Tick außer submit, busy und healthy (reine
 * Speicher-Operationen).
 */
import type {
  LedgerClient,
  RejectReason,
  ShardOp,
  ShardOutcome,
  ShardResult,
} from '@heatrush/ledger';
import { DEFAULT_LIMITS, type LedgerLimits } from '../limits';
import type { StatCounters, TelemetrySink } from '../telemetry';
import type { Player } from '../world/player';
import type { LedgerOutcome, LedgerResult, ShardLedgerQueue } from './types';

/**
 * Ein Ledger, das synchron antwortet (MemoryLedger.execSync). Die Warteschlange bucht damit
 * schon in pump(): createHarness() kommt ohne Ereignisschleife aus, und die Antwort liegt trotzdem
 * erst in Schritt 0 des nächsten Ticks vor.
 */
export interface SyncLedgerClient {
  execSync(idem: string, op: ShardOp): ShardOutcome;
}

/** Was die Warteschlange vom Shard bekommt: Zähler, Telemetrie und den Tick für die Zeilen. */
export interface LedgerQueueHooks {
  stats: StatCounters;
  telemetry: TelemetrySink;
  tick: () => number;
}

export interface ClientLedgerQueueOptions {
  client: LedgerClient | SyncLedgerClient;
  /** Runde im Ledger. Teil jedes Schlüssels. */
  roundId: string;
  /** Startwerte aus limits.ledger (Verbindungen, Rückstau, Zeitgrenzen). */
  limits?: Partial<LedgerLimits>;
  /** Uhr in Millisekunden für Zeitüberschreitung, Wiederholung und Wartezeit. Nie Spielzeit. */
  now?: () => number;
}

/**
 * Grund einer endgültigen Ablehnung, wenn die Warteschlange ihn kennt. Nur für Shard und
 * Telemetrie: An den Client geht höchstens `Denied`, ohne Grund (docs/design/M4.md 2.2).
 */
export function rejectReasonOf(result: LedgerResult): RejectReason | undefined {
  if (result.ok || result.error !== 'rejected') return undefined;
  return (result as { reason?: RejectReason }).reason;
}

type EntryState = 'queued' | 'running' | 'waiting' | 'done';

interface Entry {
  opSeq: number;
  owner: string;
  tag: number;
  op: ShardOp;
  idem: string;
  /** Was nicht gleichzeitig laufen darf: Konto, Item, Delikt (siehe keysOf). */
  keys: readonly string[];
  /** Tick (ohne Shard: pump()-Zähler) beim Einreihen: Alter für healthy(). */
  submitAge: number;
  submittedAt: number;
  /** Der Alarm "wartet zu lange" ging für diese Buchung schon raus. */
  alarmed: boolean;
  state: EntryState;
  attempt: number;
  startedAt: number;
  retryAt: number;
}

/**
 * Sperrschlüssel einer Buchung. Konten und Items, die dieselbe Buchung berührt, laufen nie
 * gleichzeitig mit einer anderen Buchung über dieselben Konten oder Items: Die Datenbank würde
 * sonst auf ihre Zeilensperren warten, und eine spätere Buchung könnte eine frühere überholen.
 * accountOfUid: Konten aus früheren Buchungen enter (Wiedereinstieg kennt sein Konto schon).
 */
function keysOf(op: ShardOp, accountOfUid: ReadonlyMap<string, number>): string[] {
  const items = (ids: readonly string[]): string[] => ids.map((id) => `item:${id}`);
  switch (op.kind) {
    case 'enter': {
      // Vor dem ersten enter gibt es im Shard nur die Discord-ID. Ist das Konto bekannt, sperrt
      // enter auch das Konto: Sonst könnte ein leave desselben Kontos (andere Sperre) vor dem
      // Wiedereinstieg committen, und city_round bliebe danach bis zum Rundenende gesetzt.
      const account = accountOfUid.get(op.uid);
      return account === undefined ? [`uid:${op.uid}`] : [`uid:${op.uid}`, `acct:${account}`];
    }
    case 'openCrime':
      return [`acct:${op.accountId}`];
    case 'mintLoot':
      return [`crime:${op.crimeEventId}`];
    case 'extract':
      return [`acct:${op.accountId}`, ...items(op.itemIds)];
    case 'seize':
      return [
        `acct:${op.suspectId}`,
        ...(op.copId === null ? [] : [`acct:${op.copId}`]),
        ...items(op.itemIds),
      ];
    case 'voidItems':
      return items(op.itemIds);
    case 'leave':
      return [`acct:${op.accountId}`];
    case 'closeRound':
      return ['round'];
  }
}

/** Konto und Gegenkonto für die Zeile econ (Telemetrie, ab M7 Auswertung in ClickHouse). */
function econOf(
  op: ShardOp,
  data: ShardResult | null,
): { account: number; value: number; counter: string } {
  switch (op.kind) {
    case 'enter':
      return { account: data?.kind === 'enter' ? data.accountId : 0, value: 0, counter: 'round' };
    case 'openCrime':
      return { account: op.accountId, value: 0, counter: 'crime' };
    case 'mintLoot':
      return { account: 0, value: data?.kind === 'mintLoot' ? data.value : 0, counter: 'in_play' };
    case 'extract':
      return {
        account: op.accountId,
        value: data?.kind === 'extract' ? data.value : 0,
        counter: 'mint:rep',
      };
    case 'seize':
      return {
        account: op.copId ?? 0,
        value: data?.kind === 'seize' ? data.cash : 0,
        counter: 'mint:bounty',
      };
    case 'voidItems':
      return { account: 0, value: data?.kind === 'voidItems' ? data.value : 0, counter: 'void' };
    case 'leave':
      return {
        account: op.accountId,
        value: data?.kind === 'leave' ? data.cash : 0,
        counter: 'mint:salary',
      };
    case 'closeRound':
      return {
        account: 0,
        value:
          data?.kind === 'closeRound' ? data.salaries.reduce((sum, row) => sum + row.cash, 0) : 0,
        counter: 'mint:salary',
      };
  }
}

/** Übersetzt die Antwort des Ledgers. Eine Antwort ohne bekannte Form gilt als Ablehnung. */
function toResult(outcome: ShardOutcome): LedgerResult {
  if (outcome.ok) return { ok: true, data: outcome.data };
  if (outcome.error === 'rejected') {
    // Der Grund bleibt am Ergebnis (rejectReasonOf), steht aber nicht im Typ: Systeme sollen ihn
    // nie an Clients weitergeben.
    const rejected: LedgerResult & { reason: RejectReason } = {
      ok: false,
      error: 'rejected',
      reason: outcome.reason,
    };
    return rejected;
  }
  if (outcome.error === 'conflict' || outcome.error === 'round_aborted') {
    return { ok: false, error: outcome.error };
  }
  const invalid: LedgerResult & { reason: RejectReason } = {
    ok: false,
    error: 'rejected',
    reason: 'invalid',
  };
  return invalid;
}

function isSyncClient(client: LedgerClient | SyncLedgerClient): client is SyncLedgerClient {
  return typeof (client as Partial<SyncLedgerClient>).execSync === 'function';
}

function describeError(error: unknown): string {
  const text = error instanceof Error ? error.message : String(error);
  return text.slice(0, 120);
}

/**
 * Die echte Warteschlange über einem LedgerClient (PgLedger in Produktion, MemoryLedger in
 * Entwicklung und Tests). Antwortet der Client synchron (execSync), bucht pump() sofort.
 */
export class ClientLedgerQueue implements ShardLedgerQueue {
  readonly roundId: string;
  private readonly client: LedgerClient | SyncLedgerClient;
  private readonly sync: boolean;
  private readonly limits: LedgerLimits;
  private readonly now: () => number;
  private hooks: LedgerQueueHooks | null = null;

  private nextSeq = 1;
  /** Offene Buchungen in der Reihenfolge von opSeq (fertige werden in pump() entfernt). */
  private open: Entry[] = [];
  private openCount = 0;
  private running = 0;
  private pumps = 0;
  private inbox: LedgerOutcome[] = [];
  /** Konto je Discord-ID aus gebuchten enter (Sperrschlüssel, keysOf). */
  private readonly accountOfUid = new Map<string, number>();

  constructor(options: ClientLedgerQueueOptions) {
    this.client = options.client;
    this.sync = isSyncClient(options.client);
    this.roundId = options.roundId;
    this.limits = { ...DEFAULT_LIMITS.ledger, ...options.limits };
    this.now = options.now ?? (() => performance.now());
  }

  /** Der Shard gibt Zähler, Telemetrie und Tick mit. Ohne Aufruf zählt niemand mit. */
  attach(hooks: LedgerQueueHooks): void {
    this.hooks = hooks;
  }

  submit(owner: string, op: ShardOp, tag: number): number {
    const opSeq = this.nextSeq++;
    this.open.push({
      opSeq,
      owner,
      tag,
      op,
      idem: `${this.roundId}:${opSeq}`,
      keys: keysOf(op, this.accountOfUid),
      submitAge: this.age(),
      submittedAt: this.now(),
      alarmed: false,
      state: 'queued',
      attempt: 0,
      startedAt: 0,
      retryAt: 0,
    });
    this.openCount++;
    return opSeq;
  }

  busy(player: Player): boolean {
    // Strukturell gelesen: Die Komponente round ergänzt systems/round per Modul-Erweiterung, und
    // nicht jedes Programm (z. B. tools/pvs-bake) bindet diese Datei ein.
    const comp = player.comp as { round?: { accountId?: number } };
    const accountId = comp.round?.accountId ?? this.accountOfUid.get(player.uid) ?? 0;
    const account = accountId > 0 ? `acct:${accountId}` : null;
    const uid = `uid:${player.uid}`;
    for (const entry of this.open) {
      if (entry.state === 'done') continue;
      for (const key of entry.keys) {
        if (key === uid || key === account) return true;
      }
    }
    return false;
  }

  healthy(): boolean {
    if (this.openCount > this.limits.maxOpen) return false;
    for (const entry of this.open) {
      if (entry.state === 'done') continue;
      // Das älteste offene steht vorn: opSeq steigt mit der Zeit.
      return this.age() - entry.submitAge <= this.limits.staleTicks;
    }
    return true;
  }

  pump(): void {
    this.pumps++;
    const now = this.now();
    // Zeitüberschreitung: Die Antwort kann noch kommen und wird dann angenommen. Bis dahin gilt
    // der Ausgang als offen, und dieselbe Buchung läuft mit demselben Schlüssel erneut.
    for (const entry of this.open) {
      if (entry.state === 'running' && now - entry.startedAt >= this.limits.timeoutMs) {
        this.fail(entry, 'timeout', now);
      }
      if (
        entry.state !== 'done' &&
        !entry.alarmed &&
        now - entry.submittedAt >= this.limits.alarmMs
      ) {
        this.alarmSlow(entry, now);
      }
    }
    // Mehrere Durchgänge nur mit synchronem Client (MemoryLedger): Was im ersten Durchgang schon
    // gebucht ist, gibt seine Schlüssel für den nächsten frei, z. B. leave vor dem Wiedereinstieg
    // desselben Kontos im selben Aufruf. Jeder Schlüssel startet höchstens eine Buchung pro
    // Durchgang: Erst kommt jeder einmal dran, nur der Rest des Kontingents geht an eine Flut.
    let fresh = 0;
    for (;;) {
      const before = this.openCount;
      fresh = this.startFree(now, fresh);
      if (!this.sync || this.openCount === before || fresh >= this.limits.maxNewPerPump) break;
    }
    if (this.open.some((entry) => entry.state === 'done')) {
      this.open = this.open.filter((entry) => entry.state !== 'done');
    }
  }

  /** Ein Durchgang über die offenen Buchungen; gibt die Zahl neu gestarteter zurück. */
  private startFree(now: number, started: number): number {
    let fresh = started;
    const blocked = new Set<string>();
    for (const entry of this.open) {
      if (entry.state === 'done') continue;
      // Jede offene Buchung sperrt ihre Schlüssel für alle späteren, auch wenn sie selbst noch
      // wartet: So bleibt die Reihenfolge pro Konto erhalten.
      let free = true;
      for (const key of entry.keys) {
        if (blocked.has(key)) free = false;
        blocked.add(key);
      }
      if (!free || (!this.sync && this.running >= this.limits.connections)) continue;
      if (entry.state === 'queued' && fresh < this.limits.maxNewPerPump) {
        fresh++;
        this.start(entry, now);
      } else if (entry.state === 'waiting' && now >= entry.retryAt) {
        this.start(entry, now);
      }
    }
    return fresh;
  }

  drain(): LedgerOutcome[] {
    const outcomes = this.inbox;
    this.inbox = [];
    return outcomes.sort((a, b) => a.opSeq - b.opSeq);
  }

  pending(): number {
    return this.openCount + this.inbox.length;
  }

  /** Eingereihte oder laufende Buchungen ohne Antwort (ohne den Eingangspuffer). */
  inFlight(): number {
    return this.openCount;
  }

  /**
   * Alter einer Buchung in Ticks. Mit Shard zählt der Tick der Welt: pump() läuft zusätzlich bei
   * jedem Hello, und viele Anmeldungen dürfen Buchungen nicht künstlich altern lassen.
   */
  private age(): number {
    return this.hooks ? this.hooks.tick() : this.pumps;
  }

  /**
   * Alarm für den Betrieb (Entwurf 4.1: ab alarmMs), einmal pro Buchung. Als Zeile
   * ledger_conflict mit detail "slow", ohne den Zähler der Konflikte: Das Ergebnis ist offen,
   * nicht widersprüchlich.
   */
  private alarmSlow(entry: Entry, now: number): void {
    entry.alarmed = true;
    const hooks = this.hooks;
    if (!hooks) return;
    hooks.stats.max('ledger_pending_max_ms', Math.round(now - entry.submittedAt));
    hooks.telemetry.emit({
      type: 'ledger_conflict',
      tick: hooks.tick(),
      opSeq: entry.opSeq,
      op: entry.op.kind,
      detail: 'slow',
    });
  }

  private start(entry: Entry, now: number): void {
    entry.state = 'running';
    entry.attempt++;
    entry.startedAt = now;
    this.running++;
    const attempt = entry.attempt;
    if (this.sync) {
      let outcome: ShardOutcome;
      try {
        outcome = (this.client as SyncLedgerClient).execSync(entry.idem, entry.op);
      } catch (error) {
        this.fail(entry, describeError(error), this.now());
        return;
      }
      this.settle(entry, outcome);
      return;
    }
    let promise: Promise<ShardOutcome>;
    try {
      promise = (this.client as LedgerClient).exec(entry.idem, entry.op);
    } catch (error) {
      this.fail(entry, describeError(error), now);
      return;
    }
    promise.then(
      (outcome) => this.settle(entry, outcome),
      (error: unknown) => {
        // Nur der laufende Versuch zählt als gescheitert. Ein älterer, längst abgelaufener
        // Versuch ändert nichts mehr.
        if (entry.state === 'running' && entry.attempt === attempt) {
          this.fail(entry, describeError(error), this.now());
        }
      },
    );
  }

  /** Endgültige Antwort, auch von einem älteren Versuch: Derselbe Schlüssel bucht nur einmal. */
  private settle(entry: Entry, outcome: ShardOutcome): void {
    if (entry.state === 'done') return;
    if (entry.state === 'running') this.running--;
    entry.state = 'done';
    this.openCount--;
    const result = toResult(outcome);
    if (result.ok && result.data.kind === 'enter' && entry.op.kind === 'enter') {
      this.accountOfUid.set(entry.op.uid, result.data.accountId);
    }
    this.inbox.push({
      opSeq: entry.opSeq,
      owner: entry.owner,
      tag: entry.tag,
      op: entry.op,
      result,
    });
    const hooks = this.hooks;
    if (!hooks) return;
    const tick = hooks.tick();
    hooks.stats.max('ledger_pending_max_ms', Math.round(this.now() - entry.submittedAt));
    const econ = econOf(entry.op, result.ok ? result.data : null);
    hooks.telemetry.emit({
      type: 'econ',
      tick,
      opSeq: entry.opSeq,
      op: entry.op.kind,
      ...econ,
      ok: result.ok,
    });
    const reason = rejectReasonOf(result);
    // Konflikt und Schlüssel mit anderem Inhalt sind Alarme für den Betrieb, nie für den Client.
    if (
      (!result.ok && result.error === 'conflict') ||
      reason === 'key_reuse' ||
      reason === 'constraint'
    ) {
      hooks.stats.add('ledger_conflict_total');
      hooks.telemetry.emit({
        type: 'ledger_conflict',
        tick,
        opSeq: entry.opSeq,
        op: entry.op.kind,
        detail: reason ?? 'conflict',
      });
    }
  }

  private fail(entry: Entry, error: string, now: number): void {
    if (entry.state === 'running') this.running--;
    entry.state = 'waiting';
    const backoff = Math.min(
      this.limits.retryMaxMs,
      this.limits.retryBaseMs * 2 ** Math.min(16, entry.attempt - 1),
    );
    entry.retryAt = now + backoff;
    const hooks = this.hooks;
    if (!hooks) return;
    hooks.stats.add('ledger_retry_total');
    hooks.stats.max('ledger_pending_max_ms', Math.round(now - entry.submittedAt));
    hooks.telemetry.emit({
      type: 'ledger_retry',
      tick: hooks.tick(),
      opSeq: entry.opSeq,
      op: entry.op.kind,
      attempt: entry.attempt,
      error,
    });
  }
}

/** Erfundenes, aber in sich stimmiges Ergebnis für eine Buchung (nur ImmediateLedgerQueue). */
function fakeResult(op: ShardOp, opSeq: number): ShardResult {
  switch (op.kind) {
    case 'enter':
      return { kind: 'enter', accountId: opSeq, prybar: false, charges: 0, vehicles: [] };
    case 'openCrime':
      return { kind: 'openCrime', crimeEventId: opSeq, factorPct: 100, charges: 0 };
    case 'mintLoot':
      return { kind: 'mintLoot', itemId: fakeItemId(opSeq), value: op.baseValue };
    case 'extract':
      return { kind: 'extract', items: op.itemIds.length, value: 0, rep: 0 };
    case 'seize':
      return {
        kind: 'seize',
        items: op.itemIds.length,
        value: 0,
        cash: 0,
        rep: 0,
        rank: 0,
        flags: 0,
      };
    case 'voidItems':
      return { kind: 'voidItems', items: op.itemIds.length, value: 0 };
    case 'leave':
      return { kind: 'leave', cash: 0 };
    case 'closeRound':
      return {
        kind: 'closeRound',
        voided: 0,
        salaries: op.salaries.map((salary) => ({ accountId: salary.accountId, cash: 0 })),
      };
  }
}

/** UUID-förmige Item-ID aus der laufenden Nummer. */
function fakeItemId(opSeq: number): string {
  const hex = opSeq.toString(16).padStart(12, '0').slice(-12);
  return `00000000-0000-4000-8000-${hex}`;
}

/**
 * Bucht nichts, sondern beantwortet jede Buchung beim nächsten pump() mit "ok" und einem
 * erfundenen, gültigen Ergebnis. Nur für Tests, die den Ablauf (submit, pump, Schritt 0)
 * unabhängig von den Regeln des Ledgers prüfen, und als Rückfall einer World ohne Shard. Der
 * Shard selbst bucht ohne Angabe in einem MemoryLedger (createMemoryLedgerQueue).
 */
export class ImmediateLedgerQueue implements ShardLedgerQueue {
  private nextSeq = 1;
  private queued: { opSeq: number; owner: string; tag: number; op: ShardOp }[] = [];
  private inbox: LedgerOutcome[] = [];

  submit(owner: string, op: ShardOp, tag: number): number {
    const opSeq = this.nextSeq++;
    this.queued.push({ opSeq, owner, tag, op });
    return opSeq;
  }

  busy(_player: Player): boolean {
    return false;
  }

  healthy(): boolean {
    return true;
  }

  pump(): void {
    for (const entry of this.queued) {
      this.inbox.push({ ...entry, result: { ok: true, data: fakeResult(entry.op, entry.opSeq) } });
    }
    this.queued = [];
  }

  drain(): LedgerOutcome[] {
    const outcomes = this.inbox;
    this.inbox = [];
    return outcomes.sort((a, b) => a.opSeq - b.opSeq);
  }

  pending(): number {
    return this.queued.length + this.inbox.length;
  }
}
