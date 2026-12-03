import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { FOGTEST_LEVEL, FOGTEST_MARKS, GRAYBOX_LEVEL, type LevelDef } from '@heatrush/content';
import { Button, MOVE_AXIS_MAX, type CharacterState } from '@heatrush/protocol';
import { SimWorld, type SimInput } from '@heatrush/sim';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { loadPvs } from '../../../apps/game-server/src/visibility/pvs';
import { bakePvs, verifyPvs, type BakeResult } from '../src/index';
import { Rng } from '../src/random';
import { BakedPvs, decodePvs, serverLevelFor } from '../src/server';
import {
  SHAFT_CONTENT,
  STRIP_CONTENT,
  YARD_CONTAINER,
  YARD_CONTENT,
  YARD_DOOR,
  YARD_LEVEL,
  shaftLevel,
  stripLevel,
} from './levels';

const directory = mkdtempSync(join(tmpdir(), 'heatrush-bake-'));
afterAll(() => rmSync(directory, { recursive: true, force: true }));

/**
 * Lässt Figuren mit der echten Bewegungssimulation laufen, springen und fallen und prüft nach
 * jedem Tick, dass ihre Position eine gültige Zelle hat. Eine ehrliche Figur ohne Zelle gälte
 * als ungültig platziert: für alle sichtbar, handlungsunfähig und nach einer Sekunde versetzt.
 */
async function walkersStayValid(
  level: LevelDef,
  pvs: BakedPvs,
  starts: readonly (readonly [number, number, number])[],
  ticks: number,
): Promise<{ steps: number; cells: Set<number> }> {
  const sim = await SimWorld.create(level);
  const rng = new Rng(4711);
  const cells = new Set<number>();
  let steps = 0;
  try {
    for (const [x, y, z] of starts) {
      let state: CharacterState = { x, y, z, vx: 0, vy: 0, vz: 0, flags: 0 };
      let input: SimInput = { moveX: 0, moveZ: 0, yaw: 0, buttons: 0 };
      for (let tick = 0; tick < ticks; tick++) {
        if (tick % 15 === 0) {
          input = {
            moveX: rng.below(3) === 0 ? rng.below(2 * MOVE_AXIS_MAX + 1) - MOVE_AXIS_MAX : 0,
            moveZ: MOVE_AXIS_MAX,
            yaw: rng.below(65536),
            buttons: Button.Sprint | (rng.below(2) === 0 ? Button.Jump : 0),
          };
        } else {
          // Die Sprungtaste loslassen, damit der nächste Druck wieder zählt.
          input = { ...input, buttons: input.buttons & ~Button.Jump };
        }
        state = sim.step(state, input);
        if (state.y < level.killY) break;
        const cell = pvs.cellOf(state.x, state.y, state.z);
        if (cell < 0) {
          throw new Error(
            `Figur ohne Zelle bei ${state.x.toFixed(2)}, ${state.y.toFixed(2)}, ${state.z.toFixed(2)}`,
          );
        }
        cells.add(cell);
        steps++;
      }
    }
  } finally {
    sim.dispose();
  }
  return { steps, cells };
}

