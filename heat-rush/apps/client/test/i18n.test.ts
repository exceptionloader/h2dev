import { readFileSync } from 'node:fs';
import { LOCALES, TEXT_KEYS } from '@heatrush/content';
import { afterEach, describe, expect, it } from 'vitest';
import { getLocale, msg, onLocaleChange, pickLocale, setLocale, t, tm } from '../src/i18n';
import {
  clientSources,
  htmlTexts,
  looksLikeText,
  missingKeys,
  readTable,
  scanSources,
} from './text-scan';

/** Schlüssel mit diesen Anfängen gehören dem Client. Jeder davon muss im Client benutzt sein. */
const CLIENT_PREFIXES = [
  'action.',
  'combat.',
  'debug.',
  'device.',
  'error.',
  'hud.',
  'key.',
  'kick.',
  'settings.',
  'touch.',
  'ui.',
];
const CLIENT_KEYS = ['side.choose', 'side.crewHint', 'side.policeHint'];

const tables = Object.fromEntries(LOCALES.map((locale) => [locale, readTable(locale)]));

describe('Texte im Client', () => {
  const scan = scanSources(clientSources());

  it('findet die Schlüssel im Quelltext überhaupt', () => {
    // Schutz gegen eine Prüfung, die nichts mehr sieht (z. B. nach einem Umbau der Ordner).
    expect(scan.keys.size).toBeGreaterThan(80);
    expect(scan.keys.has('ui.connecting')).toBe(true);
    expect(scan.keys.has('kick.serverFull')).toBe(true);
  });

  it('benutzt nur Schlüssel, die es in beiden Sprachdateien gibt', () => {
    expect(missingKeys(scan.keys, tables)).toEqual([]);
  });

  it('enthält keinen festen Text für den Spieler', () => {
    expect(scan.literals).toEqual([]);
  });

  it('hat auch in index.html keinen festen Text', () => {
    const html = readFileSync(new URL('../index.html', import.meta.url), 'utf8');
    expect(htmlTexts(html)).toEqual([]);
  });

  it('benutzt jeden Schlüssel, der dem Client gehört (keine Leichen in den Sprachdateien)', () => {
    const unused = TEXT_KEYS.filter(
      (key) =>
        (CLIENT_PREFIXES.some((prefix) => key.startsWith(prefix)) || CLIENT_KEYS.includes(key)) &&
        !scan.keys.has(key),
    );
    expect(unused).toEqual([]);
  });
});

