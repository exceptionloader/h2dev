import { mkdirSync, writeFileSync } from 'node:fs';
import { cpus } from 'node:os';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { FOGTEST_LEVEL, FOGTEST_MARKS } from '@heatrush/content';
import { TICK_MS, TICK_RATE } from '@heatrush/protocol';
import {
  CrowdBot,
  FogClient,
  LevelBot,
  NavGrid,
  connectDirect,
  seededRandom,
  type DirectLink,
  type InputFields,
  type Rect,
} from '@heatrush/redteam';
import { issueTicket } from '@heatrush/session';
import { SimWorld } from '@heatrush/sim';
import { beforeAll, describe, expect, it } from 'vitest';
import {
  addVisStats,
  emptyVisRow,
  ensurePvs,
  percentiles,
  type PreparedPvs,
} from '../../../tools/fogcheck/src/index';
import {
  MemoryTelemetry,
  SeededRandom,
  Shard,
  WorkerVisibility,
  createVisibility,
  resolveLimits,
  type StatName,
} from '../src/index';
import { SECRET } from './helpers';

/**
 * Abnahme "Budget" (docs/design/M3.md 1.3 und 8.3 Punkt 2, Prompt Kapitel 12 M3): Die
 * Sichtbarkeitsberechnung hält das Budget aus 8.2. Echter Worker, gebackene Tabelle, Bots im
 * dichtesten Bereich des Blockviertels, die laufen, Türen schalten, sich verstecken und
 * Container öffnen (auch im Obergeschoss).
 *
 * Gemessen wurde zuerst mit 80 Bots. Damit hält das Budget auf der Build-Maschine nicht: Sobald
 * die Figuren Türen schalten und in die Obergeschosse gehen, reicht die Zeit eines Durchlaufs
 * nicht für alle Paare, und Paare fallen in die Rückfallregel. Dafür gilt die Entscheidung M3-7
 * (docs/ENTSCHEIDUNGEN.md, Entwurf 10.2 Punkt 7): 48 Spieler pro Shard, mit Messbericht. Der
 * erste Test prüft das Budget deshalb mit 48 Bots. Der zweite misst 80 Bots und prüft, dass die
 * Überlast gezählt wird und der Haupt-Thread sein Budget trotzdem hält. Die Messwerte stehen in
 * docs/M3.md.
 *
 * Der Lauf ist ein Zeitraffer: Nach jedem Tick wartet der Test, bis der Worker den Frame
 * gerechnet hat. So hängt die Zahl der Durchläufe nicht an der Uhr, die Dauer eines Durchlaufs
 * aber schon: Sie misst der Worker selbst, und er bricht wie in Produktion nach 8 ms ab.
 * FOG_LOAD_PASSES stellt die Länge ein, FOG_LOAD_PLAYERS die Zahl der Bots im ersten Test.
 */
const PASSES = Number(process.env.FOG_LOAD_PASSES ?? 9000);
/** Spieler pro Shard nach Entscheidung M3-7. */
const SHARD_PLAYERS = Number(process.env.FOG_LOAD_PLAYERS ?? 48);
/** Die Zahl aus Kapitel 12, mit der das Budget hier nicht hält. */
const FULL_PLAYERS = 80;
const DENSE = FOGTEST_MARKS.denseBlocks;
const AREA: Rect = {
  minX: DENSE.center[0] - DENSE.halfExtents[0],
  maxX: DENSE.center[0] + DENSE.halfExtents[0],
  minZ: DENSE.center[2] - DENSE.halfExtents[2],
  maxZ: DENSE.center[2] + DENSE.halfExtents[2],
};

interface Brain {
  think(client: FogClient): InputFields;
}

interface LoadResult {
  passes: number;
  seconds: number;
  raysPerSecond: number;
  passP50Ms: number;
  passP99Ms: number;
  fallbacks: number;
  budgetExceeded: number;
  workerRestarts: number;
  tickP50Ms: number;
  tickP99Ms: number;
  tickMaxMs: number;
  counters: Partial<Record<StatName, number>>;
  kicks: number;
  violations: number;
  entitiesPerViewer: number;
  bytesPerClientSecond: number;
}

