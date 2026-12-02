import { FOGTEST_LEVEL, HIDE_SPOT_ID_BASE, type HideSpotDef } from '@heatrush/content';
import { Weather, packEnv } from '@heatrush/protocol';
import { describe, expect, it } from 'vitest';
import {
  BODY,
  HAZE_END,
  HAZE_START,
  INTERACT,
  MOVE,
  SNEAK_SPEED,
  VIEW_RANGE,
  displayRange,
  inReach,
  inSlit,
  inZone,
  weatherRange,
} from '../src/index';
import { pitchDeg, rng, yawDeg } from './helpers';

/** Ein Schrank mit Schlitz nach +Z, 30° zur Seite und 15° nach oben und unten. */
const SPOT: HideSpotDef = {
  id: HIDE_SPOT_ID_BASE,
  kind: 'closet',
  anchor: [0, 0, 0],
  exit: [0, 0, 1.3],
  exitYaw: 0,
  slit: { origin: [0, 1.5, 0.5], yaw: 0, halfAngle: yawDeg(30), halfPitch: pitchDeg(15) },
};

const at = (x: number, y: number, z: number) => ({ x, y, z });

describe('Sehschlitz eines Verstecks', () => {
  it('sieht geradeaus und bis zum halben Öffnungswinkel zur Seite', () => {
    expect(inSlit(SPOT, at(0, 1.5, 10))).toBe(true);
    // 29° und 31° neben der Mitte, in 10 m Entfernung
    const tan29 = 0.5543;
    const tan31 = 0.6009;
    expect(inSlit(SPOT, at(10 * tan29, 1.5, 10.5))).toBe(true);
    expect(inSlit(SPOT, at(-10 * tan29, 1.5, 10.5))).toBe(true);
    expect(inSlit(SPOT, at(10 * tan31, 1.5, 10.5))).toBe(false);
    expect(inSlit(SPOT, at(-10 * tan31, 1.5, 10.5))).toBe(false);
  });

  it('sieht nur bis zum halben Öffnungswinkel nach oben und unten', () => {
    const tan14 = 0.2493;
    const tan16 = 0.2867;
    expect(inSlit(SPOT, at(0, 1.5 + 10 * tan14, 10.5))).toBe(true);
    expect(inSlit(SPOT, at(0, 1.5 - 10 * tan14, 10.5))).toBe(true);
    expect(inSlit(SPOT, at(0, 1.5 + 10 * tan16, 10.5))).toBe(false);
    expect(inSlit(SPOT, at(0, 1.5 - 10 * tan16, 10.5))).toBe(false);
  });

  it('sieht nichts hinter und nichts genau neben sich', () => {
    expect(inSlit(SPOT, at(0, 1.5, -10))).toBe(false);
    expect(inSlit(SPOT, at(0, 1.5, 0.4))).toBe(false);
    expect(inSlit(SPOT, at(10, 1.5, 0.5))).toBe(false);
    expect(inSlit(SPOT, at(-10, 1.5, 0.5))).toBe(false);
    // Senkrecht über und unter dem Schlitz
    expect(inSlit(SPOT, at(0, 30, 0.5))).toBe(false);
    expect(inSlit(SPOT, at(0, -30, 0.5))).toBe(false);
  });

  it('dreht sich mit der Richtung des Schlitzes', () => {
    for (const [deg, x, z] of [
      [90, 1, 0],
      [180, 0, -1],
      [270, -1, 0],
      [45, 0.7071, 0.7071],
    ] as const) {
      const spot: HideSpotDef = {
        ...SPOT,
        slit: { ...SPOT.slit, origin: [0, 1.5, 0], yaw: yawDeg(deg) },
      };
      expect(inSlit(spot, at(x * 20, 1.5, z * 20)), String(deg)).toBe(true);
      expect(inSlit(spot, at(-x * 20, 1.5, -z * 20)), String(deg)).toBe(false);
      // 90° daneben
      expect(inSlit(spot, at(z * 20, 1.5, -x * 20)), String(deg)).toBe(false);
    }
  });

  it('stimmt für beliebige Punkte mit der Winkelrechnung überein (Fuzzing)', () => {
    const next = rng(0xc105e7);
    let inside = 0;
    for (let i = 0; i < 20000; i++) {
      const yawDegrees = Math.floor(next() * 360);
      const halfAngle = 5 + Math.floor(next() * 80);
      const halfPitch = 5 + Math.floor(next() * 80);
      const spot: HideSpotDef = {
        ...SPOT,
        slit: {
          origin: [3, 1.5, -2],
          yaw: yawDeg(yawDegrees),
          halfAngle: yawDeg(halfAngle),
          halfPitch: pitchDeg(halfPitch),
        },
      };
      const point = at(
        3 + (next() - 0.5) * 60,
        1.5 + (next() - 0.5) * 30,
        -2 + (next() - 0.5) * 60,
      );
      const dx = point.x - 3;
      const dy = point.y - 1.5;
      const dz = point.z + 2;
      let side = (Math.atan2(dx, dz) * 180) / Math.PI - yawDegrees;
      side = ((((side + 180) % 360) + 360) % 360) - 180;
      const up = (Math.atan2(dy, Math.hypot(dx, dz)) * 180) / Math.PI;
      // Punkte knapp an der Grenze überspringen: Dort entscheidet die Rundung der Tabellen.
      if (Math.abs(Math.abs(side) - halfAngle) < 0.2 || Math.abs(Math.abs(up) - halfPitch) < 0.2) {
        continue;
      }
      const expected = Math.abs(side) < halfAngle && Math.abs(up) < halfPitch;
      expect(inSlit(spot, point), `${i}`).toBe(expected);
      if (expected) inside++;
    }
    expect(inside).toBeGreaterThan(1000);
  });

  it('nimmt ungültige Werte nie als sichtbar', () => {
    expect(inSlit(SPOT, at(Number.NaN, 1.5, 10))).toBe(false);
    expect(inSlit(SPOT, at(0, Number.NaN, 10))).toBe(false);
    expect(inSlit(SPOT, at(0, 1.5, Number.POSITIVE_INFINITY))).toBe(false);
  });

  it('zeigt im Blockviertel aus jedem Versteck den eigenen Ausgang und nicht den Rücken', () => {
    for (const spot of FOGTEST_LEVEL.hideSpots ?? []) {
      const [x, , z] = spot.exit;
      expect(inSlit(spot, at(x, spot.slit.origin[1], z)), String(spot.id)).toBe(true);
      const [ax, , az] = spot.anchor;
      const behind = at(ax - (x - ax) * 3, spot.slit.origin[1], az - (z - az) * 3);
      expect(inSlit(spot, behind), String(spot.id)).toBe(false);
    }
  });
});

