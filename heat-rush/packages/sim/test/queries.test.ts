import { GRAYBOX_LEVEL, SIDES, type LevelDef } from '@heatrush/content';
import { Button, StateFlag, type CharacterState } from '@heatrush/protocol';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  BODY,
  CONTROLLER,
  SimWorld,
  chestPosition,
  headPosition,
  muzzlePosition,
  type SimInput,
  type Vec3,
} from '../src/index';
import { rng, wallLevel, yawDeg } from './helpers';

describe('Strahl gegen die Geometrie (raycast)', () => {
  let world: SimWorld;
  let graybox: SimWorld;

  beforeAll(async () => {
    world = await SimWorld.create(wallLevel());
    graybox = await SimWorld.create(GRAYBOX_LEVEL);
  });

  afterAll(() => {
    world.dispose();
    graybox.dispose();
  });

  it('trifft eine Wand frontal mit Distanz und Normale', () => {
    const hit = world.raycast(0, 1, 0, 1, 0, 0, 100);
    expect(hit).not.toBeNull();
    expect(hit!.distance).toBeCloseTo(5, 5);
    expect(hit!.nx).toBeCloseTo(-1, 6);
    expect(hit!.ny).toBeCloseTo(0, 6);
    expect(hit!.nz).toBeCloseTo(0, 6);
  });

  it('trifft den Boden von oben', () => {
    const hit = world.raycast(-3, 3, 2, 0, -1, 0, 100);
    expect(hit!.distance).toBeCloseTo(3, 5);
    expect(hit!.ny).toBeCloseTo(1, 6);
  });

  it('trifft schräg an der richtigen Stelle', () => {
    // Richtung (0,6 / 0 / 0,8): Die Wand bei x = 5 ist nach 5 / 0,6 Metern erreicht.
    const hit = world.raycast(0, 1, 0, 0.6, 0, 0.8, 100);
    expect(hit!.distance).toBeCloseTo(5 / 0.6, 4);
    expect(hit!.nx).toBeCloseTo(-1, 6);
    // Schräg nach unten: Der Boden kommt zuerst.
    const down = world.raycast(0, 1, 0, 0.8, -0.6, 0, 100);
    expect(down!.distance).toBeCloseTo(1 / 0.6, 4);
    expect(down!.ny).toBeCloseTo(1, 6);
  });

  it('liefert die Normale der Seite, die der Strahl trifft', () => {
    // Von Osten auf die Ostseite (x = 6), von oben auf die Oberkante (y = 4), von Süden auf z = -10
    expect(world.raycast(20, 1, 0, -1, 0, 0, 100)!.nx).toBeCloseTo(1, 6);
    expect(world.raycast(5.5, 9, 0, 0, -1, 0, 100)!.ny).toBeCloseTo(1, 6);
    expect(world.raycast(5.5, 1, -20, 0, 0, 1, 100)!.nz).toBeCloseTo(-1, 6);
    expect(world.raycast(5.5, 1, -20, 0, 0, 1, 100)!.distance).toBeCloseTo(10, 5);
  });

  it('liefert bei gedrehter Geometrie die gedrehte Normale', () => {
    // Begehbare Rampe im Graybox-Gelände: 20° um X geneigt.
    const ramp = graybox.raycast(0, 5, 22.8, 0, -1, 0, 10);
    expect(ramp!.ny).toBeCloseTo(Math.cos((20 * Math.PI) / 180), 5);
    expect(ramp!.nz).toBeCloseTo(-Math.sin((20 * Math.PI) / 180), 5);
    expect(ramp!.nx).toBeCloseTo(0, 6);
    const steep = graybox.raycast(10, 5, 22, 0, -1, 0, 10);
    expect(steep!.ny).toBeCloseTo(Math.cos((55 * Math.PI) / 180), 5);
    for (const hit of [ramp!, steep!]) {
      expect(Math.hypot(hit.nx, hit.ny, hit.nz)).toBeCloseTo(1, 5);
    }
  });

  it('trifft nichts, wenn nichts im Weg ist', () => {
    expect(world.raycast(0, 1, 0, 0, 1, 0, 1000)).toBeNull();
    expect(world.raycast(0, 1, 0, -0.6, 0.8, 0, 1000)).toBeNull();
    // An der Wand vorbei (sie endet bei z = 10) und über sie hinweg (sie ist 4 m hoch)
    expect(world.raycast(0, 1, 10.5, 1, 0, 0, 50)).toBeNull();
    expect(world.raycast(0, 4.5, 0, 1, 0, 0, 50)).toBeNull();
  });

  it('hält die Reichweite ein', () => {
    expect(world.raycast(0, 1, 0, 1, 0, 0, 4.99)).toBeNull();
    expect(world.raycast(0, 1, 0, 1, 0, 0, 5.01)).not.toBeNull();
    expect(world.raycast(0, 1, 0, 1, 0, 0, Infinity)!.distance).toBeCloseTo(5, 5);
  });

  it('rechnet die Distanz in Metern, auch wenn die Richtung nicht normiert ist', () => {
    expect(world.raycast(0, 1, 0, 2, 0, 0, 100)!.distance).toBeCloseTo(5, 5);
    expect(world.raycast(0, 1, 0, 0.001, 0, 0, 100)!.distance).toBeCloseTo(5, 5);
    // Die Reichweite zählt ebenfalls in Metern.
    expect(world.raycast(0, 1, 0, 2, 0, 0, 4.99)).toBeNull();
    expect(world.raycast(0, 1, 0, 0.001, 0, 0, 5.01)).not.toBeNull();
  });

  it('verhält sich direkt neben einer Wand richtig', () => {
    // 1 mm vor der Wand: hinein trifft sofort, weg von ihr und parallel zu ihr trifft sie nicht.
    const into = world.raycast(4.999, 1, 0, 1, 0, 0, 100);
    expect(into!.distance).toBeGreaterThan(0);
    expect(into!.distance).toBeLessThan(0.0011);
    expect(into!.nx).toBeCloseTo(-1, 6);
    expect(world.raycast(4.999, 1, 0, -1, 0, 0, 50)).toBeNull();
    expect(world.raycast(4.999, 1, -20, 0, 0, 1, 100)).toBeNull();
    expect(world.raycast(4.999, 1, 0, 0, 1, 0, 100)).toBeNull();
    // Parallel nach unten trifft den Boden, nicht die Wand.
    const down = world.raycast(4.999, 1, 0, 0, -1, 0, 100);
    expect(down!.distance).toBeCloseTo(1, 5);
    expect(down!.ny).toBeCloseTo(1, 6);
  });

  it('verläuft parallel zum Boden, ohne den Boden zu treffen', () => {
    // 1 mm über dem Boden quer durch das Gelände bis zur Wand
    const low = world.raycast(-50, 0.001, 0, 1, 0, 0, 200);
    expect(low!.distance).toBeCloseTo(55, 4);
    expect(low!.nx).toBeCloseTo(-1, 6);
    expect(low!.ny).toBeCloseTo(0, 6);
    // Ohne Wand im Weg trifft ein waagerechter Strahl gar nichts.
    expect(world.raycast(-50, 0.001, 30, 1, 0, 0, 100)).toBeNull();
    expect(world.raycast(-50, 1, 30, 0.6, 0, 0.8, 30)).toBeNull();
  });

  it('trifft sofort, wenn der Ursprung in Geometrie liegt', () => {
    for (const [dx, dy, dz] of [
      [1, 0, 0],
      [-1, 0, 0],
      [0, 1, 0],
      [0.6, 0, -0.8],
    ] as const) {
      const hit = world.raycast(5.5, 1, 0, dx, dy, dz, 100);
      expect(hit!.distance).toBe(0);
      // Rapier kennt hier keine Fläche. Die Normale zeigt dem Strahl entgegen.
      expect(hit!.nx).toBeCloseTo(-dx, 9);
      expect(hit!.ny).toBeCloseTo(-dy, 9);
      expect(hit!.nz).toBeCloseTo(-dz, 9);
    }
    // Auch im Boden
    expect(world.raycast(0, -0.2, 0, 0, 1, 0, 100)!.distance).toBe(0);
  });

  it('trifft bei einer Strecke ohne Länge nichts', () => {
    const before = world.invalidQueries;
    expect(world.raycast(0, 1, 0, 1, 0, 0, 0)).toBeNull();
    expect(world.raycast(0, 1, 0, 1, 0, 0, -3)).toBeNull();
    // Zwei Punkte am selben Ort: Wer die Richtung naiv normiert, bekommt NaN und Länge 0.
    expect(world.raycast(0, 1, 0, NaN, NaN, NaN, 0)).toBeNull();
    expect(world.invalidQueries).toBe(before);
  });

  it('wertet ungültige Abfragen als blockiert und zählt sie', () => {
    const invalid: [number, number, number, number, number, number, number][] = [
      [NaN, 1, 0, 1, 0, 0, 100],
      [0, Infinity, 0, 1, 0, 0, 100],
      [0, 1, -Infinity, 1, 0, 0, 100],
      [0, 1, 0, NaN, 0, 0, 100],
      [0, 1, 0, 0, 0, 0, 100],
      [0, 1, 0, 1e-12, 0, 0, 100],
      [0, 1, 0, Infinity, 0, 0, 100],
      [0, 1, 0, 1, 0, 0, NaN],
    ];
    for (const query of invalid) {
      const before = world.invalidQueries;
      const hit = world.raycast(...query);
      // Seit M5 mit Untergrund: Eine kaputte Abfrage trifft eine harte Fläche.
      expect(hit, JSON.stringify(query)).toEqual({ distance: 0, nx: 0, ny: 1, nz: 0, surface: 0 });
      expect(world.invalidQueries).toBe(before + 1);
    }
    // Die Welt funktioniert danach unverändert.
    expect(world.raycast(0, 1, 0, 1, 0, 0, 100)!.distance).toBeCloseTo(5, 5);
  });

  it('zählt gültige Abfragen nicht als ungültig', () => {
    const before = world.invalidQueries;
    world.raycast(0, 1, 0, 1, 0, 0, 100);
    world.raycast(0, 1, 0, 0, 1, 0, 100);
    world.castSphere(0, 1, 0, 1, 0, 0, 0.2, 100);
    expect(world.invalidQueries).toBe(before);
  });

  it('liefert in zwei Welten bitgleiche Ergebnisse', async () => {
    const second = await SimWorld.create(GRAYBOX_LEVEL);
    const next = rng(0xfeed);
    let hits = 0;
    for (let i = 0; i < 3000; i++) {
      const ox = (next() - 0.5) * 110;
      const oy = next() * 6;
      const oz = (next() - 0.5) * 110;
      const dx = next() - 0.5;
      const dy = (next() - 0.5) * 0.6;
      const dz = next() - 0.5;
      const max = next() * 80;
      const a = graybox.raycast(ox, oy, oz, dx, dy, dz, max);
      const b = second.raycast(ox, oy, oz, dx, dy, dz, max);
      expect(b).toEqual(a);
      const c = graybox.castSphere(ox, oy, oz, dx, dy, dz, 0.2, max);
      expect(second.castSphere(ox, oy, oz, dx, dy, dz, 0.2, max)).toEqual(c);
      if (a) hits++;
    }
    second.dispose();
    expect(hits).toBeGreaterThan(500);
    expect(hits).toBeLessThan(2900);
  });

  it('liefert nie etwas Unbrauchbares (Fuzzing)', () => {
    const next = rng(0xabcdef);
    for (let i = 0; i < 5000; i++) {
      const max = next() * 150;
      const hit = graybox.raycast(
        (next() - 0.5) * 130,
        next() * 8 - 1,
        (next() - 0.5) * 130,
        next() - 0.5,
        next() - 0.5,
        next() - 0.5,
        max,
      );
      if (!hit) continue;
      expect(hit.distance).toBeGreaterThanOrEqual(0);
      expect(hit.distance).toBeLessThanOrEqual(max + 1e-3);
      expect(Math.hypot(hit.nx, hit.ny, hit.nz)).toBeCloseTo(1, 4);
    }
    expect(graybox.invalidQueries).toBe(0);
  });

  it('wirft nach dispose einen klaren Fehler', async () => {
    const temporary = await SimWorld.create(wallLevel());
    temporary.dispose();
    expect(() => temporary.raycast(0, 1, 0, 1, 0, 0, 10)).toThrow(/freigegeben/);
    expect(() => temporary.castSphere(0, 1, 0, 1, 0, 0, 0.2, 10)).toThrow(/freigegeben/);
  });
});

