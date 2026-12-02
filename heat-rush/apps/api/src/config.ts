import { MIN_SECRET_LENGTH } from '@heatrush/session';

export type AuthMode = 'discord' | 'dev';

export interface ApiConfig {
  host: string;
  port: number;
  sessionSecret: string;
  authMode: AuthMode;
  /** Nur bei authMode "discord" gesetzt. */
  discordClientId: string | null;
  /** Nur bei authMode "discord" gesetzt. Geheim: nie loggen, nie an den Client senden. */
  discordClientSecret: string | null;
  /**
   * Prüft bei jeder Anmeldung über die Discord-API, dass die Activity-Instanz existiert und der
   * Spieler darin sitzt. In Produktion immer an.
   */
  instanceCheck: boolean;
  /** Bot-Token der Anwendung, nötig für die Instanzprüfung. Geheim. */
  discordBotToken: string | null;
  /** Erlaubte Origin-Header für POST-Anfragen. null = keine Prüfung (nur Entwicklung). */
  allowedOrigins: string[] | null;
}

function intFromEnv(
  env: NodeJS.ProcessEnv,
  name: string,
  fallback: number,
  min: number,
  max: number,
): number {
  const raw = env[name];
  if (raw === undefined || raw === '') return fallback;
  const value = Number(raw);
  if (!Number.isInteger(value) || value < min || value > max) {
    throw new Error(`${name} muss eine ganze Zahl zwischen ${min} und ${max} sein`);
  }
  return value;
}

function authModeFromEnv(env: NodeJS.ProcessEnv): AuthMode {
  const raw = env.AUTH_MODE;
  // Ohne Angabe gilt der sichere Weg: Anmeldung nur über Discord.
  if (raw === undefined || raw === '') return 'discord';
  if (raw !== 'discord' && raw !== 'dev') {
    throw new Error('AUTH_MODE muss "discord" oder "dev" sein');
  }
  return raw;
}

function originsFromEnv(env: NodeJS.ProcessEnv, production: boolean): string[] | null {
  const origins = (env.ALLOWED_ORIGINS ?? '')
    .split(',')
    .map((origin) => origin.trim())
    .filter((origin) => origin.length > 0);
  if (origins.length === 0) {
    if (production) {
      throw new Error(
        'ALLOWED_ORIGINS muss in Produktion gesetzt sein (z. B. https://<APP_ID>.discordsays.com)',
      );
    }
    return null;
  }
  for (const origin of origins) {
    // Ein Tippfehler (Pfad, Schrägstrich am Ende) würde sonst unbemerkt alle Spieler aussperren,
    // denn der Vergleich mit dem Origin-Header ist exakt.
    if (!isExactOrigin(origin)) {
      throw new Error(
        `ALLOWED_ORIGINS enthält keinen gültigen Origin: "${origin}" (erwartet wird z. B. https://<APP_ID>.discordsays.com, ohne Pfad und ohne Schrägstrich am Ende)`,
      );
    }
  }
  return origins;
}

function isExactOrigin(value: string): boolean {
  if (!URL.canParse(value)) return false;
  const url = new URL(value);
  return (url.protocol === 'https:' || url.protocol === 'http:') && url.origin === value;
}

const LOOPBACK_HOSTS: ReadonlySet<string> = new Set(['127.0.0.1', '::1', 'localhost']);

/** Erlaubte Werte für NODE_ENV. Alles andere ist ein Tippfehler und bricht den Start ab. */
const NODE_ENVS: ReadonlySet<string> = new Set(['', 'development', 'test', 'production']);

/**
 * Liest NODE_ENV ohne Rücksicht auf Groß- und Kleinschreibung und Leerzeichen. Ein Wert wie
 * "Production" oder "prod" schaltete sonst still alle Schutzmaßnahmen für Produktion ab.
 */
