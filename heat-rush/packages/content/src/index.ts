export * from './level';
export * from './i18n';
export * from './catalog';
export { GRAYBOX_LEVEL } from './graybox';
export { FOGTEST_LEVEL, FOGTEST_MARKS } from './fogtest';
import { FOGTEST_LEVEL } from './fogtest';
import { GRAYBOX_LEVEL } from './graybox';
import type { LevelDef } from './level';

const LEVELS: ReadonlyMap<number, LevelDef> = new Map([
  [GRAYBOX_LEVEL.id, GRAYBOX_LEVEL],
  [FOGTEST_LEVEL.id, FOGTEST_LEVEL],
]);

export function getLevel(id: number): LevelDef | undefined {
  return LEVELS.get(id);
}
