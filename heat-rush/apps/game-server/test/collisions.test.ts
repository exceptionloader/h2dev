/**
 * System collisions (docs/design/M5.md 4.3, 7 "Rammen" und "Kollision"): jede Zeile der Regel.
 * Paare und Überlauf, Fahrzeug gegen Fahrzeug mit Rammer und Einsatzregeln, Heat und Meldung beim
 * Rammen der Polizei, Sperren und NPC-Fahrzeuge als feste Hindernisse, Figuren (schieben, nie
 * aufhalten, betäuben mit Sperrfrist, nie Schaden) und Nagelgurte. Dazu der Haufen aus 30
 * Fahrzeugen: kein NaN, kein Tempo über 45 m/s. Das Zeitbudget des Haufens (4.11) prüft
 * collisions-load.test.ts allein, ohne Nachbarn, die mitgemessen würden.
 */
import { GRAYBOX_LEVEL, type BoxDef, type LevelDef } from '@heatrush/content';
import {
  CRASH_FORCE_MAX,
  CrimeKind,
  EventType,
  MOVE_AXIS_MAX,
  PlayerStatus,
  isHandle,
  type CrashEvent,
  type InputMessage,
} from '@heatrush/protocol';
import {
  BODY,
  isValidVehicleState,
  obbsOverlap,
  speedOf,
  vehicleObb,
  type VehicleState,
} from '@heatrush/sim';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createHarness, type FakeConnection, type Harness, type HarnessOptions } from './helpers';
import { serverContentFor } from '../src/content/loop.server';
import type { ServerLevelDef } from '../src/content/types';
import type {
  DispatchApi,
  HeatApi,
  InterestSystem,
  PtoolsApi,
  SpikeObject,
  TrafficApi,
} from '../src/systems/api';
import {
  CRASH_DAMAGE,
  crashDamage,
  crashForce,
  type CollisionsSystem,
} from '../src/systems/collisions';
import type { LifecycleSystem } from '../src/systems/lifecycle';
import { GRID_CELL_SIZE } from '../src/systems/movement';
import { figureInVehicle, type VehiclesSystem } from '../src/systems/vehicles';
import { recordObjectIds } from '../src/visibility/pvs';
import { OpenPvs, VisBit } from '../src/visibility/types';
import { NpcKind } from '../src/world/npcs';
import type { Player } from '../src/world/player';
import type { Vehicle } from '../src/world/vehicle';

type Fields = Partial<Omit<InputMessage, 'type' | 'tick'>>;

interface Actor {
  conn: FakeConnection;
  player: Player;
}

const FLOOR: BoxDef = {
  id: 'floor',
  kind: 'ground',
  center: [0, -1, 0],
  halfExtents: [400, 1, 400],
};

function levelWith(boxes: readonly BoxDef[] = []): LevelDef {
  return {
    ...GRAYBOX_LEVEL,
    boxes: [FLOOR, ...boxes],
    bounds: { center: [0, 40, 0], halfExtents: [400, 80, 400] },
    safeZones: [],
  };
}

const GAS: Fields = { moveZ: MOVE_AXIS_MAX };

let h: Harness;
let actors: Actor[] = [];

afterEach(() => {
  vi.restoreAllMocks();
  h?.dispose();
});

async function setup(options: { level?: LevelDef; harness?: HarnessOptions } = {}): Promise<void> {
  const level = options.level ?? levelWith();
  const content: ServerLevelDef = serverContentFor(level.id, level.killY);
  h = await createHarness({
    level,
    content,
    pvs: new OpenPvs(level, recordObjectIds(level, content)),
    visible: () => true,
    ...options.harness,
  });
  actors = [];
  const interest = h.system<InterestSystem>('interest');
  interest.seesVehicle = () => true;
}

function vehicles(): VehiclesSystem {
  return h.system<VehiclesSystem>('vehicles');
}

function collisions(): CollisionsSystem {
  return h.system<CollisionsSystem>('collisions');
}

function heat(): HeatApi {
  return h.system<HeatApi>('heat');
}

