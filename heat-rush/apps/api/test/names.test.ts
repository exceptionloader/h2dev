import { sanitizeDisplayName } from '@heatrush/session';
import { describe, expect, it } from 'vitest';
import { NAME_ADJECTIVES, NAME_ANIMALS, gameNameFor } from '../src/index';
import { SECRET, USER_ID } from './helpers';

const OTHER_SECRET = 'other-secret-other-secret-other-secret-99';
const uids = Array.from({ length: 1000 }, (_, i) => String(100_000_000_000_000_000n + BigInt(i)));

describe('Spielnamen', () => {
  it('liefert für dieselbe User-ID immer denselben Namen', () => {
    expect(gameNameFor(USER_ID, SECRET)).toBe(gameNameFor(USER_ID, SECRET));
    // Festgehaltener Wert: Wer Ableitung oder Wortlisten ändert, benennt alle Spieler um.
    expect(gameNameFor(USER_ID, SECRET)).toBe('HurtigerSpecht-586');
  });

  it('liefert für andere User-IDs und andere Geheimnisse andere Namen', () => {
    expect(gameNameFor('123456789012345679', SECRET)).not.toBe(gameNameFor(USER_ID, SECRET));
    expect(gameNameFor(USER_ID, OTHER_SECRET)).not.toBe(gameNameFor(USER_ID, SECRET));
  });

  it('hat die Form Adjektiv + Tier + drei Ziffern', () => {
    for (const uid of uids) {
      expect(gameNameFor(uid, SECRET)).toMatch(/^[A-ZÄÖÜ][a-zäöüß]+[A-ZÄÖÜ][a-zäöüß]+-\d{3}$/);
    }
  });

  it('bleibt in jeder Kombination bei höchstens 32 Zeichen und übersteht die Bereinigung', () => {
    expect(NAME_ADJECTIVES.length).toBeGreaterThanOrEqual(32);
    expect(NAME_ANIMALS.length).toBeGreaterThanOrEqual(32);
    expect(new Set(NAME_ADJECTIVES).size).toBe(NAME_ADJECTIVES.length);
    expect(new Set(NAME_ANIMALS.map((animal) => animal.noun)).size).toBe(NAME_ANIMALS.length);
    for (const adjective of NAME_ADJECTIVES) {
      for (const { ending, noun } of NAME_ANIMALS) {
        const name = `${adjective}${ending}${noun}-000`;
        expect(name.length, name).toBeLessThanOrEqual(32);
        // Das Ticket bereinigt den Namen noch einmal. Dabei darf er sich nicht verändern.
        expect(sanitizeDisplayName(name)).toBe(name);
      }
    }
  });

  it('verrät die User-ID nicht', () => {
    for (const uid of uids) {
      const name = gameNameFor(uid, SECRET);
      expect(name).not.toContain(uid);
      // Der Name enthält nur drei Ziffern, eine Discord-ID hat mindestens 17.
      expect(name.replace(/\D/g, '')).toHaveLength(3);
    }
  });

  it('verteilt die Namen breit: 1000 User-IDs ergeben über 900 verschiedene Namen', () => {
    const names = new Set(uids.map((uid) => gameNameFor(uid, SECRET)));
    expect(names.size).toBeGreaterThan(900);
    // Aufeinanderfolgende IDs dürfen nicht erkennbar ähnliche Namen bekommen.
    const adjectives = new Set([...names].map((name) => name.match(/^[A-ZÄÖÜ][a-zäöüß]+/)?.[0]));
    expect(adjectives.size).toBeGreaterThan(60);
  });

  it('verweigert ein zu kurzes Geheimnis', () => {
    expect(() => gameNameFor(USER_ID, 'zu kurz')).toThrow(/SESSION_SECRET/);
  });
});
