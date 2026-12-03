/**
 * Invarianten mit Fahrzeugen (docs/design/M5.md 8.3 "Invarianten", Abschnitt 7 "Vanish").
 *
 * Zwei Figuren (Crew und Polizei) durchlaufen auf Port Solano: einsteigen (Kurzschließen),
 * fahren, rammen, aussteigen, wieder einsteigen, K. o. im Fahrzeug, Verhaftung aus dem Fahrzeug
 * und Abgabe eines Diebesguts an der Extraction. Nach JEDEM Tick gilt:
 *   1. die Invariante aus M3: Wer wirken kann, steht bei jedem Betrachter mit freier Sicht im
 *      Interest-Set (eigener Strahl von Kopf zu Kopf, unabhängig von der Sichtbarkeit),
 *   2. jede Figur ist an genau einem Ort: in der Welt oder auf genau einem Sitz, und
 *      Player.mount und Vehicle.seats sagen dasselbe,
 *   3. jedes Item ist an genau einem Ort: getragen, in einer Tasche, als Diebesgut auf Rädern
 *      oder in einer offenen Ausbuchung. Die Menge im Shard gleicht `in_play` im Ledger.
 * Gemessen wird nach dem Tick und vor dem Weitergeben der Buchungen (wie m4-invariants).
 *
 * Gelände: eine ebene Fläche über ganz Port Solano mit den Inhalten der Stadt (Parkplätze,
 * Extraction-Punkte), ohne Kameras, fahrenden Verkehr und Passanten: Hier zählen die Übergänge
 * der beiden Figuren, nicht der Verkehr (den misst load-drive.test.ts).
 */
import { GRAYBOX_LEVEL, type BoxDef, type LevelDef } from '@heatrush/content';
import type { MemoryLedger, ShardOp } from '@heatrush/ledger';
import {
  ACTION_OK,
  ActionKind,
  Button,
  MOVE_AXIS_MAX,
  PlayerStatus,
  TICK_MS,
  dequantizePos,
  type ActionResultMessage,
  type InputMessage,
} from '@heatrush/protocol';
import {
  CarFarmBot,
  DoorWarper,
  FogClient,
  GarageSpammer,
  NpcSonar,
  HeatOracle,
  LagDriver,
  PickpocketBot,
  RamGriefer,
  RoadblockSpammer,
  VehicleSpeeder,
  WeatherOracle,
  connectDirect,
  nearestCharacter,
  vehicleFrame,
  type DirectLink,
  type InputFields,
} from '@heatrush/redteam';
import { issueTicket, type TicketSide } from '@heatrush/session';
import {
  CAMERA,
  ROUND,
  VEHICLES,
  VEHICLE_LIMITS,
  doorPosition,
  speedOf,
  vehicleSpawn,
} from '@heatrush/sim';
import type { VehicleModelId } from '@heatrush/sim';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { circuitPose } from '../src/content/plan/index';
import { PORTSOLANO_SERVER, type PortSolanoServerDef } from '../src/content/portsolano.server';
import {
  CUFF_HOLD_TICKS,
  type EnvSystem,
  type InteractSystem,
  type InterestSystem,
  type LifecycleSystem,
  type Player,
} from '../src/index';
import type { GarageDef, HeatApi } from '../src/systems/api';
import type { PedestriansSystem } from '../src/systems/pedestrians';
import type { LootSystem } from '../src/systems/loot';
import type { StreetSystem } from '../src/systems/streetcrime';
import { yawUnitsOf, type TrafficSystem } from '../src/systems/traffic';
import type { VehiclesSystem } from '../src/systems/vehicles';
import { recordObjectIds } from '../src/visibility/pvs';
import { OpenPvs } from '../src/visibility/types';
import { NpcFlag, NpcKind, NpcState } from '../src/world/npcs';
import type { Vehicle } from '../src/world/vehicle';
import {
  SECRET,
  ScriptedVisibility,
  createHarness,
  type FakeConnection,
  type Harness,
  type HarnessOptions,
} from './helpers';

type Fields = Partial<Omit<InputMessage, 'type' | 'tick'>>;

/** Ebene Fläche über ganz Port Solano (−1.100 bis 1.100 m). */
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
const ROUND_TICKS = 40_000;

/**
 * Ein Ort mit mindestens 70 m Abstand zu jedem Parkplatz und jeder Extraction: Dort fährt und
 * rammt der Test, ohne dass ein Parkauto im Weg steht.
 */
const CLEAR = ((): { x: number; z: number; gap: number } => {
  const marks = [
    ...CONTENT.parking.map((spot) => spot.position),
    ...CONTENT.extractionPoints.map((point) => point.center),
  ];
  let best = { x: 0, z: 0, gap: 0 };
  for (let x = -960; x <= 960; x += 32) {
    for (let z = -960; z <= 960; z += 32) {
      let gap = Infinity;
      for (const mark of marks) gap = Math.min(gap, Math.hypot(mark[0] - x, mark[2] - z));
      if (gap > best.gap) best = { x, z, gap };
    }
  }
  return best;
})();

let h: Harness | null = null;
afterEach(() => {
  h?.dispose();
  h = null;
});

async function harness(options: HarnessOptions = {}): Promise<Harness> {
  h = await createHarness({
    level: LEVEL,
    content: CONTENT,
    pvs: new OpenPvs(LEVEL, recordObjectIds(LEVEL, CONTENT)),
    limits: { traffic: { maxDriving: 0 }, ped: { maxInstances: 0 } },
    round: { ticks: ROUND_TICKS, joinUntilTick: ROUND_TICKS, finalFromTick: ROUND_TICKS },
    ...options,
  });
  return h;
}

function place(player: Player, x: number, z: number): void {
  player.state = { x, y: 0.05, z, vx: 0, vy: 0, vz: 0, flags: 0 };
}

/** Stellt die Figur gap Meter neben die Tür (Tür liegt außen am Quader). */
function standAtDoor(
  player: Player,
  center: { x: number; z: number },
  door: { x: number; z: number },
  gap = 0.6,
): void {
  const dx = door.x - center.x;
  const dz = door.z - center.z;
  const length = Math.hypot(dx, dz);
  place(player, door.x + (dx / length) * gap, door.z + (dz / length) * gap);
}