function join(uid: string, side: 'crew' | 'police' = 'crew', party?: number): Actor {
  const conn = h.join(uid, uid, { side, ...(party === undefined ? {} : { party }) });
  const actor = { conn, player: h.player(uid) };
  actors.push(actor);
  // Ohne Schutzzonen schützt der Spawn nur auf Zeit (M2). Hier zählen die Einsatzregeln.
  h.system<LifecycleSystem>('lifecycle').endProtection(actor.player);
  return actor;
}

function place(actor: Actor, x: number, z: number): void {
  actor.player.state = { x, y: 0.05, z, vx: 0, vy: 0, vz: 0, flags: 0 };
}

function run(count: number, ...plan: (readonly [Actor, Fields])[]): void {
  for (let i = 0; i < count; i++) {
    for (const actor of actors) {
      if (actor.conn.closed) continue;
      const fields = plan.find(([who]) => who === actor)?.[1] ?? {};
      h.input(actor.conn, { ...fields, tick: h.shard.currentTick + 1 });
    }
    h.ticks(1);
  }
}

/** Fahrzeug bei (x, z), Fahrtrichtung yaw (0 = +Z), mit Tempo speed längs der Fahrtrichtung. */
function spawn(
  model: 1 | 2 | 3 | 4 | 5 | 7,
  x: number,
  z: number,
  options: { yaw?: number; speed?: number; origin?: Vehicle['origin'] } = {},
): Vehicle {
  const yaw = options.yaw ?? 0;
  const vehicle = vehicles().spawn(model, { x, y: 0, z }, yaw, options.origin ?? 'owned');
  if (!vehicle) throw new Error('Kein Fahrzeug');
  if (options.speed) setSpeed(vehicle, options.speed);
  return vehicle;
}

function setSpeed(vehicle: Vehicle, speed: number): void {
  const { qx, qy, qz, qw } = vehicle.state;
  const fx = 2 * (qx * qz + qw * qy);
  const fz = 1 - 2 * (qx * qx + qy * qy);
  vehicle.state = { ...vehicle.state, vx: Math.fround(fx * speed), vz: Math.fround(fz * speed) };
  vehicle.awake = true;
}

function seat(actor: Actor, vehicle: Vehicle, index = 0): void {
  expect(vehicles().board(actor.player, vehicle, index)).toBe(true);
}

/** Läuft, bis die beiden Fahrzeuge zusammenstoßen (Gesundheit oder Tempo ändern sich). */
function until(condition: () => boolean, max: number, ...plan: (readonly [Actor, Fields])[]): void {
  for (let i = 0; i < max && !condition(); i++) run(1, ...plan);
}

function ramEvents(): Record<string, unknown>[] {
  return h.telemetry.events.filter((event) => event.type === 'ram') as unknown as Record<
    string,
    unknown
  >[];
}

describe('Formeln (4.3)', () => {
  it('Schaden clamp((impulse / mass − 3) × 6, 0, 40), nie aus ungültigen Werten', () => {
    expect(crashDamage(3 * 1000, 1000)).toBe(0);
    expect(crashDamage(5 * 1000, 1000)).toBe(12);
    expect(crashDamage(100 * 1000, 1000)).toBe(CRASH_DAMAGE.max);
    for (const bad of [Number.NaN, -1, 0, Number.NEGATIVE_INFINITY]) {
      expect(crashDamage(bad, 1000)).toBe(0);
      expect(crashDamage(1000, bad)).toBe(0);
    }
    expect(crashForce(1.9)).toBe(0);
    expect(crashForce(2)).toBe(1);
    expect(crashForce(5)).toBe(2);
    expect(crashForce(50)).toBe(CRASH_FORCE_MAX);
    expect(crashForce(Number.NaN)).toBe(0);
  });
});

