/**
 * Gebackene Sichtbarkeits-Tabelle (Potentially Visible Set, docs/design/M3.md 4.3): Dateiformat
 * HRPV, Raster, Hash der Level-Geometrie und das Laden im Server. Gerechnet wird die Tabelle von
 * tools/pvs-bake, das Format und Raster von hier bezieht: Schreiber und Leser können so nicht
 * auseinanderlaufen.
 *
 * Die Tabelle ist nur eine Vorauswahl. Was sie ausschließt, wird nie übertragen, alles andere
 * prüfen Strahlen. Ein Fehler in ihr kann deshalb nichts verraten, sondern höchstens eine
 * Figur zu spät zeigen.
 *
 * NUR SERVERSEITIG. Nichts aus diesem Ordner darf in den Client gelangen (ESLint-Regel,
 * Vite-Plugin, check:bundle).
 */
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import type { LevelDef } from '@heatrush/content';
import { isLoopContent } from '../content/loop.server';
import type { ServerLevelDef } from '../content/types';
import { OpenPvs, PVS_CELL_SIZE, levelBounds, type Pvs } from './types';

/** Kennung am Dateianfang. check:bundle sucht sie im Client-Bundle. */
export const PVS_MAGIC = 'HRPV';
export const PVS_VERSION = 1;
/**
 * Reichweite der Tabelle in Zellen: Jede Zelle kennt das Fenster aus (2 × 16 + 1)² Spalten um
 * sich. 16 Zellen sind 256 m. Zwei Punkte mit höchstens 250 m Abstand (größte Sichtweite) liegen
 * nie weiter auseinander. Was außerhalb des Fensters liegt, gilt als nicht sichtbar.
 */
export const PVS_RADIUS = 16;
export const PVS_HASH_BYTES = 32;
/** Bytes des Kopfs vor den Höhenlagen. */
const HEADER_BYTES = 88;

export interface PvsLoadOptions {
  level: LevelDef;
  content: ServerLevelDef;
  /**
   * Pfad der gebackenen Datei (apps/game-server/data/<levelId>.pvs), oder null für die Tabelle
   * "alles möglich" (nur Entwicklung und Tests, PVS=off).
   */
  file: string | null;
}

/** Eine Datei, die keine gültige Tabelle ist oder nicht zu diesem Level gehört. */
export class PvsFormatError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'PvsFormatError';
  }
}

/**
 * IDs aller festen Objekte, die einen Datensatz im Snapshot haben können: Türen, Container und
 * seit M4 die Delikt-Ziele. Ohne sie löste interest Kasse und Geldautomat mit PVS=off nie auf.
 */
export function recordObjectIds(level: LevelDef, content: ServerLevelDef): number[] {
  return [
    ...(level.doors ?? []).map((door) => door.id),
    ...content.containers.map((container) => container.id),
    ...(isLoopContent(content) ? content.crimeTargets.map((target) => target.id) : []),
  ];
}

/**
 * Raster der Tabelle: Spalten zu 16 × 16 m über die Grenzen des Levels, darin Höhenlagen.
 * Zelle = layer × (columns × rows) + row × columns + column.
 */
export interface PvsGrid {
  /** Kleinste x- und z-Koordinate des Rasters. */
  originX: number;
  originZ: number;
  cellSize: number;
  /** Spalten entlang x und Reihen entlang z. */
  columns: number;
  rows: number;
  /** Unterkante jeder Höhenlage, von unten nach oben. Eine Lage reicht bis zur nächsten. */
  layers: readonly number[];
  /** Oberkante der obersten Lage. */
  top: number;
  /** Halbe Breite des Fensters in Zellen. */
  radius: number;
}

