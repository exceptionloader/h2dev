import { isSide, type Side } from '@heatrush/content';
import type { PerfReport } from './perf';

/*
 * Konto, Schließfach, Hehler und Laden über die API (docs/design/M4.md 5.1, 5.2). Der Client
 * nennt nie einen Preis, einen Betrag oder ein Konto: Er schickt nur Wünsche (Item-IDs, eine
 * Ware, eine Menge), und jede Abfrage hängt auf dem Server am Konto der Sitzung.
 *
 * Alles hier kommt ohne Browser aus (getestet in test/account.test.ts). Den Transport liefert
 * net.ts, die Anmeldung auth.ts.
 */

/** Antwort des Servers, so weit sie hier gebraucht wird (fetch-Response erfüllt das). */
export interface HttpResponseLike {
  readonly status: number;
  readonly headers: { get(name: string): string | null };
  json(): Promise<unknown>;
}

/**
 * Schickt eine Anfrage. Wirft, wenn sie nicht ankam oder die Antwort verloren ging (Netzfehler,
 * Zeitüberschreitung): Dann ist offen, ob der Server gebucht hat.
 */
export type HttpSend = (
  method: 'GET' | 'POST',
  path: string,
  headers: Readonly<Record<string, string>>,
  body: string | undefined,
) => Promise<HttpResponseLike>;

/** Fehler einer Anfrage, wie der Client sie unterscheidet. */
export type ApiFailure =
  | 'network'
  | 'unauthorized'
  | 'rate_limited'
  | 'bad_request'
  | 'in_city'
  | 'price_changed'
  | 'conflict'
  | 'key_reuse'
  | 'insufficient'
  | 'limit'
  | 'round_closed'
  | 'side_locked'
  | 'unknown';

const KNOWN_FAILURES: ReadonlySet<string> = new Set<ApiFailure>([
  'unauthorized',
  'rate_limited',
  'bad_request',
  'in_city',
  'price_changed',
  'conflict',
  'key_reuse',
  'insufficient',
  'limit',
  'round_closed',
  'side_locked',
]);

export type ApiResult<T> =
  | { readonly ok: true; readonly value: T }
  | { readonly ok: false; readonly error: ApiFailure; readonly retryInS?: number };

export interface RoundView {
  readonly phase: 'running' | 'final';
  readonly joinable: boolean;
  readonly endsInS: number;
  readonly side: Side | null;
}

export interface MeView {
  readonly name: string;
  readonly cash: number;
  readonly rep: number;
  readonly rankPoints: number;
  /** Die Figur ist in einer laufenden Runde: Verkaufen und Kaufen gehen gerade nicht. */
  readonly inCity: boolean;
  readonly round: RoundView | null;
  /** Entschädigungen nach einem Absturz (Kapitel 8.6). */
  readonly compensations: readonly number[];
}

export interface LockerItem {
  /** Item-ID (UUID). Nur zum Verkaufen, sie sagt sonst nichts. */
  readonly id: string;
  /** Art aus ITEMS (packages/content). */
  readonly type: number;
  /** Preis beim Hehler in dieser Periode, vom Server gerechnet. */
  readonly price: number;
}

export interface InventoryLine {
  readonly sku: string;
  readonly qty: number;
}

export interface LockerView {
  readonly period: number;
  readonly expiresInS: number;
  readonly items: readonly LockerItem[];
  readonly inventory: readonly InventoryLine[];
}

export interface ShopOffer {
  readonly sku: string;
  readonly price: number;
  readonly maxQty: number;
}

export interface SellResult {
  readonly sold: number;
  readonly cash: number;
  readonly balance: number;
}

export interface BuyResult {
  readonly balance: number;
  readonly inventory: readonly InventoryLine[];
}

/** Höchstens so viele Items verkauft eine Anfrage (Schema der API). */
export const MAX_SELL_ITEMS = 50;
/** Mehr als so viele Items zeigt der Client nicht (die API liefert höchstens 500). */
export const MAX_LOCKER_ITEMS = 500;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const MAX_COUNT = 1_000_000_000_000;

