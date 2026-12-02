import { createHmac } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import {
  DEFAULT_TICKET_TTL_MS,
  MAX_TICKET_PARTY,
  TICKET_SIDES,
  TICKET_VERSION,
  TicketReplayGuard,
  isTicketSide,
  issueTicket,
  sanitizeDisplayName,
  verifyTicket,
  type TicketSide,
} from '../src/index';

const secret = 'test-secret-test-secret-test-secret-1234';
const other = 'other-secret-other-secret-other-secret-99';

/**
 * Signiert beliebige Nutzdaten mit dem echten Geheimnis. So lässt sich prüfen, dass auch ein
 * korrekt signiertes Ticket mit unsinnigem Inhalt abgelehnt wird (z. B. von einem älteren oder
 * fehlerhaften API-Server).
 */
function signed(claims: Record<string, unknown>): string {
  const payload = Buffer.from(JSON.stringify(claims), 'utf8').toString('base64url');
  const signature = createHmac('sha256', secret)
    .update(`heatrush-ticket-v${TICKET_VERSION}.${payload}`)
    .digest('base64url');
  return `${payload}.${signature}`;
}

const validClaims = {
  uid: '1',
  name: 'A',
  exp: 10_000,
  jti: '0123456789abcdef0123456789abcdef',
  side: 'crew',
};

