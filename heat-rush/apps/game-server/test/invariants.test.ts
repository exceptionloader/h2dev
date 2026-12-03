import { FOGTEST_LEVEL } from '@heatrush/content';
import { ArrestKind, Button, HidePhase, PlayerStatus, type InputMessage } from '@heatrush/protocol';
import { anglesTo, type Angles } from '@heatrush/redteam';
import { CAMERA, CHEST_HEIGHT, cameraPosition, inSlit } from '@heatrush/sim';
import { describe, expect, it } from 'vitest';
import {
  CUFF_HOLD_TICKS,
  JAIL_TICKS,
  RESPAWN_WAIT_TICKS,
  type EnvSystem,
  type HideSystem,
  type InteractSystem,
  type InterestSystem,
  type LifecycleSystem,
  type Player,
  type HeatSystem,
} from '../src/index';
import { createHarness, type FakeConnection, type Harness } from './helpers';

/**
 * Invarianten aus Prompt 8.14 und 8.4 (docs/design/M3.md 8.3 Punkt 4): Zwei Figuren durchlaufen
 * alles, wobei eine Figur für andere verschwinden darf: um die Ecke gehen, verstecken, sterben,
 * wieder einsteigen, Verhaftung mit Zelle, Abbruch der Verbindung. Nach JEDEM Tick gilt:
 *
 * 1. Jede Figur, die wirken kann, steht bei jedem Spieler mit freier Sicht auf sie im
 *    Interest-Set. Niemand kann handeln und zugleich für einen Betrachter mit Sicht fehlen.
 * 2. Wer Schaden nimmt, bekommt den Schützen im selben Snapshot. Der Wächter
 *    invisible_damage_total bleibt 0.
 *
 * "Freie Sicht" rechnet der Test selbst mit einem Strahl von Kopf zu Kopf, unabhängig von der
 * Sichtbarkeitsberechnung des Servers.
 */
type Fields = Partial<Omit<InputMessage, 'type'>>;

const UNITS_PER_RADIAN = 32768 / Math.PI;
/** Kiste an der freien Achse: Front und Schlitz zeigen nach Osten. */
const CRATE = FOGTEST_LEVEL.hideSpots!.find(
  (spot) => spot.kind === 'crate' && spot.anchor[0] === -6 && spot.anchor[2] === -20,
)!;

/** Freie Sicht von viewer auf target, mit einem eigenen Strahl gerechnet. */
function freeSight(h: Harness, viewer: Player, target: Player): boolean {
  const life = h.system<LifecycleSystem>('lifecycle');
  const hide = h.system<HideSystem>('hide');
  const env = h.system<EnvSystem>('env');
  if (!viewer.connected) return false;
  const status = life.statusOf(viewer);
  if (status === PlayerStatus.Dead || status === PlayerStatus.Jailed) return false;
  const to = { x: target.state.x, y: target.state.y + CAMERA.pivotHeight, z: target.state.z };
  let from = { x: viewer.state.x, y: viewer.state.y + CAMERA.pivotHeight, z: viewer.state.z };
  const spotId = hide.spotOf(viewer);
  if (spotId !== 0) {
    // Im Versteck: nur durch den Schlitz, und nur was im Kegel liegt.
    const spot = FOGTEST_LEVEL.hideSpots!.find((entry) => entry.id === spotId)!;
    to.y = target.state.y + CHEST_HEIGHT;
    if (!inSlit(spot, to)) return false;
    from = { x: spot.slit.origin[0], y: spot.slit.origin[1], z: spot.slit.origin[2] };
  } else if (viewer.detached) {
    return false;
  }
  const dx = to.x - from.x;
  const dy = to.y - from.y;
  const dz = to.z - from.z;
  const distance = Math.hypot(dx, dy, dz);
  if (distance > env.viewRange(target)) return false;
  return h.sim.raycast(from.x, from.y, from.z, dx, dy, dz, distance, 'sight') === null;
}

