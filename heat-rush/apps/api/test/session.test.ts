// Sitzung der API (docs/design/M4.md 5.1, Abschnitt 7 Zeile „API“): Bearer-Token mit HMAC, 30
// Minuten, `epoch` beendet alte Sitzungen, jede Abfrage hängt am Konto der Sitzung.
import { MemoryLedger, type VerifyReport } from '@heatrush/ledger';
import {
  issueSessionToken,
  issueTicket,
  verifySessionToken,
  verifyTicket,
} from '@heatrush/session';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { buildApp, JOB_INTERVALS, LedgerJobs, type JobLog, type JobTimers } from '../src/index';
import { call, FakeClock } from './economy-helpers';
import { closeApps, CODE, configFor, INSTANCE_ID, SECRET, startApp, USER_ID } from './helpers';

afterEach(async () => {
  vi.unstubAllEnvs();
  await closeApps();
});

const ROUTES = [
  ['GET', '/api/me', undefined],
  ['GET', '/api/locker', undefined],
  ['GET', '/api/shop', undefined],
  ['POST', '/api/join', { side: 'crew' }],
  [
    'POST',
    '/api/fence/sell',
    {
      idem: '00000000-0000-4000-8000-000000000000',
      period: 1,
      item_ids: ['00000000-0000-4000-8000-000000000001'],
    },
  ],
  [
    'POST',
    '/api/shop/buy',
    { idem: '00000000-0000-4000-8000-000000000000', sku: 'tool.prybar', qty: 1 },
  ],
] as const;

function setup(overrides: Parameters<typeof configFor>[0] = {}) {
  const clock = new FakeClock();
  const ledger = new MemoryLedger({ clock: clock.now });
  const epochLookups = vi.spyOn(ledger, 'sessionEpoch');
  const test = startApp(overrides, { ledger, now: clock.now });
  const login = async (): Promise<string> => {
    const response = await test.app.inject({
      method: 'POST',
      url: '/api/token',
      payload: {
        code: CODE,
        ...(overrides.instanceCheck === true ? { instance_id: INSTANCE_ID } : {}),
      },
    });
    expect(response.statusCode).toBe(200);
    return response.json<{ session: string }>().session;
  };
  return { clock, ledger, test, login, epochLookups };
}

describe('Sitzung aus der Anmeldung', () => {
  it('/api/token legt das Konto an und liefert eine Sitzung mit Konto, Epoche und Instanz', async () => {
    const { clock, ledger, test, login } = setup({
      instanceCheck: true,
      discordBotToken: 'bot-token-GEHEIM',
    });
    const session = await login();
    const claims = verifySessionToken(session, SECRET, clock.ms);
    expect(claims.ok).toBe(true);
    if (!claims.ok) return;
    expect(claims.claims).toMatchObject({ uid: USER_ID, epoch: 0, iid: INSTANCE_ID });
    expect(claims.claims.exp).toBe(clock.ms + 30 * 60_000);
    expect(await ledger.sessionEpoch(claims.claims.account)).toBe(0);
    // Das Ticket aus /api/join trägt die bei der Anmeldung geprüfte Instanz weiter.
    const join = await call(test, session, 'POST', '/api/join', { side: 'police' });
    const ticket = verifyTicket(join.json<{ ticket: string }>().ticket, SECRET, clock.ms);
    expect(ticket.ok && ticket.claims).toMatchObject({
      uid: USER_ID,
      iid: INSTANCE_ID,
      side: 'police',
    });
  });

  it('eine neue Anmeldung beendet die alte Sitzung (Kapitel 4)', async () => {
    const { test, login } = setup();
    const first = await login();
    expect((await call(test, first, 'GET', '/api/me')).statusCode).toBe(200);
    const second = await login();
    const old = await call(test, first, 'GET', '/api/me');
    expect(old.statusCode).toBe(401);
    expect(old.json()).toEqual({ error: 'session_replaced' });
    expect((await call(test, second, 'GET', '/api/me')).statusCode).toBe(200);
    // Auch schreibende Routen nehmen die alte Sitzung nicht mehr an.
    expect((await call(test, first, 'POST', '/api/join', { side: 'crew' })).statusCode).toBe(401);
  });

  it('nach 30 Minuten ist die Sitzung abgelaufen', async () => {
    const { clock, test, login } = setup();
    const session = await login();
    clock.advance(30 * 60_000 - 1);
    expect((await call(test, session, 'GET', '/api/me')).statusCode).toBe(200);
    clock.advance(1);
    const expired = await call(test, session, 'GET', '/api/me');
    expect(expired.statusCode).toBe(401);
    expect(expired.json()).toEqual({ error: 'session_expired' });
  });
});

