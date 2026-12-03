import { measureVehicleSubstep, runSequence, type VehicleTiming } from './sequence';

declare global {
  interface Window {
    heatrushDeterminism?: (ticks: number) => Promise<string[]>;
    heatrushVehicleTiming?: (ticks: number) => Promise<VehicleTiming>;
  }
}

window.heatrushDeterminism = (ticks) => runSequence(ticks);
window.heatrushVehicleTiming = (ticks) => measureVehicleSubstep(ticks);
