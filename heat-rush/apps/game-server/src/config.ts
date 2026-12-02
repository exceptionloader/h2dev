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
  const production = env.NODE_ENV === 'production';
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
  };
}
