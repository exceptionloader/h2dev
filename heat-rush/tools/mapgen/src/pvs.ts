/**
 * pvs:bake für Port Solano (Level 4): bäckt die Sichtbarkeits-Tabelle nach
 * apps/game-server/data/4.pvs (mit Manifest für Teil-Bakes).
 *
 *   pnpm --filter @heatrush/mapgen pvs:bake            backen, wenn sich Karte oder Server-Daten
 *                                                       geändert haben
 *   --full                                              alles neu rechnen
 *   --threads <n>                                       Zahl der Worker (Standard: Kerne minus 1)
 *   --out <Datei>                                       anderes Ziel
 *   --verify [Paare]                                    danach gegen die Physik prüfen (Standard
 *                                                       100000 Paare), auch ohne neuen Bake
 *   --tiles <Verzeichnis>                               Kacheln für --verify (Standard: TILES_DIR,
 *                                                       sonst tools/mapgen/dist/tiles/4)
 *
 * Der Bake von tools/pvs-bake kennt nur Level mit eigenen Quadern. Port Solano liegt in Kacheln:
 * Gebacken wird darum ein flaches Level mit denselben Kollisions-Quadern wie in den Kacheln. Der
 * Hash in der Datei ist der, den der Server für Level 4 rechnet (pvsLevelHash(PORT_SOLANO, …)):
 * Nur so lädt er die Tabelle. Ob die Tabelle zur Karte passt, sichert hier der Manifest-Hash im
 * Stempel neben der Datei (siehe docs/OFFEN.md, M5: Hash der Kacheln im PVS-Hash).
 *
 * --verify prüft die Tabelle wie pnpm pvs:bake --verify für die übrigen Level (tools/pvs-bake,
 * verify.ts), aber mit der Kollision aus den Kacheln, die auch der Server lädt (Manifest-Hash wie
 * in createLevelWorld geprüft): nicht mit den Quadern der Quelle, aus denen der Bake rechnet.
 *
 * Ergebnis: Größe und Dauer stehen in der Ausgabe. Über 50 MB endet das Skript mit Code 1, eine
 * nicht konservative Tabelle mit Code 1.
 */
import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from 'node:fs';
import { availableParallelism } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  PORT_SOLANO,
  collisionBox,
  decodeTile,
  type BoxDef,
  type LevelDef,
} from '@heatrush/content';
import { bakePvs, verifyPvs } from '@heatrush/pvs-bake';
// Format der Tabelle wie in tools/pvs-bake/src/server.ts: direkt aus dem Server, ohne dessen Einstieg.
import { decodePvs, encodePvs, pvsLevelHash } from '../../../apps/game-server/src/visibility/pvs';
import { PORTSOLANO_SERVER } from '../../../apps/game-server/src/content/portsolano.server';
import { buildMap } from './build';

/** Obergrenze der Datei (docs/design/M5.md 9, M5-C). */
const MAX_BYTES = 50 * 1024 * 1024;

interface Arguments {
  out: string;
  threads: number;
  full: boolean;
  /** Paare für die Prüfung, 0: keine Prüfung. */
  verify: number;
  tiles: string;
}

/** Name des Manifests im Verzeichnis der Kacheln (wie TILE_MANIFEST_FILE des Servers). */
const TILE_MANIFEST_FILE = 'manifest.json';

function fail(message: string): never {
  console.error(message);
  process.exit(2);
}

const here = dirname(fileURLToPath(import.meta.url));

