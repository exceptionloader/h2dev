/**
 * Straßendelikte (docs/design/M5.md 4.6, 8.1): Kurzschließen, Diebesgut auf Rädern mit
 * Extraction, Sicherstellung, Verhaftung und Verfall, dazu der Taschendiebstahl. Jeder Angriff aus
 * Abschnitt 7 ("Autodiebstahl", "Wertübertragung", "Taschendiebstahl") ist hier nachgestellt.
 *
 * interest überträgt NPCs und Fahrzeuge erst mit M5-F. Die Tests stellen ein Ziel deshalb selbst
 * bereit, wie interest es täte: nur für einen Betrachter, unter einem Handle, in jedem Tick als
 * dasselbe Objekt. Alles Weitere (Reichweite, Sicht, Dauer, Zustand) prüft der Server wie sonst.
 */
import { GRAYBOX_LEVEL, type BoxDef, type LevelDef } from '@heatrush/content';
import type { ShardOp } from '@heatrush/ledger';
import {
  ACTION_OK,
  ActionError,
  ActionKind,
  Button,
  CrimeKind,
  EventType,
  ExtractPhase,
  LootLostReason,
  type ActionResultMessage,
  type InputMessage,
} from '@heatrush/protocol';
import {
  VEHICLES,
  doorPosition,
  vehicleSpawn,
  type Vec3,
  type VehicleModelId,
} from '@heatrush/sim';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { PORTSOLANO_SERVER, type PortSolanoServerDef } from '../src/content/portsolano.server';
import type {
  BountyApi,
  DispatchApi,
  HeatApi,
  InterestSystem,
  NpcTarget,
  VehicleEntity,
  VehicleTarget,
  VehiclesApi,
} from '../src/systems/api';
import type { ExtractionSystem } from '../src/systems/extraction';
import type { LootSystem } from '../src/systems/loot';
import { VEHICLE_CATEGORY, VEHICLE_VALUE, type StreetSystem } from '../src/systems/streetcrime';
import { yawUnitsOf, type TrafficSystem } from '../src/systems/traffic';
import type { TelemetryEvent } from '../src/telemetry';
import { recordObjectIds } from '../src/visibility/pvs';
import { OpenPvs } from '../src/visibility/types';
import { NpcFlag, NpcKind, NpcState } from '../src/world/npcs';
import type { Player } from '../src/world/player';
import type { Vehicle } from '../src/world/vehicle';
import { createHarness, type FakeConnection, type Harness, type HarnessOptions } from './helpers';

type Fields = Partial<Omit<InputMessage, 'type' | 'tick'>>;

interface Actor {
  conn: FakeConnection;
  player: Player;
}

/** Ebene Fläche über ganz Port Solano (−1.024 bis 1.024 m): Hier zählen Regeln, nicht Häuser. */
const FLOOR: BoxDef = {
  id: 'floor',
  kind: 'ground',
  center: [0, -1, 0],
  halfExtents: [1100, 1, 1100],
};
const LEVEL: LevelDef = {
  ...GRAYBOX_LEVEL,
  boxes: [FLOOR],
  bounds: { center: [0, 40, 0], halfExtents: [1100, 80, 1100] },
  safeZones: [],
};
/** Ohne Kameras: Sie heben die Heat selbst. Hier geht es um Alarm und Zeugen. */
const CONTENT: PortSolanoServerDef = { ...PORTSOLANO_SERVER, cameras: [] };
const SPOT = CONTENT.parking[0]!;

let h: Harness;
let actors: Actor[] = [];
/** Ziele, die der Test einem Betrachter "überträgt": Player.id -> Handle -> Ziel. */
let shown = new Map<number, Map<number, NpcTarget | VehicleTarget>>();
let nextHandle = 300;

afterEach(() => h?.dispose());

async function setup(options: HarnessOptions = {}): Promise<void> {
  h = await createHarness({
    level: LEVEL,
    content: CONTENT,
    pvs: new OpenPvs(LEVEL, recordObjectIds(LEVEL, CONTENT)),
    visible: () => true,
    ...options,
  });
  actors = [];
  shown = new Map();
  nextHandle = 300;
  vi.spyOn(h.world.ledger, 'submit');
  const interest = h.system<InterestSystem>('interest');
  const resolve = interest.resolve.bind(interest);
  interest.resolve = (viewer, id) => shown.get(viewer.id)?.get(id) ?? resolve(viewer, id);
}

function street(): StreetSystem {
  return h.system<StreetSystem>('street');
}

function traffic(): TrafficSystem {
  return h.system<TrafficSystem>('traffic');
}

function vehicles(): VehiclesApi {
  return h.system<VehiclesApi>('vehicles');
}

function join(uid: string, side: 'crew' | 'police' = 'crew', party?: number): Actor {
  const conn = h.join(uid, uid, { side, ...(party === undefined ? {} : { party }) });
  const actor = { conn, player: h.player(uid) };
  actors.push(actor);
  return actor;
}

