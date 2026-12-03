import { MemoryShotSink, type ShotRecord } from '@heatrush/anticheat';
import { Button, EventType, TICK_MS, type ShotEvent } from '@heatrush/protocol';
import {
  CAMERA,
  WEAPONS,
  WeaponId,
  applyAngles,
  cameraPosition,
  recoilOffset,
  type SimWorld,
  type Vec3,
} from '@heatrush/sim';
import { afterEach, describe, expect, it } from 'vitest';
import {
  ackRegression,
  anglesTo,
  backtrack,
  fakeLatency,
  type Angles,
  type CombatAttack,
} from '@heatrush/redteam';
import { SeededRandom, type Player } from '../src/index';
import { MAX_REWIND_TICKS, type CombatSystem } from '../src/systems/combat';
import { createHarness, type FakeConnection, type Harness } from './helpers';

type Fields = NonNullable<Parameters<Harness['input']>[1]>;

const NORTH = 0;
const SOUTH = 32768;
const CHEST = 1.2;

let h: Harness | undefined;
afterEach(() => {
  h?.dispose();
  h = undefined;
});

function at(feet: Vec3, height: number): Vec3 {
  return { x: feet.x, y: feet.y + height, z: feet.z };
}

/** Winkel, mit denen das Fadenkreuz der Server-Kamera genau auf point zeigt. */
function aimAt(sim: SimWorld, feet: Vec3, point: Vec3): Angles {
  let angles = anglesTo(at(feet, CAMERA.pivotHeight), point);
  for (let i = 0; i < 8; i++) {
    angles = anglesTo(cameraPosition(sim, feet, angles.yaw, angles.pitch, false), point);
  }
  return angles;
}

function place(player: Player, x: number, z: number): void {
  player.state = { x, y: 0.05, z, vx: 0, vy: 0, vz: 0, flags: 0 };
}

interface Setup {
  h: Harness;
  combat: CombatSystem;
  shots: MemoryShotSink;
  shooterConn: FakeConnection;
  targetConn: FakeConnection;
  shooter: Player;
  target: Player;
}

/**
 * Schütze bei (40, 15) mit Blick nach Norden, Ziel (gleiche Crew, nimmt keinen Schaden). Seit M4
 * fängt nur die eigene Crew die Kugel ab, Räuber fremder Crews ließe sie durchfliegen.
 */
async function setup(seed: number, targetX: number): Promise<Setup> {
  h = await createHarness({ random: new SeededRandom(seed) });
  const combat = h.system<CombatSystem>('combat');
  const shots = new MemoryShotSink();
  combat.setShotSink(shots);
  const shooterConn = h.join('shooter', 'shooter', { side: 'crew', party: 1 });
  const targetConn = h.join('target', 'target', { side: 'crew', party: 1 });
  const shooter = h.player('shooter');
  const target = h.player('target');
  place(shooter, 40, 15);
  place(target, targetX, 25);
  return { h, combat, shots, shooterConn, targetConn, shooter, target };
}

