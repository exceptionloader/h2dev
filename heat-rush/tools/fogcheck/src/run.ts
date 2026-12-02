/**
 * Abnahmelauf für den Mitschnitt (docs/design/M3.md 1.3 und 8.3 Punkt 1): ein echter Game-Server
 * mit echten WebSockets, Bots als Clients, und ein CaptureRecorder, der Interest-Protokoll,
 * gesendete Bytes und die Lage aller Figuren festhält.
 *
 * Zwei Betriebsarten:
 * - lockstep (Zeitraffer): Eingaben, ein Tick, Snapshots, im Gleichschritt und ohne Uhr. Das
 *   ist die Kurzfassung für pnpm verify.
 * - realtime: 30 Ticks pro Sekunde nach der Uhr, wie in Produktion. Das ist pnpm fog:capture.
 *
 * Der Server läuft im selben Prozess wie die Bots. Abgeholt und geschrieben wird der Mitschnitt
 * nur zwischen zwei Ticks.
 */
import type { LevelDef } from '@heatrush/content';
import {
  CaptureRecorder,
  MemoryTelemetry,
  SeededRandom,
  WorkerVisibility,
  startGameServer,
  startTickLoop,
  type LimitOverrides,
  type StatName,
  type VisStatsRow,
} from '@heatrush/game-server';
import {
  FogClient,
  LevelBot,
  NavGrid,
  joinWs,
  lockstep,
  type Rect,
  type WsLink,
} from '@heatrush/redteam';
import { issueTicket } from '@heatrush/session';

export const CAPTURE_SECRET = 'fogcheck-secret-fogcheck-secret-0001';

export interface CaptureRunOptions {
  level: LevelDef;
  /** Zahl der Bots (Abnahme: 80). */
  bots: number;
  /** Dauer in Ticks (10 Minuten sind 18.000). */
  ticks: number;
  mode: 'lockstep' | 'realtime';
  /** Sichtbarkeit im echten Worker rechnen (Abnahme) oder im Haupt-Thread. */
  worker: boolean;
  /** Gebackene Tabelle. null: Tabelle "alles möglich". */
  pvsFile: string | null;
  seed?: number;
  /** Bekommt jedes abgeholte Stück des Mitschnitts, in Reihenfolge, zwischen zwei Ticks. */
  sink: (chunk: Uint8Array) => void;
  /** Bereich, in dem die Bots ihre Ziele wählen. Ohne Angabe das ganze Level. */
  area?: Rect;
  /** Wohin die Bots nach jedem Einstieg zuerst laufen (damit sich die Seiten treffen). */
  first?: Rect;
  limits?: LimitOverrides;
  onProgress?: (done: number, total: number) => void;
}

export interface Percentiles {
  p50: number;
  p99: number;
  max: number;
}

export interface CaptureRunResult {
  /** Kopf der Mitschnitt-Datei (steht vor allen Stücken). */
  header: Uint8Array;
  ticks: number;
  captureBytes: number;
  /** Was die Bots begonnen haben, über alle summiert. */
  started: Record<string, number>;
  /** Container, deren Inhalt ein Bot bekommen hat. */
  containersOpened: number;
  /** Zähler des Shards über den ganzen Lauf. */
  counters: Partial<Record<StatName, number>>;
  /** Sichtbarkeit: Summen, bei den Zeiten der größte Wert eines Abschnitts von 10 Sekunden. */
  vis: VisStatsRow;
  /** Rechenzeit von shard.tick() im Haupt-Thread in Millisekunden. */
  tickMs: Percentiles;
  kicks: number;
  violations: number;
  protocolErrors: number;
  /** Ticks im Gleichschritt, in denen ein Client seinen Snapshot nicht rechtzeitig hatte. */
  lateTicks: number;
  wallMs: number;
}

export function percentiles(values: readonly number[]): Percentiles {
  if (values.length === 0) return { p50: 0, p99: 0, max: 0 };
  const sorted = Float64Array.from(values).sort();
  const at = (share: number): number =>
    sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * share))]!;
  return { p50: at(0.5), p99: at(0.99), max: sorted[sorted.length - 1]! };
}

/** Summiert Zeilen der Sichtbarkeit. Zeiten: der größte Wert, alles andere: die Summe. */
export function addVisStats(total: VisStatsRow, row: VisStatsRow): void {
  total.passes += row.passes;
  total.rays += row.rays;
  total.budgetExceeded += row.budgetExceeded;
  total.fallbacks += row.fallbacks;
  total.invalidPairs += row.invalidPairs;
  total.workerRestarts += row.workerRestarts;
  total.durationP50Ms = Math.max(total.durationP50Ms, row.durationP50Ms);
  total.durationP99Ms = Math.max(total.durationP99Ms, row.durationP99Ms);
}

export const emptyVisRow = (): VisStatsRow => ({
  passes: 0,
  rays: 0,
  durationP50Ms: 0,
  durationP99Ms: 0,
  budgetExceeded: 0,
  fallbacks: 0,
  invalidPairs: 0,
  workerRestarts: 0,
});