describe('Kugel gegen die Geometrie (castSphere)', () => {
  let world: SimWorld;
  let graybox: SimWorld;

  beforeAll(async () => {
    world = await SimWorld.create(wallLevel());
    graybox = await SimWorld.create(GRAYBOX_LEVEL);
  });

  afterAll(() => {
    world.dispose();
    graybox.dispose();
  });

  it('hält an, sobald die Kugel die Wand berührt', () => {
    expect(world.castSphere(0, 1, 0, 1, 0, 0, 0.2, 100)!.distance).toBeCloseTo(4.8, 4);
    expect(world.castSphere(0, 1, 0, 1, 0, 0, 0.5, 100)!.distance).toBeCloseTo(4.5, 4);
    expect(world.castSphere(0, 3, 0, 0, -1, 0, 0.2, 100)!.distance).toBeCloseTo(2.8, 4);
  });

  it('verhält sich mit Radius 0 wie ein Strahl', () => {
    expect(world.castSphere(0, 1, 0, 1, 0, 0, 0, 100)!.distance).toBeCloseTo(5, 4);
  });

  it('trifft nichts, wenn der Weg frei ist, und hält die Reichweite ein', () => {
    expect(world.castSphere(0, 1, 0, 0, 1, 0, 0.2, 100)).toBeNull();
    expect(world.castSphere(0, 1, 0, -1, 0, 0, 0.2, 30)).toBeNull();
    expect(world.castSphere(0, 1, 0, 1, 0, 0, 0.2, 4.79)).toBeNull();
    expect(world.castSphere(0, 1, 0, 1, 0, 0, 0.2, 4.81)).not.toBeNull();
  });

  it('bleibt an einer Kante hängen, an der ein Strahl vorbeikäme', () => {
    // Knapp an der Wandecke bei z = 10 vorbei: Der Strahl passt, die Kugel nicht.
    expect(world.raycast(0, 1, 10.1, 1, 0, 0, 50)).toBeNull();
    expect(world.castSphere(0, 1, 10.1, 1, 0, 0, 0.2, 50)!.distance).toBeGreaterThan(4.8);
    expect(world.castSphere(0, 1, 10.1, 1, 0, 0, 0.2, 50)!.distance).toBeLessThan(5.1);
    expect(world.castSphere(0, 1, 10.3, 1, 0, 0, 0.2, 50)).toBeNull();
    // Dasselbe über einem Hindernis: die Kiste im Graybox-Gelände ist 0,90 m hoch.
    expect(graybox.castSphere(13, 1.05, 0, 1, 0, 0, 0.2, 5)).not.toBeNull();
    expect(graybox.castSphere(13, 1.15, 0, 1, 0, 0, 0.2, 5)).toBeNull();
  });

  it('gleitet mit etwas Abstand frei an einer Fläche entlang', () => {
    // 2 cm Luft zur Wand: parallel und weg von ihr ist frei, hinein nach 2 cm Schluss.
    expect(world.castSphere(4.78, 1, 0, 0, 0, 1, 0.2, 5)).toBeNull();
    expect(world.castSphere(4.78, 1, 0, -1, 0, 0, 0.2, 5)).toBeNull();
    expect(world.castSphere(4.78, 1, 0, 1, 0, 0, 0.2, 5)!.distance).toBeCloseTo(0.02, 4);
    // 2 cm über dem Boden parallel zum Boden
    expect(world.castSphere(-50, 0.22, 30, 1, 0, 0, 0.2, 100)).toBeNull();
  });

  it('kommt nicht vom Fleck, wenn die Kugel schon am Start in Geometrie steckt', () => {
    // Durchdringend, tief in der Wand, im Boden: in jede Richtung Distanz 0. Eine Kamera, die
    // in einer Wand startet, wandert so nie durch die Wand hindurch.
    for (const [x, y, z] of [
      [4.9, 1, 0],
      [5.5, 1, 0],
      [0, 0.1, 0],
      [0, -0.3, 0],
    ] as const) {
      for (const [dx, dy, dz] of [
        [1, 0, 0],
        [-1, 0, 0],
        [0, 0, 1],
        [0, 1, 0],
      ] as const) {
        expect(world.castSphere(x, y, z, dx, dy, dz, 0.2, 10), `${x},${y},${z}`).toEqual({
          distance: 0,
        });
      }
    }
  });

  it('trifft bei einer Strecke ohne Länge nichts', () => {
    const before = world.invalidQueries;
    expect(world.castSphere(0, 1, 0, 1, 0, 0, 0.2, 0)).toBeNull();
    expect(world.castSphere(0, 1, 0, 1, 0, 0, 0.2, -1)).toBeNull();
    expect(world.invalidQueries).toBe(before);
  });

  it('wertet ungültige Abfragen als blockiert und zählt sie', () => {
    const invalid: [number, number, number, number, number, number, number, number][] = [
      [NaN, 1, 0, 1, 0, 0, 0.2, 100],
      [0, 1, 0, 0, 0, 0, 0.2, 100],
      [0, 1, 0, 0, NaN, 0, 0.2, 100],
      [0, 1, 0, 1, 0, 0, -0.1, 100],
      [0, 1, 0, 1, 0, 0, NaN, 100],
      [0, 1, 0, 1, 0, 0, Infinity, 100],
      [0, 1, 0, 1, 0, 0, 0.2, NaN],
    ];
    for (const query of invalid) {
      const before = world.invalidQueries;
      expect(world.castSphere(...query), JSON.stringify(query)).toEqual({ distance: 0 });
      expect(world.invalidQueries).toBe(before + 1);
    }
    expect(world.castSphere(0, 1, 0, 1, 0, 0, 0.2, 100)!.distance).toBeCloseTo(4.8, 4);
  });
});