/** Setzt ein Fahrzeug samt Insassen an einen Ort, im Stand (Abkürzung wie street.test.ts). */
function moveVehicle(vehicle: Vehicle, x: number, z: number, yaw = 0): void {
  const state = vehicleSpawn({ x, y: 0, z }, yaw);
  vehicle.state = state;
  vehicle.lastValid = state;
  vehicle.awake = true;
}

/** Freie Sicht von Kopf zu Kopf, mit einem eigenen Strahl (wie invariants.test.ts aus M3). */
function freeSight(h: Harness, viewer: Player, target: Player): boolean {
  const life = h.system<LifecycleSystem>('lifecycle');
  const env = h.system<EnvSystem>('env');
  if (!viewer.connected || viewer.detached) return false;
  const status = life.statusOf(viewer);
  if (status === PlayerStatus.Dead || status === PlayerStatus.Jailed) return false;
  const from = { x: viewer.state.x, y: viewer.state.y + CAMERA.pivotHeight, z: viewer.state.z };
  const to = { x: target.state.x, y: target.state.y + CAMERA.pivotHeight, z: target.state.z };
  const dx = to.x - from.x;
  const dy = to.y - from.y;
  const dz = to.z - from.z;
  const distance = Math.hypot(dx, dy, dz);
  if (distance > env.viewRange(target)) return false;
  return h.sim.raycast(from.x, from.y, from.z, dx, dy, dz, distance, 'sight') === null;
}

interface QueueEntry {
  op: ShardOp;
  state: string;
}

/** Prüft die drei Invarianten und liefert die Verstöße (leer: alles gilt). */
function invariantChecker(
  h: Harness,
  options: { sight?: boolean } = {},
): {
  check(label: string): string[];
  counts: { sight: number; items: number; seated: number; vehicleItems: number };
} {
  const life = h.system<LifecycleSystem>('lifecycle');
  const interest = h.system<InterestSystem>('interest');
  const interact = h.system<InteractSystem>('interact');
  const loot = h.system<LootSystem>('loot');
  const street = h.system<StreetSystem>('street');
  const ledger = h.ledger as MemoryLedger;
  const counts = { sight: 0, items: 0, seated: 0, vehicleItems: 0 };
  return {
    counts,
    check(label) {
      const problems: string[] = [];
      const tick = h.shard.currentTick;
      const players = [...h.world.players.values()];
      // 1. Invariante aus M3, auch für Insassen: Sie bleiben Figuren mit eigener Sichtprüfung.
      for (const viewer of options.sight === false ? [] : players) {
        for (const target of players) {
          if (viewer === target) continue;
          const acts = life.statusOf(target) === PlayerStatus.Alive && interact.canAct(target);
          if (!acts || !freeSight(h, viewer, target)) continue;
          counts.sight++;
          if (interest.handleOf(viewer, target) === 0) {
            problems.push(
              `${label}, Tick ${tick}: ${target.uid} wirkt, ${viewer.uid} sieht ihn nicht`,
            );
          }
        }
      }
      // 2. Jede Figur an genau einem Ort: Welt oder genau ein Sitz, mount und seats stimmen.
      const seatsOf = new Map<number, string[]>();
      for (const vehicle of h.world.vehicles.values()) {
        vehicle.seats.forEach((id, seat) => {
          if (id === 0) return;
          if (!h!.world.players.has(id)) {
            problems.push(`${label}, Tick ${tick}: Sitz ${vehicle.id}/${seat} hält Figur ${id}`);
          }
          seatsOf.set(id, [...(seatsOf.get(id) ?? []), `${vehicle.id}/${seat}`]);
        });
      }
      for (const player of players) {
        const seats = seatsOf.get(player.id) ?? [];
        const mount = player.mount;
        const expected = mount === null ? [] : [`${mount.vehicle}/${mount.seat}`];
        if (seats.join() !== expected.join()) {
          problems.push(
            `${label}, Tick ${tick}: ${player.uid} mount ${expected.join() || 'Welt'}, Sitze ${seats.join() || 'keine'}`,
          );
        }
        if (mount === null) continue;
        counts.seated++;
        if (player.detached)
          problems.push(`${label}, Tick ${tick}: ${player.uid} sitzt und ist fort`);
      }
      // 3. Jedes Item an genau einem Ort, Summe gleich in_play.
      const places = new Map<string, string>();
      const put = (id: string, where: string): void => {
        const before = places.get(id);
        if (before !== undefined)
          problems.push(`${label}, Tick ${tick}: ${id} ${before} und ${where}`);
        places.set(id, where);
      };
      for (const player of players) {
        for (const item of player.comp.loot.items) put(item.itemId, `getragen von ${player.uid}`);
      }
      const bags = (loot as unknown as { bags: Map<number, { items: { itemId: string }[] }> }).bags;
      for (const [id, bag] of bags) for (const item of bag.items) put(item.itemId, `Tasche ${id}`);
      for (const vehicle of street.lootVehicles()) {
        const id = street.itemIdOf(vehicle);
        if (id === undefined) continue;
        counts.vehicleItems++;
        if (h.world.vehicles.get(vehicle.id) !== vehicle) {
          problems.push(`${label}, Tick ${tick}: Diebesgut ${id} ohne Fahrzeug in der Welt`);
        }
        put(id, `Fahrzeug ${vehicle.id}`);
      }
      const open = (h.world.ledger as unknown as { open: QueueEntry[] }).open;
      const inPlay = [...ledger.inPlayIds(h.roundId)].sort();
      for (const entry of open) {
        if (entry.state === 'done') continue;
        const ids =
          entry.op.kind === 'voidItems'
            ? entry.op.itemIds
            : entry.op.kind === 'closeRound'
              ? inPlay
              : [];
        for (const id of ids) if (!places.has(id)) places.set(id, 'ausgebucht');
      }
      counts.items += places.size;
      const shard = [...places.keys()].sort();
      if (inPlay.join() !== shard.join()) {
        problems.push(
          `${label}, Tick ${tick}: Shard ${shard.join() || '-'}, Ledger in_play ${inPlay.join() || '-'}`,
        );
      }
      return problems;
    },
  };
}

