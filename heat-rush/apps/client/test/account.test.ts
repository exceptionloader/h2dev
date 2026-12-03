import { describe, expect, it } from 'vitest';
import {
  AccountApi,
  MAX_SELL_ITEMS,
  PendingWrites,
  inventoryQty,
  parseLocker,
  parseMe,
  parseShop,
  type HttpResponseLike,
  type HttpSend,
} from '../src/account';

/** Eine Anfrage, wie sie beim falschen Server ankäme. */
interface SentRequest {
  method: string;
  path: string;
  headers: Readonly<Record<string, string>>;
  body: Record<string, unknown> | undefined;
}

type Reply = { status: number; body?: unknown; headers?: Record<string, string> } | 'network';

function response(reply: Exclude<Reply, 'network'>): HttpResponseLike {
  const headers = new Map(Object.entries(reply.headers ?? {}));
  return {
    status: reply.status,
    headers: { get: (name) => headers.get(name.toLowerCase()) ?? null },
    json: () =>
      reply.body === undefined
        ? Promise.reject(new Error('kein JSON'))
        : Promise.resolve(reply.body),
  };
}

/** Ein Server zum Mitschreiben: antwortet der Reihe nach mit den vorgegebenen Antworten. */
function fakeServer(replies: Reply[]): { send: HttpSend; sent: SentRequest[] } {
  const sent: SentRequest[] = [];
  const send: HttpSend = (method, path, headers, body) => {
    sent.push({
      method,
      path,
      headers,
      body: body === undefined ? undefined : (JSON.parse(body) as Record<string, unknown>),
    });
    const reply = replies.shift() ?? { status: 500 };
    if (reply === 'network') return Promise.reject(new TypeError('Failed to fetch'));
    return Promise.resolve(response(reply));
  };
  return { send, sent };
}

const ID_A = '0a0a0a0a-0000-4000-8000-00000000000a';
const ID_B = '0b0b0b0b-0000-4000-8000-00000000000b';

function idems(): () => string {
  let next = 0;
  return () => {
    next++;
    return `00000000-0000-4000-8000-${String(next).padStart(12, '0')}`;
  };
}

function api(replies: Reply[], sessions: string[] = ['sitzung-2']) {
  const server = fakeServer(replies);
  let signIns = 0;
  const account = new AccountApi(
    server.send,
    () => {
      signIns++;
      const session = sessions.shift();
      return session === undefined ? Promise.reject(new Error('aus')) : Promise.resolve(session);
    },
    idems(),
  );
  account.setSession('sitzung-1');
  return { account, sent: server.sent, signIns: () => signIns };
}

const SOLD = { status: 200, body: { sold: 2, cash: 300, balance: 1300 } };

describe('Schreibanfragen mit Idempotenz-Schlüssel', () => {
  it('schickt nach einem Netzfehler denselben Inhalt mit demselben Schlüssel', async () => {
    const { account, sent } = api(['network', SOLD]);
    const first = await account.sell(7, [ID_A, ID_B]);
    expect(first).toEqual({ ok: false, error: 'network' });
    // Der Spieler (oder die automatische Wiederholung) schickt denselben Wunsch noch einmal.
    const second = await account.sell(7, [ID_B, ID_A]);
    expect(second).toEqual({ ok: true, value: { sold: 2, cash: 300, balance: 1300 } });
    expect(sent).toHaveLength(2);
    expect(sent[1]!.body!.idem).toBe(sent[0]!.body!.idem);
    expect(account.writes.size).toBe(0);
  });

  it('gibt jedem neuen Wunsch einen neuen Schlüssel, auch mit gleichem Inhalt', async () => {
    const { account, sent } = api([SOLD, SOLD]);
    await account.sell(7, [ID_A]);
    await account.sell(7, [ID_A]);
    expect(sent[0]!.body!.idem).not.toBe(sent[1]!.body!.idem);
  });

  it('nimmt für anderen Inhalt nie den offenen Schlüssel (sonst key_reuse)', async () => {
    const { account, sent } = api(['network', SOLD]);
    await account.sell(7, [ID_A]);
    await account.sell(7, [ID_A, ID_B]);
    expect(sent[1]!.body!.idem).not.toBe(sent[0]!.body!.idem);
  });

  it('wertet einen Serverfehler (5xx) wie einen Netzfehler: Wiederholung mit demselben Schlüssel', async () => {
    const { account, sent } = api([{ status: 503 }, SOLD]);
    expect(await account.sell(3, [ID_A])).toEqual({ ok: false, error: 'network' });
    await account.sell(3, [ID_A]);
    expect(sent[1]!.body!.idem).toBe(sent[0]!.body!.idem);
  });

  it('verbraucht den Schlüssel bei einer endgültigen Ablehnung', async () => {
    const { account, sent } = api([{ status: 409, body: { error: 'price_changed' } }, SOLD]);
    expect(await account.sell(3, [ID_A])).toEqual({ ok: false, error: 'price_changed' });
    await account.sell(3, [ID_A]);
    expect(sent[1]!.body!.idem).not.toBe(sent[0]!.body!.idem);
  });

  it('PendingWrites hält einen Schlüssel pro offenem Inhalt', () => {
    const writes = new PendingWrites(idems());
    const a = writes.idemFor('buy:x:1');
    expect(writes.idemFor('buy:x:1')).toBe(a);
    expect(writes.idemFor('buy:x:2')).not.toBe(a);
    writes.settle('buy:x:1');
    expect(writes.idemFor('buy:x:1')).not.toBe(a);
  });
});

