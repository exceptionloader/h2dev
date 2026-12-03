/**
 * Texte der Oberfläche. Kein Text steht fest im Code: Alles kommt aus `i18n/de.json` und
 * `i18n/en.json` (flache Tabelle Schlüssel -> Text). Beide Dateien haben exakt dieselben
 * Schlüssel, das prüft ein Test.
 *
 * Die Texte sind nicht geheim und laufen auf Client und Server.
 */
import de from '../i18n/de.json';
import en from '../i18n/en.json';
import type { Side } from './level';

export type Locale = 'de' | 'en';
export const LOCALES: readonly Locale[] = ['de', 'en'];
/** Gilt für alle Sprachen, für die es keine Datei gibt. */
export const DEFAULT_LOCALE: Locale = 'en';

/** Jeder Schlüssel aus den Sprachdateien. Ein Tippfehler fällt so schon beim Übersetzen auf. */
export type TextKey = keyof typeof de;
export type TextParams = Readonly<Record<string, string | number>>;

// Fehlt in en ein Schlüssel, bricht hier schon die Typprüfung. Überzählige findet der Test.
const TABLES: Readonly<Record<Locale, Readonly<Record<TextKey, string>>>> = { de, en };

export const TEXT_KEYS: readonly TextKey[] = Object.freeze(Object.keys(de) as TextKey[]);

export function isLocale(value: unknown): value is Locale {
  return value === 'de' || value === 'en';
}

export function isTextKey(value: unknown): value is TextKey {
  // hasOwn statt `in`: 'constructor' oder '__proto__' sind keine Texte.
  return typeof value === 'string' && Object.hasOwn(de, value);
}

/**
 * Wählt die Sprache zu einer Angabe wie `de`, `de-AT` oder `en-US` (Discord, Browser).
 * Die Angabe kommt von außen und kann beliebig sein. Unbekanntes ergibt DEFAULT_LOCALE.
 */
export function resolveLocale(tag: unknown): Locale {
  if (typeof tag !== 'string') return DEFAULT_LOCALE;
  const language = tag.trim().toLowerCase().split(/[-_]/, 1)[0];
  return isLocale(language) ? language : DEFAULT_LOCALE;
}

const PLACEHOLDER = /\{([A-Za-z0-9_]+)\}/g;

/**
 * Setzt `{name}`-Platzhalter ein. Jeder Platzhalter wird genau einmal ersetzt: Steht in einem
 * Wert selbst `{...}` (zum Beispiel in einem Spielernamen), bleibt das wörtlich stehen.
 * Fehlt ein Wert, bleibt der Platzhalter sichtbar, damit der Fehler auffällt.
 *
 * Das Ergebnis ist reiner Text. Wer es anzeigt, setzt es als Text ein, nie als HTML.
 */
export function formatText(template: string, params?: TextParams): string {
  if (!params) return template;
  return template.replace(PLACEHOLDER, (placeholder, name: string) => {
    if (!Object.hasOwn(params, name)) return placeholder;
    return String(params[name]);
  });
}

/**
 * Liefert den Text zu einem Schlüssel. Unbekannte Sprachen fallen auf DEFAULT_LOCALE zurück,
 * unbekannte Schlüssel ergeben den Schlüssel selbst (beides kann nur über Typ-Umgehung oder
 * Daten von außen passieren und darf die Oberfläche nicht abstürzen lassen).
 */
export function translate(locale: Locale, key: TextKey, params?: TextParams): string {
  const table = Object.hasOwn(TABLES, locale) ? TABLES[locale] : TABLES[DEFAULT_LOCALE];
  const template: unknown = Object.hasOwn(table, key) ? table[key] : undefined;
  return formatText(typeof template === 'string' ? template : String(key), params);
}

/** Schlüssel für den Namen einer Seite. */
export function sideNameKey(side: Side): TextKey {
  return side === 'police' ? 'side.police' : 'side.crew';
}
