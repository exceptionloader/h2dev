/**
 * Die Quader eines Levels für den Bake: wo entlang einer Senkrechten Geometrie liegt (daraus
 * entstehen die Punkte, an denen eine Figur stehen kann) und welcher Quader einen Strahl sicher
 * blockiert (Abkürzung für die vielen blockierten Strahlen, siehe rays.ts).
 *
 * Ob ein Strahl frei ist, entscheidet immer die SimWorld des Servers. Die Rechnung hier wählt
 * nur Stichproben aus und spart Abfragen, deren Ergebnis feststeht.
 */
import type { LevelDef } from '@heatrush/content';

export interface SolidBox {
  cx: number;
  cy: number;
  cz: number;
  hx: number;
  hy: number;
  hz: number;
  /**
   * Achsen des Quaders in Weltkoordinaten (drei Spalten der Drehmatrix hintereinander), oder
   * null für einen achsenparallelen Quader.
   */
  axes: Float64Array | null;
  /** Achsenparallele Hülle. */
  minX: number;
  maxX: number;
  minY: number;
  maxY: number;
  minZ: number;
  maxZ: number;
}

/** Kantenlänge der Suchzellen in Metern. */
const BUCKET = 4;
/** Quader, die mehr Suchzellen überdecken, stehen in einer eigenen Liste (der Boden). */
const LARGE_BUCKETS = 1024;
/** So viel kleiner wird ein Quader gerechnet, wenn er einen Strahl ohne Abfrage blockieren soll. */
export const BLOCKER_SHRINK = 0.01;
/** So weit darf der Treffpunkt eines Strahls neben dem Quader liegen, der ihn blockiert hat. */
const HIT_TOLERANCE = 0.03;

function toSolidBox(box: LevelDef['boxes'][number]): SolidBox {
  const [cx, cy, cz] = box.center;
  const [hx, hy, hz] = box.halfExtents;
  const rotation = box.rotation;
  if (!rotation || (rotation[0] === 0 && rotation[1] === 0 && rotation[2] === 0)) {
    return {
      cx,
      cy,
      cz,
      hx,
      hy,
      hz,
      axes: null,
      minX: cx - hx,
      maxX: cx + hx,
      minY: cy - hy,
      maxY: cy + hy,
      minZ: cz - hz,
      maxZ: cz + hz,
    };
  }
  const [x, y, z, w] = rotation;
  // Spalten der Drehmatrix: die Richtungen der drei Quader-Achsen in der Welt.
  const axes = new Float64Array([
    1 - 2 * (y * y + z * z),
    2 * (x * y + z * w),
    2 * (x * z - y * w),
    2 * (x * y - z * w),
    1 - 2 * (x * x + z * z),
    2 * (y * z + x * w),
    2 * (x * z + y * w),
    2 * (y * z - x * w),
    1 - 2 * (x * x + y * y),
  ]);
  const ex = Math.abs(axes[0]!) * hx + Math.abs(axes[3]!) * hy + Math.abs(axes[6]!) * hz;
  const ey = Math.abs(axes[1]!) * hx + Math.abs(axes[4]!) * hy + Math.abs(axes[7]!) * hz;
  const ez = Math.abs(axes[2]!) * hx + Math.abs(axes[5]!) * hy + Math.abs(axes[8]!) * hz;
  return {
    cx,
    cy,
    cz,
    hx,
    hy,
    hz,
    axes,
    minX: cx - ex,
    maxX: cx + ex,
    minY: cy - ey,
    maxY: cy + ey,
    minZ: cz - ez,
    maxZ: cz + ez,
  };
}

/**
 * Schneidet die Strecke o → t einen achsenparallelen Quader, der um shrink verkleinert ist?
 * Mit der Verkleinerung ist die Antwort "ja" sicher: Auch die float32-Rechnung der Physik
 * trifft diesen Quader dann (oder einen davor).
 */
export function segmentHitsBox(
  box: SolidBox,
  shrink: number,
  ox: number,
  oy: number,
  oz: number,
  tx: number,
  ty: number,
  tz: number,
): boolean {
  let enter = 0;
  let exit = 1;
  for (let axis = 0; axis < 3; axis++) {
    const origin = axis === 0 ? ox : axis === 1 ? oy : oz;
    const delta = (axis === 0 ? tx : axis === 1 ? ty : tz) - origin;
    const min = (axis === 0 ? box.minX : axis === 1 ? box.minY : box.minZ) + shrink;
    const max = (axis === 0 ? box.maxX : axis === 1 ? box.maxY : box.maxZ) - shrink;
    if (!(min < max)) return false;
    if (Math.abs(delta) < 1e-12) {
      if (origin < min || origin > max) return false;
      continue;
    }
    let near = (min - origin) / delta;
    let far = (max - origin) / delta;
    if (near > far) {
      const swap = near;
      near = far;
      far = swap;
    }
    if (near > enter) enter = near;
    if (far < exit) exit = far;
    if (enter > exit) return false;
  }
  return true;
}

