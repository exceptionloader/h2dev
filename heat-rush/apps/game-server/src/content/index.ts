import { FOGTEST_SERVER } from './fogtest.server';
import { GRAYBOX_SERVER } from './graybox.server';
import { LOOP_SERVER } from './loop.server';
import { PORTSOLANO_SERVER } from './portsolano.server';
import type { ServerLevelDef } from './types';

export * from './loot';
export * from './types';
export { FOGTEST_SERVER } from './fogtest.server';
export { GRAYBOX_SERVER } from './graybox.server';
export {
  LOOP_SERVER,
  isLoopContent,
  type CameraDef,
  type CrimeTargetDef,
  type CrimeTypeDef,
  type ExtractionPointDef,
  type LootTypeDef,
  type LoopServerLevelDef,
} from './loop.server';

/**
 * Erst beim ersten Aufruf von serverLevelFor gebaut, nicht beim Laden: loop.server.ts importiert
 * diese Datei (serverContentFor). Lädt ein Einstieg loop.server.ts zuerst (etwa über
 * visibility/pvs.ts), läuft diese Datei, bevor LOOP_SERVER steht, und eine Map auf oberster
 * Ebene griffe in die TDZ.
 */
let serverLevels: ReadonlyMap<number, ServerLevelDef> | null = null;

function knownLevels(): ReadonlyMap<number, ServerLevelDef> {
  serverLevels ??= new Map<number, ServerLevelDef>([
    [GRAYBOX_SERVER.levelId, GRAYBOX_SERVER],
    [FOGTEST_SERVER.levelId, FOGTEST_SERVER],
    [LOOP_SERVER.levelId, LOOP_SERVER],
    [PORTSOLANO_SERVER.levelId, PORTSOLANO_SERVER],
  ]);
  return serverLevels;
}

/**
 * Server-Daten zu einem Level, für das Kioskviertel (Level 3) und Port Solano (Level 4) samt
 * Delikt-Zielen, Kameras und Extraction-Punkten, für Port Solano dazu Fahrspuren, Parkplätze und
 * Zellen. Server und PVS-Bake nehmen beide diese Funktion: Was der Bake als Objekte
 * kennt, kennt der Server genauso. Für ein Level ohne eigene Daten (Tests mit selbst gebauten
 * Leveln) gibt es keine Container und eine einzige Höhenlage.
 */
export function serverLevelFor(levelId: number, killY = -1000): ServerLevelDef {
  return (
    knownLevels().get(levelId) ?? {
      levelId,
      containers: [],
      pvsLayers: [{ name: 'ground', yMin: killY }],
    }
  );
}
