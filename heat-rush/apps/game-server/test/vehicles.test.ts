/**
 * System vehicles (docs/design/M5.md 4.2, 4.10, 7): Einsteigen und Aussteigen mit jedem
 * ungültigen Übergang, Garage, Wasser, Abräumen, Schaden, Schüsse auf Fahrzeuge und Insassen,
 * K. o., Verhaftung und Verbindungsabbruch im Fahrzeug. Jede Regel, die ein Client missbrauchen
 * könnte, hat hier einen Angriff.
 *
 * interest überträgt Fahrzeuge erst mit M5-F. Die Tests stellen ein Fahrzeug (und eine Garage)
 * deshalb selbst bereit, wie interest es täte: nur für einen Betrachter, unter einem Handle, in
 * jedem Tick als dasselbe Objekt. Reichweite, Sicht, Dauer, Tempo und Zustand prüft der Server.
 */
import { GRAYBOX_LEVEL, type BoxDef, type LevelDef } from '@heatrush/content';
import {
  ACTION_OK,
  ActionError,
  ActionKind,
  Button,
  EventType,
  GarageType,
  MOVE_AXIS_MAX,
  PlayerStatus,
  SeatFlag,
  type ActionResultMessage,
  type InputMessage,
  type SelfState,
  type VehicleDamageEvent,
} from '@heatrush/protocol';
import { anglesTo, type Angles } from '@heatrush/redteam';
import {
  CAMERA,
  LOADOUTS,
  SEATED,
  VEHICLES,
  WeaponId,
  cameraPosition,
  doorPosition,
  seatPosition,
  speedOf,
  vehicleDamageStage,
  wheelPosition,
  type Vec3,
  type VehicleModelId,
  type VehicleState,
} from '@heatrush/sim';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { serverContentFor } from '../src/content/loop.server';
import type { ServerLevelDef } from '../src/content/types';
import type {
  EngagementApi,
  GarageDef,
  GarageObject,
  HeatApi,
  InterestSystem,
  MovementApi,
  VehicleEntity,
  VehicleTarget,
} from '../src/systems/api';
import { CUFF_MAX_VEHICLE_SPEED } from '../src/systems/arrest';
import { DRAW_TICKS } from '../src/systems/combat';
import type { LifecycleSystem } from '../src/systems/lifecycle';
import type { LootSystem } from '../src/systems/loot';
import { WATER_DEPTH, figureInVehicle, type VehiclesSystem } from '../src/systems/vehicles';
import { recordObjectIds } from '../src/visibility/pvs';
import { OpenPvs, VEHICLE_SLOT_BASE } from '../src/visibility/types';
import { NpcKind } from '../src/world/npcs';
import type { Player } from '../src/world/player';
import type { Vehicle } from '../src/world/vehicle';
import { createHarness, type FakeConnection, type Harness, type HarnessOptions } from './helpers';

type Fields = Partial<Omit<InputMessage, 'type' | 'tick'>>;

interface Actor {
  conn: FakeConnection;
  player: Player;
}

/** Ebene Fläche (−400 bis 400 m): Hier zählen Regeln, nicht Häuser. */
const FLOOR: BoxDef = {
  id: 'floor',
  kind: 'ground',
  center: [0, -1, 0],
  halfExtents: [400, 1, 400],
};

function levelWith(boxes: readonly BoxDef[] = [], patch: Partial<LevelDef> = {}): LevelDef {
  return {
    ...GRAYBOX_LEVEL,
    boxes: [FLOOR, ...boxes],
    bounds: { center: [0, 40, 0], halfExtents: [400, 80, 400] },
    safeZones: [],
    ...patch,
  };
}

/** Handles, unter denen die Tests Fahrzeuge "übertragen" (interact vergleicht sie pro Tick). */
const VEHICLE_HANDLE_BASE = 600;

let h: Harness;
let actors: Actor[] = [];
let shown = new Map<number, Map<number, VehicleTarget | GarageObject>>();

afterEach(() => h?.dispose());

async function setup(
  options: { level?: LevelDef; garages?: GarageDef[]; harness?: HarnessOptions } = {},
): Promise<void> {
  const level = options.level ?? levelWith();
  const content: ServerLevelDef = {
    ...serverContentFor(level.id, level.killY),
    garages: options.garages ?? [],
  };
  h = await createHarness({
    level,
    content,
    pvs: new OpenPvs(level, recordObjectIds(level, content)),
    visible: () => true,
    ...options.harness,
  });
  actors = [];
  shown = new Map();
  const interest = h.system<InterestSystem>('interest');
  const resolve = interest.resolve.bind(interest);
  interest.resolve = (viewer, id) => shown.get(viewer.id)?.get(id) ?? resolve(viewer, id);
  const handleOfRef = interest.handleOfRef.bind(interest);
  interest.handleOfRef = (viewer, ref) =>
    ref.kind === 'vehicle' && h.world.vehicles.has(ref.id)
      ? VEHICLE_HANDLE_BASE + ref.id
      : handleOfRef(viewer, ref);
  interest.seesVehicle = () => true;
}

function vehicles(): VehiclesSystem {
  return h.system<VehiclesSystem>('vehicles');
}

function life(): LifecycleSystem {
  return h.system<LifecycleSystem>('lifecycle');
}

function join(uid: string, side: 'crew' | 'police' = 'crew', party?: number): Actor {
  const conn = h.join(uid, uid, { side, ...(party === undefined ? {} : { party }) });
  const actor = { conn, player: h.player(uid) };
  actors.push(actor);
  // Ohne Schutzzonen schützt der Spawn nur auf Zeit (M2). Hier zählen die Einsatzregeln.
  h.system<LifecycleSystem>('lifecycle').endProtection(actor.player);
  return actor;
}

function place(actor: Actor, x: number, z: number, y = 0.05): void {
  actor.player.state = { x, y, z, vx: 0, vy: 0, vz: 0, flags: 0 };
}

/** Jede verbundene Figur schickt pro Tick genau eine Eingabe: die aus plan oder eine ohne Tasten. */
function run(count: number, ...plan: (readonly [Actor, Fields | (() => Fields)])[]): void {
  for (let i = 0; i < count; i++) {
    for (const actor of actors) {
      if (actor.conn.closed) continue;
      const entry = plan.find(([who]) => who === actor)?.[1];
      const fields = typeof entry === 'function' ? entry() : (entry ?? {});
      h.input(actor.conn, { ...fields, tick: h.shard.currentTick + 1 });
    }
    h.ticks(1);
  }
}

function show(viewer: Actor, vehicle: Vehicle): number {
  const handle = VEHICLE_HANDLE_BASE + vehicle.id;
  const target: VehicleTarget = { kind: 'vehicle', id: handle, vehicle, position: vehicle.state };
  if (!shown.has(viewer.player.id)) shown.set(viewer.player.id, new Map());
  shown.get(viewer.player.id)!.set(handle, target);
  return handle;
}

function showGarage(viewer: Actor, id: number): void {
  const object = h.world.objects.get(id);
  if (object?.kind !== 'garage') throw new Error('Keine Garage');
  if (!shown.has(viewer.player.id)) shown.set(viewer.player.id, new Map());
  shown.get(viewer.player.id)!.set(id, object as GarageObject);
}

const hold = (handle: number): Fields => ({ buttons: Button.Interact, target: handle });
const INTERACT: Fields = { buttons: Button.Interact };

/** Stellt die Figur gap Meter neben die Tür des Sitzes (Tür liegt außen am Quader). */
function standAtDoor(actor: Actor, vehicle: Vehicle, seat = 0, gap = 0.6): void {
  const door = doorPosition(vehicle.state, vehicle.def, seat);
  const dx = door.x - vehicle.state.x;
  const dz = door.z - vehicle.state.z;
  const length = Math.hypot(dx, dz);
  place(actor, door.x + (dx / length) * gap, door.z + (dz / length) * gap);
}

function spawn(
  model: VehicleModelId,
  x: number,
  z: number,
  origin: Vehicle['origin'] = 'owned',
  yaw = 0,
): Vehicle {
  const vehicle = vehicles().spawn(model, { x, y: 0, z }, yaw, origin);
  if (!vehicle) throw new Error('Kein Fahrzeug');
  return vehicle;
}

