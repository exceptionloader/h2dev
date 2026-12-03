import type { LevelDef } from '@heatrush/content';

/** Kantenlänge einer Rasterzelle in Metern. */
const CELL = 8;
/** Größer wird das Raster nicht. Bei größeren Karten wachsen die Zellen. */
const MAX_CELLS_PER_AXIS = 256;
/** Quader, die mehr Zellen überdecken (der Boden), stehen in einer eigenen kurzen Liste. */
const LARGE_CELLS = 64;
/**
 * Die Liste der großen Quader geht jede Abfrage ganz durch, deshalb bleibt sie kurz: Von den
 * Quadern über LARGE_CELLS kommen nur die größten hinein, alle anderen ins Raster. Auf Port
 * Solano überdecken Wasser, Boden und Gehwege der Kacheln je bis zu 18 × 18 Zellen. Ohne diese
 * Grenze standen dort rund 800 Quader in der Liste, die jeder Beweis einzeln prüfte, und der
 * Worker lief über seine Abbruchzeit (fog-load.test.ts). Im Raster kostet ein solcher Quader nur
 * die Zellen, durch die eine Strecke wirklich geht.
 */
const LARGE_LIST = 16;
/**
 * Jeder Quader wird um diesen Betrag verkleinert. Eine Strecke, die den verkleinerten Quader
 * schneidet, geht sicher durch das Innere des echten: Ein Strahl, der eine Fläche nur streift,
 * gilt hier nie als blockiert.
 */
const SHRINK = 1e-3;
const RECENT = 4;
/** Um so viel werden die Grenzen jedes Körpers erweitert, bevor eine Strecke als frei gilt. */
const FREE_MARGIN = 0.05;
/** Mit diesem Rand stehen Körper im Raster für free() und clear(). */
const REGISTER_MARGIN = 0.5;
/** Eckpunkte der Bereiche für sealsRegions(). */
export const REGION_A = 5;
export const REGION_B = 4;

/**
 * Beweise ohne die Physik, aus den Quadern und Türen der Level-Daten. Die
 * Sichtbarkeitsberechnung fragt hier vor jedem Strahl und vor jedem Sphere-Cast: Die
 * allermeisten Strahlen eines verdeckten Paars enden an einer festen Wand, und die meisten
 * eines sichtbaren Paars kommen an gar nichts vorbei. Beides lässt sich billig beweisen.
 *
 * Jede Antwort ist einseitig, und im Zweifel gibt es keinen Beweis:
 * - blocks(), sealsRegions(), sealer(): "sicher blockiert". Die Strecke geht durch das Innere
 *   eines festen, ungedrehten Quaders, der unverändert in der SimWorld steht.
 * - free(), clear(): "sicher frei". Die Strecke oder der Bereich berührt nichts, was in der
 *   SimWorld im Weg stehen kann. Dafür zählt alles mit großzügigen Grenzen: gedrehte Quader
 *   als Kugel, Türen auch offen.
 * - Sonst entscheidet die SimWorld (Rampen, Türen, alles Knappe).
 *
 * Die SimWorld baut ihre Körper aus denselben Level-Daten (level.boxes, level.doors). Kommt
 * dort eine weitere Quelle dazu, muss sie auch hierher. Seit M5 sind das die Kacheln: Für ein
 * Level in Kacheln baut VisibilityPass dieses Verzeichnis aus deren Quadern (PassOptions.tileBoxes)
 * und rechnet ohne sie gar keine Beweise. visibility-proofs.test.ts prüft jede der
 * Antworten gegen die SimWorld als einzige Wahrheit.
 *
 * Abfragen legen nichts an.
 */
