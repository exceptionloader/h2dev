/**
 * Beweise ohne Strahl (apps/game-server/src/visibility/occluders.ts). Die Sichtbarkeitsberechnung
 * fragt für die meisten Strecken eines verdeckten Paars nicht die SimWorld, sondern beweist aus
 * den festen Quadern des Levels, dass eine Wand dazwischen steht. Das darf nur Rechenzeit
 * sparen: Ein falscher Beweis verbirgt eine Figur, die zu sehen wäre.
 *
 * Geprüft wird deshalb gegen die SimWorld als einzige Wahrheit: Was hier als blockiert gilt,
 * blockiert auch ihr Strahl, und die Berechnung liefert mit und ohne Beweise dieselben Zeilen.
 */
import {
  FOGTEST_LEVEL,
  FOGTEST_MARKS,
  GRAYBOX_LEVEL,
  type BoxDef,
  type LevelDef,
} from '@heatrush/content';
import { DOOR_ID_BASE } from '@heatrush/protocol';
import { SimWorld } from '@heatrush/sim';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import {
  BoxOccluders,
  InlineVisibility,
  VIS_SLOTS,
  VisBit,
  VisFlag,
  createVisFrame,
  resolveLimits,
  type VisFrame,
} from '../src/index';
import { openPvs } from './helpers';

const SEEN = VisBit.Potential | VisBit.Los;

let sim: SimWorld;

beforeAll(async () => {
  sim = await SimWorld.create(FOGTEST_LEVEL);
});

afterAll(() => {
  sim.dispose();
});

afterEach(() => {
  for (const door of FOGTEST_LEVEL.doors ?? []) sim.setOccluder(door.id, door.closed);
});

function generator(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return state / 0x100000000;
  };
}

/** Blockiert die SimWorld die Strecke von a nach b? */
function blockedInSim(
  world: SimWorld,
  ax: number,
  ay: number,
  az: number,
  bx: number,
  by: number,
  bz: number,
): boolean {
  const dx = bx - ax;
  const dy = by - ay;
  const dz = bz - az;
  const length = Math.hypot(dx, dy, dz);
  if (length < 1e-4) return false;
  return world.raycast(ax, ay, az, dx / length, dy / length, dz / length, length, 'sight') !== null;
}

