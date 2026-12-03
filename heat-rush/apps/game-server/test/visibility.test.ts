/**
 * Sichtbarkeits-Kern (docs/design/M3.md 4.2, Prompt 8.2): Blick- und Zielpunkte, Wände,
 * Vorhalt, nah und fern, Zwischenspeicher, Türen, Budget und Rückfallregel. Gerechnet wird im
 * Haupt-Thread (InlineVisibility) auf dem Blockviertel mit der PVS-Tabelle "alles möglich":
 * Hier entscheiden allein die Strahlen.
 *
 * Lage im Blockviertel, auf die sich die Tests stützen: Die Straße bei x = 0 ist frei (Breite
 * 24 m). Haus 2/2 steht bei x und z von -52 bis -12, Haus 3/2 bei x 12 bis 52 und z -52 bis -12.
 */
import { FOGTEST_LEVEL, FOGTEST_MARKS } from '@heatrush/content';
import { DOOR_ID_BASE, HIDE_SPOT_ID_BASE, PlayerStatus } from '@heatrush/protocol';
import { CAMERA, SimWorld } from '@heatrush/sim';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import {
  InlineVisibility,
  OpenPvs,
  VIEWPOINTS,
  VIS_SLOTS,
  VEHICLE_SLOT_BASE,
  Viewpoint,
  VisBit,
  VisFlag,
  createVisFrame,
  createVisibility,
  resolveLimits,
  type InterestSystem,
  type LifecycleSystem,
  type LimitOverrides,
  type Limits,
  type Pvs,
  type VisFrame,
} from '../src/index';
import { createHarness, openPvs, type Harness } from './helpers';

const SEEN = VisBit.Potential | VisBit.Los;
const STANDING = 0.02;

interface Figure {
  slot: number;
  x: number;
  z: number;
  y?: number;
  yaw?: number;
  pitch?: number;
  /** Standard: Ziel und Betrachter. */
  flags?: number;
  /** Vorhalt in Metern. Standard: 1,75 (250 ms). */
  reach?: number;
  /** Sichtweite als Ziel. Standard: 250. */
  viewRange?: number;
  hideSpot?: number;
}

let sim: SimWorld;
const backends: InlineVisibility[] = [];

beforeAll(async () => {
  sim = await SimWorld.create(FOGTEST_LEVEL);
});

afterAll(() => {
  sim.dispose();
});

afterEach(() => {
  for (const backend of backends.splice(0)) backend.dispose();
  // Jeder Test beginnt mit den Türen des Levels.
  for (const door of FOGTEST_LEVEL.doors ?? []) sim.setOccluder(door.id, door.closed);
});

/**
 * Baut eine Berechnung im Haupt-Thread. Mit exact gehen alle Strecken als Strahl an die
 * SimWorld, ohne die Beweise aus BoxOccluders: Dann sind Blickpunkte und Kosten genau die aus
 * dem Entwurf (35 Strahlen nah, 15 fern). Dass die Beweise am Ergebnis nichts ändern, prüft
 * visibility-proofs.test.ts.
 */
function inline(
  fog: LimitOverrides['fog'] = {},
  extra: { pvs?: Pvs; clock?: () => number; exact?: boolean; limits?: Limits } = {},
): InlineVisibility {
  const backend = new InlineVisibility({
    sim,
    pvs: extra.pvs ?? openPvs(FOGTEST_LEVEL),
    limits: extra.limits ?? resolveLimits({ fog }),
    ...(extra.clock ? { clock: extra.clock } : {}),
    ...(extra.exact ? { proofs: false } : {}),
  });
  backends.push(backend);
  return backend;
}

const EXACT = { exact: true };

/** Baut einen Frame wie fillVisFrame, aber aus frei gesetzten Figuren. */
function frameOf(tick: number, figures: readonly Figure[]): VisFrame {
  const frame = createVisFrame();
  frame.tick = tick;
  for (const figure of figures) {
    const slot = figure.slot;
    frame.count = Math.max(frame.count, slot + 1);
    frame.flags[slot] = figure.flags ?? VisFlag.Target | VisFlag.Viewer;
    frame.x[slot] = figure.x;
    frame.y[slot] = figure.y ?? STANDING;
    frame.z[slot] = figure.z;
    frame.yaw[slot] = figure.yaw ?? 0;
    frame.pitch[slot] = figure.pitch ?? 0;
    frame.reach[slot] = figure.reach ?? 1.75;
    frame.viewRange[slot] = figure.viewRange ?? 250;
    frame.hideSpot[slot] = figure.hideSpot ?? 0;
  }
  const ids = sim.occluderIds();
  frame.occluderRevision = sim.occluderRevision;
  for (let index = 0; index < ids.length; index++) {
    if (sim.isOccluderActive(ids[index]!)) frame.occluders[index >> 3]! |= 1 << (index & 7);
  }
  return frame;
}

/** Lässt count Durchläufe über dieselben Figuren laufen und liefert den nächsten freien Tick. */
function run(
  backend: InlineVisibility,
  from: number,
  count: number,
  figures: readonly Figure[],
): number {
  for (let tick = from; tick < from + count; tick++) backend.submit(frameOf(tick, figures));
  return from + count;
}

function state(backend: InlineVisibility, viewer: number, target: number): number {
  return backend.row(viewer).state[target]!;
}

function viewpoint(backend: InlineVisibility, slot: number, index: number) {
  const at = slot * VIEWPOINTS + index;
  return { x: backend.pass.viewX[at]!, y: backend.pass.viewY[at]!, z: backend.pass.viewZ[at]! };
}

const sealed = FOGTEST_MARKS.sealedRoom;
/** Hinter der Wand: im Raum ohne Öffnung. */
const INSIDE = { x: sealed.inside[0], z: sealed.inside[2] };
/** 5 m davor im selben Haus. */
const OUTSIDE = { x: sealed.outside[0], z: sealed.outside[2] };

