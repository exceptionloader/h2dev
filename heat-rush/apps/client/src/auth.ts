import { DiscordSDK } from '@discord/embedded-app-sdk';
import { MAX_NAME_CHARS } from '@heatrush/protocol';
import { UserError, inDiscord, postJson } from './net';
import { askName } from './ui';

export interface LoginResult {
  /** Einmal-Ticket für den Game-Server. Gilt nur kurz, deshalb vor jedem Verbinden neu holen. */
  ticket: string;
}

export const DISCORD_ONLY_TEXT = 'Bitte starte HEAT RUSH in Discord.';
const SDK_READY_TIMEOUT_MS = 15_000;

let sdk: DiscordSDK | undefined;
let devName: string | undefined;

function readString(body: unknown, key: string): string {
  if (typeof body === 'object' && body !== null) {
    const value = (body as Record<string, unknown>)[key];
    if (typeof value === 'string' && value.length > 0) return value;
  }
  throw new UserError('Unerwartete Antwort vom Server.');
}

async function discordSdk(clientId: string): Promise<DiscordSDK> {
  if (sdk) return sdk;
  const created = new DiscordSDK(clientId);
  // ready() antwortet nie, wenn die Seite nicht wirklich in Discord läuft.
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error('timeout')), SDK_READY_TIMEOUT_MS);
  });
  try {
    await Promise.race([created.ready(), timeout]);
  } finally {
    clearTimeout(timer);
  }
  sdk = created;
  return created;
}

async function discordLogin(): Promise<LoginResult> {
  const clientId = import.meta.env.VITE_DISCORD_CLIENT_ID;
  if (!clientId) throw new UserError('Konfigurationsfehler: VITE_DISCORD_CLIENT_ID fehlt.');

  let discord: DiscordSDK;
  let code: string;
  try {
    discord = await discordSdk(clientId);
    ({ code } = await discord.commands.authorize({
      client_id: clientId,
      response_type: 'code',
      state: '',
      prompt: 'none',
      scope: ['identify'],
    }));
  } catch {
    // Den Fehler nicht ausgeben: Er soll nie Anmeldedaten in die Konsole tragen.
    throw new UserError('Die Anmeldung bei Discord ist fehlgeschlagen.');
  }

  // Unser API-Server tauscht den Code bei Discord ein und stellt das Ticket aus.
  // Die Instanz-ID nennt die laufende Activity. Der Server prüft bei Discord, ob es sie gibt
  // und ob dieser Spieler darin sitzt.
  const body = await postJson('/api/token', { code, instance_id: discord.instanceId });
  const ticket = readString(body, 'ticket');
  const accessToken = readString(body, 'access_token');

  try {
    // Nötig, damit das SDK weitere Befehle erlaubt. Das Ergebnis wird bewusst verworfen: Wer
    // der Spieler ist, bestimmt allein das Ticket vom eigenen Server. Discord-Daten aus dem
    // Client wären fälschbar und gehen deshalb nie als Identitätsnachweis an unsere Server.
    await discord.commands.authenticate({ access_token: accessToken });
  } catch {
    throw new UserError('Die Anmeldung bei Discord ist fehlgeschlagen.');
  }
  return { ticket };
}

/** Holt ein frisches Ticket: in Discord über OAuth2, sonst nur in Entwicklungs-Builds. */
export async function login(): Promise<LoginResult> {
  if (inDiscord()) return discordLogin();
  // Vite ersetzt import.meta.env.DEV im Produktions-Build durch false. Der ganze Block
  // (und damit die Anmeldung ohne Discord) verschwindet dann aus dem Bundle.
  if (import.meta.env.DEV) {
    const params = new URLSearchParams(location.search);
    if (devName === undefined) {
      const fromUrl = params.get('name')?.trim();
      devName = (fromUrl ? fromUrl : await askName()).slice(0, MAX_NAME_CHARS);
    }
    // Seite über "?side=police" wählen, sonst Crew. Die Auswahl im Spiel kommt mit M2.
    const side = params.get('side') === 'police' ? 'police' : 'crew';
    const body = await postJson('/api/dev-login', { name: devName, side });
    return { ticket: readString(body, 'ticket') };
  }
  throw new UserError(DISCORD_ONLY_TEXT);
}