export class BoxOccluders {
  /** Zahl der Quader im Verzeichnis. */
  readonly size: number;
  /**
   * Nummer des Quaders, der beim letzten Aufruf von blocks() mit Ergebnis true den Beweis
   * geliefert hat.
   */
  last = -1;
  private readonly minX: Float64Array;
  private readonly minY: Float64Array;
  private readonly minZ: Float64Array;
  private readonly maxX: Float64Array;
  private readonly maxY: Float64Array;
  private readonly maxZ: Float64Array;
  private readonly large: Int32Array;
  private readonly cellStart: Int32Array;
  private readonly cellItems: Int32Array;
  private readonly originX: number;
  private readonly originZ: number;
  private readonly cell: number;
  private readonly columns: number;
  private readonly rows: number;
  // Alles, was in der SimWorld im Weg stehen kann, mit großzügigen Grenzen: feste Quader,
  // gedrehte Quader (als Kugel um ihre Mitte) und Türen, ob offen oder zu. Nur für clear().
  private readonly anyMinX: Float64Array;
  private readonly anyMinY: Float64Array;
  private readonly anyMinZ: Float64Array;
  private readonly anyMaxX: Float64Array;
  private readonly anyMaxY: Float64Array;
  private readonly anyMaxZ: Float64Array;
  private readonly anyLarge: Int32Array;
  private readonly anyStart: Int32Array;
  private readonly anyItems: Int32Array;
  /** Die zuletzt gefundenen Blocker: Nachbarstrahlen enden meist an derselben Wand. */
  private readonly recent = new Int32Array(RECENT).fill(-1);
  /**
   * Die zwei Bereiche für sealsRegions() und sealer(). Der Aufrufer füllt sie: Jeder Bereich
   * ist im Grundriss die Hülle seiner Eckpunkte (A: aCount Stück, höchstens REGION_A. B: immer
   * REGION_B), dazu eine Spanne in der Höhe.
   */
  readonly aX = new Float64Array(REGION_A);
  readonly aZ = new Float64Array(REGION_A);
  readonly bX = new Float64Array(REGION_B);
  readonly bZ = new Float64Array(REGION_B);
  aCount = 0;
  aMinY = 0;
  aMaxY = 0;
  bMinY = 0;
  bMaxY = 0;

