/**
 * Passanten (docs/design/M5.md 4.5, 8.1): Plan unabhängig von Spielern, Obergrenze 200,
 * Aktivierung bis 200 m, Dichte bei Nacht, Zeugen nur mit freier Sicht, Meldung nach 150 Ticks,
 * Strahl-Budget, Schattenregel und Ausweichen. Jede Regel, die ein Cheater als Sonar oder als
 * Heat-Falle für andere nutzen könnte (Abschnitt 7), hat hier einen Angriff.
 */
import { GRAYBOX_LEVEL, type BoxDef, type LevelDef } from '@heatrush/content';
import { Button, EventType, type ServerEvent } from '@heatrush/protocol';
import { anglesTo, type Angles } from '@heatrush/redteam';
import { cameraPosition, CAMERA, muzzlePosition, type SimWorld, type Vec3 } from '@heatrush/sim';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { PORTSOLANO_SERVER, type PortSolanoServerDef } from '../src/content/portsolano.server';
import type { PedestrianPlan } from '../src/content/plan';
import type { DispatchApi, EnvSystem, HeatApi, PlanPose, VehiclesApi } from '../src/systems/api';
import type { LifecycleSystem } from '../src/systems/lifecycle';
import type { PedestriansSystem } from '../src/systems/pedestrians';
import type { TrafficSystem } from '../src/systems/traffic';
import { recordObjectIds } from '../src/visibility/pvs';
import { OpenPvs } from '../src/visibility/types';
import { NpcFlag, NpcKind, NpcState } from '../src/world/npcs';
import type { Player } from '../src/world/player';
import type { Vehicle } from '../src/world/vehicle';
import { createHarness, type FakeConnection, type Harness, type HarnessOptions } from './helpers';

/** Ebene Fläche über ganz Port Solano (−1.024 bis 1.024 m). */
const FLOOR: BoxDef = {
  id: 'floor',
  kind: 'ground',
  center: [0, -1, 0],
  halfExtents: [1100, 1, 1100],
};

function levelWith(...boxes: BoxDef[]): LevelDef {
  return {
    ...GRAYBOX_LEVEL,
    boxes: [FLOOR, ...boxes],
    bounds: { center: [0, 40, 0], halfExtents: [1100, 80, 1100] },
    safeZones: [],
  };
}

const LEVEL = levelWith();
/** Ohne Kameras: Sie heben die Heat selbst. */
const CONTENT: PortSolanoServerDef = { ...PORTSOLANO_SERVER, cameras: [] };

interface Actor {
  conn: FakeConnection;
  player: Player;
  x: number;
  z: number;
}

let harnesses: Harness[] = [];
/** Pro Harness die Figuren, die in jedem Tick eine leere Eingabe schicken. */
const actorsOf = new Map<Harness, Actor[]>();

afterEach(() => {
  for (const harness of harnesses) harness.dispose();
  harnesses = [];
  actorsOf.clear();
});

async function setup(level: LevelDef = LEVEL, options: HarnessOptions = {}): Promise<Harness> {
  const harness = await createHarness({
    level,
    content: CONTENT,
    pvs: new OpenPvs(level, recordObjectIds(level, CONTENT)),
    visible: () => true,
    ...options,
  });
  harnesses.push(harness);
  actorsOf.set(harness, []);
  return harness;
}

function peds(harness: Harness): PedestriansSystem {
  return harness.system<PedestriansSystem>('pedestrians');
}

function planOf(harness: Harness): PedestrianPlan {
  return (peds(harness) as unknown as { plan: PedestrianPlan }).plan;
}

function join(
  harness: Harness,
  uid: string,
  x: number,
  z: number,
  side: 'crew' | 'police' = 'crew',
): Actor {
  const conn = harness.join(uid, uid, { side });
  const actor = { conn, player: harness.player(uid), x, z };
  actorsOf.get(harness)!.push(actor);
  return actor;
}

/** Läuft count Ticks. Jede Figur schickt eine leere Eingabe und bleibt an ihrer Stelle. */
function run(harness: Harness, count: number): void {
  const actors = actorsOf.get(harness) ?? [];
  for (let i = 0; i < count; i++) {
    for (const actor of actors) {
      if (actor.conn.closed) continue;
      actor.player.state = { x: actor.x, y: 0.05, z: actor.z, vx: 0, vy: 0, vz: 0, flags: 0 };
      harness.input(actor.conn, { tick: harness.shard.currentTick + 1 });
    }
    harness.ticks(1);
  }
}

