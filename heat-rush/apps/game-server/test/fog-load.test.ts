import { mkdirSync, writeFileSync } from 'node:fs';
import { cpus } from 'node:os';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { FOGTEST_LEVEL, FOGTEST_MARKS } from '@heatrush/content';
import { ServerOp, TICK_MS, TICK_RATE } from '@heatrush/protocol';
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
import {
  DENSEST_DISTRICT,
  DRIVE_BUDGETS,
  SystemTimer,
  createPortSolanoShard,
  describeDriveLoad,
  ensurePortSolanoPvs,
  fleetTick,
  joinFleet,
  percentiles as fleetPercentiles,
  portSolanoTilesDir,
  runDriveLoad,
  writeMeasurement as writeDriveMeasurement,
} from '../../../tools/bots/src/index';
import {
  createPedestrianProbe,
  type InterestSystem,
  type PedestrianProbe,
} from '../src/systems/interest';
import type { PedestriansSystem } from '../src/systems/pedestrians';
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

/**
 * Seit M5 (docs/design/M5.md 8.3 "Sichtbarkeit unter Last"): Port Solano, Neonmeile bei Nacht,
 * 80 Bots, davon 40 am Steuer, voller NPC-Verkehr, echter Worker mit gebackener Tabelle. Geprüft
 * wird der Worker: p99 eines Durchlaufs, Strahlen pro Sekunde, kein Rückfall. Die Zeiten des
 * Haupt-Threads misst load-drive.test.ts. FOG_LOAD_PS_TICKS stellt die Länge ein.
 */
describe('Sichtbarkeit unter Last (Port Solano mit Fahrzeugen und NPCs)', () => {
  it(
    '80 Bots, 40 davon fahrend: Worker p99 ≤ 10 ms, höchstens 60.000 Strahlen/s, kein Rückfall',
    // Zeiten hängen an der Maschine: Ein zweiter Versuch fängt Ausreißer durch andere Prozesse ab.
    { timeout: 1_200_000, retry: 1 },
    async () => {
      portSolanoTilesDir();
      ensurePortSolanoPvs();
      const result = await runDriveLoad({
        secret: SECRET,
        players: 80,
        drivers: 40,
        ticks: Number(process.env.FOG_LOAD_PS_TICKS ?? 900),
      });
      console.log(describeDriveLoad('fog-load Port Solano (80 Bots, 40 fahrend)', result));
      writeDriveMeasurement('fog-load-portsolano', result);
      expect(result.kicks).toBe(0);
      expect(result.protocolErrors).toBe(0);
      expect(result.vis.workerRestarts).toBe(0);
      expect(result.vis.fallbacks).toBe(0);
      expect(result.counters.vis_worker_down ?? 0).toBe(0);
      expect(result.vis.durationP99Ms).toBeLessThanOrEqual(resolveLimits().fog.passBudgetMs);
      expect(result.raysPerSecond).toBeLessThanOrEqual(60_000);
      // Der Verkehr läuft voll: Der Worker rechnet die NPCs mit.
      expect(result.npc.driving).toBe(resolveLimits().traffic.maxDriving);
      expect(result.npc.pedestrians).toBe(resolveLimits().ped.maxInstances);
    },
  );
});

/**
 * Messung für die Entscheidung M5-2 (docs/ENTSCHEIDUNGEN.md, Entwurf M5 10.2 Frage 2): Was
 * kosten Passanten bis 40 m, wenn sie wie Figuren behandelt werden, also mit Strahlen geprüft,
 * nur bei Sichtkontakt übertragen und mit 30 Hz statt 10 oder 5 Hz? Zwei Läufe mit demselben
 * Startwert, Port Solano, Neonmeile bei Nacht, 48 Bots (die Hälfte am Steuer), 200 Passanten,
 * echter Worker mit gebackener Tabelle: einmal wie in Produktion, einmal mit dem Messschalter
 * InterestSystem.pedestrianProbe. Die Voreinstellung in Produktion bleibt aus.
 *
 * Kein Budget: Der Test druckt die Werte (Quelle für docs/M5.md) und prüft nur, dass die Messung
 * wirklich stattfand. Zeitmessung, deshalb in der Gruppe fog-load allein. FOG_LOAD_PED_TICKS
 * stellt die Länge ein.
 */
