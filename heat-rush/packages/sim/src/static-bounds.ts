/**
 * Grobraster der festen Geometrie einer SimWorld: je Collider sein achsenparalleler Quader in
 * Weltkoordinaten. Nur eine Vorprüfung für SimWorld.castBox: Berührt der überstrichene Bereich
 * einer Abfrage keinen dieser Quader, kann auch Rapier dort nichts treffen, und die Abfrage spart
 * den Weg nach WASM (docs/design/M5.md 4.11: collisions ≤ 1,0 ms, vehicles ≤ 4,8 ms).
 *
 * Bitgleich mit der vollen Abfrage, weil das Raster nie "frei" meldet, wo ein Collider liegt:
 * Jeder Quader ist um STATIC_SLACK größer als der Collider, und im Zweifel (Abfrage über sehr
 * viele Zellen, ungültige Werte) meldet overlaps "berührt". Reines JavaScript ohne Zufall und
 * ohne Uhr: Client und Server rechnen damit dasselbe.
 */

/** Zuschlag je Seite in Metern: weit über der Rechengenauigkeit von Rapier (f32, Toleranzen). */
export const STATIC_SLACK = 0.01;
/** Kantenlänge einer Zelle in Metern. */
const CELL = 16;
/**
 * Quader über mehr Zellen (Boden eines ganzen Levels) liegen in einer eigenen Liste, nicht im
 * Raster. Jede Abfrage prüft diese Liste ganz: Kachelgroße Quader (128 m, Wasser und Boden jeder
 * Kachel von Port Solano) gehören deshalb noch ins Raster, sonst wären es Hunderte pro Abfrage.
 */
const MAX_CELLS_PER_BOX = 256;
/** Abfragen über mehr Zellen prüft niemand einzeln: Sie gelten als berührt. */
const MAX_CELLS_PER_QUERY = 64;
/**
 * Zellen-Koordinaten bleiben in ±OFFSET (gut 260 km; weiter draußen fällt alles auf die Randzelle).
 * So bleibt der Schlüssel unter 2^30, eine kleine Ganzzahl statt eines Zahl-Objekts pro Abfrage.
 */
const OFFSET = 0x4000;

function cellOf(value: number): number {
  const cell = Math.floor(value / CELL);
  return cell < -OFFSET + 1 ? -OFFSET + 1 : cell > OFFSET - 1 ? OFFSET - 1 : cell;
}

function keyOf(cx: number, cz: number): number {
  return (cx + OFFSET) * 2 * OFFSET + (cz + OFFSET);
}

export class StaticBounds {
  /** Je Platz sechs Zahlen: minX, minY, minZ, maxX, maxY, maxZ. NaN: frei. */
  private bounds = new Float64Array(6 * 64);
  private slots = 0;
  private readonly freeSlots: number[] = [];
  private readonly slotOf = new Map<number, number>();
  private readonly cells = new Map<number, number[]>();
  private readonly big: number[] = [];
  /**
   * Abfrage-Quader für overlapsQuery: minX, minY, minZ, maxX, maxY, maxZ. Ein festes Feld statt
   * sechs Zahl-Argumenten, die bei jedem Aufruf als Objekte entstünden (heißer Pfad, 4.11).
   */
  readonly query = new Float64Array(6);

  /** Zahl der eingetragenen Quader (Tests). */
  get size(): number {
    return this.slotOf.size;
  }

