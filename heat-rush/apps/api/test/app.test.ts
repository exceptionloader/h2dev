import { verifyTicket } from '@heatrush/session';
import type { InjectOptions, LightMyRequestResponse } from 'fastify';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { buildApp, gameNameFor, RATE_LIMIT_MAX } from '../src/index';
import {
  ACCESS_TOKEN,
  CODE,
  INSTANCE_ID,
  SECRET,
  USER_ID,
  closeApps,
  configFor,
  startApp,
  type TestApp,
} from './helpers';

afterEach(async () => {
  vi.unstubAllEnvs();
  await closeApps();
});

const postToken = (
  { app }: TestApp,
  payload: unknown,
  headers: Record<string, string> = {},
): Promise<LightMyRequestResponse> =>
  app.inject({ method: 'POST', url: '/api/token', payload: payload as object, headers });

describe('POST /api/token mit Instanzprüfung', () => {
  const withCheck = { instanceCheck: true, discordBotToken: 'bot-token-GEHEIM' };
  const sleeps: number[] = [];
  const sleep = async (ms: number): Promise<void> => void sleeps.push(ms);

  it('stellt ein Ticket mit der geprüften Instanz aus, wenn der Spieler darin sitzt', async () => {
    const test = startApp(withCheck, { sleep });
    const response = await postToken(test, { code: CODE, instance_id: INSTANCE_ID });
    expect(response.statusCode).toBe(200);
    const result = verifyTicket(response.json<{ ticket: string }>().ticket, SECRET);
    expect(result.ok && result.claims.iid).toBe(INSTANCE_ID);
    expect(result.ok && result.claims.uid).toBe(USER_ID);
    expect(test.discord.instanceIds).toEqual([INSTANCE_ID]);
  });

  it('verlangt die Instanz-ID und lehnt ungültige Formen ab, bevor Discord gefragt wird', async () => {
    const test = startApp(withCheck, { sleep });
    expect((await postToken(test, { code: CODE })).statusCode).toBe(400);
    for (const bad of ['', '../users/@me', 'a/b', 'x'.repeat(129), 5]) {
      expect(
        (await postToken(test, { code: CODE, instance_id: bad })).statusCode,
        String(bad),
      ).toBe(400);
    }
    expect(test.discord.codes).toEqual([]);
    expect(test.discord.instanceIds).toEqual([]);
  });

  it('lehnt ab, wenn es die Instanz nicht gibt (z. B. Aufruf außerhalb von Discord)', async () => {
    const test = startApp(withCheck, { sleep });
    test.discord.instanceAnswers = [null];
    const response = await postToken(test, { code: CODE, instance_id: INSTANCE_ID });
    expect(response.statusCode).toBe(403);
    expect(response.json()).toEqual({ error: 'not_in_instance' });
  });

  it('lehnt ab, wenn der Spieler nicht in der Instanz sitzt (fremde Party)', async () => {
    sleeps.length = 0;
    const test = startApp(withCheck, { sleep });
    test.discord.instanceAnswers = [['999999999999999999']];
    const response = await postToken(test, { code: CODE, instance_id: INSTANCE_ID });
    expect(response.statusCode).toBe(403);
    expect(response.body).not.toContain('ticket');
    // Genau eine Wiederholung nach kurzer Wartezeit
    expect(test.discord.instanceIds).toHaveLength(2);
    expect(sleeps).toEqual([1000]);
  });

  it('wartet einmal kurz, wenn der Spieler direkt nach dem Start noch fehlt', async () => {
    const test = startApp(withCheck, { sleep });
    test.discord.instanceAnswers = [[], [USER_ID]];
    const response = await postToken(test, { code: CODE, instance_id: INSTANCE_ID });
    expect(response.statusCode).toBe(200);
    expect(test.discord.instanceIds).toHaveLength(2);
  });

  it('antwortet mit 401, wenn die Instanzabfrage bei Discord scheitert', async () => {
    const test = startApp(withCheck, { sleep });
    test.discord.instanceAnswers = [new Error('kaputt')];
    const response = await postToken(test, { code: CODE, instance_id: INSTANCE_ID });
    expect(response.statusCode).toBe(401);
    expect(response.json()).toEqual({ error: 'auth_failed' });
  });

  it('lässt sich in Produktion nicht ohne Instanzprüfung bauen', () => {
    vi.stubEnv('NODE_ENV', 'production');
    expect(() => buildApp(configFor({ instanceCheck: false }))).toThrow(/Instanzprüfung/);
  });
});

