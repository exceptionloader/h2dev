/**
 * System ptools (docs/design/M5.md 4.7, Prompt 8.5): Sirene, Stellen für Straßensperren,
 * Straßensperre und Nagelgurt. Jede Grenze, die ein Client missbrauchen könnte, hat hier einen
 * Angriff: Rolle und Rang, Stellen nur aus der eigenen Liste, Abklingzeiten, Zahl pro Polizist
 * und Shard, Platz, Fahrspur, 50-m-Regel, Sicht, Dauer, und wen ein Gurt trifft.
 *
 * Port Solano ist hier eine ebene Fläche mit eigenen Stellen und Fahrspuren abseits der Stadt.
 * Wachen und Extraction-Punkte kommen aus den echten Daten, Spawns aus dem Graybox-Level. Ohne
 * NPC-Verkehr: Ein zufällig vorbeifahrendes NPC-Fahrzeug würde Platzprüfungen stören.
 */
import { GRAYBOX_LEVEL, type BoxDef, type LevelDef } from '@heatrush/content';
import {
  ACTION_OK,
  ActionError,
  ActionKind,
  CrimeKind,
  MAX_POLICE_SITES,
  SPIKE_ID_BASE,
  SPIKE_ID_COUNT,
  SoundKind,
  TICK_RATE,
  KickReason,
  type ActionMessage,
  type InputMessage,
  type SelfState,
} from '@heatrush/protocol';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { LaneSegment } from '../src/content/plan/lanes';
import type { RoadblockSite } from '../src/content/plan/sites';
import { PORTSOLANO_SERVER, type PortSolanoServerDef } from '../src/content/portsolano.server';
import { DEFAULT_LIMITS } from '../src/limits';
import type { SoundSystem, SpikeObject } from '../src/systems/api';
import type { DispatchSystem } from '../src/systems/dispatch';
import type { HeatSystem } from '../src/systems/heat';
import {
  SPIKE_PICKUP_RANGE,
  SPIKE_PICKUP_TICKS,
  type PtoolsSystem,
} from '../src/systems/policetools';
import type { VehiclesSystem } from '../src/systems/vehicles';
import { recordObjectIds } from '../src/visibility/pvs';
import { OpenPvs } from '../src/visibility/types';
import type { LimitOverrides } from '../src/index';
import { NpcKind } from '../src/world/npcs';
import type { Player } from '../src/world/player';
import type { Vehicle } from '../src/world/vehicle';
import { createHarness, type FakeConnection, type Harness, type JoinOptions } from './helpers';

type Fields = Partial<Omit<InputMessage, 'type' | 'tick'>>;

/** Mitte des Testgebiets: weit weg von Wachen, Spawns und Extraction-Punkten. */
const C = { x: 1150, z: 1150 };
/** Richtung der Straße einer Stelle: 0 Nord-Süd, π/2 Ost-West. */
const NS = 0;
const EW = Math.PI / 2;
/** Q16-Richtungen der Figur: Nord (+z), Ost (+x). */
const NORTH = 0;
const EAST = 16384;

function site(id: number, x: number, z: number, yaw: number): RoadblockSite {
  return { id, position: [x, 0, z], yaw, halfWidth: 5.5, district: 1 };
}

const SITES: RoadblockSite[] = [
  site(1, C.x, C.z - 50, NS),
  site(2, C.x, C.z + 60, NS),
  site(3, C.x - 70, C.z, EW),
  site(4, C.x + 80, C.z, EW),
  site(5, C.x, C.z + 95, NS),
  site(6, C.x, C.z + 390, NS),
  site(7, C.x, C.z + 415, NS),
  // 32 m von der Wache am Hauptquartier (0, 15) und nahe den Graybox-Spawns: nie gültig.
  site(8, 20, 40, NS),
  // 25 m vom Extraction-Punkt (700, -305): nie gültig, auch nicht für einen Polizisten daneben.
  site(9, 720, -290, NS),
  site(10, C.x - 100, C.z, EW),
  site(11, C.x + 120, C.z, EW),
  site(12, 370, -60, NS),
];

/** Fahrspuren: eine freie nach Norden, eine hinter einer Wand, eine an der Wache. */
const LANE_X = C.x + 2;
const WALL_LANE_X = C.x - 50;
const WALL_Z = C.z + 201;
const LANES: LaneSegment[] = [
  { x0: LANE_X, z0: C.z + 100, x1: LANE_X, z1: C.z + 300, yaw: 0, circuit: 0 },
  { x0: WALL_LANE_X, z0: C.z + 100, x1: WALL_LANE_X, z1: C.z + 300, yaw: 0, circuit: 0 },
  { x0: 30, z0: 0, x1: 30, z1: 100, yaw: 0, circuit: 0 },
];

const FLOOR: BoxDef = {
  id: 'floor',
  kind: 'ground',
  center: [250, -1, 250],
  halfExtents: [1450, 1, 1450],
};
/** Wand quer über die zweite Spur: 2 m hoch, 20 cm dick. */
const WALL: BoxDef = {
  id: 'wall',
  kind: 'wall',
  center: [WALL_LANE_X, 1, WALL_Z],
  halfExtents: [4, 1, 0.1],
};
const LEVEL: LevelDef = {
  ...GRAYBOX_LEVEL,
  boxes: [FLOOR, WALL],
  bounds: { center: [250, 40, 250], halfExtents: [1450, 80, 1450] },
  safeZones: [],
};
const CONTENT: PortSolanoServerDef = {
  ...PORTSOLANO_SERVER,
  cameras: [],
  crimeTargets: [],
  garages: [],
  roadblockSites: SITES,
  laneGraph: { circuits: PORTSOLANO_SERVER.laneGraph.circuits, segments: LANES },
};

interface Member {
  conn: FakeConnection;
  player: Player;
  /** Blickrichtung in Q16, die der Test in jeder Eingabe schickt. */
  yaw: number;
}

interface Rig {
  h: Harness;
  ptools: PtoolsSystem;
  vehicles: VehiclesSystem;
  dispatch: DispatchSystem;
  heat: HeatSystem;
  members: Member[];
  run(count: number, fields?: (member: Member) => Fields): void;
  join(uid: string, side?: 'crew' | 'police'): Member;
}

const harnesses: Harness[] = [];
afterEach(() => {
  for (const h of harnesses.splice(0)) h.dispose();
  vi.restoreAllMocks();
});