describe('Blickpunkte und Zielpunkte', () => {
  it('legt die Blickpunkte im Freien an Kopf, Kamera, vier Seiten und über den Kopf', () => {
    const backend = inline({}, EXACT);
    // Ein Ziel hinter der Wand: So werden alle Blickpunkte gebraucht und berechnet.
    backend.submit(
      frameOf(0, [
        { slot: 0, x: 0, z: 100, reach: 2 },
        { slot: 1, x: INSIDE.x, z: INSIDE.z },
      ]),
    );
    const head = viewpoint(backend, 0, Viewpoint.Head);
    expect(head.x).toBeCloseTo(0, 5);
    expect(head.y).toBeCloseTo(STANDING + CAMERA.pivotHeight, 5);
    expect(head.z).toBeCloseTo(100, 5);

    // c: Kamera-Abstand (2,2) plus Schulterversatz (0,5) plus Vorhalt (2) in jede Richtung.
    const around = CAMERA.distance + CAMERA.shoulder + 2;
    expect(viewpoint(backend, 0, Viewpoint.North).z).toBeCloseTo(100 + around, 4);
    expect(viewpoint(backend, 0, Viewpoint.South).z).toBeCloseTo(100 - around, 4);
    expect(viewpoint(backend, 0, Viewpoint.East).x).toBeCloseTo(around, 4);
    expect(viewpoint(backend, 0, Viewpoint.West).x).toBeCloseTo(-around, 4);
    for (const side of [Viewpoint.North, Viewpoint.East, Viewpoint.South, Viewpoint.West]) {
      expect(viewpoint(backend, 0, side).y).toBeCloseTo(head.y, 5);
    }
    // d: ein Meter über dem Kopf.
    expect(viewpoint(backend, 0, Viewpoint.Above).y).toBeCloseTo(head.y + 1, 4);

    // b: Blick nach Norden (Yaw 0), also Kamera im Süden und nach rechts (Osten) versetzt, um
    // den Vorhalt weiter hinten als die echte Kamera.
    const camera = viewpoint(backend, 0, Viewpoint.Camera);
    const length = Math.hypot(CAMERA.distance, CAMERA.shoulder);
    const scale = (length + 2) / length;
    expect(camera.x).toBeCloseTo(CAMERA.shoulder * scale, 4);
    expect(camera.z).toBeCloseTo(100 - CAMERA.distance * scale, 4);
    expect(backend.pass.viewMask[0]).toBe(0b1111111);
  });

  it('sieht eine Figur auf freier Straße mit echtem Sichtkontakt, in beiden Richtungen mit einem Strahl', () => {
    const backend = inline({}, EXACT);
    backend.submit(
      frameOf(0, [
        { slot: 0, x: 0, z: -100 },
        { slot: 1, x: 0, z: -60 },
      ]),
    );
    expect(state(backend, 0, 1)).toBe(SEEN);
    expect(state(backend, 1, 0)).toBe(SEEN);
    // Kopf zu Kopf gilt für beide Richtungen: ein Strahl, kein Sphere-Cast.
    expect(backend.pass.lastRays).toBe(1);
    expect(state(backend, 0, 0)).toBe(0);
  });

  it('prüft ein verdecktes Paar nah mit 35 Strahlen und fern mit 15', () => {
    // Nah: 5 m durch die Wand. Dazu 6 Sphere-Casts für die Blickpunkte und 4 für die
    // Seitenpunkte des Ziels. Das Ziel ist kein Betrachter, sonst käme die Gegenrichtung dazu.
    const near = inline({}, EXACT);
    near.submit(
      frameOf(0, [
        { slot: 0, x: OUTSIDE.x, z: OUTSIDE.z },
        { slot: 1, x: INSIDE.x, z: INSIDE.z, flags: VisFlag.Target },
      ]),
    );
    expect(state(near, 0, 1)).toBe(0);
    expect(near.pass.lastRays).toBe(35 + 6 + 4);

    // Fern: über 60 m zählen nur Kopf, Kamera und der Punkt über dem Kopf.
    const far = inline({}, EXACT);
    far.submit(
      frameOf(0, [
        { slot: 0, x: 0, z: 40 },
        { slot: 1, x: INSIDE.x, z: INSIDE.z, flags: VisFlag.Target },
      ]),
    );
    expect(state(far, 0, 1)).toBe(0);
    expect(far.pass.lastRays).toBe(15 + 6 + 4);
  });

  it('verbreitert das Ziel um höchstens 1,3 m und nur bis zur nächsten Wand', () => {
    const backend = inline({}, EXACT);
    // Das Ziel steht 0,6 m nördlich der Südwand von Haus 3/2 (Innenseite bei z = -51,6).
    backend.submit(
      frameOf(0, [
        { slot: 0, x: 0, z: 100 },
        { slot: 1, x: 30, z: -51, flags: VisFlag.Target },
      ]),
    );
    const travel = backend.pass.sideTravel.subarray(4, 8);
    // Nord, Ost, West sind frei: 0,25 m Schulter plus 1,05 m für 150 ms bei 7 m/s.
    expect(travel[0]).toBeCloseTo(1.3, 4);
    expect(travel[1]).toBeCloseTo(1.3, 4);
    expect(travel[3]).toBeCloseTo(1.3, 4);
    // Süd: Die Kugel (Radius 0,2) bleibt an der Wand stehen.
    expect(travel[2]!).toBeLessThan(0.45);
    expect(-51 - travel[2]!).toBeGreaterThan(-51.6);
  });
});

describe('Wände (Prompt 8.2: Volumen gegen Volumen)', () => {
  it('überträgt nichts über den Gegner, der 5 m entfernt hinter einer geschlossenen Wand steht', () => {
    const backend = inline();
    let tick = 0;
    // Größter Vorhalt, jede Blickrichtung, zielen und nicht zielen, auch von allen vier Seiten.
    const spots = [
      OUTSIDE,
      { x: INSIDE.x + 5, z: INSIDE.z },
      { x: INSIDE.x - 4, z: INSIDE.z + 3.5 },
      { x: INSIDE.x + 3.2, z: INSIDE.z - 3.2 },
    ];
    for (const spot of spots) {
      for (let step = 0; step < 16; step++) {
        const viewer: Figure = {
          slot: 0,
          x: spot.x,
          z: spot.z,
          yaw: step * 4096,
          pitch: (step % 5) * 3000 - 6000,
          reach: 2.8,
          flags: VisFlag.Target | VisFlag.Viewer | (step % 2 === 0 ? VisFlag.Aiming : 0),
        };
        tick = run(backend, tick, 3, [viewer, { slot: 1, x: INSIDE.x, z: INSIDE.z }]);
        expect(state(backend, 0, 1)).toBe(0);
        expect(state(backend, 1, 0)).toBe(0);
      }
    }
    expect(backend.stats().invalidPairs).toBe(0);
  });

  it('lässt keinen Blickpunkt durch eine Wand reichen, auch nicht mit dem größten Vorhalt', () => {
    const backend = inline({}, EXACT);
    // Betrachter 1 m vor der Nordwand des Raums (Außenseite bei z = Mitte + 2,4).
    const wall = sealed.center[2] + sealed.halfExtents[2];
    backend.submit(
      frameOf(0, [
        { slot: 0, x: INSIDE.x, z: wall + 1, yaw: 0, reach: 2.8 },
        { slot: 1, x: INSIDE.x, z: INSIDE.z, flags: VisFlag.Target },
      ]),
    );
    for (let index = 0; index < VIEWPOINTS; index++) {
      // Jeder Punkt bleibt auf der Seite des Betrachters, die Kugel (0,2 m) vor der Wand.
      expect(viewpoint(backend, 0, index).z).toBeGreaterThan(wall + 0.15);
    }
    // Nach Süden ist nach knapp 0,8 m Schluss, nach Norden nicht.
    expect(viewpoint(backend, 0, Viewpoint.South).z).toBeLessThan(wall + 0.35);
    expect(viewpoint(backend, 0, Viewpoint.North).z).toBeGreaterThan(wall + 4);
    expect(state(backend, 0, 1)).toBe(0);
  });

  it('zeigt die Figur um die Ecke über den Vorhalt, aber ohne echten Sichtkontakt', () => {
    const backend = inline();
    // Ziel 1 m nördlich der Nordwand von Haus 3/2, Betrachter in der Straße westlich davon.
    const target: Figure = { slot: 1, x: 30, z: -11, flags: VisFlag.Target };
    // 3 m vor der Ecke: Der nördliche Blickpunkt (4,45 m) liegt schon dahinter.
    backend.submit(frameOf(0, [{ slot: 0, x: 11, z: -15 }, target]));
    expect(state(backend, 0, 1)).toBe(VisBit.Potential);

    // 13 m vor der Ecke reicht kein Punkt herum: nicht sichtbar.
    const far = inline();
    far.submit(frameOf(0, [{ slot: 0, x: 11, z: -25, reach: 2.8 }, target]));
    expect(state(far, 0, 1)).toBe(0);

    // Um die Ecke herum: echter Sichtkontakt.
    const open = inline();
    open.submit(frameOf(0, [{ slot: 0, x: 11, z: -11 }, target]));
    expect(state(open, 0, 1)).toBe(SEEN);
  });

  it('benutzt die seitlichen Blickpunkte nur bis 60 m', () => {
    // Derselbe Aufbau wie um die Ecke, das Ziel aber gut 66 m entfernt: Nur der nördliche
    // Blickpunkt hätte freie Bahn, und der zählt für ferne Ziele nicht (Prompt 8.2).
    const viewer: Figure = { slot: 0, x: 11, z: -15, yaw: 0 };
    const target: Figure = { slot: 1, x: 72, z: 11.5, flags: VisFlag.Target };
    const backend = inline();
    backend.submit(frameOf(0, [viewer, target]));
    expect(state(backend, 0, 1)).toBe(0);

    // Gegenprobe: Mit einer Nahgrenze von 70 m zählt der Punkt, und das Ziel ist sichtbar.
    const wide = inline({ nearRange: 70 });
    wide.submit(frameOf(0, [viewer, target]));
    expect(state(wide, 0, 1)).toBe(VisBit.Potential);
  });
});

