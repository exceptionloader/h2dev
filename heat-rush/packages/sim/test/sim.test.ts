import { GRAYBOX_LEVEL } from '@heatrush/content';
import { Button, StateFlag, TICK_DT, type CharacterState } from '@heatrush/protocol';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  BODY,
  CONTROLLER,
  MAX_INPUT_REPEATS,
  MOVE,
  SimWorld,
  cosQ16,
  sinQ16,
  substituteInput,
  type SimInput,
} from '../src/index';

const FORWARD: SimInput = { moveX: 0, moveZ: 127, yaw: 0, buttons: 0 };
const yawDeg = (deg: number): number => Math.round((deg / 360) * 65536) & 0xffff;

function rng(seedInit: number): () => number {
  let seed = seedInit;
  return () => {
    seed ^= seed << 13;
    seed ^= seed >>> 17;
    seed ^= seed << 5;
    return (seed >>> 0) / 0x100000000;
  };
}

function randomInput(next: () => number): SimInput {
  return {
    moveX: Math.floor(next() * 255) - 127,
    moveZ: Math.floor(next() * 255) - 127,
    yaw: Math.floor(next() * 65536),
    buttons: Math.floor(next() * 4),
  };
}

function run(
  world: SimWorld,
  state: CharacterState,
  input: SimInput,
  ticks: number,
): CharacterState {
  let current = state;
  for (let i = 0; i < ticks; i++) current = world.step(current, input);
  return current;
}

describe('deterministische Trigonometrie', () => {
  it('weicht weniger als 1e-6 vom echten Sinus und Kosinus ab', () => {
    let maxError = 0;
    for (let angle = 0; angle < 65536; angle += 7) {
      const radians = (angle / 65536) * Math.PI * 2;
      maxError = Math.max(maxError, Math.abs(sinQ16(angle) - Math.sin(radians)));
      maxError = Math.max(maxError, Math.abs(cosQ16(angle) - Math.cos(radians)));
    }
    expect(maxError).toBeLessThan(1e-6);
  });

  it('liefert exakte Werte an den Achsen', () => {
    expect(sinQ16(0)).toBe(0);
    expect(cosQ16(0)).toBe(1);
    expect(sinQ16(16384)).toBe(1);
    expect(Math.abs(sinQ16(32768))).toBe(0);
    expect(sinQ16(49152)).toBe(-1);
    expect(Math.abs(cosQ16(16384))).toBe(0);
  });
});

describe('Ersatz für fehlende Eingaben', () => {
  const last: SimInput = {
    moveX: 40,
    moveZ: 127,
    yaw: 12345,
    buttons: Button.Sprint | Button.Fire,
  };

  it('wiederholt die letzte Eingabe genau 3 Ticks lang (100 ms)', () => {
    expect(MAX_INPUT_REPEATS).toBe(3);
    for (const missed of [1, 2, 3]) expect(substituteInput(last, missed)).toEqual(last);
  });

  it('rechnet danach ohne Tasten und ohne Bewegung weiter, mit unveränderter Blickrichtung', () => {
    for (const missed of [4, 5, 30, 10_000]) {
      expect(substituteInput(last, missed)).toEqual({ moveX: 0, moveZ: 0, yaw: 12345, buttons: 0 });
    }
    // Die übergebene Eingabe bleibt unverändert.
    expect(last.buttons).toBe(Button.Sprint | Button.Fire);
  });
});

