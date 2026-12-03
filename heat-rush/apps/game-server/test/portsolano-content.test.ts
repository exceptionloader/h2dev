import { createHash } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { CONTAINER_KINDS, NPC_OUTFITS, decodeTile, type Vec3 } from '@heatrush/content';
import {
  CAMERA_ID_BASE,
  CONTAINER_ID_BASE,
  CRIME_TARGET_ID_BASE,
  M4_OBJECTS_PER_KIND,
  OBJECTS_PER_KIND,
  SITE_ID_MAX,
  isGarageId,
} from '@heatrush/protocol';
import { SimWorld, type Quat4 } from '@heatrush/sim';
import { isLoopContent } from '../src/content/loop.server';
import {
  PEDESTRIAN_HEADWAY_TICKS,
  PedestrianPlan,
  SITE_CLEARANCE,
  TrafficPlan,
  VEHICLE_HEADWAY_TICKS,
  VEHICLE_MIN_GAP,
  circuitPose,
  guaranteedGap,
  nearestLane,
  traceFaces,
  type Circuit,
  type CircuitPose,
} from '../src/content/plan/index';
import {
  DISTRICT_IDS,
  DISTRICT_RECTS,
  PORT_SOLANO,
  PORT_SOLANO_MARKS,
  SEWER_BOLLARD_GAP,
  SEWER_YARD,
  TILES_PER_SIDE,
  buildPortSolano,
  districtAt,
  tileSource,
  type DistrictId,
} from '../src/content/plan/map';
import { PORTSOLANO_SERVER, isPortSolanoContent } from '../src/content/portsolano.server';
import { DEFAULT_LIMITS } from '../src/limits';

/**
 * Server-Daten von Port Solano (docs/design/M5.md 3.2, 4.4, 4.5, 4.7): die 6 Extraction-Punkte,
 * Stellen für Sperren, Fahrspuren und Fahrpläne ohne Konflikt, Parkplätze, Garagen und die
 * Teil-Welt aus Kacheln. Die Welt wird einmal aus der Quelle gebaut (wie tools/mapgen).
 */

const S = PORTSOLANO_SERVER;
const sha256 = (bytes: Uint8Array): string => createHash('sha256').update(bytes).digest('hex');
const tiled = tileSource(buildPortSolano(true).boxes, sha256);
let world: SimWorld;

function loadTiles(target: SimWorld, keep: (tx: number, tz: number) => boolean): void {
  for (const { ref, bytes } of tiled.tiles) {
    if (keep(ref.tx, ref.tz)) target.loadTile(ref.tx, ref.tz, decodeTile(bytes));
  }
}

beforeAll(async () => {
  world = await SimWorld.createTiled(PORT_SOLANO);
  loadTiles(world, () => true);
}, 60_000);

afterAll(() => {
  world.dispose();
});

function yawQuat(yaw: number): Quat4 {
  return { x: 0, y: Math.sin(yaw / 2), z: 0, w: Math.cos(yaw / 2) };
}

/** Steckt ein Quader (Mitte, halbe Maße, Richtung in rad) in Geometrie? */
function boxBlocked(center: Vec3, half: Vec3, yaw: number): boolean {
  const hit = world.castBox(
    { x: center[0], y: center[1], z: center[2] },
    { x: half[0], y: half[1], z: half[2] },
    yawQuat(yaw),
    0,
    1,
    0,
    0.001,
  );
  return hit !== null && hit.distance === 0;
}

/** Höhe des Bodens unter (x, z), gesucht von y aus nach unten, oder null. */
function groundBelow(x: number, y: number, z: number, reach = 3): number | null {
  const hit = world.raycast(x, y, z, 0, -1, 0, reach);
  return hit === null || hit.distance === 0 ? null : y - hit.distance;
}

function areaOf(id: DistrictId): number {
  return DISTRICT_RECTS[id].reduce((sum, r) => sum + (r[1]! - r[0]!) * (r[3]! - r[2]!), 0);
}