/** Das Raster, das zu einem Level gehört. Bake und Server rechnen es beide hieraus. */
export function pvsGridFor(
  level: LevelDef,
  content: ServerLevelDef,
  radius: number = PVS_RADIUS,
): PvsGrid {
  const bounds = levelBounds(level);
  const width = bounds.halfExtents[0] * 2;
  const depth = bounds.halfExtents[2] * 2;
  const top = bounds.center[1] + bounds.halfExtents[1];
  const layers = content.pvsLayers.map((layer) => layer.yMin);
  if (layers.length === 0 || layers.length > 255) {
    throw new Error(`Level ${level.id}: Das PVS-Raster braucht 1 bis 255 Höhenlagen`);
  }
  for (let index = 0; index < layers.length; index++) {
    const yMin = layers[index]!;
    const next = index + 1 < layers.length ? layers[index + 1]! : top;
    if (!Number.isFinite(yMin) || !(yMin < next)) {
      throw new Error(`Level ${level.id}: Die Höhenlagen des PVS-Rasters steigen nicht an`);
    }
  }
  if (!Number.isInteger(radius) || radius < 1 || radius > 127) {
    throw new Error('Der Radius des PVS-Fensters muss zwischen 1 und 127 Zellen liegen');
  }
  // Die kleine Toleranz verhindert eine leere Zusatzspalte durch Rundung der Breite.
  const columns = Math.max(1, Math.ceil(width / PVS_CELL_SIZE - 1e-9));
  const rows = Math.max(1, Math.ceil(depth / PVS_CELL_SIZE - 1e-9));
  if (columns > 65535 || rows > 65535) {
    throw new Error(`Level ${level.id}: zu groß für das PVS-Raster`);
  }
  return {
    originX: bounds.center[0] - bounds.halfExtents[0],
    originZ: bounds.center[2] - bounds.halfExtents[2],
    cellSize: PVS_CELL_SIZE,
    columns,
    rows,
    layers,
    top,
    radius,
  };
}

export function pvsCellCount(grid: PvsGrid): number {
  return grid.columns * grid.rows * grid.layers.length;
}

/** Bytes des Bitsets einer Zelle: ein Bit pro Zelle ihres Fensters. */
export function pvsRowBytes(grid: PvsGrid): number {
  const width = 2 * grid.radius + 1;
  return Math.ceil((width * width * grid.layers.length) / 8);
}

/**
 * Nummer des Bits für Zelle b im Bitset von Zelle a, oder -1, wenn b außerhalb des Fensters
 * von a liegt. Bake und Server benutzen dieselbe Funktion.
 */
export function pvsWindowBit(grid: PvsGrid, a: number, b: number): number {
  const perLayer = grid.columns * grid.rows;
  const remA = a % perLayer;
  const remB = b % perLayer;
  const rowA = (remA / grid.columns) | 0;
  const rowB = (remB / grid.columns) | 0;
  const dc = remB - rowB * grid.columns - (remA - rowA * grid.columns) + grid.radius;
  const dr = rowB - rowA + grid.radius;
  const width = 2 * grid.radius + 1;
  if (dc < 0 || dc >= width || dr < 0 || dr >= width) return -1;
  return (((b / perLayer) | 0) * width + dr) * width + dc;
}

/**
 * SHA-256 über alles am Level, wovon die Tabelle abhängt: Grenzen, Höhenlagen, Quader, Türen
 * und Container, seit M5 auch der Hash des Kachel-Manifests. Ändert sich davon etwas, passt eine alte Datei nicht mehr, und der Server
 * startet mit ihr nicht. Der Startzustand der Türen gehört nicht dazu: Gebacken wird mit
 * offenen Türen.
 */
export function pvsLevelHash(level: LevelDef, content: ServerLevelDef): Uint8Array {
  const bounds = levelBounds(level);
  // JSON schreibt jede Zahl eindeutig (kürzeste Darstellung, die denselben Wert ergibt).
  const canonical = JSON.stringify({
    cell: PVS_CELL_SIZE,
    level: level.id,
    bounds: [bounds.center, bounds.halfExtents],
    layers: content.pvsLayers.map((layer) => layer.yMin),
    boxes: level.boxes.map((box) => [box.center, box.halfExtents, box.rotation ?? null]),
    doors: (level.doors ?? []).map((door) => [
      door.id,
      door.center,
      door.halfExtents,
      door.rotation ?? null,
    ]),
    containers: content.containers.map((container) => [container.id, container.position]),
    // Delikt-Ziele stehen in den Objektlisten der Zellen (recordObjectIds). Eine Tabelle, die ohne
    // sie gebacken wurde, muss beim Laden scheitern, sonst lösen Aufbrechen und Take nie auf. Nur
    // für Inhalte mit Delikt-Zielen, damit die Tabellen der anderen Level gültig bleiben.
    ...(isLoopContent(content)
      ? { crimeTargets: content.crimeTargets.map((target) => [target.id, target.position]) }
      : {}),
    // Seit M5: Ein gekacheltes Level hat seine Quader in den Kacheln, nicht in level.boxes. Ohne
    // den Hash des Manifests passte eine alte Tabelle auch zu einer geänderten Karte. Nur für
    // gekachelte Level, damit die Tabellen der anderen gültig bleiben.
    ...(level.tiled !== undefined ? { tiles: level.tiled.manifestHash } : {}),
  });
  return new Uint8Array(createHash('sha256').update(canonical, 'utf8').digest());
}