describe('Sitzungs-Tickets', () => {
  it('stellt ein Ticket aus und prüft es erfolgreich', () => {
    const ticket = issueTicket({ uid: '1234567890', name: 'Mara', secret, now: 1000 });
    const result = verifyTicket(ticket, secret, 2000);
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.claims.uid).toBe('1234567890');
      expect(result.claims.name).toBe('Mara');
      expect(result.claims.exp).toBe(31_000);
    }
  });

  it('gilt ohne Angabe 30 Sekunden und keine Millisekunde länger', () => {
    expect(DEFAULT_TICKET_TTL_MS).toBe(30_000);
    const ticket = issueTicket({ uid: '1', name: 'A', secret, now: 5000 });
    expect(verifyTicket(ticket, secret, 5000 + 29_999).ok).toBe(true);
    expect(verifyTicket(ticket, secret, 5000 + 30_000)).toEqual({ ok: false, error: 'expired' });
    // Ein Ticket mit der früheren Laufzeit von 60 Sekunden gäbe es nur noch auf Wunsch.
    expect(verifyTicket(ticket, secret, 5000 + 59_999)).toEqual({ ok: false, error: 'expired' });
  });

  it('nimmt kein Ticket einer anderen Format-Version an (Version 1 kannte keine Seite)', () => {
    expect(TICKET_VERSION).toBe(2);
    const payload = Buffer.from(JSON.stringify(validClaims), 'utf8').toString('base64url');
    const signatureFor = (version: number): string =>
      createHmac('sha256', secret)
        .update(`heatrush-ticket-v${version}.${payload}`)
        .digest('base64url');
    // Gegenprobe: Mit der aktuellen Version stimmt die Signatur.
    expect(verifyTicket(`${payload}.${signatureFor(TICKET_VERSION)}`, secret, 1).ok).toBe(true);
    // Ein API-Server mit altem Stand signiert mit Version 1: wird abgelehnt, obwohl Geheimnis
    // und Inhalt stimmen.
    for (const version of [1, 3]) {
      expect(verifyTicket(`${payload}.${signatureFor(version)}`, secret, 1)).toEqual({
        ok: false,
        error: 'bad_signature',
      });
    }
  });

  it('bleibt auch mit allen Angaben in voller Länge deutlich unter 960 Bytes', () => {
    // Längste Werte, die verifyTicket annimmt: 64 Zeichen Konto-ID, 32 Zeichen Name (hier Emoji
    // mit je 4 Bytes), Seite, 128 Zeichen Instanz-ID.
    const ticket = issueTicket({
      uid: '9'.repeat(64),
      name: '🚓'.repeat(32),
      secret,
      side: 'police',
      instanceId: 'i'.repeat(128),
    });
    const result = verifyTicket(ticket, secret);
    expect(result.ok && result.claims.name).toBe('🚓'.repeat(32));
    expect(result.ok && result.claims.iid).toBe('i'.repeat(128));
    const bytes = Buffer.byteLength(ticket, 'utf8');
    expect(bytes).toBeGreaterThan(500);
    expect(bytes).toBeLessThanOrEqual(700);
  });

  it('lehnt abgelaufene Tickets ab', () => {
    const ticket = issueTicket({ uid: '1', name: 'A', secret, now: 0, ttlMs: 1000 });
    expect(verifyTicket(ticket, secret, 999).ok).toBe(true);
    expect(verifyTicket(ticket, secret, 1000)).toEqual({ ok: false, error: 'expired' });
  });

  it('lehnt Tickets mit falschem Geheimnis ab', () => {
    const ticket = issueTicket({ uid: '1', name: 'A', secret });
    expect(verifyTicket(ticket, other)).toEqual({ ok: false, error: 'bad_signature' });
  });

  it('lehnt manipulierte Nutzdaten ab (z. B. geänderte User-ID)', () => {
    const ticket = issueTicket({ uid: '1', name: 'A', secret });
    const [payload, signature] = ticket.split('.') as [string, string];
    const claims = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'));
    claims.uid = '999';
    const forged = `${Buffer.from(JSON.stringify(claims)).toString('base64url')}.${signature}`;
    expect(verifyTicket(forged, secret)).toEqual({ ok: false, error: 'bad_signature' });
  });

  it('lehnt kaputte Formate ab', () => {
    for (const bad of ['', 'abc', 'a.b.c', '.', 'a.', '.b', 'äöü.###']) {
      expect(verifyTicket(bad, secret).ok).toBe(false);
    }
  });

  it('verweigert zu kurze Geheimnisse', () => {
    expect(() => issueTicket({ uid: '1', name: 'A', secret: 'kurz' })).toThrow(/SESSION_SECRET/);
    expect(() => verifyTicket('a.b', 'kurz')).toThrow(/SESSION_SECRET/);
  });

  it('trägt eine geprüfte Activity-Instanz und lehnt ungültige IDs ab', () => {
    const iid = 'i-1234567890-gc-912952092627435520-912954213460484116';
    const ticket = issueTicket({ uid: '1', name: 'A', secret, instanceId: iid });
    const result = verifyTicket(ticket, secret);
    expect(result.ok && result.claims.iid).toBe(iid);
    const plain = verifyTicket(issueTicket({ uid: '1', name: 'A', secret }), secret);
    expect(plain.ok && 'iid' in plain.claims).toBe(false);
    expect(() =>
      issueTicket({ uid: '1', name: 'A', secret, instanceId: '../users/@me' }),
    ).toThrow();
    expect(() => issueTicket({ uid: '1', name: 'A', secret, instanceId: '' })).toThrow();
  });

  it('trägt die Seite: ohne Angabe crew, sonst die gewählte', () => {
    const plain = verifyTicket(issueTicket({ uid: '1', name: 'A', secret }), secret);
    expect(plain.ok && plain.claims.side).toBe('crew');
    for (const side of TICKET_SIDES) {
      const result = verifyTicket(issueTicket({ uid: '1', name: 'A', secret, side }), secret);
      expect(result.ok && result.claims.side).toBe(side);
    }
    expect(TICKET_SIDES).toEqual(['crew', 'police']);
  });

  it('stellt kein Ticket mit einer unbekannten Seite aus', () => {
    for (const side of ['admin', '', 'Police', 'CREW', 1, null, {}]) {
      expect(
        () => issueTicket({ uid: '1', name: 'A', secret, side: side as TicketSide }),
        String(side),
      ).toThrow(/Seite/);
    }
  });

  it('lehnt korrekt signierte Tickets ohne Seite oder mit unbekannter Seite ab', () => {
    // Gegenprobe: Mit gültiger Seite nimmt verifyTicket die von Hand signierten Daten an.
    expect(verifyTicket(signed(validClaims), secret, 1)).toEqual({ ok: true, claims: validClaims });
    expect(verifyTicket(signed({ ...validClaims, side: 'police' }), secret, 1).ok).toBe(true);

    const withoutSide: Record<string, unknown> = { ...validClaims };
    delete withoutSide.side;
    expect(verifyTicket(signed(withoutSide), secret, 1)).toEqual({
      ok: false,
      error: 'bad_claims',
    });
    for (const side of ['admin', '', 'Police', 'crew ', 0, 1, true, null, ['crew'], { a: 1 }]) {
      expect(
        verifyTicket(signed({ ...validClaims, side }), secret, 1),
        JSON.stringify(side),
      ).toEqual({ ok: false, error: 'bad_claims' });
    }
  });

  it('erkennt gültige Seiten', () => {
    expect(isTicketSide('crew')).toBe(true);
    expect(isTicketSide('police')).toBe(true);
    for (const value of ['', 'cop', 'Crew', 0, undefined, null, ['crew']]) {
      expect(isTicketSide(value), String(value)).toBe(false);
    }
  });

  it('lässt sich die Seite nicht nachträglich umschreiben', () => {
    const ticket = issueTicket({ uid: '1', name: 'A', secret, side: 'crew' });
    const [payload, signature] = ticket.split('.') as [string, string];
    const claims = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'));
    claims.side = 'police';
    const forged = `${Buffer.from(JSON.stringify(claims)).toString('base64url')}.${signature}`;
    expect(verifyTicket(forged, secret)).toEqual({ ok: false, error: 'bad_signature' });
  });

  it('trägt die Party nur, wenn sie größer als 0 ist', () => {
    const alone = verifyTicket(issueTicket({ uid: '1', name: 'A', secret, now: 0 }), secret, 1);
    expect(alone.ok && 'party' in alone.claims).toBe(false);
    const zero = verifyTicket(
      issueTicket({ uid: '1', name: 'A', secret, now: 0, party: 0 }),
      secret,
      1,
    );
    expect(zero.ok && 'party' in zero.claims).toBe(false);
    for (const party of [1, 7, MAX_TICKET_PARTY]) {
      const result = verifyTicket(
        issueTicket({ uid: '1', name: 'A', secret, now: 0, party }),
        secret,
        1,
      );
      expect(result.ok && result.claims.party).toBe(party);
    }
  });

  it('stellt kein Ticket mit einer ungültigen Party aus', () => {
    for (const party of [-1, 0.5, MAX_TICKET_PARTY + 1, Number.NaN, '3', null]) {
      expect(
        () => issueTicket({ uid: '1', name: 'A', secret, party: party as never }),
        String(party),
      ).toThrow(/Party/);
    }
  });

  it('lehnt korrekt signierte Tickets mit ungültiger Party ab und liest Party 0 als allein', () => {
    const validClaims = { uid: '1', name: 'A', exp: 10_000, jti: 'a'.repeat(32), side: 'crew' };
    for (const party of [-1, 1.5, 65536, '7', null, true, [], {}]) {
      expect(verifyTicket(signed({ ...validClaims, party }), secret, 1), String(party)).toEqual({
        ok: false,
        error: 'bad_claims',
      });
    }
    expect(verifyTicket(signed({ ...validClaims, party: 0 }), secret, 1)).toEqual({
      ok: true,
      claims: validClaims,
    });
    expect(verifyTicket(signed({ ...validClaims, party: 65535 }), secret, 1)).toEqual({
      ok: true,
      claims: { ...validClaims, party: 65535 },
    });
  });

  it('lässt sich die Party nicht nachträglich eintragen oder umschreiben', () => {
    // Wer sein Team selbst wählt, bekäme die Positionen fremder Spieler.
    for (const issued of [undefined, 5]) {
      const ticket = issueTicket({
        uid: '1',
        name: 'A',
        secret,
        ...(issued === undefined ? {} : { party: issued }),
      });
      const [payload, signature] = ticket.split('.') as [string, string];
      const claims = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'));
      claims.party = 9;
      const forged = `${Buffer.from(JSON.stringify(claims)).toString('base64url')}.${signature}`;
      expect(verifyTicket(forged, secret)).toEqual({ ok: false, error: 'bad_signature' });
    }
  });

  it('bereinigt Anzeigenamen', () => {
    expect(sanitizeDisplayName('  Mara\n\u0000 ')).toBe('Mara');
    expect(sanitizeDisplayName('‮evil​')).toBe('evil');
    expect(sanitizeDisplayName('')).toBe('Spieler');
    expect(sanitizeDisplayName('x'.repeat(100))).toHaveLength(32);
  });
});

