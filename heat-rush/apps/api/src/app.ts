import { randomBytes } from 'node:crypto';
import rateLimit from '@fastify/rate-limit';
import { assertSecret, issueTicket, sanitizeDisplayName } from '@heatrush/session';
import Fastify, { type FastifyBaseLogger, type FastifyInstance, type FastifyReply } from 'fastify';
import type { ApiConfig } from './config';
import { createDiscordGateway, DiscordError, type DiscordGateway } from './discord';
import { gameNameFor } from './names';

export const BODY_LIMIT_BYTES = 4096;

/**
 * Bewusst großzügig: In Discord kommt jede Anfrage über Discords Proxy an, alle Spieler teilen
 * sich also wenige IP-Adressen. Ein strenges Limit pro IP würde ehrliche Spieler aussperren.
 * Dieses Limit dämpft nur Fluten. Es ist kein Schutz gegen einzelne Angreifer.
 */
export const RATE_LIMIT_MAX = 600;
export const RATE_LIMIT_WINDOW_MS = 60_000;

const TOKEN_BODY = {
  type: 'object',
  additionalProperties: false,
  required: ['code'],
  properties: { code: { type: 'string', minLength: 1, maxLength: 512 } },
} as const;

const DEV_LOGIN_BODY = {
  type: 'object',
  additionalProperties: false,
  properties: { name: { type: 'string', maxLength: 32 } },
} as const;

export interface AppDeps {
  discord?: DiscordGateway;
  now?: () => number;
  /** Ziel für Logzeilen. Tests fangen sie hierüber ab. Standard: stdout. */
  logStream?: { write(line: string): void };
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

function resolveDiscord(config: ApiConfig, deps: AppDeps): DiscordGateway {
  if (deps.discord !== undefined) return deps.discord;
  if (config.discordClientId === null || config.discordClientSecret === null) {
    throw new Error('AUTH_MODE=discord braucht DISCORD_CLIENT_ID und DISCORD_CLIENT_SECRET');
  }
  return createDiscordGateway({
    clientId: config.discordClientId,
    clientSecret: config.discordClientSecret,
  });
}

/** Baut den Anmeldedienst. Die Instanz lauscht noch nicht (siehe main.ts). */
export function buildApp(config: ApiConfig, deps: AppDeps = {}): FastifyInstance {
  assertSecret(config.sessionSecret);
  if (config.authMode === 'dev' && process.env.NODE_ENV === 'production') {
    // Zweite Sperre neben loadConfig, falls die Konfiguration von Hand gebaut wurde.
    throw new Error('Die Entwickler-Anmeldung (AUTH_MODE=dev) darf nie in Produktion laufen');
  }
  const secret = config.sessionSecret;
  const now = deps.now ?? Date.now;
  const allowedOrigins = config.allowedOrigins === null ? null : new Set(config.allowedOrigins);
  const discord = config.authMode === 'discord' ? resolveDiscord(config, deps) : null;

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
    routes.setNotFoundHandler({ preHandler: routes.rateLimit() }, (_request, reply) =>
      reply.code(404).send({ error: 'not_found' }),
    );

    routes.get('/api/health', async () => ({ ok: true }));

    if (discord !== null) {
      routes.post<{ Body: { code: string } }>(
        '/api/token',
        { schema: { body: TOKEN_BODY } },
        async (request, reply) => {
          let accessToken: string;
          let uid: string;
          try {
            accessToken = await discord.exchangeCode(request.body.code);
            // Die Identität stammt ausschließlich aus unserer eigenen Abfrage bei Discord,
            // nie aus Angaben des Clients.
            uid = await discord.fetchUserId(accessToken);
          } catch (error) {
            // Nur Schritt und Fehlerart loggen: Fremde Meldungen könnten Code oder Token enthalten.
            const reason =
              error instanceof DiscordError
                ? { step: error.step, failure: error.failure, status: error.status }
                : { failure: 'unknown' };
            request.log.warn(reason, 'Discord-Anmeldung fehlgeschlagen');
            return reply.code(401).send({ error: 'auth_failed' });
          }
          const name = gameNameFor(uid, secret);
          const ticket = issueTicket({ uid, name, secret, now: now() });
          return { access_token: accessToken, ticket, name };
        },
      );
    } else {
      app.log.warn('Entwickler-Anmeldung aktiv: Tickets ohne Prüfung. Nur lokal verwenden!');
      routes.post<{ Body: { name?: string } }>(
        '/api/dev-login',
        { schema: { body: DEV_LOGIN_BODY } },
        async (request) => {
          const name = sanitizeDisplayName(request.body.name ?? 'Tester');
          const uid = `dev:${randomBytes(6).toString('hex')}`;
          return { ticket: issueTicket({ uid, name, secret, now: now() }), name };
        },
      );
    }
  });

  return app;
}
