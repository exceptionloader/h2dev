import { describe, expect, it } from 'vitest';
import {
  DiscordError,
  createDiscordGateway,
  type DiscordGateway,
  type FetchInitLike,
  type FetchResponseLike,
} from '../src/index';
import { ACCESS_TOKEN, CODE, USER_ID } from './helpers';

const CLIENT_ID = '112233445566778899';
const CLIENT_SECRET = 'client-secret-GEHEIM';
const BOT_TOKEN = 'bot-token-GEHEIM';
const INSTANCE = 'i-1234567890-gc-912952092627435520-912954213460484116';

interface Call {
  url: string;
  init: FetchInitLike;
}

type Reply = FetchResponseLike | Error | ((init: FetchInitLike) => Promise<FetchResponseLike>);

const json = (data: unknown, status = 200): FetchResponseLike => ({
  ok: status >= 200 && status < 300,
  status,
  json: async () => data,
});

/** Baut ein Gateway, dessen fetch nie das Netz berührt, sondern die Antwort aus dem Test liefert. */
function gatewayWith(reply: Reply, timeoutMs = 5_000): { gateway: DiscordGateway; calls: Call[] } {
  const calls: Call[] = [];
  const gateway = createDiscordGateway({
    clientId: CLIENT_ID,
    clientSecret: CLIENT_SECRET,
    botToken: BOT_TOKEN,
    timeoutMs,
    fetch: async (url, init) => {
      calls.push({ url, init });
      if (reply instanceof Error) throw reply;
      return typeof reply === 'function' ? reply(init) : reply;
    },
  });
  return { gateway, calls };
}

async function failure(promise: Promise<unknown>): Promise<DiscordError> {
  const error = await promise.then(
    () => null,
    (reason: unknown) => reason,
  );
  expect(error).toBeInstanceOf(DiscordError);
  const discordError = error as DiscordError;
  // Weder Meldung noch Stack noch zusätzliche Felder dürfen Geheimnisse enthalten.
  const text = `${discordError.message}\n${discordError.stack}\n${JSON.stringify(discordError)}`;
  for (const secret of [CODE, ACCESS_TOKEN, CLIENT_SECRET, BOT_TOKEN]) {
    expect(text).not.toContain(secret);
  }
  expect(discordError.cause).toBeUndefined();
  return discordError;
}

describe('exchangeCode', () => {
  it('schickt den Code als Formular an den Token-Endpunkt von Discord', async () => {
    const { gateway, calls } = gatewayWith(json({ access_token: ACCESS_TOKEN, scope: 'identify' }));
    await expect(gateway.exchangeCode(CODE)).resolves.toBe(ACCESS_TOKEN);

    expect(calls).toHaveLength(1);
    const { url, init } = calls[0] as Call;
    expect(url).toBe('https://discord.com/api/oauth2/token');
    expect(init.method).toBe('POST');
    expect(init.redirect).toBe('error');
    expect(init.signal).toBeInstanceOf(AbortSignal);
    const headers = new Headers(init.headers);
    expect(headers.get('content-type')).toBe('application/x-www-form-urlencoded');
    expect(headers.has('authorization')).toBe(false);
    expect([...new URLSearchParams(init.body)]).toEqual([
      ['client_id', CLIENT_ID],
      ['client_secret', CLIENT_SECRET],
      ['grant_type', 'authorization_code'],
      ['code', CODE],
    ]);
  });

  it('kodiert den Code, damit er keine eigenen Formularfelder einschleusen kann', async () => {
    const { gateway, calls } = gatewayWith(json({ access_token: ACCESS_TOKEN }));
    const hostile = 'x&client_id=666&grant_type=client_credentials#\r\n ü';
    await gateway.exchangeCode(hostile);
    const form = new URLSearchParams((calls[0] as Call).init.body);
    expect(form.getAll('client_id')).toEqual([CLIENT_ID]);
    expect(form.getAll('grant_type')).toEqual(['authorization_code']);
    expect(form.getAll('code')).toEqual([hostile]);
  });

  it('lehnt fehlerhafte Antworten ab', async () => {
    const malformed: unknown[] = [{}, { access_token: '' }, { access_token: 12345 }, null, []];
    malformed.push({ access_token: 'mit leerzeichen' }, { access_token: 'zeile\r\numbruch' });
    malformed.push({ access_token: 'x'.repeat(513) }, { access_token: null }, 'text', 42);
    for (const data of malformed) {
      const error = await failure(gatewayWith(json(data)).gateway.exchangeCode(CODE));
      expect(error.step).toBe('token');
      expect(error.failure, JSON.stringify(data)).toBe('bad_response');
    }
  });

  it('meldet HTTP-Fehler mit Status, aber ohne Antworttext', async () => {
    let cancelled = false;
    const response: FetchResponseLike = {
      ok: false,
      status: 400,
      json: async () => ({ error: 'invalid_grant', error_description: `Invalid "code": ${CODE}` }),
      body: {
        cancel: async () => {
          cancelled = true;
        },
      },
    };
    const error = await failure(gatewayWith(response).gateway.exchangeCode(CODE));
    expect(error).toMatchObject({ step: 'token', failure: 'http_status', status: 400 });
    expect(cancelled).toBe(true);
  });

  it('meldet Netzwerkfehler und kaputtes JSON ohne die ursprüngliche Meldung', async () => {
    const network = new Error(`connect ECONNREFUSED beim Senden von code=${CODE}`);
    const first = await failure(gatewayWith(network).gateway.exchangeCode(CODE));
    expect(first).toMatchObject({ step: 'token', failure: 'network', status: null });

    const broken: FetchResponseLike = {
      ok: true,
      status: 200,
      json: async () => {
        throw new SyntaxError(`Unexpected token in ${ACCESS_TOKEN}`);
      },
    };
    const second = await failure(gatewayWith(broken).gateway.exchangeCode(CODE));
    expect(second).toMatchObject({ step: 'token', failure: 'bad_response' });
  });

  it('bricht nach Ablauf der Frist ab', async () => {
    const hanging = (init: FetchInitLike): Promise<FetchResponseLike> =>
      new Promise((_resolve, reject) => {
        init.signal.addEventListener('abort', () => reject(init.signal.reason));
      });
    const error = await failure(gatewayWith(hanging, 20).gateway.exchangeCode(CODE));
    expect(error).toMatchObject({ step: 'token', failure: 'network' });
  });
});

