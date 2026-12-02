import { describe, expect, it } from 'vitest';
import {
  JsonLinesShotSink,
  MemoryShotSink,
  SHOT_ANGLE_HISTORY,
  SHOT_RECORD_TYPE,
  isValidShotRecord,
  parseJsonLine,
  toJsonLine,
  type ShotRecord,
} from '../src/index';

const shot = (fields: Partial<ShotRecord> = {}): ShotRecord => ({
  tick: 1200,
  shooter: '112233445566778899',
  weapon: 2,
  burst: 3,
  yaw: 16384,
  pitch: -120,
  previousAngles: Array.from({ length: SHOT_ANGLE_HISTORY }, (_, i) => ({
    yaw: 16000 + i * 40,
    pitch: -100 - i,
  })),
  viewTick: 1195.5,
  reportedViewTick: 1195.25,
  ackTick: 1198,
  rttMs: 48,
  ackRegressions: 0,
  zone: 1,
  distance: 23.75,
  device: 1,
  ...fields,
});

describe('ShotRecord', () => {
  it('nimmt einen vollständigen Datensatz an und prüft jeden Wertebereich', () => {
    expect(isValidShotRecord(shot())).toBe(true);
    // Ohne Einschlag und ohne Vorgeschichte (Schuss im ersten Tick) ist auch gültig.
    expect(isValidShotRecord(shot({ zone: 0, distance: 0, previousAngles: [] }))).toBe(true);
    const broken: Partial<Record<keyof ShotRecord, unknown>>[] = [
      { tick: -1 },
      { tick: 1.5 },
      { shooter: '' },
      { weapon: 0 },
      { burst: 256 },
      { yaw: 65536 },
      { pitch: 40000 },
      {
        previousAngles: Array.from({ length: SHOT_ANGLE_HISTORY + 1 }, () => ({
          yaw: 0,
          pitch: 0,
        })),
      },
      { previousAngles: [{ yaw: -1, pitch: 0 }] },
      { viewTick: Number.NaN },
      { reportedViewTick: Number.POSITIVE_INFINITY },
      { ackTick: -1 },
      { ackTick: 1198.5 },
      { rttMs: -1 },
      { rttMs: 48.5 },
      { rttMs: 65536 },
      { ackRegressions: -1 },
      { ackRegressions: 0.5 },
      { zone: 4 },
      { distance: -1 },
      { device: 0 },
      { device: 4 },
    ];
    for (const fields of broken) {
      expect(isValidShotRecord({ ...shot(), ...fields }), JSON.stringify(fields)).toBe(false);
    }
    // Die Bezugswerte für das Alter der Bestätigung gehören zu jedem Datensatz.
    for (const field of ['ackTick', 'rttMs', 'ackRegressions'] as const) {
      const incomplete: Partial<ShotRecord> = shot();
      delete incomplete[field];
      expect(isValidShotRecord(incomplete), field).toBe(false);
    }
    expect(isValidShotRecord(null)).toBe(false);
  });

  it('übersteht den Weg über eine JSON-Zeile verlustfrei', () => {
    const line = toJsonLine(shot());
    expect(line.endsWith('\n')).toBe(true);
    expect(line.split('\n')).toHaveLength(2);
    expect(JSON.parse(line)).toMatchObject({ type: SHOT_RECORD_TYPE });
    expect(parseJsonLine(line)).toEqual(shot());
    // Fremde oder kaputte Zeilen werden nicht als Schuss gelesen.
    expect(parseJsonLine('{"type":"join"}')).toBeNull();
    expect(parseJsonLine('kein json')).toBeNull();
    expect(parseJsonLine(line.replace('"zone":1', '"zone":9'))).toBeNull();
  });
});

describe('MemoryShotSink', () => {
  it('speichert Kopien: Spätere Änderungen am Original ändern die Aufzeichnung nicht', () => {
    const sink = new MemoryShotSink();
    const original = shot();
    sink.record(original);
    original.yaw = 1;
    (original.previousAngles as { yaw: number; pitch: number }[])[0]!.yaw = 1;
    expect(sink.shots[0]).toEqual(shot());
  });

  it('verdrängt die ältesten Datensätze und zählt ungültige, statt zu werfen', () => {
    const sink = new MemoryShotSink(3);
    for (let tick = 1; tick <= 5; tick++) sink.record(shot({ tick }));
    expect(sink.shots.map((entry) => entry.tick)).toEqual([3, 4, 5]);
    expect(sink.evicted).toBe(2);
    expect(() => sink.record(shot({ weapon: -3 }))).not.toThrow();
    expect(sink.invalid).toBe(1);
    expect(sink.shots).toHaveLength(3);
  });
});

describe('JsonLinesShotSink', () => {
  it('schreibt erst bei flush, in einem Aufruf, eine Zeile pro Schuss', () => {
    const chunks: string[] = [];
    const sink = new JsonLinesShotSink((chunk) => chunks.push(chunk));
    sink.record(shot({ tick: 1 }));
    sink.record(shot({ tick: 2 }));
    // Im Tick wird nichts geschrieben: Kein Warten auf Datenträger oder Netz.
    expect(chunks).toHaveLength(0);
    expect(sink.pendingCount).toBe(2);
    sink.flush();
    expect(chunks).toHaveLength(1);
    const lines = chunks[0]!.trimEnd().split('\n');
    expect(lines.map((line) => parseJsonLine(line)?.tick)).toEqual([1, 2]);
    sink.flush();
    expect(chunks).toHaveLength(1);
  });

  it('begrenzt den Puffer, wenn flush ausbleibt, und zählt, was verfällt', () => {
    const chunks: string[] = [];
    const sink = new JsonLinesShotSink((chunk) => chunks.push(chunk), 2);
    for (let tick = 1; tick <= 5; tick++) sink.record(shot({ tick }));
    sink.record(shot({ zone: 7 }));
    expect(sink.dropped).toBe(3);
    expect(sink.invalid).toBe(1);
    sink.flush();
    expect(chunks[0]!.trimEnd().split('\n')).toHaveLength(2);
  });
});