async function rig(limits: LimitOverrides = {}): Promise<Rig> {
  const h = await createHarness({
    level: LEVEL,
    content: CONTENT,
    pvs: new OpenPvs(LEVEL, recordObjectIds(LEVEL, CONTENT)),
    visible: () => true,
    limits: {
      ...limits,
      traffic: { maxDriving: 0, maxParked: 0, ...limits.traffic },
      // Die Aktionsrate (1 pro Sekunde und Art) prüft der Shard in eigenen Tests. Hier folgen
      // Angriffe dicht aufeinander, jeder soll eine Antwort bekommen.
      actionRates: { vehiclePerSecond: 1000, ...limits.actionRates },
    },
  });
  harnesses.push(h);
  const members: Member[] = [];
  return {
    h,
    ptools: h.system<PtoolsSystem>('ptools'),
    vehicles: h.system<VehiclesSystem>('vehicles'),
    dispatch: h.system<DispatchSystem>('dispatch'),
    heat: h.system<HeatSystem>('heat'),
    members,
    run(count, fields) {
      h.ticks(count, () => {
        for (const m of members) {
          if (!m.conn.closed) h.input(m.conn, { yaw: m.yaw, ...fields?.(m) });
        }
      });
    },
    join(uid, side = 'police') {
      const conn = enter(h, uid, { side });
      const member = { conn, player: h.player(uid), yaw: NORTH };
      members.push(member);
      return member;
    },
  };
}

/**
 * Meldet an und wartet, bis die Figur in der Welt steht: Seit M4 entsteht sie erst nach dem
 * Commit der Buchung enter (docs/design/M4.md 4.1), also frühestens im nächsten Tick.
 */
function enter(h: Harness, uid: string, options: JoinOptions = {}): FakeConnection {
  const conn = h.join(uid, uid, options);
  for (let i = 0; i < 10 && conn.welcome() === undefined && !conn.closed; i++) h.ticks(1);
  if (conn.welcome() === undefined) throw new Error(`Beitritt von ${uid} kam nicht durch`);
  return conn;
}

function stand(member: Member, x: number, z: number, yaw = NORTH): void {
  member.player.state = { x, y: 0.05, z, vx: 0, vy: 0, vz: 0, flags: 0 };
  member.player.yaw = yaw;
  member.yaw = yaw;
}

function car(r: Rig, model: 1 | 2 | 5, x: number, z: number, origin: Vehicle['origin']): Vehicle {
  const vehicle = r.vehicles.spawn(model, { x, y: 0, z }, 0, origin);
  if (!vehicle) throw new Error('Kein Platz für das Fahrzeug');
  return vehicle;
}

/** Setzt den Polizisten ans Steuer eines Dienstwagens bei (x, z). */
function patrol(r: Rig, cop: Member, x = C.x, z = C.z): Vehicle {
  const vehicle = car(r, 5, x, z, 'service');
  expect(r.vehicles.board(cop.player, vehicle, 0)).toBe(true);
  return vehicle;
}

/** Ein Einsatz gegen Räuber mit dieser Stufe. Die Polizisten im Testgebiet sind die nächsten. */
function wanted(r: Rig, level: number, count = 1): Player[] {
  const robbers: Player[] = [];
  const first = r.members.length;
  for (let i = 0; i < count; i++) {
    const robber = r.join(`robber${first + i}`, 'crew');
    stand(robber, C.x + 30 + i * 2, C.z - 30);
    r.heat.setHeat(robber.player, level);
    robbers.push(robber.player);
  }
  r.dispatch.report(CrimeKind.Kiosk, { x: C.x + 30, y: 0, z: C.z - 30 }, robbers);
  return robbers;
}

function act(member: Member, h: Harness, kind: ActionKind, a = 0, b = 0): number {
  const id = h.action(member.conn, { kind, a, b });
  const result = member.conn.actionResults().find((m) => m.requestId === id);
  if (!result) throw new Error('Keine Antwort');
  return result.code;
}

/**
 * Ruft ptools direkt auf, ohne Codec: Werte außerhalb des Protokolls beendet schon der Codec mit
 * einem Protokollfehler (isValidActionParams). ptools prüft sie trotzdem selbst.
 */
function direct(r: Rig, member: Member, kind: ActionKind, a: number, b = 0): number {
  const message = { type: 'action', requestId: 1, kind, a, b } as ActionMessage;
  return r.ptools.onAction(member.player, message);
}

/** Werte außerhalb des Protokolls: Rauswurf mit Protokollfehler, keine Antwort. */
function expectProtocolKick(r: Rig, member: Member, kind: ActionKind, a: number, b = 0): void {
  r.h.action(member.conn, { kind, a, b });
  expect(member.conn.kick()?.reason).toBe(KickReason.ProtocolError);
}

function siteIds(member: Member): number[] {
  return member.player.comp.ptools.police.sites.map((entry) => entry.id);
}

function telemetryOf(h: Harness, type: string): Record<string, unknown>[] {
  return h.telemetry.events.filter((event) => event.type === type) as unknown as Record<
    string,
    unknown
  >[];
}

function stripsOf(r: Rig, member: Member): SpikeObject[] {
  return r.ptools.strips().filter((strip) => strip.owner === member.player.id);
}

// ---------------------------------------------------------------------------

