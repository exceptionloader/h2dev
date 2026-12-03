import { isTextKey } from '@heatrush/content';
import * as protocol from '@heatrush/protocol';
import { PITCH_LIMIT } from '@heatrush/protocol';
import { describe, expect, it } from 'vitest';
import {
  BODY,
  CAMERA,
  CHEST_HEIGHT,
  HEAD_HEIGHT,
  HITBOXES,
  HIT_ZONE_NAME_KEYS,
  HitZone,
  MUZZLE,
  chestPosition,
  headPosition,
  isHitZone,
  muzzlePosition,
  rayVsCharacter,
  viewDirection,
  type Vec3,
} from '../src/index';
import { rng, yawDeg } from './helpers';

const FEET: Vec3 = { x: 0, y: 0, z: 0 };
const v = (x: number, y: number, z: number): Vec3 => ({ x, y, z });
const boxOf = (zone: HitZone) => HITBOXES.find((box) => box.zone === zone)!;
const HEAD = boxOf(HitZone.Head);
const TORSO = boxOf(HitZone.Torso);
const LEGS = boxOf(HitZone.Legs);

/**
 * Unabhängige Vergleichsrechnung: läuft den Strahl in kleinen Schritten ab und prüft jeden Punkt
 * mit Math.sin/cos gegen die drei Quader. Langsam, aber ohne die Logik aus hitbox.ts.
 */
function marchReference(
  origin: Vec3,
  dir: Vec3,
  feet: Vec3,
  yaw: number,
  maxDistance: number,
  step: number,
): { zone: HitZone; distance: number } | null {
  const angle = (yaw / 65536) * Math.PI * 2;
  const sin = Math.sin(angle);
  const cos = Math.cos(angle);
  for (let t = 0; t <= maxDistance; t += step) {
    const x = origin.x + dir.x * t - feet.x;
    const y = origin.y + dir.y * t - feet.y;
    const z = origin.z + dir.z * t - feet.z;
    const right = x * cos - z * sin;
    const forward = x * sin + z * cos;
    for (const box of HITBOXES) {
      if (
        y >= box.minY &&
        y <= box.maxY &&
        Math.abs(right) <= box.halfWidth &&
        Math.abs(forward) <= box.halfDepth
      ) {
        return { zone: box.zone, distance: t };
      }
    }
  }
  return null;
}

describe('Trefferzonen: Werte', () => {
  it('benutzt dieselben Nummern wie das Protokoll: 1 Kopf, 2 Rumpf, 3 Beine', () => {
    expect(HitZone).toEqual({ Head: 1, Torso: 2, Legs: 3 });
    for (const zone of [1, 2, 3]) expect(isHitZone(zone)).toBe(true);
    for (const value of [0, 4, -1, 1.5, NaN, '1', null, undefined]) {
      expect(isHitZone(value), String(value)).toBe(false);
    }
  });

  // Das Paket darf nicht von neuen Teilen des Protokolls abhängen. Der Vergleich greift
  // deshalb nur über den Namen zu und läuft, sobald das Protokoll die Zonen exportiert.
  const protocolExports = protocol as unknown as Record<string, unknown>;
  it.skipIf(!('HitZone' in protocolExports))(
    'stimmt mit den Trefferzonen des Protokolls überein',
    () => {
      // Seit Protokoll 5 kennt das Protokoll dazu die Zonen eines Fahrzeugs (Karosserie 4,
      // Reifen 5, vehicle-hit.ts). Die Zonen einer Figur bleiben dieselben Zahlen.
      expect(protocolExports.HitZone).toEqual({ ...HitZone, Body: 4, Tire: 5 });
    },
  );

  it('hat für jede Zone einen Namen in den Sprachdateien', () => {
    expect(HIT_ZONE_NAME_KEYS).toEqual({ 1: 'zone.head', 2: 'zone.torso', 3: 'zone.legs' });
    for (const key of Object.values(HIT_ZONE_NAME_KEYS)) expect(isTextKey(key)).toBe(true);
  });

  it('hat die feste Mündung aus dem Regelwerk', () => {
    expect(MUZZLE).toEqual({ height: 1.4, right: 0.25, forward: 0.45 });
  });

  it('deckt die Figur von den Füßen bis zum Scheitel lückenlos ab', () => {
    const sorted = [...HITBOXES].sort((a, b) => a.minY - b.minY);
    expect(sorted.map((box) => box.zone)).toEqual([HitZone.Legs, HitZone.Torso, HitZone.Head]);
    expect(sorted[0]!.minY).toBe(0);
    expect(sorted[1]!.minY).toBe(sorted[0]!.maxY);
    expect(sorted[2]!.minY).toBe(sorted[1]!.maxY);
    expect(sorted[2]!.maxY).toBe(BODY.halfHeight * 2);
    // Der Drehpunkt der Kamera liegt auf Kopfhöhe.
    expect(CAMERA.pivotHeight).toBeGreaterThan(HEAD.minY);
    expect(CAMERA.pivotHeight).toBeLessThan(HEAD.maxY);
  });

  it('liegt bei jeder Drehung vollständig im Kollisionskörper', () => {
    // Der Kollisionskörper dreht sich nicht mit. Die größte Ausdehnung einer gedrehten Zone ist
    // ihre halbe Diagonale. So ragt nie eine Trefferzone in eine Wand, an der die Figur steht.
    for (const box of HITBOXES) {
      expect(Math.hypot(box.halfWidth, box.halfDepth)).toBeLessThanOrEqual(BODY.halfWidth);
      expect(box.maxY).toBeLessThanOrEqual(BODY.halfHeight * 2);
      expect(box.minY).toBeGreaterThanOrEqual(0);
      expect(box.halfWidth).toBeGreaterThan(0);
      expect(box.halfDepth).toBeGreaterThan(0);
    }
  });

  it('lässt sich zur Laufzeit nicht verändern', () => {
    expect(() => {
      (HITBOXES[2] as { halfWidth: number }).halfWidth = 5;
    }).toThrow(TypeError);
    expect(() => {
      (HITBOXES as unknown[]).pop();
    }).toThrow(TypeError);
  });
});

