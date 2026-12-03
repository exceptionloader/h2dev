import type { HttpResponseLike, HttpSend } from './account';
import { msg, type Message, type TextKey, type TextParams } from './i18n';

/**
 * Fehler mit einer Meldung, die dem Spieler direkt angezeigt werden darf. Die Meldung ist ein
 * Schlüssel der Sprachdateien und wird erst beim Anzeigen übersetzt.
 */
export class UserError extends Error {
  readonly text: Message;

  constructor(key: TextKey, params?: TextParams) {
    super(key);
    this.text = msg(key, params);
  }
}

const REQUEST_TIMEOUT_MS = 15_000;

/** Discord hängt beim Start einer Activity immer "frame_id" an die URL des iframes. */
export function inDiscord(): boolean {
  return new URLSearchParams(location.search).has('frame_id');
}

/**
 * Pfad-Präfix für alle Anfragen an unsere Server. In Discord sind nur Anfragen über den Proxy
 * der Activity erlaubt (URL-Mapping), außerhalb liegt alles direkt auf demselben Origin.
 */
export function pathPrefix(): string {
  if (!inDiscord()) return '';
  // "??" statt "||": Ein bewusst leer gesetztes Präfix schaltet den Proxy-Pfad ab.
  return import.meta.env.VITE_PROXY_PREFIX ?? '/.proxy';
}

export function webSocketUrl(): string {
  const scheme = location.protocol === 'https:' ? 'wss' : 'ws';
  return scheme + '://' + location.host + pathPrefix() + '/ws';
}

/**
 * POST mit JSON an den eigenen API-Server. Die Antwort ist ungeprüft (unknown) und muss vom
 * Aufrufer validiert werden. Fehlertexte enthalten nie Teile der Anfrage (Codes, Tokens).
 */
export async function postJson(path: string, body: unknown): Promise<unknown> {
  let response: Response;
  try {
    response = await fetch(pathPrefix() + path, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
      cache: 'no-store',
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
  } catch {
    throw new UserError('error.serverUnreachable');
  }
  if (response.status === 403) throw new UserError('error.useLauncher');
  if (response.status === 429) throw new UserError('error.tooManyLogins');
  if (!response.ok) throw new UserError('error.loginStatus', { status: response.status });
  try {
    return await response.json();
  } catch {
    throw new UserError('error.unexpectedResponse');
  }
}

/**
 * Transport für die Routen mit Sitzung (account.ts): dieselbe Adresse und dieselbe Frist wie die
 * Anmeldung. Wirft bei Netzfehlern, damit eine Schreibanfrage mit demselben Schlüssel wiederholt
 * werden kann. Der Sitzungs-Token steht nur im Header, nie in der Adresse oder in einem Log.
 */
export const browserSend: HttpSend = async (method, path, headers, body) => {
  const response: HttpResponseLike = await fetch(pathPrefix() + path, {
    method,
    headers,
    ...(body === undefined ? {} : { body }),
    cache: 'no-store',
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  });
  return response;
};

/** Neuer Idempotenz-Schlüssel (UUID in Kleinbuchstaben), aus dem Zufall des Browsers. */
export function newIdem(): string {
  return crypto.randomUUID().toLowerCase();
}
