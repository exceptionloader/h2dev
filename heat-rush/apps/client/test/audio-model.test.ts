import { SoundKind } from '@heatrush/protocol';
import { describe, expect, it } from 'vitest';
import {
  DEFAULT_VOLUMES,
  LOOP_HOLD_MS,
  LoopMixer,
  MAX_LOOPS,
  isLoopKind,
  sanitizeVolumes,
  sectorDistance,
} from '../src/audio-model';

describe('Dauergeräusche als Schleife', () => {
  it('kennt Motor, Sirene, Hubschrauber und Alarm als Schleife, alles andere bleibt ein kurzer Ton', () => {
    for (const kind of [SoundKind.Engine, SoundKind.Siren, SoundKind.Helicopter, SoundKind.Alarm]) {
      expect(isLoopKind(kind), String(kind)).toBe(true);
    }
    for (const kind of [SoundKind.Step, SoundKind.Shot, SoundKind.Crash, SoundKind.Tires]) {
      expect(isLoopKind(kind), String(kind)).toBe(false);
      expect(new LoopMixer().heard(kind, 0, 0, 1, 0)).toBeNull();
    }
  });

  it('macht aus zwei Meldungen pro Sekunde derselben Quelle eine Schleife, die der Richtung folgt', () => {
    const mixer = new LoopMixer();
    const first = mixer.heard(SoundKind.Engine, 4, 0.5, 0.4, 0)!;
    // Die Quelle fährt weiter: Nachbar-Sektor, lauter, eine halbe Sekunde später.
    const second = mixer.heard(SoundKind.Engine, 5, 0.7, 0.8, 500)!;
    expect(second.id).toBe(first.id);
    expect(mixer.size).toBe(1);
    expect(second).toMatchObject({ sector: 5, pan: 0.7, gain: 0.8, lastMs: 500 });
    // Über die Nordgrenze (Sektor 15 an 0) bleibt es dieselbe Quelle.
    mixer.heard(SoundKind.Siren, 15, 0, 0.5, 0);
    expect(mixer.heard(SoundKind.Siren, 0, 0, 0.5, 400)?.kind).toBe(SoundKind.Siren);
    expect(mixer.size).toBe(2);
  });

  it('hält andere Arten und weit entfernte Sektoren auseinander', () => {
    const mixer = new LoopMixer();
    mixer.heard(SoundKind.Engine, 4, 0, 0.5, 0);
    mixer.heard(SoundKind.Engine, 9, 0, 0.5, 0);
    mixer.heard(SoundKind.Siren, 4, 0, 0.5, 0);
    expect(mixer.size).toBe(3);
    expect(sectorDistance(1, 15)).toBe(2);
    expect(sectorDistance(4, 12)).toBe(8);
  });

  it('verklingt eine Sekunde nach der letzten Meldung, nicht vorher', () => {
    const mixer = new LoopMixer();
    mixer.heard(SoundKind.Helicopter, 2, 0, 0.6, 0);
    expect(mixer.expire(LOOP_HOLD_MS)).toEqual([]);
    mixer.heard(SoundKind.Helicopter, 2, 0, 0.6, 900);
    expect(mixer.expire(900 + LOOP_HOLD_MS)).toEqual([]);
    const gone = mixer.expire(900 + LOOP_HOLD_MS + 1);
    expect(gone.map((voice) => voice.kind)).toEqual([SoundKind.Helicopter]);
    expect(mixer.size).toBe(0);
  });

  it('erfindet keine Quelle: ohne Meldung oder sichtbares Fahrzeug entsteht nichts', () => {
    const mixer = new LoopMixer();
    for (let ms = 0; ms < 5000; ms += 16) expect(mixer.expire(ms)).toEqual([]);
    expect(mixer.size).toBe(0);
    // Ein sichtbares Fahrzeug unter seinem Handle: gleicher Schlüssel, gleiche Schleife.
    const a = mixer.seen('v300', SoundKind.Siren, -0.2, 0.5, 0)!;
    const b = mixer.seen('v300', SoundKind.Siren, 0.3, 0.6, 16)!;
    expect(b.id).toBe(a.id);
    expect(mixer.seen('v300', SoundKind.Engine, 0, 0.5, 16)?.id).not.toBe(a.id);
    expect(mixer.seen('v300', SoundKind.Step, 0, 0.5, 16)).toBeNull();
    expect(mixer.size).toBe(2);
  });

  it('hält höchstens MAX_LOOPS Schleifen, die leiseste weicht einer lauteren', () => {
    const mixer = new LoopMixer();
    for (let i = 0; i < MAX_LOOPS; i++) mixer.seen(`v${i}`, SoundKind.Engine, 0, 0.1 + i * 0.05, 0);
    expect(mixer.size).toBe(MAX_LOOPS);
    expect(mixer.seen('leise', SoundKind.Engine, 0, 0.05, 0)).toBeNull();
    const loud = mixer.seen('laut', SoundKind.Siren, 0, 0.9, 0);
    expect(loud).not.toBeNull();
    expect(mixer.size).toBe(MAX_LOOPS);
    expect(mixer.list().some((voice) => voice.key === `seen:v0:${SoundKind.Engine}`)).toBe(false);
  });

  it('nimmt nur endliche Werte an: Richtung −1..1, Lautstärke 0..1', () => {
    const mixer = new LoopMixer();
    const voice = mixer.heard(SoundKind.Alarm, 3, Number.NaN, 7, 0)!;
    expect(voice.pan).toBe(0);
    expect(voice.gain).toBe(1);
    expect(mixer.heard(SoundKind.Alarm, 3.5, 0, 1, 0)).toBeNull();
    expect(mixer.clear()).toHaveLength(1);
    expect(mixer.size).toBe(0);
  });
});

describe('Lautstärke für Musik, Effekte und Stimmen', () => {
  it('nimmt gespeicherte Werte nur im Bereich 0..1 und auf der Schrittweite des Reglers', () => {
    expect(sanitizeVolumes(null)).toEqual(DEFAULT_VOLUMES);
    expect(sanitizeVolumes({ music: 0.33, effects: 2, voices: -1 })).toEqual({
      music: 0.35,
      effects: 1,
      voices: 0,
    });
    expect(sanitizeVolumes({ music: '1', effects: Number.NaN, voices: 0.95 })).toEqual({
      music: DEFAULT_VOLUMES.music,
      effects: DEFAULT_VOLUMES.effects,
      voices: 0.95,
    });
    expect(sanitizeVolumes(Object.create({ music: 0 }) as unknown).music).toBe(
      DEFAULT_VOLUMES.music,
    );
  });
});