describe('POST /api/token', () => {
  it('stellt nach erfolgreicher Discord-Anmeldung ein gültiges Ticket aus', async () => {
    const now = 1_700_000_000_000;
    const test = startApp({}, { now: () => now });
    const response = await postToken(test, { code: CODE });

    expect(response.statusCode).toBe(200);
    expect(response.headers['cache-control']).toBe('no-store');
    const body = response.json<{ access_token: string; ticket: string; name: string }>();
    expect(Object.keys(body).sort()).toEqual(['access_token', 'name', 'session', 'ticket']);
    expect(body.access_token).toBe(ACCESS_TOKEN);
    expect(body.name).toBe(gameNameFor(USER_ID, SECRET));

    const result = verifyTicket(body.ticket, SECRET, now);
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.claims.uid).toBe(USER_ID);
      expect(result.claims.name).toBe(gameNameFor(USER_ID, SECRET));
      // Das Ticket gilt 30 Sekunden.
      expect(result.claims.exp).toBe(now + 30_000);
    }
    expect(test.discord.codes).toEqual([CODE]);
    expect(test.discord.tokens).toEqual([ACCESS_TOKEN]);
  });

  it('übernimmt die gewünschte Seite ins Ticket, ohne Angabe crew', async () => {
    const test = startApp();
    const sideOf = async (payload: object): Promise<unknown> => {
      const response = await postToken(test, payload);
      expect(response.statusCode).toBe(200);
      // Die Antwort selbst nennt die Seite nicht. Maßgeblich ist allein das signierte Ticket.
      expect(Object.keys(response.json()).sort()).toEqual([
        'access_token',
        'name',
        'session',
        'ticket',
      ]);
      const result = verifyTicket(response.json<{ ticket: string }>().ticket, SECRET);
      return result.ok ? result.claims.side : null;
    };
    expect(await sideOf({ code: CODE })).toBe('crew');
    expect(await sideOf({ code: CODE, side: 'crew' })).toBe('crew');
    expect(await sideOf({ code: CODE, side: 'police' })).toBe('police');
  });

  it('lehnt jede andere Seite mit 400 ab, bevor Discord gefragt wird', async () => {
    const test = startApp();
    for (const side of ['admin', '', 'Police', 'CREW', 'crew ', 1, true, null, ['police'], {}]) {
      const response = await postToken(test, { code: CODE, side });
      expect(response.statusCode, JSON.stringify(side)).toBe(400);
      expect(response.json()).toEqual({ error: 'bad_request' });
    }
    expect(test.discord.codes).toEqual([]);
  });

  it('trägt Seite und geprüfte Instanz zusammen im Ticket', async () => {
    const test = startApp({ instanceCheck: true, discordBotToken: 'bot-token-GEHEIM' });
    const response = await postToken(test, {
      code: CODE,
      instance_id: INSTANCE_ID,
      side: 'police',
    });
    expect(response.statusCode).toBe(200);
    const result = verifyTicket(response.json<{ ticket: string }>().ticket, SECRET);
    expect(result.ok && result.claims.side).toBe('police');
    expect(result.ok && result.claims.iid).toBe(INSTANCE_ID);
  });

  it('party aus der Anfrage wird ignoriert: Kein Ticket dieser Route trägt eine Party', async () => {
    // Wer sein Team selbst wählt, bekäme die Positionen fremder Spieler (Fog-of-War).
    const test = startApp({ instanceCheck: true, discordBotToken: 'bot-token-GEHEIM' });
    const plain = await postToken(test, { code: CODE, instance_id: INSTANCE_ID, side: 'police' });
    expect(plain.statusCode).toBe(200);
    const result = verifyTicket(plain.json<{ ticket: string }>().ticket, SECRET);
    expect(result.ok && 'party' in result.claims).toBe(false);
    // Eine Anfrage mit Party bekommt gar kein Ticket, und Discord wird dafür nicht gefragt.
    const asked = test.discord.codes.length;
    for (const party of [1, 7, 65535, 0, '7', null, [7], { id: 7 }]) {
      for (const field of ['party', 'Party', 'team', 'party_id']) {
        const response = await postToken(test, {
          code: CODE,
          instance_id: INSTANCE_ID,
          [field]: party,
        });
        expect(response.statusCode, `${field}=${JSON.stringify(party)}`).toBe(400);
        expect(response.json()).toEqual({ error: 'bad_request' });
      }
    }
    expect(test.discord.codes).toHaveLength(asked);
  });

  it('nimmt die Identität nur von Discord: Ein mitgeschicktes uid-Feld wird abgelehnt', async () => {
    const test = startApp();
    for (const extra of [{ uid: '1' }, { id: '1' }, { name: 'Boss' }, { access_token: 'x' }]) {
      const response = await postToken(test, { code: CODE, ...extra });
      expect(response.statusCode).toBe(400);
      expect(response.json()).toEqual({ error: 'bad_request' });
    }
    expect(test.discord.codes).toEqual([]);
  });

  it('lehnt fehlenden, leeren, zu langen und falsch typisierten Code ab', async () => {
    const test = startApp();
    const invalid: unknown[] = [{}, { code: '' }, { code: 'x'.repeat(513) }, { code: 123 }];
    invalid.push({ code: ['a'] }, { code: null }, [], 'text', null);
    for (const payload of invalid) {
      const response = await postToken(test, JSON.stringify(payload), {
        'content-type': 'application/json',
      });
      expect(response.statusCode, JSON.stringify(payload)).toBe(400);
      expect(response.json()).toEqual({ error: 'bad_request' });
    }
    expect(test.discord.codes).toEqual([]);

    const longest = await postToken(test, { code: 'x'.repeat(512) });
    expect(longest.statusCode).toBe(200);
  });

  it('lehnt Anfragen ohne JSON-Körper und mit __proto__-Feld ab', async () => {
    const test = startApp();
    const empty = await test.app.inject({ method: 'POST', url: '/api/token' });
    expect(empty.statusCode).toBe(400);
    const form = await postToken(test, `code=${CODE}`, {
      'content-type': 'application/x-www-form-urlencoded',
    });
    expect(form.statusCode).toBe(415);
    expect(form.json()).toEqual({ error: 'bad_request' });
    const poisoned = await postToken(test, `{"code":"${CODE}","__proto__":{"uid":"1"}}`, {
      'content-type': 'application/json',
    });
    expect(poisoned.statusCode).toBe(400);
    expect(test.discord.codes).toEqual([]);
  });

  it('antwortet mit 401 ohne Einzelheiten, wenn Discord die Anmeldung ablehnt', async () => {
    const test = startApp();
    test.discord.exchangeError = new Error(`Discord sagt nein zu ${CODE}`);
    const exchange = await postToken(test, { code: CODE });
    expect(exchange.statusCode).toBe(401);
    expect(exchange.body).toBe('{"error":"auth_failed"}');
    expect(test.discord.tokens).toEqual([]);

    test.discord.exchangeError = null;
    test.discord.userError = new Error(`Token ${ACCESS_TOKEN} ungültig`);
    const user = await postToken(test, { code: CODE });
    expect(user.statusCode).toBe(401);
    expect(user.body).toBe('{"error":"auth_failed"}');
    expect(user.headers['cache-control']).toBe('no-store');
  });

  it('schreibt weder Code noch Access-Token, Ticket oder Geheimnis ins Log', async () => {
    const test = startApp();
    const ok = await postToken(test, { code: CODE });
    // Auch ein Code im Query-String oder in einem Header darf nicht im Log landen.
    await test.app.inject({
      method: 'POST',
      url: `/api/token?code=${CODE}`,
      payload: { code: CODE },
      headers: { authorization: `Bearer ${ACCESS_TOKEN}` },
    });
    test.discord.exchangeError = new Error(`fehlgeschlagen für ${CODE}`);
    await postToken(test, { code: CODE });
    test.discord.exchangeError = null;
    test.discord.userError = new Error(`fehlgeschlagen für ${ACCESS_TOKEN}`);
    await postToken(test, { code: CODE });
    await postToken(test, `{"code":"${CODE}"`, { 'content-type': 'application/json' });
    await postToken(test, { code: CODE, uid: '1' });

    const log = test.logs.join('');
    // Gegenprobe: Das Log wurde wirklich abgefangen und enthält die erwarteten Zeilen.
    expect(log).toContain('Discord-Anmeldung fehlgeschlagen');
    expect(log).toContain('"url":"/api/token"');
    expect(test.logs.length).toBeGreaterThan(8);
    expect(log).not.toContain(CODE);
    expect(log).not.toContain(ACCESS_TOKEN);
    expect(log).not.toContain(ok.json<{ ticket: string }>().ticket);
    expect(log).not.toContain(SECRET);
    expect(log).not.toContain('client-secret-GEHEIM');
  });

  it('existiert im Entwicklermodus nicht', async () => {
    const test = startApp({ authMode: 'dev' });
    const response = await postToken(test, { code: CODE });
    expect(response.statusCode).toBe(404);
    expect(test.discord.codes).toEqual([]);
  });
});

