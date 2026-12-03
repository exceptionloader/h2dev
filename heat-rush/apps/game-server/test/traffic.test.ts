/**
 * NPC-Verkehr (docs/design/M5.md 4.4, 8.1): Der Plan hängt nie von Spielern ab, Aktivierung bis
 * 200 m, Obergrenzen 120, 80 und 20, Schatten-Plätze, Bremsen und Rückkehr, volle Simulation.
 * Jede Regel, die ein Cheater als Sonar nutzen könnte (Abschnitt 7 "NPC als Sonar"), hat hier
 * einen Angriff.
 */
import { GRAYBOX_LEVEL, type BoxDef, type LevelDef } from '@heatrush/content';
import { afterEach, describe, expect, it } from 'vitest';
import type { PlanPose, VehiclesApi } from '../src/systems/api';
import { PORTSOLANO_SERVER, type PortSolanoServerDef } from '../src/content/portsolano.server';
import type { TrafficPlan } from '../src/content/plan';
import { yawUnitsOf, type TrafficSystem } from '../src/systems/traffic';
import { OpenPvs } from '../src/visibility/types';
import { recordObjectIds } from '../src/visibility/pvs';
import { NPC_REGIONS, NpcFlag, NpcKind, NpcState } from '../src/world/npcs';
import type { Player } from '../src/world/player';
import { createHarness, type Harness } from './helpers';

/** Ebene Fläche über ganz Port Solano: Hier zählen Plan und Regeln, nicht die Häuser. */
const FLOOR: BoxDef = {
  id: 'floor',
  kind: 'ground',
  center: [512, -1, 512],
  halfExtents: [720, 1, 720],
};
export const FLAT_LEVEL: LevelDef = {
  ...GRAYBOX_LEVEL,
  boxes: [FLOOR],
  bounds: { center: [512, 40, 512], halfExtents: [720, 80, 720] },
  safeZones: [],
};
/** Ohne Kameras: Sie heben die Heat, hier geht es um den Verkehr. */
const CONTENT: PortSolanoServerDef = { ...PORTSOLANO_SERVER, cameras: [] };

let h: Harness;
let h2: Harness | undefined;

afterEach(() => {
  h?.dispose();
  h2?.dispose();
  h2 = undefined;
});

async function setup(): Promise<Harness> {
  return createHarness({
    level: FLAT_LEVEL,
    content: CONTENT,
    pvs: new OpenPvs(FLAT_LEVEL, recordObjectIds(FLAT_LEVEL, CONTENT)),
  });
}

function trafficOf(harness: Harness): TrafficSystem {
  return harness.system<TrafficSystem>('traffic');
}

function planOf(harness: Harness): TrafficPlan {
  return (trafficOf(harness) as unknown as { plan: TrafficPlan }).plan;
}

function place(player: Player, x: number, z: number): void {
  player.state = { x, y: 0.05, z, vx: 0, vy: 0, vz: 0, flags: 0 };
}

function join(harness: Harness, uid: string, x: number, z: number): Player {
  harness.join(uid, uid);
  const player = harness.player(uid);
  place(player, x, z);
  return player;
}

/** Läuft ticks Ticks, die Figuren stehen still an ihrer Stelle. */
function run(harness: Harness, ticks: number, players: readonly Player[] = []): void {
  const spots = players.map((p) => ({ p, x: p.state.x, z: p.state.z }));
  harness.ticks(ticks, () => {
    for (const { p, x, z } of spots) place(p, x, z);
  });
}

