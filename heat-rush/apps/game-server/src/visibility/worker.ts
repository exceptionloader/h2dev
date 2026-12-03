import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';
import { Worker } from 'node:worker_threads';
import type { LevelDef } from '@heatrush/content';
import type { Limits } from '../limits';
import type { PassCounters } from './pass';
import { exportPvs, type PvsTransfer } from './pvs';
import { PvsMask } from './pvs-mask';
import {
  SharedFrame,
  SharedResults,
  WorkerControl,
  type ResultSink,
  type VisibilityWorkerData,
} from './shared';
import { StatsWindow, emptyPassCounters, resetPassCounters } from './stats';
import {
  VIS_SLOTS,
  type Pvs,
  type VisFrame,
  type VisRow,
  type VisStats,
  type VisibilityBackend,
} from './types';
import type { WorldTargetHost, WorldTargetWriter } from './world-targets';

export interface WorkerVisibilityOptions {
  /** Level, aus dem sich der Worker seine eigene SimWorld baut. */
  level: LevelDef;
  /** Seit M5: Kacheln eines gekachelten Levels (wie createLevelWorld im Haupt-Thread). */
  tilesDir?: string | null;
  pvs: Pvs;
  limits: Limits;
  /** Nur Tests: anderer Einstiegspunkt des Workers (z. B. die gebaute Datei aus dist/). */
  entry?: URL;
  /** Nur Tests: schaltet failForTest() und stallForTest() frei. */
  testHooks?: boolean;
}

/**
 * Ein Worker braucht zum Starten Zeit (WebAssembly laden, Level aufbauen, in der Entwicklung
 * dazu den TypeScript-Lader). So viele Ticks darf das dauern, bevor er als ausgefallen gilt.
 */
const BOOT_TICKS = 600;

const EMPTY_ROW: VisRow = Object.freeze({ tick: -1, state: new Uint8Array(VIS_SLOTS) });

interface Entry {
  url: URL;
  execArgv: string[];
}

/**
 * Wo der Code des Workers liegt. Gebaut (tsup, dist/main.js) ist es die Nachbardatei
 * visibility-worker.js. Aus dem Quelltext (Entwicklung mit tsx, Tests mit vitest) ist es
 * worker-main.ts, und der Worker braucht denselben TypeScript-Lader wie der Haupt-Thread.
 */
function defaultEntry(): Entry {
  const here = import.meta.url;
  if (!here.endsWith('.ts')) {
    return { url: new URL('./visibility-worker.js', here), execArgv: process.execArgv };
  }
  const execArgv = [...process.execArgv];
  // Unter tsx erbt der Worker den Lader über execArgv. Unter vitest läuft der Haupt-Thread
  // durch Vite, der Worker aber als nacktes Node: Dort muss tsx eigens dazu.
  if (!execArgv.some((arg) => arg.includes('tsx'))) {
    const require = createRequire(here);
    execArgv.push('--import', pathToFileURL(require.resolve('tsx')).href);
  }
  return { url: new URL('./worker-main.ts', here), execArgv };
}

/**
 * Sichtbarkeitsberechnung in einem eigenen Thread (Produktion, Lasttest). Der Haupt-Thread
 * schreibt pro Tick einen Frame in einen gemeinsamen Puffer und liest die letzten fertigen
 * Zeilen aus einem zweiten. Er wartet nie auf den Worker: Die Zeilen sind dadurch mindestens
 * einen Tick alt, VisRow.tick sagt es.
 *
 * Fehler heißen "sichtbar" (Prompt 8.4 Regel 2): Wirft der Worker oder liefert er
 * FogLimits.workerDownTicks lang nichts, bleiben die Zeilen mit ihrem alten Tick stehen. Daran
 * erkennt interest den Ausfall und überträgt großzügig. Diese Klasse startet den Worker neu und
 * zählt das (VisStats.workerRestarts).
 */
export class WorkerVisibility implements VisibilityBackend, WorldTargetHost {
  private readonly options: WorkerVisibilityOptions;
  private readonly entry: Entry;
  private readonly transfer: PvsTransfer | null;
  /** Nur wenn sich die Tabelle nicht übergeben lässt: Vorauswahl im Haupt-Thread. */
  private readonly mask: PvsMask | null;
  private readonly window = new StatsWindow();
  private readonly rows = new Uint8Array(VIS_SLOTS * VIS_SLOTS);
  private readonly rowTick = new Int32Array(VIS_SLOTS).fill(-1);
  private readonly views: VisRow[] = [];
  private readonly counters: PassCounters = emptyPassCounters();
  private readonly sink: ResultSink;
  private worldTargets: WorldTargetWriter | null = null;