/** Abstand zweier Punkte in der Ebene. */
function flat(a: Vec3, b: Vec3): number {
  return Math.hypot(a[0] - b[0], a[2] - b[2]);
}

/** Lkw-Grundriss (größtes NPC-Fahrzeug, 7,5 × 2,4 m), 0,3 m über der Fahrbahn. */
const TRUCK_HALF: Vec3 = [1.2, 1.3, 3.75];

/** Punkte entlang eines Kurses im Abstand von etwa step Metern. */
function samples(circuit: Circuit, step: number): CircuitPose[] {
  const out: CircuitPose[] = [];
  const speed = circuit.length / circuit.lapTicks;
  const ticks = step / speed;
  for (let tau = 0; tau < circuit.lapTicks; tau += ticks) {
    const pose = { x: 0, y: 0, z: 0, yaw: 0, speed: 0 };
    circuitPose(circuit, tau, pose);
    out.push(pose);
  }
  return out;
}

describe('Port Solano: Server-Daten', () => {
  it('hat Delikt-Ziele, Kameras, Garagen, Fahrspuren und Stellen, nichts davon im öffentlichen Level', () => {
    expect(S.levelId).toBe(4);
    expect(isLoopContent(S)).toBe(true);
    expect(isPortSolanoContent(S)).toBe(true);
    expect(S.crimeTypes).toBeDefined();
    expect(S.lootTypes).toBeDefined();
    // Was nur der Server kennt, steht nicht im Level, das der Client bekommt (8.2).
    const json = JSON.stringify({ level: PORT_SOLANO, marks: PORT_SOLANO_MARKS });
    for (const secret of ['laneGraph', 'roadblock', 'planSeed', 'extractionPoints', 'cameras']) {
      expect(json).not.toContain(secret);
    }
  });

  it('die 6 Extraction-Punkte liegen frei an ihren Orten (Kapitel 5), der Kanal nur zu Fuß', () => {
    // Tunnel und Zug im Eisenwerk, Brücke und Helipad in den Palm Hills, Boot im Alten Hafen,
    // Kanal in der Südstadt.
    const districts: Record<number, DistrictId> = { 1: 4, 2: 5, 3: 2, 4: 4, 5: 5, 6: 6 };
    expect(S.extractionPoints.map((p) => p.id)).toEqual([1, 2, 3, 4, 5, 6]);
    for (const point of S.extractionPoints) {
      const [x, y, z] = point.center;
      expect(districtAt(x, z), `Punkt ${point.id}`).toBe(districts[point.id]);
      expect(point.footOnly).toBe(point.id === 6);
      expect(point.smallOnly).toBe(point.id === 6);
      // Kanal 3 m, Steg 4 m (halbe Breite des Stegs), sonst 6 m.
      expect(point.radius).toBe(point.id === 6 ? 3 : point.id === 3 ? 4 : 6);
      // Mitte und ein Ring bei 80 % des Radius: Boden darunter, keine Geometrie im Körper.
      const ring: [number, number][] = [[0, 0]];
      for (let k = 0; k < 8; k++) {
        const a = (k / 8) * 2 * Math.PI;
        ring.push([Math.sin(a) * point.radius * 0.8, Math.cos(a) * point.radius * 0.8]);
      }
      for (const [dx, dz] of ring) {
        const ground = groundBelow(x + dx, y + 1.5, z + dz);
        expect(ground, `Boden am Punkt ${point.id}`).not.toBeNull();
        expect(Math.abs(ground! - y), `Höhe am Punkt ${point.id}`).toBeLessThan(0.05);
        expect(world.isInsideGeometry(x + dx, y + 0.05, z + dz), `Punkt ${point.id}`).toBe(false);
      }
    }
  });

  it('Angriff: kein Fahrzeug kommt durch die Poller in den Kanal-Hof', () => {
    const sewer = S.extractionPoints.find((p) => p.id === 6)!;
    // Schmalstes Modell (Kleinwagen, 1,7 m breit) von der Küstenstraße nach Norden, an jeder
    // Stelle der Hofbreite, auch genau auf eine Lücke zielend.
    for (let x = SEWER_YARD.x0 - 1; x <= SEWER_YARD.x1 + 1; x += 0.1) {
      const startZ = SEWER_YARD.z0 - 6;
      const hit = world.castBox(
        { x, y: 0.9, z: startZ },
        { x: 0.85, y: 0.6, z: 1.95 },
        yawQuat(0),
        0,
        0,
        1,
        20,
      );
      expect(hit, `x = ${x.toFixed(1)}`).not.toBeNull();
      // Die Mitte des Wagens bleibt außerhalb der Zone.
      const reached = startZ + hit!.distance;
      expect(Math.hypot(x - sewer.center[0], reached - sewer.center[2])).toBeGreaterThan(
        sewer.radius,
      );
    }
    // Zu Fuß passt man durch: Eine Figur in der mittleren Lücke steckt nicht in Geometrie.
    const gapX = SEWER_YARD.x0 + SEWER_BOLLARD_GAP / 2 + 4 * (SEWER_BOLLARD_GAP + 0.4);
    expect(world.isInsideGeometry(gapX, 0.05, SEWER_YARD.z0 + 0.2)).toBe(false);
  });

  it('Stellen für Sperren: IDs 1..1023, mitten auf der Fahrbahn, 50 m Abstand zu Spawns, Wachen und allen 6 Punkten', () => {
    expect(DEFAULT_LIMITS.ptools.siteClearance).toBeLessThanOrEqual(SITE_CLEARANCE);
    expect(S.roadblockSites.length).toBeGreaterThan(300);
    expect(S.roadblockSites.length).toBeLessThanOrEqual(SITE_ID_MAX);
    const ids = S.roadblockSites.map((site) => site.id);
    expect(ids).toEqual(ids.map((_, k) => k + 1));
    const blocked: Vec3[] = [
      ...PORT_SOLANO.spawns.map((spawn) => spawn.position),
      ...PORT_SOLANO_MARKS.stations.map((station) => station.center),
      ...S.extractionPoints.map((point) => point.center),
    ];
    for (const site of S.roadblockSites) {
      for (const point of blocked)
        expect(flat(site.position, point)).toBeGreaterThan(SITE_CLEARANCE);
      // Quer über die Fahrbahn ist Platz für die Sperre (zwei Fahrzeuge Modell 7).
      const across = site.yaw === 0 ? [1, 0] : [0, 1];
      for (const s of [-site.halfWidth + 1, 0, site.halfWidth - 1]) {
        const x = site.position[0] + across[0]! * s;
        const z = site.position[2] + across[1]! * s;
        expect(groundBelow(x, 1.5, z), `Stelle ${site.id}`).toBeCloseTo(0, 3);
        expect(world.isInsideGeometry(x, 0.05, z), `Stelle ${site.id}`).toBe(false);
      }
    }
    // Angriff: An keinem der 6 Punkte, auch nicht an den gerade inaktiven, gibt es eine Stelle.
    for (const point of S.extractionPoints) {
      expect(S.roadblockSites.some((site) => flat(site.position, point.center) <= 50)).toBe(false);
    }
  });

  it('Fahrspuren: jede gerichtete Spur gehört genau einem Kurs, ein Lkw passt überall durch', () => {
    const faces = traceFaces();
    const keys = new Set<string>();
    for (const face of faces) {
      for (const edge of face) {
        const key = `${edge.i}/${edge.j}/${edge.dir}`;
        expect(keys.has(key)).toBe(false);
        keys.add(key);
      }
    }
    expect(S.laneGraph.circuits.length).toBe(faces.length);
    expect(S.laneGraph.circuits.filter((c) => c.outer)).toHaveLength(1);
    for (const circuit of S.laneGraph.circuits) {
      for (const pose of samples(circuit, 4)) {
        expect(groundBelow(pose.x, 1.5, pose.z), `Kurs ${circuit.index}`).toBeCloseTo(0, 3);
        expect(
          boxBlocked([pose.x, 1.6, pose.z], TRUCK_HALF, pose.yaw),
          `Kurs ${circuit.index} bei ${pose.x.toFixed(1)}/${pose.z.toFixed(1)}`,
        ).toBe(false);
      }
    }
  }, 120_000);

  it('Gehwege: Passanten laufen auf freiem Boden', () => {
    expect(S.sidewalks.length).toBe(S.laneGraph.circuits.length);
    for (const circuit of S.sidewalks) {
      for (const pose of samples(circuit, 4)) {
        expect(groundBelow(pose.x, 1.5, pose.z), `Gehweg ${circuit.index}`).toBeCloseTo(0, 3);
        expect(world.isInsideGeometry(pose.x, 0.05, pose.z), `Gehweg ${circuit.index}`).toBe(false);
      }
    }
  }, 120_000);

  it('Nagelgurt: nearestLane findet die Spurmitte und meldet den Gehweg als zu weit', () => {
    const segment = S.laneGraph.segments[10]!;
    const mx = (segment.x0 + segment.x1) / 2;
    const mz = (segment.z0 + segment.z1) / 2;
    const on = nearestLane(S.laneGraph, mx, mz);
    expect(on.distance).toBeCloseTo(0, 6);
    expect(on.yaw).toBe(segment.yaw);
    // Auf dem Gehweg daneben (rechts der Fahrtrichtung, 6,75 m von der Mittellinie) sind es 4 m
    // bis zur nächsten Spur: zu weit für einen Nagelgurt (4.7: höchstens 4 m, Grenze exklusiv).
    const rx = Math.cos(segment.yaw);
    const rz = -Math.sin(segment.yaw);
    const off = nearestLane(S.laneGraph, mx + rx * 4, mz + rz * 4);
    expect(off.distance).toBeCloseTo(4, 6);
  });

  it('Parkplätze: 300 freie Stellplätze, geparkt nur Modelle 1 bis 4', () => {
    expect(S.parking).toHaveLength(DEFAULT_LIMITS.traffic.parkingSpots);
    S.parking.forEach((spot, index) => {
      expect(spot.index).toBe(index);
      expect(districtAt(spot.position[0], spot.position[2])).toBe(spot.district);
      // Limousine (4,6 × 1,8 m) mit 0,3 m Luft über dem Boden.
      expect(boxBlocked([spot.position[0], 1, spot.position[2]], [0.9, 0.7, 2.3], spot.yaw)).toBe(
        false,
      );
      expect(groundBelow(spot.position[0], 1.5, spot.position[2])).toBeCloseTo(0, 3);
    });
    const plan = new TrafficPlan(S.laneGraph, 7, 480, S.parking.length);
    for (let spot = 0; spot < S.parking.length; spot++) {
      expect([1, 2, 3, 4]).toContain(plan.parkedModel[spot]);
      expect(plan.parkedPaint[spot]).toBeLessThan(16);
    }
  });

  it('Garagen: IDs im Block, Crew an den Crew-Spawns, Polizei an den Wachen, Stellplatz frei', () => {
    const ids = new Set<number>();
    for (const garage of S.garages) {
      expect(isGarageId(garage.id)).toBe(true);
      expect(ids.has(garage.id)).toBe(false);
      ids.add(garage.id);
      expect(garage.pad.yaw).toBeCloseTo((garage.yaw / 65536) * 2 * Math.PI, 9);
      const pad = garage.pad.position;
      const at: Vec3 = [garage.position.x, garage.position.y, garage.position.z];
      expect(
        boxBlocked([pad.x, 1, pad.z], [0.95, 0.7, 2.4], garage.pad.yaw),
        `Garage ${garage.id}`,
      ).toBe(false);
      // Der Bedienpunkt steht nah am Stellplatz.
      expect(flat(at, [pad.x, pad.y, pad.z])).toBeLessThan(8);
    }
    const near = (type: number, point: Vec3, range: number): boolean =>
      S.garages.some(
        (g) => g.type === type && flat([g.position.x, g.position.y, g.position.z], point) < range,
      );
    for (const spawn of PORT_SOLANO_MARKS.crewSpawns) expect(near(1, spawn, 60)).toBe(true);
    for (const station of PORT_SOLANO_MARKS.stations)
      expect(near(2, station.center, 90)).toBe(true);
  });

  it('Delikt-Ziele, Kameras, Container: IDs in ihren Blöcken, Punkte nicht in Geometrie', () => {
    expect(S.crimeTargets.length).toBe(
      PORT_SOLANO_MARKS.kiosks.length +
        PORT_SOLANO_MARKS.gasStations.length +
        PORT_SOLANO_MARKS.atms.length,
    );
    expect(new Set(S.crimeTargets.map((t) => t.key)).size).toBe(S.crimeTargets.length);
    S.crimeTargets.forEach((target, k) => {
      expect(target.id).toBe(CRIME_TARGET_ID_BASE + k);
      expect(target.key.startsWith('ps:')).toBe(true);
    });
    expect(S.cameras.length).toBeLessThanOrEqual(M4_OBJECTS_PER_KIND);
    // Kapitel 5: im Kronenviertel die meisten Kameras.
    const crown = S.cameras.filter((c) => districtAt(c.position[0], c.position[2]) === 1).length;
    expect(crown).toBeGreaterThan(S.cameras.length / 2);
    S.cameras.forEach((cam, k) => {
      expect(cam.id).toBe(CAMERA_ID_BASE + k);
      const a = (cam.yaw / 65536) * 2 * Math.PI;
      // Ein Strahl aus der Kamera in Blickrichtung trifft nicht sofort (Kamera steckt nicht in einer Wand).
      const hit = world.raycast(
        cam.position[0],
        cam.position[1],
        cam.position[2],
        Math.sin(a),
        0,
        Math.cos(a),
        2,
      );
      expect(hit === null || hit.distance > 0.5, `Kamera ${cam.id}`).toBe(true);
    });
    expect(S.containers.length).toBeGreaterThan(30);
    expect(S.containers.length).toBeLessThanOrEqual(OBJECTS_PER_KIND);
    S.containers.forEach((container, k) => {
      expect(container.id).toBe(CONTAINER_ID_BASE + k);
      expect(CONTAINER_KINDS[container.kind]).toBeDefined();
      const [x, y, z] = container.position;
      expect(groundBelow(x, y + 0.5, z)).toBeCloseTo(0, 3);
      expect(boxBlocked([x, 0.5, z], [0.45, 0.4, 0.45], 0), `Container ${container.id}`).toBe(
        false,
      );
    });
  });
});

