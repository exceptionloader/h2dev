import { describe, expect, it } from 'vitest';
import { DEFAULT_BINDINGS, rebind } from '../src/bindings';
import {
  DEFAULT_SETTINGS,
  SENSITIVITY_MAX,
  SENSITIVITY_MIN,
  SETTINGS_KEY,
  SettingsStore,
  parseSettings,
  sanitizeSettings,
} from '../src/settings';
import { safeStore, type KeyValueStore } from '../src/storage';

class MemoryStore implements KeyValueStore {
  readonly data = new Map<string, string>();

  get(key: string): string | null {
    return this.data.get(key) ?? null;
  }

  set(key: string, value: string): void {
    this.data.set(key, value);
  }
}

describe('Einstellungen lesen', () => {
  it('liefert ohne gespeicherte Daten die Standardwerte', () => {
    expect(parseSettings(null)).toEqual(DEFAULT_SETTINGS);
    expect(DEFAULT_SETTINGS.locale).toBeNull();
    expect(DEFAULT_SETTINGS.textSize).toBe(1);
    expect(DEFAULT_SETTINGS.screenShake).toBe(true);
  });

  it('übersteht kaputte und fremde Inhalte', () => {
    for (const raw of ['', '{', 'null', '[]', '"text"', '42', '{"locale":{}}', 'x'.repeat(9000)]) {
      expect(parseSettings(raw), raw.slice(0, 20)).toEqual(DEFAULT_SETTINGS);
    }
  });

  it('übernimmt gültige Felder und ersetzt nur die ungültigen', () => {
    const parsed = parseSettings(
      JSON.stringify({ locale: 'de', textSize: 7, sensitivity: 1.5, screenShake: 'nein' }),
    );
    expect(parsed.locale).toBe('de');
    expect(parsed.textSize).toBe(DEFAULT_SETTINGS.textSize);
    expect(parsed.sensitivity).toBeCloseTo(1.5);
    expect(parsed.screenShake).toBe(true);
    expect(parsed.bindings).toEqual(DEFAULT_BINDINGS);
  });

  it('kennt nur die Grafik-Profile und sonst "auto" (seit M5)', () => {
    expect(DEFAULT_SETTINGS.quality).toBe('auto');
    for (const choice of ['auto', 'low', 'medium', 'high'] as const) {
      expect(sanitizeSettings({ quality: choice }).quality).toBe(choice);
    }
    for (const value of ['ultra', 'LOW', 2, null, {}, '__proto__']) {
      expect(sanitizeSettings({ quality: value }).quality, String(value)).toBe('auto');
    }
  });

  it('begrenzt die Empfindlichkeit', () => {
    expect(sanitizeSettings({ sensitivity: 99 }).sensitivity).toBeCloseTo(SENSITIVITY_MAX);
    expect(sanitizeSettings({ sensitivity: -5 }).sensitivity).toBeCloseTo(SENSITIVITY_MIN);
    expect(sanitizeSettings({ sensitivity: Number.NaN }).sensitivity).toBe(1);
    expect(sanitizeSettings({ sensitivity: Infinity }).sensitivity).toBe(1);
    expect(sanitizeSettings({ sensitivity: '2' }).sensitivity).toBe(1);
  });

  it('kennt nur die drei Schriftgrößen und nur unsere Sprachen', () => {
    expect(sanitizeSettings({ textSize: 0 }).textSize).toBe(0);
    expect(sanitizeSettings({ textSize: 2 }).textSize).toBe(2);
    expect(sanitizeSettings({ textSize: 1.5 }).textSize).toBe(1);
    expect(sanitizeSettings({ locale: 'fr' }).locale).toBeNull();
    expect(sanitizeSettings({ locale: 'DE' }).locale).toBeNull();
  });

  it('liest keine geerbten Eigenschaften', () => {
    expect(sanitizeSettings(Object.create({ locale: 'de', textSize: 2 }))).toEqual(
      DEFAULT_SETTINGS,
    );
  });
});

