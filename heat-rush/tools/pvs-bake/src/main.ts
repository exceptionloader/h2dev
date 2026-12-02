/**
 * pnpm pvs:bake: bäckt die Sichtbarkeits-Tabellen der Level nach apps/game-server/data.
 *
 *   pnpm pvs:bake                       alle Level
 *   pnpm pvs:bake --level 2             nur dieses Level (mehrfach möglich)
 *   pnpm pvs:bake --level 2 --out x.pvs anderes Ziel (nur mit genau einem Level)
 *   --threads 4                         Zahl der Worker (Standard: Kerne minus 1, 0 = ohne Worker)
 *   --full                              Manifest ignorieren, alles neu rechnen
 *   --verify [Paare]                    danach gegen die Physik prüfen (Standard 100000 Paare)
 *
 * Neben jeder Datei liegt ihr Manifest (<Datei>.manifest). Beides sind Build-Ergebnisse und
 * gehören nicht ins Repository.
 */
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { availableParallelism } from 'node:os';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { FOGTEST_LEVEL, GRAYBOX_LEVEL, getLevel } from '@heatrush/content';
import { bakePvs } from './bake';
import { decodePvs, serverLevelFor } from './server';
import { verifyPvs } from './verify';

interface Arguments {
  levels: number[];
  out: string | null;
  threads: number;
  full: boolean;
  verify: number;
}

function fail(message: string): never {
  console.error(message);
  process.exit(2);
}

function parseArguments(argv: readonly string[]): Arguments {
  const args: Arguments = {
    levels: [],
    out: null,
    threads: Math.max(1, availableParallelism() - 1),
    full: false,
    verify: 0,
  };
  const number = (text: string | undefined, name: string): number => {
    const value = Number(text);
    if (text === undefined || !Number.isInteger(value) || value < 0) {
      fail(`${name} braucht eine ganze Zahl ab 0`);
    }
    return value;
  };
  for (let index = 0; index < argv.length; index++) {
    const arg = argv[index]!;
    if (arg === '--level') args.levels.push(number(argv[++index], '--level'));
    else if (arg === '--out') args.out = argv[++index] ?? fail('--out braucht einen Pfad');
    else if (arg === '--threads') args.threads = number(argv[++index], '--threads');
    else if (arg === '--full') args.full = true;
    else if (arg === '--verify') {
      const next = argv[index + 1];
      if (next !== undefined && !next.startsWith('--')) {
        args.verify = number(next, '--verify');
        index++;
      } else {
        args.verify = 100_000;
      }
    } else if (arg !== '--') {
      fail(`Unbekanntes Argument: ${arg}`);
    }
  }
  if (args.levels.length === 0) args.levels = [GRAYBOX_LEVEL.id, FOGTEST_LEVEL.id];
  if (args.out !== null && args.levels.length !== 1) {
    fail('--out geht nur zusammen mit genau einem --level');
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

/** Erst vollständig schreiben, dann umbenennen: Ein Server liest nie eine halbe Datei. */
function writeAtomic(path: string, bytes: Uint8Array): void {
  mkdirSync(dirname(path), { recursive: true });
  const temporary = `${path}.tmp-${process.pid}`;
  writeFileSync(temporary, bytes);
  renameSync(temporary, path);
}

const args = parseArguments(process.argv.slice(2));
const dataDir = resolve(dirname(fileURLToPath(import.meta.url)), '../../../apps/game-server/data');
let failed = false;

for (const levelId of args.levels) {
  const level = getLevel(levelId) ?? fail(`Unbekanntes Level ${levelId}`);
  const content = serverLevelFor(level.id, level.killY);
  const file = args.out !== null ? resolve(args.out) : resolve(dataDir, `${level.id}.pvs`);
  const manifestFile = `${file}.manifest`;
  console.log(`Level ${level.id} "${level.name}": backe nach ${file}`);
  let lastShown = 0;
  const result = await bakePvs({
    level,
    content,
    threads: args.threads,
    manifest: args.full ? null : readIfPresent(manifestFile),
    onProgress: (done, total) => {
      const now = Date.now();
      if (now - lastShown < 2000 && done !== total) return;
      lastShown = now;
      console.log(`  ${done} von ${total} Zellen`);
    },
  });
  // Was der Server nicht laden könnte, wird nicht geschrieben.
  decodePvs(result.file, level, content);
  writeAtomic(file, result.file);
  writeAtomic(manifestFile, result.manifest);
  const { stats } = result;
  console.log(
    `  ${stats.cells} Zellen, ${stats.validCells} gültig, ${stats.bakedCells} neu gerechnet, ` +
      `${stats.reusedCells} aus dem Manifest` +
      (stats.changedTiles >= 0
        ? ` (${stats.changedTiles} von ${stats.tiles} Kacheln geändert)`
        : ''),
  );
  console.log(
    `  ${stats.pairs} Zellpaare, ${stats.rays} Abfragen an die Physik, ` +
      `${stats.shortcuts} Strahlen ohne Abfrage blockiert, ${stats.objects} Objekte`,
  );
  if (stats.rejectedPoints > 0) {
    console.log(
      `  Hinweis: ${stats.rejectedPoints} Stichproben-Punkte lagen laut Physik in Geometrie`,
    );
  }
  console.log(
    `  Datei ${(stats.fileBytes / 1024).toFixed(1)} KiB, ` +
      `${(stats.durationMs / 1000).toFixed(1)} s mit ${stats.threads} Workern`,
  );

  if (args.verify > 0) {
    const pvs = decodePvs(result.file, level, content);
    const started = performance.now();
    const check = await verifyPvs({ level, pvs, pairs: args.verify });
    console.log(
      `  Prüfung: ${check.tested} Paare mit freier Sicht, ${check.violations} ausgeschlossen. ` +
        `Seitlich verschoben: ${check.displacedTested} Paare, ${check.displacedViolations} ausgeschlossen. ` +
        `Mögliche Positionen ohne Zelle: ${check.invalidPositions}. ` +
        `(${((performance.now() - started) / 1000).toFixed(1)} s)`,
    );
    for (const example of check.examples) console.log(`    ${JSON.stringify(example)}`);
    if (check.violations > 0 || check.displacedViolations > 0 || check.invalidPositions > 0) {
      failed = true;
    }
  }
}

if (failed) {
  console.error('Die Tabelle schließt Paare mit freier Sicht aus. Sie ist nicht konservativ.');
  process.exit(1);
}