// ---------------------------------------------------------------------------
// Prüfen der Antworten: Sie kommen von außen. Was nicht passt, ist "unknown", nie ein Absturz.
// ---------------------------------------------------------------------------

type Json = Record<string, unknown>;

function object(value: unknown): Json | null {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Json)
    : null;
}

function count(value: unknown): number | null {
  return typeof value === 'number' &&
    Number.isSafeInteger(value) &&
    value >= 0 &&
    value <= MAX_COUNT
    ? value
    : null;
}

export function parseMe(body: unknown): MeView | null {
  const o = object(body);
  if (!o) return null;
  const cash = count(o.cash);
  const rep = count(o.rep);
  const rank = count(o.rank_points);
  if (typeof o.name !== 'string' || cash === null || rep === null || rank === null) return null;
  if (typeof o.in_city !== 'boolean') return null;
  let round: RoundView | null = null;
  if (o.round !== null) {
    const r = object(o.round);
    const endsInS = count(r?.ends_in_s);
    if (!r || (r.phase !== 'running' && r.phase !== 'final') || endsInS === null) return null;
    if (typeof r.joinable !== 'boolean') return null;
    round = {
      phase: r.phase,
      joinable: r.joinable,
      endsInS,
      side: isSide(r.side) ? r.side : null,
    };
  }
  const compensations: number[] = [];
  if (Array.isArray(o.notices)) {
    for (const notice of o.notices.slice(0, 20)) {
      const n = object(notice);
      const amount = count(n?.cash);
      if (n?.kind === 'compensation' && amount !== null) compensations.push(amount);
    }
  }
  return {
    name: o.name,
    cash,
    rep,
    rankPoints: rank,
    inCity: o.in_city,
    round,
    compensations,
  };
}

function parseInventory(value: unknown): InventoryLine[] | null {
  if (!Array.isArray(value)) return null;
  const lines: InventoryLine[] = [];
  for (const entry of value.slice(0, 50)) {
    const line = object(entry);
    const qty = count(line?.qty);
    if (!line || typeof line.sku !== 'string' || qty === null) return null;
    lines.push({ sku: line.sku, qty });
  }
  return lines;
}

export function parseLocker(body: unknown): LockerView | null {
  const o = object(body);
  const period = count(o?.period);
  const expiresInS = count(o?.expires_in_s);
  if (!o || period === null || expiresInS === null || !Array.isArray(o.items)) return null;
  const items: LockerItem[] = [];
  for (const entry of o.items.slice(0, MAX_LOCKER_ITEMS)) {
    const item = object(entry);
    const type = count(item?.type);
    const price = count(item?.price);
    if (!item || typeof item.id !== 'string' || !UUID.test(item.id)) return null;
    if (type === null || price === null) return null;
    items.push({ id: item.id, type, price });
  }
  const inventory = parseInventory(o.inventory);
  if (!inventory) return null;
  return { period, expiresInS, items, inventory };
}

export function parseShop(body: unknown): ShopOffer[] | null {
  const o = object(body);
  if (!o || !Array.isArray(o.offers)) return null;
  const offers: ShopOffer[] = [];
  for (const entry of o.offers.slice(0, 20)) {
    const offer = object(entry);
    const price = count(offer?.price);
    const maxQty = count(offer?.max_qty);
    if (!offer || typeof offer.sku !== 'string' || price === null || maxQty === null) return null;
    offers.push({ sku: offer.sku, price, maxQty });
  }
  return offers;
}

function parseSell(body: unknown): SellResult | null {
  const o = object(body);
  const sold = count(o?.sold);
  const cash = count(o?.cash);
  const balance = count(o?.balance);
  return sold === null || cash === null || balance === null ? null : { sold, cash, balance };
}

function parseBuy(body: unknown): BuyResult | null {
  const o = object(body);
  const balance = count(o?.balance);
  const inventory = parseInventory(o?.inventory);
  return balance === null || inventory === null ? null : { balance, inventory };
}

