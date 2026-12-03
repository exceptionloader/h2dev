/**
 * Lastlauf mit Fahrzeugen auf Port Solano (docs/design/M5.md 1.3, 4.11, 8.3): Bots fahren im
 * dichtesten Bezirk, der NPC-Verkehr läuft voll, die Sichtbarkeit rechnet der echte Worker mit
 * der gebackenen Tabelle. Gemessen wird shard.tick() (Haupt-Thread), die Anteile der Systeme, die
 * Bytes pro Snapshot und Client, die Durchläufe des Workers und die Zahl der NPCs.
 *
 * Benutzt von apps/game-server/test/load-drive.test.ts und fog-load.test.ts.
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import { cpus } from 'node:os';
import { dirname, resolve } from 'node:path';
import { ServerOp, TICK_RATE } from '@heatrush/protocol';
import type { StatName, VisStatsRow } from '../../../apps/game-server/src/telemetry';
import type { PedestriansSystem } from '../../../apps/game-server/src/systems/pedestrians';
import type { TrafficSystem } from '../../../apps/game-server/src/systems/traffic';
import { MemoryTelemetry } from '../../../apps/game-server/src/telemetry';
import {
  SystemTimer,
  fleetTick,
  joinFleet,
  percentiles,
  type FleetBot,
  type Percentiles,
} from './fleet';
import {
  DENSEST_DISTRICT,
  REPO_ROOT,
  createPortSolanoShard,
  type DistrictId,
  type VisibilityMode,
} from './portsolano';

/**
 * Gruppen der Messung mit ihrem Budget im 99. Perzentil (4.11). net: interest mit Snapshots und
 * Ereignissen. env und sound teilen sich den Anteil aus M3 (0,5 ms).
 */
export const DRIVE_BUDGETS: Readonly<Record<string, { systems: readonly string[]; p99: number }>> =
  {
    vehicles: { systems: ['vehicles'], p99: 4.8 },
    collisions: { systems: ['collisions'], p99: 1.0 },
    streetPtools: { systems: ['street', 'ptools'], p99: 0.2 },
    traffic: { systems: ['traffic'], p99: 1.3 },
    pedestrians: { systems: ['pedestrians'], p99: 1.4 },
    movement: { systems: ['movement'], p99: 4 },
    combat: { systems: ['combat'], p99: 2 },
    net: { systems: ['interest', 'net'], p99: 4 },
    envSound: { systems: ['env', 'sound'], p99: 0.5 },
  };

export interface DriveLoadOptions {
  secret: string;
  players: number;
  /** Davon fahren so viele. Standard: alle. */
  drivers?: number;
  /** Gemessene Ticks nach dem Einlaufen. */
  ticks: number;
  /** Ticks zum Einlaufen (JIT, Aktivierung der NPCs), nicht gemessen. Standard 150. */
  warmup?: number;
  district?: DistrictId;
  visibility?: VisibilityMode;
  seed?: number;
}

export interface DriveLoadResult {
  cpu: string;
  cores: number;
  players: number;
  drivers: number;
  ticks: number;
  tick: Percentiles;
  shares: Record<string, Percentiles>;
  /** Größter Snapshot an einen Client in Byte. */
  maxSnapshotBytes: number;
  /** Mittel und Höchstwert der Bytes pro Client und Sekunde (alle Nachrichten). */
  bytesPerClientSecond: number;
  maxBytesPerClientSecond: number;
  /** Höchststand im Lauf: fahrende und geparkte NPC-Fahrzeuge, voll simulierte, Schatten, Passanten. */
  npc: { driving: number; parked: number; simulated: number; shadows: number; pedestrians: number };
  vis: VisStatsRow;
  raysPerSecond: number;
  counters: Partial<Record<StatName, number>>;
  kicks: number;
  violations: number;
  protocolErrors: number;
  /** Im Mittel pro Betrachter übertragene Fahrzeuge und Figuren (mit Passanten). */
  vehiclesPerViewer: number;
  entitiesPerViewer: number;
  /** Gefahrene Meter im Mittel und wie oft Fahrer zurücksetzen mussten. */
  meanDistance: number;
  unstuck: number;
}

