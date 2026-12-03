/**
 * `pnpm perf:size`: Download-Budgets (docs/design/M5.md 1.3 Zeile 2, CI-Job `budgets`).
 *
 * - Download bis "spielbar" ≤ 20 MB: Startseite, Einstieg und vorgeladene Module, CSS, alle
 *   WASM-Decoder samt Hüllen (Draco, Basis/KTX2, zstd), Manifest, die 3 × 3 Kollisions-Kacheln
 *   um den Spawn der Crew und alle Stufen der Bezirks-Kachel des Spawns (obere Schranke).
 * - JavaScript und WASM bis "spielbar" ≤ 4 MB.
 * - Jeder Bezirk ≤ 15 MB: alle Stufen seiner Darstellungs-Kachel und jede Kollisions-Kachel, die
 *   ihn berührt.
 *
 * Gemessen wird die übertragene Größe mit gzip (Stufe 6, wie ein Webserver sie ausliefert); die
 * rohe Größe steht daneben. Liefert der Hoster nicht komprimiert aus, gilt die rohe Größe
 * (docs/OFFEN.md, M5). Braucht den Produktions-Build des Clients (pnpm build); fehlt er, baut
 * das Skript ihn. Endet mit Code 1, wenn ein Budget reißt.
 */
import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { gzipSync } from 'node:zlib';
import {
  DISTRICT_IDS,
  DISTRICT_RECTS,
  PORT_SOLANO,
  TILE_ORIGIN,
  TILE_SIZE,
  tileIndexOf,
} from '../../../packages/content/src/portsolano/index';
import { buildMap } from '../../mapgen/src/build';
import { REPO_ROOT, writeResult } from './shared';

const MB = 1024 * 1024;
export const SIZE_BUDGETS = Object.freeze({
  playable: 20 * MB,
  code: 4 * MB,
  district: 15 * MB,
});

interface Sized {
  raw: number;
  gzip: number;
}

function sizeOf(bytes: Uint8Array): Sized {
  return { raw: bytes.byteLength, gzip: gzipSync(bytes, { level: 6 }).byteLength };
}

function add(a: Sized, b: Sized): Sized {
  return { raw: a.raw + b.raw, gzip: a.gzip + b.gzip };
}

const ZERO: Sized = { raw: 0, gzip: 0 };

function mb(value: number): string {
  return `${(value / MB).toFixed(2)} MB`;
}

function describe(name: string, value: Sized, budget: number): string {
  const verdict = value.gzip <= budget ? 'ok' : 'ÜBER BUDGET';
  return `${name.padEnd(28)} ${mb(value.gzip).padStart(9)} gzip (roh ${mb(value.raw)}), Budget ${mb(budget)}: ${verdict}`;
}

/** Dateien, die die Startseite lädt: Einstieg, vorgeladene Module, CSS. */
function entryFiles(dist: string): string[] {
  const html = readFileSync(join(dist, 'index.html'), 'utf8');
  const files = new Set<string>(['index.html']);
  for (const match of html.matchAll(/(?:src|href)="\/?([^"]+\.(?:js|css))"/g)) files.add(match[1]!);
  return [...files];
}