/**
 * Prüfsumme über den Inhalt hinter dem Kopf (FNV-1a, 32 Bit). Der Hash im Kopf sagt nur, zu
 * welchem Level die Datei gehört. Die Prüfsumme erkennt eine beschädigte oder halb geschriebene
 * Datei: Gekippte Bits in den Bitsets blendeten sonst unbemerkt Figuren aus.
 */
function bodyChecksum(bytes: Uint8Array): number {
  let hash = 0x811c9dc5;
  for (let index = HEADER_BYTES; index < bytes.length; index++) {
    hash = Math.imul(hash ^ bytes[index]!, 0x01000193);
  }
  return hash >>> 0;
}

/** Die Tabelle im Speicher, wie der Bake sie zusammensetzt. */
export interface PvsTable {
  levelId: number;
  /** pvsLevelHash() des Levels, aus dem gebacken wurde. */
  hash: Uint8Array;
  grid: PvsGrid;
  /**
   * Pro Spalte: tiefster und höchster Fußpunkt, an dem eine Figur dort sein kann. Darunter
   * (unter der Karte) und darüber gibt es keine gültige Zelle. Float32: so steht es in der Datei.
   */
  floors: Float32Array;
  ceilings: Float32Array;
  /** Pro Zelle 1, wenn dort eine Figur sein kann. */
  valid: Uint8Array;
  /** Bitsets aller Zellen hintereinander (pvsRowBytes pro Zelle, Bits nach pvsWindowBit). */
  rows: Uint8Array;
  /** Pro Zelle die IDs der Türen und Container, die von dort sichtbar sein können, aufsteigend. */
  objects: readonly (readonly number[])[];
}

/**
 * Schreibt die Tabelle im Format HRPV (Little Endian):
 *
 *   0  "HRPV"            4  Version u16        6  Level-ID u16      8  SHA-256 (32 Byte)
 *  40  originX f64      48  originZ f64       56  top f64
 *  64  Zellgröße u16    66  Spalten u16       68  Reihen u16
 *  70  Lagen u8         71  Radius u8         72  gültige Zellen u32
 *  76  Bytes pro Bitset u32                   80  Bytes der Objektlisten u32
 *  84  Prüfsumme über alles ab Byte 88 (FNV-1a, u32)
 *  88  yMin jeder Lage (f64), Boden und Decke jeder Spalte (f32), Bitset der gültigen Zellen,
 *      dann pro gültiger Zelle ihr Fenster-Bitset, dann pro gültiger Zelle ihre Objektliste
 *      (Anzahl u16, IDs u16).
 */