describe('POST /api/dev-login', () => {
  const devLogin = ({ app }: TestApp, payload: object): Promise<LightMyRequestResponse> =>
    app.inject({ method: 'POST', url: '/api/dev-login', payload });

  it('stellt im Entwicklermodus ein Ticket mit bereinigtem Namen aus', async () => {
    const now = 1_700_000_000_000;
    const test = startApp(
      { authMode: 'dev', discordClientId: null, discordClientSecret: null },
      { now: () => now },
    );
    const response = await devLogin(test, { name: '  Ali\u0000ce‮\n ' });
    expect(response.statusCode).toBe(200);
    expect(response.headers['cache-control']).toBe('no-store');
    const body = response.json<{ ticket: string; name: string }>();
    expect(Object.keys(body).sort()).toEqual(['name', 'session', 'ticket']);
    expect(body.name).toBe('Alice');

    const result = verifyTicket(body.ticket, SECRET, now);
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.claims.name).toBe('Alice');
      expect(result.claims.uid).toMatch(/^dev:[0-9a-f]{12}$/);
      expect(result.claims.exp).toBe(now + 30_000);
    }
    // Nach 30 Sekunden ist es wertlos.
    expect(verifyTicket(body.ticket, SECRET, now + 30_000)).toEqual({
      ok: false,
      error: 'expired',
    });
  });

  it('vergibt Standardnamen und jedes Mal eine neue uid', async () => {
    const test = startApp({ authMode: 'dev' });
    const first = (await devLogin(test, {})).json<{ ticket: string; name: string }>();
    const second = (await devLogin(test, { name: '​ \u0007' })).json<{
      ticket: string;
      name: string;
    }>();
    expect(first.name).toBe('Tester');
    expect(second.name).toBe('Spieler');
    const a = verifyTicket(first.ticket, SECRET);
    const b = verifyTicket(second.ticket, SECRET);
    expect(a.ok && b.ok && a.claims.uid !== b.claims.uid).toBe(true);
  });

  it('übernimmt die gewünschte Seite ins Ticket, ohne Angabe crew', async () => {
    const test = startApp({ authMode: 'dev' });
    const sideOf = async (payload: object): Promise<unknown> => {
      const response = await devLogin(test, payload);
      expect(response.statusCode).toBe(200);
      expect(Object.keys(response.json()).sort()).toEqual(['name', 'session', 'ticket']);
      const result = verifyTicket(response.json<{ ticket: string }>().ticket, SECRET);
      return result.ok ? result.claims.side : null;
    };
    expect(await sideOf({})).toBe('crew');
    expect(await sideOf({ name: 'Anna' })).toBe('crew');
    expect(await sideOf({ name: 'Anna', side: 'crew' })).toBe('crew');
    expect(await sideOf({ name: 'Ben', side: 'police' })).toBe('police');
    expect(await sideOf({ side: 'police' })).toBe('police');
  });

  it('lehnt jede andere Seite mit 400 ab', async () => {
    const test = startApp({ authMode: 'dev' });
    for (const side of ['admin', '', 'Police', 'CREW', 'crew ', 1, true, null, ['police'], {}]) {
      const response = await devLogin(test, { name: 'Anna', side });
      expect(response.statusCode, JSON.stringify(side)).toBe(400);
      expect(response.json()).toEqual({ error: 'bad_request' });
    }
  });

  it('party nur über dev-login: 0 oder ohne Angabe allein, sonst die genannte Party', async () => {
    const test = startApp({ authMode: 'dev' });
    const partyOf = async (payload: object): Promise<unknown> => {
      const response = await devLogin(test, payload);
      expect(response.statusCode).toBe(200);
      // Die Antwort bleibt wie in M2: Die Party steht nur im signierten Ticket.
      expect(Object.keys(response.json()).sort()).toEqual(['name', 'session', 'ticket']);
      const result = verifyTicket(response.json<{ ticket: string }>().ticket, SECRET);
      return result.ok ? (result.claims.party ?? 0) : null;
    };
    expect(await partyOf({})).toBe(0);
    expect(await partyOf({ name: 'Anna', party: 0 })).toBe(0);
    expect(await partyOf({ name: 'Anna', party: 1 })).toBe(1);
    expect(await partyOf({ name: 'Ben', side: 'police', party: 65535 })).toBe(65535);
  });

  it('lehnt jede ungültige Party mit 400 ab', async () => {
    const test = startApp({ authMode: 'dev' });
    for (const party of [-1, 65536, 1.5, '7', true, null, [1], {}]) {
      const response = await devLogin(test, { name: 'Anna', party });
      expect(response.statusCode, JSON.stringify(party)).toBe(400);
      expect(response.json()).toEqual({ error: 'bad_request' });
    }
  });

  it('lehnt zu lange Namen, falsche Typen und zusätzliche Felder ab', async () => {
    const test = startApp({ authMode: 'dev' });
    for (const payload of [{ name: 'x'.repeat(33) }, { name: 7 }, { name: 'A', uid: 'dev:1' }]) {
      const response = await devLogin(test, payload);
      expect(response.statusCode).toBe(400);
      expect(response.json()).toEqual({ error: 'bad_request' });
    }
    expect((await devLogin(test, { name: 'x'.repeat(32) })).statusCode).toBe(200);
  });

  it('existiert im Discord-Modus nicht', async () => {
    const test = startApp({ authMode: 'discord' });
    const response = await devLogin(test, { name: 'Alice' });
    expect(response.statusCode).toBe(404);
    expect(response.json()).toEqual({ error: 'not_found' });
  });

  it('lässt sich mit NODE_ENV=production gar nicht erst bauen', () => {
    for (const value of ['production', ' Production ']) {
      vi.stubEnv('NODE_ENV', value);
      expect(() => buildApp(configFor({ authMode: 'dev' })), value).toThrow(/nie in Produktion/);
    }
  });
});

