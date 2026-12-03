import { MAX_HEAT } from '@heatrush/protocol';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  LETHAL_SHOT_HEAT,
  MAX_HEALTH,
  POLICE_HIT_HEAT,
  SHOT_MEMORY_TICKS,
  type LifecycleSystem,
  type HeatSystem,
} from '../src/index';
import { createHarness, type FakeConnection, type Harness, type JoinOptions } from './helpers';

let h: Harness;
let wanted: HeatSystem;

beforeEach(async () => {
  h = await createHarness();
  wanted = h.system<HeatSystem>('heat');
});

afterEach(() => h.dispose());

/**
 * Meldet an und wartet, bis die Figur in der Welt steht: Seit M4 entsteht sie erst nach dem
 * Commit der Buchung enter (docs/design/M4.md 4.1), also frühestens im nächsten Tick.
 */
function enter(uid: string, name = uid, options: JoinOptions = {}): FakeConnection {
  const conn = h.join(uid, name, options);
  for (let i = 0; i < 10 && conn.welcome() === undefined && !conn.closed; i++) h.ticks(1);
  if (conn.welcome() === undefined) throw new Error(`Beitritt von ${uid} kam nicht durch`);
  return conn;
}

describe('Heat (M2.md 3.3)', () => {
  it('beginnt bei 0 und steht nur im eigenen Snapshot', () => {
    const robber = enter('r');
    const cop = enter('p', 'Paul', { side: 'police' });
    wanted.setHeat(h.player('r'), 4);
    h.ticks(3, () => {
      h.input(robber);
      h.input(cop);
    });
    expect(robber.lastSnapshot()!.self.heat).toBe(4);
    expect(cop.lastSnapshot()!.self.heat).toBe(0);
    // Die Heat anderer verrät keine Nachricht, auch nicht als Feld der Entität.
    for (const message of cop.sent) {
      if (message.type === 'snapshot') {
        for (const entity of message.entities) expect(entity).not.toHaveProperty('heat');
      }
    }
  });

  it('hebt einen Räuber mit tödlicher Waffe auf mindestens 3, ohne tödliche Waffe nicht', () => {
    enter('a');
    enter('b');
    const lethal = h.player('a');
    const taser = h.player('b');
    wanted.onShot(lethal, true);
    wanted.onShot(taser, false);
    expect(wanted.heatOf(lethal)).toBe(LETHAL_SHOT_HEAT);
    expect(wanted.heatOf(taser)).toBe(0);
    // Wer geschossen hat, gilt 30 Sekunden lang als "hat geschossen", egal womit.
    expect(wanted.shotRecently(lethal)).toBe(true);
    expect(wanted.shotRecently(taser)).toBe(true);
    // Schon höhere Heat bleibt.
    wanted.setHeat(lethal, 5);
    wanted.onShot(lethal, true);
    expect(wanted.heatOf(lethal)).toBe(5);
  });

  it('gibt Polizisten nie Heat', () => {
    enter('p', 'Paul', { side: 'police' });
    const cop = h.player('p');
    wanted.onShot(cop, true);
    wanted.raiseTo(cop, 5);
    wanted.setHeat(cop, 5);
    expect(wanted.heatOf(cop)).toBe(0);
  });

  it('hebt auf mindestens 3, wer einen Polizisten trifft, nicht aber bei Treffern auf Räuber', () => {
    enter('r');
    enter('q');
    enter('p', 'Paul', { side: 'police' });
    const robber = h.player('r');
    wanted.onHit(robber, h.player('q'));
    expect(wanted.heatOf(robber)).toBe(0);
    wanted.onHit(robber, h.player('p'));
    expect(wanted.heatOf(robber)).toBe(POLICE_HIT_HEAT);
  });

  // Seit M4 (docs/design/M4.md 4.3): statt fester 30 Sekunden eine Prüfung alle 600 ± 150 Ticks
  // mit geheimem Zeitpunkt. Ohne Beobachter und ohne Anstieg sinkt die Stufe dort um 1.
  it('senkt Heat bei jeder Prüfung ohne Beobachter um 1, ein Schuss hält sie', () => {
    const conn = enter('r');
    const robber = h.player('r');
    const toCheck = (): number => robber.comp.heat.nextCheckTick - h.world.tick;
    const run = (count: number): void => h.ticks(count, () => h.input(conn));
    wanted.setHeat(robber, 3);
    // Die erste Prüfung hält: Die Stufe ist in diesem Intervall gestiegen.
    run(toCheck());
    expect(wanted.heatOf(robber)).toBe(3);
    run(toCheck() - 1);
    expect(wanted.heatOf(robber)).toBe(3);
    run(1);
    expect(wanted.heatOf(robber)).toBe(2);
    // Ein Schuss hält die Stufe bis zur nächsten Prüfung.
    run(toCheck() - 10);
    wanted.onShot(robber, false);
    run(10);
    expect(wanted.heatOf(robber)).toBe(2);
    run(toCheck());
    expect(wanted.heatOf(robber)).toBe(1);
    run(toCheck());
    expect(wanted.heatOf(robber)).toBe(0);
    run(toCheck());
    expect(wanted.heatOf(robber)).toBe(0);
  });

  it('vergisst den letzten Schuss nach 30 Sekunden', () => {
    const conn = enter('r');
    const robber = h.player('r');
    expect(wanted.shotRecently(robber)).toBe(false);
    wanted.onShot(robber, false);
    h.ticks(SHOT_MEMORY_TICKS, () => h.input(conn));
    expect(wanted.shotRecently(robber)).toBe(true);
    h.ticks(1, () => h.input(conn));
    expect(wanted.shotRecently(robber)).toBe(false);
  });

  it('senkt mit raiseTo nie und begrenzt setHeat auf 0 bis 5', () => {
    enter('r');
    const robber = h.player('r');
    wanted.setHeat(robber, 4);
    wanted.raiseTo(robber, 2);
    expect(wanted.heatOf(robber)).toBe(4);
    for (const [value, expected] of [
      [99, MAX_HEAT],
      [-3, 0],
      [Number.NaN, 0],
      [2.7, 2],
    ] as const) {
      wanted.setHeat(robber, value);
      expect(wanted.heatOf(robber), String(value)).toBe(expected);
    }
  });

  it('setzt Heat und den letzten Schuss nach einem Respawn zurück', () => {
    const conn = enter('r');
    const robber = h.player('r');
    const life = h.system<LifecycleSystem>('lifecycle');
    wanted.onShot(robber, true);
    life.breakProtection(robber);
    life.applyDamage(robber, MAX_HEALTH, null);
    // Mit Heat 3 nach dem Tod sänke sie in 70 Sekunden ohnehin; der Respawn setzt sie sofort auf 0.
    wanted.setHeat(robber, 5);
    h.ticks(10, () => h.input(conn));
    life.respawn(robber);
    expect(wanted.heatOf(robber)).toBe(0);
    expect(wanted.shotRecently(robber)).toBe(false);
  });

  it('behält Heat über einen Reconnect: Neu anmelden wäscht niemanden rein', () => {
    const conn = enter('r');
    wanted.setHeat(h.player('r'), 4);
    h.disconnect(conn);
    h.ticks(30);
    const again = enter('r');
    expect(again.welcome()!.resumed).toBe(true);
    h.ticks(1, () => h.input(again));
    expect(again.lastSnapshot()!.self.heat).toBe(4);
  });
});
