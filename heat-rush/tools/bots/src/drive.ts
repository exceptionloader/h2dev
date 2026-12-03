/**
 * `pnpm bots:drive`: 80 fahrende Bots mit vollem NPC-Verkehr auf Port Solano (docs/design/M5.md
 * 1.3, Messlauf des Auftraggebers). Der Shard läuft in diesem Prozess in Echtzeit (30 Ticks pro
 * Sekunde) mit dem echten Sichtbarkeits-Worker; alle 10 Sekunden steht eine Zeile mit Tick-Zeiten,
 * Bytes und NPC-Zahlen im Terminal, am Ende die Messung in node_modules/.cache/heatrush.
 *
 *   pnpm bots:drive                       5 Minuten, 80 Bots, alle am Steuer, Neonmeile bei Nacht
 *   pnpm bots:drive --minutes 20 --bots 48 --drivers 40 --district 1
 *   pnpm bots:drive --lockstep            so schnell wie möglich statt Echtzeit (Zeitraffer)
 *
 * Mit --url fahren die Bots über WebSocket an einem laufenden Server (LEVEL_ID=4), neben dem
 * Browser des Auftraggebers; die Zeilen kommen dann von den Clients (drive-ws.ts):
 *
 *   pnpm bots:drive --url ws://127.0.0.1:3002/ws --bots 8 --drivers 4 --minutes 2
 */
import { randomBytes } from 'node:crypto';
import { TICK_MS, TICK_RATE } from '@heatrush/protocol';
import type { PedestriansSystem } from '../../../apps/game-server/src/systems/pedestrians';
import type { TrafficSystem } from '../../../apps/game-server/src/systems/traffic';
import { MemoryTelemetry } from '../../../apps/game-server/src/telemetry';
import { DRIVE_USAGE, parseDriveArgs, type DriveArgs } from './drive-args';
import { runDriveWs } from './drive-ws';
import { fleetTick, joinFleet, percentiles } from './fleet';
import { writeMeasurement } from './load';
import { createPortSolanoShard, ensurePortSolanoPvs, portSolanoTilesDir } from './portsolano';

function readArgs(): DriveArgs | null {
  const args = parseDriveArgs(process.argv.slice(2));
  if (args === null) console.log(DRIVE_USAGE);
  return args;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, Math.max(0, ms)));
}

async function main(): Promise<void> {
  const args = readArgs();
  if (!args) return;
  if (args.url !== null) {
    await runDriveWs(args);
    return;
  }
  console.log('Kacheln und Sichtbarkeits-Tabelle prüfen (beim ersten Lauf einige Minuten) ...');
  portSolanoTilesDir();
  ensurePortSolanoPvs();
  const telemetry = new MemoryTelemetry();
  const clock = { now: Date.now() };
  const rig = await createPortSolanoShard({
    // Nur dieser Prozess stellt Tickets aus: ein frisches Geheimnis pro Lauf.
    secret: randomBytes(24).toString('hex'),
    maxPlayers: args.bots,
    visibility: 'worker',
    telemetry,
    now: () => clock.now,
  });
  let stopped = false;
  const stop = (): void => {
    stopped = true;
  };
  process.once('SIGINT', stop);
  process.once('SIGTERM', stop);
  try {
    const bots = joinFleet(rig, {
      bots: args.bots,
      drivers: args.drivers,
      district: args.district,
      prefix: 'fahrer',
    });
    const traffic = rig.shard.world.system<TrafficSystem>('traffic');
    const pedestrians = rig.shard.world.system<PedestriansSystem>('pedestrians');
    const total = Math.round(args.minutes * 60 * TICK_RATE);
    const all: number[] = [];
    let window: number[] = [];
    let windowBytes = 0;
    let late = 0;
    const started = performance.now();
    console.log(
      `${args.bots} Bots (${args.drivers} am Steuer) im Bezirk ${args.district}, ` +
        `${args.minutes} min ${args.lockstep ? 'im Zeitraffer' : 'in Echtzeit'}. Ctrl+C beendet.`,
    );
    for (let tick = 0; tick < total && !stopped; tick++) {
      const due = started + tick * TICK_MS;
      if (!args.lockstep) {
        const wait = due - performance.now();
        if (wait > 0) await sleep(wait);
        else if (wait < -TICK_MS) late++;
        clock.now = Date.now() - TICK_MS;
      }
      const elapsed = await fleetTick(rig, bots, clock);
      all.push(elapsed);
      window.push(elapsed);
      if ((tick + 1) % (10 * TICK_RATE) === 0) {
        const stats = rig.shard.drainStats();
        windowBytes = stats.counters.snapshot_bytes ?? 0;
        const p = percentiles(window);
        const counts = traffic.counts();
        console.log(
          `${((tick + 1) / TICK_RATE).toFixed(0).padStart(5)} s: Tick p50 ${p.p50.toFixed(2)} ms, ` +
            `p99 ${p.p99.toFixed(2)} ms, max ${p.max.toFixed(2)} ms; Snapshots ` +
            `${(windowBytes / 10 / args.bots / 1000).toFixed(1)} kB/s pro Client; NPC-Fahrzeuge ` +
            `${counts.driving} fahrend, ${counts.parked} geparkt, ${counts.simulated} voll simuliert; ` +
            `Passanten ${pedestrians.count()}; Worker p99 ${stats.vis.durationP99Ms.toFixed(2)} ms, ` +
            `Rückfälle ${stats.vis.fallbacks}; verspätete Ticks ${late}`,
        );
        window = [];
      }
    }
    const p = percentiles(all);
    const result = {
      bots: args.bots,
      drivers: args.drivers,
      district: args.district,
      lockstep: args.lockstep,
      ticks: all.length,
      tick: p,
      lateTicks: late,
      kicks: telemetry.count('kick'),
      protocolErrors: bots.reduce((sum, bot) => sum + bot.client.protocolErrors, 0),
    };
    writeMeasurement('bots-drive', result);
    console.log(
      `Ende nach ${all.length} Ticks: p50 ${p.p50.toFixed(2)} ms, p99 ${p.p99.toFixed(2)} ms, ` +
        `max ${p.max.toFixed(2)} ms, ${late} verspätete Ticks, ${result.kicks} Rauswürfe. ` +
        'Messung: node_modules/.cache/heatrush/bots-drive.json',
    );
  } finally {
    process.off('SIGINT', stop);
    process.off('SIGTERM', stop);
    await rig.dispose();
  }
}

main().catch((error: unknown) => {
  console.error(error);
  process.exitCode = 1;
});
