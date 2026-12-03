import { LOOP_LEVEL, type LevelDef } from '@heatrush/content';
import {
  ACTION_OK,
  ActionError,
  Activity,
  ArrestKind,
  Button,
  EventType,
  ExtractPhase,
  HELICOPTER_ID,
  SoundKind,
  PlayerStatus,
  RoundPhase,
  type InputMessage,
} from '@heatrush/protocol';
import { CAMERA, cameraPosition, type SimWorld, type Vec3 } from '@heatrush/sim';
import { anglesTo, type Angles } from '@heatrush/redteam';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { SnapshotWriter } from '../src/net/snapshot';
import type { ArrestSystem } from '../src/systems/arrest';
import type { BountySystem } from '../src/systems/bounty';
import type { CombatSystem } from '../src/systems/combat';
import type { InteractSystem } from '../src/systems/interact';
import type { InterestSystem } from '../src/systems/interest';
import type { SoundSystem } from '../src/systems/sound';
import { WORLD_TARGET_SLOTS } from '../src/visibility/types';
import type { EngagementSystem } from '../src/systems/engagement';
import type { HeatSystem } from '../src/systems/heat';
import type { LifecycleSystem } from '../src/systems/lifecycle';
import type { LootSystem } from '../src/systems/loot';
import type { RoundSystem } from '../src/systems/round';
import { HISTORY_TICKS } from '../src/systems/history';
import type { Player } from '../src/world/player';
import { createHarness, type FakeConnection, type Harness } from './helpers';

const SOUTH = 32768;
const CHEST = 1.2;
/** Weit weg von Schutzzonen und den 6 Extraction-Punkten des Kioskviertels. */
const OPEN_X = -60;
const OPEN_Z = -20;

type Fields = Partial<Omit<InputMessage, 'type'>>;

let h: Harness | undefined;

afterEach(() => {
  h?.dispose();
  h = undefined;
  vi.restoreAllMocks();
});

interface Figure {
  conn: FakeConnection;
  player: Player;
}

/**
 * Bühne für die Einsatzregeln: Figuren an feste Orte, heiße Ware und Beute per Spion auf loot
 * (die Regeln lesen nur isHot und carried), ein Eingabe-Skript pro Client.
 */
async function stage(level?: LevelDef) {
  h = await createHarness(level ? { level } : {});
  const harness = h;
  const engagement = harness.system<EngagementSystem>('engagement');
  const life = harness.system<LifecycleSystem>('lifecycle');
  const heat = harness.system<HeatSystem>('heat');
  const loot = harness.system<LootSystem>('loot');
  const combat = harness.system<CombatSystem>('combat');
  const hot = new Set<Player>();
  const carrying = new Set<Player>();
  vi.spyOn(loot, 'isHot').mockImplementation((player) => hot.has(player));
  const carried = loot.carried.bind(loot);
  vi.spyOn(loot, 'carried').mockImplementation((player) => {
    const summary = carried(player);
    return carrying.has(player) ? { ...summary, items: 1 } : summary;
  });
  const scripts = new Map<FakeConnection, (frame: number) => Fields>();
  let frame = 0;

  const place = (player: Player, x: number, z: number): void => {
    player.state = { x, y: 0.05, z, vx: 0, vy: 0, vz: 0, flags: 0 };
  };
  const join = (uid: string, side: 'crew' | 'police', x: number, z: number, party = 0): Figure => {
    const conn = harness.join(uid, uid, party === 0 ? { side } : { side, party });
    const player = harness.player(uid);
    place(player, x, z);
    scripts.set(conn, () => ({}));
    return { conn, player };
  };
  /** Ticks mit den Skripten aller Clients. Die Figuren bleiben, wo place() sie hinstellt. */
  const run = (count: number): void => {
    harness.ticks(count, () => {
      for (const [conn, script] of scripts) harness.input(conn, script(frame));
      frame++;
    });
  };
  const script = (conn: FakeConnection, next: (frame: number) => Fields): void => {
    const start = frame;
    scripts.set(conn, (now) => next(now - start));
  };
  const may = (attacker: Figure, victim: Figure) =>
    engagement.mayDamage(attacker.player, victim.player, 0);
  return {
    h: harness,
    engagement,
    life,
    heat,
    loot,
    combat,
    hot,
    carrying,
    place,
    join,
    run,
    script,
    may,
  };
}

