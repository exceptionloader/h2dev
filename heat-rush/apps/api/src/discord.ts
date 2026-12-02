const TOKEN_URL = 'https://discord.com/api/oauth2/token';
const USER_URL = 'https://discord.com/api/users/@me';
/**
 * Pro Aufruf. Zwei Aufrufe hintereinander (Token, Benutzer) bleiben damit unter den 10 Sekunden,
 * nach denen der Client seine Anfrage abbricht.
 */
export const DISCORD_TIMEOUT_MS = 4_000;

/** Zeichenvorrat für Bearer-Tokens nach RFC 6750. Alles andere gehört nicht in einen Header. */
const ACCESS_TOKEN_PATTERN = /^[A-Za-z0-9._~+/-]+=*$/;
const MAX_ACCESS_TOKEN_LENGTH = 512;
const USER_ID_PATTERN = /^\d{5,25}$/;

export interface DiscordGateway {
  /** Tauscht den OAuth2-Code des Clients gegen ein Access-Token. */
  exchangeCode(code: string): Promise<string>;
  /** Fragt Discord, wem das Access-Token gehört, und liefert die User-ID. */
  fetchUserId(accessToken: string): Promise<string>;
}

export type DiscordStep = 'token' | 'user';
export type DiscordFailure = 'network' | 'http_status' | 'bad_response';

/**
 * Enthält bewusst nur Schritt, Fehlerart und HTTP-Status. Code, Token und Antworttexte von
 * Discord kommen nie in die Meldung, damit sie nicht über Logs nach außen gelangen.
 */
export class DiscordError extends Error {
  override readonly name = 'DiscordError';

  constructor(
    readonly step: DiscordStep,
    readonly failure: DiscordFailure,
    readonly status: number | null = null,
  ) {
    super(
      `Discord-Anfrage fehlgeschlagen (${step}: ${failure}${status === null ? '' : ` ${status}`})`,
    );
  }
}

export interface FetchInitLike {
  method: 'GET' | 'POST';
  headers: Record<string, string>;
  body?: string;
  redirect: 'error';
  signal: AbortSignal;
}

export interface FetchResponseLike {
  ok: boolean;
  status: number;
  json(): Promise<unknown>;
  body?: { cancel(): Promise<void> } | null;
}

/** Der Teil von fetch, den wir benutzen. Tests setzen hier eine Attrappe ein. */
export type FetchLike = (url: string, init: FetchInitLike) => Promise<FetchResponseLike>;

export interface DiscordGatewayOptions {
  clientId: string;
  clientSecret: string;
  fetch?: FetchLike;
  timeoutMs?: number;
}

export function createDiscordGateway(options: DiscordGatewayOptions): DiscordGateway {
  const doFetch: FetchLike = options.fetch ?? fetch;
  const timeoutMs = options.timeoutMs ?? DISCORD_TIMEOUT_MS;

  async function requestJson(
    step: DiscordStep,
    url: string,
    init: Pick<FetchInitLike, 'method' | 'headers' | 'body'>,
  ): Promise<Record<string, unknown>> {
    let response: FetchResponseLike;
    try {
      response = await doFetch(url, {
        ...init,
        // Weiterleitungen würden client_secret oder Token an ein anderes Ziel schicken.
        redirect: 'error',
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch {
      // Die ursprüngliche Fehlermeldung wird verworfen: Sie ist nicht unter unserer Kontrolle.
      throw new DiscordError(step, 'network');
    }
    if (!response.ok) {
      // Antwort verwerfen, damit die Verbindung sofort wieder frei wird.
      await response.body?.cancel().catch(() => undefined);
      throw new DiscordError(step, 'http_status', response.status);
    }
    let data: unknown;
    try {
      data = await response.json();
    } catch {
      throw new DiscordError(step, 'bad_response');
    }
    if (typeof data !== 'object' || data === null) throw new DiscordError(step, 'bad_response');
    return data as Record<string, unknown>;
  }

  return {
    async exchangeCode(code) {
      const form = new URLSearchParams({
        client_id: options.clientId,
        client_secret: options.clientSecret,
        grant_type: 'authorization_code',
        code,
      });
      const data = await requestJson('token', TOKEN_URL, {
        method: 'POST',
        headers: {
          accept: 'application/json',
          'content-type': 'application/x-www-form-urlencoded',
        },
        body: form.toString(),
      });
      const token = data.access_token;
      if (
        typeof token !== 'string' ||
        token.length > MAX_ACCESS_TOKEN_LENGTH ||
        !ACCESS_TOKEN_PATTERN.test(token)
      ) {
        throw new DiscordError('token', 'bad_response');
      }
      return token;
    },

    async fetchUserId(accessToken) {
      const data = await requestJson('user', USER_URL, {
        method: 'GET',
        headers: { accept: 'application/json', authorization: `Bearer ${accessToken}` },
      });
      const id = data.id;
      if (typeof id !== 'string' || !USER_ID_PATTERN.test(id)) {
        throw new DiscordError('user', 'bad_response');
      }
      return id;
    },
  };
}