/** Zählt Bytes pro Client: alle Nachrichten und die größte Snapshot-Nachricht. */
class ByteCounter {
  readonly total: number[];
  maxSnapshot = 0;

  constructor(bots: readonly FleetBot[]) {
    this.total = bots.map(() => 0);
    bots.forEach((bot, index) => {
      const connection = bot.link.connection;
      const send = connection.send.bind(connection);
      connection.send = (bytes) => {
        this.total[index] = this.total[index]! + bytes.byteLength;
        if (bytes[0] === ServerOp.Snapshot) {
          this.maxSnapshot = Math.max(this.maxSnapshot, bytes.byteLength);
        }
        send(bytes);
      };
    });
  }

  reset(): void {
    this.total.fill(0);
    this.maxSnapshot = 0;
  }
}

function emptyVis(): VisStatsRow {
  return {
    passes: 0,
    rays: 0,
    durationP50Ms: 0,
    durationP99Ms: 0,
    budgetExceeded: 0,
    fallbacks: 0,
    invalidPairs: 0,
    workerRestarts: 0,
  };
}

/** Ein Lastlauf. Wirft nie wegen Budgets: Das prüft der Test. */
export async function runDriveLoad(options: DriveLoadOptions): Promise<DriveLoadResult> {
  const clock = { now: 1_000_000 };
  const telemetry = new MemoryTelemetry();
  const rig = await createPortSolanoShard({
    secret: options.secret,
    maxPlayers: Math.max(options.players, 1),
    visibility: options.visibility ?? 'worker',
    seed: options.seed ?? 0xd21e,
    telemetry,
    now: () => clock.now,
  });
  try {
    const district = options.district ?? DENSEST_DISTRICT;
    const drivers = options.drivers ?? options.players;
    const bots = joinFleet(rig, { bots: options.players, drivers, district, prefix: 'last' });
    const timer = new SystemTimer(
      rig.shard,
      Object.fromEntries(Object.entries(DRIVE_BUDGETS).map(([name, b]) => [name, b.systems])),
    );
    const traffic = rig.shard.world.system<TrafficSystem>('traffic');
    const pedestrians = rig.shard.world.system<PedestriansSystem>('pedestrians');
    const warmup = options.warmup ?? 150;
    const tickTimes: number[] = [];
    const counters: Partial<Record<StatName, number>> = {};
    const vis = emptyVis();
    const visP50: number[] = [];
    const visP99: number[] = [];
    const npc = { driving: 0, parked: 0, simulated: 0, shadows: 0, pedestrians: 0 };
    const bytes = new ByteCounter(bots);
    let vehiclesSeen = 0;
    let entitiesSeen = 0;
    let samples = 0;
    const collect = (): void => {
      const stats = rig.shard.drainStats();
      for (const [name, value] of Object.entries(stats.counters) as [StatName, number][]) {
        counters[name] = (counters[name] ?? 0) + value;
      }
      vis.passes += stats.vis.passes;
      vis.rays += stats.vis.rays;
      vis.budgetExceeded += stats.vis.budgetExceeded;
      vis.fallbacks += stats.vis.fallbacks;
      vis.invalidPairs += stats.vis.invalidPairs;
      vis.workerRestarts += stats.vis.workerRestarts;
      if (stats.vis.passes > 0) {
        visP50.push(stats.vis.durationP50Ms);
        visP99.push(stats.vis.durationP99Ms);
      }
    };
    for (let pass = 0; pass < warmup + options.ticks; pass++) {
      if (pass === warmup) {
        collect();
        for (const name of Object.keys(counters) as StatName[]) delete counters[name];
        Object.assign(vis, emptyVis());
        visP50.length = 0;
        visP99.length = 0;
        timer.reset();
        bytes.reset();
      }
      const elapsed = await fleetTick(rig, bots, clock);
      timer.next();
      if (pass >= warmup) {
        tickTimes.push(elapsed);
        const counts = traffic.counts();
        npc.driving = Math.max(npc.driving, counts.driving);
        npc.parked = Math.max(npc.parked, counts.parked);
        npc.simulated = Math.max(npc.simulated, counts.simulated);
        npc.shadows = Math.max(npc.shadows, counts.shadows);
        npc.pedestrians = Math.max(npc.pedestrians, pedestrians.count());
        if (pass % 150 === 0) {
          collect();
          for (const bot of bots) {
            vehiclesSeen += bot.client.vehicles.size;
            entitiesSeen += bot.client.entities.size;
          }
          samples += bots.length;
        }
      }
    }
    collect();
    const seconds = options.ticks / TICK_RATE;
    const perClient = bytes.total.map((total) => total / seconds);
    const shares: Record<string, Percentiles> = {};
    for (const [group, list] of timer.samples) shares[group] = percentiles(list);
    const distances = bots.map((bot) => readNumber(bot.brain, 'distance'));
    return {
      cpu: cpus()[0]?.model ?? 'unbekannt',
      cores: cpus().length,
      players: options.players,
      drivers,
      ticks: options.ticks,
      tick: percentiles(tickTimes),
      shares,
      maxSnapshotBytes: bytes.maxSnapshot,
      bytesPerClientSecond: perClient.reduce((sum, value) => sum + value, 0) / perClient.length,
      maxBytesPerClientSecond: Math.max(...perClient),
      npc,
      vis: {
        ...vis,
        durationP50Ms: visP50.length > 0 ? Math.max(...visP50) : 0,
        durationP99Ms: visP99.length > 0 ? Math.max(...visP99) : 0,
      },
      raysPerSecond: vis.rays / seconds,
      counters,
      kicks: telemetry.count('kick'),
      violations: telemetry.violations().length,
      protocolErrors: bots.reduce((sum, bot) => sum + bot.client.protocolErrors, 0),
      vehiclesPerViewer: samples > 0 ? vehiclesSeen / samples : 0,
      entitiesPerViewer: samples > 0 ? entitiesSeen / samples : 0,
      meanDistance: distances.reduce((sum, value) => sum + value, 0) / distances.length,
      unstuck: bots.reduce((sum, bot) => sum + readNumber(bot.brain, 'unstuck'), 0),
    };
  } finally {
    await rig.dispose();
  }
}

