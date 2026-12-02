export * from './level';
export * from './i18n';
export { GRAYBOX_LEVEL } from './graybox';
import { GRAYBOX_LEVEL } from './graybox';
import type { LevelDef } from './level';

const LEVELS: ReadonlyMap<number, LevelDef> = new Map([[GRAYBOX_LEVEL.id, GRAYBOX_LEVEL]]);

export function getLevel(id: number): LevelDef | undefined {
  return LEVELS.get(id);
}
