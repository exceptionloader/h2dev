import { GRAYBOX_LEVEL, LOOP_LEVEL } from '@heatrush/content';
import { CAMERA_ID_BASE, CrimeKind } from '@heatrush/protocol';
import { SimWorld } from '@heatrush/sim';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  LOOP_SERVER,
  serverContentFor,
  type CameraDef,
  type LoopServerLevelDef,
} from '../src/content/loop.server';
import type { CarrySummary, LootApi, MovementApi } from '../src/systems/api';
import { CAMERA_CHECK_TICKS, type CamerasSystem } from '../src/systems/cameras';
import type { DispatchSystem } from '../src/systems/dispatch';
import type { VehiclesSystem } from '../src/systems/vehicles';
import type { HeatSystem, LimitOverrides, Player } from '../src/index';
import { createHarness, type FakeConnection, type Harness, type JoinOptions } from './helpers';

const harnesses: Harness[] = [];
afterEach(() => {
  for (const h of harnesses.splice(0)) h.dispose();
});

const NORTH = 0;
const SOUTH = 32768;
const HALF_35 = Math.round((35 / 360) * 65536);

function cam(index: number, x: number, y: number, z: number, yaw: number): CameraDef {
  return { id: CAMERA_ID_BASE + index, position: [x, y, z], yaw, halfAngle: HALF_35, range: 25 };
}

/** Graybox mit eigenen Kameras: freie Fläche, die lange Wand bei z = 8 (x 8..24, 3 m hoch). */
function grayboxWith(cameras: CameraDef[]): LoopServerLevelDef {
  return {
    ...serverContentFor(GRAYBOX_LEVEL.id, GRAYBOX_LEVEL.killY),
    crimeTargets: [],
    cameras,
    extractionPoints: [],
    crimeTypes: LOOP_SERVER.crimeTypes,
    lootTypes: LOOP_SERVER.lootTypes,
  };
}

interface Rig {
  h: Harness;
  cameras: CamerasSystem;
  heat: HeatSystem;
  conns: FakeConnection[];
  run(count: number): void;
  robber(uid: string, x: number, z: number, heat?: number): Player;
}

