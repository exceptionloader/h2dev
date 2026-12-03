/**
 * Sitzungs-Token der API (docs/design/M4.md 5.1): Nach der Anmeldung trägt der Client es bei jeder
 * Anfrage an Konto, Schließfach, Hehler und Laden als `Authorization: Bearer <session>` mit.
 *
 * Anders als ein Ticket gilt es 30 Minuten und beliebig oft. Gegen weitergegebene oder alte
 * Sitzungen hilft `epoch`: Jede neue Anmeldung erhöht den Zähler des Kontos in der Datenbank, die
 * API vergleicht ihn bei jeder Anfrage. Eine neue Anmeldung beendet so die alte Sitzung (Kapitel 4).
 *
 * NUR SERVERSEITIG, wie das ganze Paket.
 */
import { createHmac, timingSafeEqual } from 'node:crypto';
import {
  assertSecret,
  INSTANCE_ID_PATTERN,
  isTicketParty,
  sanitizeDisplayName,
  type TicketError,
} from './index';

/**
 * Version des Formats. Sie steht mit eigenem Präfix in der Signatur: Ein Ticket ist nie eine gültige
 * Sitzung und eine Sitzung nie ein gültiges Ticket, obwohl beide dasselbe Geheimnis benutzen.
 */
export const SESSION_VERSION = 1;
/** 30 Minuten (Entwurf 5.1). Danach meldet sich der Client neu an. */
export const SESSION_TTL_MS = 30 * 60_000;
/**
 * Obergrenze für die Länge eines Tokens. Ein echtes ist weit kürzer. Längere Eingaben werden vor
 * jeder Rechnung verworfen, damit riesige Header keine HMAC-Arbeit kosten.
 */
export const MAX_SESSION_TOKEN_LENGTH = 1024;
const MAX_NAME_LENGTH = 32;

export interface SessionClaims {
  /** Discord-User-ID (oder "dev:<hex>" im Entwicklermodus). */
  uid: string;
  /** Konto im Ledger (`accounts.id`). Jede Abfrage der API hängt nur an diesem Wert. */
  account: number;
  /** Stand von `accounts.session_epoch` bei der Anmeldung. */
  epoch: number;
  /** Anzeigename, bereits bereinigt. Geht in die Tickets aus `/api/join`. */
  name: string;
  /** Ablaufzeitpunkt in Millisekunden seit 1970. */
  exp: number;
  /** Bei der Anmeldung geprüfte Activity-Instanz. Geht in die Tickets aus `/api/join`. */
  iid?: string;
  /** Party, nur aus der Entwickler-Anmeldung (bis zum Matchmaking in M6). */
  party?: number;
}

export type SessionVerifyResult =
  { ok: true; claims: SessionClaims } | { ok: false; error: TicketError };

export interface SessionIssueOptions {
  uid: string;
  accountId: number;
  epoch: number;
  name: string;
  secret: string;
  now?: number;
  ttlMs?: number;
  instanceId?: string;
  party?: number;
}

function isAccountId(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 1;
}

function isEpoch(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0 && value <= 0x7fffffff;
}

function sign(payload: string, secret: string): Buffer {
  return createHmac('sha256', secret)
    .update(`heatrush-session-v${SESSION_VERSION}.${payload}`)
    .digest();
}

export function issueSessionToken(options: SessionIssueOptions): string {
  assertSecret(options.secret);
  // Die Typen schützen nur zur Übersetzungszeit: Werte aus der Datenbank oder einer Anfrage
  // werden hier noch einmal geprüft, damit nie ein unsinniges Token signiert wird.
  if (typeof options.uid !== 'string' || options.uid.length === 0 || options.uid.length > 64) {
    throw new Error('Ungültige uid');
  }
  if (!isAccountId(options.accountId)) throw new Error('Ungültiges Konto');
  if (!isEpoch(options.epoch)) throw new Error('Ungültige Epoche');
  const now = options.now ?? Date.now();
  const claims: SessionClaims = {
    uid: options.uid,
    account: options.accountId,
    epoch: options.epoch,
    name: sanitizeDisplayName(options.name),
    exp: now + (options.ttlMs ?? SESSION_TTL_MS),
  };
  if (options.instanceId !== undefined) {
    if (!INSTANCE_ID_PATTERN.test(options.instanceId)) throw new Error('Ungültige Instanz-ID');
    claims.iid = options.instanceId;
  }
  if (options.party !== undefined) {
    if (!isTicketParty(options.party)) throw new Error('Ungültige Party');
    if (options.party !== 0) claims.party = options.party;
  }
  const payload = Buffer.from(JSON.stringify(claims), 'utf8').toString('base64url');
  return `${payload}.${sign(payload, options.secret).toString('base64url')}`;
}

/**
 * Prüft Signatur, Form und Ablauf. Ob `epoch` noch zum Konto passt, prüft der Aufrufer gegen die
 * Datenbank: Nur sie weiß, ob es inzwischen eine neuere Anmeldung gibt.
 */
export function verifySessionToken(
  token: string,
  secret: string,
  now: number = Date.now(),
): SessionVerifyResult {
  assertSecret(secret);
  if (typeof token !== 'string' || token.length > MAX_SESSION_TOKEN_LENGTH) {
    return { ok: false, error: 'malformed' };
  }
  const parts = token.split('.');
  if (parts.length !== 2) return { ok: false, error: 'malformed' };
  const [payload, signature] = parts as [string, string];
  if (payload.length === 0 || signature.length === 0) return { ok: false, error: 'malformed' };

  const expected = sign(payload, secret);
  const given = Buffer.from(signature, 'base64url');
  // Vergleich in konstanter Zeit, damit die Signatur nicht per Zeitmessung erraten werden kann.
  if (given.length !== expected.length || !timingSafeEqual(given, expected)) {
    return { ok: false, error: 'bad_signature' };
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'));
  } catch {
    return { ok: false, error: 'malformed' };
  }
  if (typeof parsed !== 'object' || parsed === null) return { ok: false, error: 'bad_claims' };
  const { uid, account, epoch, name, exp, iid, party } = parsed as Record<string, unknown>;
  if (
    typeof uid !== 'string' ||
    uid.length === 0 ||
    uid.length > 64 ||
    !isAccountId(account) ||
    !isEpoch(epoch) ||
    typeof name !== 'string' ||
    name.length === 0 ||
    name.length > MAX_NAME_LENGTH * 2 ||
    typeof exp !== 'number' ||
    !Number.isFinite(exp) ||
    (iid !== undefined && (typeof iid !== 'string' || !INSTANCE_ID_PATTERN.test(iid))) ||
    (party !== undefined && !isTicketParty(party))
  ) {
    return { ok: false, error: 'bad_claims' };
  }
  if (now >= exp) return { ok: false, error: 'expired' };
  return {
    ok: true,
    claims: {
      uid,
      account,
      epoch,
      name,
      exp,
      ...(iid === undefined ? {} : { iid }),
      ...(party === undefined || party === 0 ? {} : { party }),
    },
  };
}