/** Gibt das Fahrzeug dem Spieler (wie nach der Garage): gehört ihm und seinem Team. */
function own(vehicle: Vehicle, actor: Actor): Vehicle {
  vehicle.owner = actor.player.id;
  vehicle.team = { faction: actor.player.faction, party: actor.player.party };
  return vehicle;
}

/** Steigt über interact ein: Tür, 20 Ticks Interact, danach loslassen. */
function enter(actor: Actor, vehicle: Vehicle, seat = 0): void {
  standAtDoor(actor, vehicle, seat);
  const handle = show(actor, vehicle);
  run(2, [actor, {}]);
  run(h.world.limits.vehicle.enterTicks + 1, [actor, hold(handle)]);
  run(1, [actor, {}]);
}

/** Setzt die Figur direkt auf einen Sitz (Abkürzung für Tests, die das Einsteigen nicht prüfen). */
function seat(actor: Actor, vehicle: Vehicle, index = 0): void {
  expect(vehicles().board(actor.player, vehicle, index)).toBe(true);
}

/** Neue Flanke von Interact im Fahrzeug, der Ausstieg folgt im Tick danach. */
function pressExit(actor: Actor, fields: Fields = {}): void {
  run(1, [actor, fields]);
  run(2, [actor, { ...fields, ...INTERACT }]);
  run(1, [actor, fields]);
}

function act(actor: Actor, kind: ActionKind, a = 0, b = 0): number {
  const id = h.action(actor.conn, { kind, a, b });
  const result = actor.conn.sent.find(
    (m): m is ActionResultMessage => m.type === 'actionResult' && m.requestId === id,
  );
  if (!result) throw new Error('Keine Antwort');
  return result.code;
}

function telemetryOf(type: string): Record<string, unknown>[] {
  return h.telemetry.events.filter((event) => event.type === type) as unknown as Record<
    string,
    unknown
  >[];
}

function damageEvents(actor: Actor): VehicleDamageEvent[] {
  return actor.conn
    .events()
    .flatMap((message) => message.events)
    .filter((event): event is VehicleDamageEvent => event.type === EventType.VehicleDamage);
}

/** Einfacher Zufall mit festem Startwert: Die Tests sind wiederholbar. */
function lcg(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return state / 0x1_0000_0000;
  };
}

const DENIED_ENTRY_TICKS = 40;

/** Versucht 40 Ticks lang einzusteigen. Liefert true, wenn die Figur danach sitzt. */
function tryEnter(actor: Actor, vehicle: Vehicle, handle = show(actor, vehicle)): boolean {
  run(2, [actor, {}]);
  run(DENIED_ENTRY_TICKS, [actor, hold(handle)]);
  run(1, [actor, {}]);
  return actor.player.mount !== null;
}

describe('Einsteigen (4.2): 20 Ticks an der Tür, jede ungültige Lage abgelehnt', () => {
  it('setzt die Figur nach 20 Ticks auf den Fahrersitz, mit Telemetrie und ohne Spawn-Schutz', async () => {
    await setup();
    const carl = join('carl');
    const car = own(spawn(1, 20, 20), carl);
    standAtDoor(carl, car);
    const handle = show(carl, car);
    run(2, [carl, {}]);
    run(h.world.limits.vehicle.enterTicks - 2, [carl, hold(handle)]);
    // Die Dauer zählt der Server: Kurz vor dem Ende sitzt niemand.
    expect(carl.player.mount).toBeNull();
    run(3, [carl, hold(handle)]);
    expect(carl.player.mount).toEqual({ vehicle: car.id, seat: 0 });
    expect(car.seats[0]).toBe(carl.player.id);
    expect(vehicles().vehicleOf(carl.player)).toBe(car);
    expect(telemetryOf('vehicle_enter')).toEqual([
      expect.objectContaining({ uid: 'carl', vehicle: car.id, seat: 0 }),
    ]);
    // Die Figur sitzt: Ihre Lage ist der Sitz, nicht die Tür.
    const at = seatPosition(car.state, car.def, 0);
    expect(Math.hypot(carl.player.state.x - at.x, carl.player.state.z - at.z)).toBeLessThan(0.01);
    expect(life().isProtected(carl.player)).toBe(false);
  });

  it('Angriff aus der Ferne: über 2 m zur Tür beginnt nichts', async () => {
    await setup();
    const carl = join('carl');
    const car = own(spawn(1, 20, 20), carl);
    standAtDoor(carl, car, 0, 2.5);
    expect(tryEnter(carl, car)).toBe(false);
    expect(car.seats).toEqual([0, 0, 0, 0]);
  });

  it('Angriff durch die Wand: ohne freie Sicht zur Tür beginnt nichts', async () => {
    // Eine Wand zwischen Figur und Fahrertür (Tür bei x = 19,1, Figur bei x = 18,5).
    const wall: BoxDef = {
      id: 'wall',
      kind: 'wall',
      center: [18.8, 1.5, 20],
      halfExtents: [0.1, 1.5, 4],
    };
    await setup({ level: levelWith([wall]) });
    const carl = join('carl');
    const car = own(spawn(1, 20, 20), carl);
    standAtDoor(carl, car, 0, 0.6);
    expect(carl.player.state.x).toBeLessThan(18.7);
    expect(tryEnter(carl, car)).toBe(false);
  });

  it('Angriff mit geratenem Handle: ein nicht übertragenes Fahrzeug gibt es nicht', async () => {
    await setup();
    const carl = join('carl');
    const car = own(spawn(1, 20, 20), carl);
    standAtDoor(carl, car);
    // Das Handle eines anderen Betrachters gilt nicht für carl.
    const mallory = join('mallory');
    const handle = show(mallory, car);
    expect(tryEnter(carl, car, handle)).toBe(false);
  });

  it('lehnt ein fahrendes Fahrzeug (über 2 m/s), ein verschlossenes und ein Wrack ab', async () => {
    await setup();
    const carl = join('carl');
    const car = own(spawn(1, 20, 20), carl);
    // Über 2 m/s: Der Server rechnet das Tempo selbst (stepVehicle hält es hier fest).
    const step = vi
      .spyOn(h.world.sim, 'stepVehicle')
      .mockImplementation((state: VehicleState) => ({ ...state, vz: 2.5 }));
    standAtDoor(carl, car);
    expect(tryEnter(carl, car)).toBe(false);
    step.mockRestore();
    car.state = { ...car.state, vz: 0 };
    car.locked = true;
    expect(tryEnter(carl, car)).toBe(false);
    car.locked = false;
    car.health = 0;
    expect(tryEnter(carl, car)).toBe(false);
    car.health = car.def.health;
    expect(tryEnter(carl, car)).toBe(true);
  });

  it('Klasse aus dem Ticket: Crew nie in den Dienstwagen, Polizei nie in ein ziviles, Sperre niemand', async () => {
    await setup();
    const carl = join('carl');
    const paula = join('paula', 'police');
    const service = spawn(5, 20, 20, 'service');
    standAtDoor(carl, service);
    expect(tryEnter(carl, service)).toBe(false);
    const civil = own(spawn(1, 40, 20), paula);
    standAtDoor(paula, civil);
    expect(tryEnter(paula, civil)).toBe(false);
    const block = spawn(7, 60, 20, 'block');
    place(paula, 58.4, 20);
    expect(tryEnter(paula, block)).toBe(false);
    expect(block.seats).toEqual([0, 0, 0, 0]);
    // Der Dienstwagen gehört der ganzen Wache.
    standAtDoor(paula, service);
    expect(tryEnter(paula, service)).toBe(true);
  });

  it('Angriff: zu einem fremden Fahrer steigt niemand zu, ins eigene Team schon', async () => {
    await setup();
    const driver = join('driver', 'crew', 7);
    const friend = join('friend', 'crew', 7);
    const stranger = join('stranger', 'crew', 8);
    const car = own(spawn(1, 20, 20), driver);
    seat(driver, car, 0);
    standAtDoor(stranger, car, 1);
    expect(tryEnter(stranger, car)).toBe(false);
    standAtDoor(friend, car, 1);
    expect(tryEnter(friend, car)).toBe(true);
    expect(friend.player.mount).toEqual({ vehicle: car.id, seat: 1 });
  });

  it('ein betäubter Spieler und ein Insasse beginnen nichts, ein volles Fahrzeug hat keinen Sitz', async () => {
    await setup();
    const team = [1, 2, 3, 4, 5].map((n) => join(`m${n}`, 'crew', 3));
    const car = own(spawn(4, 20, 20), team[0]!);
    // Modell 4 hat zwei Sitze.
    seat(team[0]!, car, 0);
    seat(team[1]!, car, 1);
    standAtDoor(team[2]!, car, 0);
    expect(tryEnter(team[2]!, car)).toBe(false);
    const other = own(spawn(1, 40, 20), team[3]!);
    life().stun(team[3]!.player, 300);
    standAtDoor(team[3]!, other);
    expect(tryEnter(team[3]!, other)).toBe(false);
  });

  it('Angriff Wertübertragung: Diebesgut betritt nur das Team des Diebs', async () => {
    await setup();
    const thief = join('thief', 'crew', 4);
    const mate = join('mate', 'crew', 4);
    const other = join('other', 'crew', 5);
    const car = spawn(1, 20, 20, 'taken');
    car.loot = {
      itemId: 1,
      team: { faction: thief.player.faction, party: 4 },
      thief: thief.player.id,
      reported: false,
      pending: false,
      expireTick: 1_000_000,
    };
    standAtDoor(other, car);
    expect(tryEnter(other, car)).toBe(false);
    standAtDoor(mate, car);
    expect(tryEnter(mate, car)).toBe(true);
  });

  it('Modus wechselt nie mittendrin: fährt das Auto los, endet die Interaktion', async () => {
    await setup();
    const carl = join('carl');
    const car = own(spawn(1, 20, 20), carl);
    standAtDoor(carl, car);
    const handle = show(carl, car);
    run(2, [carl, {}]);
    run(10, [carl, hold(handle)]);
    // Ab jetzt über 2 m/s: Der Einstieg bricht ab und beginnt durch Weiterhalten nicht neu.
    const step = vi
      .spyOn(h.world.sim, 'stepVehicle')
      .mockImplementation((state: VehicleState) => ({ ...state, vz: 3 }));
    run(5, [carl, hold(handle)]);
    step.mockRestore();
    car.state = { ...car.state, vz: 0 };
    run(20, [carl, hold(handle)]);
    expect(carl.player.mount).toBeNull();
  });
});

