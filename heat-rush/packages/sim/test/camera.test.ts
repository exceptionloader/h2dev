import { GRAYBOX_LEVEL } from '@heatrush/content';
import { Button, PITCH_LIMIT, type CharacterState } from '@heatrush/protocol';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { CAMERA, SimWorld, cameraPosition, viewDirection, type Vec3 } from '../src/index';
import { pitchDeg, rng, yawDeg } from './helpers';

/** Rapiers Shape Cast ist nur auf 1 bis 2 cm genau. Für eine Kamera mit 20 cm Radius reicht das. */
const CAST_TOLERANCE = 0.02;
const toRad = (units: number): number => (units / 65536) * Math.PI * 2;

const FREE_LENGTH = Math.hypot(CAMERA.distance, CAMERA.shoulder);
const AIM_LENGTH = Math.hypot(CAMERA.aimDistance, CAMERA.shoulder);

const pivotOf = (feet: Vec3): Vec3 => ({ x: feet.x, y: feet.y + CAMERA.pivotHeight, z: feet.z });
const distance = (a: Vec3, b: Vec3): number => Math.hypot(a.x - b.x, a.y - b.y, a.z - b.z);

describe('Blickrichtung', () => {
  it('folgt der Konvention der Bewegung: Yaw 0 blickt nach +Z, Yaw 90° nach +X', () => {
    expect(viewDirection(0, 0)).toEqual({ x: 0, y: 0, z: 1 });
    const east = viewDirection(16384, 0);
    expect(east.x).toBe(1);
    expect(Math.abs(east.z)).toBe(0);
    const south = viewDirection(32768, 0);
    expect(south.z).toBe(-1);
    expect(viewDirection(49152, 0).x).toBe(-1);
  });

  it('blickt mit positivem Pitch nach oben, mit negativem nach unten', () => {
    // 30° sind 5461 Einheiten (abgerundet), deshalb der Vergleich mit dem gerundeten Winkel.
    const angle = toRad(pitchDeg(30));
    const up = viewDirection(0, pitchDeg(30));
    expect(up.y).toBeCloseTo(Math.sin(angle), 6);
    expect(up.y).toBeCloseTo(0.5, 3);
    expect(up.z).toBeCloseTo(Math.cos(angle), 6);
    const down = viewDirection(0, pitchDeg(-30));
    expect(down.y).toBeCloseTo(-Math.sin(angle), 6);
    expect(down.z).toBeCloseTo(Math.cos(angle), 6);
    expect(down.x).toBe(0);
    expect(viewDirection(yawDeg(90), PITCH_LIMIT).y).toBeGreaterThan(0.999);
    expect(viewDirection(yawDeg(90), -PITCH_LIMIT).y).toBeLessThan(-0.999);
  });

  it('ist für alle Winkel ein Einheitsvektor und stimmt mit Sinus und Kosinus überein', () => {
    const next = rng(0x1ee7);
    for (let i = 0; i < 5000; i++) {
      const yaw = Math.floor(next() * 65536);
      const pitch = Math.floor((next() * 2 - 1) * PITCH_LIMIT);
      const dir = viewDirection(yaw, pitch);
      expect(Math.abs(Math.hypot(dir.x, dir.y, dir.z) - 1)).toBeLessThan(1e-9);
      const yawRad = (yaw / 65536) * Math.PI * 2;
      const pitchRad = (pitch / 65536) * Math.PI * 2;
      expect(dir.x).toBeCloseTo(Math.sin(yawRad) * Math.cos(pitchRad), 6);
      expect(dir.y).toBeCloseTo(Math.sin(pitchRad), 6);
      expect(dir.z).toBeCloseTo(Math.cos(yawRad) * Math.cos(pitchRad), 6);
    }
  });

  it('behandelt Yaw-Werte außerhalb von 0..65535 wie umgelaufene Winkel', () => {
    expect(viewDirection(65536 + 1234, 500)).toEqual(viewDirection(1234, 500));
    expect(viewDirection(-1, 0)).toEqual(viewDirection(65535, 0));
  });
});

