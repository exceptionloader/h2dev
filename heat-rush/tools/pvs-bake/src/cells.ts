/**
 * Wo in einer Zelle kann eine Figur sein, und von wo schaut sie? Daraus entstehen pro Zelle
 * feste Mengen von Blickpunkten und Zielpunkten, zwischen denen der Bake Strahlen zieht.
 *
 * Grundlage ist ein Gitter von Senkrechten im Abstand von 0,5 m. Eine Figur ist 0,7 m breit:
 * Wo sie steht oder fällt, liegt immer eine dieser Senkrechten in ihrem Körper. Deshalb sind
 * die Aussagen "hier kann niemand sein" (ungültige Zelle, Boden, Decke) verlässlich und keine
 * Stichprobe.
 */
import { BODY, CAMERA, MOVE } from '@heatrush/sim';
import { thinBoxProbes, type Geometry } from './geometry';
import { Rng, mixSeed } from './random';
import type { RayCaster } from './rays';
import type { PvsGrid } from './server';

/** Abstand der Senkrechten. Muss kleiner sein als die Breite einer Figur. */
export const PROBE_STEP = 0.5;
/** Blickpunkte liegen so weit über dem Fußpunkt: bis zur höchsten Lage der Kamera. */
export const EYE_MIN = 0.1;
export const EYE_MAX = CAMERA.pivotHeight + CAMERA.distance;
/** Zielpunkte: der Körper von den Füßen bis zum Scheitel. */
export const TARGET_MIN = 0.1;
export const TARGET_MAX = 2 * BODY.halfHeight;
/** Eine Fläche zählt als Standfläche, wenn darüber so viel frei ist. */
const HEADROOM = 2 * BODY.halfHeight - 0.1;
/** Füße stehen so weit über der Fläche (Sicherheitsabstand der Bewegung). */
const FEET_OFFSET = 0.02;
/** Abstand der Punkte zu Decke und Boden ihres freien Abschnitts. */
const SURFACE_GAP = 0.05;
/** Unter dem tiefsten Boden einer Spalte gilt mit dieser Toleranz: unter der Karte. */
const FLOOR_TOLERANCE = 0.75;
/**
 * So hoch über der höchsten Standfläche der Umgebung kann ein Fußpunkt sein: Scheitel eines
 * Sprungs (1,18 m mit den Schritten der Simulation) plus Reserve.
 */
const CEILING_MARGIN = 1.5;

/** Was der Bake über eine Spalte wissen muss, bevor Böden und Decken feststehen. */
export interface ColumnScan {
  /** Tiefste Standfläche, Infinity ohne Standfläche. */
  lowest: number;
  /** Höchste Standfläche, -Infinity ohne Standfläche. */
  highest: number;
  /** Mindestens eine Senkrechte trifft gar keine Geometrie: ein Abgrund. */
  hasVoid: boolean;
  /**
   * Höchste Oberkante eines freien Abschnitts, der bis zur Unterkante des Rasters reicht und
   * nicht auf Geometrie beginnt (-Infinity: keiner). Unter einer Bodenplatte liegt sie an deren
   * Unterkante, unter den Flächen ringsum. Liegt sie höher als eine Standfläche daneben, ist
   * dort eine Öffnung mit etwas darüber, etwa ein Dach über einem Schacht: ein Abgrund, auch wenn
   * jede Senkrechte Geometrie trifft (docs/OFFEN.md, Abgrund unter einem Dach).
   */
  openTop: number;
}

/**
 * So tief ist eine Figur nach t Sekunden ohne Boden mindestens gefallen, gemessen vom Scheitel
 * ihres Sprungs. Der Anstieg des Sprungs ist abgezogen, die Fallgeschwindigkeit begrenzt.
 */