describe('Fahrzeug gegen Fahrzeug (4.3)', () => {
  it('Rammer gegen ein leeres, geparktes Auto: der Rammer nimmt Schaden, das leere nie', async () => {
    await setup();
    const carl = join('carl');
    const rammer = spawn(1, 0, 0, { speed: 15 });
    const parked = spawn(2, 0, 9);
    seat(carl, rammer, 0);
    until(() => rammer.health < rammer.def.health, 60, [carl, GAS]);
    expect(rammer.health).toBeLessThan(rammer.def.health);
    expect(parked.health).toBe(parked.def.health);
    // Getrennt: Nach dem Stoß überlappen die Quader nicht mehr (höchstens einen Tick später).
    run(2);
    expect(
      obbsOverlap(vehicleObb(rammer.state, rammer.def), vehicleObb(parked.state, parked.def)),
    ).toBe(false);
    expect(ramEvents()).toEqual([
      expect.objectContaining({ uid: 'carl', victim: null, vehicle: rammer.id, claim: 'none' }),
    ]);
  });

  it('Ohne Fahrer hat niemand gerammt: Ein ausrollendes leeres Auto ist keine Waffe', async () => {
    await setup();
    const victim = join('victim');
    const rolling = spawn(1, 0, 0, { speed: 15 });
    const car = spawn(2, 0, 9);
    seat(victim, car, 0);
    until(() => rolling.health < rolling.def.health, 60);
    expect(rolling.health).toBeLessThan(rolling.def.health);
    expect(car.health).toBe(car.def.health);
    expect(ramEvents()).toEqual([]);
  });

  it('Kopf an Kopf: beide tragen zur Annäherung bei, beide nehmen ihren eigenen Schaden', async () => {
    await setup();
    const a = join('a');
    const b = join('b');
    const carA = spawn(1, 0, 0, { speed: 12 });
    const carB = spawn(1, 0, 10, { yaw: 32768, speed: 12 });
    seat(a, carA, 0);
    seat(b, carB, 0);
    until(() => carA.health < 100 || carB.health < 100, 60, [a, GAS], [b, GAS]);
    expect(carA.health).toBeLessThan(100);
    expect(carB.health).toBeLessThan(100);
  });

  it('Polizei rammt Unbeteiligte (Heat 0): kein Schaden beim Gerammten, Zähler police_ram_innocent', async () => {
    await setup();
    const paula = join('paula', 'police');
    const calm = join('calm');
    const service = spawn(5, 0, 0, { speed: 15, origin: 'service' });
    const car = spawn(2, 0, 10);
    seat(paula, service, 0);
    seat(calm, car, 0);
    run(2, [paula, GAS]);
    until(() => service.health < 100, 60, [paula, GAS]);
    expect(service.health).toBeLessThan(100);
    expect(car.health).toBe(car.def.health);
    expect(h.world.stats.get('police_ram_innocent')).toBeGreaterThanOrEqual(1);
    expect(ramEvents()[0]).toMatchObject({ uid: 'paula', victim: 'calm', claim: 'none' });
  });

  it('Polizei rammt einen Gesuchten (Heat 1): Der Gerammte nimmt Schaden, nicht tödlich zählt', async () => {
    await setup();
    const paula = join('paula', 'police');
    const robber = join('robber');
    const service = spawn(5, 0, 0, { speed: 15, origin: 'service' });
    const car = spawn(2, 0, 10);
    seat(paula, service, 0);
    seat(robber, car, 0);
    heat().setHeat(robber.player, 1);
    run(2, [paula, GAS]);
    until(() => car.health < 100, 60, [paula, GAS]);
    expect(car.health).toBeLessThan(100);
    expect(h.world.stats.get('police_ram_innocent')).toBe(0);
    expect(ramEvents()[0]).toMatchObject({ uid: 'paula', victim: 'robber', claim: 'nonlethal' });
  });

  it('Räuber rammt einen Dienstwagen mit Polizist: Heat mindestens 1 und Meldung an der Rasterzelle', async () => {
    await setup();
    const robber = join('robber');
    const paula = join('paula', 'police');
    // dispatch bekommt einen wiederverwendeten Puffer: Der Test merkt sich eine Kopie.
    const reports: [CrimeKind, { x: number; z: number }, Player[]][] = [];
    vi.spyOn(h.system<DispatchApi>('dispatch'), 'report').mockImplementation(
      (crime, pos, suspects) => {
        reports.push([crime, { x: pos.x, z: pos.z }, [...suspects]]);
      },
    );
    const raise = vi.spyOn(heat(), 'raise');
    const car = spawn(1, 5, 0, { speed: 15 });
    const service = spawn(5, 5, 10, { origin: 'service' });
    seat(robber, car, 0);
    seat(paula, service, 0);
    expect(heat().heatOf(robber.player)).toBe(0);
    until(() => service.health < 100, 60, [robber, GAS]);
    expect(service.health).toBeLessThan(100);
    // Die Stufe (mindestens 1) setzt heat mit der Ursache 'ram' (Kapitel 6).
    expect(raise).toHaveBeenCalledWith(robber.player, 'ram');
    const call = reports.find(([crime]) => crime === CrimeKind.AssaultOnPolice);
    expect(call).toBeDefined();
    const [, pos, suspects] = call!;
    // Nur die Mitte der Rasterzelle, nie die genaue Lage.
    expect((((pos.x / GRID_CELL_SIZE) % 1) + 1) % 1).toBeCloseTo(0.5, 5);
    expect((((pos.z / GRID_CELL_SIZE) % 1) + 1) % 1).toBeCloseTo(0.5, 5);
    expect(suspects).toEqual([robber.player]);
  });

  it('Sperre (Modell 7) ist unbeweglich und nimmt keinen Schaden', async () => {
    await setup();
    const carl = join('carl');
    const car = spawn(1, 0, 0, { speed: 15 });
    const block = spawn(7, 0, 10, { origin: 'block', yaw: 16384 });
    const before = block.state;
    seat(carl, car, 0);
    until(() => car.health < 100, 60, [carl, GAS]);
    run(5, [carl, GAS]);
    expect(car.health).toBeLessThan(100);
    expect(block.state.x).toBeCloseTo(before.x, 3);
    expect(block.state.z).toBeCloseTo(before.z, 3);
    expect(block.health).toBe(block.def.health);
    // Das Auto kommt nicht durch die Sperre.
    expect(car.state.z).toBeLessThan(10);
  });

  it('NPC-Fahrzeug ohne Platz in der Simulation ist ein festes Hindernis, traffic erfährt den Stoß', async () => {
    await setup();
    const carl = join('carl');
    const traffic = h.system<TrafficApi>('traffic');
    // Den Fahrplan anhalten: Hier zählt nur der eine NPC, den der Test hinstellt.
    vi.spyOn(traffic as unknown as { tick(tick: number): void }, 'tick').mockImplementation(
      () => undefined,
    );
    const onHit = vi.spyOn(traffic, 'onHit').mockImplementation(() => undefined);
    const npcs = h.world.npcs;
    const npc = npcs.alloc(NpcKind.Car);
    npcs.model[npc] = 2;
    npcs.x[npc] = 0;
    npcs.y[npc] = 0;
    npcs.z[npc] = 10;
    npcs.yaw[npc] = 0;
    npcs.vehicle[npc] = 0;
    const car = spawn(1, 0, 0, { speed: 15 });
    seat(carl, car, 0);
    until(() => onHit.mock.calls.length > 0, 60, [carl, GAS]);
    expect(onHit).toHaveBeenCalled();
    const [index, vehicle, impulse] = onHit.mock.calls[0]!;
    expect(index).toBe(npc);
    expect(vehicle).toBe(car);
    expect(impulse).toBeGreaterThan(0);
    expect(npcs.z[npc]).toBe(10);
    expect(car.state.z).toBeLessThan(10);
  });

  it('schlafende Fahrzeuge stoßen nicht miteinander', async () => {
    await setup();
    const a = spawn(1, 0, 0);
    const b = spawn(1, 0, 3.5);
    run(h.world.limits.vehicle.sleepTicks + 10);
    a.state = { ...a.state };
    b.state = { ...b.state, z: 3.0 };
    a.awake = false;
    b.awake = false;
    const before = b.state;
    run(3);
    expect(b.state).toBe(before);
  });
});