describe('Vorhalt', () => {
  it('wächst über 400 ms nicht, was auch immer im Frame steht', () => {
    const cap = CAMERA.distance + CAMERA.shoulder + 2.8;
    for (const reach of [2.8, 3, 10, 1000, Infinity, NaN, -1]) {
      const backend = inline({}, EXACT);
      backend.submit(
        frameOf(0, [
          { slot: 0, x: 0, z: 100, reach },
          { slot: 1, x: INSIDE.x, z: INSIDE.z, flags: VisFlag.Target },
        ]),
      );
      expect(viewpoint(backend, 0, Viewpoint.North).z).toBeCloseTo(100 + cap, 4);
      expect(viewpoint(backend, 0, Viewpoint.West).x).toBeCloseTo(-cap, 4);
    }
  });

  it('rundet den Vorhalt auf 25 cm auf, nie ab', () => {
    const backend = inline({}, EXACT);
    backend.submit(
      frameOf(0, [
        { slot: 0, x: 0, z: 100, reach: 1.76 },
        { slot: 1, x: INSIDE.x, z: INSIDE.z, flags: VisFlag.Target },
      ]),
    );
    expect(viewpoint(backend, 0, Viewpoint.North).z).toBeCloseTo(100 + 2.7 + 2, 4);
  });
});

describe('Blickrichtung', () => {
  it('ändert das Ergebnis nur über Punkt b: Die anderen Blickpunkte hängen nicht vom Blick ab', () => {
    const backend = inline({}, EXACT);
    const target: Figure = { slot: 1, x: INSIDE.x, z: INSIDE.z, flags: VisFlag.Target };
    backend.submit(frameOf(0, [{ slot: 0, x: 0, z: 100, yaw: 0 }, target]));
    const before = Array.from({ length: VIEWPOINTS }, (_, index) => viewpoint(backend, 0, index));
    expect(backend.pass.lastRays).toBe(15 + 6 + 4);

    // Umdrehen und nach oben sehen (Spinbot, freie Kamera gibt es nicht: nur diese zwei Zahlen).
    backend.submit(frameOf(3, [{ slot: 0, x: 0, z: 100, yaw: 32768, pitch: 9000 }, target]));
    for (let index = 0; index < VIEWPOINTS; index++) {
      const now = viewpoint(backend, 0, index);
      if (index === Viewpoint.Camera) {
        expect(Math.hypot(now.x - before[index]!.x, now.z - before[index]!.z)).toBeGreaterThan(3);
      } else {
        expect(now).toEqual(before[index]);
      }
    }
    // Neu geprüft werden nur die fünf Strahlen von der Kamera, dazu ein Sphere-Cast für sie.
    expect(backend.pass.lastRays).toBe(5 + 1);
    expect(state(backend, 0, 1)).toBe(0);
  });

  it('gibt einem Spinbot keine zusätzliche Figur: 64 Blickrichtungen, jedes Mal dieselbe Zeile', () => {
    const backend = inline();
    const others: Figure[] = [
      { slot: 1, x: 0, z: 40, flags: VisFlag.Target },
      { slot: 2, x: INSIDE.x, z: INSIDE.z, flags: VisFlag.Target },
      { slot: 3, x: 30, z: -30, flags: VisFlag.Target },
      { slot: 4, x: -100, z: 100, flags: VisFlag.Target },
    ];
    backend.submit(frameOf(0, [{ slot: 0, x: 0, z: 100 }, ...others]));
    const honest = Array.from(backend.row(0).state);
    expect(honest[1]).toBe(SEEN);
    for (let step = 1; step <= 64; step++) {
      backend.submit(
        frameOf(step * 3, [
          { slot: 0, x: 0, z: 100, yaw: (step * 25117) & 0xffff, pitch: (step * 977) % 15000 },
          ...others,
        ]),
      );
      expect(Array.from(backend.row(0).state)).toEqual(honest);
    }
  });
});

describe('Sichtweite und PVS', () => {
  it('überträgt jenseits der Sichtweite des Ziels nichts, auch bei freier Sicht', () => {
    const backend = inline({}, EXACT);
    const viewer: Figure = { slot: 0, x: 0, z: -100 };
    backend.submit(frameOf(0, [viewer, { slot: 1, x: 0, z: 0, viewRange: 60 }]));
    expect(state(backend, 0, 1)).toBe(0);
    expect(backend.pass.lastRays).toBe(1);
    // Die Sichtweite hängt am Ziel: Der Betrachter (Sichtweite 250) ist für das Ziel zu sehen.
    expect(state(backend, 1, 0)).toBe(SEEN);

    backend.submit(frameOf(3, [viewer, { slot: 1, x: 0, z: 0, viewRange: 120 }]));
    expect(state(backend, 0, 1)).toBe(SEEN);
    // Sichtweite 0, negativ oder kaputt: nie sichtbar.
    for (const viewRange of [0, -5, NaN]) {
      backend.submit(frameOf(6, [viewer, { slot: 1, x: 0, z: 0, viewRange }]));
      expect(state(backend, 0, 1)).toBe(0);
    }
  });

  it('prüft nicht, was das PVS ausschließt, und überträgt es nie', () => {
    const open = openPvs(FOGTEST_LEVEL);
    const closed: Pvs = {
      levelId: open.levelId,
      cellOf: (x, y, z) => open.cellOf(x, y, z),
      canSee: () => false,
      objectsFrom: () => [],
    };
    const backend = inline({}, { pvs: closed });
    run(backend, 0, 6, [
      { slot: 0, x: 0, z: -100 },
      { slot: 1, x: 0, z: -90 },
    ]);
    expect(state(backend, 0, 1)).toBe(0);
    expect(state(backend, 1, 0)).toBe(0);
    expect(backend.stats().rays).toBe(0);
  });

  it('zeigt einem Betrachter außerhalb der Karte nichts', () => {
    const backend = inline();
    run(backend, 0, 3, [
      { slot: 0, x: 0, z: -100 },
      // Über der Karte, außerhalb der Grenzen des Levels: keine gültige Zelle.
      { slot: 1, x: 0, z: -90, y: 80 },
    ]);
    // Als Ziel ist die Figur hier ebenfalls nicht Potential. Dafür hat interest eine eigene
    // Regel (ohne gültige Zelle an alle im Umkreis), nicht diese Berechnung.
    expect(state(backend, 1, 0)).toBe(0);
    expect(state(backend, 0, 1)).toBe(0);
  });
});

