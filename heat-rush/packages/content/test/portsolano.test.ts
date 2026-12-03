import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import {
  DOOR_ID_BASE,
  EXTRACTION_NAMES,
  HIDE_SPOT_ID_BASE,
  PORT_SOLANO_MANIFEST_HASH,
  getLevel,
  levelHashOf,
  type BoxDef,
  type Vec3,
} from '../src/index';
import en from '../i18n/en.json';
import {
  BRIDGE_END_Z,
  BRIDGE_HALF,
  CLIFF_X,
  DISTRICT_IDS,
  DISTRICT_INFO,
  DISTRICT_RECTS,
  ENGINE_SHED,
  FREIGHT_TRACK_Z,
  HELIPAD_CENTER,
  HELIPAD_PLATEAU,
  HELIPAD_RAMP,
  JAIL,
  LOT_CELLS,
  MAP_BOUNDS,
  NORTH_SHORE_Z,
  PLATEAU_Y,
  PORT_SOLANO,
  PORT_SOLANO_CHUNKS,
  PORT_SOLANO_MARKS,
  SEWER_BOLLARD_GAP,
  SEWER_YARD,
  SMUGGLER_JETTY,
  SOUTH_SHORE_Z,
  TUNNEL_END_X,
  WATER_Y,
  boxHull,
  buildPortSolano,
  districtAt,
  lotSpots,
  sideNormal,
  tileSource,
  yawDir,
  type MapBox,
} from '../src/portsolano/index';

/*
 * Port Solano nach Prompt Kapitel 5 und docs/design/M5.md 3.2: Inhalt, Manifest-Hash, Lage der
 * Türen und Ausgänge, dichtester Bezirk. Die geometrischen Prüfungen arbeiten auf den Quadern
 * der Quelle, also genau auf dem, was in den Kacheln steht.
 */

const sha256 = (bytes: Uint8Array): string => createHash('sha256').update(bytes).digest('hex');
const source = buildPortSolano(true);
const solid = source.boxes.filter((b) => b.kind !== 'deco');
const marks = PORT_SOLANO_MARKS;

/** Raster der Kollisions-Quader nach ihrer Hülle, damit Punktabfragen schnell bleiben. */
class BoxIndex {
  private readonly cells = new Map<number, BoxDef[]>();
  private static readonly CELL = 16;

  constructor(boxes: readonly BoxDef[]) {
    for (const b of boxes) {
      const { min, max } = boxHull(b);
      for (
        let x = Math.floor(min[0] / BoxIndex.CELL);
        x <= Math.floor(max[0] / BoxIndex.CELL);
        x++
      ) {
        for (
          let z = Math.floor(min[2] / BoxIndex.CELL);
          z <= Math.floor(max[2] / BoxIndex.CELL);
          z++
        ) {
          const key = (x + 1000) * 4096 + (z + 1000);
          const list = this.cells.get(key);
          if (list) list.push(b);
          else this.cells.set(key, [b]);
        }
      }
    }
  }

  /** Quader, in denen der Punkt mit mindestens margin Abstand zu allen Seiten liegt. */
  inside(p: Vec3, margin = 0.01): BoxDef[] {
    const key =
      (Math.floor(p[0] / BoxIndex.CELL) + 1000) * 4096 + (Math.floor(p[2] / BoxIndex.CELL) + 1000);
    return (this.cells.get(key) ?? []).filter((b) => contains(b, p, margin));
  }
}

function contains(b: BoxDef, p: Vec3, margin: number): boolean {
  let dx = p[0] - b.center[0];
  let dy = p[1] - b.center[1];
  let dz = p[2] - b.center[2];
  if (b.rotation) {
    // In das System des Quaders drehen (mit der konjugierten Drehung).
    const [qx, qy, qz, qw] = b.rotation;
    const x = -qx;
    const y = -qy;
    const z = -qz;
    const tx = 2 * (y * dz - z * dy);
    const ty = 2 * (z * dx - x * dz);
    const tz = 2 * (x * dy - y * dx);
    const rx = dx + qw * tx + (y * tz - z * ty);
    const ry = dy + qw * ty + (z * tx - x * tz);
    const rz = dz + qw * tz + (x * ty - y * tx);
    dx = rx;
    dy = ry;
    dz = rz;
  }
  return (
    Math.abs(dx) < b.halfExtents[0] - margin &&
    Math.abs(dy) < b.halfExtents[1] - margin &&
    Math.abs(dz) < b.halfExtents[2] - margin
  );
}