describe('rayVsCharacter', () => {
  it('trifft von vorn jede Zone auf ihrer Höhe', () => {
    // Die Figur blickt nach +Z. Der Schütze steht 5 m vor ihr und schießt nach -Z.
    const head = rayVsCharacter(v(0, 1.65, 5), v(0, 0, -1), FEET, 0, 100);
    expect(head).toEqual({ zone: HitZone.Head, distance: 5 - HEAD.halfDepth });
    const torso = rayVsCharacter(v(0, 1.2, 5), v(0, 0, -1), FEET, 0, 100);
    expect(torso).toEqual({ zone: HitZone.Torso, distance: 5 - TORSO.halfDepth });
    const legs = rayVsCharacter(v(0, 0.4, 5), v(0, 0, -1), FEET, 0, 100);
    expect(legs).toEqual({ zone: HitZone.Legs, distance: 5 - LEGS.halfDepth });
  });

  it('trifft von hinten genauso', () => {
    const torso = rayVsCharacter(v(0, 1.2, -5), v(0, 0, 1), FEET, 0, 100);
    expect(torso).toEqual({ zone: HitZone.Torso, distance: 5 - TORSO.halfDepth });
  });

  it('trifft von der Seite jede Zone, mit der Breite statt der Tiefe', () => {
    const head = rayVsCharacter(v(5, 1.65, 0), v(-1, 0, 0), FEET, 0, 100);
    expect(head).toEqual({ zone: HitZone.Head, distance: 5 - HEAD.halfWidth });
    const torso = rayVsCharacter(v(5, 1.2, 0), v(-1, 0, 0), FEET, 0, 100);
    expect(torso).toEqual({ zone: HitZone.Torso, distance: 5 - TORSO.halfWidth });
    const legs = rayVsCharacter(v(-5, 0.4, 0), v(1, 0, 0), FEET, 0, 100);
    expect(legs).toEqual({ zone: HitZone.Legs, distance: 5 - LEGS.halfWidth });
  });

  it('trifft von oben zuerst den Kopf, neben dem Kopf die Schulter', () => {
    const head = rayVsCharacter(v(0, 5, 0), v(0, -1, 0), FEET, 0, 100);
    expect(head!.zone).toBe(HitZone.Head);
    expect(head!.distance).toBeCloseTo(5 - HEAD.maxY, 12);
    // 20 cm neben der Mitte ist kein Kopf mehr, aber noch Rumpf.
    const shoulder = rayVsCharacter(v(0.2, 5, 0), v(0, -1, 0), FEET, 0, 100);
    expect(shoulder!.zone).toBe(HitZone.Torso);
    expect(shoulder!.distance).toBeCloseTo(5 - TORSO.maxY, 12);
  });

  it('trifft steil von oben auch die Beine, wenn der Strahl vor dem Rumpf vorbeigeht', () => {
    // Von vorn oben nach unten: Auf Rumpfhöhe ist der Strahl noch 44 cm vor der Figur, erst
    // auf Höhe der Oberschenkel erreicht er die Vorderseite der Beine.
    const hit = rayVsCharacter(v(0, 1.6, 1), v(0, -0.8, -0.6), FEET, 0, 100);
    expect(hit!.zone).toBe(HitZone.Legs);
    expect(hit!.distance).toBeCloseTo((1 - LEGS.halfDepth) / 0.6, 9);
    // Von der Seite genauso
    const side = rayVsCharacter(v(1, 1.6, 0), v(-0.6, -0.8, 0), FEET, 0, 100);
    expect(side!.zone).toBe(HitZone.Legs);
    expect(side!.distance).toBeCloseTo((1 - LEGS.halfWidth) / 0.6, 9);
  });

  it('trifft von unten zuerst die Beine', () => {
    const legs = rayVsCharacter(v(0, -2, 0), v(0, 1, 0), FEET, 0, 100);
    expect(legs).toEqual({ zone: HitZone.Legs, distance: 2 });
  });

  it('trifft schräg von oben die Zone, in die der Strahl zuerst eintritt', () => {
    // Von vorn oben auf den Kopf gezielt: erst Kopf, obwohl der Strahl danach den Rumpf durchquert.
    const dir = v(0, -0.6, -0.8);
    const origin = v(0, 1.7 + 0.6 * 3, 0.8 * 3);
    const hit = rayVsCharacter(origin, dir, FEET, 0, 100);
    expect(hit!.zone).toBe(HitZone.Head);
    expect(hit!.distance).toBeLessThan(3);
    // Derselbe Strahl tiefer angesetzt geht am Kopf vorbei in den Rumpf.
    const lower = rayVsCharacter(v(0, 1.2 + 0.6 * 3, 0.8 * 3), dir, FEET, 0, 100);
    expect(lower!.zone).toBe(HitZone.Torso);
  });

  it('nimmt bei mehreren getroffenen Zonen die nächste', () => {
    // Senkrecht von oben durch die Mitte: Kopf, dann Rumpf, dann Beine. Der Kopf gewinnt.
    expect(rayVsCharacter(v(0, 9, 0), v(0, -1, 0), FEET, 0, 100)!.zone).toBe(HitZone.Head);
    // Senkrecht von unten: Die Beine gewinnen.
    expect(rayVsCharacter(v(0, -9, 0), v(0, 1, 0), FEET, 0, 100)!.zone).toBe(HitZone.Legs);
    // Waagerecht genau auf der Grenze zwischen Kopf und Rumpf: Der breitere Rumpf ist früher dran.
    const boundary = rayVsCharacter(v(0, 1.5, 5), v(0, 0, -1), FEET, 0, 100);
    expect(boundary).toEqual({ zone: HitZone.Torso, distance: 5 - TORSO.halfDepth });
  });

  it('entscheidet einen exakten Gleichstand zugunsten der Zone mit weniger Schaden', () => {
    // Ursprung genau auf der Grenzfläche, in beiden Quadern: Distanz 0 für beide.
    expect(rayVsCharacter(v(0, 1.5, 0), v(0, 0, 1), FEET, 0, 100)).toEqual({
      zone: HitZone.Torso,
      distance: 0,
    });
    expect(rayVsCharacter(v(0, 0.85, 0), v(1, 0, 0), FEET, 0, 100)).toEqual({
      zone: HitZone.Legs,
      distance: 0,
    });
  });

  it('verfehlt, wenn der Strahl vorbeigeht', () => {
    // seitlich vorbei, über den Kopf, unter den Füßen
    expect(rayVsCharacter(v(0.5, 1.2, 5), v(0, 0, -1), FEET, 0, 100)).toBeNull();
    expect(rayVsCharacter(v(0, 1.85, 5), v(0, 0, -1), FEET, 0, 100)).toBeNull();
    expect(rayVsCharacter(v(0, -0.05, 5), v(0, 0, -1), FEET, 0, 100)).toBeNull();
    // knapp neben Kopf (13 cm breit), Rumpf (26 cm) und Beinen (20 cm)
    expect(rayVsCharacter(v(0.14, 1.65, 5), v(0, 0, -1), FEET, 0, 100)).toBeNull();
    expect(rayVsCharacter(v(0.27, 1.2, 5), v(0, 0, -1), FEET, 0, 100)).toBeNull();
    expect(rayVsCharacter(v(0.21, 0.4, 5), v(0, 0, -1), FEET, 0, 100)).toBeNull();
    // und knapp innerhalb trifft
    expect(rayVsCharacter(v(0.12, 1.65, 5), v(0, 0, -1), FEET, 0, 100)!.zone).toBe(HitZone.Head);
    expect(rayVsCharacter(v(0.25, 1.2, 5), v(0, 0, -1), FEET, 0, 100)!.zone).toBe(HitZone.Torso);
    expect(rayVsCharacter(v(0.19, 0.4, 5), v(0, 0, -1), FEET, 0, 100)!.zone).toBe(HitZone.Legs);
  });

  it('verfehlt, wenn die Figur hinter dem Schützen steht', () => {
    expect(rayVsCharacter(v(0, 1.2, 5), v(0, 0, 1), FEET, 0, 100)).toBeNull();
    expect(rayVsCharacter(v(5, 1.2, 0), v(1, 0, 0), FEET, 0, 100)).toBeNull();
    expect(rayVsCharacter(v(0, 5, 0), v(0, 1, 0), FEET, 0, 100)).toBeNull();
    // parallel am Körper vorbei
    expect(rayVsCharacter(v(0.3, 1.2, -5), v(0, 0, 1), FEET, 0, 100)).toBeNull();
    expect(rayVsCharacter(v(-5, 1.2, 0.2), v(1, 0, 0), FEET, 0, 100)).toBeNull();
  });

  it('meldet Distanz 0, wenn der Strahl in einer Zone beginnt', () => {
    for (const dir of [v(0, 0, 1), v(0, 0, -1), v(1, 0, 0), v(0, 1, 0), v(0, -1, 0)]) {
      expect(rayVsCharacter(v(0, 1.2, 0), dir, FEET, 0, 100)).toEqual({
        zone: HitZone.Torso,
        distance: 0,
      });
      expect(rayVsCharacter(v(0.05, 1.7, -0.05), dir, FEET, 0, 100)).toEqual({
        zone: HitZone.Head,
        distance: 0,
      });
      expect(rayVsCharacter(v(-0.1, 0.3, 0.1), dir, FEET, 0, 100)).toEqual({
        zone: HitZone.Legs,
        distance: 0,
      });
    }
    // auch bei einer Strecke ohne Länge
    expect(rayVsCharacter(v(0, 1.2, 0), v(0, 0, 1), FEET, 0, 0)).toEqual({
      zone: HitZone.Torso,
      distance: 0,
    });
  });

  it('dreht die Zonen mit dem Yaw der Figur', () => {
    // Um 90° gedreht (Blick nach +X): Jetzt zeigt die schmale Tiefe nach X, die Breite nach Z.
    const east = yawDeg(90);
    expect(rayVsCharacter(v(5, 1.2, 0), v(-1, 0, 0), FEET, east, 100)!.distance).toBeCloseTo(
      5 - TORSO.halfDepth,
      9,
    );
    expect(rayVsCharacter(v(0, 1.2, 5), v(0, 0, -1), FEET, east, 100)!.distance).toBeCloseTo(
      5 - TORSO.halfWidth,
      9,
    );
    // Ein Strahl 22 cm neben der Mitte trifft den Rumpf nur, wenn die Breite quer zum Strahl liegt.
    expect(rayVsCharacter(v(0.22, 1.2, 5), v(0, 0, -1), FEET, 0, 100)).not.toBeNull();
    expect(rayVsCharacter(v(0.22, 1.2, 5), v(0, 0, -1), FEET, east, 100)).toBeNull();
    expect(rayVsCharacter(v(5, 1.2, 0.22), v(-1, 0, 0), FEET, east, 100)).not.toBeNull();
    expect(rayVsCharacter(v(5, 1.2, 0.22), v(-1, 0, 0), FEET, 0, 100)).toBeNull();
    // Halbe Drehung ändert nichts (die Quader sind symmetrisch), eine volle auch nicht.
    const reference = rayVsCharacter(v(0.1, 1.2, 5), v(0, 0, -1), FEET, 0, 100);
    for (const yaw of [32768, 65536, -65536]) {
      const hit = rayVsCharacter(v(0.1, 1.2, 5), v(0, 0, -1), FEET, yaw, 100);
      expect(hit!.zone).toBe(reference!.zone);
      expect(hit!.distance).toBeCloseTo(reference!.distance, 9);
    }
  });

  it('dreht in dieselbe Richtung wie Bewegung und Blick (Yaw 30° blickt nach rechts vorn)', () => {
    // Die Figur blickt nach (sin 30°, cos 30°) = (0,5 / 0,866). Ihre Vorderseite ist die Ebene
    // 0,5 x + 0,866 z = Tiefe. Links von der Mitte (x < 0) liegt sie weiter vorn als rechts.
    // Eine Drehung in die falsche Richtung würde die beiden Werte vertauschen.
    const yaw = yawDeg(30);
    const sin = Math.sin(Math.PI / 6);
    const cos = Math.cos(Math.PI / 6);
    const left = rayVsCharacter(v(-0.1, 1.2, 5), v(0, 0, -1), FEET, yaw, 100);
    const right = rayVsCharacter(v(0.1, 1.2, 5), v(0, 0, -1), FEET, yaw, 100);
    expect(left!.distance).toBeCloseTo(5 - (TORSO.halfDepth + 0.1 * sin) / cos, 3);
    expect(right!.distance).toBeCloseTo(5 - (TORSO.halfDepth - 0.1 * sin) / cos, 3);
    expect(left!.distance).toBeLessThan(right!.distance - 0.1);
    // Die Mündung liegt vor genau dieser Vorderseite.
    const muzzle = muzzlePosition(FEET, yaw);
    expect(muzzle.x * sin + muzzle.z * cos).toBeCloseTo(MUZZLE.forward, 3);
    expect(muzzle.x * cos - muzzle.z * sin).toBeCloseTo(MUZZLE.right, 3);
  });

  it('rechnet bei 45° Drehung mit dem schräg gestellten Quader', () => {
    const diagonal = yawDeg(45);
    // Mitten durch die Achse: Der Strahl läuft schräg durch die Tiefe und tritt früher ein.
    const center = rayVsCharacter(v(0, 1.2, 5), v(0, 0, -1), FEET, diagonal, 100);
    expect(center!.zone).toBe(HitZone.Torso);
    expect(center!.distance).toBeCloseTo(5 - TORSO.halfDepth * Math.SQRT2, 4);
    // Die Ecke ragt jetzt weiter zur Seite als die halbe Breite: (Breite + Tiefe) / Wurzel 2.
    const reach = (TORSO.halfWidth + TORSO.halfDepth) / Math.SQRT2;
    expect(reach).toBeGreaterThan(TORSO.halfWidth + 0.02);
    const beside = TORSO.halfWidth + 0.02;
    expect(rayVsCharacter(v(beside, 1.2, 5), v(0, 0, -1), FEET, 0, 100)).toBeNull();
    expect(rayVsCharacter(v(beside, 1.2, 5), v(0, 0, -1), FEET, diagonal, 100)!.zone).toBe(
      HitZone.Torso,
    );
    expect(rayVsCharacter(v(reach + 0.01, 1.2, 5), v(0, 0, -1), FEET, diagonal, 100)).toBeNull();
    expect(
      rayVsCharacter(v(reach - 0.01, 1.2, 5), v(0, 0, -1), FEET, diagonal, 100),
    ).not.toBeNull();
  });

  it('rechnet relativ zu den Füßen der Figur, auch erhöht und versetzt', () => {
    const feet = v(10, 3, -7);
    const hit = rayVsCharacter(v(10, 4.65, -2), v(0, 0, -1), feet, 0, 100);
    expect(hit!.zone).toBe(HitZone.Head);
    expect(hit!.distance).toBeCloseTo(5 - HEAD.halfDepth, 9);
    // Auf der alten Höhe (ohne die 3 m) steht dort niemand.
    expect(rayVsCharacter(v(10, 1.65, -2), v(0, 0, -1), feet, 0, 100)).toBeNull();
    expect(rayVsCharacter(v(0, 1.65, 5), v(0, 0, -1), feet, 0, 100)).toBeNull();
  });

  it('hält die Reichweite ein', () => {
    const origin = v(0, 1.2, 5);
    const dir = v(0, 0, -1);
    const reach = 5 - TORSO.halfDepth;
    expect(rayVsCharacter(origin, dir, FEET, 0, reach - 0.01)).toBeNull();
    expect(rayVsCharacter(origin, dir, FEET, 0, reach + 0.01)).not.toBeNull();
    expect(rayVsCharacter(origin, dir, FEET, 0, reach)).not.toBeNull();
    expect(rayVsCharacter(origin, dir, FEET, 0, 0)).toBeNull();
    expect(rayVsCharacter(origin, dir, FEET, 0, Infinity)!.distance).toBe(reach);
  });

  it('trifft mit ungültigen Werten nie', () => {
    const origin = v(0, 1.2, 5);
    const dir = v(0, 0, -1);
    expect(rayVsCharacter(origin, dir, FEET, 0, -1)).toBeNull();
    expect(rayVsCharacter(origin, dir, FEET, 0, NaN)).toBeNull();
    expect(rayVsCharacter(v(NaN, 1.2, 5), dir, FEET, 0, 100)).toBeNull();
    expect(rayVsCharacter(v(0, Infinity, 5), dir, FEET, 0, 100)).toBeNull();
    expect(rayVsCharacter(origin, v(0, NaN, -1), FEET, 0, 100)).toBeNull();
    expect(rayVsCharacter(origin, v(0, 0, -Infinity), FEET, 0, 100)).toBeNull();
    expect(rayVsCharacter(origin, dir, v(0, NaN, 0), 0, 100)).toBeNull();
    expect(rayVsCharacter(origin, dir, v(Infinity, 0, 0), 0, 100)).toBeNull();
    expect(rayVsCharacter(origin, dir, FEET, NaN, 100)).toBeNull();
    // Ein Strahl ohne Richtung trifft nur, was er schon berührt.
    expect(rayVsCharacter(origin, v(0, 0, 0), FEET, 0, 100)).toBeNull();
    expect(rayVsCharacter(v(0, 1.2, 0), v(0, 0, 0), FEET, 0, 100)!.distance).toBe(0);
  });

  it('stimmt für beliebige Strahlen und Drehungen mit der Vergleichsrechnung überein (Fuzzing)', () => {
    const next = rng(0xb0d1e5);
    const step = 0.001;
    let hits = 0;
    const seen = new Set<HitZone>();
    for (let i = 0; i < 1500; i++) {
      const feet = v((next() - 0.5) * 20, next() * 3, (next() - 0.5) * 20);
      const yaw = Math.floor(next() * 65536);
      // Ursprung auf einer Kugel um die Figur, Ziel irgendwo in ihrer Nähe
      const origin = v(
        feet.x + (next() - 0.5) * 6,
        feet.y + next() * 4 - 1,
        feet.z + (next() - 0.5) * 6,
      );
      const target = v(
        feet.x + (next() - 0.5) * 0.9,
        feet.y + next() * 2.2 - 0.2,
        feet.z + (next() - 0.5) * 0.9,
      );
      const length = Math.hypot(target.x - origin.x, target.y - origin.y, target.z - origin.z);
      if (length < 0.5) continue;
      const dir = v(
        (target.x - origin.x) / length,
        (target.y - origin.y) / length,
        (target.z - origin.z) / length,
      );
      const hit = rayVsCharacter(origin, dir, feet, yaw, 8);
      const reference = marchReference(origin, dir, feet, yaw, 8, step);
      const label = JSON.stringify({ origin, dir, feet, yaw });
      if (reference === null) {
        // Die Schrittweite kann einen Streifschuss übersehen, der kürzer als ein Schritt ist.
        if (hit !== null) {
          const through = marchReference(origin, dir, feet, yaw, 8, step / 20);
          expect(through, label).not.toBeNull();
        }
        continue;
      }
      expect(hit, label).not.toBeNull();
      expect(hit!.distance, label).toBeLessThanOrEqual(reference.distance + 1e-9);
      expect(hit!.distance, label).toBeGreaterThan(reference.distance - step - 1e-9);
      // Direkt an einer Zonengrenze darf der erste Schritt schon in der Nachbarzone landen.
      if (hit!.zone !== reference.zone) {
        const exact = marchReference(origin, dir, feet, yaw, 8, step / 50);
        expect(hit!.zone, label).toBe(exact!.zone);
      }
      hits++;
      seen.add(hit!.zone);
    }
    expect(hits).toBeGreaterThan(400);
    expect(seen.size).toBe(3);
  });
});