function livePeds(harness: Harness): number[] {
  const npcs = harness.world.npcs;
  const out: number[] = [];
  for (let npc = 0; npc < npcs.capacity; npc++) {
    if (npcs.kind[npc] === NpcKind.Pedestrian) out.push(npc);
  }
  return out;
}

/** Abstand vom Punkt zum Rechteck der 64-m-Zelle, in der (x, z) liegt. */
function cellDistance(x: number, z: number, px: number, pz: number): number {
  const size = CONTENT.npcDensity.cellSize;
  const cx = Math.floor(x / size) * size;
  const cz = Math.floor(z / size) * size;
  const dx = Math.max(cx, Math.min(px, cx + size)) - px;
  const dz = Math.max(cz, Math.min(pz, cz + size)) - pz;
  return Math.hypot(dx, dz);
}

/** Anfang des ersten Abschnitts eines Gehweg-Kurses im Bezirk (Felder 5 und 6, plan/lanes.ts). */
function sidewalkSpot(district: number): { x: number; z: number } {
  const circuit = CONTENT.sidewalks.find((c) => !c.outer && c.district === district)!;
  return { x: circuit.sections[5]!, z: circuit.sections[6]! };
}

/** Bis zur nächsten Zeugen-Prüfung (alle 15 Ticks): Danach stehen die Zeugen fest. */
function runToCheck(harness: Harness): void {
  const every = harness.world.limits.ped.witnessCheckTicks;
  do run(harness, 1);
  while (harness.shard.currentTick % every !== 0);
}

function fleeing(harness: Harness): number[] {
  const npcs = harness.world.npcs;
  return livePeds(harness).filter((npc) => npcs.state[npc] === NpcState.Flee);
}

/** Ein Passant im Plan-Zustand nahe (x, z), der gerade geht. */
function walkerNear(harness: Harness, x: number, z: number): number {
  const npcs = harness.world.npcs;
  let best = -1;
  let bestDistance = Infinity;
  for (const npc of livePeds(harness)) {
    if (npcs.state[npc] !== NpcState.Plan || !(npcs.speed[npc]! > 0.5)) continue;
    const d = Math.hypot(npcs.x[npc]! - x, npcs.z[npc]! - z);
    if (d < bestDistance) {
      best = npc;
      bestDistance = d;
    }
  }
  return best;
}