function fallAfter(seconds: number): number {
  const falling = seconds - MOVE.jumpSpeed / MOVE.gravity;
  if (falling <= 0) return 0;
  const untilTerminal = MOVE.terminalSpeed / MOVE.gravity;
  if (falling <= untilTerminal) return 0.5 * MOVE.gravity * falling * falling;
  return (
    0.5 * MOVE.gravity * untilTerminal * untilTerminal +
    MOVE.terminalSpeed * (falling - untilTerminal)
  );
}

/** Liest das Gitter der Senkrechten und baut daraus die Punkte der Zellen. */
export class CellSampler {
  readonly columnCount: number;
  readonly perLayer: number;
  readonly cellCount: number;
  readonly bottom: number;
  private readonly probesPerSide: number;
  /** Freie Abschnitte der zuletzt gelesenen Senkrechten: Paare aus Unter- und Oberkante. */
  private readonly free = new Float64Array(258);
  /** Pro freiem Abschnitt: 1, wenn er auf Geometrie beginnt (eine Fläche zum Stehen). */
  private readonly grounded = new Uint8Array(129);
  private freeCount = 0;
  private probeIsVoid = false;
  /** Oberkante des freien Abschnitts ab der Unterkante ohne Boden darunter, sonst -Infinity. */
  private probeOpenTop = -Infinity;
  /**
   * Pro Spalte zusätzliche Senkrechten (x, z hintereinander) über schmalen und gedrehten
   * Quadern. Eine Mauer von 0,4 m verfehlt das Gitter leicht, auf ihrer Krone kann aber eine
   * Figur stehen: Ohne diese Punkte läge die Decke der Spalte zu tief.
   */
  private readonly extraProbes = new Map<number, number[]>();

  constructor(
    private readonly geometry: Geometry,
    readonly grid: PvsGrid,
  ) {
    this.perLayer = grid.columns * grid.rows;
    this.columnCount = this.perLayer;
    this.cellCount = this.perLayer * grid.layers.length;
    this.bottom = grid.layers[0]!;
    this.probesPerSide = Math.round(grid.cellSize / PROBE_STEP);
    for (const box of geometry.boxes) {
      const points = thinBoxProbes(box, PROBE_STEP);
      for (let index = 0; index < points.length; index += 2) {
        const x = points[index]!;
        const z = points[index + 1]!;
        const cellX = Math.floor((x - grid.originX) / grid.cellSize);
        const cellZ = Math.floor((z - grid.originZ) / grid.cellSize);
        if (cellX < 0 || cellX >= grid.columns || cellZ < 0 || cellZ >= grid.rows) continue;
        const column = cellZ * grid.columns + cellX;
        let list = this.extraProbes.get(column);
        if (!list) this.extraProbes.set(column, (list = []));
        list.push(x, z);
      }
    }
  }

  /** Liest die Senkrechte durch (x, z) zwischen Unterkante und Oberkante des Rasters. */
  private probe(x: number, z: number): void {
    const solids = this.geometry.solids;
    const solidCount = this.geometry.verticalSolids(x, z);
    const top = this.grid.top;
    let cursor = this.bottom;
    let onSolid = false;
    let count = 0;
    let touched = false;
    for (let index = 0; index < solidCount; index++) {
      const low = solids[index * 2]!;
      const high = solids[index * 2 + 1]!;
      if (high <= this.bottom || low >= top) continue;
      touched = true;
      if (low > cursor + 1e-6) {
        this.free[count * 2] = cursor;
        this.free[count * 2 + 1] = low;
        this.grounded[count] = onSolid ? 1 : 0;
        count++;
      }
      if (high > cursor) {
        cursor = high;
        onSolid = true;
      }
    }
    if (cursor < top - 1e-6) {
      this.free[count * 2] = cursor;
      this.free[count * 2 + 1] = top;
      this.grounded[count] = onSolid ? 1 : 0;
      count++;
    }
    this.freeCount = count;
    this.probeIsVoid = !touched;
    this.probeOpenTop =
      count > 0 && this.grounded[0] === 0 && this.free[0]! <= this.bottom + 1e-6
        ? this.free[1]!
        : -Infinity;
  }