describe('ptools: Rolle und Rang (4.7 "Rolle")', () => {
  it('Räuber bekommen für jede Aktion Denied, sie haben kein Self.Police', async () => {
    const r = await rig();
    const robber = r.join('r', 'crew');
    stand(robber, LANE_X, C.z + 150);
    expect(act(robber, r.h, ActionKind.Siren, 1)).toBe(ActionError.Denied);
    expect(act(robber, r.h, ActionKind.Roadblock, 1)).toBe(ActionError.Denied);
    expect(act(robber, r.h, ActionKind.SpikeStrip, 0)).toBe(ActionError.Denied);
    expect(act(robber, r.h, ActionKind.SpikeStrip, 1)).toBe(ActionError.Denied);
    // Auch im Dienstwagen: Die Rolle kommt nur aus der Sitzung.
    const vehicle = car(r, 5, C.x, C.z, 'service');
    expect(r.vehicles.board(robber.player, vehicle, 0)).toBe(true);
    expect(act(robber, r.h, ActionKind.Siren, 1)).toBe(ActionError.Denied);
    expect(vehicle.siren).toBe(false);
    const out = {} as SelfState;
    r.ptools.writeSelf(robber.player, out);
    expect(out.police).toBeUndefined();
    expect(r.ptools.strips()).toEqual([]);
  });

  it('mit minRank 1 hat bis M6 niemand den Rang: Sperre und Gurt Denied, Sirene geht', async () => {
    const r = await rig({ ptools: { minRank: 1 } });
    expect(DEFAULT_LIMITS.ptools.minRank).toBe(0);
    const cop = r.join('c');
    const walker = r.join('w');
    patrol(r, cop);
    wanted(r, 4);
    stand(walker, LANE_X, C.z + 150);
    r.run(DEFAULT_LIMITS.ptools.siteRefreshTicks + 1);
    expect(siteIds(cop)).toEqual([]);
    expect(act(cop, r.h, ActionKind.Roadblock, 1)).toBe(ActionError.Denied);
    expect(act(walker, r.h, ActionKind.SpikeStrip, 0)).toBe(ActionError.Denied);
    expect(act(cop, r.h, ActionKind.Siren, 1)).toBe(ACTION_OK);
  });
});

describe('ptools: Sirene (4.7 "Sirene")', () => {
  it('nur der Fahrer eines Dienstwagens, a 0 oder 1, b 0', async () => {
    const r = await rig();
    const driver = r.join('d');
    const rider = r.join('m');
    const walker = r.join('w');
    stand(walker, C.x + 20, C.z);
    const service = patrol(r, driver);
    expect(r.vehicles.board(rider.player, service, 1)).toBe(true);
    // Zu Fuß und auf dem Beifahrersitz: falscher Zustand.
    expect(act(walker, r.h, ActionKind.Siren, 1)).toBe(ActionError.InvalidState);
    expect(act(rider, r.h, ActionKind.Siren, 1)).toBe(ActionError.InvalidState);
    // Werte außerhalb.
    expect(direct(r, driver, ActionKind.Siren, 2)).toBe(ActionError.Denied);
    expect(direct(r, driver, ActionKind.Siren, 1, 1)).toBe(ActionError.Denied);
    expect(direct(r, driver, ActionKind.Siren, Number.NaN)).toBe(ActionError.Denied);
    expect(service.siren).toBe(false);
    // Ein Polizist am Steuer eines anderen Fahrzeugs: kein Dienstwagen, keine Sirene.
    const other = r.join('o');
    const sedan = car(r, 2, C.x + 30, C.z, 'owned');
    expect(r.vehicles.board(other.player, sedan, 0)).toBe(true);
    expect(act(other, r.h, ActionKind.Siren, 1)).toBe(ActionError.Denied);
    expect(sedan.siren).toBe(false);

    const sound = r.h.system<SoundSystem>('sound');
    const loop = vi.spyOn(sound, 'loop');
    expect(act(driver, r.h, ActionKind.Siren, 1)).toBe(ACTION_OK);
    expect(service.siren).toBe(true);
    const out = { siren: false } as Parameters<PtoolsSystem['writeVehicle']>[2];
    r.ptools.writeVehicle(walker.player, service, out);
    expect(out.siren).toBe(true);
    r.run(5);
    const sirenLoops = loop.mock.calls.filter(
      ([v, kind]) => v === service && kind === SoundKind.Siren,
    );
    expect(sirenLoops.length).toBe(5);
    expect(act(driver, r.h, ActionKind.Siren, 0)).toBe(ACTION_OK);
    expect(service.siren).toBe(false);
    loop.mockClear();
    r.run(3);
    expect(loop.mock.calls.filter(([, kind]) => kind === SoundKind.Siren)).toEqual([]);
    expectProtocolKick(r, driver, ActionKind.Siren, 2);
  });

  it('ein Wrack verstummt', async () => {
    const r = await rig();
    const driver = r.join('d');
    const service = patrol(r, driver);
    expect(act(driver, r.h, ActionKind.Siren, 1)).toBe(ACTION_OK);
    service.health = 0;
    r.run(2);
    expect(service.siren).toBe(false);
  });
});