function place(actor: Actor, x: number, z: number): void {
  actor.player.state = { x, y: 0.05, z, vx: 0, vy: 0, vz: 0, flags: 0 };
}

/** Jede verbundene Figur schickt pro Tick genau eine Eingabe: die aus plan oder eine ohne Tasten. */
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

const hold = (handle: number): Fields => ({ buttons: Button.Interact, target: handle });

function submitted(kind: ShardOp['kind']): ShardOp[] {
  return vi
    .mocked(h.world.ledger.submit)
    .mock.calls.map((call) => call[1])
    .filter((op) => op.kind === kind);
}

function eventsOf<T extends { type: number }>(conn: FakeConnection, type: T['type']): T[] {
  return conn
    .events()
    .flatMap((message) => message.events)
    .filter((event): event is never => event.type === type) as T[];
}

/** Sendet eine Aktion zwischen zwei Ticks und liefert ihren Code. */
function act(actor: Actor, kind: ActionKind, a = 0, b = 0): number {
  const id = h.action(actor.conn, { kind, a, b });
  const result = actor.conn.sent.find(
    (m): m is ActionResultMessage => m.type === 'actionResult' && m.requestId === id,
  );
  if (!result) throw new Error('Keine Antwort (Zeitbudget?)');
  return result.code;
}

/** Überträgt dem Betrachter einen NPC unter einem neuen Handle (Ersatz für interest, M5-F). */
function showNpc(viewer: Actor, npc: number): number {
  const npcs = h.world.npcs;
  const handle = nextHandle++;
  const target: NpcTarget = {
    kind: 'npc',
    id: handle,
    index: npc,
    generation: npcs.generation[npc]!,
    position: { x: npcs.x[npc]!, y: npcs.y[npc]!, z: npcs.z[npc]! },
  };
  if (!shown.has(viewer.player.id)) shown.set(viewer.player.id, new Map());
  shown.get(viewer.player.id)!.set(handle, target);
  return handle;
}

function showVehicle(viewer: Actor, vehicle: Vehicle): number {
  const handle = nextHandle++;
  const target: VehicleTarget = { kind: 'vehicle', id: handle, vehicle, position: vehicle.state };
  if (!shown.has(viewer.player.id)) shown.set(viewer.player.id, new Map());
  shown.get(viewer.player.id)!.set(handle, target);
  return handle;
}

/** Stellt die Figur gap Meter neben die Fahrertür (Tür liegt außen am Quader). */
function standAtDoor(actor: Actor, center: { x: number; z: number }, door: Vec3, gap = 0.6): void {
  const dx = door.x - center.x;
  const dz = door.z - center.z;
  const length = Math.hypot(dx, dz);
  place(actor, door.x + (dx / length) * gap, door.z + (dz / length) * gap);
}

function npcDoor(npc: number): Vec3 {
  const npcs = h.world.npcs;
  const model = npcs.model[npc]! as VehicleModelId;
  const at = { x: npcs.x[npc]!, y: npcs.y[npc]!, z: npcs.z[npc]! };
  return doorPosition(vehicleSpawn(at, yawUnitsOf(npcs.yaw[npc]!)), VEHICLES[model], 0);
}

function standAtNpc(actor: Actor, npc: number, gap = 0.6): void {
  const npcs = h.world.npcs;
  standAtDoor(actor, { x: npcs.x[npc]!, z: npcs.z[npc]! }, npcDoor(npc), gap);
}

function standAtVehicle(actor: Actor, vehicle: Vehicle, gap = 0.6): void {
  standAtDoor(actor, vehicle.state, doorPosition(vehicle.state, vehicle.def, 0), gap);
}

/** Ein Dieb neben dem Parkauto auf Platz SPOT (instanziiert von traffic). */
async function parkedCar(
  options: HarnessOptions = {},
  party?: number,
): Promise<{ thief: Actor; npc: number }> {
  await setup(options);
  const thief = join('thief', 'crew', party);
  place(thief, SPOT.position[0] + 8, SPOT.position[2]);
  run(6);
  const npc = traffic().parkedAt(SPOT.index);
  expect(npc).toBeGreaterThanOrEqual(0);
  standAtNpc(thief, npc);
  return { thief, npc };
}

/** Zufall für den Abschluss: alarm true heißt, die 40 % treffen (world.random.int(100) < 40). */
function forceRoll(value: number): void {
  const random = h.world.random;
  const original = random.int.bind(random);
  vi.spyOn(random, 'int').mockImplementation((max) => (max === 100 ? value : original(max)));
}