describe('Bake des Testlevels "Hof"', () => {
  let bake: BakeResult;
  let pvs: BakedPvs;
  const cell = (x: number, y: number, z: number): number => pvs.cellOf(x, y, z);

  beforeAll(async () => {
    bake = await bakePvs({ level: YARD_LEVEL, content: YARD_CONTENT });
    pvs = decodePvs(bake.file, YARD_LEVEL, YARD_CONTENT);
  });

  it('liefert eine Datei, die der Server lädt', () => {
    const file = join(directory, 'yard.pvs');
    writeFileSync(file, bake.file);
    const loaded = loadPvs({ level: YARD_LEVEL, content: YARD_CONTENT, file });
    expect(loaded).toBeInstanceOf(BakedPvs);
    expect(loaded.levelId).toBe(YARD_LEVEL.id);
    expect(bake.stats.cells).toBe(72);
    expect(bake.stats.fileBytes).toBe(bake.file.length);
    // Die Stichproben-Punkte des Bakes und die Physik sind sich einig, was frei ist.
    expect(bake.stats.rejectedPoints).toBe(0);
  });

  it('konservativ: 100.000 zufällige Punktpaare mit freier Sicht liegen in erlaubten Zellen', async () => {
    const check = await verifyPvs({ level: YARD_LEVEL, pvs, pairs: 100_000 });
    expect(check.tested).toBe(100_000);
    expect(check.examples).toEqual([]);
    expect(check.violations).toBe(0);
    // Auch mit seitlich verschobenen Punkten (Kamera, Vorhalt, Zielverbreiterung).
    expect(check.displacedTested).toBeGreaterThan(1000);
    expect(check.displacedViolations).toBe(0);
    // Wo eine Figur stehen oder springen kann, gibt es eine Zelle.
    expect(check.invalidPositions).toBe(0);
  });

  it('konservativ auch mit anderem Startwert der Prüfung', async () => {
    const check = await verifyPvs({ level: YARD_LEVEL, pvs, pairs: 30_000, seed: 99 });
    expect(check.violations + check.displacedViolations + check.invalidPositions).toBe(0);
  });

  it('ist symmetrisch, und jede gültige Zelle sieht ihre Nachbarn derselben Lage', () => {
    for (let a = 0; a < pvs.cellCount; a++) {
      for (let b = 0; b < pvs.cellCount; b++) {
        expect(pvs.canSee(a, b)).toBe(pvs.canSee(b, a));
      }
    }
    const here = cell(-8, 0.05, 8);
    for (const [dx, dz] of [
      [16, 0],
      [-16, 0],
      [0, 16],
      [0, -16],
      [16, 16],
    ] as const) {
      expect(pvs.canSee(here, cell(-8 + dx, 0.05, 8 + dz))).toBe(true);
    }
  });

  it('schließt aus, was eine Wand über die ganze Karte trennt', () => {
    // Die Tabelle ist nicht einfach "alles möglich": West und Ost sehen sich nicht.
    const west = [cell(-24, 0.05, -30), cell(-8, 0.05, 30), cell(-40, 0.05, 8)];
    const east = [cell(40, 0.05, 40), cell(40, 0.05, -40), cell(40, 0.05, 0)];
    for (const a of west) {
      expect(a).toBeGreaterThanOrEqual(0);
      for (const b of east) {
        expect(b).toBeGreaterThanOrEqual(0);
        expect(pvs.canSee(a, b)).toBe(false);
        expect(pvs.canSee(b, a)).toBe(false);
      }
    }
    // Auf derselben Seite der Wand ist die Sicht frei.
    expect(pvs.canSee(cell(40, 0.05, 40), cell(40, 0.05, -40))).toBe(true);
    expect(pvs.canSee(cell(-40, 0.05, 40), cell(-8, 0.05, 30))).toBe(true);
    // Direkt an der Wand erlaubt der Nachbar-Ring die andere Seite: Vorhalt und Kamera reichen
    // nie weiter als eine Zelle, die Strahlen entscheiden dort.
    expect(pvs.canSee(cell(8, 0.05, 0), cell(24, 0.05, 0))).toBe(true);
  });

  it('cellOf: außerhalb der Karte, in massiver Geometrie, unter der Karte, zu hoch', () => {
    expect(cell(-24, 0.05, -30)).toBeGreaterThanOrEqual(0);
    // Außerhalb.
    expect(cell(48.5, 0.05, 0)).toBe(-1);
    expect(cell(0, 0.05, -60)).toBe(-1);
    expect(cell(0, 31, 0)).toBe(-1);
    // Der Klotz füllt seine Spalte in beiden Lagen: Dort kann niemand sein.
    expect(cell(-40, 1, -40)).toBe(-1);
    expect(cell(-40, 12, -40)).toBe(-1);
    // Unter der Karte: Die Bodenplatte reicht bis -1 m, darunter ist freier Raum, aber kein Ort.
    expect(cell(0, -3, 0)).toBe(-1);
    expect(cell(-24, -8, -30)).toBe(-1);
    // Über allem, was eine Figur erreichen kann: höchste Fläche im Osten ist die Randmauer (4 m).
    expect(cell(30, 5.4, 30)).toBeGreaterThanOrEqual(0);
    expect(cell(30, 8, 30)).toBe(-1);
    expect(cell(-8, 20, -30)).toBe(-1);
  });

  it('trennt die Höhenlagen: auf der Plattform eine andere Zelle als darunter', () => {
    const below = cell(-24, 0.05, 24);
    const above = cell(-24, 3.52, 24);
    expect(below).toBeGreaterThanOrEqual(0);
    expect(above).toBeGreaterThanOrEqual(0);
    expect(above).not.toBe(below);
    expect(above - below).toBe(36);
    // Von der Plattform sieht man in den Hof, und der Hof sieht die Plattform.
    expect(pvs.canSee(above, cell(-8, 0.05, 8))).toBe(true);
  });

  it('nennt Objekte nur in Zellen, aus denen sie sichtbar sein können', () => {
    // Die Tür in der Innenwand: aus ihrer Zelle und von beiden Seiten der Wand.
    expect(pvs.objectsFrom(cell(-8, 0.05, -20))).toContain(YARD_DOOR);
    expect(pvs.objectsFrom(cell(-8, 0.05, 8))).toContain(YARD_DOOR);
    // Hinter der großen Wand nicht.
    expect(pvs.objectsFrom(cell(40, 0.05, 40))).not.toContain(YARD_DOOR);
    expect(pvs.objectsFrom(cell(40, 0.05, -40))).not.toContain(YARD_DOOR);
    // Der Container im Osten: dort ja, im Westen nicht.
    expect(pvs.objectsFrom(cell(40, 0.05, 24))).toContain(YARD_CONTAINER);
    expect(pvs.objectsFrom(cell(24, 0.05, -40))).toContain(YARD_CONTAINER);
    expect(pvs.objectsFrom(cell(-24, 0.05, -30))).not.toContain(YARD_CONTAINER);
    expect(pvs.objectsFrom(cell(-8, 0.05, 30))).not.toContain(YARD_CONTAINER);
    // Listen sind aufsteigend und ohne Doppelte.
    for (let index = 0; index < pvs.cellCount; index++) {
      const ids = pvs.objectsFrom(index);
      expect([...ids]).toEqual([...new Set(ids)].sort((a, b) => a - b));
    }
  });

  it('bäckt mit offenen Türen: Durch die Türöffnung sehen sich beide Seiten der Innenwand', () => {
    // Die Tür ist im Level geschlossen. Die Tabelle gilt für jeden Zustand der Tür.
    expect(pvs.canSee(cell(-8, 0.05, -40), cell(-8, 0.05, 40))).toBe(true);
  });

  it('laufende, springende und fallende Figuren haben in jedem Tick eine gültige Zelle', async () => {
    const result = await walkersStayValid(
      YARD_LEVEL,
      pvs,
      [
        [-24, 0.05, -30],
        [30, 0.05, 30],
        [-8, 0.05, 8],
        // Auf der Plattform: Von dort springen und fallen die Figuren in den Hof.
        [-24, 3.52, 24],
        [-18, 3.52, 30],
        [-30, 3.52, 18],
        // Am Fuß der Rampe: hinauf über die Grenze der Höhenlagen.
        [-24, 0.05, 5],
      ],
      1500,
    );
    expect(result.steps).toBeGreaterThan(9000);
    // Die Figuren waren in beiden Höhenlagen unterwegs.
    expect([...result.cells].some((index) => index >= 36)).toBe(true);
    expect([...result.cells].some((index) => index < 36)).toBe(true);
  });

  it('liefert bei jedem Lauf dieselbe Datei und dasselbe Manifest', async () => {
    const again = await bakePvs({ level: YARD_LEVEL, content: YARD_CONTENT });
    expect(Buffer.from(again.file).equals(Buffer.from(bake.file))).toBe(true);
    expect(Buffer.from(again.manifest).equals(Buffer.from(bake.manifest))).toBe(true);
  });

  it('liefert mit Workern dieselbe Datei wie ohne', async () => {
    const parallel = await bakePvs({ level: YARD_LEVEL, content: YARD_CONTENT, threads: 2 });
    expect(parallel.stats.threads).toBe(2);
    expect(Buffer.from(parallel.file).equals(Buffer.from(bake.file))).toBe(true);
    expect(Buffer.from(parallel.manifest).equals(Buffer.from(bake.manifest))).toBe(true);
    expect(parallel.stats.pairs).toBe(bake.stats.pairs);
  });

  it('ein anderer Startwert ändert die Stichproben, nicht die Aussage', async () => {
    const other = await bakePvs({ level: YARD_LEVEL, content: YARD_CONTENT, params: { seed: 7 } });
    const otherPvs = decodePvs(other.file, YARD_LEVEL, YARD_CONTENT);
    const check = await verifyPvs({ level: YARD_LEVEL, pvs: otherPvs, pairs: 20_000 });
    expect(check.violations + check.displacedViolations + check.invalidPositions).toBe(0);
    expect(otherPvs.canSee(otherPvs.cellOf(-24, 0.05, -30), otherPvs.cellOf(40, 0.05, 40))).toBe(
      false,
    );
  });

  it('lehnt unsinnige Einstellungen ab', async () => {
    await expect(
      bakePvs({ level: YARD_LEVEL, content: YARD_CONTENT, params: { randomRays: -1 } }),
    ).rejects.toThrow(/randomRays/);
    await expect(
      bakePvs({ level: YARD_LEVEL, content: YARD_CONTENT, params: { eyes: 0 } }),
    ).rejects.toThrow(/Blick/);
  });
});