  private worker: Worker | null = null;
  private shared = new SharedFrame();
  private results = new SharedResults();
  private generation = 0;
  private isReady = false;
  private failed = false;
  private disposed = false;
  private lastError: unknown = null;
  private readyPromise: Promise<void> = Promise.resolve();
  private exitPromise: Promise<void> = Promise.resolve();
  /** Zahl der Aufrufe von submit(): die Uhr dieser Klasse, ein Schritt pro Tick. */
  private submits = 0;
  private spawnedAt = 0;
  private progressAt = 0;

  constructor(options: WorkerVisibilityOptions) {
    this.options = options;
    this.entry = options.entry
      ? { url: options.entry, execArgv: process.execArgv }
      : defaultEntry();
    let transfer: PvsTransfer | null = null;
    try {
      transfer = exportPvs(options.pvs);
    } catch {
      // Eine fremde Tabelle (Tests) lässt sich nicht übergeben.
    }
    this.transfer = transfer;
    this.mask = transfer ? null : new PvsMask(options.pvs, options.level);
    for (let slot = 0; slot < VIS_SLOTS; slot++) {
      const from = slot * VIS_SLOTS;
      this.views.push({ tick: -1, state: this.rows.subarray(from, from + VIS_SLOTS) });
    }
    const window = this.window;
    this.sink = {
      rows: this.rows,
      rowTick: this.rowTick,
      counters: this.counters,
      duration: (ms) => window.duration(ms),
    };
    this.spawn();
  }

  /**
   * Wird erfüllt, sobald der aktuelle Worker rechnen kann, und abgelehnt, wenn er vorher
   * ausfällt. Der Server wartet beim Start darauf: Ohne Worker startet er in Produktion nicht.
   */
  ready(): Promise<void> {
    return this.readyPromise;
  }

  /** Der letzte Fehler eines Workers, für die Meldung beim Start und für Tests. */
  get error(): unknown {
    return this.lastError;
  }

  setWorldTargetWriter(writer: WorldTargetWriter | null): void {
    this.worldTargets = writer;
  }

  submit(frame: VisFrame): void {
    if (this.disposed) return;
    // Die Welt-Ziele (Slots ab 80) kommen erst hier in den Frame: fillVisFrame kennt nur Figuren.
    this.worldTargets?.writeWorldTargets(frame);
    // Gezählt werden die Aufrufe, nicht frame.tick: Es gibt genau einen pro Tick, und die
    // Überwachung des Workers soll an nichts hängen, was im Frame steht.
    const now = ++this.submits;
    this.pull(now);

    const fog = this.options.limits.fog;
    const silent = this.isReady
      ? now - this.progressAt > fog.workerDownTicks
      : now - this.spawnedAt > BOOT_TICKS;
    // Zwischen zwei Starts liegt mindestens die Ausfall-Frist: Ein Worker, der sofort wieder
    // stirbt, soll den Haupt-Thread nicht in jedem Tick einen neuen bauen lassen.
    if ((this.failed || silent) && now - this.spawnedAt >= fog.workerDownTicks) {
      this.window.restart();
      this.spawn();
      this.spawnedAt = now;
      this.progressAt = now;
    }

    if (this.mask) this.mask.update(frame);
    this.shared.write(frame, this.mask ? this.mask.bits : null);
  }

  row(viewerSlot: number): VisRow {
    const view = this.views[viewerSlot];
    if (!view) return EMPTY_ROW;
    view.tick = this.rowTick[viewerSlot]!;
    return view;
  }

  stats(): VisStats {
    return this.window.drain();
  }

  /**
   * Stand der Zähler seit dem Start des laufenden Workers (ein Neustart beginnt bei null), wie
   * ihn der Haupt-Thread zuletzt übernommen hat. Anders als stats() leert der Aufruf nichts.
   * overBudget zählt Durchläufe, die Paare offen ließen, deferredPairs die Paare selbst.
   */
  passCounters(): Readonly<PassCounters> {
    return this.counters;
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.generation++;
    this.shared.control(WorkerControl.Quit);
    const worker = this.worker;
    this.worker = null;
    if (worker) void worker.terminate();
  }

