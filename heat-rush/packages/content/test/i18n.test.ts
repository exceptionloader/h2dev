import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import {
  DEFAULT_LOCALE,
  LOCALES,
  SIDES,
  TEXT_KEYS,
  formatText,
  isLocale,
  isTextKey,
  resolveLocale,
  sideNameKey,
  translate,
  type Locale,
  type TextKey,
} from '../src/index';

/** Liest die Dateien roh, damit der Test auch doppelte oder falsch getippte Einträge sieht. */
function readTable(locale: Locale): Record<string, unknown> {
  const url = new URL(`../i18n/${locale}.json`, import.meta.url);
  return JSON.parse(readFileSync(url, 'utf8')) as Record<string, unknown>;
}

function placeholders(text: string): string[] {
  return [...text.matchAll(/\{([A-Za-z0-9_]+)\}/g)].map((match) => match[1]!).sort();
}

describe('Sprachdateien', () => {
  const tables = Object.fromEntries(LOCALES.map((locale) => [locale, readTable(locale)]));

  it('haben in allen Sprachen exakt dieselben Schlüssel', () => {
    const reference = Object.keys(tables.de!).sort();
    expect(reference.length).toBeGreaterThan(0);
    for (const locale of LOCALES) {
      expect(Object.keys(tables[locale]!).sort(), locale).toEqual(reference);
    }
    expect([...TEXT_KEYS].sort()).toEqual(reference);
  });

  it('enthalten nur nicht leere Texte ohne Leerzeichen am Rand', () => {
    for (const locale of LOCALES) {
      for (const [key, value] of Object.entries(tables[locale]!)) {
        expect(typeof value, `${locale}: ${key}`).toBe('string');
        const text = value as string;
        expect(text.trim().length, `${locale}: ${key}`).toBeGreaterThan(0);
        expect(text, `${locale}: ${key}`).toBe(text.trim());
      }
    }
  });

  it('sind flach und benutzen nur Schlüssel der Form bereich.name', () => {
    for (const locale of LOCALES) {
      for (const key of Object.keys(tables[locale]!)) {
        expect(key, locale).toMatch(/^[a-z][a-z0-9]*(\.[a-z][a-zA-Z0-9]*)+$/);
      }
    }
  });

  it('benutzen pro Schlüssel in allen Sprachen dieselben Platzhalter', () => {
    for (const key of Object.keys(tables.de!)) {
      const reference = placeholders(tables.de![key] as string);
      for (const locale of LOCALES) {
        expect(placeholders(tables[locale]![key] as string), `${locale}: ${key}`).toEqual(
          reference,
        );
      }
    }
  });

  it('enthalten keine doppelten Schlüssel (JSON würde den ersten stillschweigend verwerfen)', () => {
    for (const locale of LOCALES) {
      const raw = readFileSync(new URL(`../i18n/${locale}.json`, import.meta.url), 'utf8');
      const keys = [...raw.matchAll(/^\s*"([^"]+)"\s*:/gm)].map((match) => match[1]!);
      expect(new Set(keys).size, locale).toBe(keys.length);
      expect(keys.length, locale).toBe(Object.keys(tables[locale]!).length);
    }
  });

  it('kennen Waffen, Seiten, Status und Trefferzonen', () => {
    const required = [
      ...['pistol', 'smg', 'shotgun', 'rifle', 'taser'].map((name) => `weapon.${name}`),
      ...SIDES.map((side) => `side.${side}`),
      ...['alive', 'dead', 'stunned', 'surrendering', 'surrendered', 'cuffed', 'jailed'].map(
        (name) => `status.${name}`,
      ),
      ...['head', 'torso', 'legs'].map((name) => `zone.${name}`),
    ];
    for (const key of required) {
      expect(isTextKey(key), key).toBe(true);
    }
  });

  it('schreiben deutsche Texte mit echten Umlauten', () => {
    expect(tables.de!['status.stunned']).toBe('Betäubt');
    for (const locale of LOCALES) {
      for (const [key, value] of Object.entries(tables[locale]!)) {
        // Kaputte Kodierung (Ersatzzeichen) und HTML-Schreibweisen wie &auml; sind Fehler.
        expect(value as string, `${locale}: ${key}`).not.toMatch(/\uFFFD|&[a-zA-Z]+;|&#\d+;/);
      }
    }
  });
});

describe('translate', () => {
  it('liefert den Text in der gewünschten Sprache', () => {
    expect(translate('de', 'weapon.shotgun')).toBe('Schrotflinte');
    expect(translate('en', 'weapon.shotgun')).toBe('Shotgun');
    expect(translate('de', 'side.police')).toBe('Polizei');
    expect(translate('en', 'status.dead')).toBe('Knocked out');
  });

  it('liefert für jeden Schlüssel in jeder Sprache einen Text', () => {
    for (const locale of LOCALES) {
      for (const key of TEXT_KEYS) {
        const text = translate(locale, key);
        expect(text.length, `${locale}: ${key}`).toBeGreaterThan(0);
        expect(text, `${locale}: ${key}`).not.toBe(key);
      }
    }
  });

  it('fällt bei unbekannter Sprache auf die Standardsprache zurück', () => {
    expect(translate('fr' as Locale, 'side.police')).toBe(translate(DEFAULT_LOCALE, 'side.police'));
    expect(translate('__proto__' as Locale, 'side.police')).toBe(
      translate(DEFAULT_LOCALE, 'side.police'),
    );
  });

  it('gibt bei unbekanntem Schlüssel den Schlüssel zurück und stürzt nicht ab', () => {
    expect(translate('de', 'gibt.es.nicht' as TextKey)).toBe('gibt.es.nicht');
    // Eigenschaften von Object.prototype sind keine Texte.
    expect(translate('de', 'constructor' as TextKey)).toBe('constructor');
    expect(translate('de', 'toString' as TextKey)).toBe('toString');
    expect(translate('de', '__proto__' as TextKey)).toBe('__proto__');
  });

  it('liefert den Namen jeder Seite', () => {
    expect(translate('de', sideNameKey('crew'))).toBe('Crew');
    expect(translate('de', sideNameKey('police'))).toBe('Polizei');
    expect(translate('en', sideNameKey('police'))).toBe('Police');
  });
});

describe('formatText', () => {
  it('setzt Platzhalter ein, auch mehrfach und mit Zahlen', () => {
    expect(formatText('{name} hat {count} Treffer', { name: 'Mara', count: 3 })).toBe(
      'Mara hat 3 Treffer',
    );
    expect(formatText('{a}{a}-{b}', { a: 'x', b: 'y' })).toBe('xx-y');
  });

  it('lässt Texte ohne Platzhalter und ohne Werte unverändert', () => {
    expect(formatText('Polizei')).toBe('Polizei');
    expect(formatText('Polizei', {})).toBe('Polizei');
    expect(formatText('{name}')).toBe('{name}');
  });

  it('lässt fehlende Platzhalter sichtbar stehen', () => {
    expect(formatText('Hallo {name}, {rest}', { name: 'Mara' })).toBe('Hallo Mara, {rest}');
  });

  it('ersetzt nicht ein zweites Mal: Platzhalter in einem Wert bleiben wörtlich (feindliche Namen)', () => {
    expect(formatText('{name} gegen {other}', { name: '{other}', other: 'Polizei' })).toBe(
      '{other} gegen Polizei',
    );
    // Sonderzeichen der Ersetzung ($&, $1) dürfen nichts auslösen.
    expect(formatText('Hallo {name}', { name: '$& $1 $$' })).toBe('Hallo $& $1 $$');
  });

  it('liest keine geerbten Eigenschaften als Werte', () => {
    expect(formatText('{constructor} {toString} {__proto__}', {})).toBe(
      '{constructor} {toString} {__proto__}',
    );
  });

  it('wandelt nichts in HTML um', () => {
    expect(formatText('{name}', { name: '<img src=x onerror=alert(1)>' })).toBe(
      '<img src=x onerror=alert(1)>',
    );
  });
});

describe('Sprachwahl', () => {
  it('erkennt die unterstützten Sprachen', () => {
    expect(isLocale('de')).toBe(true);
    expect(isLocale('en')).toBe(true);
    expect(isLocale('fr')).toBe(false);
    expect(isLocale('DE')).toBe(false);
    expect(isLocale(undefined)).toBe(false);
    expect(isLocale(1)).toBe(false);
  });

  it('bildet Angaben von Discord und Browser auf eine Sprache ab', () => {
    expect(resolveLocale('de')).toBe('de');
    expect(resolveLocale('de-AT')).toBe('de');
    expect(resolveLocale('de_CH')).toBe('de');
    expect(resolveLocale(' DE-de ')).toBe('de');
    expect(resolveLocale('en-US')).toBe('en');
    expect(resolveLocale('en-GB')).toBe('en');
  });

  it('nimmt für alles andere die Standardsprache', () => {
    for (const tag of ['fr', 'pt-BR', '', 'deutsch', 'x'.repeat(10_000), '__proto__']) {
      expect(resolveLocale(tag), tag.slice(0, 20)).toBe(DEFAULT_LOCALE);
    }
    for (const tag of [undefined, null, 42, {}, ['de']]) {
      expect(resolveLocale(tag)).toBe(DEFAULT_LOCALE);
    }
  });

  it('erkennt nur echte Schlüssel als Schlüssel', () => {
    expect(isTextKey('weapon.pistol')).toBe(true);
    expect(isTextKey('weapon.bazooka')).toBe(false);
    expect(isTextKey('constructor')).toBe(false);
    expect(isTextKey('__proto__')).toBe(false);
    expect(isTextKey(undefined)).toBe(false);
    expect(isTextKey(7)).toBe(false);
  });
});
