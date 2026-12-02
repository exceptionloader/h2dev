/** Fehler mit einem deutschen Text, der dem Spieler direkt angezeigt werden darf. */
export class UserError extends Error {}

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
    throw new UserError('Der Server ist nicht erreichbar.');
  }
  if (response.status === 403) {
    throw new UserError('Bitte starte HEAT RUSH über den App Launcher in Discord.');
  }
  if (response.status === 429) {
    throw new UserError('Zu viele Anmeldeversuche. Bitte warte einen Moment.');
  }
  if (!response.ok) throw new UserError(`Anmeldung fehlgeschlagen (Fehler ${response.status}).`);
  try {
    return await response.json();
  } catch {
    throw new UserError('Unerwartete Antwort vom Server.');
  }
}