describe('fetchUserId', () => {
  it('fragt /users/@me mit dem Access-Token als Bearer ab', async () => {
    const { gateway, calls } = gatewayWith(json({ id: USER_ID, username: 'mara', bot: false }));
    await expect(gateway.fetchUserId(ACCESS_TOKEN)).resolves.toBe(USER_ID);

    expect(calls).toHaveLength(1);
    const { url, init } = calls[0] as Call;
    expect(url).toBe('https://discord.com/api/users/@me');
    expect(init.method).toBe('GET');
    expect(init.body).toBeUndefined();
    expect(init.redirect).toBe('error');
    expect(init.signal).toBeInstanceOf(AbortSignal);
    expect(new Headers(init.headers).get('authorization')).toBe(`Bearer ${ACCESS_TOKEN}`);
    // Das Client-Secret hat in dieser Anfrage nichts verloren.
    expect(JSON.stringify(init)).not.toContain(CLIENT_SECRET);
  });

  it('lehnt Antworten ohne gültige User-ID ab', async () => {
    const malformed: unknown[] = [{}, { id: 123456789012345 }, { id: '' }, { id: '1234' }, null];
    malformed.push(
      { id: 'abc' },
      { id: `${USER_ID} ` },
      { id: `dev:${USER_ID}` },
      { id: [USER_ID] },
    );
    malformed.push({ id: '1'.repeat(26) }, { user: { id: USER_ID } }, { id: `${USER_ID}\n1` });
    for (const data of malformed) {
      const error = await failure(gatewayWith(json(data)).gateway.fetchUserId(ACCESS_TOKEN));
      expect(error.step).toBe('user');
      expect(error.failure, JSON.stringify(data)).toBe('bad_response');
    }
  });

  it('meldet abgelehnte Tokens und Netzwerkfehler ohne das Token', async () => {
    const unauthorized = await failure(
      gatewayWith(json({ message: '401: Unauthorized' }, 401)).gateway.fetchUserId(ACCESS_TOKEN),
    );
    expect(unauthorized).toMatchObject({ step: 'user', failure: 'http_status', status: 401 });

    const network = new TypeError(`fetch failed (Bearer ${ACCESS_TOKEN})`);
    const failed = await failure(gatewayWith(network).gateway.fetchUserId(ACCESS_TOKEN));
    expect(failed).toMatchObject({ step: 'user', failure: 'network' });
  });
});

describe('fetchInstanceUserIds', () => {
  it('fragt die Instanz mit dem Bot-Token ab und liefert die Teilnehmer', async () => {
    const { gateway, calls } = gatewayWith(
      json({
        application_id: CLIENT_ID,
        instance_id: INSTANCE,
        users: [USER_ID, '222222222222222222'],
      }),
    );
    await expect(gateway.fetchInstanceUserIds(INSTANCE)).resolves.toEqual([
      USER_ID,
      '222222222222222222',
    ]);
    expect(calls).toHaveLength(1);
    expect(calls[0]!.url).toBe(
      `https://discord.com/api/applications/${CLIENT_ID}/activity-instances/${INSTANCE}`,
    );
    expect(calls[0]!.init.method).toBe('GET');
    expect(calls[0]!.init.headers.authorization).toBe(`Bot ${BOT_TOKEN}`);
    expect(calls[0]!.init.redirect).toBe('error');
  });

  it('liefert null, wenn Discord die Instanz nicht kennt', async () => {
    const { gateway } = gatewayWith(json({ message: 'Unknown Activity Instance' }, 404));
    await expect(gateway.fetchInstanceUserIds(INSTANCE)).resolves.toBeNull();
  });

  it('setzt nur harmlose Instanz-IDs in die URL ein', async () => {
    const { gateway, calls } = gatewayWith(json({ users: [USER_ID] }));
    for (const bad of ['', '../../users/@me', 'a?b=c', 'a b', 'x'.repeat(129)]) {
      const error = await failure(gateway.fetchInstanceUserIds(bad));
      expect(error.step).toBe('instance');
    }
    expect(calls).toHaveLength(0);
  });

  it('lehnt unerwartete Antworten und andere Fehler ab', async () => {
    for (const data of [{}, { users: 'x' }, { users: [5] }, { users: ['abc'] }]) {
      const { gateway } = gatewayWith(json(data));
      expect((await failure(gateway.fetchInstanceUserIds(INSTANCE))).failure).toBe('bad_response');
    }
    const { gateway } = gatewayWith(json({ message: 'nein' }, 401));
    const error = await failure(gateway.fetchInstanceUserIds(INSTANCE));
    expect(error.failure).toBe('http_status');
    expect(error.status).toBe(401);
  });

  it('scheitert ohne Bot-Token, statt ohne Anmeldung zu fragen', async () => {
    const gateway = createDiscordGateway({
      clientId: CLIENT_ID,
      clientSecret: CLIENT_SECRET,
      fetch: async () => json({ users: [USER_ID] }),
    });
    await failure(gateway.fetchInstanceUserIds(INSTANCE));
  });
});