describe('Port Solano: Fahrpläne', () => {
  it('480 Fahrzeuge und 900 Passanten, kein Kurs voller als sein Mindestabstand erlaubt', () => {
    const plan = new TrafficPlan(
      S.laneGraph,
      99,
      DEFAULT_LIMITS.traffic.planVehicles,
      S.parking.length,
    );
    const peds = new PedestrianPlan(S.sidewalks, 99, DEFAULT_LIMITS.ped.planPedestrians);
    expect(plan.count).toBe(480);
    expect(peds.count).toBe(900);
    expect(plan.perCircuit.reduce((a, b) => a + b, 0)).toBe(480);
    expect(peds.perCircuit.reduce((a, b) => a + b, 0)).toBe(900);
    for (const c of S.laneGraph.circuits) {
      expect(plan.perCircuit[c.index]! * VEHICLE_HEADWAY_TICKS).toBeLessThanOrEqual(c.lapTicks);
      expect(guaranteedGap(c)).toBeGreaterThanOrEqual(VEHICLE_MIN_GAP);
      expect(c.minSpeed).toBeGreaterThanOrEqual(8);
    }
    for (const c of S.sidewalks) {
      expect(peds.perCircuit[c.index]! * PEDESTRIAN_HEADWAY_TICKS).toBeLessThanOrEqual(c.lapTicks);
    }
    for (let index = 0; index < plan.count; index++) {
      expect([1, 2, 3, 4, 6]).toContain(plan.model[index]);
      expect(plan.paint[index]).toBeLessThan(16);
    }
    for (let index = 0; index < peds.count; index++)
      expect(NPC_OUTFITS).toContain(peds.outfit[index]);
  });

  it('die Plan-Lage ist eine reine Funktion aus Tick und Startwert, ohne inneren Zustand', () => {
    const a = new TrafficPlan(S.laneGraph, 1234, 480, 300);
    const b = new TrafficPlan(S.laneGraph, 1234, 480, 300);
    const other = new TrafficPlan(S.laneGraph, 1235, 480, 300);
    const pa = { x: 0, y: 0, z: 0, yaw: 0, speed: 0 };
    const pb = { ...pa };
    // b wird vorher kreuz und quer abgefragt: Das ändert nichts an späteren Antworten.
    for (let k = 0; k < 5000; k++) b.poseAt((k * 37) % 480, (k * 7919) % 100_000, pb);
    let differs = 0;
    for (const tick of [0, 1, 450, 9_000, 54_000, 1_000_003]) {
      for (let index = 0; index < 480; index += 7) {
        expect(a.poseAt(index, tick, pa)).toBe(true);
        b.poseAt(index, tick, pb);
        expect(pb).toEqual(pa);
        other.poseAt(index, tick, pb);
        if (pb.x !== pa.x || pb.z !== pa.z) differs++;
      }
    }
    expect(differs).toBeGreaterThan(0);
    // Eine Runde des Kurses später steht das Fahrzeug wieder an derselben Stelle.
    const circuit = a.circuit(3)!;
    a.poseAt(3, 1000, pa);
    a.poseAt(3, 1000 + circuit.lapTicks, pb);
    expect(pb.x).toBeCloseTo(pa.x, 6);
    expect(pb.z).toBeCloseTo(pa.z, 6);
    // Unbekannte Indizes: false, out bleibt unverändert.
    expect(a.poseAt(-1, 0, pa)).toBe(false);
    expect(a.poseAt(480, 0, pa)).toBe(false);
    expect(a.poseAt(1.5, 0, pa)).toBe(false);
    // Tempo im erlaubten Bereich: 0 nur beim Halt, sonst 8 bis 20 m/s.
    for (let tick = 0; tick < 3000; tick += 13) {
      a.poseAt(tick % 480, tick, pa);
      expect(pa.speed === 0 || (pa.speed >= 8 && pa.speed <= 20)).toBe(true);
      expect(pa.y).toBe(0);
    }
  });

  it('kein Kreuzungs-Konflikt: zwei Plan-Fahrzeuge kommen sich in 10 Minuten nie näher als eine Spurbreite', () => {
    const plan = new TrafficPlan(S.laneGraph, 0x5eed, 480, 300);
    const pose = { x: 0, y: 0, z: 0, yaw: 0, speed: 0 };
    const xs = new Float64Array(480);
    const zs = new Float64Array(480);
    const cell = 16;
    let minOther = Infinity;
    let minSame = Infinity;
    for (let tick = 0; tick < 18_000; tick += 3) {
      const grid = new Map<number, number[]>();
      for (let i = 0; i < 480; i++) {
        plan.poseAt(i, tick, pose);
        xs[i] = pose.x;
        zs[i] = pose.z;
        const key = (Math.floor(pose.x / cell) + 200) * 1000 + Math.floor(pose.z / cell) + 200;
        const list = grid.get(key);
        if (list) list.push(i);
        else grid.set(key, [i]);
      }
      for (let i = 0; i < 480; i++) {
        const gx = Math.floor(xs[i]! / cell) + 200;
        const gz = Math.floor(zs[i]! / cell) + 200;
        for (let dx = -1; dx <= 1; dx++) {
          for (let dz = -1; dz <= 1; dz++) {
            for (const j of grid.get((gx + dx) * 1000 + gz + dz) ?? []) {
              if (j <= i) continue;
              const d = Math.hypot(xs[i]! - xs[j]!, zs[i]! - zs[j]!);
              if (plan.circuitOf[i] === plan.circuitOf[j]) minSame = Math.min(minSame, d);
              else minOther = Math.min(minOther, d);
            }
          }
        }
      }
    }
    // Andere Kurse: mindestens zwei halbe Spuren (5,5 m Mitte zu Mitte, Lkw 2,4 m breit).
    expect(minOther).toBeGreaterThanOrEqual(5.49);
    expect(minSame).toBeGreaterThanOrEqual(VEHICLE_MIN_GAP);
  }, 60_000);

  it('dichtester Bezirk mit NPC-Plätzen ist die Neonmeile bei Nacht', () => {
    const plan = new TrafficPlan(S.laneGraph, 1, 480, 300);
    const peds = new PedestrianPlan(S.sidewalks, 1, 900);
    const score = new Map<DistrictId, number>(DISTRICT_IDS.map((id) => [id, 0]));
    const add = (id: DistrictId, n: number): void => {
      score.set(id, score.get(id)! + n);
    };
    for (const box of buildPortSolano(true).boxes) {
      if (box.kind !== 'deco') add(districtAt(box.center[0], box.center[2]), 1);
    }
    for (const spot of S.parking) add(spot.district, 1);
    const night = S.npcDensity.night;
    const day = S.npcDensity.day;
    for (const c of S.laneGraph.circuits) {
      if (!c.outer)
        add(
          c.district,
          (plan.perCircuit[c.index]! * night[c.district].cars) / day[c.district].cars,
        );
    }
    for (const c of S.sidewalks) {
      if (!c.outer) {
        add(
          c.district,
          (peds.perCircuit[c.index]! * night[c.district].pedestrians) / day[c.district].pedestrians,
        );
      }
    }
    const density = DISTRICT_IDS.map((id) => ({ id, value: score.get(id)! / areaOf(id) })).sort(
      (a, b) => b.value - a.value,
    );
    expect(density[0]!.id).toBe(3);
    // Neonmeile nachts doppelt so viele Passanten wie tags (Kapitel 5).
    expect(night[3].pedestrians).toBe(2 * day[3].pedestrians);
  });
});