describe('Fahrplan und Aktivierung (4.5, Abschnitt 7 "NPC als Sonar")', () => {
  it('der Plan der 900 Passanten hängt nie davon ab, wo Spieler sind', async () => {
    const a = await setup();
    const b = await setup();
    const spot = sidewalkSpot(1);
    join(b, 'r', spot.x, spot.z);
    join(b, 'q', -400, -100);
    run(a, 60);
    run(b, 60);
    const planA = planOf(a);
    const planB = planOf(b);
    expect(planA.count).toBe(900);
    const poseA: PlanPose = { x: 0, y: 0, z: 0, yaw: 0, speed: 0 };
    const poseB: PlanPose = { ...poseA };
    for (const tick of [0, 777, 54_000]) {
      for (let index = 0; index < planA.count; index++) {
        planA.poseAt(index, tick, poseA);
        planB.poseAt(index, tick, poseB);
        expect(poseB).toEqual(poseA);
      }
    }
    expect(Array.from(planB.outfit)).toEqual(Array.from(planA.outfit));
  });

  it('ohne Figur kein Passant, mit Figur nur in Zellen bis 200 m, je Zelle höchstens das Kontingent', async () => {
    const h = await setup();
    run(h, 6);
    expect(livePeds(h)).toHaveLength(0);
    const spot = sidewalkSpot(1);
    join(h, 'r', spot.x, spot.z);
    run(h, 6);
    const list = livePeds(h);
    expect(list.length).toBeGreaterThan(0);
    expect(peds(h).count()).toBe(list.length);
    const npcs = h.world.npcs;
    const plan = planOf(h);
    const perCell = new Map<string, { count: number; quota: number }>();
    for (const npc of list) {
      const x = npcs.x[npc]!;
      const z = npcs.z[npc]!;
      expect(cellDistance(x, z, spot.x, spot.z)).toBeLessThanOrEqual(200);
      const key = `${Math.floor(x / 64)}:${Math.floor(z / 64)}`;
      const district = plan.circuit(npcs.plan[npc]!)!.district;
      const quota = CONTENT.npcDensity.day[district].pedestrians;
      const cell = perCell.get(key) ?? { count: 0, quota: 0 };
      cell.count++;
      cell.quota = Math.max(cell.quota, quota);
      perCell.set(key, cell);
    }
    for (const cell of perCell.values()) expect(cell.count).toBeLessThanOrEqual(cell.quota);
    // Die Figur geht 600 m weiter: Neue Passanten entstehen nur dort.
    const actor = actorsOf.get(h)![0]!;
    actor.x = spot.x + 600 > 1000 ? spot.x - 600 : spot.x + 600;
    run(h, 6);
    for (const npc of livePeds(h)) {
      expect(cellDistance(npcs.x[npc]!, npcs.z[npc]!, actor.x, actor.z)).toBeLessThanOrEqual(200);
    }
  });

  it('Angriff Sonar: Eine zweite Figur 600 m entfernt ändert nichts an den Passanten um die erste', async () => {
    const a = await setup();
    const b = await setup();
    const spot = sidewalkSpot(1);
    join(a, 'a', spot.x, spot.z);
    join(b, 'a', spot.x, spot.z);
    join(b, 'b', spot.x + 600 > 1000 ? spot.x - 600 : spot.x + 600, spot.z);
    run(a, 30);
    run(b, 30);
    const near = (harness: Harness): string[] => {
      const npcs = harness.world.npcs;
      return livePeds(harness)
        .filter((npc) => Math.hypot(npcs.x[npc]! - spot.x, npcs.z[npc]! - spot.z) <= 200)
        .map((npc) => `${npcs.plan[npc]}@${npcs.x[npc]!.toFixed(3)},${npcs.z[npc]!.toFixed(3)}`)
        .sort();
    };
    expect(near(b)).toEqual(near(a));
  });

  it('höchstens 200 instanziiert, auch wenn überall Figuren stehen', async () => {
    const h = await setup();
    let n = 0;
    for (let x = -940; x < 1000; x += 280) {
      for (let z = -940; z < 1000; z += 280) join(h, `p${n++}`, x, z);
    }
    run(h, 9);
    expect(peds(h).count()).toBeLessThanOrEqual(200);
    expect(peds(h).count()).toBeGreaterThan(150);
    expect(h.world.npcs.count(NpcKind.Pedestrian)).toBe(peds(h).count());
  });

  it('die Tageszeit wählt die Dichte-Tabelle je Bezirk (Neon Mile nachts doppelt, Crown halb)', async () => {
    // Die echten Kontingente (6 und 12) greifen bei 900 Plan-Passanten selten. Mit kleinen Zahlen
    // im selben Verhältnis entscheidet die Tabelle sichtbar.
    expect(CONTENT.npcDensity.night[3].pedestrians).toBe(2 * CONTENT.npcDensity.day[3].pedestrians);
    expect(2 * CONTENT.npcDensity.night[1].pedestrians).toBe(CONTENT.npcDensity.day[1].pedestrians);
    const scaled = (crown: number, neon: number): PortSolanoServerDef['npcDensity']['day'] => {
      const table = { ...CONTENT.npcDensity.day };
      for (const id of [1, 2, 3, 4, 5, 6, 7] as const) table[id] = { cars: 1, pedestrians: 1 };
      table[1] = { cars: 1, pedestrians: crown };
      table[3] = { cars: 1, pedestrians: neon };
      return table;
    };
    const content: PortSolanoServerDef = {
      ...CONTENT,
      npcDensity: { cellSize: 64, day: scaled(2, 1), night: scaled(1, 2) },
    };
    const count = async (night: boolean, district: 1 | 3): Promise<Map<string, number>> => {
      const h = await setup(LEVEL, { content });
      vi.spyOn(h.system<EnvSystem>('env'), 'isNight').mockReturnValue(night);
      const spot = sidewalkSpot(district);
      join(h, 'a', spot.x, spot.z);
      run(h, 9);
      const npcs = h.world.npcs;
      const plan = planOf(h);
      const perCell = new Map<string, number>();
      for (const npc of livePeds(h)) {
        if (plan.circuit(npcs.plan[npc]!)!.district !== district) continue;
        const key = `${Math.floor(npcs.x[npc]! / 64)}:${Math.floor(npcs.z[npc]! / 64)}`;
        perCell.set(key, (perCell.get(key) ?? 0) + 1);
      }
      return perCell;
    };
    const total = (cells: Map<string, number>): number =>
      [...cells.values()].reduce((sum, n) => sum + n, 0);
    const crownDay = await count(false, 1);
    const crownNight = await count(true, 1);
    expect(Math.max(...crownDay.values())).toBeLessThanOrEqual(2);
    expect(Math.max(...crownNight.values())).toBeLessThanOrEqual(1);
    expect(total(crownNight)).toBeLessThan(total(crownDay));
    const neonDay = await count(false, 3);
    const neonNight = await count(true, 3);
    expect(Math.max(...neonDay.values())).toBeLessThanOrEqual(1);
    expect(Math.max(...neonNight.values())).toBeLessThanOrEqual(2);
    expect(total(neonNight)).toBeGreaterThan(total(neonDay));
  });

  it('ein bestohlener Passant bleibt bestohlen, auch wenn er neu instanziiert wird', async () => {
    const h = await setup();
    const spot = sidewalkSpot(1);
    const actor = join(h, 'r', spot.x, spot.z);
    run(h, 6);
    const npc = walkerNear(h, spot.x, spot.z);
    expect(npc).toBeGreaterThanOrEqual(0);
    const index = h.world.npcs.plan[npc]!;
    peds(h).markPicked(npc);
    actor.x = spot.x + 600 > 1000 ? spot.x - 600 : spot.x + 600;
    run(h, 6);
    expect(peds(h).npcOfPlan(index)).toBe(-1);
    actor.x = spot.x;
    run(h, 6);
    const again = peds(h).npcOfPlan(index);
    expect(again).toBeGreaterThanOrEqual(0);
    expect(h.world.npcs.flags[again]! & NpcFlag.Picked).toBeTruthy();
  });
});

