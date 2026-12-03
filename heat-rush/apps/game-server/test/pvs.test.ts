import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { CONTAINER_ID_BASE, DOOR_ID_BASE, LOOP_LEVEL, type LevelDef } from '@heatrush/content';
import { afterAll, describe, expect, it } from 'vitest';
import { LOOP_SERVER, type LoopServerLevelDef } from '../src/content/index';
import type { ServerLevelDef } from '../src/content/types';
import { MemoryTelemetry, startGameServer } from '../src/index';
import {
  BakedPvs,
  PVS_RADIUS,
  PvsFormatError,
  decodePvs,
  encodePvs,
  exportPvs,
  importPvs,
  loadPvs,
  pvsCellCount,
  pvsGridFor,
  pvsLevelHash,
  pvsRowBytes,
  pvsWindowBit,
  recordObjectIds,
  type PvsTable,
} from '../src/visibility/pvs';
import { OpenPvs } from '../src/visibility/types';
import { SECRET } from './helpers';

/**
 * Ein kleines Level nur für diese Tests: 64 × 48 m, also 4 × 3 Spalten, mit zwei Höhenlagen.
 * Die Tabelle dazu wird von Hand gefüllt. Den Bake selbst prüft tools/pvs-bake/test.
 */
const LEVEL: LevelDef = {
  id: 7,
  name: 'PVS-Test',
  killY: -10,
  spawns: [
    { position: [-20, 0.05, 0], yaw: 0, side: 'crew' },
    { position: [20, 0.05, 0], yaw: 0, side: 'police' },
  ],
  boxes: [{ id: 'ground', kind: 'ground', center: [0, -0.5, 0], halfExtents: [32, 0.5, 24] }],
  bounds: { center: [0, 5, 0], halfExtents: [32, 15, 24] },
  doors: [{ id: DOOR_ID_BASE, center: [0, 1.1, 0], halfExtents: [0.7, 1.1, 0.1], closed: true }],
};
const CONTENT: ServerLevelDef = {
  levelId: LEVEL.id,
  containers: [{ id: CONTAINER_ID_BASE, kind: 1, position: [10, 1, 10], yaw: 0, table: 1 }],
  pvsLayers: [
    { name: 'ground', yMin: -10 },
    { name: 'upper', yMin: 3.3 },
  ],
};
const COLUMNS = 4;
const ROWS = 3;
const PER_LAYER = COLUMNS * ROWS;

function cellAt(column: number, row: number, layer = 0): number {
  return layer * PER_LAYER + row * COLUMNS + column;
}

/**
 * Tabelle von Hand: Im Erdgeschoss sind alle Zellen gültig außer (3, 2). Oben ist nur (0, 0)
 * gültig. Sicht gibt es zwischen (0, 0) und (1, 0) und zwischen (0, 0) unten und oben.
 */
function handTable(radius = PVS_RADIUS): PvsTable {
  const grid = pvsGridFor(LEVEL, CONTENT, radius);
  const cellCount = pvsCellCount(grid);
  const rowBytes = pvsRowBytes(grid);
  const valid = new Uint8Array(cellCount);
  for (let cell = 0; cell < PER_LAYER; cell++) valid[cell] = 1;
  valid[cellAt(3, 2)] = 0;
  valid[cellAt(0, 0, 1)] = 1;
  const rows = new Uint8Array(cellCount * rowBytes);
  const link = (a: number, b: number): void => {
    for (const [from, to] of [
      [a, b],
      [b, a],
    ] as const) {
      const bit = pvsWindowBit(grid, from, to);
      rows[from * rowBytes + (bit >> 3)]! |= 1 << (bit & 7);
    }
  };
  link(cellAt(0, 0), cellAt(1, 0));
  link(cellAt(0, 0), cellAt(0, 0, 1));
  const objects: number[][] = Array.from({ length: cellCount }, () => []);
  objects[cellAt(0, 0)] = [DOOR_ID_BASE, CONTAINER_ID_BASE];
  objects[cellAt(1, 0)] = [DOOR_ID_BASE];
  return {
    levelId: LEVEL.id,
    hash: pvsLevelHash(LEVEL, CONTENT),
    grid,
    floors: new Float32Array(PER_LAYER).fill(-0.75),
    ceilings: new Float32Array(PER_LAYER).fill(5),
    valid,
    rows,
    objects,
  };
}