describe('Origin-Prüfung', () => {
  const allowedOrigins = ['https://112233445566778899.discordsays.com', 'https://heatrush.test'];

  it('lässt erlaubte Origins und Anfragen ohne Origin durch', async () => {
    const test = startApp({ allowedOrigins });
    for (const origin of allowedOrigins) {
      expect((await postToken(test, { code: CODE }, { origin })).statusCode).toBe(200);
    }
    expect((await postToken(test, { code: CODE })).statusCode).toBe(200);
  });

  it('weist fremde Origins mit 403 ab, bevor Discord gefragt wird', async () => {
    const test = startApp({ allowedOrigins });
    const foreign = ['https://evil.example', 'null', 'https://heatrush.test.evil.example'];
    foreign.push('http://heatrush.test', 'https://heatrush.test/', 'HTTPS://HEATRUSH.TEST');
    for (const origin of foreign) {
      const response = await postToken(test, { code: CODE }, { origin });
      expect(response.statusCode, origin).toBe(403);
      expect(response.json()).toEqual({ error: 'forbidden_origin' });
    }
    expect(test.discord.codes).toEqual([]);
  });

  it('prüft nur POST und nur, wenn Origins konfiguriert sind', async () => {
    const strict = startApp({ allowedOrigins });
    const health = await strict.app.inject({
      url: '/api/health',
      headers: { origin: 'https://evil.example' },
    });
    expect(health.statusCode).toBe(200);

    const open = startApp({ allowedOrigins: null });
    const response = await postToken(open, { code: CODE }, { origin: 'http://localhost:5173' });
    expect(response.statusCode).toBe(200);
  });
});

