/**
 * Die zwei gemeinsamen Puffer zwischen Haupt-Thread und Sichtbarkeits-Worker (docs/design/M3.md
 * 4.2, Prompt Kapitel 10): Eingangsdaten hin, Zeilen und Kennzahlen zurück. Kein Thread wartet
 * je auf den anderen. Jeder Puffer hat einen Sequenzzähler: Der Schreiber macht ihn vor dem
 * Schreiben ungerade und danach wieder gerade, der Leser verwirft seine Kopie, wenn sich der
 * Zähler währenddessen bewegt hat.
 *
 * In den Puffern stehen nur Zahlen, die der Haupt-Thread selbst gerechnet hat. Nichts davon
 * stammt unmittelbar von einem Client.
 *
 * NUR SERVERSEITIG.
 */
import type { LevelDef } from '@heatrush/content';
import type { FogLimits } from '../limits';
import type { PassCounters } from './pass';
import type { PvsTransfer } from './pvs';
import { VIS_MASK_BYTES } from './pvs-mask';
import { DURATION_WINDOW } from './stats';
import { VIS_OCCLUDER_BYTES, VIS_SLOTS, type VisFrame } from './types';

const HEADER_INTS = 8;
const HEADER_BYTES = HEADER_INTS * 4;

/** Kopf des Frame-Puffers (Int32). */
const FrameHeader = {
  Sequence: 0,
  /** Zählt jeden Frame und jede Anweisung. Der Worker schläft auf diesem Wert. */
  Wake: 1,
  Control: 2,
  Tick: 3,
  Env: 4,
  Count: 5,
  OccluderRevision: 6,
  /**
   * Bit 0: Die Vorauswahl durch das PVS steht mit im Puffer (der Worker hat keine eigene
   * Tabelle). Darüber: Zähler der geschriebenen Frames.
   */
  Frames: 7,
} as const;

/** Anweisungen des Haupt-Threads an den Worker. */
export const WorkerControl = {
  Run: 0,
  /** Der Worker beendet seine Schleife. */
  Quit: 1,
  /** Nur mit testHooks: Der Worker wirft eine Ausnahme. */
  Fail: 2,
  /** Nur mit testHooks: Der Worker rechnet nichts mehr, lebt aber weiter. */
  Stall: 3,
} as const;
export type WorkerControl = (typeof WorkerControl)[keyof typeof WorkerControl];

// Der Frame liegt als Felder gleicher Art hintereinander (seit M5 384 Slots zu 50 Byte
// Nutzdaten): So lässt er sich mit set() in einem Stück kopieren.
const FLOAT_BYTES = VIS_SLOTS * 4;
const SHORT_BYTES = VIS_SLOTS * 2;
const OFFSET_X = HEADER_BYTES;
const OFFSET_Y = OFFSET_X + FLOAT_BYTES;
const OFFSET_Z = OFFSET_Y + FLOAT_BYTES;
const OFFSET_REACH = OFFSET_Z + FLOAT_BYTES;
const OFFSET_RANGE = OFFSET_REACH + FLOAT_BYTES;
const OFFSET_QX = OFFSET_RANGE + FLOAT_BYTES;
const OFFSET_QY = OFFSET_QX + FLOAT_BYTES;
const OFFSET_QZ = OFFSET_QY + FLOAT_BYTES;
const OFFSET_QW = OFFSET_QZ + FLOAT_BYTES;
const OFFSET_SPEED = OFFSET_QW + FLOAT_BYTES;
const OFFSET_YAW = OFFSET_SPEED + FLOAT_BYTES;
const OFFSET_PITCH = OFFSET_YAW + SHORT_BYTES;
const OFFSET_HIDE = OFFSET_PITCH + SHORT_BYTES;
const OFFSET_VEHICLE = OFFSET_HIDE + SHORT_BYTES;
const OFFSET_FLAGS = OFFSET_VEHICLE + SHORT_BYTES;
const OFFSET_MODEL = OFFSET_FLAGS + VIS_SLOTS;
const OFFSET_OCCLUDERS = OFFSET_MODEL + VIS_SLOTS;
const OFFSET_MASK = OFFSET_OCCLUDERS + VIS_OCCLUDER_BYTES;
export const FRAME_BUFFER_BYTES = OFFSET_MASK + VIS_MASK_BYTES;

