import { isLocale, type Locale } from '@heatrush/content';
import { DEFAULT_VOLUMES, sanitizeVolumes, type Volumes } from './audio-model';
import { DEFAULT_BINDINGS, parseBindings, type Bindings } from './bindings';
import { isQualityChoice, type QualityChoice } from './quality';
import type { KeyValueStore } from './storage';

/** Schriftgröße in drei Stufen: klein, normal, groß. */
export const TEXT_SIZES = [0, 1, 2] as const;
export type TextSize = (typeof TEXT_SIZES)[number];

export const SENSITIVITY_MIN = 0.2;
export const SENSITIVITY_MAX = 3;
export const SENSITIVITY_STEP = 0.1;

export interface Settings {
  /** Selbst gewählte Sprache. null: Sprache von Discord oder vom Browser übernehmen. */
  readonly locale: Locale | null;
  readonly bindings: Bindings;
  /** Faktor auf die Blickgeschwindigkeit von Maus und Touch. 1 ist der Standard. */
  readonly sensitivity: number;
  readonly textSize: TextSize;
  /**
   * Wackeln bei eigenen Schüssen und erlittenen Treffern. Der Rückstoß-Kick der Kamera bleibt
   * auch ohne: Er gehört zum Schuss und zeigt, wohin der nächste geht.
   */
  readonly screenShake: boolean;
  /** Seit M5: Grafik-Profil. "auto" wählt nach Gerät (Handy niedrig, sonst mittel). */
  readonly quality: QualityChoice;
  /** Seit M5: Lautstärke von Musik, Effekten und Stimmen getrennt (Prompt 6a), je 0 bis 1. */
  readonly volume: Volumes;
}

export const DEFAULT_SETTINGS: Settings = Object.freeze({
  locale: null,
  bindings: DEFAULT_BINDINGS,
  sensitivity: 1,
  textSize: 1,
  screenShake: true,
  quality: 'auto',
  volume: DEFAULT_VOLUMES,
});

/** Die Versionsnummer steht im Schlüssel: Ein neues Format liest alte Einträge gar nicht erst. */
export const SETTINGS_KEY = 'heatrush:settings:v1';
/** Längere Einträge stammen nicht von uns und werden nicht einmal geparst. */
const MAX_STORED_CHARS = 8192;

function isTextSize(value: unknown): value is TextSize {
  return value === 0 || value === 1 || value === 2;
}

function clampSensitivity(value: unknown): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return DEFAULT_SETTINGS.sensitivity;
  const clamped = Math.max(SENSITIVITY_MIN, Math.min(SENSITIVITY_MAX, value));
  // Auf die Schrittweite des Reglers runden, damit Anzeige und Wert übereinstimmen.
  return Math.round(clamped / SENSITIVITY_STEP) * SENSITIVITY_STEP;
}

/**
 * Macht aus beliebigen Daten gültige Einstellungen. Der Speicher gehört dem Browser: Der Inhalt
 * kann veraltet, beschädigt oder von Hand geändert sein. Jedes ungültige Feld bekommt seinen
 * Standardwert, nichts davon kann das Spiel am Starten hindern.
 */
export function sanitizeSettings(value: unknown): Settings {
  const source: Record<string, unknown> =
    typeof value === 'object' && value !== null && !Array.isArray(value)
      ? (value as Record<string, unknown>)
      : {};
  const read = (key: keyof Settings): unknown =>
    Object.hasOwn(source, key) ? source[key] : undefined;
  const locale = read('locale');
  const textSize = read('textSize');
  const screenShake = read('screenShake');
  const quality = read('quality');
  return Object.freeze({
    locale: isLocale(locale) ? locale : null,
    bindings: parseBindings(read('bindings')),
    sensitivity: clampSensitivity(read('sensitivity')),
    textSize: isTextSize(textSize) ? textSize : DEFAULT_SETTINGS.textSize,
    screenShake: typeof screenShake === 'boolean' ? screenShake : DEFAULT_SETTINGS.screenShake,
    quality: isQualityChoice(quality) ? quality : DEFAULT_SETTINGS.quality,
    volume: sanitizeVolumes(read('volume')),
  });
}

export function parseSettings(raw: string | null): Settings {
  if (raw === null || raw.length > MAX_STORED_CHARS) return sanitizeSettings(null);
  try {
    return sanitizeSettings(JSON.parse(raw));
  } catch {
    return sanitizeSettings(null);
  }
}

/**
 * Einstellungen des Spielers (Sprache, Tasten, Empfindlichkeit, Schriftgröße). Sie liegen im
 * Speicher des Browsers und sind reine Bequemlichkeit: Nichts davon geht an den Server, und
 * ohne Speicher gelten sie bis zum Neuladen.
 */
export class SettingsStore {
  private value: Settings;
  private readonly listeners = new Set<(settings: Settings) => void>();

  constructor(private readonly store: KeyValueStore) {
    this.value = parseSettings(store.get(SETTINGS_KEY));
  }

  get current(): Settings {
    return this.value;
  }

  update(patch: Partial<Settings>): void {
    this.value = sanitizeSettings({ ...this.value, ...patch });
    this.store.set(SETTINGS_KEY, JSON.stringify(this.value));
    for (const listener of [...this.listeners]) listener(this.value);
  }

  /** Meldet jede Änderung. Liefert die Funktion zum Abmelden. */
  subscribe(listener: (settings: Settings) => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }
}