function parseArguments(argv: readonly string[]): Arguments {
  const args: Arguments = {
    out: resolve(here, '../../../apps/game-server/data/4.pvs'),
    threads: Math.max(1, availableParallelism() - 1),
    full: false,
    verify: 0,
    tiles: (process.env.TILES_DIR ?? '').trim() || resolve(here, '../dist/tiles/4'),
  };
  for (let index = 0; index < argv.length; index++) {
    const arg = argv[index]!;
    if (arg === '--full') args.full = true;
    else if (arg === '--verify') {
      const next = argv[index + 1];
      if (next !== undefined && /^\d+$/.test(next)) {
        args.verify = Number(next);
        index++;
      } else {
        args.verify = 100_000;
      }
    } else if (arg === '--tiles') {
      args.tiles = resolve(argv[++index] ?? fail('--tiles braucht ein Verzeichnis'));
    } else if (arg === '--out')
      args.out = resolve(argv[++index] ?? fail('--out braucht einen Pfad'));
    else if (arg === '--threads') {
      const value = Number(argv[++index]);
      if (!Number.isInteger(value) || value < 0) fail('--threads braucht eine ganze Zahl ab 0');
      args.threads = value;
    } else if (arg !== '--') fail(`Unbekanntes Argument: ${arg}`);
  }
  return args;
}

function readIfPresent(path: string): Uint8Array | null {
  try {
    return readFileSync(path);
  } catch {
    return null;
  }
}

function writeAtomic(path: string, bytes: Uint8Array | string): void {
  mkdirSync(dirname(path), { recursive: true });
  const temporary = `${path}.tmp-${process.pid}`;
  writeFileSync(temporary, bytes);
  renameSync(temporary, path);
}

function hex(bytes: Uint8Array): string {
  return Buffer.from(bytes).toString('hex');
}

/**
 * Kollision von Port Solano aus den Kacheln (wie createLevelWorld im Server): Manifest-Hash gegen
 * das Level, jede Datei so lang wie genannt und streng dekodiert.
 */
function boxesFromTiles(dir: string): BoxDef[] {
  const tiled = PORT_SOLANO.tiled;
  if (!tiled) fail('Port Solano hat keine Kacheln');
  let manifest: Buffer;
  try {
    manifest = readFileSync(join(dir, TILE_MANIFEST_FILE));
  } catch {
    fail(`Keine Kacheln in ${dir}: erst pnpm map:build (oder --tiles <Verzeichnis>)`);
  }
  if (createHash('sha256').update(manifest).digest('hex') !== tiled.manifestHash) {
    fail(`Die Kacheln in ${dir} passen nicht zu Port Solano: erst pnpm map:build`);
  }
  const boxes: BoxDef[] = [];
  for (const ref of tiled.tiles) {
    const bytes = readFileSync(join(dir, ref.file));
    if (bytes.byteLength !== ref.bytes) fail(`Kachel ${ref.file} hat die falsche Größe`);
    boxes.push(...decodeTile(new Uint8Array(bytes)));
  }
  return boxes;
}

/**
 * Prüft die Tabelle gegen die Physik der Kacheln. Liefert false, wenn sie Paare mit freier Sicht
 * ausschließt oder eine mögliche Position keine Zelle hat.
 */
async function verifyTable(file: Uint8Array, tilesDir: string, pairs: number): Promise<boolean> {
  const boxes = boxesFromTiles(tilesDir);
  const level: LevelDef = { ...PORT_SOLANO, boxes };
  delete (level as { tiled?: unknown }).tiled;
  // Format und Hash wie im Server: gegen das Level in Kacheln.
  const pvs = decodePvs(file, PORT_SOLANO, content);
  console.log(`Prüfung mit ${boxes.length} Quadern aus ${tilesDir}, ${pairs} Paare ...`);
  const started = performance.now();
  const check = await verifyPvs({ level, pvs, pairs });
  console.log(
    `  Prüfung: ${check.tested} Paare mit freier Sicht, ${check.violations} ausgeschlossen. ` +
      `Seitlich verschoben: ${check.displacedTested} Paare, ${check.displacedViolations} ausgeschlossen. ` +
      `Mögliche Positionen ohne Zelle: ${check.invalidPositions}. ` +
      `(${((performance.now() - started) / 1000).toFixed(1)} s)`,
  );
  for (const example of check.examples) console.log(`    ${JSON.stringify(example)}`);
  const ok =
    check.violations === 0 && check.displacedViolations === 0 && check.invalidPositions === 0;
  if (!ok)
    console.error('Die Tabelle schließt Paare mit freier Sicht aus. Sie ist nicht konservativ.');
  return ok;
}