describe('Fahrzeug gegen Figur (4.3)', () => {
  it('Eine Figur hält nie ein Fahrzeug auf: seitlich geschoben, kein Schaden, Tempo bleibt', async () => {
    await setup();
    const carl = join('carl');
    const walker = join('walker');
    const car = spawn(1, 0, 0, { speed: 5 });
    seat(carl, car, 0);
    place(walker, 0.4, 8);
    const health = walker.player.comp.life.health;
    let inside = 0;
    for (let i = 0; i < 60; i++) {
      run(1, [carl, { moveZ: 40 }]);
      const local = figureInVehicle(car.state, car.def, walker.player.state, BODY.halfWidth - 0.1, {
        x: 0,
        y: 0,
        z: 0,
      });
      if (local !== null) inside++;
    }
    expect(car.state.z).toBeGreaterThan(12);
    expect(speedOf(car.state)).toBeGreaterThan(3);
    expect(inside).toBe(0);
    expect(walker.player.comp.life.health).toBe(health);
    expect(walker.player.comp.life.status).toBe(PlayerStatus.Alive);
    expect(Math.abs(walker.player.state.x - car.state.x)).toBeGreaterThan(car.def.half.x);
  });

  it('An der Wand: Die Figur kommt nicht in die Wand, das Fahrzeug verliert sein Tempo zu ihr', async () => {
    // Wand links der Figur. Das Auto rutscht seitlich (−X) auf sie zu.
    const wall: BoxDef = {
      id: 'wall',
      kind: 'wall',
      center: [-1.6, 1.5, 0],
      halfExtents: [0.1, 1.5, 6],
    };
    await setup({ level: levelWith([wall]) });
    const walker = join('walker');
    place(walker, -1.1, 0);
    const car = spawn(1, 0, 0);
    car.state = { ...car.state, x: -0.05, vx: -3 };
    car.awake = true;
    run(1);
    expect(walker.player.state.x).toBeGreaterThan(-1.5 + BODY.halfWidth - 0.01);
    expect(car.state.vx).toBeGreaterThan(-0.5);
  });

  it('Räuber rammt einen Polizisten zu Fuß: betäubt 60 Ticks, kein Schaden, Sperrfrist 240 Ticks', async () => {
    await setup();
    const robber = join('robber');
    const paula = join('paula', 'police');
    const report = vi.spyOn(h.system<DispatchApi>('dispatch'), 'report');
    const raise = vi.spyOn(heat(), 'raise');
    const life = h.system<LifecycleSystem>('lifecycle');
    const car = spawn(1, 0, 0, { speed: 10 });
    seat(robber, car, 0);
    place(paula, 0, 8);
    const health = paula.player.comp.life.health;
    until(() => life.statusOf(paula.player) === PlayerStatus.Stunned, 40, [robber, GAS]);
    expect(life.statusOf(paula.player)).toBe(PlayerStatus.Stunned);
    expect(paula.player.comp.life.statusTicks).toBeGreaterThan(
      h.world.limits.collision.stunTicks - 3,
    );
    expect(paula.player.comp.life.health).toBe(health);
    expect(collisions().isRamImmune(paula.player)).toBe(true);
    expect(paula.player.comp.ram.immuneUntil - h.world.tick).toBeGreaterThan(
      h.world.limits.collision.ramImmuneTicks - 5,
    );
    expect(raise).toHaveBeenCalledWith(robber.player, 'ram');
    expect(report.mock.calls.some(([crime]) => crime === CrimeKind.AssaultOnPolice)).toBe(true);
    // Angriff Dauer-Betäubung: Nach dem Aufstehen noch einmal hinein, innerhalb der Sperrfrist.
    run(h.world.limits.collision.stunTicks + 5);
    expect(life.statusOf(paula.player)).toBe(PlayerStatus.Alive);
    const again = spawn(1, paula.player.state.x, paula.player.state.z - 8, { speed: 10 });
    vehicles().eject(robber.player, 'despawn');
    seat(robber, again, 0);
    let stunned = false;
    for (let i = 0; i < 30; i++) {
      run(1, [robber, GAS]);
      if (life.statusOf(paula.player) === PlayerStatus.Stunned) stunned = true;
    }
    expect(stunned).toBe(false);
    expect(paula.player.comp.life.health).toBe(health);
  });

  it('Polizei rammt einen Räuber mit Heat 0: keine Betäubung. Ab Heat 1 wie der Taser', async () => {
    await setup();
    const paula = join('paula', 'police');
    const robber = join('robber');
    const life = h.system<LifecycleSystem>('lifecycle');
    const service = spawn(5, 0, 0, { speed: 10, origin: 'service' });
    seat(paula, service, 0);
    place(robber, 0, 8);
    run(25, [paula, GAS]);
    expect(life.statusOf(robber.player)).toBe(PlayerStatus.Alive);
    expect(collisions().isRamImmune(robber.player)).toBe(false);
    heat().setHeat(robber.player, 1);
    place(robber, service.state.x, service.state.z + 8);
    setSpeed(service, 10);
    run(1, [paula, GAS]);
    until(() => life.statusOf(robber.player) === PlayerStatus.Stunned, 30, [paula, GAS]);
    expect(life.statusOf(robber.player)).toBe(PlayerStatus.Stunned);
  });

  it('ohne Fahrer betäubt nichts, Ergebene und Gefesselte werden nicht geschoben', async () => {
    await setup();
    const paula = join('paula', 'police');
    const robber = join('robber');
    const life = h.system<LifecycleSystem>('lifecycle');
    const empty = spawn(1, 0, 0, { speed: 10 });
    place(paula, 0, 8);
    run(45);
    expect(empty.state.z).toBeGreaterThan(8);
    expect(life.statusOf(paula.player)).toBe(PlayerStatus.Alive);
    expect(life.setStatus(robber.player, PlayerStatus.Surrendering, 30)).toBe(true);
    expect(life.setStatus(robber.player, PlayerStatus.Surrendered, 600)).toBe(true);
    place(robber, 20.3, 8);
    const car = spawn(1, 20, 0, { speed: 10 });
    const x = robber.player.state.x;
    run(45);
    expect(robber.player.state.x).toBeCloseTo(x, 4);
    expect(car.state.z).toBeGreaterThan(8);
  });
});

