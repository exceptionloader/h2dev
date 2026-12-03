import { randomBytes } from 'node:crypto';
import rateLimit from '@fastify/rate-limit';
import { MemoryLedger } from '@heatrush/ledger';
import {
  assertSecret,
  INSTANCE_ID_PATTERN,
  issueSessionToken,
  issueTicket,
  MAX_TICKET_PARTY,
  sanitizeDisplayName,
  TICKET_SIDES,
  type TicketSide,
} from '@heatrush/session';
import Fastify, { type FastifyBaseLogger, type FastifyInstance, type FastifyReply } from 'fastify';
import type { ApiConfig } from './config';
import { createDiscordGateway, DiscordError, type DiscordGateway } from './discord';
import { registerEconomyRoutes, type ApiLedger } from './economy';
import { gameNameFor } from './names';
import { ConsoleApiTelemetry, type ApiTelemetrySink } from './perf';
import { NO_ROUNDS, type RoundDirectory } from './rounds';

export const BODY_LIMIT_BYTES = 4096;

/**
 * Bewusst großzügig: In Discord kommt jede Anfrage über Discords Proxy an, alle Spieler teilen
 * sich also wenige IP-Adressen. Ein strenges Limit pro IP würde ehrliche Spieler aussperren.
 * Dieses Limit dämpft nur Fluten. Es ist kein Schutz gegen einzelne Angreifer.
 *
 * Jede Art von Anfrage hat ihren eigenen Zähler: Weil alle Anfragen von derselben Adresse
 * kommen, könnte sonst ein einzelner Client mit Health-Abfragen, unbekannten Pfaden oder kaputten
 * Anmeldungen das Limit für alle aufbrauchen. Health zählt gar nicht, Anmeldungen zählen erst,
 * wenn ihr Inhalt gültig ist.
 */
export const RATE_LIMIT_MAX = 600;
export const RATE_LIMIT_WINDOW_MS = 60_000;

/** Eigener Zähler für eine Anmelde-Route, der nur Anfragen mit gültigem Inhalt zählt. */
const LOGIN_RATE_LIMIT = {
  rateLimit: { max: RATE_LIMIT_MAX, timeWindow: RATE_LIMIT_WINDOW_MS, hook: 'preHandler' },
} as const;

/**
 * Gewünschte Seite. In M2 wählt der Spieler sie bei der Anmeldung frei, ohne Angabe gilt 'crew'.
 * Ab M6 vergibt sie das Matchmaking (Verhältnis der Seiten, Wartezeit).
 */
const SIDE_FIELD = { type: 'string', enum: [...TICKET_SIDES] } as const;

/**
 * Bewusst ohne Feld für die Party: Ein Team sieht einander immer (Fog-of-War). Wer seine Party
 * hier selbst wählen könnte, bekäme die Positionen fremder Spieler. Bis das Matchmaking sie in
 * M6 vergibt, stellt diese Route nur Tickets ohne Party aus. Eine Anfrage, die trotzdem eine
 * nennt, wird wie jedes unbekannte Feld abgelehnt.
 */
const TOKEN_BODY = {
  type: 'object',
  additionalProperties: false,
  required: ['code'],
  properties: {
    code: { type: 'string', minLength: 1, maxLength: 512 },
    // Activity-Instanz aus dem Embedded App SDK (discordSdk.instanceId)
    instance_id: { type: 'string', pattern: INSTANCE_ID_PATTERN.source },
    side: SIDE_FIELD,
  },
} as const;

/** Wartezeit vor der zweiten Instanzabfrage: Direkt nach dem Start fehlt der Spieler manchmal noch. */
export const INSTANCE_RETRY_MS = 1000;

/** Nur die Entwickler-Anmeldung (Test-Umgebung) vergibt eine Party: 0 oder ohne Angabe = allein. */
const DEV_LOGIN_BODY = {
  type: 'object',
  additionalProperties: false,
  properties: {
    name: { type: 'string', maxLength: 32 },
    side: SIDE_FIELD,
    party: { type: 'integer', minimum: 0, maximum: MAX_TICKET_PARTY },
  },
} as const;