async function rig(cameras: CameraDef[], limits: LimitOverrides = {}): Promise<Rig> {
  const h = await createHarness({ content: grayboxWith(cameras), limits });
  harnesses.push(h);
  const conns: FakeConnection[] = [];
  const r: Rig = {
    h,
    cameras: h.system<CamerasSystem>('cameras'),
    heat: h.system<HeatSystem>('heat'),
    conns,
    run(count) {
      h.ticks(count, () => {
        for (const conn of conns) h.input(conn);
      });
    },
    robber(uid, x, z, heat = 1) {
      conns.push(enter(h, uid));
      const player = h.player(uid);
      place(player, x, z);
      r.heat.setHeat(player, heat);
      return player;
    },
  };
  return r;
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

function place(player: Player, x: number, z: number): void {
  player.state = { x, y: 0.05, z, vx: 0, vy: 0, vz: 0, flags: 0 };
}

/** Lässt loot für diese Figuren gemeldete Beute melden (Zustand der Beute gehört loot). */
function reportedLoot(h: Harness, carriers: Player[]): void {
  const loot = h.system<LootApi>('loot');
  const original = loot.carried.bind(loot);
  vi.spyOn(loot, 'carried').mockImplementation((player: Player): CarrySummary =>
    carriers.includes(player)
      ? { ...original(player), items: 1, reported: true }
      : original(player),
  );
}

describe('Kameras: Kegel und Strahl (docs/design/M4.md 4.4)', () => {
  it('sieht im Kegel bis 25 m, nicht daneben, nicht dahinter, nicht weiter', async () => {
    const r = await rig([cam(0, -30, 2.5, -40, NORTH)]);
    const ahead = r.robber('ahead', -30, -20);
    const edge = r.robber('edge', -30 + 8, -40 + 15);
    const beside = r.robber('beside', -30 + 15, -40 + 8);
    const behind = r.robber('behind', -30, -45);
    const far = r.robber('far', -30, -13);
    r.run(CAMERA_CHECK_TICKS + 1);
    expect(r.cameras.sees(ahead)).toBe(true);
    // 28° neben der Blickrichtung liegt im Kegel (35°), 62° nicht.
    expect(r.cameras.sees(edge)).toBe(true);
    expect(r.cameras.sees(beside)).toBe(false);
    expect(r.cameras.sees(behind)).toBe(false);
    expect(r.cameras.sees(far)).toBe(false);
  });

  it('eine Wand verdeckt Brust und Kopf, ohne Wand reicht ein Strahl', async () => {
    const r = await rig([cam(0, 16, 2.5, -2, NORTH)]);
    const before = r.robber('before', 14, 4);
    const behindWall = r.robber('wall', 16, 14);
    r.run(CAMERA_CHECK_TICKS + 1);
    expect(r.cameras.sees(before)).toBe(true);
    expect(r.cameras.sees(behindWall)).toBe(false);
  });

  it('sieht keine Versteckten oder Figuren außerhalb der Welt, keine Polizei, niemanden ohne Belang', async () => {
    const r = await rig([cam(0, -30, 2.5, -40, NORTH)]);
    const gone = r.robber('gone', -30, -30);
    const calm = r.robber('calm', -31, -30, 0);
    r.conns.push(enter(r.h, 'cop', { side: 'police' }));
    const cop = r.h.player('cop');
    place(cop, -29, -30);
    r.h.system<MovementApi>('movement').detach(gone, { x: -30, y: 0.05, z: -30 });
    const before = r.cameras.raysCast;
    r.run(CAMERA_CHECK_TICKS * 2);
    expect(r.cameras.sees(gone)).toBe(false);
    expect(r.cameras.sees(calm)).toBe(false);
    expect(r.cameras.sees(cop)).toBe(false);
    // Ohne Heat, Delikt oder Einsatz kostet eine Figur keinen Strahl.
    expect(r.cameras.raysCast).toBe(before);
  });

  it('jede Kamera des Kioskviertels hängt frei und sieht vor sich in den Raum', async () => {
    const sim = await SimWorld.create(LOOP_LEVEL);
    try {
      expect(LOOP_SERVER.cameras.length).toBeGreaterThan(0);
      for (const camera of LOOP_SERVER.cameras) {
        const [x, y, z] = camera.position;
        const angle = (camera.yaw / 32768) * Math.PI;
        const hit = sim.raycast(x, y, z, Math.sin(angle), -0.3, Math.cos(angle), 2, 'sight');
        expect(hit, `Kamera ${camera.id}`).toBeNull();
      }
    } finally {
      sim.dispose();
    }
  });
});

describe('Kameras: Wirkung auf Heat und Einsatz', () => {
  it('erfasst gemeldete Beute: +1 je Kamera einmal pro 1.800 Ticks, durch Kameras höchstens 3', async () => {
    const r = await rig([cam(0, -30, 2.5, -40, NORTH), cam(1, -30, 2.5, -10, SOUTH)]);
    const carrier = r.robber('k', -30, -25);
    reportedLoot(r.h, [carrier]);
    r.run(CAMERA_CHECK_TICKS * 2);
    // Zwei Kameras: je einmal +1.
    expect(r.heat.heatOf(carrier)).toBe(3);
    r.heat.setHeat(carrier, 1);
    r.run(CAMERA_CHECK_TICKS * 4);
    // Beide Kameras haben ihre Erhöhung in den letzten 1.800 Ticks schon verbraucht.
    expect(r.heat.heatOf(carrier)).toBe(1);
    r.run(r.h.world.limits.heat.cameraCooldownTicks);
    expect(r.heat.heatOf(carrier)).toBe(3);
    // Über 3 hebt keine Kamera.
    r.run(r.h.world.limits.heat.cameraCooldownTicks + CAMERA_CHECK_TICKS * 2);
    expect(r.heat.heatOf(carrier)).toBe(3);
    expect(
      r.h.telemetry.events.filter((e) => e.type === 'heat_change' && e.cause === 'camera').length,
    ).toBe(4);
  });

  it('beobachtet, hält damit die Stufe, und meldet die Sichtung an den Einsatz', async () => {
    const r = await rig([cam(0, -30, 2.5, -40, NORTH)]);
    const robber = r.robber('r', -30, -30, 2);
    r.conns.push(enter(r.h, 'c', { side: 'police' }));
    place(r.h.player('c'), 30, 30);
    const dispatch = r.h.system<DispatchSystem>('dispatch');
    const sighting = vi.spyOn(dispatch, 'sighting');
    dispatch.report(CrimeKind.Kiosk, { x: -30, y: 0, z: -35 }, [robber]);
    for (let i = 0; i < 4; i++) r.run(robber.comp.heat.nextCheckTick - r.h.world.tick);
    // Ohne Heat-Anstieg durch die Kamera (keine Beute, kein Aufbrechen): nur beobachtet.
    expect(r.heat.heatOf(robber)).toBe(2);
    expect(sighting).toHaveBeenCalledWith(robber, 'camera');
  });
});

describe('Kameras: Strahl-Budget', () => {
  it('höchstens cameraRaysPerSecond, nahe zuerst, der Rest im nächsten Durchlauf', async () => {
    const perSecond = 20;
    const r = await rig([cam(0, -30, 2.5, -40, NORTH)], {
      heat: { cameraRaysPerSecond: perSecond },
    });
    const robbers: Player[] = [];
    // Erst alle ohne Heat anmelden: Der Beitritt kostet Ticks, in denen die Kamera sonst schon prüft.
    for (let i = 0; i < 20; i++) robbers.push(r.robber(`r${i}`, -30 + (i % 2) * 0.5, -38 + i, 0));
    for (const player of robbers) r.heat.setHeat(player, 1);
    // Erster Durchlauf der Kamera (Tick 0 mod 15): Guthaben für 10 Strahlen.
    r.run(CAMERA_CHECK_TICKS - (r.h.world.tick % CAMERA_CHECK_TICKS));
    const seenFirst = robbers.filter((player) => r.cameras.sees(player));
    expect(seenFirst).toEqual(robbers.slice(0, 10));
    r.run(CAMERA_CHECK_TICKS);
    expect(robbers.every((player) => r.cameras.sees(player))).toBe(true);
    // Über längere Zeit nie mehr als das Budget (plus dem Vorrat einer halben Sekunde).
    const start = r.cameras.raysCast;
    r.run(300);
    expect(r.cameras.raysCast - start).toBeLessThanOrEqual(perSecond * 10 + perSecond / 2);
    expect(r.cameras.raysCast - start).toBeGreaterThanOrEqual(perSecond * 9);
  });
});

describe('Kameras: Fahrzeuge (docs/design/M5.md 4.7)', () => {
  function seated(r: Rig, x: number, z: number, uids: string[]): Player[] {
    const vehicles = r.h.system<VehiclesSystem>('vehicles');
    const car = vehicles.spawn(2, { x, y: 0, z }, 0, 'owned');
    if (!car) throw new Error('Kein Platz für das Fahrzeug');
    return uids.map((uid, seat) => {
      const player = r.robber(uid, x + 6, z, 1);
      expect(vehicles.board(player, car, seat)).toBe(true);
      return player;
    });
  }

  it('ein Strahl zur Dachmitte erfasst alle Insassen, Insassen kosten keinen eigenen', async () => {
    const r = await rig([cam(0, -30, 2.5, -40, NORTH)]);
    const riders = seated(r, -30, -28, ['d', 'm', 'b']);
    r.run(CAMERA_CHECK_TICKS - (r.h.world.tick % CAMERA_CHECK_TICKS));
    const before = r.cameras.raysCast;
    r.run(CAMERA_CHECK_TICKS * 3);
    // Drei Durchläufe, ein Fahrzeug: drei Strahlen, nicht neun.
    expect(r.cameras.raysCast - before).toBe(3);
    for (const rider of riders) expect(r.cameras.sees(rider)).toBe(true);
    // Beobachtet im Fahrzeug: heat merkt sich, worin (für den Fahrzeugwechsel, 4.10).
    const vehicle = r.h.system<VehiclesSystem>('vehicles').vehicleOf(riders[0]!)!;
    for (const rider of riders) expect(rider.comp.heat.seenVehicle).toBe(vehicle.id);
  });

  it('eine Wand vor dem Fahrzeug verdeckt alle Insassen', async () => {
    const r = await rig([cam(0, 16, 2.5, -2, NORTH)]);
    const riders = seated(r, 16, 15, ['d', 'm']);
    r.run(CAMERA_CHECK_TICKS * 3);
    for (const rider of riders) expect(r.cameras.sees(rider)).toBe(false);
  });

  it('außerhalb des Kegels oder ohne Belang: kein Strahl', async () => {
    const r = await rig([cam(0, -30, 2.5, -40, NORTH)]);
    const riders = seated(r, -30, -48, ['d']);
    const calm = seated(r, -30, -25, ['k']);
    r.heat.setHeat(calm[0]!, 0);
    const before = r.cameras.raysCast;
    r.run(CAMERA_CHECK_TICKS * 3);
    expect(r.cameras.raysCast).toBe(before);
    expect(r.cameras.sees(riders[0]!)).toBe(false);
    expect(r.cameras.sees(calm[0]!)).toBe(false);
  });
});