const directory = mkdtempSync(join(tmpdir(), 'heatrush-pvs-'));
afterAll(() => rmSync(directory, { recursive: true, force: true }));

function writeTable(name: string, bytes: Uint8Array): string {
  const file = join(directory, name);
  writeFileSync(file, bytes);
  return file;
}

describe('PVS-Raster und Hash', () => {
  it('legt Spalten zu 16 m über die Grenzen des Levels und übernimmt die Höhenlagen', () => {
    const grid = pvsGridFor(LEVEL, CONTENT);
    expect(grid).toMatchObject({
      originX: -32,
      originZ: -24,
      cellSize: 16,
      columns: COLUMNS,
      rows: ROWS,
      top: 20,
      radius: 16,
    });
    expect(grid.layers).toEqual([-10, 3.3]);
    expect(pvsCellCount(grid)).toBe(24);
    // 33 × 33 Spalten mal zwei Lagen, ein Bit pro Zelle.
    expect(pvsRowBytes(grid)).toBe(Math.ceil((33 * 33 * 2) / 8));
  });

  it('lehnt Höhenlagen ab, die nicht ansteigen oder über der Karte beginnen', () => {
    const broken = (yMins: number[]): ServerLevelDef => ({
      ...CONTENT,
      pvsLayers: yMins.map((yMin, index) => ({ name: `l${index}`, yMin })),
    });
    expect(() => pvsGridFor(LEVEL, broken([]))).toThrow(/Höhenlagen/);
    expect(() => pvsGridFor(LEVEL, broken([3, 3]))).toThrow(/steigen nicht an/);
    expect(() => pvsGridFor(LEVEL, broken([-10, 25]))).toThrow(/steigen nicht an/);
    expect(() => pvsGridFor(LEVEL, CONTENT, 0)).toThrow(/Radius/);
  });

  it('der Hash ändert sich mit Quadern, Türen, Containern, Höhenlagen und Grenzen', () => {
    const base = Buffer.from(pvsLevelHash(LEVEL, CONTENT)).toString('hex');
    const hashOf = (level: LevelDef, content: ServerLevelDef): string =>
      Buffer.from(pvsLevelHash(level, content)).toString('hex');
    expect(base).toHaveLength(64);
    expect(hashOf(LEVEL, CONTENT)).toBe(base);
    const moved: LevelDef = {
      ...LEVEL,
      boxes: [{ ...LEVEL.boxes[0]!, halfExtents: [32, 0.5, 23.9] }],
    };
    expect(hashOf(moved, CONTENT)).not.toBe(base);
    const added: LevelDef = {
      ...LEVEL,
      boxes: [
        ...LEVEL.boxes,
        { id: 'wall', kind: 'wall', center: [0, 2, 5], halfExtents: [4, 2, 0.2] },
      ],
    };
    expect(hashOf(added, CONTENT)).not.toBe(base);
    const otherDoor: LevelDef = {
      ...LEVEL,
      doors: [{ ...LEVEL.doors![0]!, center: [1, 1.1, 0] }],
    };
    expect(hashOf(otherDoor, CONTENT)).not.toBe(base);
    expect(
      hashOf(LEVEL, {
        ...CONTENT,
        containers: [{ ...CONTENT.containers[0]!, position: [9, 1, 9] }],
      }),
    ).not.toBe(base);
    expect(
      hashOf(LEVEL, {
        ...CONTENT,
        pvsLayers: [CONTENT.pvsLayers[0]!, { name: 'upper', yMin: 3.4 }],
      }),
    ).not.toBe(base);
    expect(
      hashOf({ ...LEVEL, bounds: { center: [0, 5, 0], halfExtents: [32, 15, 32] } }, CONTENT),
    ).not.toBe(base);
  });

  it('der Hash hängt nicht am Startzustand der Türen und nicht an Namen', () => {
    const base = Buffer.from(pvsLevelHash(LEVEL, CONTENT)).toString('hex');
    const open: LevelDef = {
      ...LEVEL,
      name: 'anders',
      doors: [{ ...LEVEL.doors![0]!, closed: false }],
      boxes: [{ ...LEVEL.boxes[0]!, id: 'boden' }],
    };
    // Gebacken wird mit offenen Türen: Derselbe Bake gilt für jeden Zustand.
    expect(Buffer.from(pvsLevelHash(open, CONTENT)).toString('hex')).toBe(base);
  });

  it('der Hash des Kioskviertels hängt an den Delikt-Zielen', () => {
    // Eine Tabelle, die ohne Delikt-Ziele gebacken wurde, muss der Server ablehnen: Mit ihr lösten
    // Aufbrechen und Take an Kasse und Geldautomat nie auf.
    const hashOf = (content: LoopServerLevelDef): string =>
      Buffer.from(pvsLevelHash(LOOP_LEVEL, content)).toString('hex');
    const base = hashOf(LOOP_SERVER);
    const [first, ...rest] = LOOP_SERVER.crimeTargets;
    expect(first).toBeDefined();
    expect(hashOf({ ...LOOP_SERVER, crimeTargets: rest })).not.toBe(base);
    const [x, y, z] = first!.position;
    const moved = { ...first!, position: [x + 1, y, z] as const };
    expect(hashOf({ ...LOOP_SERVER, crimeTargets: [moved, ...rest] })).not.toBe(base);
  });
});

