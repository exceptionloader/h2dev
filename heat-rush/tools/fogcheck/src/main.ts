/**
 * pnpm fog:check <Datei.hrcap>: wertet einen Mitschnitt aus (siehe check.ts).
 *
 *   --sample 0.01     Anteil der Einträge für die Referenzprüfung (Standard 1 %)
 *   --no-reference    Prüfung (b) auslassen
 *   --range 250       Sichtweite in Metern für Mitschnitte ohne Wetter und Tageszeit (vor M5)
 *   --seed 1          Startwert der Stichprobe
 *   --tiles <dir>     Kacheln eines gekachelten Levels (Port Solano) für die Referenz,
 *                     Standard: Umgebungsvariable TILES_DIR wie beim Server
 *
 * Ende mit Code 0, wenn der Mitschnitt besteht, sonst 1.
 */
import { getLevel } from '@heatrush/content';
import { checkCapture, formatReport } from './check';
import { openCapture } from './files';

function fail(message: string): never {
  console.error(message);
  process.exit(2);
}

async function main(): Promise<void> {
  const argv = process.argv.slice(2);
  let file: string | null = null;
  let sampleRate = 0.01;
  let reference = true;
  let viewRange = 250;
  let seed = 1;
  let tilesDir = process.env.TILES_DIR;
  for (let index = 0; index < argv.length; index++) {
    const arg = argv[index]!;
    if (arg === '--sample') sampleRate = Number(argv[++index]);
    else if (arg === '--no-reference') reference = false;
    else if (arg === '--range') viewRange = Number(argv[++index]);
    else if (arg === '--seed') seed = Number(argv[++index]);
    else if (arg === '--tiles') tilesDir = argv[++index];
    else if (arg.startsWith('--')) fail(`Unbekannte Option ${arg}`);
    else file = arg;
  }
  if (file === null) fail('Aufruf: pnpm fog:check <Datei.hrcap> [--sample 0.01] [--no-reference]');
  if (!(sampleRate >= 0 && sampleRate <= 1)) fail('--sample braucht einen Wert von 0 bis 1');
  if (!(viewRange > 0)) fail('--range braucht eine Zahl über 0');

  const capture = openCapture(file);
  const level = getLevel(capture.levelId);
  if (!level) fail(`Der Mitschnitt gehört zu Level ${capture.levelId}, das es nicht gibt`);
  const started = performance.now();
  const report = await checkCapture(capture.chunks, {
    level,
    sampleRate,
    reference,
    viewRange,
    seed,
    ...(tilesDir ? { tilesDir } : {}),
    onTick: (tick) => {
      if (tick % 1800 === 0) console.log(`  Tick ${tick} geprüft`);
    },
  });
  console.log(formatReport(report));
  console.log(`Dauer der Auswertung: ${((performance.now() - started) / 1000).toFixed(1)} s`);
  process.exit(report.ok ? 0 : 1);
}

void main();
