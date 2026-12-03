import { FOGTEST_LEVEL, FOGTEST_MARKS } from '@heatrush/content';
import {
  Activity,
  ArrestKind,
  Button,
  EventType,
  FeedKind,
  HitZone as WireHitZone,
  PlayerStatus,
  ShotImpact,
  SoundKind,
  isHandle,
  type HitConfirmEvent,
  type InputMessage,
  type ServerEvent,
  type ShotEvent,
} from '@heatrush/protocol';
import { anglesTo, type Angles } from '@heatrush/redteam';
import {
  CAMERA,
  LOADOUTS,
  MAX_WEAPON_RANGE,
  SEATED,
  VIEW_RANGE,
  WEAPONS,
  WeaponId,
  cameraPosition,
  seatPosition,
  type VehicleModelId,
} from '@heatrush/sim';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  DRAW_TICKS,
  JAIL_TICKS,
  MAX_HEALTH,
  type InteractSystem,
  type InterestSystem,
  type LifecycleSystem,
  type MovementApi,
  type Player,
  type SoundSystem,
  type HeatSystem,
} from '../src/index';
import type { VehiclesSystem } from '../src/systems/vehicles';
import type { Vehicle } from '../src/world/vehicle';
import { createHarness, type FakeConnection, type Harness, type HarnessOptions } from './helpers';

type Fields = Partial<Omit<InputMessage, 'type' | 'tick'>>;

interface Actor {
  conn: FakeConnection;
  player: Player;
}

let h: Harness;
let actors: Actor[] = [];
let life: LifecycleSystem;
let wanted: HeatSystem;
let interact: InteractSystem;

/** Graybox-Gelände. Ohne Angabe sieht jeder jeden, einzelne Tests schreiben die Sicht vor. */
async function setup(options: HarnessOptions = {}): Promise<void> {
  h = await createHarness({ visible: () => true, ...options });
  actors = [];
  life = h.system<LifecycleSystem>('lifecycle');
  wanted = h.system<HeatSystem>('heat');
  interact = h.system<InteractSystem>('interact');
}

afterEach(() => h.dispose());

function join(uid: string, side: 'crew' | 'police' = 'crew', party = 0): Actor {
  const conn = h.join(uid, uid, { side, party });
  const actor = { conn, player: h.player(uid) };
  actors.push(actor);
  return actor;
}

/** Stellt eine Figur auf den Boden (Testabkürzung statt hinlaufen) und macht sie verwundbar. */
function place(actor: Actor, x: number, z: number): void {
  actor.player.state = { x, y: 0.05, z, vx: 0, vy: 0, vz: 0, flags: 0 };
  life.breakProtection(actor.player);
}

/** Jede verbundene Figur schickt pro Tick genau eine Eingabe: die aus plan oder eine ohne Tasten. */
function run(count: number, ...plan: (readonly [Actor, Fields | ((i: number) => Fields)])[]): void {
  for (let i = 0; i < count; i++) {
    for (const actor of actors) {
      if (actor.conn.closed) continue;
      const entry = plan.find(([who]) => who === actor)?.[1] ?? {};
      const fields = typeof entry === 'function' ? entry(i) : entry;
      h.input(actor.conn, { ...fields, tick: h.shard.currentTick + 1 });
    }
    h.ticks(1);
  }
}

/** Winkel, mit denen das Fadenkreuz der Server-Kamera des Schützen auf die Brust des Ziels zeigt. */
function aimAt(shooter: Actor, target: Actor): Angles {
  const feet = shooter.player.state;
  const t = target.player.state;
  const chest = { x: t.x, y: t.y + 1.2, z: t.z };
  let angles = anglesTo({ x: feet.x, y: feet.y + CAMERA.pivotHeight, z: feet.z }, chest);
  for (let i = 0; i < 8; i++) {
    angles = anglesTo(cameraPosition(h.sim, feet, angles.yaw, angles.pitch, false), chest);
  }
  return angles;
}

/** Ein Schuss auf die Brust des Ziels: zielen, abdrücken, loslassen. */
function shootAt(shooter: Actor, target: Actor, extra: Fields = {}): void {
  const aim = { ...aimAt(shooter, target), ...extra };
  run(2, [shooter, aim]);
  run(1, [shooter, { ...aim, buttons: Button.Fire }]);
}

function eventsOf(actor: Actor): ServerEvent[] {
  return actor.conn.events().flatMap((message) => message.events);
}