describe('Routen ohne gültige Sitzung', () => {
  it('lehnen fehlende, gefälschte und fremde Sitzungen ab, ohne die Datenbank zu fragen', async () => {
    const { clock, test, login, epochLookups } = setup();
    const valid = await login();
    const [payload, signature] = valid.split('.') as [string, string];
    const claims = JSON.parse(Buffer.from(payload, 'base64url').toString()) as object;
    const otherAccount = Buffer.from(JSON.stringify({ ...claims, account: 2 })).toString(
      'base64url',
    );
    const ticket = issueTicket({ uid: USER_ID, name: 'A', secret: SECRET, now: clock.ms });
    const foreign = issueSessionToken({
      uid: USER_ID,
      accountId: 1,
      epoch: 0,
      name: 'A',
      secret: 'fremdes-geheimnis-fremdes-geheimnis-1234',
      now: clock.ms,
    });
    epochLookups.mockClear();
    const headers: (Record<string, string> | null)[] = [
      null,
      { authorization: '' },
      { authorization: valid },
      { authorization: `Basic ${valid}` },
      { authorization: `Bearer ${otherAccount}.${signature}` },
      { authorization: `Bearer ${ticket}` },
      { authorization: `Bearer ${foreign}` },
      { authorization: `Bearer ${valid}x` },
      { authorization: `Bearer ${'a'.repeat(3000)}.b` },
    ];
    for (const [method, url, body] of ROUTES) {
      for (const header of headers) {
        const response = await test.app.inject({
          method,
          url,
          headers: header ?? {},
          ...(body === undefined ? {} : { payload: body }),
        });
        expect(
          response.statusCode,
          `${method} ${url} ${JSON.stringify(header)?.slice(0, 40)}`,
        ).toBe(401);
        expect(response.json()).toEqual({ error: 'unauthorized' });
      }
    }
    // Erst eine gültige Signatur führt zur Abfrage der Epoche.
    expect(epochLookups).not.toHaveBeenCalled();
    // Die Schreibweise des Schemas ist egal.
    const lower = await test.app.inject({
      url: '/api/me',
      headers: { authorization: `bearer ${valid}` },
    });
    expect(lower.statusCode).toBe(200);
  });

  it('schreibt die Sitzung nie ins Log', async () => {
    const { test, login } = setup();
    const session = await login();
    await call(test, session, 'GET', '/api/me');
    await call(test, `${session}x`, 'GET', '/api/locker');
    await call(test, session, 'GET', `/api/me?session=${session}`);
    const log = test.logs.join('');
    expect(log).toContain('"url":"/api/me"');
    expect(log).not.toContain(session);
  });

  it('ein Datenbankfehler bei der Anmeldung endet ohne Einzelheiten und ohne Sitzung', async () => {
    const { ledger, test } = setup();
    vi.spyOn(ledger, 'login').mockRejectedValue(
      new Error('Verbindung zu postgres://geheim verloren'),
    );
    const response = await test.app.inject({
      method: 'POST',
      url: '/api/token',
      payload: { code: CODE },
    });
    expect(response.statusCode).toBe(500);
    expect(response.body).toBe('{"error":"internal"}');
  });
});

describe('Aufbau der App mit Ledger', () => {
  it('verlangt bei LEDGER=pg ein Ledger und verweigert das Ledger im Speicher in Produktion', () => {
    expect(() => buildApp(configFor({ ledger: 'pg', databaseUrl: 'postgres://a@b/c' }))).toThrow(
      /LEDGER=pg/,
    );
    vi.stubEnv('NODE_ENV', 'production');
    expect(() =>
      buildApp(configFor({ instanceCheck: true, discordBotToken: 'x' }), {
        ledger: new MemoryLedger(),
      }),
    ).toThrow(/LEDGER=memory/);
  });
});