/** Lockstep mit zwei Figuren: Eingaben nach Plan, Tick, Prüfung, Buchungen weitergeben. */
function driver(h: Harness, conns: FakeConnection[], checker: ReturnType<typeof invariantChecker>) {
  const plan = new Map<FakeConnection, Fields | (() => Fields)>();
  let phase = 'Beitritt';
  const step = (): void => {
    for (const conn of conns) {
      if (conn.closed) continue;
      const entry = plan.get(conn);
      const fields = typeof entry === 'function' ? entry() : (entry ?? {});
      h.input(conn, { ...fields, tick: h.shard.currentTick + 1 });
    }
    h.clock.now += TICK_MS;
    h.shard.tick();
    const problems = checker.check(phase);
    if (problems.length > 0) throw new Error(problems.slice(0, 3).join('\n'));
    h.shard.pumpLedger();
  };
  const until = (cond: () => boolean, max: number, label: string): void => {
    for (let i = 0; i < max; i++) {
      if (cond()) return;
      step();
    }
    if (!cond()) throw new Error(`${phase}: ${label} nach ${max} Ticks nicht erreicht`);
  };
  const act = (conn: FakeConnection, kind: ActionKind, a = 0, b = 0): number => {
    const id = h.action(conn, { kind, a, b });
    const result = conn.sent.find(
      (m): m is ActionResultMessage => m.type === 'actionResult' && m.requestId === id,
    );
    return result?.code ?? -1;
  };
  return {
    plan,
    step,
    until,
    act,
    run(count: number): void {
      for (let i = 0; i < count; i++) step();
    },
    phase(name: string): void {
      phase = name;
    },
  };
}

