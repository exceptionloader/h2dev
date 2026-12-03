import { MemoryShotSink, SHOT_ANGLE_HISTORY, isValidShotRecord } from '@heatrush/anticheat';
import { GRAYBOX_LEVEL, defaultOutfit, type BoxDef, type LevelDef } from '@heatrush/content';
import {
  Button,
  EventType,
  Faction,
  ID_SELF,
  PlayerStatus,
  SelfFlag,
  ShotImpact,
  WEAPON_SLOTS,
  isHandle,
  unpackLook,
  type ServerEvent,
} from '@heatrush/protocol';
import {
  CAMERA,
  HitZone,
  LOADOUTS,
  SimWorld,
  VEHICLES,
  VehiclePart,
  WEAPONS,
  WeaponId,
  cameraPosition,
  muzzlePosition,
  rayVsCharacter,
  rayVsVehicle,
  vehicleSpawn,
  viewDirection,
  type VehicleModelId,
  type Vec3,
  type WeaponDef,
} from '@heatrush/sim';
import { afterEach, describe, expect, it } from 'vitest';
import {
  anglesTo,
  holdFire,
  rapidFire,
  slotOutsideLoadout,
  type Angles,
  type CombatAttack,
} from '@heatrush/redteam';
import { SeededRandom, type LifecycleSystem, type HeatSystem } from '../src/index';
import { DRAW_TICKS, hitEffect, type CombatSystem } from '../src/systems/combat';
import { EngagementSystem } from '../src/systems/engagement';
import { DEFAULT_LIMITS } from '../src/limits';
import type { Player } from '../src/world/player';
import type { World } from '../src/world/world';
import { HISTORY_TICKS, PoseHistory, type Pose } from '../src/systems/history';
import { PORTSOLANO_SERVER, type PortSolanoServerDef } from '../src/content/portsolano.server';
import { yawUnitsOf, type TrafficSystem } from '../src/systems/traffic';
import { recordObjectIds } from '../src/visibility/pvs';
import { OpenPvs } from '../src/visibility/types';
import { NpcFlag, NpcKind, NpcState } from '../src/world/npcs';
import { createHarness, type FakeConnection, type Harness } from './helpers';

type Fields = NonNullable<Parameters<Harness['input']>[1]>;
type Side = 'crew' | 'police';

/** Höhen über den Füßen: Kopf, Rumpf, Beine (siehe HITBOXES). */
const HEAD = 1.65;
const CHEST = 1.2;
const LEGS = 0.5;
const NORTH = 0;
const SOUTH = 32768;

function eventsOf<T extends ServerEvent['type']>(
  conn: FakeConnection,
  type: T,
): Extract<ServerEvent, { type: T }>[] {
  return conn
    .events()
    .flatMap((message) => message.events)
    .filter((event): event is Extract<ServerEvent, { type: T }> => event.type === type);
}

/** Liegt der Punkt in Geometrie? (Ein Strahl aus Geometrie heraus trifft sofort.) */
function insideGeometry(sim: SimWorld, point: Vec3): boolean {
  return sim.raycast(point.x, point.y, point.z, 0, -1, 0, 1e-3)?.distance === 0;
}

function at(feet: Vec3, height: number): Vec3 {
  return { x: feet.x, y: feet.y + height, z: feet.z };
}

/** Winkel, mit denen das Fadenkreuz der Server-Kamera genau auf point zeigt (Aimbot). */
function aimAt(sim: SimWorld, feet: Vec3, point: Vec3, aiming = false): Angles {
  let angles = anglesTo(at(feet, CAMERA.pivotHeight), point);
  for (let i = 0; i < 8; i++) {
    angles = anglesTo(cameraPosition(sim, feet, angles.yaw, angles.pitch, aiming), point);
  }
  return angles;
}

/**
 * Kleine Bühne über dem Harness: Figuren an feste Orte stellen und jedem Client pro Tick ein
 * Skript für seinen Eingabe-Frame geben. Ohne Skript stünde eine Figur nach 300 Ticks ohne
 * Eingabe vor dem Rauswurf.
 */
class Arena {
  readonly shots = new MemoryShotSink();
  readonly combat: CombatSystem;
  readonly life: LifecycleSystem;
  readonly wanted: HeatSystem;
  private readonly scripts = new Map<FakeConnection, (frame: number) => Fields>();
  /** Gewählter Slot pro Client, damit fireOnce nicht versehentlich die Waffe wechselt. */
  private readonly slots = new Map<FakeConnection, number>();
  private frame = 0;

  constructor(readonly h: Harness) {
    this.combat = h.system<CombatSystem>('combat');
    this.life = h.system<LifecycleSystem>('lifecycle');
    this.wanted = h.system<HeatSystem>('heat');
    this.combat.setShotSink(this.shots);
  }

  join(uid: string, side: Side, x: number, z: number, yaw = NORTH, slot = 0, party = 0) {
    const conn = this.h.join(uid, uid, party === 0 ? { side } : { side, party });
    const player = this.h.player(uid);
    player.state = { x, y: 0.05, z, vx: 0, vy: 0, vz: 0, flags: 0 };
    this.slots.set(conn, slot);
    this.script(conn, () => ({ yaw, slot }));
    return { conn, player };
  }

  /** Ab jetzt sendet conn pro Tick script(n), n zählt ab 0. */
  script(conn: FakeConnection, script: (frame: number) => Fields): void {
    const start = this.frame;
    this.scripts.set(conn, (frame) => script(frame - start));
  }

  attack(conn: FakeConnection, attack: CombatAttack, aim: () => Angles): void {
    this.script(conn, (frame) =>
      attack.frame({ frame, ackTick: conn.lastSnapshot()?.tick ?? 0, aim: aim() }),
    );
  }

  /** Einmal abdrücken (ein Tick), danach zielen ohne Feuer. */
  fireOnce(conn: FakeConnection, aim: Partial<Angles>, fields: Fields = {}): void {
    const slot = fields.slot ?? this.slots.get(conn) ?? 0;
    this.slots.set(conn, slot);
    this.script(conn, (frame) => ({
      ...aim,
      ...fields,
      slot,
      buttons: (frame === 0 ? Button.Fire : 0) | (fields.buttons ?? 0),
    }));
    this.run(6);
  }

  run(ticks: number): void {
    this.h.ticks(ticks, () => {
      for (const [conn, script] of this.scripts) {
        if (!conn.closed) this.h.input(conn, script(this.frame));
      }
      this.frame++;
    });
  }

  /** Figuren landen lassen und die Historie füllen. */
  settle(): void {
    this.run(HISTORY_TICKS + 5);
  }
}

let h: Harness | undefined;
let extraSim: SimWorld | undefined;

afterEach(() => {
  h?.dispose();
  h = undefined;
  extraSim?.dispose();
  extraSim = undefined;
});

async function arena(options: Parameters<typeof createHarness>[0] = {}): Promise<Arena> {
  h = await createHarness(options);
  return new Arena(h);
}

/** Schütze bei z = 15 mit Blick nach Norden, Ziel 10 m davor mit Blick zum Schützen. */
async function duel(
  shooterSide: Side,
  targetSide: Side,
  shooterSlot = 0,
  distance = 10,
  party = 0,
) {
  const a = await arena();
  const shooter = a.join('shooter', shooterSide, 40, 15, NORTH, shooterSlot, party);
  const target = a.join('target', targetSide, 40, 15 + distance, SOUTH, 0, party);
  const witness = a.join('witness', 'crew', 30, 15, NORTH);
  a.settle();
  a.life.breakProtection(target.player);
  const aim = (height: number, aiming = false): Angles =>
    aimAt(a.h.sim, shooter.player.state, at(target.player.state, height), aiming);
  return { a, shooter, target, witness, aim };
}