describe('Takt', () => {
  it('rechnet pro Tick ein Drittel der Betrachter und neue sofort', () => {
    const backend = inline();
    const figures: Figure[] = [0, 1, 2, 3, 4, 5].map((slot) => ({
      slot,
      x: 0,
      z: -100 + slot * 8,
    }));
    backend.submit(frameOf(30, figures));
    // Im ersten Frame sind alle neu.
    for (const figure of figures) expect(backend.row(figure.slot).tick).toBe(30);
    backend.submit(frameOf(31, figures));
    expect([0, 1, 2, 3, 4, 5].map((slot) => backend.row(slot).tick)).toEqual([
      30, 31, 30, 30, 31, 30,
    ]);
    backend.submit(frameOf(32, figures));
    backend.submit(frameOf(33, figures));
    expect([0, 1, 2, 3, 4, 5].map((slot) => backend.row(slot).tick)).toEqual([
      33, 31, 32, 33, 31, 32,
    ]);

    // Ein neuer Betrachter wartet nicht auf seine Reihe, und alle sehen ihn im selben Durchlauf.
    const joined = [...figures, { slot: 7, x: 0, z: -40 }];
    backend.submit(frameOf(34, joined));
    expect(backend.row(7).tick).toBe(34);
    expect(state(backend, 7, 0)).toBe(SEEN);
    for (const figure of figures) expect(state(backend, figure.slot, 7)).toBe(SEEN);
  });

  it('holt einen Betrachter nach, wenn Frames ausfallen', () => {
    const backend = inline();
    const figures: Figure[] = [0, 1, 2].map((slot) => ({ slot, x: 0, z: -100 + slot * 8 }));
    backend.submit(frameOf(0, figures));
    // Der Worker hat die Ticks 1 und 2 übersprungen: Slot 1 und 2 wären dort an der Reihe gewesen.
    backend.submit(frameOf(3, figures));
    expect([0, 1, 2].map((slot) => backend.row(slot).tick)).toEqual([3, 3, 3]);
  });

  it('liefert Figuren, die nichts sehen, eine leere Zeile mit aktuellem Tick', () => {
    const backend = inline();
    const figures: Figure[] = [
      { slot: 0, x: 0, z: -100 },
      // Tot oder in der Zelle: Ziel für niemanden, Betrachter von nichts.
      { slot: 1, x: 0, z: -90, flags: 0 },
      // Ohne Verbindung in der Welt: Ziel, aber kein Betrachter.
      { slot: 2, x: 0, z: -80, flags: VisFlag.Target },
    ];
    run(backend, 10, 2, figures);
    expect(backend.row(1).tick).toBe(11);
    expect(backend.row(2).tick).toBe(11);
    expect(Array.from(backend.row(1).state).every((bits) => bits === 0)).toBe(true);
    expect(Array.from(backend.row(2).state).every((bits) => bits === 0)).toBe(true);
    expect(state(backend, 0, 1)).toBe(0);
    expect(state(backend, 0, 2)).toBe(SEEN);
    expect(backend.row(500).tick).toBe(-1);
  });

  it('vergisst ein Ziel sofort bei allen, wenn es die Welt verlässt oder versetzt wird', () => {
    const backend = inline();
    const viewers: Figure[] = [0, 1, 2].map((slot) => ({ slot, x: 0, z: -100 + slot * 8 }));
    let tick = run(backend, 0, 3, [...viewers, { slot: 5, x: 0, z: -40 }]);
    for (const viewer of viewers) expect(state(backend, viewer.slot, 5)).toBe(SEEN);

    // Versetzt hinter die Wand (Teleport oder ein neuer Spieler auf demselben Platz): Kein
    // Betrachter behält den alten Stand, auch die nicht, die gerade nicht an der Reihe sind.
    backend.submit(frameOf(tick++, [...viewers, { slot: 5, x: INSIDE.x, z: INSIDE.z }]));
    for (const viewer of viewers) expect(state(backend, viewer.slot, 5)).toBe(0);

    // Zurück und dann aus der Welt genommen (Versteck, Tod).
    tick = run(backend, tick, 3, [...viewers, { slot: 5, x: 0, z: -40 }]);
    for (const viewer of viewers) expect(state(backend, viewer.slot, 5)).toBe(SEEN);
    backend.submit(frameOf(tick, [...viewers, { slot: 5, x: 0, z: -40, flags: VisFlag.Viewer }]));
    for (const viewer of viewers) expect(state(backend, viewer.slot, 5)).toBe(0);
  });
});

