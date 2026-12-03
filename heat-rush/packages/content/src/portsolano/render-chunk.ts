import { MAP_MATERIALS } from './materials';

/**
 * Binärformat einer Darstellungs-Kachel (docs/design/M5.md 3.2, 6): alle sichtbaren Quader eines
 * Bezirks in einer Darstellungs-Stufe, nach Material gruppiert. Der Client legt jede Gruppe als
 * Thin Instances eines Würfels an (ein Draw Call pro Gruppe). Die Datei kommt aus dem Netz, der
 * Decoder ist deshalb so streng wie der der Kollisions-Kacheln.
 *
 * Aufbau (little-endian):
 *   magic     4 Byte  "HRC1"
 *   lod       u8      0 voll, 1 Gebäudehüllen, 2 Silhouette
 *   district  u8      1..7
 *   groups    u16     Zahl der Gruppen, aufsteigend nach (Material, Drehung), jede höchstens einmal
 *   je Gruppe:
 *     material u8     Index in MAP_MATERIALS
 *     flags    u8     Bit 0: Quader mit Drehung
 *     count    u16    1..65535
 *     je Quader: Mitte 3 × f32, halbe Kanten 3 × f32, mit Drehung dazu 4 × f32 (x, y, z, w)
 */

export const RENDER_CHUNK_MAGIC = 'HRC1';
export const RENDER_LODS = 3;
/** Darstellungs-Stufe 0 bis 256 m, Stufe 1 bis 700 m, darüber Stufe 2 (docs/design/M5.md 6). */
export const RENDER_LOD_RANGES: readonly number[] = Object.freeze([256, 700]);
const MAX_COORD = 4096;
const MAX_HALF = 1024;
const QUAT_MIN = 0.99 * 0.99;
const QUAT_MAX = 1.01 * 1.01;

export interface RenderChunkGroup {
  material: number;
  rotated: boolean;
  /** Pro Quader 6 Zahlen (Mitte, halbe Kanten), mit Drehung 10 (dazu x, y, z, w). */
  data: Float32Array;
}

export interface RenderChunk {
  lod: number;
  district: number;
  groups: RenderChunkGroup[];
}

export class RenderChunkFormatError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'RenderChunkFormatError';
  }
}

export interface RenderBox {
  center: readonly [number, number, number];
  halfExtents: readonly [number, number, number];
  rotation?: readonly [number, number, number, number];
  mat: number;
}

function floatsOf(rotated: boolean): number {
  return rotated ? 10 : 6;
}

/** Kodiert die Quader einer Darstellungs-Kachel. Die Reihenfolge innerhalb einer Gruppe bleibt. */
export function encodeRenderChunk(
  lod: number,
  district: number,
  boxes: readonly RenderBox[],
): Uint8Array {
  const groups = new Map<number, RenderBox[]>();
  for (const box of boxes) {
    if (!Number.isInteger(box.mat) || box.mat < 0 || box.mat >= MAP_MATERIALS.length) {
      throw new RenderChunkFormatError(`Unbekanntes Material ${box.mat}`);
    }
    const key = box.mat * 2 + (box.rotation ? 1 : 0);
    const list = groups.get(key);
    if (list) list.push(box);
    else groups.set(key, [box]);
  }
  const keys = [...groups.keys()].sort((a, b) => a - b);
  let size = 8;
  for (const key of keys) {
    const count = groups.get(key)!.length;
    if (count > 65535) throw new RenderChunkFormatError('Zu viele Quader in einer Gruppe');
    size += 4 + count * 4 * floatsOf((key & 1) === 1);
  }
  const bytes = new Uint8Array(size);
  const view = new DataView(bytes.buffer);
  for (let index = 0; index < 4; index++) bytes[index] = RENDER_CHUNK_MAGIC.charCodeAt(index);
  view.setUint8(4, lod);
  view.setUint8(5, district);
  view.setUint16(6, keys.length, true);
  let offset = 8;
  for (const key of keys) {
    const list = groups.get(key)!;
    const rotated = (key & 1) === 1;
    view.setUint8(offset, key >> 1);
    view.setUint8(offset + 1, rotated ? 1 : 0);
    view.setUint16(offset + 2, list.length, true);
    offset += 4;
    for (const box of list) {
      const values = [...box.center, ...box.halfExtents, ...(rotated ? box.rotation! : [])];
      for (const value of values) {
        view.setFloat32(offset, value, true);
        offset += 4;
      }
    }
  }
  // Was der Decoder ablehnen würde, wird nicht geschrieben.
  decodeRenderChunk(bytes);
  return bytes;
}