/** Kompletter Autodiebstahl bis zum geprägten Diebesgut. Der Dieb sitzt danach am Steuer. */
async function stolenCar(
  options: { alarm?: boolean; harness?: HarnessOptions; party?: number } = {},
): Promise<{ thief: Actor; vehicle: Vehicle; npc: number }> {
  const { thief, npc } = await parkedCar(options.harness, options.party);
  const handle = showNpc(thief, npc);
  forceRoll(options.alarm === true ? 0 : 99);
  run(150, [thief, hold(handle)]);
  vi.mocked(h.world.random.int).mockRestore();
  run(3);
  const mount = thief.player.mount;
  expect(mount).not.toBeNull();
  const vehicle = h.world.vehicles.get(mount!.vehicle)!;
  expect(vehicle.loot?.pending).toBe(false);
  return { thief, vehicle, npc };
}

function heatOf(actor: Actor): number {
  return h.system<HeatApi>('heat').heatOf(actor.player);
}

/** Zeilen street der Telemetrie (4.11). */
function streetRows(): TelemetryEvent[] {
  return h.telemetry.events.filter((event) => event.type === 'street');
}

/** Bezirk aus dem targetKey der ersten Buchung openCrime ("car:3", "pick:5"). */
function bookedDistrict(): number {
  const crime = submitted('openCrime')[0] as { targetKey: string };
  return Number(crime.targetKey.split(':')[1]);
}