  constructor(level: LevelDef) {
    // Gedrehte Quader (Rampen) bleiben draußen: Für sie entscheidet die SimWorld.
    const boxes = level.boxes.filter(
      (box) =>
        box.rotation === undefined &&
        box.halfExtents[0] > SHRINK &&
        box.halfExtents[1] > SHRINK &&
        box.halfExtents[2] > SHRINK,
    );
    const count = boxes.length;
    this.size = count;
    this.minX = new Float64Array(count);
    this.minY = new Float64Array(count);
    this.minZ = new Float64Array(count);
    this.maxX = new Float64Array(count);
    this.maxY = new Float64Array(count);
    this.maxZ = new Float64Array(count);
    let lowX = Infinity;
    let lowZ = Infinity;
    let highX = -Infinity;
    let highZ = -Infinity;
    for (let index = 0; index < count; index++) {
      const box = boxes[index]!;
      this.minX[index] = box.center[0] - box.halfExtents[0] + SHRINK;
      this.minY[index] = box.center[1] - box.halfExtents[1] + SHRINK;
      this.minZ[index] = box.center[2] - box.halfExtents[2] + SHRINK;
      this.maxX[index] = box.center[0] + box.halfExtents[0] - SHRINK;
      this.maxY[index] = box.center[1] + box.halfExtents[1] - SHRINK;
      this.maxZ[index] = box.center[2] + box.halfExtents[2] - SHRINK;
      lowX = Math.min(lowX, this.minX[index]!);
      lowZ = Math.min(lowZ, this.minZ[index]!);
      highX = Math.max(highX, this.maxX[index]!);
      highZ = Math.max(highZ, this.maxZ[index]!);
    }
    if (count === 0) {
      lowX = 0;
      lowZ = 0;
      highX = CELL;
      highZ = CELL;
    }
    const span = Math.max(highX - lowX, highZ - lowZ, CELL);
    this.cell = Math.max(CELL, span / MAX_CELLS_PER_AXIS);
    this.originX = lowX;
    this.originZ = lowZ;
    this.columns = Math.max(1, Math.ceil((highX - lowX) / this.cell));
    this.rows = Math.max(1, Math.ceil((highZ - lowZ) / this.cell));

    // Zwei Gänge: erst zählen, dann eintragen (ein Feld für alle Zellen, ohne Listen pro Zelle).
    const cells = this.columns * this.rows;
    const counts = new Int32Array(cells + 1);
    const spans: [number, number, number, number][] = [];
    const covers: number[] = [];
    for (let index = 0; index < count; index++) {
      const fromColumn = this.column(this.minX[index]!);
      const toColumn = this.column(this.maxX[index]!);
      const fromRow = this.row(this.minZ[index]!);
      const toRow = this.row(this.maxZ[index]!);
      spans.push([fromColumn, toColumn, fromRow, toRow]);
      covers.push((toColumn - fromColumn + 1) * (toRow - fromRow + 1));
    }
    const isLarge = pickLarge(covers, null);
    for (let index = 0; index < count; index++) {
      if (isLarge.has(index)) continue;
      const [fromColumn, toColumn, fromRow, toRow] = spans[index]!;
      for (let row = fromRow; row <= toRow; row++) {
        for (let column = fromColumn; column <= toColumn; column++) {
          counts[row * this.columns + column + 1]!++;
        }
      }
    }
    for (let index = 1; index <= cells; index++) counts[index]! += counts[index - 1]!;
    this.cellStart = counts;
    this.cellItems = new Int32Array(counts[cells]!);
    const cursor = counts.slice(0, cells);
    for (let index = 0; index < count; index++) {
      if (isLarge.has(index)) continue;
      const [fromColumn, toColumn, fromRow, toRow] = spans[index]!;
      for (let row = fromRow; row <= toRow; row++) {
        for (let column = fromColumn; column <= toColumn; column++) {
          this.cellItems[cursor[row * this.columns + column]!++] = index;
        }
      }
    }
    this.large = Int32Array.from([...isLarge].sort((a, b) => a - b));

    // Zweites Verzeichnis für clear(): wirklich alles, auch was oben fehlt.
    const obstacles: [number, number, number, number, number, number][] = [];
    for (const box of level.boxes) {
      const h = box.halfExtents;
      // Ein gedrehter Quader liegt in der Kugel um seine Mitte.
      const reach = Math.hypot(h[0], h[1], h[2]);
      const rx = box.rotation ? reach : h[0];
      const ry = box.rotation ? reach : h[1];
      const rz = box.rotation ? reach : h[2];
      obstacles.push([
        box.center[0] - rx,
        box.center[1] - ry,
        box.center[2] - rz,
        box.center[0] + rx,
        box.center[1] + ry,
        box.center[2] + rz,
      ]);
    }
    for (const door of level.doors ?? []) {
      const reach = Math.hypot(door.halfExtents[0], door.halfExtents[1], door.halfExtents[2]);
      obstacles.push([
        door.center[0] - reach,
        door.center[1] - reach,
        door.center[2] - reach,
        door.center[0] + reach,
        door.center[1] + reach,
        door.center[2] + reach,
      ]);
    }
    const total = obstacles.length;
    this.anyMinX = new Float64Array(total);
    this.anyMinY = new Float64Array(total);
    this.anyMinZ = new Float64Array(total);
    this.anyMaxX = new Float64Array(total);
    this.anyMaxY = new Float64Array(total);
    this.anyMaxZ = new Float64Array(total);
    const anyCounts = new Int32Array(cells + 1);
    const anyOutside: boolean[] = [];
    const anyCovers: number[] = [];
    const anySpans: [number, number, number, number][] = [];
    for (let index = 0; index < total; index++) {
      const bounds = obstacles[index]!;
      this.anyMinX[index] = bounds[0];
      this.anyMinY[index] = bounds[1];
      this.anyMinZ[index] = bounds[2];
      this.anyMaxX[index] = bounds[3];
      this.anyMaxY[index] = bounds[4];
      this.anyMaxZ[index] = bounds[5];
      // Was über das Raster hinausragt, lässt sich keiner Zelle sicher zuordnen.
      const outside =
        bounds[0] < this.originX ||
        bounds[2] < this.originZ ||
        bounds[3] > this.originX + this.columns * this.cell ||
        bounds[5] > this.originZ + this.rows * this.cell;
      // Eingetragen wird mit Rand: Eine Strecke, die genau auf einer Zellgrenze läuft, findet
      // den Körper dann in jeder der beiden Zellen.
      const fromColumn = this.column(bounds[0] - REGISTER_MARGIN);
      const toColumn = this.column(bounds[3] + REGISTER_MARGIN);
      const fromRow = this.row(bounds[2] - REGISTER_MARGIN);
      const toRow = this.row(bounds[5] + REGISTER_MARGIN);
      anySpans.push([fromColumn, toColumn, fromRow, toRow]);
      anyOutside.push(outside);
      anyCovers.push((toColumn - fromColumn + 1) * (toRow - fromRow + 1));
    }
    const anyIsLarge = pickLarge(anyCovers, anyOutside);
    for (let index = 0; index < total; index++) {
      if (anyIsLarge.has(index)) continue;
      const [fromColumn, toColumn, fromRow, toRow] = anySpans[index]!;
      for (let row = fromRow; row <= toRow; row++) {
        for (let column = fromColumn; column <= toColumn; column++) {
          anyCounts[row * this.columns + column + 1]!++;
        }
      }
    }
    for (let index = 1; index <= cells; index++) anyCounts[index]! += anyCounts[index - 1]!;
    this.anyStart = anyCounts;
    this.anyItems = new Int32Array(anyCounts[cells]!);
    const anyCursor = anyCounts.slice(0, cells);
    for (let index = 0; index < total; index++) {
      if (anyIsLarge.has(index)) continue;
      const [fromColumn, toColumn, fromRow, toRow] = anySpans[index]!;
      for (let row = fromRow; row <= toRow; row++) {
        for (let column = fromColumn; column <= toColumn; column++) {
          this.anyItems[anyCursor[row * this.columns + column]!++] = index;
        }
      }
    }
    this.anyLarge = Int32Array.from([...anyIsLarge].sort((a, b) => a - b));
  }