/**
 * Zusätzliche Senkrechten für einen Quader, den ein Gitter mit diesem Abstand verfehlen kann:
 * eine schmale Mauer, auf deren Krone eine Figur trotzdem stehen kann, oder ein gedrehter
 * Quader. Liefert x und z hintereinander, mit mindestens einem Punkt quer und Punkten im
 * Gitterabstand längs. Breite achsenparallele Quader trifft das Gitter ohnehin: leere Liste.
 */
export function thinBoxProbes(box: SolidBox, step: number): number[] {
  const points: number[] = [];
  const line = (half: number): number[] => {
    const count = Math.max(1, Math.ceil((2 * half) / step));
    return Array.from({ length: count }, (_, index) => -half + ((index + 0.5) * 2 * half) / count);
  };
  if (box.axes === null) {
    if (2 * box.hx >= step && 2 * box.hz >= step) return points;
    for (const dx of line(box.hx)) {
      for (const dz of line(box.hz)) points.push(box.cx + dx, box.cz + dz);
    }
    return points;
  }
  // Gedreht: die drei Mittelebenen des Quaders. Ihre Schatten überdecken seinen Grundriss.
  const half = [box.hx, box.hy, box.hz];
  for (let first = 0; first < 3; first++) {
    for (let second = first + 1; second < 3; second++) {
      for (const a of line(half[first]!)) {
        for (const b of line(half[second]!)) {
          points.push(
            box.cx + a * box.axes[first * 3]! + b * box.axes[second * 3]!,
            box.cz + a * box.axes[first * 3 + 2]! + b * box.axes[second * 3 + 2]!,
          );
        }
      }
    }
  }
  return points;
}

export class Geometry {
  readonly boxes: SolidBox[];
  private readonly minX: number;
  private readonly minZ: number;
  private readonly countX: number;
  private readonly countZ: number;
  private readonly buckets: Int32Array[];
  private readonly large: number[] = [];
  /** Ergebnis von verticalSolids(): Paare aus Unter- und Oberkante, aufsteigend, verschmolzen. */
  readonly solids = new Float64Array(256);

  /** @param level die Türen zählen nicht zur Geometrie: Gebacken wird mit offenen Türen */
  constructor(level: LevelDef) {
    this.boxes = level.boxes.map(toSolidBox);
    let minX = Infinity;
    let maxX = -Infinity;
    let minZ = Infinity;
    let maxZ = -Infinity;
    for (const box of this.boxes) {
      minX = Math.min(minX, box.minX);
      maxX = Math.max(maxX, box.maxX);
      minZ = Math.min(minZ, box.minZ);
      maxZ = Math.max(maxZ, box.maxZ);
    }
    if (this.boxes.length === 0) {
      minX = maxX = minZ = maxZ = 0;
    }
    this.minX = minX;
    this.minZ = minZ;
    this.countX = Math.max(1, Math.ceil((maxX - minX) / BUCKET));
    this.countZ = Math.max(1, Math.ceil((maxZ - minZ) / BUCKET));
    const lists: number[][] = Array.from({ length: this.countX * this.countZ }, () => []);
    this.boxes.forEach((box, index) => {
      const x0 = this.bucketX(box.minX);
      const x1 = this.bucketX(box.maxX);
      const z0 = this.bucketZ(box.minZ);
      const z1 = this.bucketZ(box.maxZ);
      if ((x1 - x0 + 1) * (z1 - z0 + 1) > LARGE_BUCKETS) {
        this.large.push(index);
        return;
      }
      for (let bz = z0; bz <= z1; bz++) {
        for (let bx = x0; bx <= x1; bx++) lists[bz * this.countX + bx]!.push(index);
      }
    });
    this.buckets = lists.map((list) => Int32Array.from(list));
  }

  private bucketX(x: number): number {
    return Math.min(this.countX - 1, Math.max(0, Math.floor((x - this.minX) / BUCKET)));
  }

  private bucketZ(z: number): number {
    return Math.min(this.countZ - 1, Math.max(0, Math.floor((z - this.minZ) / BUCKET)));
  }