export function encodePvs(table: PvsTable): Uint8Array {
  const { grid } = table;
  const cellCount = pvsCellCount(grid);
  const columnCount = grid.columns * grid.rows;
  const rowBytes = pvsRowBytes(grid);
  if (table.hash.length !== PVS_HASH_BYTES) throw new Error('Der Level-Hash braucht 32 Byte');
  if (
    table.floors.length !== columnCount ||
    table.ceilings.length !== columnCount ||
    table.valid.length !== cellCount ||
    table.rows.length !== cellCount * rowBytes ||
    table.objects.length !== cellCount
  ) {
    throw new Error('Die Teile der PVS-Tabelle passen nicht zum Raster');
  }
  let validCount = 0;
  let objectBytes = 0;
  for (let cell = 0; cell < cellCount; cell++) {
    if (table.valid[cell] === 0) continue;
    validCount++;
    const ids = table.objects[cell]!;
    if (ids.length > 65535) throw new Error('Zu viele Objekte in einer PVS-Zelle');
    objectBytes += 2 + 2 * ids.length;
  }
  const layerCount = grid.layers.length;
  const validBytes = Math.ceil(cellCount / 8);
  const total =
    HEADER_BYTES +
    8 * layerCount +
    8 * columnCount +
    validBytes +
    validCount * rowBytes +
    objectBytes;
  const bytes = new Uint8Array(total);
  const view = new DataView(bytes.buffer);
  for (let index = 0; index < 4; index++) bytes[index] = PVS_MAGIC.charCodeAt(index);
  view.setUint16(4, PVS_VERSION, true);
  view.setUint16(6, table.levelId, true);
  bytes.set(table.hash, 8);
  view.setFloat64(40, grid.originX, true);
  view.setFloat64(48, grid.originZ, true);
  view.setFloat64(56, grid.top, true);
  view.setUint16(64, grid.cellSize, true);
  view.setUint16(66, grid.columns, true);
  view.setUint16(68, grid.rows, true);
  view.setUint8(70, layerCount);
  view.setUint8(71, grid.radius);
  view.setUint32(72, validCount, true);
  view.setUint32(76, rowBytes, true);
  view.setUint32(80, objectBytes, true);
  let offset = HEADER_BYTES;
  for (const yMin of grid.layers) {
    view.setFloat64(offset, yMin, true);
    offset += 8;
  }
  for (let column = 0; column < columnCount; column++) {
    view.setFloat32(offset, table.floors[column]!, true);
    offset += 4;
  }
  for (let column = 0; column < columnCount; column++) {
    view.setFloat32(offset, table.ceilings[column]!, true);
    offset += 4;
  }
  for (let cell = 0; cell < cellCount; cell++) {
    if (table.valid[cell] !== 0) bytes[offset + (cell >> 3)]! |= 1 << (cell & 7);
  }
  offset += validBytes;
  for (let cell = 0; cell < cellCount; cell++) {
    if (table.valid[cell] === 0) continue;
    bytes.set(table.rows.subarray(cell * rowBytes, (cell + 1) * rowBytes), offset);
    offset += rowBytes;
  }
  for (let cell = 0; cell < cellCount; cell++) {
    if (table.valid[cell] === 0) continue;
    const ids = table.objects[cell]!;
    view.setUint16(offset, ids.length, true);
    offset += 2;
    for (const id of ids) {
      view.setUint16(offset, id, true);
      offset += 2;
    }
  }
  view.setUint32(84, bodyChecksum(bytes), true);
  return bytes;
}

const NO_OBJECTS: readonly number[] = Object.freeze([]);

/**
 * Die gebackene Tabelle im Server. Liest direkt aus den Bytes der Datei. Sie liegen in einem
 * SharedArrayBuffer, damit der Sichtbarkeits-Worker dieselbe Tabelle ohne Kopie benutzt
 * (exportPvs und importPvs). Abfragen legen nichts an (Kapitel 10: heißer Pfad).
 */
export class BakedPvs implements Pvs {
  readonly levelId: number;
  readonly grid: PvsGrid;
  /** Die ganze Datei. Der Puffer dahinter ist ein SharedArrayBuffer. */
  readonly bytes: Uint8Array;
  readonly validCells: number;
  private readonly columns: number;
  private readonly rows: number;
  private readonly perLayer: number;
  private readonly radius: number;
  private readonly width: number;
  private readonly rowBytes: number;
  private readonly rowsOffset: number;
  private readonly originX: number;
  private readonly originZ: number;
  private readonly maxX: number;
  private readonly maxZ: number;
  private readonly top: number;
  private readonly layerMin: Float64Array;
  private readonly floors: Float32Array;
  private readonly ceilings: Float32Array;
  /** Pro Zelle ihre Nummer unter den gültigen Zellen, -1 für ungültige. */
  private readonly rank: Int32Array;
  private readonly objects: (readonly number[])[];