  /**
   * Ist der achsenparallele Bereich frei von allem, was in der SimWorld im Weg stehen kann?
   * Gefragt wird vor einem Sphere-Cast: Ist der Bereich frei, den die Kugel überstreicht, kommt
   * sie so weit wie verlangt, und der Cast ist unnötig.
   *
   * Großzügig in die sichere Richtung: Gedrehte Quader und Türen zählen mit einer Kugel um ihre
   * Mitte, Türen auch offen. false heißt nur "nicht sicher frei".
   */
  // TODO(HR) M6: Rauch als Sicht-Verdecker steht nicht im Level. Kommt er, muss clear() ihn
  // kennen (oder für die Lage 'sight' immer false liefern), sonst reichen Blickpunkte hinein.
  clear(
    minX: number,
    minY: number,
    minZ: number,
    maxX: number,
    maxY: number,
    maxZ: number,
  ): boolean {
    // Ohne brauchbare Zahlen ist nichts sicher (die Vergleiche schließen NaN aus).
    if (!(maxX - minX >= 0 && maxY - minY >= 0 && maxZ - minZ >= 0)) return false;
    if (!(maxX - minX < 1e3 && maxZ - minZ < 1e3)) return false;
    const large = this.anyLarge;
    for (let entry = 0; entry < large.length; entry++) {
      if (this.overlaps(large[entry]!, minX, minY, minZ, maxX, maxY, maxZ)) return false;
    }
    const cell = this.cell;
    const fromColumn = Math.max(0, Math.floor((minX - this.originX) / cell));
    const toColumn = Math.min(this.columns - 1, Math.floor((maxX - this.originX) / cell));
    const fromRow = Math.max(0, Math.floor((minZ - this.originZ) / cell));
    const toRow = Math.min(this.rows - 1, Math.floor((maxZ - this.originZ) / cell));
    const starts = this.anyStart;
    const items = this.anyItems;
    for (let row = fromRow; row <= toRow; row++) {
      for (let column = fromColumn; column <= toColumn; column++) {
        const at = row * this.columns + column;
        for (let entry = starts[at]!; entry < starts[at + 1]!; entry++) {
          if (this.overlaps(items[entry]!, minX, minY, minZ, maxX, maxY, maxZ)) return false;
        }
      }
    }
    return true;
  }

  /**
   * Geht die Strecke von a nach b sicher an allem vorbei, was in der SimWorld im Weg stehen
   * kann? Dann ist sie frei, ohne dass die SimWorld gefragt wird.
   *
   * Geprüft wird gegen großzügige Grenzen (siehe clear()): Wer nah an einer Wand, an einer
   * Rampe oder durch eine Türöffnung sieht, bekommt hier keinen Beweis.
   */
  // TODO(HR) M6: wie clear(). Rauch steht nicht im Level und muss hier dazukommen.
  free(ax: number, ay: number, az: number, bx: number, by: number, bz: number): boolean {
    const dx = bx - ax;
    const dy = by - ay;
    const dz = bz - az;
    // Ohne brauchbare Zahlen ist nichts sicher (der Vergleich schließt NaN aus).
    if (!(Math.abs(dx) + Math.abs(dy) + Math.abs(dz) < 1e4)) return false;
    if (!(Math.abs(ax) + Math.abs(ay) + Math.abs(az) < 1e7)) return false;
    const large = this.anyLarge;
    for (let entry = 0; entry < large.length; entry++) {
      if (this.touches(large[entry]!, ax, ay, az, dx, dy, dz)) return false;
    }
    const cell = this.cell;
    const columns = this.columns;
    const rows = this.rows;
    let column = Math.floor((ax - this.originX) / cell);
    let row = Math.floor((az - this.originZ) / cell);
    const lastColumn = Math.floor((bx - this.originX) / cell);
    const lastRow = Math.floor((bz - this.originZ) / cell);
    const stepColumn = dx > 0 ? 1 : -1;
    const stepRow = dz > 0 ? 1 : -1;
    const deltaColumn = dx !== 0 ? cell / Math.abs(dx) : Infinity;
    const deltaRow = dz !== 0 ? cell / Math.abs(dz) : Infinity;
    let nextColumn =
      dx !== 0 ? (this.originX + (column + (dx > 0 ? 1 : 0)) * cell - ax) / dx : Infinity;
    let nextRow = dz !== 0 ? (this.originZ + (row + (dz > 0 ? 1 : 0)) * cell - az) / dz : Infinity;
    const starts = this.anyStart;
    const items = this.anyItems;
    let guard = Math.abs(lastColumn - column) + Math.abs(lastRow - row) + 2;
    for (;;) {
      if (column >= 0 && column < columns && row >= 0 && row < rows) {
        const at = row * columns + column;
        for (let entry = starts[at]!; entry < starts[at + 1]!; entry++) {
          if (this.touches(items[entry]!, ax, ay, az, dx, dy, dz)) return false;
        }
      }
      if (column === lastColumn && row === lastRow) return true;
      // Die letzte Zelle wurde nicht erreicht: kein Beweis.
      if (--guard <= 0) return false;
      if (nextColumn < nextRow) {
        column += stepColumn;
        nextColumn += deltaColumn;
      } else {
        row += stepRow;
        nextRow += deltaRow;
      }
    }
  }