describe('gebackene Tabelle lesen', () => {
  const table = handTable();
  const bytes = encodePvs(table);
  const pvs = decodePvs(bytes, LEVEL, CONTENT);

  it('trägt Kennung, Level und Hash im Kopf und gibt sie wieder her', () => {
    expect(Buffer.from(bytes.subarray(0, 4)).toString('latin1')).toBe('HRPV');
    expect(pvs.levelId).toBe(LEVEL.id);
    expect(pvs.hash).toEqual(pvsLevelHash(LEVEL, CONTENT));
    expect(pvs.grid).toEqual(table.grid);
    expect(pvs.cellCount).toBe(24);
    expect(pvs.validCells).toBe(12);
  });

  it('ordnet Punkte ihrer Zelle zu: Spalte, Reihe und Höhenlage', () => {
    expect(pvs.cellOf(-31, 0.05, -23)).toBe(cellAt(0, 0));
    expect(pvs.cellOf(-10, 0.05, -23)).toBe(cellAt(1, 0));
    expect(pvs.cellOf(31, 0.05, 0)).toBe(cellAt(3, 1));
    expect(pvs.cellOf(-31, 3.29, -23)).toBe(cellAt(0, 0));
    expect(pvs.cellOf(-31, 3.3, -23)).toBe(cellAt(0, 0, 1));
    // Der äußere Rand der Karte gehört noch zur letzten Spalte, wie bei "alles möglich".
    expect(pvs.cellOf(32, 0.05, 0)).toBe(cellAt(3, 1));
    expect(pvs.cellOf(-32, 0.05, -24)).toBe(cellAt(0, 0));
  });

  it('kennt keine Zelle außerhalb der Karte und für unbrauchbare Zahlen', () => {
    expect(pvs.cellOf(-32.01, 0.05, 0)).toBe(-1);
    expect(pvs.cellOf(32.01, 0.05, 0)).toBe(-1);
    expect(pvs.cellOf(0, 0.05, 24.01)).toBe(-1);
    expect(pvs.cellOf(0, 0.05, -1000)).toBe(-1);
    expect(pvs.cellOf(Number.NaN, 0.05, 0)).toBe(-1);
    expect(pvs.cellOf(0, Number.NaN, 0)).toBe(-1);
    expect(pvs.cellOf(0, 0.05, Number.POSITIVE_INFINITY)).toBe(-1);
    expect(pvs.cellOf(Number.NEGATIVE_INFINITY, 0.05, 0)).toBe(-1);
  });

  it('kennt keine Zelle unter dem Boden, über der Decke und in ungültigen Zellen', () => {
    // Unter der Karte: Der Boden der Spalte liegt bei -0,75 m.
    expect(pvs.cellOf(0, -0.8, 0)).toBe(-1);
    expect(pvs.cellOf(0, -9, 0)).toBe(-1);
    expect(pvs.cellOf(0, -0.7, 0)).toBe(cellAt(2, 1));
    // Über allem, was eine Figur dort erreichen kann (Decke 5 m).
    expect(pvs.cellOf(-31, 5.01, -23)).toBe(-1);
    expect(pvs.cellOf(-31, 4.99, -23)).toBe(cellAt(0, 0, 1));
    // Massive Zelle unten, und oben überall außer in Spalte (0, 0).
    expect(pvs.cellOf(30, 0.05, 20)).toBe(-1);
    expect(pvs.cellOf(0, 4, 0)).toBe(-1);
  });

  it('erlaubt Sicht nur, wo die Tabelle sie nennt, und in beide Richtungen', () => {
    expect(pvs.canSee(cellAt(0, 0), cellAt(1, 0))).toBe(true);
    expect(pvs.canSee(cellAt(1, 0), cellAt(0, 0))).toBe(true);
    expect(pvs.canSee(cellAt(0, 0), cellAt(0, 0, 1))).toBe(true);
    expect(pvs.canSee(cellAt(0, 0, 1), cellAt(0, 0))).toBe(true);
    expect(pvs.canSee(cellAt(0, 0), cellAt(2, 0))).toBe(false);
    expect(pvs.canSee(cellAt(1, 0), cellAt(0, 0, 1))).toBe(false);
    // Jede gültige Zelle sieht sich selbst.
    expect(pvs.canSee(cellAt(2, 2), cellAt(2, 2))).toBe(true);
  });

  it('schließt ungültige Zellen und Nummern außerhalb des Rasters immer aus', () => {
    expect(pvs.canSee(-1, cellAt(0, 0))).toBe(false);
    expect(pvs.canSee(cellAt(0, 0), -1)).toBe(false);
    expect(pvs.canSee(-1, -1)).toBe(false);
    expect(pvs.canSee(cellAt(3, 2), cellAt(3, 2))).toBe(false);
    expect(pvs.canSee(cellAt(0, 0), 24)).toBe(false);
    expect(pvs.canSee(9999, cellAt(0, 0))).toBe(false);
    expect(pvs.canSee(Number.NaN, 0)).toBe(false);
    expect(pvs.objectsFrom(-1)).toEqual([]);
    expect(pvs.objectsFrom(24)).toEqual([]);
    expect(pvs.objectsFrom(cellAt(3, 2))).toEqual([]);
  });

  it('nennt pro Zelle die Objekte, die von dort sichtbar sein können', () => {
    expect(pvs.objectsFrom(cellAt(0, 0))).toEqual([DOOR_ID_BASE, CONTAINER_ID_BASE]);
    expect(pvs.objectsFrom(cellAt(1, 0))).toEqual([DOOR_ID_BASE]);
    expect(pvs.objectsFrom(cellAt(2, 0))).toEqual([]);
    // Dieselbe Liste bei jedem Aufruf: Der heiße Pfad legt nichts an.
    expect(pvs.objectsFrom(cellAt(0, 0))).toBe(pvs.objectsFrom(cellAt(0, 0)));
  });

  it('schließt alles außerhalb des Fensters aus, auch wenn es innerhalb sichtbar wäre', () => {
    // Fenster von einer Zelle: (0, 0) kennt (2, 0) gar nicht.
    const narrow = handTable(1);
    const far = pvsWindowBit(narrow.grid, cellAt(0, 0), cellAt(2, 0));
    expect(far).toBe(-1);
    const near = decodePvs(encodePvs(narrow), LEVEL, CONTENT);
    expect(near.grid.radius).toBe(1);
    expect(near.canSee(cellAt(0, 0), cellAt(1, 0))).toBe(true);
    expect(near.canSee(cellAt(0, 0), cellAt(2, 0))).toBe(false);
    expect(near.canSee(cellAt(0, 0), cellAt(0, 2))).toBe(false);
  });

  it('teilt die Tabelle ohne Kopie mit einem Worker', () => {
    const transfer = exportPvs(pvs);
    expect(transfer.kind).toBe('baked');
    if (transfer.kind !== 'baked') return;
    expect(transfer.buffer).toBeInstanceOf(SharedArrayBuffer);
    const attached = importPvs(structuredClone(transfer), LEVEL);
    expect(attached).toBeInstanceOf(BakedPvs);
    // Derselbe Speicher, nicht nur derselbe Inhalt: Ein Byte, das auf der einen Seite geändert
    // wird, ändert sich auf der anderen mit.
    const mine = pvs.bytes;
    const theirs = (attached as BakedPvs).bytes;
    const last = mine.length - 1;
    const before = mine[last]!;
    mine[last] = before ^ 0xff;
    expect(theirs[last]).toBe(before ^ 0xff);
    mine[last] = before;
    for (let a = 0; a < 24; a++) {
      expect(attached.objectsFrom(a)).toEqual(pvs.objectsFrom(a));
      for (let b = 0; b < 24; b++) expect(attached.canSee(a, b)).toBe(pvs.canSee(a, b));
    }
    expect(attached.cellOf(-31, 3.3, -23)).toBe(cellAt(0, 0, 1));
    expect(() => importPvs(transfer, { ...LEVEL, id: 8 })).toThrow(PvsFormatError);
  });

  it('übergibt auch die Tabelle "alles möglich" an einen Worker', () => {
    const open = new OpenPvs(LEVEL, recordObjectIds(LEVEL, CONTENT));
    const transfer = exportPvs(open);
    expect(transfer).toEqual({ kind: 'open', objectIds: [DOOR_ID_BASE, CONTAINER_ID_BASE] });
    const attached = importPvs(structuredClone(transfer), LEVEL);
    const cell = attached.cellOf(0, 0.05, 0);
    expect(cell).toBe(open.cellOf(0, 0.05, 0));
    expect(attached.objectsFrom(cell)).toEqual([DOOR_ID_BASE, CONTAINER_ID_BASE]);
    expect(() =>
      exportPvs({ levelId: 1, cellOf: () => 0, canSee: () => true, objectsFrom: () => [] }),
    ).toThrow(/Worker/);
  });
});

