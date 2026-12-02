import { isTextKey } from '@heatrush/content';
import { Faction, InputDevice, PlayerStatus } from '@heatrush/protocol';
import { WEAPONS, WeaponId } from '@heatrush/sim';
import { describe, expect, it } from 'vitest';
import {
  CROSSHAIR_MAX_GAP,
  CROSSHAIR_MIN_GAP,
  DEVICE_KEYS,
  STATUS_KEYS,
  crosshairGap,
  healthFraction,
  heatLevel,
  sideOf,
  statusSeconds,
  weaponFor,
} from '../src/hud-model';

const FOV = 0.9;
const HEIGHT = 720;

describe('Fadenkreuz', () => {
  it('wächst mit dem Feuerstoß, bis die Streuung der Waffe ihre Grenze erreicht', () => {
    const smg = WEAPONS[WeaponId.Smg];
    const gaps = [0, 1, 5, 10, 18, 60, 255].map((burst) => crosshairGap(smg, burst, FOV, HEIGHT));
    for (let i = 1; i < gaps.length; i++) expect(gaps[i]!).toBeGreaterThanOrEqual(gaps[i - 1]!);
    expect(gaps[1]!).toBeGreaterThan(gaps[0]!);
    expect(gaps[5]).toBe(gaps[6]);
  });

  it('zeigt den Streukegel als Winkel auf dem Bildschirm', () => {
    // Schrotflinte: 640 Einheiten sind gut 3,5 Grad. Bei 720 Pixeln Höhe und 0,9 rad Öffnung
    // liegt das bei rund 46 Pixeln.
    const gap = crosshairGap(WEAPONS[WeaponId.Shotgun], 0, FOV, HEIGHT);
    expect(gap).toBeGreaterThan(44);
    expect(gap).toBeLessThan(48);
    // Doppelt so hohes Bild, doppelt so große Lücke.
    expect(crosshairGap(WEAPONS[WeaponId.Shotgun], 0, FOV, HEIGHT * 2)).toBeCloseTo(gap * 2);
  });

  it('ist für genaue Waffen klein und für ungenaue groß', () => {
    const rifle = crosshairGap(WEAPONS[WeaponId.Rifle], 0, FOV, HEIGHT);
    const pistol = crosshairGap(WEAPONS[WeaponId.Pistol], 0, FOV, HEIGHT);
    const shotgun = crosshairGap(WEAPONS[WeaponId.Shotgun], 0, FOV, HEIGHT);
    expect(rifle).toBe(CROSSHAIR_MIN_GAP);
    expect(pistol).toBeGreaterThanOrEqual(rifle);
    expect(shotgun).toBeGreaterThan(pistol);
  });

  it('bleibt ohne Waffe und bei unbrauchbaren Werten bei der kleinsten Lücke', () => {
    const smg = WEAPONS[WeaponId.Smg];
    expect(crosshairGap(undefined, 3, FOV, HEIGHT)).toBe(CROSSHAIR_MIN_GAP);
    expect(crosshairGap(smg, 3, FOV, 0)).toBe(CROSSHAIR_MIN_GAP);
    expect(crosshairGap(smg, 3, 0, HEIGHT)).toBe(CROSSHAIR_MIN_GAP);
    expect(crosshairGap(smg, 3, Number.NaN, HEIGHT)).toBe(CROSSHAIR_MIN_GAP);
    // Ein kaputter Zählerwert vom Server zählt wie 0.
    expect(crosshairGap(smg, Number.NaN, FOV, HEIGHT)).toBe(crosshairGap(smg, 0, FOV, HEIGHT));
  });

  it('wird nie größer als die Obergrenze', () => {
    expect(crosshairGap(WEAPONS[WeaponId.Shotgun], 0, FOV, 100_000)).toBe(CROSSHAIR_MAX_GAP);
  });
});

describe('Anzeigewerte', () => {
  it('rechnet die Restzeit eines Status in ganze Sekunden, aufgerundet', () => {
    expect(statusSeconds(0)).toBeNull();
    expect(statusSeconds(1)).toBe(1);
    expect(statusSeconds(30)).toBe(1);
    expect(statusSeconds(31)).toBe(2);
    expect(statusSeconds(150)).toBe(5);
    expect(statusSeconds(1800)).toBe(60);
    expect(statusSeconds(-5)).toBeNull();
    expect(statusSeconds(Number.NaN)).toBeNull();
  });

  it('begrenzt die Lebensleiste auf 0 bis 100 %', () => {
    expect(healthFraction(100)).toBe(1);
    expect(healthFraction(37)).toBeCloseTo(0.37);
    expect(healthFraction(0)).toBe(0);
    expect(healthFraction(255)).toBe(1);
    expect(healthFraction(-1)).toBe(0);
    expect(healthFraction(Number.NaN)).toBe(0);
  });

  it('füllt höchstens fünf Heat-Punkte', () => {
    expect([0, 1, 3, 5, 9, -2, Number.NaN].map(heatLevel)).toEqual([0, 1, 3, 5, 5, 0, 0]);
  });

  it('übersetzt die Seite aus dem Protokoll', () => {
    expect(sideOf(Faction.Crew)).toBe('crew');
    expect(sideOf(Faction.Police)).toBe('police');
    expect(sideOf(null)).toBeNull();
  });

  it('nennt die Waffe im Slot der eigenen Seite', () => {
    expect(weaponFor('crew', 1)?.id).toBe(WeaponId.Smg);
    expect(weaponFor('police', 1)?.id).toBe(WeaponId.Taser);
    expect(weaponFor('police', 2)?.id).toBe(WeaponId.Rifle);
    expect(weaponFor('crew', 3)).toBeUndefined();
    expect(weaponFor(null, 0)).toBeUndefined();
  });

  it('hat für jeden Status und jedes Eingabegerät einen Text', () => {
    for (const status of Object.values(PlayerStatus)) {
      expect(isTextKey(STATUS_KEYS[status]), String(status)).toBe(true);
    }
    for (const device of Object.values(InputDevice)) {
      expect(isTextKey(DEVICE_KEYS[device]), String(device)).toBe(true);
    }
  });
});
