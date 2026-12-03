/*
 * Kollisions-Kacheln im Browser (docs/design/M5.md 5, 6, 8.4). Der Lader aus client-core hält
 * 5 × 5 Kacheln um die Figur und holt einen Ring mehr im Voraus. Hier steht, woher die Bytes
 * kommen: nur vom eigenen Ursprung über eine relative URL (Kapitel 10, kein CDN), mit Prüfung von
 * Name und Größe, bevor decodeTile die Bytes überhaupt sieht.
 */
import { TileLoader, type TileSource } from '@heatrush/client-core';
import type { LevelDef, TileRef } from '@heatrush/content';
import { tileRing, type SimWorld } from '@heatrush/sim';

/**
 * Erlaubte Dateinamen: `<tx>_<tz>.<hash>.bin` oder `<bezirk>.<stufe>.<hash>.bin`. Kein Schrägstrich,
 * kein Punkt am Anfang, kein „..“: Ein manipuliertes Manifest kann so keine fremde Datei und
 * keinen anderen Ursprung erreichen.
 */
const FILE_NAME = /^[A-Za-z0-9_-]+(\.[A-Za-z0-9_-]+)*\.bin$/;
/** Größte Kachel, die der Client annimmt (Schutz gegen ein Manifest mit Riesenwerten). */
export const MAX_TILE_BYTES = 4 * 1024 * 1024;

/** Ist der Name eine erlaubte Kachel-Datei? */
export function isTileFileName(name: string): boolean {
  return name.length <= 96 && FILE_NAME.test(name);
}

/** Relative URL einer Datei unter `<ordner>/<level>/` (tiles oder chunks). */
export function assetPath(folder: 'tiles' | 'chunks', levelId: number, file: string): string {
  if (!Number.isInteger(levelId) || levelId < 0) throw new Error(`Ungültiges Level ${levelId}`);
  if (!isTileFileName(file)) throw new Error(`Ungültiger Dateiname ${JSON.stringify(file)}`);
  return `${folder}/${levelId}/${file}`;
}

export type FetchLike = (url: string) => Promise<{
  ok: boolean;
  status: number;
  arrayBuffer(): Promise<ArrayBuffer>;
}>;

/**
 * Holt eine Datei mit bekannter Größe vom eigenen Ursprung. Weicht die Größe ab, gilt die Datei
 * als fehlend: Ein Proxy oder Cache mit abgeschnittenen Bytes darf nichts Halbes liefern.
 */
export async function fetchAsset(
  fetcher: FetchLike,
  url: string,
  bytes: number,
): Promise<Uint8Array> {
  if (!Number.isInteger(bytes) || bytes <= 0 || bytes > MAX_TILE_BYTES) {
    throw new Error(`Ungültige Größe ${bytes} für ${url}`);
  }
  const response = await fetcher(url);
  if (!response.ok) throw new Error(`HTTP ${response.status} für ${url}`);
  const data = new Uint8Array(await response.arrayBuffer());
  if (data.byteLength !== bytes) {
    throw new Error(`${url}: ${data.byteLength} statt ${bytes} Byte`);
  }
  return data;
}

/** Quelle der Kollisions-Kacheln über HTTP. Relative URL `tiles/<level>/<datei>`. */
export class HttpTileSource implements TileSource {
  constructor(
    private readonly levelId: number,
    private readonly fetcher: FetchLike = (url) => fetch(url, { credentials: 'same-origin' }),
  ) {}

  fetch(tile: TileRef): Promise<Uint8Array> {
    let url: string;
    try {
      url = assetPath('tiles', this.levelId, tile.file);
    } catch (error) {
      return Promise.reject(error);
    }
    return fetchAsset(this.fetcher, url, tile.bytes);
  }
}

/** So lange darf die Kachel unter der Figur fehlen, bevor der Hinweis erscheint (Start, Teleport). */
export const TILE_NOTICE_MS = 1500;

/** Was der Client über die Kacheln anzeigt. */
export type TileNotice = 'none' | 'loading' | 'failed';

/**
 * Kacheln der eigenen Welt: Lader, Zähler und Hinweis. „loading“ heißt, die Vorhersage pausiert
 * und der Client zeigt den Server-Zustand (drive.tileMiss). „failed“ heißt, mindestens eine
 * Kachel kam kaputt oder gar nicht an (error.tileLoad); der Lader versucht es weiter.
 */
export class CityTiles {
  readonly loader: TileLoader;
  private missingSinceMs: number | null = null;
  private failuresSeen = 0;
  private failedUntilMs = 0;
  notice: TileNotice = 'none';

  constructor(
    private readonly world: SimWorld,
    level: LevelDef,
    source: TileSource,
  ) {
    this.loader = new TileLoader(world, level, source);
  }

  /** Fehlgeschlagene Ladeversuche seit dem Start (Telemetrie tile_miss). */
  get misses(): number {
    return this.loader.misses;
  }

  /** Geladene Kacheln (Zählwerk der Messszene). */
  get loaded(): number {
    return this.world.loadedTiles;
  }

  /** Einmal pro Frame mit der Lage der Figur oder des Fahrzeugs. */
  update(x: number, z: number, nowMs: number): void {
    this.loader.update(x, z);
    if (this.loader.misses > this.failuresSeen) {
      this.failuresSeen = this.loader.misses;
      this.failedUntilMs = nowMs + 4000;
    }
    if (this.loader.ready(x, z)) this.missingSinceMs = null;
    else this.missingSinceMs ??= nowMs;
    const missingLong =
      this.missingSinceMs !== null && nowMs - this.missingSinceMs >= TILE_NOTICE_MS;
    if (nowMs < this.failedUntilMs) this.notice = 'failed';
    else this.notice = missingLong ? 'loading' : 'none';
  }

  /** Ist die Umgebung der Figur geladen (5 × 5, wie der Lader sie hält)? */
  ready(x: number, z: number): boolean {
    return this.loader.ready(x, z);
  }

  /** Sind die Kacheln im Ring um die Figur geladen? Ring 1 (3 × 3) reicht für „spielbar“. */
  readyAround(x: number, z: number, ring: number): boolean {
    return tileRing(x, z, ring).every(({ tx, tz }) => this.world.hasTile(tx, tz));
  }
}