function parseTicket(body: unknown): string | null {
  const ticket = object(body)?.ticket;
  return typeof ticket === 'string' && ticket.length > 0 && ticket.length <= 4096 ? ticket : null;
}

/** Menge einer Ware im Inventar (0, wenn nicht vorhanden). */
export function inventoryQty(inventory: readonly InventoryLine[], sku: string): number {
  let total = 0;
  for (const line of inventory) if (line.sku === sku) total += line.qty;
  return total;
}

// ---------------------------------------------------------------------------
// Schreibanfragen mit Idempotenz-Schlüssel
// ---------------------------------------------------------------------------

/**
 * Eine Schreibanfrage mit festem Inhalt und festem Schlüssel. Kommt keine Antwort, ist offen,
 * ob der Server gebucht hat: Dann geht genau dieselbe Anfrage mit demselben Schlüssel noch
 * einmal raus (der Server liefert das gespeicherte Ergebnis). Jeder neue Wunsch des Spielers
 * bekommt einen neuen Schlüssel, ein alter Schlüssel mit neuem Inhalt wäre key_reuse.
 */
export class PendingWrites {
  private readonly open = new Map<string, string>();

  constructor(private readonly newIdem: () => string) {}

  /**
   * Schlüssel für diesen Inhalt: der offene, wenn es zu genau diesem Inhalt eine Anfrage ohne
   * Antwort gibt, sonst ein neuer.
   */
  idemFor(signature: string): string {
    const existing = this.open.get(signature);
    if (existing !== undefined) return existing;
    const idem = this.newIdem().toLowerCase();
    // Höchstens ein offener Wunsch pro Art: Ein neuer ersetzt den alten nicht stillschweigend,
    // er bekommt nur einen eigenen Schlüssel.
    if (this.open.size >= 16) this.open.clear();
    this.open.set(signature, idem);
    return idem;
  }

  /** Die Anfrage hat eine endgültige Antwort (Erfolg oder Ablehnung): Schlüssel verbraucht. */
  settle(signature: string): void {
    this.open.delete(signature);
  }

  /** Anzahl der Anfragen, die noch auf eine Antwort warten (für Tests). */
  get size(): number {
    return this.open.size;
  }
}

function sellSignature(period: number, itemIds: readonly string[]): string {
  return `sell:${period}:${[...itemIds].sort().join(',')}`;
}

function buySignature(sku: string, qty: number): string {
  return `buy:${sku}:${qty}`;
}

// ---------------------------------------------------------------------------
// Zugang zur API
// ---------------------------------------------------------------------------

/** Neue Anmeldung: liefert eine frische Sitzung (auth.ts). Wirft, wenn sie scheitert. */
export type SignIn = () => Promise<string>;

/**
 * Zugang zur API mit Sitzung. Läuft die Sitzung ab oder hat eine neue Anmeldung sie beendet
 * (Kapitel 4), meldet sich der Client einmal neu an und wiederholt die Anfrage. Eine Schleife
 * gibt es nicht: Scheitert auch die zweite, sieht der Spieler den Fehler.
 */
export class AccountApi {
  private session: string | null = null;
  readonly writes: PendingWrites;

  constructor(
    private readonly send: HttpSend,
    private readonly signIn: SignIn,
    newIdem: () => string,
  ) {
    this.writes = new PendingWrites(newIdem);
  }

  /** Sitzung aus der Anmeldung übernehmen. */
  setSession(token: string): void {
    this.session = token;
  }

  get signedIn(): boolean {
    return this.session !== null;
  }

  me(): Promise<ApiResult<MeView>> {
    return this.read('/api/me', parseMe);
  }

  locker(): Promise<ApiResult<LockerView>> {
    return this.read('/api/locker', parseLocker);
  }

  shop(): Promise<ApiResult<ShopOffer[]>> {
    return this.read('/api/shop', parseShop);
  }

  /** Frisches Ticket für den Einstieg in die Runde. Maßgeblich bleibt enter im Shard. */
  async join(side: Side): Promise<ApiResult<string>> {
    return this.call('POST', '/api/join', { side }, parseTicket);
  }