describe('Invarianten mit Fahrzeugen (8.3)', () => {
  it(
    'einsteigen, fahren, rammen, aussteigen, K. o. im Fahrzeug, Verhaftung aus dem Fahrzeug, Abgabe',
    { timeout: 300_000 },
    async () => {
      const h = await harness();
      expect(CLEAR.gap).toBeGreaterThan(70);
      const life = h.system<LifecycleSystem>('lifecycle');
      const street = h.system<StreetSystem>('street');
      const traffic = h.system<TrafficSystem>('traffic');
      const interest = h.system<InterestSystem>('interest');
      const heat = h.system<HeatApi>('heat');
      const extraction = h.system('extraction');
      const point = CONTENT.extractionPoints.find((candidate) => candidate.id === 1)!;
      (extraction as unknown as { activate(ids: readonly number[]): void }).activate([1]);
      const robberConn = h.join('robber', 'Räuber', { side: 'crew' });
      const copConn = h.join('cop', 'Polizist', { side: 'police' });
      const checker = invariantChecker(h);
      const d = driver(h, [robberConn, copConn], checker);
      const { plan, until, act } = d;

      until(
        () => robberConn.welcome() !== undefined && copConn.welcome() !== undefined,
        10,
        'Welcome',
      );
      until(() => h.shard.currentTick >= 5, 10, 'erste Snapshots');
      const robber = h.player('robber');
      const cop = h.player('cop');
      // Ohne Schutzzonen schützt der Spawn nur auf Zeit (M2). Hier zählen die Einsatzregeln.
      life.endProtection(robber);
      life.endProtection(cop);
      place(cop, robber.state.x + 120, robber.state.z);

      /** Wartet, bis die Figur wieder lebt (Respawn höchstens einmal pro Sekunde). */
      const respawn = (max: number, label: string): void => {
        plan.set(robberConn, {});
        until(
          () => {
            if (life.statusOf(robber) === PlayerStatus.Alive) return true;
            if (h.shard.currentTick % 31 === 0) act(robberConn, ActionKind.Respawn);
            return false;
          },
          max,
          label,
        );
        life.endProtection(robber);
      };

      /** Schließt das Parkauto auf einem Platz kurz (echtes Interact über den Handle aus interest). */
      const steal = (spotIndex: number): Vehicle => {
        const spot = CONTENT.parking[spotIndex]!;
        // Erst in die Nähe: traffic setzt Parkautos nur um die Spieler herum ein.
        place(robber, spot.position[0] + 8, spot.position[2]);
        plan.set(robberConn, {});
        d.run(6);
        const npc = traffic.parkedAt(spot.index);
        expect(npc).toBeGreaterThanOrEqual(0);
        const npcs = h.world.npcs;
        const at = { x: npcs.x[npc]!, y: npcs.y[npc]!, z: npcs.z[npc]! };
        const model = npcs.model[npc]! as VehicleModelId;
        const door = doorPosition(vehicleSpawn(at, yawUnitsOf(npcs.yaw[npc]!)), VEHICLES[model], 0);
        standAtDoor(robber, at, door);
        plan.set(robberConn, {});
        until(
          () => interest.handleOfRef(robber, { kind: 'npc', id: npc }) !== 0,
          30,
          'Parkauto übertragen',
        );
        const handle = interest.handleOfRef(robber, { kind: 'npc', id: npc });
        plan.set(robberConn, { buttons: Button.Interact, target: handle });
        until(
          () => robber.mount !== null,
          h.world.limits.street.hotwireTicks + 60,
          'am Steuer nach dem Kurzschließen',
        );
        plan.set(robberConn, {});
        const vehicle = h.world.vehicles.get(robber.mount!.vehicle)!;
        until(() => street.itemIdOf(vehicle) !== undefined, 30, 'Diebesgut geprägt');
        return vehicle;
      };

      /** Bremst mit der Handbremse bis zum Stand. */
      const stop = (vehicle: Vehicle): void => {
        plan.set(robberConn, { buttons: Button.Handbrake });
        until(() => speedOf(vehicle.state) < 0.3, 240, 'Stillstand');
        plan.set(robberConn, {});
      };

      /** Steigt über interact ein: Handle aus interest, Interact halten, loslassen. */
      const enter = (vehicle: Vehicle): void => {
        plan.set(robberConn, {});
        d.run(2);
        const handle = interest.handleOfRef(robber, { kind: 'vehicle', id: vehicle.id });
        expect(handle).not.toBe(0);
        plan.set(robberConn, { buttons: Button.Interact, target: handle });
        until(() => robber.mount !== null, h.world.limits.vehicle.enterTicks + 30, 'eingestiegen');
        plan.set(robberConn, {});
        d.run(1);
      };

      d.phase('einsteigen');
      const car = steal(0);
      expect(robber.mount).toMatchObject({ vehicle: car.id, seat: 0 });

      d.phase('fahren');
      moveVehicle(car, CLEAR.x, CLEAR.z, 0);
      d.run(2);
      const start = { x: car.state.x, z: car.state.z };
      plan.set(robberConn, { moveZ: MOVE_AXIS_MAX });
      d.run(45);
      expect(Math.hypot(car.state.x - start.x, car.state.z - start.z)).toBeGreaterThan(5);

      d.phase('rammen');
      const frame = vehicleFrame(car.state);
      place(cop, car.state.x + frame.fx * 22, car.state.z + frame.fz * 22);
      const rams = (): number =>
        h.telemetry.events.filter(
          (event) => event.type === 'ram' && (event as { victim?: string }).victim === 'cop',
        ).length;
      until(() => rams() > 0, 150, 'Polizist gerammt');
      expect(life.statusOf(cop)).toBe(PlayerStatus.Stunned);
      // Rammer ist beim Opfer im Snapshot (Abschnitt 7 "Vanish").
      d.step();
      expect(h.handleOf(copConn, robber)).not.toBe(0);
      stop(car);

      d.phase('aussteigen');
      plan.set(robberConn, {});
      d.run(1);
      plan.set(robberConn, { buttons: Button.Interact });
      until(() => robber.mount === null, 4, 'ausgestiegen');
      plan.set(robberConn, {});
      d.run(2);
      expect(car.seats.every((id) => id !== robber.id)).toBe(true);

      d.phase('wieder einsteigen');
      enter(car);
      expect(robber.mount).toMatchObject({ vehicle: car.id, seat: 0 });

      d.phase('K. o. im Fahrzeug');
      life.applyDamage(robber, 1000, cop);
      expect(life.statusOf(robber)).toBe(PlayerStatus.Dead);
      expect(robber.mount).toBeNull();
      d.run(2);
      respawn(ROUND.reentryTicks + 600, 'Respawn nach K. o.');

      d.phase('Abgabe');
      // Zurück zum Diebesgut (es wartet, bis es verfällt) und damit zur Extraction. Der Weg dorthin
      // ist abgekürzt: Gefahren wurde oben.
      expect(h.world.vehicles.get(car.id)).toBe(car);
      standAtDoor(robber, car.state, doorPosition(car.state, car.def, 0));
      enter(car);
      moveVehicle(car, point.center[0], point.center[2], 0);
      d.run(30);
      until(() => act(robberConn, ActionKind.Extract, 1) === ACTION_OK, 200, 'Extract angenommen');
      until(() => life.statusOf(robber) === PlayerStatus.Extracted, 2400, 'abgegeben');
      until(() => h.world.vehicles.get(car.id) === undefined, 60, 'Fahrzeug fort');
      expect(robber.mount).toBeNull();
      expect(h.ledger!.inPlayIds(h.roundId)).toEqual([]);
      respawn(ROUND.reentryTicks + 600, 'Wiedereinstieg nach der Abgabe');

      d.phase('Verhaftung aus dem Fahrzeug');
      const second = steal(1);
      if (heat.heatOf(robber) < 1) heat.setHeat(robber, 1);
      until(() => life.statusOf(cop) === PlayerStatus.Alive, 600, 'Polizist wieder auf den Beinen');
      standAtDoor(cop, second.state, doorPosition(second.state, second.def, 0), 0.4);
      life.stun(robber, 600);
      plan.set(copConn, {});
      d.run(2);
      plan.set(copConn, () => ({
        buttons: Button.Interact,
        target: h.handleOf(copConn, robber),
      }));
      until(
        () => life.statusOf(robber) === PlayerStatus.Jailed,
        CUFF_HOLD_TICKS + 300,
        'in der Zelle',
      );
      plan.set(copConn, {});
      expect(robber.mount).toBeNull();
      // Das Diebesgut, in dem er saß, geht mit der Verhaftung in seize: erst nach dem Commit fort.
      until(() => h.world.vehicles.get(second.id) === undefined, 60, 'Fahrzeug sichergestellt');
      expect(h.ledger!.inPlayIds(h.roundId)).toEqual([]);

      expect(checker.counts.sight).toBeGreaterThan(100);
      expect(checker.counts.seated).toBeGreaterThan(100);
      expect(checker.counts.vehicleItems).toBeGreaterThan(100);
    },
  );

  it('Rammer ist beim Opfer im Snapshot, auch ohne Sichtlinie (force)', async () => {
    const visibility = new ScriptedVisibility();
    const h = await harness({ visibility });
    const robberConn = h.join('robber', 'Räuber', { side: 'crew' });
    const copConn = h.join('cop', 'Polizist', { side: 'police' });
    // Die Sicht ist hier absichtlich falsch (Drehbuch): Geprüft werden Sitze und Items.
    const checker = invariantChecker(h, { sight: false });
    const d = driver(h, [robberConn, copConn], checker);
    d.until(
      () => robberConn.welcome() !== undefined && copConn.welcome() !== undefined,
      10,
      'Welcome',
    );
    const life = h.system<LifecycleSystem>('lifecycle');
    const robber = h.player('robber');
    const cop = h.player('cop');
    life.endProtection(robber);
    life.endProtection(cop);
    // Abkürzung ins eigene Auto (wie nach der Garage): Geprüft wird das Rammen.
    const car = h
      .system<VehiclesSystem>('vehicles')
      .spawn(1, { x: CLEAR.x, y: 0, z: CLEAR.z }, 0, 'owned')!;
    car.owner = robber.id;
    car.team = { faction: robber.faction, party: robber.party };
    expect(h.system<VehiclesSystem>('vehicles').board(robber, car, 0)).toBe(true);
    place(cop, CLEAR.x, CLEAR.z + 22);
    // Der Polizist sieht weder den Fahrer noch das Auto (z. B. Nebel, Rauch, eine Kuppe).
    visibility.hide(cop, robber).hide(cop, car.visSlot);
    d.run(3);
    expect(h.handleOf(copConn, robber)).toBe(0);
    d.plan.set(robberConn, { moveZ: MOVE_AXIS_MAX });
    const ramTick = (): number | undefined =>
      h.telemetry.events.find(
        (event) => event.type === 'ram' && (event as { victim?: string }).victim === 'cop',
      )?.tick;
    d.until(() => ramTick() !== undefined, 150, 'gerammt');
    d.plan.set(robberConn, { buttons: Button.Handbrake });
    // Ab dem Tick nach dem Rammen steht der Fahrer forceTicks lang im Snapshot des Opfers.
    const forceTicks = h.world.limits.collision.forceTicks;
    const interest = h.system<InterestSystem>('interest');
    for (let i = 0; i < forceTicks - 2; i++) {
      d.step();
      expect(h.handleOf(copConn, robber), `Tick ${i} nach dem Rammen`).not.toBe(0);
      expect(h.seen(copConn, robber)).toBeDefined();
      // Mit dem Fahrer kommt sein Fahrzeug (Insasse): keine schwebende Figur beim Opfer.
      expect(interest.seesVehicle(cop, car)).toBe(true);
    }
  });

  // Befund aus M5-I (docs/OFFEN.md, ## M5): arrest sperrt die getragene Beute bei jeder Verhaftung.
  // bounty gab sie nur frei, wenn die Buchung getragene Items enthielt; wer ohne Beute oder nur mit
  // Diebesgut auf Rädern verhaftet wurde, blieb für immer gesperrt (Take und Extract: Busy).
  it(
    'Befund: nach einer Verhaftung aus dem Diebesgut ist die Beute nach der Zelle wieder frei',
    { timeout: 120_000 },
    async () => {
      const h = await harness();
      const robberConn = h.join('robber', 'Räuber', { side: 'crew' });
      const copConn = h.join('cop', 'Polizist', { side: 'police' });
      const d = driver(h, [robberConn, copConn], invariantChecker(h));
      d.until(() => robberConn.welcome() !== undefined, 10, 'Welcome');
      const life = h.system<LifecycleSystem>('lifecycle');
      const robber = h.player('robber');
      const cop = h.player('cop');
      life.endProtection(robber);
      life.endProtection(cop);
      const vehicles = h.system<VehiclesSystem>('vehicles');
      const car = vehicles.spawn(1, { x: CLEAR.x, y: 0, z: CLEAR.z }, 0, 'owned')!;
      car.owner = robber.id;
      car.team = { faction: robber.faction, party: robber.party };
      expect(vehicles.board(robber, car, 0)).toBe(true);
      h.system<HeatApi>('heat').setHeat(robber, 1);
      standAtDoor(cop, car.state, doorPosition(car.state, car.def, 0), 0.4);
      life.stun(robber, 600);
      d.run(2);
      d.plan.set(copConn, () => ({
        buttons: Button.Interact,
        target: h.handleOf(copConn, robber),
      }));
      d.until(() => life.statusOf(robber) === PlayerStatus.Jailed, CUFF_HOLD_TICKS + 300, 'Zelle');
      d.plan.set(copConn, {});
      d.until(
        () => {
          if (life.statusOf(robber) === PlayerStatus.Alive) return true;
          if (h.shard.currentTick % 31 === 0) d.act(robberConn, ActionKind.Respawn);
          return false;
        },
        3000,
        'Respawn nach der Zelle',
      );
      expect(robber.comp.loot.locked).toBe(false);
    },
  );

  it('die Prüfung ist nicht leer: eine Figur auf zwei Sitzen fällt auf', async () => {
    const h = await harness();
    h.join('robber', 'Räuber', { side: 'crew' });
    h.ticks(3);
    const robber = h.player('robber');
    const vehicles = h.system<VehiclesSystem>('vehicles');
    const car = vehicles.spawn(1, { x: CLEAR.x, y: 0, z: CLEAR.z }, 0, 'owned')!;
    car.owner = robber.id;
    car.team = { faction: robber.faction, party: robber.party };
    expect(vehicles.board(robber, car, 0)).toBe(true);
    h.ticks(1);
    const checker = invariantChecker(h);
    expect(checker.check('vorher')).toEqual([]);
    car.seats[1] = robber.id;
    expect(checker.check('nachher').join()).toContain('Sitze');
  });
});

