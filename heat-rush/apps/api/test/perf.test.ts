// POST /api/perf-report (docs/design/M5.md 5.1 und Abschnitt 7 „Messwerte“): Schalter, Sitzung,
// Schema, 4 KB und 6 Berichte pro Stunde und Konto. Ein Bericht wird nur eine Telemetrie-Zeile.
import { MemoryLedger } from '@heatrush/ledger';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  API_LIMITS,
  BODY_LIMIT_BYTES,
  PERF_FIELDS,
  type ApiTelemetrySink,
  type ClientPerfEvent,
} from '../src/index';
import { call, DEV_CONFIG, devLogin, FakeClock } from './economy-helpers';
import { closeApps, startApp, type TestApp } from './helpers';

const REPORT = {
  profile: 'medium',
  device: 2,
  seconds: 300,
  fps_avg: 58.4,
  fps_p1: 41.2,
  frame_ms_p99: 31.5,
  draw_calls_max: 412,
  triangles_max: 880_000,
  thermal_max: 1,
  heap_mb: 212,
} as const;

class MemorySink implements ApiTelemetrySink {
  readonly events: ClientPerfEvent[] = [];
  emit(event: ClientPerfEvent): void {
    this.events.push(event);
  }
}

let clock: FakeClock;
let sink: MemorySink;

function app(perfReport: boolean): TestApp {
  return startApp(
    { ...DEV_CONFIG, perfReport },
    { ledger: new MemoryLedger({ clock: clock.now }), now: clock.now, telemetry: sink },
  );
}

beforeEach(() => {
  clock = new FakeClock();
  sink = new MemorySink();
});

afterEach(async () => {
  await closeApps();
});

