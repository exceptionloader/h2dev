/**
 * Routen mit Sitzung (docs/design/M4.md 5.1, 5.2): Beitritt, Konto, Schließfach, Hehler, Laden.
 *
 * Der Client nennt nie einen Preis, einen Betrag, ein Konto oder eine Seite, die nicht ihm gehört:
 * Jede Abfrage hängt am Konto aus der signierten Sitzung, Preise und Werte rechnet nur der Server.
 * Es gibt keine Route, die Cash oder Items an ein anderes Konto gibt (8.6).
 */
import {
  issueTicket,
  verifySessionToken,
  TICKET_SIDES,
  type SessionClaims,
  type TicketSide,
} from '@heatrush/session';
import {
  ECONOMY,
  SHOP_OFFERS,
  type AccountView,
  type ApiError,
  type LedgerApi,
} from '@heatrush/ledger';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { API_LIMITS, WindowLimiter } from './limits';
import { registerPerfReport, type ApiTelemetrySink } from './perf';
import { describeRound, type RoundDirectory } from './rounds';

/** Was die API vom Ledger braucht. PgLedger und MemoryLedger erfüllen es beide. */
export interface ApiLedger extends LedgerApi {
  /** Legt das Konto an und erhöht `session_epoch`: Alte Sitzungen enden (Kapitel 4). */
  login(uid: string): Promise<{ accountId: number; epoch: number }>;
  sessionEpoch(accountId: number): Promise<number | undefined>;
  account(accountId: number): Promise<AccountView | undefined>;
}

export interface EconomyOptions {
  secret: string;
  ledger: ApiLedger;
  rounds: RoundDirectory;
  now: () => number;
  /**
   * Ziel der Messberichte (`POST /api/perf-report`, M5 5.1). Nur gesetzt, wenn PERF_REPORT=on:
   * Ohne Angabe gibt es die Route nicht.
   */
  perfTelemetry?: ApiTelemetrySink;
}

/** Lesen, Schreiben oder Messbericht: Jede Art hat ihren eigenen Zähler pro Konto. */
type Access = 'read' | 'write' | 'perf';

/** Kleinbuchstaben wie randomUUID: Der Ledger kennt nur diese Form. */
const UUID_PATTERN = '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$';

/** GET-Routen nehmen keine Parameter. Auch ein unbekannter Query-Parameter ist ein Fehler. */
const NO_QUERY = { type: 'object', additionalProperties: false, properties: {} } as const;

const JOIN_BODY = {
  type: 'object',
  additionalProperties: false,
  required: ['side'],
  properties: { side: { type: 'string', enum: [...TICKET_SIDES] } },
} as const;

const SELL_BODY = {
  type: 'object',
  additionalProperties: false,
  required: ['idem', 'period', 'item_ids'],
  properties: {
    idem: { type: 'string', pattern: UUID_PATTERN },
    period: { type: 'integer', minimum: 0, maximum: 0x7fffffff },
    item_ids: {
      type: 'array',
      minItems: 1,
      maxItems: ECONOMY.sellMaxItems,
      uniqueItems: true,
      items: { type: 'string', pattern: UUID_PATTERN },
    },
  },
} as const;

const SHOP_SKUS = Object.keys(SHOP_OFFERS);

const BUY_BODY = {
  type: 'object',
  additionalProperties: false,
  required: ['idem', 'sku', 'qty'],
  properties: {
    idem: { type: 'string', pattern: UUID_PATTERN },
    sku: { type: 'string', enum: SHOP_SKUS },
    qty: { type: 'integer', minimum: 1, maximum: 10 },
  },
} as const;

/**
 * Diese Routen zählen pro Konto (API_LIMITS), nicht über das Limit pro Adresse aus app.ts: Hinter
 * Discords Proxy teilen sich alle Spieler wenige Adressen.
 */
const PER_ACCOUNT = { rateLimit: false } as const;