  private probeX(column: number, index: number): number {
    const cellX = column % this.grid.columns;
    return this.grid.originX + cellX * this.grid.cellSize + (index + 0.5) * PROBE_STEP;
  }

  private probeZ(column: number, index: number): number {
    const cellZ = (column / this.grid.columns) | 0;
    return this.grid.originZ + cellZ * this.grid.cellSize + (index + 0.5) * PROBE_STEP;
  }

  scanColumn(column: number): ColumnScan {
    let lowest = Infinity;
    let highest = -Infinity;
    let hasVoid = false;
    let openTop = -Infinity;
    const standing = (): void => {
      if (this.probeOpenTop > openTop) openTop = this.probeOpenTop;
      for (let index = 0; index < this.freeCount; index++) {
        if (this.grounded[index] === 0) continue;
        const low = this.free[index * 2]!;
        if (this.free[index * 2 + 1]! - low < HEADROOM) continue;
        if (low < lowest) lowest = low;
        if (low > highest) highest = low;
      }
    };
    const side = this.probesPerSide;
    for (let pz = 0; pz < side; pz++) {
      const z = this.probeZ(column, pz);
      for (let px = 0; px < side; px++) {
        this.probe(this.probeX(column, px), z);
        if (this.probeIsVoid) hasVoid = true;
        standing();
      }
    }
    const extra = this.extraProbes.get(column);
    if (extra) {
      for (let index = 0; index < extra.length; index += 2) {
        this.probe(extra[index]!, extra[index + 1]!);
        standing();
      }
    }
    return { lowest, highest, hasVoid, openTop };
  }