describe('Teil-Bake mit Manifest (Testlevel "Streifen")', () => {
  const radius = 2;
  const before = stripLevel();
  // Die Änderung: ein neuer Klotz am westlichen Ende, in der ersten Kachel.
  const after = stripLevel([
    { id: 'neu', kind: 'block', center: [-300, 1.5, 0], halfExtents: [2, 1.5, 6] },
  ]);
  let first: BakeResult;

  beforeAll(async () => {
    first = await bakePvs({ level: before, content: STRIP_CONTENT, radius });
  });

  it('rechnet ohne Manifest alles', () => {
    expect(first.stats.changedTiles).toBe(-1);
    expect(first.stats.tiles).toBe(5);
    expect(first.stats.bakedCells).toBe(first.stats.validCells);
    expect(first.stats.reusedCells).toBe(0);
  });

  it('rechnet bei unverändertem Level nichts neu und liefert dieselbe Datei', async () => {
    const second = await bakePvs({
      level: before,
      content: STRIP_CONTENT,
      radius,
      manifest: first.manifest,
    });
    expect(second.stats.changedTiles).toBe(0);
    expect(second.stats.bakedCells).toBe(0);
    expect(second.stats.rays).toBe(0);
    expect(Buffer.from(second.file).equals(Buffer.from(first.file))).toBe(true);
    expect(Buffer.from(second.manifest).equals(Buffer.from(first.manifest))).toBe(true);
  });

  it('Teil-Bake gleich Voll-Bake: nur die Zellen um die geänderte Kachel werden neu gerechnet', async () => {
    const full = await bakePvs({ level: after, content: STRIP_CONTENT, radius });
    const partial = await bakePvs({
      level: after,
      content: STRIP_CONTENT,
      radius,
      manifest: first.manifest,
    });
    expect(partial.stats.changedTiles).toBe(1);
    expect(partial.stats.bakedCells).toBeGreaterThan(0);
    expect(partial.stats.bakedCells).toBeLessThan(full.stats.bakedCells / 2);
    expect(partial.stats.reusedCells).toBeGreaterThan(full.stats.validCells / 2);
    expect(Buffer.from(partial.file).equals(Buffer.from(full.file))).toBe(true);
    expect(Buffer.from(partial.manifest).equals(Buffer.from(full.manifest))).toBe(true);
    // Die Änderung hat die Tabelle wirklich verändert, sonst bewiese der Vergleich nichts.
    expect(Buffer.from(full.file).equals(Buffer.from(first.file))).toBe(false);
  });

  it('Teil-Bake gleich Voll-Bake auch zurück zum alten Level und mit Workern', async () => {
    const changed = await bakePvs({ level: after, content: STRIP_CONTENT, radius });
    const back = await bakePvs({
      level: before,
      content: STRIP_CONTENT,
      radius,
      manifest: changed.manifest,
      threads: 2,
    });
    expect(back.stats.changedTiles).toBe(1);
    expect(Buffer.from(back.file).equals(Buffer.from(first.file))).toBe(true);
  });

  it('ignoriert ein Manifest mit anderen Einstellungen oder beschädigtem Inhalt', async () => {
    const otherSettings = await bakePvs({
      level: before,
      content: STRIP_CONTENT,
      radius,
      params: { randomRays: 64 },
      manifest: first.manifest,
    });
    expect(otherSettings.stats.changedTiles).toBe(-1);
    expect(otherSettings.stats.bakedCells).toBe(otherSettings.stats.validCells);
    const cut = await bakePvs({
      level: before,
      content: STRIP_CONTENT,
      radius,
      manifest: first.manifest.subarray(0, first.manifest.length - 3),
    });
    expect(cut.stats.changedTiles).toBe(-1);
    expect(Buffer.from(cut.file).equals(Buffer.from(first.file))).toBe(true);
    const otherRadius = await bakePvs({
      level: before,
      content: STRIP_CONTENT,
      radius: 3,
      manifest: first.manifest,
    });
    expect(otherRadius.stats.changedTiles).toBe(-1);
  });

  it('die Tabelle des Streifens ist konservativ, auch mit kleinem Fenster', async () => {
    const pvs = decodePvs(first.file, before, STRIP_CONTENT);
    // Geprüft wird bis zur Reichweite des Fensters: zwei Zellen sind sicher 32 m.
    const check = await verifyPvs({ level: before, pvs, pairs: 30_000, maxDistance: 32 });
    expect(check.violations + check.displacedViolations + check.invalidPositions).toBe(0);
    // Weit auseinander und hinter mehreren Querwänden: ausgeschlossen.
    expect(pvs.canSee(pvs.cellOf(-300, 0.05, 0), pvs.cellOf(300, 0.05, 0))).toBe(false);
  });
});