describe('POST /api/perf-report', () => {
  it('gibt es ohne PERF_REPORT=on nicht (Standard aus)', async () => {
    const test = app(false);
    const alice = await devLogin(test);
    const response = await call(test, alice.session, 'POST', '/api/perf-report', REPORT);
    expect(response.statusCode).toBe(404);
    expect(sink.events).toEqual([]);
  });

  it('nimmt mit Sitzung einen Bericht an: 204, eine Zeile client_perf mit dem Konto der Sitzung', async () => {
    const test = app(true);
    const alice = await devLogin(test);
    const response = await call(test, alice.session, 'POST', '/api/perf-report', REPORT);
    expect(response.statusCode).toBe(204);
    expect(response.body).toBe('');
    expect(response.headers['cache-control']).toBe('no-store');
    expect(sink.events).toHaveLength(1);
    const event = sink.events[0];
    expect(event).toEqual({
      type: 'client_perf',
      account: expect.any(Number) as number,
      profile: 'medium',
      device: 2,
      seconds: 300,
      fpsAvg: 58.4,
      fpsP1: 41.2,
      frameMsP99: 31.5,
      drawCallsMax: 412,
      trianglesMax: 880_000,
      thermalMax: 1,
      heapMb: 212,
    });
    // heap_mb darf fehlen, aber nur als null (Browser ohne performance.memory).
    expect(
      (await call(test, alice.session, 'POST', '/api/perf-report', { ...REPORT, heap_mb: null }))
        .statusCode,
    ).toBe(204);
    expect(sink.events[1]?.heapMb).toBeNull();
  });

  it('ohne oder mit falscher Sitzung: 401, nichts geschrieben', async () => {
    const test = app(true);
    expect((await call(test, null, 'POST', '/api/perf-report', REPORT)).statusCode).toBe(401);
    expect((await call(test, 'erfunden.x', 'POST', '/api/perf-report', REPORT)).statusCode).toBe(
      401,
    );
    expect(sink.events).toEqual([]);
  });

  it('lehnt jede Abweichung vom Schema ab: Gerätenamen, Grafikkarte, Werte außerhalb, fehlende Felder', async () => {
    const test = app(true);
    const alice = await devLogin(test);
    const withoutHeap = Object.fromEntries(
      Object.entries(REPORT).filter(([key]) => key !== 'heap_mb'),
    );
    const bad: object[] = [
      {},
      withoutHeap,
      { ...REPORT, gpu: 'ANGLE (NVIDIA GeForce RTX 4090)' },
      { ...REPORT, device_name: 'Pixel 8' },
      { ...REPORT, profile: 'ultra' },
      { ...REPORT, device: 0 },
      { ...REPORT, device: 4 },
      { ...REPORT, device: '2' },
      { ...REPORT, seconds: 0 },
      { ...REPORT, seconds: 12.5 },
      { ...REPORT, seconds: PERF_FIELDS.maxSeconds + 1 },
      { ...REPORT, fps_avg: -1 },
      { ...REPORT, fps_p1: PERF_FIELDS.maxFps + 1 },
      { ...REPORT, fps_avg: '60' },
      { ...REPORT, frame_ms_p99: PERF_FIELDS.maxFrameMs + 1 },
      { ...REPORT, draw_calls_max: 1.5 },
      { ...REPORT, triangles_max: -3 },
      { ...REPORT, thermal_max: 4 },
      { ...REPORT, thermal_max: 0.5 },
      { ...REPORT, heap_mb: 1.5 },
      { ...REPORT, heap_mb: PERF_FIELDS.maxHeapMb + 1 },
      { ...REPORT, heap_mb: 'viel' },
      { ...REPORT, account: 1 },
    ];
    for (const payload of bad) {
      const response = await call(test, alice.session, 'POST', '/api/perf-report', payload);
      expect(response.statusCode, JSON.stringify(payload)).toBe(400);
      expect(response.json()).toEqual({ error: 'bad_request' });
    }
    expect(sink.events).toEqual([]);
  });

  it(`höchstens ${BODY_LIMIT_BYTES} Bytes: ein größerer Bericht ist 413`, async () => {
    const test = app(true);
    const alice = await devLogin(test);
    const response = await test.app.inject({
      method: 'POST',
      url: '/api/perf-report',
      headers: { authorization: `Bearer ${alice.session}`, 'content-type': 'application/json' },
      payload: JSON.stringify({ ...REPORT, profile: 'x'.repeat(BODY_LIMIT_BYTES) }),
    });
    expect(response.statusCode).toBe(413);
    expect(sink.events).toEqual([]);
  });

  it(`${API_LIMITS.perfReportsPerHour} Berichte pro Stunde und Konto, getrennt von anderen Anfragen`, async () => {
    const test = app(true);
    const alice = await devLogin(test);
    const bob = await devLogin(test);
    for (let i = 0; i < API_LIMITS.perfReportsPerHour; i += 1) {
      expect((await call(test, alice.session, 'POST', '/api/perf-report', REPORT)).statusCode).toBe(
        204,
      );
    }
    const limited = await call(test, alice.session, 'POST', '/api/perf-report', REPORT);
    expect(limited.statusCode).toBe(429);
    expect(Number(limited.headers['retry-after'])).toBeGreaterThan(3000);
    // Andere Konten und die übrigen Routen desselben Kontos laufen weiter.
    expect((await call(test, bob.session, 'POST', '/api/perf-report', REPORT)).statusCode).toBe(
      204,
    );
    expect((await call(test, alice.session, 'GET', '/api/me')).statusCode).toBe(200);
    // Das Fenster ist eine Stunde lang, nicht eine Minute wie bei den übrigen Routen.
    clock.advance(API_LIMITS.windowMs);
    const later = await call(test, alice.session, 'POST', '/api/perf-report', REPORT);
    expect(later.statusCode).toBe(429);
    expect(Number(later.headers['retry-after'])).toBe(
      (API_LIMITS.perfWindowMs - API_LIMITS.windowMs) / 1000,
    );
    expect(sink.events).toHaveLength(API_LIMITS.perfReportsPerHour + 1);
  });

  it('in Produktion lässt sich der Schalter nicht einschalten', () => {
    const before = process.env.NODE_ENV;
    process.env.NODE_ENV = 'production';
    try {
      expect(() =>
        startApp({ perfReport: true, instanceCheck: true, discordBotToken: 'bot' }, {}),
      ).toThrow(/PERF_REPORT/);
    } finally {
      if (before === undefined) delete process.env.NODE_ENV;
      else process.env.NODE_ENV = before;
    }
  });
});