/** Winkel, mit denen das Fadenkreuz der Server-Kamera genau auf point zeigt. */
function aimAt(sim: SimWorld, feet: Vec3, point: Vec3): Angles {
  let angles = anglesTo({ x: feet.x, y: feet.y + CAMERA.pivotHeight, z: feet.z }, point);
  for (let i = 0; i < 8; i++) {
    angles = anglesTo(cameraPosition(sim, feet, angles.yaw, angles.pitch, false), point);
  }
  return angles;
}

describe('Einsatztabelle (docs/design/M4.md 4.9)', () => {
  it('lässt Räuber fremder Crews einander nur gegen heiße Ware verletzen, nie in der eigenen Crew', async () => {
    const s = await stage(LOOP_LEVEL);
    const a = s.join('a', 'crew', OPEN_X, OPEN_Z, 1);
    const mate = s.join('mate', 'crew', OPEN_X + 2, OPEN_Z, 1);
    const b = s.join('b', 'crew', OPEN_X, OPEN_Z + 5, 2);
    const solo = s.join('solo', 'crew', OPEN_X + 4, OPEN_Z + 5);
    s.run(2);
    // Ohne heiße Ware: niemand, auch nicht wer allein spielt (Party 0 ist kein gemeinsames Team).
    expect(s.may(a, b)).toBe('none');
    expect(s.may(a, solo)).toBe('none');
    expect(s.may(solo, a)).toBe('none');
    s.hot.add(b.player);
    s.hot.add(mate.player);
    s.run(1);
    expect(s.may(a, b)).toBe('full');
    expect(s.may(solo, b)).toBe('full');
    // Die eigene Crew bleibt tabu, auch mit heißer Ware.
    expect(s.may(a, mate)).toBe('none');
  });

  it('erlaubt Räubern Schaden an der Polizei, der Polizei nur nach Heat (M2) und nie untereinander', async () => {
    const s = await stage(LOOP_LEVEL);
    const robber = s.join('r', 'crew', OPEN_X, OPEN_Z);
    const cop = s.join('c', 'police', OPEN_X, OPEN_Z + 6);
    const colleague = s.join('k', 'police', OPEN_X + 3, OPEN_Z + 6);
    s.run(2);
    expect(s.may(robber, cop)).toBe('full');
    expect(s.may(cop, colleague)).toBe('none');
    expect(s.may(cop, robber)).toBe('none');
    s.heat.setHeat(robber.player, 1);
    s.run(1);
    expect(s.may(cop, robber)).toBe('nonlethal');
    s.heat.setHeat(robber.player, 3);
    s.run(1);
    expect(s.may(cop, robber)).toBe('full');
  });

  it('lässt aus einer Schutzzone heraus nichts wirken, auch nicht aus der Zone der anderen Seite', async () => {
    const s = await stage(LOOP_LEVEL);
    const robber = s.join('r', 'crew', OPEN_X, OPEN_Z);
    const cop = s.join('c', 'police', 64, 52);
    s.run(2);
    expect(s.may(robber, cop)).toBe('full');
    // Der Räuber stellt sich in die Zone der Polizei (um 64, 64) und schießt von dort.
    s.place(robber.player, 64, 63);
    s.run(1);
    expect(s.may(robber, cop)).toBe('none');
    // In der eigenen Zone (um -64, -64) genauso.
    s.place(robber.player, -64, -63);
    s.run(1);
    expect(s.may(robber, cop)).toBe('none');
  });

  it('gibt Spawn-Schutz nur in der eigenen Zone, mit Heat 0 und ohne Beute, und nie zurück', async () => {
    const s = await stage(LOOP_LEVEL);
    const robber = s.join('r', 'crew', OPEN_X, OPEN_Z);
    const cop = s.join('c', 'police', 64, 64);
    const crew = s.join('w', 'crew', -64, -64);
    s.run(2);
    expect(s.life.isProtected(cop.player)).toBe(true);
    expect(s.may(robber, cop)).toBe('none');
    // Wer die Zone verlässt, verliert den Schutz und bekommt ihn auch zurück in der Zone nicht.
    s.place(cop.player, 64, 50);
    s.run(1);
    expect(s.life.isProtected(cop.player)).toBe(false);
    s.place(cop.player, 64, 64);
    s.run(2);
    expect(s.life.isProtected(cop.player)).toBe(false);
    // Die Zone schützt nur vor eigenen Schüssen heraus, nicht das Opfer darin.
    expect(s.may(robber, cop)).toBe('full');
    // Heat beendet den Schutz in der Zone.
    expect(s.life.isProtected(crew.player)).toBe(true);
    s.heat.setHeat(crew.player, 1);
    s.run(2);
    expect(s.life.isProtected(crew.player)).toBe(false);
  });

  it('beendet den Spawn-Schutz, sobald die Figur Beute trägt', async () => {
    const s = await stage(LOOP_LEVEL);
    const crew = s.join('w', 'crew', -64, -64);
    s.run(2);
    expect(s.life.isProtected(crew.player)).toBe(true);
    s.carrying.add(crew.player);
    s.run(1);
    expect(s.life.isProtected(crew.player)).toBe(false);
  });

  it('wirkt nicht auf Ergebene, Gefesselte, K. o., Extrahierte und in der Buchung der Extraction', async () => {
    const s = await stage(LOOP_LEVEL);
    const robber = s.join('r', 'crew', OPEN_X, OPEN_Z);
    const cop = s.join('c', 'police', OPEN_X, OPEN_Z + 6);
    s.run(2);
    expect(s.may(robber, cop)).toBe('full');
    cop.player.comp.extract.phase = ExtractPhase.Booking;
    expect(s.may(robber, cop)).toBe('none');
    cop.player.comp.extract.phase = ExtractPhase.None;
    expect(s.life.setStatus(cop.player, PlayerStatus.Surrendering, 60)).toBe(true);
    // Wer sich gerade ergibt, ist noch verwundbar (M2).
    expect(s.may(robber, cop)).toBe('full');
    expect(s.life.setStatus(cop.player, PlayerStatus.Surrendered, 450)).toBe(true);
    expect(s.may(robber, cop)).toBe('none');
    expect(s.life.setStatus(cop.player, PlayerStatus.Cuffed, 0, ArrestKind.Surrender)).toBe(true);
    expect(s.may(robber, cop)).toBe('none');
    const other = s.join('o', 'police', OPEN_X + 3, OPEN_Z + 6);
    s.run(1);
    expect(s.life.setStatus(other.player, PlayerStatus.Dead, 0)).toBe(true);
    expect(s.may(robber, other)).toBe('none');
    const gone = s.join('g', 'police', OPEN_X - 3, OPEN_Z + 6);
    s.run(1);
    expect(s.life.setStatus(gone.player, PlayerStatus.Extracted, 1800)).toBe(true);
    expect(s.may(robber, gone)).toBe('none');
  });

  it('lässt nach dem Ende der Runde nichts mehr wirken', async () => {
    const s = await stage(LOOP_LEVEL);
    const robber = s.join('r', 'crew', OPEN_X, OPEN_Z);
    const cop = s.join('c', 'police', OPEN_X, OPEN_Z + 6);
    s.run(2);
    expect(s.may(robber, cop)).toBe('full');
    const round = s.h.system<RoundSystem>('round');
    for (const phase of [RoundPhase.Ended, RoundPhase.Aborted]) {
      vi.spyOn(round, 'phase').mockReturnValue(phase);
      expect(s.may(robber, cop)).toBe('none');
      expect(s.may(cop, robber)).toBe('none');
    }
  });

  it('schützt im Umkreis von 80 m um jeden der 6 Extraction-Punkte, aktiv oder nicht', async () => {
    const s = await stage(LOOP_LEVEL);
    const points: [number, number][] = [
      [-184, -100],
      [80, 184],
      [184, 80],
      [-100, -184],
      [32, 32],
      [-128, 96],
    ];
    const a = s.join('a', 'crew', OPEN_X, OPEN_Z, 1);
    const b = s.join('b', 'crew', OPEN_X + 5, OPEN_Z, 2);
    s.hot.add(b.player);
    s.run(2);
    expect(s.may(a, b)).toBe('full');
    for (const [x, z] of points) {
      // Der Angreifer steht 79 m vom Punkt entfernt, das Opfer weit weg: keine Wirkung.
      s.place(a.player, x + 79, z);
      if (Math.abs(x + 79) > 200) s.place(a.player, x - 79, z);
      expect(s.may(a, b), `Angreifer bei ${x}, ${z}`).toBe('none');
      s.place(a.player, OPEN_X, OPEN_Z);
      // Das Opfer steht am Punkt, der Angreifer weit weg: ebenso.
      s.place(b.player, x, z + 1);
      expect(s.may(a, b), `Opfer bei ${x}, ${z}`).toBe('none');
      s.place(b.player, OPEN_X + 5, OPEN_Z);
    }
    expect(s.may(a, b)).toBe('full');
    // Gegen die Polizei gilt die Regel nicht: Sie verfolgt Räuber bis an den Punkt.
    const cop = s.join('c', 'police', -184, -99);
    s.heat.setHeat(a.player, 3);
    s.place(a.player, -184, -100);
    s.run(1);
    s.place(a.player, -184, -100);
    s.place(cop.player, -184, -99);
    expect(s.may(cop, a)).toBe('full');
  });
});