describe('Kurzschließen (4.6, Abschnitt 7 "Autodiebstahl")', () => {
  it('Crew schließt ein Parkauto in 150 Ticks kurz: openCrime Art 8, erst nach dem Commit am Steuer', async () => {
    const { thief, npc } = await parkedCar();
    const model = h.world.npcs.model[npc]! as VehicleModelId;
    const handle = showNpc(thief, npc);
    forceRoll(99);
    run(149, [thief, hold(handle)]);
    // Nach 149 Ticks ist nichts gebucht: Die Dauer zählt der Server.
    expect(submitted('openCrime')).toEqual([]);
    run(1, [thief, hold(handle)]);
    const crimes = submitted('openCrime');
    expect(crimes).toHaveLength(1);
    expect(crimes[0]).toMatchObject({ crime: CrimeKind.CarTheft, reported: false });
    expect((crimes[0] as { targetKey: string }).targetKey).toMatch(/^car:[1-7]$/);
    // Vor dem Commit sitzt niemand am Steuer.
    expect(thief.player.mount).toBeNull();
    run(1);
    expect(thief.player.mount).toMatchObject({ seat: 0 });
    const vehicle = h.world.vehicles.get(thief.player.mount!.vehicle)!;
    expect(vehicle.def.id).toBe(model);
    expect(vehicle.paint).toBe(h.world.npcs.paint[npc]);
    expect(vehicle.loot).toMatchObject({ pending: true, reported: false, thief: thief.player.id });
    const mints = submitted('mintLoot');
    expect(mints).toHaveLength(1);
    expect(mints[0]).toMatchObject({
      itemType: 0x100 + model,
      category: VEHICLE_CATEGORY,
      baseValue: VEHICLE_VALUE[model],
    });
    run(2);
    expect(vehicle.loot?.pending).toBe(false);
    expect(street().itemIdOf(vehicle)).toBeDefined();
    // Der Platz bleibt für die Runde leer: kein zweites Auto aus demselben Platz.
    run(30);
    expect(traffic().parkedAt(SPOT.index)).toBe(-1);
  });

  it('jeder ungültige Übergang: Polizei, zu weit, losgelassen, bewegt, aus dem Fahrzeug', async () => {
    const { thief, npc } = await parkedCar();
    const cop = join('cop', 'police');
    run(3);
    standAtNpc(cop, npc);
    const handleCop = showNpc(cop, npc);
    const denied = cop.player.comp.interact.denied;
    run(160, [cop, hold(handleCop)]);
    expect(cop.player.comp.interact.denied).toBeGreaterThan(denied);
    expect(submitted('openCrime')).toEqual([]);
    place(cop, 0, 0);
    // Zu weit: 3 m neben der Tür (Reichweite 2 m).
    const handle = showNpc(thief, npc);
    standAtNpc(thief, npc, 3);
    run(160, [thief, hold(handle)]);
    expect(submitted('openCrime')).toEqual([]);
    // Losgelassen nach 100 Ticks: Neubeginn bei 0, nichts gebucht.
    standAtNpc(thief, npc);
    run(100, [thief, hold(handle)]);
    run(1);
    run(100, [thief, hold(handle)]);
    expect(submitted('openCrime')).toEqual([]);
    run(1);
    // Bewegt sich der Dieb mitten drin, bricht es ab.
    run(100, [thief, hold(handle)]);
    standAtNpc(thief, npc, 1.6);
    run(60, [thief, hold(handle)]);
    expect(submitted('openCrime')).toEqual([]);
    // Ein fahrendes NPC-Auto ist nie leer: kein Kurzschließen.
    const npcs = h.world.npcs;
    let driving = -1;
    for (let i = 0; i < npcs.capacity; i++) {
      if (npcs.kind[i] === NpcKind.Car && !(npcs.flags[i]! & NpcFlag.Parked)) driving = i;
    }
    if (driving >= 0) {
      const moving = showNpc(thief, driving);
      run(1);
      standAtNpc(thief, driving);
      const before = thief.player.comp.interact.denied;
      run(2, [thief, hold(moving)]);
      expect(thief.player.comp.interact.denied).toBeGreaterThan(before);
    }
  });

  it('Angriff: zwei Diebe am selben Auto, und höchstens ein Diebesgut pro Spieler', async () => {
    const { thief, vehicle } = await stolenCar();
    // Der Dieb steigt aus und versucht das nächste Parkauto: abgelehnt, er hat schon eins.
    vehicles().eject(thief.player, 'leave');
    run(3);
    const other = CONTENT.parking.find(
      (spot) =>
        spot.index !== SPOT.index &&
        traffic().parkedAt(spot.index) >= 0 &&
        Math.hypot(spot.position[0] - SPOT.position[0], spot.position[2] - SPOT.position[2]) < 150,
    );
    expect(other).toBeDefined();
    const npc = traffic().parkedAt(other!.index);
    standAtNpc(thief, npc);
    const handle = showNpc(thief, npc);
    const denied = thief.player.comp.interact.denied;
    run(160, [thief, hold(handle)]);
    expect(thief.player.comp.interact.denied).toBeGreaterThan(denied);
    expect(submitted('openCrime')).toHaveLength(1);
    expect(street().lootVehicles()).toEqual([vehicle]);
    // Zwei Diebe am selben Parkauto: Der Zweite wartet vergeblich.
    const a = join('a');
    const b = join('b');
    run(3);
    standAtNpc(a, npc);
    standAtNpc(b, npc, 0.9);
    const ha = showNpc(a, npc);
    const hb = showNpc(b, npc);
    run(1, [a, hold(ha)]);
    const deniedB = b.player.comp.interact.denied;
    run(149, [a, hold(ha)], [b, hold(hb)]);
    expect(b.player.comp.interact.denied).toBeGreaterThan(deniedB);
    expect(submitted('openCrime')).toHaveLength(2);
  });

  it('Alarm zu 40 % aus world.random: Heat mindestens 1, Meldung Art 8, Untergrenze 1 im Diebesgut', async () => {
    const { thief, npc } = await parkedCar();
    const dispatch = h.system<DispatchApi>('dispatch');
    const heat = h.system<HeatApi>('heat');
    const report = vi.spyOn(dispatch, 'report');
    const floor = vi.spyOn(heat, 'setFloor');
    const handle = showNpc(thief, npc);
    forceRoll(39);
    run(150, [thief, hold(handle)]);
    vi.mocked(h.world.random.int).mockRestore();
    expect(heatOf(thief)).toBeGreaterThanOrEqual(1);
    expect(report).toHaveBeenCalledWith(CrimeKind.CarTheft, expect.anything(), [thief.player]);
    expect(submitted('openCrime')[0]).toMatchObject({ reported: true });
    run(3);
    const vehicle = h.world.vehicles.get(thief.player.mount!.vehicle)!;
    expect(vehicle.loot?.reported).toBe(true);
    expect(floor).toHaveBeenCalledWith(thief.player, 'reportedVehicle', 1);
    // Aussteigen hebt die Untergrenze auf.
    vehicles().eject(thief.player, 'leave');
    run(2);
    expect(floor).toHaveBeenLastCalledWith(thief.player, 'reportedVehicle', 0);
  });

  it('Telemetrie street (4.11): Art, Bezirk und Alarm erst mit der Buchung, ohne Spieler und Ort', async () => {
    const { thief, npc } = await parkedCar();
    const handle = showNpc(thief, npc);
    forceRoll(0);
    run(150, [thief, hold(handle)]);
    vi.mocked(h.world.random.int).mockRestore();
    // Eingereicht, aber noch nicht gebucht: Ein abgelehnter Versuch zählt nie als Diebstahl.
    expect(submitted('openCrime')).toHaveLength(1);
    expect(streetRows()).toEqual([]);
    run(1);
    expect(thief.player.mount).not.toBeNull();
    // Genau diese Felder: keine Discord-ID, keine Position (Datensparsamkeit, Kapitel 7).
    expect(streetRows()).toEqual([
      {
        type: 'street',
        tick: h.world.tick,
        kind: 'carTheft',
        district: bookedDistrict(),
        alarm: true,
      },
    ]);
    run(30);
    expect(streetRows()).toHaveLength(1);
  });

  it('ohne Alarm (60 %) keine Heat und keine Meldung', async () => {
    const { thief } = await stolenCar({ alarm: false });
    expect(heatOf(thief)).toBe(0);
    const vehicle = h.world.vehicles.get(thief.player.mount!.vehicle)!;
    expect(vehicle.loot?.reported).toBe(false);
  });

  it('Angriff Wertübertragung: ein Spielerfahrzeug ergibt kein Diebesgut, Ablauf und Dauer sind gleich', async () => {
    await setup();
    const owner = join('owner', 'crew', 4);
    const thief = join('thief', 'crew', 5);
    place(owner, 30, 30);
    place(thief, 0, 0);
    run(3);
    const car = vehicles().spawn(2, { x: 5, y: 0, z: 5 }, 0, 'owned')!;
    car.owner = owner.player.id;
    car.team = { faction: owner.player.faction, party: 4 };
    run(2);
    standAtVehicle(thief, car);
    const handle = showVehicle(thief, car);
    forceRoll(99);
    run(149, [thief, hold(handle)]);
    expect(submitted('openCrime')).toEqual([]);
    run(1, [thief, hold(handle)]);
    vi.mocked(h.world.random.int).mockRestore();
    expect(submitted('openCrime')).toHaveLength(1);
    run(3);
    expect(thief.player.mount).toMatchObject({ vehicle: car.id, seat: 0 });
    expect(car.loot).toBeNull();
    expect(submitted('mintLoot')).toEqual([]);
  });

  it('Angriff: fremde Crew kommt nicht ins Diebesgut, das Team des Diebs schon', async () => {
    const { thief, vehicle } = await stolenCar({ party: 7 });
    vehicles().eject(thief.player, 'leave');
    const stranger = join('stranger', 'crew', 9);
    const mate = join('mate', 'crew', 7);
    run(3);
    place(thief, vehicle.state.x + 20, vehicle.state.z);
    standAtVehicle(stranger, vehicle);
    const hs = showVehicle(stranger, vehicle);
    run(40, [stranger, hold(hs)]);
    expect(stranger.player.mount).toBeNull();
    // Auch kein Kurzschließen: Diebesgut ist kein leeres fremdes Auto.
    expect(submitted('openCrime')).toHaveLength(1);
    place(stranger, vehicle.state.x - 20, vehicle.state.z);
    standAtVehicle(mate, vehicle);
    const hm = showVehicle(mate, vehicle);
    run(40, [mate, hold(hm)]);
    expect(mate.player.mount).toMatchObject({ vehicle: vehicle.id, seat: 0 });
    // Nur das Team sieht Mine, ein Fremder sieht ein gewöhnliches Auto.
    const out = (): VehicleEntity => ({ mine: false, seizable: false }) as unknown as VehicleEntity;
    const forMate = out();
    const forStranger = out();
    street().writeVehicle(mate.player, vehicle, forMate);
    street().writeVehicle(stranger.player, vehicle, forStranger);
    expect(forMate.mine).toBe(true);
    expect(forStranger).toMatchObject({ mine: false, seizable: false });
  });
});

