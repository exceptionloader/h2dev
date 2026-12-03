import { BOX_KINDS, type BoxDef, type BoxKind, type Quat, type Vec3 } from './level';

/**
 * Binärformat einer Kollisions-Kachel (seit M5, docs/design/M5.md 3.2). Server und Client laden
 * dieselben Bytes, beide bauen ihre Welt aus dem Ergebnis von decodeTile. Der Decoder ist streng:
 * Eine Kachel kommt beim Client aus dem Netz (Cache, Proxy) und darf nie halbe Werte liefern.
 *
 * Aufbau (little-endian):
 *   magic   4 Byte  "HRT1"
 *   count   u16     Zahl der Quader, höchstens TILE_MAX_BOXES
 *   je Quader:
 *     kind  u8      Index in BOX_KINDS
 *     flags u8      Bit 0: mit Drehung
 *     idLen u8      1..TILE_ID_MAX_CHARS
 *     id    idLen Byte, druckbares ASCII ohne Leerzeichen
 *     center   3 × f32
 *     half     3 × f32
 *     rotation 4 × f32 (nur mit Bit 0)
 *
 * Zahlen stehen als float32. Rapier rechnet ohnehin in float32: Eine Kachel verliert dadurch
 * nichts, was die Kollision sieht. decodeTile(encodeTile(b)) liefert Math.fround der Werte, ein
 * zweiter Durchlauf ändert nichts mehr.
 */

export const TILE_MAGIC = 'HRT1';
/** Mehr Quader nimmt der Decoder in einer Kachel nicht an. */
export const TILE_MAX_BOXES = 4096;
export const TILE_ID_MAX_CHARS = 64;
/** Größte halbe Kantenlänge eines Quaders in Metern (eine Kachel ist 128 m breit). */
export const TILE_MAX_HALF = 1024;
/** Kein Punkt einer Kachel liegt weiter als das vom Ursprung (Karte 2 × 2 km plus Rand). */
export const TILE_MAX_COORD = 4096;

const HEADER_BYTES = 6;
const FLAG_ROTATION = 0x01;
/** Länge der Drehung im Quadrat: 0,99² bis 1,01² (wie VEHICLE_WIRE im Protokoll). */
const QUAT_MIN = 0.99 * 0.99;
const QUAT_MAX = 1.01 * 1.01;

export class TileFormatError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'TileFormatError';
  }
}

function fail(message: string): never {
  throw new TileFormatError(message);
}

function isPrintableId(id: string): boolean {
  if (id.length < 1 || id.length > TILE_ID_MAX_CHARS) return false;
  for (let i = 0; i < id.length; i++) {
    const code = id.charCodeAt(i);
    if (code < 0x21 || code > 0x7e) return false;
  }
  return true;
}

function checkBox(box: {
  kind: unknown;
  id: unknown;
  center: readonly number[];
  halfExtents: readonly number[];
  rotation?: readonly number[] | undefined;
}): void {
  const kindIndex = BOX_KINDS.indexOf(box.kind as BoxKind);
  if (kindIndex < 0) fail('Unbekannte Art eines Quaders');
  if (typeof box.id !== 'string' || !isPrintableId(box.id)) fail('Ungültige ID eines Quaders');
  if (box.center.length !== 3 || box.halfExtents.length !== 3) fail('Quader braucht drei Achsen');
  for (const value of box.center) {
    if (!Number.isFinite(value) || Math.abs(value) > TILE_MAX_COORD) {
      fail('Mittelpunkt außerhalb der Karte');
    }
  }
  for (const value of box.halfExtents) {
    if (!Number.isFinite(value) || !(value > 0) || value > TILE_MAX_HALF) {
      fail('Ungültige Kantenlänge');
    }
  }
  if (box.rotation !== undefined) {
    if (box.rotation.length !== 4) fail('Drehung braucht vier Werte');
    let lengthSq = 0;
    for (const value of box.rotation) {
      if (!Number.isFinite(value)) fail('Drehung nicht endlich');
      lengthSq += value * value;
    }
    if (!(lengthSq >= QUAT_MIN && lengthSq <= QUAT_MAX)) fail('Drehung ohne Länge 1');
  }
}