describe('Aussteigen (4.2): neue Flanke, höchstens 8 m/s, nie durch eine Wand', () => {
  it('steigt mit einer neuen Flanke im Tick danach an der Türseite aus', async () => {
    await setup();
    const carl = join('carl');
    const car = own(spawn(1, 20, 20), carl);
    enter(carl, car);
    expect(carl.player.mount).not.toBeNull();
    pressExit(carl);
    expect(carl.player.mount).toBeNull();
    expect(car.seats[0]).toBe(0);
    // Fahrersitz links (lokal −X): Ausstieg links neben dem Fahrzeug, auf dem Boden.
    expect(carl.player.state.x).toBeLessThan(20 - car.def.half.x);
    expect(carl.player.state.y).toBeGreaterThanOrEqual(0);
    expect(
      figureInVehicle(car.state, car.def, carl.player.state, 0, { x: 0, y: 0, z: 0 }),
    ).toBeNull();
  });

  it('Gehaltenes Interact ist keine Flanke: Wer beim Einsteigen weiterhält, bleibt sitzen', async () => {
    await setup();
    const carl = join('carl');
    const car = own(spawn(1, 20, 20), carl);
    standAtDoor(carl, car);
    const handle = show(carl, car);
    run(2, [carl, {}]);
    run(h.world.limits.vehicle.enterTicks + 30, [carl, hold(handle)]);
    expect(carl.player.mount).not.toBeNull();
  });

  it('über 8 m/s bleibt die Figur sitzen, nach dem Bremsen steigt sie aus', async () => {
    await setup();
    const carl = join('carl');
    const car = own(spawn(1, 20, 20), carl);
    enter(carl, car);
    let ticks = 0;
    while (speedOf(car.state) <= 10 && ticks++ < 200) run(1, [carl, { moveZ: MOVE_AXIS_MAX }]);
    expect(speedOf(car.state)).toBeGreaterThan(h.world.limits.vehicle.exitMaxSpeed);
    pressExit(carl, { moveZ: MOVE_AXIS_MAX });
    expect(carl.player.mount).not.toBeNull();
    ticks = 0;
    while (speedOf(car.state) > 1 && ticks++ < 300) run(1, [carl, { moveZ: -MOVE_AXIS_MAX }]);
    run(5, [carl, {}]);
    pressExit(carl);
    expect(carl.player.mount).toBeNull();
  });

  it('Angriff Noclip: an einer 0,2 m Wand geparkt, steigt niemand auf ihrer anderen Seite aus', async () => {
    // Die Wand liegt 2 cm neben der Fahrerseite (x = 20 − 0,85 − 0,02 − 0,2 bis 20 − 0,87).
    const half = VEHICLES[1].half.x;
    const wall: BoxDef = {
      id: 'thin',
      kind: 'wall',
      center: [20 - half - 0.12, 1.5, 20],
      halfExtents: [0.1, 1.5, 5],
    };
    await setup({ level: levelWith([wall]) });
    const carl = join('carl');
    const car = own(spawn(1, 20, 20), carl);
    seat(carl, car, 0);
    run(3, [carl, {}]);
    pressExit(carl);
    expect(carl.player.mount).toBeNull();
    // Nicht hinter der Wand, sondern auf der Beifahrerseite.
    expect(carl.player.state.x).toBeGreaterThan(20);
  });

  it('ohne gültigen Punkt (Wände, Heck, Decke) bleibt die Figur sitzen, mit Telemetrie', async () => {
    const half = VEHICLES[1].half;
    const boxes: BoxDef[] = [
      { id: 'l', kind: 'wall', center: [20 - half.x - 0.12, 1.5, 20], halfExtents: [0.1, 1.5, 5] },
      { id: 'r', kind: 'wall', center: [20 + half.x + 0.12, 1.5, 20], halfExtents: [0.1, 1.5, 5] },
      {
        id: 'b',
        kind: 'wall',
        center: [20, 1.5, 20 - half.z - 0.12],
        halfExtents: [1.2, 1.5, 0.1],
      },
      { id: 'c', kind: 'block', center: [20, 2.8, 20], halfExtents: [1.5, 0.2, 5] },
    ];
    await setup({ level: levelWith(boxes) });
    const carl = join('carl');
    const car = own(spawn(1, 20, 20), carl);
    seat(carl, car, 0);
    run(3, [carl, {}]);
    pressExit(carl);
    expect(carl.player.mount).not.toBeNull();
    expect(telemetryOf('vehicle_exit_denied')).toEqual([
      expect.objectContaining({ uid: 'carl', vehicle: car.id }),
    ]);
  });

  it('ein betäubter Insasse steigt nicht selbst aus, der Hinauswurf gelingt immer', async () => {
    await setup();
    const carl = join('carl');
    const car = own(spawn(1, 20, 20), carl);
    seat(carl, car, 0);
    life().stun(carl.player, 300);
    pressExit(carl);
    expect(carl.player.mount).not.toBeNull();
    vehicles().eject(carl.player, 'despawn');
    expect(carl.player.mount).toBeNull();
    expect(car.seats[0]).toBe(0);
  });
});