  /**
   * Boden und Decke jeder Spalte aus den Messungen aller Spalten.
   *
   * Boden: die tiefste Standfläche der Spalte und ihrer Nachbarn (eine Figur am Rand steht mit
   * dem halben Körper in der Nachbarspalte). Neben einem Abgrund ist der Boden die Unterkante
   * des Rasters: Wer von der Kante fällt, ist bis zum Zurücksetzen gültig unterwegs. Ein Abgrund
   * ist eine Spalte mit einer Senkrechten ohne Geometrie oder mit einer Öffnung nach unten, die
   * über eine Standfläche der Spalte oder ihrer Nachbarn hinaufreicht (ColumnScan.openTop).
   *
   * Decke: die höchste Standfläche in Reichweite plus Sprunghöhe. Eine entfernte hohe Fläche
   * zählt nur so hoch, wie eine Figur von dort im Fallen noch ankommen kann.
   */
  columnLimits(scans: readonly ColumnScan[]): {
    floors: Float32Array;
    ceilings: Float32Array;
    /** Umkreis in Spalten, in dem ein Abgrund den Boden einer Spalte aufhebt. */
    voidReach: number;
  } {
    const { columns, rows, cellSize, radius } = this.grid;
    const floors = new Float32Array(this.columnCount);
    const ceilings = new Float32Array(this.columnCount);
    let highestOverall = -Infinity;
    for (const scan of scans) highestOverall = Math.max(highestOverall, scan.highest);
    // So weit kommt eine Figur seitlich, während sie von der höchsten Fläche bis zur Unterkante
    // fällt: In diesem Umkreis um einen Abgrund kann sie auch unter den Flächen sein.
    let voidReach = 1;
    if (Number.isFinite(highestOverall)) {
      const fallTime =
        Math.sqrt((2 * Math.max(0, highestOverall - this.bottom)) / MOVE.gravity) +
        (2 * MOVE.jumpSpeed) / MOVE.gravity;
      voidReach = Math.max(1, Math.ceil((fallTime * MOVE.sprintSpeed) / cellSize));
    }
    // Abgründe: ohne Geometrie oder mit einer Öffnung über den Böden ringsum.
    const abyss = new Uint8Array(this.columnCount);
    for (let row = 0; row < rows; row++) {
      for (let column = 0; column < columns; column++) {
        const scan = scans[row * columns + column]!;
        if (scan.hasVoid) {
          abyss[row * columns + column] = 1;
          continue;
        }
        if (scan.openTop === -Infinity) continue;
        let nearLowest = Infinity;
        for (let dz = -1; dz <= 1; dz++) {
          for (let dx = -1; dx <= 1; dx++) {
            const otherRow = row + dz;
            const otherColumn = column + dx;
            if (otherRow < 0 || otherRow >= rows || otherColumn < 0 || otherColumn >= columns) {
              continue;
            }
            nearLowest = Math.min(nearLowest, scans[otherRow * columns + otherColumn]!.lowest);
          }
        }
        if (scan.openTop > nearLowest) abyss[row * columns + column] = 1;
      }
    }
    for (let row = 0; row < rows; row++) {
      for (let column = 0; column < columns; column++) {
        const index = row * columns + column;
        let floor = Infinity;
        let nearVoid = false;
        let ceiling = -Infinity;
        const reach = Math.max(radius, voidReach);
        for (let dz = -reach; dz <= reach; dz++) {
          const otherRow = row + dz;
          if (otherRow < 0 || otherRow >= rows) continue;
          for (let dx = -reach; dx <= reach; dx++) {
            const otherColumn = column + dx;
            if (otherColumn < 0 || otherColumn >= columns) continue;
            const scan = scans[otherRow * columns + otherColumn]!;
            const steps = Math.max(Math.abs(dx), Math.abs(dz));
            if (steps <= 1 && scan.lowest < floor) floor = scan.lowest;
            if (steps <= voidReach && abyss[otherRow * columns + otherColumn] === 1)
              nearVoid = true;
            if (steps <= radius && Number.isFinite(scan.highest)) {
              const gap = Math.max(0, steps - 1) * cellSize;
              const height = scan.highest + CEILING_MARGIN - fallAfter(gap / MOVE.sprintSpeed);
              if (height > ceiling) ceiling = height;
            }
          }
        }
        floors[index] = nearVoid ? this.bottom : floor - FLOOR_TOLERANCE;
        ceilings[index] = ceiling;
      }
    }
    return { floors, ceilings, voidReach };
  }

  /** Bereich der Fußpunkte einer Zelle: ihre Höhenlage, begrenzt durch Boden und Decke der Spalte. */
  private feetRange(cell: number, floors: Float32Array, ceilings: Float32Array): [number, number] {
    const layer = (cell / this.perLayer) | 0;
    const column = cell % this.perLayer;
    const layers = this.grid.layers;
    const layerTop = layer + 1 < layers.length ? layers[layer + 1]! : this.grid.top;
    return [Math.max(layers[layer]!, floors[column]!), Math.min(layerTop, ceilings[column]!)];
  }

  /** Kann in dieser Zelle eine Figur sein? Liest das ganze Gitter der Spalte. */
  cellIsValid(cell: number, floors: Float32Array, ceilings: Float32Array): boolean {
    const [low, high] = this.feetRange(cell, floors, ceilings);
    if (!(low < high)) return false;
    const column = cell % this.perLayer;
    const hasRoom = (): boolean => {
      for (let index = 0; index < this.freeCount; index++) {
        const from = Math.max(low, this.free[index * 2]!);
        const to = Math.min(high, this.free[index * 2 + 1]!);
        if (from < to) return true;
      }
      return false;
    };
    const side = this.probesPerSide;
    for (let pz = 0; pz < side; pz++) {
      const z = this.probeZ(column, pz);
      for (let px = 0; px < side; px++) {
        this.probe(this.probeX(column, px), z);
        if (hasRoom()) return true;
      }
    }
    const extra = this.extraProbes.get(column);
    if (extra) {
      for (let index = 0; index < extra.length; index += 2) {
        this.probe(extra[index]!, extra[index + 1]!);
        if (hasRoom()) return true;
      }
    }
    return false;
  }

