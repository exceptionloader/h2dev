import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import {
  BOX_KINDS,
  TILE_MAX_BOXES,
  TileFormatError,
  decodeTile,
  encodeTile,
  type BoxDef,
} from '../src/index';
import {
  RenderChunkFormatError,
  TILE_MAX_OVERHANG,
  TILE_ORIGIN,
  TILE_SIZE,
  TILES_PER_SIDE,
  buildPortSolano,
  collisionBox,
  collisionTiles,
  decodeRenderChunk,
  encodeRenderChunk,
  tileIndexOf,
  tileOverhang,
  tileSource,
} from '../src/portsolano/index';

/*
 * Kachel-Regeln aus docs/design/M5.md 3.2 und die strengen Decoder. Die Kacheln kommen beim
 * Client aus dem Netz (Cache, Proxy, ein Angreifer im Weg): Ein Decoder, der halbe Werte annimmt,
 * baut eine andere Welt als die des Servers.
 */

const sha256 = (bytes: Uint8Array): string => createHash('sha256').update(bytes).digest('hex');
const source = buildPortSolano(true);
const tiles = collisionTiles(source.boxes);

function box(id: string, x: number, z: number, extra: Partial<BoxDef> = {}): BoxDef {
  return { id, kind: 'block', center: [x, 1, z], halfExtents: [1, 1, 1], ...extra };
}

describe('Kollisions-Kachel: Format', () => {
  it('gibt jede Kachel von Port Solano Bit für Bit zurück (alle Zahlen schon float32)', () => {
    for (const list of tiles) {
      const decoded = decodeTile(encodeTile(list));
      expect(decoded).toEqual(list);
    }
  });

  it('ergibt aus derselben Quelle dieselben Bytes (zwei Läufe)', () => {
    const again = collisionTiles(buildPortSolano(true).boxes);
    for (let index = 0; index < tiles.length; index++) {
      expect(sha256(encodeTile(again[index]!))).toBe(sha256(encodeTile(tiles[index]!)));
    }
  });

  it('lehnt falsche Kennung, abgeschnittene und angehängte Bytes ab', () => {
    const bytes = encodeTile([box('a', 0, 0), box('b', 4, 4)]);
    const wrongMagic = bytes.slice();
    wrongMagic[3] = 0x32;
    expect(() => decodeTile(wrongMagic)).toThrow(TileFormatError);
    for (let cut = 0; cut < bytes.length; cut += 7) {
      expect(() => decodeTile(bytes.slice(0, cut))).toThrow(TileFormatError);
    }
    const longer = new Uint8Array(bytes.length + 1);
    longer.set(bytes);
    expect(() => decodeTile(longer)).toThrow(TileFormatError);
  });

  it('lehnt eine Anzahl über 4.096, unbekannte Arten und Flags ab', () => {
    const bytes = encodeTile([box('a', 0, 0)]);
    const tooMany = bytes.slice();
    new DataView(tooMany.buffer).setUint16(4, TILE_MAX_BOXES + 1, true);
    expect(() => decodeTile(tooMany)).toThrow(TileFormatError);
    const kind = bytes.slice();
    kind[6] = BOX_KINDS.length;
    expect(() => decodeTile(kind)).toThrow(TileFormatError);
    const flags = bytes.slice();
    flags[7] = 2;
    expect(() => decodeTile(flags)).toThrow(TileFormatError);
    expect(() =>
      encodeTile(Array.from({ length: TILE_MAX_BOXES + 1 }, (_, n) => box(`b${n}`, 0, 0))),
    ).toThrow(TileFormatError);
  });

  it('lehnt NaN, Unendlich, Kanten ≤ 0 und schiefe Drehungen ab', () => {
    const bytes = encodeTile([box('a', 0, 0)]);
    // Erste Zahl (Mitte x) liegt hinter Art, Flags, Länge und einer ID von 1 Zeichen.
    const offset = 6 + 3 + 1;
    for (const value of [Number.NaN, Number.POSITIVE_INFINITY]) {
      const broken = bytes.slice();
      new DataView(broken.buffer).setFloat32(offset, value, true);
      expect(() => decodeTile(broken)).toThrow(TileFormatError);
    }
    const flat = bytes.slice();
    new DataView(flat.buffer).setFloat32(offset + 12, 0, true);
    expect(() => decodeTile(flat)).toThrow(TileFormatError);
    expect(() => encodeTile([box('r', 0, 0, { rotation: [0, 0.5, 0, 0.5] })])).toThrow(
      TileFormatError,
    );
  });
});

