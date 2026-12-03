import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { decodeTile, type BoxDef, type LevelDef } from '@heatrush/content';
import { SimWorld, isTileInGrid } from '@heatrush/sim';

/** Name des Manifests im Verzeichnis der Kacheln (tools/mapgen schreibt es). */
export const TILE_MANIFEST_FILE = 'manifest.json';

/**
 * Baut die Simulationswelt eines Levels (docs/design/M5.md 4.1). Ohne Kacheln wie bisher aus
 * level.boxes. Mit Kacheln lädt der Server beim Start alle Kacheln aus tilesDir und prüft:
 * SHA-256 über die Bytes des Manifests gleich level.tiled.manifestHash, jede Datei so lang wie
 * im Level genannt und streng dekodierbar. Passt etwas nicht, wirft die Funktion: Der Server
 * startet dann nicht (lieber kein Spiel als eine andere Welt als die der Clients).
 *
 * Läuft nur beim Start, nie im Tick (Dateizugriff).
 */
export async function createLevelWorld(
  level: LevelDef,
  tilesDir: string | null | undefined,
): Promise<SimWorld> {
  return (await loadLevelWorld(level, tilesDir)).sim;
}

/** Welt eines Levels und, bei Kacheln, alle Quader daraus (siehe loadLevelWorld). */
export interface LevelWorld {
  sim: SimWorld;
  /**
   * Alle Quader der geladenen Kacheln mit Kollision (ohne deco, wie die SimWorld). null: Das
   * Level hat keine Kacheln, seine Quader stehen in level.boxes.
   */
  tileBoxes: readonly BoxDef[] | null;
}

/**
 * Wie createLevelWorld, liefert dazu die Quader der Kacheln. Die Sichtbarkeit braucht sie für
 * ihre Beweise ohne Strahl (BoxOccluders): Auf einem Level in Kacheln ist level.boxes leer, und
 * ohne die Quader der Kacheln hielten die Beweise jede Strecke für frei.
 */
export async function loadLevelWorld(
  level: LevelDef,
  tilesDir: string | null | undefined,
): Promise<LevelWorld> {
  const tiled = level.tiled;
  if (tiled === undefined) return { sim: await SimWorld.create(level), tileBoxes: null };
  if (!tilesDir) throw new Error(`Level ${level.id} braucht Kacheln (TILES_DIR fehlt)`);
  const manifest = readFileSync(join(tilesDir, TILE_MANIFEST_FILE));
  const hash = createHash('sha256').update(manifest).digest('hex');
  if (hash !== tiled.manifestHash) {
    throw new Error(`Manifest der Kacheln passt nicht zu Level ${level.id}`);
  }
  const world = await SimWorld.createTiled(level);
  const tileBoxes: BoxDef[] = [];
  try {
    for (const ref of tiled.tiles) {
      if (!isTileInGrid(ref.tx, ref.tz)) throw new Error(`Kachel ${ref.tx}/${ref.tz} außerhalb`);
      // Nur ein Dateiname, kein Pfad: Das Level bestimmt nie, was der Server sonst liest.
      if (!/^[\w.-]+$/.test(ref.file) || ref.file.startsWith('.')) {
        throw new Error(`Ungültiger Dateiname einer Kachel: ${ref.file}`);
      }
      const bytes = readFileSync(join(tilesDir, ref.file));
      if (bytes.byteLength !== ref.bytes) throw new Error(`Kachel ${ref.file} hat falsche Größe`);
      const boxes = decodeTile(new Uint8Array(bytes));
      world.loadTile(ref.tx, ref.tz, boxes);
      for (const box of boxes) if (box.kind !== 'deco') tileBoxes.push(box);
    }
  } catch (error) {
    world.dispose();
    throw error;
  }
  return { sim: world, tileBoxes };
}