describe('Diebesgut auf Rädern: Ausgänge (4.6)', () => {
  /** Setzt das Fahrzeug an einen Ort (Test: nur vehicles ändert sonst den Zustand). */
  function moveVehicle(vehicle: Vehicle, x: number, z: number, speed = 0): void {
    const state = { ...vehicleSpawn({ x, y: 0, z }, 0), vz: speed };
    vehicle.state = state;
    vehicle.lastValid = state;
    vehicle.awake = true;
  }

  function activate(...ids: number[]): void {
    const extraction = h.system<ExtractionSystem>('extraction');
    (extraction as unknown as { activate(ids: readonly number[]): void }).activate(ids);
  }

  it('Extraction am Steuer: Item in der Buchung extract, Fahrzeug erst nach dem Commit fort', async () => {
    const { thief, vehicle } = await stolenCar();
    const point = CONTENT.extractionPoints.find((p) => p.id === 1)!;
    activate(1, 6);
    moveVehicle(vehicle, point.center[0], point.center[2]);
    run(30);
    expect(act(thief, ActionKind.Extract, 1)).toBe(ACTION_OK);
    const itemId = street().itemIdOf(vehicle)!;
    for (let i = 0; i < 60 && submitted('extract').length === 0; i++) run(30);
    const extract = submitted('extract');
    expect(extract).toHaveLength(1);
    expect((extract[0] as { itemIds: string[] }).itemIds).toContain(itemId);
    // Bis zum Commit gesperrt: Niemand steigt ein, niemand stellt sicher.
    expect(vehicle.locked).toBe(true);
    run(3);
    expect(h.world.vehicles.get(vehicle.id)).toBeUndefined();
    expect(thief.player.mount).toBeNull();
    expect(street().lootVehicles()).toEqual([]);
  });

  it('Punkt 6 lehnt Insassen ab, über 1 m/s gibt es keine Extraction', async () => {
    const { thief, vehicle } = await stolenCar();
    activate(1, 6);
    const sewer = CONTENT.extractionPoints.find((p) => p.id === 6)!;
    expect(sewer.footOnly).toBe(true);
    moveVehicle(vehicle, sewer.center[0], sewer.center[2]);
    run(30);
    expect(act(thief, ActionKind.Extract, 6)).toBe(ActionError.Denied);
    const tunnel = CONTENT.extractionPoints.find((p) => p.id === 1)!;
    moveVehicle(vehicle, tunnel.center[0], tunnel.center[2]);
    run(30);
    // Mitten in der Zone mit 5 m/s: abgelehnt. Derselbe Ort im Stand: angenommen. Punkt 6 lag
    // ebenso eben (y 0) und nimmt 0 kg: Dort entschied nur footOnly.
    moveVehicle(vehicle, tunnel.center[0], tunnel.center[2], 5);
    expect(act(thief, ActionKind.Extract, 1)).toBe(ActionError.Denied);
    run(30);
    moveVehicle(vehicle, tunnel.center[0], tunnel.center[2]);
    expect(act(thief, ActionKind.Extract, 1)).toBe(ACTION_OK);
    // Wer währenddessen losfährt, bricht ab: Die Regel gilt in jedem Tick.
    run(10);
    expect(thief.player.comp.extract.phase).not.toBe(ExtractPhase.None);
    moveVehicle(vehicle, tunnel.center[0], tunnel.center[2], 5);
    run(1);
    expect(thief.player.comp.extract.phase).toBe(ExtractPhase.None);
    run(30 * 40);
    expect(submitted('extract')).toEqual([]);
  });

  it('Sicherstellung: nur leer und gemeldet, 90 Ticks, dann seize, der Dieb bekommt LootLost 6', async () => {
    const { thief, vehicle } = await stolenCar({ alarm: true });
    const cop = join('cop', 'police');
    run(3);
    standAtVehicle(cop, vehicle);
    const handle = showVehicle(cop, vehicle);
    // Besetzt: nicht sicherzustellen.
    expect(street().seizable(cop.player, vehicle)).toBe(false);
    run(100, [cop, hold(handle)]);
    expect(submitted('seize')).toEqual([]);
    vehicles().eject(thief.player, 'leave');
    place(thief, vehicle.state.x + 40, vehicle.state.z);
    run(2);
    expect(street().seizable(cop.player, vehicle)).toBe(true);
    // Andere bekommen das Bit nie (Abschnitt 7 "Fahrzeug-ESP").
    const view = { mine: false, seizable: false } as unknown as VehicleEntity;
    street().writeVehicle(thief.player, vehicle, view);
    expect(view.seizable).toBe(false);
    standAtVehicle(cop, vehicle);
    run(89, [cop, hold(handle)]);
    expect(submitted('seize')).toEqual([]);
    run(1, [cop, hold(handle)]);
    const seize = submitted('seize');
    expect(seize).toHaveLength(1);
    expect((seize[0] as { itemIds: string[] }).itemIds).toEqual([street().itemIdOf(vehicle)]);
    run(3);
    expect(h.world.vehicles.get(vehicle.id)).toBeUndefined();
    const lost = eventsOf<{ type: number; reason: number }>(thief.conn, EventType.LootLost);
    expect(lost.map((e) => e.reason)).toContain(LootLostReason.VehicleSeized);
  });

  it('nicht gemeldetes Diebesgut stellt niemand sicher', async () => {
    const { thief, vehicle } = await stolenCar({ alarm: false });
    vehicles().eject(thief.player, 'leave');
    place(thief, vehicle.state.x + 40, vehicle.state.z);
    const cop = join('cop', 'police');
    run(3);
    standAtVehicle(cop, vehicle);
    const handle = showVehicle(cop, vehicle);
    run(100, [cop, hold(handle)]);
    expect(submitted('seize')).toEqual([]);
    expect(h.world.vehicles.get(vehicle.id)).toBe(vehicle);
    // K. o. durch die Polizei meldet es (4.6).
    h.system<BountyApi>('bounty').onPoliceKo(cop.player, thief.player);
    expect(vehicle.loot?.reported).toBe(true);
    expect(street().seizable(cop.player, vehicle)).toBe(true);
  });

  it('Angriff Dupe: Extraction, Sicherstellung und Verhaftung im selben Tick buchen das Item nur einmal', async () => {
    const { thief, vehicle } = await stolenCar({ alarm: true });
    const cop = join('cop', 'police');
    run(3);
    const itemId = street().itemIdOf(vehicle)!;
    // Zuerst die Extraction: Danach bekommt keine andere Buchung das Fahrzeug.
    expect(street().lockForExtract(vehicle)).toBe(itemId);
    expect(street().lockForExtract(vehicle)).toBeUndefined();
    expect(street().claimForArrest(thief.player)).toBeUndefined();
    vehicles().eject(thief.player, 'leave');
    expect(street().claimForSeize(cop.player, vehicle)).toBeUndefined();
    // Abgelehnt (ohne Konflikt): wieder frei. Dann zuerst die Verhaftung.
    street().unlockExtract(vehicle, false);
    expect(vehicle.locked).toBe(false);
    const claim = street().claimForArrest(thief.player);
    expect(claim?.itemId).toBe(itemId);
    expect(street().lockForExtract(vehicle)).toBeUndefined();
    expect(street().claimForSeize(cop.player, vehicle)).toBeUndefined();
  });

  it('Verhaftung: Diebesgut, in dem er sitzt oder das er eben in 15 m verließ, geht in seize', async () => {
    const { thief, vehicle } = await stolenCar({ alarm: true });
    const cop = join('cop', 'police');
    run(3);
    const itemId = street().itemIdOf(vehicle)!;
    vehicles().eject(thief.player, 'leave');
    place(thief, vehicle.state.x + 25, vehicle.state.z);
    run(1);
    // 25 m weg: Das Auto gehört nicht zur Verhaftung.
    expect(street().claimForArrest(thief.player)).toBeUndefined();
    place(thief, vehicle.state.x + 10, vehicle.state.z);
    run(1);
    h.system<BountyApi>('bounty').onArrest(cop.player, thief.player, 'arrest');
    const seize = submitted('seize');
    expect(seize).toHaveLength(1);
    expect((seize[0] as { itemIds: string[] }).itemIds).toContain(itemId);
    run(3);
    expect(h.world.vehicles.get(vehicle.id)).toBeUndefined();
  });

  it('länger als 300 Ticks ausgestiegen: Die Verhaftung nimmt das Auto nicht mit', async () => {
    const { thief, vehicle } = await stolenCar({ alarm: true });
    vehicles().eject(thief.player, 'leave');
    place(thief, vehicle.state.x + 10, vehicle.state.z);
    run(305);
    place(thief, vehicle.state.x + 10, vehicle.state.z);
    expect(street().claimForArrest(thief.player)).toBeUndefined();
  });

  it('Verfall ohne Team: voidItems und LootLost 7, mit dem Team im Auto nie', async () => {
    const { thief, vehicle } = await stolenCar({
      harness: { limits: { street: { expireTicks: 120 } } },
    });
    const itemId = street().itemIdOf(vehicle)!;
    run(200);
    // Der Dieb sitzt: kein Verfall.
    expect(submitted('voidItems')).toEqual([]);
    vehicles().eject(thief.player, 'leave');
    place(thief, vehicle.state.x + 40, vehicle.state.z);
    run(119);
    expect(submitted('voidItems')).toEqual([]);
    run(3);
    const voided = submitted('voidItems');
    expect(voided).toHaveLength(1);
    expect((voided[0] as { itemIds: string[] }).itemIds).toEqual([itemId]);
    expect(vehicle.loot).toBeNull();
    const lost = eventsOf<{ type: number; reason: number }>(thief.conn, EventType.LootLost);
    expect(lost.map((e) => e.reason)).toContain(LootLostReason.VehicleExpired);
  });
});

