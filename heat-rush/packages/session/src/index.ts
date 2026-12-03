/**
 * Sitzungs-Tickets: Der API-Server stellt sie nach dem Discord-Login aus, der Game-Server
 * prüft sie beim Verbindungsaufbau. Beide teilen ein Geheimnis (SESSION_SECRET).
 *
 * NUR SERVERSEITIG. Dieses Paket darf nie im Client-Bundle landen (ESLint-Regel,
 * Vite-Plugin und CI-Prüfung stellen das sicher).
 */
import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';

/**
 * Version des Ticket-Formats. Sie geht in die Signatur ein: Ein Ticket einer anderen Version
 * hat für diesen Code keine gültige Signatur. Version 2: Der Anspruch `side` ist Pflicht.
 */
export const TICKET_VERSION = 2;
export const MIN_SECRET_LENGTH = 32;
/**
 * Ein Ticket gilt 30 Sekunden. Der Client löst es direkt nach dem Ausstellen ein, mehr Zeit
 * braucht nur, wer es abgefangen hat.
 */
export const DEFAULT_TICKET_TTL_MS = 30_000;
const MAX_NAME_LENGTH = 32;
/** Erlaubte Form einer Activity-Instanz-ID. Sie wird in eine URL eingesetzt. */
export const INSTANCE_ID_PATTERN = /^[A-Za-z0-9_-]{1,128}$/;

/** Seite, auf der ein Spieler die Runde spielt. */
export const TICKET_SIDES = ['crew', 'police'] as const;
export type TicketSide = (typeof TICKET_SIDES)[number];
export const DEFAULT_TICKET_SIDE: TicketSide = 'crew';

export function isTicketSide(value: unknown): value is TicketSide {
  return value === 'crew' || value === 'police';
}

/** Größte Party-Nummer (uint16). 0 heißt: allein, ohne Team. */
export const MAX_TICKET_PARTY = 0xffff;

/** Gültige Party-Nummer: ganze Zahl von 0 bis MAX_TICKET_PARTY. */
export function isTicketParty(value: unknown): value is number {
  return (
    typeof value === 'number' && Number.isInteger(value) && value >= 0 && value <= MAX_TICKET_PARTY
  );
}

export interface TicketClaims {
  /** Discord-User-ID (oder "dev:<name>" im lokalen Entwicklungsmodus). */
  uid: string;
  /** Anzeigename, bereits bereinigt. */
  name: string;
  /** Ablaufzeitpunkt in Millisekunden seit 1970. */
  exp: number;
  /** Einmal-Kennung: Jedes Ticket kann genau einmal eingelöst werden. */
  jti: string;
  /**
   * Seite für diese Sitzung. Der Shard liest sie nur hier, nie aus einer Angabe des Clients an
   * den Game-Server. In M2 übernimmt der API-Server sie aus der Anmeldung, ab M6 vergibt sie
   * das Matchmaking.
   */
  side: TicketSide;
  /**
   * Discord-Activity-Instanz, in der der Spieler sitzt. Vom API-Server bei Discord geprüft.
   * Fehlt im Entwicklermodus und wenn die Instanzprüfung abgeschaltet ist.
   */
  iid?: string;
  /**
   * Party des Spielers (1 bis MAX_TICKET_PARTY). Fehlt der Anspruch, spielt er allein. Ein Team
   * sind Spieler derselben Seite mit derselben Party: Sie sehen einander immer (Fog-of-War).
   * Deshalb steht die Party nur hier: Wer sein Team selbst wählen könnte, bekäme die Positionen
   * fremder Spieler. Bis M6 vergibt sie nur die Entwickler-Anmeldung, danach das Matchmaking.
   */
  party?: number;
}

export type TicketError = 'malformed' | 'bad_signature' | 'expired' | 'bad_claims';

export type VerifyResult = { ok: true; claims: TicketClaims } | { ok: false; error: TicketError };

export function assertSecret(secret: string): void {
  if (secret.length < MIN_SECRET_LENGTH) {
    throw new Error(`SESSION_SECRET muss mindestens ${MIN_SECRET_LENGTH} Zeichen lang sein`);
  }
}

/** Entfernt Steuerzeichen und begrenzt die Länge. Leere Namen werden zu "Spieler". */
export function sanitizeDisplayName(raw: string): string {
  const cleaned = Array.from(raw.normalize('NFKC'))
    .filter((char) => {
      const code = char.codePointAt(0) ?? 0;
      // Steuerzeichen, Zeilenumbrüche und unsichtbare Formatierungszeichen entfernen
      if (code < 0x20 || (code >= 0x7f && code < 0xa0)) return false;
      if (code >= 0x200b && code <= 0x200f) return false;
      if (code >= 0x202a && code <= 0x202e) return false;
      if (code >= 0x2060 && code <= 0x206f) return false;
      if (code === 0xfeff) return false;
      return true;
    })
    .slice(0, MAX_NAME_LENGTH)
    .join('')
    .trim();
  return cleaned.length > 0 ? cleaned : 'Spieler';
}

