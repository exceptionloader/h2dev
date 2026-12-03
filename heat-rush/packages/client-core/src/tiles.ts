import { decodeTile, type LevelDef, type TileRef } from '@heatrush/content';
import { TILE, tileKey, tileOf, tileRing, type SimWorld } from '@heatrush/sim';

/**
 * Woher die Bytes einer Kachel kommen. Der Browser holt sie über eine relative URL vom eigenen
 * Origin (nie von einem CDN), Tests liefern sie aus dem Speicher. Eine abgelehnte Zusage zählt
 * als fehlende Kachel: Der Lader versucht es beim nächsten Aufruf erneut.
 */
export interface TileSource {
  fetch(tile: TileRef): Promise<Uint8Array>;
}

/**
 * Lädt die Kollisions-Kacheln um die eigene Figur (docs/design/M5.md 6, 8.4): 5 × 5 Kacheln
 * (TILE.keep) bleiben im Speicher, ein Ring mehr (TILE.prefetch) wird im Voraus geholt, alles
 * außerhalb wieder entladen. Für Levels ohne Kacheln tut er nichts.
 *
 * Der Lader prüft die Bytes mit decodeTile (streng). Eine kaputte Kachel aus Cache oder Proxy
 * wird nie geladen. Fehlt die Kachel unter der Figur, meldet ready() false: Die Vorhersage
 * pausiert dann und zeigt den Server-Zustand (tile_miss).
 */
export class TileLoader {
  private readonly refs = new Map<number, TileRef>();
  private readonly loading = new Set<number>();
  /** Kacheln, deren Laden fehlschlug (Zähler für die Telemetrie tile_miss). */
  misses = 0;

  constructor(
    private readonly world: SimWorld,
    private readonly level: LevelDef,
    private readonly source: TileSource,
  ) {
    for (const ref of level.tiled?.tiles ?? []) this.refs.set(tileKey(ref.tx, ref.tz), ref);
  }

  /**
   * Einmal pro Frame mit der Lage der Figur: holt fehlende Kacheln im Vorausring und entlädt
   * Kacheln außerhalb davon. Wartet nie.
   */
  update(x: number, z: number): void {
    if (this.level.tiled === undefined) return;
    const wanted = new Set<number>();
    for (const { tx, tz } of tileRing(x, z, TILE.prefetch)) {
      const key = tileKey(tx, tz);
      wanted.add(key);
      if (this.world.hasTile(tx, tz) || this.loading.has(key)) continue;
      const ref = this.refs.get(key);
      // Eine Kachel ohne Eintrag im Manifest ist leer (Meer, Rand): Sie wird leer geladen.
      if (ref === undefined) {
        this.world.loadTile(tx, tz, []);
        continue;
      }
      this.fetch(key, ref);
    }
    for (const ref of this.refs.values()) {
      const key = tileKey(ref.tx, ref.tz);
      if (!wanted.has(key) && this.world.hasTile(ref.tx, ref.tz)) {
        this.world.unloadTile(ref.tx, ref.tz);
      }
    }
  }

  /** Sind alle Kacheln im Ring TILE.keep um den Punkt geladen? Ohne Kacheln immer true. */
  ready(x: number, z: number): boolean {
    if (this.level.tiled === undefined) return true;
    const center = tileOf(x, z);
    if (!this.world.hasTile(center.tx, center.tz)) return false;
    for (const { tx, tz } of tileRing(x, z, TILE.keep)) {
      if (!this.world.hasTile(tx, tz)) return false;
    }
    return true;
  }

  private fetch(key: number, ref: TileRef): void {
    this.loading.add(key);
    this.source.fetch(ref).then(
      (bytes) => {
        this.loading.delete(key);
        let boxes;
        try {
          boxes = decodeTile(bytes);
        } catch {
          this.misses++;
          return;
        }
        this.world.loadTile(ref.tx, ref.tz, boxes);
      },
      () => {
        this.loading.delete(key);
        this.misses++;
      },
    );
  }
}