function readNumber(source: object, key: string): number {
  const value = (source as Record<string, unknown>)[key];
  return typeof value === 'number' ? value : 0;
}

/** Eine Zeile für das Testprotokoll. */
export function describeDriveLoad(title: string, result: DriveLoadResult): string {
  const share = Object.entries(result.shares)
    .map(([name, p]) => `${name} ${p.p50.toFixed(2)}/${p.p99.toFixed(2)}`)
    .join(', ');
  return (
    `${title} (${result.cpu}, ${result.cores} Kerne): Tick p50 ${result.tick.p50.toFixed(2)} ms, ` +
    `p99 ${result.tick.p99.toFixed(2)} ms, max ${result.tick.max.toFixed(2)} ms; Anteile p50/p99 ` +
    `in ms: ${share}; größter Snapshot ${result.maxSnapshotBytes} B, im Mittel ` +
    `${(result.bytesPerClientSecond / 1000).toFixed(1)} kB/s pro Client (höchstens ` +
    `${(result.maxBytesPerClientSecond / 1000).toFixed(1)}); NPCs ${JSON.stringify(result.npc)}; ` +
    `Worker ${result.vis.passes} Durchläufe, p99 ${result.vis.durationP99Ms.toFixed(2)} ms, ` +
    `${result.raysPerSecond.toFixed(0)} Strahlen/s, Rückfälle ${result.vis.fallbacks}; im Mittel ` +
    `${result.vehiclesPerViewer.toFixed(1)} Fahrzeuge und ${result.entitiesPerViewer.toFixed(1)} ` +
    `Figuren pro Betrachter; ${result.meanDistance.toFixed(0)} m pro Fahrer, ` +
    `${result.unstuck} Mal zurückgesetzt`
  );
}

/** Schreibt Messwerte nach node_modules/.cache/heatrush (Quelle für docs/M5.md, nicht in git). */
export function writeMeasurement(name: string, result: object): void {
  const file = resolve(REPO_ROOT, 'node_modules/.cache/heatrush', `${name}.json`);
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, JSON.stringify(result, null, 2));
}