function typed<T extends ServerEvent>(actor: Actor, type: T['type']): T[] {
  return eventsOf(actor).filter((event): event is T => event.type === type);
}

const distance = (event: ShotEvent, to: { x: number; z: number }): number =>
  Math.hypot(event.ex - to.x, event.ez - to.z);

// ---------------------------------------------------------------------------

describe('combat: wer wirkt, muss sichtbar sein (Prompt 8.4 Regel 1)', () => {
  it('kein Schaden ohne Übertragung: Der Schütze steht im selben Snapshot beim Getroffenen und bleibt 3 Sekunden', async () => {
    // Das Opfer sieht den Schützen nie von selbst (er steht für es hinter einer Ecke).
    await setup({ visible: (viewer, target) => !(viewer.uid === 'v' && target.uid === 's') });
    const shooter = join('s', 'crew');
    const victim = join('v', 'police');
    place(shooter, -30, -30);
    place(victim, -30, -20);
    run(6);
    expect(h.handleOf(victim.conn, shooter.player)).toBe(0);

    shootAt(shooter, victim);
    expect(victim.player.comp.life.health).toBeLessThan(MAX_HEALTH);
    // Im Snapshot des Ticks, in dem der Schaden entstand, steht der Schütze beim Opfer.
    expect(isHandle(h.handleOf(victim.conn, shooter.player))).toBe(true);
    expect(h.seen(victim.conn, shooter.player)).toBeDefined();
    expect(victim.conn.lastSnapshot()!.tick).toBe(h.world.tick);
    expect(typed(victim, EventType.Damage)).toHaveLength(1);
    // Der Wächter hat bemerkt, dass der Schütze vorher nicht übertragen wurde (Fehler bei uns).
    expect(h.world.stats.get('invisible_damage_total')).toBe(1);
    expect(h.telemetry.count('invisible_damage')).toBe(1);

    const force = h.world.limits.fog.forceTicks;
    run(force - 1);
    expect(isHandle(h.handleOf(victim.conn, shooter.player))).toBe(true);
    run(2);
    expect(h.handleOf(victim.conn, shooter.player)).toBe(0);
  });

  it('zählt in einem Gefecht mit Sichtkontakt keinen unsichtbaren Schaden', async () => {
    await setup();
    const shooter = join('s', 'crew');
    const victim = join('v', 'police');
    place(shooter, -30, -30);
    place(victim, -30, -20);
    run(6);
    shootAt(shooter, victim);
    expect(victim.player.comp.life.health).toBeLessThan(MAX_HEALTH);
    expect(typed(shooter, EventType.HitConfirm)).toHaveLength(1);
    expect(h.world.stats.get('invisible_damage_total')).toBe(0);
    expect(h.world.stats.get('invisible_damage_env_total')).toBe(0);
  });

  it('kein HitConfirm für nicht übertragene Opfer, und die Schussbahn verrät ihren Ort nicht', async () => {
    let blind = true;
    await setup({
      visible: (viewer, target) => {
        if (target.uid !== 'v') return true;
        // Der Schütze (solange blind) und der zweite Zeuge bekommen das Opfer nicht.
        return !(viewer.uid === 'w2' || (blind && viewer.uid === 's'));
      },
    });
    const shooter = join('s', 'crew');
    const victim = join('v', 'police');
    const sees = join('w1', 'crew');
    const half = join('w2', 'crew');
    place(shooter, -30, -30);
    place(victim, -30, -20);
    place(sees, -36, -26);
    place(half, -36, -28);
    run(6);
    expect(h.handleOf(shooter.conn, victim.player)).toBe(0);
    expect(h.handleOf(half.conn, victim.player)).toBe(0);
    const at = { x: victim.player.state.x, z: victim.player.state.z };

    // Angriff: ins Dunkle schießen (hier mit den echten Winkeln) und auf die Anzeige achten.
    shootAt(shooter, victim);
    expect(victim.player.comp.life.health).toBeLessThan(MAX_HEALTH);
    expect(typed(shooter, EventType.HitConfirm)).toEqual([]);
    for (const actor of [shooter, half]) {
      const shots = typed<ShotEvent>(actor, EventType.Shot);
      expect(shots).toHaveLength(1);
      // Verhüllt: kein Treffer an einer Figur, Endpunkt in der Welt dahinter.
      expect(shots[0]!.impact).not.toBe(ShotImpact.Character);
      expect(distance(shots[0]!, at)).toBeGreaterThan(5);
    }
    // Wer das Opfer übertragen bekommt, sieht den Schuss, wie er war.
    const real = typed<ShotEvent>(sees, EventType.Shot);
    expect(real).toHaveLength(1);
    expect(real[0]!.impact).toBe(ShotImpact.Character);
    expect(distance(real[0]!, at)).toBeLessThan(1);
    // Das Opfer erfährt nur die Richtung, und es bekommt den Schützen übertragen.
    expect(typed(victim, EventType.Damage)).toHaveLength(1);
    expect(isHandle(h.handleOf(victim.conn, shooter.player))).toBe(true);

    // Gegenprobe: Mit übertragenem Opfer gibt es Bestätigung und echte Schussbahn.
    blind = false;
    run(12);
    expect(isHandle(h.handleOf(shooter.conn, victim.player))).toBe(true);
    shootAt(shooter, victim);
    expect(typed(shooter, EventType.HitConfirm)).toHaveLength(1);
    const own = typed<ShotEvent>(shooter, EventType.Shot);
    expect(own).toHaveLength(2);
    expect(own[1]!.impact).toBe(ShotImpact.Character);
    expect(distance(own[1]!, at)).toBeLessThan(1);
  });

  it('trifft keine Figur, die nicht Teil der Welt ist, auch nicht zurückgespult', async () => {
    await setup();
    const shooter = join('s', 'crew');
    const target = join('t', 'police');
    place(shooter, -30, -30);
    place(target, -30, -20);
    run(8);
    const movement = h.system<MovementApi>('movement');
    const spot = { ...target.player.state };
    // Eben stand sie noch da (und so sieht der Schütze sie noch): jetzt ist sie fort.
    movement.detach(target.player, spot);
    const aim = aimAt(shooter, target);
    run(1, [shooter, { ...aim, buttons: Button.Fire }]);
    expect(shooter.player.comp.combat.shotsFired).toBe(1);
    expect(target.player.comp.life.health).toBe(MAX_HEALTH);
    expect(typed(shooter, EventType.HitConfirm)).toEqual([]);
    expect(typed<ShotEvent>(shooter, EventType.Shot)[0]!.impact).not.toBe(ShotImpact.Character);
    // Zurück in der Welt und wieder gesehen: wieder treffbar.
    movement.attach(target.player, spot, 0);
    run(20);
    shootAt(shooter, target);
    expect(target.player.comp.life.health).toBeLessThan(MAX_HEALTH);
  });

  it('kein Schuss ohne canAct: Eine Figur ohne gültige Position schießt nicht', async () => {
    await setup();
    const shooter = join('s', 'crew');
    const watcher = join('w', 'police');
    place(shooter, -30, -30);
    place(watcher, -30, -20);
    run(8);
    const ammo = shooter.player.comp.combat.slots[0]!.ammo;
    // Außerhalb der Karte: keine gültige Zelle (Prompt 8.4 Regel 2).
    place(shooter, 40, 125);
    expect(interact.canAct(shooter.player)).toBe(false);
    run(20, [shooter, (i) => (i % 2 === 0 ? { buttons: Button.Fire } : {})]);
    expect(shooter.player.comp.combat.shotsFired).toBe(0);
    expect(shooter.player.comp.combat.slots[0]!.ammo).toBe(ammo);
    expect(eventsOf(shooter)).toEqual([]);
    expect(eventsOf(watcher)).toEqual([]);
    expect(wanted.heatOf(shooter.player)).toBe(0);
    // Nach dem Zurücksetzen (1 Sekunde) steht sie wieder gültig und kann schießen.
    run(h.world.limits.fog.invalidResetTicks);
    expect(interact.canAct(shooter.player)).toBe(true);
    run(1, [shooter, { buttons: Button.Fire }]);
    expect(shooter.player.comp.combat.shotsFired).toBe(1);
  });

  it('merkt jeden Schuss als Wirkung und macht pro Schuss genau ein Geräusch', async () => {
    await setup();
    const robber = join('r', 'crew');
    const cop = join('c', 'police');
    place(robber, -30, -30);
    place(cop, -30, -20);
    run(6);
    const noise = vi.spyOn(h.system<SoundSystem>('sound'), 'noise');
    expect(interact.lastEffectTick(robber.player)).toBe(Number.NEGATIVE_INFINITY);
    run(1, [robber, { buttons: Button.Fire }]);
    expect(interact.lastEffectTick(robber.player)).toBe(h.world.tick);
    expect(noise.mock.calls).toEqual([[robber.player, SoundKind.Shot]]);
    // Schrot: acht Kugeln, ein Geräusch.
    const shotgun = LOADOUTS.crew.indexOf(WeaponId.Shotgun);
    expect(WEAPONS[WeaponId.Shotgun].pellets).toBeGreaterThan(1);
    run(DRAW_TICKS + 1, [robber, { slot: shotgun }]);
    run(1, [robber, { slot: shotgun, buttons: Button.Fire }]);
    expect(noise.mock.calls.slice(1)).toEqual([[robber.player, SoundKind.Shot]]);
    // Der Taser klingt anders.
    const taser = LOADOUTS.police.indexOf(WeaponId.Taser);
    run(DRAW_TICKS + 1, [cop, { slot: taser }]);
    run(1, [cop, { slot: taser, buttons: Button.Fire }]);
    expect(noise.mock.calls.slice(2)).toEqual([[cop.player, SoundKind.Taser]]);
    expect(interact.lastEffectTick(cop.player)).toBe(h.world.tick);
  });

  it('zeigt anderen das Nachladen als Aktivität', async () => {
    await setup();
    const a = join('a', 'crew');
    const watcher = join('w', 'crew');
    place(a, -30, -30);
    place(watcher, -30, -25);
    run(6);
    run(1, [a, { buttons: Button.Fire }]);
    run(1);
    run(3, [a, { buttons: Button.Reload }]);
    expect(a.player.comp.combat.reloadTicks).toBeGreaterThan(0);
    const seen = h.seen(watcher.conn, a.player)!;
    expect(seen.activity).toBe(Activity.Reload);
    expect(seen.left).toBeGreaterThan(0);
    run(WEAPONS[WeaponId.Pistol].reloadTicks);
    expect(h.seen(watcher.conn, a.player)!.activity).toBe(Activity.None);
  });

  it('keine Waffe reicht über 250 m: nie weiter, als Figuren übertragen werden', async () => {
    for (const weapon of Object.values(WEAPONS)) {
      expect(weapon.range, String(weapon.id)).toBeLessThanOrEqual(MAX_WEAPON_RANGE);
    }
    expect(MAX_WEAPON_RANGE).toBeLessThanOrEqual(VIEW_RANGE.clear);
    // Nachgestellt auf der freien Achse des Blockviertels mit der weitesten Waffe (Gewehr).
    h = await createHarness({ level: FOGTEST_LEVEL, visible: () => true });
    actors = [];
    life = h.system<LifecycleSystem>('lifecycle');
    wanted = h.system<HeatSystem>('heat');
    const cop = join('c', 'police');
    const robber = join('r', 'crew');
    const axis = FOGTEST_MARKS.axis;
    const range = WEAPONS[WeaponId.Rifle].range;
    wanted.setHeat(robber.player, 5);
    const rifle = LOADOUTS.police.indexOf(WeaponId.Rifle);
    place(cop, axis.from[0], axis.from[2] + 10);
    run(DRAW_TICKS + 2, [cop, { slot: rifle }]);
    for (const [far, hit] of [
      [range + 5, false],
      [range - 30, true],
    ] as const) {
      place(robber, axis.from[0], axis.from[2] + 10 + far);
      run(12, [cop, { slot: rifle }]);
      expect(isHandle(h.handleOf(cop.conn, robber.player))).toBe(true);
      const health = robber.player.comp.life.health;
      for (let shot = 0; shot < 3; shot++) {
        shootAt(cop, robber, { slot: rifle });
        run(WEAPONS[WeaponId.Rifle].fireIntervalTicks + 2, [cop, { slot: rifle }]);
      }
      expect(robber.player.comp.life.health < health, `${far} m`).toBe(hit);
    }
  });
});

