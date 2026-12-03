import { STREET_X, STREET_Z, hasStreetX, hasStreetZ } from '@heatrush/content';
import { describe, expect, it } from 'vitest';
import { parseDriveArgs } from '../src/drive-args';
import { DRIVE_OFFSET, WALK_OFFSET, streetRoute } from '../src/streets';

describe('bots:drive: Angaben', () => {
  it('nimmt ohne Angaben den Shard im Prozess: 80 Bots, alle am Steuer, Neonmeile, 5 Minuten', () => {
    expect(parseDriveArgs([])).toEqual({
      minutes: 5,
      bots: 80,
      drivers: 80,
      district: 3,
      lockstep: false,
      url: null,
      origin: null,
    });
  });

  it('liest --url mit Bots, Fahrern, Bezirk und Minuten; über die Leitung sind es 8 Bots', () => {
    expect(
      parseDriveArgs([
        '--url',
        'ws://127.0.0.1:3211/ws',
        '--bots',
        '12',
        '--drivers',
        '4',
        '--district',
        '7',
        '--minutes',
        '0.5',
      ]),
    ).toEqual({
      minutes: 0.5,
      bots: 12,
      drivers: 4,
      district: 7,
      lockstep: false,
      url: 'ws://127.0.0.1:3211/ws',
      origin: null,
    });
    const plain = parseDriveArgs([
      '--',
      '--url',
      'wss://spiel.example/ws',
      '--origin',
      'https://a.b',
    ]);
    expect(plain).toMatchObject({ bots: 8, drivers: 8, origin: 'https://a.b' });
  });

  it('liefert für --help null (Hilfe statt Lauf)', () => {
    expect(parseDriveArgs(['--help'])).toBeNull();
  });

  it('lehnt ungültige Angaben mit verständlicher Meldung ab', () => {
    expect(() => parseDriveArgs(['--url', 'http://127.0.0.1:3211/ws'])).toThrow(/ws:\/\//);
    expect(() => parseDriveArgs(['--url', 'kein url'])).toThrow(/--url/);
    expect(() => parseDriveArgs(['--url', 'ws://h/ws', '--lockstep'])).toThrow(/--lockstep/);
    expect(() => parseDriveArgs(['--origin', 'https://a.b'])).toThrow(/--origin/);
    expect(() => parseDriveArgs(['--bots', '4', '--drivers', '5'])).toThrow(/--drivers/);
    expect(() => parseDriveArgs(['--bots', '0'])).toThrow(/--bots/);
    expect(() => parseDriveArgs(['--bots', '2.5'])).toThrow(/--bots/);
    expect(() => parseDriveArgs(['--drivers', '-1'])).toThrow();
    expect(() => parseDriveArgs(['--minutes', '0'])).toThrow(/--minutes/);
    expect(() => parseDriveArgs(['--minutes', 'viel'])).toThrow(/--minutes/);
    expect(() => parseDriveArgs(['--district', '8'])).toThrow(/--district/);
    expect(() => parseDriveArgs(['--unbekannt'])).toThrow();
  });
});

/** Abstand eines Punkts zur Mittellinie des nächsten Straßenstücks. */
function offStreet(x: number, z: number): number {
  let best = Infinity;
  for (let i = 0; i < STREET_X.length; i++) {
    for (let j = 0; j < STREET_Z.length; j++) {
      if (hasStreetX(i, j) && z >= STREET_Z[j]! - 8 && z <= STREET_Z[j + 1]! + 8) {
        best = Math.min(best, Math.abs(x - STREET_X[i]!));
      }
      if (hasStreetZ(i, j) && x >= STREET_X[i]! - 8 && x <= STREET_X[i + 1]! + 8) {
        best = Math.min(best, Math.abs(z - STREET_Z[j]!));
      }
    }
  }
  return best;
}

describe('bots:drive --url: Wege über das Straßennetz', () => {
  it('fährt vom Hof der Wache in die Neonmeile auf der rechten Spur', () => {
    const route = streetRoute({ x: 76, z: -8.5 }, { x: -420, z: -110 }, DRIVE_OFFSET);
    expect(route.length).toBeGreaterThan(10);
    for (const point of route) {
      expect(offStreet(point.x, point.z)).toBeCloseTo(DRIVE_OFFSET, 3);
    }
    const end = route[route.length - 1]!;
    expect(Math.hypot(end.x + 420, end.z + 110)).toBeLessThan(80);
    // Keine Sprünge: Die Punkte folgen den Straßen.
    for (let k = 1; k < route.length; k++) {
      const a = route[k - 1]!;
      const b = route[k]!;
      expect(Math.hypot(a.x - b.x, a.z - b.z)).toBeLessThan(40);
    }
  });

  it('geht auf dem Gehweg und kommt am Ziel an', () => {
    const route = streetRoute({ x: 0, z: -22 }, { x: 300, z: -500 }, WALK_OFFSET);
    expect(route.length).toBeGreaterThan(5);
    for (const point of route) expect(offStreet(point.x, point.z)).toBeCloseTo(WALK_OFFSET, 3);
    const end = route[route.length - 1]!;
    expect(Math.hypot(end.x - 300, end.z + 500)).toBeLessThan(80);
  });
});