describe('Waffen, Munition und Nachladen', () => {
  it('zählt Magazin und Reserve nur auf dem Server und lädt in der Zeit der Waffe nach', async () => {
    const { a, shooter } = await duel('crew', 'police');
    const pistol = WEAPONS[WeaponId.Pistol];
    // Drei Schüsse, dann nachladen.
    a.script(shooter.conn, (frame) => ({
      buttons: frame % 6 === 0 && frame < 18 ? Button.Fire : 0,
    }));
    a.run(24);
    let self = shooter.conn.lastSnapshot()!.self;
    expect(a.shots.shots).toHaveLength(3);
    expect(self).toMatchObject({ slot: 0, ammo: 9, reserve: pistol.reserve });
    a.script(shooter.conn, (frame) => ({
      buttons: frame === 0 ? Button.Reload : Button.Fire,
    }));
    a.run(10);
    self = shooter.conn.lastSnapshot()!.self;
    // Während des Nachladens schießt die Waffe nicht, auch wenn der Abzug gedrückt ist.
    expect(self.flags & SelfFlag.Reloading).toBe(SelfFlag.Reloading);
    expect(a.shots.shots).toHaveLength(3);
    a.script(shooter.conn, () => ({}));
    a.run(pistol.reloadTicks);
    self = shooter.conn.lastSnapshot()!.self;
    expect(self.flags & SelfFlag.Reloading).toBe(0);
    expect(self).toMatchObject({ ammo: pistol.magazine, reserve: pistol.reserve - 3 });
  });

  it('lädt ein leeres Magazin beim Abdrücken nach und schießt erst danach wieder', async () => {
    const { a, shooter } = await duel('crew', 'police', 1);
    const smg = WEAPONS[WeaponId.Smg];
    a.script(shooter.conn, () => ({ slot: 1, buttons: Button.Fire }));
    a.run(2 * smg.magazine + 10);
    expect(a.shots.shots).toHaveLength(smg.magazine);
    expect(shooter.conn.lastSnapshot()!.self.flags & SelfFlag.Reloading).toBe(SelfFlag.Reloading);
    a.run(smg.reloadTicks);
    expect(a.shots.shots.length).toBeGreaterThan(smg.magazine);
    expect(shooter.player.comp.combat.slots[1]!.reserve).toBe(smg.reserve - smg.magazine);
  });

  it('bricht das Nachladen beim Slot-Wechsel ab und braucht Zeit zum Ziehen der Waffe', async () => {
    const { a, shooter } = await duel('crew', 'police');
    a.fireOnce(shooter.conn, {});
    a.script(shooter.conn, (frame) => ({ buttons: frame === 0 ? Button.Reload : 0 }));
    a.run(5);
    expect(a.combat.isReloading(shooter.player)).toBe(true);
    // Wechsel auf die Maschinenpistole mit gedrücktem Abzug: erst nach DRAW_TICKS ein Schuss.
    a.script(shooter.conn, () => ({ slot: 1, buttons: Button.Fire }));
    a.run(4);
    expect(a.combat.isReloading(shooter.player)).toBe(false);
    const switchTick = a.h.world.tick;
    a.run(DRAW_TICKS + 2);
    const smgShots = a.shots.shots.filter((shot) => shot.weapon === WeaponId.Smg);
    expect(smgShots.length).toBeGreaterThan(0);
    expect(smgShots[0]!.tick - switchTick).toBeGreaterThanOrEqual(DRAW_TICKS - 1);
    // Das Nachladen der Pistole ist verfallen: Sie hat weiter 11 Schuss.
    expect(shooter.player.comp.combat.slots[0]!.ammo).toBe(11);
  });

  it('setzt den Rückstoß durch einen Slot-Wechsel nie schneller zurück als durch Warten', () => {
    for (const weapon of Object.values(WEAPONS)) {
      // Nur Waffen, deren Feuerstoß den nächsten Schuss überdauert, haben Rückstoß aufzuholen.
      if (weapon.recoilRecoveryTicks <= weapon.fireIntervalTicks) continue;
      expect(DRAW_TICKS).toBeGreaterThanOrEqual(weapon.recoilRecoveryTicks);
    }
  });

  it('füllt nach dem Respawn alle Magazine wieder auf', async () => {
    const { a, shooter } = await duel('crew', 'police', 1);
    a.script(shooter.conn, () => ({ slot: 1, buttons: Button.Fire }));
    a.run(20);
    expect(shooter.player.comp.combat.slots[1]!.ammo).toBeLessThan(WEAPONS[WeaponId.Smg].magazine);
    a.life.setStatus(shooter.player, PlayerStatus.Dead);
    a.life.respawn(shooter.player);
    expect(shooter.player.comp.combat.slots[1]).toEqual({
      ammo: WEAPONS[WeaponId.Smg].magazine,
      reserve: WEAPONS[WeaponId.Smg].reserve,
    });
    expect(shooter.player.comp.combat.burst).toBe(0);
  });

  it('meldet Feuerstoß-Zähler und Waffe im eigenen Zustand, anderen nur die sichtbare Waffe', async () => {
    const { a, shooter, witness } = await duel('crew', 'police', 1);
    a.script(shooter.conn, (frame) => ({ slot: 1, buttons: frame < 6 ? Button.Fire : 0 }));
    a.run(9);
    const self = shooter.conn.lastSnapshot()!.self;
    expect(self.slot).toBe(1);
    expect(self.burst).toBe(3);
    expect(self.ammo).toBe(WEAPONS[WeaponId.Smg].magazine - 3);
    // Nach der Erholzeit beginnt der Feuerstoß neu.
    a.run(WEAPONS[WeaponId.Smg].recoilRecoveryTicks + 1);
    expect(shooter.conn.lastSnapshot()!.self.burst).toBe(0);
    // Andere sehen die Waffe in der Hand und das Outfit. Slot und Seite sind keine Felder mehr.
    const seen = a.h.seen(witness.conn, shooter.player)!;
    expect(unpackLook(seen.look)).toEqual({
      weapon: WeaponId.Smg,
      outfit: defaultOutfit('crew'),
      loot: 0,
      hot: false,
      heat: 0,
    });
    expect(seen.weapon).toBe(LOADOUTS.crew[1]);
  });
});