  /** Berührt die Strecke a + t × d die Grenzen dieses Körpers, um FREE_MARGIN erweitert? */
  private touches(
    index: number,
    ax: number,
    ay: number,
    az: number,
    dx: number,
    dy: number,
    dz: number,
  ): boolean {
    let from = 0;
    let to = 1;
    let low = this.anyMinX[index]! - FREE_MARGIN;
    let high = this.anyMaxX[index]! + FREE_MARGIN;
    if (dx !== 0) {
      let a = (low - ax) / dx;
      let b = (high - ax) / dx;
      if (a > b) {
        const swap = a;
        a = b;
        b = swap;
      }
      if (a > from) from = a;
      if (b < to) to = b;
      if (from > to) return false;
    } else if (ax < low || ax > high) {
      return false;
    }
    low = this.anyMinY[index]! - FREE_MARGIN;
    high = this.anyMaxY[index]! + FREE_MARGIN;
    if (dy !== 0) {
      let a = (low - ay) / dy;
      let b = (high - ay) / dy;
      if (a > b) {
        const swap = a;
        a = b;
        b = swap;
      }
      if (a > from) from = a;
      if (b < to) to = b;
      if (from > to) return false;
    } else if (ay < low || ay > high) {
      return false;
    }
    low = this.anyMinZ[index]! - FREE_MARGIN;
    high = this.anyMaxZ[index]! + FREE_MARGIN;
    if (dz !== 0) {
      let a = (low - az) / dz;
      let b = (high - az) / dz;
      if (a > b) {
        const swap = a;
        a = b;
        b = swap;
      }
      if (a > from) from = a;
      if (b < to) to = b;
      if (from > to) return false;
    } else if (az < low || az > high) {
      return false;
    }
    // Hier ist jeder Zweifel ein Treffer: Nur drei klare "daneben" ergeben "frei".
    return true;
  }

  private overlaps(
    index: number,
    minX: number,
    minY: number,
    minZ: number,
    maxX: number,
    maxY: number,
    maxZ: number,
  ): boolean {
    return (
      this.anyMinX[index]! <= maxX &&
      this.anyMaxX[index]! >= minX &&
      this.anyMinY[index]! <= maxY &&
      this.anyMaxY[index]! >= minY &&
      this.anyMinZ[index]! <= maxZ &&
      this.anyMaxZ[index]! >= minZ
    );
  }

  /**
   * Geht die Strecke von a nach b sicher durch einen festen Quader?
   *
   * @param hint Nummer eines Quaders, der zuerst versucht wird (z. B. der Blocker desselben
   *   Paars beim letzten Mal), oder -1
   * @returns true: bewiesen blockiert. false: kein Beweis, der Strahl der SimWorld entscheidet.
   */
  blocks(
    ax: number,
    ay: number,
    az: number,
    bx: number,
    by: number,
    bz: number,
    hint = -1,
  ): boolean {
    const dx = bx - ax;
    const dy = by - ay;
    const dz = bz - az;
    // Ohne brauchbare Zahlen gibt es keinen Beweis (der Vergleich schließt NaN aus).
    if (!(Math.abs(dx) + Math.abs(dy) + Math.abs(dz) < 1e7)) return false;
    if (!(Math.abs(ax) + Math.abs(ay) + Math.abs(az) < 1e7)) return false;

    if (hint >= 0 && hint < this.size && this.hits(hint, ax, ay, az, dx, dy, dz)) {
      this.last = hint;
      return true;
    }
    const recent = this.recent;
    for (let entry = 0; entry < RECENT; entry++) {
      const index = recent[entry]!;
      if (index >= 0 && this.hits(index, ax, ay, az, dx, dy, dz)) {
        this.last = index;
        return true;
      }
    }
    const found = this.walk(ax, ay, az, dx, dy, dz, false);
    return found >= 0 ? this.remember(found) : false;
  }

