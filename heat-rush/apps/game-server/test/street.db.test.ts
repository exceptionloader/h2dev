/**
 * Diebesgut auf Rädern gegen echtes PostgreSQL (docs/design/M5.md 4.6, 5.2, 8.1): Kurzschließen
 * prägt mit mintLoot ein Item der Kategorie 6, und jeder Ausgang (extract, seize, voidItems)
 * bucht es genau einmal. Dazu der Wettlauf: Ablieferung und Sicherstellung im selben Tick, im
 * Shard wie direkt in der Datenbank. Gewinnt genau eine Buchung, sonst gäbe es das Auto zweimal.
 *
 * Dieselbe Szene wie street.test.ts (ebene Fläche, Fahrplan von Port Solano), aber die
 * Warteschlange bucht in PostgreSQL mit den Rechten von hr_shard. Die Antworten kommen
 * asynchron: Nach jedem Tick mit offener Buchung wartet der Test auf sie. Läuft im Projekt db.
 */
import { GRAYBOX_LEVEL, type BoxDef, type LevelDef } from '@heatrush/content';
import { PgLedger, verifyLedger, type ShardOp } from '@heatrush/ledger';
import { createTestDatabase, type TestDatabase } from '@heatrush/ledger/testing';
import {
  ACTION_OK,
  ActionKind,
  Button,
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
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { PORTSOLANO_SERVER, type PortSolanoServerDef } from '../src/content/portsolano.server';
import { ClientLedgerQueue } from '../src/ledger/queue';
import type {
  BountyApi,
  InterestSystem,
  NpcTarget,
  RoundApi,
  VehicleTarget,
  VehiclesApi,
} from '../src/systems/api';
import type { ExtractionSystem } from '../src/systems/extraction';
import { VEHICLE_CATEGORY, VEHICLE_VALUE, type StreetSystem } from '../src/systems/streetcrime';
import { yawUnitsOf, type TrafficSystem } from '../src/systems/traffic';
import { recordObjectIds } from '../src/visibility/pvs';
import { OpenPvs } from '../src/visibility/types';
import type { Player } from '../src/world/player';
import type { Vehicle } from '../src/world/vehicle';
import { createHarness, type FakeConnection, type Harness, type HarnessOptions } from './helpers';

type Fields = Partial<Omit<InputMessage, 'type' | 'tick'>>;

interface Actor {
  conn: FakeConnection;
  player: Player;
}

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
/** Ohne Kameras: Sie heben die Heat selbst. */
const CONTENT: PortSolanoServerDef = { ...PORTSOLANO_SERVER, cameras: [] };
const SPOT = CONTENT.parking[0]!;

let db: TestDatabase;
let ledger: PgLedger;
let h: Harness | undefined;
let queue: ClientLedgerQueue;
let actors: Actor[] = [];
let shown = new Map<number, Map<number, NpcTarget | VehicleTarget>>();
let nextHandle = 300;
let shardCount = 0;

beforeAll(async () => {
  db = await createTestDatabase();
  // Der Shard bucht mit den Rechten von hr_shard, wie in Produktion.
  ledger = new PgLedger(db.poolAs('hr_shard'));
});

afterAll(async () => {
  await db?.drop();
});

afterEach(() => {
  h?.dispose();
  h = undefined;
  vi.restoreAllMocks();
});

/** Pumpt die Antworten aus PostgreSQL, bis keine Buchung mehr offen ist. */
async function settle(): Promise<void> {
  const start = Date.now();
  while (queue.inFlight() > 0) {
    if (Date.now() - start > 10_000) throw new Error('Zeitüberschreitung: offene Buchungen');
    await new Promise<void>((resolve) => setTimeout(resolve, 2));
    h!.shard.pumpLedger();
  }
}

async function setup(options: HarnessOptions = {}): Promise<Harness> {
  const roundId = await ledger.openRound(`street-db-${++shardCount}`, 'test');
  queue = new ClientLedgerQueue({ client: ledger, roundId });
  h = await createHarness({
    level: LEVEL,
    content: CONTENT,
    pvs: new OpenPvs(LEVEL, recordObjectIds(LEVEL, CONTENT)),
    visible: () => true,
    ledger: queue,
    ...options,
  });
  actors = [];
  shown = new Map();
  nextHandle = 300;
  vi.spyOn(queue, 'submit');
  const interest = h.system<InterestSystem>('interest');
  const resolve = interest.resolve.bind(interest);
  // Ersatz für interest (wie street.test.ts): Ziele nur für einen Betrachter, unter einem Handle.
  interest.resolve = (viewer, id) => shown.get(viewer.id)?.get(id) ?? resolve(viewer, id);
  return h;
}

/** Jeder Test hat eigene Konten: Ein Konto aus einer früheren Runde stünde noch in ihr. */
async function join(name: string, side: 'crew' | 'police' = 'crew'): Promise<Actor> {
  const uid = `${name}-${shardCount}`;
  const conn = h!.join(uid, name, { side });
  await settle();
  expect(conn.welcome(), `Welcome für ${uid}`).toBeDefined();
  const actor = { conn, player: h!.player(uid) };
  actors.push(actor);
  return actor;
}

function place(actor: Actor, x: number, z: number): void {
  actor.player.state = { x, y: 0.05, z, vx: 0, vy: 0, vz: 0, flags: 0 };
}

/** Jede Figur schickt pro Tick eine Eingabe. Nach jedem Tick kommen offene Antworten an. */
async function run(count: number, ...plan: (readonly [Actor, Fields])[]): Promise<void> {
  for (let i = 0; i < count; i++) {
    for (const actor of actors) {
      if (actor.conn.closed) continue;
      const fields = plan.find(([who]) => who === actor)?.[1] ?? {};
      h!.input(actor.conn, { ...fields, tick: h!.shard.currentTick + 1 });
    }
    h!.ticks(1);
    await settle();
  }
}

const hold = (handle: number): Fields => ({ buttons: Button.Interact, target: handle });

function submitted(kind: ShardOp['kind']): ShardOp[] {
  return vi
    .mocked(queue.submit)
    .mock.calls.map((call) => call[1])
    .filter((op) => op.kind === kind);
}

function act(actor: Actor, kind: ActionKind, a = 0, b = 0): number {
  const id = h!.action(actor.conn, { kind, a, b });
  const result = actor.conn.sent.find(
    (m): m is ActionResultMessage => m.type === 'actionResult' && m.requestId === id,
  );
  if (!result) throw new Error('Keine Antwort (Zeitbudget?)');
  return result.code;
}

function showNpc(viewer: Actor, npc: number): number {
  const npcs = h!.world.npcs;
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

function standAtDoor(actor: Actor, center: { x: number; z: number }, door: Vec3, gap = 0.6): void {
  const dx = door.x - center.x;
  const dz = door.z - center.z;
  const length = Math.hypot(dx, dz);
  place(actor, door.x + (dx / length) * gap, door.z + (dz / length) * gap);
}

function standAtNpc(actor: Actor, npc: number): void {
  const npcs = h!.world.npcs;
  const model = npcs.model[npc]! as VehicleModelId;
  const at = { x: npcs.x[npc]!, y: npcs.y[npc]!, z: npcs.z[npc]! };
  const door = doorPosition(vehicleSpawn(at, yawUnitsOf(npcs.yaw[npc]!)), VEHICLES[model], 0);
  standAtDoor(actor, at, door);
}

function standAtVehicle(actor: Actor, vehicle: Vehicle): void {
  standAtDoor(actor, vehicle.state, doorPosition(vehicle.state, vehicle.def, 0));
}

/** Zufall für den Alarm beim Kurzschließen: 0 trifft die 40 %, 99 nie. */
function forceRoll(value: number): void {
  const random = h!.world.random;
  const original = random.int.bind(random);
  vi.spyOn(random, 'int').mockImplementation((max) => (max === 100 ? value : original(max)));
}

/** Autodiebstahl bis zum geprägten Diebesgut in PostgreSQL. Der Dieb sitzt danach am Steuer. */
async function stolenCar(
  options: { alarm?: boolean; harness?: HarnessOptions } = {},
): Promise<{ thief: Actor; vehicle: Vehicle; itemId: string; model: VehicleModelId }> {
  await setup(options.harness);
  const thief = await join('thief');
  place(thief, SPOT.position[0] + 8, SPOT.position[2]);
  await run(6);
  const npc = h!.system<TrafficSystem>('traffic').parkedAt(SPOT.index);
  expect(npc).toBeGreaterThanOrEqual(0);
  const model = h!.world.npcs.model[npc]! as VehicleModelId;
  standAtNpc(thief, npc);
  const handle = showNpc(thief, npc);
  forceRoll(options.alarm === true ? 0 : 99);
  await run(150, [thief, hold(handle)]);
  vi.mocked(h!.world.random.int).mockRestore();
  await run(3);
  const mount = thief.player.mount;
  expect(mount).not.toBeNull();
  const vehicle = h!.world.vehicles.get(mount!.vehicle)!;
  expect(vehicle.loot?.pending).toBe(false);
  const itemId = street().itemIdOf(vehicle);
  expect(itemId).toBeDefined();
  return { thief, vehicle, itemId: itemId!, model };
}

function street(): StreetSystem {
  return h!.system<StreetSystem>('street');
}

interface ItemRow {
  state: string;
  category: number;
  item_type: number;
  base_value: number;
}

async function item(id: string): Promise<ItemRow> {
  const { rows } = await db.pool.query<ItemRow>(
    'SELECT state, category, item_type, base_value FROM items WHERE id = $1',
    [id],
  );
  expect(rows, `Item ${id}`).toHaveLength(1);
  return rows[0]!;
}

/** Wie oft das Item entstand und wie oft es den Umlauf verließ (item_moves). */
async function moves(id: string): Promise<{ minted: number; left: number }> {
  const { rows } = await db.pool.query<{ minted: number; left: number }>(
    `SELECT count(*) FILTER (WHERE from_state IS NULL)::int AS minted,
            count(*) FILTER (WHERE from_state = 'in_play')::int AS left
       FROM item_moves WHERE item_id = $1`,
    [id],
  );
  return rows[0]!;
}

async function ledgerClean(): Promise<void> {
  const report = await verifyLedger(db.pool);
  expect(report.problems).toEqual([]);
  expect(report.ok).toBe(true);
}

function moveVehicle(vehicle: Vehicle, x: number, z: number): void {
  const state = vehicleSpawn({ x, y: 0, z }, 0);
  vehicle.state = state;
  vehicle.lastValid = state;
  vehicle.awake = true;
}

function activate(...ids: number[]): void {
  const extraction = h!.system<ExtractionSystem>('extraction');
  (extraction as unknown as { activate(ids: readonly number[]): void }).activate(ids);
}

/** Fährt das Diebesgut an Punkt 1, startet die Extraction und tickt, bis extract gebucht ist. */
async function extractUntilSubmitted(thief: Actor, vehicle: Vehicle): Promise<void> {
  const point = CONTENT.extractionPoints.find((p) => p.id === 1)!;
  activate(1, 6);
  moveVehicle(vehicle, point.center[0], point.center[2]);
  await run(30);
  expect(act(thief, ActionKind.Extract, 1)).toBe(ACTION_OK);
  for (let i = 0; i < 1800 && submitted('extract').length === 0; i++) {
    for (const actor of actors) h!.input(actor.conn, { tick: h!.shard.currentTick + 1 });
    h!.ticks(1);
    // Nur bis zur Buchung tickt der Test ohne zu warten: Sie soll noch offen sein.
    if (submitted('extract').length === 0) await settle();
  }
  expect(submitted('extract')).toHaveLength(1);
}

describe('Diebesgut auf Rädern in PostgreSQL (docs/design/M5.md 4.6, 5.2)', () => {
  it('Kurzschließen prägt Kategorie 6, die Extraction bucht das Auto genau einmal ins Schließfach', async () => {
    const { thief, vehicle, itemId, model } = await stolenCar();
    const minted = await item(itemId);
    expect(minted).toMatchObject({
      state: 'in_play',
      category: VEHICLE_CATEGORY,
      item_type: 0x100 + model,
    });
    expect(Number(minted.base_value)).toBe(VEHICLE_VALUE[model]);
    await extractUntilSubmitted(thief, vehicle);
    expect((submitted('extract')[0] as { itemIds: string[] }).itemIds).toContain(itemId);
    await settle();
    await run(3);
    expect(h!.world.vehicles.get(vehicle.id)).toBeUndefined();
    expect((await item(itemId)).state).toBe('locker');
    expect(await moves(itemId)).toEqual({ minted: 1, left: 1 });
    await ledgerClean();
  });

  it('Sicherstellung bucht das gemeldete Diebesgut genau einmal als seized', async () => {
    const { thief, vehicle, itemId } = await stolenCar({ alarm: true });
    const cop = await join('cop', 'police');
    h!.system<VehiclesApi>('vehicles').eject(thief.player, 'leave');
    place(thief, vehicle.state.x + 40, vehicle.state.z);
    await run(2);
    standAtVehicle(cop, vehicle);
    const handle = showVehicle(cop, vehicle);
    expect(street().seizable(cop.player, vehicle)).toBe(true);
    await run(95, [cop, hold(handle)]);
    const seize = submitted('seize');
    expect(seize).toHaveLength(1);
    expect((seize[0] as { itemIds: string[] }).itemIds).toEqual([itemId]);
    await run(3);
    expect(h!.world.vehicles.get(vehicle.id)).toBeUndefined();
    expect((await item(itemId)).state).toBe('seized');
    expect(await moves(itemId)).toEqual({ minted: 1, left: 1 });
    // Ein zweiter Versuch derselben Buchung (Wiederholung mit neuem Schlüssel) findet kein Item.
    await run(30, [cop, hold(handle)]);
    expect(submitted('seize')).toHaveLength(1);
    await ledgerClean();
  });

  it('Verfall ohne Team bucht voidItems genau einmal', async () => {
    const { thief, vehicle, itemId } = await stolenCar({
      harness: { limits: { street: { expireTicks: 60 } } },
    });
    h!.system<VehiclesApi>('vehicles').eject(thief.player, 'leave');
    place(thief, vehicle.state.x + 40, vehicle.state.z);
    await run(70);
    const voided = submitted('voidItems');
    expect(voided).toHaveLength(1);
    expect((voided[0] as { itemIds: string[] }).itemIds).toEqual([itemId]);
    await run(3);
    expect((await item(itemId)).state).toBe('void');
    expect(await moves(itemId)).toEqual({ minted: 1, left: 1 });
    // Kein zweiter Verfall desselben Items.
    await run(120);
    expect(submitted('voidItems')).toHaveLength(1);
    await ledgerClean();
  });

  it('Ablieferung und Verhaftung im selben Tick: Die Extraction gewinnt, seize nimmt das Auto nicht mit', async () => {
    const { thief, vehicle, itemId } = await stolenCar({ alarm: true });
    const cop = await join('cop', 'police');
    await extractUntilSubmitted(thief, vehicle);
    // Derselbe Tick, die Buchung extract ist noch offen: Die Verhaftung kommt zu spät.
    expect(queue.inFlight()).toBeGreaterThan(0);
    h!.system<BountyApi>('bounty').onArrest(cop.player, thief.player, 'arrest');
    const seize = submitted('seize');
    expect(seize).toHaveLength(1);
    expect((seize[0] as { itemIds: string[] }).itemIds).not.toContain(itemId);
    await settle();
    await run(3);
    expect((await item(itemId)).state).toBe('locker');
    expect(await moves(itemId)).toEqual({ minted: 1, left: 1 });
    await ledgerClean();
  });

  it('Angriff Dupe in der Datenbank: extract und seize desselben Autos gleichzeitig, genau eine bucht es', async () => {
    const { thief, itemId } = await stolenCar({ alarm: true });
    const cop = await join('cop', 'police');
    const round = h!.system<RoundApi>('round');
    const roundId = h!.roundId;
    const thiefAccount = round.accountOf(thief.player) ?? 0;
    const copAccount = round.accountOf(cop.player) ?? 0;
    expect(thiefAccount).toBeGreaterThan(0);
    expect(copAccount).toBeGreaterThan(0);
    // Ein Fehler im Shard, der beide Sperren übersieht: PostgreSQL ist die letzte Grenze.
    const [extract, seize] = await Promise.all([
      ledger.exec(`${roundId}:race-extract`, {
        kind: 'extract',
        roundId,
        accountId: thiefAccount,
        itemIds: [itemId],
      }),
      ledger.exec(`${roundId}:race-seize`, {
        kind: 'seize',
        roundId,
        copId: copAccount,
        suspectId: thiefAccount,
        itemIds: [itemId],
        bounty: 'arrest',
        heat: 1,
        eligible: true,
        afterPoliceKo: false,
      }),
    ]);
    const booked = [extract, seize].filter(
      (outcome) =>
        outcome.ok &&
        (outcome.data.kind === 'extract' || outcome.data.kind === 'seize') &&
        outcome.data.items === 1,
    );
    expect(booked).toHaveLength(1);
    const state = (await item(itemId)).state;
    expect(['locker', 'seized']).toContain(state);
    expect(await moves(itemId)).toEqual({ minted: 1, left: 1 });
    await ledgerClean();
  });
});
