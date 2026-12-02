import { runSequence } from './sequence';

declare global {
  interface Window {
    heatrushDeterminism?: (ticks: number) => Promise<string[]>;
  }
}

window.heatrushDeterminism = (ticks) => runSequence(ticks);