describe('Abnahme M2 (1): Rückstoß ist Teil des Schusses', () => {
  const smg = WEAPONS[WeaponId.Smg];
  const SHOTS = 2000;

  /**
   * 2.000 Schüsse Dauerfeuer mit der Maschinenpistole auf ein festes Ziel in 10 m. Der Client
   * zielt mit der Maus immer auf dieselbe Stelle und gleicht den Rückstoß nicht aus. showKick:
   * Er zeigt den Kick an (Kamera = Mausblick + recoilOffset aus dem eigenen Zustand), sonst
   * ignoriert er ihn ("No Recoil"-Cheat im Client).
   */
  async function burstFire(showKick: boolean) {
    const s = await setup(0xc0ffee, 40);
    const aim = (() => {
      s.h.ticks(20, () => {
        s.h.input(s.shooterConn, { slot: 1 });
        s.h.input(s.targetConn, { yaw: SOUTH });
      });
      return aimAt(s.h.sim, s.shooter.state, at(s.target.state, CHEST));
    })();
    let kicked = 0;
    while (s.shots.shots.length < SHOTS) {
      s.h.ticks(1, () => {
        if (showKick) {
          // Die Kamera zeigt Mausblick + Kick. Gesendet wird trotzdem nur, was die Maus sagt.
          const kick = recoilOffset(smg, s.shooterConn.lastSnapshot()!.self.burst);
          const camera = applyAngles(aim.yaw, aim.pitch, kick.yaw, kick.pitch);
          if (camera.pitch !== aim.pitch) kicked++;
        }
        s.h.input(s.shooterConn, { ...aim, slot: 1, buttons: Button.Fire });
        s.h.input(s.targetConn, { yaw: SOUTH });
      });
      // Nur damit 2.000 Schüsse zusammenkommen: Die Reserve reicht sonst für 150.
      const ammo = s.shooter.comp.combat.slots[1]!;
      if (ammo.reserve < smg.magazine) ammo.reserve = smg.reserve;
    }
    const records = s.shots.shots.slice(0, SHOTS);
    const events = s.shooterConn
      .events()
      .flatMap((message) => message.events)
      .filter((event): event is ShotEvent => event.type === EventType.Shot)
      .slice(0, SHOTS);
    s.h.dispose();
    h = undefined;
    return { records, events, kicked };
  }

  it('ergibt mit und ohne angezeigten Kick dieselbe Trefferverteilung (2.000 Schüsse)', async () => {
    const withKick = await burstFire(true);
    const withoutKick = await burstFire(false);
    expect(withKick.kicked).toBeGreaterThan(1000);
    expect(withoutKick.kicked).toBe(0);

    const outcome = (shot: ShotRecord) => `${shot.burst}:${shot.zone}:${shot.distance.toFixed(5)}`;
    expect(withKick.records.map(outcome)).toEqual(withoutKick.records.map(outcome));
    const histogram = (records: readonly ShotRecord[]) => {
      const counts = [0, 0, 0, 0];
      for (const shot of records) counts[shot.zone]!++;
      return counts;
    };
    const counts = histogram(withKick.records);
    expect(histogram(withoutKick.records)).toEqual(counts);
    expect(withKick.events.map((e) => [e.ex, e.ey, e.ez, e.impact])).toEqual(
      withoutKick.events.map((e) => [e.ex, e.ey, e.ez, e.impact]),
    );
    console.log(
      `Rückstoß, 2.000 Schüsse: Kopf ${counts[1]}, Rumpf ${counts[2]}, Beine ${counts[3]}, vorbei ${counts[0]}`,
    );

    // Der Rückstoß wirkt auf dem Server: Späte Schüsse eines Feuerstoßes gehen höher und
    // treffen seltener als die ersten. Wer den Kick nur nicht anzeigt, gewinnt nichts.
    const elevation = (event: ShotEvent) =>
      Math.atan2(event.ey - event.oy, Math.hypot(event.ex - event.ox, event.ez - event.oz));
    const early = withKick.records.flatMap((shot, i) => (shot.burst <= 1 ? [i] : []));
    const late = withKick.records.flatMap((shot, i) => (shot.burst >= 15 ? [i] : []));
    expect(early.length).toBeGreaterThan(100);
    expect(late.length).toBeGreaterThan(100);
    const mean = (indices: number[], f: (i: number) => number) =>
      indices.reduce((sum, i) => sum + f(i), 0) / indices.length;
    const elevationOf = (i: number) => elevation(withKick.events[i]!);
    expect(mean(late, elevationOf) - mean(early, elevationOf)).toBeGreaterThan(0.1);
    const hitRate = (indices: number[]) =>
      indices.filter((i) => withKick.records[i]!.zone !== 0).length / indices.length;
    expect(hitRate(early)).toBeGreaterThan(0.9);
    expect(hitRate(late)).toBeLessThan(0.2);
  }, 60_000);
});