describe('Allgemeines Verhalten', () => {
  const expectBaseHeaders = (headers: Record<string, unknown>): void => {
    expect(headers['x-content-type-options']).toBe('nosniff');
    expect(headers['referrer-policy']).toBe('no-referrer');
    expect(headers['cache-control']).toBe('no-store');
    expect(headers['set-cookie']).toBeUndefined();
    expect(headers['access-control-allow-origin']).toBeUndefined();
  };

  it('meldet sich unter /api/health', async () => {
    const { app } = startApp();
    const response = await app.inject({ url: '/api/health' });
    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({ ok: true });
    expectBaseHeaders(response.headers);
  });

  it('antwortet auf unbekannte Routen und Methoden mit 404', async () => {
    const { app } = startApp();
    for (const [method, url] of [
      ['GET', '/'],
      ['GET', '/api/token'],
      ['POST', '/api/health'],
      ['PUT', '/api/token'],
      ['GET', '/api/unbekannt'],
      ['OPTIONS', '/api/token'],
    ] as const) {
      const response = await app.inject({ method, url });
      expect(response.statusCode, `${method} ${url}`).toBe(404);
      expect(response.json()).toEqual({ error: 'not_found' });
      expectBaseHeaders(response.headers);
    }
  });

  it('lehnt zu große Anfragekörper ab', async () => {
    const test = startApp();
    const response = await postToken(test, JSON.stringify({ code: 'x'.repeat(5000) }), {
      'content-type': 'application/json',
    });
    expect(response.statusCode).toBe(413);
    expect(response.json()).toEqual({ error: 'bad_request' });
    expect(test.discord.codes).toEqual([]);
  });

  it('verrät in Fehlerantworten weder Stacktrace noch Fehlermeldung', async () => {
    const test = startApp(
      {},
      {
        now: () => {
          throw new Error('interner Absturz mit Einzelheiten');
        },
      },
    );
    const internal = await postToken(test, { code: CODE });
    expect(internal.statusCode).toBe(500);
    expect(internal.body).toBe('{"error":"internal"}');
    expectBaseHeaders(internal.headers);
    // Der Fehler steht dafür im Server-Log.
    expect(test.logs.join('')).toContain('interner Absturz mit Einzelheiten');

    const malformed = await postToken(test, '{"code": kaputt', {
      'content-type': 'application/json',
    });
    expect(malformed.statusCode).toBe(400);
    expect(malformed.body).toBe('{"error":"bad_request"}');

    const badUrl = await test.app.inject({ url: '/api/%zz' });
    expect(badUrl.statusCode).toBe(400);
    expect(badUrl.body).toBe('{"error":"bad_request"}');
    expectBaseHeaders(badUrl.headers);
  });

  /** Sendet count Anfragen und erwartet bei jeder den Status status. */
  const flood = async (
    app: TestApp['app'],
    count: number,
    status: number,
    request: InjectOptions,
  ): Promise<void> => {
    for (let i = 0; i < count; i += 1) {
      const response = await app.inject(request);
      if (response.statusCode !== status) {
        throw new Error(`Anfrage ${i}: ${response.statusCode} statt ${status}`);
      }
    }
  };

  it('dämpft Fluten von Anmeldungen: Nach dem großzügigen Limit folgt 429', async () => {
    const { app } = startApp();
    const login = { method: 'POST', url: '/api/token', payload: { code: CODE } } as const;
    await flood(app, RATE_LIMIT_MAX, 200, login);
    const limited = await app.inject(login);
    expect(limited.statusCode).toBe(429);
    expect(limited.json()).toEqual({ error: 'rate_limited' });
    expect(limited.headers['retry-after']).toBeDefined();
    // Unbekannte Pfade haben ihren eigenen Zähler und ihr eigenes Limit.
    await flood(app, RATE_LIMIT_MAX, 404, { url: '/gibt-es-nicht' });
    expect((await app.inject({ url: '/gibt-es-nicht' })).statusCode).toBe(429);
  });

  it('lässt sich das Anmelde-Limit nicht von anderen Anfragen aufbrauchen', async () => {
    // Hinter einem Proxy kommen alle Anfragen von derselben Adresse. Ein einzelner Client darf
    // mit billigen Anfragen nicht allen anderen die Anmeldung sperren.
    const { app } = startApp();
    await flood(app, RATE_LIMIT_MAX + 50, 200, { url: '/api/health' });
    await flood(app, RATE_LIMIT_MAX, 404, { url: '/gibt-es-nicht' });
    await flood(app, 50, 429, { url: '/gibt-es-nicht' });
    // Anmeldungen mit ungültigem Inhalt scheitern an der Prüfung, bevor sie zählen.
    await flood(app, RATE_LIMIT_MAX + 50, 400, {
      method: 'POST',
      url: '/api/token',
      payload: { code: CODE, unbekannt: 1 },
    });
    const honest = await app.inject({ method: 'POST', url: '/api/token', payload: { code: CODE } });
    expect(honest.statusCode).toBe(200);
    expect((await app.inject({ url: '/api/health' })).statusCode).toBe(200);
  });

  it('gibt auch der Entwickler-Anmeldung ein eigenes Limit', async () => {
    const { app } = startApp({ authMode: 'dev', discordClientId: null, discordClientSecret: null });
    await flood(app, RATE_LIMIT_MAX, 404, { url: '/gibt-es-nicht' });
    const login = { method: 'POST', url: '/api/dev-login', payload: {} } as const;
    await flood(app, RATE_LIMIT_MAX, 200, login);
    expect((await app.inject(login)).statusCode).toBe(429);
  });

  it('verlangt im Discord-Modus Zugangsdaten oder ein Gateway', () => {
    const config = configFor({ discordClientId: null, discordClientSecret: null });
    expect(() => buildApp(config)).toThrow(/DISCORD_CLIENT_ID/);
    expect(() => buildApp(configFor({ sessionSecret: 'zu kurz' }))).toThrow(/SESSION_SECRET/);
  });
});