describe('Garage (4.2): CallVehicle', () => {
  const CREW_GARAGE: GarageDef = {
    id: 0xfc10,
    type: GarageType.Crew,
    position: { x: 30, y: 1, z: 30 },
    yaw: 0,
    pad: { position: { x: 34, y: 0, z: 30 }, yaw: 0 },
  };
  const POLICE_GARAGE: GarageDef = {
    id: 0xfc11,
    type: GarageType.Police,
    position: { x: -30, y: 1, z: 30 },
    yaw: 0,
    pad: { position: { x: -34, y: 0, z: 30 }, yaw: 0 },
  };

  async function garageScene(): Promise<{ carl: Actor; paula: Actor }> {
    await setup({ garages: [CREW_GARAGE, POLICE_GARAGE] });
    const carl = join('carl');
    const paula = join('paula', 'police');
    place(carl, 29, 30);
    place(paula, -29, 30);
    showGarage(carl, CREW_GARAGE.id);
    showGarage(paula, POLICE_GARAGE.id);
    run(3);
    return { carl, paula };
  }

  function vehicleAtPad(def: GarageDef): Vehicle | undefined {
    for (const vehicle of h.world.vehicles.values()) {
      const dx = vehicle.state.x - def.pad.position.x;
      const dz = vehicle.state.z - def.pad.position.z;
      if (Math.hypot(dx, dz) < 0.5) return vehicle;
    }
    return undefined;
  }

  it('Polizei ruft den Dienstwagen in 60 Ticks, er gehört ihr und ihrem Team', async () => {
    const { paula } = await garageScene();
    expect(act(paula, ActionKind.CallVehicle, POLICE_GARAGE.id, 5)).toBe(ACTION_OK);
    run(h.world.limits.vehicle.garageTicks - 2);
    expect(vehicleAtPad(POLICE_GARAGE)).toBeUndefined();
    run(3);
    const car = vehicleAtPad(POLICE_GARAGE)!;
    expect(car.def.id).toBe(5);
    expect(car.origin).toBe('service');
    expect(car.owner).toBe(paula.player.id);
    expect(telemetryOf('garage_call')).toEqual([
      expect.objectContaining({ uid: 'paula', garage: POLICE_GARAGE.id, model: 5 }),
    ]);
  });

  it('Angriffe: falsches Modell, falsche Garage, geratene ID, ohne SKU', async () => {
    const { carl, paula } = await garageScene();
    // Crew will den Dienstwagen, Polizei ein ziviles Auto, niemand die Sperre.
    expect(act(carl, ActionKind.CallVehicle, CREW_GARAGE.id, 5)).toBe(ActionError.Denied);
    run(31);
    expect(act(paula, ActionKind.CallVehicle, POLICE_GARAGE.id, 1)).toBe(ActionError.Denied);
    run(31);
    // Modell 3 und 4 gibt keine Garage heraus (7 und alles darüber lehnt schon das Protokoll ab).
    expect(act(carl, ActionKind.CallVehicle, CREW_GARAGE.id, 3)).toBe(ActionError.Denied);
    run(31);
    vehicles().setVehicleSkus(carl.player, ['vehicle.compact', 'vehicle.sedan', 'vehicle.van']);
    expect(act(carl, ActionKind.CallVehicle, CREW_GARAGE.id, 4)).toBe(ActionError.Denied);
    vehicles().setVehicleSkus(carl.player, []);
    run(31);
    // Eine Garage, die carl nicht übertragen bekommt (die der Polizei).
    expect(act(carl, ActionKind.CallVehicle, POLICE_GARAGE.id, 1)).toBe(ActionError.Denied);
    run(31);
    // Ohne gekaufte SKU gibt die Garage kein Modell 1 heraus.
    expect(act(carl, ActionKind.CallVehicle, CREW_GARAGE.id, 1)).toBe(ActionError.Denied);
    run(70);
    expect(h.world.vehicles.size).toBe(0);
  });

  it('mit SKU: ein Fahrzeug pro Spieler, Abklingzeit 1.800 Ticks, das alte verschwindet', async () => {
    const { carl } = await garageScene();
    vehicles().setVehicleSkus(carl.player, ['vehicle.compact', 'vehicle.sedan']);
    expect(act(carl, ActionKind.CallVehicle, CREW_GARAGE.id, 1)).toBe(ACTION_OK);
    run(h.world.limits.vehicle.garageTicks + 2);
    const first = vehicleAtPad(CREW_GARAGE)!;
    expect(first.def.id).toBe(1);
    expect(first.origin).toBe('owned');
    // Angriff: sofort ein zweites rufen.
    first.state = { ...first.state, x: first.state.x + 20 };
    expect(act(carl, ActionKind.CallVehicle, CREW_GARAGE.id, 2)).toBe(ActionError.Cooldown);
    run(h.world.limits.vehicle.garageCooldownTicks);
    expect(act(carl, ActionKind.CallVehicle, CREW_GARAGE.id, 2)).toBe(ACTION_OK);
    run(h.world.limits.vehicle.garageTicks + 2);
    const second = vehicleAtPad(CREW_GARAGE)!;
    expect(second.def.id).toBe(2);
    expect(h.world.vehicles.has(first.id)).toBe(false);
    expect([...h.world.vehicles.values()].filter((v) => v.owner === carl.player.id)).toEqual([
      second,
    ]);
  });

  it('Stellplatz belegt: Unavailable. Altes Fahrzeug besetzt: Denied', async () => {
    const { carl } = await garageScene();
    vehicles().setVehicleSkus(carl.player, ['vehicle.compact']);
    const blocker = spawn(3, CREW_GARAGE.pad.position.x, CREW_GARAGE.pad.position.z + 1);
    expect(act(carl, ActionKind.CallVehicle, CREW_GARAGE.id, 1)).toBe(ActionError.Unavailable);
    vehicles().despawn(blocker);
    run(31);
    expect(act(carl, ActionKind.CallVehicle, CREW_GARAGE.id, 1)).toBe(ACTION_OK);
    run(h.world.limits.vehicle.garageTicks + 2);
    const first = vehicleAtPad(CREW_GARAGE)!;
    first.state = { ...first.state, x: first.state.x + 30 };
    const mate = join('mate', 'crew', 0);
    // Wer im alten Fahrzeug sitzt, verliert es nicht unter sich.
    first.owner = carl.player.id;
    first.seats[1] = mate.player.id;
    h.system<MovementApi>('movement').mount(mate.player, first, 1);
    run(h.world.limits.vehicle.garageCooldownTicks + 1);
    expect(act(carl, ActionKind.CallVehicle, CREW_GARAGE.id, 1)).toBe(ActionError.Denied);
    expect(h.world.vehicles.has(first.id)).toBe(true);
  });

  /**
   * Kauft im Laden ein Fahrzeug, wie ein Spieler vor der Runde. Das Geld stammt aus dem Gehalt
   * früherer Runden als Polizist: Geld entsteht im Ledger nur aus einer Buchung, nie von Hand.
   */
  async function buyVehicle(uid: string, sku: string): Promise<void> {
    const ledger = h.ledger!;
    const { accountId } = await ledger.login(uid);
    for (let round = 0; round < 3; round++) {
      const earlier = ledger.openRoundSync(`frueher-${uid}-${round}`, 'test');
      const enter = { kind: 'enter', roundId: earlier, uid, side: 'police' } as const;
      expect(ledger.execSync(`frueher:${uid}:${round}:enter`, enter).ok).toBe(true);
      const salaries = [{ accountId, activeMinutes: 40 }];
      const closed = { kind: 'closeRound', roundId: earlier, salaries } as const;
      expect(ledger.execSync(`frueher:${uid}:${round}:close`, closed).ok).toBe(true);
    }
    expect(await ledger.buy(accountId, `kauf:${uid}`, sku, 1)).toMatchObject({ ok: true });
  }

  it('gekaufte Fahrzeuge kommen aus enter: mit vehicle.sedan gibt die Garage Modell 2 heraus, ohne nicht, auch nach dem Wiedereinstieg', async () => {
    await setup({ garages: [CREW_GARAGE] });
    await buyVehicle('carl', 'vehicle.sedan');
    const carl = join('carl');
    const cleo = join('cleo');
    place(carl, 29, 30);
    place(cleo, 29, 31);
    showGarage(carl, CREW_GARAGE.id);
    showGarage(cleo, CREW_GARAGE.id);
    run(3);
    // Ohne Kauf kein Modell 2, und der Kauf von Modell 2 schaltet Modell 1 nicht frei.
    expect(act(cleo, ActionKind.CallVehicle, CREW_GARAGE.id, 2)).toBe(ActionError.Denied);
    expect(act(carl, ActionKind.CallVehicle, CREW_GARAGE.id, 1)).toBe(ActionError.Denied);
    run(31);
    expect(act(carl, ActionKind.CallVehicle, CREW_GARAGE.id, 2)).toBe(ACTION_OK);
    run(h.world.limits.vehicle.garageTicks + 2);
    const car = vehicleAtPad(CREW_GARAGE)!;
    expect(car.def.id).toBe(2);
    expect(car.owner).toBe(carl.player.id);
    vehicles().despawn(car);
    // Wiedereinstieg in die nächste Runde: Der Stand kommt wieder aus enter, nicht aus einer
    // Kopie im Shard (hier gelöscht, um das zu beweisen).
    vehicles().setVehicleSkus(carl.player, []);
    expect(life().enterExtracted(carl.player, 5)).toBe(true);
    run(6);
    h.action(carl.conn);
    run(3);
    expect(life().statusOf(carl.player)).toBe(PlayerStatus.Alive);
    place(carl, 29, 30);
    run(h.world.limits.vehicle.garageCooldownTicks + 1);
    expect(act(carl, ActionKind.CallVehicle, CREW_GARAGE.id, 2)).toBe(ACTION_OK);
    run(h.world.limits.vehicle.garageTicks + 2);
    expect(vehicleAtPad(CREW_GARAGE)?.def.id).toBe(2);
  });

  it('aus dem Fahrzeug oder zu weit weg ruft niemand', async () => {
    const { carl } = await garageScene();
    vehicles().setVehicleSkus(carl.player, ['vehicle.compact']);
    const car = own(spawn(2, 0, 30), carl);
    seat(carl, car, 0);
    expect(act(carl, ActionKind.CallVehicle, CREW_GARAGE.id, 1)).toBe(ActionError.InvalidState);
    vehicles().eject(carl.player, 'despawn');
    place(carl, 20, 30);
    run(31);
    expect(act(carl, ActionKind.CallVehicle, CREW_GARAGE.id, 1)).not.toBe(ACTION_OK);
    run(70);
    expect(vehicleAtPad(CREW_GARAGE)).toBeUndefined();
  });
});

