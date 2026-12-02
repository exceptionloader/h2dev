import { Common, DiscordSDK, Platform } from '@discord/embedded-app-sdk';

const SDK_READY_TIMEOUT_MS = 15_000;

let sdk: DiscordSDK | undefined;

/** Verbindet sich einmal mit dem Discord-Client. Wirft, wenn Discord nicht antwortet. */
export async function discordSdk(clientId: string): Promise<DiscordSDK> {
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

/**
 * Sprache des Discord-Clients (SDK-Befehl userSettingsGetLocale), zum Beispiel "de" oder
 * "en-US". null, wenn Discord sie nicht nennt (etwa vor der Anmeldung). Dann gilt die Sprache
 * des Browsers.
 */
export async function discordLocale(discord: DiscordSDK): Promise<string | null> {
  try {
    const result: unknown = await discord.commands.userSettingsGetLocale();
    if (typeof result === 'object' && result !== null) {
      const locale = (result as Record<string, unknown>).locale;
      if (typeof locale === 'string' && locale.length > 0) return locale;
    }
  } catch {
    // Ohne Antwort bleibt die Sprache des Browsers.
  }
  return null;
}

/**
 * Hält die Activity auf dem Handy im Querformat (SDK-Befehl setOrientationLockState, Prompt 6a).
 * Auf dem Desktop passiert nichts. Liefert, ob die Sperre gesetzt wurde.
 */
export async function lockLandscape(discord: DiscordSDK): Promise<boolean> {
  if (discord.platform !== Platform.MOBILE) return false;
  const landscape = Common.OrientationLockStateTypeObject.LANDSCAPE;
  try {
    await discord.commands.setOrientationLockState({
      lock_state: landscape,
      picture_in_picture_lock_state: landscape,
      grid_lock_state: landscape,
    });
    return true;
  } catch {
    // Ohne Sperre bittet die Oberfläche selbst darum, das Gerät zu drehen (style.css).
    return false;
  }
}