describe('Hintergrund-Aufgaben', () => {
  function fakeLog(): JobLog & { lines: { level: string; obj: object }[] } {
    const lines: { level: string; obj: object }[] = [];
    return {
      lines,
      info: (obj) => void lines.push({ level: 'info', obj }),
      warn: (obj) => void lines.push({ level: 'warn', obj }),
      error: (obj) => void lines.push({ level: 'error', obj }),
    };
  }

  const okReport: VerifyReport = {
    ok: true,
    problems: [],
    stats: { tx: 1, entries: 2, items: 0, inPlay: 0 },
  };

  it('startet keinen zweiten Lauf, solange der erste läuft, und läuft danach wieder', async () => {
    let release = (): void => undefined;
    const ledger = {
      abortStaleRounds: vi.fn(() => new Promise<number>((resolve) => (release = () => resolve(2)))),
      verify: vi.fn(() => Promise.resolve(okReport)),
    };
    const log = fakeLog();
    const jobs = new LedgerJobs(ledger, log, () => 123_000);
    const first = jobs.abortStaleRounds();
    expect(await jobs.abortStaleRounds()).toBeNull();
    release();
    expect(await first).toBe(2);
    expect(ledger.abortStaleRounds).toHaveBeenCalledTimes(1);
    expect(ledger.abortStaleRounds).toHaveBeenCalledWith(123_000);
    expect(log.lines).toContainEqual({ level: 'warn', obj: { type: 'rounds_aborted', count: 2 } });
    const second = jobs.abortStaleRounds();
    release();
    expect(await second).toBe(2);
    expect(ledger.abortStaleRounds).toHaveBeenCalledTimes(2);
  });

  it('meldet einen Befund als ledger_alarm und Fehler nur mit ihrem Code', async () => {
    const ledger = {
      abortStaleRounds: vi.fn(() =>
        Promise.reject(
          Object.assign(new Error('postgres://nutzer:GEHEIM@db'), { code: 'ECONNREFUSED' }),
        ),
      ),
      verify: vi.fn(() =>
        Promise.resolve({ ...okReport, ok: false, problems: ['Summe cash ist 5'] }),
      ),
    };
    const log = fakeLog();
    const jobs = new LedgerJobs(ledger, log);
    expect(await jobs.verify()).toBe(false);
    expect(await jobs.abortStaleRounds()).toBeNull();
    expect(log.lines).toContainEqual({
      level: 'error',
      obj: { type: 'ledger_alarm', kind: 'verify', problems: ['Summe cash ist 5'] },
    });
    expect(JSON.stringify(log.lines)).toContain('ECONNREFUSED');
    expect(JSON.stringify(log.lines)).not.toContain('GEHEIM');
  });

  it('läuft alle 15 s und stündlich, beim Start sofort einmal, und hält mit stop() an', async () => {
    const ledger = {
      abortStaleRounds: vi.fn(() => Promise.resolve(0)),
      verify: vi.fn(() => Promise.resolve(okReport)),
    };
    const intervals: { fn: () => void; ms: number; cleared: boolean }[] = [];
    const timers: JobTimers = {
      setInterval: (fn, ms) => {
        const entry = { fn, ms, cleared: false };
        intervals.push(entry);
        return entry;
      },
      clearInterval: (handle) => void ((handle as { cleared: boolean }).cleared = true),
    };
    const jobs = new LedgerJobs(ledger, fakeLog(), Date.now, timers);
    jobs.start();
    expect(intervals.map((i) => i.ms)).toEqual([
      JOB_INTERVALS.abortStaleRoundsMs,
      JOB_INTERVALS.verifyMs,
    ]);
    expect(JOB_INTERVALS).toEqual({ abortStaleRoundsMs: 15_000, verifyMs: 3_600_000 });
    await jobs.stop();
    expect(ledger.abortStaleRounds).toHaveBeenCalledTimes(1);
    for (const entry of intervals) entry.fn();
    await jobs.stop();
    expect(ledger.verify).toHaveBeenCalledTimes(1);
    expect(intervals.every((i) => i.cleared)).toBe(true);
  });
});
