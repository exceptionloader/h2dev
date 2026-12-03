/*
 * Messen im Client (docs/design/M5.md 1.3, 5, 6): Bildzeiten, FPS, Zählwerk für Draw Calls,
 * Dreiecke und Texturspeicher, der Messlauf über 5 oder 20 Minuten und sein Bericht an
 * /api/perf-report. Der Bericht enthält keine Grafikkarten-Kennung und keinen Gerätenamen
 * (Kapitel 7, 8.9), nur Zahlen und die Art des Eingabegeräts.
 */
import type { SceneInstrumentation } from '@babylonjs/core/Instrumentation/sceneInstrumentation';
import type { Scene } from '@babylonjs/core/scene';
import { msg, type Message } from './i18n';
import type { QualityName } from './quality';

/** Bildzeiten der letzten Sekunden für die Anzeige in den Einstellungen. */
export class FrameStats {
  private readonly times: Float64Array;
  private count = 0;
  private next = 0;

  constructor(readonly capacity = 240) {
    this.times = new Float64Array(capacity);
  }

  /** Zeit eines Bildes in ms. Unsinnige Werte (Tab im Hintergrund) zählen nicht. */
  add(frameMs: number): void {
    if (!Number.isFinite(frameMs) || frameMs <= 0 || frameMs > 1000) return;
    this.times[this.next] = frameMs;
    this.next = (this.next + 1) % this.capacity;
    this.count = Math.min(this.capacity, this.count + 1);
  }

  get size(): number {
    return this.count;
  }

  /** Mittlere FPS über die gemerkten Bilder (Bilder durch Zeit, nicht Mittel der Kehrwerte). */
  get fps(): number {
    let sum = 0;
    for (let i = 0; i < this.count; i++) sum += this.times[i] ?? 0;
    return sum > 0 ? (this.count * 1000) / sum : 0;
  }

  /** Mittlere Bildzeit in ms. */
  get frameMs(): number {
    if (this.count === 0) return 0;
    let sum = 0;
    for (let i = 0; i < this.count; i++) sum += this.times[i] ?? 0;
    return sum / this.count;
  }
}

/** p-Quantil (0..1) einer Liste, nächster Rang. Leere Liste: 0. */
export function quantile(values: ArrayLike<number>, p: number): number {
  if (values.length === 0) return 0;
  const sorted = Array.from(values).sort((a, b) => a - b);
  const rank = Math.min(sorted.length - 1, Math.max(0, Math.ceil(p * sorted.length) - 1));
  return sorted[rank] ?? 0;
}

/** Was das Zählwerk in einem Bild sieht. */
export interface RenderCounters {
  drawCalls: number;
  triangles: number;
  /** Geschätzter Texturspeicher in MB (Breite × Höhe × 4 Byte, mit Mipmaps × 4/3). */
  textureMb: number;
}

/**
 * Zählwerk der Szene: Draw Calls aus SceneInstrumentation, Dreiecke aus den aktiven Indizes,
 * Texturspeicher aus den Größen der geladenen Texturen. Dieselben Quellen nutzt die Messszene
 * (perf:scene), damit CI und Spiel dieselben Zahlen zeigen.
 */
export function readCounters(scene: Scene, instrumentation: SceneInstrumentation): RenderCounters {
  let bytes = 0;
  for (const texture of scene.textures) {
    const size = texture.getSize();
    const mip = texture.noMipmap ? 1 : 4 / 3;
    bytes += size.width * size.height * 4 * mip;
  }
  return {
    drawCalls: instrumentation.drawCallsCounter.current,
    triangles: Math.round(scene.getActiveIndices() / 3),
    textureMb: bytes / (1024 * 1024),
  };
}

/** Dauer eines Messlaufs: 5 Minuten (Laptop) oder 20 Minuten (Hitze auf dem Handy, 1.3). */
export const PERF_RUN_MINUTES = [5, 20] as const;
export type PerfRunMinutes = (typeof PERF_RUN_MINUTES)[number];

/** Gerät im Bericht wie im Protokoll: 1 Maus und Tastatur, 2 Touch, 3 Gamepad. */
export type PerfDevice = 1 | 2 | 3;

/** Körper von POST /api/perf-report (docs/design/M5.md 5), Feldnamen wie dort. */
export interface PerfReport {
  profile: QualityName;
  device: PerfDevice;
  seconds: number;
  fps_avg: number;
  fps_p1: number;
  frame_ms_p99: number;
  draw_calls_max: number;
  triangles_max: number;
  thermal_max: 0 | 1 | 2 | 3;
  heap_mb: number | null;
}

/**
 * Ein Messlauf. Der Aufrufer meldet jedes Bild mit Bildzeit und Zählwerk. Gemessen wird nur,
 * was dieses Gerät zeichnet; nichts davon geht an den Game-Server.
 */
