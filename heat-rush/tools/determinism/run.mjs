#!/usr/bin/env node
/**
 * Determinismus-Test über Laufzeitumgebungen hinweg: Dieselbe Eingabefolge läuft in Node und in
 * jedem verfügbaren Browser (Chromium, Firefox, WebKit). Die Hash-Ketten müssen gleich sein.
 *
 * Braucht Playwright mit den gewünschten Browsern (nicht Teil der Projekt-Abhängigkeiten):
 *   pnpm add -Dw playwright && pnpm exec playwright install chromium firefox webkit
 * Das ändert package.json und pnpm-lock.yaml lokal. Diese Änderung nicht committen.
 * Aufruf: node tools/determinism/run.mjs [ticks]
 * Fehlt ein Browser, wird er übersprungen und das im Ergebnis genannt. Nur Chromium zu prüfen
 * sagt wenig (gleiche JavaScript-Engine wie Node). Deshalb lassen sich Browser zur Pflicht
 * machen: DETERMINISM_REQUIRE=chromium,firefox,webkit. Startet einer davon nicht, schlägt der
 * Test fehl, statt ihn still zu überspringen (so in der CI).
 *
 * Seit M5 läuft auch eine Fahrzeug-Szene mit (sequence.ts), und jede Laufzeit misst danach die
 * Zeit eines Fahrzeug-Teilschritts. Die Zeit steht nur im Bericht: Ein Budget prüft der Lasttest
 * der Fahrzeuge im Server, der allein auf der Maschine läuft.
 */
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const require = createRequire(import.meta.url);
const ticks = Number(process.argv[2] ?? 10_000);

const BROWSERS = ['chromium', 'firefox', 'webkit'];
// Browser, die starten müssen. Ein Tippfehler darf die Pflicht nicht still aufheben.
const required = (process.env.DETERMINISM_REQUIRE ?? '')
  .split(',')
  .map((entry) => entry.trim())
  .filter(Boolean);
for (const name of required) {
  if (!BROWSERS.includes(name)) {
    console.error(`DETERMINISM_REQUIRE nennt einen unbekannten Browser: ${name}`);
    process.exit(2);
  }
}

/**
 * Playwright aus dem Projekt, sonst aus den globalen Modulen. Ein global installiertes
 * Playwright findet require nur über NODE_PATH, und `pnpm run` setzt NODE_PATH auf seine eigenen
 * Verzeichnisse. Deshalb zusätzlich das globale Verzeichnis neben dem laufenden Node.
 */
function loadPlaywright() {
  try {
    return require('playwright');
  } catch {
    const globalRoot = join(dirname(dirname(process.execPath)), 'lib', 'node_modules');
    return createRequire(join(globalRoot, 'noop.js'))('playwright');
  }
}

let playwright;
try {
  playwright = loadPlaywright();
} catch {
  console.error(
    'Playwright ist nicht installiert. Lokal installieren (nicht committen):\n' +
      '  pnpm add -Dw playwright && pnpm exec playwright install chromium firefox webkit',
  );
  process.exit(2);
}

// --- Node
const node = spawnSync('pnpm', ['exec', 'tsx', 'src/node-entry.ts', String(ticks)], {
  cwd: here,
  encoding: 'utf8',
  maxBuffer: 16 * 1024 * 1024,
});
if (node.status !== 0) {
  console.error(node.stderr);
  process.exit(1);
}
const { hashes: reference, timing: nodeTiming } = JSON.parse(node.stdout);
console.log(`Node ${process.version}: ${reference.length - 1} Hashes, ${reference.at(-1)}`);
const timings = [`Node ${process.version}: ${formatTiming(nodeTiming)}`];
if (reference.at(-1) !== 'rejected:0') {
  console.error('Die Simulation musste Bewegungen verwerfen. Das sollte nie passieren.');
  process.exit(1);
}

/** Zeit pro Teilschritt für den Bericht. */
function formatTiming(timing) {
  return (
    `${timing.microsPerSubstep.toFixed(1)} µs pro Fahrzeug-Teilschritt ` +
    `(Median aus 3 Durchgängen, bester ${timing.bestMicrosPerSubstep.toFixed(1)} µs, ` +
    `${timing.substeps} Teilschritte)`
  );
}

// --- Bundle für die Browser
const { build } = await import('vite');
const outDir = mkdtempSync(join(tmpdir(), 'heatrush-determinism-'));
await build({
  root: here,
  logLevel: 'error',
  configFile: false,
  build: {
    outDir,
    emptyOutDir: true,
    target: 'es2022',
    lib: {
      entry: join(here, 'src', 'browser-entry.ts'),
      formats: ['iife'],
      name: 'heatrushDeterminismBundle',
    },
  },
});
const bundleFile = readdirSync(outDir).find((file) => file.endsWith('.js'));
const bundle = readFileSync(join(outDir, bundleFile), 'utf8');
rmSync(outDir, { recursive: true, force: true });

// --- Browser
let failed = false;
let compared = 0;
for (const name of BROWSERS) {
  let browser;
  try {
    browser = await playwright[name].launch();
  } catch (error) {
    if (required.includes(name)) {
      failed = true;
      console.error(`${name}: Pflicht-Browser startet nicht (${String(error).split('\n')[0]})`);
    } else {
      console.log(`${name}: nicht installiert, übersprungen`);
    }
    continue;
  }
  try {
    const page = await browser.newPage();
    await page.setContent('<!doctype html><title>Determinismus</title>');
    await page.addScriptTag({ content: bundle });
    const hashes = await page.evaluate((count) => window.heatrushDeterminism(count), ticks);
    const timing = await page.evaluate(
      (count) => window.heatrushVehicleTiming(count),
      Math.min(ticks, 3_000),
    );
    timings.push(`${name} ${browser.version()}: ${formatTiming(timing)}`);
    compared++;
    const firstDiff = hashes.findIndex((hash, index) => hash !== reference[index]);
    if (firstDiff === -1 && hashes.length === reference.length) {
      console.log(`${name} ${browser.version()}: identisch`);
    } else {
      failed = true;
      console.error(
        `${name} ${browser.version()}: ABWEICHUNG ab Tick ${(firstDiff + 1) * 100} ` +
          `(${hashes[firstDiff]} statt ${reference[firstDiff]})`,
      );
    }
  } finally {
    await browser.close();
  }
}

console.log('Zeit pro Teilschritt (Bericht, kein Budget):');
for (const line of timings) console.log(`  ${line}`);

if (compared === 0) {
  console.error('Kein Browser verfügbar: nichts verglichen.');
  process.exit(2);
}
console.log(
  failed
    ? 'Determinismus-Test FEHLGESCHLAGEN.'
    : `Determinismus-Test bestanden (${compared} Browser).`,
);
process.exit(failed ? 1 : 0);