describe('Nagelgurt (4.3)', () => {
  function strip(x: number, z: number): SpikeObject {
    // Quer zur Spur: Die lange Seite zeigt entlang X (yaw in rad, 0 = +Z).
    return {
      kind: 'spike',
      id: 0xfd01,
      position: { x, y: 0, z },
      yaw: Math.PI / 2,
      owner: 0,
      armed: true,
      triggered: false,
    };
  }

  it('Räder über einem scharfen Gurt werden platt, wenn ptools es für das Fahrzeug erlaubt', async () => {
    await setup();
    const robber = join('robber');
    const ptools = h.system<PtoolsApi>('ptools');
    const spike = strip(0, 12);
    vi.spyOn(ptools, 'strips').mockReturnValue([spike]);
    const affects = vi.spyOn(ptools, 'affects').mockReturnValue(true);
    const car = spawn(1, 0, 0, { speed: 10 });
    seat(robber, car, 0);
    run(60, [robber, GAS]);
    expect(affects).toHaveBeenCalled();
    expect(car.tires).toBe(15);
  });

  it('ptools sagt nein (Heat 0, Dienstwagen): Die Räder bleiben heil, ein entschärfter Gurt wirkt nie', async () => {
    await setup();
    const carl = join('carl');
    const ptools = h.system<PtoolsApi>('ptools');
    const spike = strip(0, 12);
    vi.spyOn(ptools, 'strips').mockReturnValue([spike]);
    const affects = vi.spyOn(ptools, 'affects').mockReturnValue(false);
    const car = spawn(1, 0, 0, { speed: 10 });
    seat(carl, car, 0);
    run(60, [carl, GAS]);
    expect(affects).toHaveBeenCalled();
    expect(car.tires).toBe(0);
    affects.mockReturnValue(true);
    spike.armed = false;
    const other = spawn(1, 10, 0, { speed: 10 });
    vi.spyOn(ptools, 'strips').mockReturnValue([{ ...strip(10, 12), armed: false }]);
    run(60);
    expect(other.tires).toBe(0);
  });
});