describe('Der Client nennt nie Preis, Betrag oder Konto', () => {
  it('Verkauf: nur Schlüssel, Periode und Item-IDs', async () => {
    const { account, sent } = api([SOLD]);
    await account.sell(9, [ID_A, ID_A, ID_B]);
    expect(Object.keys(sent[0]!.body!).sort()).toEqual(['idem', 'item_ids', 'period']);
    // Doppelte IDs gehen nur einmal raus (die API verlangt eindeutige).
    expect(sent[0]!.body!.item_ids).toEqual([ID_A, ID_B]);
    expect(sent[0]!.path).toBe('/api/fence/sell');
    expect(sent[0]!.headers.Authorization).toBe('Bearer sitzung-1');
  });

  it('Kauf: nur Schlüssel, Ware und Menge', async () => {
    const { account, sent } = api([{ status: 200, body: { balance: 5, inventory: [] } }]);
    const sku = 'ware';
    await account.buy(sku, 2);
    expect(sent[0]!.body).toEqual({ idem: sent[0]!.body!.idem, sku, qty: 2 });
  });

  it('Beitritt: nur die gewünschte Seite', async () => {
    const { account, sent } = api([{ status: 200, body: { ticket: 'abc' } }]);
    expect(await account.join('police')).toEqual({ ok: true, value: 'abc' });
    expect(sent[0]!.body).toEqual({ side: 'police' });
  });

  it('schickt unsinnige Wünsche gar nicht erst', async () => {
    const { account, sent } = api([]);
    expect((await account.sell(1, [])).ok).toBe(false);
    expect((await account.sell(1, ['keine-uuid'])).ok).toBe(false);
    const many = Array.from(
      { length: MAX_SELL_ITEMS + 1 },
      (_, i) => `00000000-0000-4000-8000-${String(i).padStart(12, '0')}`,
    );
    expect((await account.sell(1, many)).ok).toBe(false);
    expect((await account.buy('ware', 0)).ok).toBe(false);
    expect((await account.buy('ware', 11)).ok).toBe(false);
    expect((await account.buy('ware', 1.5)).ok).toBe(false);
    expect(sent).toHaveLength(0);
  });
});

