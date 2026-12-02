import type { DiscordSDK } from '@discord/embedded-app-sdk';
import { isSide, type Side } from '@heatrush/content';
import { MAX_NAME_CHARS } from '@heatrush/protocol';
import { discordSdk } from './discord';
import { UserError, inDiscord, postJson } from './net';
import { askName } from './ui';

export interface LoginResult {
  /** Einmal-Ticket für den Game-Server. Gilt nur kurz, deshalb vor jedem Verbinden neu holen. */
  ticket: string;
  /** Verbindung zum Discord-Client, null außerhalb von Discord. */
  discord: DiscordSDK | null;
}

let devName: string | undefined;

function readString(body: unknown, key: string): string {
  if (typeof body === 'object' && body !== null) {
    const value = (body as Record<string, unknown>)[key];
    if (typeof value === 'string' && value.length > 0) return value;
  }
  throw new UserError('error.unexpectedResponse');
}

async function discordLogin(side: Side): Promise<LoginResult> {
  const clientId = import.meta.env.VITE_DISCORD_CLIENT_ID;
  if (!clientId) throw new UserError('error.configMissing', { name: 'VITE_DISCORD_CLIENT_ID' });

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
    throw new UserError('error.discordLogin');
  }

  // Unser API-Server tauscht den Code bei Discord ein und stellt das Ticket aus.
  // Die Instanz-ID nennt die laufende Activity. Der Server prüft bei Discord, ob es sie gibt
  // und ob dieser Spieler darin sitzt. Die Seite ist ein Wunsch, der ins Ticket übernommen wird.
  const body = await postJson('/api/token', { code, instance_id: discord.instanceId, side });
  const ticket = readString(body, 'ticket');
  const accessToken = readString(body, 'access_token');

  try {
    // Nötig, damit das SDK weitere Befehle erlaubt. Das Ergebnis wird bewusst verworfen: Wer
    // der Spieler ist, bestimmt allein das Ticket vom eigenen Server. Discord-Daten aus dem
    // Client wären fälschbar und gehen deshalb nie als Identitätsnachweis an unsere Server.
    await discord.commands.authenticate({ access_token: accessToken });
  } catch {
    throw new UserError('error.discordLogin');
  }
  return { ticket, discord };
}

/**
 * Seite aus der Adresse ("?side=police"), nur für den Entwickler-Login. Sie überspringt dort
 * die Seitenwahl, damit automatisierte Tests ohne Dialog starten. null: Der Dialog fragt.
 */
export function devSideFromUrl(): Side | null {
  if (import.meta.env.DEV && !inDiscord()) {
    const side = new URLSearchParams(location.search).get('side');
    if (isSide(side)) return side;
  }
  return null;
}

/**
 * Holt ein frisches Ticket: in Discord über OAuth2, sonst nur in Entwicklungs-Builds.
 *
 * @param side gewünschte Seite. Der API-Server übernimmt sie ins Ticket, der Game-Server liest
 *   sie nur von dort.
 */
export async function login(side: Side): Promise<LoginResult> {
  if (inDiscord()) return discordLogin(side);
  // Vite ersetzt import.meta.env.DEV im Produktions-Build durch false. Der ganze Block
  // (und damit die Anmeldung ohne Discord) verschwindet dann aus dem Bundle.
  if (import.meta.env.DEV) {
    if (devName === undefined) {
      const fromUrl = new URLSearchParams(location.search).get('name')?.trim();
      devName = (fromUrl ? fromUrl : await askName()).slice(0, MAX_NAME_CHARS);
    }
    // "?party=7" stellt Entwickler-Figuren in ein Team (gleiche Seite, gleiche Nummer). Nur so
    // lassen sich Team-Marker und Namen vor M6 im Browser ansehen: In Produktion vergibt allein
    // der API-Server die Party, und /api/token nimmt keine an.
    const party = Number(new URLSearchParams(location.search).get('party') ?? '');
    const body = await postJson('/api/dev-login', {
      name: devName,
      side,
      ...(Number.isInteger(party) && party > 0 && party <= 0xffff ? { party } : {}),
    });
    return { ticket: readString(body, 'ticket'), discord: null };
  }
  throw new UserError('error.discordOnly');
}