  /**
   * Trennt dieser Quader die Bereiche A und B (Felder aX bis bMaxY), sodass jede Strecke von
   * einem Punkt in A zu einem Punkt in B durch ihn geht? Zwei Beweise:
   *
   * 1. Im Grundriss: Überdeckt der Quader die Höhe von A und B, genügt es, dass er im Grundriss
   *    jede Strecke von einer Ecke von A zu einer Ecke von B schneidet. Die Punkte, deren
   *    Strecke von einem festen Punkt aus einen konvexen Körper schneidet, bilden selbst eine
   *    konvexe Menge: Gilt es für die Ecken, gilt es für alles dazwischen.
   * 2. separates(): Der Quader liegt als Ganzes zwischen A und B (z. B. eine Decke).
   */
  sealsRegions(index: number): boolean {
    if (!(index >= 0 && index < this.size)) return false;
    const aCount = this.aCount;
    const { aX, aZ, bX, bZ } = this;
    // Die Vergleiche schließen NaN aus: Ohne brauchbare Zahlen gibt es keinen Beweis.
    if (
      this.minY[index]! <= this.aMinY &&
      this.minY[index]! <= this.bMinY &&
      this.maxY[index]! >= this.aMaxY &&
      this.maxY[index]! >= this.bMaxY
    ) {
      const minX = this.minX[index]!;
      const maxX = this.maxX[index]!;
      const minZ = this.minZ[index]!;
      const maxZ = this.maxZ[index]!;
      let all = true;
      for (let a = 0; all && a < aCount; a++) {
        const ax = aX[a]!;
        const az = aZ[a]!;
        for (let b = 0; all && b < REGION_B; b++) {
          all = hitsFlat(minX, maxX, minZ, maxZ, ax, az, bX[b]! - ax, bZ[b]! - az);
        }
      }
      return all;
    }
    let aMinX = aX[0]!;
    let aMaxX = aMinX;
    let aMinZ = aZ[0]!;
    let aMaxZ = aMinZ;
    for (let a = 1; a < aCount; a++) {
      aMinX = Math.min(aMinX, aX[a]!);
      aMaxX = Math.max(aMaxX, aX[a]!);
      aMinZ = Math.min(aMinZ, aZ[a]!);
      aMaxZ = Math.max(aMaxZ, aZ[a]!);
    }
    return this.separates(
      index,
      aMinX,
      this.aMinY,
      aMinZ,
      aMaxX,
      this.aMaxY,
      aMaxZ,
      Math.min(bX[0]!, bX[1]!, bX[2]!, bX[3]!),
      this.bMinY,
      Math.min(bZ[0]!, bZ[1]!, bZ[2]!, bZ[3]!),
      Math.max(bX[0]!, bX[1]!, bX[2]!, bX[3]!),
      this.bMaxY,
      Math.max(bZ[0]!, bZ[1]!, bZ[2]!, bZ[3]!),
    );
  }

  /**
   * Sucht einen Quader, der die Bereiche A und B trennt (siehe sealsRegions()). Jeder solche
   * Quader schneidet jede Strecke zwischen den Bereichen: Es genügt, die Quader entlang einer
   * davon zu prüfen, hier der von a nach b.
   *
   * @returns Nummer des Quaders, oder -1: kein Beweis
   */
  sealer(ax: number, ay: number, az: number, bx: number, by: number, bz: number): number {
    const dx = bx - ax;
    const dy = by - ay;
    const dz = bz - az;
    if (!(Math.abs(dx) + Math.abs(dy) + Math.abs(dz) < 1e7)) return -1;
    if (!(Math.abs(ax) + Math.abs(ay) + Math.abs(az) < 1e7)) return -1;
    return this.walk(ax, ay, az, dx, dy, dz, true);
  }