describe('Bake des Graybox-Geländes', () => {
  it('eine Figur, die in den Abgrund läuft, hat bis zum Zurücksetzen eine gültige Zelle', async () => {
    const level = GRAYBOX_LEVEL;
    const content = serverLevelFor(level.id, level.killY);
    const bake = await bakePvs({ level, content });
    const pvs = decodePvs(bake.file, level, content);
    expect(bake.stats.rejectedPoints).toBe(0);
    const check = await verifyPvs({ level, pvs, pairs: 30_000 });
    expect(check.violations + check.displacedViolations + check.invalidPositions).toBe(0);

    // Durch die Lücke in der Westwand, mit Anlauf und Sprung, und dann fallen.
    const sim = await SimWorld.create(level);
    try {
      for (const z of [-6, 0, 6]) {
        let state: CharacterState = { x: -50, y: 0.05, z, vx: 0, vy: 0, vz: 0, flags: 0 };
        let lowest = state.y;
        for (let tick = 0; tick < 300 && state.y >= level.killY; tick++) {
          const jump = tick === 35 ? Button.Jump : 0;
          state = sim.step(state, {
            moveX: 0,
            moveZ: MOVE_AXIS_MAX,
            yaw: 49152,
            buttons: Button.Sprint | jump,
          });
          lowest = Math.min(lowest, state.y);
          if (state.y < level.killY) break;
          expect(pvs.cellOf(state.x, state.y, state.z)).toBeGreaterThanOrEqual(0);
        }
        // Die Figur ist wirklich gefallen, sonst prüfte der Test nichts.
        expect(lowest).toBeLessThan(level.killY);
      }
    } finally {
      sim.dispose();
    }
    // Unter der Bodenplatte mitten auf der Karte ist trotzdem kein gültiger Ort.
    expect(pvs.cellOf(20, -4, 20)).toBe(-1);
  });
});