/** Felder des Frames seit M5 (Fahrzeuge): Lage, Tempo, Modell, Fahrzeug eines Insassen. */
function copyVehicleFields(target: VisFrame, source: VisFrame): void {
  target.qx.set(source.qx);
  target.qy.set(source.qy);
  target.qz.set(source.qz);
  target.qw.set(source.qw);
  target.speed.set(source.speed);
  target.vehicleSlot.set(source.vehicleSlot);
  target.model.set(source.model);
}

/** So oft versucht der Haupt-Thread eine saubere Kopie, bevor er beim alten Stand bleibt. */
const READ_ATTEMPTS = 8;

/** Der Frame-Puffer: Der Haupt-Thread schreibt, der Worker liest. */
export class SharedFrame {
  readonly buffer: SharedArrayBuffer;
  private readonly header: Int32Array;
  private readonly frame: VisFrame;
  private readonly mask: Uint8Array;
  private written = 0;
  /** Worker: Nummer des Frames, den read() zuletzt geliefert hat. 0: noch keiner. */
  readNumber = 0;

  constructor(buffer: SharedArrayBuffer = new SharedArrayBuffer(FRAME_BUFFER_BYTES)) {
    if (buffer.byteLength !== FRAME_BUFFER_BYTES) {
      throw new Error('Frame-Puffer hat die falsche Größe');
    }
    this.buffer = buffer;
    this.header = new Int32Array(buffer, 0, HEADER_INTS);
    this.frame = {
      tick: 0,
      env: 0,
      count: 0,
      occluderRevision: 0,
      x: new Float32Array(buffer, OFFSET_X, VIS_SLOTS),
      y: new Float32Array(buffer, OFFSET_Y, VIS_SLOTS),
      z: new Float32Array(buffer, OFFSET_Z, VIS_SLOTS),
      reach: new Float32Array(buffer, OFFSET_REACH, VIS_SLOTS),
      viewRange: new Float32Array(buffer, OFFSET_RANGE, VIS_SLOTS),
      yaw: new Uint16Array(buffer, OFFSET_YAW, VIS_SLOTS),
      pitch: new Int16Array(buffer, OFFSET_PITCH, VIS_SLOTS),
      hideSpot: new Uint16Array(buffer, OFFSET_HIDE, VIS_SLOTS),
      qx: new Float32Array(buffer, OFFSET_QX, VIS_SLOTS),
      qy: new Float32Array(buffer, OFFSET_QY, VIS_SLOTS),
      qz: new Float32Array(buffer, OFFSET_QZ, VIS_SLOTS),
      qw: new Float32Array(buffer, OFFSET_QW, VIS_SLOTS),
      speed: new Float32Array(buffer, OFFSET_SPEED, VIS_SLOTS),
      vehicleSlot: new Uint16Array(buffer, OFFSET_VEHICLE, VIS_SLOTS),
      model: new Uint8Array(buffer, OFFSET_MODEL, VIS_SLOTS),
      flags: new Uint8Array(buffer, OFFSET_FLAGS, VIS_SLOTS),
      occluders: new Uint8Array(buffer, OFFSET_OCCLUDERS, VIS_OCCLUDER_BYTES),
    };
    this.mask = new Uint8Array(buffer, OFFSET_MASK, VIS_MASK_BYTES);
  }

