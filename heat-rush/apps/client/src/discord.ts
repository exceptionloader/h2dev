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

/**
 * Bittet Discord um Hardware-Beschleunigung (docs/design/M5.md 6), einmal nach ready(). Ältere
 * Clients und das Web kennen den Befehl nicht und antworten mit INVALID_COMMAND: Das Spiel läuft
 * dann einfach so weiter.
 */
export async function encourageHardware(discord: DiscordSDK): Promise<boolean> {
  try {
    const result: unknown = await discord.commands.encourageHardwareAcceleration();
    if (typeof result === 'object' && result !== null) {
      return (result as Record<string, unknown>).enabled === true;
    }
  } catch {
    // INVALID_COMMAND oder keine Antwort: kein Fehler für den Spieler.
  }
  return false;
}

export interface DeviceWatch {
  /** Hitze-Stufe 0..3 (-1: unbekannt). Ab 2 schaltet die Qualität eine Stufe zurück. */
  thermal: (state: number) => void;
  /** true: Bild-im-Bild. Dann reichen 10 Bilder pro Sekunde. */
  pictureInPicture: (on: boolean) => void;
}

/**
 * Hört auf Hitze (THERMAL_STATE_UPDATE) und Ansicht (ACTIVITY_LAYOUT_MODE_UPDATE). Beides ist
 * nur ein Hinweis: Fehlt die Unterstützung, bleibt die gewählte Qualität.
 */
export async function watchDevice(discord: DiscordSDK, watch: DeviceWatch): Promise<void> {
  try {
    await discord.subscribe('THERMAL_STATE_UPDATE', (event) => watch.thermal(event.thermal_state));
  } catch {
    // Desktop und Web melden keine Hitze.
  }
  try {
    await discord.subscribe('ACTIVITY_LAYOUT_MODE_UPDATE', (event) =>
      watch.pictureInPicture(event.layout_mode === Common.LayoutModeTypeObject.PIP),
    );
  } catch {
    // Ohne Meldung gilt die volle Bildrate.
  }
}
