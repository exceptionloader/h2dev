/*
 * Messszene (docs/design/M5.md 1.3, Kapitel 10): Port Solano mit voller Belegung, Regen bei Nacht,
 * zwölf feste Blickpunkte, Profile low und medium. Läuft nur im Dev-Server (bench.html ist kein
 * Eingang des Produktions-Builds). tools/perf liest das Ergebnis über window.__heatrushBench.
 */
import { PlayerStatus, Faction, Activity } from '@heatrush/protocol';
import { configureDecoders } from './assets';
import {
  BENCH_ENV,
  benchFigures,
  benchResult,
  benchVehicles,
  benchViewpoints,
  type BenchResult,
  type BenchSample,
  type Viewpoint,
} from './bench-model';
import { byId } from './dom';
import { QUALITY_NAMES, QUALITY_PROFILES, type QualityName } from './quality';
import { GameView, type SceneCounts } from './scene';
import { PORT_SOLANO } from './world/portsolano';

export interface HeatRushBench {
  /** Anzahl der Blickpunkte (12). */
  readonly viewpoints: number;
  /** Zeigt Blickpunkt `index` mit voller Belegung und wartet `frames` Bilder. */
  show(index: number, frames?: number): Promise<BenchSample>;
  /** Alle Blickpunkte eines Profils, mit Auswertung gegen das Budget. */
  run(profile: QualityName, frames?: number): Promise<BenchResult>;
  /** Zählwerk des letzten Bilds. */
  counters(): SceneCounts;
  /** true, sobald die Stadt um den ersten Blickpunkt geladen ist (oder nach 20 s ohne). */
  readonly ready: boolean;
}

declare global {
  interface Window {
    __heatrushBench?: HeatRushBench;
  }
}

configureDecoders();
const canvas = byId<HTMLCanvasElement>('game');
const view = new GameView(canvas, PORT_SOLANO);
view.setEnv(BENCH_ENV, BENCH_ENV.tick);
const points = benchViewpoints(PORT_SOLANO.districts ?? []);
let current: Viewpoint = points[0] ?? { x: 0, y: 2, z: 0, yaw: 0 };
let figures = benchFigures(current);
let vehicles = benchVehicles(current);
let ready = false;
const startedMs = performance.now();
const frameWaiters: { left: number; resolve: () => void }[] = [];
let lastFrameMs = performance.now();
let frameMs = 0;

const draw = (): void => {
  const now = performance.now();
  frameMs = now - lastFrameMs;
  lastFrameMs = now;
  view.update(
    {
      x: current.x + Math.sin(current.yaw) * 3,
      y: current.y - 2,
      z: current.z + Math.cos(current.yaw) * 3,
      yaw: current.yaw,
      pitch: 0,
      status: PlayerStatus.Alive,
      faction: Faction.Crew,
      weapon: 0,
      activity: Activity.None,
      grounded: true,
      visible: true,
    },
    { x: current.x, y: current.y, z: current.z, yaw: current.yaw, pitch: -0.05 },
    figures,
    null,
    null,
    { vehicles, localSeat: null, nowMs: now },
  );
  view.render();
  if (!ready) {
    ready = view.cityReady(current.x, current.z) || now - startedMs > 20_000;
  }
  for (let i = frameWaiters.length - 1; i >= 0; i--) {
    const waiter = frameWaiters[i]!;
    waiter.left--;
    if (waiter.left <= 0) {
      frameWaiters.splice(i, 1);
      waiter.resolve();
    }
  }
};
view.engine.runRenderLoop(draw);
window.addEventListener('resize', () => view.engine.resize());

const frames = (count: number): Promise<void> =>
  new Promise((resolve) => frameWaiters.push({ left: Math.max(1, count), resolve }));

const show = async (index: number, count = 30): Promise<BenchSample> => {
  const point = points[((index % points.length) + points.length) % points.length];
  if (point) {
    current = point;
    figures = benchFigures(point);
    vehicles = benchVehicles(point);
  }
  await frames(count);
  const counters = view.counters();
  return {
    viewpoint: index,
    drawCalls: counters.drawCalls,
    triangles: counters.triangles,
    fullFigures: counters.fullFigures,
    crowd: counters.crowd,
    vehicles: counters.vehicles,
    rainDrops: counters.rainDrops,
    frameMs,
  };
};

window.__heatrushBench = {
  viewpoints: points.length,
  show,
  async run(profile, count = 30) {
    const name = QUALITY_NAMES.includes(profile) ? profile : 'medium';
    view.setQuality(QUALITY_PROFILES[name]);
    const samples: BenchSample[] = [];
    for (let index = 0; index < points.length; index++) samples.push(await show(index, count));
    return benchResult(name, samples);
  },
  counters: () => view.counters(),
  get ready() {
    return ready;
  },
};