  /**
   * Haupt-Thread: schreibt einen Frame und weckt den Worker. Wartet nie.
   *
   * @param mask Vorauswahl durch das PVS, oder null, wenn der Worker die Tabelle selbst hat
   */
  write(source: VisFrame, mask: Uint8Array | null): void {
    const header = this.header;
    const target = this.frame;
    Atomics.add(header, FrameHeader.Sequence, 1);
    Atomics.store(header, FrameHeader.Tick, source.tick | 0);
    Atomics.store(header, FrameHeader.Env, source.env | 0);
    Atomics.store(header, FrameHeader.Count, source.count | 0);
    Atomics.store(header, FrameHeader.OccluderRevision, source.occluderRevision | 0);
    this.written = (this.written + 1) & 0x3fffffff;
    Atomics.store(header, FrameHeader.Frames, (this.written << 1) | (mask ? 1 : 0));
    target.x.set(source.x);
    target.y.set(source.y);
    target.z.set(source.z);
    target.reach.set(source.reach);
    target.viewRange.set(source.viewRange);
    target.yaw.set(source.yaw);
    target.pitch.set(source.pitch);
    target.hideSpot.set(source.hideSpot);
    copyVehicleFields(target, source);
    target.flags.set(source.flags);
    target.occluders.set(source.occluders);
    if (mask) this.mask.set(mask);
    Atomics.add(header, FrameHeader.Sequence, 1);
    Atomics.add(header, FrameHeader.Wake, 1);
    Atomics.notify(header, FrameHeader.Wake);
  }

  /** Haupt-Thread: Anweisung an den Worker. Weckt ihn, falls er schläft. */
  control(value: WorkerControl): void {
    Atomics.store(this.header, FrameHeader.Control, value);
    Atomics.add(this.header, FrameHeader.Wake, 1);
    Atomics.notify(this.header, FrameHeader.Wake);
  }

  /** Worker: aktuelle Anweisung. */
  currentControl(): number {
    return Atomics.load(this.header, FrameHeader.Control);
  }

  /** Worker: Zähler der Frames und Anweisungen, für sleep(). */
  wakeCount(): number {
    return Atomics.load(this.header, FrameHeader.Wake);
  }

  /** Nummer des zuletzt geschriebenen Frames. 0: noch keiner. */
  frameNumber(): number {
    return Atomics.load(this.header, FrameHeader.Frames) >> 1;
  }

  /** Worker: schläft, bis sich der Zähler bewegt, höchstens timeoutMs. Nie im Haupt-Thread. */
  sleep(seenWake: number, timeoutMs: number): void {
    Atomics.wait(this.header, FrameHeader.Wake, seenWake, timeoutMs);
  }

  /**
   * Worker: kopiert den neuesten Frame in seine eigenen Felder.
   *
   * @returns true: Der Haupt-Thread hat die Vorauswahl mitgeliefert, mask ist gefüllt.
   */
  read(target: VisFrame, mask: Uint8Array): boolean {
    const header = this.header;
    const source = this.frame;
    for (;;) {
      const before = Atomics.load(header, FrameHeader.Sequence);
      if ((before & 1) === 1) {
        // Der Haupt-Thread schreibt gerade. Das dauert Mikrosekunden.
        Atomics.wait(header, FrameHeader.Sequence, before, 1);
        continue;
      }
      target.tick = Atomics.load(header, FrameHeader.Tick);
      target.env = Atomics.load(header, FrameHeader.Env);
      target.count = Atomics.load(header, FrameHeader.Count);
      target.occluderRevision = Atomics.load(header, FrameHeader.OccluderRevision);
      const frames = Atomics.load(header, FrameHeader.Frames);
      const hasMask = (frames & 1) === 1;
      target.x.set(source.x);
      target.y.set(source.y);
      target.z.set(source.z);
      target.reach.set(source.reach);
      target.viewRange.set(source.viewRange);
      target.yaw.set(source.yaw);
      target.pitch.set(source.pitch);
      target.hideSpot.set(source.hideSpot);
      copyVehicleFields(target, source);
      target.flags.set(source.flags);
      target.occluders.set(source.occluders);
      if (hasMask) mask.set(this.mask);
      if (Atomics.load(header, FrameHeader.Sequence) === before) {
        this.readNumber = frames >> 1;
        return hasMask;
      }
    }
  }
}