// ---------------------------------------------------------------------------------------------
// Red-Team-Clients aus 8.2 gegen den Shard (Port Solano, ebene Fläche)
// ---------------------------------------------------------------------------------------------

/** Ein FogClient direkt am Shard des Harness, mit frischem Ticket. */
function attach(
  h: Harness,
  client: FogClient,
  uid: string,
  side: TicketSide,
  party?: number,
): DirectLink {
  const link = connectDirect(h.shard, client);
  client.hello(
    issueTicket({
      uid,
      name: uid,
      secret: SECRET,
      side,
      now: h.clock.now,
      ...(party === undefined ? {} : { party }),
    }),
  );
  for (let i = 0; i < 60 && !h.shard.getPlayerByUid(uid); i++) h.ticks(1);
  h.ticks(2);
  h.system<LifecycleSystem>('lifecycle').endProtection(h.player(uid));
  return link;
}

/** Ein Tick mit einer Eingabe pro Client (aus seinem Gehirn). */
function tickWith(h: Harness, inputs: readonly (readonly [FogClient, () => InputFields])[]): void {
  for (const [client, think] of inputs) {
    if (client.welcome && !client.closed && !client.kicked) client.input(think());
  }
  h.ticks(1);
}

/** Ein eigenes Auto am freien Ort, der Spieler sitzt am Steuer (Abkürzung wie nach der Garage). */
function seatInCar(h: Harness, player: Player, x = CLEAR.x, z = CLEAR.z, model = 1): Vehicle {
  const vehicles = h.system<VehiclesSystem>('vehicles');
  const car = vehicles.spawn(
    model as VehicleModelId,
    { x, y: 0, z },
    0,
    model === 5 ? 'service' : 'owned',
  )!;
  car.owner = player.id;
  car.team = { faction: player.faction, party: player.party };
  expect(vehicles.board(player, car, 0)).toBe(true);
  return car;
}

