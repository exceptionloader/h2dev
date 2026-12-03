import { GRAYBOX_LEVEL } from '@heatrush/content';
import type { ServerLevelDef } from './types';

/** Das Graybox-Gelände hat keine Container und nur eine Höhenlage. */
export const GRAYBOX_SERVER: ServerLevelDef = {
  levelId: GRAYBOX_LEVEL.id,
  containers: [],
  pvsLayers: [{ name: 'ground', yMin: GRAYBOX_LEVEL.killY }],
};
