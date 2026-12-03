import { performance } from 'node:perf_hooks';
import type { BoxDef } from '@heatrush/content';
import type { SimWorld } from '@heatrush/sim';
import type { Limits } from '../limits';
import { VisibilityPass, type PassCounters } from './pass';
import { PvsMask } from './pvs-mask';
import { StatsWindow } from './stats';
import {
  VIS_SLOTS,
  type Pvs,
  type VisFrame,
  type VisRow,
  type VisStats,
  type VisibilityBackend,
} from './types';
import type { WorldTargetHost, WorldTargetWriter } from './world-targets';

export interface InlineVisibilityOptions {
  /** Die Welt des Haupt-Threads. Der Durchlauf liest sie nur. */
  sim: SimWorld;
  pvs: Pvs;
  limits: Limits;
  /**
   * Uhr für den Abbruch eines Durchlaufs (FogLimits.passAbortMs). Standard: keine, ein
   * Durchlauf rechnet immer zu Ende. So hängt kein Testergebnis an der Geschwindigkeit der
   * Maschine.
   */
  clock?: () => number;
  /** Nur Tests: false schaltet die Beweise ohne Strahl ab (siehe PassOptions.proofs). */
  proofs?: boolean;
  /** Seit M5: Quader der Kacheln einer Welt aus Kacheln (siehe PassOptions.tileBoxes). */
  tileBoxes?: readonly BoxDef[];
}

const EMPTY_ROW: VisRow = Object.freeze({ tick: -1, state: new Uint8Array(VIS_SLOTS) });

/**
 * Sichtbarkeitsberechnung im Haupt-Thread: submit() rechnet den Durchlauf sofort, row() liefert
 * danach den Stand dieses Ticks. Für Tests und die Entwicklung (VIS_WORKER=off). In Produktion
 * rechnet WorkerVisibility denselben Durchlauf in einem eigenen Thread, damit die Strahlen
 * nicht vom Zeitbudget des Ticks abgehen.
 */
export class InlineVisibility implements VisibilityBackend, WorldTargetHost {
  /** Der Durchlauf selbst, für Tests lesbar (Blickpunkte, Zähler). */
  readonly pass: VisibilityPass;
  private readonly mask: PvsMask;
  private readonly window = new StatsWindow();
  private readonly views: VisRow[] = [];
  private worldTargets: WorldTargetWriter | null = null;

  constructor(options: InlineVisibilityOptions) {
    this.pass = new VisibilityPass({
      sim: options.sim,
      fog: options.limits.fog,
      ownsWorld: false,
      ...(options.clock ? { clock: options.clock } : {}),
      ...(options.proofs === undefined ? {} : { proofs: options.proofs }),
      ...(options.tileBoxes === undefined ? {} : { tileBoxes: options.tileBoxes }),
    });
    this.mask = new PvsMask(options.pvs, options.sim.level);
    for (let slot = 0; slot < VIS_SLOTS; slot++) {
      const from = slot * VIS_SLOTS;
      this.views.push({ tick: -1, state: this.pass.rows.subarray(from, from + VIS_SLOTS) });
    }
  }

  setWorldTargetWriter(writer: WorldTargetWriter | null): void {
    this.worldTargets = writer;
  }

  submit(frame: VisFrame): void {
    // Die Welt-Ziele (Slots ab 80) kommen erst hier in den Frame: fillVisFrame kennt nur Figuren.
    this.worldTargets?.writeWorldTargets(frame);
    // Die Messung dient nur der Telemetrie, am Ergebnis ändert sie nichts.
    const started = performance.now();
    this.mask.update(frame);
    this.pass.run(frame, this.mask.bits);
    this.window.duration(performance.now() - started);
    this.window.absorb(this.pass.counters);
  }

  row(viewerSlot: number): VisRow {
    const view = this.views[viewerSlot];
    if (!view) return EMPTY_ROW;
    view.tick = this.pass.rowTick[viewerSlot]!;
    return view;
  }

  stats(): VisStats {
    return this.window.drain();
  }

  /** Stand der Zähler seit dem Bau, wie WorkerVisibility.passCounters(). Leert nichts. */
  passCounters(): Readonly<PassCounters> {
    return this.pass.counters;
  }

  dispose(): void {}
}