describe('Kollisions-Kachel: Regeln der Karte', () => {
  it('hat 16 × 16 Kacheln, keine leer, jede unter der Obergrenze', () => {
    expect(tiles).toHaveLength(TILES_PER_SIDE * TILES_PER_SIDE);
    for (const list of tiles) {
      expect(list.length).toBeGreaterThan(0);
      expect(list.length).toBeLessThanOrEqual(TILE_MAX_BOXES);
    }
  });

  it('legt jeden Quader in genau die Kachel seiner Mitte, ohne Darstellungs-Quader', () => {
    const seen = new Set<string>();
    tiles.forEach((list, index) => {
      for (const b of list) {
        expect(b.kind).not.toBe('deco');
        const { tx, tz } = tileIndexOf(b.center[0], b.center[2]);
        expect(tz * TILES_PER_SIDE + tx).toBe(index);
        expect(seen.has(b.id), b.id).toBe(false);
        seen.add(b.id);
      }
    });
    const solid = source.boxes.filter((b) => b.kind !== 'deco');
    expect(seen.size).toBe(solid.length);
  });

  it('lässt keinen Quader mehr als 64 m über seine Kachel ragen', () => {
    for (const list of tiles) {
      for (const b of list) expect(tileOverhang(b), b.id).toBeLessThanOrEqual(TILE_MAX_OVERHANG);
    }
  });

  it('lehnt einen Quader ab, der zu weit über seine Kachel ragt', () => {
    const long = {
      ...source.boxes[0]!,
      id: 'zu-lang',
      kind: 'wall' as const,
      center: [0, 1, 0] as [number, number, number],
      halfExtents: [100, 1, 0.2] as [number, number, number],
    };
    expect(() => collisionTiles([long])).toThrow(/ragt/);
  });

  it('lässt an jeder Kachelgrenze nur Böden gleicher Höhe aneinanderstoßen', () => {
    // Böden, die eine Grenze berühren: Ihre Oberseiten müssen in derselben Höhe liegen wie die
    // des Nachbarn auf der anderen Seite, sonst entsteht an der Naht eine Stufe.
    const floors = source.boxes.filter(
      (b) =>
        !b.rotation &&
        (b.kind === 'ground' ||
          b.kind === 'road' ||
          b.kind === 'sidewalk' ||
          b.kind === 'soft' ||
          b.kind === 'water'),
    );
    let seams = 0;
    for (let k = 1; k < TILES_PER_SIDE; k++) {
      const border = TILE_ORIGIN + k * TILE_SIZE;
      for (const axis of [0, 2] as const) {
        const other = axis === 0 ? 2 : 0;
        const left = floors.filter(
          (b) => Math.abs(b.center[axis] + b.halfExtents[axis] - border) < 1e-3,
        );
        const right = floors.filter(
          (b) => Math.abs(b.center[axis] - b.halfExtents[axis] - border) < 1e-3,
        );
        for (const a of left) {
          for (const b of right) {
            const overlap =
              Math.min(
                a.center[other] + a.halfExtents[other],
                b.center[other] + b.halfExtents[other],
              ) -
              Math.max(
                a.center[other] - a.halfExtents[other],
                b.center[other] - b.halfExtents[other],
              );
            if (overlap <= 1e-3) continue;
            const topA = a.center[1] + a.halfExtents[1];
            const topB = b.center[1] + b.halfExtents[1];
            const bottomA = a.center[1] - a.halfExtents[1];
            const bottomB = b.center[1] - b.halfExtents[1];
            // Nur Flächen, die sich an der Naht wirklich berühren (überlappen in der Höhe).
            if (Math.min(topA, topB) <= Math.max(bottomA, bottomB)) continue;
            seams++;
            expect(Math.fround(topA), `${a.id} / ${b.id} bei ${border}`).toBe(Math.fround(topB));
          }
        }
      }
    }
    expect(seams).toBeGreaterThan(500);
  });

  it('ergibt ein Manifest mit 256 Kacheln, deren Namen den Hash ihres Inhalts tragen', () => {
    const out = tileSource(source.boxes, sha256);
    expect(out.tiles).toHaveLength(256);
    for (const { ref, bytes } of out.tiles) {
      expect(ref.file).toBe(`${ref.tx}_${ref.tz}.${sha256(bytes).slice(0, 8)}.bin`);
      expect(ref.bytes).toBe(bytes.length);
    }
    expect(out.manifestHash).toBe(sha256(out.manifest));
  });
});