describe('Vergeltung unter Räubern (Prompt Kapitel 3)', () => {
  it('gilt ab dem nächsten Tick 60 s lang für das ganze Team des Trägers, nicht für Dritte', async () => {
    const s = await stage(LOOP_LEVEL);
    const shooter = s.join('s', 'crew', OPEN_X, OPEN_Z, 1);
    const carrier = s.join('c', 'crew', OPEN_X, OPEN_Z + 8, 2);
    const mate = s.join('m', 'crew', OPEN_X + 2, OPEN_Z + 8, 2);
    const third = s.join('t', 'crew', OPEN_X - 2, OPEN_Z + 8, 3);
    s.hot.add(carrier.player);
    s.run(2);
    expect(s.may(carrier, shooter)).toBe('none');
    s.engagement.recordShotAt(shooter.player, carrier.player);
    // Im selben Tick noch nicht: Sonst hinge das Ergebnis an der Reihenfolge der Spieler.
    expect(s.may(carrier, shooter)).toBe('none');
    s.run(1);
    expect(s.may(carrier, shooter)).toBe('full');
    expect(s.may(mate, shooter)).toBe('full');
    expect(s.may(third, shooter)).toBe('none');
    // Die Vergeltung gilt nur in eine Richtung.
    expect(s.may(shooter, mate)).toBe('none');
    const ticks = s.h.world.limits.bounty.retaliationTicks;
    s.run(ticks - 2);
    expect(s.may(carrier, shooter)).toBe('full');
    s.run(2);
    expect(s.may(carrier, shooter)).toBe('none');
  });

  it('zählt nur Beschuss auf heiße Ware zwischen verschiedenen Crews', async () => {
    const s = await stage(LOOP_LEVEL);
    const shooter = s.join('s', 'crew', OPEN_X, OPEN_Z, 1);
    const cold = s.join('c', 'crew', OPEN_X, OPEN_Z + 8, 2);
    const mate = s.join('m', 'crew', OPEN_X + 2, OPEN_Z, 1);
    const cop = s.join('p', 'police', OPEN_X - 3, OPEN_Z);
    s.hot.add(mate.player);
    s.run(2);
    s.engagement.recordShotAt(shooter.player, cold.player);
    s.engagement.recordShotAt(shooter.player, mate.player);
    s.engagement.recordShotAt(cop.player, mate.player);
    s.run(1);
    expect(s.may(cold, shooter)).toBe('none');
    expect(s.may(mate, shooter)).toBe('none');
    expect(s.may(mate, cop)).toBe('full');
    expect(s.engagement.hotCarriers()).toEqual([mate.player]);
  });

  it('lässt sich nicht durch einen provozierten Rauswurf mit Neuanmeldung abschütteln', async () => {
    const s = await stage(LOOP_LEVEL);
    const shooter = s.join('s', 'crew', OPEN_X, OPEN_Z, 1);
    const carrier = s.join('c', 'crew', OPEN_X, OPEN_Z + 8, 2);
    s.hot.add(carrier.player);
    s.run(2);
    s.engagement.recordShotAt(shooter.player, carrier.player);
    s.run(1);
    expect(s.may(carrier, shooter)).toBe('full');
    s.h.shard.onMessage(shooter.conn, new Uint8Array([0x7f]), true);
    expect(shooter.conn.closed).toBe(true);
    s.run(1);
    const conn = s.h.join('s', 's', { side: 'crew', party: 1 });
    expect(conn.welcome()!.resumed).toBe(false);
    const again = { conn, player: s.h.player('s') };
    s.place(again.player, OPEN_X, OPEN_Z);
    s.life.breakProtection(again.player);
    s.run(1);
    s.place(again.player, OPEN_X, OPEN_Z);
    expect(s.may(carrier, again)).toBe('full');
  });

  it('beginnt nach einem Respawn ohne alte Rechnung', async () => {
    const s = await stage(LOOP_LEVEL);
    const shooter = s.join('s', 'crew', OPEN_X, OPEN_Z, 1);
    const carrier = s.join('c', 'crew', OPEN_X, OPEN_Z + 8, 2);
    s.hot.add(carrier.player);
    s.run(2);
    s.engagement.recordShotAt(shooter.player, carrier.player);
    s.run(1);
    expect(s.may(carrier, shooter)).toBe('full');
    s.engagement.onRespawn(shooter.player);
    expect(s.may(carrier, shooter)).toBe('none');
  });
});