describe('Bewegungssimulation', () => {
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

  const settle = (w: SimWorld, spawn = 0): CharacterState =>
    run(w, w.spawnState(spawn), { moveX: 0, moveZ: 0, yaw: 0, buttons: 0 }, 10);

  it('landet nach dem Spawn auf dem Boden', () => {
    const state = settle(world);
    expect(state.flags & StateFlag.Grounded).toBe(StateFlag.Grounded);
    expect(state.y).toBeGreaterThan(-0.01);
    expect(state.y).toBeLessThan(0.1);
    expect(state.vy).toBe(0);
  });

  it('ist deterministisch: zwei Welten liefern bei gleichen Eingaben bitgleiche Zustände', () => {
    const next = rng(0xc0ffee);
    let a = world.spawnState(1);
    let b = second.spawnState(1);
    for (let i = 0; i < 3000; i++) {
      // Eingaben einige Ticks halten, damit die Figur wirklich Strecke macht und kollidiert.
      const input = randomInput(next);
      const hold = 1 + Math.floor(next() * 20);
      for (let j = 0; j < hold; j++) {
        a = world.step(a, input);
        b = second.step(b, input);
      }
      expect(b).toEqual(a);
    }
  });

  it('verändert den übergebenen Zustand nicht', () => {
    const state = settle(world);
    const copy = { ...state };
    world.step(state, { ...FORWARD, buttons: Button.Jump });
    expect(state).toEqual(copy);
  });

  it('erreicht Geh- und Sprinttempo, aber nie mehr', () => {
    const open: CharacterState = { x: 30, y: 0.02, z: -30, vx: 0, vy: 0, vz: 0, flags: 0 };
    const walking = run(world, open, { ...FORWARD, yaw: yawDeg(90) }, 30);
    expect(Math.hypot(walking.vx, walking.vz)).toBeCloseTo(MOVE.walkSpeed, 3);
    const sprinting = run(world, open, { ...FORWARD, yaw: yawDeg(90), buttons: Button.Sprint }, 30);
    expect(Math.hypot(sprinting.vx, sprinting.vz)).toBeCloseTo(MOVE.sprintSpeed, 3);
  });

  it('ist diagonal nicht schneller als geradeaus', () => {
    const diagonal = run(
      world,
      settle(world, 4),
      { moveX: 127, moveZ: 127, yaw: yawDeg(180), buttons: 0 },
      30,
    );
    expect(Math.hypot(diagonal.vx, diagonal.vz)).toBeLessThanOrEqual(MOVE.walkSpeed + 1e-3);
  });

  it('sprintet nur vorwärts', () => {
    const speedWith = (moveX: number, moveZ: number): number => {
      const open: CharacterState = { x: 30, y: 0.02, z: -30, vx: 0, vy: 0, vz: 0, flags: 0 };
      const state = run(world, open, { moveX, moveZ, yaw: 0, buttons: Button.Sprint }, 30);
      return Math.hypot(state.vx, state.vz);
    };
    expect(speedWith(0, -127)).toBeCloseTo(MOVE.walkSpeed, 3);
    expect(speedWith(127, 0)).toBeCloseTo(MOVE.walkSpeed, 3);
    // Seitwärts mit einem Hauch vorwärts: Die Richtung wird normiert, die Figur liefe also mit
    // vollem Sprinttempo fast quer zur Blickrichtung. Vorwärts muss überwiegen.
    expect(speedWith(127, 1)).toBeCloseTo(MOVE.walkSpeed, 3);
    expect(speedWith(-127, 1)).toBeCloseTo(MOVE.walkSpeed, 3);
    expect(speedWith(127, 126)).toBeCloseTo(MOVE.walkSpeed, 3);
    expect(speedWith(-127, 126)).toBeCloseTo(MOVE.walkSpeed, 3);
    // Halb gedrückter Stick knapp seitwärts: Tempo nach Auslenkung, aber vom Gehtempo aus.
    expect(speedWith(-50, 49)).toBeLessThan(MOVE.walkSpeed * 0.6);
    // Tastatur-Diagonalen (W+A, W+D) und alles dazwischen sprinten weiter.
    expect(speedWith(127, 127)).toBeCloseTo(MOVE.sprintSpeed, 3);
    expect(speedWith(-127, 127)).toBeCloseTo(MOVE.sprintSpeed, 3);
    expect(speedWith(40, 127)).toBeCloseTo(MOVE.sprintSpeed, 3);
    expect(speedWith(0, 127)).toBeCloseTo(MOVE.sprintSpeed, 3);
  });

  it('bleibt beim Sprinten immer höchstens 45° neben der Blickrichtung (Fuzzing)', () => {
    const next = rng(0x5b1d);
    for (let i = 0; i < 500; i++) {
      const moveX = Math.floor(next() * 255) - 127;
      const moveZ = Math.floor(next() * 255) - 127;
      const open: CharacterState = { x: 30, y: 0.02, z: -30, vx: 0, vy: 0, vz: 0, flags: 0 };
      const state = run(world, open, { moveX, moveZ, yaw: 0, buttons: Button.Sprint }, 20);
      const speed = Math.hypot(state.vx, state.vz);
      if (speed > MOVE.walkSpeed + 1e-3) {
        // Yaw 0 blickt nach +Z: Der Anteil vorwärts ist mindestens so groß wie der seitwärts.
        expect(state.vz, `${moveX}/${moveZ}`).toBeGreaterThan(0);
        expect(Math.abs(state.vx), `${moveX}/${moveZ}`).toBeLessThanOrEqual(state.vz + 1e-3);
      }
    }
  });

  it('überschreitet bei beliebigen Eingaben nie das Tempolimit pro Tick (Fuzzing)', () => {
    const next = rng(0xbadc0de);
    // Die Kollisionslogik darf zusätzlich um höchstens den Sicherheitsabstand wegschieben.
    const maxStep = MOVE.sprintSpeed * TICK_DT + CONTROLLER.skin + 1e-4;
    let state = world.spawnState(0);
    let worst = 0;
    for (let i = 0; i < 20000; i++) {
      const input = randomInput(next);
      const hold = 1 + Math.floor(next() * 30);
      for (let j = 0; j < hold && i < 20000; j++, i++) {
        const after = world.step(state, input);
        const horizontal = Math.hypot(after.x - state.x, after.z - state.z);
        worst = Math.max(worst, horizontal);
        expect(horizontal).toBeLessThanOrEqual(maxStep);
        expect(Math.abs(after.vy)).toBeLessThanOrEqual(MOVE.terminalSpeed + 1e-3);
        expect(Number.isFinite(after.x + after.y + after.z)).toBe(true);
        expect(world.isInsideGeometry(after.x, after.y, after.z)).toBe(false);
        state = after;
        // Aus dem Abgrund zurück an den Spawn, wie es der Server tut.
        if (state.y < GRAYBOX_LEVEL.killY) state = world.spawnState(0);
      }
    }
    expect(worst).toBeGreaterThan(0.2);
    // Die Schlussprüfung im Simulationsschritt musste nie eingreifen.
    expect(world.rejectedMoves).toBe(0);
  });

  it('läuft nicht durch Wände (Noclip ist unmöglich)', () => {
    // Säule bei x = 21..23. Start westlich davon, 10 Sekunden lang dagegen sprinten und springen.
    let state: CharacterState = { x: 19, y: 0.05, z: 0, vx: 0, vy: 0, vz: 0, flags: 0 };
    for (let i = 0; i < 300; i++) {
      state = world.step(state, {
        moveX: 0,
        moveZ: 127,
        yaw: yawDeg(90),
        buttons: Button.Sprint | (i % 2 === 0 ? Button.Jump : 0),
      });
      expect(state.x).toBeLessThanOrEqual(21 - BODY.halfWidth + 1e-3);
    }
    expect(state.x).toBeGreaterThan(20.5);
  });

  it('bleibt bei beliebigen Eingaben innerhalb der Außenwände (Fuzzing)', () => {
    const next = rng(0x5eed);
    // Start an der Ostwand, wo es keine Lücke gibt.
    let state: CharacterState = { x: 55, y: 0.05, z: 50, vx: 0, vy: 0, vz: 0, flags: 0 };
    for (let i = 0; i < 6000; i++) {
      const input = randomInput(next);
      // Tendenz nach Nordosten in die Ecke
      input.yaw = yawDeg(45 + (next() - 0.5) * 120);
      input.moveZ = 127;
      state = world.step(state, input);
      expect(state.x).toBeLessThan(59.5);
      expect(state.z).toBeLessThan(59.5);
      // Regressionstest: In der Ecke aus zwei Wänden und Boden darf niemand durch den Boden sinken.
      expect(state.y).toBeGreaterThan(-1e-3);
      expect(world.isInsideGeometry(state.x, state.y, state.z)).toBe(false);
    }
    expect(state.x).toBeGreaterThan(58.9);
    expect(state.z).toBeGreaterThan(58.9);
  });

  it('steigt die Treppe auch bei langsamer Bewegung hoch (halb gedrückter Stick)', () => {
    const slow: SimInput = { moveX: 0, moveZ: 40, yaw: yawDeg(270), buttons: 0 };
    const state = run(world, { x: -9, y: 0.05, z: 0, vx: 0, vy: 0, vz: 0, flags: 0 }, slow, 200);
    expect(state.x).toBeLessThan(-14);
    expect(state.y).toBeGreaterThan(1.95);
  });

  it('stößt sich im niedrigen Durchgang den Kopf, statt durch die Decke zu springen', () => {
    // Durchgang unter der Plattform: lichte Höhe 1,85 m bei z = 25,8..34,2
    let state: CharacterState = { x: 0, y: 0.05, z: 30, vx: 0, vy: 0, vz: 0, flags: 0 };
    state = run(world, state, { moveX: 0, moveZ: 0, yaw: 0, buttons: 0 }, 5);
    let maxY = state.y;
    for (let i = 0; i < 40; i++) {
      state = world.step(state, {
        moveX: 0,
        moveZ: 0,
        yaw: 0,
        buttons: i % 4 === 0 ? Button.Jump : 0,
      });
      maxY = Math.max(maxY, state.y);
    }
    expect(maxY).toBeLessThan(0.06);
  });

  it('springt etwa einen Meter hoch und nur bei neuem Tastendruck', () => {
    let state = settle(world, 6);
    const groundY = state.y;
    let maxY = groundY;
    let jumps = 0;
    for (let i = 0; i < 120; i++) {
      const before = state;
      state = world.step(state, { moveX: 0, moveZ: 0, yaw: 0, buttons: Button.Jump });
      if (before.vy <= 0 && state.vy > 1) jumps++;
      maxY = Math.max(maxY, state.y);
    }
    const expected = (MOVE.jumpSpeed * MOVE.jumpSpeed) / (2 * MOVE.gravity);
    expect(maxY - groundY).toBeGreaterThan(expected * 0.85);
    expect(maxY - groundY).toBeLessThan(expected * 1.15);
    // Taste durchgehend gehalten: genau ein Sprung, kein automatisches Dauerhüpfen.
    expect(jumps).toBe(1);
  });

  it('steigt niedrige Stufen automatisch hoch, hohe Kisten nur mit Sprung', () => {
    // Niedrige Stufe (0,30 m) bei x = 8..12
    const stepped = run(
      world,
      { x: 6, y: 0.05, z: 0, vx: 0, vy: 0, vz: 0, flags: 0 },
      { ...FORWARD, yaw: yawDeg(90) },
      30,
    );
    expect(stepped.x).toBeGreaterThan(8.5);
    expect(stepped.y).toBeGreaterThan(0.25);

    // Kiste (0,90 m) bei x = 15..17, Start auf dem Boden direkt davor
    const start: CharacterState = { x: 13.5, y: 0.05, z: 0, vx: 0, vy: 0, vz: 0, flags: 0 };
    const blocked = run(world, start, { ...FORWARD, yaw: yawDeg(90) }, 45);
    expect(blocked.x).toBeLessThanOrEqual(15 - BODY.halfWidth + 1e-3);

    let jumping = run(world, start, { moveX: 0, moveZ: 0, yaw: 0, buttons: 0 }, 5);
    jumping = { ...jumping, x: 14.2 };
    jumping = world.step(jumping, { ...FORWARD, yaw: yawDeg(90), buttons: Button.Jump });
    jumping = run(world, jumping, { ...FORWARD, yaw: yawDeg(90) }, 25);
    expect(jumping.x).toBeGreaterThan(15);
    expect(jumping.y).toBeGreaterThan(0.85);
  });

  it('läuft die Treppe hoch', () => {
    // Treppe steigt in -X-Richtung ab x = -10 bis x = -14 auf 2 m Höhe.
    const state = run(
      world,
      { x: -8, y: 0.05, z: 0, vx: 0, vy: 0, vz: 0, flags: 0 },
      { ...FORWARD, yaw: yawDeg(270) },
      75,
    );
    expect(state.x).toBeLessThan(-14);
    expect(state.y).toBeGreaterThan(1.95);
  });

  it('läuft die flache Rampe hoch, die steile nicht', () => {
    const walkable = run(
      world,
      { x: 0, y: 0.05, z: 17, vx: 0, vy: 0, vz: 0, flags: 0 },
      FORWARD,
      90,
    );
    expect(walkable.y).toBeGreaterThan(2);
    expect(walkable.z).toBeGreaterThan(26);

    const steep = run(
      world,
      { x: 10, y: 0.05, z: 18, vx: 0, vy: 0, vz: 0, flags: 0 },
      FORWARD,
      120,
    );
    expect(steep.y).toBeLessThan(1.2);
  });

  it('fällt mit begrenzter Geschwindigkeit in den Abgrund hinter der Westlücke', () => {
    let state: CharacterState = { x: -58, y: 0.05, z: 0, vx: 0, vy: 0, vz: 0, flags: 0 };
    state = run(world, state, { ...FORWARD, yaw: yawDeg(270), buttons: Button.Sprint }, 60);
    expect(state.x).toBeLessThan(-60.5);
    expect(state.y).toBeLessThan(0);
    state = run(world, state, { moveX: 0, moveZ: 0, yaw: 0, buttons: 0 }, 300);
    expect(state.vy).toBeGreaterThanOrEqual(-MOVE.terminalSpeed - 1e-3);
    expect(state.y).toBeLessThan(GRAYBOX_LEVEL.killY);
  });

  it('hält beim flachen Entlanglaufen an einer Wand den Sicherheitsabstand', () => {
    // Ostwand: Innenfläche bei x = 59,5. Sehr flach (0,5° bis 3°) gegen die Wand laufen.
    const limit = 59.5 - BODY.halfWidth - CONTROLLER.skin;
    for (const degrees of [0.5, 1, 3]) {
      let state: CharacterState = { x: 58.5, y: 0.02, z: -40, vx: 0, vy: 0, vz: 0, flags: 0 };
      for (let i = 0; i < 400; i++) {
        state = world.step(state, {
          moveX: 0,
          moveZ: 127,
          yaw: yawDeg(degrees),
          buttons: Button.Sprint,
        });
        expect(state.x).toBeLessThanOrEqual(limit + 1e-3);
      }
      // Die Figur ist an der Wand angekommen und läuft weiter an ihr entlang.
      expect(state.x).toBeGreaterThan(limit - 1e-3);
      expect(state.z).toBeGreaterThan(30);
    }
  });

  it('gerät auch mit vielen Figuren über lange Zeit nie in Geometrie (Langzeit-Fuzzing)', () => {
    const next = rng(0x1234567);
    const count = 40;
    const states: CharacterState[] = Array.from({ length: count }, (_, i) => world.spawnState(i));
    const yaws = states.map(() => Math.floor(next() * 65536));
    const rejectedBefore = world.rejectedMoves;
    const fallbackBefore = world.fallbackMoves;
    const ticks = 3000;
    for (let tick = 0; tick < ticks; tick++) {
      for (let i = 0; i < count; i++) {
        // Alle zwei Sekunden neue Richtung, dazwischen stur geradeaus sprinten und gelegentlich springen
        if (tick % 60 === 0) yaws[i] = Math.floor(next() * 65536);
        let state = world.step(states[i]!, {
          moveX: 0,
          moveZ: 127,
          yaw: yaws[i]!,
          buttons: Button.Sprint | (tick % 45 === i % 45 ? Button.Jump : 0),
        });
        if (world.isInsideGeometry(state.x, state.y, state.z)) {
          throw new Error(
            `Figur ${i} steckt in Tick ${tick} in Geometrie: ${JSON.stringify(state)}`,
          );
        }
        if (state.y < GRAYBOX_LEVEL.killY) state = world.spawnState(i);
        states[i] = state;
      }
    }
    expect(world.rejectedMoves - rejectedBefore).toBe(0);
    // Teilbewegungen kommen nur an echten Engstellen vor und bleiben selten.
    expect(world.fallbackMoves - fallbackBefore).toBeLessThan(ticks * count * 0.001);
  });

  describe('ruhende Figur', () => {
    const IDLE: SimInput = { moveX: 0, moveZ: 0, yaw: 0, buttons: 0 };

    /** Lässt eine Figur zur Ruhe kommen und prüft dann 300 Ticks lang jeden Zustand. */
    const expectAtRest = (label: string, start: CharacterState): void => {
      const rest = run(world, start, IDLE, 30);
      expect(rest.flags & StateFlag.Grounded, label).toBe(StateFlag.Grounded);
      let state = rest;
      for (let tick = 0; tick < 300; tick++) {
        state = world.step(state, IDLE);
        // Bitgleich, nicht nur "fast gleich": Sonst unterscheidet sich jeder Snapshot einer
        // stehenden Figur vom vorigen, und eine Delta-Kompression spart nichts.
        expect(state, `${label}, Tick ${tick}`).toEqual(rest);
      }
    };

    it('steht auf flachem Boden bitgleich still: y ändert sich über 300 Ticks nicht', () => {
      for (let spawn = 0; spawn < GRAYBOX_LEVEL.spawns.length; spawn++) {
        expectAtRest(`Spawn ${spawn}`, world.spawnState(spawn));
      }
      // Nach dem Laufen und nach einem Sprung
      const walked = run(world, settle(world, 2), { ...FORWARD, buttons: Button.Sprint }, 40);
      expectAtRest('nach dem Sprint', walked);
      let jumped = world.step(settle(world, 5), { ...IDLE, buttons: Button.Jump });
      jumped = run(world, jumped, IDLE, 40);
      expectAtRest('nach dem Sprung', jumped);
    });

    it('steht auch auf Stufe, Treppe, Plattform und Rampe bitgleich still', () => {
      const places: [string, CharacterState][] = [
        ['niedrige Stufe', { x: 10, y: 0.4, z: 0, vx: 0, vy: 0, vz: 0, flags: 0 }],
        ['Kiste', { x: 16, y: 1, z: 0, vx: 0, vy: 0, vz: 0, flags: 0 }],
        ['Treppenstufe', { x: -11.25, y: 0.85, z: 0.5, vx: 0, vy: 0, vz: 0, flags: 0 }],
        ['Treppenabsatz', { x: -17, y: 2.1, z: 0, vx: 0, vy: 0, vz: 0, flags: 0 }],
        ['Plattform', { x: 1, y: 2.3, z: 30, vx: 0, vy: 0, vz: 0, flags: 0 }],
        ['Rampe', { x: 0.5, y: 1.4, z: 22.8, vx: 0, vy: 0, vz: 0, flags: 0 }],
      ];
      for (const [label, start] of places) expectAtRest(label, start);
      // Gegenprobe: Die Figur steht wirklich auf der Rampe und nicht am Boden.
      const onRamp = run(world, places[5]![1], IDLE, 30);
      expect(onRamp.y).toBeGreaterThan(0.5);
      expect(onRamp.y).toBeLessThan(1.6);
    });

    it('folgt dem Boden weiter: Treppe und Rampe hinab bleibt die Figur am Boden', () => {
      // Treppe hinunter (steigt in -X-Richtung an, also nach +X laufen)
      let state = run(world, { x: -17, y: 2.1, z: 0, vx: 0, vy: 0, vz: 0, flags: 0 }, IDLE, 30);
      expect(state.y).toBeCloseTo(2 + CONTROLLER.skin, 3);
      let airborne = 0;
      for (let tick = 0; tick < 120; tick++) {
        state = world.step(state, { ...FORWARD, yaw: yawDeg(90) });
        if ((state.flags & StateFlag.Grounded) === 0) airborne++;
      }
      expect(state.x).toBeGreaterThan(-9);
      expect(state.y).toBeCloseTo(CONTROLLER.skin, 3);
      expect(airborne).toBe(0);

      // Rampe hinunter (steigt in +Z-Richtung an, also nach -Z laufen). Start am oberen Ende.
      state = run(world, { x: 0, y: 2.4, z: 25, vx: 0, vy: 0, vz: 0, flags: 0 }, IDLE, 30);
      const top = state.y;
      airborne = 0;
      let lastY = state.y;
      for (let tick = 0; tick < 90; tick++) {
        state = world.step(state, { ...FORWARD, yaw: yawDeg(180) });
        if ((state.flags & StateFlag.Grounded) === 0) airborne++;
        // Es geht nur bergab oder eben weiter, nie in Sprüngen nach oben.
        expect(state.y).toBeLessThanOrEqual(lastY + 1e-4);
        lastY = state.y;
      }
      expect(top).toBeGreaterThan(1.8);
      expect(state.z).toBeLessThan(19);
      expect(state.y).toBeCloseTo(CONTROLLER.skin, 3);
      expect(airborne).toBe(0);
    });

    it('hält den Abstand zum Boden auch nach langem Laufen ein (keine schleichende Abweichung)', () => {
      const next = rng(0xf100d);
      let state = settle(world, 0);
      let yaw = 0;
      for (let tick = 0; tick < 6000; tick++) {
        if (tick % 45 === 0) yaw = Math.floor(next() * 65536);
        // Auf der freien Fläche im Südosten bleiben: an deren Rand zur Mitte der Fläche drehen.
        if (state.x < 25 || state.x > 55 || state.z < -55 || state.z > -15) {
          yaw = yawDeg((Math.atan2(40 - state.x, -35 - state.z) * 180) / Math.PI);
        }
        state = world.step(state, { ...FORWARD, yaw, buttons: Button.Sprint });
        expect(state.flags & StateFlag.Grounded).toBe(StateFlag.Grounded);
        // Der Boden liegt bei y = 0. Die Figur schwebt genau den Sicherheitsabstand darüber.
        expect(Math.abs(state.y - CONTROLLER.skin)).toBeLessThan(2e-4);
      }
    });
  });

  it('hat in der Luft nur begrenzte Steuerung', () => {
    let state = settle(world, 3);
    state = world.step(state, { moveX: 0, moveZ: 0, yaw: 0, buttons: Button.Jump });
    const after = world.step(state, { ...FORWARD, buttons: Button.Sprint });
    expect(Math.hypot(after.vx, after.vz)).toBeLessThanOrEqual(MOVE.airAccel * TICK_DT + 1e-3);
  });
});