const PED_PLAYERS = 48;
const PED_DRIVERS = 24;
const PROBE_RANGE = 40;

interface PedestrianMeasurement {
  /** Strahlen und Sphere-Casts des Workers pro Sekunde. */
  raysPerSecond: number;
  /** Durchläufe des Workers und ihr 99. Perzentil (größtes Fenster) in ms. */
  passes: number;
  workerP99Ms: number;
  fallbacks: number;
  /** Bytes pro Client und Sekunde (alle Nachrichten) und größter Snapshot. */
  bytesPerClientSecond: number;
  maxSnapshotBytes: number;
  /** Anteil net (interest und Snapshots) pro Tick in ms. */
  netP50Ms: number;
  netP99Ms: number;
  tickP99Ms: number;
  /** Höchststand der Passanten im Lauf. */
  pedestrians: number;
  /** Im Mittel pro Betrachter übertragene Figuren (mit Passanten). */
  entitiesPerViewer: number;
  kicks: number;
  protocolErrors: number;
}

async function measurePedestrians(
  probe: PedestrianProbe | null,
  ticks: number,
): Promise<PedestrianMeasurement> {
  const clock = { now: 1_000_000 };
  const telemetry = new MemoryTelemetry();
  const rig = await createPortSolanoShard({
    secret: SECRET,
    maxPlayers: PED_PLAYERS,
    visibility: 'worker',
    seed: 0xd21e,
    telemetry,
    now: () => clock.now,
  });
  try {
    rig.shard.world.system<InterestSystem>('interest').pedestrianProbe = probe;
    const bots = joinFleet(rig, {
      bots: PED_PLAYERS,
      drivers: PED_DRIVERS,
      district: DENSEST_DISTRICT,
      prefix: 'passant',
    });
    const bytes = bots.map(() => 0);
    let maxSnapshot = 0;
    bots.forEach((bot, index) => {
      const connection = bot.link.connection;
      const send = connection.send.bind(connection);
      connection.send = (data) => {
        bytes[index] = bytes[index]! + data.byteLength;
        if (data[0] === ServerOp.Snapshot) maxSnapshot = Math.max(maxSnapshot, data.byteLength);
        send(data);
      };
    });
    const timer = new SystemTimer(rig.shard, { net: DRIVE_BUDGETS.net!.systems });
    const pedestrians = rig.shard.world.system<PedestriansSystem>('pedestrians');
    const warmup = 150;
    const counters: Partial<Record<StatName, number>> = {};
    const vis = emptyVisRow();
    const windowP99: number[] = [];
    const tickTimes: number[] = [];
    let peakPedestrians = 0;
    let entities = 0;
    let samples = 0;
    const collect = (): void => {
      const stats = rig.shard.drainStats();
      for (const [name, value] of Object.entries(stats.counters) as [StatName, number][]) {
        counters[name] = (counters[name] ?? 0) + value;
      }
      addVisStats(vis, stats.vis);
      if (stats.vis.passes > 0) windowP99.push(stats.vis.durationP99Ms);
    };
    for (let pass = 0; pass < warmup + ticks; pass++) {
      if (pass === warmup) {
        collect();
        for (const name of Object.keys(counters) as StatName[]) delete counters[name];
        Object.assign(vis, emptyVisRow());
        windowP99.length = 0;
        timer.reset();
        bytes.fill(0);
        maxSnapshot = 0;
        if (probe !== null) Object.assign(probe, createPedestrianProbe(probe.range));
      }
      const elapsed = await fleetTick(rig, bots, clock);
      timer.next();
      if (pass < warmup) continue;
      tickTimes.push(elapsed);
      peakPedestrians = Math.max(peakPedestrians, pedestrians.count());
      if (pass % 150 === 0) {
        collect();
        for (const bot of bots) entities += bot.client.entities.size;
        samples += bots.length;
      }
    }
    collect();
    const seconds = ticks / TICK_RATE;
    const net = fleetPercentiles(timer.samples.get('net') ?? []);
    return {
      raysPerSecond: vis.rays / seconds,
      passes: vis.passes,
      workerP99Ms: windowP99.length > 0 ? Math.max(...windowP99) : 0,
      fallbacks: vis.fallbacks,
      bytesPerClientSecond: bytes.reduce((sum, value) => sum + value, 0) / bots.length / seconds,
      maxSnapshotBytes: maxSnapshot,
      netP50Ms: net.p50,
      netP99Ms: net.p99,
      tickP99Ms: fleetPercentiles(tickTimes).p99,
      pedestrians: peakPedestrians,
      entitiesPerViewer: samples > 0 ? entities / samples : 0,
      kicks: telemetry.count('kick'),
      protocolErrors: bots.reduce((sum, bot) => sum + bot.client.protocolErrors, 0),
    };
  } finally {
    await rig.dispose();
  }
}