describe('Schüsse nach den Einsatzregeln', () => {
  /** Graybox: freie Fläche um 40, 15 bis 40, 25 (wie combat.test.ts), keine Extraction-Punkte. */
  it('öffnet die Vergeltung mit einem Schuss knapp am Träger vorbei', async () => {
    const s = await stage();
    const shooter = s.join('s', 'crew', 40, 15, 1);
    const carrier = s.join('c', 'crew', 40, 25, 2);
    s.script(carrier.conn, () => ({ yaw: SOUTH }));
    s.hot.add(carrier.player);
    // Erst die Historie für die Lag Compensation füllen und die Waffe ziehen (wie combat.test).
    s.run(HISTORY_TICKS + 5);
    s.life.breakProtection(shooter.player);
    s.life.breakProtection(carrier.player);
    s.run(1);
    expect(s.may(carrier, shooter)).toBe('none');
    // 1 m neben der Brust vorbei (nearMissRange 1,5 m).
    const beside = { x: 41, y: carrier.player.state.y + CHEST, z: 25 };
    const aim = aimAt(s.h.sim, shooter.player.state, beside);
    s.script(shooter.conn, (frame) => ({
      ...aim,
      slot: 0,
      buttons: frame === 0 ? Button.Fire : 0,
    }));
    s.run(4);
    expect(carrier.player.comp.life.health).toBe(100);
    expect(s.may(carrier, shooter)).toBe('full');
  });

  it('lässt Kugeln durch Räuber fremder Crews fliegen, denen sie nichts tun dürfen', async () => {
    const s = await stage();
    const shooter = s.join('s', 'crew', 40, 15, 1);
    // Ein Räuber ohne heiße Ware stellt sich als Schild vor den Polizisten.
    const shield = s.join('x', 'crew', 40, 20, 2);
    const cop = s.join('c', 'police', 40, 25);
    s.script(shield.conn, () => ({ yaw: SOUTH }));
    s.script(cop.conn, () => ({ yaw: SOUTH }));
    s.run(HISTORY_TICKS + 5);
    for (const figure of [shooter, shield, cop]) s.life.breakProtection(figure.player);
    const aim = aimAt(s.h.sim, shooter.player.state, {
      x: 40,
      y: cop.player.state.y + CHEST,
      z: 25,
    });
    s.script(shooter.conn, (frame) => ({
      ...aim,
      slot: 0,
      buttons: frame === 0 ? Button.Fire : 0,
    }));
    s.run(4);
    expect(shield.player.comp.life.health).toBe(100);
    expect(cop.player.comp.life.health).toBeLessThan(100);
  });

  it('zählt Treffer der Polizei auf Kollegen als friendly_fire, ohne Schaden', async () => {
    const s = await stage();
    const cop = s.join('c', 'police', 40, 15);
    const colleague = s.join('k', 'police', 40, 25);
    s.script(colleague.conn, () => ({ yaw: SOUTH }));
    s.run(HISTORY_TICKS + 5);
    s.life.breakProtection(cop.player);
    s.life.breakProtection(colleague.player);
    const before = s.h.world.stats.get('friendly_fire');
    const aim = aimAt(s.h.sim, cop.player.state, {
      x: 40,
      y: colleague.player.state.y + CHEST,
      z: 25,
    });
    s.script(cop.conn, (frame) => ({ ...aim, slot: 0, buttons: frame === 0 ? Button.Fire : 0 }));
    s.run(4);
    expect(colleague.player.comp.life.health).toBe(100);
    expect(s.h.world.stats.get('friendly_fire')).toBe(before + 1);
  });
});