  /** Verkauf an den Hehler. Der Preis kommt allein vom Server (period passt oder price_changed). */
  async sell(period: number, itemIds: readonly string[]): Promise<ApiResult<SellResult>> {
    const ids = [...new Set(itemIds)];
    if (ids.length === 0 || ids.length > MAX_SELL_ITEMS || !ids.every((id) => UUID.test(id))) {
      return { ok: false, error: 'bad_request' };
    }
    const signature = sellSignature(period, ids);
    const idem = this.writes.idemFor(signature);
    const result = await this.call(
      'POST',
      '/api/fence/sell',
      { idem, period, item_ids: ids },
      parseSell,
    );
    if (result.ok || result.error !== 'network') this.writes.settle(signature);
    return result;
  }

  async buy(sku: string, qty: number): Promise<ApiResult<BuyResult>> {
    if (!Number.isInteger(qty) || qty < 1 || qty > 10) return { ok: false, error: 'bad_request' };
    const signature = buySignature(sku, qty);
    const idem = this.writes.idemFor(signature);
    const result = await this.call('POST', '/api/shop/buy', { idem, sku, qty }, parseBuy);
    if (result.ok || result.error !== 'network') this.writes.settle(signature);
    return result;
  }

  /**
   * Messbericht (docs/design/M5.md 5): Antwort 204 ohne Inhalt. Ohne Schalter PERF_REPORT kennt
   * die API die Route nicht (404, hier 'unknown'). Nur Zahlen, nichts über das Gerät.
   */
  perfReport(report: PerfReport): Promise<ApiResult<true>> {
    return this.call('POST', '/api/perf-report', report, () => true);
  }

  private read<T>(path: string, parse: (body: unknown) => T | null): Promise<ApiResult<T>> {
    return this.call('GET', path, undefined, parse);
  }

  private async call<T>(
    method: 'GET' | 'POST',
    path: string,
    body: unknown,
    parse: (body: unknown) => T | null,
  ): Promise<ApiResult<T>> {
    for (let attempt = 0; attempt < 2; attempt++) {
      if (this.session === null) {
        try {
          this.session = await this.signIn();
        } catch {
          return { ok: false, error: 'unauthorized' };
        }
      }
      let response: HttpResponseLike;
      try {
        const headers: Record<string, string> = { Authorization: `Bearer ${this.session}` };
        if (body !== undefined) headers['Content-Type'] = 'application/json';
        response = await this.send(
          method,
          path,
          headers,
          body === undefined ? undefined : JSON.stringify(body),
        );
      } catch {
        return { ok: false, error: 'network' };
      }
      let payload: unknown = null;
      try {
        payload = await response.json();
      } catch {
        payload = null;
      }
      const status = response.status;
      if (status >= 200 && status < 300) {
        const value = parse(payload);
        return value === null ? { ok: false, error: 'unknown' } : { ok: true, value };
      }
      if (status === 401) {
        // Sitzung abgelaufen oder durch eine neue Anmeldung ersetzt: einmal neu anmelden. Der
        // Server hat die Anfrage vor jeder Buchung abgelehnt, derselbe Schlüssel bleibt gültig.
        this.session = null;
        if (attempt === 0) continue;
        return { ok: false, error: 'unauthorized' };
      }
      // Ohne Ergebnis (Serverfehler): offen, ob gebucht wurde. Wie ein Netzfehler behandeln.
      if (status >= 500) return { ok: false, error: 'network' };
      const code = object(payload)?.error;
      const error: ApiFailure =
        typeof code === 'string' && KNOWN_FAILURES.has(code) ? (code as ApiFailure) : 'unknown';
      if (status === 400) return { ok: false, error: 'bad_request' };
      const header = response.headers.get('retry-after');
      const retry =
        count(object(payload)?.retry_in_s) ?? (header === null ? null : count(Number(header)));
      return retry === null ? { ok: false, error } : { ok: false, error, retryInS: retry };
    }
    return { ok: false, error: 'unauthorized' };
  }
}
