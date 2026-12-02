/**
 * Ablauf eines Bakes (docs/design/M3.md 4.3): Raster und gültige Zellen bestimmen, mit dem
 * Manifest entscheiden, welche Zellen neu gerechnet werden, die Arbeit verteilen, das Ergebnis
 * symmetrisch machen und um einen Ring Nachbarzellen erweitern, Datei und Manifest schreiben.
 */
import { Worker } from 'node:worker_threads';
import type { LevelDef } from '@heatrush/content';
import { CellSampler } from './cells';
import {
  BakeCore,
  DEFAULT_BAKE_PARAMS,
  type BakeContext,
  type BakeParams,
  type CellResult,
  type CoreStats,
} from './core';
import { Geometry } from './geometry';
import {
  changedTiles,
  decodeManifest,
  encodeManifest,
  settingsHash,
  tileCounts,
  tileHashes,
} from './manifest';
import { bakeObjects } from './objects';
import {
  PVS_RADIUS,
  encodePvs,
  pvsCellCount,
  pvsGridFor,
  pvsLevelHash,
  pvsRowBytes,
  pvsWindowBit,
  type PvsGrid,
  type PvsTable,
  type ServerLevelDef,
} from './server';

export interface BakeOptions {
  level: LevelDef;
  content: ServerLevelDef;
  params?: Partial<BakeParams>;
  /** Halbe Breite des Fensters in Zellen. Standard: PVS_RADIUS (16). Kleiner nur in Tests. */
  radius?: number;
  /** Zahl der Worker. 0 (Standard): im aufrufenden Thread rechnen. */
  threads?: number;
  /** Manifest eines früheren Laufs: Dann werden nur betroffene Zellen neu gerechnet. */
  manifest?: Uint8Array | null;
  /** Fortschritt: erledigte und insgesamt zu rechnende Zellen. */
  onProgress?: (done: number, total: number) => void;
}

export interface BakeStats {
  cells: number;
  validCells: number;
  /** In diesem Lauf neu gerechnete gültige Zellen. */
  bakedCells: number;
  /** Aus dem Manifest übernommene gültige Zellen. */
  reusedCells: number;
  tiles: number;
  /** Geänderte Kacheln, oder -1, wenn kein passendes Manifest vorlag. */
  changedTiles: number;
  /** Geprüfte Zellpaare. */
  pairs: number;
  /** Abfragen an die Physik. */
  rays: number;
  /** Strahlen, die ohne Abfrage als blockiert feststanden. */
  shortcuts: number;
  /** Stichproben-Punkte, die die Physik in Geometrie sah (sollte 0 sein). */
  rejectedPoints: number;
  objects: number;
  threads: number;
  durationMs: number;
  fileBytes: number;
}

export interface BakeResult {
  /** Inhalt der PVS-Datei. */
  file: Uint8Array;
  /** Inhalt des Manifests für den nächsten Lauf. */
  manifest: Uint8Array;
  table: PvsTable;
  stats: BakeStats;
}

function resolveParams(overrides: Partial<BakeParams> | undefined): BakeParams {
  // Feste Reihenfolge der Felder: Der Hash der Einstellungen hängt daran.
  const merged = { ...DEFAULT_BAKE_PARAMS, ...overrides };
  const params: BakeParams = {
    seed: merged.seed >>> 0,
    fixedRays: merged.fixedRays,
    randomRays: merged.randomRays,
    nearCells: merged.nearCells,
    nearFactor: merged.nearFactor,
    eyes: merged.eyes,
    targets: merged.targets,
    objectEyes: merged.objectEyes,
  };
  for (const [name, value] of Object.entries(params)) {
    if (!Number.isInteger(value) || value < 0) {
      throw new Error(`Bake-Einstellung ${name} muss eine ganze Zahl ab 0 sein`);
    }
  }
  if (params.eyes < 1 || params.targets < 1) {
    throw new Error('Der Bake braucht mindestens einen Blick- und einen Zielpunkt pro Zelle');
  }
  return params;
}

function sameBytes(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  for (let index = 0; index < a.length; index++) {
    if (a[index] !== b[index]) return false;
  }
  return true;
}