export interface AppDeps {
  discord?: DiscordGateway;
  now?: () => number;
  /** Ziel für Logzeilen. Tests fangen sie hierüber ab. Standard: stdout. */
  logStream?: { write(line: string): void };
  /** Wartet die angegebene Zeit. Tests ersetzen das, um nicht wirklich zu warten. */
  sleep?: (ms: number) => Promise<void>;
  /**
   * Ledger für Konto, Schließfach, Hehler und Laden (seit M4). Bei LEDGER=pg Pflicht (main.ts baut
   * PgLedger), bei LEDGER=memory ohne Angabe ein eigenes MemoryLedger.
   */
  ledger?: ApiLedger;
  /** Laufende Runde für /api/join und /api/me. Ohne Angabe kennt die API keine Runde. */
  rounds?: RoundDirectory;
  /**
   * Ziel der Zeilen `client_perf` (seit M5, nur mit PERF_REPORT=on). Standard: eine JSON-Zeile pro
   * Bericht auf stdout. Tests fangen sie hierüber ab.
   */
  telemetry?: ApiTelemetrySink;
}

function setBaseHeaders(reply: FastifyReply): void {
  reply.header('x-content-type-options', 'nosniff');
  reply.header('referrer-policy', 'no-referrer');
  // Antworten enthalten Tickets und Tokens und dürfen nirgends zwischengespeichert werden.
  reply.header('cache-control', 'no-store');
}

/** Antwortet ohne Einzelheiten. Meldungen und Stacktraces bleiben im Server-Log. */
function sendError(error: unknown, log: FastifyBaseLogger, reply: FastifyReply): void {
  const { statusCode, code } = (typeof error === 'object' && error !== null ? error : {}) as {
    statusCode?: unknown;
    code?: unknown;
  };
  if (
    typeof statusCode === 'number' &&
    Number.isInteger(statusCode) &&
    statusCode >= 400 &&
    statusCode < 500
  ) {
    // Nur den Fehlercode loggen: Meldungen von Parsern können Teile des Anfragekörpers zitieren.
    log.info(
      { status: statusCode, code: typeof code === 'string' ? code : null },
      'Anfrage abgelehnt',
    );
    reply.code(statusCode).send({ error: statusCode === 429 ? 'rate_limited' : 'bad_request' });
    return;
  }
  log.error({ err: error }, 'Unerwarteter Fehler');
  reply.code(500).send({ error: 'internal' });
}

function resolveLedger(config: ApiConfig, deps: AppDeps, production: boolean): ApiLedger {
  if (config.ledger === 'memory' && production) {
    // Zweite Sperre neben loadConfig: Ein Ledger im Speicher verlöre jeden Kauf und Verkauf.
    throw new Error('LEDGER=memory ist in Produktion nicht erlaubt');
  }
  if (deps.ledger !== undefined) return deps.ledger;
  if (config.ledger === 'pg') {
    throw new Error('LEDGER=pg braucht ein PgLedger (main.ts baut es aus DATABASE_URL)');
  }
  return new MemoryLedger();
}

function resolveDiscord(config: ApiConfig, deps: AppDeps): DiscordGateway {
  if (deps.discord !== undefined) return deps.discord;
  if (config.discordClientId === null || config.discordClientSecret === null) {
    throw new Error('AUTH_MODE=discord braucht DISCORD_CLIENT_ID und DISCORD_CLIENT_SECRET');
  }
  return createDiscordGateway({
    clientId: config.discordClientId,
    clientSecret: config.discordClientSecret,
    botToken: config.discordBotToken,
  });
}

/**
 * Läuft der Prozess in Produktion? Liest process.env.NODE_ENV als genau diesen Ausdruck: Im
 * gebauten Server steht dort nach dem Bauen der feste Wert "production" (tsup.config.ts).
 */
function isProduction(): boolean {
  return (process.env.NODE_ENV ?? '').trim().toLowerCase() === 'production';
}