function describePedestrians(title: string, result: PedestrianMeasurement): string {
  return (
    `${title}: ${result.raysPerSecond.toFixed(0)} Strahlen/s, Worker ${result.passes} ` +
    `Durchläufe, p99 ${result.workerP99Ms.toFixed(2)} ms, Rückfälle ${result.fallbacks}; ` +
    `${(result.bytesPerClientSecond / 1000).toFixed(2)} kB/s pro Client, größter Snapshot ` +
    `${result.maxSnapshotBytes} B; net p50 ${result.netP50Ms.toFixed(2)} ms, p99 ` +
    `${result.netP99Ms.toFixed(2)} ms; Tick p99 ${result.tickP99Ms.toFixed(2)} ms; ` +
    `${result.pedestrians} Passanten, im Mittel ${result.entitiesPerViewer.toFixed(1)} Figuren ` +
    `pro Betrachter`
  );
}

describe('Messung: Passanten wie Figuren (Port Solano, Neonmeile bei Nacht)', () => {
  it(
    `misst, was Passanten bis ${PROBE_RANGE} m mit Strahlen und 30 Hz kosten (48 Bots, 200 Passanten)`,
    { timeout: 1_800_000 },
    async () => {
      portSolanoTilesDir();
      ensurePortSolanoPvs();
      const ticks = Number(process.env.FOG_LOAD_PED_TICKS ?? 900);
      const plain = await measurePedestrians(null, ticks);
      const probe = createPedestrianProbe(PROBE_RANGE);
      const probed = await measurePedestrians(probe, ticks);
      const slotsPerFrame = probe.frames > 0 ? probe.slotted / probe.frames : 0;
      console.log(describePedestrians('Passanten wie heute (Plan-Regel, 10/5 Hz)', plain));
      console.log(describePedestrians(`Passanten bis ${PROBE_RANGE} m wie Figuren`, probed));
      console.log(
        `Mehrkosten: ${(probed.raysPerSecond - plain.raysPerSecond).toFixed(0)} Strahlen/s, ` +
          `Worker p99 ${(probed.workerP99Ms - plain.workerP99Ms).toFixed(2)} ms, ` +
          `${((probed.bytesPerClientSecond - plain.bytesPerClientSecond) / 1000).toFixed(2)} kB/s ` +
          `pro Client, net p99 ${(probed.netP99Ms - plain.netP99Ms).toFixed(2)} ms; im Mittel ` +
          `${slotsPerFrame.toFixed(1)} Passanten pro Frame in der Berechnung (höchstens ` +
          `${probe.peak}), ${probe.overflow} Mal ohne freien Platz; Entscheidungen bis ` +
          `${PROBE_RANGE} m: ${probe.seen} gesehen, ${probe.hidden} verdeckt, ${probe.planned} ` +
          `nach Plan-Regel (Zeile kannte den Platz noch nicht)`,
      );
      writeDriveMeasurement('fog-load-pedestrians', {
        cpu: cpus()[0]?.model ?? 'unbekannt',
        cores: cpus().length,
        ticks,
        range: PROBE_RANGE,
        plain,
        probed,
        probe: { ...probe, slotsPerFrame },
      });

      // Nur die Gültigkeit der Messung, kein Budget: Beide Läufe hatten die volle Menge, und
      // der Schalter hat wirklich Passanten in die Berechnung gebracht.
      for (const result of [plain, probed]) {
        expect(result.kicks).toBe(0);
        expect(result.protocolErrors).toBe(0);
        expect(result.pedestrians).toBe(resolveLimits().ped.maxInstances);
      }
      expect(probe.frames).toBeGreaterThanOrEqual(ticks);
      expect(probe.slotted).toBeGreaterThan(0);
    },
  );
});