describe('Schutz gegen Wiederverwendung', () => {
  it('erlaubt jedes Ticket genau einmal', () => {
    const guard = new TicketReplayGuard();
    const ticket = issueTicket({ uid: '1', name: 'A', secret, now: 0, ttlMs: 1000 });
    const result = verifyTicket(ticket, secret, 1);
    if (!result.ok) throw new Error('Ticket ungültig');
    expect(guard.redeem(result.claims, 1)).toBe(true);
    expect(guard.redeem(result.claims, 2)).toBe(false);
  });

  it('vergisst abgelaufene Tickets', () => {
    const guard = new TicketReplayGuard();
    const ticket = issueTicket({ uid: '1', name: 'A', secret, now: 0, ttlMs: 1000 });
    const result = verifyTicket(ticket, secret, 1);
    if (!result.ok) throw new Error('Ticket ungültig');
    guard.redeem(result.claims, 1);
    expect(guard.size).toBe(1);
    const second = issueTicket({ uid: '2', name: 'B', secret, now: 2000, ttlMs: 1000 });
    const secondResult = verifyTicket(second, secret, 2001);
    if (!secondResult.ok) throw new Error('Ticket ungültig');
    guard.redeem(secondResult.claims, 2001);
    expect(guard.size).toBe(1);
  });

  it('lehnt ab, wenn die Liste voll ist (kein unbegrenztes Wachstum)', () => {
    const guard = new TicketReplayGuard(1);
    const a = verifyTicket(issueTicket({ uid: '1', name: 'A', secret, now: 0 }), secret, 1);
    const b = verifyTicket(issueTicket({ uid: '2', name: 'B', secret, now: 0 }), secret, 1);
    if (!a.ok || !b.ok) throw new Error('Ticket ungültig');
    expect(guard.redeem(a.claims, 1)).toBe(true);
    expect(guard.redeem(b.claims, 1)).toBe(false);
  });
});