  /**
   * Blick- und Zielpunkte einer Zelle. Sie hängen nur von der Geometrie der Spalte, von Boden
   * und Decke und vom festen Startwert ab: Jeder Lauf und jeder Worker erzeugt dieselben.
   *
   * Die Punkte sind über die Grundfläche verteilt (ein Feld von 2 × 2 m pro Punkt). Drei von
   * vier gehören zu einer stehenden Figur, der Rest liegt irgendwo im freien Raum der Zelle:
   * Eine Figur kann auch springen oder fallen. Die ersten 16 jeder Art sind fest gewählt (Kopf
   * und höchste Kamera, Kopf und Hüfte), der Rest ist zufällig.
   *
   * @returns null, wenn in der Zelle kein Fußpunkt möglich ist
   */
  buildPool(
    cell: number,
    floors: Float32Array,
    ceilings: Float32Array,
    seed: number,
    eyeCount: number,
    targetCount: number,
    rays: RayCaster,
  ): CellPool | null {
    const [low, high] = this.feetRange(cell, floors, ceilings);
    if (!(low < high)) return null;
    const column = cell % this.perLayer;
    const side = this.probesPerSide;

    // Alle Senkrechten der Spalte: erst das Gitter, dann die zusätzlichen über schmalen Quadern.
    const extra = this.extraProbes.get(column) ?? [];
    const lattice = side * side;
    const total = lattice + extra.length / 2;
    const xOf = (probe: number): number =>
      probe < lattice ? this.probeX(column, probe % side) : extra[(probe - lattice) * 2]!;
    const zOf = (probe: number): number =>
      probe < lattice ? this.probeZ(column, (probe / side) | 0) : extra[(probe - lattice) * 2 + 1]!;

    // Alle Abschnitte der Spalte, in denen ein Fußpunkt dieser Zelle liegen kann.
    const segments: number[] = [];
    const probeFirst = new Int32Array(total + 1);
    for (let probe = 0; probe < total; probe++) {
      probeFirst[probe] = segments.length / SEGMENT_FIELDS;
      this.probe(xOf(probe), zOf(probe));
      for (let index = 0; index < this.freeCount; index++) {
        const freeLow = this.free[index * 2]!;
        const freeHigh = this.free[index * 2 + 1]!;
        const from = Math.max(low, freeLow);
        const to = Math.min(high, freeHigh);
        if (!(from < to)) continue;
        const standing =
          this.grounded[index] === 1 && freeLow >= low && freeHigh - freeLow >= HEADROOM;
        segments.push(from, to, freeHigh, standing ? freeLow : NaN);
      }
    }
    probeFirst[total] = segments.length / SEGMENT_FIELDS;
    if (segments.length === 0) return null;
    const filled: number[] = [];
    for (let probe = 0; probe < total; probe++) {
      if (probeFirst[probe + 1]! > probeFirst[probe]!) filled.push(probe);
    }

    const rng = new Rng(mixSeed(seed, cell));
    const patches = Math.max(1, Math.round(this.grid.cellSize / PATCH_SIZE));
    const perPatch = Math.max(1, Math.floor(side / patches));
    const pool: CellPool = {
      eyes: new Float64Array(eyeCount * 3),
      eyeCount: 0,
      targets: new Float64Array(targetCount * 3),
      targetCount: 0,
      rejected: 0,
    };
    for (let kind = 0; kind < 2; kind++) {
      const wanted = kind === 0 ? eyeCount : targetCount;
      const points = kind === 0 ? pool.eyes : pool.targets;
      const min = kind === 0 ? EYE_MIN : TARGET_MIN;
      const max = kind === 0 ? EYE_MAX : TARGET_MAX;
      let made = 0;
      for (let slot = 0; slot < wanted; slot++) {
        // Feld der Grundfläche: Die Folge springt, damit schon die ersten Punkte verteilt liegen.
        const patch = (slot * 37 + kind * 11) % (patches * patches);
        const patchX = patch % patches;
        const patchZ = (patch / patches) | 0;
        let probe = -1;
        for (let attempt = 0; attempt < 4 && probe < 0; attempt++) {
          const px = Math.min(side - 1, patchX * perPatch + rng.below(perPatch));
          const pz = Math.min(side - 1, patchZ * perPatch + rng.below(perPatch));
          const candidate = pz * side + px;
          if (probeFirst[candidate + 1]! > probeFirst[candidate]!) probe = candidate;
        }
        if (probe < 0) probe = filled[rng.below(filled.length)]!;
        const first = probeFirst[probe]!;
        const count = probeFirst[probe + 1]! - first;

        // Stehend, wenn dieser Platz dafür vorgesehen ist und die Senkrechte eine Fläche hat.
        let segment = -1;
        if (slot % 4 !== 3) {
          const start = rng.below(count);
          for (let step = 0; step < count && segment < 0; step++) {
            const candidate = first + ((start + step) % count);
            if (!Number.isNaN(segments[candidate * SEGMENT_FIELDS + 3]!)) segment = candidate;
          }
        }
        const fixed = slot < FIXED_POINTS;
        let feet: number;
        let offset: number;
        let ceiling: number;
        if (segment >= 0) {
          feet = segments[segment * SEGMENT_FIELDS + 3]! + FEET_OFFSET;
          ceiling = segments[segment * SEGMENT_FIELDS + 2]!;
          if (fixed) {
            offset =
              kind === 0
                ? slot % 2 === 0
                  ? CAMERA.pivotHeight
                  : EYE_MAX
                : slot % 2 === 0
                  ? TARGET_MAX - 0.1
                  : BODY.halfHeight;
          } else if (kind === 0 && rng.next() < 0.4) {
            offset = CAMERA.pivotHeight;
          } else {
            offset = min + rng.next() * (max - min);
          }
        } else {
          segment = first + rng.below(count);
          const from = segments[segment * SEGMENT_FIELDS]!;
          const to = segments[segment * SEGMENT_FIELDS + 1]!;
          ceiling = segments[segment * SEGMENT_FIELDS + 2]!;
          feet = from + rng.next() * (to - from);
          offset = min + rng.next() * (max - min);
        }
        // Der Punkt bleibt unter der Decke über der Figur: Kamera und Kopf gehen nicht hindurch.
        const y = Math.min(feet + offset, ceiling - SURFACE_GAP);
        const x = xOf(probe);
        const z = zOf(probe);
        // Kein Platz über dem Fußpunkt: Dort hat keine Figur einen Blick- oder Zielpunkt.
        if (!(y > feet - 1e-9)) continue;
        if (rays.inside(x, y, z)) {
          // Die Physik sieht den Punkt in Geometrie, die Rechnung hier nicht. Sollte nie vorkommen.
          pool.rejected++;
          continue;
        }
        points[made * 3] = x;
        points[made * 3 + 1] = y;
        points[made * 3 + 2] = z;
        made++;
      }
      if (kind === 0) pool.eyeCount = made;
      else pool.targetCount = made;
    }
    return pool;
  }
}

/** Felder pro Abschnitt in buildPool: von, bis, Decke, Standfläche (NaN ohne). */
const SEGMENT_FIELDS = 4;
/** Kantenlänge der Felder, über die die Punkte einer Zelle verteilt werden. */
const PATCH_SIZE = 2;
/** So viele Punkte jeder Art sind fest statt zufällig gewählt. */
export const FIXED_POINTS = 16;

export interface CellPool {
  /** Blickpunkte: x, y, z hintereinander. */
  eyes: Float64Array;
  eyeCount: number;
  targets: Float64Array;
  targetCount: number;
  /** Verworfene Punkte, die laut Physik in Geometrie lagen. */
  rejected: number;
}
