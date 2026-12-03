/**
 * Der Teil des Game-Servers, den der Bake braucht: Format und Raster der Tabelle und die
 * Server-Daten der Level (Höhenlagen, Container, Delikt-Ziele).
 *
 * Bewusst über relative Pfade und nicht über das Paket @heatrush/game-server: Dessen Einstieg
 * lädt den ganzen Server samt WebSocket-Schicht, und das in jedem Worker des Bakes.
 */
export {
  BakedPvs,
  PVS_HASH_BYTES,
  PVS_RADIUS,
  decodePvs,
  encodePvs,
  pvsCellCount,
  pvsGridFor,
  pvsLevelHash,
  pvsRowBytes,
  pvsWindowBit,
  type PvsGrid,
  type PvsTable,
} from '../../../apps/game-server/src/visibility/pvs';
export {
  isLoopContent,
  serverLevelFor,
  type ServerLevelDef,
} from '../../../apps/game-server/src/content/index';