/** Ruft visit für jede Zelle im Fenster von cell auf (alle Lagen, ohne cell selbst). */
function forEachInWindow(grid: PvsGrid, cell: number, visit: (other: number) => void): void {
  const perLayer = grid.columns * grid.rows;
  const rem = cell % perLayer;
  const row = (rem / grid.columns) | 0;
  const column = rem - row * grid.columns;
  for (let layer = 0; layer < grid.layers.length; layer++) {
    for (let dz = -grid.radius; dz <= grid.radius; dz++) {
      const otherRow = row + dz;
      if (otherRow < 0 || otherRow >= grid.rows) continue;
      for (let dx = -grid.radius; dx <= grid.radius; dx++) {
        const otherColumn = column + dx;
        if (otherColumn < 0 || otherColumn >= grid.columns) continue;
        const other = layer * perLayer + otherRow * grid.columns + otherColumn;
        if (other !== cell) visit(other);
      }
    }
  }
}

function writeBit(
  rows: Uint8Array,
  rowBytes: number,
  grid: PvsGrid,
  a: number,
  b: number,
  on: boolean,
): void {
  const bit = pvsWindowBit(grid, a, b);
  if (bit < 0) return;
  const at = a * rowBytes + (bit >> 3);
  if (on) rows[at]! |= 1 << (bit & 7);
  else rows[at]! &= ~(1 << (bit & 7));
}

function readBit(rows: Uint8Array, rowBytes: number, grid: PvsGrid, a: number, b: number): boolean {
  const bit = pvsWindowBit(grid, a, b);
  return bit >= 0 && (rows[a * rowBytes + (bit >> 3)]! & (1 << (bit & 7))) !== 0;
}

/**
 * Macht aus den Rohergebnissen die Tabelle: Jede Zelle sieht zusätzlich, was ihre Nachbarn
 * sehen, und wird von allem gesehen, was ihre Nachbarn sieht. Der Ring von 16 m deckt ab, was
 * die Stichproben nicht abdecken: seitlich verschobene Blickpunkte (Kamera, Vorhalt bis 5,5 m)
 * und die Verbreiterung des Ziels. Nachbarn sind die acht Zellen derselben Höhenlage.
 */
export function assembleTable(
  level: LevelDef,
  content: ServerLevelDef,
  grid: PvsGrid,
  floors: Float32Array,
  ceilings: Float32Array,
  valid: Uint8Array,
  rawRows: Uint8Array,
  rawObjects: readonly (readonly number[])[],
): PvsTable {
  const cellCount = pvsCellCount(grid);
  const rowBytes = pvsRowBytes(grid);
  const perLayer = grid.columns * grid.rows;
  const ring = (cell: number, visit: (neighbour: number) => void): void => {
    const layer = (cell / perLayer) | 0;
    const rem = cell % perLayer;
    const row = (rem / grid.columns) | 0;
    const column = rem - row * grid.columns;
    for (let dz = -1; dz <= 1; dz++) {
      const otherRow = row + dz;
      if (otherRow < 0 || otherRow >= grid.rows) continue;
      for (let dx = -1; dx <= 1; dx++) {
        const otherColumn = column + dx;
        if (otherColumn < 0 || otherColumn >= grid.columns) continue;
        const neighbour = layer * perLayer + otherRow * grid.columns + otherColumn;
        if (valid[neighbour] === 1) visit(neighbour);
      }
    }
  };
  /** Alle Zellen, die laut rows von cell aus sichtbar sind (cell selbst eingeschlossen). */
  const seenFrom = (rows: Uint8Array, cell: number, visit: (other: number) => void): void => {
    visit(cell);
    forEachInWindow(grid, cell, (other) => {
      if (valid[other] === 1 && readBit(rows, rowBytes, grid, cell, other)) visit(other);
    });
  };

  // Schritt 1: Was ein Nachbar sieht, sieht auch die Zelle.
  const widened = new Uint8Array(rawRows.length);
  for (let cell = 0; cell < cellCount; cell++) {
    if (valid[cell] === 0) continue;
    ring(cell, (neighbour) => {
      seenFrom(rawRows, neighbour, (other) => {
        if (other !== cell) writeBit(widened, rowBytes, grid, cell, other, true);
      });
    });
  }
  // Schritt 2: Wer einen Nachbarn des Ziels sieht, sieht auch das Ziel.
  const rows = new Uint8Array(rawRows.length);
  for (let cell = 0; cell < cellCount; cell++) {
    if (valid[cell] === 0) continue;
    seenFrom(widened, cell, (other) => {
      ring(other, (neighbour) => {
        if (neighbour !== cell) writeBit(rows, rowBytes, grid, cell, neighbour, true);
      });
    });
  }
  // Schritt 3: symmetrisch. Am Rand des Fensters können die Schritte davor eine Richtung auslassen.
  for (let cell = 0; cell < cellCount; cell++) {
    if (valid[cell] === 0) continue;
    forEachInWindow(grid, cell, (other) => {
      if (readBit(rows, rowBytes, grid, cell, other)) {
        writeBit(rows, rowBytes, grid, other, cell, true);
      }
    });
  }

  const objects: number[][] = [];
  for (let cell = 0; cell < cellCount; cell++) {
    const ids = new Set<number>();
    if (valid[cell] === 1) {
      ring(cell, (neighbour) => {
        for (const id of rawObjects[neighbour]!) ids.add(id);
      });
    }
    objects.push([...ids].sort((a, b) => a - b));
  }
  return {
    levelId: level.id,
    hash: pvsLevelHash(level, content),
    grid,
    floors,
    ceilings,
    valid,
    rows,
    objects,
  };
}