/** Land bis x = 0, dahinter ein Hafenbecken (Grund bei −6 m, Wasser bis −1 m). */
function harborLevel(): LevelDef {
  const land: BoxDef = {
    id: 'land',
    kind: 'ground',
    center: [-200, -1, 0],
    halfExtents: [200, 1, 400],
  };
  const basin: BoxDef = {
    id: 'basin',
    kind: 'ground',
    center: [200, -7, 0],
    halfExtents: [200, 1, 400],
  };
  return {
    ...GRAYBOX_LEVEL,
    boxes: [land, basin],
    bounds: { center: [0, 40, 0], halfExtents: [400, 80, 400] },
    safeZones: [],
    waterY: -1,
    killY: -50,
  };
}

function expectFarFromSpawns(level: LevelDef, actor: Actor): void {
  for (const spawnPoint of level.spawns) {
    const dx = actor.player.state.x - spawnPoint.position[0];
    const dz = actor.player.state.z - spawnPoint.position[2];
    expect(Math.hypot(dx, dz)).toBeGreaterThan(20);
  }
}

describe('Wasser (4.2 Schritt 6, Abschnitt 7): nie an einen Spawn', () => {
  it('eine Figur, die ins Hafenbecken springt, steht danach am Kai, nicht am Spawn', async () => {
    // Der Angriff: ins Wasser springen, um schnell zum Spawn zu kommen oder Verfolger loszuwerden.
    const level = harborLevel();
    await setup({ level });
    const swimmer = join('swimmer');
    place(swimmer, -6, 50);
    run(10);
    const teleports = (): unknown[] => h.telemetry.events.filter((e) => e.type === 'teleport');
    let ticks = 0;
    while (teleports().length === 0 && ticks++ < 300) {
      run(1, [swimmer, { moveZ: MOVE_AXIS_MAX, yaw: 16384, buttons: Button.Sprint }]);
    }
    expect(teleports()).toEqual([
      expect.objectContaining({ uid: 'swimmer', playerId: swimmer.player.id, reason: 'water' }),
    ]);
    // An der letzten Stelle an Land, still, und Teil der Welt.
    expect(swimmer.player.state.x).toBeLessThan(0.5);
    expect(swimmer.player.state.x).toBeGreaterThan(-6);
    expect(swimmer.player.state.y).toBeGreaterThanOrEqual(-0.1);
    expect(Math.abs(swimmer.player.state.z - 50)).toBeLessThan(0.5);
    expect(Math.hypot(swimmer.player.state.vx, swimmer.player.state.vz)).toBe(0);
    expectFarFromSpawns(level, swimmer);
    run(10);
    expect(teleports()).toHaveLength(1);
  });

  it('ein Auto im Hafenbecken wird zum Wrack, die Insassen stehen am Kai', async () => {
    const level = harborLevel();
    await setup({ level });
    const carl = join('carl');
    const mate = join('mate', 'crew', 0);
    // Fahrtrichtung +X (Yaw 90°).
    const car = own(spawn(1, -20, 50, 'owned', 16384), carl);
    seat(carl, car, 0);
    seat(mate, car, 1);
    let ticks = 0;
    while (carl.player.mount !== null && ticks++ < 600) run(1, [carl, { moveZ: MOVE_AXIS_MAX }]);
    expect(carl.player.mount).toBeNull();
    expect(mate.player.mount).toBeNull();
    expect(car.health).toBe(0);
    for (const actor of [carl, mate]) {
      // Am Kai, trocken, nahe der Stelle, an der das Auto zuletzt auf Rädern stand.
      expect(actor.player.state.x).toBeLessThan(0.5);
      expect(actor.player.state.y).toBeGreaterThanOrEqual(-0.1);
      expect(Math.abs(actor.player.state.z - 50)).toBeLessThan(6);
      expectFarFromSpawns(level, actor);
    }
    expect(damageEvents(carl).at(-1)).toMatchObject({ cause: 4 });
    expect(car.state.y).toBeLessThan(-1 - WATER_DEPTH);
  });
});