describe('Darstellungs-Kachel', () => {
  const out = tileSource(source.boxes, sha256);

  it('gibt Material, Lage und Drehung jedes Quaders zurück, nach Material gruppiert', () => {
    for (const { ref, bytes } of out.chunks) {
      const chunk = decodeRenderChunk(bytes);
      expect(chunk.lod).toBe(ref.lod);
      expect(chunk.district).toBe(ref.district);
      const keys = chunk.groups.map((g) => g.material * 2 + (g.rotated ? 1 : 0));
      expect([...keys].sort((a, b) => a - b)).toEqual(keys);
      expect(new Set(keys).size).toBe(keys.length);
    }
  });

  it('enthält in jeder höheren Stufe nur noch einen Teil der Quader', () => {
    for (let district = 1; district <= 7; district++) {
      const counts = [0, 1, 2].map((lod) => {
        const chunk = out.chunks.find((c) => c.ref.district === district && c.ref.lod === lod)!;
        return decodeRenderChunk(chunk.bytes).groups.reduce(
          (sum, g) => sum + g.data.length / (g.rotated ? 10 : 6),
          0,
        );
      });
      expect(counts[0]!).toBeGreaterThan(counts[1]!);
      expect(counts[1]!).toBeGreaterThanOrEqual(counts[2]!);
      expect(counts[2]!).toBeGreaterThan(0);
    }
  });

  it('lehnt fremde Kennung, falsche Stufe, unbekanntes Material und angehängte Bytes ab', () => {
    const bytes = encodeRenderChunk(0, 3, [
      { center: [0, 1, 0], halfExtents: [1, 1, 1], mat: 2 },
      {
        center: [5, 1, 0],
        halfExtents: [1, 1, 1],
        mat: 2,
        rotation: [0, 0.38268343, 0, 0.9238795],
      },
    ]);
    expect(decodeRenderChunk(bytes).groups).toHaveLength(2);
    const magic = bytes.slice();
    magic[0] = 0x58;
    expect(() => decodeRenderChunk(magic)).toThrow(RenderChunkFormatError);
    const lod = bytes.slice();
    lod[4] = 3;
    expect(() => decodeRenderChunk(lod)).toThrow(RenderChunkFormatError);
    const district = bytes.slice();
    district[5] = 8;
    expect(() => decodeRenderChunk(district)).toThrow(RenderChunkFormatError);
    const material = bytes.slice();
    material[8] = 250;
    expect(() => decodeRenderChunk(material)).toThrow(RenderChunkFormatError);
    const longer = new Uint8Array(bytes.length + 4);
    longer.set(bytes);
    expect(() => decodeRenderChunk(longer)).toThrow(RenderChunkFormatError);
    for (let cut = 0; cut < bytes.length; cut += 5) {
      expect(() => decodeRenderChunk(bytes.slice(0, cut))).toThrow(RenderChunkFormatError);
    }
  });

  it('lehnt NaN, Kanten ≤ 0, schiefe Drehungen und doppelte Gruppen ab', () => {
    const bytes = encodeRenderChunk(1, 1, [{ center: [0, 1, 0], halfExtents: [1, 1, 1], mat: 0 }]);
    const nan = bytes.slice();
    new DataView(nan.buffer).setFloat32(12, Number.NaN, true);
    expect(() => decodeRenderChunk(nan)).toThrow(RenderChunkFormatError);
    const flat = bytes.slice();
    new DataView(flat.buffer).setFloat32(24, -1, true);
    expect(() => decodeRenderChunk(flat)).toThrow(RenderChunkFormatError);
    expect(() =>
      encodeRenderChunk(0, 1, [
        { center: [0, 0, 0], halfExtents: [1, 1, 1], mat: 0, rotation: [0, 0.2, 0, 0.2] },
      ]),
    ).toThrow(RenderChunkFormatError);
    // Zwei Gruppen mit demselben Material: Der Encoder schreibt das nie, ein Angreifer schon.
    const twice = new Uint8Array(8 + 2 * (4 + 24));
    twice.set(bytes.subarray(0, 8));
    new DataView(twice.buffer).setUint16(6, 2, true);
    twice.set(bytes.subarray(8), 8);
    twice.set(bytes.subarray(8), 8 + 28);
    expect(() => decodeRenderChunk(twice)).toThrow(RenderChunkFormatError);
  });

  it('übernimmt nur Felder der Kollision in die Kollisions-Kachel', () => {
    const first = source.boxes.find((b) => b.kind !== 'deco')!;
    expect(Object.keys(collisionBox(first)).sort()).toEqual([
      'center',
      'halfExtents',
      'id',
      'kind',
    ]);
  });
});