/** Baut den Anmeldedienst. Die Instanz lauscht noch nicht (siehe main.ts). */
export function buildApp(config: ApiConfig, deps: AppDeps = {}): FastifyInstance {
  assertSecret(config.sessionSecret);
  const production = isProduction();
  if (config.authMode === 'dev' && production) {
    // Zweite Sperre neben loadConfig, falls die Konfiguration von Hand gebaut wurde.
    throw new Error('Die Entwickler-Anmeldung (AUTH_MODE=dev) darf nie in Produktion laufen');
  }
  const secret = config.sessionSecret;
  const now = deps.now ?? Date.now;
  const sleep =
    deps.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  if (config.authMode === 'discord' && !config.instanceCheck && production) {
    throw new Error('Die Instanzprüfung darf in Produktion nicht abgeschaltet sein');
  }
  if (config.perfReport && production) {
    // Zweite Sperre neben loadConfig: Messberichte nur in Entwicklung und Test (M5 5.1).
    throw new Error('PERF_REPORT=on ist in Produktion nicht erlaubt');
  }
  const allowedOrigins = config.allowedOrigins === null ? null : new Set(config.allowedOrigins);
  const discord = config.authMode === 'discord' ? resolveDiscord(config, deps) : null;
  const ledger = resolveLedger(config, deps, production);
  const rounds = deps.rounds ?? NO_ROUNDS;

  const app = Fastify({
    bodyLimit: BODY_LIMIT_BYTES,
    // X-Forwarded-For kann jeder Client frei setzen. Wir glauben nur der echten Gegenstelle.
    trustProxy: false,
    // Langsam tröpfelnde Anfragen sollen keine Verbindungen blockieren.
    requestTimeout: 10_000,
    logger: {
      level: 'info',
      redact: { paths: ['req.headers.authorization', 'req.body'], censor: '[entfernt]' },
      serializers: {
        // Ohne Query-String: Dort könnten Codes oder Tokens stehen.
        req: (request) => ({
          method: request.method,
          url: request.url.split('?', 1)[0] ?? '',
          remoteAddress: request.ip,
        }),
      },
      ...(deps.logStream === undefined ? {} : { stream: deps.logStream }),
    },
    ajv: {
      // Fastify würde unbekannte Felder sonst still entfernen und Typen umwandeln.
      // Wir lehnen solche Anfragen ab.
      customOptions: { removeAdditional: false, coerceTypes: false, useDefaults: false },
    },
    // Fehler vor dem Routing (z. B. kaputte URL) laufen an Hooks und Fehlerbehandlung vorbei.
    frameworkErrors: (error, request, genericReply) => {
      // Fastify typisiert diese Antwort generisch. Zur Laufzeit ist es ein gewöhnliches Reply.
      const reply = genericReply as unknown as FastifyReply;
      setBaseHeaders(reply);
      sendError(error, request.log, reply);
    },
  });

  app.setErrorHandler((error, request, reply) => sendError(error, request.log, reply));

  app.addHook('onRequest', async (request, reply) => {
    setBaseHeaders(reply);
    const origin = request.headers.origin;
    // Ohne Origin-Header lassen wir die Anfrage durch: Server-zu-Server-Aufrufe und manche
    // Same-Origin-Anfragen senden keinen. Browser fremder Seiten senden bei POST immer einen.
    if (
      request.method === 'POST' &&
      allowedOrigins !== null &&
      origin !== undefined &&
      !allowedOrigins.has(origin)
    ) {
      request.log.warn({ origin: origin.slice(0, 200) }, 'Fremder Origin abgelehnt');
      return reply.code(403).send({ error: 'forbidden_origin' });
    }
  });

  app.register(rateLimit, { global: true, max: RATE_LIMIT_MAX, timeWindow: RATE_LIMIT_WINDOW_MS });

  // Die Routen entstehen erst nach dem Rate-Limit-Plugin: Es hängt sich nur an spätere Routen.
  app.register(async (routes) => {
    routes.setNotFoundHandler(
      {
        preHandler: routes.rateLimit({
          max: RATE_LIMIT_MAX,
          timeWindow: RATE_LIMIT_WINDOW_MS,
          keyGenerator: (request) => `404|${request.ip}`,
        }),
      },
      (_request, reply) => reply.code(404).send({ error: 'not_found' }),
    );

    // Ohne Limit: Die Antwort kostet nichts, und Überwachung oder Proxy fragen sie oft ab.
    routes.get('/api/health', { config: { rateLimit: false } }, async () => ({ ok: true }));

    if (discord !== null) {
      routes.post<{ Body: { code: string; instance_id?: string; side?: TicketSide } }>(
        '/api/token',
        { schema: { body: TOKEN_BODY }, config: LOGIN_RATE_LIMIT },
        async (request, reply) => {
          const instanceId = request.body.instance_id;
          if (config.instanceCheck && instanceId === undefined) {
            return reply.code(400).send({ error: 'bad_request' });
          }
          let accessToken: string;
          let uid: string;
          let inInstance = !config.instanceCheck;
          try {
            accessToken = await discord.exchangeCode(request.body.code);
            // Die Identität stammt ausschließlich aus unserer eigenen Abfrage bei Discord,
            // nie aus Angaben des Clients.
            uid = await discord.fetchUserId(accessToken);
            if (config.instanceCheck && instanceId !== undefined) {
              // Discord warnt: Die Seite ist öffentlich erreichbar, und ein Client kann das
              // SDK-Protokoll nachbauen. Nur die Discord-API sagt verlässlich, ob es diese
              // Instanz gibt und wer darin sitzt.
              let users = await discord.fetchInstanceUserIds(instanceId);
              if (users !== null && !users.includes(uid)) {
                await sleep(INSTANCE_RETRY_MS);
                users = await discord.fetchInstanceUserIds(instanceId);
              }
              inInstance = users !== null && users.includes(uid);
            }
          } catch (error) {
            // Nur Schritt und Fehlerart loggen: Fremde Meldungen könnten Code oder Token enthalten.
            const reason =
              error instanceof DiscordError
                ? { step: error.step, failure: error.failure, status: error.status }
                : { failure: 'unknown' };
            request.log.warn(reason, 'Discord-Anmeldung fehlgeschlagen');
            return reply.code(401).send({ error: 'auth_failed' });
          }
          if (!inInstance) {
            request.log.warn('Anmeldung ohne passende Activity-Instanz abgelehnt');
            return reply.code(403).send({ error: 'not_in_instance' });
          }
          const name = gameNameFor(uid, secret);
          const verifiedInstance =
            config.instanceCheck && instanceId !== undefined ? { instanceId } : {};
          // Erst nach der Prüfung bei Discord: Konto anlegen und alte Sitzungen beenden (5.1).
          // Ein Datenbankfehler ist kein Anmeldefehler und endet als 500.
          const account = await ledger.login(uid);
          const ticket = issueTicket({
            uid,
            name,
            secret,
            now: now(),
            ...verifiedInstance,
            ...(request.body.side === undefined ? {} : { side: request.body.side }),
          });
          const session = issueSessionToken({
            uid,
            accountId: account.accountId,
            epoch: account.epoch,
            name,
            secret,
            now: now(),
            ...verifiedInstance,
          });
          return { access_token: accessToken, ticket, name, session };
        },
      );
    } else {
      app.log.warn('Entwickler-Anmeldung aktiv: Tickets ohne Prüfung. Nur lokal verwenden!');
      routes.post<{ Body: { name?: string; side?: TicketSide; party?: number } }>(
        '/api/dev-login',
        { schema: { body: DEV_LOGIN_BODY }, config: LOGIN_RATE_LIMIT },
        async (request) => {
          const name = sanitizeDisplayName(request.body.name ?? 'Tester');
          const uid = `dev:${randomBytes(6).toString('hex')}`;
          const { side, party } = request.body;
          const account = await ledger.login(uid);
          const ticket = issueTicket({
            uid,
            name,
            secret,
            now: now(),
            ...(side === undefined ? {} : { side }),
            ...(party === undefined ? {} : { party }),
          });
          const session = issueSessionToken({
            uid,
            accountId: account.accountId,
            epoch: account.epoch,
            name,
            secret,
            now: now(),
            ...(party === undefined ? {} : { party }),
          });
          return { ticket, name, session };
        },
      );
    }

    // Konto, Schließfach, Hehler und Laden (seit M4): nur mit Sitzung.
    // Messberichte (seit M5) nur mit PERF_REPORT=on, sonst gibt es die Route nicht.
    const perfTelemetry = config.perfReport
      ? (deps.telemetry ?? new ConsoleApiTelemetry())
      : undefined;
    registerEconomyRoutes(routes, {
      secret,
      ledger,
      rounds,
      now,
      ...(perfTelemetry === undefined ? {} : { perfTelemetry }),
    });
  });

  return app;
}