describe('Treffer und Ereignisse', () => {
  it('trifft die Zone, auf die das Fadenkreuz der Server-Kamera zeigt', async () => {
    const { a, shooter, target, aim } = await duel('crew', 'police');
    const pistol = WEAPONS[WeaponId.Pistol];
    for (const [height, zone] of [
      [HEAD, HitZone.Head],
      [CHEST, HitZone.Torso],
      [LEGS, HitZone.Legs],
    ] as const) {
      target.player.comp.life.health = 100;
      a.fireOnce(shooter.conn, aim(height));
      // Erholzeit abwarten, damit jeder Schuss ohne Rückstoß fällt.
      a.run(WEAPONS[WeaponId.Pistol].recoilRecoveryTicks);
      expect(a.shots.shots.at(-1)!.zone).toBe(zone);
      const expected = {
        [HitZone.Head]: pistol.damage.head,
        [HitZone.Torso]: pistol.damage.torso,
        [HitZone.Legs]: pistol.damage.legs,
      };
      expect(100 - target.player.comp.life.health).toBe(expected[zone]);
    }
    // Auch beim Zielen (Kamera näher an der Schulter) trifft das Fadenkreuz.
    target.player.comp.life.health = 100;
    a.fireOnce(shooter.conn, aim(HEAD, true), { buttons: Button.Aim });
    expect(a.shots.shots.at(-1)!.zone).toBe(HitZone.Head);
  });

  it('schickt Shot an Schützen und Zeugen, HitConfirm nur dem Schützen, Damage nur dem Opfer', async () => {
    const { a, shooter, target, witness, aim } = await duel('police', 'crew', 2);
    a.wanted.setHeat(target.player, 3);
    a.fireOnce(shooter.conn, aim(HEAD));
    const shot = eventsOf(shooter.conn, EventType.Shot);
    expect(shot).toHaveLength(1);
    // Der Schütze selbst steht als ID_SELF im Ereignis, beim Zeugen unter dessen Handle.
    expect(shot[0]).toMatchObject({
      shooter: ID_SELF,
      weapon: WeaponId.Rifle,
      impact: ShotImpact.Character,
    });
    const shooterHandle = a.h.handleOf(witness.conn, shooter.player);
    expect(isHandle(shooterHandle)).toBe(true);
    expect(eventsOf(witness.conn, EventType.Shot)).toEqual([
      { ...shot[0], shooter: shooterHandle },
    ]);
    // Das Gewehr tötet mit einem Kopftreffer.
    expect(eventsOf(shooter.conn, EventType.HitConfirm)).toEqual([
      { type: EventType.HitConfirm, zone: HitZone.Head, lethal: true },
    ]);
    expect(eventsOf(witness.conn, EventType.HitConfirm)).toHaveLength(0);
    expect(eventsOf(target.conn, EventType.HitConfirm)).toHaveLength(0);
    const damage = eventsOf(target.conn, EventType.Damage);
    expect(damage).toHaveLength(1);
    expect(damage[0]!.amount).toBe(100);
    // Richtung, aus der die Kugel kam (zur Mündung des Schützen), nie seine Position.
    // Abweichung nur durch die Streuung des Gewehrs.
    const muzzle = muzzlePosition(shooter.player.state, shooter.player.yaw);
    const expected = anglesTo(at(target.player.state, HEAD), muzzle).yaw;
    expect(Math.abs(damage[0]!.fromYaw - expected)).toBeLessThan(20);
    expect(Math.abs(damage[0]!.fromYaw - SOUTH)).toBeLessThan(400);
    expect(eventsOf(witness.conn, EventType.Damage)).toHaveLength(0);
    expect(eventsOf(shooter.conn, EventType.Damage)).toHaveLength(0);
    expect(target.player.comp.life.status).toBe(PlayerStatus.Dead);
    const died = eventsOf(shooter.conn, EventType.Died);
    expect(died).toHaveLength(1);
    expect(a.h.playerByHandle(shooter.conn, died[0]!.victim)).toBe(target.player);
    expect(isHandle(died[0]!.victim)).toBe(true);
  });

  it('wertet Schrot als mehrere Kugeln, mit einem Treffer-Ereignis pro Ziel', async () => {
    const { a, shooter, target, witness, aim } = await duel('crew', 'police', 2, 5);
    const shotgun = WEAPONS[WeaponId.Shotgun];
    a.script(shooter.conn, () => ({ slot: 2 }));
    a.run(DRAW_TICKS);
    a.fireOnce(shooter.conn, aim(CHEST), { slot: 2 });
    expect(eventsOf(shooter.conn, EventType.Shot)).toHaveLength(shotgun.pellets);
    expect(eventsOf(witness.conn, EventType.Shot)).toHaveLength(1);
    const hits = eventsOf(shooter.conn, EventType.Shot).filter(
      (event) => event.impact === ShotImpact.Character,
    );
    expect(hits.length).toBeGreaterThan(2);
    expect(eventsOf(shooter.conn, EventType.HitConfirm)).toHaveLength(1);
    const damage = eventsOf(target.conn, EventType.Damage);
    expect(damage).toHaveLength(1);
    expect(damage[0]!.amount).toBe(100 - target.player.comp.life.health);
    expect(damage[0]!.amount).toBeGreaterThan(shotgun.damage.torso);
    expect(a.shots.shots).toHaveLength(1);
  });

  it('betäubt mit dem Taser ab Heat 1 ohne Schaden, auf höchstens 8 m', async () => {
    const { a, shooter, target, aim } = await duel('police', 'crew', 1, 6);
    a.script(shooter.conn, () => ({ slot: 1 }));
    a.run(DRAW_TICKS);
    a.wanted.setHeat(target.player, 1);
    a.fireOnce(shooter.conn, aim(CHEST), { slot: 1 });
    expect(target.player.comp.life.status).toBe(PlayerStatus.Stunned);
    expect(target.player.comp.life.health).toBe(100);
    expect(eventsOf(shooter.conn, EventType.HitConfirm)).toEqual([
      { type: EventType.HitConfirm, zone: HitZone.Torso, lethal: false },
    ]);
    expect(eventsOf(target.conn, EventType.Damage)[0]!.amount).toBe(0);
    a.h.dispose();
    h = undefined;

    // Weiter als 8 m trifft der Taser nichts.
    const far = await duel('police', 'crew', 1, 10);
    far.a.script(far.shooter.conn, () => ({ slot: 1 }));
    far.a.run(DRAW_TICKS);
    far.a.wanted.setHeat(far.target.player, 1);
    far.a.fireOnce(far.shooter.conn, far.aim(CHEST), { slot: 1 });
    expect(far.target.player.comp.life.status).toBe(PlayerStatus.Alive);
    expect(far.a.shots.shots.at(-1)).toMatchObject({ zone: 0, distance: 0 });
  });

  it('beendet den Spawn-Schutz beim Schießen, aus der Schutzzone wirkt kein Schuss', async () => {
    const a = await arena();
    // Spawn-Schutz gilt seit M4 nur in der Schutzzone der eigenen Seite (GRAYBOX: Crew um 0, 0).
    const shooter = a.join('s', 'crew', 0, 0);
    const target = a.join('t', 'police', 0, 10, SOUTH);
    a.settle();
    expect(a.life.isProtected(shooter.player)).toBe(true);
    // Außerhalb der eigenen Zone endet der Schutz von selbst.
    expect(a.life.isProtected(target.player)).toBe(false);
    a.fireOnce(shooter.conn, aimAt(a.h.sim, shooter.player.state, at(target.player.state, CHEST)));
    expect(a.shots.shots).toHaveLength(1);
    expect(a.shots.shots[0]!.zone).toBe(HitZone.Torso);
    expect(target.player.comp.life.health).toBe(100);
    expect(eventsOf(shooter.conn, EventType.HitConfirm)).toHaveLength(0);
    expect(a.life.isProtected(shooter.player)).toBe(false);
    expect(shooter.conn.lastSnapshot()!.self.flags & SelfFlag.Protected).toBe(0);
  });

  it('lässt Geschützte in ihrer Schutzzone keinen Schaden nehmen', async () => {
    const a = await arena();
    // Polizei-Zone der GRAYBOX um 30, -30. Der Schütze steht außerhalb jeder Zone.
    const target = a.join('t', 'police', 30, -30, NORTH);
    const shooter = a.join('s', 'crew', 30, -20, SOUTH);
    a.settle();
    expect(a.life.isProtected(target.player)).toBe(true);
    expect(a.life.isProtected(shooter.player)).toBe(false);
    a.fireOnce(shooter.conn, aimAt(a.h.sim, shooter.player.state, at(target.player.state, CHEST)));
    expect(a.shots.shots).toHaveLength(1);
    expect(a.shots.shots[0]!.zone).toBe(HitZone.Torso);
    expect(target.player.comp.life.health).toBe(100);
    expect(eventsOf(shooter.conn, EventType.HitConfirm)).toHaveLength(0);
    expect(a.life.isProtected(target.player)).toBe(true);
  });

  it('lässt Figuren zwischen Kamera und eigener Figur den Schuss nicht ablenken', async () => {
    const a = await arena();
    // Dieselbe Crew: Ein Mitglied der eigenen Crew fängt Kugeln ab, ein fremder Räuber ohne
    // heiße Ware nicht. So prüft der Test wirklich die Kamera-Regel.
    const shooter = a.join('s', 'crew', 40, 15, NORTH, 0, 3);
    // Ein Mitspieler steht rechts hinter dem Schützen, genau im Strahl der Schulterkamera.
    const behind = a.join('b', 'crew', 40.42, 13.9, NORTH, 0, 3);
    const target = a.join('t', 'police', 40, 25, SOUTH);
    a.settle();
    a.life.breakProtection(target.player);
    const aim = aimAt(a.h.sim, shooter.player.state, at(target.player.state, CHEST));
    const camera = cameraPosition(a.h.sim, shooter.player.state, aim.yaw, aim.pitch, false);
    // Vorbedingung: Ohne die Regel träfe der Zielstrahl zuerst den Mitspieler.
    const look = viewDirection(aim.yaw, aim.pitch);
    expect(rayVsCharacter(camera, look, behind.player.state, behind.player.yaw, 5)).not.toBeNull();
    a.fireOnce(shooter.conn, aim);
    expect(a.shots.shots[0]!.zone).toBe(HitZone.Torso);
    expect(target.player.comp.life.health).toBeLessThan(100);
  });

  it('schreibt pro Schuss einen gültigen Datensatz für die Anti-Cheat-Auswertung', async () => {
    const { a, shooter, aim } = await duel('crew', 'police');
    const angles = aim(CHEST);
    a.script(shooter.conn, (frame) => ({
      yaw: (angles.yaw + frame * 10) & 0xffff,
      pitch: angles.pitch,
      buttons: frame === 12 ? Button.Fire : 0,
    }));
    a.run(18);
    expect(a.shots.invalid).toBe(0);
    expect(a.shots.shots).toHaveLength(1);
    const record = a.shots.shots[0]!;
    expect(isValidShotRecord(record)).toBe(true);
    expect(record).toMatchObject({
      shooter: 'shooter',
      weapon: WeaponId.Pistol,
      burst: 0,
      yaw: (angles.yaw + 120) & 0xffff,
      pitch: angles.pitch,
      zone: HitZone.Torso,
      device: 1,
    });
    expect(record.distance).toBeGreaterThan(9);
    expect(record.distance).toBeLessThan(10);
    // Die 8 Blickwinkel davor, ältester zuerst.
    expect(record.previousAngles).toHaveLength(SHOT_ANGLE_HISTORY);
    expect(record.previousAngles.map((angle) => angle.yaw)).toEqual(
      Array.from({ length: 8 }, (_, i) => (angles.yaw + (4 + i) * 10) & 0xffff),
    );
    // Ehrlicher Client: gemeldeter und benutzter Sicht-Tick stimmen überein.
    expect(record.viewTick).toBe(record.reportedViewTick);
    expect(record.tick - record.viewTick).toBe(6);
    // Bezugswerte für die Auswertung in M7: die Bestätigung, mit der der Server gerechnet hat,
    // die von ihm gemessene Umlaufzeit und die Zahl rückwärts laufender Bestätigungen.
    expect(record.ackTick).toBe(record.viewTick + 3);
    expect(record.rttMs).toBe(Math.round(shooter.player.rttMs));
    expect(record.ackRegressions).toBe(0);
  });

  it('würfelt die Streuung mit dem Server-Zufall: gleicher Zufall, gleiche Einschläge', async () => {
    const run = async (seed: number): Promise<string[]> => {
      const a = await arena({ random: new SeededRandom(seed) });
      const shooter = a.join('s', 'crew', 40, 15, NORTH, 1);
      a.settle();
      a.script(shooter.conn, () => ({ slot: 1, pitch: 300, buttons: Button.Fire }));
      a.run(40);
      const ends = eventsOf(shooter.conn, EventType.Shot).map(
        (event) => `${event.ex.toFixed(4)},${event.ey.toFixed(4)},${event.ez.toFixed(4)}`,
      );
      a.h.dispose();
      h = undefined;
      return ends;
    };
    const first = await run(1);
    expect(first.length).toBeGreaterThan(10);
    expect(await run(1)).toEqual(first);
    const other = await run(2);
    expect(other).toHaveLength(first.length);
    expect(other).not.toEqual(first);
  });
});