describe('ptools: Stellen für Sperren (4.7 "Stellen")', () => {
  it('nur für den Fahrer eines Dienstwagens mit Zuteilung zu einem Einsatz ab Heat 3', async () => {
    const r = await rig();
    const cop = r.join('c');
    const refresh = r.h.world.limits.ptools.siteRefreshTicks;
    expect(refresh).toBe(30);
    // Zu Fuß, ohne Einsatz: keine Stellen.
    stand(cop, C.x, C.z);
    r.run(refresh + 1);
    expect(siteIds(cop)).toEqual([]);
    // Am Steuer, aber ohne Einsatz.
    const service = patrol(r, cop);
    r.run(refresh + 1);
    expect(siteIds(cop)).toEqual([]);
    // Einsatz mit Heat 2: noch nicht.
    const [robber] = wanted(r, 2);
    expect(r.dispatch.incidentOf(cop.player)).not.toBe(0);
    r.run(refresh + 1);
    expect(siteIds(cop)).toEqual([]);
    // Heat 3: die 4 nächsten gültigen Stellen, die nächste zuerst.
    r.heat.setHeat(robber!, 3);
    r.run(refresh + 1);
    expect(siteIds(cop)).toEqual([1, 2, 3, 4]);
    expect(MAX_POLICE_SITES).toBe(4);
    // Auf der Leitung halbe Meter und die Richtung in 256 Schritten.
    expect(cop.player.comp.ptools.police.sites[0]).toEqual({
      id: 1,
      x: C.x * 2,
      z: (C.z - 50) * 2,
      yaw: 0,
    });
    expect(cop.player.comp.ptools.police.sites[2]).toMatchObject({ id: 3, yaw: 64 });
    // Aussteigen, Beifahrer: wieder keine.
    r.vehicles.eject(cop.player, 'leave');
    r.run(refresh + 1);
    expect(siteIds(cop)).toEqual([]);
    expect(r.vehicles.board(cop.player, service, 1)).toBe(true);
    r.run(refresh + 1);
    expect(siteIds(cop)).toEqual([]);
  });

  it('höchstens 400 m weit, nie näher als 50 m an Wachen, Spawns und Extraction-Punkten', async () => {
    const r = await rig();
    expect(r.h.world.limits.ptools.siteRange).toBe(400);
    expect(r.h.world.limits.ptools.siteClearance).toBe(50);
    const north = r.join('n');
    const south = r.join('s');
    // Bei (C.x, C.z + 480): Stelle 7 in 65 m, 6 in 90 m, 5 in 385 m, 2 schon in 420 m.
    patrol(r, north, C.x, C.z + 480);
    // Zwischen Hauptquartier und Extraction-Punkt: 8 und 9 liegen in Reichweite, sind aber zu nah
    // an Wache und Punkt. Nur 12 bleibt.
    patrol(r, south, 370, -120);
    wanted(r, 5);
    r.run(31);
    expect(r.dispatch.incidentOf(north.player)).not.toBe(0);
    expect(r.dispatch.incidentOf(south.player)).not.toBe(0);
    expect(siteIds(north)).toEqual([7, 6, 5]);
    expect(siteIds(south)).toEqual([12]);
    // Eine Stelle, die der Server nicht genannt hat, lässt sich nicht anfordern.
    for (const id of [8, 9, 1, 500]) {
      expect(act(south, r.h, ActionKind.Roadblock, id)).toBe(ActionError.Denied);
    }
    expect(r.ptools.blockCount).toBe(0);
  });

  it('Self.Police wird nur bei einer Änderung ersetzt, Abklingzeiten in vollen Sekunden', async () => {
    const r = await rig();
    const cop = r.join('c');
    patrol(r, cop);
    wanted(r, 3);
    r.run(31);
    const before = cop.player.comp.ptools.police;
    r.run(90);
    expect(cop.player.comp.ptools.police).toBe(before);
    expect(act(cop, r.h, ActionKind.Roadblock, 1)).toBe(ACTION_OK);
    const seen = new Set<object>();
    const cds = new Set<number>();
    for (let i = 0; i < 90; i++) {
      r.run(1);
      seen.add(cop.player.comp.ptools.police);
      cds.add(cop.player.comp.ptools.police.blockCd);
    }
    // Einmal pro Sekunde ein neuer Wert, nicht in jedem Tick.
    expect(seen.size).toBeLessThanOrEqual(6);
    for (const cd of cds) expect(cd % TICK_RATE).toBe(0);
    expect(cop.player.comp.ptools.police).toMatchObject({ block: 1, strips: 0 });
    expect(siteIds(cop)).not.toContain(1);
  });
});