let prepared: PreparedPvs;
let nav: NavGrid;

beforeAll(async () => {
  prepared = await ensurePvs(FOGTEST_LEVEL);
  nav = new NavGrid(FOGTEST_LEVEL);
}, 180_000);

/**
 * Lässt bots Figuren passes Ticks lang laufen. Die Clients lesen ihre Pakete erst nach dem
 * Tick: In der gemessenen Zeit steckt nur der Server.
 */
async function runLoad(
  passes: number,
  bots: number,
  makeBrain: (index: number) => Brain,
  place: (index: number) => { x: number; z: number },
): Promise<LoadResult> {
  const sim = await SimWorld.create(FOGTEST_LEVEL);
  const limits = resolveLimits();
  const telemetry = new MemoryTelemetry();
  const visibility = createVisibility({ mode: 'worker', sim, pvs: prepared.pvs, limits });
  if (!(visibility instanceof WorkerVisibility)) throw new Error('Kein Worker');
  let now = 1_000_000;
  const shard = new Shard({
    sim,
    sessionSecret: SECRET,
    maxPlayers: bots,
    telemetry,
    now: () => now,
    random: new SeededRandom(0xf06),
    pvs: prepared.pvs,
    visibility,
  });
  try {
    await visibility.ready();
    const clients: FogClient[] = [];
    const links: DirectLink[] = [];
    const brains: Brain[] = [];
    for (let index = 0; index < bots; index++) {
      const client = new FogClient({ inputLead: 1 });
      const link = connectDirect(shard, client, { deferred: true });
      client.hello(
        issueTicket({
          uid: `load-${index}`,
          name: `Last ${index}`,
          secret: SECRET,
          now,
          side: index % 2 === 0 ? 'crew' : 'police',
        }),
      );
      link.flush();
      const spot = place(index);
      const player = shard.getPlayerByUid(`load-${index}`)!;
      player.state = { x: spot.x, y: 0.05, z: spot.z, vx: 0, vy: 0, vz: 0, flags: 0 };
      clients.push(client);
      links.push(link);
      brains.push(makeBrain(index));
    }

    const counters: Partial<Record<StatName, number>> = {};
    const vis = emptyVisRow();
    const collect = (): void => {
      const stats = shard.drainStats();
      for (const [name, value] of Object.entries(stats.counters) as [StatName, number][]) {
        counters[name] = (counters[name] ?? 0) + value;
      }
      addVisStats(vis, stats.vis);
    };
    const tickTimes: number[] = [];
    let entities = 0;
    let samples = 0;
    // Einlaufen: Die ersten Ticks nach dem Einstieg zählen nicht zur Messung.
    const warmup = 60;
    for (let pass = 0; pass < warmup + passes; pass++) {
      if (pass === warmup) {
        collect();
        for (const name of Object.keys(counters) as StatName[]) delete counters[name];
        Object.assign(vis, emptyVisRow());
        tickTimes.length = 0;
      }
      const tick = shard.currentTick + 1;
      for (let index = 0; index < bots; index++) {
        const client = clients[index]!;
        if (client.closed || client.kicked) continue;
        client.input({ ...brains[index]!.think(client), tick });
      }
      now += TICK_MS;
      const before = performance.now();
      shard.tick();
      tickTimes.push(performance.now() - before);
      for (const link of links) link.flush();
      await visibility.settle();
      if (pass % 300 === 299) {
        collect();
        for (const client of clients) entities += client.entities.size;
        samples += clients.length;
      }
    }
    collect();
    const seconds = passes / TICK_RATE;
    const ticks = percentiles(tickTimes);
    return {
      passes: vis.passes,
      seconds,
      raysPerSecond: vis.rays / seconds,
      passP50Ms: vis.durationP50Ms,
      passP99Ms: vis.durationP99Ms,
      fallbacks: vis.fallbacks,
      budgetExceeded: vis.budgetExceeded,
      workerRestarts: vis.workerRestarts,
      tickP50Ms: ticks.p50,
      tickP99Ms: ticks.p99,
      tickMaxMs: ticks.max,
      counters,
      kicks: telemetry.count('kick'),
      violations: telemetry.violations().length,
      entitiesPerViewer: samples > 0 ? entities / samples : 0,
      bytesPerClientSecond: (counters.snapshot_bytes ?? 0) / bots / seconds,
    };
  } finally {
    shard.shutdown();
    await visibility.closed();
    sim.dispose();
  }
}

