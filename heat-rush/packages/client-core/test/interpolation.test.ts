import {
  Activity,
  EntityFlag,
  EntityKind,
  PITCH_LIMIT,
  PlayerStatus,
  TICK_MS,
  packLook,
  packPose,
  packYaw8,
  quantizePos,
  type EntityState,
} from '@heatrush/protocol';
import { describe, expect, it } from 'vitest';
import {
  INTERPOLATION_DELAY_MS,
  MAX_EXTRAPOLATION_MS,
  SnapshotInterpolator,
  TIER_DELAY_TICKS,
  type EntityUpdate,
} from '../src/index';

/** Aussehen: Waffe in der Hand und Outfit (ab 32 Uniform der Polizei). */
const look = (weapon: number, outfit: number): number =>
  packLook({ weapon, outfit, loot: 0, hot: false, heat: 0 });

/** Eine fremde Figur, wie ein Test sie beschreibt: in Metern und Protokoll-Winkeln. */
interface TestEntity {
  id: number;
  x: number;
  y: number;
  z: number;
  yaw: number;
  pitch: number;
  flags: number;
  status: PlayerStatus;
  look: number;
  tier: number;
}

const entity = (overrides: Partial<TestEntity> = {}): TestEntity => ({
  id: 1,
  x: 0,
  y: 0,
  z: 0,
  yaw: 0,
  pitch: 0,
  flags: EntityFlag.Grounded,
  status: PlayerStatus.Alive,
  look: look(1, 0),
  tier: 0,
  ...overrides,
});

function wire(value: TestEntity): EntityState {
  return {
    kind: EntityKind.Character,
    x: quantizePos(value.x),
    y: quantizePos(value.y),
    z: quantizePos(value.z),
    yaw: packYaw8(value.yaw),
    pose: packPose(value.pitch, value.flags, value.tier),
    status: value.status,
    look: value.look,
    activity: Activity.None,
    left: 0,
  };
}

const same = (a: EntityState, b: EntityState): boolean =>
  (Object.keys(a) as (keyof EntityState)[]).every((key) => a[key] === b[key]);

/**
 * Spielt den Server nach: Der Test nennt pro Snapshot alle Figuren, die der Client danach halten
 * soll. Gesendet wird wie auf der Leitung nur der Unterschied: Neue Figuren kommen als voller
 * Datensatz, geänderte als Delta, unveränderte gar nicht, fehlende werden entfernt.
 */
class Feed {
  readonly interpolator = new SnapshotInterpolator();
  private readonly held = new Map<number, EntityState>();

  /** @param delayMs Laufzeit dieses Snapshots (ohne Angabe kommt Tick t zum Zeitpunkt t * TICK_MS an) */
  push(tick: number, entities: readonly TestEntity[], delayMs = 0, full: number[] = []): this {
    const removed = [...this.held.keys()].filter((id) => !entities.some((e) => e.id === id));
    for (const id of removed) this.held.delete(id);
    const updated: EntityUpdate[] = [];
    for (const value of entities) {
      const state = wire(value);
      const before = this.held.get(value.id);
      const forced = full.includes(value.id);
      if (before && same(before, state) && !forced) continue;
      this.held.set(value.id, state);
      updated.push({ handle: value.id, state, full: before === undefined || forced });
    }
    this.interpolator.push(tick, removed, updated, tick * TICK_MS + delayMs);
    return this;
  }
}

/** Eine Figur, deren x in jedem Snapshot gleich dem Tick ist: Die Position verrät den Tick. */
function moving(ticks: readonly number[], tier = 0): SnapshotInterpolator {
  const feed = new Feed();
  for (const tick of ticks) feed.push(tick, [entity({ x: tick, tier })]);
  return feed.interpolator;
}