describe('Zeugen (4.5)', () => {
  /**
   * Ein Tatort ohne Passanten in 1,5 m während der nächsten Prüfung, aber mit Passanten bis 20 m:
   * Drumherum passt ein geschlossener Raum, in dem kein Passant steht.
   */
  function quietSpot(harness: Harness, x: number, z: number): { x: number; z: number } {
    const pedestrians = peds(harness);
    const pose: PlanPose = { x: 0, y: 0, z: 0, yaw: 0, speed: 0 };
    const tick = harness.shard.currentTick;
    for (let r = 4; r < 14; r += 1) {
      for (let k = 0; k < 16; k++) {
        const px = x + Math.sin((k / 16) * 2 * Math.PI) * r;
        const pz = z + Math.cos((k / 16) * 2 * Math.PI) * r;
        let near = 0;
        let clear = true;
        for (const npc of livePeds(harness)) {
          for (let t = tick; t <= tick + 16 && clear; t++) {
            pedestrians.planAt(npc, t, pose);
            if (Math.hypot(pose.x - px, pose.z - pz) < 2) clear = false;
          }
          pedestrians.planAt(npc, tick + 15, pose);
          if (Math.hypot(pose.x - px, pose.z - pz) < 15) near++;
        }
        if (clear && near >= 1) return { x: px, z: pz };
      }
    }
    throw new Error('Kein ruhiger Tatort gefunden');
  }

  /** Vier Wände und ein Dach, 1,5 m um den Punkt, 2,5 m hoch. */
  function room(x: number, z: number): BoxDef[] {
    const wall = (id: string, cx: number, cz: number, hx: number, hz: number): BoxDef => ({
      id,
      kind: 'wall',
      center: [cx, 1.25, cz],
      halfExtents: [hx, 1.25, hz],
    });
    return [
      wall('n', x, z + 1.5, 1.6, 0.1),
      wall('s', x, z - 1.5, 1.6, 0.1),
      wall('e', x + 1.5, z, 0.1, 1.6),
      wall('w', x - 1.5, z, 0.1, 1.6),
      { id: 'roof', kind: 'block', center: [x, 2.6, z], halfExtents: [1.7, 0.1, 1.7] },
    ];
  }

  it('Angriff Heat-Falle: hinter Wänden sieht kein Passant die Tat, in der Kontrolle schon', async () => {
    const control = await setup();
    const spot = sidewalkSpot(1);
    const thief = join(control, 'r', spot.x, spot.z);
    run(control, 9);
    const at = quietSpot(control, spot.x, spot.z);
    const walled = await setup(levelWith(...room(at.x, at.z)));
    const thief2 = join(walled, 'r', spot.x, spot.z);
    run(walled, 9);
    expect(livePeds(walled)).toEqual(livePeds(control));
    peds(control).witnessAct(thief.player, 'crime', { x: at.x, y: 0.05, z: at.z });
    peds(walled).witnessAct(thief2.player, 'crime', { x: at.x, y: 0.05, z: at.z });
    runToCheck(control);
    runToCheck(walled);
    expect(peds(control).pendingReports()).toBeGreaterThan(0);
    expect(fleeing(control).length).toBeGreaterThan(0);
    expect(peds(walled).pendingReports()).toBe(0);
    expect(fleeing(walled)).toEqual([]);
  });

  it('Meldung erst nach 150 Ticks, sie nennt nur den Täter, Polizisten werden nie gemeldet', async () => {
    const h = await setup();
    const spot = sidewalkSpot(1);
    const thief = join(h, 'r', spot.x, spot.z);
    const mate = join(h, 'm', spot.x + 1, spot.z);
    const cop = join(h, 'c', spot.x - 1, spot.z, 'police');
    run(h, 9);
    const raise = vi.spyOn(h.system<HeatApi>('heat'), 'raise');
    const sighting = vi.spyOn(h.system<DispatchApi>('dispatch'), 'sighting');
    peds(h).witnessAct(cop.player, 'lethalShot', cop.player.state);
    runToCheck(h);
    expect(peds(h).pendingReports()).toBe(0);
    peds(h).witnessAct(thief.player, 'crime', thief.player.state);
    runToCheck(h);
    const witnesses = peds(h).pendingReports();
    expect(witnesses).toBeGreaterThan(0);
    run(h, 149);
    expect(raise).not.toHaveBeenCalled();
    expect(sighting).not.toHaveBeenCalled();
    run(h, 1);
    // Mehrere Zeugen derselben Tat heben einmal (Abklingzeit), melden aber jeder.
    expect(raise.mock.calls).toEqual([[thief.player, 'witness']]);
    expect(sighting).toHaveBeenCalledTimes(witnesses);
    for (const call of sighting.mock.calls) expect(call[0]).toBe(thief.player);
    void mate;
  });

  it('durch Zeugen höchstens Heat 2 und pro Täter einmal in 900 Ticks', async () => {
    const h = await setup();
    const spot = sidewalkSpot(1);
    const thief = join(h, 'r', spot.x, spot.z);
    const other = join(h, 'o', spot.x + 2, spot.z);
    run(h, 9);
    const heat = h.system<HeatApi>('heat');
    const raise = vi.spyOn(heat, 'raise');
    const sighting = vi.spyOn(h.system<DispatchApi>('dispatch'), 'sighting');
    peds(h).witnessAct(thief.player, 'crime', thief.player.state);
    runToCheck(h);
    run(h, 150);
    expect(raise).toHaveBeenCalledTimes(1);
    // Zweite Tat 200 Ticks später, neue Zeugen: keine weitere Stufe, aber eine Sichtung.
    run(h, 50);
    const sightings = sighting.mock.calls.length;
    peds(h).witnessAct(thief.player, 'crime', { x: spot.x + 3, y: 0.05, z: spot.z + 3 });
    runToCheck(h);
    run(h, 150);
    expect(raise).toHaveBeenCalledTimes(1);
    if (peds(h).pendingReports() === 0)
      expect(sighting.mock.calls.length).toBeGreaterThan(sightings);
    // Wer schon Heat 2 hat, steigt durch Zeugen nicht weiter.
    heat.raiseTo(other.player, 2);
    peds(h).witnessAct(other.player, 'crime', other.player.state);
    runToCheck(h);
    run(h, 150);
    expect(raise.mock.calls.filter(([who]) => who === other.player)).toEqual([]);
  });

  it('Strahl-Budget: höchstens witnessRaysPerSecond Strahlen pro Sekunde, der Rest zählt als Überlauf', async () => {
    const h = await setup(LEVEL, { limits: { ped: { witnessRaysPerSecond: 1 } } });
    const spot = sidewalkSpot(1);
    const thief = join(h, 'r', spot.x, spot.z);
    run(h, 9);
    // Tatort: dort, wo die meisten Passanten bis 15 m stehen.
    const npcs = h.world.npcs;
    const all = livePeds(h);
    const around = (npc: number): number =>
      all.filter(
        (other) => Math.hypot(npcs.x[other]! - npcs.x[npc]!, npcs.z[other]! - npcs.z[npc]!) <= 15,
      ).length;
    const center = all.reduce((best, npc) => (around(npc) > around(best) ? npc : best), all[0]!);
    expect(around(center)).toBeGreaterThanOrEqual(2);
    const at = { x: npcs.x[center]!, y: 0.05, z: npcs.z[center]! };
    const before = h.world.stats.get('witness_ray_overflow_total');
    peds(h).witnessAct(thief.player, 'crime', at);
    runToCheck(h);
    expect(h.world.stats.get('witness_ray_overflow_total')).toBeGreaterThan(before);
    // Ein Strahl in dieser Sekunde: höchstens ein Zeuge.
    expect(peds(h).pendingReports()).toBeLessThanOrEqual(1);
  });

  it('Schattenregel: Ohne freien Platz flieht kein Zeuge und kein Passant wird festgehalten', async () => {
    const h = await setup(LEVEL, { limits: { traffic: { maxShadows: 0 } } });
    const spot = sidewalkSpot(1);
    const thief = join(h, 'r', spot.x, spot.z);
    run(h, 9);
    const npc = walkerNear(h, spot.x, spot.z);
    expect(npc).toBeGreaterThanOrEqual(0);
    expect(peds(h).hold(npc, 60)).toBe(false);
    expect(h.world.npcs.state[npc]).toBe(NpcState.Plan);
    peds(h).witnessAct(thief.player, 'crime', thief.player.state);
    runToCheck(h);
    expect(fleeing(h)).toEqual([]);
    expect(h.world.stats.get('npc_shadow_full')).toBeGreaterThan(0);
    expect(h.system<TrafficSystem>('traffic').freeShadows()).toBe(0);
  });
});