describe('Einstellungen speichern', () => {
  it('merkt sich Sprache, Tasten und Schriftgröße über einen Neustart', () => {
    const memory = new MemoryStore();
    const first = new SettingsStore(memory);
    first.update({ locale: 'de' });
    first.update({ bindings: rebind(first.current.bindings, 'reload', 0, 'KeyT') });
    first.update({ textSize: 2, sensitivity: 0.5, screenShake: false });

    const second = new SettingsStore(memory);
    expect(second.current.locale).toBe('de');
    expect(second.current.bindings.reload).toEqual(['KeyT']);
    expect(second.current.textSize).toBe(2);
    expect(second.current.sensitivity).toBeCloseTo(0.5);
    expect(second.current.screenShake).toBe(false);
    expect(memory.data.has(SETTINGS_KEY)).toBe(true);
  });

  it('meldet Änderungen und hört nach dem Abmelden auf', () => {
    const store = new SettingsStore(new MemoryStore());
    const seen: number[] = [];
    const stop = store.subscribe((settings) => seen.push(settings.textSize));
    store.update({ textSize: 0 });
    stop();
    store.update({ textSize: 2 });
    expect(seen).toEqual([0]);
  });

  it('prüft auch Änderungen aus dem eigenen Code', () => {
    const store = new SettingsStore(new MemoryStore());
    store.update({ textSize: 9 as never, sensitivity: 1000, locale: 'xx' as never });
    expect(store.current.textSize).toBe(1);
    expect(store.current.sensitivity).toBeCloseTo(SENSITIVITY_MAX);
    expect(store.current.locale).toBeNull();
  });

  it('läuft ohne Speicher: Lesen und Schreiben dürfen werfen', () => {
    const broken = safeStore(() => {
      throw new DOMException('gesperrt', 'SecurityError');
    });
    expect(broken.get(SETTINGS_KEY)).toBeNull();
    const store = new SettingsStore(broken);
    expect(store.current).toEqual(DEFAULT_SETTINGS);
    expect(() => store.update({ locale: 'de' })).not.toThrow();
    // Die Einstellung gilt trotzdem, nur eben bis zum Neuladen.
    expect(store.current.locale).toBe('de');
  });

  it('übersteht einen Speicher, der beim Schreiben voll ist oder Unsinn liefert', () => {
    const full = safeStore(() => ({
      getItem: () => 42 as unknown as string,
      setItem: () => {
        throw new DOMException('voll', 'QuotaExceededError');
      },
    }));
    expect(full.get('x')).toBeNull();
    expect(() => full.set('x', 'y')).not.toThrow();
    expect(new SettingsStore(full).current).toEqual(DEFAULT_SETTINGS);
  });
});

describe('Lautstärke in den Einstellungen (seit M5)', () => {
  it('hat getrennte Werte für Musik, Effekte und Stimmen', () => {
    expect(Object.keys(DEFAULT_SETTINGS.volume).sort()).toEqual(['effects', 'music', 'voices']);
    const store = new SettingsStore(new MemoryStore());
    store.update({ volume: { ...store.current.volume, music: 0.2 } });
    expect(store.current.volume.music).toBe(0.2);
    expect(store.current.volume.effects).toBe(DEFAULT_SETTINGS.volume.effects);
  });

  it('ersetzt kaputte gespeicherte Lautstärken einzeln, ohne den Rest zu verwerfen', () => {
    const parsed = parseSettings(
      JSON.stringify({ textSize: 2, volume: { music: 0.4, effects: 'laut', voices: 9 } }),
    );
    expect(parsed.textSize).toBe(2);
    expect(parsed.volume).toEqual({
      music: 0.4,
      effects: DEFAULT_SETTINGS.volume.effects,
      voices: 1,
    });
    expect(sanitizeSettings({ volume: [1, 2, 3] }).volume).toEqual(DEFAULT_SETTINGS.volume);
  });
});