describe('Darstellungs-Tick', () => {
  it('ist unbekannt, solange kein Snapshot vorliegt', () => {
    const interpolator = new SnapshotInterpolator();
    expect(interpolator.renderTick(1000)).toBeNull();
    expect(interpolator.sample(1000)).toEqual([]);
  });

  it('liegt 100 ms (3 Ticks) hinter der geschätzten Server-Zeit', () => {
    expect(INTERPOLATION_DELAY_MS).toBe(100);
    const interpolator = moving([10, 11, 12, 13, 14, 15, 16]);
    expect(interpolator.estimateServerTick(16 * TICK_MS)).toBeCloseTo(16, 9);
    expect(interpolator.renderTick(16 * TICK_MS)).toBeCloseTo(13, 9);
    expect(interpolator.renderTick(16.5 * TICK_MS)).toBeCloseTo(13.5, 9);
  });

  it('bleibt beim ältesten Snapshot und geht höchstens 100 ms über den neuesten hinaus', () => {
    expect(MAX_EXTRAPOLATION_MS).toBe(100);
    const interpolator = moving([10, 12, 14]);
    // Gewünscht wäre Tick 8: Es gibt nichts Älteres als Tick 10.
    expect(interpolator.renderTick(11 * TICK_MS)).toBe(10);
    // Gewünscht wäre Tick 27: Über Tick 14 plus 3 Ticks rät der Client nicht hinaus.
    expect(interpolator.renderTick(30 * TICK_MS)).toBeCloseTo(17, 9);
  });

  it('beschreibt genau die Stelle, an der sample() eine bewegte Figur zeigt', () => {
    const interpolator = moving([10, 12, 14, 16, 18]);
    for (const now of [9, 11, 13.5, 16.25, 19, 20.75, 21, 22.5, 25, 40]) {
      const nowMs = now * TICK_MS;
      const renderTick = interpolator.renderTick(nowMs)!;
      expect(interpolator.sample(nowMs)[0]!.x, String(now)).toBeCloseTo(renderTick, 6);
    }
  });

  it('richtet die Uhr am schnellsten Paket aus: Verspätete Snapshots verschieben sie nicht', () => {
    const feed = new Feed();
    feed.push(10, []);
    // 80 ms verspätet
    feed.push(12, [], 80);
    feed.push(14, []);
    expect(feed.interpolator.renderTick(16 * TICK_MS)).toBeCloseTo(13, 9);
  });

  it('nimmt keinen Snapshot an, der nicht neuer ist als der letzte', () => {
    const feed = new Feed();
    feed.push(10, [entity({ x: 1 })]);
    feed.push(12, [entity({ x: 2 })]);
    feed.interpolator.push(11, [1], [], 11 * TICK_MS);
    expect(feed.interpolator.sample(20 * TICK_MS)).toHaveLength(1);
  });
});

describe('Interpolation der Felder', () => {
  it('interpoliert den Blickwinkel in Protokoll-Einheiten und übernimmt Flags, Status und Aussehen', () => {
    const feed = new Feed();
    feed.push(10, [entity({ pitch: -PITCH_LIMIT })]);
    feed.push(12, [
      entity({
        pitch: PITCH_LIMIT,
        flags: EntityFlag.Grounded | EntityFlag.Aiming,
        status: PlayerStatus.Cuffed,
        look: look(4, 33),
      }),
    ]);
    const interpolator = feed.interpolator;
    // Darstellungs-Tick 10,4: ein Fünftel des Wegs von -PITCH_LIMIT nach +PITCH_LIMIT
    const partial = interpolator.sample(13.4 * TICK_MS)[0]!;
    expect(partial.pitch).toBe(Math.round(-PITCH_LIMIT + 2 * PITCH_LIMIT * 0.2));
    expect(Number.isInteger(partial.pitch)).toBe(true);
    expect(partial.flags).toBe(EntityFlag.Grounded | EntityFlag.Aiming);
    expect(partial.status).toBe(PlayerStatus.Cuffed);
    expect(partial.look).toBe(look(4, 33));

    expect(interpolator.sample(14 * TICK_MS)[0]!.pitch).toBeCloseTo(0, 0);
    expect(interpolator.sample(20 * TICK_MS)[0]!.pitch).toBe(PITCH_LIMIT);
  });

  it('dreht den Blick auf dem kürzeren Weg über die Null hinweg', () => {
    const feed = new Feed();
    feed.push(10, [entity({ yaw: 0xff00 })]);
    feed.push(12, [entity({ yaw: 0x0100 })]);
    const half = feed.interpolator.sample(14 * TICK_MS)[0]!;
    expect(half.yaw).toBe(0);
  });
});