describe('Schadensregeln (Prompt Kapitel 6)', () => {
  const pistol = WEAPONS[WeaponId.Pistol];
  const rifle = WEAPONS[WeaponId.Rifle];
  const taser = WEAPONS[WeaponId.Taser];

  /**
   * Die Tabelle aus Kapitel 6 über die echten Einsatzregeln (engagement.mayDamage) und die
   * Wirkung der Waffe (hitEffect). Welt ohne Schutzzonen, Runde und Extraction.
   */
  function effectTable() {
    const engagement = new EngagementSystem();
    const world = {
      tick: 100,
      level: {},
      limits: DEFAULT_LIMITS,
      players: new Map(),
      findSystem: () => undefined,
    } as unknown as World;
    engagement.init(world);
    let next = 0;
    const figure = (faction: Faction): Player => {
      const uid = `u${next++}`;
      return {
        uid,
        faction,
        party: 0,
        state: { x: 0, y: 0, z: 0 },
        comp: {
          life: { status: PlayerStatus.Alive },
          engage: {
            retaliationUntil: new Map(),
            teamKey: `u${uid}`,
            heat: 0,
            shotRecently: false,
            protected: false,
            hot: false,
          },
        },
      } as unknown as Player;
    };
    return (weapon: WeaponDef, from: Faction, to: Faction, heat: number, shot: boolean) => {
      const attacker = figure(from);
      const victim = figure(to);
      victim.comp.engage.heat = heat;
      victim.comp.engage.shotRecently = shot;
      return hitEffect(weapon, engagement.mayDamage(attacker, victim, weapon.id));
    };
  }

  it('erlaubt nur die Wirkungen aus Kapitel 6', () => {
    const { Crew, Police } = Faction;
    const effect = effectTable();
    // Eigene Seite: nie (Räuber unter sich nur gegen heiße Ware oder zur Vergeltung, engagement).
    for (const weapon of Object.values(WEAPONS)) {
      for (const heat of [0, 1, 3, 5]) {
        expect(effect(weapon, Crew, Crew, heat, true)).toBe('none');
        expect(effect(weapon, Police, Police, heat, true)).toBe('none');
      }
    }
    // Räuber gegen Polizei: immer.
    expect(effect(pistol, Crew, Police, 0, false)).toBe('damage');
    // Polizei: nichts bei Heat 0, Taser ab 1, tödlich ab 3 oder nach eigenem Schuss des Ziels.
    for (const weapon of [pistol, rifle, taser]) {
      expect(effect(weapon, Police, Crew, 0, true)).toBe('none');
    }
    expect(effect(taser, Police, Crew, 1, false)).toBe('stun');
    expect(effect(pistol, Police, Crew, 1, false)).toBe('none');
    expect(effect(rifle, Police, Crew, 2, false)).toBe('none');
    expect(effect(pistol, Police, Crew, 2, true)).toBe('damage');
    expect(effect(rifle, Police, Crew, 3, false)).toBe('damage');
  });

  it('übersetzt jede Regel aus engagement in die Wirkung der Waffe', () => {
    for (const weapon of Object.values(WEAPONS)) {
      expect(hitEffect(weapon, 'none')).toBe('none');
      const full = weapon.stunTicks > 0 ? 'stun' : 'damage';
      expect(hitEffect(weapon, 'full')).toBe(full);
      // Nicht tödlich: nur Waffen ohne tödliche Wirkung (Taser).
      expect(hitEffect(weapon, 'nonlethal')).toBe(weapon.lethal ? 'none' : full);
    }
  });
});

describe('Ziele ohne Schaden', () => {
  it('verletzt Ergebene, Gefesselte und Tote nicht und betäubt sie nicht', async () => {
    const { a, shooter, target, aim } = await duel('police', 'crew', 2, 6);
    const life = a.life;
    const p = target.player;
    const enter: [PlayerStatus, () => void][] = [
      [
        PlayerStatus.Surrendered,
        () => {
          life.setStatus(p, PlayerStatus.Surrendering, 600);
          life.setStatus(p, PlayerStatus.Surrendered, 600);
        },
      ],
      [
        PlayerStatus.Cuffed,
        () => {
          life.stun(p, 600);
          life.setStatus(p, PlayerStatus.Cuffed, 600);
        },
      ],
      [PlayerStatus.Dead, () => life.setStatus(p, PlayerStatus.Dead)],
    ];
    for (const [status, set] of enter) {
      if (p.comp.life.status !== PlayerStatus.Alive) life.respawn(p);
      p.state = { x: 40, y: 0.05, z: 21, vx: 0, vy: 0, vz: 0, flags: 0 };
      life.breakProtection(p);
      a.run(HISTORY_TICKS);
      a.wanted.setHeat(p, 5);
      set();
      a.run(HISTORY_TICKS);
      // Gewehr und Taser (ein Schuss pro Magazin).
      a.combat.refill(shooter.player);
      a.shots.clear();
      for (const slot of [2, 1]) {
        a.script(shooter.conn, () => ({ slot }));
        a.run(40);
        a.fireOnce(shooter.conn, aim(CHEST), { slot });
      }
      expect(p.comp.life.status).toBe(status);
      expect(a.shots.shots.map((shot) => shot.weapon)).toEqual([WeaponId.Rifle, WeaponId.Taser]);
      // Ergebene, Gefesselte und Tote haben keinen Körper: Die Kugel fliegt durch.
      expect(a.shots.shots.map((shot) => shot.zone)).toEqual([0, 0]);
      if (status !== PlayerStatus.Dead) expect(p.comp.life.health).toBe(100);
    }
    expect(eventsOf(shooter.conn, EventType.HitConfirm)).toHaveLength(0);
    expect(eventsOf(target.conn, EventType.Damage)).toHaveLength(0);
  });
});

describe('Echte NPC-Fahrzeuge halten Schüsse auf (docs/design/M5.md 4.4)', () => {
  /** Ebene Fläche über Port Solano mit dessen Fahrplan und Parkplätzen (wie traffic.test.ts). */
  const floor: BoxDef = {
    id: 'floor',
    kind: 'ground',
    center: [0, -1, 0],
    halfExtents: [1100, 1, 1100],
  };
  const flat: LevelDef = {
    ...GRAYBOX_LEVEL,
    boxes: [floor],
    bounds: { center: [0, 40, 0], halfExtents: [1100, 80, 1100] },
    safeZones: [],
  };
  const content: PortSolanoServerDef = { ...PORTSOLANO_SERVER, cameras: [] };

  it('trifft ein Ziel hinter einem geparkten NPC-Fahrzeug nicht, und das Fahrzeug bleibt unverändert', async () => {
    const a = await arena({
      level: flat,
      content,
      pvs: new OpenPvs(flat, recordObjectIds(flat, content)),
    });
    const spot = content.parking[0]!;
    const [px, py, pz] = spot.position;
    // Quer zur Fahrzeugachse (yaw in rad, 0 = +z): Schütze 7 m auf der einen, Ziel 3 m auf der
    // anderen Seite. Seitlich versetzt steht ein zweites Ziel ohne Auto dazwischen.
    const sideX = Math.cos(spot.yaw);
    const sideZ = -Math.sin(spot.yaw);
    const alongX = Math.sin(spot.yaw);
    const alongZ = Math.cos(spot.yaw);
    const shooter = a.join('shooter', 'crew', px + sideX * 7, pz + sideZ * 7);
    const target = a.join('target', 'police', px - sideX * 3, pz - sideZ * 3);
    const free = a.join(
      'free',
      'police',
      px - sideX * 3 + alongX * 12,
      pz - sideZ * 3 + alongZ * 12,
    );
    a.settle();
    a.run(30);
    const traffic = a.h.system<TrafficSystem>('traffic');
    const npc = traffic.parkedAt(0);
    expect(npc).toBeGreaterThanOrEqual(0);
    const npcs = a.h.world.npcs;
    expect(npcs.kind[npc]).toBe(NpcKind.Car);
    expect(npcs.flags[npc]! & NpcFlag.Parked).toBe(NpcFlag.Parked);
    expect(npcs.state[npc]).toBe(NpcState.Plan);
    a.life.breakProtection(target.player);
    a.life.breakProtection(free.player);

    // Vorbedingung: Der Strahl von der Mündung auf die Beine des Ziels trifft Karosserie oder
    // Rad des Parkautos, nicht die Kabine.
    const aim = aimAt(a.h.sim, shooter.player.state, at(target.player.state, LEGS));
    const muzzle = muzzlePosition(shooter.player.state, aim.yaw);
    const legs = at(target.player.state, LEGS);
    const length = Math.hypot(legs.x - muzzle.x, legs.y - muzzle.y, legs.z - muzzle.z);
    const dir = {
      x: (legs.x - muzzle.x) / length,
      y: (legs.y - muzzle.y) / length,
      z: (legs.z - muzzle.z) / length,
    };
    const parked = vehicleSpawn({ x: px, y: py, z: pz }, yawUnitsOf(spot.yaw));
    const def = VEHICLES[npcs.model[npc]! as VehicleModelId];
    const crossing = rayVsVehicle(muzzle, dir, parked, def, length);
    expect(crossing).not.toBeNull();
    expect(crossing!.part).not.toBe(VehiclePart.Cabin);

    const before = {
      state: npcs.state[npc],
      flags: npcs.flags[npc],
      x: npcs.x[npc],
      y: npcs.y[npc],
      z: npcs.z[npc],
      yaw: npcs.yaw[npc],
      vehicle: npcs.vehicle[npc],
      generation: npcs.generation[npc],
    };
    a.shots.clear();
    a.fireOnce(shooter.conn, aim);
    expect(a.shots.shots).toHaveLength(1);
    expect(a.shots.shots[0]!.zone).toBe(0);
    expect(target.player.comp.life.health).toBe(100);
    expect(eventsOf(shooter.conn, EventType.HitConfirm)).toHaveLength(0);
    expect(eventsOf(target.conn, EventType.Damage)).toHaveLength(0);
    // Der Einschlag liegt am Auto, nicht beim Ziel dahinter.
    const shot = eventsOf(shooter.conn, EventType.Shot).at(-1)!;
    expect(shot.impact).toBe(ShotImpact.World);
    // Keine Wirkung am NPC: kein Schaden, keine Störung, kein simuliertes Fahrzeug.
    expect({
      state: npcs.state[npc],
      flags: npcs.flags[npc],
      x: npcs.x[npc],
      y: npcs.y[npc],
      z: npcs.z[npc],
      yaw: npcs.yaw[npc],
      vehicle: npcs.vehicle[npc],
      generation: npcs.generation[npc],
    }).toEqual(before);
    expect(a.h.world.vehicles.size).toBe(0);

    // Gegenprobe: ohne Auto dazwischen trifft derselbe Schütze.
    a.run(WEAPONS[WeaponId.Pistol].recoilRecoveryTicks);
    a.fireOnce(shooter.conn, aimAt(a.h.sim, shooter.player.state, at(free.player.state, CHEST)));
    expect(a.shots.shots.at(-1)!.zone).toBe(HitZone.Torso);
    expect(free.player.comp.life.health).toBeLessThan(100);
  });
});