describe('Schritt und Grenzen (4.2)', () => {
  it('10.000 zufällige Eingaben: nie schneller als das Modell, nie NaN', async () => {
    await setup();
    const carl = join('carl');
    const car = own(spawn(4, 0, 100), carl);
    seat(carl, car, 0);
    const random = lcg(42);
    let max = 0;
    for (let i = 0; i < 10_000; i++) {
      const axis = (): number => Math.round((random() * 2 - 1) * MOVE_AXIS_MAX);
      const fields: Fields = {
        moveX: axis(),
        moveZ: random() < 0.7 ? MOVE_AXIS_MAX : axis(),
        buttons: random() < 0.05 ? Button.Handbrake : 0,
      };
      h.input(carl.conn, { ...fields, tick: h.shard.currentTick + 1 });
      h.ticks(1);
      const speed = speedOf(car.state);
      expect(Number.isFinite(speed)).toBe(true);
      max = Math.max(max, speed);
    }
    expect(max).toBeGreaterThan(5);
    expect(max).toBeLessThanOrEqual(car.def.maxSpeed + 0.01);
  });

  it('ein ungültiger Schritt fällt auf den letzten gültigen Zustand ohne Tempo zurück', async () => {
    await setup();
    const carl = join('carl');
    const car = own(spawn(1, 20, 20), carl);
    seat(carl, car, 0);
    run(10, [carl, { moveZ: MOVE_AXIS_MAX }]);
    const before = car.lastValid;
    const step = vi
      .spyOn(h.world.sim, 'stepVehicle')
      .mockImplementation((state: VehicleState) => ({ ...state, x: Number.NaN }));
    run(1, [carl, { moveZ: MOVE_AXIS_MAX }]);
    step.mockRestore();
    expect(h.world.stats.get('vehicle_state_invalid')).toBe(1);
    expect(car.state.x).toBe(before.x);
    expect(car.state.z).toBe(before.z);
    expect(speedOf(car.state)).toBe(0);
    // Außerhalb der Grenzen des Levels zählt genauso.
    const jump = vi
      .spyOn(h.world.sim, 'stepVehicle')
      .mockImplementation((state: VehicleState) => ({ ...state, x: 5000 }));
    run(1, [carl, {}]);
    jump.mockRestore();
    expect(h.world.stats.get('vehicle_state_invalid')).toBe(2);
    expect(car.state.x).toBeLessThan(400);
  });

  it('schläft nach 60 Ticks Stillstand ohne Fahrer und wacht mit einem Fahrer auf', async () => {
    await setup();
    const carl = join('carl');
    const car = own(spawn(1, 20, 20), carl);
    run(h.world.limits.vehicle.sleepTicks + 20);
    expect(car.awake).toBe(false);
    seat(carl, car, 0);
    expect(car.awake).toBe(true);
  });

  it('zurückspulen: genau die letzten 15 Ticks, sonst nichts', async () => {
    await setup();
    const carl = join('carl');
    const car = own(spawn(1, 20, 20), carl);
    seat(carl, car, 0);
    const states = new Map<number, VehicleState>();
    for (let i = 0; i < 20; i++) {
      run(1, [carl, { moveZ: MOVE_AXIS_MAX }]);
      states.set(h.world.tick, car.state);
    }
    const now = h.world.tick;
    expect(vehicles().rewind(car, now)).toBe(states.get(now));
    expect(vehicles().rewind(car, now - 14)).toBe(states.get(now - 14));
    expect(vehicles().rewind(car, now - 15)).toBeUndefined();
    expect(vehicles().rewind(car, now + 1)).toBeUndefined();
    expect(vehicles().rewind(car, -1)).toBeUndefined();
    expect(vehicles().rewind(car, now - 0.5)).toBeUndefined();
  });

  it('höchstens 120 Spielerfahrzeuge: das am längsten leere weicht, besetzte nie', async () => {
    await setup({ harness: { limits: { vehicle: { maxPlayerVehicles: 3, maxSimulatedNpc: 2 } } } });
    const carl = join('carl');
    const a = spawn(1, 10, 10);
    run(5);
    const b = spawn(1, 20, 10);
    run(5);
    const c = spawn(1, 30, 10);
    seat(carl, a, 0);
    const d = spawn(1, 40, 10);
    expect(h.world.vehicles.has(b.id)).toBe(false);
    expect(h.world.vehicles.has(a.id)).toBe(true);
    c.locked = true;
    d.seats[1] = 0;
    // Alle besetzt oder gesperrt: kein neues Fahrzeug.
    const mate = join('mate', 'crew', 0);
    seat(mate, d, 1);
    expect(vehicles().spawn(1, { x: 50, y: 0, z: 10 }, 0, 'owned')).toBeUndefined();
    // NPC-Fahrzeuge haben ihre eigene Grenze und keinen Sicht-Platz der Spielerfahrzeuge.
    const n1 = vehicles().spawn(2, { x: 0, y: 0, z: 60 }, 0, 'npc', { npc: 5, paint: 19 })!;
    const n2 = vehicles().spawn(2, { x: 10, y: 0, z: 60 }, 0, 'npc')!;
    expect(vehicles().spawn(2, { x: 20, y: 0, z: 60 }, 0, 'npc')).toBeUndefined();
    expect(n1.visSlot).toBe(-1);
    expect(n1.npc).toBe(5);
    expect(n1.paint).toBe(19 & 15);
    expect(n2.npc).toBe(-1);
    expect(a.visSlot).toBeGreaterThanOrEqual(VEHICLE_SLOT_BASE);
    // Ungültige Lage: kein Fahrzeug.
    expect(vehicles().spawn(1, { x: Number.NaN, y: 0, z: 0 }, 0, 'npc')).toBeUndefined();
  });
});

describe('Abräumen (4.2)', () => {
  it('leeres Fahrzeug auf einer Sperrfläche nach 600 Ticks, sonst bleibt es', async () => {
    await setup({
      garages: [
        {
          id: 0xfc10,
          type: GarageType.Crew,
          position: { x: 30, y: 1, z: 30 },
          yaw: 0,
          pad: { position: { x: 34, y: 0, z: 30 }, yaw: 0 },
        },
      ],
    });
    const carl = join('carl');
    place(carl, 60, 60);
    const blocking = own(spawn(1, 34, 31), carl);
    const parked = own(spawn(1, 80, 80), carl);
    run(h.world.limits.vehicle.blockedClearTicks - 40);
    expect(h.world.vehicles.has(blocking.id)).toBe(true);
    run(80);
    expect(h.world.vehicles.has(blocking.id)).toBe(false);
    expect(h.world.vehicles.has(parked.id)).toBe(true);
  });

  it('leeres Fahrzeug ohne Teammitglied in 150 m verschwindet, mit Besitzer in der Nähe nie', async () => {
    await setup({ harness: { limits: { vehicle: { emptyClearTicks: 300 } } } });
    const carl = join('carl');
    const near = own(spawn(1, 20, 20), carl);
    const far = own(spawn(1, 300, 300), carl);
    place(carl, 25, 25);
    run(400);
    expect(h.world.vehicles.has(near.id)).toBe(true);
    expect(h.world.vehicles.has(far.id)).toBe(false);
  });

  it('Wrack nach 1.800 Ticks, Diebesgut und gesperrte Fahrzeuge nie', async () => {
    await setup();
    const carl = join('carl');
    place(carl, 100, 100);
    const wreck = spawn(1, 20, 20);
    const loot = spawn(1, 40, 20, 'taken');
    loot.loot = {
      itemId: 1,
      team: { faction: carl.player.faction, party: 0 },
      thief: carl.player.id,
      reported: false,
      pending: false,
      expireTick: 1_000_000,
    };
    loot.health = 0;
    vehicles().applyDamage(wreck, 1000, 'shot');
    expect(wreck.health).toBe(0);
    run(h.world.limits.vehicle.wreckClearTicks + 40);
    expect(h.world.vehicles.has(wreck.id)).toBe(false);
    expect(h.world.vehicles.has(loot.id)).toBe(true);
  });
});

