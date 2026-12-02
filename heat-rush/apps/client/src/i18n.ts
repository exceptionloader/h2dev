import {
  DEFAULT_LOCALE,
  isLocale,
  resolveLocale,
  translate,
  type Locale,
  type TextKey,
  type TextParams,
} from '@heatrush/content';

export type { Locale, TextKey, TextParams };

/**
 * Ein Text, der erst beim Anzeigen übersetzt wird. Wer eine Meldung so weiterreicht (statt als
 * fertigen Satz), dessen Anzeige folgt einem Sprachwechsel.
 */
export interface Message {
  readonly key: TextKey;
  readonly params?: TextParams;
}

export function msg(key: TextKey, params?: TextParams): Message {
  return params === undefined ? { key } : { key, params };
}

let current: Locale = DEFAULT_LOCALE;
const listeners = new Set<(locale: Locale) => void>();

/**
 * Text zu einem Schlüssel in der aktuellen Sprache. Das Ergebnis ist reiner Text und wird nur
 * über textContent oder auf eine Canvas gesetzt, nie als HTML: Werte können von anderen Spielern
 * stammen (Namen).
 */
export function t(key: TextKey, params?: TextParams): string {
  return translate(current, key, params);
}

export function tm(message: Message): string {
  return translate(current, message.key, message.params);
}

export function getLocale(): Locale {
  return current;
}

export function setLocale(locale: Locale): void {
  if (!isLocale(locale) || locale === current) return;
  current = locale;
  // Kopie: Ein Zuhörer darf sich beim Aufruf selbst abmelden.
  for (const listener of [...listeners]) listener(locale);
}

/** Meldet jeden Sprachwechsel. Liefert die Funktion zum Abmelden. */
export function onLocaleChange(listener: (locale: Locale) => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

/**
 * Welche Sprache gilt. Reihenfolge: eigene Wahl aus den Einstellungen, dann die Sprache des
 * Discord-Clients (SDK-Befehl userSettingsGetLocale), dann die des Browsers. Alle drei Angaben
 * kommen von außen und können beliebig sein. Unbekanntes ergibt die Standardsprache.
 */
export function pickLocale(chosen: unknown, discordTag: unknown, browserTag: unknown): Locale {
  if (isLocale(chosen)) return chosen;
  if (typeof discordTag === 'string' && discordTag.trim().length > 0) {
    return resolveLocale(discordTag);
  }
  return resolveLocale(browserTag);
}