describe('BoxOccluders gegen die SimWorld', () => {
  it('nennt nie eine Strecke blockiert, die in der SimWorld frei ist', () => {
    const boxes = new BoxOccluders(FOGTEST_LEVEL);
    expect(boxes.size).toBeGreaterThan(800);
    const random = generator(0x51a7);
    let claimed = 0;
    let blocked = 0;
    let wrong = 0;
    for (let round = 0; round < 2; round++) {
      // Zweiter Gang mit allen Türen offen: Türen stehen nicht im Verzeichnis, das Ergebnis
      // darf an ihnen nicht hängen.
      if (round === 1)
        for (const door of FOGTEST_LEVEL.doors ?? []) sim.setOccluder(door.id, false);
      for (let trial = 0; trial < 40_000; trial++) {
        const ax = random() * 160 - 80;
        const ay = random() < 0.7 ? 0.1 + random() * 2.6 : random() * 9;
        const az = random() * 160 - 80;
        // Kurze und lange Strecken, auch knapp an Kanten vorbei und entlang von Wänden.
        const reach = random() < 0.5 ? random() * 8 : random() * 90;
        const angle = random() * Math.PI * 2;
        const along = random() < 0.2 ? Math.round(angle / (Math.PI / 2)) * (Math.PI / 2) : angle;
        const bx = ax + Math.sin(along) * reach;
        const bz = az + Math.cos(along) * reach;
        const by = random() < 0.7 ? 0.1 + random() * 2.6 : random() * 9;
        const proof = boxes.blocks(ax, ay, az, bx, by, bz);
        const truth = blockedInSim(sim, ax, ay, az, bx, by, bz);
        if (proof) claimed++;
        if (truth) blocked++;
        if (proof && !truth) wrong++;
      }
    }
    expect(wrong).toBe(0);
    // Der Beweis gelingt für fast alles, was blockiert ist (der Rest: Rampen, Türen, Streifer).
    expect(blocked).toBeGreaterThan(30_000);
    expect(claimed / blocked).toBeGreaterThan(0.9);
  });

  it('beweist nichts ohne brauchbare Zahlen und nichts für Strecken, die eine Wand nur streifen', () => {
    const boxes = new BoxOccluders(FOGTEST_LEVEL);
    for (const broken of [NaN, Infinity, -Infinity, 1e30]) {
      expect(boxes.blocks(broken, 1, 0, 0, 1, 50)).toBe(false);
      expect(boxes.blocks(0, 1, 0, broken, 1, 50)).toBe(false);
      expect(boxes.blocks(0, broken, 0, 0, 1, 50)).toBe(false);
    }
    // Entlang der Westwand von Haus 3/2 (Außenseite bei x = 12), genau auf der Fläche.
    expect(boxes.blocks(12, 1, -50, 12, 1, -14)).toBe(false);
    // Einen Zentimeter dahinter steckt die Strecke in der Wand.
    expect(boxes.blocks(12.01, 1, -50, 12.01, 1, -14)).toBe(true);
    expect(boxes.blocks(11.99, 1, -50, 11.99, 1, -14)).toBe(false);
    // Durch die offene Türöffnung von Haus 2/2 (x = -32, Breite 1,4 m) führt keine feste Wand.
    expect(boxes.blocks(-32, 1.6, -56, -32, 1.6, -48)).toBe(false);
    expect(boxes.blocks(-32.5, 0.5, -56, -31.6, 2, -48)).toBe(false);
    // Daneben schon.
    expect(boxes.blocks(-34, 1.6, -56, -34, 1.6, -48)).toBe(true);
  });

  it('lässt gedrehte Quader aus: Über sie entscheidet die SimWorld', () => {
    const rotated = FOGTEST_LEVEL.boxes.filter((box) => box.rotation !== undefined).length;
    expect(rotated).toBeGreaterThan(0);
    expect(new BoxOccluders(FOGTEST_LEVEL).size).toBe(FOGTEST_LEVEL.boxes.length - rotated);
    // Ein Level ganz ohne Quader ergibt ein leeres Verzeichnis, das nichts beweist.
    const empty: LevelDef = { ...GRAYBOX_LEVEL, boxes: [] };
    const none = new BoxOccluders(empty);
    expect(none.size).toBe(0);
    expect(none.blocks(0, 1, 0, 10, 1, 10)).toBe(false);
    expect(none.sealer(0, 1, 0, 10, 1, 10)).toBe(-1);
  });

  it('nennt nie eine Strecke frei, die in der SimWorld blockiert ist', () => {
    // Die gefährliche Richtung: Ein falsches "frei" zeigte eine Figur durch die Wand.
    const boxes = new BoxOccluders(FOGTEST_LEVEL);
    const random = generator(0xf4ee);
    let claimed = 0;
    let open = 0;
    let wrong = 0;
    for (let round = 0; round < 3; round++) {
      // Türen wie im Level, alle zu, alle offen: free() darf an ihrem Zustand nicht hängen.
      for (const door of FOGTEST_LEVEL.doors ?? []) {
        sim.setOccluder(door.id, round === 0 ? door.closed : round === 1);
      }
      for (let trial = 0; trial < 50_000; trial++) {
        const ax = random() * 200 - 100;
        const ay = random() < 0.8 ? 0.1 + random() * 2.6 : random() * 9;
        const az = random() * 200 - 100;
        const reach = random() < 0.4 ? random() * 10 : random() * 120;
        const angle = random() * Math.PI * 2;
        // Oft genau entlang der Achsen: an Wänden entlang, auf Zellgrenzen des Rasters (alle
        // 8 m), durch Türöffnungen.
        const along = random() < 0.3 ? Math.round(angle / (Math.PI / 2)) * (Math.PI / 2) : angle;
        const snapped = random() < 0.2;
        const sx = snapped ? Math.round(ax / 8) * 8 + (random() < 0.5 ? 0 : 0.25) : ax;
        const sz = snapped ? Math.round(az / 8) * 8 + (random() < 0.5 ? 0 : 0.25) : az;
        const bx = sx + Math.sin(along) * reach;
        const bz = sz + Math.cos(along) * reach;
        const by = random() < 0.8 ? 0.1 + random() * 2.6 : random() * 9;
        const proof = boxes.free(sx, ay, sz, bx, by, bz);
        const truth = !blockedInSim(sim, sx, ay, sz, bx, by, bz);
        if (proof) claimed++;
        if (truth) open++;
        if (proof && !truth) wrong++;
      }
    }
    expect(wrong).toBe(0);
    // Der Beweis gelingt oft genug, um sich zu lohnen, und der Test hat beide Fälle gesehen.
    expect(open).toBeGreaterThan(20_000);
    expect(claimed / open).toBeGreaterThan(0.5);
    for (const broken of [NaN, Infinity, -Infinity, 1e30]) {
      expect(boxes.free(broken, 1, 0, 0, 1, 5)).toBe(false);
      expect(boxes.free(0, 1, 0, 0, broken, 5)).toBe(false);
    }
    // Durch eine Türöffnung gibt es nie einen Beweis: Die Tür zählt auch offen.
    expect(boxes.free(-32, 1.6, -56, -32, 1.6, -48)).toBe(false);
    // Auf der freien Straße schon.
    expect(boxes.free(0, 1.6, -100, 0, 1.6, -60)).toBe(true);
  });

  it('nennt einen Bereich nur frei, wenn eine geschobene Kugel dort nichts berührt', () => {
    const boxes = new BoxOccluders(FOGTEST_LEVEL);
    const random = generator(0xbeef);
    // Türen offen und zu: clear() zählt sie immer mit.
    for (const door of FOGTEST_LEVEL.doors ?? []) sim.setOccluder(door.id, random() < 0.5);
    const radius = 0.2;
    let free = 0;
    let wrong = 0;
    const trials = 40_000;
    for (let trial = 0; trial < trials; trial++) {
      const x = random() * 150 - 75;
      const z = random() * 150 - 75;
      const y = [1.32, 1.62, 4.82, 5.12, 8.6][Math.floor(random() * 5)]! + random() * 0.1;
      // Wie die Berechnung schiebt: in die vier Himmelsrichtungen, nach oben oder schräg.
      const pick = Math.floor(random() * 6);
      let dx = pick === 1 ? 1 : pick === 3 ? -1 : 0;
      let dy = pick === 4 ? 1 : 0;
      let dz = pick === 0 ? 1 : pick === 2 ? -1 : 0;
      if (pick === 5) {
        const angle = random() * Math.PI * 2;
        const tilt = random() * 1.4 - 0.7;
        dx = Math.sin(angle) * Math.cos(tilt);
        dy = Math.sin(tilt);
        dz = Math.cos(angle) * Math.cos(tilt);
      }
      const distance = 1 + random() * 4.7;
      const ex = x + dx * distance;
      const ey = y + dy * distance;
      const ez = z + dz * distance;
      const margin = radius + 0.05;
      const clear = boxes.clear(
        Math.min(x, ex) - margin,
        Math.min(y, ey) - margin,
        Math.min(z, ez) - margin,
        Math.max(x, ex) + margin,
        Math.max(y, ey) + margin,
        Math.max(z, ez) + margin,
      );
      if (!clear) continue;
      free++;
      if (sim.castSphere(x, y, z, dx, dy, dz, radius, distance, 'sight') !== null) wrong++;
    }
    expect(wrong).toBe(0);
    // Auf Straßen und in großen Räumen ist oft nichts in der Nähe: Dort spart das den Cast.
    expect(free).toBeGreaterThan(trials / 10);
    expect(boxes.clear(NaN, 0, 0, 1, 1, 1)).toBe(false);
    expect(boxes.clear(0, 0, 0, Infinity, 1, 1)).toBe(false);
    // Neben einer offenen Tür ist nie sicher frei: Sie kann im nächsten Tick zu sein.
    const door = (FOGTEST_LEVEL.doors ?? [])[14]!;
    sim.setOccluder(door.id, false);
    expect(
      boxes.clear(
        door.center[0] - 0.3,
        door.center[1] - 0.3,
        door.center[2] - 0.3,
        door.center[0] + 0.3,
        door.center[1] + 0.3,
        door.center[2] + 0.3,
      ),
    ).toBe(false);
  });

  it('nennt zwei Bereiche nur getrennt, wenn jede Strecke zwischen ihnen blockiert ist', () => {
    const boxes = new BoxOccluders(FOGTEST_LEVEL);
    const random = generator(0xc0ffee);
    let sealedPairs = 0;
    let checked = 0;
    let wrong = 0;
    for (let trial = 0; trial < 6000; trial++) {
      // Bereich A wie die Blickpunkte eines Betrachters: Raute um einen Punkt plus ein fünfter
      // Punkt (die Kamera). Bereich B wie ein Ziel: Raute mit bis zu 1,3 m.
      const cx = random() * 140 - 70;
      const cz = random() * 140 - 70;
      const cy = 1.62;
      const tx = cx + random() * 80 - 40;
      const tz = cz + random() * 80 - 40;
      const single = random() < 0.3;
      boxes.aCount = single ? 1 : 5;
      for (let side = 0; side < 4; side++) {
        const travel = single ? 0 : random() * 5.5;
        boxes.aX[side] = cx + (side === 1 ? travel : side === 3 ? -travel : 0);
        boxes.aZ[side] = cz + (side === 0 ? travel : side === 2 ? -travel : 0);
      }
      boxes.aX[4] = cx + random() * 6 - 3;
      boxes.aZ[4] = cz + random() * 6 - 3;
      if (single) {
        boxes.aX[0] = cx;
        boxes.aZ[0] = cz;
      }
      boxes.aMinY = single ? cy : cy - random() * 1.2;
      boxes.aMaxY = single ? cy : cy + 1;
      for (let side = 0; side < 4; side++) {
        const travel = random() * 1.3;
        boxes.bX[side] = tx + (side === 1 ? travel : side === 3 ? -travel : 0);
        boxes.bZ[side] = tz + (side === 0 ? travel : side === 2 ? -travel : 0);
      }
      boxes.bMinY = 0.12;
      boxes.bMaxY = 1.62;
      const found = boxes.sealer(cx, cy, cz, tx, 1.3, tz);
      if (found < 0) continue;
      expect(boxes.sealsRegions(found)).toBe(true);
      sealedPairs++;
      // Zufällige Punkte aus beiden Bereichen (Mischungen der Ecken): Jede Strecke muss in der
      // SimWorld blockiert sein.
      for (let sample = 0; sample < 12; sample++) {
        let ax = 0;
        let az = 0;
        let total = 0;
        for (let corner = 0; corner < boxes.aCount; corner++) {
          const weight = random();
          ax += boxes.aX[corner]! * weight;
          az += boxes.aZ[corner]! * weight;
          total += weight;
        }
        ax /= total;
        az /= total;
        let bx = 0;
        let bz = 0;
        total = 0;
        for (let corner = 0; corner < 4; corner++) {
          const weight = random();
          bx += boxes.bX[corner]! * weight;
          bz += boxes.bZ[corner]! * weight;
          total += weight;
        }
        bx /= total;
        bz /= total;
        const ay = boxes.aMinY + random() * (boxes.aMaxY - boxes.aMinY);
        const by = boxes.bMinY + random() * (boxes.bMaxY - boxes.bMinY);
        checked++;
        if (!blockedInSim(sim, ax, ay, az, bx, by, bz)) wrong++;
      }
    }
    expect(wrong).toBe(0);
    // Der Test hat wirklich Beweise gesehen, nicht nur Fehlschläge.
    expect(sealedPairs).toBeGreaterThan(1000);
    expect(checked).toBe(sealedPairs * 12);
  });
});