function sign(payload: string, secret: string): Buffer {
  return createHmac('sha256', secret)
    .update(`heatrush-ticket-v${TICKET_VERSION}.${payload}`)
    .digest();
}

export interface IssueOptions {
  uid: string;
  name: string;
  secret: string;
  now?: number;
  ttlMs?: number;
  /** Geprüfte Activity-Instanz (optional). */
  instanceId?: string;
  /** Seite für diese Sitzung. Standard: 'crew'. */
  side?: TicketSide;
  /** Party (0 oder ohne Angabe: allein). */
  party?: number;
}

export function issueTicket(options: IssueOptions): string {
  assertSecret(options.secret);
  const now = options.now ?? Date.now();
  const side = options.side === undefined ? DEFAULT_TICKET_SIDE : options.side;
  // Die Typen schützen nur zur Übersetzungszeit. Ein Wert aus einer Anfrage kann alles sein.
  if (!isTicketSide(side)) throw new Error('Ungültige Seite');
  const claims: TicketClaims = {
    uid: options.uid,
    name: sanitizeDisplayName(options.name),
    exp: now + (options.ttlMs ?? DEFAULT_TICKET_TTL_MS),
    jti: randomBytes(16).toString('hex'),
    side,
  };
  if (options.instanceId !== undefined) {
    if (!INSTANCE_ID_PATTERN.test(options.instanceId)) throw new Error('Ungültige Instanz-ID');
    claims.iid = options.instanceId;
  }
  if (options.party !== undefined) {
    // Wie bei der Seite: Ein Wert aus einer Anfrage kann alles sein.
    if (!isTicketParty(options.party)) throw new Error('Ungültige Party');
    // 0 heißt allein und steht nicht im Ticket.
    if (options.party !== 0) claims.party = options.party;
  }
  const payload = Buffer.from(JSON.stringify(claims), 'utf8').toString('base64url');
  const signature = sign(payload, options.secret).toString('base64url');
  return `${payload}.${signature}`;
}

export function verifyTicket(
  ticket: string,
  secret: string,
  now: number = Date.now(),
): VerifyResult {
  assertSecret(secret);
  const parts = ticket.split('.');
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
  const { uid, name, exp, jti, iid, side, party } = parsed as Record<string, unknown>;
  if (
    typeof uid !== 'string' ||
    uid.length === 0 ||
    uid.length > 64 ||
    typeof name !== 'string' ||
    name.length === 0 ||
    name.length > MAX_NAME_LENGTH * 2 ||
    typeof exp !== 'number' ||
    !Number.isFinite(exp) ||
    typeof jti !== 'string' ||
    !/^[0-9a-f]{32}$/.test(jti) ||
    !isTicketSide(side) ||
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
      name,
      exp,
      jti,
      side,
      ...(iid === undefined ? {} : { iid }),
      // Party 0 und ein fehlender Anspruch bedeuten dasselbe: allein.
      ...(party === undefined || party === 0 ? {} : { party }),
    },
  };
}

/**
 * Merkt sich eingelöste Tickets bis zu ihrem Ablauf, damit ein mitgeschnittenes Ticket nicht
 * ein zweites Mal benutzt werden kann. Für einen einzelnen Shard-Prozess reicht der
 * Arbeitsspeicher. Bei mehreren Shards kommt diese Liste nach Redis (ab M7).
 */
export class TicketReplayGuard {
  private readonly used = new Map<string, number>();

  constructor(private readonly maxEntries = 100_000) {}

  /** Liefert true, wenn das Ticket zum ersten Mal eingelöst wird. */
  redeem(claims: TicketClaims, now: number = Date.now()): boolean {
    this.prune(now);
    if (this.used.has(claims.jti)) return false;
    if (this.used.size >= this.maxEntries) return false;
    this.used.set(claims.jti, claims.exp);
    return true;
  }

  private prune(now: number): void {
    for (const [jti, exp] of this.used) {
      if (exp <= now) this.used.delete(jti);
    }
  }

  get size(): number {
    return this.used.size;
  }
}

// Sitzungs-Token der API (seit M4). Am Ende, weil es die Prüfungen oben mitbenutzt.
export * from './session-token';