  /**
   * Geht die Zellen entlang der Strecke a + t × d ab (Amanatides und Woo, im Grundriss) und
   * liefert den ersten Quader, den die Strecke schneidet. Mit sealing muss er zusätzlich die
   * festgelegten Bereiche trennen.
   */
  private walk(
    ax: number,
    ay: number,
    az: number,
    dx: number,
    dy: number,
    dz: number,
    sealing: boolean,
  ): number {
    const large = this.large;
    for (let entry = 0; entry < large.length; entry++) {
      const index = large[entry]!;
      if (this.hits(index, ax, ay, az, dx, dy, dz) && (!sealing || this.sealsRegions(index))) {
        return index;
      }
    }
    const cell = this.cell;
    const columns = this.columns;
    const rows = this.rows;
    let column = Math.floor((ax - this.originX) / cell);
    let row = Math.floor((az - this.originZ) / cell);
    const lastColumn = Math.floor((ax + dx - this.originX) / cell);
    const lastRow = Math.floor((az + dz - this.originZ) / cell);
    const stepColumn = dx > 0 ? 1 : -1;
    const stepRow = dz > 0 ? 1 : -1;
    // Anteil der Strecke (0 bis 1) bis zur nächsten Zellgrenze und von Grenze zu Grenze.
    const deltaColumn = dx !== 0 ? cell / Math.abs(dx) : Infinity;
    const deltaRow = dz !== 0 ? cell / Math.abs(dz) : Infinity;
    let nextColumn =
      dx !== 0 ? (this.originX + (column + (dx > 0 ? 1 : 0)) * cell - ax) / dx : Infinity;
    let nextRow = dz !== 0 ? (this.originZ + (row + (dz > 0 ? 1 : 0)) * cell - az) / dz : Infinity;
    const starts = this.cellStart;
    const items = this.cellItems;
    // Mehr Zellen kann eine Strecke nicht durchqueren. Die Grenze schützt vor Endlosschleifen.
    let guard = Math.abs(lastColumn - column) + Math.abs(lastRow - row) + 2;
    for (;;) {
      if (column >= 0 && column < columns && row >= 0 && row < rows) {
        const at = row * columns + column;
        for (let entry = starts[at]!; entry < starts[at + 1]!; entry++) {
          const index = items[entry]!;
          if (this.hits(index, ax, ay, az, dx, dy, dz) && (!sealing || this.sealsRegions(index))) {
            return index;
          }
        }
      }
      if ((column === lastColumn && row === lastRow) || --guard <= 0) return -1;
      if (nextColumn < nextRow) {
        column += stepColumn;
        nextColumn += deltaColumn;
      } else {
        row += stepRow;
        nextRow += deltaRow;
      }
    }
  }

  /** Der neueste Blocker kommt nach vorn, der älteste fällt heraus. */
  private remember(index: number): true {
    const recent = this.recent;
    for (let entry = RECENT - 1; entry > 0; entry--) recent[entry] = recent[entry - 1]!;
    recent[0] = index;
    this.last = index;
    return true;
  }

  /**
   * Trennt dieser Quader zwei achsenparallele Bereiche A und B vollständig? Dann geht jede
   * Strecke von einem Punkt in A zu einem Punkt in B durch ihn: A und B liegen auf einer Achse
   * ganz auf verschiedenen Seiten des Quaders, und auf den beiden anderen Achsen überdeckt er
   * alles, was A und B zusammen einnehmen. Ein Beweis für beliebig viele Strecken auf einmal.
   */
  separates(
    index: number,
    aMinX: number,
    aMinY: number,
    aMinZ: number,
    aMaxX: number,
    aMaxY: number,
    aMaxZ: number,
    bMinX: number,
    bMinY: number,
    bMinZ: number,
    bMaxX: number,
    bMaxY: number,
    bMaxZ: number,
  ): boolean {
    if (!(index >= 0 && index < this.size)) return false;
    const minX = this.minX[index]!;
    const minY = this.minY[index]!;
    const minZ = this.minZ[index]!;
    const maxX = this.maxX[index]!;
    const maxY = this.maxY[index]!;
    const maxZ = this.maxZ[index]!;
    // Die Vergleiche schließen NaN aus: Ohne brauchbare Zahlen gibt es keinen Beweis.
    const coversX = minX <= aMinX && minX <= bMinX && maxX >= aMaxX && maxX >= bMaxX;
    const coversY = minY <= aMinY && minY <= bMinY && maxY >= aMaxY && maxY >= bMaxY;
    const coversZ = minZ <= aMinZ && minZ <= bMinZ && maxZ >= aMaxZ && maxZ >= bMaxZ;
    if (coversY && coversZ && ((aMaxX < minX && bMinX > maxX) || (bMaxX < minX && aMinX > maxX))) {
      return true;
    }
    if (coversX && coversZ && ((aMaxY < minY && bMinY > maxY) || (bMaxY < minY && aMinY > maxY))) {
      return true;
    }
    return coversX && coversY && ((aMaxZ < minZ && bMinZ > maxZ) || (bMaxZ < minZ && aMinZ > maxZ));
  }

