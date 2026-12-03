/**
 * `pnpm perf:scene`: Budgets für Draw Calls und Dreiecke (docs/design/M5.md 1.3 Zeile 3, CI-Job
 * `budgets`). Öffnet die Messszene apps/client/bench.html im Dev-Server (Chromium, Software-
 * Rendering), wartet auf die Stadt und liest an 12 festen Blickpunkten die Zählwerte für die
 * Profile low (≤ 300 Draw Calls, ≤ 500.000 Dreiecke) und medium (≤ 800, ≤ 1,5 Mio.). Die
 * Belegung (79 Figuren, davon höchstens 24 voll, 40 Spieler- und 60 NPC-Fahrzeuge, 100
 * Passanten, Regen bei Nacht) baut bench.ts aus bench-model.ts.
 *
 * Endet mit Code 1, wenn ein Profil sein Budget reißt oder die Stadt nicht geladen wurde (dann
 * bewiese der Lauf nichts). Ergebnis: node_modules/.cache/heatrush/perf-scene.json.
 * PERF_PORT wählt den Port des Dev-Servers (Standard 3271).
 */
import {
  CHROMIUM_ARGS,
  ensureMapBuild,
  loadChromium,
  serveMap,
  startClient,
  writeResult,
} from './shared';

interface BenchSample {
  viewpoint: number;
  drawCalls: number;
  triangles: number;
  fullFigures: number;
  crowd: number;
  vehicles: number;
  rainDrops: number;
  frameMs: number;
}

interface BenchResult {
  profile: string;
  samples: BenchSample[];
  maxDrawCalls: number;
  maxTriangles: number;
  budget: { drawCalls: number; triangles: number } | null;
  pass: boolean;
}

const PORT = Number(process.env.PERF_PORT ?? 3271);
const PROFILES = ['low', 'medium'] as const;
/** Bilder pro Blickpunkt, bevor gezählt wird (Laden der Stufen, Instanzen). */
const FRAMES = Number(process.env.PERF_FRAMES ?? 20);

async function main(): Promise<void> {
  ensureMapBuild();
  const chromium = loadChromium();
  const client = await startClient(PORT);
  const browser = await chromium.launch({ args: CHROMIUM_ARGS });
  const errors: string[] = [];
  try {
    const context = await browser.newContext({ viewport: { width: 1280, height: 720 } });
    const page = await context.newPage();
    page.on('pageerror', (error) => errors.push(error.message));
    page.on('console', (message) => {
      if (message.type() === 'error') errors.push(message.text());
    });
    const map = await serveMap(page);
    const started = Date.now();
    await page.goto(`http://127.0.0.1:${PORT}/bench.html`, { timeout: 120_000 });
    await page.waitForFunction('window.__heatrushBench?.ready === true', undefined, {
      timeout: 180_000,
    });
    const readyMs = Date.now() - started;
    const results: BenchResult[] = [];
    for (const profile of PROFILES) {
      results.push(
        await page.evaluate<BenchResult>(`window.__heatrushBench.run('${profile}', ${FRAMES})`),
      );
    }
    const file = writeResult('perf-scene', { readyMs, map, results, errors });
    for (const result of results) {
      const budget = result.budget;
      console.log(
        `${result.profile.padEnd(6)}: höchstens ${result.maxDrawCalls} Draw Calls und ` +
          `${result.maxTriangles.toLocaleString('de-DE')} Dreiecke` +
          (budget
            ? ` (Budget ${budget.drawCalls} und ${budget.triangles.toLocaleString('de-DE')})`
            : '') +
          `, volle Figuren höchstens ${Math.max(...result.samples.map((s) => s.fullFigures))}: ` +
          (result.pass ? 'bestanden' : 'NICHT bestanden'),
      );
      for (const sample of result.samples) {
        console.log(
          `  Blickpunkt ${String(sample.viewpoint).padStart(2)}: ${sample.drawCalls} Draw Calls, ` +
            `${sample.triangles} Dreiecke, ${sample.fullFigures} voll, ${sample.crowd} Menge, ` +
            `${sample.vehicles} Fahrzeuge, ${sample.rainDrops} Tropfen, ${sample.frameMs.toFixed(0)} ms`,
        );
      }
    }
    console.log(
      `Stadt nach ${(readyMs / 1000).toFixed(1)} s bereit, ${map.served} Karten-Dateien ` +
        `ausgeliefert, ${map.missing.length} fehlten. Ergebnis: ${file}`,
    );
    const problems: string[] = [];
    // Ohne geladene Stadt zählt die Szene nur Figuren: Das wäre ein falsches "bestanden".
    if (map.served === 0) problems.push('keine Karten-Datei geladen');
    if (map.missing.length > 0)
      problems.push(`fehlende Karten-Dateien: ${map.missing.slice(0, 3).join(', ')}`);
    if (errors.length > 0) problems.push(`Fehler im Browser: ${errors.slice(0, 3).join(' | ')}`);
    for (const result of results) {
      if (result.samples.length !== 12)
        problems.push(`${result.profile}: ${result.samples.length} Blickpunkte statt 12`);
      if (!result.pass) problems.push(`${result.profile}: Budget gerissen`);
    }
    if (problems.length > 0) {
      console.error(`perf:scene NICHT bestanden: ${problems.join('; ')}`);
      process.exitCode = 1;
    } else {
      console.log('perf:scene bestanden');
    }
  } finally {
    await browser.close();
    await client.stop();
  }
}

main().catch((error: unknown) => {
  console.error(error);
  process.exitCode = 1;
});