describe('Kamera', () => {
  let world: SimWorld;
  let second: SimWorld;

  beforeAll(async () => {
    world = await SimWorld.create(GRAYBOX_LEVEL);
    second = await SimWorld.create(GRAYBOX_LEVEL);
  });

  afterAll(() => {
    world.dispose();
    second.dispose();
  });

  // Freie Fläche im Südosten, weit weg von allen Hindernissen
  const OPEN: Vec3 = { x: 40, y: 0.02, z: -45 };

  it('hat die festen Werte aus dem Regelwerk', () => {
    expect(CAMERA).toEqual({
      pivotHeight: 1.6,
      distance: 2.2,
      aimDistance: 1.2,
      shoulder: 0.5,
      radius: 0.2,
    });
  });

  it('sitzt im Freien 2,2 m hinter dem Drehpunkt und 0,5 m rechts davon', () => {
    const north = cameraPosition(world, OPEN, 0, 0, false);
    expect(north.x).toBeCloseTo(OPEN.x + 0.5, 9);
    expect(north.y).toBeCloseTo(OPEN.y + 1.6, 9);
    expect(north.z).toBeCloseTo(OPEN.z - 2.2, 9);
    // Blick nach Osten (+X): hinten ist -X, rechts ist -Z.
    const east = cameraPosition(world, OPEN, yawDeg(90), 0, false);
    expect(east.x).toBeCloseTo(OPEN.x - 2.2, 9);
    expect(east.z).toBeCloseTo(OPEN.z - 0.5, 9);
    // Blick nach Süden (-Z): hinten ist +Z, rechts ist -X.
    const south = cameraPosition(world, OPEN, yawDeg(180), 0, false);
    expect(south.x).toBeCloseTo(OPEN.x - 0.5, 9);
    expect(south.z).toBeCloseTo(OPEN.z + 2.2, 9);
  });

  it('rückt beim Zielen auf 1,2 m heran, der Versatz zur Seite bleibt', () => {
    const aiming = cameraPosition(world, OPEN, 0, 0, true);
    expect(aiming.x).toBeCloseTo(OPEN.x + 0.5, 9);
    expect(aiming.y).toBeCloseTo(OPEN.y + 1.6, 9);
    expect(aiming.z).toBeCloseTo(OPEN.z - 1.2, 9);
    expect(distance(aiming, pivotOf(OPEN))).toBeCloseTo(AIM_LENGTH, 9);
    expect(distance(cameraPosition(world, OPEN, 0, 0, false), pivotOf(OPEN))).toBeCloseTo(
      FREE_LENGTH,
      9,
    );
  });

  it('wandert beim Blick nach unten nach oben hinten und umgekehrt', () => {
    const down = toRad(pitchDeg(-30));
    const lookingDown = cameraPosition(world, OPEN, 0, pitchDeg(-30), false);
    expect(lookingDown.y).toBeCloseTo(OPEN.y + 1.6 - 2.2 * Math.sin(down), 6);
    expect(lookingDown.y).toBeCloseTo(OPEN.y + 1.6 + 1.1, 3);
    expect(lookingDown.z).toBeCloseTo(OPEN.z - 2.2 * Math.cos(down), 6);
    expect(lookingDown.x).toBeCloseTo(OPEN.x + 0.5, 9);
    const lookingUp = cameraPosition(world, OPEN, 0, pitchDeg(20), false);
    expect(lookingUp.y).toBeCloseTo(OPEN.y + 1.6 - 2.2 * Math.sin(toRad(pitchDeg(20))), 6);
    expect(lookingUp.y).toBeLessThan(OPEN.y + 1.6 - 0.7);
  });

  it('entspricht im Freien genau Drehpunkt minus Blickrichtung plus Schulterversatz', () => {
    const next = rng(0xcafe);
    for (let i = 0; i < 500; i++) {
      const yaw = Math.floor(next() * 65536);
      // Nur so weit nach oben blicken, dass die Kamera nicht den Boden erreicht.
      const pitch = Math.floor((next() * 110 - 80) * (65536 / 360));
      const aiming = next() < 0.5;
      const back = aiming ? CAMERA.aimDistance : CAMERA.distance;
      const dir = viewDirection(yaw, pitch);
      const yawRad = (yaw / 65536) * Math.PI * 2;
      const camera = cameraPosition(world, OPEN, yaw, pitch, aiming);
      expect(camera.x).toBeCloseTo(OPEN.x - dir.x * back + Math.cos(yawRad) * 0.5, 6);
      expect(camera.y).toBeCloseTo(OPEN.y + 1.6 - dir.y * back, 6);
      expect(camera.z).toBeCloseTo(OPEN.z - dir.z * back - Math.sin(yawRad) * 0.5, 6);
    }
  });

  it('wird von einer Wand hinter der Figur nach vorn geschoben', () => {
    // Südwand: Innenfläche bei z = -59,5. Die Figur blickt nach Norden, die Wand ist im Rücken.
    const free = cameraPosition(world, { x: 30, y: 0.02, z: -50 }, 0, 0, false);
    expect(free.z).toBeCloseTo(-52.2, 6);
    for (const z of [-57.5, -58.5, -59, -59.1]) {
      const feet: Vec3 = { x: 30, y: 0.02, z };
      const camera = cameraPosition(world, feet, 0, 0, false);
      // Die Kugel der Kamera berührt die Wand, weiter geht es nicht.
      expect(camera.z).toBeGreaterThan(-59.5 + CAMERA.radius - CAST_TOLERANCE);
      expect(camera.z).toBeLessThan(-59.5 + CAMERA.radius + CAST_TOLERANCE);
      // näher am Drehpunkt als im Freien, aber weiterhin hinter der Figur
      expect(distance(camera, pivotOf(feet))).toBeLessThan(FREE_LENGTH - 0.1);
      expect(camera.z).toBeLessThan(z);
      expect(camera.y).toBeCloseTo(1.62, 6);
    }
    // Je näher die Wand, desto näher die Kamera.
    const near = cameraPosition(world, { x: 30, y: 0.02, z: -59 }, 0, 0, false);
    const far = cameraPosition(world, { x: 30, y: 0.02, z: -58 }, 0, 0, false);
    expect(distance(near, pivotOf({ x: 30, y: 0.02, z: -59 }))).toBeLessThan(
      distance(far, pivotOf({ x: 30, y: 0.02, z: -58 })),
    );
  });

  it('wird von einer Wand rechts der Figur gestoppt, bevor sie hineinragt', () => {
    // Ostwand: Innenfläche bei x = 59,5. Blick nach Norden, die Wand ist rechts.
    const feet: Vec3 = { x: 59.1, y: 0.02, z: 10 };
    const camera = cameraPosition(world, feet, 0, 0, false);
    expect(camera.x).toBeLessThan(59.5 - CAMERA.radius + CAST_TOLERANCE);
    expect(camera.z).toBeLessThan(10);
    expect(distance(camera, pivotOf(feet))).toBeLessThan(FREE_LENGTH - 0.1);
  });

  it('bleibt unter einer niedrigen Decke und über dem Boden', () => {
    // Durchgang unter der Plattform: lichte Höhe 1,85 m. Blick nach unten hebt die Kamera an.
    const tunnel: Vec3 = { x: 0, y: 0.02, z: 30 };
    const underCeiling = cameraPosition(world, tunnel, 0, pitchDeg(-40), false);
    expect(underCeiling.y).toBeLessThan(1.85 - CAMERA.radius + CAST_TOLERANCE);
    expect(underCeiling.y).toBeGreaterThan(1.6);
    // Blick steil nach oben senkt die Kamera ab: Sie bleibt mit ihrer Kugel über dem Boden.
    const lookingUp = cameraPosition(world, OPEN, 0, PITCH_LIMIT, false);
    expect(lookingUp.y).toBeGreaterThan(CAMERA.radius - CAST_TOLERANCE);
    expect(lookingUp.y).toBeLessThan(CAMERA.radius + CAST_TOLERANCE);
  });

  it('sieht nicht über eine Wand, hinter der die Figur steht', () => {
    // Die lange Wand im Osten ist 3 m hoch (z = 7,75 bis 8,25). Die Figur steht nördlich davon
    // mit dem Rücken zur Wand. Die Kamera bleibt auf der Seite der Figur.
    const feet: Vec3 = { x: 16, y: 0.02, z: 8.7 };
    for (const pitch of [0, pitchDeg(-20), pitchDeg(20)]) {
      for (const aiming of [false, true]) {
        const camera = cameraPosition(world, feet, 0, pitch, aiming);
        expect(camera.z).toBeGreaterThan(8.25 + CAMERA.radius - CAST_TOLERANCE);
      }
    }
  });

  it('bleibt am Drehpunkt, wenn schon der Drehpunkt in Geometrie liegt', () => {
    // Kann im Spiel nicht vorkommen (die Bewegung hält Abstand). Falls doch, darf die Kamera
    // nicht durch die Wand nach hinten wandern.
    const inPillar: Vec3 = { x: 22, y: 0.5, z: 0 };
    for (const yaw of [0, 16384, 32768, 49152, 7000]) {
      expect(cameraPosition(world, inPillar, yaw, 0, false)).toEqual(pivotOf(inPillar));
    }
    const underGround: Vec3 = { x: 30, y: -1.7, z: -30 };
    expect(cameraPosition(world, underGround, 0, pitchDeg(-45), false)).toEqual(
      pivotOf(underGround),
    );
    expect(world.invalidQueries).toBe(0);
  });

  it('ist deterministisch: zwei Welten und wiederholte Aufrufe liefern bitgleiche Positionen', () => {
    const next = rng(0xd00d);
    for (let i = 0; i < 4000; i++) {
      const feet: Vec3 = {
        x: Math.fround((next() - 0.5) * 116),
        y: Math.fround(next() * 3),
        z: Math.fround((next() - 0.5) * 116),
      };
      const yaw = Math.floor(next() * 65536);
      const pitch = Math.floor((next() * 2 - 1) * PITCH_LIMIT);
      const aiming = next() < 0.5;
      const a = cameraPosition(world, feet, yaw, pitch, aiming);
      const b = cameraPosition(second, feet, yaw, pitch, aiming);
      const again = cameraPosition(world, feet, yaw, pitch, aiming);
      for (const other of [b, again]) {
        expect(Object.is(other.x, a.x) && Object.is(other.y, a.y) && Object.is(other.z, a.z)).toBe(
          true,
        );
      }
    }
  });

  it('landet nie in oder hinter Geometrie (Fuzzing mit laufenden Figuren)', () => {
    const next = rng(0xface);
    // Startpunkte an allen heiklen Stellen: Durchgang, enger Gang, Treppe, Plattform, Ecken.
    const starts: CharacterState[] = [
      ...GRAYBOX_LEVEL.spawns.map((_, index) => world.spawnState(index)),
      { x: 0, y: 0.05, z: 30, vx: 0, vy: 0, vz: 0, flags: 0 },
      { x: 0, y: 0.05, z: -20, vx: 0, vy: 0, vz: 0, flags: 0 },
      { x: -17, y: 2.05, z: 0, vx: 0, vy: 0, vz: 0, flags: 0 },
      { x: 0, y: 2.2, z: 30, vx: 0, vy: 0, vz: 0, flags: 0 },
      { x: 58.9, y: 0.05, z: 58.9, vx: 0, vy: 0, vz: 0, flags: 0 },
      { x: 58.9, y: 0.05, z: -58.9, vx: 0, vy: 0, vz: 0, flags: 0 },
      { x: 16, y: 0.05, z: 8.8, vx: 0, vy: 0, vz: 0, flags: 0 },
      { x: 20.4, y: 0.05, z: 0, vx: 0, vy: 0, vz: 0, flags: 0 },
      { x: 10, y: 0.05, z: 19, vx: 0, vy: 0, vz: 0, flags: 0 },
    ];
    for (const start of starts)
      expect(world.isInsideGeometry(start.x, start.y, start.z)).toBe(false);
    const states = starts.map((state) => ({ ...state }));
    const yaws = states.map(() => Math.floor(next() * 65536));
    let checked = 0;
    let pushed = 0;
    for (let tick = 0; tick < 1500; tick++) {
      for (let i = 0; i < states.length; i++) {
        if (tick % 40 === (i * 7) % 40) yaws[i] = Math.floor(next() * 65536);
        let state = world.step(states[i]!, {
          moveX: 0,
          moveZ: 127,
          yaw: yaws[i]!,
          buttons: Button.Sprint | (tick % 50 === i ? Button.Jump : 0),
        });
        if (state.y < GRAYBOX_LEVEL.killY) state = world.spawnState(i);
        states[i] = state;

        // Die Blickrichtung ist unabhängig von der Laufrichtung: jede Kombination prüfen.
        const yaw = Math.floor(next() * 65536);
        const pitch = Math.floor((next() * 2 - 1) * PITCH_LIMIT);
        const aiming = next() < 0.3;
        const pivot = pivotOf(state);
        const camera = cameraPosition(world, state, yaw, pitch, aiming);
        const travelled = distance(camera, pivot);
        const allowed = aiming ? AIM_LENGTH : FREE_LENGTH;
        const where = `Tick ${tick}, Figur ${i}: ${JSON.stringify({ state, yaw, pitch, aiming })}`;
        expect(Number.isFinite(camera.x + camera.y + camera.z), where).toBe(true);
        expect(travelled, where).toBeLessThanOrEqual(allowed + 1e-9);
        if (travelled < allowed - 1e-6) pushed++;
        // Die Strecke vom Drehpunkt zur Kamera ist frei.
        if (travelled > 1e-6) {
          const blocked = world.raycast(
            pivot.x,
            pivot.y,
            pivot.z,
            camera.x - pivot.x,
            camera.y - pivot.y,
            camera.z - pivot.z,
            travelled,
          );
          expect(blocked, where).toBeNull();
        }
        // Rund um die Kamera ist Platz: Eine fast gleich große Kugel steckt nirgends in Geometrie.
        expect(
          world.castSphere(
            camera.x,
            camera.y,
            camera.z,
            0,
            1,
            0,
            CAMERA.radius - CAST_TOLERANCE,
            1e-4,
          ),
          where,
        ).toBeNull();
        // Aus einem gültigen Stand heraus kommt die Kamera immer vom Drehpunkt weg.
        expect(travelled, where).toBeGreaterThan(0.01);
        checked++;
      }
    }
    expect(checked).toBe(1500 * starts.length);
    // Der Test hat wirklich Kollisionen gesehen, nicht nur freie Fläche.
    expect(pushed).toBeGreaterThan(checked * 0.1);
    expect(world.invalidQueries).toBe(0);
  });
});
