/**
 * Der Rechenkern des Bakes: Sichtbarkeit zwischen zwei Zellen und zwischen Zelle und Objekt.
 * Derselbe Kern läuft im aufrufenden Thread (Tests) und in jedem Worker.
 */
import type { LevelDef } from '@heatrush/content';
import { SimWorld } from '@heatrush/sim';
import { CellSampler, FIXED_POINTS, type CellPool } from './cells';
import { Geometry } from './geometry';
import { bakeObjects, type BakeObject } from './objects';
import { Rng, mixSeed } from './random';
import { RayCaster } from './rays';
import type { PvsGrid, ServerLevelDef } from './server';

/** Stellgrößen des Bakes. Sie stehen im Manifest: Ändert sich eine, wird alles neu gerechnet. */
export interface BakeParams {
  /** Fester Startwert aller Stichproben. */
  seed: number;
  /** Feste Strahlen pro Zellpaar (je zur Hälfte in beide Richtungen). */
  fixedRays: number;
  /** Zufällige Strahlen pro Zellpaar. */
  randomRays: number;
  /** Zellpaare bis zu diesem Abstand (in Zellen) bekommen nearFactor-mal so viele Zufallsstrahlen. */
  nearCells: number;
  nearFactor: number;
  /** Blick- und Zielpunkte pro Zelle. */
  eyes: number;
  targets: number;
  /** So viele Blickpunkte einer Zelle werden gegen die neun Punkte jedes Objekts geprüft. */
  objectEyes: number;
}

/**
 * Startwerte aus docs/design/M3.md 4.3 und 10.3: 32 feste Strahlen und 256 Stichproben pro
 * Zellpaar. Nahe Paare bekommen mehr: Dort sind Durchblicke durch Türen und Fenster häufig
 * und schmal, und dort stört eine zu spät gezeigte Figur am meisten.
 */
export const DEFAULT_BAKE_PARAMS: BakeParams = Object.freeze({
  seed: 0x48525056,
  fixedRays: 32,
  randomRays: 256,
  nearCells: 4,
  nearFactor: 4,
  eyes: 64,
  targets: 64,
  objectEyes: 32,
});

/** Alles, was ein Rechenkern zum Arbeiten braucht. Lässt sich an einen Worker übergeben. */
export interface BakeContext {
  level: LevelDef;
  content: ServerLevelDef;
  grid: PvsGrid;
  params: BakeParams;
  /** Pro Spalte, aus CellSampler.columnLimits(). */
  floors: Float32Array;
  ceilings: Float32Array;
  /** Pro Zelle 1, wenn dort eine Figur sein kann. */
  valid: Uint8Array;
  /** Pro Zelle 1, wenn sie in diesem Lauf neu gerechnet wird. */
  affected: Uint8Array;
}

/** Ergebnis für eine Zelle. */
export interface CellResult {
  cell: number;
  /** Sichtbare Zellen unter denen, für die diese Zelle zuständig ist. */
  visible: number[];
  /** IDs der Objekte, die von hier sichtbar sein können, aufsteigend. */
  objects: number[];
}

export interface CoreStats {
  pairs: number;
  rays: number;
  shortcuts: number;
  rejectedPoints: number;
}

/** So viele Zellen behält ein Kern ihre Punkte, bevor er alle verwirft und neu erzeugt. */
// TODO(HR) M8: Speicher pro Worker auf der Produktions-Hardware messen und die Grenze nachstellen.
const POOL_CACHE_LIMIT = 50_000;

export class BakeCore {
  readonly stats: CoreStats = { pairs: 0, rays: 0, shortcuts: 0, rejectedPoints: 0 };
  private readonly sampler: CellSampler;
  private readonly rays: RayCaster;
  private readonly objects: BakeObject[];
  private readonly pools = new Map<number, CellPool | null>();
  private readonly rng = new Rng(0);
  private readonly perLayer: number;

  private constructor(
    private readonly context: BakeContext,
    private readonly sim: SimWorld,
  ) {
    const geometry = new Geometry(context.level);
    this.sampler = new CellSampler(geometry, context.grid);
    this.rays = new RayCaster(sim, geometry);
    this.perLayer = context.grid.columns * context.grid.rows;
    // Objektpunkte, die in Geometrie stecken, können nie gesehen werden und kosten nur Strahlen.
    this.objects = bakeObjects(context.level, context.content, context.grid).map((object) => {
      const kept: number[] = [];
      for (let point = 0; point < object.points.length; point += 3) {
        const x = object.points[point]!;
        const y = object.points[point + 1]!;
        const z = object.points[point + 2]!;
        if (!this.rays.inside(x, y, z)) kept.push(x, y, z);
      }
      return { ...object, points: Float64Array.from(kept) };
    });
  }

  static async create(context: BakeContext): Promise<BakeCore> {
    // Gebacken wird mit offenen Türen: Eine Tür ist dann kein Hindernis, und was die Tabelle
    // erlaubt, gilt bei jedem Zustand der Türen.
    const sim = await SimWorld.create({ ...context.level, doors: [] });
    return new BakeCore(context, sim);
  }

  dispose(): void {
    this.sim.dispose();
  }