function liveCars(harness: Harness): number[] {
  const npcs = harness.world.npcs;
  const out: number[] = [];
  for (let npc = 0; npc < npcs.capacity; npc++) {
    if (npcs.kind[npc] === NpcKind.Car) out.push(npc);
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

/** Ein Punkt auf einer Fahrspur in Bezirk 1 (Mitte eines Kurses). */
function laneSpot(): { x: number; z: number } {
  const circuit = CONTENT.laneGraph.circuits.find((c) => !c.outer && c.district === 1)!;
  // Anfang des ersten Abschnitts (Linie: Felder 5 und 6, siehe plan/lanes.ts).
  return { x: circuit.sections[5]!, z: circuit.sections[6]! };
}

describe('Fahrplan (4.4 "Fahrplan")', () => {
  it('der Plan hängt nie davon ab, wo Spieler sind oder was sie stören', async () => {
    h = await setup();
    h2 = await setup();
    const spot = laneSpot();
    // Lauf 1: niemand. Lauf 2: eine Figur an der Spur und ein Fahrzeug quer auf der Fahrbahn.
    const robber = join(h2, 'r', spot.x, spot.z);
    h2.system<VehiclesApi>('vehicles').spawn(1, { x: spot.x, y: 0, z: spot.z }, 0, 'owned');
    run(h, 90);
    run(h2, 90, [robber]);
    const a = planOf(h);
    const b = planOf(h2);
    expect(a.count).toBe(480);
    const poseA: PlanPose = { x: 0, y: 0, z: 0, yaw: 0, speed: 0 };
    const poseB: PlanPose = { ...poseA };
    for (const tick of [0, 1234, 54_000]) {
      for (let index = 0; index < a.count; index++) {
        a.poseAt(index, tick, poseA);
        b.poseAt(index, tick, poseB);
        expect(poseB).toEqual(poseA);
      }
    }
    expect(Array.from(b.parkedModel)).toEqual(Array.from(a.parkedModel));
    expect(Array.from(b.parkedPaint)).toEqual(Array.from(a.parkedPaint));
  });

  it('planAt ist eine reine Funktion aus Tick und Startwert und kennt nur lebende NPC-Fahrzeuge', async () => {
    h = await setup();
    const spot = laneSpot();
    const robber = join(h, 'r', spot.x, spot.z);
    run(h, 6, [robber]);
    const traffic = trafficOf(h);
    const cars = liveCars(h).filter((npc) => !(h.world.npcs.flags[npc]! & NpcFlag.Parked));
    expect(cars.length).toBeGreaterThan(0);
    const npc = cars[0]!;
    const first: PlanPose = { x: 0, y: 0, z: 0, yaw: 0, speed: 0 };
    const again: PlanPose = { ...first };
    expect(traffic.planAt(npc, 5000, first)).toBe(true);
    run(h, 30, [robber]);
    expect(traffic.planAt(npc, 5000, again)).toBe(true);
    expect(again).toEqual(first);
    // Ungültige Indizes und Passanten sind unbekannt.
    expect(traffic.planAt(-1, 0, again)).toBe(false);
    expect(traffic.planAt(9999, 0, again)).toBe(false);
    expect(traffic.planAt(npc, Number.NaN, again)).toBe(false);
  });
});

describe('Aktivierung bis 200 m (4.4 "Aktivierung", Abschnitt 7 "NPC als Sonar")', () => {
  it('ohne Figur kein NPC, mit Figur nur in Zellen bis 200 m, und jede Zelle hält ihr Kontingent', async () => {
    h = await setup();
    run(h, 6);
    expect(liveCars(h)).toHaveLength(0);
    const spot = laneSpot();
    const robber = join(h, 'r', spot.x, spot.z);
    run(h, 6, [robber]);
    const cars = liveCars(h);
    expect(cars.length).toBeGreaterThan(0);
    const npcs = h.world.npcs;
    const perCell = new Map<string, number>();
    const plan = planOf(h);
    for (const npc of cars) {
      const x = npcs.x[npc]!;
      const z = npcs.z[npc]!;
      expect(cellDistance(x, z, spot.x, spot.z)).toBeLessThanOrEqual(200);
      if (npcs.flags[npc]! & NpcFlag.Parked) continue;
      const key = `${Math.floor(x / 64)}:${Math.floor(z / 64)}`;
      perCell.set(key, (perCell.get(key) ?? 0) + 1);
      const district = plan.circuit(npcs.plan[npc]!)!.district;
      expect(perCell.get(key)).toBeLessThanOrEqual(
        Math.max(...Object.values(CONTENT.npcDensity.day).map((d) => d.cars)),
      );
      void district;
    }
    // Die Figur geht 600 m weiter: Die alten NPCs verschwinden, neue entstehen nur dort.
    place(robber, spot.x + 600 > 1000 ? spot.x - 600 : spot.x + 600, spot.z);
    const far = { x: robber.state.x, z: robber.state.z };
    run(h, 6, [robber]);
    for (const npc of liveCars(h)) {
      expect(cellDistance(npcs.x[npc]!, npcs.z[npc]!, far.x, far.z)).toBeLessThanOrEqual(200);
    }
  });

  it('Angriff Sonar: Eine zweite Figur 600 m entfernt ändert nichts an den NPCs um die erste', async () => {
    h = await setup();
    h2 = await setup();
    const spot = laneSpot();
    const a1 = join(h, 'a', spot.x, spot.z);
    const a2 = join(h2, 'a', spot.x, spot.z);
    const other = spot.x + 600 > 1000 ? spot.x - 600 : spot.x + 600;
    const b2 = join(h2, 'b', other, spot.z);
    run(h, 30, [a1]);
    run(h2, 30, [a2, b2]);
    const near = (harness: Harness): string[] => {
      const npcs = harness.world.npcs;
      return liveCars(harness)
        .filter((npc) => Math.hypot(npcs.x[npc]! - spot.x, npcs.z[npc]! - spot.z) <= 200)
        .map(
          (npc) =>
            `${npcs.flags[npc]! & NpcFlag.Parked ? 'p' : 'd'}${npcs.plan[npc]}@` +
            `${npcs.x[npc]!.toFixed(3)},${npcs.z[npc]!.toFixed(3)}`,
        )
        .sort();
    };
    expect(near(h2)).toEqual(near(h));
  });
});

describe('Obergrenzen 120, 80 und 20 (Kapitel 10, 4.4)', () => {
  it('höchstens 120 fahrende und 80 geparkte NPC-Fahrzeuge, auch wenn überall Figuren stehen', async () => {
    h = await setup();
    const players: Player[] = [];
    let n = 0;
    for (let x = 60; x < 1000; x += 220) {
      for (let z = 60; z < 1000; z += 220) players.push(join(h, `p${n++}`, x, z));
    }
    run(h, 9, players);
    const counts = trafficOf(h).counts();
    // Gemeinsamer Faktor je Zelle, der Rest nach größtem Bruchteil: genau 120, nie darüber.
    expect(counts.driving).toBe(120);
    expect(counts.parked).toBeLessThanOrEqual(80);
    expect(counts.parked).toBeGreaterThan(0);
    const npcs = h.world.npcs;
    expect(npcs.count(NpcKind.Car)).toBe(counts.driving + counts.parked);
    expect(npcs.count(NpcKind.Car)).toBeLessThanOrEqual(200);
  });

  it('höchstens 20 voll simulierte NPC-Fahrzeuge und 48 Schatten-Plätze, der Rest bleibt auf dem Plan', async () => {
    h = await setup();
    const players: Player[] = [];
    let n = 0;
    for (let x = 60; x < 1000; x += 220) {
      for (let z = 60; z < 1000; z += 220) players.push(join(h, `p${n++}`, x, z));
    }
    run(h, 9, players);
    const traffic = trafficOf(h);
    const vehicles = h.system<VehiclesApi>('vehicles');
    const rammer = vehicles.spawn(2, { x: 5, y: 0, z: 5 }, 0, 'owned')!;
    const npcs = h.world.npcs;
    const driving = liveCars(h).filter((npc) => !(npcs.flags[npc]! & NpcFlag.Parked));
    for (const npc of driving.slice(0, 30)) traffic.onHit(npc, rammer, 5);
    const simulated = [...h.world.vehicles.values()].filter((v) => v.origin === 'npc');
    expect(simulated).toHaveLength(20);
    for (const vehicle of simulated) {
      expect(vehicle.npc).toBeGreaterThanOrEqual(0);
      expect(npcs.flags[vehicle.npc]! & NpcFlag.Simulated).toBeTruthy();
      expect(npcs.vehicle[vehicle.npc]).toBe(vehicle.id);
    }
    expect(h.world.stats.get('npc_sim_full')).toBeGreaterThanOrEqual(10);
    // Die übrigen 10 sind ohne Platz geblieben: auf dem Plan, ohne Schatten.
    for (const npc of driving.slice(20, 30)) {
      expect(npcs.state[npc]).toBe(NpcState.Plan);
      expect(npcs.shadowPair[npc]).toBe(-1);
    }
    // Schatten: 20 belegt, noch 28 frei. Mehr als 48 gibt es nie.
    let taken = 0;
    for (const npc of driving.slice(30)) if (traffic.takeShadow(npc)) taken++;
    expect(taken).toBe(28);
    expect(traffic.counts().shadows).toBe(48);
  });
});

describe('Störung nach der Schattenregel (4.4 "Pro Tick", "Kollision")', () => {
  async function blockedCar(): Promise<{ npc: number; robber: Player }> {
    h = await setup();
    const spot = laneSpot();
    const robber = join(h, 'r', spot.x, spot.z);
    run(h, 3, [robber]);
    const npcs = h.world.npcs;
    const npc = liveCars(h).find((i) => !(npcs.flags[i]! & NpcFlag.Parked) && npcs.speed[i]! > 7);
    expect(npc).toBeDefined();
    return { npc: npc!, robber };
  }

  it('bremst vor einem Spielerfahrzeug in der Spur und kehrt danach mit 130 % auf den Plan zurück', async () => {
    const { npc, robber } = await blockedCar();
    const npcs = h.world.npcs;
    const yaw = npcs.yaw[npc]!;
    const ahead = {
      x: npcs.x[npc]! + Math.sin(yaw) * 9,
      y: 0,
      z: npcs.z[npc]! + Math.cos(yaw) * 9,
    };
    const vehicles = h.system<VehiclesApi>('vehicles');
    const block = vehicles.spawn(1, ahead, yawUnitsOf(yaw + Math.PI / 2), 'owned')!;
    run(h, 3, [robber]);
    expect(npcs.state[npc]).toBe(NpcState.Disturbed);
    expect(npcs.shadowPair[npc]).toBeGreaterThanOrEqual(0);
    const stopped = { x: npcs.x[npc]!, z: npcs.z[npc]! };
    run(h, 30, [robber]);
    // Steht, während die Plan-Lage weiterfährt.
    expect(npcs.x[npc]).toBeCloseTo(stopped.x, 5);
    expect(npcs.z[npc]).toBeCloseTo(stopped.z, 5);
    expect(Math.hypot(npcs.planX[npc]! - stopped.x, npcs.planZ[npc]! - stopped.z)).toBeGreaterThan(
      2,
    );
    vehicles.despawn(block);
    // Rückstand ~33 Ticks, Aufholen 0,3 pro Tick: nach gut 110 Ticks wieder auf dem Plan.
    run(h, 140, [robber]);
    expect(npcs.state[npc]).toBe(NpcState.Plan);
    expect(npcs.shadowPair[npc]).toBe(-1);
    expect(npcs.x[npc]).toBeCloseTo(npcs.planX[npc]!, 3);
  });

  it('Telemetrie npc_shadow (4.11): Anzahl, Dauer und abgelehnte Störungen je Art', async () => {
    const { npc, robber } = await blockedCar();
    const traffic = trafficOf(h);
    const npcs = h.world.npcs;
    traffic.drainShadowStats();
    const yaw = npcs.yaw[npc]!;
    const ahead = {
      x: npcs.x[npc]! + Math.sin(yaw) * 9,
      y: 0,
      z: npcs.z[npc]! + Math.cos(yaw) * 9,
    };
    const vehicles = h.system<VehiclesApi>('vehicles');
    const block = vehicles.spawn(1, ahead, yawUnitsOf(yaw + Math.PI / 2), 'owned')!;
    let began = -1;
    for (let i = 0; i < 3 && began < 0; i++) {
      run(h, 1, [robber]);
      if (npcs.shadowPair[npc]! >= 0) began = h.world.tick;
    }
    expect(began).toBeGreaterThan(0);
    const start = traffic.drainShadowStats();
    expect(start.vehicle.count).toBeGreaterThanOrEqual(1);
    expect(start.vehicle.active).toBeGreaterThanOrEqual(1);
    expect(start.vehicle.active + start.pedestrian.active).toBe(traffic.counts().shadows);
    // Nur sechs Zahlen je Art: kein NPC-Index, keine Lage, kein Spieler.
    expect(Object.keys(start.vehicle).sort()).toEqual(
      ['active', 'count', 'ended', 'rejected', 'ticksMax', 'ticksSum'].sort(),
    );
    vehicles.despawn(block);
    let ended = -1;
    for (let i = 0; i < 200 && ended < 0; i++) {
      run(h, 1, [robber]);
      if (npcs.shadowPair[npc]! < 0) ended = h.world.tick;
    }
    expect(ended).toBeGreaterThan(began);
    const back = traffic.drainShadowStats();
    expect(back.vehicle.ended).toBeGreaterThanOrEqual(1);
    expect(back.vehicle.ticksMax).toBeGreaterThanOrEqual(ended - began);
    expect(back.vehicle.ticksSum).toBeGreaterThanOrEqual(back.vehicle.ticksMax);

    // Abgelehnt: alle Plätze belegt, dann zwei weitere Versuche (wie npc_shadow_full).
    const others: number[] = [];
    while (traffic.freeShadows() > 0) {
      const other = npcs.alloc(NpcKind.Pedestrian);
      others.push(other);
      expect(traffic.takeShadow(other)).toBe(true);
    }
    const extra = npcs.alloc(NpcKind.Pedestrian);
    expect(traffic.takeShadow(extra)).toBe(false);
    expect(traffic.takeShadow(extra)).toBe(false);
    const full = traffic.drainShadowStats();
    expect(full.pedestrian.count).toBe(others.length);
    expect(full.pedestrian.rejected).toBe(2);
    expect(full.vehicle.rejected).toBe(0);
    expect(full.vehicle.active + full.pedestrian.active).toBe(h.world.limits.traffic.maxShadows);
    for (const other of others) traffic.freeShadow(other);
    const freed = traffic.drainShadowStats();
    // Im selben Tick freigegeben: beendet, Dauer 0, Zähler danach wieder 0.
    expect(freed.pedestrian).toMatchObject({ count: 0, ended: others.length, ticksMax: 0 });
    expect(traffic.drainShadowStats().pedestrian.ended).toBe(0);
  });

  it('feste Plätze: Plan-Fahrzeug i liegt immer auf seinem Platz, eine Waise weicht ihrem Zwilling aus', async () => {
    const { npc, robber } = await blockedCar();
    const traffic = trafficOf(h);
    const npcs = h.world.npcs;
    const index = npcs.plan[npc]!;
    // Der Platz hängt nur am Plan-Index, nie an der Reihenfolge, in der andere frei wurden.
    expect(npc).toBe(NPC_REGIONS.driving.base + index);
    for (const car of liveCars(h)) {
      const region = npcs.flags[car]! & NpcFlag.Parked ? NPC_REGIONS.parked : NPC_REGIONS.driving;
      expect(car).toBe(region.base + npcs.plan[car]!);
    }
    const yaw = npcs.yaw[npc]!;
    h.system<VehiclesApi>('vehicles').spawn(
      1,
      { x: npcs.x[npc]! + Math.sin(yaw) * 9, y: 0, z: npcs.z[npc]! + Math.cos(yaw) * 9 },
      yawUnitsOf(yaw + Math.PI / 2),
      'owned',
    );
    run(h, 3, [robber]);
    expect(npcs.state[npc]).toBe(NpcState.Disturbed);
    // Weit weg: Der Plan will das Fahrzeug nicht mehr. Es bleibt als Waise stehen (gestört, ohne
    // Plan-Platz, ohne Schatten), zählt aber nicht mehr zu den 120.
    place(robber, robber.state.x > 512 ? 40 : 980, robber.state.z > 512 ? 40 : 980);
    run(h, 6, [robber]);
    expect(npcs.kind[npc]).toBe(NpcKind.Car);
    expect(traffic.npcOfPlan(index)).toBe(-1);
    expect(npcs.planY[npc]).toBeLessThan(-1000);
    // Zurück an die Plan-Lage: Der Plan will es wieder. Die Waise zieht auf den Ausweich-Platz
    // ihres Schatten-Paars, der Zwilling fährt auf dem festen Platz nach dem Plan.
    const pair = npcs.shadowPair[npc]!;
    const pose: PlanPose = { x: 0, y: 0, z: 0, yaw: 0, speed: 0 };
    expect(planOf(h).poseAt(index, h.shard.currentTick + 3, pose)).toBe(true);
    place(robber, pose.x, pose.z);
    for (let i = 0; i < 6 && traffic.npcOfPlan(index) < 0; i++) run(h, 1, [robber]);
    expect(traffic.npcOfPlan(index)).toBe(npc);
    expect(npcs.state[npc]).toBe(NpcState.Plan);
    const displaced = NPC_REGIONS.displaced.base + pair;
    expect(npcs.kind[displaced]).toBe(NpcKind.Car);
    expect(npcs.plan[displaced]).toBe(index);
    expect(npcs.state[displaced]).toBe(NpcState.Disturbed);
    expect(npcs.shadowPair[displaced]).toBe(pair);
    expect(traffic.counts().shadows).toBe(1);
  });

  it('ohne freien Schatten-Platz beginnt keine Störung (npc_shadow_full)', async () => {
    const { npc, robber } = await blockedCar();
    const traffic = trafficOf(h);
    const npcs = h.world.npcs;
    // Alle 48 Plätze an andere NPCs vergeben.
    const others: number[] = [];
    for (let i = 0; i < 48; i++) {
      const other = npcs.alloc(NpcKind.Pedestrian);
      others.push(other);
      expect(traffic.takeShadow(other)).toBe(true);
    }
    const yaw = npcs.yaw[npc]!;
    const ahead = {
      x: npcs.x[npc]! + Math.sin(yaw) * 9,
      y: 0,
      z: npcs.z[npc]! + Math.cos(yaw) * 9,
    };
    h.system<VehiclesApi>('vehicles').spawn(1, ahead, 0, 'owned');
    run(h, 3, [robber]);
    expect(npcs.state[npc]).toBe(NpcState.Plan);
    expect(npcs.shadowPair[npc]).toBe(-1);
    // Auch kein Treffer kann sie dann voll simulieren.
    traffic.onHit(npc, [...h.world.vehicles.values()][0]!, 5);
    expect(npcs.flags[npc]! & NpcFlag.Simulated).toBe(0);
    expect(traffic.counts().shadows).toBe(48);
    for (const other of others) traffic.freeShadow(other);
    expect(traffic.counts().shadows).toBe(0);
  });

  it('nach einem Treffer volle Simulation, nach 300 Ticks Ruhe unbeobachtet zurück auf den Plan', async () => {
    const { npc, robber } = await blockedCar();
    const traffic = trafficOf(h);
    const npcs = h.world.npcs;
    const rammer = h.system<VehiclesApi>('vehicles').spawn(2, { x: 3, y: 0, z: 3 }, 0, 'owned')!;
    traffic.onHit(npc, rammer, 4);
    expect(traffic.isDisturbed(npc)).toBe(true);
    const real = h.world.vehicles.get(npcs.vehicle[npc]!)!;
    expect(real.origin).toBe('npc');
    expect(real.npc).toBe(npc);
    expect(real.paint).toBe(npcs.paint[npc]);
    // Ein zweiter Treffer legt kein zweites Fahrzeug an.
    traffic.onHit(npc, rammer, 4);
    expect([...h.world.vehicles.values()].filter((v) => v.origin === 'npc')).toHaveLength(1);
    // Ungültiger Impuls stört nichts.
    traffic.onHit(npc, rammer, Number.NaN);
    run(h, 320, [robber]);
    expect(h.world.vehicles.get(real.id)).toBeUndefined();
    if (npcs.kind[npc] === NpcKind.Car) {
      expect(npcs.state[npc]).toBe(NpcState.Plan);
      expect(npcs.flags[npc]! & NpcFlag.Simulated).toBe(0);
      expect(npcs.shadowPair[npc]).toBe(-1);
    }
  });
});

describe('Parkplätze (4.4 "Fahrplan", 4.6)', () => {
  it('festes Modell und Lack je Platz, parkedAt kennt den NPC, release leert den Platz für die Runde', async () => {
    h = await setup();
    const spot = CONTENT.parking[0]!;
    const robber = join(h, 'r', spot.position[0], spot.position[2]);
    run(h, 3, [robber]);
    const traffic = trafficOf(h);
    const npcs = h.world.npcs;
    const parked = CONTENT.parking.filter((p) => traffic.parkedAt(p.index) >= 0);
    expect(parked.length).toBeGreaterThan(0);
    const plan = planOf(h);
    for (const p of parked) {
      const npc = traffic.parkedAt(p.index);
      expect(npcs.model[npc]).toBe(plan.parkedModel[p.index]);
      expect(npcs.paint[npc]).toBe(plan.parkedPaint[p.index]);
      expect(npcs.x[npc]).toBe(Math.fround(p.position[0]));
      expect(npcs.speed[npc]).toBe(0);
    }
    expect(traffic.parkedAt(-1)).toBe(-1);
    expect(traffic.parkedAt(1e9)).toBe(-1);
    const target = parked[0]!;
    const npc = traffic.parkedAt(target.index);
    traffic.release(npc);
    expect(traffic.parkedAt(target.index)).toBe(-1);
    run(h, 30, [robber]);
    // Gestohlen bleibt gestohlen: Der Platz wird in dieser Runde nicht neu belegt.
    expect(traffic.parkedAt(target.index)).toBe(-1);
  });
});