describe('Invarianten: wirken und unsichtbar sein schließen sich aus (Prompt 8.14)', () => {
  it('über verstecken, sterben, respawnen, Verhaftung und Reconnect, nach jedem Tick geprüft', async () => {
    const h = await createHarness({ level: FOGTEST_LEVEL });
    const life = h.system<LifecycleSystem>('lifecycle');
    const interest = h.system<InterestSystem>('interest');
    const interact = h.system<InteractSystem>('interact');
    const hide = h.system<HideSystem>('hide');
    let robberConn = h.join('robber', 'Räuber', { side: 'crew' });
    const copConn = h.join('cop', 'Polizist', { side: 'police' });
    const robber = h.player('robber');
    const cop = h.player('cop');
    const figures = [robber, cop];
    const connOf = (player: Player): FakeConnection => (player === robber ? robberConn : copConn);

    const place = (player: Player, x: number, z: number): void => {
      player.state = { x, y: 0.05, z, vx: 0, vy: 0, vz: 0, flags: 0 };
    };

    /** Kann die Figur gerade wirken (schießen, festnehmen, interagieren)? */
    const acts = (player: Player): boolean =>
      life.statusOf(player) === PlayerStatus.Alive && interact.canAct(player);

    const sees = (viewer: Player, target: Player): boolean => freeSight(h, viewer, target);

    const health = new Map<Player, number>(figures.map((player) => [player, 100]));
    const count = { checks: 0, withSight: 0, withoutSight: 0, damage: 0, lethal: 0 };
    let phase = 'Aufbau';
    let lastShooter: Player | null = null;

    const check = (): void => {
      const tick = h.shard.currentTick;
      for (const viewer of figures) {
        for (const target of figures) {
          if (viewer === target) continue;
          count.checks++;
          const handle = interest.handleOf(viewer, target);
          // Nie übertragen: Figuren, die absichtlich nicht in der Welt sind (8.4 Regel 1).
          if (target.detached) {
            expect(handle, `${phase}, Tick ${tick}: Figur außerhalb der Welt übertragen`).toBe(0);
          }
          if (!acts(target) || !sees(viewer, target)) {
            count.withoutSight++;
            continue;
          }
          count.withSight++;
          expect(
            handle,
            `${phase}, Tick ${tick}: ${target.uid} kann wirken und ${viewer.uid} hat Sicht, bekommt die Figur aber nicht`,
          ).not.toBe(0);
          // Und der Client hält sie wirklich, nicht nur das Interest-Set des Servers.
          const conn = connOf(viewer);
          if (conn.lastSnapshot()?.tick === tick) {
            expect(conn.entity(handle), `${phase}, Tick ${tick}: nicht im Client`).toBeDefined();
          }
        }
      }
      // Was ein Client hält, steht im Interest-Set: kein Nachbild.
      for (const viewer of figures) {
        const snapshot = connOf(viewer).lastSnapshot();
        if (!viewer.connected || snapshot?.tick !== tick) continue;
        const allowed = new Set(interest.view(viewer).entities.map((entry) => entry.handle));
        for (const entity of snapshot.entities) {
          expect(allowed.has(entity.id), `${phase}, Tick ${tick}: Nachbild`).toBe(true);
        }
      }
      // Schaden: Der Schütze steht im selben Tick beim Opfer.
      for (const victim of figures) {
        const now = victim.comp.life.health;
        const before = health.get(victim)!;
        health.set(victim, now);
        if (now >= before || !lastShooter || lastShooter === victim) continue;
        count.damage++;
        if (life.statusOf(victim) === PlayerStatus.Dead) {
          // Ein Toter bekommt keine Entität mehr (8.2 "Globale Kanäle"), auch nicht den Schützen.
          count.lethal++;
          continue;
        }
        expect(
          interest.handleOf(victim, lastShooter),
          `${phase}, Tick ${tick}: Schaden von einem nicht übertragenen Schützen`,
        ).not.toBe(0);
      }
    };

    /** Ein Tick mit je einer Eingabe pro verbundener Figur, danach die Prüfung. */
    const step = (robberInput: Fields = {}, copInput: Fields = {}): void => {
      const tick = h.shard.currentTick + 1;
      if (robber.connected) h.input(robberConn, { ...robberInput, tick });
      h.input(copConn, { ...copInput, tick });
      h.ticks(1);
      check();
    };
    const run = (ticks: number, robberInput: Fields = {}, copInput: Fields = {}): void => {
      for (let index = 0; index < ticks; index++) step(robberInput, copInput);
    };
    const toward = (player: Player, x: number, z: number, sprint = true): Fields => {
      const dx = x - player.state.x;
      const dz = z - player.state.z;
      if (Math.hypot(dx, dz) < 0.3) return {};
      return {
        yaw: Math.round(Math.atan2(dx, dz) * UNITS_PER_RADIAN) & 0xffff,
        moveZ: 127,
        buttons: sprint ? Button.Sprint : 0,
      };
    };
    const walk = (player: Player, x: number, z: number, other: Fields = {}): void => {
      for (let guard = 0; guard < 600; guard++) {
        if (Math.hypot(x - player.state.x, z - player.state.z) < 0.3) return;
        if (player === robber) step(toward(robber, x, z), other);
        else step(other, toward(cop, x, z));
      }
      throw new Error(`${phase}: ${player.uid} erreicht ${x}/${z} nicht`);
    };
    const aimAt = (shooter: Player, target: Player): Angles => {
      const feet = shooter.state;
      const chest = { x: target.state.x, y: target.state.y + 1.2, z: target.state.z };
      let angles = anglesTo({ x: feet.x, y: feet.y + CAMERA.pivotHeight, z: feet.z }, chest);
      for (let round = 0; round < 8; round++) {
        angles = anglesTo(cameraPosition(h.sim, feet, angles.yaw, angles.pitch, false), chest);
      }
      return angles;
    };

    // --- 1. Um die Ecke: Der Räuber läuft um eine Sichtblende herum und zurück --------------
    phase = 'Ecke';
    life.breakProtection(robber);
    life.breakProtection(cop);
    place(cop, -19, 8);
    place(robber, -20, 4);
    run(5);
    expect(interest.handleOf(cop, robber)).not.toBe(0);
    const lookSouth: Fields = { yaw: 32768 };
    let changes = 0;
    let visible = sees(cop, robber);
    for (const [x, z] of [
      [-20, -3],
      [-24, -3],
      [-24, 8],
      [-24, -3],
      [-20, -3],
      [-20, 4],
    ] as const) {
      for (let guard = 0; guard < 400; guard++) {
        if (Math.hypot(x - robber.state.x, z - robber.state.z) < 0.3) break;
        step(toward(robber, x, z), lookSouth);
        if (sees(cop, robber) !== visible) {
          visible = !visible;
          changes++;
        }
      }
    }
    // Die Sicht ist wirklich abgerissen und wiedergekommen, und die Prüfung hat jedes Mal gehalten.
    expect(changes).toBeGreaterThanOrEqual(2);

    // --- 2. Verstecken: in die Kiste, darin warten, wieder heraus ---------------------------
    phase = 'Versteck';
    walk(robber, -8, 0, lookSouth);
    walk(cop, 2, -19);
    walk(robber, CRATE.exit[0], CRATE.exit[2]);
    const faceCrate = 49152;
    step({ yaw: faceCrate });
    run(34, { yaw: faceCrate, buttons: Button.Interact, target: CRATE.id });
    expect(hide.phaseOf(robber)).toBe(HidePhase.Hidden);
    expect(robber.detached).toBe(true);
    // Der Versteckte sieht den Polizisten durch den Schlitz, der Polizist bekommt ihn nicht.
    run(60);
    expect(interest.handleOf(robber, cop)).not.toBe(0);
    expect(interest.handleOf(cop, robber)).toBe(0);
    step({ buttons: Button.Interact });
    expect(hide.phaseOf(robber)).toBe(HidePhase.Leaving);
    // Beim Verlassen sichtbar und wehrlos, danach wieder handlungsfähig.
    run(30);
    expect(hide.phaseOf(robber)).toBe(HidePhase.None);
    expect(acts(robber)).toBe(true);

    // --- 3. Sterben: Der Polizist erschießt den Räuber ---------------------------------------
    phase = 'Schüsse';
    // Erst schießt der Räuber: Ohne Fahndung wirkt kein Polizeischuss auf ihn (M2).
    lastShooter = robber;
    for (let frame = 0; frame < 20; frame++) {
      const aim = aimAt(robber, cop);
      step({ yaw: aim.yaw, pitch: aim.pitch, buttons: frame === 1 ? Button.Fire : 0 }, {});
    }
    expect(cop.comp.life.health).toBeLessThan(100);
    expect(life.statusOf(cop)).toBe(PlayerStatus.Alive);
    const hitsOnCop = count.damage;
    expect(hitsOnCop).toBeGreaterThanOrEqual(1);
    lastShooter = cop;
    for (let frame = 0; frame < 600 && life.statusOf(robber) !== PlayerStatus.Dead; frame++) {
      const aim = aimAt(cop, robber);
      step({}, { yaw: aim.yaw, pitch: aim.pitch, buttons: frame % 14 === 0 ? Button.Fire : 0 });
    }
    expect(life.statusOf(robber)).toBe(PlayerStatus.Dead);
    expect(count.damage - hitsOnCop).toBeGreaterThanOrEqual(2);
    expect(count.lethal).toBe(1);
    lastShooter = null;
    // Zwei Sekunden bleibt der Körper, danach ist die Figur aus der Welt.
    run(70);
    expect(robber.detached).toBe(true);

    // --- 4. Wieder einsteigen: Der Polizist wartet am Spawn der Crew -------------------------
    phase = 'Respawn';
    place(cop, -64, -59);
    run(RESPAWN_WAIT_TICKS);
    h.action(robberConn);
    // Schon im Tick des Einstiegs greift die Prüfung: Die Figur kann wirken und wird gesehen.
    run(40);
    expect(life.statusOf(robber)).toBe(PlayerStatus.Alive);
    expect(robber.detached).toBe(false);
    expect(interest.handleOf(cop, robber)).not.toBe(0);

    // --- 5. Verhaftung: Taser, Handschellen, Zelle, Entlassung -------------------------------
    phase = 'Verhaftung';
    life.breakProtection(robber);
    // Der Taser wirkt nur auf Gesuchte: Der Räuber ist zur Fahndung ausgeschrieben.
    h.system<HeatSystem>('heat').setHeat(robber, 2);
    // Aus einer Schutzzone heraus wirkt seit M4 kein Schuss (engagement): Der Polizist tritt aus
    // der Zone um den Spawn der Crew, der Räuber bleibt 5 m vor ihm.
    place(cop, robber.state.x, -57);
    place(robber, robber.state.x, -62);
    lastShooter = cop;
    for (let frame = 0; frame < 300 && life.statusOf(robber) !== PlayerStatus.Stunned; frame++) {
      const aim = aimAt(cop, robber);
      // Slot 1 ist der Taser. Alle 30 Ticks eine neue Tastenflanke.
      step(
        {},
        { yaw: aim.yaw, pitch: aim.pitch, slot: 1, buttons: frame % 30 === 10 ? Button.Fire : 0 },
      );
    }
    lastShooter = null;
    expect(life.statusOf(robber)).toBe(PlayerStatus.Stunned);
    for (let guard = 0; guard < 200; guard++) {
      if (Math.hypot(robber.state.x - cop.state.x, robber.state.z - cop.state.z) < 1.4) break;
      step({}, toward(cop, robber.state.x, robber.state.z, false));
    }
    step({}, {});
    const cuffs = h.handleOf(copConn, robber);
    expect(cuffs).not.toBe(0);
    run(CUFF_HOLD_TICKS + 2, {}, { buttons: Button.Interact, target: cuffs });
    expect([PlayerStatus.Cuffed, PlayerStatus.Jailed]).toContain(life.statusOf(robber));
    run(60);
    expect(life.statusOf(robber)).toBe(PlayerStatus.Jailed);
    expect(robber.detached).toBe(true);
    // In der Zelle: für niemanden übertragen, kann nicht wirken.
    expect(acts(robber)).toBe(false);
    for (let guard = 0; guard < JAIL_TICKS[ArrestKind.Taser] + 600; guard++) {
      if (life.statusOf(robber) === PlayerStatus.Alive) break;
      // Wer nach der Zelle nicht von selbst einsteigt, bittet darum.
      if (guard > JAIL_TICKS[ArrestKind.Taser] && guard % 60 === 0) h.action(robberConn);
      step();
    }
    expect(life.statusOf(robber)).toBe(PlayerStatus.Alive);
    run(40);
    expect(robber.detached).toBe(false);

    // --- 6. Reconnect: Die Verbindung des Räubers bricht ab und kommt wieder -----------------
    phase = 'Reconnect';
    place(cop, robber.state.x + 1, robber.state.z + 4);
    run(10);
    expect(interest.handleOf(cop, robber)).not.toBe(0);
    h.disconnect(robberConn);
    // Die Figur bleibt stehen und angreifbar: Der Polizist bekommt sie weiter.
    run(45);
    expect(robber.connected).toBe(false);
    expect(interest.handleOf(cop, robber)).not.toBe(0);
    robberConn = h.join('robber', 'Räuber', { side: 'crew' });
    expect(robberConn.welcome()!.resumed).toBe(true);
    // Die neue Verbindung beginnt leer und bekommt den Polizisten im ersten Snapshot.
    step();
    expect(robberConn.lastSnapshot()!.entities).toHaveLength(1);
    run(60);

    // --- Bilanz ------------------------------------------------------------------------------
    console.log(
      `Invarianten: ${h.shard.currentTick} Ticks, ${count.checks} Paare geprüft, davon ` +
        `${count.withSight} mit Sicht auf eine handlungsfähige Figur, ${count.damage} Treffer`,
    );
    expect(count.withSight).toBeGreaterThan(500);
    expect(count.withoutSight).toBeGreaterThan(500);
    const stats = h.shard.drainStats();
    expect(stats.counters.invisible_damage_total ?? 0).toBe(0);
    expect(stats.counters.invisible_damage_env_total ?? 0).toBe(0);
    expect(stats.counters.vis_budget_exceeded_total ?? 0).toBe(0);
    expect(h.telemetry.violations()).toHaveLength(0);
    expect(h.telemetry.count('kick')).toBe(0);
    h.dispose();
  });
  it('die Prüfung ist nicht leer: Ein Server, der eine sichtbare Figur verschweigt, fällt auf', async () => {
    // Ein kaputter Server: Die Sichtbarkeit behauptet, niemand sehe irgendwen.
    const h = await createHarness({ level: FOGTEST_LEVEL, visible: () => false });
    const interest = h.system<InterestSystem>('interest');
    const interact = h.system<InteractSystem>('interact');
    const a = h.join('a', 'a', { side: 'crew' });
    const b = h.join('b', 'b', { side: 'police' });
    h.player('a').state = { x: 0, y: 0.05, z: -20, vx: 0, vy: 0, vz: 0, flags: 0 };
    h.player('b').state = { x: 0, y: 0.05, z: -14, vx: 0, vy: 0, vz: 0, flags: 0 };
    for (let tick = 0; tick < 10; tick++) {
      h.input(a, { tick: h.shard.currentTick + 1 });
      h.input(b, { tick: h.shard.currentTick + 1 });
      h.ticks(1);
    }
    // Genau der Fall, den die Invariante verbietet: handlungsfähig, freie Sicht, nicht übertragen.
    expect(interact.canAct(h.player('b'))).toBe(true);
    expect(freeSight(h, h.player('a'), h.player('b'))).toBe(true);
    expect(interest.handleOf(h.player('a'), h.player('b'))).toBe(0);
    h.dispose();
  });
});
