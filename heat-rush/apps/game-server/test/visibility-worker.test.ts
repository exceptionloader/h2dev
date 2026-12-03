/**
 * Sichtbarkeit im Worker (docs/design/M3.md 4.2): Er liefert dasselbe wie die Berechnung im
 * Haupt-Thread, der Haupt-Thread wartet nie auf ihn, und ein Ausfall heißt "sichtbar": Die
 * Zeilen bleiben mit ihrem alten Tick stehen (daran erkennt interest den Ausfall), der Worker
 * wird neu gestartet und der Neustart gezählt.
 *
 * Die Tests starten echte worker_threads. settle() wartet nur hier im Test auf den Worker, damit
 * sich Zeile für Zeile vergleichen lässt.
 */
import { FOGTEST_LEVEL, FOGTEST_MARKS } from '@heatrush/content';
import { DOOR_ID_BASE } from '@heatrush/protocol';
import { SimWorld } from '@heatrush/sim';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import {
  InlineVisibility,
  VIS_SLOTS,
  VisBit,
  VisFlag,
  WorkerVisibility,
  createVisFrame,
  createVisibility,
  resolveLimits,
  type LimitOverrides,
  type Pvs,
  type VisFrame,
} from '../src/index';
import { openPvs } from './helpers';

const SEEN = VisBit.Potential | VisBit.Los;
const sealed = FOGTEST_MARKS.sealedRoom;

interface Figure {
  slot: number;
  x: number;
  z: number;
  yaw?: number;
  flags?: number;
}

let sim: SimWorld;
const workers: WorkerVisibility[] = [];

beforeAll(async () => {
  sim = await SimWorld.create(FOGTEST_LEVEL);
});

afterAll(() => {
  sim.dispose();
});

afterEach(async () => {
  for (const backend of workers.splice(0)) {
    backend.dispose();
    await backend.closed();
  }
  for (const door of FOGTEST_LEVEL.doors ?? []) sim.setOccluder(door.id, door.closed);
});

/** Der Abbruch nach 8 ms hängt an der Uhr des Rechners: Für Vergleiche ist er abgeschaltet. */
const NO_ABORT = { passAbortMs: 1e9 };

function worker(
  fog: LimitOverrides['fog'] = NO_ABORT,
  extra: { pvs?: Pvs; testHooks?: boolean } = {},
): WorkerVisibility {
  const backend = new WorkerVisibility({
    level: FOGTEST_LEVEL,
    pvs: extra.pvs ?? openPvs(FOGTEST_LEVEL),
    limits: resolveLimits({ fog }),
    ...(extra.testHooks ? { testHooks: true } : {}),
  });
  workers.push(backend);
  return backend;
}

function frameOf(tick: number, figures: readonly Figure[]): VisFrame {
  const frame = createVisFrame();
  frame.tick = tick;
  for (const figure of figures) {
    const slot = figure.slot;
    frame.count = Math.max(frame.count, slot + 1);
    frame.flags[slot] = figure.flags ?? VisFlag.Target | VisFlag.Viewer;
    frame.x[slot] = figure.x;
    frame.y[slot] = 0.02;
    frame.z[slot] = figure.z;
    frame.yaw[slot] = figure.yaw ?? 0;
    frame.reach[slot] = 1.75;
    frame.viewRange[slot] = 250;
  }
  const ids = sim.occluderIds();
  frame.occluderRevision = sim.occluderRevision;
  for (let index = 0; index < ids.length; index++) {
    if (sim.isOccluderActive(ids[index]!)) frame.occluders[index >> 3]! |= 1 << (index & 7);
  }
  return frame;
}

/** Vor der Wand und dahinter, dazu einer auf freier Straße mit Blick auf Slot 3. */
const SCENE: Figure[] = [
  { slot: 0, x: sealed.outside[0], z: sealed.outside[2] },
  { slot: 1, x: sealed.inside[0], z: sealed.inside[2] },
  { slot: 2, x: 0, z: -100 },
  { slot: 3, x: 0, z: -60 },
];

/** Wartet, bis die Ereignisse des Workers (Fehler, Ende) im Haupt-Thread angekommen sind. */
function turn(ms = 20): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

