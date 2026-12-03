import type { SimWorld } from '@heatrush/sim';
import type { Limits } from '../limits';
import { InlineVisibility } from './inline';
import type { Pvs, VisibilityBackend } from './types';
import { WorkerVisibility } from './worker';

export { InlineVisibility, type InlineVisibilityOptions } from './inline';
export { BoxOccluders, REGION_A, REGION_B } from './occluders';
export {
  TARGET_POINTS,
  TargetPoint,
  VIEWPOINTS,
  Viewpoint,
  VisibilityPass,
  type PassCounters,
  type PassOptions,
} from './pass';
export { PvsMask, VIS_MASK_BYTES, VIS_MASK_ROW_BYTES, maskAllows } from './pvs-mask';
export { WorkerVisibility, type WorkerVisibilityOptions } from './worker';

export interface VisibilityOptions {
  /**
   * inline: Berechnung im Haupt-Thread, deterministisch (Tests mit createHarness()).
   * worker: Berechnung in einem worker_threads-Worker mit eigener SimWorld (Produktion).
   */
  mode: 'inline' | 'worker';
  /** Welt des Haupt-Threads. Die Fassung mit Worker baut sich ihre eigene aus sim.level. */
  sim: SimWorld;
  pvs: Pvs;
  limits: Limits;
  /**
   * Seit M5: Verzeichnis der Kacheln (ShardOptions/Config tilesDir). Der Worker lädt sie wie der
   * Haupt-Thread, sonst stünde in seiner Welt bei einem gekachelten Level keine Wand.
   */
  tilesDir?: string | null;
}

/**
 * Baut die Sichtbarkeitsberechnung für einen Shard (docs/design/M3.md 4.2). Einzige Stelle, an
 * der shard.ts und server.ts eine Fassung auswählen. Beide Fassungen rechnen denselben
 * Durchlauf (pass.ts).
 *
 * Die Fassung mit Worker startet ihren Thread sofort. Bis er rechnen kann, haben alle Zeilen
 * den Tick -1: Wer vorher Spieler einlässt, überträgt nach der Regel für einen ausgefallenen
 * Worker. Der Server wartet deshalb vor dem ersten Tick auf WorkerVisibility.ready().
 */
export function createVisibility(options: VisibilityOptions): VisibilityBackend {
  if (options.mode === 'worker') {
    return new WorkerVisibility({
      level: options.sim.level,
      tilesDir: options.tilesDir ?? null,
      pvs: options.pvs,
      limits: options.limits,
    });
  }
  return new InlineVisibility({ sim: options.sim, pvs: options.pvs, limits: options.limits });
}