describe('Schaden und Sicht (4.2)', () => {
  it('applyDamage: ganze Punkte, nie heilend, VehicleDamage an jeden Insassen', async () => {
    await setup();
    const carl = join('carl', 'crew', 2);
    const mate = join('mate', 'crew', 2);
    const outsider = join('outsider');
    const car = own(spawn(1, 20, 20), carl);
    seat(carl, car, 0);
    seat(mate, car, 1);
    vehicles().applyDamage(car, 10.2, 'crash', 16384);
    expect(car.health).toBe(car.def.health - 11);
    for (const bad of [Number.NaN, -50, Number.POSITIVE_INFINITY, 0]) {
      vehicles().applyDamage(car, bad, 'shot');
    }
    expect(car.health).toBe(car.def.health - 11);
    run(1);
    for (const actor of [carl, mate]) {
      expect(damageEvents(actor)).toEqual([
        { type: EventType.VehicleDamage, amount: 11, fromYaw: 16384, cause: 2 },
      ]);
    }
    expect(damageEvents(outsider)).toEqual([]);
    // Insassen nehmen bei Unfällen keinen Schaden.
    expect(carl.player.comp.life.health).toBe(mate.player.comp.life.health);
  });

  it('Wrack: kein Antrieb, Platten bremsen, Stufen nach Gesundheit', async () => {
    await setup();
    const carl = join('carl');
    const car = own(spawn(1, 20, 20), carl);
    seat(carl, car, 0);
    vehicles().applyDamage(car, car.def.health, 'shot');
    run(60, [carl, { moveZ: MOVE_AXIS_MAX }]);
    expect(speedOf(car.state)).toBeLessThan(0.1);
    const out = entity();
    vehicles().writeVehicle(carl.player, car, out);
    expect(out.damage).toBe(vehicleDamageStage(car.def, 0));
    vehicles().burstTire(car, 2);
    vehicles().burstTire(car, 9);
    vehicles().burstTire(car, -1);
    expect(car.tires).toBe(1 << 2);
  });

  it('writeSelf: Seat nur bei Wechsel neu, Drive nur für den Fahrer, ohne Handle nichts', async () => {
    await setup();
    const carl = join('carl', 'crew', 2);
    const mate = join('mate', 'crew', 2);
    const car = own(spawn(1, 20, 20), carl);
    seat(carl, car, 0);
    seat(mate, car, 1);
    const first = self();
    vehicles().writeSelf(carl.player, first);
    expect(first.seat).toEqual({
      vehicle: VEHICLE_HANDLE_BASE + car.id,
      seat: 0,
      model: 1,
      flags: SeatFlag.Mine,
    });
    expect(first.drive).toMatchObject({ health: 100, tires: 0 });
    const second = self();
    vehicles().writeSelf(carl.player, second);
    // Unverändert: dasselbe Objekt (diffSelf sendet nichts).
    expect(second.seat).toBe(first.seat);
    expect(second.drive).toBe(first.drive);
    car.siren = true;
    const third = self();
    vehicles().writeSelf(carl.player, third);
    expect(third.seat).not.toBe(first.seat);
    expect(third.seat!.flags & SeatFlag.Siren).not.toBe(0);
    const passenger = self();
    vehicles().writeSelf(mate.player, passenger);
    expect(passenger.seat).toMatchObject({ seat: 1 });
    expect(passenger.drive).toBeUndefined();
    // Ohne Handle kennt der Client das Fahrzeug nicht: nichts verraten.
    const interest = h.system<InterestSystem>('interest');
    interest.handleOfRef = () => 0;
    const hidden = self();
    vehicles().writeSelf(carl.player, hidden);
    expect(hidden.seat).toBeUndefined();
    expect(hidden.drive).toBeUndefined();
  });

  it('writeVehicle: Licht nur nachts mit Fahrer, Sitze als Shard-IDs für net, Lack', async () => {
    await setup();
    const carl = join('carl');
    const viewer = join('viewer');
    const car = own(spawn(1, 20, 20), carl);
    car.paint = 0x1f;
    const out = entity();
    vehicles().writeVehicle(viewer.player, car, out);
    expect(out).toMatchObject({
      paint: 0xf,
      flat: 0,
      light: false,
      mine: false,
      seats: [0, 0, 0, 0],
    });
    seat(carl, car, 0);
    vehicles().writeVehicle(carl.player, car, out);
    expect(out.seats).toEqual([carl.player.id, 0, 0, 0]);
    expect(out.mine).toBe(true);
    const env = h.system<{ current(): unknown } & { name: string }>('env');
    const night = vi.spyOn(vehicles() as unknown as { dark(): boolean }, 'dark');
    night.mockReturnValue(true);
    vehicles().writeVehicle(viewer.player, car, out);
    expect(out.light).toBe(true);
    vehicles().eject(carl.player, 'despawn');
    vehicles().writeVehicle(viewer.player, car, out);
    expect(out.light).toBe(false);
    night.mockRestore();
    expect(env).toBeDefined();
  });
});

describe('Einsatzregeln am Fahrzeug (4.10 engagement)', () => {
  it('none bei leerem Fahrzeug, Sperre und NPC, sonst das stärkste Ergebnis über die Insassen', async () => {
    await setup();
    const paula = join('paula', 'police');
    const calm = join('calm', 'crew', 3);
    const wanted = join('wanted', 'crew', 3);
    const heat = h.system<HeatApi>('heat');
    const engagement = h.system<EngagementApi>('engagement');
    place(paula, 100, 100);
    place(calm, 20, 20);
    place(wanted, 22, 20);
    const car = own(spawn(1, 20, 25), calm);
    expect(engagement.mayDamageVehicle(paula.player, car, 'ram')).toBe('none');
    seat(calm, car, 0);
    run(2);
    expect(engagement.mayDamageVehicle(paula.player, car, 'ram')).toBe('none');
    heat.setHeat(wanted.player, 1);
    seat(wanted, car, 1);
    run(2);
    expect(engagement.mayDamageVehicle(paula.player, car, WeaponId.Taser)).toBe('nonlethal');
    heat.setHeat(wanted.player, 3);
    run(2);
    expect(engagement.mayDamageVehicle(paula.player, car, 'spike')).toBe('full');
    const block = spawn(7, 60, 60, 'block');
    expect(engagement.mayDamageVehicle(calm.player, block, 'ram')).toBe('none');
    const npc = vehicles().spawn(1, { x: 80, y: 0, z: 80 }, 0, 'npc')!;
    expect(engagement.mayDamageVehicle(calm.player, npc, 'ram')).toBe('none');
  });
});

/** Winkel, mit denen das Fadenkreuz der Server-Kamera des Schützen auf point zeigt. */
function aimAt(shooter: Actor, point: Vec3): Angles {
  const feet = shooter.player.state;
  let angles = anglesTo({ x: feet.x, y: feet.y + CAMERA.pivotHeight, z: feet.z }, point);
  for (let i = 0; i < 8; i++) {
    angles = anglesTo(cameraPosition(h.sim, feet, angles.yaw, angles.pitch, false), point);
  }
  return angles;
}

describe('Schüsse auf Fahrzeuge (4.10 combat)', () => {
  async function shootingScene(): Promise<{ robber: Actor; paula: Actor; car: Vehicle }> {
    await setup();
    const robber = join('robber');
    const paula = join('paula', 'police');
    const car = spawn(5, 20, 20, 'service');
    car.owner = paula.player.id;
    seat(paula, car, 0);
    // Der Räuber steht 8 m links vom Dienstwagen (Fahrerseite).
    place(robber, 12, 20.2);
    run(5);
    return { robber, paula, car };
  }

  function fire(shooter: Actor, point: Vec3, slot?: number): void {
    const aim = aimAt(shooter, point);
    const extra: Fields = slot === undefined ? {} : { slot };
    run(1, [shooter, { ...aim, ...extra }]);
    run(1, [shooter, { ...aim, ...extra, buttons: Button.Fire }]);
    run(2, [shooter, { ...aim, ...extra }]);
  }

  it('Karosserie: Schaden der Waffe × 0,5 auf das Fahrzeug, der Insasse bleibt heil', async () => {
    const { robber, paula, car } = await shootingScene();
    const health = paula.player.comp.life.health;
    fire(robber, { x: 20 - car.def.half.x, y: 0.7, z: 20.6 });
    expect(car.health).toBeLessThan(car.def.health);
    expect(car.tires).toBe(0);
    expect(paula.player.comp.life.health).toBe(health);
    expect(damageEvents(paula).at(-1)).toMatchObject({ cause: 1 });
    // Wer auf den Dienstwagen schießt, ist gesucht.
    expect(h.system<HeatApi>('heat').heatOf(robber.player)).toBeGreaterThan(0);
  });

  it('Rad: der Reifen ist platt', async () => {
    const { robber, car } = await shootingScene();
    const wheel = wheelPosition(car.state, car.def, 0);
    fire(robber, { x: wheel.x - 0.1, y: wheel.y, z: wheel.z });
    expect(car.tires & 1).toBe(1);
  });

  it('Kabine: die Kugel geht durch, der Insasse wird an Kopf oder Rumpf getroffen', async () => {
    const { robber, paula, car } = await shootingScene();
    const health = paula.player.comp.life.health;
    const at = seatPosition(car.state, car.def, 0);
    fire(robber, { x: at.x, y: at.y + SEATED.head - 0.1, z: at.z });
    expect(paula.player.comp.life.health).toBeLessThan(health);
    expect(car.health).toBe(car.def.health);
  });

  it('Angriff: ein leeres Fahrzeug nimmt keinen Schaden, hält die Kugel aber auf', async () => {
    const { robber, paula, car } = await shootingScene();
    vehicles().eject(paula.player, 'despawn');
    place(paula, 60, 60);
    run(2);
    fire(robber, { x: 20 - car.def.half.x, y: 0.7, z: 20.6 });
    expect(car.health).toBe(car.def.health);
  });

  it('Taser betäubt einen gesuchten Insassen, ohne Schaden am Fahrzeug', async () => {
    await setup();
    const paula = join('paula', 'police');
    const robber = join('robber');
    const car = own(spawn(1, 20, 20), robber);
    seat(robber, car, 0);
    h.system<HeatApi>('heat').setHeat(robber.player, 1);
    place(paula, 15, 20.1);
    const taser = LOADOUTS.police.indexOf(WeaponId.Taser);
    run(DRAW_TICKS + 2, [paula, { slot: taser }]);
    const at = seatPosition(car.state, car.def, 0);
    // Durch das Seitenfenster: Die Brust liegt unter der Karosserie-Kante, Kopf und Schultern nicht.
    const aim = aimAt(paula, { x: at.x, y: at.y + SEATED.head - 0.1, z: at.z });
    run(1, [paula, { ...aim, slot: taser, buttons: Button.Fire }]);
    run(1, [paula, { ...aim, slot: taser }]);
    expect(robber.player.comp.life.status).toBe(PlayerStatus.Stunned);
    expect(car.health).toBe(car.def.health);
    // Betäubt am Steuer: kein Antrieb.
    expect(vehicles().driverOf(car)).toBeUndefined();
    expect(robber.player.mount).not.toBeNull();
  });

  it('im Fahrzeug kein Schuss', async () => {
    await setup();
    const robber = join('robber');
    const car = own(spawn(1, 20, 20), robber);
    seat(robber, car, 0);
    const before = robber.conn.events().length;
    run(5, [robber, { buttons: Button.Fire }]);
    const shots = robber.conn
      .events()
      .slice(before)
      .flatMap((m) => m.events)
      .filter((e) => e.type === EventType.Shot);
    expect(shots).toEqual([]);
  });
});