describe('Abnahme M2 (2): Lag Compensation', () => {
  /**
   * Ziel läuft quer (seitwärts, 4,5 m/s). Der Schütze sieht es mit der Verzögerung seiner
   * Leitung und zielt genau auf die dargestellte Position. rtt: Umlaufzeit, als zusätzliches
   * Alter der Bestätigung. attack: feindlicher Client statt eines ehrlichen.
   */
  async function strafeShot(options: {
    rttMs: number;
    viewDelay?: number;
    attack?: CombatAttack;
    /** Der Angriff verfälscht die Bestätigung in jedem Frame, nicht nur im Frame des Schusses. */
    steady?: boolean;
    /** Worauf der Schütze zielt, in Ticks vor dem Schuss-Tick (Standard: was er sieht). */
    aimTick?: (shotTick: number, ackTick: number) => number;
  }) {
    const s = await setup(0x1a6, 47);
    const lag = Math.round(options.rttMs / TICK_MS);
    const viewDelay = options.viewDelay ?? 48;
    const positions = new Map<number, Vec3>();
    const positionAt = (tick: number): Vec3 => {
      const t0 = Math.floor(tick);
      const a = positions.get(t0)!;
      const b = positions.get(t0 + 1) ?? a;
      const f = tick - t0;
      return { x: a.x + (b.x - a.x) * f, y: a.y + (b.y - a.y) * f, z: a.z + (b.z - a.z) * f };
    };
    const step = (fields: Fields) => {
      s.h.ticks(1, () => {
        s.h.input(s.targetConn, { yaw: SOUTH, moveX: 127 });
        const honestAck = Math.max(0, s.h.world.tick - lag);
        const ackTick =
          options.steady && options.attack
            ? (options.attack.frame({ frame: 0, ackTick: honestAck, aim: { yaw: NORTH, pitch: 0 } })
                .ackTick ?? honestAck)
            : honestAck;
        s.h.input(s.shooterConn, { yaw: NORTH, viewDelay, ackTick, ...fields });
      });
      positions.set(s.h.world.tick, { ...s.target.state });
    };
    for (let i = 0; i < 45; i++) step({});

    // Der Schuss: Eingabe für den Tick in 3 Ticks, mit der Bestätigung von vor `lag` Ticks.
    const now = s.h.world.tick;
    const shotTick = now + 3;
    const ackTick = now - lag;
    const seenTick = options.aimTick
      ? options.aimTick(shotTick, ackTick)
      : ackTick - viewDelay / 16;
    const aim = aimAt(s.h.sim, s.shooter.state, at(positionAt(seenTick), CHEST));
    const fields: Fields = options.attack
      ? options.attack.frame({ frame: 0, ackTick, aim })
      : { ...aim, buttons: Button.Fire };
    step(fields);
    for (let i = 0; i < 5; i++) step({ ...aim });

    expect(s.shots.shots).toHaveLength(1);
    const shot = s.shots.shots[0]!;
    expect(shot.tick).toBe(shotTick);
    // Das Ziel läuft wirklich: In 12 Ticks legt es mehr als eine Körperbreite zurück.
    expect(Math.abs(positionAt(shotTick).x - positionAt(shotTick - 12).x)).toBeGreaterThan(1.5);
    const result = {
      hit: shot.zone !== 0,
      shot,
      shotTick,
      ackTick,
      // Nur die Richtung "älter als erlaubt" ist das Signal für M7 (Backtracking).
      backtracks: s.combat.viewTickBacktracks,
      own: s.shooter.comp.combat.viewTickBacktracks,
      ahead: s.combat.viewTickAhead,
      regressions: s.shooter.ackRegressions,
      violations: s.h.telemetry.violations().length,
      kicked: s.shooterConn.closed,
    };
    s.h.dispose();
    h = undefined;
    return result;
  }

  it('trifft bei 0, 100 und 200 ms RTT die Position, die der Schütze gesehen hat', async () => {
    for (const rttMs of [0, 100, 200]) {
      const result = await strafeShot({ rttMs });
      expect(result.hit, `${rttMs} ms`).toBe(true);
      // Sicht-Tick = Bestätigung − 3: genau, was der Client dargestellt hat.
      expect(result.shot.viewTick).toBe(result.ackTick - 3);
      expect(result.shot.tick - result.shot.viewTick).toBeLessThanOrEqual(MAX_REWIND_TICKS);
      expect(result.backtracks).toBe(0);
      expect(result.ahead).toBe(0);
      expect(result.regressions).toBe(0);
      // Der Datensatz nennt die Bestätigung, mit der der Server gerechnet hat.
      expect(result.shot.ackTick).toBe(result.ackTick);
      expect(result.shot.ackRegressions).toBe(0);
    }
  });

  it('trifft bei 400 ms RTT nicht mehr: höchstens 12 Ticks zurück, wer mehr Latenz hat, hält vor', async () => {
    const result = await strafeShot({ rttMs: 400 });
    expect(result.hit).toBe(false);
    expect(result.shot.viewTick).toBe(result.shotTick - MAX_REWIND_TICKS);
    // Ehrliche Meldung, nur zu alt: Das ist kein Backtracking-Signal.
    expect(result.backtracks).toBe(0);
    // Wer auf die Position vor 12 Ticks zielt (vorhält), trifft auch mit 400 ms.
    const leading = await strafeShot({
      rttMs: 400,
      aimTick: (shotTick) => shotTick - MAX_REWIND_TICKS,
    });
    expect(leading.hit).toBe(true);
  });

  it('übernimmt eine gemeldete Verzögerung bis 1 Tick neben dem Server-Wert, auch zwischen zwei Ticks', async () => {
    const result = await strafeShot({ rttMs: 100, viewDelay: 40 });
    expect(result.hit).toBe(true);
    expect(result.shot.viewTick).toBe(result.ackTick - 2.5);
    expect(result.shot.reportedViewTick).toBe(result.ackTick - 2.5);
    expect(result.backtracks).toBe(0);
    expect(result.ahead).toBe(0);
  });

  it('klemmt einen zu neu gemeldeten Sicht-Tick auf 1 Tick neben dem Server-Wert, trifft und zählt ihn nicht als Backtracking', async () => {
    // Auf einer unruhigen Leitung stellt ein ehrlicher Client andere kurz mit weniger als
    // 2 Ticks Verzögerung dar. Der Server-Wert läge dann bis zu 2,5 Ticks hinter dem Bild des
    // Spielers (0,38 m bei einem quer laufenden Ziel): Der Schuss ginge vorbei.
    const result = await strafeShot({ rttMs: 100, viewDelay: 8 });
    expect(result.shot.reportedViewTick).toBe(result.ackTick - 0.5);
    expect(result.shot.viewTick).toBe(result.ackTick - 2);
    expect(result.hit).toBe(true);
    expect(result.backtracks).toBe(0);
    expect(result.ahead).toBe(1);
    expect(result.violations).toBe(0);
  });

  it('gibt einem Backtracking-Client höchstens 1 Tick mehr als den Server-Wert und zählt die Abweichung', async () => {
    const attack = backtrack(255);
    const result = await strafeShot({ rttMs: 0, viewDelay: 255, attack });
    expect(result.hit).toBe(false);
    // Geklemmt auf Server-Wert − 1: mehr, als jeder Client ohnehin melden darf, gibt es nicht.
    expect(result.shot.viewTick).toBe(result.ackTick - 4);
    expect(result.shot.reportedViewTick).toBe(result.ackTick - 255 / 16);
    expect(result.backtracks).toBe(1);
    expect(result.own).toBe(1);
    expect(result.ahead).toBe(0);
  });

  it('lässt keinen Client pro Schuss eine ältere Bestätigung wählen: Der Sicht-Tick bleibt bei der höchsten Bestätigung − 3', async () => {
    // Der Angreifer bestätigt ehrlich (keine messbare Latenz) und nur im Frame des Schusses
    // einen 6 Ticks älteren Snapshot. Er zielt auf die Position von damals.
    const aimTick = (_shotTick: number, ackTick: number): number => ackTick - 6 - 3;
    const result = await strafeShot({ rttMs: 0, attack: ackRegression(6), aimTick });
    expect(result.hit).toBe(false);
    // Die höchste Bestätigung der Verbindung stammt aus dem Frame davor (1 Tick älter als die
    // ehrliche dieses Frames). Mehr als diesen einen Tick holt das Zurückhalten nicht heraus.
    const highestAck = result.ackTick - 1;
    expect(result.shot.ackTick).toBe(highestAck);
    expect(result.shot.viewTick).toBe(highestAck - 3);
    expect(result.shot.reportedViewTick).toBe(highestAck - 3);
    // Gezählt, aber kein Verstoß und keine Trennung: ein Signal für M7.
    expect(result.regressions).toBe(1);
    expect(result.shot.ackRegressions).toBe(1);
    expect(result.violations).toBe(0);
    expect(result.kicked).toBe(false);
    // Ein ehrlicher Client mit demselben Zielpunkt schießt genauso vorbei, nur ungezählt.
    const honest = await strafeShot({ rttMs: 0, aimTick });
    expect(honest.hit).toBe(false);
    expect(honest.shot.viewTick).toBe(honest.ackTick - 3);
    expect(honest.regressions).toBe(0);
  });

  it('deckelt vorgetäuschte Latenz bei 12 Ticks', async () => {
    // Bestätigt in jedem Frame einen 30 Ticks älteren Snapshot (wie eine sehr langsame Leitung)
    // und zielt auf die Position von damals.
    const attack = fakeLatency(30);
    const result = await strafeShot({
      rttMs: 0,
      attack,
      steady: true,
      aimTick: (_shotTick, ackTick) => ackTick - 30 - 3,
    });
    expect(result.hit).toBe(false);
    expect(result.shot.viewTick).toBe(result.shotTick - MAX_REWIND_TICKS);
    // Gleichmäßig alt ist keine rückwärts laufende Bestätigung. Die vorgetäuschte Latenz steht
    // im Datensatz: Die Bestätigung des Schusses ist 30 Ticks älter als bei einem ehrlichen.
    expect(result.regressions).toBe(0);
    expect(result.shot.ackTick).toBe(result.ackTick - 30);
  });
});
