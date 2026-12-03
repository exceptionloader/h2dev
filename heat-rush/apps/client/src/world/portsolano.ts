/*
 * Öffentliche Daten von Port Solano (Level 4) für den Client. Die Quelle ist '@heatrush/content';
 * diese Datei hält nur die Namen fest, die Szene, Messszene und main.ts importieren, damit sie
 * nicht an die Struktur des Pakets gebunden sind. Server-Daten (Fahrspuren, Sperr-Stellen) liegen
 * nie im Paket und damit nie im Client.
 */
import { getLevel, type LevelDef } from '@heatrush/content';

export {
  MAP_MATERIALS,
  PORT_SOLANO,
  PORT_SOLANO_CHUNKS,
  PORT_SOLANO_CHUNK_PATH,
  PORT_SOLANO_MARKS,
  PORT_SOLANO_TILE_PATH,
  RENDER_LODS,
  RENDER_LOD_RANGES,
  decodeRenderChunk,
} from '@heatrush/content';
export type {
  ChunkRef,
  GarageMark,
  LandmarkMark,
  MapMarks,
  RenderChunk,
  RenderChunkGroup,
  StationMark,
} from '@heatrush/content';

/** Level-Daten zu einer Nummer. getLevel kennt Port Solano inzwischen selbst. */
export function extraLevel(id: number): LevelDef | undefined {
  return getLevel(id);
}