describe('Haufen und Überlauf (4.3, Abschnitt 7 "Kollision")', () => {
  it('30 Fahrzeuge auf einem Haufen: höchstens 256 Paare, kein NaN, nie über 45 m/s', async () => {
    await setup();
    const pile: Vehicle[] = [];
    for (let i = 0; i < 30; i++) {
      const angle = (i / 30) * 2 * Math.PI;
      const radius = 0.5 + (i % 5) * 0.4;
      pile.push(
        spawn(
          (1 + (i % 5)) as 1 | 2 | 3 | 4 | 5,
          radius * Math.sin(angle),
          radius * Math.cos(angle),
          {
            yaw: (i * 7919) & 0xffff,
            speed: 10 + (i % 7),
          },
        ),
      );
    }
    run(1);
    // 435 Paare überlappen: höchstens 256 pro Tick, der Rest zählt.
    expect(h.world.stats.get('collision_overflow_total')).toBeGreaterThan(0);
    let maxSpeed = 0;
    for (let i = 0; i < 300; i++) {
      run(1);
      for (const vehicle of pile) {
        expect(isValidVehicleState(vehicle.state)).toBe(true);
        maxSpeed = Math.max(maxSpeed, speedOf(vehicle.state));
      }
    }
    expect(maxSpeed).toBeLessThanOrEqual(45);
    // Kein Zeitmaß mehr hier: Neben anderen Testdateien taugte nur ein Median. Das p99 bei 256
    // Paaren pro Tick prüft collisions-load.test.ts (eigenes Projekt, läuft allein).
  });

  it('Überlauf: Nahe Paare gehen vor, der Rest kommt im nächsten Tick', async () => {
    await setup({ harness: { limits: { collision: { maxPairsPerTick: 1 } } } });
    const near = spawn(1, 0, 0);
    const near2 = spawn(1, 0.5, 0.5);
    const far = spawn(1, 100, 0);
    const far2 = spawn(1, 103, 0);
    for (const vehicle of [near, near2, far, far2]) vehicle.awake = true;
    const before = far.state;
    run(1);
    expect(h.world.stats.get('collision_overflow_total')).toBe(1);
    // Das nahe Paar (0,7 m) ging vor dem fernen (3 m).
    expect(near.state.x !== 0 || near2.state.x !== 0.5).toBe(true);
    expect(far.state === before || far.state.x === before.x).toBe(true);
  });

  it('Crash verrät nie eine Shard-ID: Ein Ereignis nennt das Fahrzeug nur als Handle', async () => {
    await setup();
    const carl = join('carl');
    const watcher = join('watcher');
    place(watcher, 10, 5);
    const car = spawn(1, 0, 0, { speed: 15 });
    spawn(2, 0, 9);
    seat(carl, car, 0);
    run(40, [carl, GAS]);
    for (const actor of [carl, watcher]) {
      const crashes = actor.conn
        .events()
        .flatMap((message) => message.events)
        .filter((event): event is CrashEvent => event.type === EventType.Crash);
      for (const crash of crashes) {
        expect(isHandle(crash.vehicle)).toBe(true);
        expect(crash.vehicle).not.toBe(car.id);
      }
    }
  });
});

