/*
 * Messszene (docs/design/M5.md 1.3 und 6, Kapitel 10), ohne Browser: Blickpunkte, Belegung und
 * Budgets. Die Szene selbst (bench.ts, bench.html) läuft nur im Dev-Server und gehört nicht zum
 * Produktions-Build. Alles hier ist fest und ohne Zufall: Jeder Lauf zeigt dasselbe Bild.
 */
import type { RemoteEntity } from '@heatrush/client-core';
import { NPC_OUTFITS, type DistrictDef } from '@heatrush/content';
import {
  Activity,
  EntityFlag,
  LootTier,
  NPC_MIN_TIER,
  PlayerStatus,
  Weather,
  packLook,
  packVehicleLook,
} from '@heatrush/protocol';
import { DAY, steadyEnv, type EnvState } from '@heatrush/sim';
import type { QualityName } from './quality';
import type { VehicleFrame } from './vehicles';

/** Belegung aus Kapitel 10: so viel muss ein Bild aushalten. */
export const BENCH_LOAD = Object.freeze({
  /** Spielerfiguren im Bild, davon höchstens 24 voll (MAX_FULL_FIGURES, eigene Figur mitgezählt). */
  figures: 79,
  fullFigures: 24,
  playerVehicles: 40,
  npcVehicles: 60,
  pedestrians: 100,
  viewpoints: 12,
});

/** Budgets pro Bild aus Kapitel 10. "high" hat kein Budget (nur Desktop mit Reserve). */
export const BENCH_BUDGETS: Readonly<
  Partial<Record<QualityName, { drawCalls: number; triangles: number }>>
> = Object.freeze({
  low: { drawCalls: 300, triangles: 500_000 },
  medium: { drawCalls: 800, triangles: 1_500_000 },
});

/** Regen bei Nacht: die teuerste Umgebung (Regen, Scheinwerfer, beleuchtete Zonen). */
export const BENCH_ENV: EnvState = steadyEnv(Weather.Rain, DAY.midnight, 0);

export interface Viewpoint {
  x: number;
  y: number;
  z: number;
  /** Blickrichtung in Bogenmaß (0 nach +Z). */
  yaw: number;
}

/** Höhe der Straße in Port Solano (Spawns und Wege liegen auf 0). */
export const BENCH_GROUND = 0;

/**
 * Zwölf feste Blickpunkte: die Mitte jedes Bezirks (größte Fläche) und die Wege zwischen
 * benachbarten Bezirken. Blick jeweils zur Mitte der Stadt, wo die meisten Gebäude stehen.
 * Die Höhe ist die der Straße, nicht der Boden des Bezirks-Quaders: Der reicht weit unter die
 * Straße, damit jede Figur sicher darin steht.
 */
export function benchViewpoints(
  districts: readonly DistrictDef[],
  count = 12,
  ground = BENCH_GROUND,
): Viewpoint[] {
  const centers: { x: number; y: number; z: number }[] = [];
  for (const district of districts) {
    let best: { x: number; z: number; area: number } | null = null;
    for (const zone of district.area) {
      const area = zone.halfExtents[0] * zone.halfExtents[2];
      if (best === null || area > best.area) {
        best = { x: zone.center[0], z: zone.center[2], area };
      }
    }
    if (best) centers.push({ x: best.x, y: ground, z: best.z });
  }
  if (centers.length === 0) centers.push({ x: 0, y: ground, z: 0 });
  const middle = centers.reduce(
    (sum, point) => ({ x: sum.x + point.x / centers.length, z: sum.z + point.z / centers.length }),
    { x: 0, z: 0 },
  );
  const points = [...centers];
  for (let i = 0; points.length < count; i++) {
    const a = centers[i % centers.length]!;
    const b = centers[(i + 1) % centers.length]!;
    const t = centers.length === 1 ? 0.5 + i * 0.1 : 0.5;
    points.push({ x: a.x + (b.x - a.x) * t, y: ground, z: a.z + (b.z - a.z) * t });
  }
  return points.slice(0, count).map((point) => {
    const dx = middle.x - point.x;
    const dz = middle.z - point.z;
    // Steht der Punkt in der Mitte, blickt er nach Norden.
    const yaw = Math.hypot(dx, dz) < 1 ? 0 : Math.atan2(dx, dz);
    return { x: point.x, y: point.y + 2, z: point.z, yaw };
  });
}

/** Stelle Nummer `index` von `count` in einem Fächer vor dem Blickpunkt (fest, ohne Zufall). */
function fan(view: Viewpoint, index: number, count: number, near: number, far: number) {
  const golden = 0.6180339887;
  const spread = ((index * golden) % 1) * 1.6 - 0.8;
  const distance = near + (far - near) * ((index + 0.5) / count);
  const angle = view.yaw + spread;
  return {
    x: view.x + Math.sin(angle) * distance,
    z: view.z + Math.cos(angle) * distance,
    facing: angle + Math.PI,
  };
}