describe('Feindliche Kampf-Clients (M2.md 6.4)', () => {
  it('schießt nie schneller als die Waffe (Rapid-Fire-Makro, Dauerfeuer)', async () => {
    const { a, shooter, aim } = await duel('crew', 'police');
    a.attack(shooter.conn, rapidFire(0), () => aim(CHEST));
    a.run(60);
    const pistolTicks = a.shots.shots.map((shot) => shot.tick);
    expect(pistolTicks.length).toBeGreaterThan(5);
    for (let i = 1; i < pistolTicks.length; i++) {
      expect(pistolTicks[i]! - pistolTicks[i - 1]!).toBeGreaterThanOrEqual(
        WEAPONS[WeaponId.Pistol].fireIntervalTicks,
      );
    }
    // Abzug gedrückt halten: halbautomatisch genau ein Schuss.
    a.shots.clear();
    a.attack(shooter.conn, holdFire(0), () => aim(CHEST));
    a.run(60);
    expect(a.shots.shots).toHaveLength(1);
    // Maschinenpistole: genau im Takt der Waffe, nicht in jedem Tick.
    a.shots.clear();
    a.attack(shooter.conn, holdFire(1), () => aim(CHEST));
    a.run(DRAW_TICKS + 3 + 20);
    const smgTicks = a.shots.shots.map((shot) => shot.tick);
    expect(smgTicks.length).toBeGreaterThan(5);
    for (let i = 1; i < smgTicks.length; i++) {
      expect(smgTicks[i]! - smgTicks[i - 1]!).toBe(WEAPONS[WeaponId.Smg].fireIntervalTicks);
    }
  });

  it('schießt mit leerem Magazin und leerer Reserve nicht', async () => {
    const { a, shooter, target, aim } = await duel('crew', 'police');
    shooter.player.comp.combat.slots[0] = { ammo: 0, reserve: 0 };
    a.attack(shooter.conn, rapidFire(0), () => aim(CHEST));
    a.run(60);
    a.attack(shooter.conn, holdFire(0), () => aim(CHEST));
    a.run(60);
    expect(a.shots.shots).toHaveLength(0);
    expect(eventsOf(shooter.conn, EventType.Shot)).toHaveLength(0);
    expect(target.player.comp.life.health).toBe(100);
    expect(a.combat.isReloading(shooter.player)).toBe(false);
    expect(shooter.conn.lastSnapshot()!.self).toMatchObject({ ammo: 0, reserve: 0 });
  });

  it('lässt keinen Schuss durch eine Wand', async () => {
    const a = await arena();
    // Die lange Mauer (x 8..24, z 7,75..8,25, 3 m hoch) steht zwischen den beiden.
    const shooter = a.join('s', 'crew', 16, 5);
    const target = a.join('t', 'police', 16, 11, SOUTH);
    a.settle();
    a.life.breakProtection(target.player);
    for (const height of [HEAD, CHEST, LEGS]) {
      a.attack(shooter.conn, rapidFire(0), () =>
        aimAt(a.h.sim, shooter.player.state, at(target.player.state, height)),
      );
      a.run(30);
    }
    expect(a.shots.shots.length).toBeGreaterThan(5);
    expect(a.shots.shots.every((shot) => shot.zone === 0)).toBe(true);
    const impacts = eventsOf(shooter.conn, EventType.Shot);
    expect(impacts.every((event) => event.impact === ShotImpact.World && event.ez < 7.8)).toBe(
      true,
    );
    expect(target.player.comp.life.health).toBe(100);
  });

  it('lässt keinen Schuss aus einer Mündung, die in der Wand steckt', async () => {
    const a = await arena();
    // Brust 0,38 m vor der Mauer, Blick hinein: Die Mündung (0,45 m vor der Figur) steckt darin.
    const shooter = a.join('s', 'crew', 16, 7.75 - 0.38);
    const target = a.join('t', 'police', 16.25, 11, SOUTH);
    a.settle();
    a.life.breakProtection(target.player);
    const muzzle = muzzlePosition(shooter.player.state, shooter.player.yaw);
    expect(insideGeometry(a.h.sim, muzzle)).toBe(true);
    a.attack(shooter.conn, rapidFire(0), () => anglesTo(muzzle, at(target.player.state, CHEST)));
    a.run(30);
    expect(a.shots.shots.length).toBeGreaterThan(2);
    expect(a.shots.shots.every((shot) => shot.zone === 0)).toBe(true);
    expect(target.player.comp.life.health).toBe(100);
  });

  it('lässt keine Mündung über eine dünne Deckung greifen (Wand zwischen Brust und Mündung)', async () => {
    // Testlevel mit einer brusthohen, 4 cm dünnen Deckung. Die Mündung reicht über sie hinaus,
    // die Kamera sieht über sie hinweg. Nur die Regel "Wand zwischen Brust und Mündung" hält.
    const level: LevelDef = {
      ...GRAYBOX_LEVEL,
      boxes: [
        ...GRAYBOX_LEVEL.boxes,
        { id: 'thin', kind: 'wall', center: [40, 0.71, 30], halfExtents: [3, 0.71, 0.02] },
      ],
    };
    extraSim = await SimWorld.create(level);
    const run = async (sim: SimWorld | undefined): Promise<{ zone: number; health: number }> => {
      const a = await arena(sim ? { sim } : {});
      const shooter = a.join('s', 'crew', 40, 30 - 0.02 - 0.38);
      const target = a.join('t', 'police', 40.25, 36, SOUTH);
      a.settle();
      a.life.breakProtection(target.player);
      const muzzle = muzzlePosition(shooter.player.state, shooter.player.yaw);
      if (sim) {
        // Vorbedingung: Die Mündung liegt jenseits der Deckung in freier Luft.
        expect(muzzle.z).toBeGreaterThan(30.02);
        expect(insideGeometry(sim, muzzle)).toBe(false);
      }
      const world = sim ?? a.h.sim;
      a.fireOnce(shooter.conn, aimAt(world, shooter.player.state, at(target.player.state, CHEST)));
      const result = { zone: a.shots.shots[0]!.zone, health: target.player.comp.life.health };
      a.h.dispose();
      h = undefined;
      return result;
    };
    // Ohne Deckung trifft derselbe Schuss.
    expect(await run(undefined)).toEqual({ zone: HitZone.Torso, health: 75 });
    expect(await run(extraSim)).toEqual({ zone: 0, health: 100 });
  });

  it('lässt einen Ergebenen nicht als Kugelschild für seine Crew dienen', async () => {
    // Räuber ergibt sich direkt vor dem Polizisten, sein Komplize steht dahinter. Die Polizei
    // darf den Ergebenen nicht verletzen. Fängt er die Kugeln ab, ist der Komplize unangreifbar.
    const { a, shooter, target, aim } = await duel('police', 'crew', 2, 6);
    const partner = a.join('partner', 'crew', 40, 24, SOUTH);
    a.settle();
    a.life.breakProtection(partner.player);
    a.wanted.setHeat(partner.player, 5);
    a.wanted.setHeat(target.player, 5);
    a.life.setStatus(target.player, PlayerStatus.Surrendering, 600);
    a.life.setStatus(target.player, PlayerStatus.Surrendered, 600);
    a.run(HISTORY_TICKS);
    a.fireOnce(shooter.conn, aim(CHEST), { slot: 2 });
    expect(a.shots.shots).toHaveLength(1);
    expect(target.player.comp.life.health).toBe(100);
    expect(partner.player.comp.life.health).toBeLessThan(100);
    expect(eventsOf(partner.conn, EventType.Damage)).toHaveLength(1);
  });

  /**
   * Polizist bei (40, 15) mit Blick nach Norden, ein Gesuchter (Heat 5) davor und ein zweiter
   * Räuber als Schild auf der Schusslinie. shieldFirst ändert nur die Reihenfolge der Figuren
   * im Speicher des Servers.
   */
  async function shieldScene(options: {
    slot: number;
    /** Meter vor dem Polizisten. */
    wantedAt: number;
    shieldAt: number;
    shieldX?: number;
    shieldFirst?: boolean;
    shieldSide?: Side;
  }) {
    const a = await arena();
    const police = a.join('police', 'police', 40, 15, NORTH, options.slot);
    const joinShield = () =>
      a.join(
        'shield',
        options.shieldSide ?? 'crew',
        options.shieldX ?? 40,
        15 + options.shieldAt,
        SOUTH,
      );
    const early = options.shieldFirst ? joinShield() : null;
    const wanted = a.join('wanted', 'crew', 40, 15 + options.wantedAt, SOUTH);
    const shield = early ?? joinShield();
    a.settle();
    a.life.breakProtection(wanted.player);
    a.life.breakProtection(shield.player);
    a.wanted.setHeat(wanted.player, 5);
    const aim = aimAt(a.h.sim, police.player.state, at(wanted.player.state, CHEST));
    return { a, police, wanted, shield, aim };
  }

  it('lässt einen Heat-0-Räuber nicht als Kugelschild für einen Gesuchten dienen (Pistole und Taser, auch überlappend und unabhängig von der Beitrittsreihenfolge)', async () => {
    // Die Polizei darf einem Räuber mit Heat 0 nichts tun. Fängt er trotzdem ihre Kugeln ab, ist
    // der Gesuchte hinter ihm unangreifbar. Figuren kollidieren nicht: Der Schild kann sogar
    // genau im Gesuchten stehen.
    const pistol = WEAPONS[WeaponId.Pistol];
    for (const slot of [0, 1]) {
      for (const [gap, shieldFirst] of [
        [0.8, true],
        [0.8, false],
        [0, true],
        [0, false],
      ] as const) {
        const label = `Slot ${slot}, Schild ${gap} m davor, ${shieldFirst ? 'zuerst' : 'zuletzt'} beigetreten`;
        // Der Taser reicht 8 m: Der Gesuchte steht 6 m vor dem Polizisten.
        const { a, police, wanted, shield, aim } = await shieldScene({
          slot,
          wantedAt: 6,
          shieldAt: 6 - gap,
          shieldFirst,
        });
        a.fireOnce(police.conn, aim, { slot });
        expect(a.shots.shots, label).toHaveLength(1);
        expect(a.shots.shots[0]!.zone, label).toBe(HitZone.Torso);
        if (slot === 1) {
          expect(wanted.player.comp.life.status, label).toBe(PlayerStatus.Stunned);
        } else {
          expect(wanted.player.comp.life.health, label).toBe(100 - pistol.damage.torso);
        }
        expect(eventsOf(police.conn, EventType.HitConfirm), label).toHaveLength(1);
        expect(eventsOf(wanted.conn, EventType.Damage), label).toHaveLength(1);
        // Der Schild bleibt, was er war: unverletzt, handlungsfähig, Heat 0, ohne Ereignis.
        expect(shield.player.comp.life, label).toMatchObject({
          health: 100,
          status: PlayerStatus.Alive,
        });
        expect(a.wanted.heatOf(shield.player), label).toBe(0);
        expect(eventsOf(shield.conn, EventType.Damage), label).toHaveLength(0);
        a.h.dispose();
        h = undefined;
      }
    }
  });

  it('lässt keinen Heat-0-Räuber direkt vor der Kamera des Polizisten jeden Schuss abfangen', async () => {
    // Schild 1,8 m vor dem Polizisten, der Gesuchte in 12 m. Zielstrahl der Kamera und Kugel
    // von der Mündung laufen beide durch den Schild. Zählte er nur für die Kugel nicht, bliebe
    // der Zielpunkt auf ihm liegen, und die Kugel flöge am Gesuchten vorbei.
    const { a, police, wanted, shield, aim } = await shieldScene({
      slot: 0,
      wantedAt: 12,
      shieldAt: 1.8,
      shieldX: 40.3,
    });
    // Vorbedingung: Ohne die Regel träfen Zielstrahl und Kugel zuerst den Schild.
    const feet = police.player.state;
    const camera = cameraPosition(a.h.sim, feet, aim.yaw, aim.pitch, false);
    const look = viewDirection(aim.yaw, aim.pitch);
    expect(rayVsCharacter(camera, look, shield.player.state, shield.player.yaw, 8)).not.toBeNull();
    const muzzle = muzzlePosition(feet, aim.yaw);
    const chest = at(wanted.player.state, CHEST);
    const length = Math.hypot(chest.x - muzzle.x, chest.y - muzzle.y, chest.z - muzzle.z);
    const flight = {
      x: (chest.x - muzzle.x) / length,
      y: (chest.y - muzzle.y) / length,
      z: (chest.z - muzzle.z) / length,
    };
    expect(
      rayVsCharacter(muzzle, flight, shield.player.state, shield.player.yaw, 8),
    ).not.toBeNull();

    a.fireOnce(police.conn, aim);
    expect(a.shots.shots).toHaveLength(1);
    expect(a.shots.shots[0]!.zone).toBe(HitZone.Torso);
    expect(a.shots.shots[0]!.distance).toBeGreaterThan(11);
    expect(wanted.player.comp.life.health).toBe(100 - WEAPONS[WeaponId.Pistol].damage.torso);
    expect(shield.player.comp.life.health).toBe(100);
    expect(a.wanted.heatOf(shield.player)).toBe(0);
  });

  it('lässt die Pistole der Polizei auch durch einen Räuber mit Heat 2 fliegen, der nicht geschossen hat (der Taser wirkt auf ihn und bleibt hängen)', async () => {
    // Durchlässig ist genau, wem der Schuss nach den Einsatzregeln nichts tun darf: Die Pistole
    // wirkt erst ab Heat 3 oder gegen jemanden, der geschossen hat.
    const lethal = await shieldScene({ slot: 0, wantedAt: 6, shieldAt: 5.2 });
    lethal.a.wanted.setHeat(lethal.wanted.player, 3);
    lethal.a.wanted.setHeat(lethal.shield.player, 2);
    expect(lethal.a.wanted.shotRecently(lethal.shield.player)).toBe(false);
    lethal.a.fireOnce(lethal.police.conn, lethal.aim);
    expect(lethal.wanted.player.comp.life.health).toBe(100 - WEAPONS[WeaponId.Pistol].damage.torso);
    expect(lethal.shield.player.comp.life.health).toBe(100);
    lethal.a.h.dispose();
    h = undefined;

    // Der Taser wirkt ab Heat 1: Er trifft den vorderen Räuber und fliegt nicht durch.
    const taser = await shieldScene({ slot: 1, wantedAt: 6, shieldAt: 5.2 });
    taser.a.wanted.setHeat(taser.shield.player, 2);
    taser.a.fireOnce(taser.police.conn, taser.aim, { slot: 1 });
    expect(taser.shield.player.comp.life.status).toBe(PlayerStatus.Stunned);
    expect(taser.wanted.player.comp.life.status).toBe(PlayerStatus.Alive);
    expect(eventsOf(taser.police.conn, EventType.HitConfirm)).toHaveLength(1);
  });

  it('lässt einen Kollegen weiter Polizeikugeln abfangen: Durchlässig sind nur Räuber, denen der Schuss nichts tun darf', async () => {
    const { a, police, wanted, shield, aim } = await shieldScene({
      slot: 0,
      wantedAt: 6,
      shieldAt: 5.2,
      shieldSide: 'police',
    });
    a.fireOnce(police.conn, aim);
    expect(a.shots.shots).toHaveLength(1);
    expect(a.shots.shots[0]!.zone).not.toBe(0);
    expect(a.shots.shots[0]!.distance).toBeLessThan(5.2);
    expect(eventsOf(police.conn, EventType.Shot)[0]!.impact).toBe(ShotImpact.Character);
    expect(wanted.player.comp.life.health).toBe(100);
    expect(shield.player.comp.life.health).toBe(100);
    expect(eventsOf(police.conn, EventType.HitConfirm)).toHaveLength(0);
  });

  it('behandelt einen Räuber, der im selben Tick zum ersten Mal schießt, für jede Reihenfolge der Spieler gleich', async () => {
    // Bis zu seinem ersten Schuss hat der Räuber Heat 0 und ist für Polizeikugeln durchlässig.
    // Schießen beide im selben Tick, darf nicht die Reihenfolge der Figuren im Speicher
    // entscheiden, ob die Kugel des Polizisten ihn schon trifft.
    const pistol = WEAPONS[WeaponId.Pistol];
    for (const robberFirst of [true, false]) {
      const label = robberFirst ? 'Räuber zuerst beigetreten' : 'Polizist zuerst beigetreten';
      const a = await arena();
      const early = robberFirst ? a.join('robber', 'crew', 40, 21, SOUTH) : null;
      const police = a.join('police', 'police', 40, 15, NORTH);
      const robber = early ?? a.join('robber', 'crew', 40, 21, SOUTH);
      a.settle();
      a.life.breakProtection(robber.player);
      const aim = aimAt(a.h.sim, police.player.state, at(robber.player.state, CHEST));
      // Der Räuber schießt in die Luft, der Polizist im selben Tick und 8 Ticks später noch einmal.
      a.script(robber.conn, (frame) => ({
        yaw: SOUTH,
        pitch: 8000,
        buttons: frame === 0 ? Button.Fire : 0,
      }));
      a.script(police.conn, (frame) => ({
        ...aim,
        buttons: frame === 0 || frame === 8 ? Button.Fire : 0,
      }));
      a.run(14);
      const byPolice = a.shots.shots.filter((shot) => shot.shooter === 'police');
      const byRobber = a.shots.shots.filter((shot) => shot.shooter === 'robber');
      expect(byRobber, label).toHaveLength(1);
      expect(byPolice, label).toHaveLength(2);
      expect(byPolice[0]!.tick, label).toBe(byRobber[0]!.tick);
      // Erster Schuss: Zu Beginn des Ticks hatte der Räuber Heat 0, die Kugel fliegt durch.
      expect(byPolice[0]!.zone, label).toBe(0);
      // Zweiter Schuss: Jetzt ist er gesucht und wird getroffen.
      expect(byPolice[1]!.zone, label).toBe(HitZone.Torso);
      expect(robber.player.comp.life.health, label).toBe(100 - pistol.damage.torso);
      a.h.dispose();
      h = undefined;
    }
  });

  it('macht keinen Schaden an der eigenen Seite', async () => {
    for (const side of ['crew', 'police'] as const) {
      // Seit M4 ist die eigene Seite der Räuber die eigene Crew (Party). Ihre Körper fangen die
      // Kugel ab, Räuber fremder Crews lässt sie durch (engagement.test.ts).
      const { a, shooter, target, aim } = await duel(side, side, 0, 10, 7);
      a.wanted.setHeat(target.player, 5);
      a.attack(shooter.conn, rapidFire(0), () => aim(HEAD));
      a.run(40);
      expect(a.shots.shots.length).toBeGreaterThan(3);
      expect(a.shots.shots.some((shot) => shot.zone !== 0)).toBe(true);
      expect(target.player.comp.life.health).toBe(100);
      expect(eventsOf(shooter.conn, EventType.HitConfirm)).toHaveLength(0);
      expect(eventsOf(target.conn, EventType.Damage)).toHaveLength(0);
      a.h.dispose();
      h = undefined;
    }
  });

  it('lässt die Polizei bei Heat 0 mit keiner Waffe wirken', async () => {
    for (const slot of [0, 1, 2]) {
      const { a, shooter, target, aim } = await duel('police', 'crew', slot, 6);
      a.script(shooter.conn, () => ({ slot }));
      a.run(DRAW_TICKS);
      a.attack(shooter.conn, rapidFire(slot), () => aim(CHEST));
      a.run(60);
      expect(a.shots.shots.length).toBeGreaterThan(0);
      // Die Kugel bleibt an ihm nicht hängen, sie fliegt durch: Sonst wäre er ein Schild für
      // Gesuchte hinter ihm. Kein Einschlag an einer Figur, weder im Datensatz noch im Ereignis.
      expect(a.shots.shots.every((shot) => shot.zone === 0)).toBe(true);
      expect(
        eventsOf(shooter.conn, EventType.Shot).every(
          (event) => event.impact !== ShotImpact.Character,
        ),
      ).toBe(true);
      expect(target.player.comp.life).toMatchObject({ health: 100, status: PlayerStatus.Alive });
      expect(eventsOf(shooter.conn, EventType.HitConfirm)).toHaveLength(0);
      expect(eventsOf(target.conn, EventType.Damage)).toHaveLength(0);
      a.h.dispose();
      h = undefined;
    }
  });

  it('lässt tödliche Polizeischüsse bei Heat 1 und 2 nur wirken, wenn das Ziel geschossen hat', async () => {
    for (const heat of [1, 2]) {
      const { a, shooter, target, aim } = await duel('police', 'crew', 0);
      a.wanted.setHeat(target.player, heat);
      a.attack(shooter.conn, rapidFire(0), () => aim(CHEST));
      a.run(30);
      // Ohne Wirkung fliegt die Kugel durch (kein Kugelschild), statt an ihm hängen zu bleiben.
      expect(a.shots.shots.length).toBeGreaterThan(3);
      expect(a.shots.shots.every((shot) => shot.zone === 0)).toBe(true);
      expect(target.player.comp.life.health).toBe(100);
      expect(eventsOf(shooter.conn, EventType.HitConfirm)).toHaveLength(0);
      // Das Ziel schießt selbst (in die Luft). Danach darf die Polizei tödlich wirken, auch wenn
      // seine Heat wieder nur heat ist.
      a.script(shooter.conn, () => ({}));
      a.fireOnce(target.conn, { yaw: SOUTH, pitch: 8000 });
      a.run(WEAPONS[WeaponId.Pistol].recoilRecoveryTicks);
      a.wanted.setHeat(target.player, heat);
      expect(a.wanted.shotRecently(target.player)).toBe(true);
      a.fireOnce(shooter.conn, aim(CHEST));
      expect(a.shots.shots.at(-1)!.zone).toBe(HitZone.Torso);
      expect(target.player.comp.life.health).toBe(100 - WEAPONS[WeaponId.Pistol].damage.torso);
      a.h.dispose();
      h = undefined;
    }
  });

  it('lässt Tote, Betäubte, Ergebene und Gefesselte nicht schießen', async () => {
    const statuses: [PlayerStatus, () => void][] = [];
    const { a, shooter, target, aim } = await duel('crew', 'police', 1);
    const life = a.life;
    const p = shooter.player;
    statuses.push(
      [PlayerStatus.Dead, () => life.setStatus(p, PlayerStatus.Dead)],
      [PlayerStatus.Stunned, () => life.stun(p, 600)],
      [
        PlayerStatus.Surrendered,
        () => {
          life.setStatus(p, PlayerStatus.Surrendering, 600);
          life.setStatus(p, PlayerStatus.Surrendered, 600);
        },
      ],
      [
        PlayerStatus.Cuffed,
        () => {
          life.stun(p, 600);
          life.setStatus(p, PlayerStatus.Cuffed, 600);
        },
      ],
    );
    for (const [status, enter] of statuses) {
      if (p.comp.life.status !== PlayerStatus.Alive) life.respawn(p);
      p.state = { x: 40, y: 0.05, z: 15, vx: 0, vy: 0, vz: 0, flags: 0 };
      a.combat.refill(p);
      a.shots.clear();
      enter();
      expect(p.comp.life.status).toBe(status);
      a.attack(shooter.conn, holdFire(1, true), () => aim(CHEST));
      a.run(40);
      expect(a.shots.shots).toHaveLength(0);
      expect(p.comp.combat.slots[1]!.ammo).toBe(WEAPONS[WeaponId.Smg].magazine);
    }
    expect(target.player.comp.life.health).toBe(100);
  });

  it('übernimmt keinen Slot außerhalb der Ladung', async () => {
    const { a, shooter, witness, aim } = await duel('crew', 'police', 0);
    expect(LOADOUTS.crew.length).toBeLessThan(WEAPON_SLOTS);
    a.attack(shooter.conn, slotOutsideLoadout(), () => aim(CHEST));
    a.run(30);
    expect(shooter.player.input.slot).toBe(WEAPON_SLOTS - 1);
    expect(shooter.conn.lastSnapshot()!.self.slot).toBe(0);
    expect(a.h.seen(witness.conn, shooter.player)!.weapon).toBe(LOADOUTS.crew[0]);
    // Geschossen wird mit der Waffe, die die Figur wirklich führt.
    expect(a.shots.shots.length).toBeGreaterThan(0);
    expect(a.shots.shots.every((shot) => shot.weapon === WeaponId.Pistol)).toBe(true);
  });

  it('füllt das Magazin nicht durch einen provozierten Rauswurf mit Neuanmeldung auf', async () => {
    const { a, shooter } = await duel('crew', 'police');
    a.script(shooter.conn, (frame) => ({
      buttons: frame % 6 === 0 && frame < 30 ? Button.Fire : 0,
    }));
    a.run(36);
    expect(shooter.player.comp.combat.slots[0]!.ammo).toBe(7);
    // Kaputte Nachricht: Rauswurf wegen Protokollfehler, die Figur verlässt die Welt sofort.
    a.h.shard.onMessage(shooter.conn, new Uint8Array([0x7f]), true);
    expect(shooter.conn.closed).toBe(true);
    const again = a.h.join('shooter', 'shooter', { side: 'crew' });
    a.run(2);
    expect(again.welcome()!.resumed).toBe(false);
    expect(a.h.player('shooter').comp.combat.slots[0]).toEqual({
      ammo: 7,
      reserve: WEAPONS[WeaponId.Pistol].reserve,
    });
  });

  /**
   * Polizist feuert, so schnell die Tasten es hergeben (Abzug in jedem zweiten Tick). kick: Nach
   * jedem Schuss provoziert er mit einem Byte Müll einen Rauswurf und meldet sich sofort mit
   * einem vorab geholten Ticket neu an.
   */
  async function fireWithRejoins(slot: number, ticks: number, kick: boolean) {
    const a = await arena();
    let police = a.join('cop', 'police', 40, 15, NORTH, slot);
    a.join('target', 'crew', 40, 40, SOUTH);
    a.settle();
    const fire = (frame: number): Fields => ({
      yaw: NORTH,
      slot,
      buttons: frame % 2 === 0 ? Button.Fire : 0,
    });
    a.script(police.conn, fire);
    let rejoins = 0;
    for (let i = 0; i < ticks; i++) {
      const before = a.shots.shots.length;
      a.run(1);
      if (!kick || a.shots.shots.length === before) continue;
      a.h.shard.onMessage(police.conn, new Uint8Array([0x7f]), true);
      expect(police.conn.closed).toBe(true);
      const conn = a.h.join('cop', 'cop', { side: 'police' });
      expect(conn.welcome()!.resumed).toBe(false);
      police = { conn, player: a.h.player('cop') };
      a.script(conn, fire);
      rejoins++;
    }
    const records = [...a.shots.shots];
    const gaps = records.slice(1).map((shot, i) => shot.tick - records[i]!.tick);
    a.h.dispose();
    h = undefined;
    return { records, gaps, rejoins };
  }

  it('verkürzt die Abklingzeit des Gewehrs nicht durch einen provozierten Rauswurf mit Neuanmeldung', async () => {
    const rifle = WEAPONS[WeaponId.Rifle];
    const honest = await fireWithRejoins(2, 200, false);
    expect(honest.gaps.length).toBeGreaterThanOrEqual(3);
    expect(Math.min(...honest.gaps)).toBe(rifle.fireIntervalTicks);
    const cheat = await fireWithRejoins(2, 200, true);
    expect(cheat.rejoins).toBeGreaterThanOrEqual(3);
    expect(cheat.gaps.length).toBeGreaterThanOrEqual(3);
    expect(Math.min(...cheat.gaps)).toBeGreaterThanOrEqual(rifle.fireIntervalTicks);
    // Der Rauswurf bringt keinen einzigen Schuss mehr.
    expect(cheat.records.length).toBeLessThanOrEqual(honest.records.length);
  });

  it('setzt den Feuerstoß der Pistole nicht durch Rauswurf und Neuanmeldung zurück', async () => {
    // Slot 0 bleibt Slot 0: Nach der Neuanmeldung gibt es keinen Waffenwechsel, also auch keine
    // Zeit zum Ziehen. Ohne die gemerkte Abklingzeit fiele jeder Schuss als erster eines
    // Feuerstoßes (kein Rückstoß, kleinste Streuung) und schneller, als die Pistole schießt.
    const pistol = WEAPONS[WeaponId.Pistol];
    const ticks = 55;
    const honest = await fireWithRejoins(0, ticks, false);
    expect(honest.records.length).toBeGreaterThanOrEqual(8);
    expect(honest.records.map((shot) => shot.burst)).toEqual(honest.records.map((_, i) => i));
    const cheat = await fireWithRejoins(0, ticks, true);
    expect(cheat.rejoins).toBeGreaterThanOrEqual(8);
    // Nie schneller als die Waffe (ein Abzug im richtigen Takt schafft das auch ohne Rauswurf).
    expect(Math.min(...cheat.gaps)).toBeGreaterThanOrEqual(pistol.fireIntervalTicks);
    expect(cheat.records.length).toBeLessThanOrEqual(Math.ceil(ticks / pistol.fireIntervalTicks));
    // Der Feuerstoß steigt wie ohne Rauswurf: Jeder Schuss zählt eins weiter.
    expect(cheat.records.map((shot) => shot.burst)).toEqual(cheat.records.map((_, i) => i));
  });

  it('lässt ein laufendes Nachladen über Rauswurf und Neuanmeldung weiterlaufen, statt es zu überspringen', async () => {
    const { a, shooter } = await duel('police', 'crew', 0);
    const pistol = WEAPONS[WeaponId.Pistol];
    a.fireOnce(shooter.conn, { yaw: NORTH });
    a.script(shooter.conn, (frame) => ({ buttons: frame === 0 ? Button.Reload : 0 }));
    a.run(10);
    expect(a.combat.isReloading(shooter.player)).toBe(true);
    const remaining = shooter.player.comp.combat.reloadTicks;
    a.h.shard.onMessage(shooter.conn, new Uint8Array([0x7f]), true);
    const again = a.h.join('shooter', 'shooter', { side: 'police' });
    const player = a.h.player('shooter');
    expect(player.comp.combat.reloadTicks).toBe(remaining);
    expect(player.comp.combat.slots[0]!.ammo).toBe(pistol.magazine - 1);
    // Abdrücken während des Nachladens bleibt wirkungslos. Es endet genau dann, wenn es ohne
    // Rauswurf geendet hätte, und erst dann ist das Magazin voll.
    a.shots.clear();
    a.script(again, (frame) => ({ buttons: frame % 2 === 0 ? Button.Fire : 0 }));
    a.run(remaining - 6);
    a.script(again, () => ({}));
    a.run(5);
    expect(a.shots.shots).toHaveLength(0);
    expect(a.combat.isReloading(player)).toBe(true);
    expect(player.comp.combat.slots[0]!.ammo).toBe(pistol.magazine - 1);
    a.run(1);
    expect(a.combat.isReloading(player)).toBe(false);
    expect(player.comp.combat.slots[0]!.ammo).toBe(pistol.magazine);
    expect(a.shots.shots).toHaveLength(0);
  });
});

