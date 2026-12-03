import { Button, EventType, TICK_MS, type ServerEvent } from '@heatrush/protocol';
import { CAMERA, WEAPONS, WeaponId, cameraPosition, weaponInSlot, type Vec3 } from '@heatrush/sim';
import { describe, expect, it } from 'vitest';
import { anglesTo, type Angles } from '@heatrush/redteam';
import { MAX_HEALTH, type Player } from '../src/index';
import type { CombatSystem } from '../src/systems/combat';
import { createHarness, type FakeConnection } from './helpers';

function stats(durations: number[]): { mean: number; p50: number; p99: number } {
  const sorted = [...durations].sort((a, b) => a - b);
  return {
    mean: sorted.reduce((sum, value) => sum + value, 0) / sorted.length,
    p50: sorted[Math.floor(sorted.length * 0.5)]!,
    p99: sorted[Math.floor(sorted.length * 0.99)]!,
  };
}

describe('Last mit Kampf', () => {
  it('simuliert 80 Spieler, die alle gleichzeitig feuern, deutlich schneller als das Tick-Budget', async () => {
    const h = await createHarness({ maxPlayers: 80 });
    const combat = h.system<CombatSystem>('combat');
    // Zwei Linien zu je 40 auf freier Fläche, 20 m auseinander: Räuber mit Maschinenpistole
    // (Dauerfeuer) gegen Polizei mit Pistole (so schnell die Waffe erlaubt).
    const fighters: { conn: FakeConnection; player: Player; slot: number; aim: Angles }[] = [];
    for (let i = 0; i < 80; i++) {
      const police = i >= 40;
      const uid = `load-${i}`;
      const conn = h.join(uid, uid, { side: police ? 'police' : 'crew' });
      const player = h.player(uid);
      const x = 26.5 + (i % 40) * 0.75;
      player.state = { x, y: 0.05, z: police ? 40 : 20, vx: 0, vy: 0, vz: 0, flags: 0 };
      fighters.push({
        conn,
        player,
        slot: police ? 0 : 1,
        aim: { yaw: police ? 32768 : 0, pitch: 0 },
      });
    }
    /** Eingaben aller 80 für den Tick in 3 Ticks. Die Pistole braucht für jeden Schuss einen
     * neuen Tastendruck: Abzug jeden zweiten Tick. */
    const input = (firing: boolean, tick: number): void => {
      for (const fighter of fighters) {
        const pistol = fighter.slot === 0;
        const fire = firing && (!pistol || tick % 2 === 0);
        h.input(fighter.conn, {
          ...fighter.aim,
          slot: fighter.slot,
          buttons: fire ? Button.Fire : 0,
        });
      }
    };
    for (let tick = 0; tick < 30; tick++) h.ticks(1, () => input(false, tick));
    // Jeder zielt auf die Brust seines Gegenübers.
    for (let i = 0; i < 80; i++) {
      const fighter = fighters[i]!;
      const opposite = fighters[(i + 40) % 80]!.player.state;
      const feet = fighter.player.state;
      const chest: Vec3 = { x: opposite.x, y: opposite.y + 1.2, z: opposite.z };
      let aim = anglesTo({ x: feet.x, y: feet.y + CAMERA.pivotHeight, z: feet.z }, chest);
      for (let k = 0; k < 6; k++) {
        aim = anglesTo(cameraPosition(h.sim, feet, aim.yaw, aim.pitch, false), chest);
      }
      fighter.aim = aim;
    }

    const measure = (firing: boolean, ticks: number): number[] => {
      const durations: number[] = [];
      for (let tick = 0; tick < ticks; tick++) {
        input(firing, tick);
        // Messung nur des nächsten Ticks: Die Eingaben oben liegen schon im Puffer.
        for (const fighter of fighters) {
          // Nur für die Messung: Niemand stirbt und niemandem geht die Munition aus, damit in
          // jedem Tick alle 80 feuern.
          fighter.player.comp.life.health = MAX_HEALTH;
          const ammo = fighter.player.comp.combat.slots[fighter.slot]!;
          ammo.ammo = weaponInSlot(fighter.player.side, fighter.slot)!.magazine;
        }
        h.clock.now += TICK_MS;
        const startedAt = performance.now();
        h.shard.tick();
        durations.push(performance.now() - startedAt);
      }
      return durations;
    };

    const count = (type: ServerEvent['type']): number =>
      fighters.reduce(
        (sum, fighter) =>
          sum +
          fighter.conn
            .events()
            .reduce((n, message) => n + message.events.filter((e) => e.type === type).length, 0),
        0,
      );
    const idle = stats(measure(false, 200));
    const shotsBefore = fighters.reduce((sum, f) => sum + f.player.comp.combat.shotsFired, 0);
    const ticks = 300;
    const firing = stats(measure(true, ticks));
    const shots =
      fighters.reduce((sum, f) => sum + f.player.comp.combat.shotsFired, 0) - shotsBefore;
    const dropped = fighters.reduce((sum, f) => sum + f.player.droppedEvents, 0);
    const hitConfirms = count(EventType.HitConfirm);
    console.log(
      `80 Spieler ohne Schüsse: Tick im Mittel ${idle.mean.toFixed(2)} ms, Median ${idle.p50.toFixed(2)} ms, 99. Perzentil ${idle.p99.toFixed(2)} ms`,
    );
    console.log(
      `80 Spieler, alle feuern: Tick im Mittel ${firing.mean.toFixed(2)} ms, Median ${firing.p50.toFixed(2)} ms, 99. Perzentil ${firing.p99.toFixed(2)} ms, ${(shots / ticks).toFixed(1)} Schüsse pro Tick, ${(dropped / (80 * ticks)).toFixed(1)} verfallene fremde Schuss-Spuren pro Client und Tick, ${hitConfirms} Treffer (Budget ${TICK_MS.toFixed(1)} ms)`,
    );

    // Die Hälfte feuert Dauerfeuer (alle 2 Ticks), die andere so schnell die Pistole erlaubt.
    const expected = 40 / WEAPONS[WeaponId.Smg].fireIntervalTicks + 40 / 6;
    expect(shots / ticks).toBeGreaterThan(expected * 0.9);
    expect(h.shard.playerCount).toBe(80);
    expect(h.telemetry.violations()).toHaveLength(0);
    expect(h.telemetry.count('audit_fail')).toBe(0);
    expect(h.sim.invalidQueries).toBe(0);
    expect(combat.viewTickBacktracks).toBe(0);
    expect(combat.viewTickAhead).toBe(0);
    // Mehr als 32 Ereignisse pro Client und Tick: Es verfallen nur fremde Schuss-Spuren, nie ein
    // eigener Treffer oder eigener Schaden (je Wirkung genau ein HitConfirm und ein Damage).
    expect(dropped).toBeGreaterThan(0);
    // Dafür steht höchstens eine Telemetrie-Zeile pro Tick im Protokoll, für den ganzen Shard.
    const dropLines = h.telemetry.events.filter((event) => event.type === 'events_dropped');
    expect(dropLines.length).toBeGreaterThan(0);
    expect(dropLines.length).toBeLessThanOrEqual(ticks);
    expect(new Set(dropLines.map((line) => line.tick)).size).toBe(dropLines.length);
    expect(dropLines.reduce((sum, line) => sum + line.count, 0)).toBe(dropped);
    expect(Math.max(...dropLines.map((line) => line.clients))).toBe(80);
    // Wenige Treffer: Ohne Nachladen reißt der Rückstoß im Dauerfeuer die Waffen nach oben.
    expect(hitConfirms).toBeGreaterThan(0);
    expect(count(EventType.Damage)).toBe(hitConfirms);
    // Großzügige Grenze, damit der Test auch auf langsamen CI-Maschinen stabil bleibt.
    expect(firing.mean).toBeLessThan(TICK_MS / 2);
    h.dispose();
  });
});
