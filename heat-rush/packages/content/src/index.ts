export * from './level';
export * from './i18n';
export * from './catalog';
export { GRAYBOX_LEVEL } from './graybox';
export { FOGTEST_LEVEL, FOGTEST_MARKS } from './fogtest';
export { LOOP_LEVEL, LOOP_MARKS } from './loop';
import { FOGTEST_LEVEL } from './fogtest';
import { GRAYBOX_LEVEL } from './graybox';
import type { LevelDef } from './level';
import { LOOP_LEVEL } from './loop';

const LEVELS: ReadonlyMap<number, LevelDef> = new Map([
  [GRAYBOX_LEVEL.id, GRAYBOX_LEVEL],
  [FOGTEST_LEVEL.id, FOGTEST_LEVEL],
  [LOOP_LEVEL.id, LOOP_LEVEL],
]);

export function getLevel(id: number): LevelDef | undefined {
  return LEVELS.get(id);
}
