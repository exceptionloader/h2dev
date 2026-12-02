import {
  EntityFlag,
  Faction,
  PITCH_LIMIT,
  PlayerStatus,
  TICK_MS,
  packLook,
  type PlayerEntity,
} from '@heatrush/protocol';
import { describe, expect, it } from 'vitest';
import { INTERPOLATION_DELAY_MS, SnapshotInterpolator } from '../src/index';

const entity = (overrides: Partial<PlayerEntity> = {}): PlayerEntity => ({
  id: 1,
  x: 0,
  y: 0,
  z: 0,
  yaw: 0,
  pitch: 0,
  flags: EntityFlag.Grounded,
  status: PlayerStatus.Alive,
  look: packLook(0, Faction.Crew),
  ...overrides,
});

/** Snapshots ohne Laufzeit: Tick t kommt zum Zeitpunkt t * TICK_MS an. */
function filled(ticks: readonly number[]): SnapshotInterpolator {
  const interpolator = new SnapshotInterpolator();
  for (const tick of ticks) interpolator.push(tick, [entity({ x: tick })], tick * TICK_MS);
  return interpolator;
}

describe('Darstellungs-Tick', () => {
  it('ist unbekannt, solange kein Snapshot vorliegt', () => {
    const interpolator = new SnapshotInterpolator();
    expect(interpolator.renderTick(1000)).toBeNull();
    expect(interpolator.sample(1000)).toEqual([]);
  });

  it('liegt 100 ms (3 Ticks) hinter der geschätzten Server-Zeit', () => {
    expect(INTERPOLATION_DELAY_MS).toBe(100);
    const interpolator = filled([10, 11, 12, 13, 14, 15, 16]);
    expect(interpolator.estimateServerTick(16 * TICK_MS)).toBeCloseTo(16, 9);
    expect(interpolator.renderTick(16 * TICK_MS)).toBeCloseTo(13, 9);
    expect(interpolator.renderTick(16.5 * TICK_MS)).toBeCloseTo(13.5, 9);
  });

  it('bleibt innerhalb der gepufferten Snapshots', () => {
    const interpolator = filled([10, 12, 14]);
    // Gewünscht wäre Tick 8: Es gibt nichts Älteres als Tick 10.
    expect(interpolator.renderTick(11 * TICK_MS)).toBe(10);
    // Gewünscht wäre Tick 27: Es gibt nichts Neueres als Tick 14.
    expect(interpolator.renderTick(30 * TICK_MS)).toBe(14);
  });

  it('beschreibt genau die Stelle, an der sample() die Figuren zeigt', () => {
    const interpolator = filled([10, 12, 14, 16, 18]);
    // x ist in diesen Snapshots gleich dem Tick: Die dargestellte Position verrät den Tick.
    for (const now of [9, 11, 13.5, 16.25, 19, 20.75, 21, 25, 40]) {
      const nowMs = now * TICK_MS;
      const renderTick = interpolator.renderTick(nowMs)!;
      expect(interpolator.sample(nowMs)[0]!.x, String(now)).toBeCloseTo(renderTick, 6);
    }
  });

  it('richtet die Uhr am schnellsten Paket aus: Verspätete Snapshots verschieben sie nicht', () => {
    const interpolator = new SnapshotInterpolator();
    interpolator.push(10, [], 10 * TICK_MS);
    // 80 ms verspätet
    interpolator.push(12, [], 12 * TICK_MS + 80);
    interpolator.push(14, [], 14 * TICK_MS);
    expect(interpolator.renderTick(16 * TICK_MS)).toBeCloseTo(13, 9);
  });
});

describe('Interpolation der neuen Felder', () => {
  it('interpoliert den Blickwinkel in Protokoll-Einheiten und übernimmt Flags, Status und Aussehen', () => {
    const interpolator = new SnapshotInterpolator();
    interpolator.push(10, [entity({ pitch: -127 })], 10 * TICK_MS);
    interpolator.push(
      12,
      [
        entity({
          pitch: 127,
          flags: EntityFlag.Grounded | EntityFlag.Aiming,
          status: PlayerStatus.Cuffed,
          look: packLook(3, Faction.Police),
        }),
      ],
      12 * TICK_MS,
    );
    // Darstellungs-Tick 10,4: ein Fünftel des Wegs von -PITCH_LIMIT nach +PITCH_LIMIT
    const partial = interpolator.sample(13.4 * TICK_MS)[0]!;
    expect(partial.pitch).toBe(Math.round(-PITCH_LIMIT + 2 * PITCH_LIMIT * 0.2));
    expect(Number.isInteger(partial.pitch)).toBe(true);
    expect(partial.flags).toBe(EntityFlag.Grounded | EntityFlag.Aiming);
    expect(partial.status).toBe(PlayerStatus.Cuffed);
    expect(partial.look).toBe(packLook(3, Faction.Police));

    expect(interpolator.sample(14 * TICK_MS)[0]!.pitch).toBeCloseTo(0, 0);
    expect(interpolator.sample(20 * TICK_MS)[0]!.pitch).toBe(PITCH_LIMIT);
  });

  it('zeigt eine neu aufgetauchte Figur mit ihren Werten aus dem jüngeren Snapshot', () => {
    const interpolator = new SnapshotInterpolator();
    interpolator.push(10, [], 10 * TICK_MS);
    const fresh = entity({ id: 5, x: 3, pitch: 64, look: packLook(1, Faction.Police) });
    interpolator.push(12, [fresh], 12 * TICK_MS);
    expect(interpolator.sample(14 * TICK_MS)).toEqual([
      {
        id: 5,
        x: 3,
        y: 0,
        z: 0,
        yaw: 0,
        pitch: Math.round((64 * PITCH_LIMIT) / 127),
        flags: EntityFlag.Grounded,
        status: PlayerStatus.Alive,
        look: packLook(1, Faction.Police),
      },
    ]);
  });

  it('zeigt niemanden mehr, der im neuesten Snapshot fehlt', () => {
    const interpolator = new SnapshotInterpolator();
    interpolator.push(10, [entity()], 10 * TICK_MS);
    interpolator.push(12, [entity()], 12 * TICK_MS);
    interpolator.push(14, [], 14 * TICK_MS);
    expect(interpolator.sample(14 * TICK_MS)).toEqual([]);
  });
});