describe('Sichtlinien und Mündung', () => {
  let world: SimWorld;

  /** Strecke von a nach b: Die Richtung muss nicht normiert sein, die Länge zählt in Metern. */
  const blocked = (a: Vec3, b: Vec3): boolean => {
    const dx = b.x - a.x;
    const dy = b.y - a.y;
    const dz = b.z - a.z;
    return world.raycast(a.x, a.y, a.z, dx, dy, dz, Math.hypot(dx, dy, dz)) !== null;
  };

  beforeAll(async () => {
    // Zusätzlich eine nur 5 cm dicke Wand bei x = -8 (Westseite -8, Ostseite -7,95).
    world = await SimWorld.create(
      wallLevel([
        { id: 'thin', kind: 'wall', center: [-7.975, 2, 0], halfExtents: [0.025, 2, 10] },
      ]),
    );
  });

  afterAll(() => {
    world.dispose();
  });

  // So nah kommt die Bewegung an eine Wand heran: halbe Körperbreite plus Sicherheitsabstand.
  const REACH = BODY.halfWidth + CONTROLLER.skin;

  it('meldet freie Sicht zwischen zwei Punkten ohne Hindernis und keine durch eine Wand', () => {
    const here = headPosition({ x: 0, y: 0, z: 0 });
    expect(blocked(here, headPosition({ x: 3, y: 0, z: 4 }))).toBe(false);
    expect(blocked(here, headPosition({ x: 9, y: 0, z: 0 }))).toBe(true);
    expect(blocked(headPosition({ x: 9, y: 0, z: 0 }), here)).toBe(true);
    // Über die 4 m hohe Wand hinweg sieht nur, wer hoch genug ist.
    expect(blocked({ x: 0, y: 9, z: 0 }, { x: 11, y: 9, z: 0 })).toBe(false);
    // Zwei Figuren am selben Fleck (zum Beispiel in derselben Ecke) sehen einander.
    expect(blocked(here, here)).toBe(false);
    expect(world.invalidQueries).toBe(0);
  });

  it('erkennt eine Mündung, die in der Wand steckt, über die Strecke von der Brust aus', () => {
    // Die Figur steht direkt vor der Wand (Westseite x = 5) und blickt hinein.
    const feet: Vec3 = { x: 5 - REACH, y: 0, z: 0 };
    const east = yawDeg(90);
    const muzzle = muzzlePosition(feet, east);
    expect(muzzle.x).toBeGreaterThan(5);
    expect(blocked(chestPosition(feet), muzzle)).toBe(true);
    // Ein Strahl von der Mündung selbst trifft ebenfalls sofort: Sie steckt in massiver Geometrie.
    expect(world.raycast(muzzle.x, muzzle.y, muzzle.z, 1, 0, 0, 50)!.distance).toBe(0);
    // Mit dem Rücken zur Wand oder seitlich zu ihr ist die Mündung frei.
    for (const yaw of [yawDeg(270), 0, yawDeg(180)]) {
      expect(blocked(chestPosition(feet), muzzlePosition(feet, yaw)), String(yaw)).toBe(false);
    }
    // Einen Schritt zurück ist auch der Blick zur Wand frei.
    const back: Vec3 = { x: 4, y: 0, z: 0 };
    expect(blocked(chestPosition(back), muzzlePosition(back, east))).toBe(false);
  });

  it('erkennt eine Mündung, die durch eine dünne Wand hindurchragt', () => {
    // Die Figur steht östlich der 5 cm dicken Wand und blickt nach Westen. Die Mündung ist
    // schon auf der anderen Seite: Ein Strahl von dort sähe die Wand nicht mehr.
    const feet: Vec3 = { x: -7.95 + REACH, y: 0, z: 0 };
    const west = yawDeg(270);
    const muzzle = muzzlePosition(feet, west);
    expect(muzzle.x).toBeLessThan(-8);
    expect(world.raycast(muzzle.x, muzzle.y, muzzle.z, -1, 0, 0, 40)).toBeNull();
    // Die Strecke von der Brust zur Mündung deckt es auf.
    expect(blocked(chestPosition(feet), muzzle)).toBe(true);
  });

  it('sperrt die Mündung in jeder Blickrichtung genau dann, wenn sie die Wandfläche überschreitet', () => {
    const atThin: Vec3 = { x: -7.95 + REACH, y: 0, z: 0 };
    const atThick: Vec3 = { x: 5 - REACH, y: 0, z: 0 };
    let blockedCount = 0;
    for (let degrees = 0; degrees < 360; degrees += 3) {
      const yaw = yawDeg(degrees);
      const thin = muzzlePosition(atThin, yaw);
      expect(blocked(chestPosition(atThin), thin), `dünn, ${degrees}°`).toBe(thin.x < -7.95);
      const thick = muzzlePosition(atThick, yaw);
      expect(blocked(chestPosition(atThick), thick), `dick, ${degrees}°`).toBe(thick.x > 5);
      if (thin.x < -7.95) blockedCount++;
      if (thick.x > 5) blockedCount++;
    }
    // Beide Fälle kommen wirklich vor.
    expect(blockedCount).toBeGreaterThan(40);
    expect(blockedCount).toBeLessThan(200);
  });

  it('hält die Brust bei jeder Stellung an der Wand frei', () => {
    // Die Brust liegt auf der Mittelachse im Kollisionskörper, nie in Geometrie.
    for (const feet of [
      { x: 5 - REACH, y: 0, z: 0 },
      { x: -7.95 + REACH, y: 0, z: 3 },
    ]) {
      const chest = chestPosition(feet);
      for (const [dx, dz] of [
        [1, 0],
        [-1, 0],
        [0, 1],
        [0, -1],
      ] as const) {
        const hit = world.raycast(chest.x, chest.y, chest.z, dx, 0, dz, 0.3);
        expect(hit).toBeNull();
      }
    }
  });
});