  /**
   * @param bytes Inhalt einer HRPV-Datei. Liegt er schon in einem SharedArrayBuffer (ganzer
   *   Puffer), wird er nicht kopiert.
   * @throws PvsFormatError bei jeder Abweichung vom Format
   */
  constructor(bytes: Uint8Array) {
    if (bytes.length < HEADER_BYTES) throw new PvsFormatError('PVS-Datei ist zu kurz');
    for (let index = 0; index < 4; index++) {
      if (bytes[index] !== PVS_MAGIC.charCodeAt(index)) {
        throw new PvsFormatError('Keine PVS-Datei (Kennung HRPV fehlt)');
      }
    }
    const shared =
      bytes.buffer instanceof SharedArrayBuffer &&
      bytes.byteOffset === 0 &&
      bytes.byteLength === bytes.buffer.byteLength;
    if (shared) {
      this.bytes = bytes;
    } else {
      this.bytes = new Uint8Array(new SharedArrayBuffer(bytes.length));
      this.bytes.set(bytes);
    }
    const data = this.bytes;
    const view = new DataView(data.buffer);
    const version = view.getUint16(4, true);
    if (version !== PVS_VERSION) {
      throw new PvsFormatError(`PVS-Datei hat Version ${version}, erwartet ist ${PVS_VERSION}`);
    }
    this.levelId = view.getUint16(6, true);
    const cellSize = view.getUint16(64, true);
    this.columns = view.getUint16(66, true);
    this.rows = view.getUint16(68, true);
    const layerCount = view.getUint8(70);
    this.radius = view.getUint8(71);
    this.validCells = view.getUint32(72, true);
    this.rowBytes = view.getUint32(76, true);
    const objectBytes = view.getUint32(80, true);
    this.originX = view.getFloat64(40, true);
    this.originZ = view.getFloat64(48, true);
    this.top = view.getFloat64(56, true);
    if (
      cellSize !== PVS_CELL_SIZE ||
      this.columns < 1 ||
      this.rows < 1 ||
      layerCount < 1 ||
      this.radius < 1 ||
      this.radius > 127 ||
      !Number.isFinite(this.originX) ||
      !Number.isFinite(this.originZ) ||
      !Number.isFinite(this.top)
    ) {
      throw new PvsFormatError('PVS-Datei hat ein ungültiges Raster');
    }
    this.perLayer = this.columns * this.rows;
    this.width = 2 * this.radius + 1;
    this.maxX = this.originX + this.columns * cellSize;
    this.maxZ = this.originZ + this.rows * cellSize;
    const cellCount = this.perLayer * layerCount;
    if (this.rowBytes !== Math.ceil((this.width * this.width * layerCount) / 8)) {
      throw new PvsFormatError('PVS-Datei: Größe der Bitsets passt nicht zum Raster');
    }
    const layersOffset = HEADER_BYTES;
    const floorsOffset = layersOffset + 8 * layerCount;
    const ceilingsOffset = floorsOffset + 4 * this.perLayer;
    const validOffset = ceilingsOffset + 4 * this.perLayer;
    this.rowsOffset = validOffset + Math.ceil(cellCount / 8);
    const objectsOffset = this.rowsOffset + this.validCells * this.rowBytes;
    // Mit Zahlen gerechnet, nicht mit 32-Bit-Operationen: Eine Größe im Kopf darf nicht überlaufen.
    if (this.validCells > cellCount || objectsOffset + objectBytes !== data.length) {
      throw new PvsFormatError('PVS-Datei ist abgeschnitten oder hat die falsche Länge');
    }
    if (view.getUint32(84, true) !== bodyChecksum(data)) {
      throw new PvsFormatError('PVS-Datei ist beschädigt (Prüfsumme stimmt nicht)');
    }

    this.layerMin = new Float64Array(layerCount);
    for (let layer = 0; layer < layerCount; layer++) {
      const yMin = view.getFloat64(layersOffset + 8 * layer, true);
      const below = layer === 0 ? -Infinity : this.layerMin[layer - 1]!;
      if (!Number.isFinite(yMin) || !(yMin > below) || !(yMin < this.top)) {
        throw new PvsFormatError('PVS-Datei: Die Höhenlagen steigen nicht an');
      }
      this.layerMin[layer] = yMin;
    }
    this.grid = {
      originX: this.originX,
      originZ: this.originZ,
      cellSize,
      columns: this.columns,
      rows: this.rows,
      layers: Array.from(this.layerMin),
      top: this.top,
      radius: this.radius,
    };
    // Der Kopf ist ein Vielfaches von 8 Byte lang: Die Sicht auf die Float32-Werte ist ausgerichtet.
    this.floors = new Float32Array(data.buffer, floorsOffset, this.perLayer);
    this.ceilings = new Float32Array(data.buffer, ceilingsOffset, this.perLayer);

    this.rank = new Int32Array(cellCount).fill(-1);
    let valid = 0;
    for (let cell = 0; cell < cellCount; cell++) {
      if ((data[validOffset + (cell >> 3)]! & (1 << (cell & 7))) !== 0) this.rank[cell] = valid++;
    }
    if (valid !== this.validCells) {
      throw new PvsFormatError('PVS-Datei: Zahl der gültigen Zellen stimmt nicht');
    }

    this.objects = new Array<readonly number[]>(valid);
    let offset = objectsOffset;
    for (let index = 0; index < valid; index++) {
      if (offset + 2 > data.length)
        throw new PvsFormatError('PVS-Datei: Objektliste abgeschnitten');
      const count = view.getUint16(offset, true);
      offset += 2;
      if (offset + 2 * count > data.length) {
        throw new PvsFormatError('PVS-Datei: Objektliste abgeschnitten');
      }
      if (count === 0) {
        this.objects[index] = NO_OBJECTS;
      } else {
        const ids = new Array<number>(count);
        for (let entry = 0; entry < count; entry++) {
          ids[entry] = view.getUint16(offset + 2 * entry, true);
        }
        this.objects[index] = Object.freeze(ids);
      }
      offset += 2 * count;
    }
    if (offset !== data.length) {
      throw new PvsFormatError('PVS-Datei: Die Objektlisten füllen die Datei nicht genau aus');
    }
  }

