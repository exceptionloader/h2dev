import { MAX_HEAT } from '@heatrush/protocol';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  HEAT_DECAY_TICKS,
  LETHAL_SHOT_HEAT,
  MAX_HEALTH,
  POLICE_HIT_HEAT,
  SHOT_MEMORY_TICKS,
  type LifecycleSystem,
  type WantedSystem,
} from '../src/index';
import { createHarness, type Harness } from './helpers';

let h: Harness;
let wanted: WantedSystem;

beforeEach(async () => {
  h = await createHarness();
  wanted = h.system<WantedSystem>('wanted');
});

afterEach(() => h.dispose());

describe('Heat (M2.md 3.3)', () => {
  it('beginnt bei 0 und steht nur im eigenen Snapshot', () => {
    const robber = h.join('r');
    const cop = h.join('p', 'Paul', { side: 'police' });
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
    h.join('a');
    h.join('b');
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
    h.join('p', 'Paul', { side: 'police' });
    const cop = h.player('p');
    wanted.onShot(cop, true);
    wanted.raiseTo(cop, 5);
    wanted.setHeat(cop, 5);
    expect(wanted.heatOf(cop)).toBe(0);
  });

  it('hebt auf mindestens 3, wer einen Polizisten trifft, nicht aber bei Treffern auf Räuber', () => {
    h.join('r');
    h.join('q');
    h.join('p', 'Paul', { side: 'police' });
    const robber = h.player('r');
    wanted.onHit(robber, h.player('q'));
    expect(wanted.heatOf(robber)).toBe(0);
    wanted.onHit(robber, h.player('p'));
    expect(wanted.heatOf(robber)).toBe(POLICE_HIT_HEAT);
  });

  it('senkt Heat ohne Schuss alle 30 Sekunden um 1, ein Schuss hält sie', () => {
    const conn = h.join('r');
    const robber = h.player('r');
    wanted.setHeat(robber, 3);
    h.ticks(HEAT_DECAY_TICKS - 1, () => h.input(conn));
    expect(wanted.heatOf(robber)).toBe(3);
    h.ticks(1, () => h.input(conn));
    expect(wanted.heatOf(robber)).toBe(2);
    // Ein Schuss setzt die Frist neu.
    h.ticks(HEAT_DECAY_TICKS - 10, () => h.input(conn));
    wanted.onShot(robber, false);
    h.ticks(HEAT_DECAY_TICKS - 1, () => h.input(conn));
    expect(wanted.heatOf(robber)).toBe(2);
    h.ticks(1 + 2 * HEAT_DECAY_TICKS, () => h.input(conn));
    expect(wanted.heatOf(robber)).toBe(0);
    h.ticks(HEAT_DECAY_TICKS, () => h.input(conn));
    expect(wanted.heatOf(robber)).toBe(0);
  });

  it('vergisst den letzten Schuss nach 30 Sekunden', () => {
    const conn = h.join('r');
    const robber = h.player('r');
    expect(wanted.shotRecently(robber)).toBe(false);
    wanted.onShot(robber, false);
    h.ticks(SHOT_MEMORY_TICKS, () => h.input(conn));
    expect(wanted.shotRecently(robber)).toBe(true);
    h.ticks(1, () => h.input(conn));
    expect(wanted.shotRecently(robber)).toBe(false);
  });

  it('senkt mit raiseTo nie und begrenzt setHeat auf 0 bis 5', () => {
    h.join('r');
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
    const conn = h.join('r');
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
    const conn = h.join('r');
    wanted.setHeat(h.player('r'), 4);
    h.disconnect(conn);
    h.ticks(30);
    const again = h.join('r');
    expect(again.welcome()!.resumed).toBe(true);
    h.ticks(1, () => h.input(again));
    expect(again.lastSnapshot()!.self.heat).toBe(4);
  });
});