describe('PVS-Datei laden', () => {
  const good = encodePvs(handTable());

  it('ohne Datei gilt "alles möglich" (nur Entwicklung und Tests)', () => {
    const pvs = loadPvs({ level: LEVEL, content: CONTENT, file: null });
    expect(pvs).toBeInstanceOf(OpenPvs);
    expect(pvs.canSee(pvs.cellOf(-31, 0.05, -23), pvs.cellOf(31, 0.05, 23))).toBe(true);
  });

  it('lädt eine passende Datei', () => {
    const pvs = loadPvs({ level: LEVEL, content: CONTENT, file: writeTable('good.pvs', good) });
    expect(pvs).toBeInstanceOf(BakedPvs);
    expect(pvs.levelId).toBe(LEVEL.id);
    expect(pvs.canSee(cellAt(0, 0), cellAt(1, 0))).toBe(true);
    expect(pvs.canSee(cellAt(0, 0), cellAt(2, 0))).toBe(false);
    expect(pvs.objectsFrom(cellAt(1, 0))).toEqual([DOOR_ID_BASE]);
  });

  it('wirft, wenn die Datei fehlt, und nennt den Befehl zum Backen', () => {
    expect(() =>
      loadPvs({ level: LEVEL, content: CONTENT, file: join(directory, 'fehlt.pvs') }),
    ).toThrow(/pnpm pvs:bake/);
  });

  it('wirft bei falschem Hash: Die Geometrie des Levels hat sich seit dem Bake geändert', () => {
    const file = writeTable('stale.pvs', good);
    const changed: LevelDef = {
      ...LEVEL,
      boxes: [
        ...LEVEL.boxes,
        { id: 'neu', kind: 'wall', center: [0, 2, 5], halfExtents: [4, 2, 0.2] },
      ],
    };
    expect(() => loadPvs({ level: changed, content: CONTENT, file })).toThrow(PvsFormatError);
    expect(() => loadPvs({ level: changed, content: CONTENT, file })).toThrow(
      /passt nicht zur Geometrie/,
    );
    // Auch ein verschobener Container oder eine andere Höhenlage macht die Datei ungültig.
    const otherContent: ServerLevelDef = {
      ...CONTENT,
      containers: [{ ...CONTENT.containers[0]!, position: [11, 1, 10] }],
    };
    expect(() => loadPvs({ level: LEVEL, content: otherContent, file })).toThrow(PvsFormatError);
  });

  it('wirft, wenn die Datei zu einem anderen Level gehört', () => {
    const file = writeTable('other.pvs', good);
    expect(() => loadPvs({ level: { ...LEVEL, id: 8 }, content: CONTENT, file })).toThrow(
      /gehört zu Level 7/,
    );
  });

  it('wirft bei einem Hash, der passt, aber einem Raster, das nicht passt', () => {
    // Fälschung: Tabelle eines anderen Rasters mit dem Hash dieses Levels.
    const wide: LevelDef = { ...LEVEL, bounds: { center: [0, 5, 0], halfExtents: [48, 15, 24] } };
    const grid = pvsGridFor(wide, CONTENT);
    const cellCount = pvsCellCount(grid);
    const forged = encodePvs({
      levelId: LEVEL.id,
      hash: pvsLevelHash(LEVEL, CONTENT),
      grid,
      floors: new Float32Array(grid.columns * grid.rows),
      ceilings: new Float32Array(grid.columns * grid.rows).fill(5),
      valid: new Uint8Array(cellCount).fill(1),
      rows: new Uint8Array(cellCount * pvsRowBytes(grid)),
      objects: Array.from({ length: cellCount }, () => []),
    });
    expect(() => decodePvs(forged, LEVEL, CONTENT)).toThrow(/anderes Raster/);
  });

  it('wirft bei falscher Kennung, falscher Version und zu kurzer Datei', () => {
    const magic = good.slice();
    magic[0] = 0x58;
    expect(() => decodePvs(magic, LEVEL, CONTENT)).toThrow(/Kennung HRPV/);
    const version = good.slice();
    version[4] = 99;
    expect(() => decodePvs(version, LEVEL, CONTENT)).toThrow(/Version 99/);
    expect(() => decodePvs(good.subarray(0, 40), LEVEL, CONTENT)).toThrow(/zu kurz/);
    expect(() => decodePvs(new Uint8Array(0), LEVEL, CONTENT)).toThrow(PvsFormatError);
  });

  it('wirft bei jeder abgeschnittenen oder verlängerten Datei', () => {
    for (const length of [88, 120, good.length - 1, good.length - 2, good.length - 500]) {
      expect(() => decodePvs(good.subarray(0, length), LEVEL, CONTENT)).toThrow(PvsFormatError);
    }
    const longer = new Uint8Array(good.length + 1);
    longer.set(good);
    expect(() => decodePvs(longer, LEVEL, CONTENT)).toThrow(PvsFormatError);
  });

  it('erkennt ein einzelnes gekipptes Bit an jeder Stelle hinter dem Kopf', () => {
    // Ohne Prüfsumme blendete ein gekipptes Bit im Bitset unbemerkt eine Zelle aus.
    for (let offset = 88; offset < good.length; offset += 97) {
      const flipped = good.slice();
      flipped[offset]! ^= 0x10;
      expect(() => decodePvs(flipped, LEVEL, CONTENT)).toThrow(PvsFormatError);
    }
  });

  it('wirft bei unsinnigen Größen im Kopf, statt weit außerhalb der Datei zu lesen', () => {
    const view = (bytes: Uint8Array): DataView => new DataView(bytes.buffer, bytes.byteOffset);
    const tooManyValid = good.slice();
    view(tooManyValid).setUint32(72, 0xffffffff, true);
    expect(() => new BakedPvs(tooManyValid)).toThrow(PvsFormatError);
    const hugeObjects = good.slice();
    view(hugeObjects).setUint32(80, 0xfffffff0, true);
    expect(() => new BakedPvs(hugeObjects)).toThrow(PvsFormatError);
    const hugeGrid = good.slice();
    view(hugeGrid).setUint16(66, 65535, true);
    view(hugeGrid).setUint16(68, 65535, true);
    expect(() => new BakedPvs(hugeGrid)).toThrow(PvsFormatError);
    const noLayers = good.slice();
    noLayers[70] = 0;
    expect(() => new BakedPvs(noLayers)).toThrow(PvsFormatError);
    const rowBytes = good.slice();
    view(rowBytes).setUint32(76, 1, true);
    expect(() => new BakedPvs(rowBytes)).toThrow(PvsFormatError);
  });

  it('übersteht zufällig veränderte Dateien: Fehler oder gültige Tabelle, nie ein Absturz', () => {
    let state = 0x1234abcd;
    const next = (): number => {
      state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
      return state;
    };
    for (let round = 0; round < 300; round++) {
      const bytes = good.slice();
      const flips = 1 + (next() % 4);
      for (let flip = 0; flip < flips; flip++) {
        // Die Hälfte der Änderungen trifft den Kopf: Dort stehen alle Größen.
        const at = next() % 2 === 0 ? next() % 88 : next() % bytes.length;
        bytes[at] = next() & 0xff;
      }
      try {
        const pvs = new BakedPvs(bytes);
        // Wer das Lesen übersteht, antwortet auf jede Frage ohne Ausnahme.
        for (let a = -1; a < pvs.cellCount; a += 5) {
          pvs.objectsFrom(a);
          for (let b = -1; b < pvs.cellCount; b += 7) pvs.canSee(a, b);
        }
        pvs.cellOf(0, 0, 0);
      } catch (error) {
        expect(error).toBeInstanceOf(PvsFormatError);
      }
    }
  });

  it('der Server startet nicht mit einer Tabelle, die nicht zum Level passt', async () => {
    // Tabelle eines anderen Levels unter dem Namen, den der Server lädt.
    const file = writeTable('wrong-level.pvs', good);
    const options = {
      host: '127.0.0.1',
      port: 0,
      path: '/ws',
      sessionSecret: SECRET,
      maxPlayers: 4,
      levelId: 1,
      allowedOrigins: null,
      requireDiscordTickets: false,
      telemetry: new MemoryTelemetry(),
    };
    await expect(startGameServer({ ...options, pvsFile: file })).rejects.toThrow(PvsFormatError);
    await expect(
      startGameServer({ ...options, pvsFile: join(directory, 'gibt-es-nicht.pvs') }),
    ).rejects.toThrow(/lässt sich nicht lesen/);
  });
});