const index = new BoxIndex(solid);

/** Punkte im Quader center ± half (Raster mit steps Teilen pro Achse). */
function samples(center: Vec3, half: Vec3, steps = 4): Vec3[] {
  const out: Vec3[] = [];
  for (let a = 0; a <= steps; a++) {
    for (let b = 0; b <= steps; b++) {
      for (let c = 0; c <= steps; c++) {
        out.push([
          center[0] + half[0] * (2 * (a / steps) - 1),
          center[1] + half[1] * (2 * (b / steps) - 1),
          center[2] + half[2] * (2 * (c / steps) - 1),
        ]);
      }
    }
  }
  return out;
}

/** Steht eine Figur mit den Füßen auf feet frei (Körper 0,7 × 1,8 m)? Liefert die Hindernisse. */
function bodyBlockers(feet: Vec3): string[] {
  const hits = new Set<string>();
  for (const p of samples([feet[0], feet[1] + 0.95, feet[2]], [0.33, 0.85, 0.33], 3)) {
    for (const b of index.inside(p)) hits.add(b.id);
  }
  return [...hits];
}

describe('Port Solano: Level 4', () => {
  it('ist über seine Nummer zu finden, hat Kacheln und keine eigenen Quader', () => {
    const listed = getLevel(4);
    expect(listed).toBe(PORT_SOLANO);
    // Server und Client vergleichen im Welcome den Level-Hash: Er kommt aus dem Manifest-Hash.
    expect(listed?.tiled?.manifestHash).toBe(PORT_SOLANO_MANIFEST_HASH);
    expect(PORT_SOLANO_MANIFEST_HASH).toMatch(/^[0-9a-f]{64}$/);
    expect(levelHashOf(PORT_SOLANO)).toBe(
      Number.parseInt(PORT_SOLANO_MANIFEST_HASH.slice(0, 8), 16),
    );
    expect(PORT_SOLANO.id).toBe(4);
    expect(PORT_SOLANO.boxes).toEqual([]);
    expect(PORT_SOLANO.tiled?.tiles).toHaveLength(256);
    expect(PORT_SOLANO.bounds).toEqual(MAP_BOUNDS);
    expect(PORT_SOLANO.waterY).toBe(WATER_Y);
  });

  it('trifft den Manifest-Hash im Repository (pnpm map:build -- --write nach jeder Änderung)', () => {
    const out = tileSource(source.boxes, sha256);
    expect(out.manifestHash).toBe(PORT_SOLANO.tiled?.manifestHash);
    expect(PORT_SOLANO.tiled?.tiles).toEqual(out.tiles.map((t) => t.ref));
    expect(PORT_SOLANO_CHUNKS).toEqual(out.chunks.map((c) => c.ref));
    expect(levelHashOf(PORT_SOLANO)).toBe(Number.parseInt(out.manifestHash.slice(0, 8), 16));
  });

  it('baut ohne Geometrie dieselben Türen, Verstecke, Zonen und Spawns wie mit', () => {
    expect(PORT_SOLANO.doors).toEqual(source.doors);
    expect(PORT_SOLANO.hideSpots).toEqual(source.hideSpots);
    expect(PORT_SOLANO.lightZones).toEqual(source.lightZones);
    expect(PORT_SOLANO.safeZones).toEqual(source.safeZones);
    expect(PORT_SOLANO.spawns).toEqual(source.spawns);
    expect(marks).toEqual(source.marks);
  });

  it('enthält nichts, was nur der Server wissen darf', () => {
    const text = JSON.stringify({ level: PORT_SOLANO, marks });
    for (const secret of [
      'extraction',
      'camera',
      'container',
      'roadblock',
      'laneGraph',
      'planSeed',
      'loot',
    ]) {
      expect(text.toLowerCase()).not.toContain(secret.toLowerCase());
    }
  });
});