function describeResult(title: string, result: LoadResult): string {
  return (
    `${title}: ${result.passes} Durchläufe, Durchlauf p50 ${result.passP50Ms.toFixed(2)} ms, ` +
    `p99 ${result.passP99Ms.toFixed(2)} ms, ${result.raysPerSecond.toFixed(0)} Strahlen/s, ` +
    `Rückfälle ${result.fallbacks}, verschoben ${result.budgetExceeded}, ` +
    `Tick p50 ${result.tickP50Ms.toFixed(2)} ms, p99 ${result.tickP99Ms.toFixed(2)} ms, ` +
    `max ${result.tickMaxMs.toFixed(2)} ms, im Mittel ${result.entitiesPerViewer.toFixed(1)} Figuren pro Betrachter, ` +
    `${(result.bytesPerClientSecond / 1000).toFixed(1)} kB/s pro Client`
  );
}

/** Schreibt die Messwerte dorthin, wo docs/M3.md sie herholt (kein Teil des Repositorys). */
function writeMeasurement(name: string, result: LoadResult): void {
  const root = resolve(dirname(fileURLToPath(import.meta.url)), '../../..');
  const file = resolve(root, 'node_modules/.cache/heatrush', `${name}.json`);
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(
    file,
    JSON.stringify(
      { cpu: cpus()[0]?.model ?? 'unbekannt', cores: cpus().length, ...result },
      null,
      2,
    ),
  );
}

/** Bots, die laufen, Türen schalten, sich verstecken und Container öffnen. Kein Kampf: Tote stehen still. */
function busyBots(seed: number): {
  brain: (index: number) => Brain;
  place: () => { x: number; z: number };
} {
  const random = seededRandom(seed);
  const start = nav.nearestFree(0, 0);
  return {
    brain: (index) =>
      new LevelBot(nav, { seed: seed + 1 + index, area: AREA, fight: false, roam: 80 }),
    place: () => {
      const node = nav.randomNode(random, AREA, start);
      return { x: nav.nodeX(node), z: nav.nodeZ(node) };
    },
  };
}