describe('Erscheinen und Verschwinden (Prompt 8.2)', () => {
  it('zeigt eine neu aufgetauchte Figur sofort an ihrem Ort, ohne die Verzögerung abzuwarten', () => {
    const feed = new Feed();
    for (let tick = 10; tick <= 19; tick++) feed.push(tick, []);
    // Der Blick vertikal kommt in 16 Stufen an: 4/7 des Wegs nach oben ist eine davon.
    const pitch = Math.round((4 * PITCH_LIMIT) / 7);
    const fresh = entity({ id: 5, x: 3, yaw: 16384, pitch, look: look(2, 32) });
    feed.push(20, [fresh]);
    // Derselbe Augenblick, in dem der Snapshot ankommt: Dargestellt wird sonst Tick 17, zu
    // dem es die Figur für diesen Client noch gar nicht gab.
    expect(feed.interpolator.renderTick(20 * TICK_MS)).toBeCloseTo(17, 9);
    expect(feed.interpolator.sample(20 * TICK_MS)).toEqual([
      {
        id: 5,
        x: 3,
        y: 0,
        z: 0,
        yaw: 16384,
        pitch,
        flags: EntityFlag.Grounded,
        status: PlayerStatus.Alive,
        look: look(2, 32),
        activity: Activity.None,
        left: 0,
        tier: 0,
      },
    ]);
    // Sie läuft weiter: Bis die Darstellung ihren ersten Stand erreicht hat, steht sie dort,
    // danach folgt sie ihren Ständen wie jede andere.
    feed.push(21, [{ ...fresh, x: 3.2 }]);
    feed.push(22, [{ ...fresh, x: 3.4 }]);
    feed.push(23, [{ ...fresh, x: 3.6 }]);
    feed.push(24, [{ ...fresh, x: 3.8 }]);
    expect(feed.interpolator.sample(22 * TICK_MS)[0]!.x).toBe(3);
    expect(feed.interpolator.sample(24.5 * TICK_MS)[0]!.x).toBeCloseTo(3.3, 1);
  });

  it('zeigt niemanden mehr, den der Server entfernt hat: kein Nachbild', () => {
    const feed = new Feed();
    feed.push(10, [entity()]);
    feed.push(12, [entity({ x: 1 })]);
    feed.push(14, []);
    // Der Darstellungs-Tick liegt noch bei 11, also bei Ständen, in denen es die Figur gab.
    expect(feed.interpolator.sample(14 * TICK_MS)).toEqual([]);
  });

  it('lässt eine Figur nach einem vollen Datensatz nicht vom alten Ort herübergleiten', () => {
    const feed = new Feed();
    for (let tick = 10; tick <= 14; tick++) feed.push(tick, [entity({ x: tick })]);
    // Respawn am anderen Ende der Karte: Der Server schickt einen vollen Datensatz.
    feed.push(15, [entity({ x: 200 })], 0, [1]);
    expect(feed.interpolator.sample(15 * TICK_MS)[0]!.x).toBe(200);
    expect(feed.interpolator.sample(16.5 * TICK_MS)[0]!.x).toBe(200);
  });
});

describe('Stände pro Figur (Delta-Snapshots)', () => {
  it('behält eine Figur, zu der kein Datensatz kommt, an ihrem Ort', () => {
    const feed = new Feed();
    feed.push(10, [entity({ x: 4 }), entity({ id: 2, x: 9 })]);
    // 60 Snapshots, in denen sich nur die zweite Figur bewegt.
    for (let tick = 11; tick <= 70; tick++) {
      feed.push(tick, [entity({ x: 4 }), entity({ id: 2, x: 9 + (tick - 10) * 0.2 })]);
    }
    const shown = feed.interpolator.sample(70 * TICK_MS);
    expect(shown.find((e) => e.id === 1)!.x).toBe(4);
    expect(shown.find((e) => e.id === 2)!.x).toBeCloseTo(9 + 57 * 0.2, 1);
  });

  it('interpoliert eine Figur der Stufe 1 gleichmäßig, obwohl sie nur jeden zweiten Tick kommt', () => {
    const feed = new Feed();
    for (let tick = 10; tick <= 30; tick++) {
      // Die nahe Figur kommt jeden Tick, die ferne nur in geraden.
      const far = tick % 2 === 0 ? tick : tick - 1;
      feed.push(tick, [entity({ x: tick }), entity({ id: 2, x: far, tier: 1 })]);
    }
    for (const now of [27, 27.25, 27.5, 28, 28.75, 29.5]) {
      const far = feed.interpolator.sample(now * TICK_MS).find((e) => e.id === 2)!;
      expect(far.x, String(now)).toBeCloseTo(now - 3, 5);
      expect(far.tier).toBe(1);
    }
  });

  it('lässt eine Figur nach langem Stillstand erst im letzten Intervall loslaufen, nicht vorher kriechen', () => {
    const feed = new Feed();
    feed.push(10, [entity({ x: 0 })]);
    for (let tick = 11; tick <= 40; tick++) feed.push(tick, [entity({ x: 0 })]);
    // Sie läuft in Tick 41 los: Für den Client liegen 31 Ticks zwischen den beiden Ständen.
    feed.push(41, [entity({ x: 0.5 })]);
    for (let tick = 42; tick <= 46; tick++) feed.push(tick, [entity({ x: 0.5 })]);
    const xAt = (now: number): number => feed.interpolator.sample(now * TICK_MS)[0]!.x;
    // Darstellung bei Tick 39 und 40: Sie steht noch.
    expect(xAt(42)).toBe(0);
    expect(xAt(43)).toBe(0);
    // Zwischen Tick 40 und 41 legt sie den Weg zurück.
    expect(xAt(43.5)).toBeCloseTo(0.25, 2);
    expect(xAt(44)).toBeCloseTo(0.5, 5);
  });

  it('zeigt Figuren der langsamen Stufen mit zwei eigenen Sende-Intervallen Verzögerung', () => {
    expect(TIER_DELAY_TICKS).toEqual([3, 3, 6, 12]);
    const feed = new Feed();
    for (let tick = 10; tick <= 60; tick++) {
      feed.push(tick, [
        entity({ id: 1, x: tick, tier: 0 }),
        entity({ id: 2, x: tick % 2 === 0 ? tick : tick - 1, tier: 1 }),
        entity({ id: 3, x: tick - (tick % 3), tier: 2 }),
        entity({ id: 4, x: tick - (tick % 6), tier: 3 }),
      ]);
    }
    const shown = feed.interpolator.sample(60 * TICK_MS);
    const xOf = (id: number): number => shown.find((e) => e.id === id)!.x;
    expect(xOf(1)).toBeCloseTo(57, 5);
    expect(xOf(2)).toBeCloseTo(57, 5);
    expect(xOf(3)).toBeCloseTo(54, 5);
    expect(xOf(4)).toBeCloseTo(48, 5);
  });
});