describe('ptools: Straßensperre (4.7 "Straßensperre")', () => {
  async function ready(limits: LimitOverrides = {}): Promise<{ r: Rig; cop: Member }> {
    const r = await rig(limits);
    const cop = r.join('c');
    patrol(r, cop);
    wanted(r, 3);
    r.run(31);
    expect(siteIds(cop)).toEqual([1, 2, 3, 4]);
    return { r, cop };
  }

  it('`siteId` außerhalb der eigenen Liste, ungültige Werte, falscher Zustand', async () => {
    const { r, cop } = await ready();
    for (const id of [0, -1, 1024, 70_000, 1.5, Number.NaN, Infinity]) {
      expect(direct(r, cop, ActionKind.Roadblock, id)).toBe(ActionError.Denied);
    }
    expect(direct(r, cop, ActionKind.Roadblock, 1, 1)).toBe(ActionError.Denied);
    // In der Liste, aber nicht genannt: 5 ist gültig, gehört aber nicht zu seinen 4 nächsten.
    expect(act(cop, r.h, ActionKind.Roadblock, 5)).toBe(ActionError.Denied);
    // Zu Fuß: falscher Zustand.
    r.vehicles.eject(cop.player, 'leave');
    expect(act(cop, r.h, ActionKind.Roadblock, 1)).toBe(ActionError.InvalidState);
    expect(r.ptools.blockCount).toBe(0);
    expectProtocolKick(r, cop, ActionKind.Roadblock, 0);
  });

  it('nach 150 Ticks zwei Absperrungen quer über die Straße, Dauer 3.600 Ticks', async () => {
    const { r, cop } = await ready();
    const limits = r.h.world.limits.ptools;
    expect(limits.blockDelayTicks).toBe(150);
    expect(limits.blockTicks).toBe(3600);
    expect(act(cop, r.h, ActionKind.Roadblock, 1)).toBe(ACTION_OK);
    expect(cop.player.comp.ptools.block).not.toBe(0);
    r.run(limits.blockDelayTicks - 1);
    expect(r.ptools.barriersAt(1)).toEqual([]);
    r.run(1);
    const barriers = r.ptools.barriersAt(1);
    expect(barriers).toHaveLength(2);
    for (const barrier of barriers) {
      expect(barrier.def.id).toBe(7);
      expect(barrier.origin).toBe('block');
      expect(barrier.locked).toBe(true);
      // Die Straße läuft Nord-Süd: Die Absperrungen stehen in einer Reihe von West nach Ost.
      expect(barrier.state.z).toBeCloseTo(C.z - 50, 3);
    }
    const xs = barriers.map((b) => b.state.x).sort((a, b) => a - b);
    expect(xs[0]).toBeCloseTo(C.x - 2.4, 3);
    expect(xs[1]).toBeCloseTo(C.x + 2.4, 3);
    // Niemand steigt in eine Absperrung.
    const crew = r.join('k', 'crew');
    expect(r.vehicles.board(crew.player, barriers[0]!, 0)).toBe(false);
    expect(telemetryOf(r.h, 'roadblock').map((e) => e.state)).toEqual(['requested', 'placed']);
    r.run(limits.blockTicks - 1);
    expect(r.ptools.barriersAt(1)).toHaveLength(2);
    r.run(1);
    expect(r.ptools.barriersAt(1)).toEqual([]);
    for (const barrier of barriers) expect(r.h.world.vehicles.has(barrier.id)).toBe(false);
    expect(cop.player.comp.ptools.block).toBe(0);
    expect(telemetryOf(r.h, 'roadblock').at(-1)).toMatchObject({
      uid: 'c',
      site: 1,
      state: 'ended',
    });
  });

  it('eine Sperre pro Polizist, 2.700 Ticks Abklingzeit ab der Anforderung', async () => {
    const { r, cop } = await ready();
    const limits = r.h.world.limits.ptools;
    expect(limits.blockCooldownTicks).toBe(2700);
    expect(act(cop, r.h, ActionKind.Roadblock, 1)).toBe(ACTION_OK);
    expect(act(cop, r.h, ActionKind.Roadblock, 2)).toBe(ActionError.Cooldown);
    r.run(limits.blockCooldownTicks - 1);
    expect(act(cop, r.h, ActionKind.Roadblock, 2)).toBe(ActionError.Cooldown);
    r.run(1);
    // Abklingzeit vorbei, die eigene Sperre steht noch: höchstens eine.
    expect(r.ptools.barriersAt(1)).toHaveLength(2);
    expect(act(cop, r.h, ActionKind.Roadblock, 2)).toBe(ActionError.Denied);
  });

  it('höchstens 6 pro Shard', async () => {
    const r = await rig();
    expect(r.h.world.limits.ptools.maxBlocksPerShard).toBe(6);
    const cops: Member[] = [];
    for (let i = 0; i < 7; i++) {
      const cop = r.join(`c${i}`);
      patrol(r, cop, C.x - 24 + i * 8, C.z);
      cops.push(cop);
    }
    // Drei Räuber mit Heat 5: Soll 8, alle sieben Polizisten sind zugeteilt.
    wanted(r, 5, 3);
    for (const cop of cops) expect(r.dispatch.incidentOf(cop.player)).not.toBe(0);
    for (let i = 0; i < 6; i++) {
      r.run(31);
      const id = siteIds(cops[i]!)[0]!;
      expect(act(cops[i]!, r.h, ActionKind.Roadblock, id)).toBe(ACTION_OK);
    }
    expect(r.ptools.blockCount).toBe(6);
    r.run(31);
    const last = siteIds(cops[6]!);
    expect(last.length).toBeGreaterThan(0);
    expect(act(cops[6]!, r.h, ActionKind.Roadblock, last[0]!)).toBe(ActionError.Denied);
    expect(r.ptools.blockCount).toBe(6);
  });

  it('eine Figur an der Stelle: wartet höchstens 150 Ticks und sagt dann ab', async () => {
    const { r, cop } = await ready();
    const limits = r.h.world.limits.ptools;
    expect(limits.blockWaitTicks).toBe(150);
    const bystander = r.join('k', 'crew');
    stand(bystander, C.x + 4, C.z - 50);
    expect(act(cop, r.h, ActionKind.Roadblock, 1)).toBe(ACTION_OK);
    r.run(limits.blockDelayTicks + limits.blockWaitTicks - 1);
    expect(r.ptools.barriersAt(1)).toEqual([]);
    expect(r.ptools.blockCount).toBe(1);
    r.run(1);
    expect(r.ptools.blockCount).toBe(0);
    expect(cop.player.comp.ptools.block).toBe(0);
    expect(telemetryOf(r.h, 'roadblock').map((e) => e.state)).toEqual(['requested', 'cancelled']);
    // Die Abklingzeit bleibt: Absagen ist kein Freifahrtschein.
    r.run(31);
    expect(act(cop, r.h, ActionKind.Roadblock, siteIds(cop)[0]!)).toBe(ActionError.Cooldown);
  });

  it('geht die Figur in der Wartezeit, steht die Sperre; ein Fahrzeug blockiert ebenso', async () => {
    const r = await rig();
    const limits = r.h.world.limits.ptools;
    const cop = r.join('c');
    const other = r.join('c2');
    patrol(r, cop);
    patrol(r, other, C.x + 10, C.z);
    wanted(r, 3);
    r.run(31);
    const bystander = r.join('k', 'crew');
    stand(bystander, C.x - 3, C.z - 50.5);
    expect(act(cop, r.h, ActionKind.Roadblock, 1)).toBe(ACTION_OK);
    r.run(limits.blockDelayTicks + 40);
    expect(r.ptools.barriersAt(1)).toEqual([]);
    stand(bystander, C.x - 20, C.z - 50);
    r.run(2);
    expect(r.ptools.barriersAt(1)).toHaveLength(2);

    // Zweiter Polizist, geparktes Fahrzeug auf seiner Stelle: Absage.
    r.run(31);
    const id = siteIds(other)[0]!;
    expect(id).toBeDefined();
    const target = SITES.find((s) => s.id === id)!;
    car(r, 1, target.position[0] + 3, target.position[2], 'owned');
    expect(act(other, r.h, ActionKind.Roadblock, id)).toBe(ACTION_OK);
    r.run(limits.blockDelayTicks + limits.blockWaitTicks + 1);
    expect(r.ptools.barriersAt(id)).toEqual([]);
    expect(other.player.comp.ptools.block).toBe(0);
  });

  it('endet 300 Ticks nach dem Ende des Einsatzes, auch wenn ihr Polizist gegangen ist', async () => {
    const r = await rig();
    const cop = r.join('c');
    patrol(r, cop);
    const [robber] = wanted(r, 3);
    r.run(31);
    expect(act(cop, r.h, ActionKind.Roadblock, 1)).toBe(ACTION_OK);
    r.run(r.h.world.limits.ptools.blockDelayTicks);
    expect(r.ptools.barriersAt(1)).toHaveLength(2);
    // Der Polizist verlässt die Welt: Die Sperre steht weiter.
    r.h.shard.onMessage(cop.conn, new Uint8Array([0xff]), true);
    r.run(2);
    expect(r.ptools.barriersAt(1)).toHaveLength(2);
    // Einsatz endet (Heat 0 ohne Beute).
    r.heat.setHeat(robber!, 0);
    r.run(3);
    const id = r.dispatch.incidentOf(robber!);
    expect(id).toBe(0);
    const after = r.h.world.limits.ptools.blockAfterIncidentTicks;
    expect(after).toBe(300);
    r.run(after - 10);
    expect(r.ptools.barriersAt(1)).toHaveLength(2);
    r.run(15);
    expect(r.ptools.barriersAt(1)).toEqual([]);
    expect(r.ptools.blockCount).toBe(0);
  });

  it('endet der Einsatz vor der Aufstellung, gilt dieselbe Frist; eine fehlende Absperrung beendet sie', async () => {
    const r = await rig();
    const cop = r.join('c');
    patrol(r, cop);
    const [robber] = wanted(r, 3);
    r.run(31);
    expect(act(cop, r.h, ActionKind.Roadblock, 1)).toBe(ACTION_OK);
    r.heat.setHeat(robber!, 0);
    r.run(3);
    expect(r.dispatch.incidentOf(robber!)).toBe(0);
    // Ohne Einsatz verschwinden die Stellen, die Sperre selbst lebt bis 300 Ticks nach dem Ende.
    r.run(r.h.world.limits.ptools.siteRefreshTicks);
    expect(siteIds(cop)).toEqual([]);
    r.run(
      r.h.world.limits.ptools.blockAfterIncidentTicks - r.h.world.limits.ptools.siteRefreshTicks,
    );
    expect(r.ptools.barriersAt(1)).toEqual([]);
    expect(r.ptools.blockCount).toBe(0);
    expect(telemetryOf(r.h, 'roadblock').map((e) => e.state)).toEqual([
      'requested',
      'placed',
      'ended',
    ]);

    const { r: r2, cop: cop2 } = await ready();
    expect(act(cop2, r2.h, ActionKind.Roadblock, 1)).toBe(ACTION_OK);
    r2.run(r2.h.world.limits.ptools.blockDelayTicks);
    const [first] = r2.ptools.barriersAt(1);
    r2.vehicles.despawn(first!);
    r2.run(1);
    expect(r2.ptools.barriersAt(1)).toEqual([]);
    expect(r2.ptools.blockCount).toBe(0);
    // Die zweite Absperrung räumt ptools mit ab: Übrig ist nur der Dienstwagen.
    expect([...r2.h.world.vehicles.values()].map((v) => v.def.id)).toEqual([5]);
  });
});