const args = parseArguments(process.argv.slice(2));
const manifestFile = `${args.out}.manifest`;
const stampFile = `${args.out}.stamp`;
const content = PORTSOLANO_SERVER;
const { source, output } = buildMap();
if (output.manifestHash !== PORT_SOLANO.tiled?.manifestHash) {
  fail('Die Quelle passt nicht zum Manifest-Hash im Repo: erst pnpm map:build -- --write');
}

// Flaches Level: dieselben Kollisions-Quader wie in den Kacheln, ohne tiled.
const flat: LevelDef = {
  ...PORT_SOLANO,
  boxes: source.boxes.filter((box) => box.kind !== 'deco').map(collisionBox),
};
delete (flat as { tiled?: unknown }).tiled;

// Stempel: Karte (Manifest-Hash) und alles, was in den Bake eingeht (Quader, Türen, Lagen,
// Container, Delikt-Ziele). Gleicher Stempel und lesbare Datei: nichts zu tun.
const stamp = createHash('sha256')
  .update(output.manifestHash)
  .update(hex(pvsLevelHash(flat, content)))
  .digest('hex');
const existing = readIfPresent(args.out);
let upToDate = false;
if (!args.full && existing && readIfPresent(stampFile)?.toString() === stamp) {
  try {
    decodePvs(existing, PORT_SOLANO, content);
    console.log(
      `Port Solano: ${args.out} ist aktuell (${(existing.length / 1048576).toFixed(1)} MB)`,
    );
    upToDate = true;
  } catch {
    // Datei passt nicht mehr zum Server: neu backen.
  }
}
if (upToDate) {
  if (args.verify > 0 && !(await verifyTable(existing!, args.tiles, args.verify))) process.exit(1);
  process.exit(0);
}

console.log(`Port Solano: backe nach ${args.out} mit ${args.threads} Workern`);
let lastShown = 0;
const result = await bakePvs({
  level: flat,
  content,
  threads: args.threads,
  manifest: args.full ? null : readIfPresent(manifestFile),
  onProgress: (done, total) => {
    const now = Date.now();
    if (now - lastShown < 10_000 && done !== total) return;
    lastShown = now;
    console.log(`  ${done} von ${total} Zellen`);
  },
});
// Der Server rechnet den Hash aus dem Level in Kacheln (ohne eigene Quader).
const file = encodePvs({ ...result.table, hash: pvsLevelHash(PORT_SOLANO, content) });
decodePvs(file, PORT_SOLANO, content);
writeAtomic(args.out, file);
writeAtomic(manifestFile, result.manifest);
writeAtomic(stampFile, stamp);

const { stats } = result;
console.log(
  `  ${stats.cells} Zellen, ${stats.validCells} gültig, ${stats.bakedCells} neu gerechnet, ` +
    `${stats.reusedCells} aus dem Manifest`,
);
console.log(
  `  ${stats.pairs} Zellpaare, ${stats.rays} Abfragen an die Physik, ${stats.objects} Objekte`,
);
const bytes = statSync(args.out).size;
console.log(
  `  Datei ${(bytes / 1048576).toFixed(2)} MB, Manifest ${(result.manifest.length / 1048576).toFixed(2)} MB, ` +
    `${(stats.durationMs / 1000).toFixed(1)} s mit ${stats.threads} Workern`,
);
if (bytes > MAX_BYTES) {
  console.error('Die Tabelle ist größer als 50 MB.');
  process.exit(1);
}
if (args.verify > 0 && !(await verifyTable(file, args.tiles, args.verify))) process.exit(1);