describe('Fehlende Daten (Prompt Kapitel 9)', () => {
  it('lässt eine bewegte Figur höchstens 100 ms geradeaus weiterlaufen und friert sie dann ein', () => {
    const interpolator = moving([10, 11, 12, 13, 14, 15, 16]);
    const xAt = (now: number): number => interpolator.sample(now * TICK_MS)[0]!.x;
    // Bis zum neuesten Stand wird interpoliert.
    expect(xAt(19)).toBeCloseTo(16, 5);
    // Danach fehlen Snapshots: Die Figur läuft mit ihrem letzten Tempo weiter ...
    expect(xAt(20)).toBeCloseTo(17, 5);
    expect(xAt(21.5)).toBeCloseTo(18.5, 5);
    expect(xAt(22)).toBeCloseTo(19, 5);
    // ... aber nie weiter als 3 Ticks über den letzten Stand hinaus.
    expect(xAt(23)).toBeCloseTo(19, 5);
    expect(xAt(90)).toBeCloseTo(19, 5);
  });

  it('bewegt eine Figur nicht weiter, die vor dem Aussetzer schon stand', () => {
    const feed = new Feed();
    for (let tick = 10; tick <= 14; tick++) feed.push(tick, [entity({ x: tick })]);
    // Sie bleibt stehen: Die nächsten Snapshots nennen sie nicht mehr.
    for (let tick = 15; tick <= 20; tick++) feed.push(tick, [entity({ x: 14 })]);
    expect(feed.interpolator.sample(25 * TICK_MS)[0]!.x).toBe(14);
    expect(feed.interpolator.sample(60 * TICK_MS)[0]!.x).toBe(14);
  });

  it('findet nach dem Aussetzer zurück auf die Stände des Servers', () => {
    const feed = new Feed();
    for (let tick = 10; tick <= 16; tick++) feed.push(tick, [entity({ x: tick })]);
    expect(feed.interpolator.sample(22 * TICK_MS)[0]!.x).toBeCloseTo(19, 5);
    // Der Stau löst sich: Alle fehlenden Snapshots kommen auf einmal.
    for (let tick = 17; tick <= 22; tick++) {
      feed.interpolator.push(
        tick,
        [],
        [{ handle: 1, state: wire(entity({ x: tick })), full: false }],
        22 * TICK_MS,
      );
    }
    expect(feed.interpolator.sample(22 * TICK_MS)[0]!.x).toBeCloseTo(19, 5);
    expect(feed.interpolator.sample(23 * TICK_MS)[0]!.x).toBeCloseTo(20, 5);
  });
});