export function readNodeEnv(env: NodeJS.ProcessEnv): string {
  const value = (env.NODE_ENV ?? '').trim().toLowerCase();
  if (!NODE_ENVS.has(value)) {
    throw new Error(
      `NODE_ENV="${String(env.NODE_ENV).slice(0, 40)}" ist unbekannt (erlaubt: development, test, production oder leer)`,
    );
  }
  return value;
}

/** Liest die Konfiguration aus Umgebungsvariablen und bricht bei unsicheren Werten ab. */
export function loadConfig(env: NodeJS.ProcessEnv = process.env): ApiConfig {
  const production = readNodeEnv(env) === 'production';
  const sessionSecret = env.SESSION_SECRET ?? '';
  if (sessionSecret.length < MIN_SECRET_LENGTH) {
    throw new Error(`SESSION_SECRET fehlt oder ist kürzer als ${MIN_SECRET_LENGTH} Zeichen`);
  }

  const authMode = authModeFromEnv(env);
  if (authMode === 'dev' && production) {
    // Die Entwickler-Anmeldung stellt Tickets ohne jede Prüfung aus.
    throw new Error(
      'AUTH_MODE=dev ist mit NODE_ENV=production nicht erlaubt: Die Entwickler-Anmeldung darf nie in Produktion laufen',
    );
  }

  let discordClientId: string | null = null;
  let discordClientSecret: string | null = null;
  if (authMode === 'discord') {
    discordClientId = (env.DISCORD_CLIENT_ID ?? '').trim();
    discordClientSecret = (env.DISCORD_CLIENT_SECRET ?? '').trim();
    if (!/^\d{5,25}$/.test(discordClientId)) {
      throw new Error(
        'DISCORD_CLIENT_ID fehlt oder ist keine Discord-Application-ID (nur Ziffern). Nötig für AUTH_MODE=discord',
      );
    }
    if (discordClientSecret.length === 0) {
      throw new Error('DISCORD_CLIENT_SECRET fehlt. Nötig für AUTH_MODE=discord');
    }
  }

  let instanceCheck = false;
  let discordBotToken: string | null = null;
  if (authMode === 'discord') {
    const raw = env.DISCORD_INSTANCE_CHECK;
    if (raw !== undefined && raw !== '' && raw !== 'on' && raw !== 'off') {
      throw new Error('DISCORD_INSTANCE_CHECK muss "on" oder "off" sein');
    }
    instanceCheck = raw !== 'off';
    if (!instanceCheck && production) {
      // Ohne diese Prüfung könnte jemand außerhalb von Discord oder in einer fremden Instanz spielen.
      throw new Error('DISCORD_INSTANCE_CHECK=off ist mit NODE_ENV=production nicht erlaubt');
    }
    if (instanceCheck) {
      discordBotToken = (env.DISCORD_BOT_TOKEN ?? '').trim();
      if (discordBotToken.length === 0) {
        throw new Error(
          'DISCORD_BOT_TOKEN fehlt. Nötig für die Instanzprüfung (oder lokal DISCORD_INSTANCE_CHECK=off setzen)',
        );
      }
    }
  }

  const host = env.API_HOST === undefined || env.API_HOST === '' ? '127.0.0.1' : env.API_HOST;
  if (authMode === 'dev' && !LOOPBACK_HOSTS.has(host)) {
    // Ohne diese Sperre würde ein Server ohne NODE_ENV im Netz jedem ein Ticket ausstellen.
    throw new Error(
      'AUTH_MODE=dev ist nur mit API_HOST=127.0.0.1, ::1 oder localhost erlaubt: Die Entwickler-Anmeldung darf nicht aus dem Netz erreichbar sein',
    );
  }

  return {
    host,
    port: intFromEnv(env, 'API_PORT', 3001, 0, 65535),
    sessionSecret,
    authMode,
    discordClientId,
    discordClientSecret,
    instanceCheck,
    discordBotToken,
    allowedOrigins: originsFromEnv(env, production),
  };
}