describe('Ausweichen (4.5)', () => {
  /** Ein Fahrzeug 5 m hinter dem Passanten, das mit 10 m/s in seiner Gehrichtung auf ihn zufährt. */
  function rammer(harness: Harness, npc: number): Vehicle {
    const npcs = harness.world.npcs;
    const yaw = npcs.yaw[npc]!;
    const fx = Math.sin(yaw);
    const fz = Math.cos(yaw);
    return {
      state: {
        x: npcs.x[npc]! - fx * 5,
        y: 0,
        z: npcs.z[npc]! - fz * 5,
        vx: fx * 10,
        vy: 0,
        vz: fz * 10,
      },
      def: { half: { x: 1, y: 0.7, z: 2.2 } },
    } as unknown as Vehicle;
  }

  /** Seitlicher Versatz quer zur Gehrichtung (der Rückstand liegt längs und zählt nicht). */
  function side(harness: Harness, npc: number, sx: number, sz: number): number {
    const npcs = harness.world.npcs;
    return (npcs.x[npc]! - npcs.planX[npc]!) * sx + (npcs.z[npc]! - npcs.planZ[npc]!) * sz;
  }

  it('weicht 1,2 m zur Seite, aber nie in eine Wand (Strahl auf Brusthöhe)', async () => {
    const open = await setup();
    const spot = sidewalkSpot(1);
    join(open, 'r', spot.x, spot.z);
    run(open, 9);
    const npc = walkerNear(open, spot.x, spot.z);
    expect(npc).toBeGreaterThanOrEqual(0);
    const npcs = open.world.npcs;
    const x = npcs.x[npc]!;
    const z = npcs.z[npc]!;
    // Gehwege laufen achsparallel: Die Ausweichseite ist (−cos, sin) der Gehrichtung.
    const yaw = npcs.yaw[npc]!;
    const sx = Math.round(-Math.cos(yaw));
    const sz = Math.round(Math.sin(yaw));
    expect(Math.abs(sx) + Math.abs(sz)).toBe(1);
    // Dieselbe Runde mit einer Wand 0,8 m neben dem Passanten auf dieser Seite.
    const wall: BoxDef = {
      id: 'side',
      kind: 'wall',
      center: [x + sx * 0.9, 1.5, z + sz * 0.9],
      halfExtents: [sx !== 0 ? 0.1 : 4, 1.5, sz !== 0 ? 0.1 : 4],
    };
    const walled = await setup(levelWith(wall));
    join(walled, 'r', spot.x, spot.z);
    run(walled, 9);
    expect(walled.world.npcs.x[npc]).toBe(x);
    peds(open).dodge(npc, rammer(open, npc));
    peds(walled).dodge(npc, rammer(walled, npc));
    expect(npcs.state[npc]).toBe(NpcState.Dodge);
    expect(walled.world.npcs.state[npc]).toBe(NpcState.Dodge);
    run(open, 1);
    run(walled, 1);
    expect(side(open, npc, sx, sz)).toBeCloseTo(1.2, 3);
    expect(side(walled, npc, sx, sz)).toBeGreaterThanOrEqual(0);
    expect(side(walled, npc, sx, sz)).toBeLessThanOrEqual(0.8 - 0.4 + 1e-3);
  });

  it('ein Fahrzeug unter 3 m/s oder ohne freien Schatten-Platz löst nichts aus', async () => {
    const h = await setup(LEVEL, { limits: { traffic: { maxShadows: 0 } } });
    const spot = sidewalkSpot(1);
    join(h, 'r', spot.x, spot.z);
    run(h, 9);
    const npc = walkerNear(h, spot.x, spot.z);
    expect(npc).toBeGreaterThanOrEqual(0);
    peds(h).dodge(npc, rammer(h, npc));
    expect(h.world.npcs.state[npc]).toBe(NpcState.Plan);
    // Ein echtes Fahrzeug im Schritttempo neben dem Passanten: Er bleibt auf dem Plan.
    const vehicles = h.system<VehiclesApi>('vehicles');
    const npcs = h.world.npcs;
    const slow = vehicles.spawn(1, { x: npcs.x[npc]! - 4, y: 0, z: npcs.z[npc]! }, 0, 'owned');
    expect(slow).toBeDefined();
    run(h, 6);
    expect(npcs.state[npc]).toBe(NpcState.Plan);
  });
});

