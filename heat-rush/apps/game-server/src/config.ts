import { fileURLToPath } from 'node:url';
import { getLevel } from '@heatrush/content';
import { Weather, type Env } from '@heatrush/protocol';
import { MIN_SECRET_LENGTH } from '@heatrush/session';
import { PLAYER_VIS_SLOTS } from './visibility/types';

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
  /**
   * Gebackene Sichtbarkeits-Tabelle des Levels (apps/game-server/data/<levelId>.pvs). null: die
   * Tabelle "alles möglich", nur für Entwicklung und Tests (PVS=off). In Produktion ist die
   * Datei Pflicht, und passt sie nicht zum Level, startet der Server nicht. Ohne Angabe null.
   */
  pvsFile?: string | null;
  /**
   * Seit M5: Verzeichnis mit Manifest und Kollisions-Kacheln eines Levels mit Kacheln
   * (TILES_DIR). Pflicht für solche Levels: Fehlt es oder passt der Manifest-Hash nicht,
   * startet der Server nicht. Außerhalb von Produktion ohne Angabe das Verzeichnis, in das
   * `pnpm map:build` schreibt (devTilesDir). Für Levels ohne Kacheln ohne Bedeutung.
   */
  tilesDir?: string | null;
  /**
   * Sichtbarkeit in einem eigenen Worker rechnen. In Produktion immer an: Ohne Worker startet
   * der Server dort nicht. Ohne Angabe aus (Berechnung im Haupt-Thread, für Tests).
   */
  visibilityWorker?: boolean;
  /** Wetter und Tageszeit des Shards, fest für die ganze Runde (M3). Ohne Angabe klar und Tag. */
  env?: Env;
  /**
   * Wohin der Shard bucht (seit M4): 'pg' ist PostgreSQL über packages/ledger, 'memory' dieselben
   * Regeln im Speicher, nur für Entwicklung und Tests. In Produktion immer 'pg'.
   */
  ledger: LedgerMode;
  /** Verbindung zu PostgreSQL für LEDGER=pg (Rolle des Shards). Sonst null. */
  databaseUrl: string | null;
}

export type LedgerMode = 'memory' | 'pg';

/** Spieler pro Shard ohne Angabe von MAX_PLAYERS (docs/M3.md, Entscheidung M3-7). */
export const DEFAULT_MAX_PLAYERS = 48;

const WEATHERS: Readonly<Record<string, Weather>> = {
  clear: Weather.Clear,
  rain: Weather.Rain,
  fog: Weather.Fog,
};

