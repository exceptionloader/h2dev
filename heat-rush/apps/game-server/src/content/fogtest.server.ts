import { CONTAINER_ID_BASE, FOGTEST_LEVEL } from '@heatrush/content';
import type { ContainerDef, ServerLevelDef } from './types';

/**
 * Server-Daten des Blockviertels: zwei Container in jedem der 16 inneren Häuser. Unten eine
 * Kasse an der Südwand, oben ein Tresor an der Nordwand.
 */
// Testlevel: Die Container von Port Solano stehen in portsolano.server.ts (erzeugt).
const containers: ContainerDef[] = [];
const YAW_NORTH = 0;
const YAW_SOUTH = 32768;
for (let j = 1; j <= 4; j++) {
  for (let i = 1; i <= 4; i++) {
    const cx = -160 + 64 * i;
    const cz = -160 + 64 * j;
    containers.push({
      id: CONTAINER_ID_BASE + containers.length,
      kind: 1,
      position: [cx - 10, 1, cz - 19.2],
      yaw: YAW_NORTH,
      table: 1,
    });
    containers.push({
      id: CONTAINER_ID_BASE + containers.length,
      kind: 4,
      position: [cx - 4, 4.5, cz + 19.2],
      yaw: YAW_SOUTH,
      table: 2,
    });
  }
}

export const FOGTEST_SERVER: ServerLevelDef = {
  levelId: FOGTEST_LEVEL.id,
  containers,
  // Straße und Erdgeschoss, Obergeschoss, Dach. Die Lagen beginnen knapp unter der Lauffläche.
  // Eine weitere Lage für die Flughöhe des Hubschraubers kommt mit M4.
  pvsLayers: [
    { name: 'ground', yMin: FOGTEST_LEVEL.killY },
    { name: 'upper', yMin: 3.3 },
    { name: 'roof', yMin: 6.8 },
  ],
};