describe('Positions-Historie', () => {
  const pose = (): Pose => ({ x: 0, y: 0, z: 0, yaw: 0 });

  it('interpoliert zwischen zwei Ticks, auch über die Yaw-Grenze', () => {
    const history = new PoseHistory();
    history.record(10, 1, { x: 0, y: 0, z: 0 }, 65000, true);
    history.record(11, 1, { x: 0.2, y: 0, z: -0.1 }, 600, true);
    const out = pose();
    expect(history.sample(1, 10.5, out)).toBe(true);
    expect(out.x).toBeCloseTo(0.1);
    expect(out.z).toBeCloseTo(-0.05);
    // Kürzester Bogen über 0: von 65000 nach 600 sind es 1136 Einheiten.
    expect(out.yaw).toBe((65000 + 568) & 0xffff);
    expect(history.sample(1, 11, out)).toBe(true);
    expect(out.x).toBe(0.2);
  });

  it('interpoliert nicht über einen Teleport und kennt Tote und Vergangenes nicht', () => {
    const history = new PoseHistory();
    history.record(10, 1, { x: 0, y: 0, z: 0 }, 0, true);
    history.record(11, 1, { x: 30, y: 0, z: 0 }, 0, true);
    const out = pose();
    expect(history.sample(1, 10.4, out)).toBe(true);
    expect(out.x).toBe(0);
    expect(history.sample(1, 10.6, out)).toBe(true);
    expect(out.x).toBe(30);
    // Tot: kein Körper, nichts zu treffen.
    history.record(12, 1, { x: 30, y: 0, z: 0 }, 0, false);
    expect(history.sample(1, 12, out)).toBe(false);
    // Älter als die Historie: überschrieben.
    history.record(10 + HISTORY_TICKS, 1, { x: 5, y: 0, z: 0 }, 0, true);
    expect(history.sample(1, 10, out)).toBe(false);
    history.forget(1);
    expect(history.sample(1, 10 + HISTORY_TICKS, out)).toBe(false);
    expect(history.sample(2, 10, out)).toBe(false);
  });
});