describe('Die Berechnung mit und ohne Beweise', () => {
  function frameOf(
    tick: number,
    states: readonly { x: number; y: number; z: number }[],
    yaws: readonly number[],
  ): VisFrame {
    const frame = createVisFrame();
    frame.tick = tick;
    frame.count = states.length;
    for (let slot = 0; slot < states.length; slot++) {
      frame.flags[slot] = VisFlag.Target | VisFlag.Viewer | (slot % 7 === 0 ? VisFlag.Aiming : 0);
      frame.x[slot] = states[slot]!.x;
      frame.y[slot] = states[slot]!.y;
      frame.z[slot] = states[slot]!.z;
      frame.yaw[slot] = yaws[slot]!;
      frame.pitch[slot] = ((slot * 2911) % 12000) - 6000;
      frame.reach[slot] = 1.75 + (slot % 5) * 0.25;
      frame.viewRange[slot] = slot % 4 === 0 ? 60 : 250;
    }
    const ids = sim.occluderIds();
    frame.occluderRevision = sim.occluderRevision;
    for (let index = 0; index < ids.length; index++) {
      if (sim.isOccluderActive(ids[index]!)) frame.occluders[index >> 3]! |= 1 << (index & 7);
    }
    return frame;
  }

  it('liefert dieselben Zeilen: 24 Figuren laufen 150 Ticks durch Häuser und Straßen', () => {
    // Ohne Obergrenze für Strahlen, damit beide Fassungen jedes Paar zu Ende prüfen.
    const limits = resolveLimits({ fog: { raysPerPass: 1e9, raysGuaranteed: 0 } });
    const proven = new InlineVisibility({ sim, pvs: openPvs(FOGTEST_LEVEL), limits });
    const exact = new InlineVisibility({ sim, pvs: openPvs(FOGTEST_LEVEL), limits, proofs: false });
    const random = generator(0xfeed);
    const count = 24;
    let states = Array.from({ length: count }, () => {
      for (;;) {
        const x = random() * 100 - 50;
        const z = random() * 100 - 50;
        if (!sim.isInsideGeometry(x, 0.05, z))
          return { x, y: 0.05, z, vx: 0, vy: 0, vz: 0, flags: 0 };
      }
    });
    const yaws = states.map(() => Math.floor(random() * 65536));
    const doors = [DOOR_ID_BASE + 14, DOOR_ID_BASE + 15, DOOR_ID_BASE + 36];
    let seen = 0;
    let hidden = 0;
    for (let tick = 0; tick < 150; tick++) {
      states = states.map((state, slot) => {
        if (random() < 0.05) yaws[slot] = Math.floor(random() * 65536);
        // Jede sechste Figur steht, die anderen gehen oder sprinten.
        if (slot % 6 === 5) return state;
        return sim.step(state, {
          moveX: 0,
          moveZ: 127,
          yaw: yaws[slot]!,
          buttons: slot % 2 === 0 ? 2 : 0,
        });
      });
      if (tick % 40 === 20)
        for (const door of doors) sim.setOccluder(door, !sim.isOccluderActive(door));
      const frame = frameOf(tick, states, yaws);
      proven.submit(frame);
      exact.submit(frame);
      for (let slot = 0; slot < count; slot++) {
        const a = proven.row(slot);
        const b = exact.row(slot);
        expect(a.tick).toBe(b.tick);
        for (let target = 0; target < VIS_SLOTS; target++) {
          if (a.state[target] !== b.state[target]) {
            throw new Error(
              `Tick ${tick}: Betrachter ${slot}, Ziel ${target}: mit Beweisen ${a.state[target]}, ohne ${b.state[target]}`,
            );
          }
          if (target < count && target !== slot) {
            if ((a.state[target]! & VisBit.Potential) !== 0) seen++;
            else hidden++;
          }
        }
      }
    }
    // Beides kam reichlich vor, und die Beweise haben den größten Teil der Strahlen erspart.
    expect(seen).toBeGreaterThan(2000);
    expect(hidden).toBeGreaterThan(20_000);
    const withProofs = proven.stats();
    const without = exact.stats();
    expect(withProofs.invalidPairs).toBe(0);
    expect(withProofs.rays).toBeLessThan(without.rays / 4);
    proven.dispose();
    exact.dispose();
  });

  it('verbirgt nichts hinter einer offenen Tür und zeigt nichts hinter der Wand', () => {
    const backend = new InlineVisibility({
      sim,
      pvs: openPvs(FOGTEST_LEVEL),
      limits: resolveLimits(),
    });
    const door = DOOR_ID_BASE + 2 * 6 + 2;
    const sealed = FOGTEST_MARKS.sealedRoom;
    const states = [
      { x: -32, y: 0.02, z: -56 },
      { x: -32, y: 0.02, z: -48 },
      { x: sealed.outside[0], y: 0.02, z: sealed.outside[2] },
      { x: sealed.inside[0], y: 0.02, z: sealed.inside[2] },
    ];
    const yaws = [0, 0, 0, 0];
    let tick = 0;
    for (; tick < 6; tick++) backend.submit(frameOf(tick, states, yaws));
    // Tür zu: Hier gibt es keinen Beweis (die Tür ist kein fester Quader und zählt für "frei"
    // immer als Hindernis), der Strahl der SimWorld blockiert.
    expect(backend.row(0).state[1]).toBe(0);
    expect(backend.row(2).state[3]).toBe(0);
    expect(backend.row(3).state[2]).toBe(0);
    sim.setOccluder(door, false);
    for (; tick < 12; tick++) backend.submit(frameOf(tick, states, yaws));
    expect(backend.row(0).state[1]).toBe(SEEN);
    expect(backend.row(1).state[0]).toBe(SEEN);
    expect(backend.row(2).state[3]).toBe(0);
    // Das verdeckte Paar kostet keinen Strahl mehr, auch wenn sich einer bewegt. Ohne Beweise
    // wären es in jedem der 20 Durchläufe 35.
    backend.stats();
    for (; tick < 42; tick++) {
      states[2] = { ...states[2]!, x: states[2]!.x + 0.06 };
      backend.submit(frameOf(tick, states.slice(2), yaws));
    }
    const stats = backend.stats();
    expect(backend.row(0).state[1]).toBe(0);
    // Übrig bleiben die Sphere-Casts für die Punkte des Laufenden: 6 für seine Blickpunkte und
    // 4 für seine Seitenpunkte, alle 3 Ticks.
    expect(stats.rays).toBeLessThanOrEqual(10 * (6 + 4) + 8);
    expect(stats.fallbacks).toBe(0);
    backend.dispose();
  });
});

