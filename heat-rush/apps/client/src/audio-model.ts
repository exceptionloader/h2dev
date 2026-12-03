/*
 * Dauergeräusche ohne WebAudio (docs/design/M5.md 1.1.6, 4.9 und 11): Motor, Sirene,
 * Hubschrauber und Alarm klingen als Schleife, solange Meldungen kommen. Der Server schickt
 * Motor und Sirene höchstens zweimal pro Sekunde und Quelle, Alarm und Hubschrauber einmal. Eine
 * Schleife entsteht nur aus einer solchen Meldung oder aus einem Fahrzeug, das der Snapshot
 * zeigt, und verklingt eine Sekunde nach der letzten. Mehr als der Server sagt, weiß sie nicht.
 */
import { SOUND_SECTORS, SoundKind } from '@heatrush/protocol';

/** Arten, die als Schleife klingen. Alle übrigen sind kurze Töne (audio.ts play). */
export const LOOP_KINDS: ReadonlySet<SoundKind> = new Set([
  SoundKind.Engine,
  SoundKind.Siren,
  SoundKind.Helicopter,
  SoundKind.Alarm,
]);

export function isLoopKind(kind: SoundKind): boolean {
  return LOOP_KINDS.has(kind);
}

/** Ohne neue Meldung klingt eine Schleife so lange weiter (zwei Meldungen Abstand plus Spiel). */
export const LOOP_HOLD_MS = 1000;
/** Mehr Schleifen klingen nicht gleichzeitig: Die leiseste muss weichen. */
export const MAX_LOOPS = 8;

/** Eine klingende Schleife. */
export interface LoopVoice {
  readonly id: number;
  readonly kind: SoundKind;
  /**
   * Herkunft: 'heard' aus einem Sound-Ereignis (nur Sektor und Lautstärke bekannt), 'seen' aus
   * einem Fahrzeug im Snapshot (Schlüssel = Handle beim Client).
   */
  readonly origin: 'heard' | 'seen';
  readonly key: string;
  /** Sektor der letzten Meldung (nur 'heard'), sonst -1. */
  sector: number;
  /** −1 links bis 1 rechts. */
  pan: number;
  /** 0 bis 1. */
  gain: number;
  lastMs: number;
}

/** Abstand zweier Sektoren auf dem Ring (0..8). */
export function sectorDistance(a: number, b: number): number {
  const d = (((a - b) % SOUND_SECTORS) + SOUND_SECTORS) % SOUND_SECTORS;
  return Math.min(d, SOUND_SECTORS - d);
}

function clampPan(pan: number): number {
  return Number.isFinite(pan) ? Math.max(-1, Math.min(1, pan)) : 0;
}

function clampGain(gain: number): number {
  return Number.isFinite(gain) ? Math.max(0, Math.min(1, gain)) : 0;
}

/**
 * Buchführung der Schleifen. Ein Sound-Ereignis nennt keine Quelle (8.2: nur Sektor und Stufe).
 * Dieselbe Art im selben oder im Nachbar-Sektor gilt deshalb als dieselbe Quelle, die sich bewegt
 * hat: Zwei Meldungen pro Sekunde ergeben so einen Ton, nicht zwei. Zwei Wagen dicht
 * beieinander klingen wie einer, mehr gibt das Ereignis nicht her.
 */
export class LoopMixer {
  private nextId = 1;
  private readonly voices = new Map<number, LoopVoice>();

  get size(): number {
    return this.voices.size;
  }

  /** Alle klingenden Schleifen. */
  list(): LoopVoice[] {
    return [...this.voices.values()];
  }

  /** Meldung des Servers (Sound-Ereignis). null: keine Schleifen-Art oder kein Platz frei. */
  heard(kind: SoundKind, sector: number, pan: number, gain: number, nowMs: number): LoopVoice | null {
    if (!isLoopKind(kind) || !Number.isInteger(sector)) return null;
    let match: LoopVoice | null = null;
    for (const voice of this.voices.values()) {
      if (voice.origin !== 'heard' || voice.kind !== kind) continue;
      const distance = sectorDistance(voice.sector, sector);
      if (distance > 1) continue;
      if (match === null || distance < sectorDistance(match.sector, sector)) match = voice;
    }
    if (match) {
      match.sector = sector;
      match.pan = clampPan(pan);
      match.gain = clampGain(gain);
      match.lastMs = nowMs;
      return match;
    }
    return this.add(kind, 'heard', `heard:${this.nextId}`, sector, pan, gain, nowMs);
  }