describe('Prüfung der Texte selbst', () => {
  const scanText = (text: string) => scanSources([{ name: 'fall.ts', text }]);

  it('meldet einen Schlüssel, der in beiden Dateien fehlt', () => {
    const scan = scanText("show(t('gibt.es.nicht'));");
    expect(missingKeys(scan.keys, tables)).toEqual([
      'fall.ts:1: "gibt.es.nicht" fehlt in de.json',
      'fall.ts:1: "gibt.es.nicht" fehlt in en.json',
    ]);
  });

  it('meldet einen Schlüssel, der nur in einer Datei fehlt', () => {
    const scan = scanText("const a = msg('nur.deutsch');\nthrow new UserError('nur.englisch');");
    const fake = { de: { 'nur.deutsch': 'x' }, en: { 'nur.englisch': 'x' } };
    expect(missingKeys(scan.keys, fake)).toEqual([
      'fall.ts:1: "nur.deutsch" fehlt in en.json',
      'fall.ts:2: "nur.englisch" fehlt in de.json',
    ]);
  });

  it('findet Schlüssel auch in Tabellen und Bedingungen', () => {
    const scan = scanText(
      "const KEYS = { a: 'tabelle.eins' };\nt(ok ? 'bedingung.ja' : 'bedingung.nein');",
    );
    expect([...scan.keys.keys()].sort()).toEqual([
      'bedingung.ja',
      'bedingung.nein',
      'tabelle.eins',
    ]);
  });

  it('meldet t() mit einem Text statt einem Schlüssel', () => {
    const scan = scanText("t('Hallo');");
    expect(missingKeys(scan.keys, tables)).toHaveLength(2);
  });

  it('meldet feste Texte im Code', () => {
    const scan = scanText(
      [
        "element.textContent = 'Starten';",
        "input.placeholder = 'Dein Name';",
        "element.setAttribute('aria-label', 'Schließen');",
        "show('Verbinde ...');",
        "const reason = 'Der Server ist voll.';",
        'const text = `Fehler ${code} beim Laden.`;',
      ].join('\n'),
    );
    // Manche Zeilen fallen doppelt auf (Zuweisung an ein Textfeld und Inhalt des Literals).
    const lines = new Set(scan.literals.map((entry) => entry.split(':')[1]));
    expect([...lines]).toEqual(['1', '2', '3', '4', '5', '6']);
  });

  it('lässt technische Namen, Klassen und Entwickler-Fehler in Ruhe', () => {
    const scan = scanText(
      [
        "import { a } from './modul';",
        "const codes = ['ShiftLeft', 'KeyW', 'Mouse0', 'WheelUp', 'Space'];",
        "const button = el('div', `touch-button touch-${name}`);",
        "context.font = 'bold 54px sans-serif';",
        "path.setAttribute('d', 'M12 2 22 12 12 22 2 12Z M7 10.5h10v3H7Z');",
        "svg.setAttribute('aria-hidden', 'true');",
        "throw new Error('Element fehlt in index.html. Bitte prüfen.');",
        'element.textContent = String(count);',
      ].join('\n'),
    );
    expect(scan.literals).toEqual([]);
    expect(scan.keys.size).toBe(0);
  });

  it('erkennt Sätze und Beschriftungen', () => {
    for (const text of ['Dein Name', 'Verbinde ...', 'Schließen', 'nicht erreichbar.', 'Aus: x']) {
      expect(looksLikeText(text), text).toBe(true);
    }
    for (const text of ['ShiftLeft', 'hud-side', 'aria-label', 'M12 2Z', '', '0 0 24 24', 'F3']) {
      expect(looksLikeText(text), text).toBe(false);
    }
  });

  it('liest Text aus HTML, aber nicht aus Kommentaren, Tags und dem Titel', () => {
    const html =
      '<html><head><title>HEAT RUSH</title></head><body><!-- Hinweis --><p id="a"></p>' +
      '<button>Neu verbinden</button><h1>HEAT RUSH</h1></body></html>';
    expect(htmlTexts(html)).toEqual(['Neu verbinden']);
  });
});

describe('Sprachwahl im Client', () => {
  afterEach(() => setLocale('en'));

  it('übersetzt in die gewählte Sprache', () => {
    setLocale('de');
    expect(getLocale()).toBe('de');
    expect(t('ui.reconnect')).toBe('Neu verbinden');
    expect(t('error.loginStatus', { status: 503 })).toBe('Anmeldung fehlgeschlagen (Fehler 503).');
    setLocale('en');
    expect(t('ui.reconnect')).toBe('Reconnect');
    expect(tm(msg('action.slot', { number: 2 }))).toBe('Weapon 2');
  });

  it('meldet einen Wechsel genau einmal und nur bei einer Änderung', () => {
    setLocale('en');
    const seen: string[] = [];
    const stop = onLocaleChange((locale) => seen.push(locale));
    setLocale('de');
    setLocale('de');
    setLocale('en');
    stop();
    setLocale('de');
    expect(seen).toEqual(['de', 'en']);
  });

  it('nimmt keine unbekannte Sprache an', () => {
    setLocale('de');
    setLocale('fr' as never);
    setLocale('__proto__' as never);
    expect(getLocale()).toBe('de');
  });

  it('wählt erst die eigene Einstellung, dann Discord, dann den Browser', () => {
    expect(pickLocale('de', 'en-US', 'en')).toBe('de');
    expect(pickLocale(null, 'de', 'en-US')).toBe('de');
    expect(pickLocale(null, 'en-GB', 'de-DE')).toBe('en');
    expect(pickLocale(null, null, 'de-AT')).toBe('de');
    // Discord nennt eine Sprache, die es bei uns nicht gibt: Standardsprache, nicht der Browser.
    expect(pickLocale(null, 'fr', 'de')).toBe('en');
  });

  it('übersteht beliebige Angaben von außen', () => {
    expect(pickLocale('xx', '', 'de')).toBe('de');
    expect(pickLocale(undefined, undefined, undefined)).toBe('en');
    expect(pickLocale({}, 42, ['de'])).toBe('en');
    expect(pickLocale('__proto__', '   ', 'x'.repeat(5000))).toBe('en');
  });

  it('hat für jeden Text beider Sprachen einen Inhalt', () => {
    for (const locale of LOCALES) {
      setLocale(locale);
      for (const key of TEXT_KEYS) expect(t(key), `${locale}: ${key}`).not.toBe(key);
    }
  });
});