/**
 * Seit M5: Port Solano liegt in Kacheln, level.boxes ist leer. Die Beweise ohne Strahl kannten
 * bis zur Integration B nur level.boxes und hielten dort jede Strecke für frei: Der Server sah
 * auf der ganzen Stadt durch jede Wand (gefunden mit Prüfung (b) von tools/fogcheck auf Port
 * Solano, rund 40 % der übertragenen Paare). Seitdem bekommen die Beweise die Quader der
 * Kacheln, ohne sie rechnet die Berechnung nur mit Strahlen.
 */
describe('Welt aus Kacheln: Die Beweise kennen die Wände der Kacheln', () => {
  // Kachel 8/8 reicht von 0 bis 128 in x und z (Raster ab -1024, 128 m pro Kachel).
  const TILE_BOXES: readonly BoxDef[] = [
    { id: 'boden', kind: 'ground', center: [64, -0.5, 64], halfExtents: [64, 0.5, 64] },
    { id: 'wand', kind: 'wall', center: [64, 3, 64], halfExtents: [20, 3, 0.2] },
    // Ohne Kollision: zählt weder in der SimWorld noch in den Beweisen.
    { id: 'schild', kind: 'deco', center: [90, 3, 64], halfExtents: [3, 3, 0.2] },
  ];
  const TILED_LEVEL: LevelDef = {
    ...GRAYBOX_LEVEL,
    boxes: [],
    doors: [],
    hideSpots: [],
    tiled: {
      tilesX: 16,
      tilesZ: 16,
      originX: -1024,
      originZ: -1024,
      manifestHash: '0'.repeat(64),
      tiles: [],
    },
  };
  const VIEWER = { x: 64, z: 50 };
  const BEHIND = { x: 64, z: 80 };
  // Die Linie vom Kopf geht an der Wand vorbei mitten durch das Schild (x 90 bei z 64).
  const BESIDE = { x: 120, z: 80 };

  let tiled: SimWorld;
  beforeAll(async () => {
    tiled = await SimWorld.createTiled(TILED_LEVEL);
    tiled.loadTile(8, 8, TILE_BOXES);
  });
  afterAll(() => {
    tiled.dispose();
  });

  function frameOf(target: { x: number; z: number }): VisFrame {
    const frame = createVisFrame();
    frame.tick = 1;
    frame.count = 2;
    for (const [slot, at] of [VIEWER, target].entries()) {
      frame.flags[slot] = VisFlag.Target | VisFlag.Viewer;
      frame.x[slot] = at.x;
      frame.y[slot] = 0.05;
      frame.z[slot] = at.z;
      frame.yaw[slot] = slot === 0 ? 0 : 32768;
      frame.reach[slot] = 2;
      frame.viewRange[slot] = 250;
    }
    return frame;
  }

  function backend(tileBoxes?: readonly BoxDef[]): InlineVisibility {
    return new InlineVisibility({
      sim: tiled,
      pvs: openPvs(GRAYBOX_LEVEL),
      limits: resolveLimits({ fog: { raysPerPass: 1e9, raysGuaranteed: 0 } }),
      ...(tileBoxes ? { tileBoxes } : {}),
    });
  }

  it('beweist ohne die Quader der Kacheln nichts: Das leere Verzeichnis hielte alles für frei', () => {
    const empty = new BoxOccluders(TILED_LEVEL);
    expect(empty.size).toBe(0);
    // Genau das war der Fehler: Die Strecke durch die Wand der Kachel gälte als frei.
    expect(empty.free(VIEWER.x, 1.6, VIEWER.z, BEHIND.x, 1.3, BEHIND.z)).toBe(true);
    const known = new BoxOccluders({
      ...TILED_LEVEL,
      boxes: TILE_BOXES.filter((b) => b.kind !== 'deco'),
    });
    expect(known.free(VIEWER.x, 1.6, VIEWER.z, BEHIND.x, 1.3, BEHIND.z)).toBe(false);
    expect(known.blocks(VIEWER.x, 1.6, VIEWER.z, BEHIND.x, 1.3, BEHIND.z, -1)).toBe(true);
    expect(blockedInSim(tiled, VIEWER.x, 1.6, VIEWER.z, BEHIND.x, 1.3, BEHIND.z)).toBe(true);
  });

  it('zeigt keine Figur hinter einer Wand aus einer Kachel, mit und ohne die Quader', () => {
    const plain = backend();
    const proven = backend(TILE_BOXES.filter((box) => box.kind !== 'deco'));
    for (const visibility of [plain, proven]) {
      visibility.submit(frameOf(BEHIND));
      expect(visibility.row(0).state[1]! & VisBit.Potential).toBe(0);
      expect(visibility.row(1).state[0]! & VisBit.Potential).toBe(0);
    }
    // Ohne die Quader geht jede Strecke als Strahl an die SimWorld, mit ihnen fast keine.
    const rays = plain.stats().rays;
    expect(rays).toBeGreaterThan(10);
    expect(proven.stats().rays).toBeLessThan(rays);
    plain.dispose();
    proven.dispose();
  });

  it('Gegenprobe: Neben der Wand (hinter dem Schild ohne Kollision) sehen sich beide', () => {
    for (const visibility of [backend(), backend(TILE_BOXES.filter((b) => b.kind !== 'deco'))]) {
      visibility.submit(frameOf(BESIDE));
      expect(visibility.row(0).state[1]).toBe(SEEN);
      expect(visibility.row(1).state[0]).toBe(SEEN);
      visibility.dispose();
    }
  });
});