interface WorkerReply {
  results: CellResult[];
  stats: CoreStats;
}

/** Verteilt die Zellen auf Worker. Jeder holt sich das nächste Päckchen, sobald er fertig ist. */
async function runWorkers(
  context: BakeContext,
  cells: readonly number[],
  threads: number,
  apply: (result: CellResult) => void,
  progress: (done: number) => void,
): Promise<CoreStats> {
  const total: CoreStats = { pairs: 0, rays: 0, shortcuts: 0, rejectedPoints: 0 };
  // Kleine Päckchen: Die Zellen kosten sehr verschieden viel, so bleibt die Last gleichmäßig.
  const chunk = 4;
  let next = 0;
  let done = 0;
  const workers: Worker[] = [];
  try {
    await new Promise<void>((resolve, reject) => {
      let open = 0;
      const lastStats = new Map<Worker, CoreStats>();
      const feed = (worker: Worker): void => {
        if (next >= cells.length) {
          worker.postMessage({ stop: true });
          return;
        }
        worker.postMessage({ cells: cells.slice(next, next + chunk) });
        next += chunk;
      };
      for (let index = 0; index < threads; index++) {
        // Der Einstieg ist JavaScript und meldet den TypeScript-Lader selbst an. execArgv ist
        // leer, damit das in jeder Umgebung gleich abläuft (tsx, vitest).
        const worker = new Worker(new URL('./worker-entry.mjs', import.meta.url), {
          workerData: context,
          execArgv: [],
        });
        workers.push(worker);
        open++;
        worker.on('message', (reply: WorkerReply | { ready: true }) => {
          if ('results' in reply) {
            for (const result of reply.results) apply(result);
            lastStats.set(worker, reply.stats);
            done += reply.results.length;
            progress(done);
          }
          feed(worker);
        });
        worker.on('error', reject);
        worker.on('exit', (code) => {
          if (code !== 0) {
            reject(new Error(`Bake-Worker endete mit Code ${code}`));
            return;
          }
          const stats = lastStats.get(worker);
          if (stats) {
            total.pairs += stats.pairs;
            total.rays += stats.rays;
            total.shortcuts += stats.shortcuts;
            total.rejectedPoints += stats.rejectedPoints;
          }
          if (--open === 0) resolve();
        });
      }
    });
  } finally {
    await Promise.all(workers.map((worker) => worker.terminate()));
  }
  if (done !== cells.length) throw new Error('Der Bake hat nicht alle Zellen gerechnet');
  return total;
}