  /** Schneidet die Strecke a + t × d (t von 0 bis 1) den Quader? Schnitt der drei Scheiben. */
  private hits(
    index: number,
    ax: number,
    ay: number,
    az: number,
    dx: number,
    dy: number,
    dz: number,
  ): boolean {
    let from = 0;
    let to = 1;
    let low = this.minX[index]!;
    let high = this.maxX[index]!;
    if (dx !== 0) {
      let a = (low - ax) / dx;
      let b = (high - ax) / dx;
      if (a > b) {
        const swap = a;
        a = b;
        b = swap;
      }
      if (a > from) from = a;
      if (b < to) to = b;
      if (!(from <= to)) return false;
    } else if (!(ax >= low && ax <= high)) {
      return false;
    }
    low = this.minY[index]!;
    high = this.maxY[index]!;
    if (dy !== 0) {
      let a = (low - ay) / dy;
      let b = (high - ay) / dy;
      if (a > b) {
        const swap = a;
        a = b;
        b = swap;
      }
      if (a > from) from = a;
      if (b < to) to = b;
      if (!(from <= to)) return false;
    } else if (!(ay >= low && ay <= high)) {
      return false;
    }
    low = this.minZ[index]!;
    high = this.maxZ[index]!;
    if (dz !== 0) {
      let a = (low - az) / dz;
      let b = (high - az) / dz;
      if (a > b) {
        const swap = a;
        a = b;
        b = swap;
      }
      if (a > from) from = a;
      if (b < to) to = b;
      if (!(from <= to)) return false;
    } else if (!(az >= low && az <= high)) {
      return false;
    }
    return true;
  }

  private column(x: number): number {
    return Math.max(0, Math.min(this.columns - 1, Math.floor((x - this.originX) / this.cell)));
  }

  private row(z: number): number {
    return Math.max(0, Math.min(this.rows - 1, Math.floor((z - this.originZ) / this.cell)));
  }
}

/** Schneidet die Strecke a + t × d (t von 0 bis 1) im Grundriss das Rechteck? */
function hitsFlat(
  minX: number,
  maxX: number,
  minZ: number,
  maxZ: number,
  ax: number,
  az: number,
  dx: number,
  dz: number,
): boolean {
  let from = 0;
  let to = 1;
  if (dx !== 0) {
    let a = (minX - ax) / dx;
    let b = (maxX - ax) / dx;
    if (a > b) {
      const swap = a;
      a = b;
      b = swap;
    }
    if (a > from) from = a;
    if (b < to) to = b;
    if (!(from <= to)) return false;
  } else if (!(ax >= minX && ax <= maxX)) {
    return false;
  }
  if (dz !== 0) {
    let a = (minZ - az) / dz;
    let b = (maxZ - az) / dz;
    if (a > b) {
      const swap = a;
      a = b;
      b = swap;
    }
    if (a > from) from = a;
    if (b < to) to = b;
    if (!(from <= to)) return false;
  } else if (!(az >= minZ && az <= maxZ)) {
    return false;
  }
  return true;
}

/**
 * Welche Quader in die Liste der großen kommen (statt ins Raster): jeder, der über das Raster
 * hinausragt (outside), und von denen über LARGE_CELLS Zellen die LARGE_LIST größten. Bei
 * gleicher Größe gewinnt die kleinere Nummer, damit das Ergebnis nur vom Level abhängt.
 */
function pickLarge(covers: readonly number[], outside: readonly boolean[] | null): Set<number> {
  const large = new Set<number>();
  const candidates: number[] = [];
  for (let index = 0; index < covers.length; index++) {
    if (outside?.[index] === true) large.add(index);
    else if (covers[index]! > LARGE_CELLS) candidates.push(index);
  }
  candidates.sort((a, b) => covers[b]! - covers[a]! || a - b);
  for (let rank = 0; rank < Math.min(LARGE_LIST, candidates.length); rank++) {
    large.add(candidates[rank]!);
  }
  return large;
}