describe('K. o., Verhaftung und Verbindungsabbruch im Fahrzeug (4.10)', () => {
  it('K. o. am Steuer: Hinauswurf, die Tasche liegt am Ausstiegspunkt', async () => {
    await setup();
    const robber = join('robber');
    const paula = join('paula', 'police');
    place(paula, 60, 60);
    const car = own(spawn(1, 20, 20), robber);
    const loot = h.system<LootSystem>('loot');
    loot.receive(
      robber.player,
      { itemId: 'item-1', item: 1, value: 100, weight: 5, volume: 5, reported: false },
      robber.player.state,
    );
    seat(robber, car, 0);
    run(2);
    life().applyDamage(robber.player, 1000, paula.player);
    expect(robber.player.mount).toBeNull();
    expect(car.seats[0]).toBe(0);
    const bags = [...loot.bagObjects()];
    expect(bags).toHaveLength(1);
    const bag = bags[0]!;
    expect(
      Math.hypot(bag.position.x - robber.player.state.x, bag.position.z - robber.player.state.z),
    ).toBeLessThan(0.5);
    expect(figureInVehicle(car.state, car.def, bag.position, 0, { x: 0, y: 0, z: 0 })).toBeNull();
  });

  it('kein Ergeben im Fahrzeug', async () => {
    await setup();
    const robber = join('robber');
    const paula = join('paula', 'police');
    const car = own(spawn(1, 20, 20), robber);
    seat(robber, car, 0);
    h.system<HeatApi>('heat').setHeat(robber.player, 2);
    place(paula, 14, 20);
    run(120, [robber, { buttons: Button.Surrender }]);
    expect(robber.player.comp.life.status).toBe(PlayerStatus.Alive);
  });

  it('Handschellen an einem betäubten Insassen nur bis 2 m/s, danach steigt er aus', async () => {
    await setup();
    const robber = join('robber');
    const paula = join('paula', 'police');
    const car = own(spawn(1, 20, 20), robber);
    seat(robber, car, 0);
    h.system<HeatApi>('heat').setHeat(robber.player, 1);
    run(2);
    standAtDoor(paula, car, 0, 0.4);
    life().stun(robber.player, 600);
    const cuff = (): Fields => ({
      buttons: Button.Interact,
      target: h.handleOf(paula.conn, robber.player),
    });
    // Das Auto rollt (stepVehicle hält das Tempo über der Grenze, die Lage fest).
    const step = vi
      .spyOn(h.world.sim, 'stepVehicle')
      .mockImplementation((state: VehicleState) => ({ ...state, vz: CUFF_MAX_VEHICLE_SPEED + 1 }));
    run(2, [paula, {}]);
    run(80, [paula, cuff]);
    expect(robber.player.comp.life.status).toBe(PlayerStatus.Stunned);
    step.mockRestore();
    car.state = { ...car.state, vz: 0 };
    run(2, [paula, {}]);
    run(80, [paula, cuff]);
    expect(robber.player.comp.life.status).toBe(PlayerStatus.Cuffed);
    expect(robber.player.mount).toBeNull();
    expect(car.seats[0]).toBe(0);
  });

  it('Verbindungsabbruch am Steuer: sitzen bleiben, ausrollen, nach 1.800 Ticks ist der Sitz frei', async () => {
    await setup();
    const carl = join('carl');
    const car = own(spawn(1, 20, 20), carl);
    seat(carl, car, 0);
    let ticks = 0;
    while (speedOf(car.state) < 10 && ticks++ < 200) run(1, [carl, { moveZ: MOVE_AXIS_MAX }]);
    h.disconnect(carl.conn);
    run(1);
    expect(carl.player.mount).not.toBeNull();
    const speed = speedOf(car.state);
    run(200);
    expect(speedOf(car.state)).toBeLessThan(speed);
    expect(carl.player.mount).not.toBeNull();
    run(h.world.limits.reconnectHoldTicks + 10);
    expect(h.world.players.has(carl.player.id)).toBe(false);
    expect(car.seats[0]).toBe(0);
    // Wer die Welt verlassen hat, steht in keiner Umkreis-Abfrage mehr.
    const movement = h.system<MovementApi>('movement');
    const { x, z } = carl.player.state;
    expect(movement.near(x, z, 50)).not.toContain(carl.player);
  });
});

describe('Übernahme und Einsetzen (street, 4.6)', () => {
  it('adopt macht ein simuliertes NPC-Fahrzeug zum Spielerfahrzeug mit Sicht-Platz', async () => {
    await setup();
    const npcs = h.world.npcs;
    const index = npcs.alloc(NpcKind.Car);
    npcs.model[index] = 2;
    const real = vehicles().spawn(2, { x: 20, y: 0, z: 20 }, 0, 'npc', { npc: index, paint: 3 })!;
    npcs.vehicle[index] = real.id;
    expect(real.visSlot).toBe(-1);
    const adopted = vehicles().adopt(index)!;
    expect(adopted).toBe(real);
    expect(adopted.origin).toBe('taken');
    expect(adopted.npc).toBe(-1);
    expect(adopted.visSlot).toBeGreaterThanOrEqual(VEHICLE_SLOT_BASE);
    expect(adopted.paint).toBe(3);
    // Angriff: unsinnige Indizes.
    for (const bad of [-1, 1.5, npcs.capacity, Number.NaN]) {
      expect(vehicles().adopt(bad)).toBeUndefined();
    }
  });

  it('board setzt auf einen freien Sitz wie das Einsteigen, sonst false', async () => {
    await setup();
    const carl = join('carl');
    const mate = join('mate', 'crew', 0);
    const car = spawn(1, 20, 20, 'taken');
    expect(vehicles().board(carl.player, car, 9)).toBe(false);
    expect(vehicles().board(carl.player, car, 0)).toBe(true);
    expect(carl.player.mount).toEqual({ vehicle: car.id, seat: 0 });
    // Schon besetzt, schon im Fahrzeug, betäubt.
    expect(vehicles().board(mate.player, car, 0)).toBe(false);
    expect(vehicles().board(carl.player, car, 1)).toBe(false);
    life().stun(mate.player, 100);
    expect(vehicles().board(mate.player, car, 1)).toBe(false);
    expect(telemetryOf('vehicle_enter')).toHaveLength(1);
  });
});

function self(): SelfState {
  return {} as SelfState;
}

function entity(): VehicleEntity {
  return {
    model: 0,
    x: 0,
    y: 0,
    z: 0,
    qx: 0,
    qy: 0,
    qz: 0,
    qw: 1,
    speed: 0,
    steer: 0,
    paint: 0,
    flat: 0,
    damage: 0,
    light: false,
    siren: false,
    mine: false,
    seizable: false,
    seats: [0, 0, 0, 0],
  };
}