  /**
   * Wo liegt entlang der Senkrechten durch (x, z) Geometrie? Füllt solids und liefert die Zahl
   * der Abschnitte. Flächen zählen mit: Ein Punkt genau auf einer Wand gilt als in der Wand.
   */
  verticalSolids(x: number, z: number): number {
    const solids = this.solids;
    let count = 0;
    const bucket = this.buckets[this.bucketZ(z) * this.countX + this.bucketX(x)]!;
    for (let pass = 0; pass < 2; pass++) {
      const list = pass === 0 ? bucket : this.large;
      for (let entry = 0; entry < list.length; entry++) {
        const box = this.boxes[list[entry]!]!;
        if (x < box.minX || x > box.maxX || z < box.minZ || z > box.maxZ) continue;
        let low: number;
        let high: number;
        if (box.axes === null) {
          low = box.minY;
          high = box.maxY;
        } else {
          // Die Senkrechte im Koordinatensystem des Quaders: pro Achse a + t × b, t ist die Höhe.
          low = -Infinity;
          high = Infinity;
          const axes = box.axes;
          let miss = false;
          for (let axis = 0; axis < 3; axis++) {
            const ux = axes[axis * 3]!;
            const uy = axes[axis * 3 + 1]!;
            const uz = axes[axis * 3 + 2]!;
            const half = axis === 0 ? box.hx : axis === 1 ? box.hy : box.hz;
            const a = ux * (x - box.cx) - uy * box.cy + uz * (z - box.cz);
            if (Math.abs(uy) < 1e-12) {
              if (Math.abs(a) > half) {
                miss = true;
                break;
              }
              continue;
            }
            let near = (-half - a) / uy;
            let far = (half - a) / uy;
            if (near > far) {
              const swap = near;
              near = far;
              far = swap;
            }
            if (near > low) low = near;
            if (far < high) high = far;
          }
          if (miss || !(low <= high)) continue;
        }
        if (count * 2 + 2 > solids.length) {
          throw new Error('Zu viele Quader übereinander für den Bake');
        }
        // Sortiert einfügen: Es sind wenige Abschnitte.
        let at = count;
        while (at > 0 && solids[(at - 1) * 2]! > low) {
          solids[at * 2] = solids[(at - 1) * 2]!;
          solids[at * 2 + 1] = solids[(at - 1) * 2 + 1]!;
          at--;
        }
        solids[at * 2] = low;
        solids[at * 2 + 1] = high;
        count++;
      }
    }
    // Berührende und überlappende Abschnitte verschmelzen.
    let merged = 0;
    for (let index = 0; index < count; index++) {
      const low = solids[index * 2]!;
      const high = solids[index * 2 + 1]!;
      if (merged > 0 && low <= solids[(merged - 1) * 2 + 1]! + 1e-6) {
        if (high > solids[(merged - 1) * 2 + 1]!) solids[(merged - 1) * 2 + 1] = high;
      } else {
        solids[merged * 2] = low;
        solids[merged * 2 + 1] = high;
        merged++;
      }
    }
    return merged;
  }

  /**
   * Sucht den achsenparallelen Quader, an dem ein Strahl bei p geendet hat und der die ganze
   * Strecke o → t auch verkleinert noch schneidet. Nur so einer darf spätere Strahlen ohne
   * Abfrage blockieren. Gedrehte Quader (Rampen) kommen nie in Frage.
   */
  blockerAt(
    px: number,
    py: number,
    pz: number,
    ox: number,
    oy: number,
    oz: number,
    tx: number,
    ty: number,
    tz: number,
  ): SolidBox | null {
    const bucket = this.buckets[this.bucketZ(pz) * this.countX + this.bucketX(px)]!;
    for (let pass = 0; pass < 2; pass++) {
      const list = pass === 0 ? bucket : this.large;
      for (let entry = 0; entry < list.length; entry++) {
        const box = this.boxes[list[entry]!]!;
        if (box.axes !== null) continue;
        if (
          px < box.minX - HIT_TOLERANCE ||
          px > box.maxX + HIT_TOLERANCE ||
          py < box.minY - HIT_TOLERANCE ||
          py > box.maxY + HIT_TOLERANCE ||
          pz < box.minZ - HIT_TOLERANCE ||
          pz > box.maxZ + HIT_TOLERANCE
        ) {
          continue;
        }
        if (segmentHitsBox(box, BLOCKER_SHRINK, ox, oy, oz, tx, ty, tz)) return box;
      }
    }
    return null;
  }
}