describe('Anpassungen an M2 und M3 (docs/design/M4.md 4.11)', () => {
  it('lässt eine Figur in der Buchung der Extraction und nach Rundenende weder laufen noch handeln', async () => {
    const s = await stage(LOOP_LEVEL);
    const r = s.join('r', 'crew', OPEN_X, OPEN_Z);
    const interact = s.h.system<InteractSystem>('interact');
    s.script(r.conn, () => ({ moveZ: 127 }));
    s.run(2);
    expect(interact.canAct(r.player)).toBe(true);
    // Buchung an Punkt 1 (ohne Punkt lehnt schon das Protokoll den Zustand ab).
    r.player.comp.extract.point = 1;
    r.player.comp.extract.phase = ExtractPhase.Booking;
    const before = { ...r.player.state };
    s.run(10);
    expect(r.player.state.x).toBe(before.x);
    expect(r.player.state.z).toBe(before.z);
    expect(interact.canAct(r.player)).toBe(false);
    r.player.comp.extract.point = 0;
    r.player.comp.extract.phase = ExtractPhase.None;
    s.run(5);
    expect(r.player.state.z).not.toBe(before.z);
    const round = s.h.system<RoundSystem>('round');
    vi.spyOn(round, 'phase').mockReturnValue(RoundPhase.Ended);
    const stopped = { ...r.player.state };
    s.run(10);
    expect(r.player.state.z).toBe(stopped.z);
    expect(interact.canAct(r.player)).toBe(false);
  });

  it('bremst eine Figur mit schwerer Beute (StepMods aus loot)', async () => {
    const distance = async (weight: number): Promise<number> => {
      const s = await stage(LOOP_LEVEL);
      const r = s.join('r', 'crew', OPEN_X, OPEN_Z);
      vi.spyOn(s.loot, 'weightOf').mockReturnValue(weight);
      s.run(2);
      const start = r.player.state.z;
      s.script(r.conn, () => ({ moveZ: 127 }));
      s.run(40);
      const moved = Math.abs(r.player.state.z - start);
      h?.dispose();
      h = undefined;
      vi.restoreAllMocks();
      return moved;
    };
    const free = await distance(0);
    // Gewicht in 100 g: ab 40 kg (CARRY.slowFull) mit 60 % der Geschwindigkeit.
    const heavy = await distance(400);
    expect(free).toBeGreaterThan(1);
    expect(heavy).toBeLessThan(free * 0.75);
  });

  it('lässt Extrahierte erst nach der Wartezeit und nur über die Runde wieder einsteigen', async () => {
    const s = await stage(LOOP_LEVEL);
    const r = s.join('r', 'crew', OPEN_X, OPEN_Z);
    s.run(2);
    expect(s.life.setStatus(r.player, PlayerStatus.Extracted, 5)).toBe(true);
    expect(r.player.detached).toBe(true);
    s.h.action(r.conn);
    expect(r.conn.actionResults().at(-1)!.code).toBe(ActionError.TooEarly);
    s.run(6);
    const round = s.h.system<RoundSystem>('round');
    const reenter = vi.spyOn(round, 'reenter').mockReturnValue(false);
    s.h.action(r.conn);
    expect(r.conn.actionResults().at(-1)!.code).toBe(ActionError.Unavailable);
    reenter.mockReturnValue(true);
    s.h.action(r.conn);
    expect(r.conn.actionResults().at(-1)!.code).toBe(ACTION_OK);
    expect(reenter).toHaveBeenCalledWith(r.player);
  });

  it('lässt beim K. o. die Beute fallen und hebt die Heat, wenn das Opfer Polizist war', async () => {
    const s = await stage(LOOP_LEVEL);
    const robber = s.join('r', 'crew', OPEN_X, OPEN_Z);
    const cop = s.join('c', 'police', OPEN_X, OPEN_Z + 6);
    const other = s.join('o', 'crew', OPEN_X + 3, OPEN_Z);
    s.run(2);
    const drop = vi.spyOn(s.loot, 'dropAll');
    const raise = vi.spyOn(s.heat, 'raise');
    expect(s.life.applyDamage(cop.player, 1000, robber.player).killed).toBe(true);
    expect(drop).toHaveBeenCalledWith(cop.player, 'knockout');
    expect(raise).toHaveBeenCalledWith(robber.player, 'policeKo');
    raise.mockClear();
    expect(s.life.applyDamage(other.player, 1000, robber.player).killed).toBe(true);
    expect(drop).toHaveBeenCalledWith(other.player, 'knockout');
    expect(raise).not.toHaveBeenCalled();
  });

  it('verhaftet automatisch: sperrt die Beute, bucht die Prämie und schickt Getrennte in die Zelle', async () => {
    const s = await stage(LOOP_LEVEL);
    const r = s.join('r', 'crew', OPEN_X, OPEN_Z);
    const gone = s.join('g', 'crew', OPEN_X + 3, OPEN_Z);
    const booking = s.join('b', 'crew', OPEN_X - 3, OPEN_Z);
    s.run(2);
    const arrest = s.h.system<ArrestSystem>('arrest');
    const bounty = s.h.system<BountySystem>('bounty');
    const lock = vi.spyOn(s.loot, 'lock');
    const onArrest = vi.spyOn(bounty, 'onArrest');
    arrest.autoArrest(r.player);
    expect(r.player.comp.life.status).toBe(PlayerStatus.Cuffed);
    expect(lock).toHaveBeenCalledWith(r.player);
    expect(onArrest).toHaveBeenCalledWith(undefined, r.player, 'auto');
    // Wer schon getrennt ist, kommt direkt in die Zelle.
    gone.player.connected = false;
    arrest.autoArrest(gone.player);
    expect(gone.player.comp.life.status).toBe(PlayerStatus.Jailed);
    // In der Buchung der Extraction entscheidet das Ledger, nicht die Verhaftung.
    booking.player.comp.extract.phase = ExtractPhase.Booking;
    arrest.autoArrest(booking.player);
    expect(booking.player.comp.life.status).toBe(PlayerStatus.Alive);
  });

  it('meldet Alarm und Hubschrauber als Ortsgeräusch, höchstens eines pro Sekunde und Quelle', async () => {
    const s = await stage(LOOP_LEVEL);
    const r = s.join('r', 'crew', OPEN_X, OPEN_Z);
    s.run(2);
    const sound = s.h.system<SoundSystem>('sound');
    const at = { x: OPEN_X + 10, y: 1, z: OPEN_Z };
    sound.noiseAt(0xf000, at, SoundKind.Alarm);
    sound.noiseAt(0xf000, at, SoundKind.Alarm);
    // Andere Arten sind keine Ortsgeräusche: Schüsse und Schritte gehören zu einer Figur.
    sound.noiseAt(0xf001, at, SoundKind.Shot);
    s.run(2);
    const alarms = () =>
      r.conn
        .events()
        .flatMap((message) => message.events)
        .filter((event) => event.type === EventType.Sound && event.kind === SoundKind.Alarm);
    expect(alarms()).toHaveLength(1);
    expect(
      r.conn
        .events()
        .flatMap((message) => message.events)
        .filter((event) => event.type === EventType.Sound && event.kind === SoundKind.Shot),
    ).toHaveLength(0);
    s.run(30);
    sound.noiseAt(0xf000, at, SoundKind.Alarm);
    s.run(2);
    expect(alarms()).toHaveLength(2);
  });

  it('zeigt die Extraction (activity 9) nur dem eigenen Team', async () => {
    const s = await stage(LOOP_LEVEL);
    const r = s.join('r', 'crew', OPEN_X, OPEN_Z, 4);
    const mate = s.join('m', 'crew', OPEN_X + 2, OPEN_Z, 4);
    const foe = s.join('f', 'crew', OPEN_X - 2, OPEN_Z, 5);
    const cop = s.join('c', 'police', OPEN_X, OPEN_Z + 4);
    s.run(2);
    const extraction = s.h.system('extraction') as unknown as {
      writeEntity(viewer: Player, target: Player, out: { activity: number }): void;
    };
    vi.spyOn(extraction, 'writeEntity').mockImplementation((_viewer, target, out) => {
      if (target === r.player) out.activity = Activity.Extract;
    });
    const writer = new SnapshotWriter(s.h.world);
    expect(writer.entityOf(mate.player, r.player).activity).toBe(Activity.Extract);
    expect(writer.entityOf(foe.player, r.player).activity).toBe(Activity.None);
    expect(writer.entityOf(cop.player, r.player).activity).toBe(Activity.None);
    expect(writer.entityOf(cop.player, r.player).activityTicks).toBe(0);
  });

  it('zählt Welt-Ziele ohne freien Platz und lässt für sie nur PVS bis 30 m gelten', async () => {
    const s = await stage(LOOP_LEVEL);
    const r = s.join('r', 'crew', OPEN_X, OPEN_Z);
    s.run(2);
    const interest = s.h.system<InterestSystem>('interest');
    for (let index = 0; index < WORLD_TARGET_SLOTS; index++) {
      interest.addWorldTarget(0xf900 + index, { x: 150, y: 0.25, z: 150 });
    }
    expect(s.h.world.stats.get('world_target_overflow_total')).toBe(0);
    // Die 49. Tasche: kein Platz mehr, gezählt. Sie liegt 5 m vor der Figur, ohne Wand dazwischen.
    const near = 0xf800;
    const far = 0xf801;
    interest.addWorldTarget(near, { x: OPEN_X, y: 0.25, z: OPEN_Z + 5 });
    interest.addWorldTarget(far, { x: OPEN_X, y: 0.25, z: OPEN_Z + 40 });
    expect(s.h.world.stats.get('world_target_overflow_total')).toBe(2);
    s.place(r.player, OPEN_X, OPEN_Z);
    s.run(1);
    s.place(r.player, OPEN_X, OPEN_Z);
    s.run(1);
    expect(interest.seesObject(r.player, near)).toBe(true);
    expect(interest.seesObject(r.player, far)).toBe(false);
    expect(interest.wasKnown(r.player, near)).toBe(true);
    expect(interest.wasKnown(r.player, far)).toBe(false);
    // Entfernt: nicht mehr auflösbar, aber weiter als bekannt gemeldet (kein falscher Verstoß).
    interest.removeWorldTarget(near);
    s.run(1);
    expect(interest.seesObject(r.player, near)).toBe(false);
    expect(interest.wasKnown(r.player, near)).toBe(true);
    // Ein freier Platz wird erst nach einer Pause neu vergeben, dann ohne Zähler.
    interest.removeWorldTarget(0xf900);
    s.run(3);
    interest.addWorldTarget(HELICOPTER_ID, { x: OPEN_X, y: 60, z: OPEN_Z });
    expect(s.h.world.stats.get('world_target_overflow_total')).toBe(2);
    s.run(2);
    // Der Hubschrauber über der Figur: am Himmel gilt kein PVS, der Strahl nach oben ist frei.
    expect(interest.seesObject(r.player, HELICOPTER_ID)).toBe(true);
  });
});
