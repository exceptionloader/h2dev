import { describe, expect, it } from 'vitest';
import { setLocale, tm } from '../src/i18n';
import { FrameStats, PerfRun, perfResultLines, quantile, type PerfReport } from '../src/perf';

const counters = (drawCalls: number, triangles: number) => ({ drawCalls, triangles, textureMb: 0 });

describe('Messen im Client', () => {
  it('rechnet FPS und Bildzeit über die letzten Bilder, ohne Ausreißer aus dem Hintergrund', () => {
    const stats = new FrameStats(4);
    for (const ms of [16, 16, 16, 16, 20, 20]) stats.add(ms);
    stats.add(Number.NaN);
    stats.add(5000);
    stats.add(-1);
    expect(stats.size).toBe(4);
    expect(stats.frameMs).toBe(18);
    expect(stats.fps).toBeCloseTo(1000 / 18, 5);
  });

  it('nimmt beim Quantil den nächsten Rang', () => {
    expect(quantile([], 0.99)).toBe(0);
    expect(quantile([5, 1, 3], 0.5)).toBe(3);
    const values = Array.from({ length: 100 }, (_, i) => i + 1);
    expect(quantile(values, 0.99)).toBe(99);
    expect(quantile(values, 0.01)).toBe(1);
  });

  it('liefert den Bericht genau in der Form von /api/perf-report', () => {
    const run = new PerfRun(5, 'low', 2);
    // 5 Minuten mit 30 FPS, darin drei Sekunden mit 10 FPS.
    let elapsed = 0;
    while (!run.done) {
      const slow = elapsed >= 100_000 && elapsed < 103_000;
      const ms = slow ? 100 : 1000 / 30;
      run.frame(ms, counters(slow ? 280 : 200, 400_000), 120.4);
      elapsed += ms;
    }
    expect(run.progress).toBe(1);
    const report = run.report(1);
    expect(Object.keys(report).sort()).toEqual(
      [
        'device',
        'draw_calls_max',
        'fps_avg',
        'fps_p1',
        'frame_ms_p99',
        'heap_mb',
        'profile',
        'seconds',
        'thermal_max',
        'triangles_max',
      ].sort(),
    );
    expect(report.profile).toBe('low');
    expect(report.device).toBe(2);
    expect(report.seconds).toBe(300);
    expect(report.fps_avg).toBeGreaterThan(28);
    expect(report.fps_avg).toBeLessThan(30.1);
    expect(report.fps_p1).toBeLessThan(25);
    expect(report.fps_p1).toBeGreaterThan(10);
    expect(report.frame_ms_p99).toBeCloseTo(1000 / 30, 1);
    expect(report.draw_calls_max).toBe(280);
    expect(report.triangles_max).toBe(400_000);
    expect(report.thermal_max).toBe(1);
    expect(report.heap_mb).toBe(120);
    expect(Number.isInteger(report.heap_mb)).toBe(true);
  });

  it('nennt den Heap nur, wenn der Browser ihn kennt, und zählt nach dem Ende nichts mehr', () => {
    const run = new PerfRun(5, 'medium', 1);
    run.frame(16, counters(10, 10), null);
    expect(run.report(0).heap_mb).toBeNull();
    for (let i = 0; i < 400; i++) run.frame(1000, counters(10, 10), null);
    expect(run.done).toBe(true);
    run.frame(16, counters(9999, 9999), null);
    expect(run.report(0).draw_calls_max).toBe(10);
    expect(run.report(0).seconds).toBe(300);
  });
});

describe('Ergebnisbild des Messlaufs (seit M5 nur auf Klick gesendet)', () => {
  const report: PerfReport = {
    profile: 'low',
    device: 2,
    seconds: 300,
    fps_avg: 58.25,
    fps_p1: 31.5,
    frame_ms_p99: 24.04,
    draw_calls_max: 212,
    triangles_max: 163_000,
    thermal_max: 1,
    heap_mb: 140,
  };

  it('zeigt FPS, 1-%-Tief, Bildzeit p99, Draw Calls, Dreiecke, Hitze und Heap', () => {
    setLocale('de');
    const lines = perfResultLines(report).map(tm);
    expect(lines).toEqual([
      'Ergebnis des Messlaufs (5 min)',
      '58.3 FPS im Mittel, 31.5 FPS im 1-%-Tief',
      'Bildzeit p99: 24.0 ms',
      'Höchstens 212 Draw Calls und 163000 Dreiecke',
      'Hitze-Stufe 1',
      'JS-Heap höchstens 140 MB',
    ]);
  });

  it('lässt den Heap weg, wenn der Browser ihn nicht nennt', () => {
    setLocale('en');
    const lines = perfResultLines({ ...report, heap_mb: null }).map(tm);
    expect(lines).toHaveLength(5);
    expect(lines[0]).toBe('Measurement result (5 min)');
    setLocale('de');
  });
});