describe('Port Solano: Inhalt nach Kapitel 5', () => {
  it('hat 7 Bezirke mit Namen, die die Karte lückenlos und ohne Überlappung teilen', () => {
    const districts = PORT_SOLANO.districts ?? [];
    expect(districts.map((d) => d.id)).toEqual([1, 2, 3, 4, 5, 6, 7]);
    for (const d of districts) {
      expect(d.nameKey in en, d.nameKey).toBe(true);
      expect(d.chunk).toBe(DISTRICT_INFO[d.id].chunk);
    }
    let area = 0;
    for (const id of DISTRICT_IDS) {
      for (const [x0, x1, z0, z1] of DISTRICT_RECTS[id]) area += (x1! - x0!) * (z1! - z0!);
    }
    expect(area).toBe(2048 * 2048);
    for (let x = -1016; x < 1024; x += 32) {
      for (let z = -1016; z < 1024; z += 32) {
        const owners = DISTRICT_IDS.filter((id) =>
          DISTRICT_RECTS[id].some(([x0, x1, z0, z1]) => x >= x0! && x < x1! && z >= z0! && z < z1!),
        );
        expect(owners, `${x}, ${z}`).toHaveLength(1);
      }
    }
  });

  it('hat jedes Wahrzeichen als geschlossene Hülle: Kronenturm, Golden Tide, Marisol, Villa Lacroix, Rangierhof', () => {
    expect(marks.landmarks.map((l) => l.nameKey).sort()).toEqual(
      [
        'place.crownTower',
        'place.goldenTide',
        'place.marisol',
        'place.railyard',
        'place.villaLacroix',
      ].sort(),
    );
    const expected: Record<string, number> = {
      'place.crownTower': 1,
      'place.goldenTide': 3,
      'place.marisol': 2,
      'place.railyard': 4,
      'place.villaLacroix': 5,
    };
    for (const landmark of marks.landmarks) {
      expect(landmark.nameKey in en).toBe(true);
      expect(districtAt(landmark.center[0], landmark.center[2])).toBe(expected[landmark.nameKey]);
      // Geschlossen: Die Mitte liegt in einem vollen Quader (Innenräume folgen mit den Heists).
      expect(index.inside(landmark.center).length, landmark.nameKey).toBeGreaterThan(0);
    }
  });

  it('hat das Hauptquartier mit 6 Zellen und die Reviere Hafen und Südstadt', () => {
    expect(marks.stations.map((s) => s.nameKey)).toEqual([
      'place.headquarters',
      'place.stationHarbor',
      'place.stationSouth',
    ]);
    expect(marks.stations.map((s) => districtAt(s.center[0], s.center[2]))).toEqual([7, 2, 6]);
    expect(marks.jailCells).toHaveLength(JAIL.count);
    // Jede Zelle ist zu: Wer darin steht, kommt nur durch ihre Tür hinaus (Tür zu = Wand).
    for (const cell of marks.jailCells) {
      expect(bodyBlockers(cell.position)).toEqual([]);
      const [x, , z] = cell.position;
      // Trennwände links und rechts, Rückwand, vorn die geschlossene Zellentür.
      expect(index.inside([x - JAIL.cellWidth / 2, 1, z], 0).length).toBeGreaterThan(0);
      expect(index.inside([x + JAIL.cellWidth / 2, 1, z], 0).length).toBeGreaterThan(0);
      expect(index.inside([x, 1, z + 2.05], 0).length).toBeGreaterThan(0);
      const door = PORT_SOLANO.doors?.find(
        (d) => Math.abs(d.center[0] - x) < 0.01 && Math.abs(d.center[2] - JAIL.frontZ) < 0.01,
      );
      expect(door?.closed).toBe(true);
    }
  });

  it('hat die 3 Crew-Spawns in Südstadt, Altem Hafen und Eisenwerk, mit Schutzzonen', () => {
    expect(marks.crewSpawns.map((p) => districtAt(p[0], p[2])).sort()).toEqual([2, 4, 6]);
    const crew = PORT_SOLANO.spawns.filter((s) => s.side === 'crew');
    const police = PORT_SOLANO.spawns.filter((s) => s.side === 'police');
    expect(crew).toHaveLength(24);
    expect(police).toHaveLength(24);
    expect(PORT_SOLANO.spawns.slice(0, 24).every((s) => s.side === 'crew')).toBe(true);
    for (const spawn of PORT_SOLANO.spawns) {
      const zone = PORT_SOLANO.safeZones?.find(
        (z) =>
          z.side === spawn.side &&
          Math.abs(spawn.position[0] - z.center[0]) <= z.halfExtents[0] &&
          Math.abs(spawn.position[2] - z.center[2]) <= z.halfExtents[2],
      );
      expect(zone, JSON.stringify(spawn.position)).toBeDefined();
    }
  });

  it('hat Kioske, Tankstellen und Geldautomaten vor allem in der Südstadt', () => {
    const inSouth = <T extends { district: number }>(list: readonly T[]): number =>
      list.filter((f) => f.district === 6).length;
    expect(inSouth(marks.kiosks)).toBeGreaterThanOrEqual(4);
    expect(inSouth(marks.atms)).toBeGreaterThanOrEqual(4);
    expect(marks.gasStations.filter((g) => g.counter.district === 6)).toHaveLength(2);
    for (const f of [...marks.kiosks, ...marks.atms, ...marks.gasStations.map((g) => g.counter)]) {
      expect(districtAt(f.stand[0], f.stand[2])).toBe(f.district);
    }
    expect(marks.atms.filter((f) => f.district === 1).length).toBeGreaterThanOrEqual(3);
  });

  it('hat für die 6 Extraction-Orte die passende Geometrie', () => {
    expect(Object.keys(EXTRACTION_NAMES)).toHaveLength(6);
    const at = (p: Vec3): BoxDef[] => index.inside(p, 0);
    // Küstenstraßen-Tunnel: Fahrbahn unter dem Fels, darüber die Decke.
    const tunnelZ = SOUTH_SHORE_Z + 8;
    expect(at([(CLIFF_X + TUNNEL_END_X) / 2, -0.5, tunnelZ]).some((b) => b.kind === 'road')).toBe(
      true,
    );
    expect(at([(CLIFF_X + TUNNEL_END_X) / 2, 20, tunnelZ]).length).toBeGreaterThan(0);
    expect(bodyBlockers([(CLIFF_X + TUNNEL_END_X) / 2, 0, tunnelZ])).toEqual([]);
    // Grenzbrücke Nord über dem Fluss.
    expect(at([1, -0.4, (NORTH_SHORE_Z + BRIDGE_END_Z) / 2]).some((b) => b.kind === 'road')).toBe(
      true,
    );
    expect(bodyBlockers([BRIDGE_HALF - 1, 0, (NORTH_SHORE_Z + BRIDGE_END_Z) / 2])).toEqual([]);
    // Schmugglerboot am Steg im Hafenbecken.
    const jetty: Vec3 = [(SMUGGLER_JETTY.x0 + SMUGGLER_JETTY.x1) / 2, -1, SMUGGLER_JETTY.z0 + 4];
    expect(at(jetty).some((b) => b.kind === 'ground')).toBe(true);
    // Güterzug im Eisenwerk.
    expect(at([700, 2, FREIGHT_TRACK_Z]).length).toBeGreaterThan(0);
    expect(bodyBlockers([700, 0, FREIGHT_TRACK_Z - 9])).toEqual([]);
    // Privat-Helipad auf dem Plateau des Palmhügels, über eine Rampe mit 5° erreichbar.
    expect(at([HELIPAD_CENTER[0], PLATEAU_Y - 0.5, HELIPAD_CENTER[1]]).length).toBeGreaterThan(0);
    expect(bodyBlockers([HELIPAD_CENTER[0], PLATEAU_Y + 0.05, HELIPAD_CENTER[1]])).toEqual([]);
    expect(HELIPAD_RAMP.run * Math.tan((5 * Math.PI) / 180)).toBeCloseTo(PLATEAU_Y, 6);
    // Abwasserkanal: Hof ohne Zufahrt für Fahrzeuge.
    expect(
      bodyBlockers([(SEWER_YARD.x0 + SEWER_YARD.x1) / 2, 0, (SEWER_YARD.z0 + SEWER_YARD.z1) / 2]),
    ).toEqual([]);
  });

  it('lässt in den Hof des Abwasserkanals nur Figuren, kein Fahrzeug', () => {
    // Angriff: Ein Räuber will mit dem Fahrzeug an den Punkt „nur zu Fuß“. Jede Lücke in der
    // Umrandung des Hofs muss schmaler sein als das schmalste Fahrzeug (1,7 m).
    const y = SEWER_YARD;
    const solidAt = (x: number, z: number): boolean => index.inside([x, 0.5, z], 0).length > 0;
    let longestGap = 0;
    let gap = 0;
    let passable = false;
    for (let x = y.x0 - 0.1; x <= y.x1 + 0.1; x += 0.05) {
      if (solidAt(x, y.z0 + 0.2)) {
        if (gap > 0.71 && gap < 1.7) passable = true;
        gap = 0;
      } else {
        gap += 0.05;
        longestGap = Math.max(longestGap, gap);
      }
    }
    expect(longestGap).toBeLessThan(1.7);
    expect(longestGap).toBeGreaterThanOrEqual(SEWER_BOLLARD_GAP - 0.1);
    expect(passable).toBe(true);
    for (let z = y.z0 + 0.5; z < y.z1; z += 0.25) {
      expect(solidAt(y.x0 - 0.2, z), `West ${z}`).toBe(true);
      expect(solidAt(y.x1 + 0.2, z), `Ost ${z}`).toBe(true);
    }
    for (let x = y.x0; x < y.x1; x += 0.25) expect(solidAt(x, y.z1 + 0.2), `Nord ${x}`).toBe(true);
  });

  it('legt Wasser unter waterY und das Plateau des Helipads auf PLATEAU_Y', () => {
    for (const b of source.boxes.filter((box) => box.kind === 'water')) {
      expect(b.center[1] + b.halfExtents[1]).toBeLessThanOrEqual(WATER_Y);
    }
    const plateau = source.boxes.find(
      (b) =>
        b.kind === 'ground' &&
        Math.abs(b.center[0] - (HELIPAD_PLATEAU.x0 + HELIPAD_PLATEAU.x1) / 2) < 0.01 &&
        Math.abs(b.center[2] - (HELIPAD_PLATEAU.z0 + HELIPAD_PLATEAU.z1) / 2) < 0.01,
    );
    expect(plateau && plateau.center[1] + plateau.halfExtents[1]).toBe(PLATEAU_Y);
  });

  it('hat 6 Parkplätze mit je 50 Stellplätzen auf befahrbarem Boden', () => {
    expect(LOT_CELLS).toHaveLength(6);
    const spots = LOT_CELLS.flatMap((c) => lotSpots(c.i, c.j));
    expect(spots).toHaveLength(300);
    for (const spot of spots) {
      expect([0, 32768]).toContain(spot.yaw);
      // Grundfläche der Limousine (4,6 × 1,8 m) mit Abstand: frei von Hindernissen.
      for (const p of samples([spot.x, 0.8, spot.z], [0.95, 0.6, 2.35], 3)) {
        expect(index.inside(p), `${spot.x}, ${spot.z}`).toEqual([]);
      }
    }
  });
});