describe('Zwischenspeicher', () => {
  it('prüft unveränderte Paare nicht neu', () => {
    const backend = inline({}, EXACT);
    // Zwei Paare, die nichts voneinander sehen (Sichtweite 30 m): eines durch die Wand
    // verdeckt, eines auf freier Straße.
    const figures: Figure[] = [
      { slot: 0, x: OUTSIDE.x, z: OUTSIDE.z, viewRange: 30 },
      { slot: 1, x: INSIDE.x, z: INSIDE.z, viewRange: 30 },
      { slot: 2, x: 0, z: -100, viewRange: 30 },
      { slot: 3, x: 0, z: -80, viewRange: 30 },
    ];
    let tick = run(backend, 0, 3, figures);
    // Das verdeckte Paar in beiden Richtungen: je 35 Strahlen und 10 Sphere-Casts. Das freie: 1.
    expect(backend.stats().rays).toBe(2 * 45 + 1);
    tick = run(backend, tick, 30, figures);
    expect(backend.stats().rays).toBe(0);

    // Unter 5 cm Bewegung und unter 2° Drehung bleibt alles gültig.
    const nudged = figures.map((figure) => ({
      ...figure,
      x: figure.x + 0.03,
      yaw: 300,
      pitch: -300,
    }));
    tick = run(backend, tick, 3, nudged);
    expect(backend.stats().rays).toBe(0);

    // Ab 5 cm wird neu geprüft, und zwar nur, was mit der bewegten Figur zu tun hat: ein
    // Strahl für das freie Paar. Das verdeckte bleibt unberührt.
    const moved = nudged.map((figure) =>
      figure.slot === 3 ? { ...figure, z: figure.z + 0.5 } : figure,
    );
    run(backend, tick, 3, moved);
    expect(backend.stats().rays).toBe(1);
    expect(state(backend, 2, 3)).toBe(SEEN);
    expect(state(backend, 3, 2)).toBe(SEEN);
    expect(state(backend, 0, 1)).toBe(0);
  });

  it('wird durch eine Tür ungültig: offen sichtbar, geschlossen nicht', () => {
    const backend = inline({}, EXACT);
    // Südtür von Haus 2/2 bei x = -32, z = -51,8. Zu Beginn geschlossen.
    const door = DOOR_ID_BASE + 2 * 6 + 2;
    expect(sim.isOccluderActive(door)).toBe(true);
    const figures: Figure[] = [
      { slot: 0, x: -32, z: -56, viewRange: 30 },
      { slot: 1, x: -32, z: -48, viewRange: 30 },
      // Ein verdecktes Paar weit weg von der Tür: 45 Strahlen, falls es neu geprüft würde.
      { slot: 2, x: 30, z: 60, viewRange: 30 },
      { slot: 3, x: 30, z: 40, viewRange: 30, flags: VisFlag.Target },
    ];
    let tick = run(backend, 0, 3, figures);
    expect(state(backend, 0, 1)).toBe(0);
    expect(state(backend, 1, 0)).toBe(0);
    expect(state(backend, 2, 3)).toBe(0);
    backend.stats();
    tick = run(backend, tick, 3, figures);
    expect(backend.stats().rays).toBe(0);

    sim.setOccluder(door, false);
    backend.submit(frameOf(tick++, figures));
    // Im Durchlauf des Wechsels kennt jeder Betrachter an der Tür seine neuen Blickpunkte: Der
    // nördliche von Slot 0 reicht jetzt durch die Türöffnung.
    expect(viewpoint(backend, 0, Viewpoint.North).z).toBeGreaterThan(-51.7);
    tick = run(backend, tick, 2, figures);
    expect(state(backend, 0, 1)).toBe(SEEN);
    expect(state(backend, 1, 0)).toBe(SEEN);
    // Nur die Figuren an der Tür kosten (ihre Punkte neu, ein Strahl Kopf zu Kopf): Ein
    // Türwechsel macht nicht die ganze Karte ungültig.
    expect(backend.stats().rays).toBeLessThan(35);

    sim.setOccluder(door, true);
    run(backend, tick, 3, figures);
    expect(viewpoint(backend, 0, Viewpoint.North).z).toBeLessThan(-51.9);
    expect(state(backend, 0, 1)).toBe(0);
    expect(state(backend, 1, 0)).toBe(0);
    expect(state(backend, 2, 3)).toBe(0);
  });
});

describe('Versteck', () => {
  // Schrank im Haus 2/2: Schlitz bei (-20, 1,5, -13,3), Blick nach Süden, 30° nach jeder Seite.
  const closet = HIDE_SPOT_ID_BASE + 5;
  const hidden: Figure = {
    slot: 0,
    x: -20,
    z: -12.8,
    y: 0.05,
    flags: VisFlag.Viewer | VisFlag.Hidden,
    hideSpot: closet,
  };

  it('sieht aus dem Versteck nur, was im Kegel des Schlitzes liegt', () => {
    const backend = inline();
    run(backend, 0, 3, [
      hidden,
      { slot: 1, x: -20, z: -22 },
      // Im selben Raum, aber seitlich neben dem Schrank: außerhalb des Kegels.
      { slot: 2, x: -14.5, z: -14 },
      // Hinter dem Schrank kann ohnehin niemand stehen, aber schräg dahinter im Raum.
      { slot: 3, x: -16, z: -13.2 },
    ]);
    expect(state(backend, 0, 1)).toBe(SEEN);
    expect(state(backend, 0, 2)).toBe(0);
    expect(state(backend, 0, 3)).toBe(0);
    // Der Versteckte selbst ist kein Ziel: Niemand bekommt ihn, auch nicht aus 1 m.
    for (const viewer of [1, 2, 3]) expect(state(backend, viewer, 0)).toBe(0);

    // Gegenprobe: Wer vor dem Schrank steht, sieht alle drei.
    const outside = inline();
    run(outside, 0, 3, [
      { slot: 0, x: -20, z: -14.1 },
      { slot: 1, x: -20, z: -22 },
      { slot: 2, x: -14.5, z: -14 },
      { slot: 3, x: -16, z: -13.2 },
    ]);
    for (const target of [1, 2, 3]) expect(state(outside, 0, target)).toBe(SEEN);
  });

  it('rechnet beim Betreten und Verlassen sofort neu', () => {
    const backend = inline();
    const others: Figure[] = [
      { slot: 1, x: -20, z: -22 },
      { slot: 2, x: -14.5, z: -14 },
    ];
    let tick = run(backend, 0, 3, [{ slot: 0, x: -20, z: -14.1 }, ...others]);
    expect(state(backend, 0, 2)).toBe(SEEN);
    // Betreten: im selben Durchlauf nur noch der Schlitz, wann immer die Reihe an Slot 0 wäre.
    backend.submit(frameOf(tick++, [hidden, ...others]));
    expect(state(backend, 0, 2)).toBe(0);
    expect(state(backend, 0, 1)).toBe(SEEN);
    backend.submit(frameOf(tick++, [hidden, ...others]));
    // Verlassen: sofort wieder die Blickpunkte der Figur, und die anderen sehen sie.
    backend.submit(frameOf(tick++, [{ slot: 0, x: -20, z: -14.1 }, ...others]));
    expect(state(backend, 0, 2)).toBe(SEEN);
    expect(state(backend, 1, 0)).toBe(SEEN);
    expect(state(backend, 2, 0)).toBe(SEEN);
  });

  it('behandelt ein unbekanntes Versteck wie eine Figur an dieser Stelle', () => {
    const backend = inline();
    run(backend, 0, 3, [
      { slot: 0, x: 0, z: -100, flags: VisFlag.Viewer | VisFlag.Hidden, hideSpot: 0xdfff },
      { slot: 1, x: 0, z: -90 },
    ]);
    expect(state(backend, 0, 1)).toBe(SEEN);
  });
});