describe('Sitzung', () => {
  it('meldet sich nach 401 genau einmal neu an und wiederholt die Anfrage', async () => {
    const { account, sent, signIns } = api([
      { status: 401, body: { error: 'session_replaced' } },
      { status: 200, body: { ticket: 't' } },
    ]);
    expect(await account.join('crew')).toEqual({ ok: true, value: 't' });
    expect(signIns()).toBe(1);
    expect(sent[1]!.headers.Authorization).toBe('Bearer sitzung-2');
  });

  it('gibt nach dem zweiten 401 auf, ohne Schleife', async () => {
    const { account, sent, signIns } = api([
      { status: 401, body: { error: 'unauthorized' } },
      { status: 401, body: { error: 'unauthorized' } },
      { status: 200, body: { ticket: 't' } },
    ]);
    expect(await account.join('crew')).toEqual({ ok: false, error: 'unauthorized' });
    expect(signIns()).toBe(1);
    expect(sent).toHaveLength(2);
  });

  it('behält beim Verkauf nach 401 denselben Schlüssel (der Server hat nichts gebucht)', async () => {
    const { account, sent } = api([{ status: 401, body: { error: 'session_expired' } }, SOLD]);
    await account.sell(2, [ID_A]);
    expect(sent[1]!.body!.idem).toBe(sent[0]!.body!.idem);
  });

  it('liest Wartezeiten aus retry_in_s oder dem Kopf retry-after', async () => {
    const { account } = api([
      { status: 409, body: { error: 'round_closed', retry_in_s: 42 } },
      { status: 429, body: { error: 'rate_limited' }, headers: { 'retry-after': '7' } },
      { status: 429, body: { error: 'rate_limited' } },
    ]);
    expect(await account.join('crew')).toEqual({ ok: false, error: 'round_closed', retryInS: 42 });
    expect(await account.join('crew')).toEqual({ ok: false, error: 'rate_limited', retryInS: 7 });
    expect(await account.join('crew')).toEqual({ ok: false, error: 'rate_limited' });
  });

  it('macht aus unbekannten Fehlern und kaputten Antworten "unknown"', async () => {
    const { account } = api([
      { status: 409, body: { error: 'ganz_neu' } },
      { status: 200, body: { ticket: 42 } },
      { status: 200 },
    ]);
    expect(await account.join('crew')).toEqual({ ok: false, error: 'unknown' });
    expect(await account.join('crew')).toEqual({ ok: false, error: 'unknown' });
    expect(await account.join('crew')).toEqual({ ok: false, error: 'unknown' });
  });
});

describe('Antworten der API prüfen', () => {
  const me = {
    name: 'Anna',
    cash: 1200,
    rep: 30,
    rank_points: 4,
    in_city: false,
    round: { phase: 'final', joinable: false, ends_in_s: 120, side: 'crew' },
    notices: [
      { kind: 'compensation', cash: 250 },
      { kind: 'anderes', cash: 9 },
    ],
  };

  it('liest das Konto mit Runde und Entschädigungen', () => {
    expect(parseMe(me)).toEqual({
      name: 'Anna',
      cash: 1200,
      rep: 30,
      rankPoints: 4,
      inCity: false,
      round: { phase: 'final', joinable: false, endsInS: 120, side: 'crew' },
      compensations: [250],
    });
    expect(parseMe({ ...me, round: null })?.round).toBeNull();
  });

  it('verwirft Konten mit falschen Werten', () => {
    for (const broken of [
      null,
      [],
      { ...me, cash: -1 },
      { ...me, cash: 1.5 },
      { ...me, rep: '30' },
      { ...me, in_city: 'nein' },
      { ...me, round: { phase: 'später', joinable: true, ends_in_s: 1 } },
    ]) {
      expect(parseMe(broken)).toBeNull();
    }
  });

  it('liest das Schließfach und verwirft fremde ID-Formen', () => {
    const locker = {
      period: 12,
      expires_in_s: 300,
      items: [{ id: ID_A, type: 9, base_value: 100, price: 80 }],
      inventory: [{ sku: 'ware', qty: 2 }],
    };
    expect(parseLocker(locker)).toEqual({
      period: 12,
      expiresInS: 300,
      items: [{ id: ID_A, type: 9, price: 80 }],
      inventory: [{ sku: 'ware', qty: 2 }],
    });
    const upper = { ...locker, items: [{ id: ID_A.toUpperCase(), type: 9, price: 80 }] };
    expect(parseLocker(upper)).toBeNull();
    expect(parseLocker({ ...locker, items: [{ id: ID_A, type: 9, price: -5 }] })).toBeNull();
    expect(parseLocker({ ...locker, inventory: null })).toBeNull();
  });

  it('liest den Laden und zählt Mengen im Inventar', () => {
    expect(parseShop({ offers: [{ sku: 'ware', price: 500, max_qty: 1 }] })).toEqual([
      { sku: 'ware', price: 500, maxQty: 1 },
    ]);
    expect(parseShop({ offers: [{ sku: 'ware', price: '500', max_qty: 1 }] })).toBeNull();
    expect(
      inventoryQty(
        [
          { sku: 'a', qty: 2 },
          { sku: 'b', qty: 5 },
        ],
        'b',
      ),
    ).toBe(5);
    expect(inventoryQty([], 'b')).toBe(0);
  });
});