describe('Port Solano: Türen, Ausgänge und Standplätze liegen frei', () => {
  it('nummeriert Türen und Verstecke lückenlos und hält die Obergrenzen ein', () => {
    const doors = PORT_SOLANO.doors ?? [];
    const spots = PORT_SOLANO.hideSpots ?? [];
    expect(doors.map((d) => d.id)).toEqual(doors.map((_, n) => DOOR_ID_BASE + n));
    expect(spots.map((s) => s.id)).toEqual(spots.map((_, n) => HIDE_SPOT_ID_BASE + n));
    expect(doors.length).toBeGreaterThan(100);
    expect(doors.length).toBeLessThanOrEqual(512);
    expect(spots.length).toBeGreaterThan(150);
  });

  it('hat keine Tür in der Geometrie', () => {
    for (const door of PORT_SOLANO.doors ?? []) {
      const shrunk: Vec3 = [
        door.halfExtents[0] - 0.02,
        door.halfExtents[1] - 0.02,
        door.halfExtents[2] - 0.02,
      ];
      for (const p of samples(door.center, shrunk, 4)) {
        expect(
          index.inside(p).map((b) => b.id),
          `Tür ${door.id}`,
        ).toEqual([]);
      }
    }
  });

  it('hat keinen Ausgang eines Verstecks in der Geometrie, und jeder Sehschlitz liegt frei', () => {
    for (const spot of PORT_SOLANO.hideSpots ?? []) {
      expect(bodyBlockers(spot.exit), `Versteck ${spot.id}`).toEqual([]);
      expect(index.inside(spot.slit.origin), `Schlitz ${spot.id}`).toEqual([]);
      // Der Anker liegt im Schrank oder in der Kiste: Das Versteck ist ein echter Quader.
      expect(
        index.inside([spot.anchor[0], spot.anchor[1] + 0.5, spot.anchor[2]], 0).length,
      ).toBeGreaterThan(0);
    }
  });

  it('lässt an jedem Spawn, jeder Zelle, jedem Delikt-Ziel und jeder Garage Platz für eine Figur', () => {
    for (const spawn of PORT_SOLANO.spawns) expect(bodyBlockers(spawn.position)).toEqual([]);
    const fixtures = [...marks.kiosks, ...marks.atms, ...marks.gasStations.map((g) => g.counter)];
    for (const f of fixtures) {
      expect(bodyBlockers(f.stand), JSON.stringify(f.stand)).toEqual([]);
      // Die Fläche, an der man steht, zeigt zur Figur.
      const n = yawDir(Math.round((f.yaw * 24) / 65536));
      expect((f.stand[0] - f.face[0]) * n.dx + (f.stand[2] - f.face[2]) * n.dz).toBeGreaterThan(0);
    }
    for (const g of marks.garages) {
      expect(index.inside(g.terminal), JSON.stringify(g.terminal)).toEqual([]);
      const dir = yawDir(Math.round((g.bayYaw * 24) / 65536));
      // Stellplatz: Streifenwagen (4,8 × 1,9 m) in Fahrtrichtung, frei von Hindernissen.
      const along = Math.abs(dir.dz) > 0.5;
      const half: Vec3 = along ? [1.0, 0.7, 2.45] : [2.45, 0.7, 1.0];
      for (const p of samples([g.bay[0], 0.85, g.bay[2]], half, 3)) {
        expect(index.inside(p), `Garage ${JSON.stringify(g.bay)}`).toEqual([]);
      }
    }
  });

  it('hat in jeder Halle mit Tür einen freien Innenraum', () => {
    for (const hall of marks.halls) {
      expect(hall.doors.length).toBeGreaterThan(0);
      // Ein Punkt in der Halle, 3 m hinter der ersten Tür, ist frei.
      const n = sideNormal(hall.doors[0]!);
      const p: Vec3 = [
        hall.center[0] + n.dx * (hall.halfExtents[0] - 3),
        0.05,
        hall.center[2] + n.dz * (hall.halfExtents[2] - 3),
      ];
      expect(bodyBlockers(p), JSON.stringify(hall.center)).toEqual([]);
    }
  });
});