/**
 * Lässt eine Figur aus (x, z) mit Anlauf in Richtung yaw laufen, bis sie unter killY ist. Prüft in
 * jedem Tick davor, dass sie eine gültige Zelle hat. Liefert ihren tiefsten Punkt.
 */
async function fallStaysValid(
  level: LevelDef,
  pvs: BakedPvs,
  start: readonly [number, number],
  yaw: number,
): Promise<number> {
  const sim = await SimWorld.create(level);
  try {
    let state: CharacterState = {
      x: start[0],
      y: 0.05,
      z: start[1],
      vx: 0,
      vy: 0,
      vz: 0,
      flags: 0,
    };
    let lowest = state.y;
    for (let tick = 0; tick < 300; tick++) {
      state = sim.step(state, { moveX: 0, moveZ: MOVE_AXIS_MAX, yaw, buttons: Button.Sprint });
      lowest = Math.min(lowest, state.y);
      if (state.y < level.killY) break;
      const cell = pvs.cellOf(state.x, state.y, state.z);
      if (cell < 0) {
        throw new Error(
          `Figur ohne Zelle bei ${state.x.toFixed(2)}, ${state.y.toFixed(2)}, ${state.z.toFixed(2)}`,
        );
      }
    }
    return lowest;
  } finally {
    sim.dispose();
  }
}

