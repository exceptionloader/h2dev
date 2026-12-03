import { createHmac } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import {
  issueSessionToken,
  issueTicket,
  MAX_SESSION_TOKEN_LENGTH,
  SESSION_TTL_MS,
  SESSION_VERSION,
  verifySessionToken,
  verifyTicket,
} from '../src/index';

const secret = 'test-secret-test-secret-test-secret-1234';
const other = 'other-secret-other-secret-other-secret-99';
const now = 1_700_000_000_000;

const base = { uid: '123456789012345678', accountId: 7, epoch: 3, name: 'Alice', secret, now };

/** Signiert beliebige Nutzdaten wie eine echte Sitzung, um Prüfungen des Inhalts zu erreichen. */
function signed(claims: Record<string, unknown>, prefix = `heatrush-session-v${SESSION_VERSION}`) {
  const payload = Buffer.from(JSON.stringify(claims), 'utf8').toString('base64url');
  const signature = createHmac('sha256', secret).update(`${prefix}.${payload}`).digest('base64url');
  return `${payload}.${signature}`;
}

const validClaims = { uid: '1', account: 1, epoch: 0, name: 'A', exp: now + 1000 };

describe('Sitzungs-Token', () => {
  it('trägt Konto, Epoche, Name und Instanz und gilt 30 Minuten', () => {
    const token = issueSessionToken({ ...base, instanceId: 'i-1', party: 0 });
    const result = verifySessionToken(token, secret, now);
    expect(result).toEqual({
      ok: true,
      claims: {
        uid: base.uid,
        account: 7,
        epoch: 3,
        name: 'Alice',
        exp: now + SESSION_TTL_MS,
        iid: 'i-1',
      },
    });
    expect(SESSION_TTL_MS).toBe(30 * 60_000);
    expect(verifySessionToken(token, secret, now + SESSION_TTL_MS - 1).ok).toBe(true);
    expect(verifySessionToken(token, secret, now + SESSION_TTL_MS)).toEqual({
      ok: false,
      error: 'expired',
    });
  });

  it('übernimmt eine Party nur ab 1 und bereinigt den Namen', () => {
    const token = issueSessionToken({ ...base, name: ' Bo\u0000b‮ ', party: 42 });
    const result = verifySessionToken(token, secret, now);
    expect(result.ok && result.claims.party).toBe(42);
    expect(result.ok && result.claims.name).toBe('Bob');
  });

  it('lehnt gefälschte, fremd signierte und veränderte Token ab', () => {
    const token = issueSessionToken(base);
    expect(verifySessionToken(token, other, now)).toEqual({ ok: false, error: 'bad_signature' });
    const [payload, signature] = token.split('.') as [string, string];
    // Fremdes Konto eintragen, Signatur behalten.
    const forged = Buffer.from(
      JSON.stringify({ ...JSON.parse(Buffer.from(payload, 'base64url').toString()), account: 8 }),
    ).toString('base64url');
    expect(verifySessionToken(`${forged}.${signature}`, secret, now)).toEqual({
      ok: false,
      error: 'bad_signature',
    });
    for (const bad of ['', 'a', 'a.b.c', '.x', 'x.', 'x'.repeat(MAX_SESSION_TOKEN_LENGTH + 1)]) {
      expect(verifySessionToken(bad, secret, now).ok, bad.slice(0, 20)).toBe(false);
    }
  });

  it('ein Ticket ist keine Sitzung und eine Sitzung kein Ticket', () => {
    // Beide sind mit demselben Geheimnis signiert. Ohne getrennte Präfixe könnte ein Ticket aus
    // einem mitgeschnittenen Spielstart als Sitzung für Schließfach und Hehler dienen.
    const ticket = issueTicket({ uid: base.uid, name: 'A', secret, now });
    expect(verifySessionToken(ticket, secret, now)).toEqual({ ok: false, error: 'bad_signature' });
    const session = issueSessionToken(base);
    expect(verifyTicket(session, secret, now)).toEqual({ ok: false, error: 'bad_signature' });
    // Auch ein Ticket-Inhalt mit Sitzungs-Präfix wäre unvollständig.
    expect(verifySessionToken(signed({ ...validClaims, account: undefined }), secret, now)).toEqual(
      { ok: false, error: 'bad_claims' },
    );
  });

  it('lehnt korrekt signierten, aber unsinnigen Inhalt ab', () => {
    expect(verifySessionToken(signed(validClaims), secret, now).ok).toBe(true);
    for (const patch of [
      { uid: '' },
      { uid: 'x'.repeat(65) },
      { account: 0 },
      { account: 1.5 },
      { account: '1' },
      { account: 2 ** 53 },
      { epoch: -1 },
      { epoch: 0.5 },
      { epoch: 2 ** 31 },
      { name: '' },
      { exp: 'bald' },
      { exp: null },
      { iid: 'mit leerzeichen' },
      { party: -1 },
      { party: 70_000 },
    ]) {
      const result = verifySessionToken(signed({ ...validClaims, ...patch }), secret, now);
      expect(result, JSON.stringify(patch)).toEqual({ ok: false, error: 'bad_claims' });
    }
    expect(verifySessionToken(signed([1, 2] as never), secret, now).ok).toBe(false);
  });

  it('signiert nie ungültige Werte', () => {
    expect(() => issueSessionToken({ ...base, accountId: 0 })).toThrow(/Konto/);
    expect(() => issueSessionToken({ ...base, epoch: -1 })).toThrow(/Epoche/);
    expect(() => issueSessionToken({ ...base, uid: '' })).toThrow(/uid/);
    expect(() => issueSessionToken({ ...base, instanceId: 'a b' })).toThrow(/Instanz/);
    expect(() => issueSessionToken({ ...base, party: 1.5 })).toThrow(/Party/);
    expect(() => issueSessionToken({ ...base, secret: 'kurz' })).toThrow(/SESSION_SECRET/);
  });
});