describe('ptools: Nagelgurt (4.7 "Nagelgurt")', () => {
  /** Polizist zu Fuß auf der freien Spur, Blick nach Norden: Der Gurt liegt 1,5 m vor ihm. */
  async function onLane(limits: LimitOverrides = {}): Promise<{ r: Rig; cop: Member }> {
    const r = await rig(limits);
    const cop = r.join('c');
    stand(cop, LANE_X, C.z + 150);
    r.run(2);
    return { r, cop };
  }

  function lay(r: Rig, cop: Member): number {
    const code = act(cop, r.h, ActionKind.SpikeStrip, 0);
    if (code === ACTION_OK) r.run(r.h.world.limits.ptools.stripLayTicks);
    return code;
  }

  it('60 Ticks stillstehen, dann liegt der Gurt 1,5 m vor der Figur quer zur Spur', async () => {
    const { r, cop } = await onLane();
    const limits = r.h.world.limits.ptools;
    expect(limits.stripLayTicks).toBe(60);
    expect(act(cop, r.h, ActionKind.SpikeStrip, 0)).toBe(ACTION_OK);
    r.run(limits.stripLayTicks - 1);
    expect(r.ptools.strips()).toEqual([]);
    r.run(1);
    const [strip] = r.ptools.strips();
    expect(strip).toBeDefined();
    expect(strip!.position.x).toBeCloseTo(LANE_X, 3);
    expect(strip!.position.z).toBeCloseTo(C.z + 151.5, 3);
    expect(strip!.position.y).toBeCloseTo(0, 3);
    // Quer zur Spur nach Norden: die lange Seite zeigt nach Osten.
    expect(strip!.yaw).toBeCloseTo(Math.PI / 2, 6);
    expect(strip!.id).toBeGreaterThanOrEqual(SPIKE_ID_BASE);
    expect(strip!.id).toBeLessThan(SPIKE_ID_BASE + SPIKE_ID_COUNT);
    expect(cop.player.comp.ptools.strips).toEqual([strip!.id]);
    expect(telemetryOf(r.h, 'spike')).toEqual([
      expect.objectContaining({ uid: 'c', strip: strip!.id, hit: null }),
    ]);
    // Scharf erst nach 30 Ticks.
    expect(limits.stripArmTicks).toBe(30);
    expect(strip!.armed).toBe(false);
    r.run(limits.stripArmTicks - 1);
    expect(strip!.armed).toBe(false);
    r.run(1);
    expect(strip!.armed).toBe(true);
    r.run(2);
    expect(cop.player.comp.ptools.police.strips).toBe(1);
  });

  it('Bewegung bricht ab: kein Gurt, keine Abklingzeit', async () => {
    const { r, cop } = await onLane();
    expect(act(cop, r.h, ActionKind.SpikeStrip, 0)).toBe(ACTION_OK);
    r.run(40, (m) => (m === cop ? { moveZ: 127 } : {}));
    r.run(40);
    expect(r.ptools.strips()).toEqual([]);
    expect(cop.player.comp.ptools.stripReadyTick).toBe(0);
    expect(act(cop, r.h, ActionKind.SpikeStrip, 0)).not.toBe(ActionError.Cooldown);
  });

  it('nur zu Fuß, nur mit gültigen Werten, nicht zweimal gleichzeitig', async () => {
    const { r, cop } = await onLane();
    expect(direct(r, cop, ActionKind.SpikeStrip, 2)).toBe(ActionError.Denied);
    expect(direct(r, cop, ActionKind.SpikeStrip, 0, 1)).toBe(ActionError.Denied);
    expect(direct(r, cop, ActionKind.SpikeStrip, -1)).toBe(ActionError.Denied);
    expect(act(cop, r.h, ActionKind.SpikeStrip, 0)).toBe(ACTION_OK);
    expect(act(cop, r.h, ActionKind.SpikeStrip, 0)).toBe(ActionError.Busy);
    expectProtocolKick(r, cop, ActionKind.SpikeStrip, 2);
    const { r: r2, cop: driver } = await onLane();
    patrol(r2, driver, LANE_X + 10, C.z + 150);
    expect(act(driver, r2.h, ActionKind.SpikeStrip, 0)).toBe(ActionError.InvalidState);
  });

  it('nur auf einer Fahrspur (höchstens 4 m), nie an der Wache, nie durch eine Wand', async () => {
    const r = await rig();
    expect(r.h.world.limits.ptools.stripLaneRange).toBe(4);
    const cop = r.join('c');
    // 5 m neben der Spurmitte.
    stand(cop, LANE_X + 5, C.z + 150);
    expect(act(cop, r.h, ActionKind.SpikeStrip, 0)).toBe(ActionError.Denied);
    // Quer zur Spur gedreht: Der Punkt vor ihm liegt 1,5 m weiter weg.
    stand(cop, LANE_X + 3, C.z + 150, EAST);
    expect(act(cop, r.h, ActionKind.SpikeStrip, 0)).toBe(ActionError.Denied);
    // Spur an der Wache (0, 15): 50-m-Regel.
    stand(cop, 30, 30);
    expect(act(cop, r.h, ActionKind.SpikeStrip, 0)).toBe(ActionError.Denied);
    // Wand zwischen Brust und Gurt.
    stand(cop, WALL_LANE_X, WALL_Z - 0.6);
    expect(act(cop, r.h, ActionKind.SpikeStrip, 0)).toBe(ActionError.Denied);
    // 3,9 m daneben geht noch.
    stand(cop, LANE_X + 3.9, C.z + 150);
    expect(act(cop, r.h, ActionKind.SpikeStrip, 0)).toBe(ACTION_OK);
  });

  it('keine Figur, kein Fahrzeug, kein NPC-Fahrzeug im Quader plus 1 m', async () => {
    const { r, cop } = await onLane();
    const other = r.join('k', 'crew');
    // Am Ende des Gurts (3 m) plus Abstand: noch im Quader.
    stand(other, LANE_X + 3.5, C.z + 151.5);
    r.run(1);
    expect(act(cop, r.h, ActionKind.SpikeStrip, 0)).toBe(ActionError.Denied);
    stand(other, LANE_X + 5, C.z + 151.5);
    r.run(1);
    expect(act(cop, r.h, ActionKind.SpikeStrip, 0)).toBe(ACTION_OK);
    r.run(r.h.world.limits.ptools.stripLayTicks);
    expect(r.ptools.strips()).toHaveLength(1);

    const { r: r2, cop: cop2 } = await onLane();
    const parked = car(r2, 2, LANE_X + 4, C.z + 152, 'owned');
    r2.run(1);
    expect(act(cop2, r2.h, ActionKind.SpikeStrip, 0)).toBe(ActionError.Denied);
    r2.vehicles.despawn(parked);
    r2.run(1);
    const npcs = r2.h.world.npcs;
    const npc = npcs.alloc(NpcKind.Car);
    npcs.x[npc] = LANE_X;
    npcs.z[npc] = C.z + 154;
    npcs.yaw[npc] = 0;
    npcs.model[npc] = 1;
    expect(act(cop2, r2.h, ActionKind.SpikeStrip, 0)).toBe(ActionError.Denied);
    npcs.free(npc);
    expect(act(cop2, r2.h, ActionKind.SpikeStrip, 0)).toBe(ACTION_OK);
  });

  it('beim Ablauf wird alles noch einmal geprüft: wer in den Quader tritt, verhindert den Gurt', async () => {
    const { r, cop } = await onLane();
    const other = r.join('k', 'crew');
    stand(other, LANE_X + 30, C.z + 151.5);
    expect(act(cop, r.h, ActionKind.SpikeStrip, 0)).toBe(ACTION_OK);
    r.run(30);
    stand(other, LANE_X + 1, C.z + 152);
    r.run(r.h.world.limits.ptools.stripLayTicks);
    expect(r.ptools.strips()).toEqual([]);
  });

  it('2.700 Ticks Abklingzeit, höchstens 2 pro Polizist', async () => {
    const { r, cop } = await onLane();
    expect(r.h.world.limits.ptools.stripCooldownTicks).toBe(2700);
    expect(lay(r, cop)).toBe(ACTION_OK);
    stand(cop, LANE_X, C.z + 170);
    r.run(r.h.world.limits.ptools.stripCooldownTicks - 1);
    expect(act(cop, r.h, ActionKind.SpikeStrip, 0)).toBe(ActionError.Cooldown);
    r.run(1);
    expect(lay(r, cop)).toBe(ACTION_OK);
    expect(stripsOf(r, cop)).toHaveLength(2);

    // Ohne Abklingzeit zeigt sich die Grenze von 2 pro Polizist.
    const { r: r2, cop: cop2 } = await onLane({ ptools: { stripCooldownTicks: 0 } });
    expect(r2.h.world.limits.ptools.maxStripsPerCop).toBe(2);
    for (const dz of [0, 20]) {
      stand(cop2, LANE_X, C.z + 150 + dz);
      expect(lay(r2, cop2)).toBe(ACTION_OK);
    }
    stand(cop2, LANE_X, C.z + 190);
    expect(act(cop2, r2.h, ActionKind.SpikeStrip, 0)).toBe(ActionError.Denied);
    expect(stripsOf(r2, cop2)).toHaveLength(2);
  });

  it(`höchstens ${DEFAULT_LIMITS.ptools.maxStripsPerShard} pro Shard (hier mit Grenze 3)`, async () => {
    expect(DEFAULT_LIMITS.ptools.maxStripsPerShard).toBe(64);
    const r = await rig({ ptools: { stripCooldownTicks: 0, maxStripsPerShard: 3 } });
    const a = r.join('a');
    const b = r.join('b');
    stand(a, LANE_X, C.z + 120);
    stand(b, WALL_LANE_X, C.z + 120);
    for (const dz of [0, 20]) {
      stand(a, LANE_X, C.z + 120 + dz);
      expect(lay(r, a)).toBe(ACTION_OK);
    }
    expect(lay(r, b)).toBe(ACTION_OK);
    stand(b, WALL_LANE_X, C.z + 150);
    expect(act(b, r.h, ActionKind.SpikeStrip, 0)).toBe(ActionError.Denied);
    expect(r.ptools.strips()).toHaveLength(3);
  });

  it('weg nach 3.600 Ticks oder 150 Ticks nach dem ersten Treffer', async () => {
    const { r, cop } = await onLane();
    const limits = r.h.world.limits.ptools;
    expect(limits.stripTicks).toBe(3600);
    expect(limits.stripAfterHitTicks).toBe(150);
    expect(lay(r, cop)).toBe(ACTION_OK);
    const [strip] = r.ptools.strips();
    r.run(limits.stripTicks - 1);
    expect(r.ptools.strips()).toEqual([strip]);
    r.run(1);
    expect(r.ptools.strips()).toEqual([]);
    expect(cop.player.comp.ptools.strips).toEqual([]);

    const { r: r2, cop: cop2 } = await onLane();
    const robber = r2.join('r', 'crew');
    const getaway = car(r2, 2, LANE_X + 30, C.z + 100, 'owned');
    expect(r2.vehicles.board(robber.player, getaway, 0)).toBe(true);
    r2.heat.setHeat(robber.player, 1);
    expect(lay(r2, cop2)).toBe(ACTION_OK);
    const [spike] = r2.ptools.strips();
    r2.run(limits.stripArmTicks);
    expect(r2.ptools.affects(spike!, getaway)).toBe(true);
    expect(spike!.triggered).toBe(true);
    r2.run(limits.stripAfterHitTicks - 1);
    expect(r2.ptools.strips()).toEqual([spike]);
    r2.run(1);
    expect(r2.ptools.strips()).toEqual([]);
  });

  it(`den eigenen einsammeln: bis ${SPIKE_PICKUP_RANGE} m, ${SPIKE_PICKUP_TICKS} Ticks, nur den eigenen`, async () => {
    const { r, cop } = await onLane();
    const other = r.join('o');
    expect(lay(r, cop)).toBe(ACTION_OK);
    const [strip] = r.ptools.strips();
    // Ein anderer Polizist daneben: nicht seiner.
    stand(other, LANE_X + 1, C.z + 151.5);
    expect(act(other, r.h, ActionKind.SpikeStrip, 1)).toBe(ActionError.Denied);
    // Zu weit weg.
    stand(cop, LANE_X, C.z + 151.5 - SPIKE_PICKUP_RANGE - 0.5);
    expect(act(cop, r.h, ActionKind.SpikeStrip, 1)).toBe(ActionError.Denied);
    stand(cop, LANE_X, C.z + 150);
    expect(act(cop, r.h, ActionKind.SpikeStrip, 1)).toBe(ACTION_OK);
    r.run(SPIKE_PICKUP_TICKS - 1);
    expect(r.ptools.strips()).toEqual([strip]);
    r.run(1);
    expect(r.ptools.strips()).toEqual([]);
    expect(cop.player.comp.ptools.strips).toEqual([]);
  });

  it('wer die Welt verlässt, nimmt seine Gurte mit', async () => {
    const { r, cop } = await onLane();
    expect(lay(r, cop)).toBe(ACTION_OK);
    expect(r.ptools.strips()).toHaveLength(1);
    r.h.shard.onMessage(cop.conn, new Uint8Array([0xff]), true);
    r.run(2);
    expect(r.ptools.strips()).toEqual([]);
  });
});