describe('Budget und Rückfallregel (Prompt 8.2 Punkte 4 und 5)', () => {
  it('hält die Obergrenze pro Durchlauf ein und holt Offenes nach, nahe Paare zuerst', () => {
    const backend = inline({ raysPerPass: 60, raysGuaranteed: 0 }, EXACT);
    // Ein Betrachter, fünf verdeckte Ziele in wachsender Entfernung: je 15 bis 45 Strahlen.
    const figures: Figure[] = [
      { slot: 0, x: OUTSIDE.x, z: OUTSIDE.z },
      { slot: 1, x: INSIDE.x, z: INSIDE.z, flags: VisFlag.Target },
      { slot: 2, x: 30, z: -30, flags: VisFlag.Target },
      { slot: 3, x: 94, z: -30, flags: VisFlag.Target },
      { slot: 4, x: 158, z: -30, flags: VisFlag.Target },
      { slot: 5, x: 0, z: -46, flags: VisFlag.Target },
    ];
    backend.submit(frameOf(0, figures));
    expect(backend.pass.lastRays).toBeLessThanOrEqual(60);
    const first = backend.stats();
    expect(first.budgetExceeded).toBeGreaterThan(0);
    expect(first.fallbacks).toBe(0);

    let passes = 1;
    for (let tick = 1; tick < 9; tick++) {
      backend.submit(frameOf(tick, figures));
      expect(backend.pass.lastRays).toBeLessThanOrEqual(60);
      passes++;
      if (backend.pass.lastRays === 0) break;
    }
    // Der Betrachter kam in jedem Tick wieder dran, bis nichts mehr offen war.
    expect(passes).toBeGreaterThan(2);
    expect(passes).toBeLessThan(9);
    expect(backend.stats().fallbacks).toBe(0);
    // Slot 5 steht in der Straße vor dem Haus, durch die Wand nicht zu sehen.
    for (const target of [1, 2, 3, 4, 5]) expect(state(backend, 0, target)).toBe(0);
  });

  it('behält ein ungeprüftes Ergebnis 9 Ticks, danach gilt bis 60 m sichtbar und darüber nicht', () => {
    const limits = resolveLimits();
    const backend = inline({}, { limits, exact: true });
    const figures = (step: number): Figure[] => [
      { slot: 0, x: 0, z: -100 },
      // Beide Ziele laufen los (1,5 m pro Tick): Ihre Paare müssen ab Tick 1 neu geprüft werden.
      { slot: 1, x: step * 1.5, z: -70, flags: VisFlag.Target },
      { slot: 2, x: step * 1.5, z: 0, flags: VisFlag.Target },
    ];
    backend.submit(frameOf(0, figures(0)));
    expect(state(backend, 0, 1)).toBe(SEEN);
    expect(state(backend, 0, 2)).toBe(SEEN);

    // Ab jetzt reicht das Budget für nichts mehr. Zuletzt geprüft in Tick 0: Bis Tick 9 gilt
    // das alte Ergebnis weiter. In Tick 3 ist der Betrachter wieder an der Reihe, danach kommt
    // er in jedem Tick dran, weil Paare offen sind.
    limits.fog.raysPerPass = 0;
    let tick = 1;
    for (; tick <= 9; tick++) {
      backend.submit(frameOf(tick, figures(tick)));
      expect(state(backend, 0, 1)).toBe(SEEN);
      expect(state(backend, 0, 2)).toBe(SEEN);
      expect(backend.row(0).tick).toBe(tick < 3 ? 0 : tick);
    }
    const waiting = backend.stats();
    expect(waiting.budgetExceeded).toBe(7 * 2);
    expect(waiting.fallbacks).toBe(0);
    // budgetExceeded zählt Paare pro Durchlauf: 7 Durchläufe rissen das Budget, mit je 2 Paaren.
    // Die Durchläufe in Tick 1 und 2 (Betrachter nicht an der Reihe) zählen nicht.
    expect(backend.passCounters()).toMatchObject({
      passes: 10,
      deferredPairs: 14,
      overBudget: 7,
      aborted: 0,
    });

    // Tick 10: Rückfallregel. Das Ziel in 34 m gilt als sichtbar, das in 101 m nicht.
    backend.submit(frameOf(tick, figures(tick)));
    tick++;
    expect(state(backend, 0, 1)).toBe(VisBit.Potential | VisBit.Fallback);
    expect(state(backend, 0, 2)).toBe(0);
    const fallen = backend.stats();
    expect(fallen.fallbacks).toBe(2);
    expect(fallen.budgetExceeded).toBe(2);

    // Sobald wieder Strahlen da sind, gilt das echte Ergebnis.
    limits.fog.raysPerPass = 2000;
    backend.submit(frameOf(tick, figures(tick)));
    expect(state(backend, 0, 1) & VisBit.Fallback).toBe(0);
    expect(state(backend, 0, 2) & VisBit.Fallback).toBe(0);
    const recovered = backend.stats();
    expect(recovered.fallbacks).toBe(0);
    expect(recovered.budgetExceeded).toBe(0);
    // Tick 10 riss das Budget noch, der Durchlauf danach nicht mehr.
    expect(backend.passCounters()).toMatchObject({ passes: 12, deferredPairs: 16, overBudget: 8 });
  });

  it('gibt einem neuen Paar ohne Ergebnis 9 Ticks Frist und nie echten Sichtkontakt aus der Rückfallregel', () => {
    const limits = resolveLimits({ fog: { raysPerPass: 0 } });
    const backend = inline({}, { limits, exact: true });
    const figures: Figure[] = [
      { slot: 0, x: OUTSIDE.x, z: OUTSIDE.z },
      { slot: 1, x: INSIDE.x, z: INSIDE.z },
    ];
    let tick = run(backend, 0, 10, figures);
    expect(state(backend, 0, 1)).toBe(0);
    expect(backend.stats().fallbacks).toBe(0);
    tick = run(backend, tick, 1, figures);
    // Das ist die Lücke, die 8.2 Punkt 5 vorschreibt: Der Gegner hinter der Wand gilt als
    // sichtbar. Sie wird gezählt, nie still hingenommen, und sie setzt keinen Sichtkontakt.
    expect(state(backend, 0, 1)).toBe(VisBit.Potential | VisBit.Fallback);
    expect(state(backend, 0, 1) & VisBit.Los).toBe(0);
    expect(backend.stats().fallbacks).toBe(2);
    tick = run(backend, tick, 1, figures);
    expect(backend.stats().fallbacks).toBe(2);
    // Mit Budget ist sie sofort wieder zu.
    limits.fog.raysPerPass = 2000;
    run(backend, tick, 1, figures);
    expect(state(backend, 0, 1)).toBe(0);
    expect(state(backend, 1, 0)).toBe(0);
  });

  it('sichert jedem Betrachter 40 Strahlen, auch wenn nähere Paare das Budget aufbrauchen', () => {
    // Betrachter 0 hat zwölf verdeckte Ziele in 5 m (je 35 Strahlen und mehr), Betrachter 1 ein
    // freies Ziel in 80 m. Nach Entfernung allein käme Betrachter 1 nie dran.
    const crowd: Figure[] = [];
    for (let index = 0; index < 12; index++) {
      crowd.push({
        slot: 10 + index,
        x: INSIDE.x - 1.5 + (index % 4),
        z: INSIDE.z - 1 + Math.floor(index / 4),
        flags: VisFlag.Target,
        // Für Betrachter 1 außer Sichtweite: Sein einziges Paar ist das ferne.
        viewRange: 20,
      });
    }
    const figures: Figure[] = [
      { slot: 0, x: OUTSIDE.x, z: OUTSIDE.z },
      { slot: 1, x: 0, z: 100 },
      { slot: 2, x: 0, z: 180, flags: VisFlag.Target },
      ...crowd,
    ];
    const guarded = inline({ raysPerPass: 120, raysGuaranteed: 40 }, EXACT);
    guarded.submit(frameOf(0, figures));
    expect(state(guarded, 1, 2)).toBe(SEEN);
    expect(guarded.pass.lastRays).toBeLessThanOrEqual(120);
    expect(guarded.stats().budgetExceeded).toBeGreaterThan(0);

    // Gegenprobe ohne Garantie: Das ferne Paar bleibt im ersten Durchlauf ungeprüft.
    const unguarded = inline({ raysPerPass: 120, raysGuaranteed: 0 }, EXACT);
    unguarded.submit(frameOf(0, figures));
    expect(state(unguarded, 1, 2)).toBe(0);
  });

  it('kippt kein Paar in die Rückfallregel, wenn 40 Figuren dicht gedrängt stehen', () => {
    // Der Angriff: viele Mitspieler eng zusammenstellen, damit das Budget nicht reicht und
    // Paare bis 60 m als sichtbar gelten. Stehende Paare kosten aber nichts (4.2 Punkt 6).
    const backend = inline();
    const all: Figure[] = [];
    for (let index = 0; index < 40; index++) {
      // Je zehn in drei Häusern und auf der Kreuzung, mit Wänden dazwischen.
      const base = [
        { x: -30, z: -30 },
        { x: 30, z: -30 },
        { x: -30, z: 30 },
        { x: 4, z: 4 },
      ][index % 4]!;
      const place = Math.floor(index / 4);
      all.push({ slot: index, x: base.x + (place % 5) * 1.5, z: base.z + (place > 4 ? 2 : 0) });
    }
    // Sie kommen nacheinander an, alle sechs Ticks einer, wie Spieler, die einem Shard beitreten.
    let tick = 0;
    for (let present = 1; present <= all.length; present++) {
      tick = run(backend, tick, 6, all.slice(0, present));
    }
    tick = run(backend, tick, 30, all);
    const settling = backend.stats();
    expect(settling.fallbacks).toBe(0);
    expect(settling.durationP99Ms).toBeGreaterThan(0);
    // Danach steht alles: kein Strahl mehr, kein Überlauf.
    tick = run(backend, tick, 30, all);
    const standing = backend.stats();
    expect(standing.rays).toBe(0);
    expect(standing.budgetExceeded).toBe(0);
    expect(standing.passes).toBe(30);

    // Einer läuft los: Nur seine Paare kosten, die Obergrenze hält, niemand kippt.
    for (let step = 0; step < 30; step++) {
      all[39] = { ...all[39]!, x: all[39]!.x + 0.2 };
      backend.submit(frameOf(tick++, all));
      expect(backend.pass.lastRays).toBeLessThanOrEqual(2000);
    }
    expect(backend.stats().fallbacks).toBe(0);
  });

  it('bricht nach 8 ms ab und zählt, was offen blieb', () => {
    let now = 0;
    // Jeder Blick auf die Uhr kostet 3 ms: Nach dem dritten Paar ist die Zeit um.
    const backend = inline(
      {},
      {
        clock: () => {
          now += 3;
          return now;
        },
      },
    );
    const figures: Figure[] = [{ slot: 0, x: 0, z: -100 }];
    for (let index = 1; index <= 8; index++) {
      figures.push({ slot: index, x: 0, z: -100 + index * 6, flags: VisFlag.Target });
    }
    backend.submit(frameOf(0, figures));
    expect(backend.pass.lastAborted).toBe(true);
    const seen = [1, 2, 3, 4, 5, 6, 7, 8].filter((target) => state(backend, 0, target) === SEEN);
    // Die nächsten zuerst, der Rest bleibt offen und wird gezählt.
    expect(seen).toEqual([1, 2]);
    expect(backend.stats().budgetExceeded).toBe(6);
    // Ein Durchlauf, an der Abbruchzeit beendet, mit sechs verschobenen Paaren.
    expect(backend.passCounters()).toMatchObject({
      passes: 1,
      deferredPairs: 6,
      overBudget: 1,
      aborted: 1,
    });
  });
});