  /** Wird erfüllt, wenn der Thread des zuletzt gestarteten Workers beendet ist (Tests). */
  closed(): Promise<void> {
    return this.exitPromise;
  }

  /**
   * Nur Tests: wartet, bis der Worker den zuletzt übergebenen Frame gerechnet hat, und
   * übernimmt dessen Zeilen. So lassen sich Worker und InlineVisibility Tick für Tick
   * vergleichen. Der Server ruft das nie auf: Er wartet nicht auf den Worker.
   *
   * @returns false: Bis zum Ablauf der Frist kam nichts.
   */
  async settle(timeoutMs = 10_000): Promise<boolean> {
    const deadline = Date.now() + timeoutMs;
    const shared = this.shared;
    const results = this.results;
    const frame = shared.frameNumber();
    for (;;) {
      if (this.disposed || shared !== this.shared) return false;
      if (frame > 0 && results.lastFrame() === frame) {
        this.pull(this.submits);
        return true;
      }
      if (Date.now() > deadline) return false;
      await new Promise((resolve) => setTimeout(resolve, 1));
    }
  }

  /** Nur Tests (testHooks): Der Worker wirft beim nächsten Schleifendurchgang eine Ausnahme. */
  failForTest(): void {
    this.shared.control(WorkerControl.Fail);
  }

  /** Nur Tests (testHooks): Der Worker lebt weiter, rechnet aber nichts mehr. */
  stallForTest(): void {
    this.shared.control(WorkerControl.Stall);
  }

  /** Übernimmt fertige Zeilen und Kennzahlen aus dem Ergebnis-Puffer. */
  private pull(now: number): void {
    if (this.results.pull(this.sink)) {
      this.progressAt = now;
      this.window.absorb(this.counters);
    }
  }

  /**
   * Startet einen Worker mit frischen Puffern. Ein alter Worker könnte beim Beenden noch
   * schreiben: Seine Puffer liest danach niemand mehr. Die zuletzt übernommenen Zeilen bleiben
   * mit ihrem alten Tick stehen, bis der neue Worker liefert.
   */
  private spawn(): void {
    const old = this.worker;
    if (old) void old.terminate();
    const generation = ++this.generation;
    this.shared = new SharedFrame();
    this.results = new SharedResults();
    this.isReady = false;
    this.failed = false;
    this.window.rebase();
    resetPassCounters(this.counters);

    const data: VisibilityWorkerData = {
      frame: this.shared.buffer,
      result: this.results.buffer,
      level: this.options.level,
      tilesDir: this.options.tilesDir ?? null,
      fog: this.options.limits.fog,
      pvs: this.transfer,
      testHooks: this.options.testHooks === true,
    };
    const worker = new Worker(this.entry.url, {
      workerData: data,
      execArgv: this.entry.execArgv,
      name: 'visibility',
    });
    // Ein vergessener Worker hält den Prozess nicht am Leben.
    worker.unref();
    this.worker = worker;

    let resolveReady: () => void = () => {};
    let rejectReady: (error: unknown) => void = () => {};
    this.readyPromise = new Promise<void>((resolve, reject) => {
      resolveReady = resolve;
      rejectReady = reject;
    });
    // Niemand muss auf ready() warten: Ein Ausfall wird ohnehin über failed behandelt.
    this.readyPromise.catch(() => {});
    // Ein Promise entscheidet sich nur einmal: Spätere Aufrufe bleiben ohne Wirkung.
    const finish = (error: unknown): void => {
      if (error === null) resolveReady();
      else rejectReady(error);
    };
    this.exitPromise = new Promise<void>((resolve) => {
      worker.once('exit', () => resolve());
    });

    worker.on('message', (message: unknown) => {
      if (generation !== this.generation) return;
      if ((message as { type?: unknown } | null)?.type === 'ready') {
        this.isReady = true;
        // Die Frist für "liefert nichts" beginnt erst, wenn der Worker rechnen kann.
        this.progressAt = this.submits;
        finish(null);
      }
    });
    worker.on('error', (error) => {
      if (generation !== this.generation) return;
      this.failed = true;
      this.lastError = error;
      finish(error);
    });
    worker.on('exit', () => {
      if (generation !== this.generation) return;
      this.failed = true;
      finish(this.lastError ?? new Error('Der Sichtbarkeits-Worker hat sich beendet'));
    });
  }
}