describe('WorkerVisibility', () => {
  it('liefert Tick für Tick dasselbe wie InlineVisibility', async () => {
    const limits = resolveLimits({ fog: NO_ABORT });
    const inline = new InlineVisibility({ sim, pvs: openPvs(FOGTEST_LEVEL), limits });
    const backend = worker();
    await backend.ready();

    // Zwölf Figuren laufen um die Kreuzung, durch Türen und an Häusern entlang. Zwei Türen
    // schalten unterwegs, eine Figur verlässt die Welt und kommt wieder.
    const door = DOOR_ID_BASE + 2 * 6 + 2;
    let seed = 0x2468ace;
    const next = (): number => {
      seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
      return seed / 0x100000000;
    };
    const figures = Array.from({ length: 12 }, (_, slot) => ({
      slot,
      x: -40 + next() * 80,
      z: -60 + next() * 80,
      yaw: 0,
      dx: next() * 0.4 - 0.2,
      dz: next() * 0.4 - 0.2,
      flags: VisFlag.Target | VisFlag.Viewer,
    }));
    let compared = 0;
    for (let tick = 0; tick < 90; tick++) {
      for (const figure of figures) {
        figure.x += figure.dx;
        figure.z += figure.dz;
        figure.yaw = (figure.yaw + 700 * (figure.slot % 3)) & 0xffff;
      }
      if (tick === 20) sim.setOccluder(door, false);
      if (tick === 50) sim.setOccluder(door, true);
      figures[5]!.flags = tick >= 30 && tick < 40 ? 0 : VisFlag.Target | VisFlag.Viewer;
      if (tick === 60) figures[7]!.x += 30;
      const frame = frameOf(tick, figures);
      inline.submit(frame);
      backend.submit(frame);
      expect(await backend.settle()).toBe(true);
      for (let slot = 0; slot < figures.length; slot++) {
        const expected = inline.row(slot);
        const actual = backend.row(slot);
        expect(actual.tick).toBe(expected.tick);
        expect(Array.from(actual.state)).toEqual(Array.from(expected.state));
        compared++;
      }
    }
    expect(compared).toBe(90 * 12);
    // Irgendwer hat dabei irgendwen gesehen, sonst vergliche der Test nur Nullen.
    const a = inline.stats();
    const b = backend.stats();
    expect(a.rays).toBeGreaterThan(300);
    expect(b.rays).toBe(a.rays);
    expect(b.passes).toBe(a.passes);
    expect(b.budgetExceeded).toBe(a.budgetExceeded);
    // Alle Zähler kommen über den Ergebnis-Puffer an, auch die der Überschreitungen.
    expect({ ...backend.passCounters() }).toEqual({ ...inline.passCounters() });
    expect(b.workerRestarts).toBe(0);
    expect(b.durationP99Ms).toBeGreaterThan(0);
    // Die Türen der Welt des Haupt-Threads hat niemand außer dem Test angefasst.
    expect(sim.isOccluderActive(door)).toBe(true);
    inline.dispose();
  });

  it('lässt den Haupt-Thread nie warten: vor der ersten Zeile gilt Tick -1', async () => {
    const backend = createVisibility({
      mode: 'worker',
      sim,
      pvs: openPvs(FOGTEST_LEVEL),
      limits: resolveLimits({ fog: NO_ABORT }),
    });
    expect(backend).toBeInstanceOf(WorkerVisibility);
    workers.push(backend as WorkerVisibility);
    // Der Worker lädt noch. submit() und row() kehren trotzdem sofort zurück.
    const started = performance.now();
    for (let tick = 0; tick < 5; tick++) backend.submit(frameOf(tick, SCENE));
    expect(backend.row(0).tick).toBe(-1);
    expect(Array.from(backend.row(2).state).every((bits) => bits === 0)).toBe(true);
    expect(performance.now() - started).toBeLessThan(200);
    expect(backend.stats().passes).toBe(0);

    await (backend as WorkerVisibility).ready();
    backend.submit(frameOf(5, SCENE));
    expect(await (backend as WorkerVisibility).settle()).toBe(true);
    expect(backend.row(2).tick).toBe(5);
    expect(backend.row(2).state[3]).toBe(SEEN);
    expect(backend.row(0).state[1]).toBe(0);
    expect(backend.row(1).state[0]).toBe(0);
  });

  it('Fehler heißt sichtbar und wird gemeldet: Die Zeilen veralten, der Worker startet neu', async () => {
    const backend = worker(NO_ABORT, { testHooks: true });
    await backend.ready();
    let tick = 0;
    for (; tick < 40; tick++) {
      backend.submit(frameOf(tick, SCENE));
      expect(await backend.settle()).toBe(true);
    }
    // Slot 2 ist in den Ticks 2, 5, 8 und so weiter an der Reihe, zuletzt in Tick 38.
    expect(backend.row(2).tick).toBe(38);
    expect(backend.stats().workerRestarts).toBe(0);

    // Der Worker wirft. Der Haupt-Thread erfährt es als Ereignis zwischen zwei Ticks.
    backend.failForTest();
    await backend.closed();
    await turn();
    expect(String(backend.error)).toContain('Absichtlicher Absturz');

    // Der nächste Tick startet einen neuen Worker. Bis der liefert, stehen die alten Zeilen
    // da, und ihr Tick sagt, wie alt sie sind: Daran erkennt interest den Ausfall und überträgt
    // nach der Regel für Fehler (alle Figuren im Umkreis), statt etwas zu verbergen.
    backend.submit(frameOf(tick++, SCENE));
    expect(backend.stats().workerRestarts).toBe(1);
    expect(backend.row(2).tick).toBe(38);
    for (let wait = 0; wait < 35; wait++) backend.submit(frameOf(tick++, SCENE));
    expect(tick - backend.row(2).tick).toBeGreaterThan(resolveLimits().fog.workerDownTicks);
    expect(backend.row(2).state[3]).toBe(SEEN);

    // Der neue Worker rechnet wieder richtig. Hinter der Wand bleibt hinter der Wand.
    await backend.ready();
    backend.submit(frameOf(tick, SCENE));
    expect(await backend.settle()).toBe(true);
    expect(tick - backend.row(2).tick).toBeLessThanOrEqual(2);
    expect(backend.row(2).state[3]).toBe(SEEN);
    expect(backend.row(0).state[1]).toBe(0);
    expect(backend.stats().workerRestarts).toBe(0);
  });

  it('startet einen Worker neu, der 30 Ticks lang nichts liefert', async () => {
    const backend = worker(NO_ABORT, { testHooks: true });
    await backend.ready();
    let tick = 0;
    for (; tick < 3; tick++) {
      backend.submit(frameOf(tick, SCENE));
      expect(await backend.settle()).toBe(true);
    }
    // Der Worker lebt, rechnet aber nicht mehr (Endlosschleife, hängende Abfrage).
    backend.stallForTest();
    await turn(50);
    const down = resolveLimits().fog.workerDownTicks;
    for (let wait = 0; wait < down; wait++) {
      backend.submit(frameOf(tick++, SCENE));
      await turn(1);
    }
    expect(backend.stats().workerRestarts).toBe(0);
    expect(backend.row(2).tick).toBeLessThanOrEqual(3);
    // Mehr als workerDownTicks ohne Zeile: Neustart.
    for (let wait = 0; wait < 3; wait++) backend.submit(frameOf(tick++, SCENE));
    expect(backend.stats().workerRestarts).toBe(1);
    await backend.ready();
    backend.submit(frameOf(tick, SCENE));
    expect(await backend.settle()).toBe(true);
    expect(tick - backend.row(2).tick).toBeLessThanOrEqual(2);
    expect(backend.row(2).state[3]).toBe(SEEN);
    expect(backend.row(0).state[1]).toBe(0);
  });

  it('übersteht Frames mit beliebigem Inhalt: kein Absturz, kein Neustart', async () => {
    // Der Angriff: den Worker zum Absturz bringen, um die großzügige Übertragung bei einem
    // Ausfall zu bekommen. Im Puffer stehen nur Zahlen, und keine davon bringt ihn um.
    const backend = worker();
    await backend.ready();
    let seed = 0xbadc0de;
    const next = (): number => {
      seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
      return seed;
    };
    const wild = [NaN, Infinity, -Infinity, 1e30, -1e30, 0, 3.4e38];
    for (let tick = 0; tick < 120; tick++) {
      const frame = createVisFrame();
      frame.tick = next() % 4 === 0 ? next() | 0 : tick;
      frame.env = next();
      frame.count = (next() % 400) - 100;
      frame.occluderRevision = next();
      for (let slot = 0; slot < VIS_SLOTS; slot++) {
        const pick = (): number =>
          next() % 4 === 0 ? wild[next() % wild.length]! : (next() % 4000) / 10 - 200;
        frame.flags[slot] = next() & 0xff;
        frame.x[slot] = pick();
        frame.y[slot] = next() % 3 === 0 ? pick() : 0.02;
        frame.z[slot] = pick();
        frame.yaw[slot] = next();
        frame.pitch[slot] = next();
        frame.reach[slot] = pick();
        frame.viewRange[slot] = pick();
        frame.hideSpot[slot] = next();
      }
      for (let index = 0; index < frame.occluders.length; index++) frame.occluders[index] = next();
      backend.submit(frame);
      expect(await backend.settle()).toBe(true);
    }
    await turn();
    expect(backend.error).toBeNull();
    // Danach ein ordentlicher Frame: Der Worker rechnet richtig weiter.
    for (let tick = 1000; tick < 1004; tick++) {
      backend.submit(frameOf(tick, SCENE));
      expect(await backend.settle()).toBe(true);
    }
    expect(backend.row(2).state[3]).toBe(SEEN);
    expect(backend.row(0).state[1]).toBe(0);
    const stats = backend.stats();
    expect(stats.workerRestarts).toBe(0);
    expect(stats.invalidPairs).toBeGreaterThan(0);
  });

  it('rechnet auch mit einer PVS-Tabelle, die sich nicht übergeben lässt', async () => {
    const open = openPvs(FOGTEST_LEVEL);
    // Eine fremde Fassung: alles möglich, nur Slot-Paare in der Zelle der freien Straße nicht.
    const street = open.cellOf(0, 0.02, -100);
    const foreign: Pvs = {
      levelId: open.levelId,
      cellOf: (x, y, z) => open.cellOf(x, y, z),
      canSee: (a, b) => a !== street && b !== street,
      objectsFrom: () => [],
    };
    const backend = worker(NO_ABORT, { pvs: foreign });
    await backend.ready();
    const figures: Figure[] = [...SCENE, { slot: 4, x: 30, z: 0 }, { slot: 5, x: 40, z: 0 }];
    for (let tick = 0; tick < 3; tick++) {
      backend.submit(frameOf(tick, figures));
      expect(await backend.settle()).toBe(true);
    }
    // Slot 2 steht in der gesperrten Zelle: Das PVS schließt ihn aus, trotz freier Sicht.
    expect(backend.row(2).state[3]).toBe(0);
    expect(backend.row(3).state[2]).toBe(0);
    expect(backend.row(4).state[5]).toBe(SEEN);
  });

  it('zählt einen Durchlauf im Budget nicht als Überschreitung', async () => {
    const backend = worker({ ...NO_ABORT, raysPerPass: 2000, raysGuaranteed: 40 });
    await backend.ready();
    let rays = 0;
    for (let tick = 0; tick < 12; tick++) {
      backend.submit(frameOf(tick, SCENE));
      expect(await backend.settle()).toBe(true);
      const stats = backend.stats();
      rays += stats.rays;
      // Jeder einzelne Durchlauf blieb weit unter dem Budget und zählt nirgends.
      expect(stats.passes).toBe(1);
      expect(stats.rays).toBeLessThan(2000);
      expect(stats.budgetExceeded).toBe(0);
      expect(stats.fallbacks).toBe(0);
    }
    // Es wurde wirklich gerechnet, sonst bewiese die Null nichts.
    expect(rays).toBeGreaterThan(0);
    expect(backend.passCounters()).toMatchObject({
      passes: 12,
      deferredPairs: 0,
      overBudget: 0,
      aborted: 0,
    });
  });

  it('Gegenprobe: Ein gerissenes Budget zählt den Durchlauf einmal und jedes offene Paar', async () => {
    const tight = worker({ ...NO_ABORT, raysPerPass: 4, raysGuaranteed: 0 });
    // Die Abbruchzeit liegt hinter jedem Blick auf die Uhr: Jeder Durchlauf bricht ab.
    const aborting = worker({ passAbortMs: -1 });
    await Promise.all([tight.ready(), aborting.ready()]);
    for (let tick = 0; tick < 3; tick++) {
      tight.submit(frameOf(tick, SCENE));
      aborting.submit(frameOf(tick, SCENE));
      expect(await tight.settle()).toBe(true);
      expect(await aborting.settle()).toBe(true);
    }
    const counters = tight.passCounters();
    expect(counters.passes).toBe(3);
    expect(counters.overBudget).toBe(3);
    expect(counters.aborted).toBe(0);
    // Pro Durchlauf mehr als ein offenes Paar: Paare und Durchläufe sind verschiedene Zahlen.
    expect(counters.deferredPairs).toBeGreaterThan(counters.overBudget);
    expect(tight.stats().budgetExceeded).toBe(counters.deferredPairs);

    expect(aborting.passCounters()).toMatchObject({ passes: 3, overBudget: 3, aborted: 3 });
    expect(aborting.stats().budgetExceeded).toBeGreaterThan(3);
  });

  it('beendet seinen Thread mit dispose()', async () => {
    const backend = worker();
    await backend.ready();
    backend.submit(frameOf(0, SCENE));
    expect(await backend.settle()).toBe(true);
    backend.dispose();
    await backend.closed();
    // Danach passiert nichts mehr, auch kein Fehler.
    backend.submit(frameOf(1, SCENE));
    expect(await backend.settle(50)).toBe(false);
    expect(backend.row(2).tick).toBe(0);
  });
});