describe('ptools: affects (4.7: wen ein Gurt trifft)', () => {
  async function armed(): Promise<{ r: Rig; cop: Member; strip: SpikeObject }> {
    const r = await rig();
    const cop = r.join('c');
    stand(cop, LANE_X, C.z + 150);
    expect(act(cop, r.h, ActionKind.SpikeStrip, 0)).toBe(ACTION_OK);
    r.run(r.h.world.limits.ptools.stripLayTicks);
    const [strip] = r.ptools.strips();
    if (!strip) throw new Error('Kein Gurt');
    return { r, cop, strip };
  }

  function seated(r: Rig, uid: string, vehicle: Vehicle, seat: number, heat: number): Member {
    const member = r.join(uid, 'crew');
    expect(r.vehicles.board(member.player, vehicle, seat)).toBe(true);
    r.heat.setHeat(member.player, heat);
    // engagement liest Heat zu Beginn jedes Ticks.
    r.run(1);
    return member;
  }

  it('nur scharf, nur mit einem Insassen ab Heat 1, Telemetrie mit dem Fahrer', async () => {
    const { r, strip } = await armed();
    const getaway = car(r, 2, LANE_X + 30, C.z + 100, 'owned');
    const driver = seated(r, 'd', getaway, 0, 0);
    const mate = seated(r, 'm', getaway, 1, 0);
    // Noch nicht scharf.
    expect(r.ptools.affects(strip, getaway)).toBe(false);
    r.run(r.h.world.limits.ptools.stripArmTicks);
    // Heat 0 rollt darüber (Kapitel 6).
    expect(r.ptools.affects(strip, getaway)).toBe(false);
    expect(strip.triggered).toBe(false);
    // Der Beifahrer wird gesucht: Das ganze Fahrzeug zählt.
    r.heat.setHeat(mate.player, 2);
    r.run(1);
    expect(r.ptools.affects(strip, getaway)).toBe(true);
    expect(strip.triggered).toBe(true);
    // Jedes weitere Rad desselben Fahrzeugs: wirkt, aber nur ein Eintrag.
    expect(r.ptools.affects(strip, getaway)).toBe(true);
    const hits = telemetryOf(r.h, 'spike').filter((e) => e.hit !== null);
    expect(hits).toEqual([
      expect.objectContaining({ uid: 'c', strip: strip.id, hit: driver.player.uid }),
    ]);
  });

  it('nie Dienstwagen, NPC-Verkehr, Absperrungen oder leere Fahrzeuge', async () => {
    const { r, strip } = await armed();
    r.run(r.h.world.limits.ptools.stripArmTicks);
    const service = car(r, 5, LANE_X + 30, C.z + 100, 'service');
    seated(r, 's', service, 1, 3);
    expect(r.ptools.affects(strip, service)).toBe(false);
    const npc = car(r, 1, LANE_X + 40, C.z + 100, 'npc');
    seated(r, 'n', npc, 0, 3);
    expect(r.ptools.affects(strip, npc)).toBe(false);
    const empty = car(r, 1, LANE_X + 50, C.z + 100, 'owned');
    expect(r.ptools.affects(strip, empty)).toBe(false);
    const taken = car(r, 1, LANE_X + 60, C.z + 100, 'taken');
    seated(r, 't', taken, 0, 1);
    expect(r.ptools.affects(strip, taken)).toBe(true);
    // Ein fremdes Objekt mit derselben ID ist kein Gurt dieses Systems.
    expect(r.ptools.affects({ ...strip }, taken)).toBe(false);
  });

  it('wirkt nicht mehr, wenn der Polizist gegangen ist', async () => {
    const { r, cop, strip } = await armed();
    r.run(r.h.world.limits.ptools.stripArmTicks);
    const getaway = car(r, 2, LANE_X + 30, C.z + 100, 'owned');
    seated(r, 'd', getaway, 0, 2);
    r.h.shard.onMessage(cop.conn, new Uint8Array([0xff]), true);
    r.run(1);
    expect(r.ptools.affects(strip, getaway)).toBe(false);
  });
});