describe('Ereignis Crash an die Zeugen (4.3, Protokoll Ereignis 14)', () => {
  function crashesOf(actor: Actor): CrashEvent[] {
    return actor.conn
      .events()
      .flatMap((message) => message.events)
      .filter((event): event is CrashEvent => event.type === EventType.Crash);
  }

  it('Insassen und Betrachter des Fahrzeugs bekommen Crash mit ihrem Handle, ohne das Fahrzeug niemand', async () => {
    await setup();
    // Jeder sieht jeden und jedes Fahrzeug, außer den Paaren, die der Test verbirgt.
    const scripted = h.visibility!;
    scripted.rule = () => VisBit.Potential | VisBit.Los;
    const carl = join('carl');
    const olga = join('olga');
    const otto = join('otto');
    const nils = join('nils');
    place(olga, 10, 5);
    place(otto, -10, 5);
    place(nils, 12, -4);
    const car = spawn(1, 0, 0, { speed: 15 });
    const parked = spawn(2, 0, 9);
    seat(carl, car, 0);
    // otto sieht nur das geparkte Auto. nils sieht weder Fahrzeuge noch Figuren.
    scripted.hide(otto.player, carl.player).hide(otto.player, car.visSlot);
    for (const target of [carl.player, olga.player, otto.player])
      scripted.hide(nils.player, target);
    scripted.hide(nils.player, car.visSlot).hide(nils.player, parked.visSlot);
    until(() => crashesOf(carl).length > 0, 60, [carl, GAS]);
    const interest = h.system<InterestSystem>('interest');
    const handle = (actor: Actor, vehicle: Vehicle): number =>
      interest.handleOfRef(actor.player, { kind: 'vehicle', id: vehicle.id });
    // Ein Ereignis pro beteiligtem Fahrzeug, jeweils nur an dessen Zeugen.
    const carlCrashes = crashesOf(carl);
    expect(carlCrashes.length).toBeGreaterThan(0);
    expect(handle(carl, car)).not.toBe(0);
    expect(carlCrashes.some((crash) => crash.vehicle === handle(carl, car))).toBe(true);
    const olgaCrashes = crashesOf(olga);
    expect(new Set(olgaCrashes.map((crash) => crash.vehicle))).toEqual(
      new Set([handle(olga, car), handle(olga, parked)]),
    );
    expect(crashesOf(otto).map((crash) => crash.vehicle)).toEqual([handle(otto, parked)]);
    expect(handle(otto, car)).toBe(0);
    expect(crashesOf(nils)).toEqual([]);
    for (const crash of [...carlCrashes, ...olgaCrashes, ...crashesOf(otto)]) {
      expect(crash.force).toBeGreaterThanOrEqual(1);
      expect(crash.force).toBeLessThanOrEqual(CRASH_FORCE_MAX);
      // Nie die Shard-ID, nur ein Handle.
      expect(isHandle(crash.vehicle)).toBe(true);
      expect([car.id, parked.id]).not.toContain(crash.vehicle);
    }
  });

  it('im Haufen höchstens ein Crash pro Fahrzeug und Tick (die stärkste Stufe)', async () => {
    await setup();
    h.visibility!.rule = () => VisBit.Potential | VisBit.Los;
    const olga = join('olga');
    place(olga, 12, 0);
    const pile: Vehicle[] = [];
    for (let i = 0; i < 12; i++) {
      const angle = (i / 12) * 2 * Math.PI;
      pile.push(
        spawn(1, 1.2 * Math.sin(angle), 1.2 * Math.cos(angle), {
          yaw: (i * 7919) & 0xffff,
          speed: 14,
        }),
      );
    }
    const counts: number[] = [];
    for (let i = 0; i < 20; i++) {
      const before = olga.conn.events().length;
      run(1);
      // Alle Ereignis-Pakete dieses Ticks: je Fahrzeug-Handle höchstens ein Crash.
      const crashes = olga.conn
        .events()
        .slice(before)
        .flatMap((message) => message.events)
        .filter((event): event is CrashEvent => event.type === EventType.Crash);
      const handles = crashes.map((crash) => crash.vehicle);
      expect(new Set(handles).size).toBe(handles.length);
      counts.push(crashes.length);
    }
    // Der Haufen hat gekracht, aber nie mehr Ereignisse als Fahrzeuge in einem Tick.
    expect(Math.max(...counts)).toBeGreaterThan(1);
    expect(Math.max(...counts)).toBeLessThanOrEqual(pile.length);
  });

  it('kein Crash unter Stärke 1: Anlehnen beim Rangieren bleibt still', async () => {
    await setup();
    const carl = join('carl');
    const olga = join('olga');
    place(olga, 10, 5);
    const car = spawn(1, 0, 0, { speed: 1 });
    const parked = spawn(2, 0, 4.5);
    const before = parked.state;
    seat(carl, car, 0);
    run(40, [carl, { moveZ: 8 }]);
    // Die beiden haben sich berührt (das geparkte Auto wurde geschoben), nur zu sanft.
    expect(parked.state).not.toBe(before);
    expect(crashForce(1)).toBe(0);
    expect(crashesOf(carl)).toEqual([]);
    expect(crashesOf(olga)).toEqual([]);
  });
});

describe('Ungültige Zustände (4.3)', () => {
  it('ein ungültiger Zustand aus einem Stoß wird nie übernommen', async () => {
    await setup();
    const car = spawn(1, 0, 0);
    const bad: VehicleState = { ...car.state, x: Number.NaN };
    expect(vehicles().replaceState(car, bad)).toBe(false);
    expect(Number.isFinite(car.state.x)).toBe(true);
  });
});