export class PerfRun {
  private readonly frameTimes: number[] = [];
  private elapsedMs = 0;
  private drawCallsMax = 0;
  private trianglesMax = 0;
  private heapMaxMb: number | null = null;
  done = false;

  constructor(
    readonly minutes: PerfRunMinutes,
    readonly profile: QualityName,
    readonly device: PerfDevice,
  ) {}

  get durationMs(): number {
    return this.minutes * 60_000;
  }

  /** Anteil der Laufzeit (0..1) für den Fortschritt in den Einstellungen. */
  get progress(): number {
    return Math.min(1, this.elapsedMs / this.durationMs);
  }

  /** Ein Bild. heapMb: performance.memory, wo der Browser ihn nennt, sonst null. */
  frame(frameMs: number, counters: RenderCounters, heapMb: number | null): void {
    if (this.done || !Number.isFinite(frameMs) || frameMs <= 0) return;
    // Ein Bild über einer Sekunde (Tab im Hintergrund) verfälscht den Lauf nicht: Es zählt mit
    // höchstens einer Sekunde.
    const ms = Math.min(frameMs, 1000);
    this.elapsedMs += ms;
    this.frameTimes.push(ms);
    this.drawCallsMax = Math.max(this.drawCallsMax, Math.round(counters.drawCalls));
    this.trianglesMax = Math.max(this.trianglesMax, Math.round(counters.triangles));
    if (heapMb !== null && Number.isFinite(heapMb)) {
      this.heapMaxMb = Math.max(this.heapMaxMb ?? 0, heapMb);
    }
    if (this.elapsedMs >= this.durationMs) this.done = true;
  }

  /**
   * Ergebnis: FPS-Mittel, 1-%-Tief (FPS aus der mittleren Zeit des langsamsten Hundertstels der
   * Bilder), Bildzeit p99.
   */
  report(thermalMax: 0 | 1 | 2 | 3): PerfReport {
    const totalMs = this.frameTimes.reduce((sum, ms) => sum + ms, 0);
    return {
      profile: this.profile,
      device: this.device,
      seconds: Math.round(this.elapsedMs / 1000),
      fps_avg: round2(totalMs > 0 ? (this.frameTimes.length * 1000) / totalMs : 0),
      fps_p1: round2(lowFps(this.frameTimes, 0.01)),
      frame_ms_p99: round2(quantile(this.frameTimes, 0.99)),
      draw_calls_max: this.drawCallsMax,
      triangles_max: this.trianglesMax,
      thermal_max: thermalMax,
      heap_mb: this.heapMaxMb === null ? null : Math.round(this.heapMaxMb),
    };
  }
}

/**
 * Ergebnisbild eines Messlaufs (M5.md 1.3 und 6): FPS im Mittel und im 1-%-Tief, Bildzeit p99,
 * Draw Calls, Dreiecke, Hitze-Stufe und, wo der Browser ihn nennt, der JS-Heap. Genau diese
 * Zahlen gehen nach einem Klick an /api/perf-report, nichts sonst.
 */
export function perfResultLines(report: PerfReport): Message[] {
  const lines: Message[] = [
    msg('perf.resultTitle', { minutes: Math.round(report.seconds / 60) }),
    msg('perf.resultFps', { avg: report.fps_avg.toFixed(1), low: report.fps_p1.toFixed(1) }),
    msg('perf.resultFrame', { ms: report.frame_ms_p99.toFixed(1) }),
    msg('perf.resultDraw', { count: report.draw_calls_max, triangles: report.triangles_max }),
    msg('perf.thermal', { level: report.thermal_max }),
  ];
  if (report.heap_mb !== null) lines.push(msg('perf.resultHeap', { mb: report.heap_mb }));
  return lines;
}

/** FPS des langsamsten Anteils der Bilder (1-%-Tief bei share 0,01). */
export function lowFps(frameTimes: readonly number[], share: number): number {
  if (frameTimes.length === 0) return 0;
  const slowest = [...frameTimes].sort((a, b) => b - a);
  const count = Math.max(1, Math.round(slowest.length * share));
  let sum = 0;
  for (let i = 0; i < count; i++) sum += slowest[i] ?? 0;
  return sum > 0 ? (count * 1000) / sum : 0;
}

function round2(value: number): number {
  return Math.round(value * 100) / 100;
}

/** JS-Heap in MB, wo der Browser ihn verrät (Chromium), sonst null. */
export function heapMb(): number | null {
  const memory = (performance as Performance & { memory?: { usedJSHeapSize?: number } }).memory;
  const used = memory?.usedJSHeapSize;
  return typeof used === 'number' && Number.isFinite(used) ? used / (1024 * 1024) : null;
}