  /** Hash der Level-Geometrie, aus der gebacken wurde (Kopie). */
  get hash(): Uint8Array {
    return this.bytes.slice(8, 8 + PVS_HASH_BYTES);
  }

  get cellCount(): number {
    return this.rank.length;
  }

  cellOf(x: number, y: number, z: number): number {
    // Die Vergleiche schließen NaN aus.
    if (!(x >= this.originX && x <= this.maxX && z >= this.originZ && z <= this.maxZ)) return -1;
    const column = Math.min(this.columns - 1, Math.floor((x - this.originX) / PVS_CELL_SIZE));
    const row = Math.min(this.rows - 1, Math.floor((z - this.originZ) / PVS_CELL_SIZE));
    const index = row * this.columns + column;
    // Unter dem tiefsten Boden der Spalte (unter der Karte) und über allem, was eine Figur dort
    // erreichen kann, gibt es keine Zelle: Wer dort ist, gilt als ungültig platziert.
    if (!(y >= this.floors[index]! && y <= this.ceilings[index]! && y <= this.top)) return -1;
    const layerMin = this.layerMin;
    if (!(y >= layerMin[0]!)) return -1;
    let layer = layerMin.length - 1;
    while (y < layerMin[layer]!) layer--;
    const cell = layer * this.perLayer + index;
    return this.rank[cell]! >= 0 ? cell : -1;
  }

  canSee(a: number, b: number): boolean {
    const rank = this.rank;
    if (!(a >= 0 && b >= 0 && a < rank.length && b < rank.length)) return false;
    const rowIndex = rank[a]!;
    if (rowIndex < 0 || rank[b]! < 0) return false;
    if (a === b) return true;
    const perLayer = this.perLayer;
    const columns = this.columns;
    const remA = a % perLayer;
    const remB = b % perLayer;
    const rowA = (remA / columns) | 0;
    const rowB = (remB / columns) | 0;
    const dc = remB - rowB * columns - (remA - rowA * columns) + this.radius;
    const dr = rowB - rowA + this.radius;
    const width = this.width;
    if (dc < 0 || dc >= width || dr < 0 || dr >= width) return false;
    const bit = (((b / perLayer) | 0) * width + dr) * width + dc;
    return (
      (this.bytes[this.rowsOffset + rowIndex * this.rowBytes + (bit >> 3)]! & (1 << (bit & 7))) !==
      0
    );
  }

  objectsFrom(cell: number): readonly number[] {
    if (!(cell >= 0 && cell < this.rank.length)) return NO_OBJECTS;
    const index = this.rank[cell]!;
    return index >= 0 ? this.objects[index]! : NO_OBJECTS;
  }
}

function sameBytes(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  for (let index = 0; index < a.length; index++) {
    if (a[index] !== b[index]) return false;
  }
  return true;
}

function toHex(bytes: Uint8Array): string {
  return Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0')).join('');
}

/**
 * Prüft die Bytes einer gebackenen Datei gegen das Level, wie dieser Server es kennt: Level-ID,
 * Hash der Geometrie und Raster. Jede Abweichung wirft.
 */