describe('Abgrund unter einem Dach (docs/OFFEN.md, Testlevel "Schacht")', () => {
  // Eine kleine Öffnung mitten in einer Spalte und eine, die eine ganze Spalte (16 × 16 m) frei
  // lässt: Dann gibt es in der Spalte selbst keinen Boden, nur das Dach darüber.
  for (const [name, hole] of [
    ['kleine Öffnung in einer Spalte', [2, 8, 2, 8]],
    ['Öffnung über eine ganze Spalte', [16, 32, 16, 32]],
  ] as const) {
    it(`eine Figur, die in die ${name} fällt, hat bis zum Zurücksetzen eine gültige Zelle`, async () => {
      const level = shaftLevel(hole);
      const bake = await bakePvs({ level, content: SHAFT_CONTENT });
      const pvs = decodePvs(bake.file, level, SHAFT_CONTENT);
      expect(bake.stats.rejectedPoints).toBe(0);
      const check = await verifyPvs({ level, pvs, pairs: 20_000 });
      expect(check.violations + check.displacedViolations + check.invalidPositions).toBe(0);

      // Von Westen, Süden und schräg in die Öffnung unter dem Dach laufen und fallen.
      const [x0, x1, z0, z1] = hole;
      const cx = (x0 + x1) / 2;
      const cz = (z0 + z1) / 2;
      for (const [start, yaw] of [
        [[x0 - 4, cz], 16384],
        [[cx, z0 - 4], 0],
        [[x0 - 3, z0 - 3], 8192],
      ] as const) {
        // Die Figur ist wirklich gefallen, sonst prüfte der Test nichts.
        expect(await fallStaysValid(level, pvs, start, yaw)).toBeLessThan(level.killY);
      }
      // Unter der Bodenplatte weit weg von der Öffnung ist trotzdem kein gültiger Ort.
      expect(pvs.cellOf(-56, -4, -56)).toBe(-1);
    });
  }
});

/**
 * Das ganze Blockviertel dauert mit drei Workern etwa 15 Sekunden und ohne etwa eine Minute.
 * Deshalb läuft diese Prüfung nur auf Wunsch: PVS_BAKE_FULL=1 pnpm vitest run tools/pvs-bake.
 * Dasselbe prüft "pnpm pvs:bake --level 2 --verify".
 */
describe.runIf(process.env.PVS_BAKE_FULL === '1')('Bake des Blockviertels', () => {
  it('ist konservativ und gibt jeder laufenden Figur eine Zelle', async () => {
    const level = FOGTEST_LEVEL;
    const content = serverLevelFor(level.id, level.killY);
    const bake = await bakePvs({ level, content, threads: 3 });
    const pvs = decodePvs(bake.file, level, content);
    expect(bake.stats.cells).toBe(1728);
    expect(bake.stats.rejectedPoints).toBe(0);
    expect(bake.file.length).toBeLessThan(1024 * 1024);
    const check = await verifyPvs({ level, pvs, pairs: 100_000 });
    expect(check.examples).toEqual([]);
    expect(check.violations + check.displacedViolations + check.invalidPositions).toBe(0);
    const starts = level.spawns.map((spawn) => spawn.position);
    const walk = await walkersStayValid(level, pvs, starts, 3000);
    expect(walk.steps).toBeGreaterThan(40_000);
    // Die freie Achse: Entlang der Straße bei x = 0 sehen sich Zellen bis 250 m.
    const axis = FOGTEST_MARKS.axis;
    expect(pvs.canSee(pvs.cellOf(0, 0.05, -120), pvs.cellOf(0, 0.05, 120))).toBe(true);
    expect(pvs.canSee(pvs.cellOf(...axis.from), pvs.cellOf(...axis.to))).toBe(false);
  }, 300_000);
});