describe('Abfragen und Bewegung', () => {
  it('stören step() nicht: Abfragen zwischen den Ticks ändern kein Ergebnis', async () => {
    const plain = await SimWorld.create(GRAYBOX_LEVEL);
    const queried = await SimWorld.create(GRAYBOX_LEVEL);
    const inputs = rng(0x51ed);
    const noise = rng(0x7777);
    let a: CharacterState = plain.spawnState(2);
    let b: CharacterState = queried.spawnState(2);
    for (let tick = 0; tick < 4000; tick++) {
      const input: SimInput = {
        moveX: Math.floor(inputs() * 255) - 127,
        moveZ: 127,
        yaw: Math.floor(inputs() * 65536),
        buttons: inputs() < 0.1 ? Button.Jump | Button.Sprint : Button.Sprint,
      };
      const hold = 1 + Math.floor(inputs() * 15);
      for (let i = 0; i < hold; i++, tick++) {
        a = plain.step(a, input);
        // Vor und nach dem Schritt beliebige Abfragen, auch ungültige und mit anderem Radius
        queried.raycast(b.x, b.y + 1.6, b.z, noise() - 0.5, noise() - 0.5, noise() - 0.5, 60);
        queried.castSphere(b.x, b.y + 1.6, b.z, noise() - 0.5, -0.1, noise() - 0.5, noise(), 5);
        b = queried.step(b, input);
        queried.raycast(NaN, 0, 0, 0, 0, 0, 1);
        queried.castSphere(b.x, b.y + 0.9, b.z, 0, -1, 0, 0.3, 2);
        expect(b).toEqual(a);
      }
    }
    expect(queried.rejectedMoves).toBe(plain.rejectedMoves);
    expect(queried.fallbackMoves).toBe(plain.fallbackMoves);
    plain.dispose();
    queried.dispose();
  });
});