const ANGLE_Q16 = 65536 / (Math.PI * 2);

/**
 * Figuren um einen Blickpunkt: 79 Spieler (bewaffnet, also nie wie Passanten) und 100
 * Passanten (nur Outfit, Stufe 2). Die Bodenhöhe ist die des Blickpunkts.
 */
export function benchFigures(view: Viewpoint): RemoteEntity[] {
  const ground = view.y - 2;
  const out: RemoteEntity[] = [];
  for (let i = 0; i < BENCH_LOAD.figures - 1; i++) {
    const at = fan(view, i, BENCH_LOAD.figures, 6, 140);
    out.push({
      id: 256 + i,
      x: at.x,
      y: ground,
      z: at.z,
      yaw: Math.round((((at.facing % (Math.PI * 2)) + Math.PI * 2) % (Math.PI * 2)) * ANGLE_Q16),
      pitch: 0,
      flags: EntityFlag.Grounded,
      status: PlayerStatus.Alive,
      look: packLook({
        weapon: 1 + (i % 3),
        outfit: i % 2 === 0 ? i % 20 : 32 + (i % 8),
        loot: i % 5 === 0 ? LootTier.Bag : LootTier.None,
        hot: false,
        heat: 0,
      }),
      activity: Activity.None,
      left: 0,
      tier: i < 30 ? 0 : 1,
    });
  }
  for (let i = 0; i < BENCH_LOAD.pedestrians; i++) {
    const at = fan(view, i + 7, BENCH_LOAD.pedestrians + 7, 4, 120);
    const outfit = NPC_OUTFITS[i % NPC_OUTFITS.length] ?? 1;
    out.push({
      id: 1024 + i,
      x: at.x + 1.5,
      y: ground,
      z: at.z,
      yaw: (i * 9973) % 65536,
      pitch: 0,
      flags: EntityFlag.Grounded,
      status: PlayerStatus.Alive,
      look: packLook({ weapon: 0, outfit, loot: LootTier.None, hot: false, heat: 0 }),
      activity: Activity.None,
      left: 0,
      tier: NPC_MIN_TIER + (i % 2),
    });
  }
  return out;
}

/** Fahrzeuge um einen Blickpunkt: 40 Spielerfahrzeuge (Modelle 1 bis 5) und 60 NPC-Fahrzeuge. */
export function benchVehicles(view: Viewpoint): VehicleFrame[] {
  const ground = view.y - 2;
  const total = BENCH_LOAD.playerVehicles + BENCH_LOAD.npcVehicles;
  const out: VehicleFrame[] = [];
  for (let i = 0; i < total; i++) {
    const player = i < BENCH_LOAD.playerVehicles;
    const at = fan(view, i + 3, total + 3, 10, 220);
    const half = at.facing / 2;
    out.push({
      id: 4096 + i,
      model: player ? 1 + (i % 5) : 6 - (i % 2) * 5,
      x: at.x,
      y: ground,
      z: at.z,
      qx: 0,
      qy: Math.sin(half),
      qz: 0,
      qw: Math.cos(half),
      steer: ((i % 5) - 2) / 4,
      look: packVehicleLook({
        paint: i % 16,
        siren: player && i % 5 === 4 && i % 2 === 0,
        // Nachts fahren alle mit Licht (Scheinwerfer ohne Schalter).
        light: true,
        flat: 0,
        damage: i % 4,
        tier: player ? 1 : 2,
        mine: false,
        seizable: false,
      }),
      seats: [0, 0, 0, 0],
    });
  }
  return out;
}

export interface BenchSample {
  viewpoint: number;
  drawCalls: number;
  triangles: number;
  fullFigures: number;
  crowd: number;
  vehicles: number;
  rainDrops: number;
  frameMs: number;
}

export interface BenchResult {
  profile: QualityName;
  samples: BenchSample[];
  maxDrawCalls: number;
  maxTriangles: number;
  budget: { drawCalls: number; triangles: number } | null;
  /** true: Jeder Blickpunkt hält das Budget und nie mehr als 24 volle Figuren. */
  pass: boolean;
}

/** Wertet die Blickpunkte eines Profils gegen die Budgets aus. */
export function benchResult(profile: QualityName, samples: readonly BenchSample[]): BenchResult {
  const maxDrawCalls = Math.max(0, ...samples.map((sample) => sample.drawCalls));
  const maxTriangles = Math.max(0, ...samples.map((sample) => sample.triangles));
  const budget = BENCH_BUDGETS[profile] ?? null;
  const fullOk = samples.every((sample) => sample.fullFigures <= BENCH_LOAD.fullFigures);
  const pass =
    samples.length > 0 &&
    fullOk &&
    (budget === null || (maxDrawCalls <= budget.drawCalls && maxTriangles <= budget.triangles));
  return { profile, samples: [...samples], maxDrawCalls, maxTriangles, budget, pass };
}