  private pool(cell: number): CellPool | null {
    let pool = this.pools.get(cell);
    if (pool === undefined) {
      if (this.pools.size >= POOL_CACHE_LIMIT) this.pools.clear();
      const { floors, ceilings, params } = this.context;
      pool = this.sampler.buildPool(
        cell,
        floors,
        ceilings,
        params.seed,
        params.eyes,
        params.targets,
        this.rays,
      );
      if (pool !== null) this.stats.rejectedPoints += pool.rejected;
      this.pools.set(cell, pool);
    }
    return pool;
  }

  private ray(from: CellPool, eye: number, to: CellPool, target: number): boolean {
    const eyes = from.eyes;
    const targets = to.targets;
    return this.rays.free(
      eyes[eye * 3]!,
      eyes[eye * 3 + 1]!,
      eyes[eye * 3 + 2]!,
      targets[target * 3]!,
      targets[target * 3 + 1]!,
      targets[target * 3 + 2]!,
    );
  }

  /**
   * Kann aus einer der beiden Zellen ein Punkt der anderen gesehen werden? Die Antwort hängt
   * nur von den beiden Zellen ab (low < high), nicht davon, wer fragt: Ein Teil-Bake kommt
   * deshalb auf dasselbe Ergebnis wie ein voller.
   */
  private pairVisible(low: number, high: number, near: boolean): boolean {
    const a = this.pool(low);
    const b = this.pool(high);
    if (a === null || b === null) return false;
    this.stats.pairs++;
    const forward = a.eyeCount > 0 && b.targetCount > 0;
    const backward = b.eyeCount > 0 && a.targetCount > 0;
    if (!forward && !backward) return false;
    const { params } = this.context;

    // Feste Strahlen: die fest gewählten Blickpunkte gegen wechselnde feste Zielpunkte.
    const half = params.fixedRays >> 1;
    for (let index = 0; index < half; index++) {
      if (
        forward &&
        this.ray(
          a,
          index % Math.min(FIXED_POINTS, a.eyeCount),
          b,
          (index * 5 + 3) % Math.min(FIXED_POINTS, b.targetCount),
        )
      ) {
        return true;
      }
      if (
        backward &&
        this.ray(
          b,
          index % Math.min(FIXED_POINTS, b.eyeCount),
          a,
          (index * 5 + 3) % Math.min(FIXED_POINTS, a.targetCount),
        )
      ) {
        return true;
      }
    }

    // Stichproben mit festem Startwert, abwechselnd in beide Richtungen.
    const rng = this.rng;
    rng.reseed(mixSeed(mixSeed(params.seed, low), high));
    const samples = params.randomRays * (near ? params.nearFactor : 1);
    for (let index = 0; index < samples; index++) {
      // Abwechselnd, solange beide Richtungen Punkte haben.
      if (forward && ((index & 1) === 0 || !backward)) {
        if (this.ray(a, rng.below(a.eyeCount), b, rng.below(b.targetCount))) return true;
      } else if (this.ray(b, rng.below(b.eyeCount), a, rng.below(a.targetCount))) {
        return true;
      }
    }
    return false;
  }

  private objectVisible(pool: CellPool, object: BakeObject): boolean {
    const eyes = Math.min(this.context.params.objectEyes, pool.eyeCount);
    const points = object.points;
    for (let eye = 0; eye < eyes; eye++) {
      const ex = pool.eyes[eye * 3]!;
      const ey = pool.eyes[eye * 3 + 1]!;
      const ez = pool.eyes[eye * 3 + 2]!;
      for (let point = 0; point < points.length; point += 3) {
        if (this.rays.free(ex, ey, ez, points[point]!, points[point + 1]!, points[point + 2]!)) {
          return true;
        }
      }
    }
    return false;
  }

  /**
   * Rechnet eine Zelle: alle Paare in ihrem Fenster, für die sie zuständig ist, und alle
   * Objekte. Zuständig ist bei zwei neu gerechneten Zellen die mit der kleineren Nummer, sonst
   * die neu gerechnete.
   */
  bakeCell(cell: number): CellResult {
    const { grid, valid, affected, params } = this.context;
    const result: CellResult = { cell, visible: [], objects: [] };
    if (valid[cell] === 0) return result;
    const pool = this.pool(cell);
    if (pool === null) return result;
    const rem = cell % this.perLayer;
    const row = (rem / grid.columns) | 0;
    const column = rem - row * grid.columns;
    const radius = grid.radius;
    for (let layer = 0; layer < grid.layers.length; layer++) {
      for (let dz = -radius; dz <= radius; dz++) {
        const otherRow = row + dz;
        if (otherRow < 0 || otherRow >= grid.rows) continue;
        for (let dx = -radius; dx <= radius; dx++) {
          const otherColumn = column + dx;
          if (otherColumn < 0 || otherColumn >= grid.columns) continue;
          const other = layer * this.perLayer + otherRow * grid.columns + otherColumn;
          if (other === cell || valid[other] === 0) continue;
          if (affected[other] === 1 && other < cell) continue;
          const near = Math.max(Math.abs(dx), Math.abs(dz)) <= params.nearCells;
          const visible =
            cell < other
              ? this.pairVisible(cell, other, near)
              : this.pairVisible(other, cell, near);
          if (visible) result.visible.push(other);
        }
      }
    }
    for (const object of this.objects) {
      if (Math.abs(object.column - column) > radius || Math.abs(object.row - row) > radius)
        continue;
      if (this.objectVisible(pool, object)) result.objects.push(object.id);
    }
    result.objects.sort((x, y) => x - y);
    this.stats.rays = this.rays.rays;
    this.stats.shortcuts = this.rays.shortcuts;
    return result;
  }
}