/** Dekodiert eine Darstellungs-Kachel. Wirft RenderChunkFormatError bei jedem Formfehler. */
export function decodeRenderChunk(bytes: Uint8Array): RenderChunk {
  if (bytes.length < 8) throw new RenderChunkFormatError('Darstellungs-Kachel ist zu kurz');
  for (let index = 0; index < 4; index++) {
    if (bytes[index] !== RENDER_CHUNK_MAGIC.charCodeAt(index)) {
      throw new RenderChunkFormatError('Falsche Kennung der Darstellungs-Kachel');
    }
  }
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const lod = view.getUint8(4);
  const district = view.getUint8(5);
  const groupCount = view.getUint16(6, true);
  if (lod >= RENDER_LODS) throw new RenderChunkFormatError(`Unbekannte Stufe ${lod}`);
  if (district < 1 || district > 7)
    throw new RenderChunkFormatError(`Unbekannter Bezirk ${district}`);
  if (groupCount > MAP_MATERIALS.length * 2) throw new RenderChunkFormatError('Zu viele Gruppen');
  const groups: RenderChunkGroup[] = [];
  let offset = 8;
  let lastKey = -1;
  for (let g = 0; g < groupCount; g++) {
    if (offset + 4 > bytes.length) throw new RenderChunkFormatError('Abgeschnittene Gruppe');
    const material = view.getUint8(offset);
    const flags = view.getUint8(offset + 1);
    const count = view.getUint16(offset + 2, true);
    offset += 4;
    if (material >= MAP_MATERIALS.length)
      throw new RenderChunkFormatError(`Unbekanntes Material ${material}`);
    if (flags > 1) throw new RenderChunkFormatError(`Unbekannte Flags ${flags}`);
    if (count === 0) throw new RenderChunkFormatError('Leere Gruppe');
    const key = material * 2 + flags;
    if (key <= lastKey) throw new RenderChunkFormatError('Gruppen nicht aufsteigend');
    lastKey = key;
    const rotated = flags === 1;
    const stride = floatsOf(rotated);
    if (offset + count * stride * 4 > bytes.length) {
      throw new RenderChunkFormatError('Abgeschnittene Quader');
    }
    const data = new Float32Array(count * stride);
    for (let n = 0; n < count; n++) {
      for (let k = 0; k < stride; k++) {
        const value = view.getFloat32(offset, true);
        offset += 4;
        if (!Number.isFinite(value)) throw new RenderChunkFormatError('Zahl ist nicht endlich');
        if (k < 3 && Math.abs(value) > MAX_COORD)
          throw new RenderChunkFormatError('Mitte außerhalb');
        if (k >= 3 && k < 6 && !(value > 0 && value <= MAX_HALF)) {
          throw new RenderChunkFormatError('Ungültige halbe Kante');
        }
        data[n * stride + k] = value;
      }
      if (rotated) {
        const base = n * stride + 6;
        const x = data[base]!;
        const y = data[base + 1]!;
        const z = data[base + 2]!;
        const w = data[base + 3]!;
        const norm = x * x + y * y + z * z + w * w;
        if (norm < QUAT_MIN || norm > QUAT_MAX) throw new RenderChunkFormatError('Schiefe Drehung');
      }
    }
    groups.push({ material, rotated, data });
  }
  if (offset !== bytes.length) throw new RenderChunkFormatError('Angehängte Bytes');
  return { lod, district, groups };
}