describe('Taschendiebstahl (4.6, Abschnitt 7 "Taschendiebstahl")', () => {
  /** Ein Passant auf dem Plan in der Nähe, der geradeaus geht, und der Dieb direkt hinter ihm. */
  async function victim(): Promise<{ thief: Actor; npc: number; handle: number }> {
    await setup();
    const thief = join('thief');
    place(thief, SPOT.position[0], SPOT.position[2]);
    run(9);
    const npcs = h.world.npcs;
    let best = -1;
    let bestDistance = Infinity;
    for (let npc = 0; npc < npcs.capacity; npc++) {
      if (npcs.kind[npc] !== NpcKind.Pedestrian || npcs.state[npc] !== NpcState.Plan) continue;
      if (!(npcs.speed[npc]! > 0.5)) continue;
      const d = Math.hypot(npcs.x[npc]! - SPOT.position[0], npcs.z[npc]! - SPOT.position[2]);
      if (d < bestDistance) {
        best = npc;
        bestDistance = d;
      }
    }
    expect(best).toBeGreaterThanOrEqual(0);
    behind(thief, best);
    return { thief, npc: best, handle: showNpc(thief, best) };
  }

  function behind(actor: Actor, npc: number, distance = 0.8): void {
    const npcs = h.world.npcs;
    const yaw = npcs.yaw[npc]!;
    place(actor, npcs.x[npc]! - Math.sin(yaw) * distance, npcs.z[npc]! - Math.cos(yaw) * distance);
  }

  it('60 Ticks von hinten: openCrime Art 7, mintLoot 40 bis 120 Cash, danach im Inventar', async () => {
    const { thief, npc, handle } = await victim();
    forceRoll(99);
    run(59, [thief, hold(handle)]);
    expect(submitted('openCrime')).toEqual([]);
    // Wer bestohlen wird, bleibt stehen (Störung mit Schatten-Platz).
    expect(h.world.npcs.state[npc]).not.toBe(NpcState.Plan);
    run(1, [thief, hold(handle)]);
    vi.mocked(h.world.random.int).mockRestore();
    const crimes = submitted('openCrime');
    expect(crimes).toHaveLength(1);
    expect(crimes[0]).toMatchObject({ crime: CrimeKind.Pickpocket });
    expect((crimes[0] as { targetKey: string }).targetKey).toMatch(/^pick:[1-7]$/);
    run(2);
    const mints = submitted('mintLoot');
    expect(mints).toHaveLength(1);
    const value = (mints[0] as { baseValue: number }).baseValue;
    expect(value).toBeGreaterThanOrEqual(40);
    expect(value).toBeLessThanOrEqual(120);
    run(2);
    expect(h.system<LootSystem>('loot').carried(thief.player).items).toBe(1);
    expect(h.world.npcs.flags[npc]! & NpcFlag.Picked).toBeTruthy();
    // Unbemerkt (Wurf 99): Alarm false. Die Zeile kommt mit der Buchung des Items.
    expect(streetRows()).toEqual([
      {
        type: 'street',
        tick: expect.any(Number),
        kind: 'pickpocket',
        district: bookedDistrict(),
        alarm: false,
      },
    ]);
  });

  it('jeder ungültige Übergang: im Blickfeld, zu weit, Polizei, derselbe Passant zweimal', async () => {
    const { thief, npc, handle } = await victim();
    const npcs = h.world.npcs;
    // Vor dem Passanten (in seinem Blickfeld): abgelehnt.
    const yaw = npcs.yaw[npc]!;
    place(thief, npcs.x[npc]! + Math.sin(yaw) * 0.8, npcs.z[npc]! + Math.cos(yaw) * 0.8);
    const denied = thief.player.comp.interact.denied;
    run(1, [thief, hold(handle)]);
    expect(thief.player.comp.interact.denied).toBe(denied + 1);
    run(1);
    // Zu weit (2,5 m hinter ihm).
    behind(thief, npc, 2.5);
    run(1, [thief, hold(handle)]);
    expect(thief.player.comp.interact.denied).toBe(denied + 2);
    run(1);
    // Polizei darf nicht.
    const cop = join('cop', 'police');
    run(3);
    behind(cop, npc);
    const copHandle = showNpc(cop, npc);
    const copDenied = cop.player.comp.interact.denied;
    run(1, [cop, hold(copHandle)]);
    expect(cop.player.comp.interact.denied).toBe(copDenied + 1);
    place(cop, 0, 0);
    // Einmal erfolgreich, danach nie wieder an demselben Passanten.
    behind(thief, npc);
    forceRoll(99);
    run(60, [thief, hold(handle)]);
    vi.mocked(h.world.random.int).mockRestore();
    run(5);
    expect(submitted('openCrime')).toHaveLength(1);
    run(3);
    behind(thief, npc);
    const again = thief.player.comp.interact.denied;
    run(1, [thief, hold(handle)]);
    expect(thief.player.comp.interact.denied).toBe(again + 1);
    expect(submitted('openCrime')).toHaveLength(1);
  });

  it('bemerkt zu 30 %: Der Passant flieht und meldet nach 150 Ticks nur den Täter', async () => {
    const { thief, npc, handle } = await victim();
    const accomplice = join('accomplice', 'crew', 0);
    run(1);
    place(accomplice, h.world.npcs.x[npc]! + 3, h.world.npcs.z[npc]!);
    const sighting = vi.spyOn(h.system<DispatchApi>('dispatch'), 'sighting');
    // Die Stufe selbst setzt heat (M5-G). Hier zählt, wen der Zeuge meldet und wann.
    const raise = vi.spyOn(h.system<HeatApi>('heat'), 'raise');
    behind(thief, npc);
    forceRoll(0);
    run(60, [thief, hold(handle)]);
    vi.mocked(h.world.random.int).mockRestore();
    expect(h.world.npcs.state[npc]).toBe(NpcState.Flee);
    run(149);
    expect(raise).not.toHaveBeenCalled();
    expect(sighting).not.toHaveBeenCalled();
    run(1);
    expect(raise.mock.calls).toEqual([[thief.player, 'witness']]);
    expect(sighting.mock.calls).toEqual([[thief.player, 'witness']]);
    expect(raise.mock.calls.some(([who]) => who === accomplice.player)).toBe(false);
    // Bemerkt: In der Telemetrie steht der Taschendiebstahl mit Alarm.
    expect(streetRows()).toMatchObject([{ kind: 'pickpocket', alarm: true }]);
  });
});
