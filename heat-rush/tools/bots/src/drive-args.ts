/**
 * Angaben von `pnpm bots:drive` (docs/design/M5.md 1.3). Eigene Datei ohne Seiteneffekte, damit
 * der Test sie prüfen kann, ohne einen Lauf zu starten.
 */
import { parseArgs } from 'node:util';
import { DISTRICT_IDS, type DistrictId } from '@heatrush/content';

/** Dichtester Bezirk (wie DENSEST_DISTRICT in portsolano.ts): die Neonmeile. */
const DEFAULT_DISTRICT: DistrictId = 3;

export interface DriveArgs {
  minutes: number;
  bots: number;
  /** Davon am Steuer (die ersten). */
  drivers: number;
  district: DistrictId;
  /** Nur im Prozess: so schnell wie möglich statt Echtzeit. */
  lockstep: boolean;
  /** ws:// oder wss:// eines laufenden Servers, sonst null (Shard im Prozess). */
  url: string | null;
  /** Origin-Kopfzeile für Server mit ALLOWED_ORIGINS, sonst null. */
  origin: string | null;
}

export const DRIVE_USAGE = [
  'pnpm bots:drive [--minutes 5] [--bots 80] [--drivers N] [--district 1..7] [--lockstep]',
  'pnpm bots:drive --url ws://127.0.0.1:3002/ws [--origin http://localhost:5173] [--minutes 5]',
  '                [--bots 8] [--drivers N] [--district 1..7]',
  '  Mit --url signiert bots:drive Tickets mit SESSION_SECRET (Umgebung oder .env im Repo),',
  '  wie der Entwickler-Login. Nie gegen einen öffentlichen Server.',
].join('\n');

function count(raw: string, name: string): number {
  if (!/^\d+$/.test(raw.trim())) throw new Error(`--${name}: ganze Zahl erwartet, nicht "${raw}"`);
  return Number(raw.trim());
}

/**
 * Liest die Angaben. null heißt: Hilfe gewünscht. Wirft bei ungültigen Angaben mit einer
 * verständlichen Meldung.
 */
export function parseDriveArgs(argv: readonly string[]): DriveArgs | null {
  // `pnpm bots:drive -- --url ...` reicht das Trennzeichen mit durch.
  const { values } = parseArgs({
    args: argv[0] === '--' ? argv.slice(1) : [...argv],
    strict: true,
    options: {
      minutes: { type: 'string', default: '5' },
      bots: { type: 'string' },
      drivers: { type: 'string' },
      district: { type: 'string', default: String(DEFAULT_DISTRICT) },
      lockstep: { type: 'boolean', default: false },
      url: { type: 'string' },
      origin: { type: 'string' },
      help: { type: 'boolean', default: false },
    },
  });
  if (values.help) return null;
  const url = values.url === undefined ? null : values.url.trim();
  if (url !== null) {
    let parsed: URL;
    try {
      parsed = new URL(url);
    } catch {
      throw new Error(`--url: keine gültige Adresse: "${url}"`);
    }
    if (parsed.protocol !== 'ws:' && parsed.protocol !== 'wss:') {
      throw new Error('--url: ws:// oder wss:// erwartet (z. B. ws://127.0.0.1:3002/ws)');
    }
    if (values.lockstep) {
      throw new Error('--lockstep gibt es nur im Prozess: Ein laufender Server tickt selbst');
    }
  } else if (values.origin !== undefined) {
    throw new Error('--origin gilt nur mit --url');
  }
  const minutes = Number(values.minutes);
  if (!Number.isFinite(minutes) || !(minutes > 0)) {
    throw new Error(`--minutes: Zahl größer 0 erwartet, nicht "${values.minutes}"`);
  }
  // Über die Leitung zählt jeder Bot gegen MAX_PLAYERS des Servers: Standard 8 statt 80.
  const bots = count(values.bots ?? (url === null ? '80' : '8'), 'bots');
  const drivers = values.drivers === undefined ? bots : count(values.drivers, 'drivers');
  if (bots < 1) throw new Error('--bots: mindestens 1');
  if (drivers > bots) throw new Error('--drivers: höchstens so viele wie --bots');
  const district = Number(values.district) as DistrictId;
  if (!DISTRICT_IDS.includes(district)) throw new Error('--district: 1 bis 7');
  return {
    minutes,
    bots,
    drivers,
    district,
    lockstep: values.lockstep,
    url,
    origin: values.origin?.trim() || null,
  };
}