describe('Unverletzbar (4.5, Abschnitt 7 "Passanten als Schutzschild")', () => {
  /** Winkel, mit denen das Fadenkreuz der Server-Kamera genau auf point zeigt (wie combat.test). */
  function aimAt(sim: SimWorld, feet: Vec3, point: Vec3): Angles {
    let angles = anglesTo({ x: feet.x, y: feet.y + CAMERA.pivotHeight, z: feet.z }, point);
    for (let i = 0; i < 8; i++) {
      angles = anglesTo(cameraPosition(sim, feet, angles.yaw, angles.pitch, false), point);
    }
    return angles;
  }

  function eventsOf<T extends ServerEvent['type']>(
    conn: FakeConnection,
    type: T,
  ): Extract<ServerEvent, { type: T }>[] {
    return conn
      .events()
      .flatMap((message) => message.events)
      .filter((event): event is Extract<ServerEvent, { type: T }> => event.type === type);
  }

  /** Waagerechter Abstand von p zur Strecke a-b. */
  function offLine(a: Vec3, b: Vec3, p: { x: number; z: number }): number {
    const dx = b.x - a.x;
    const dz = b.z - a.z;
    const t = Math.max(0, Math.min(1, ((p.x - a.x) * dx + (p.z - a.z) * dz) / (dx * dx + dz * dz)));
    return Math.hypot(a.x + dx * t - p.x, a.z + dz * t - p.z);
  }

  it('Schuss geht durch Passanten: Das Ziel dahinter wird getroffen, der Passant bleibt unberührt', async () => {
    const h = await setup();
    const spot = sidewalkSpot(1);
    const watcher = join(h, 'w', spot.x, spot.z);
    run(h, 9);
    const npc = walkerNear(h, spot.x, spot.z);
    expect(npc).toBeGreaterThanOrEqual(0);
    const npcs = h.world.npcs;
    const pedestrians = peds(h);

    // Schütze und Ziel quer zur Gehrichtung, der Passant beim Schuss genau dazwischen. Die Lage
    // zum Schusszeitpunkt kommt aus dem Plan: Ohne Störung ist sie die echte.
    const settle = 40;
    const fireTick = h.shard.currentTick + settle;
    const pose: PlanPose = { x: 0, y: 0, z: 0, yaw: 0, speed: 0 };
    expect(pedestrians.planAt(npc, fireTick, pose)).toBe(true);
    const across = { x: Math.cos(pose.yaw), z: -Math.sin(pose.yaw) };
    const shooterAt = { x: pose.x + across.x * 6, z: pose.z + across.z * 6 };
    const targetAt = { x: pose.x - across.x * 4, z: pose.z - across.z * 4 };
    const shooterConn = h.join('shooter', 'shooter', { side: 'crew' });
    const targetConn = h.join('target', 'target', { side: 'police' });
    const shooter = h.player('shooter');
    const target = h.player('target');
    const place = (player: Player, at: { x: number; z: number }): void => {
      player.state = { x: at.x, y: 0.05, z: at.z, vx: 0, vy: 0, vz: 0, flags: 0 };
    };
    const chest = (): Vec3 => ({ x: targetAt.x, y: 0.05 + 1.2, z: targetAt.z });
    const step = (fire: boolean): void => {
      place(shooter, shooterAt);
      place(target, targetAt);
      watcher.player.state = { ...watcher.player.state, x: watcher.x, z: watcher.z };
      const aim = aimAt(h.sim, shooter.state, chest());
      h.input(shooterConn, { ...aim, slot: 0, buttons: fire ? Button.Fire : 0 });
      h.input(targetConn, {});
      h.input(watcher.conn, {});
      h.ticks(1);
    };
    for (let i = 0; i < settle - 1; i++) step(false);
    h.system<LifecycleSystem>('lifecycle').breakProtection(target);
    const before = {
      state: npcs.state[npc],
      flags: npcs.flags[npc],
      generation: npcs.generation[npc],
      shadowPair: npcs.shadowPair[npc],
    };
    expect(before.state).toBe(NpcState.Plan);
    expect(before.shadowPair).toBe(-1);
    // Vorbedingung: Der Strahl von der Mündung zur Brust des Ziels geht durch den Passanten.
    const aim = aimAt(h.sim, shooter.state, chest());
    const muzzle = muzzlePosition(shooter.state, aim.yaw);
    expect(offLine(muzzle, chest(), pose)).toBeLessThan(0.3);
    step(true);
    expect(h.shard.currentTick).toBe(fireTick);
    expect(Math.hypot(npcs.x[npc]! - pose.x, npcs.z[npc]! - pose.z)).toBeLessThan(0.2);

    // Das Ziel ist getroffen: Der Passant hält den Schuss nicht auf.
    for (let i = 0; i < 5; i++) step(false);
    expect(target.comp.life.health).toBeLessThan(100);
    expect(eventsOf(shooterConn, EventType.HitConfirm).length).toBeGreaterThan(0);
    expect(eventsOf(targetConn, EventType.Damage).length).toBeGreaterThan(0);
    const shot = eventsOf(shooterConn, EventType.Shot).at(-1);
    expect(shot).toBeDefined();

    // Der Passant: kein Schaden, keine Störung, keine Flucht. Auch nach der nächsten
    // Zeugen-Prüfung nicht: Ein Schuss allein ist keine bezeugte Tat (nur witnessAct).
    const every = h.world.limits.ped.witnessCheckTicks;
    for (let i = 0; i < every + 2; i++) step(false);
    expect({
      state: npcs.state[npc],
      flags: npcs.flags[npc],
      generation: npcs.generation[npc],
      shadowPair: npcs.shadowPair[npc],
    }).toEqual(before);
    expect(npcs.kind[npc]).toBe(NpcKind.Pedestrian);
    expect(fleeing(h)).toEqual([]);
    expect(pedestrians.pendingReports()).toBe(0);

    // Gegenprobe: Meldet combat eine Tat (tödlicher Schuss eines Räubers), flieht der Zeuge.
    pedestrians.witnessAct(shooter, 'lethalShot', { ...shooter.state });
    for (let i = 0; i < every + 1; i++) step(false);
    expect(fleeing(h).length).toBeGreaterThan(0);
  });
});