// ---------------------------------------------------------------------------

describe('lifecycle: Tod, Zelle und Respawn (docs/design/M3.md 4.11)', () => {
  it('lässt eine K.-o.-Figur 2 Sekunden sichtbar liegen und nimmt sie dann aus der Welt', async () => {
    await setup();
    const victim = join('v', 'crew');
    const watcher = join('w', 'police');
    place(victim, -30, -30);
    place(watcher, -30, -22);
    run(6);
    const handle = h.handleOf(watcher.conn, victim.player);
    life.applyDamage(victim.player, 1000, watcher.player);
    const visible = h.world.limits.fog.deadVisibleTicks;
    run(visible - 1);
    expect(victim.player.detached).toBe(false);
    expect(h.seen(watcher.conn, victim.player)).toMatchObject({ status: PlayerStatus.Dead });
    run(1);
    // Ab jetzt wird die Figur niemandem mehr übertragen und kann nichts bewirken.
    expect(victim.player.detached).toBe(true);
    expect(interact.canAct(victim.player)).toBe(false);
    expect(h.handleOf(watcher.conn, victim.player)).toBe(0);
    expect(watcher.conn.lastSnapshot()!.raw.removed).toEqual([handle]);
    expect(watcher.conn.entity(handle)).toBeUndefined();
    // Sie selbst erfährt ihren Zustand weiter aus dem eigenen Snapshot.
    expect(victim.conn.lastSnapshot()!.self.status).toBe(PlayerStatus.Dead);
    const spot = { ...victim.player.state };
    run(30, [victim, { moveZ: 127, buttons: Button.Sprint | Button.Fire }]);
    expect(victim.player.state).toEqual(spot);
    expect(victim.player.comp.combat.shotsFired).toBe(0);
  });

  it('stellt die Figur beim Respawn wieder in die Welt: jeder Beobachter bekommt sie komplett neu', async () => {
    await setup();
    const victim = join('v', 'crew');
    const watcher = join('w', 'crew');
    place(victim, -30, -30);
    run(6);
    life.applyDamage(victim.player, 1000, null);
    run(h.world.limits.fog.deadVisibleTicks + 5);
    expect(victim.player.detached).toBe(true);
    expect(h.handleOf(watcher.conn, victim.player)).toBe(0);
    life.respawn(victim.player);
    expect(victim.player.detached).toBe(false);
    expect(victim.player.comp.life).toMatchObject({
      status: PlayerStatus.Alive,
      health: MAX_HEALTH,
    });
    run(1);
    const handle = h.handleOf(watcher.conn, victim.player);
    expect(isHandle(handle)).toBe(true);
    const record = watcher.conn.lastSnapshot()!.raw.entities.find((e) => e.handle === handle)!;
    // Voller Datensatz (Bit Full), kein Delta über den Sprung hinweg (Prompt 8.4 Regel 3).
    expect(record.mask).toBe(1);
    expect(h.seen(watcher.conn, victim.player)).toMatchObject({ status: PlayerStatus.Alive });
    expect(interact.canAct(victim.player)).toBe(true);
  });

  it('nimmt eine Figur in der Zelle aus der Welt und stellt sie danach wieder hinein', async () => {
    await setup();
    const robber = join('r', 'crew');
    const cop = join('c', 'police');
    place(robber, -30, -30);
    place(cop, -30, -28.5);
    run(6);
    life.stun(robber.player, 600);
    expect(life.setStatus(robber.player, PlayerStatus.Cuffed, 30, ArrestKind.Taser)).toBe(true);
    expect(robber.player.detached).toBe(false);
    run(30);
    expect(life.statusOf(robber.player)).toBe(PlayerStatus.Jailed);
    expect(robber.player.detached).toBe(true);
    expect(interact.canAct(robber.player)).toBe(false);
    run(2);
    expect(h.handleOf(cop.conn, robber.player)).toBe(0);
    // Auch in der Zelle: kein Schuss, kein Schaden, keine Bewegung.
    run(30, [robber, { moveZ: 127, buttons: Button.Fire }]);
    expect(robber.player.comp.combat.shotsFired).toBe(0);
    expect(life.applyDamage(robber.player, 50, cop.player).applied).toBe(0);
    run(JAIL_TICKS[ArrestKind.Taser] - 33);
    expect(life.statusOf(robber.player)).toBe(PlayerStatus.Jailed);
    run(1);
    expect(life.statusOf(robber.player)).toBe(PlayerStatus.Alive);
    expect(robber.player.detached).toBe(false);
    expect(interact.canAct(robber.player)).toBe(true);
  });

  it('zeigt nach einem Rauswurf weder eine Leiche am Spawn noch einen Häftling', async () => {
    await setup();
    const watcher = join('w', 'crew');
    const dead = join('d', 'crew');
    const jailed = join('j', 'crew');
    run(6);
    life.breakProtection(dead.player);
    life.applyDamage(dead.player, 1000, null);
    life.stun(jailed.player, 600);
    // Rauswurf wegen Protokollfehler, dann sofort neu anmelden: Die Strafe gilt weiter.
    for (const actor of [dead, jailed]) {
      h.shard.onMessage(actor.conn, new TextEncoder().encode('{}'), false);
      expect(actor.conn.closed).toBe(true);
    }
    const deadAgain = join('d', 'crew');
    const jailedAgain = join('j', 'crew');
    expect(life.statusOf(deadAgain.player)).toBe(PlayerStatus.Dead);
    expect(life.statusOf(jailedAgain.player)).toBe(PlayerStatus.Jailed);
    for (const actor of [deadAgain, jailedAgain]) {
      expect(actor.player.detached).toBe(true);
      expect(interact.canAct(actor.player)).toBe(false);
    }
    run(5);
    expect(h.handleOf(watcher.conn, deadAgain.player)).toBe(0);
    expect(h.handleOf(watcher.conn, jailedAgain.player)).toBe(0);
    expect(watcher.conn.lastSnapshot()!.entities).toEqual([]);
  });

  it('meldet einen K. o. mit Namen nur den Beteiligten und ihrem Team, ohne Ort und nie an alle', async () => {
    // Die Teammitglieder und die Fremde stehen weit weg und sehen vom Geschehen nichts.
    await setup({ visible: (viewer) => !['km', 'vm', 'o'].includes(viewer.uid) });
    const killer = { conn: h.join('k', 'Kira', { side: 'crew', party: 3 }), player: h.player('k') };
    const killerMate = {
      conn: h.join('km', 'Kai', { side: 'crew', party: 3 }),
      player: h.player('km'),
    };
    const victim = {
      conn: h.join('v', 'Vera', { side: 'police', party: 5 }),
      player: h.player('v'),
    };
    const victimMate = {
      conn: h.join('vm', 'Vito', { side: 'police', party: 5 }),
      player: h.player('vm'),
    };
    // Gleiche Party-Nummer wie das Opfer, aber andere Seite: kein Team.
    const other = { conn: h.join('o', 'Olga', { side: 'crew', party: 5 }), player: h.player('o') };
    const bystander = { conn: h.join('b', 'Bo', { side: 'police' }), player: h.player('b') };
    actors.push(killer, killerMate, victim, victimMate, other, bystander);
    place(killer, -30, -30);
    place(victim, -30, -20);
    place(bystander, -33, -22);
    place(killerMate, 30, 30);
    place(victimMate, 30, 20);
    place(other, 20, 30);
    run(6);
    life.applyDamage(victim.player, 1000, killer.player);
    run(1);
    const line = { type: EventType.Feed, kind: FeedKind.Knockout, actor: 'Kira', subject: 'Vera' };
    const feed = (actor: Actor): ServerEvent[] => typed(actor, EventType.Feed);
    for (const involved of [killer, killerMate, victim, victimMate]) {
      expect(feed(involved), involved.player.name).toEqual([line]);
    }
    // Wer daneben stand, sah den Tod (Died mit seinem Handle), bekommt aber keinen Namen.
    expect(feed(bystander)).toEqual([]);
    expect(typed(bystander, EventType.Died)).toHaveLength(1);
    expect(feed(other)).toEqual([]);
    // Das Team weit weg erfährt nur die Namen: kein Handle, kein Ort im Ereignis.
    expect(eventsOf(killerMate)).toEqual([line]);
    expect(Object.keys(line).sort()).toEqual(['actor', 'kind', 'subject', 'type']);
    // Ohne Verursacher (Sturz, Admin): leerer Name, nur an das Opfer und sein Team.
    life.breakProtection(killer.player);
    expect(life.setStatus(killer.player, PlayerStatus.Dead)).toBe(true);
    run(1);
    const alone = { type: EventType.Feed, kind: FeedKind.Knockout, actor: '', subject: 'Kira' };
    expect(feed(killer)).toEqual([line, alone]);
    expect(feed(killerMate)).toEqual([line, alone]);
    expect(feed(victim)).toEqual([line]);
  });
});