/** Kopf des Ergebnis-Puffers (Int32). */
const ResultHeader = {
  Sequence: 0,
  /** Zählt jeden veröffentlichten Durchlauf. */
  Passes: 1,
  /** Tick des Frames, aus dem der letzte Durchlauf gerechnet wurde. */
  Tick: 2,
  /** Zählt jede geschriebene Dauer (Stelle im Ring: Wert modulo DURATION_WINDOW). */
  Durations: 3,
  /** Nummer des Frames (SharedFrame.frameNumber), aus dem der letzte Durchlauf stammt. */
  Frame: 4,
} as const;

const COUNTER_FIELDS = 8;
const OFFSET_COUNTERS = HEADER_BYTES;
const OFFSET_ROW_TICK = OFFSET_COUNTERS + COUNTER_FIELDS * 8;
const OFFSET_DURATIONS = OFFSET_ROW_TICK + VIS_SLOTS * 4;
const OFFSET_ROWS = OFFSET_DURATIONS + DURATION_WINDOW * 4;
export const RESULT_BUFFER_BYTES = OFFSET_ROWS + VIS_SLOTS * VIS_SLOTS;

/** Was der Haupt-Thread aus dem Ergebnis-Puffer übernimmt. */
export interface ResultSink {
  rows: Uint8Array;
  rowTick: Int32Array;
  counters: PassCounters;
  /** Wird für jede neue Dauer aufgerufen. */
  duration(ms: number): void;
}

/** Der Ergebnis-Puffer: Der Worker schreibt, der Haupt-Thread liest. */
export class SharedResults {
  readonly buffer: SharedArrayBuffer;
  private readonly header: Int32Array;
  private readonly counters: Float64Array;
  private readonly rowTick: Int32Array;
  private readonly durations: Float32Array;
  private readonly rows: Uint8Array;
  private seenPasses = 0;
  private seenDurations = 0;

  constructor(buffer: SharedArrayBuffer = new SharedArrayBuffer(RESULT_BUFFER_BYTES)) {
    if (buffer.byteLength !== RESULT_BUFFER_BYTES) {
      throw new Error('Ergebnis-Puffer hat die falsche Größe');
    }
    this.buffer = buffer;
    this.header = new Int32Array(buffer, 0, HEADER_INTS);
    this.counters = new Float64Array(buffer, OFFSET_COUNTERS, COUNTER_FIELDS);
    this.rowTick = new Int32Array(buffer, OFFSET_ROW_TICK, VIS_SLOTS);
    this.durations = new Float32Array(buffer, OFFSET_DURATIONS, DURATION_WINDOW);
    this.rows = new Uint8Array(buffer, OFFSET_ROWS, VIS_SLOTS * VIS_SLOTS);
  }

  /** Worker: veröffentlicht den Stand nach einem Durchlauf. */
  publish(
    frameNumber: number,
    tick: number,
    rows: Uint8Array,
    rowTick: Int32Array,
    counters: PassCounters,
    durationMs: number,
  ): void {
    const header = this.header;
    Atomics.add(header, ResultHeader.Sequence, 1);
    this.rows.set(rows);
    this.rowTick.set(rowTick);
    this.counters[0] = counters.passes;
    this.counters[1] = counters.rays;
    this.counters[2] = counters.deferredPairs;
    this.counters[3] = counters.fallbacks;
    this.counters[4] = counters.invalidPairs;
    this.counters[5] = counters.overBudget;
    this.counters[6] = counters.aborted;
    const written = Atomics.load(header, ResultHeader.Durations);
    this.durations[written % DURATION_WINDOW] = durationMs;
    Atomics.store(header, ResultHeader.Durations, (written + 1) | 0);
    Atomics.store(header, ResultHeader.Tick, tick | 0);
    Atomics.store(header, ResultHeader.Frame, frameNumber);
    Atomics.add(header, ResultHeader.Passes, 1);
    Atomics.add(header, ResultHeader.Sequence, 1);
  }