  /**
   * Trägt den Quader eines Colliders ein (Mitte, halbe Kanten, Drehung als Quaternion oder ohne).
   * Ein schon eingetragener Collider wird ersetzt.
   */
  add(
    id: number,
    center: readonly [number, number, number],
    half: readonly [number, number, number],
    rotation?: readonly [number, number, number, number],
  ): void {
    this.remove(id);
    let ex = half[0];
    let ey = half[1];
    let ez = half[2];
    if (rotation) {
      const [x, y, z, w] = rotation;
      const n = x * x + y * y + z * z + w * w;
      const s = n > 0 ? 2 / n : 0;
      const m00 = Math.abs(1 - s * (y * y + z * z));
      const m01 = Math.abs(s * (x * y - z * w));
      const m02 = Math.abs(s * (x * z + y * w));
      const m10 = Math.abs(s * (x * y + z * w));
      const m11 = Math.abs(1 - s * (x * x + z * z));
      const m12 = Math.abs(s * (y * z - x * w));
      const m20 = Math.abs(s * (x * z - y * w));
      const m21 = Math.abs(s * (y * z + x * w));
      const m22 = Math.abs(1 - s * (x * x + y * y));
      // Eine Drehung mit Norm über 1 könnte den Collider vergrößern: dann großzügig.
      const grow = n > 1 ? n : 1;
      ex = grow * (m00 * half[0] + m01 * half[1] + m02 * half[2]);
      ey = grow * (m10 * half[0] + m11 * half[1] + m12 * half[2]);
      ez = grow * (m20 * half[0] + m21 * half[1] + m22 * half[2]);
    }
    const minX = center[0] - ex - STATIC_SLACK;
    const minY = center[1] - ey - STATIC_SLACK;
    const minZ = center[2] - ez - STATIC_SLACK;
    const maxX = center[0] + ex + STATIC_SLACK;
    const maxY = center[1] + ey + STATIC_SLACK;
    const maxZ = center[2] + ez + STATIC_SLACK;
    const slot = this.freeSlots.pop() ?? this.slots++;
    if (6 * this.slots > this.bounds.length) {
      const grown = new Float64Array(this.bounds.length * 2);
      grown.set(this.bounds);
      this.bounds = grown;
    }
    const base = 6 * slot;
    const finite = Number.isFinite(minX + minY + minZ + maxX + maxY + maxZ);
    // Ein Quader mit ungültigen Maßen berührt alles: lieber eine Abfrage zu viel als eine zu wenig.
    this.bounds[base] = finite ? minX : -Infinity;
    this.bounds[base + 1] = finite ? minY : -Infinity;
    this.bounds[base + 2] = finite ? minZ : -Infinity;
    this.bounds[base + 3] = finite ? maxX : Infinity;
    this.bounds[base + 4] = finite ? maxY : Infinity;
    this.bounds[base + 5] = finite ? maxZ : Infinity;
    this.slotOf.set(id, slot);
    const x0 = cellOf(this.bounds[base]!);
    const x1 = cellOf(this.bounds[base + 3]!);
    const z0 = cellOf(this.bounds[base + 2]!);
    const z1 = cellOf(this.bounds[base + 5]!);
    if (!finite || (x1 - x0 + 1) * (z1 - z0 + 1) > MAX_CELLS_PER_BOX) {
      this.big.push(slot);
      return;
    }
    for (let cz = z0; cz <= z1; cz++) {
      for (let cx = x0; cx <= x1; cx++) {
        const key = keyOf(cx, cz);
        let cell = this.cells.get(key);
        if (!cell) {
          cell = [];
          this.cells.set(key, cell);
        }
        cell.push(slot);
      }
    }
  }

  /** Nimmt den Quader eines Colliders heraus (Kachel entladen). Unbekannte IDs sind kein Fehler. */
  remove(id: number): void {
    const slot = this.slotOf.get(id);
    if (slot === undefined) return;
    this.slotOf.delete(id);
    const big = this.big.indexOf(slot);
    if (big >= 0) {
      this.big.splice(big, 1);
    } else {
      const base = 6 * slot;
      const x0 = cellOf(this.bounds[base]!);
      const x1 = cellOf(this.bounds[base + 3]!);
      const z0 = cellOf(this.bounds[base + 2]!);
      const z1 = cellOf(this.bounds[base + 5]!);
      for (let cz = z0; cz <= z1; cz++) {
        for (let cx = x0; cx <= x1; cx++) {
          const key = keyOf(cx, cz);
          const cell = this.cells.get(key);
          if (!cell) continue;
          const at = cell.indexOf(slot);
          if (at >= 0) cell.splice(at, 1);
          if (cell.length === 0) this.cells.delete(key);
        }
      }
    }
    this.bounds.fill(Number.NaN, 6 * slot, 6 * slot + 6);
    this.freeSlots.push(slot);
  }

  /**
   * Kann ein Collider den Quader minX..maxZ berühren? false nur, wenn sicher keiner es kann.
   * Ungültige Werte und sehr große Bereiche liefern true.
   */
  overlaps(
    minX: number,
    minY: number,
    minZ: number,
    maxX: number,
    maxY: number,
    maxZ: number,
  ): boolean {
    const query = this.query;
    query[0] = minX;
    query[1] = minY;
    query[2] = minZ;
    query[3] = maxX;
    query[4] = maxY;
    query[5] = maxZ;
    return this.overlapsQuery();
  }

  /** overlaps für den Quader in query. Legt nichts an (heißer Pfad). */
  overlapsQuery(): boolean {
    const query = this.query;
    if (!Number.isFinite(query[0]! + query[1]! + query[2]! + query[3]! + query[4]! + query[5]!)) {
      return true;
    }
    const big = this.big;
    for (let i = 0; i < big.length; i++) {
      if (this.touches(big[i]!)) return true;
    }
    const x0 = cellOf(query[0]!);
    const x1 = cellOf(query[3]!);
    const z0 = cellOf(query[2]!);
    const z1 = cellOf(query[5]!);
    if ((x1 - x0 + 1) * (z1 - z0 + 1) > MAX_CELLS_PER_QUERY) return true;
    for (let cz = z0; cz <= z1; cz++) {
      for (let cx = x0; cx <= x1; cx++) {
        const cell = this.cells.get(keyOf(cx, cz));
        if (!cell) continue;
        for (let i = 0; i < cell.length; i++) {
          if (this.touches(cell[i]!)) return true;
        }
      }
    }
    return false;
  }

  /** Berührt der Quader in slot den Abfrage-Quader in query? */
  private touches(slot: number): boolean {
    const b = this.bounds;
    const q = this.query;
    const base = 6 * slot;
    return (
      q[0]! <= b[base + 3]! &&
      q[3]! >= b[base]! &&
      q[1]! <= b[base + 4]! &&
      q[4]! >= b[base + 1]! &&
      q[2]! <= b[base + 5]! &&
      q[5]! >= b[base + 2]!
    );
  }
}
