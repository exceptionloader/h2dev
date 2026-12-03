/**
 * Baut Port Solano aus der Quelle und zerlegt es in Kacheln (docs/design/M5.md 3.2). Reine
 * Rechnung ohne Dateizugriff: main.ts schreibt die Dateien, pvs.ts und Tests nehmen das Ergebnis
 * direkt.
 */
import { createHash } from 'node:crypto';
import {
  buildPortSolano,
  tileSource,
  type PortSolanoSource,
  type TiledOutput,
} from '@heatrush/content';

export interface MapBuild {
  source: PortSolanoSource;
  output: TiledOutput;
  /** Dauer für Quelle und Kacheln in Millisekunden. */
  sourceMs: number;
  tileMs: number;
}

export function sha256Hex(bytes: Uint8Array): string {
  return createHash('sha256').update(bytes).digest('hex');
}

/** Quelle mit Geometrie bauen und in Kollisions- und Darstellungs-Kacheln zerlegen. */
export function buildMap(): MapBuild {
  const started = performance.now();
  const source = buildPortSolano(true);
  const built = performance.now();
  const output = tileSource(source.boxes, sha256Hex);
  return {
    source,
    output,
    sourceMs: built - started,
    tileMs: performance.now() - built,
  };
}

/**
 * Text von packages/content/src/portsolano/manifest.ts, schon im Format von Prettier (Breite
 * 100): Ein erneutes `map:build -- --write` ändert die Datei nur, wenn sich die Quelle ändert.
 */
export function manifestModule(output: TiledOutput): string {
  const lines = [
    '/*',
    ' * ERZEUGT von tools/mapgen (`pnpm map:build -- --write`). Nicht von Hand ändern: portsolano.test.ts',
    ' * baut die Kacheln aus der Quelle neu und vergleicht den Hash, `pnpm map:build` ebenso.',
    ' */',
    "import type { TileRef } from '../level';",
    "import type { ChunkRef } from './tiling';",
    '',
    '/** SHA-256 über die Bytes von tiles/4/manifest.json. Server und Client prüfen ihn. */',
    'export const PORT_SOLANO_MANIFEST_HASH =',
    `  '${output.manifestHash}';`,
    '',
    '/** Kollisions-Kacheln (tiles/4/…), zeilenweise nach tz, dann tx. */',
    'export const PORT_SOLANO_TILES: readonly TileRef[] = Object.freeze([',
    ...output.tiles.map(
      ({ ref }) => `  { tx: ${ref.tx}, tz: ${ref.tz}, file: '${ref.file}', bytes: ${ref.bytes} },`,
    ),
    ']);',
    '',
    '/** Darstellungs-Kacheln (chunks/4/…): je Bezirk drei Stufen. */',
    'export const PORT_SOLANO_CHUNKS: readonly ChunkRef[] = Object.freeze([',
    ...output.chunks.map(
      ({ ref }) =>
        `  { district: ${ref.district}, chunk: '${ref.chunk}', lod: ${ref.lod}, file: '${ref.file}', bytes: ${ref.bytes} },`,
    ),
    ']);',
    '',
  ];
  return lines.join('\n');
}
