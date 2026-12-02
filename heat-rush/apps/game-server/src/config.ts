import { MIN_SECRET_LENGTH } from '@heatrush/session';

export interface GameServerConfig {
  host: string;
  port: number;
  path: string;
  sessionSecret: string;
  maxPlayers: number;
  levelId: number;
  /** Erlaubte Origin-Header für den WebSocket-Handshake. null = keine Prüfung (nur Entwicklung). */
  allowedOrigins: string[] | null;
  /**
   * Nur Tickets aus der Discord-Anmeldung annehmen: Konto-ID von Discord und geprüfte
   * Activity-Instanz. In Produktion immer an. Der Shard ist die Autorität und verlässt sich
   * nicht darauf, dass der API-Server richtig konfiguriert ist.
   */
  requireDiscordTickets: boolean;
  /**
   * Datei für Schuss-Datensätze (JSON-Zeilen, wird angehängt). Ohne Angabe gehen sie als
   * eigene Zeilen nach stdout, getrennt von der Telemetrie an ihrem Typ heatrush-shot-v1.
   */
  shotLogFile?: string;
}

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

/** true, wenn value genau ein Origin ist (Schema, Host, Port), ohne Pfad und ohne "/" am Ende. */
function isExactOrigin(value: string): boolean {
  if (!URL.canParse(value)) return false;
  const url = new URL(value);
  return (url.protocol === 'https:' || url.protocol === 'http:') && url.origin === value;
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

/** Liest die Konfiguration aus Umgebungsvariablen und bricht bei unsicheren Werten ab. */
export function loadConfig(env: NodeJS.ProcessEnv = process.env): GameServerConfig {
  const production = readNodeEnv(env) === 'production';
  const sessionSecret = env.SESSION_SECRET ?? '';
  if (sessionSecret.length < MIN_SECRET_LENGTH) {
    throw new Error(`SESSION_SECRET fehlt oder ist kürzer als ${MIN_SECRET_LENGTH} Zeichen`);
  }

  const originsRaw = (env.ALLOWED_ORIGINS ?? '').trim();
  let allowedOrigins: string[] | null;
  if (originsRaw.length > 0) {
    allowedOrigins = originsRaw
      .split(',')
      .map((origin) => origin.trim())
      .filter((origin) => origin.length > 0);
    for (const origin of allowedOrigins) {
      // Der Handshake vergleicht exakt. Ein Schrägstrich am Ende oder ein Pfad sperrte sonst
      // unbemerkt alle Spieler aus, während der Server scheinbar normal läuft.
      if (!isExactOrigin(origin)) {
        throw new Error(
          `ALLOWED_ORIGINS enthält keinen gültigen Origin: "${origin}" (erwartet wird z. B. https://<APP_ID>.discordsays.com, ohne Pfad und ohne Schrägstrich am Ende)`,
        );
      }
    }
  } else if (production) {
    throw new Error(
      'ALLOWED_ORIGINS muss in Produktion gesetzt sein (z. B. https://<APP_ID>.discordsays.com)',
    );
  } else {
    allowedOrigins = null;
  }

  return {
    host: env.GAME_HOST ?? '0.0.0.0',
    port: intFromEnv(env, 'GAME_PORT', 3002, 0, 65535),
    path: env.GAME_WS_PATH ?? '/ws',
    sessionSecret,
    maxPlayers: intFromEnv(env, 'MAX_PLAYERS', 80, 1, 256),
    levelId: intFromEnv(env, 'LEVEL_ID', 1, 0, 65535),
    allowedOrigins,
    requireDiscordTickets: production,
    ...(env.SHOT_LOG ? { shotLogFile: env.SHOT_LOG } : {}),
  };
}
