import type { DistrictDef, LevelDef, ZoneDef } from '../level';
import {
  DISTRICT_IDS,
  DISTRICT_INFO,
  DISTRICT_RECTS,
  MAP_BOUNDS,
  TILE_ORIGIN,
  WATER_Y,
} from './layout';
import { PORT_SOLANO_CHUNKS, PORT_SOLANO_MANIFEST_HASH, PORT_SOLANO_TILES } from './manifest';
import { buildPortSolano } from './source';
import { PORT_SOLANO_ID } from './tiling';

/**
 * Port Solano als Level 4 (Prompt Kapitel 5, docs/design/M5.md 3.2). Die Quader liegen in den
 * Kacheln (boxes ist leer), hier stehen nur Türen, Verstecke, Zonen, Spawns und Bezirke. Gebaut
 * wird ohne Geometrie: Der Client lädt die Quader als Kacheln und hält nie die ganze Stadt.
 */

const source = buildPortSolano(false);

/** Unter dieser Höhe gilt eine Figur als aus der Welt gefallen (unter dem Grund bei -4 m). */
export const PORT_SOLANO_KILL_Y = -20;

/** Bezirke mit ihrer Fläche (vom Grund bis über die Dächer) und ihrer Darstellungs-Kachel. */
export const PORT_SOLANO_DISTRICTS: readonly DistrictDef[] = Object.freeze(
  DISTRICT_IDS.map((id) => {
    const area: ZoneDef[] = DISTRICT_RECTS[id].map(([x0, x1, z0, z1]) => ({
      center: [(x0! + x1!) / 2, 10, (z0! + z1!) / 2],
      halfExtents: [(x1! - x0!) / 2, 30, (z1! - z0!) / 2],
    }));
    return { id, nameKey: DISTRICT_INFO[id].nameKey, area, chunk: DISTRICT_INFO[id].chunk };
  }),
);

export const PORT_SOLANO: LevelDef = {
  id: PORT_SOLANO_ID,
  name: 'Port Solano',
  killY: PORT_SOLANO_KILL_Y,
  spawns: source.spawns,
  boxes: [],
  bounds: MAP_BOUNDS,
  doors: source.doors,
  hideSpots: source.hideSpots,
  lightZones: source.lightZones,
  safeZones: source.safeZones,
  tiled: {
    tilesX: 16,
    tilesZ: 16,
    originX: TILE_ORIGIN,
    originZ: TILE_ORIGIN,
    manifestHash: PORT_SOLANO_MANIFEST_HASH,
    tiles: PORT_SOLANO_TILES,
  },
  districts: PORT_SOLANO_DISTRICTS,
  waterY: WATER_Y,
};

/**
 * Öffentliche Punkte der Karte (sichtbare Geometrie): Kioske, Tankstellen, Geldautomaten, Hallen,
 * Garagen, Wahrzeichen, Wachen, Crew-Spawns, Zellen. Geheimes (Extraction-Punkte, Kameras,
 * Container, Sperr-Stellen, Fahrplan) steht nur in den Server-Daten des Levels.
 */
export const PORT_SOLANO_MARKS = source.marks;

/** Darstellungs-Kacheln (Dateien unter chunks/4/ vom eigenen Ursprung). */
export { PORT_SOLANO_CHUNKS };

/** Pfade der Kacheln beim Client, relativ zum eigenen Ursprung. */
export const PORT_SOLANO_TILE_PATH = `tiles/${PORT_SOLANO_ID}/`;
export const PORT_SOLANO_CHUNK_PATH = `chunks/${PORT_SOLANO_ID}/`;
