import { FOGTEST_SERVER } from './fogtest.server';
import { GRAYBOX_SERVER } from './graybox.server';
import type { ServerLevelDef } from './types';

export * from './loot';
export * from './types';
export { FOGTEST_SERVER } from './fogtest.server';
export { GRAYBOX_SERVER } from './graybox.server';

const SERVER_LEVELS: ReadonlyMap<number, ServerLevelDef> = new Map([
  [GRAYBOX_SERVER.levelId, GRAYBOX_SERVER],
  [FOGTEST_SERVER.levelId, FOGTEST_SERVER],
]);

/**
 * Server-Daten zu einem Level. Für ein Level ohne eigene Daten (Tests mit selbst gebauten
 * Leveln) gibt es keine Container und eine einzige Höhenlage.
 */
export function serverLevelFor(levelId: number, killY = -1000): ServerLevelDef {
  return (
    SERVER_LEVELS.get(levelId) ?? {
      levelId,
      containers: [],
      pvsLayers: [{ name: 'ground', yMin: killY }],
    }
  );
}