function main(): void {
  const dist = join(REPO_ROOT, 'apps/client/dist');
  if (!existsSync(join(dist, 'index.html'))) {
    console.log('Client bauen (pnpm --filter @heatrush/client build) ...');
    const built = spawnSync('pnpm', ['--filter', '@heatrush/client', 'build'], {
      cwd: REPO_ROOT,
      stdio: 'inherit',
    });
    if (built.status !== 0) throw new Error('Build des Clients fehlgeschlagen');
  }
  const assets = readdirSync(join(dist, 'assets'));
  // Decoder der Karte und der Modelle: jede WASM-Datei und ihre JS-Hülle gleichen Namens.
  const decoderStems = new Set(
    assets
      .filter((file) => file.endsWith('.wasm'))
      .map((file) => file.replace(/-[^-]+\.wasm$/, '')),
  );
  const decoders = assets
    .filter((file) => decoderStems.has(file.replace(/-[^-]+\.(?:js|wasm)$/, '')))
    .concat(assets.filter((file) => /^draco_wasm_wrapper/.test(file)))
    .map((file) => `assets/${file}`);
  const start = [...new Set([...entryFiles(dist), ...decoders])];
  let code = ZERO;
  let startTotal = ZERO;
  for (const file of start) {
    const size = sizeOf(readFileSync(join(dist, file)));
    startTotal = add(startTotal, size);
    if (/\.(?:js|wasm)$/.test(file)) code = add(code, size);
  }
  let allCode = ZERO;
  for (const file of assets) {
    if (/\.(?:js|wasm)$/.test(file))
      allCode = add(allCode, sizeOf(readFileSync(join(dist, 'assets', file))));
  }

  // Karte aus der Quelle (0,2 s): dieselben Bytes wie tools/mapgen/dist.
  const map = buildMap().output;
  const manifest = sizeOf(map.manifest);
  const spawn = PORT_SOLANO.spawns.find((point) => point.side === 'crew') ?? PORT_SOLANO.spawns[0]!;
  const home = tileIndexOf(spawn.position[0], spawn.position[2]);
  let spawnTiles = ZERO;
  for (const tile of map.tiles) {
    if (Math.abs(tile.ref.tx - home.tx) <= 1 && Math.abs(tile.ref.tz - home.tz) <= 1) {
      spawnTiles = add(spawnTiles, sizeOf(tile.bytes));
    }
  }
  const spawnDistrict = PORT_SOLANO.districts?.find((district) =>
    (DISTRICT_RECTS[district.id as keyof typeof DISTRICT_RECTS] ?? []).some(
      (rect) =>
        spawn.position[0] >= rect[0]! &&
        spawn.position[0] < rect[1]! &&
        spawn.position[2] >= rect[2]! &&
        spawn.position[2] < rect[3]!,
    ),
  );
  let spawnChunks = ZERO;
  for (const chunk of map.chunks) {
    if (chunk.ref.district === spawnDistrict?.id)
      spawnChunks = add(spawnChunks, sizeOf(chunk.bytes));
  }
  const playable = add(add(add(startTotal, manifest), spawnTiles), spawnChunks);

  const districts: Record<number, Sized> = {};
  for (const id of DISTRICT_IDS) {
    let total = ZERO;
    for (const chunk of map.chunks) {
      if (chunk.ref.district === id) total = add(total, sizeOf(chunk.bytes));
    }
    for (const tile of map.tiles) {
      const x0 = TILE_ORIGIN + tile.ref.tx * TILE_SIZE;
      const z0 = TILE_ORIGIN + tile.ref.tz * TILE_SIZE;
      const touches = DISTRICT_RECTS[id].some(
        (rect) =>
          x0 < rect[1]! && x0 + TILE_SIZE > rect[0]! && z0 < rect[3]! && z0 + TILE_SIZE > rect[2]!,
      );
      if (touches) total = add(total, sizeOf(tile.bytes));
    }
    districts[id] = total;
  }

  const lines = [
    describe('Download bis spielbar', playable, SIZE_BUDGETS.playable),
    describe('JavaScript und WASM (Start)', code, SIZE_BUDGETS.code),
    ...DISTRICT_IDS.map((id) => describe(`Bezirk ${id}`, districts[id]!, SIZE_BUDGETS.district)),
  ];
  for (const line of lines) console.log(line);
  console.log(
    `Zum Vergleich: alles JavaScript und WASM im Build ${mb(allCode.gzip)} gzip (roh ` +
      `${mb(allCode.raw)}); Startdateien: ${start.join(', ')}; Spawn-Bezirk ` +
      `${spawnDistrict?.id ?? 'unbekannt'}, Kachel (${home.tx}, ${home.tz})`,
  );
  const file = writeResult('perf-size', {
    playable,
    code,
    allCode,
    districts,
    start,
    budgets: SIZE_BUDGETS,
  });
  console.log(`Ergebnis: ${file}`);
  const over =
    playable.gzip > SIZE_BUDGETS.playable ||
    code.gzip > SIZE_BUDGETS.code ||
    Object.values(districts).some((value) => value.gzip > SIZE_BUDGETS.district);
  if (over) {
    console.error('perf:size NICHT bestanden');
    process.exitCode = 1;
  } else {
    console.log('perf:size bestanden');
  }
}

main();