/** Bäckt die Sichtbarkeits-Tabelle eines Levels. */
export async function bakePvs(options: BakeOptions): Promise<BakeResult> {
  const started = performance.now();
  const { level, content } = options;
  const params = resolveParams(options.params);
  const grid = pvsGridFor(level, content, options.radius ?? PVS_RADIUS);
  const cellCount = pvsCellCount(grid);
  const rowBytes = pvsRowBytes(grid);
  const perLayer = grid.columns * grid.rows;

  const geometry = new Geometry(level);
  const sampler = new CellSampler(geometry, grid);
  const scans = Array.from({ length: perLayer }, (_, column) => sampler.scanColumn(column));
  const { floors, ceilings, voidReach } = sampler.columnLimits(scans);
  const valid = new Uint8Array(cellCount);
  let validCells = 0;
  for (let cell = 0; cell < cellCount; cell++) {
    if (sampler.cellIsValid(cell, floors, ceilings)) {
      valid[cell] = 1;
      validCells++;
    }
  }

  // Was vom letzten Lauf bleibt: Zellen, deren Fenster keine geänderte Kachel berührt.
  const objects = bakeObjects(level, content, grid);
  const settings = settingsHash(level.id, grid, params);
  const tiles = tileHashes(grid, geometry, objects);
  const { tilesX, tilesZ, cellsPerTile } = tileCounts(grid);
  const previous = options.manifest ? decodeManifest(options.manifest) : null;
  const usable =
    previous !== null &&
    sameBytes(previous.settings, settings) &&
    previous.tilesX === tilesX &&
    previous.tilesZ === tilesZ &&
    previous.rows.length === cellCount * rowBytes &&
    previous.objects.length === cellCount;
  const affected = new Uint8Array(cellCount);
  let changed = -1;
  if (previous !== null && usable) {
    const changedList = changedTiles(previous.tiles, tiles);
    changed = changedList.length;
    // Das Fenster, dazu der Nachbar-Ring und der Umkreis, aus dem Boden und Decke stammen.
    const margin = grid.radius + 2 + voidReach;
    for (const tile of changedList) {
      const tileX = tile % tilesX;
      const tileZ = (tile / tilesX) | 0;
      const x0 = Math.max(0, tileX * cellsPerTile - margin);
      const x1 = Math.min(grid.columns - 1, (tileX + 1) * cellsPerTile - 1 + margin);
      const z0 = Math.max(0, tileZ * cellsPerTile - margin);
      const z1 = Math.min(grid.rows - 1, (tileZ + 1) * cellsPerTile - 1 + margin);
      for (let layer = 0; layer < grid.layers.length; layer++) {
        for (let row = z0; row <= z1; row++) {
          for (let column = x0; column <= x1; column++) {
            affected[layer * perLayer + row * grid.columns + column] = 1;
          }
        }
      }
    }
  } else {
    affected.fill(1);
  }

  const rawRows =
    previous !== null && usable ? previous.rows.slice() : new Uint8Array(cellCount * rowBytes);
  const rawObjects: number[][] =
    previous !== null && usable
      ? previous.objects.map((ids) => [...ids])
      : Array.from({ length: cellCount }, () => []);
  const jobs: number[] = [];
  for (let cell = 0; cell < cellCount; cell++) {
    if (affected[cell] === 0) continue;
    if (usable) {
      // Alles, was eine neu gerechnete Zelle betrifft, wird gelöscht und gleich neu eingetragen.
      forEachInWindow(grid, cell, (other) => {
        writeBit(rawRows, rowBytes, grid, cell, other, false);
        writeBit(rawRows, rowBytes, grid, other, cell, false);
      });
      rawObjects[cell] = [];
    }
    if (valid[cell] === 1) jobs.push(cell);
  }

  const apply = (result: CellResult): void => {
    for (const other of result.visible) {
      writeBit(rawRows, rowBytes, grid, result.cell, other, true);
      writeBit(rawRows, rowBytes, grid, other, result.cell, true);
    }
    rawObjects[result.cell] = result.objects;
  };
  const context: BakeContext = { level, content, grid, params, floors, ceilings, valid, affected };
  const threads = Math.max(0, Math.floor(options.threads ?? 0));
  let coreStats: CoreStats;
  if (threads === 0 || jobs.length === 0) {
    const core = await BakeCore.create(context);
    try {
      jobs.forEach((cell, index) => {
        apply(core.bakeCell(cell));
        options.onProgress?.(index + 1, jobs.length);
      });
      coreStats = { ...core.stats };
    } finally {
      core.dispose();
    }
  } else {
    coreStats = await runWorkers(context, jobs, Math.min(threads, jobs.length), apply, (done) =>
      options.onProgress?.(done, jobs.length),
    );
  }

  const table = assembleTable(level, content, grid, floors, ceilings, valid, rawRows, rawObjects);
  const file = encodePvs(table);
  const manifest = encodeManifest({
    settings,
    tilesX,
    tilesZ,
    tiles,
    rows: rawRows,
    objects: rawObjects,
  });
  return {
    file,
    manifest,
    table,
    stats: {
      cells: cellCount,
      validCells,
      bakedCells: jobs.length,
      reusedCells: validCells - jobs.length,
      tiles: tilesX * tilesZ,
      changedTiles: changed,
      pairs: coreStats.pairs,
      rays: coreStats.rays,
      shortcuts: coreStats.shortcuts,
      rejectedPoints: coreStats.rejectedPoints,
      objects: objects.length,
      threads: threads === 0 || jobs.length === 0 ? 0 : Math.min(threads, jobs.length),
      durationMs: performance.now() - started,
      fileBytes: file.length,
    },
  };
}