  /** Quelle, die der Snapshot zeigt (Fahrzeug unter seinem Handle). Gleicher Schlüssel, gleiche Schleife. */
  seen(key: string, kind: SoundKind, pan: number, gain: number, nowMs: number): LoopVoice | null {
    if (!isLoopKind(kind)) return null;
    const id = `seen:${key}:${kind}`;
    for (const voice of this.voices.values()) {
      if (voice.key !== id) continue;
      voice.pan = clampPan(pan);
      voice.gain = clampGain(gain);
      voice.lastMs = nowMs;
      return voice;
    }
    return this.add(kind, 'seen', id, -1, pan, gain, nowMs);
  }

  /** Entfernt Schleifen ohne Meldung seit LOOP_HOLD_MS. Liefert die entfernten (zum Ausblenden). */
  expire(nowMs: number): LoopVoice[] {
    const gone: LoopVoice[] = [];
    for (const [id, voice] of this.voices) {
      if (nowMs - voice.lastMs <= LOOP_HOLD_MS) continue;
      this.voices.delete(id);
      gone.push(voice);
    }
    return gone;
  }

  /** Alles verstummt (neue Verbindung, Ende der Runde). Liefert die entfernten. */
  clear(): LoopVoice[] {
    const gone = [...this.voices.values()];
    this.voices.clear();
    return gone;
  }

  private add(
    kind: SoundKind,
    origin: 'heard' | 'seen',
    key: string,
    sector: number,
    pan: number,
    gain: number,
    nowMs: number,
  ): LoopVoice | null {
    const voice: LoopVoice = {
      id: this.nextId++,
      kind,
      origin,
      key,
      sector,
      pan: clampPan(pan),
      gain: clampGain(gain),
      lastMs: nowMs,
    };
    if (this.voices.size >= MAX_LOOPS) {
      // Die leiseste Schleife weicht, wenn die neue lauter ist. Sonst bleibt alles, wie es ist.
      let quietest: LoopVoice | null = null;
      for (const other of this.voices.values()) {
        if (quietest === null || other.gain < quietest.gain) quietest = other;
      }
      if (quietest === null || quietest.gain >= voice.gain) return null;
      this.voices.delete(quietest.id);
    }
    this.voices.set(voice.id, voice);
    return voice;
  }
}

/** Lautstärken der drei Kanäle (Prompt 6a), je 0 bis 1. */
export interface Volumes {
  readonly music: number;
  readonly effects: number;
  readonly voices: number;
}

export const VOLUME_CHANNELS = ['music', 'effects', 'voices'] as const;
export type VolumeChannel = (typeof VOLUME_CHANNELS)[number];
export const VOLUME_STEP = 0.05;
export const DEFAULT_VOLUMES: Volumes = Object.freeze({ music: 0.6, effects: 1, voices: 1 });

/** Macht aus beliebigen Daten gültige Lautstärken (Speicher des Browsers, Regler). */
export function sanitizeVolumes(value: unknown): Volumes {
  const source =
    typeof value === 'object' && value !== null && !Array.isArray(value)
      ? (value as Record<string, unknown>)
      : {};
  const read = (channel: VolumeChannel): number => {
    const raw = Object.hasOwn(source, channel) ? source[channel] : undefined;
    if (typeof raw !== 'number' || !Number.isFinite(raw)) return DEFAULT_VOLUMES[channel];
    // Auf die Schrittweite des Reglers, ohne Rundungsrest (0,95 statt 0,9500000000000001).
    const steps = Math.round(1 / VOLUME_STEP);
    return Math.round(Math.max(0, Math.min(1, raw)) * steps) / steps;
  };
  return Object.freeze({ music: read('music'), effects: read('effects'), voices: read('voices') });
}