/** Startet Server und Bots, lässt den Lauf laufen und räumt wieder auf. */
export async function runCapture(options: CaptureRunOptions): Promise<CaptureRunResult> {
  const { level, bots, ticks, mode } = options;
  const seed = options.seed ?? 1;
  const started = performance.now();
  const telemetry = new MemoryTelemetry();
  const recorder = new CaptureRecorder(level.id);
  const server = await startGameServer({
    host: '127.0.0.1',
    port: 0,
    path: '/ws',
    sessionSecret: CAPTURE_SECRET,
    maxPlayers: Math.max(8, bots),
    levelId: level.id,
    allowedOrigins: null,
    requireDiscordTickets: false,
    telemetry,
    capture: recorder,
    pvsFile: options.pvsFile,
    visibilityWorker: options.worker,
    autoTick: false,
    random: new SeededRandom(seed),
    ...(options.limits ? { limits: options.limits } : {}),
  });
  const shard = server.shard;
  recorder.bind(shard.world);
  const visibility = shard.world.visibility;
  const links: WsLink[] = [];
  const clients: FogClient[] = [];
  const brains: LevelBot[] = [];
  const uids: string[] = [];
  const counters: Partial<Record<StatName, number>> = {};
  const vis = emptyVisRow();
  const tickTimes: number[] = [];
  let captureBytes = 0;
  let lateTicks = 0;
  let kicks = 0;
  let violations = 0;

  const collect = (): void => {
    const stats = shard.drainStats();
    for (const [name, value] of Object.entries(stats.counters) as [StatName, number][]) {
      counters[name] = (counters[name] ?? 0) + value;
    }
    addVisStats(vis, stats.vis);
  };
  const tickOnce = (): void => {
    const before = performance.now();
    shard.tick();
    tickTimes.push(performance.now() - before);
    // Zwischen zwei Ticks: Mitschnitt abholen und Zähler verdichten.
    for (const chunk of recorder.drain()) {
      captureBytes += chunk.byteLength;
      options.sink(chunk);
    }
    if (shard.currentTick % 300 === 0) collect();
  };

  try {
    // Ohne laufenden Worker gäbe es in den ersten Ticks nur die Regel für den Ausfall.
    if (visibility instanceof WorkerVisibility) await visibility.ready();
    const nav = new NavGrid(level);
    const url = `ws://127.0.0.1:${server.port}/ws`;
    for (let index = 0; index < bots; index++) {
      const uid = `bot-${index}`;
      const client = new FogClient({ inputLead: mode === 'lockstep' ? 1 : 3 });
      const ticket = issueTicket({
        uid,
        name: `Bot ${index}`,
        secret: CAPTURE_SECRET,
        side: index % 2 === 0 ? 'crew' : 'police',
        // Die ersten vier von je acht Bots bilden Zweier-Teams: So kommen Marker und Namen vor.
        party: index % 8 < 4 ? (index >> 3) + 1 : 0,
      });
      links.push(await joinWs(url, client, ticket));
      clients.push(client);
      uids.push(uid);
      brains.push(
        new LevelBot(nav, {
          seed: seed * 7919 + index + 1,
          ...(options.area ? { area: options.area } : {}),
          ...(options.first ? { first: options.first } : {}),
        }),
      );
    }

    if (mode === 'lockstep') {
      const result = await lockstep(
        {
          currentTick: () => shard.currentTick,
          tick: async () => {
            tickOnce();
            if (visibility instanceof WorkerVisibility) await visibility.settle();
          },
          received: (client) => {
            const player = shard.getPlayerByUid(uids[clients.indexOf(client)]!);
            return !player || player.lastReceivedTick >= client.lastSentTick;
          },
        },
        clients,
        ticks,
        (tick) => {
          for (let index = 0; index < clients.length; index++) {
            const client = clients[index]!;
            if (client.closed || client.kicked) continue;
            client.input({ ...brains[index]!.think(client), tick });
          }
        },
        () => {
          if (tickTimes.length % 300 === 0) options.onProgress?.(tickTimes.length, ticks);
        },
      );
      lateTicks = result.late;
    } else {
      // Jeder Snapshot löst genau eine Eingabe aus: Die Bots laufen im Takt des Servers.
      for (let index = 0; index < clients.length; index++) {
        const client = clients[index]!;
        const brain = brains[index]!;
        client.onSnapshot = () => client.input(brain.think(client));
        client.input();
      }
      const last = shard.currentTick + ticks;
      await new Promise<void>((resolve) => {
        const loop = startTickLoop({
          tick: () => {
            if (shard.currentTick >= last) {
              loop.stop();
              resolve();
              return;
            }
            tickOnce();
            const done = ticks - (last - shard.currentTick);
            if (done % 300 === 0) options.onProgress?.(done, ticks);
          },
        });
      });
    }
    collect();
    // Vor dem Herunterfahren zählen: Das Beenden trennt jede Verbindung mit einem Kick.
    kicks = telemetry.count('kick');
    violations = telemetry.violations().length;
  } finally {
    for (const link of links) link.close();
    await server.close();
  }
  for (const chunk of recorder.drain()) {
    captureBytes += chunk.byteLength;
    options.sink(chunk);
  }

  const totals: Record<string, number> = {};
  for (const brain of brains) {
    for (const [name, count] of Object.entries(brain.started)) {
      totals[name] = (totals[name] ?? 0) + count;
    }
  }
  return {
    header: recorder.header(),
    ticks: tickTimes.length,
    captureBytes,
    started: totals,
    containersOpened: clients.reduce((sum, client) => sum + client.contents.size, 0),
    counters,
    vis,
    tickMs: percentiles(tickTimes),
    kicks,
    violations,
    protocolErrors: clients.reduce((sum, client) => sum + client.protocolErrors, 0),
    lateTicks,
    wallMs: performance.now() - started,
  };
}