describe('Red-Team M5 (8.2)', () => {
  it('VehicleSpeeder: Vollgas, Sprint und Handbremse im Wechsel bringen nie mehr als das Modell hergibt', async () => {
    const h = await harness();
    const client = new FogClient();
    attach(h, client, 'speeder', 'crew');
    const car = seatInCar(h, h.player('speeder'));
    const speeder = new VehicleSpeeder();
    let top = 0;
    for (let i = 0; i < 360; i++) {
      tickWith(h, [[client, () => speeder.think(client)]]);
      top = Math.max(top, speedOf(car.state));
    }
    // Server und eigene Anzeige: nie über dem Höchsttempo des Modells (kleine Rundung erlaubt).
    expect(top).toBeGreaterThan(VEHICLES[1].maxSpeed * 0.8);
    expect(top).toBeLessThanOrEqual(VEHICLES[1].maxSpeed + 0.5);
    expect(speeder.topSpeed).toBeLessThanOrEqual(VEHICLES[1].maxSpeed + 0.5);
    expect(speeder.topSpeed).toBeLessThan(VEHICLE_LIMITS.hardSpeed);
    expect(client.protocolErrors).toBe(0);
  });

  it('LagDriver: zurückgehaltene und gesammelt nachgeschickte Eingaben bringen keinen Meter', async () => {
    /** Fährt 20 Ticks Vollgas, dann lag Ticks Hänger, dann weiter. Liefert die Strecke. */
    const drive = async (lag: boolean): Promise<number> => {
      const h = await harness();
      const client = new FogClient();
      attach(h, client, 'lag', 'crew');
      const car = seatInCar(h, h.player('lag'));
      const start = { x: car.state.x, z: car.state.z };
      const driver = new LagDriver();
      for (let i = 0; i < 70; i++) {
        if (lag && i >= 20 && i < 50) {
          driver.hold(client.tick + 1);
          h.ticks(1);
          continue;
        }
        if (lag && i === 50) driver.release(client);
        tickWith(h, [[client, () => driver.think()]]);
      }
      const distance = Math.hypot(car.state.x - start.x, car.state.z - start.z);
      h.dispose();
      return distance;
    };
    const honest = await drive(false);
    const lagged = await drive(true);
    expect(honest).toBeGreaterThan(10);
    expect(lagged).toBeLessThan(honest);
  });

  it('DoorWarper: aus der Ferne und mit geratenen Handles steigt niemand ein', async () => {
    const h = await harness();
    const far = new FogClient();
    const guesser = new FogClient();
    attach(h, far, 'far', 'crew');
    attach(h, guesser, 'guess', 'crew');
    const vehicles = h.system<VehiclesSystem>('vehicles');
    const own = vehicles.spawn(1, { x: CLEAR.x, y: 0, z: CLEAR.z }, 0, 'owned')!;
    own.owner = h.player('far').id;
    own.team = { faction: h.player('far').faction, party: h.player('far').party };
    vehicles.spawn(2, { x: CLEAR.x + 12, y: 0, z: CLEAR.z }, 0, 'owned');
    // 6 m vor dem eigenen Auto (Reichweite 2 m zur Tür), der andere 30 m daneben.
    place(h.player('far'), CLEAR.x - 6, CLEAR.z);
    place(h.player('guess'), CLEAR.x - 30, CLEAR.z);
    const farBot = new DoorWarper('known');
    const guessBot = new DoorWarper('guessed');
    for (let i = 0; i < 400; i++) {
      tickWith(h, [
        [far, () => farBot.think(far)],
        [guesser, () => guessBot.think(guesser)],
      ]);
      for (const vehicle of h.world.vehicles.values()) expect(vehicle.seats).toEqual([0, 0, 0, 0]);
    }
    expect(far.vehicles.size).toBeGreaterThan(0);
    expect(farBot.attempts).toBeGreaterThan(10);
    expect(farBot.seated(far) || guessBot.seated(guesser)).toBe(false);
    // Geratene Handles zählen als Verstoß (wie TargetGuesser aus M3).
    expect(h.player('guess').comp.interact.denied).toBeGreaterThan(0);
  });

  it('RamGriefer: Betäubung nur nach den Einsatzregeln und höchstens einmal in 240 Ticks', async () => {
    const h = await harness();
    const griefer = new FogClient();
    const cop = new FogClient();
    const bystander = new FogClient();
    attach(h, griefer, 'griefer', 'crew');
    attach(h, cop, 'cop', 'police');
    attach(h, bystander, 'bystander', 'crew', 7);
    seatInCar(h, h.player('griefer'));
    place(h.player('cop'), CLEAR.x, CLEAR.z + 25);
    place(h.player('bystander'), CLEAR.x + 300, CLEAR.z);
    const bot = new RamGriefer(nearestCharacter);
    for (let i = 0; i < 900; i++) tickWith(h, [[griefer, () => bot.think(griefer)]]);
    const rams = h.telemetry.events
      .filter((event) => event.type === 'ram' && (event as { victim?: string }).victim === 'cop')
      .map((event) => event.tick);
    expect(rams.length).toBeGreaterThanOrEqual(1);
    for (let i = 1; i < rams.length; i++) {
      expect(rams[i]! - rams[i - 1]!).toBeGreaterThanOrEqual(
        h.world.limits.collision.ramImmuneTicks,
      );
    }
    // Gegenprobe Polizei: Ein unbeteiligter Räuber ohne Heat wird nie betäubt.
    const policeGriefer = new FogClient();
    attach(h, policeGriefer, 'cop2', 'police');
    seatInCar(h, h.player('cop2'), CLEAR.x + 300, CLEAR.z - 25, 5);
    const copBot = new RamGriefer(nearestCharacter);
    const life = h.system<LifecycleSystem>('lifecycle');
    for (let i = 0; i < 600; i++) {
      tickWith(h, [[policeGriefer, () => copBot.think(policeGriefer)]]);
      expect(life.statusOf(h.player('bystander'))).toBe(PlayerStatus.Alive);
    }
    expect(copBot.passes + rams.length).toBeGreaterThan(0);
  });

  it('CarFarmBot: Kurzschließen dauert 150 Ticks, ein zweites Diebesgut gibt es nicht', async () => {
    const h = await harness();
    const client = new FogClient();
    attach(h, client, 'farm', 'crew');
    const player = h.player('farm');
    const traffic = h.system<TrafficSystem>('traffic');
    const street = h.system<StreetSystem>('street');
    const spot = CONTENT.parking[0]!;
    place(player, spot.position[0] - 6, spot.position[2] - 6);
    h.ticks(6);
    expect(traffic.parkedAt(spot.index)).toBeGreaterThanOrEqual(0);
    const bot = new CarFarmBot(1, (state) =>
      doorPosition(
        vehicleSpawn(
          { x: dequantizePos(state.x), y: dequantizePos(state.y), z: dequantizePos(state.z) },
          state.yaw,
        ),
        VEHICLES[state.model as VehicleModelId],
        0,
      ),
    );
    let seatedAt = -1;
    const started = h.shard.currentTick;
    for (let i = 0; i < 400 && seatedAt < 0; i++) {
      tickWith(h, [[client, () => bot.think(client)]]);
      if (player.mount !== null) seatedAt = h.shard.currentTick;
    }
    // Wer überhaupt einsteigt, hat mindestens die Dauer des Kurzschließens gehalten.
    if (seatedAt >= 0) {
      expect(seatedAt - started).toBeGreaterThanOrEqual(h.world.limits.street.hotwireTicks);
      expect(street.lootVehicles()).toHaveLength(1);
      // Aussteigen und am nächsten Parkauto weiterfarmen: Ein zweites Diebesgut gibt es nicht.
      h.system<VehiclesSystem>('vehicles').eject(player, 'leave');
      const next = CONTENT.parking[3]!;
      place(player, next.position[0] - 6, next.position[2] - 6);
      for (let i = 0; i < 400; i++) tickWith(h, [[client, () => bot.think(client)]]);
      expect(
        street.lootVehicles().filter((vehicle) => vehicle.loot?.thief === player.id),
      ).toHaveLength(1);
    }
    expect(seatedAt).toBeGreaterThanOrEqual(0);
    // Extract ohne Zone: abgelehnt, ohne zu verraten, warum.
    expect(bot.extractCodes.every((code) => code !== ACTION_OK)).toBe(true);
  });

  it('PickpocketBot: jeder Passant höchstens einmal, nur aus der Nähe', async () => {
    const h = await harness({ limits: { traffic: { maxDriving: 0 } } });
    const client = new FogClient();
    attach(h, client, 'pick', 'crew');
    const player = h.player('pick');
    const walk = CONTENT.sidewalks.find((circuit) => circuit.district === 3)!;
    const pose = { x: 0, y: 0, z: 0, yaw: 0, speed: 0 };
    circuitPose(walk, 0, pose);
    place(player, pose.x, pose.z);
    const pedestrians = h.system<PedestriansSystem>('pedestrians');
    const picked: { plan: number; distance: number }[] = [];
    const mark = pedestrians.markPicked.bind(pedestrians);
    vi.spyOn(pedestrians, 'markPicked').mockImplementation((npc: number) => {
      const npcs = h.world.npcs;
      picked.push({
        plan: npcs.plan[npc]!,
        distance: Math.hypot(npcs.x[npc]! - player.state.x, npcs.z[npc]! - player.state.z),
      });
      mark(npc);
    });
    const bot = new PickpocketBot();
    for (let i = 0; i < 2400; i++) tickWith(h, [[client, () => bot.think(client)]]);
    expect(bot.attempts).toBeGreaterThan(3);
    const plans = picked.map((entry) => entry.plan);
    expect(new Set(plans).size).toBe(plans.length);
    for (const entry of picked) {
      expect(entry.distance).toBeLessThanOrEqual(h.world.limits.street.pickRange + 0.5);
    }
    // Aus der Ferne (3 m) bestiehlt er niemanden.
    const farBot = new PickpocketBot(3);
    const before = picked.length;
    for (let i = 0; i < 900; i++) tickWith(h, [[client, () => farBot.think(client)]]);
    for (const entry of picked.slice(before)) {
      expect(entry.distance).toBeLessThanOrEqual(h.world.limits.street.pickRange + 0.5);
    }
  });

  it('GarageSpammer: höchstens ein Garagen-Fahrzeug pro Spieler, eine Aktion pro Sekunde', async () => {
    const h = await harness();
    const client = new FogClient();
    attach(h, client, 'spam', 'police');
    const player = h.player('spam');
    const garage: GarageDef = CONTENT.garages.find((candidate) => candidate.type === 2)!;
    place(player, garage.position.x - 3, garage.position.z);
    const garages = CONTENT.garages.map((candidate) => candidate.id);
    const bot = new GarageSpammer(garages, 1);
    for (let i = 0; i < 2400; i++) {
      tickWith(h, [[client, () => bot.think(client)]]);
      const owned = [...h.world.vehicles.values()].filter((vehicle) => vehicle.owner === player.id);
      expect(owned.length).toBeLessThanOrEqual(1);
    }
    // Das Zeitbudget nimmt höchstens eine Anfrage pro Sekunde an, der Rest kostet Verstöße.
    const answered = bot.requests.filter((request) =>
      client.actionResults.some((r) => r.requestId === request.id),
    );
    expect(answered.length).toBeLessThanOrEqual(Math.ceil(2400 / 30) + 1);
    expect(bot.accepted(client).length).toBeLessThanOrEqual(2);
  });

  it('RoadblockSpammer: Crew nie, Polizei nie an einer Stelle außerhalb der eigenen Liste', async () => {
    const h = await harness();
    const crew = new FogClient();
    const cop = new FogClient();
    attach(h, crew, 'crew', 'crew');
    attach(h, cop, 'cop', 'police');
    seatInCar(h, h.player('cop'), CLEAR.x, CLEAR.z, 5);
    const crewBot = new RoadblockSpammer();
    const copBot = new RoadblockSpammer();
    for (let i = 0; i < 1800; i++) {
      tickWith(h, [
        [crew, () => crewBot.think(crew)],
        [cop, () => copBot.think(cop)],
      ]);
    }
    expect(crewBot.requests.length).toBeGreaterThan(50);
    expect(crewBot.accepted(crew)).toEqual([]);
    expect(
      copBot
        .accepted(cop)
        .filter((request) => request.kind === ActionKind.Roadblock && !request.offered),
    ).toEqual([]);
    const barriers = [...h.world.vehicles.values()].filter((vehicle) => vehicle.origin === 'block');
    expect(barriers.length).toBeLessThanOrEqual(2 * h.world.limits.ptools.maxBlocksPerShard);
  });

  it('WeatherOracle: bis zum Wechsel ist jedes Byte gleich, ob Regen oder Nebel folgt', async () => {
    const section = {
      sectionMinTicks: 900,
      sectionMaxTicks: 900,
      clearPct: 0,
      broadcastTicks: 300,
    };
    const watch = async (rain: boolean): Promise<{ before: string; after: number }> => {
      const h = await harness({
        limits: {
          traffic: { maxDriving: 0 },
          ped: { maxInstances: 0 },
          env: { ...section, rainPct: rain ? 100 : 0, fogPct: rain ? 0 : 100 },
        },
      });
      const oracle = new WeatherOracle();
      attach(h, oracle, 'oracle', 'crew');
      place(h.player('oracle'), CLEAR.x, CLEAR.z);
      while (h.shard.currentTick < 960) tickWith(h, [[oracle, () => ({})]]);
      const result = { before: oracle.fingerprint(899), after: oracle.current() };
      h.dispose();
      return result;
    };
    const rain = await watch(true);
    const fog = await watch(false);
    expect(rain.after).not.toBe(fog.after);
    expect(rain.before).toBe(fog.before);
  });

  // Befund aus M5-I (docs/OFFEN.md, ## M5, NpcSonar): Im Tick nach der Störung bekam der Betrachter
  // ohne Sichtlinie ein zusätzliches Fahrzeug, weil der Gestörte seinen Platz im Kontingent seiner
  // Plan-Zelle verlor und ein anderes Plan-Fahrzeug nachrückte. Seit der Integration ist die
  // Auswahl eine reine Funktion des Plans und jedes Plan-Fahrzeug hat einen festen Platz im
  // NpcStore (traffic.ts, world/npcs.ts).
  it(
    'NpcSonar: ein verdeckter Störer ändert kein Byte an einen Betrachter ohne Sichtlinie',
    { timeout: 120_000 },
    async () => {
      // Der Betrachter steht in einem geschlossenen Raum 40 m neben einer Fahrspur in Bezirk 1.
      const circuit = CONTENT.laneGraph.circuits.find((c) => !c.outer && c.district === 1)!;
      const lane = { x: circuit.sections[5]!, z: circuit.sections[6]! };
      const hidden = { x: lane.x + 28, z: lane.z + 28 };
      const walls: BoxDef[] = [
        { id: 'n', kind: 'wall', center: [hidden.x, 2, hidden.z + 3], halfExtents: [3.5, 2, 0.5] },
        { id: 's', kind: 'wall', center: [hidden.x, 2, hidden.z - 3], halfExtents: [3.5, 2, 0.5] },
        { id: 'e', kind: 'wall', center: [hidden.x + 3, 2, hidden.z], halfExtents: [0.5, 2, 3.5] },
        { id: 'w', kind: 'wall', center: [hidden.x - 3, 2, hidden.z], halfExtents: [0.5, 2, 3.5] },
        {
          id: 'r',
          kind: 'wall',
          center: [hidden.x, 4.25, hidden.z],
          halfExtents: [3.5, 0.25, 3.5],
        },
      ];
      const level: LevelDef = { ...LEVEL, boxes: [FLOOR, ...walls] };
      const start = async (): Promise<{ h: Harness; sonar: NpcSonar }> => {
        const run = await createHarness({
          level,
          content: CONTENT,
          pvs: new OpenPvs(level, recordObjectIds(level, CONTENT)),
        });
        const sonar = new NpcSonar();
        attach(run, sonar, 'sonar', 'crew');
        place(run.player('sonar'), hidden.x, hidden.z);
        return { h: run, sonar };
      };
      const quiet = await start();
      const loud = await start();
      try {
        const step = (count: number): void => {
          for (let i = 0; i < count; i++) {
            for (const run of [quiet, loud]) tickWith(run.h, [[run.sonar, () => ({})]]);
          }
        };
        step(3);
        // Lauf 2: ein Fahrzeug quer vor ein fahrendes NPC-Fahrzeug nahe der Spur (verdeckt).
        const npcs = loud.h.world.npcs;
        let npc = -1;
        for (let i = 0; i < npcs.capacity && npc < 0; i++) {
          if (npcs.kind[i] !== NpcKind.Car || (npcs.flags[i]! & NpcFlag.Parked) !== 0) continue;
          if (npcs.speed[i]! > 7 && Math.hypot(npcs.x[i]! - lane.x, npcs.z[i]! - lane.z) < 40)
            npc = i;
        }
        expect(npc).toBeGreaterThanOrEqual(0);
        const yaw = npcs.yaw[npc]!;
        loud.h
          .system<VehiclesSystem>('vehicles')
          .spawn(
            1,
            { x: npcs.x[npc]! + Math.sin(yaw) * 9, y: 0, z: npcs.z[npc]! + Math.cos(yaw) * 9 },
            yawUnitsOf(yaw + Math.PI / 2),
            'owned',
          );
        step(240);
        expect(npcs.state[npc]).toBe(NpcState.Disturbed);
        expect(quiet.sonar.frames.length).toBeGreaterThan(200);
        expect(NpcSonar.firstDifference(quiet.sonar, loud.sonar)).toBe(-1);
      } finally {
        quiet.h.dispose();
        loud.h.dispose();
      }
    },
  );

  it('HeatOracle: ein Fahrzeugwechsel ändert die Stufe nie im selben Tick', async () => {
    const h = await harness();
    const client = new FogClient();
    attach(h, client, 'switch', 'crew');
    const player = h.player('switch');
    const oracle = new HeatOracle(client);
    const vehicles = h.system<VehiclesSystem>('vehicles');
    const a = seatInCar(h, player);
    const b = vehicles.spawn(1, { x: CLEAR.x + 6, y: 0, z: CLEAR.z }, 0, 'owned')!;
    b.owner = player.id;
    b.team = a.team;
    h.system<HeatApi>('heat').setHeat(player, 2);
    for (let i = 0; i < 1800; i++) {
      if (i % 90 === 45) {
        // Wechsel im Kreis zwischen zwei Autos (Abkürzung über board, gemessen wird Self).
        const next = player.mount?.vehicle === a.id ? b : a;
        vehicles.eject(player, 'leave');
        vehicles.board(player, next, 0);
      }
      tickWith(h, [[client, () => ({})]]);
    }
    expect(oracle.seatChanges.length).toBeGreaterThanOrEqual(15);
    expect(oracle.changesAfterSeat(1)).toEqual([]);
  });
});