/** Fehler des Ledgers als Antwort. Gründe aus 5.2 gehen als 409 mit Namen an den Client. */
function sendApiError(reply: FastifyReply, error: ApiError): FastifyReply {
  if (error === 'invalid') return reply.code(400).send({ error: 'bad_request' });
  if (error === 'unknown_account') return reply.code(401).send({ error: 'unauthorized' });
  return reply.code(409).send({ error });
}

function tooMany(reply: FastifyReply, retryInS: number): FastifyReply {
  return reply.code(429).header('retry-after', String(retryInS)).send({ error: 'rate_limited' });
}

/** Token aus `Authorization: Bearer <token>`. Die Schreibweise des Schemas ist egal (RFC 9110). */
function bearerToken(request: FastifyRequest): string | null {
  const header = request.headers.authorization;
  if (typeof header !== 'string') return null;
  const match = /^Bearer +([A-Za-z0-9_.-]+)$/i.exec(header);
  return match?.[1] ?? null;
}

export function registerEconomyRoutes(routes: FastifyInstance, options: EconomyOptions): void {
  const { secret, ledger, rounds, now } = options;
  const reads = new WindowLimiter(API_LIMITS.readPerMinute, API_LIMITS.windowMs);
  const writes = new WindowLimiter(API_LIMITS.writePerMinute, API_LIMITS.windowMs);
  const failed = new WindowLimiter(API_LIMITS.failedAuthPerMinute, API_LIMITS.windowMs);
  const perfs = new WindowLimiter(API_LIMITS.perfReportsPerHour, API_LIMITS.perfWindowMs);
  const limiters: Record<Access, WindowLimiter> = { read: reads, write: writes, perf: perfs };

  /**
   * Prüft die Sitzung in dieser Reihenfolge: Signatur und Ablauf (ohne Datenbank), Limit des
   * Kontos, dann `epoch` gegen die Datenbank. Gefälschte Tokens und Fluten erreichen die Datenbank
   * so nie. Antwortet selbst und liefert null, wenn die Anfrage nicht weiterläuft.
   */
  async function authenticate(
    request: FastifyRequest,
    reply: FastifyReply,
    access: Access,
  ): Promise<SessionClaims | null> {
    const t = now();
    const token = bearerToken(request);
    const verified = token === null ? null : verifySessionToken(token, secret, t);
    if (verified === null || !verified.ok) {
      const limit = failed.take(request.ip, t);
      if (!limit.ok) {
        tooMany(reply, limit.retryInS);
        return null;
      }
      const expired = verified !== null && !verified.ok && verified.error === 'expired';
      reply.code(401).send({ error: expired ? 'session_expired' : 'unauthorized' });
      return null;
    }
    const claims = verified.claims;
    const limit = limiters[access].take(String(claims.account), t);
    if (!limit.ok) {
      tooMany(reply, limit.retryInS);
      return null;
    }
    const epoch = await ledger.sessionEpoch(claims.account);
    if (epoch === undefined) {
      reply.code(401).send({ error: 'unauthorized' });
      return null;
    }
    if (epoch !== claims.epoch) {
      // Eine neuere Anmeldung desselben Kontos hat diese Sitzung beendet (Kapitel 4).
      reply.code(401).send({ error: 'session_replaced' });
      return null;
    }
    return claims;
  }

  routes.post<{ Body: { side: TicketSide } }>(
    '/api/join',
    { schema: { body: JOIN_BODY }, config: PER_ACCOUNT },
    async (request, reply) => {
      const session = await authenticate(request, reply, 'write');
      if (session === null) return reply;
      const side = request.body.side;
      const round = await rounds.current(session.account);
      if (round !== null) {
        // Nur Komfort: Maßgeblich sind round.canJoin und die Buchung enter im Shard (5.1).
        const status = describeRound(round, now());
        if (!status.joinable) {
          return reply
            .code(409)
            .send({ error: 'round_closed', retry_in_s: Math.max(1, status.endsInS) });
        }
        if (status.side !== null && status.side !== side) {
          return reply.code(409).send({ error: 'side_locked' });
        }
      }
      const ticket = issueTicket({
        uid: session.uid,
        name: session.name,
        secret,
        now: now(),
        side,
        // Instanz und Party wurden bei der Anmeldung geprüft bzw. vergeben und stehen signiert in
        // der Sitzung. Der Client kann sie hier nicht neu wählen.
        ...(session.iid === undefined ? {} : { instanceId: session.iid }),
        ...(session.party === undefined ? {} : { party: session.party }),
      });
      return { ticket };
    },
  );

  routes.get(
    '/api/me',
    { schema: { querystring: NO_QUERY }, config: PER_ACCOUNT },
    async (request, reply) => {
      const session = await authenticate(request, reply, 'read');
      if (session === null) return reply;
      const account = await ledger.account(session.account);
      if (account === undefined) return reply.code(401).send({ error: 'unauthorized' });
      const round = await rounds.current(session.account);
      const status = round === null ? null : describeRound(round, now());
      return {
        name: session.name,
        cash: account.cash,
        rep: account.rep,
        rank_points: account.rank,
        in_city: account.inCity,
        round:
          status === null
            ? null
            : {
                phase: status.phase,
                joinable: status.joinable,
                ends_in_s: status.endsInS,
                side: status.side,
              },
        // Nur Art und Betrag: Runden-IDs und Zeitpunkte braucht der Client nicht.
        notices: account.notices.map((notice) => ({ kind: notice.kind, cash: notice.cash })),
      };
    },
  );

  routes.get(
    '/api/locker',
    { schema: { querystring: NO_QUERY }, config: PER_ACCOUNT },
    async (request, reply) => {
      const session = await authenticate(request, reply, 'read');
      if (session === null) return reply;
      const view = await ledger.locker(session.account);
      return {
        period: view.period,
        expires_in_s: view.expiresInS,
        items: view.items.map((item) => ({
          id: item.id,
          type: item.type,
          base_value: item.baseValue,
          price: item.price,
        })),
        inventory: view.inventory.map((line) => ({ sku: line.sku, qty: line.qty })),
      };
    },
  );

  routes.post<{ Body: { idem: string; period: number; item_ids: string[] } }>(
    '/api/fence/sell',
    { schema: { body: SELL_BODY }, config: PER_ACCOUNT },
    async (request, reply) => {
      const session = await authenticate(request, reply, 'write');
      if (session === null) return reply;
      const { idem, period, item_ids: itemIds } = request.body;
      const outcome = await ledger.sell(session.account, idem, period, itemIds);
      if (!outcome.ok) return sendApiError(reply, outcome.error);
      return { sold: outcome.sold, cash: outcome.cash, balance: outcome.balance };
    },
  );

  routes.get(
    '/api/shop',
    { schema: { querystring: NO_QUERY }, config: PER_ACCOUNT },
    async (request, reply) => {
      const session = await authenticate(request, reply, 'read');
      if (session === null) return reply;
      return {
        offers: Object.entries(SHOP_OFFERS).map(([sku, offer]) => ({
          sku,
          price: offer.price,
          max_qty: offer.maxQty,
        })),
      };
    },
  );

  routes.post<{ Body: { idem: string; sku: string; qty: number } }>(
    '/api/shop/buy',
    { schema: { body: BUY_BODY }, config: PER_ACCOUNT },
    async (request, reply) => {
      const session = await authenticate(request, reply, 'write');
      if (session === null) return reply;
      const { idem, sku, qty } = request.body;
      const outcome = await ledger.buy(session.account, idem, sku, qty);
      if (!outcome.ok) return sendApiError(reply, outcome.error);
      return {
        balance: outcome.balance,
        inventory: outcome.inventory.map((line) => ({ sku: line.sku, qty: line.qty })),
      };
    },
  );

  if (options.perfTelemetry !== undefined) {
    registerPerfReport(
      routes,
      (request, reply) => authenticate(request, reply, 'perf'),
      options.perfTelemetry,
      PER_ACCOUNT,
    );
  }
}