describe('Sichtbarkeit unter Last (Blockviertel, echter Worker, gebackene Tabelle)', () => {
  it(
    `hält mit ${SHARD_PLAYERS} Bots im dichtesten Bereich das Budget aus 8.2 über ${PASSES} Durchläufe`,
    // Zeiten hängen an der Maschine: Weitere Versuche fangen Ausreißer durch andere Prozesse
    // ab. Besteht kein Versuch, hält das Budget auf dieser Maschine nicht.
    { timeout: 900_000, retry: 2 },
    async () => {
      const bots = busyBots(0x10ad);
      const result = await runLoad(PASSES, SHARD_PLAYERS, bots.brain, bots.place);
      console.log(describeResult(`${SHARD_PLAYERS} Bots im dichtesten Bereich`, result));
      writeMeasurement(`fog-load-${SHARD_PLAYERS}`, result);

      expect(result.kicks).toBe(0);
      expect(result.violations).toBeLessThan(SHARD_PLAYERS);
      // Die Bots sind wirklich unterwegs und sehen einander.
      expect(result.entitiesPerViewer).toBeGreaterThan(2);
      expect(result.passes).toBeGreaterThanOrEqual(PASSES);
      // Prompt 8.2 Punkt 4: höchstens 10 ms pro Durchlauf (p99), höchstens 60.000 Strahlen pro
      // Sekunde. Punkt 5: Kein Paar fällt in die Rückfallregel "bis 60 m sichtbar".
      expect(result.passP99Ms).toBeLessThanOrEqual(resolveLimits().fog.passBudgetMs);
      expect(result.raysPerSecond).toBeLessThanOrEqual(60_000);
      expect(result.fallbacks).toBe(0);
      expect(result.counters.vis_budget_exceeded_total ?? 0).toBe(0);
      expect(result.counters.vis_worker_down ?? 0).toBe(0);
      expect(result.workerRestarts).toBe(0);
      // Kapitel 10: Ein Tick des Haupt-Threads bleibt unter 20 ms (p99).
      expect(result.tickP99Ms).toBeLessThanOrEqual(20);
      // Kapitel 9: hartes Budget 30 kB/s pro Client.
      expect(result.bytesPerClientSecond).toBeLessThan(30_000);
      // Der Wächter aus 8.4 schweigt.
      expect(result.counters.invisible_damage_total ?? 0).toBe(0);
    },
  );

  it(
    `misst ${FULL_PLAYERS} Bots: Überlast wird gezählt, der Haupt-Thread hält sein Budget`,
    { timeout: 600_000, retry: 1 },
    async () => {
      const bots = busyBots(0x10ad);
      const result = await runLoad(Math.min(PASSES, 1800), FULL_PLAYERS, bots.brain, bots.place);
      console.log(describeResult(`${FULL_PLAYERS} Bots im dichtesten Bereich`, result));
      writeMeasurement(`fog-load-${FULL_PLAYERS}`, result);

      expect(result.kicks).toBe(0);
      // Ob Paare in die Rückfallregel fallen, hängt an der Maschine und wird hier nur gemessen.
      // Fest steht: Keine Überlast bleibt unbemerkt. Jedes Paar in der Rückfallregel steht im
      // Zähler der Telemetrie, der den Alarm auslöst (Prompt 8.2 Punkt 5).
      if (result.fallbacks > 0) {
        expect(result.counters.vis_budget_exceeded_total ?? 0).toBeGreaterThan(0);
      }
      // Die Berechnung fällt nie aus: kein Neustart, nie die Regel "alles bis 150 m".
      expect(result.workerRestarts).toBe(0);
      expect(result.counters.vis_worker_down ?? 0).toBe(0);
      // Das Strahlen-Budget gilt immer, auch wenn die Zeit nicht reicht.
      expect(result.raysPerSecond).toBeLessThanOrEqual(60_000);
      // Der Haupt-Thread wartet nie auf den Worker: Sein Tick bleibt unter 20 ms (p99).
      expect(result.tickP99Ms).toBeLessThanOrEqual(20);
      expect(result.bytesPerClientSecond).toBeLessThan(30_000);
      expect(result.counters.invisible_damage_total ?? 0).toBe(0);
    },
  );

  it(
    'Red-Team CrowdBots: 30 Bots drängen sich im Labyrinth, kein Paar kippt in die Rückfallregel',
    { timeout: 300_000, retry: 1 },
    async () => {
      // Treffpunkt im Erdgeschoss eines mittleren Hauses, zwischen Zwischenwand und Schrank.
      const meet = { x: -22, y: 0, z: -30 };
      const result = await runLoad(
        1800,
        30,
        (index) => new CrowdBot(nav, meet, 900 + index, 5),
        (index) => ({ x: -30 + (index % 6) * 2, z: -40 + Math.floor(index / 6) * 2 }),
      );
      console.log(describeResult('30 CrowdBots', result));
      writeMeasurement('fog-crowd', result);

      expect(result.kicks).toBe(0);
      // Der Angriff findet wirklich statt: Alle stehen dicht und sehen einander.
      expect(result.entitiesPerViewer).toBeGreaterThan(10);
      // Ziel des Angriffs wären Rückfälle (jeder im Umkreis von 60 m sichtbar). Es gibt keine.
      expect(result.fallbacks).toBe(0);
      expect(result.counters.vis_budget_exceeded_total ?? 0).toBe(0);
      expect(result.passP99Ms).toBeLessThanOrEqual(resolveLimits().fog.passBudgetMs);
      expect(result.raysPerSecond).toBeLessThanOrEqual(60_000);
    },
  );
});