export function decodePvs(bytes: Uint8Array, level: LevelDef, content: ServerLevelDef): BakedPvs {
  const pvs = new BakedPvs(bytes);
  if (pvs.levelId !== level.id) {
    throw new PvsFormatError(
      `Die PVS-Datei gehört zu Level ${pvs.levelId}, geladen ist Level ${level.id}`,
    );
  }
  const expected = pvsLevelHash(level, content);
  const actual = pvs.hash;
  if (!sameBytes(expected, actual)) {
    throw new PvsFormatError(
      `Die PVS-Datei passt nicht zur Geometrie von Level ${level.id} ` +
        `(Datei ${toHex(actual).slice(0, 12)}…, Level ${toHex(expected).slice(0, 12)}…). ` +
        'Neu backen: pnpm pvs:bake',
    );
  }
  // Der Hash deckt Grenzen und Höhenlagen ab. Das Raster wird trotzdem verglichen: Es hängt
  // auch am Code (Zellgröße, Rundung), und ein falsches Raster ordnete Figuren falschen Zellen zu.
  const grid = pvsGridFor(level, content, pvs.grid.radius);
  const same =
    grid.originX === pvs.grid.originX &&
    grid.originZ === pvs.grid.originZ &&
    grid.top === pvs.grid.top &&
    grid.columns === pvs.grid.columns &&
    grid.rows === pvs.grid.rows &&
    grid.layers.length === pvs.grid.layers.length &&
    grid.layers.every((yMin, index) => yMin === pvs.grid.layers[index]);
  if (!same) {
    throw new PvsFormatError(
      `Die PVS-Datei hat ein anderes Raster als Level ${level.id}. Neu backen: pnpm pvs:bake`,
    );
  }
  return pvs;
}

/**
 * Lädt die Sichtbarkeits-Tabelle eines Levels. Fehlt die Datei oder passt sie nicht zum Level
 * (Hash der Geometrie), wirft die Funktion: Ein Produktionsserver startet dann nicht.
 *
 * Liest die Datei synchron. Aufgerufen wird nur beim Start, nie in einem Tick.
 */
export function loadPvs(options: PvsLoadOptions): Pvs {
  if (options.file === null) {
    return new OpenPvs(options.level, recordObjectIds(options.level, options.content));
  }
  let bytes: Uint8Array;
  try {
    bytes = readFileSync(options.file);
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    throw new Error(
      `Die PVS-Datei ${options.file} lässt sich nicht lesen (${reason}). ` +
        'Backen mit pnpm pvs:bake, oder für die Entwicklung PVS=off setzen.',
    );
  }
  try {
    return decodePvs(bytes, options.level, options.content);
  } catch (error) {
    if (error instanceof PvsFormatError) {
      throw new PvsFormatError(`${options.file}: ${error.message}`);
    }
    throw error;
  }
}

/**
 * Was ein Worker braucht, um dieselbe Tabelle zu benutzen: Die gebackene Tabelle reist als
 * SharedArrayBuffer (ohne Kopie), "alles möglich" als Liste der Objekt-IDs.
 */
export type PvsTransfer =
  { kind: 'open'; objectIds: number[] } | { kind: 'baked'; buffer: SharedArrayBuffer };

/** Verpackt eine Tabelle für postMessage oder workerData. Wirft für fremde Implementierungen. */
export function exportPvs(pvs: Pvs): PvsTransfer {
  if (pvs instanceof BakedPvs) {
    return { kind: 'baked', buffer: pvs.bytes.buffer as SharedArrayBuffer };
  }
  if (pvs instanceof OpenPvs) {
    // Bei "alles möglich" nennt jede gültige Zelle alle Objekte.
    return { kind: 'open', objectIds: [...pvs.objectsFrom(0)] };
  }
  throw new Error('Diese PVS-Tabelle lässt sich nicht an einen Worker übergeben');
}

/** Gegenstück zu exportPvs im Worker. level ist das Level der SimWorld des Workers. */
export function importPvs(transfer: PvsTransfer, level: LevelDef): Pvs {
  if (transfer.kind === 'open') return new OpenPvs(level, transfer.objectIds);
  const pvs = new BakedPvs(new Uint8Array(transfer.buffer));
  if (pvs.levelId !== level.id) {
    throw new PvsFormatError(
      `Die PVS-Tabelle gehört zu Level ${pvs.levelId}, der Worker rechnet Level ${level.id}`,
    );
  }
  return pvs;
}