describe('Port Solano: Kacheln im Server', () => {
  it('eine Teil-Welt aus 5 × 5 Kacheln liefert dieselben Strahlen wie die ganze Welt', async () => {
    // Mitten in der Neonmeile, im Kronenviertel und am Hafen.
    for (const [cx, cz] of [
      [7, 6],
      [9, 9],
      [3, 2],
    ] as const) {
      const part = await SimWorld.createTiled(PORT_SOLANO);
      try {
        loadTiles(part, (tx, tz) => Math.abs(tx - cx) <= 2 && Math.abs(tz - cz) <= 2);
        expect(part.loadedTiles).toBe(25);
        expect(TILES_PER_SIDE).toBe(16);
        // Feste Folge von Strahlen aus der mittleren Kachel, höchstens 128 m lang.
        let h = 0x1234567 + cx * 31 + cz;
        const next = (): number => {
          h = Math.imul(h ^ (h >>> 15), 0x2c1b3c6d) ^ Math.imul(h ^ (h >>> 12), 0x297a2d39);
          return ((h >>> 0) % 100_000) / 100_000;
        };
        for (let k = 0; k < 1500; k++) {
          const ox = -1024 + cx * 128 + next() * 128;
          const oz = -1024 + cz * 128 + next() * 128;
          const oy = 0.2 + next() * 20;
          const a = next() * 2 * Math.PI;
          const pitch = (next() - 0.5) * 0.6;
          const dx = Math.sin(a) * Math.cos(pitch);
          const dy = Math.sin(pitch);
          const dz = Math.cos(a) * Math.cos(pitch);
          const full = world.raycast(ox, oy, oz, dx, dy, dz, 128);
          const sub = part.raycast(ox, oy, oz, dx, dy, dz, 128);
          expect(sub).toEqual(full);
        }
      } finally {
        part.dispose();
      }
    }
  }, 60_000);
});