describe('Spawns nach Seite', () => {
  let world: SimWorld;

  beforeAll(async () => {
    world = await SimWorld.create(GRAYBOX_LEVEL);
  });

  afterAll(() => {
    world.dispose();
  });

  const expectedState = (index: number): CharacterState => {
    const spawn = GRAYBOX_LEVEL.spawns[index]!;
    return {
      x: Math.fround(spawn.position[0]),
      y: Math.fround(spawn.position[1]),
      z: Math.fround(spawn.position[2]),
      vx: 0,
      vy: 0,
      vz: 0,
      flags: 0,
    };
  };

  it('zählt spawnState und spawnYaw wie bisher über alle Spawns, die Crew zuerst', () => {
    const total = GRAYBOX_LEVEL.spawns.length;
    expect(total).toBe(12);
    for (let index = 0; index < total * 3; index++) {
      expect(world.spawnState(index)).toEqual(expectedState(index % total));
      expect(world.spawnYaw(index)).toBe(GRAYBOX_LEVEL.spawns[index % total]!.yaw);
    }
    // Die ersten acht sind die Crew-Spawns aus M1 (Kreis mit 4 m Radius um die Mitte).
    for (let index = 0; index < 8; index++) {
      const state = world.spawnState(index);
      expect(Math.hypot(state.x, state.z)).toBeCloseTo(4, 2);
      expect(world.spawnYaw(index)).toBe(index * 8192);
    }
  });

  it('liefert pro Seite nur Spawns dieser Seite und läuft am Ende um', () => {
    for (let n = 0; n < 20; n++) {
      expect(world.spawnStateFor('crew', n)).toEqual(expectedState(n % 8));
      expect(world.spawnYawFor('crew', n)).toBe(GRAYBOX_LEVEL.spawns[n % 8]!.yaw);
      expect(world.spawnStateFor('police', n)).toEqual(expectedState(8 + (n % 4)));
      expect(world.spawnYawFor('police', n)).toBe(GRAYBOX_LEVEL.spawns[8 + (n % 4)]!.yaw);
    }
  });

  it('stellt nie einen Polizisten auf einen Crew-Spawn und umgekehrt', () => {
    const key = (state: CharacterState): string => `${state.x}/${state.z}`;
    const crew = new Set(Array.from({ length: 50 }, (_, n) => key(world.spawnStateFor('crew', n))));
    const police = new Set(
      Array.from({ length: 50 }, (_, n) => key(world.spawnStateFor('police', n))),
    );
    expect(crew.size).toBe(8);
    expect(police.size).toBe(4);
    for (const position of police) expect(crew.has(position)).toBe(false);
  });

  it('kommt mit negativen, gebrochenen und kaputten Indizes zurecht', () => {
    expect(world.spawnStateFor('police', -1)).toEqual(expectedState(11));
    expect(world.spawnStateFor('police', 1.9)).toEqual(expectedState(9));
    expect(world.spawnStateFor('police', NaN)).toEqual(expectedState(8));
    expect(world.spawnStateFor('crew', Infinity)).toEqual(expectedState(0));
    expect(world.spawnState(-1)).toEqual(expectedState(11));
    expect(world.spawnYaw(NaN)).toBe(0);
    expect(world.spawnYawFor('crew', 2 ** 40)).toBe(GRAYBOX_LEVEL.spawns[2 ** 40 % 8]!.yaw);
  });

  it('lehnt eine unbekannte Seite ab, statt still einen Crew-Spawn zu liefern', () => {
    for (const side of ['cop', '', 'CREW', '__proto__', 'constructor', undefined, null, 1]) {
      expect(() => world.spawnStateFor(side as never, 0)).toThrow(/Unbekannte Seite/);
      expect(() => world.spawnYawFor(side as never, 0)).toThrow(/Unbekannte Seite/);
    }
  });

  it('startet nicht mit einem Level, dem eine Seite fehlt', async () => {
    const base = wallLevel();
    for (const side of SIDES) {
      const level: LevelDef = {
        ...base,
        spawns: base.spawns.filter((spawn) => spawn.side !== side),
      };
      await expect(SimWorld.create(level)).rejects.toThrow(new RegExp(`Seite ${side}`));
    }
    await expect(SimWorld.create({ ...base, spawns: [] })).rejects.toThrow(/Spawn-Punkte/);
  });

  it('hat im Graybox-Gelände keinen Spawn in Geometrie, alle stehen frei und landen sicher', () => {
    GRAYBOX_LEVEL.spawns.forEach((spawn, index) => {
      const label = `Spawn ${index} (${spawn.side})`;
      const [x, y, z] = spawn.position;
      expect(world.isInsideGeometry(x, y, z), label).toBe(false);
      // innerhalb der Außenwände
      expect(Math.abs(x), label).toBeLessThan(55);
      expect(Math.abs(z), label).toBeLessThan(55);
      // Boden direkt darunter
      const ground = world.raycast(x, y + 0.5, z, 0, -1, 0, 2);
      expect(ground, label).not.toBeNull();
      expect(ground!.ny, label).toBeCloseTo(1, 5);
      // Rundum Platz: Der Körper stößt in keiner Richtung nach weniger als 3 m an.
      for (let step = 0; step < 16; step++) {
        const angle = (step / 16) * Math.PI * 2;
        const blocked = world.castSphere(
          x,
          y + BODY.halfHeight,
          z,
          Math.sin(angle),
          0,
          Math.cos(angle),
          BODY.halfWidth,
          3,
        );
        expect(blocked, `${label}, Richtung ${step}`).toBeNull();
      }
      // Nach kurzer Zeit steht die Figur ruhig auf dem Boden, dort wo sie eingestiegen ist.
      let state = world.spawnState(index);
      for (let tick = 0; tick < 15; tick++) {
        state = world.step(state, { moveX: 0, moveZ: 0, yaw: spawn.yaw, buttons: 0 });
      }
      expect(state.flags & StateFlag.Grounded, label).toBe(StateFlag.Grounded);
      expect(state.x, label).toBeCloseTo(x, 4);
      expect(state.z, label).toBeCloseTo(z, 4);
      expect(state.y, label).toBeLessThan(0.1);
      expect(world.isInsideGeometry(state.x, state.y, state.z), label).toBe(false);
    });
    expect(world.rejectedMoves).toBe(0);
  });

  it('stellt die Polizei abseits der Hindernisse auf, mit freier Sicht zur Mitte', () => {
    const police = GRAYBOX_LEVEL.spawns.filter((spawn) => spawn.side === 'police');
    expect(police).toHaveLength(4);
    for (const spawn of police) {
      const [x, y, z] = spawn.position;
      // 10 m freie Fläche in jede Richtung
      for (let step = 0; step < 32; step++) {
        const angle = (step / 32) * Math.PI * 2;
        expect(
          world.castSphere(x, y + 0.9, z, Math.sin(angle), 0, Math.cos(angle), 0.35, 10),
        ).toBeNull();
      }
      // Kopf zu Kopf bis zur Mitte des Geländes ist nichts im Weg.
      const head = headPosition({ x, y, z });
      const target = headPosition({ x: 0, y: 0.05, z: 0 });
      const dx = target.x - head.x;
      const dy = target.y - head.y;
      const dz = target.z - head.z;
      const distance = Math.hypot(dx, dy, dz);
      expect(distance).toBeGreaterThan(35);
      expect(world.raycast(head.x, head.y, head.z, dx, dy, dz, distance)).toBeNull();
    }
  });
});
