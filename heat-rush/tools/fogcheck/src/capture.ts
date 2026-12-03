/**
 * pnpm fog:capture: Abnahmelauf für das Fog-of-War (Prompt Kapitel 12, M3). 80 Bots spielen 10
 * Minuten in Echtzeit über echte WebSockets auf dem Blockviertel, die Sichtbarkeit rechnet im
 * Worker mit der gebackenen Tabelle. Der Mitschnitt wird geschrieben und danach ausgewertet.
 *
 *   --minutes 10      Dauer in Echtzeit (Standard 10)
 *   --ticks 3600      Dauer in Ticks statt in Minuten
 *   --bots 80         Zahl der Bots
 *   --lockstep        Zeitraffer im Gleichschritt statt Echtzeit
 *   --no-worker       Sichtbarkeit im Haupt-Thread (nur zur Fehlersuche)
 *   --out <Datei>     Ziel (Standard: node_modules/.cache/heatrush/fog.hrcap)
 *   --no-check        nur mitschneiden, nicht auswerten
 *   --seed 1          Startwert für Bots und Server
 *
 * Ende mit Code 0, wenn der Mitschnitt besteht, sonst 1.
 */
import { closeSync, mkdirSync, openSync, writeSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { FOGTEST_LEVEL } from '@heatrush/content';
import { TICK_RATE } from '@heatrush/protocol';
import { checkCapture, formatReport } from './check';
import { openCapture } from './files';
import { ensurePvs } from './pvs';
import { runCapture } from './run';

function fail(message: string): never {
  console.error(message);
  process.exit(2);
}

async function main(): Promise<void> {
  const argv = process.argv.slice(2);
  const root = resolve(dirname(fileURLToPath(import.meta.url)), '../../..');
  let minutes = 10;
  let ticks = 0;
  let bots = 80;
  let lockstep = false;
  let worker = true;
  let check = true;
  let seed = 1;
  let out = resolve(root, 'node_modules/.cache/heatrush/fog.hrcap');
  const number = (text: string | undefined, name: string): number => {
    const value = Number(text);
    if (text === undefined || !(value > 0)) fail(`${name} braucht eine Zahl über 0`);
    return value;
  };
  for (let index = 0; index < argv.length; index++) {
    const arg = argv[index]!;
    if (arg === '--minutes') minutes = number(argv[++index], arg);
    else if (arg === '--ticks') ticks = Math.floor(number(argv[++index], arg));
    else if (arg === '--bots') bots = Math.floor(number(argv[++index], arg));
    else if (arg === '--seed') seed = Math.floor(number(argv[++index], arg));
    else if (arg === '--lockstep') lockstep = true;
    else if (arg === '--no-worker') worker = false;
    else if (arg === '--no-check') check = false;
    else if (arg === '--out') out = resolve(argv[++index] ?? fail('--out braucht einen Pfad'));
    else fail(`Unbekannte Option ${arg}`);
  }
  if (bots > 128) fail('Ein Shard hat höchstens 128 Plätze');
  if (ticks === 0) ticks = Math.round(minutes * 60 * TICK_RATE);

  const level = FOGTEST_LEVEL;
  console.log(`Sichtbarkeits-Tabelle für "${level.name}" ...`);
  const pvs = await ensurePvs(level);
  console.log(
    pvs.baked
      ? `  gebacken in ${(pvs.bakeMs / 1000).toFixed(1)} s nach ${pvs.file}`
      : `  ${pvs.file}`,
  );

  mkdirSync(dirname(out), { recursive: true });
  const fd = openSync(out, 'w');
  let position = 12;
  console.log(
    `Mitschnitt: ${bots} Bots, ${ticks} Ticks, ${lockstep ? 'Zeitraffer' : 'Echtzeit'}, ` +
      `Sichtbarkeit ${worker ? 'im Worker' : 'im Haupt-Thread'}`,
  );
  let result;
  try {
    result = await runCapture({
      level,
      bots,
      ticks,
      mode: lockstep ? 'lockstep' : 'realtime',
      worker,
      pvsFile: pvs.file,
      seed,
      // Die Seiten beginnen 180 m auseinander: Zuerst laufen alle in die mittleren Blöcke.
      first: { minX: -56, maxX: 56, minZ: -56, maxZ: 56 },
      sink: (chunk) => {
        writeSync(fd, chunk, 0, chunk.byteLength, position);
        position += chunk.byteLength;
      },
      onProgress: (done, total) => console.log(`  Tick ${done} von ${total}`),
    });
    writeSync(fd, result.header, 0, result.header.byteLength, 0);
  } finally {
    closeSync(fd);
  }
  const seconds = result.ticks / TICK_RATE;
  console.log(`Geschrieben: ${out} (${(position / 1e6).toFixed(1)} MB)`);
  console.log(
    `Tick im Haupt-Thread: p50 ${result.tickMs.p50.toFixed(2)} ms, p99 ${result.tickMs.p99.toFixed(2)} ms, ` +
      `max ${result.tickMs.max.toFixed(2)} ms`,
  );
  console.log(
    `Sichtbarkeit: ${result.vis.passes} Durchläufe, ${(result.vis.rays / seconds).toFixed(0)} Strahlen/s, ` +
      `p50 ${result.vis.durationP50Ms.toFixed(2)} ms, p99 ${result.vis.durationP99Ms.toFixed(2)} ms, ` +
      `Rückfälle ${result.vis.fallbacks}, Neustarts ${result.vis.workerRestarts}`,
  );
  console.log(
    `Bots: ${JSON.stringify(result.started)}, geöffnete Container ${result.containersOpened}`,
  );
  console.log(`Zähler: ${JSON.stringify(result.counters)}`);
  console.log(
    `Rauswürfe ${result.kicks}, Verstöße ${result.violations}, Protokollfehler ${result.protocolErrors}`,
  );
  if (!check) process.exit(0);

  console.log('Auswertung ...');
  const report = await checkCapture(openCapture(out).chunks, {
    level,
    onTick: (tick) => {
      if (tick % 1800 === 0) console.log(`  Tick ${tick} geprüft`);
    },
  });
  console.log(formatReport(report));
  process.exit(report.ok && result.vis.fallbacks === 0 ? 0 : 1);
}

void main();