/** Kodiert die Quader einer Kachel. Wirft TileFormatError bei Werten, die decodeTile ablehnt. */
export function encodeTile(boxes: readonly BoxDef[]): Uint8Array {
  if (boxes.length > TILE_MAX_BOXES) fail('Zu viele Quader in einer Kachel');
  let size = HEADER_BYTES;
  for (const box of boxes) {
    checkBox(box);
    size += 3 + box.id.length + 24 + (box.rotation ? 16 : 0);
  }
  const bytes = new Uint8Array(size);
  const view = new DataView(bytes.buffer);
  for (let i = 0; i < TILE_MAGIC.length; i++) bytes[i] = TILE_MAGIC.charCodeAt(i);
  view.setUint16(4, boxes.length, true);
  let at = HEADER_BYTES;
  const f32 = (value: number): void => {
    view.setFloat32(at, value, true);
    at += 4;
  };
  for (const box of boxes) {
    bytes[at++] = BOX_KINDS.indexOf(box.kind);
    bytes[at++] = box.rotation ? FLAG_ROTATION : 0;
    bytes[at++] = box.id.length;
    for (let i = 0; i < box.id.length; i++) bytes[at++] = box.id.charCodeAt(i);
    for (const value of box.center) f32(value);
    for (const value of box.halfExtents) f32(value);
    if (box.rotation) for (const value of box.rotation) f32(value);
  }
  // Probe: Das Runden auf float32 kann einen Wert knapp an einer Grenze herausfallen lassen
  // (z. B. eine Drehung). Was der eigene Decoder ablehnt, verlässt den Encoder nicht.
  decodeTile(bytes);
  return bytes;
}

/**
 * Dekodiert eine Kachel. Wirft TileFormatError bei falscher Kennung, abgeschnittenen oder
 * angehängten Bytes, mehr als TILE_MAX_BOXES Quadern, unbekannter Art, unbekannten Flags,
 * ungültiger ID, nicht endlichen Zahlen, Kanten ≤ 0 und schiefen Drehungen.
 */
export function decodeTile(bytes: Uint8Array): BoxDef[] {
  if (bytes.byteLength < HEADER_BYTES) fail('Kachel zu kurz');
  for (let i = 0; i < TILE_MAGIC.length; i++) {
    if (bytes[i] !== TILE_MAGIC.charCodeAt(i)) fail('Keine Kachel (falsche Kennung)');
  }
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const count = view.getUint16(4, true);
  if (count > TILE_MAX_BOXES) fail('Zu viele Quader in einer Kachel');
  let at = HEADER_BYTES;
  const need = (n: number): void => {
    if (at + n > bytes.byteLength) fail('Kachel abgeschnitten');
  };
  const f32 = (): number => {
    const value = view.getFloat32(at, true);
    at += 4;
    return value;
  };
  const boxes: BoxDef[] = [];
  for (let n = 0; n < count; n++) {
    need(3);
    const kind = BOX_KINDS[bytes[at++]!];
    if (kind === undefined) fail('Unbekannte Art eines Quaders');
    const flags = bytes[at++]!;
    if ((flags & ~FLAG_ROTATION) !== 0) fail('Unbekannte Flags eines Quaders');
    const idLength = bytes[at++]!;
    need(idLength + 24 + ((flags & FLAG_ROTATION) !== 0 ? 16 : 0));
    let id = '';
    for (let i = 0; i < idLength; i++) id += String.fromCharCode(bytes[at++]!);
    const center: Vec3 = [f32(), f32(), f32()];
    const halfExtents: Vec3 = [f32(), f32(), f32()];
    const box: BoxDef = { id, kind, center, halfExtents };
    if ((flags & FLAG_ROTATION) !== 0) {
      const rotation: Quat = [f32(), f32(), f32(), f32()];
      box.rotation = rotation;
    }
    checkBox(box);
    boxes.push(box);
  }
  if (at !== bytes.byteLength) fail('Unerwartete Bytes am Ende der Kachel');
  return boxes;
}