describe('Port Solano: dichtester Bezirk', () => {
  /**
   * Kollisions-Quader plus öffentliche NPC-Plätze (Stellplätze) pro Fläche. Die Plätze für
   * fahrende Fahrzeuge und Passanten kennt nur der Server: portsolano-content.test.ts rechnet
   * dort mit allen und kommt zum selben Bezirk.
   */
  function densityByDistrict(): Map<number, number> {
    const counts = new Map<number, number>(DISTRICT_IDS.map((id) => [id, 0]));
    for (const b of solid) {
      const d = districtAt(b.center[0], b.center[2]);
      counts.set(d, counts.get(d)! + 1);
    }
    for (const c of LOT_CELLS) {
      for (const spot of lotSpots(c.i, c.j))
        counts.set(spot.district, counts.get(spot.district)! + 1);
    }
    const out = new Map<number, number>();
    for (const id of DISTRICT_IDS) {
      const area = DISTRICT_RECTS[id].reduce(
        (sum, [x0, x1, z0, z1]) => sum + (x1! - x0!) * (z1! - z0!),
        0,
      );
      out.set(id, counts.get(id)! / (area / 10_000));
    }
    return out;
  }

  it('ist die Neonmeile', () => {
    const density = densityByDistrict();
    const sorted = [...density.entries()].sort((a, b) => b[1] - a[1]);
    expect(sorted[0]![0]).toBe(3);
    // Deutlich vor dem Zweiten, damit eine kleine Änderung der Karte die Messung nicht verschiebt.
    expect(sorted[0]![1]).toBeGreaterThan(1.2 * sorted[1]![1]);
  });

  it('hat in jedem Bezirk Geometrie, die Darstellungs-Kacheln auch', () => {
    for (const id of DISTRICT_IDS) {
      expect(
        source.boxes.filter((b: MapBox) => districtAt(b.center[0], b.center[2]) === id).length,
      ).toBeGreaterThan(200);
      expect(PORT_SOLANO_CHUNKS.filter((c) => c.district === id)).toHaveLength(3);
    }
    expect(ENGINE_SHED.x1 - ENGINE_SHED.x0).toBeGreaterThan(40);
  });
});