  /** Zahl der veröffentlichten Durchläufe. */
  passCount(): number {
    return Atomics.load(this.header, ResultHeader.Passes);
  }

  /** Tick des Frames, aus dem der letzte veröffentlichte Durchlauf gerechnet wurde. */
  lastTick(): number {
    return Atomics.load(this.header, ResultHeader.Tick);
  }

  /** Nummer des Frames, aus dem der letzte veröffentlichte Durchlauf gerechnet wurde. */
  lastFrame(): number {
    return Atomics.load(this.header, ResultHeader.Frame);
  }

  /**
   * Haupt-Thread: übernimmt den neuesten Stand, falls es einen gibt. Wartet nie: Schreibt der
   * Worker gerade, bleibt es nach wenigen Versuchen beim alten Stand bis zum nächsten Tick.
   *
   * @returns true: Seit dem letzten Aufruf ist mindestens ein Durchlauf dazugekommen.
   */
  pull(sink: ResultSink): boolean {
    const header = this.header;
    if (Atomics.load(header, ResultHeader.Passes) === this.seenPasses) return false;
    for (let attempt = 0; attempt < READ_ATTEMPTS; attempt++) {
      const before = Atomics.load(header, ResultHeader.Sequence);
      if ((before & 1) === 1) continue;
      const passes = Atomics.load(header, ResultHeader.Passes);
      const durations = Atomics.load(header, ResultHeader.Durations);
      sink.rows.set(this.rows);
      sink.rowTick.set(this.rowTick);
      const p = this.counters[0]!;
      const r = this.counters[1]!;
      const b = this.counters[2]!;
      const f = this.counters[3]!;
      const i = this.counters[4]!;
      const o = this.counters[5]!;
      const a = this.counters[6]!;
      // Dauern erst nach dem Vergleich übernehmen: Sie dürfen nicht doppelt gezählt werden.
      if (Atomics.load(header, ResultHeader.Sequence) !== before) continue;
      sink.counters.passes = p;
      sink.counters.rays = r;
      sink.counters.deferredPairs = b;
      sink.counters.fallbacks = f;
      sink.counters.invalidPairs = i;
      sink.counters.overBudget = o;
      sink.counters.aborted = a;
      // Ältere als ein Fenster sind überschrieben. Der Ring kann sich inzwischen weiterdrehen:
      // Dann steht hier eine neuere Dauer an der Stelle einer älteren, für die Verteilung ist
      // das unerheblich.
      let from = this.seenDurations;
      if (durations - from > DURATION_WINDOW) from = durations - DURATION_WINDOW;
      for (let index = from; index < durations; index++) {
        sink.duration(this.durations[index % DURATION_WINDOW]!);
      }
      this.seenDurations = durations;
      this.seenPasses = passes;
      return true;
    }
    return false;
  }
}

/** Was der Worker beim Start bekommt (workerData). Alles davon lässt sich strukturiert klonen. */
export interface VisibilityWorkerData {
  frame: SharedArrayBuffer;
  result: SharedArrayBuffer;
  /** Level der SimWorld, die der Worker sich baut. */
  level: LevelDef;
  /**
   * Seit M5: Verzeichnis der Kacheln eines gekachelten Levels (level.tiled), wie beim Haupt-Thread
   * (world/tiles.ts). null: Das Level hat keine Kacheln.
   */
  tilesDir: string | null;
  fog: FogLimits;
  /**
   * Die PVS-Tabelle (bei der gebackenen Fassung ein dritter gemeinsamer Puffer, ohne Kopie).
   * null: Die Tabelle lässt sich nicht übergeben, der Haupt-Thread liefert die Vorauswahl mit.
   */
  pvs: PvsTransfer | null;
  /** Schaltet WorkerControl.Fail und Stall frei. Nie in Produktion. */
  testHooks: boolean;
}