describe('Reichweite einer Interaktion', () => {
  const feet = at(10, 3.5, -4);

  it('reicht waagerecht genau bis zur Grenze', () => {
    expect(INTERACT.range).toBe(2);
    expect(inReach(feet, at(12, 4.4, -4), INTERACT.range)).toBe(true);
    expect(inReach(feet, at(12.01, 4.4, -4), INTERACT.range)).toBe(false);
    expect(inReach(feet, at(10, 4.4, -6), INTERACT.range)).toBe(true);
    // Schräg zählt der echte Abstand, nicht jede Achse für sich.
    expect(inReach(feet, at(11.5, 4.4, -5.5), INTERACT.range)).toBe(false);
    expect(inReach(feet, at(11.4, 4.4, -5.4), INTERACT.range)).toBe(true);
  });

  it('reicht senkrecht höchstens 1,5 m von der Körpermitte: nicht durch die Decke', () => {
    const middle = feet.y + BODY.halfHeight;
    expect(inReach(feet, at(10, middle + 1.5, -4), INTERACT.range)).toBe(true);
    expect(inReach(feet, at(10, middle + 1.51, -4), INTERACT.range)).toBe(false);
    expect(inReach(feet, at(10, middle - 1.51, -4), INTERACT.range)).toBe(false);
    // Ein Stockwerk tiefer (3,5 m) oder höher ist nie in Reichweite.
    expect(inReach(feet, at(10, 0.9, -4), INTERACT.range)).toBe(false);
    expect(inReach(feet, at(10, 7.9, -4), INTERACT.range)).toBe(false);
  });

  it('nimmt ungültige Werte nie als erreichbar', () => {
    expect(inReach(feet, at(Number.NaN, 4.4, -4), INTERACT.range)).toBe(false);
    expect(inReach(feet, at(10, Number.NaN, -4), INTERACT.range)).toBe(false);
    expect(inReach(at(Number.NaN, 0, 0), at(0, 0.9, 0), INTERACT.range)).toBe(false);
    expect(inReach(feet, at(10, 4.4, -4), Number.NaN)).toBe(false);
    expect(inReach(feet, at(10, 4.4, -4), -1)).toBe(false);
  });

  it('nennt die Zeiten aus dem Entwurf', () => {
    expect(INTERACT).toMatchObject({
      heightRange: 1.5,
      moveCancel: 0.3,
      hideOpenTicks: 30,
      hideLeaveTicks: 18,
      doorCooldownTicks: 15,
      containerTicks: { small: 45, large: 90 },
    });
  });
});

describe('Sichtweiten', () => {
  it('nennt 250, 120 und 60 m (Prompt 8.2)', () => {
    expect(VIEW_RANGE).toEqual({ clear: 250, rain: 120, fog: 120, nightUnlit: 60 });
    expect(weatherRange(Weather.Clear)).toBe(250);
    expect(weatherRange(Weather.Rain)).toBe(120);
    expect(weatherRange(Weather.Fog)).toBe(120);
  });

  it('stellt bis 90 % der Übertragungsdistanz dar, der Dunst beginnt bei 80 %', () => {
    expect(HAZE_START).toBe(0.8);
    expect(HAZE_END).toBe(0.9);
    expect(displayRange(packEnv({ weather: Weather.Clear, night: false }))).toBe(225);
    expect(displayRange(packEnv({ weather: Weather.Rain, night: false }))).toBe(108);
    expect(displayRange(packEnv({ weather: Weather.Fog, night: true }))).toBe(108);
    // Ein kaputter Wert macht die Sicht nie weiter als bei klarem Wetter.
    for (let env = 0; env <= 255; env++) expect(displayRange(env)).toBeLessThanOrEqual(225);
  });

  it('liegt mit dem Schleichtempo unter dem Gehen', () => {
    expect(SNEAK_SPEED).toBe(2);
    expect(SNEAK_SPEED).toBeLessThan(MOVE.walkSpeed);
  });

  it('erkennt Punkte in einer Zone samt Rand', () => {
    const zone = { center: [0, 4, 0], halfExtents: [8, 6, 192] } as const;
    expect(inZone(zone, at(8, 10, -192))).toBe(true);
    expect(inZone(zone, at(8.01, 4, 0))).toBe(false);
    expect(inZone(zone, at(0, 10.01, 0))).toBe(false);
    expect(inZone(zone, at(0, 4, Number.NaN))).toBe(false);
  });
});
