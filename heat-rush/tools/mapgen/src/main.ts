/**
 * pnpm map:build: baut Port Solano (Level 4) aus der Quelle und schreibt die Build-Ergebnisse.
 *
 *   pnpm map:build                bauen, schreiben und gegen den Hash im Repo prüfen
 *   pnpm map:build -- --write     zusätzlich packages/content/src/portsolano/manifest.ts neu
 *                                 schreiben (nach einer Änderung an der Quelle)
 *   --out <Verzeichnis>           anderes Ziel als tools/mapgen/dist
 *
 * Ziel: <out>/tiles/4/ (Kollisions-Kacheln und manifest.json, TILES_DIR des Servers) und
 * <out>/chunks/4/ (Darstellungs-Kacheln). Beides sind Build-Ergebnisse und gehören nicht ins
 * Repository, nur der Hash des Manifests. Ohne --write endet das Skript mit Code 1, wenn der Hash
 * nicht zum Repo passt: Dann liefen Server und Client mit einer anderen Stadt als im Repo.
 */
import { mkdirSync, readdirSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { PORT_SOLANO_MANIFEST_HASH } from '@heatrush/content';
import { buildMap, manifestModule } from './build';

const here = dirname(fileURLToPath(import.meta.url));
const MANIFEST_MODULE = resolve(here, '../../../packages/content/src/portsolano/manifest.ts');
/** Name des Manifests im Verzeichnis der Kacheln (wie TILE_MANIFEST_FILE im Server). */
const MANIFEST_FILE = 'manifest.json';

interface Arguments {
  out: string;
  write: boolean;
}

function fail(message: string): never {
  console.error(message);
  process.exit(2);
}

function parseArguments(argv: readonly string[]): Arguments {
  const args: Arguments = { out: resolve(here, '../dist'), write: false };
  for (let index = 0; index < argv.length; index++) {
    const arg = argv[index]!;
    if (arg === '--write') args.write = true;
    else if (arg === '--out') args.out = resolve(argv[++index] ?? fail('--out braucht einen Pfad'));
    else if (arg !== '--') fail(`Unbekanntes Argument: ${arg}`);
  }
  return args;
}

/** Erst vollständig schreiben, dann umbenennen: Ein Server liest nie eine halbe Datei. */
function writeAtomic(path: string, bytes: Uint8Array | string): void {
  mkdirSync(dirname(path), { recursive: true });
  const temporary = `${path}.tmp-${process.pid}`;
  writeFileSync(temporary, bytes);
  renameSync(temporary, path);
}

/** Entfernt alte Kacheln (andere Hashes) aus einem Zielverzeichnis. */
function removeStale(dir: string, keep: ReadonlySet<string>): number {
  let removed = 0;
  for (const name of readdirSync(dir)) {
    if (name.endsWith('.bin') && !keep.has(name)) {
      rmSync(join(dir, name));
      removed++;
    }
  }
  return removed;
}

function kib(bytes: number): string {
  return `${(bytes / 1024).toFixed(1)} KiB`;
}

const args = parseArguments(process.argv.slice(2));
const started = performance.now();
const { source, output, sourceMs, tileMs } = buildMap();

const tileDir = join(args.out, 'tiles', '4');
const chunkDir = join(args.out, 'chunks', '4');
mkdirSync(tileDir, { recursive: true });
mkdirSync(chunkDir, { recursive: true });
for (const { ref, bytes } of output.tiles) writeAtomic(join(tileDir, ref.file), bytes);
for (const { ref, bytes } of output.chunks) writeAtomic(join(chunkDir, ref.file), bytes);
// Das Manifest zuletzt: Wer es liest, findet alle Dateien, die es nennt.
writeAtomic(join(tileDir, MANIFEST_FILE), output.manifest);
const stale =
  removeStale(tileDir, new Set(output.tiles.map(({ ref }) => ref.file))) +
  removeStale(chunkDir, new Set(output.chunks.map(({ ref }) => ref.file)));

const collision = source.boxes.filter((box) => box.kind !== 'deco').length;
const tileBytes = output.tiles.reduce((sum, { bytes }) => sum + bytes.length, 0);
const chunkBytes = output.chunks.reduce((sum, { bytes }) => sum + bytes.length, 0);
const largest = Math.max(...output.tiles.map(({ bytes }) => bytes.length));
console.log(`Port Solano: ${source.boxes.length} Quader, davon ${collision} mit Kollision`);
console.log(
  `  ${output.tiles.length} Kollisions-Kacheln, ${kib(tileBytes)} (größte ${kib(largest)}) nach ${tileDir}`,
);
console.log(`  ${output.chunks.length} Darstellungs-Kacheln, ${kib(chunkBytes)} nach ${chunkDir}`);
if (stale > 0) console.log(`  ${stale} alte Kacheln entfernt`);
console.log(
  `  Quelle ${sourceMs.toFixed(0)} ms, Kacheln ${tileMs.toFixed(0)} ms, ` +
    `gesamt ${(performance.now() - started).toFixed(0)} ms`,
);
console.log(`  Manifest-Hash ${output.manifestHash}`);

if (args.write) {
  // Prettier aus der Wurzel: Die erzeugte Datei soll format:check bestehen, ohne Nacharbeit.
  const prettier = await import('prettier');
  const options = (await prettier.resolveConfig(MANIFEST_MODULE)) ?? {};
  const text = await prettier.format(manifestModule(output), {
    ...options,
    filepath: MANIFEST_MODULE,
  });
  writeAtomic(MANIFEST_MODULE, text);
  console.log(`  ${MANIFEST_MODULE} neu geschrieben`);
} else if (output.manifestHash !== PORT_SOLANO_MANIFEST_HASH) {
  console.error(
    `Der Hash passt nicht zum Repo (${PORT_SOLANO_MANIFEST_HASH}). Nach einer Änderung an der ` +
      'Quelle: pnpm map:build -- --write',
  );
  process.exit(1);
}