describe('Fehler heißen "sichtbar" (Prompt 8.4 Regel 2)', () => {
  it('überträgt ein Ziel mit kaputter Position an jeden Betrachter und zählt es', () => {
    for (const broken of [NaN, Infinity, -Infinity, 1e30]) {
      const backend = inline();
      run(backend, 0, 3, [
        { slot: 0, x: 0, z: -100 },
        { slot: 1, x: broken, z: 0 },
        { slot: 2, x: 0, z: broken, flags: VisFlag.Target },
      ]);
      expect(state(backend, 0, 1) & VisBit.Potential).toBe(VisBit.Potential);
      expect(state(backend, 0, 2) & VisBit.Potential).toBe(VisBit.Potential);
      expect(backend.stats().invalidPairs).toBeGreaterThan(0);
    }
  });

  // Allein braucht der Fall rund 17 s (200 Frames mit 384 Slots), neben anderen Testdateien mehr
  // als die üblichen 20 s. Die Frist ist kein Budget: Geprüft wird nur, dass nichts abstürzt.
  it('übersteht Frames mit beliebigem Inhalt', { timeout: 60_000 }, () => {
    const backend = inline();
    let seed = 0x1234567;
    const next = (): number => {
      seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
      return seed;
    };
    const wild = [NaN, Infinity, -Infinity, 1e30, -1e30, 0, -0, 1e-30, 3.4e38];
    for (let tick = 0; tick < 200; tick++) {
      const frame = createVisFrame();
      frame.tick = next() % 3 === 0 ? next() | 0 : tick;
      frame.env = next();
      frame.count = (next() % 400) - 100;
      frame.occluderRevision = next();
      for (let slot = 0; slot < VIS_SLOTS; slot++) {
        const pick = (): number =>
          next() % 4 === 0 ? wild[next() % wild.length]! : (next() % 4000) / 10 - 200;
        frame.flags[slot] = next() & 0xff;
        frame.x[slot] = pick();
        frame.y[slot] = next() % 3 === 0 ? pick() : STANDING;
        frame.z[slot] = pick();
        frame.yaw[slot] = next();
        frame.pitch[slot] = next();
        frame.reach[slot] = pick();
        frame.viewRange[slot] = pick();
        frame.hideSpot[slot] = next();
      }
      for (let index = 0; index < frame.occluders.length; index++) frame.occluders[index] = next();
      expect(() => backend.submit(frame)).not.toThrow();
      for (let slot = 0; slot < VIS_SLOTS; slot += 17) {
        for (const bits of backend.row(slot).state) expect(bits).toBeLessThanOrEqual(7);
        expect(backend.row(slot).state[slot]).toBe(0);
      }
      expect(backend.pass.lastRays).toBeLessThanOrEqual(2000);
    }
    // Die Welt des Haupt-Threads bleibt dabei unberührt: Türen schaltet nur das Spiel.
    for (const door of FOGTEST_LEVEL.doors ?? []) {
      expect(sim.isOccluderActive(door.id)).toBe(door.closed);
    }
  });
});

describe('Kennzahlen', () => {
  it('zählt Durchläufe und Strahlen seit dem letzten Abholen', () => {
    const backend = inline({}, EXACT);
    const figures: Figure[] = [
      { slot: 0, x: 0, z: -100 },
      { slot: 1, x: 0, z: -60 },
    ];
    run(backend, 0, 5, figures);
    const stats = backend.stats();
    expect(stats.passes).toBe(5);
    expect(stats.rays).toBe(1);
    expect(stats.workerRestarts).toBe(0);
    expect(stats.durationP99Ms).toBeGreaterThanOrEqual(stats.durationP50Ms);
    expect(backend.stats()).toEqual({
      passes: 0,
      rays: 0,
      durationP50Ms: 0,
      durationP99Ms: 0,
      budgetExceeded: 0,
      fallbacks: 0,
      invalidPairs: 0,
      workerRestarts: 0,
    });
  });
});