// ---------------------------------------------------------------------------

describe('wanted: Fahndungsstufe fremder Figuren (docs/design/M3.md 2.4)', () => {
  it('überträgt Heat nur an Polizisten, an alle anderen 0', async () => {
    await setup();
    const robber = join('r', 'crew');
    const crew = join('k', 'crew');
    const cop = join('c', 'police');
    const partner = join('p', 'police');
    wanted.setHeat(robber.player, 4);
    run(4);
    expect(robber.conn.lastSnapshot()!.self.heat).toBe(4);
    expect(h.seen(cop.conn, robber.player)!.heat).toBe(4);
    expect(h.seen(partner.conn, robber.player)!.heat).toBe(4);
    // Info-ESP: Ein Räuber liest am Heat fremder Räuber nichts ab.
    expect(h.seen(crew.conn, robber.player)!.heat).toBe(0);
    // Polizisten haben nie Heat, auch nicht füreinander.
    expect(h.seen(cop.conn, partner.player)!.heat).toBe(0);
    wanted.setHeat(robber.player, 0);
    run(4);
    expect(h.seen(cop.conn, robber.player)!.heat).toBe(0);
  });
});

// ---------------------------------------------------------------------------

describe('Wächter und Zeugen im Zusammenspiel', () => {
  it('macht einen Polizisten nach einem Taser-Treffer beim Getroffenen sichtbar', async () => {
    await setup({ visible: (viewer, target) => !(viewer.uid === 'r' && target.uid === 'c') });
    const robber = join('r', 'crew');
    const cop = join('c', 'police');
    place(robber, -30, -30);
    place(cop, -30, -25);
    wanted.setHeat(robber.player, 1);
    const taser = LOADOUTS.police.indexOf(WeaponId.Taser);
    run(DRAW_TICKS + 2, [cop, { slot: taser }]);
    expect(h.handleOf(robber.conn, cop.player)).toBe(0);
    shootAt(cop, robber, { slot: taser });
    expect(life.statusOf(robber.player)).toBe(PlayerStatus.Stunned);
    expect(isHandle(h.handleOf(robber.conn, cop.player))).toBe(true);
    const interest = h.system<InterestSystem>('interest');
    expect(interest.view(robber.player).entities.map((entry) => entry.reason)).toEqual(['forced']);
  });
});