function switchFromEnv(env: NodeJS.ProcessEnv, name: string, fallback: boolean): boolean {
  const raw = (env[name] ?? '').trim().toLowerCase();
  if (raw === '') return fallback;
  if (raw === 'on' || raw === '1') return true;
  if (raw === 'off' || raw === '0') return false;
  throw new Error(`${name} muss "on" oder "off" sein`);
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

/**
 * Liest LEDGER und DATABASE_URL. In Produktion bucht der Shard immer in PostgreSQL: Ein Ledger
 * im Speicher verlöre bei jedem Neustart alle Beute und alles Cash und kennte keine Grenzen über
 * mehrere Shards (Paar-Grenze, sinkende Erträge).
 */
function ledgerFromEnv(
  env: NodeJS.ProcessEnv,
  production: boolean,
): { ledger: LedgerMode; databaseUrl: string | null } {
  const raw = (env.LEDGER ?? '').trim().toLowerCase();
  const ledger: LedgerMode = raw === '' ? (production ? 'pg' : 'memory') : (raw as LedgerMode);
  if (ledger !== 'memory' && ledger !== 'pg') throw new Error('LEDGER muss memory oder pg sein');
  if (ledger === 'memory') {
    if (production) throw new Error('LEDGER=memory ist in Produktion nicht erlaubt');
    return { ledger, databaseUrl: null };
  }
  const databaseUrl = (env.DATABASE_URL ?? '').trim();
  if (!isPostgresUrl(databaseUrl)) {
    throw new Error(
      'DATABASE_URL fehlt oder ist keine PostgreSQL-Adresse (postgres://benutzer@host:5432/datenbank)',
    );
  }
  return { ledger, databaseUrl };
}

function isPostgresUrl(value: string): boolean {
  if (!URL.canParse(value)) return false;
  const url = new URL(value);
  return (url.protocol === 'postgres:' || url.protocol === 'postgresql:') && url.hostname !== '';
}

/**
 * Wohin `pnpm map:build` die Kollisions-Kacheln eines Levels schreibt (tools/mapgen/dist/tiles).
 * Nur Entwicklung und Tests: Ein Produktionsserver nennt TILES_DIR ausdrücklich, damit er nie
 * still Kacheln aus einem Arbeitsverzeichnis lädt.
 */
export function devTilesDir(levelId: number): string {
  return fileURLToPath(new URL(`../../../tools/mapgen/dist/tiles/${levelId}`, import.meta.url));
}

/**
 * Liest TILES_DIR. Ein Level mit Kacheln braucht das Verzeichnis: In Produktion bricht der Start
 * mit einer klaren Meldung ab, sonst gilt devTilesDir. Für Levels ohne Kacheln null.
 */
function tilesDirFromEnv(
  env: NodeJS.ProcessEnv,
  levelId: number,
  production: boolean,
): string | null {
  const raw = (env.TILES_DIR ?? '').trim();
  if (raw.length > 0) return raw;
  if (getLevel(levelId)?.tiled === undefined) return null;
  if (production) {
    throw new Error(
      `TILES_DIR fehlt: Level ${levelId} lädt seine Kollision aus Kacheln (Verzeichnis mit manifest.json, gebaut von pnpm map:build)`,
    );
  }
  return devTilesDir(levelId);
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

  const levelId = intFromEnv(env, 'LEVEL_ID', 1, 0, 65535);

  // Sichtbarkeit: In Produktion gelten gebackene Tabelle und Worker, ohne Ausnahme. Ein
  // Produktionsserver, der "alles möglich" rechnete, hätte kein Fog-of-War.
  const pvsRaw = (env.PVS ?? '').trim();
  let pvsFile: string | null;
  if (pvsRaw.toLowerCase() === 'off') {
    if (production) throw new Error('PVS=off ist in Produktion nicht erlaubt');
    pvsFile = null;
  } else if (pvsRaw.length > 0) {
    pvsFile = pvsRaw;
  } else {
    pvsFile = production ? `data/${levelId}.pvs` : null;
  }
  const tilesDir = tilesDirFromEnv(env, levelId, production);
  const visibilityWorker = switchFromEnv(env, 'VIS_WORKER', production);
  if (production && !visibilityWorker) {
    throw new Error('VIS_WORKER=off ist in Produktion nicht erlaubt');
  }

  const weatherRaw = (env.ENV_WEATHER ?? 'clear').trim().toLowerCase();
  const weather = WEATHERS[weatherRaw];
  if (weather === undefined) {
    throw new Error('ENV_WEATHER muss clear, rain oder fog sein');
  }

  return {
    host: env.GAME_HOST ?? '0.0.0.0',
    port: intFromEnv(env, 'GAME_PORT', 3002, 0, 65535),
    path: env.GAME_WS_PATH ?? '/ws',
    sessionSecret,
    // Jede Figur braucht einen Platz in der Sichtbarkeitsberechnung (seit M4 höchstens 80, die
    // übrigen Plätze gehören den Welt-Zielen). Standard 48: Mit 80 Figuren im dichtesten Bereich
    // hält das Zeit-Budget der Sichtbarkeit nicht (Messbericht in docs/M3.md, Entscheidung M3-7).
    // Mehr nur nach neuer Messung.
    maxPlayers: intFromEnv(env, 'MAX_PLAYERS', DEFAULT_MAX_PLAYERS, 1, PLAYER_VIS_SLOTS),
    levelId,
    allowedOrigins,
    requireDiscordTickets: production,
    ...(env.SHOT_LOG ? { shotLogFile: env.SHOT_LOG } : {}),
    pvsFile,
    ...(tilesDir !== null ? { tilesDir } : {}),
    visibilityWorker,
    env: { weather, night: switchFromEnv(env, 'ENV_NIGHT', false) },
    ...ledgerFromEnv(env, production),
  };
}