describe('Im Shard (createHarness ohne Drehbuch)', () => {
  let h: Harness;

  afterEach(() => {
    h?.dispose();
  });

  it('baut ohne Angabe die Berechnung im Haupt-Thread', async () => {
    const world = await SimWorld.create(FOGTEST_LEVEL);
    const backend = createVisibility({
      mode: 'inline',
      sim: world,
      pvs: new OpenPvs(FOGTEST_LEVEL, []),
      limits: resolveLimits(),
    });
    expect(backend).toBeInstanceOf(InlineVisibility);
    backend.dispose();
    world.dispose();
  });

  it('überträgt im Blockviertel die eigene Gruppe am Spawn, die andere hinter den Häusern nicht', async () => {
    h = await createHarness({ level: FOGTEST_LEVEL });
    const anna = h.join('anna', 'Anna', { side: 'crew' });
    const ben = h.join('ben', 'Ben', { side: 'crew' });
    const cop = h.join('cop', 'Cop', { side: 'police' });
    h.ticks(6, () => {
      for (const conn of [anna, ben, cop]) h.input(conn);
    });
    const interest = h.system<InterestSystem>('interest');
    const life = h.system<LifecycleSystem>('lifecycle');
    expect(life.statusOf(h.playerOf(anna))).toBe(PlayerStatus.Alive);
    // Anna und Ben stehen 2 bis 6 m auseinander auf derselben Kreuzung.
    expect(h.seen(anna, h.playerOf(ben))).toBeDefined();
    expect(h.seen(ben, h.playerOf(anna))).toBeDefined();
    expect(interest.hasLos(h.playerOf(anna), h.playerOf(ben))).toBe(true);
    // Der Polizist steht 180 m entfernt hinter zwei Häuserreihen.
    expect(h.handleOf(anna, h.playerOf(cop))).toBe(0);
    expect(h.handleOf(cop, h.playerOf(anna))).toBe(0);
    expect(anna.lastSnapshot()?.entities.length).toBe(1);
    expect(cop.lastSnapshot()?.entities.length).toBe(0);
    expect(interest.hasLos(h.playerOf(cop), h.playerOf(anna))).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// Seit M5: Blickpunkte im Fahrzeug (docs/design/M5.md 4.9)
// ---------------------------------------------------------------------------

describe('Blickpunkte im Fahrzeug (docs/design/M5.md 4.9)', () => {
  const CAR_SLOT = VEHICLE_SLOT_BASE;

  /** Setzt ein Fahrzeug in CAR_SLOT und den Betrachter in Slot 0 hinein. */
  function seated(
    tick: number,
    car: { x: number; z: number; heading: number; speed: number },
    viewer: Partial<Figure> = {},
    // Ohne Ziel rechnet die Berechnung keine Blickpunkte: ein Ziel im geschlossenen Raum.
    others: readonly Figure[] = [{ slot: 1, x: INSIDE.x, z: INSIDE.z, flags: VisFlag.Target }],
  ): VisFrame {
    const frame = frameOf(tick, [{ slot: 0, x: car.x, z: car.z, y: 0.6, ...viewer }, ...others]);
    frame.flags[0] = VisFlag.Target | VisFlag.Viewer | VisFlag.Vehicle;
    frame.vehicleSlot[0] = CAR_SLOT;
    frame.count = Math.max(frame.count, CAR_SLOT + 1);
    frame.flags[CAR_SLOT] = VisFlag.Target | VisFlag.Vehicle;
    frame.x[CAR_SLOT] = car.x;
    frame.y[CAR_SLOT] = 0;
    frame.z[CAR_SLOT] = car.z;
    // Drehung um +Y: Fahrtrichtung (sin h, 0, cos h).
    frame.qx[CAR_SLOT] = 0;
    frame.qy[CAR_SLOT] = Math.sin(car.heading / 2);
    frame.qz[CAR_SLOT] = 0;
    frame.qw[CAR_SLOT] = Math.cos(car.heading / 2);
    frame.model[CAR_SLOT] = 1;
    frame.speed[CAR_SLOT] = car.speed;
    frame.viewRange[CAR_SLOT] = 250;
    return frame;
  }

  const AROUND = 6;

  it('der Vorhalt wächst nie über 16 m, was auch immer Tempo und Umlaufzeit sagen', () => {
    for (const [speed, reach] of [
      [90, 2.8],
      [90, 1000],
      [Infinity, Infinity],
      [NaN, NaN],
      [-90, 1000],
    ] as const) {
      const backend = inline({}, EXACT);
      backend.submit(seated(0, { x: 0, z: 100, heading: 0, speed }, { reach }));
      for (const index of [Viewpoint.North, Viewpoint.East, Viewpoint.South, Viewpoint.West]) {
        const point = viewpoint(backend, 0, index);
        expect(Math.hypot(point.x, point.z - 100)).toBeLessThanOrEqual(16 + AROUND + 1e-6);
      }
    }
  });

  it('der Vorhalt geht nie durch eine Wand: Wer auf den Raum zufährt, sieht nicht hinein', () => {
    const backend = inline({}, EXACT);
    // 5 m nördlich der Mitte des geschlossenen Raums, mit 30 m/s nach Süden auf ihn zu.
    run(backend, 0, 3, []);
    backend.submit(
      seated(3, { x: OUTSIDE.x, z: OUTSIDE.z, heading: Math.PI, speed: 30 }, { reach: 2.8 }, [
        { slot: 1, x: INSIDE.x, z: INSIDE.z, flags: VisFlag.Target },
      ]),
    );
    const northWall = INSIDE.z + 2.2;
    for (const index of [Viewpoint.North, Viewpoint.East, Viewpoint.South, Viewpoint.West]) {
      expect(viewpoint(backend, 0, index).z).toBeGreaterThan(northWall);
    }
    expect(state(backend, 0, 1) & VisBit.Los).toBe(0);
  });

  it('der Blick (yaw) verschiebt nur die Kamera b, nicht Kopf, d und die Punkte c', () => {
    const backend = inline({}, EXACT);
    const car = { x: 0, z: 100, heading: 0, speed: 10 };
    backend.submit(seated(0, car, { yaw: 0 }));
    const before = Array.from({ length: VIEWPOINTS }, (_, i) => viewpoint(backend, 0, i));
    // Die Punkte werden erst gerechnet, wenn ein Paar sie braucht: einige Durchläufe abwarten.
    for (let tick = 1; tick <= 12; tick++) backend.submit(seated(tick, car, { yaw: 16384 }));
    const after = Array.from({ length: VIEWPOINTS }, (_, i) => viewpoint(backend, 0, i));
    for (let index = 0; index < VIEWPOINTS; index++) {
      if (index === Viewpoint.Camera) expect(after[index]).not.toEqual(before[index]);
      else expect(after[index]).toEqual(before[index]);
    }
  });
});