describe('Feste Punkte der Figur', () => {
  it('setzt die Mündung vor die rechte Schulter', () => {
    // Blick nach +Z: rechts ist +X.
    const north = muzzlePosition(FEET, 0);
    expect(north.x).toBeCloseTo(0.25, 12);
    expect(north.y).toBeCloseTo(1.4, 12);
    expect(north.z).toBeCloseTo(0.45, 12);
    // Blick nach +X: rechts ist -Z.
    const east = muzzlePosition(FEET, 16384);
    expect(east.x).toBeCloseTo(0.45, 12);
    expect(east.z).toBeCloseTo(-0.25, 12);
    // Blick nach -Z: rechts ist -X.
    const south = muzzlePosition(FEET, 32768);
    expect(south.x).toBeCloseTo(-0.25, 12);
    expect(south.z).toBeCloseTo(-0.45, 12);
    const west = muzzlePosition(FEET, 49152);
    expect(west.x).toBeCloseTo(-0.45, 12);
    expect(west.z).toBeCloseTo(0.25, 12);
  });

  it('rechnet die Mündung relativ zu den Füßen und immer im selben Abstand zur Achse', () => {
    const feet = v(-12.5, 2, 33);
    const next = rng(0x77);
    for (let i = 0; i < 500; i++) {
      const yaw = Math.floor(next() * 65536);
      const muzzle = muzzlePosition(feet, yaw);
      expect(muzzle.y).toBeCloseTo(feet.y + MUZZLE.height, 12);
      expect(Math.hypot(muzzle.x - feet.x, muzzle.z - feet.z)).toBeCloseTo(
        Math.hypot(MUZZLE.right, MUZZLE.forward),
        9,
      );
      // Die Mündung liegt vor der Figur: positiver Anteil in Blickrichtung.
      const forward = viewDirection(yaw, 0);
      expect((muzzle.x - feet.x) * forward.x + (muzzle.z - feet.z) * forward.z).toBeCloseTo(
        MUZZLE.forward,
        9,
      );
    }
  });

  it('legt Brust und Kopf auf die Mittelachse, mitten in ihre Zone', () => {
    const feet = v(4, 1, -9);
    expect(chestPosition(feet)).toEqual({ x: 4, y: 1 + CHEST_HEIGHT, z: -9 });
    expect(headPosition(feet)).toEqual({ x: 4, y: 1 + HEAD_HEIGHT, z: -9 });
    expect(CHEST_HEIGHT).toBeGreaterThan(TORSO.minY);
    expect(CHEST_HEIGHT).toBeLessThan(TORSO.maxY);
    expect(HEAD_HEIGHT).toBe((HEAD.minY + HEAD.maxY) / 2);
    for (const yaw of [0, 9000, 30000]) {
      expect(rayVsCharacter(chestPosition(feet), v(0, 0, 1), feet, yaw, 1)).toEqual({
        zone: HitZone.Torso,
        distance: 0,
      });
      expect(rayVsCharacter(headPosition(feet), v(0, 0, 1), feet, yaw, 1)).toEqual({
        zone: HitZone.Head,
        distance: 0,
      });
    }
  });

  it('gibt die Füße nicht verändert zurück und lässt die Eingabe unberührt', () => {
    const feet = Object.freeze({ x: 1, y: 2, z: 3 });
    expect(chestPosition(feet)).not.toBe(feet);
    expect(headPosition(feet)).not.toBe(feet);
    expect(muzzlePosition(feet, 123)).not.toBe(feet);
    expect(feet).toEqual({ x: 1, y: 2, z: 3 });
  });

  it('lässt einen Schuss von der Mündung nie die eigene Figur treffen', () => {
    // Die Mündung liegt vor den eigenen Trefferzonen. Egal wohin der Blick geht: Der Strahl
    // von dort nach vorn kommt nicht zum eigenen Körper zurück.
    const feet = v(3, 0, -2);
    for (let yaw = 0; yaw < 65536; yaw += 1024) {
      const muzzle = muzzlePosition(feet, yaw);
      expect(rayVsCharacter(muzzle, v(0, 0, 0), feet, yaw, 1)).toBeNull();
      for (let pitch = -PITCH_LIMIT; pitch <= PITCH_LIMIT; pitch += 1001) {
        expect(rayVsCharacter(muzzle, viewDirection(yaw, pitch), feet, yaw, 200)).toBeNull();
      }
    }
  });
});