// ---------------------------------------------------------------------------
// Seit M5: Schüsse und Fahrzeuge (docs/design/M5.md 4.10, 8.3)
// ---------------------------------------------------------------------------

describe('combat und Fahrzeuge (docs/design/M5.md 4.10)', () => {
  function vehicles(): VehiclesSystem {
    return h.system<VehiclesSystem>('vehicles');
  }

  /** Fahrzeug am Boden mit Fahrtrichtung +z, gehört actor und seinem Team. */
  function carFor(actor: Actor, model: VehicleModelId, x: number, z: number): Vehicle {
    const car = vehicles().spawn(model, { x, y: 0, z }, 0, model === 5 ? 'service' : 'owned');
    if (!car) throw new Error('Kein Fahrzeug');
    car.owner = actor.player.id;
    car.team = { faction: actor.player.faction, party: actor.player.party };
    expect(vehicles().board(actor.player, car, 0)).toBe(true);
    return car;
  }

  /** Zielen auf einen Punkt (Fadenkreuz der Server-Kamera), abdrücken, loslassen. */
  function shootAtPoint(shooter: Actor, point: { x: number; y: number; z: number }): void {
    const feet = shooter.player.state;
    let aim = anglesTo({ x: feet.x, y: feet.y + CAMERA.pivotHeight, z: feet.z }, point);
    for (let i = 0; i < 8; i++) {
      aim = anglesTo(cameraPosition(h.sim, feet, aim.yaw, aim.pitch, false), point);
    }
    run(2, [shooter, aim]);
    run(1, [shooter, { ...aim, buttons: Button.Fire }]);
    run(2, [shooter, aim]);
  }

  it('macht den Schützen nach einem Treffer am Fahrzeug bei den Insassen sichtbar, ein Unbeteiligter hinter Wänden erfährt nichts von ihm', async () => {
    // Weder der Polizist im Wagen noch der Unbeteiligte sehen den Schützen von selbst.
    await setup({
      visible: (viewer, target) => !(target.uid === 's' && ['p', 'o'].includes(viewer.uid)),
    });
    const shooter = join('s', 'crew');
    const cop = join('p', 'police');
    const observer = join('o', 'crew');
    place(shooter, -38, -29.8);
    place(cop, -30, -30);
    place(observer, -45, -45);
    const car = carFor(cop, 5, -30, -30);
    run(6);
    expect(h.handleOf(cop.conn, shooter.player)).toBe(0);
    expect(h.handleOf(observer.conn, shooter.player)).toBe(0);
    const health = cop.player.comp.life.health;
    const observed = eventsOf(observer).length;

    // Karosserie unter der Fensterkante: Schaden am Wagen, der Insasse bleibt heil.
    shootAtPoint(shooter, { x: -30 - car.def.half.x, y: 0.7, z: -29.4 });
    expect(car.health).toBeLessThan(car.def.health);
    expect(cop.player.comp.life.health).toBe(health);
    // Wer wirkt, muss sichtbar sein (Prompt 8.4 Regel 1): erzwungen beim Insassen.
    expect(isHandle(h.handleOf(cop.conn, shooter.player))).toBe(true);
    const interest = h.system<InterestSystem>('interest');
    expect(
      interest.view(cop.player).entities.some((entry) => entry.target === shooter.player),
    ).toBe(true);
    // Der Unbeteiligte bekommt weder die Figur noch einen Schuss, Treffer oder Schaden.
    expect(h.handleOf(observer.conn, shooter.player)).toBe(0);
    expect(h.seen(observer.conn, shooter.player)).toBeUndefined();
    const later = eventsOf(observer).slice(observed);
    const revealing: readonly number[] = [EventType.Shot, EventType.HitConfirm, EventType.Damage];
    expect(later.filter((event) => revealing.includes(event.type))).toEqual([]);
  });

  it('schießt niemand mit player.mount: kein Schuss, kein Geräusch, kein Ereignis an andere', async () => {
    await setup();
    const robber = join('r', 'crew');
    const witness = join('w', 'crew');
    place(robber, -30, -30);
    place(witness, -36, -30);
    const car = carFor(robber, 1, -30, -30);
    run(DRAW_TICKS + 2);
    expect(robber.player.mount?.vehicle).toBe(car.id);
    const fired = robber.player.comp.combat.shotsFired;
    const own = eventsOf(robber).length;
    const seen = eventsOf(witness).length;
    run(10, [robber, { buttons: Button.Fire }]);
    run(10, [robber, (i) => ({ buttons: i % 2 === 0 ? Button.Fire : 0 })]);
    expect(robber.player.comp.combat.shotsFired).toBe(fired);
    const shotLike = (event: ServerEvent): boolean =>
      event.type === EventType.Shot ||
      (event.type === EventType.Sound &&
        (event.kind === SoundKind.Shot || event.kind === SoundKind.Taser));
    expect(eventsOf(robber).slice(own).filter(shotLike)).toEqual([]);
    expect(eventsOf(witness).slice(seen).filter(shotLike)).toEqual([]);
  });

  it('trifft Insassen nur durch die Kabine an Kopf oder Rumpf, ein Treffer an der Karosserie endet dort', async () => {
    await setup();
    const shooter = join('s', 'crew');
    const cop = join('p', 'police');
    place(shooter, -38, -29.8);
    place(cop, -30, -30);
    const car = carFor(cop, 5, -30, -30);
    run(6);
    const seat = seatPosition(car.state, car.def, 0);
    const health = cop.player.comp.life.health;

    // Auf Höhe der Hüfte des Sitzenden liegt die Karosserie davor: Die Kugel bleibt dort.
    shootAtPoint(shooter, { x: seat.x, y: seat.y + 0.2, z: seat.z });
    expect(cop.player.comp.life.health).toBe(health);
    expect(car.health).toBeLessThan(car.def.health);
    const damaged = car.health;
    const confirms = (): HitConfirmEvent[] => typed<HitConfirmEvent>(shooter, EventType.HitConfirm);
    expect(confirms().at(-1)?.zone).toBe(WireHitZone.Body);

    // Durch das Seitenfenster auf den Kopf: Der Insasse wird getroffen, der Wagen nicht.
    run(WEAPONS[WeaponId.Pistol].recoilRecoveryTicks + 2);
    shootAtPoint(shooter, { x: seat.x, y: seat.y + SEATED.head - 0.1, z: seat.z });
    expect(cop.player.comp.life.health).toBeLessThan(health);
    expect(car.health).toBe(damaged);
    expect([WireHitZone.Head, WireHitZone.Torso]).toContain(confirms().at(-1)?.zone);
  });
});
