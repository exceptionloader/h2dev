#!/usr/bin/env node
/**
 * Rauchtest im echten Browser: startet API, Game-Server und Client, öffnet zwei Browserfenster,
 * meldet beide über den Entwickler-Login an (eins als Crew, eins als Polizei) und prüft, dass
 * Bewegung, gegenseitige Sicht und die Seiten funktionieren.
 *
 * Braucht Playwright mit Chromium (nicht Teil der Projekt-Abhängigkeiten):
 *   pnpm dlx playwright install chromium   und   pnpm add -Dw playwright
 * Aufruf: node tools/smoke/smoke.mjs [--screenshot pfad.png]
 */
import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { createRequire } from 'node:module';
import { createConnection } from 'node:net';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const require = createRequire(import.meta.url);

let chromium;
try {
  ({ chromium } = require('playwright'));
} catch {
  console.error('Playwright ist nicht installiert. Siehe Kommentar am Anfang dieser Datei.');
  process.exit(2);
}

const screenshotIndex = process.argv.indexOf('--screenshot');
const screenshotPath = screenshotIndex > 0 ? process.argv[screenshotIndex + 1] : null;

const API_PORT = 3101;
const GAME_PORT = 3102;
const CLIENT_PORT = 5273;
const env = {
  ...process.env,
  NODE_ENV: 'development',
  SESSION_SECRET: randomBytes(48).toString('base64url'),
  AUTH_MODE: 'dev',
  API_HOST: '127.0.0.1',
  API_PORT: String(API_PORT),
  GAME_HOST: '127.0.0.1',
  GAME_PORT: String(GAME_PORT),
  ALLOWED_ORIGINS: '',
  DEV_API_PORT: String(API_PORT),
  DEV_GAME_PORT: String(GAME_PORT),
};

const children = [];
function start(name, args, cwd) {
  const child = spawn('pnpm', args, { cwd, env, stdio: ['ignore', 'pipe', 'pipe'] });
  const log = (chunk) => {
    if (process.env.SMOKE_VERBOSE) process.stderr.write(`[${name}] ${chunk}`);
  };
  child.stdout.on('data', log);
  child.stderr.on('data', log);
  children.push(child);
  return child;
}

function stopAll() {
  for (const child of children) child.kill('SIGTERM');
}

function waitForPort(port, timeoutMs = 30_000) {
  const deadline = Date.now() + timeoutMs;
  return new Promise((resolve, reject) => {
    const attempt = () => {
      const socket = createConnection({ port, host: '127.0.0.1' });
      socket.once('connect', () => {
        socket.destroy();
        resolve();
      });
      socket.once('error', () => {
        socket.destroy();
        if (Date.now() > deadline) reject(new Error(`Port ${port} wurde nicht erreichbar`));
        else setTimeout(attempt, 200);
      });
    };
    attempt();
  });
}

function check(condition, message) {
  if (!condition) throw new Error(`Prüfung fehlgeschlagen: ${message}`);
  console.log(`  ok  ${message}`);
}

async function main() {
  start('api', ['exec', 'tsx', 'src/main.ts'], join(root, 'apps', 'api'));
  start('game', ['exec', 'tsx', 'src/main.ts'], join(root, 'apps', 'game-server'));
  start(
    'client',
    ['exec', 'vite', '--port', String(CLIENT_PORT), '--strictPort', '--host', '127.0.0.1'],
    join(root, 'apps', 'client'),
  );
  await Promise.all([waitForPort(API_PORT), waitForPort(GAME_PORT), waitForPort(CLIENT_PORT)]);

  const browser = await chromium.launch({
    args: ['--use-angle=swiftshader', '--enable-unsafe-swiftshader'],
  });
  const errors = [];
  const open = async (name, side = 'crew') => {
    const context = await browser.newContext({
      viewport: { width: 1280, height: 720 },
      deviceScaleFactor: 2,
    });
    const page = await context.newPage();
    page.on('pageerror', (error) => errors.push(`${name}: ${error.message}`));
    page.on('console', (message) => {
      if (message.type() === 'error') errors.push(`${name}: ${message.text()}`);
    });
    await page.goto(`http://127.0.0.1:${CLIENT_PORT}/?name=${name}&side=${side}`);
    await page.waitForFunction(() => window.__heatrush?.client?.status === 'playing', null, {
      timeout: 30_000,
    });
    return page;
  };

  // Anna läuft zuerst allein, damit die Messung nicht unter dem Software-Rendering der
  // Testumgebung leidet. Ben kommt danach als Polizist dazu.
  const anna = await open('Anna');
  check(true, 'Anna ist angemeldet und spielt');

  const read = (page) =>
    page.evaluate(() => {
      const { client } = window.__heatrush;
      const now = performance.now();
      return {
        status: client.status,
        faction: client.faction,
        self: client.self ? { health: client.self.health, status: client.self.status } : null,
        stats: { ...client.stats },
        position: { ...client.predictedState },
        remotes: client
          .getRemoteEntities(now)
          .map((entity) => ({ ...entity, name: client.getName(entity.id) })),
      };
    });

  await anna.waitForFunction(() => window.__heatrush.client.stats.snapshotsReceived > 5);
  const before = await read(anna);
  await anna.bringToFront();
  await anna.keyboard.down('KeyW');
  await anna.waitForTimeout(1200);
  await anna.keyboard.up('KeyW');
  await anna.waitForTimeout(500);
  const after = await read(anna);
  const walked = Math.hypot(
    after.position.x - before.position.x,
    after.position.z - before.position.z,
  );
  check(walked > 2, `Anna ist ${walked.toFixed(2)} m gelaufen`);
  const frames = await anna.evaluate(
    () =>
      new Promise((resolve) => {
        let count = 0;
        const startedAt = performance.now();
        const tick = () => {
          count++;
          if (performance.now() - startedAt >= 1000) resolve(count);
          else requestAnimationFrame(tick);
        };
        requestAnimationFrame(tick);
      }),
  );
  console.log(
    `  Bildrate ${frames} FPS, Korrekturen ${after.stats.corrections}, größte ${after.stats.maxCorrection.toFixed(3)} m, Eingabe-Latenz ${after.stats.rttMs.toFixed(0)} ms, Vorlauf ${after.stats.lead}`,
  );
  // Bei sehr niedriger Bildrate (Software-Rendering im Test) kommen Eingaben stoßweise an und
  // der Server rechnet zwischendurch selbst weiter. Dann sind Korrekturen normal und erwünscht.
  if (frames >= 25)
    check(
      after.stats.corrections <= 2,
      `Vorhersage brauchte ${after.stats.corrections} Korrekturen`,
    );
  check(after.stats.maxCorrection < 2, 'keine Korrektur war größer als 2 m');

  const ben = await open('Ben', 'police');
  check(true, 'Ben ist angemeldet und spielt');
  await anna.waitForFunction(
    () => window.__heatrush.client.getRemoteEntities(performance.now()).length === 1,
  );
  await ben.waitForFunction(
    () => window.__heatrush.client.getRemoteEntities(performance.now()).length === 1,
  );
  const annaView = await read(anna);
  check(annaView.remotes[0].name === 'Ben', 'Anna sieht Ben mit Namen');

  const benView = await read(ben);
  check(
    benView.remotes.length === 1 && benView.remotes[0].name === 'Anna',
    'Ben sieht Anna mit Namen',
  );
  const seen = benView.remotes[0];
  const offset = Math.hypot(seen.x - annaView.position.x, seen.z - annaView.position.z);
  check(offset < 0.5, `Ben sieht Anna an der richtigen Stelle (Abweichung ${offset.toFixed(2)} m)`);

  // Seiten (Protokoll Version 2): 0 = Crew, 1 = Polizei. Bit 7 im Aussehen zeigt die Polizei.
  check(annaView.faction === 0, 'Anna spielt als Crew (Standard)');
  check(benView.faction === 1, 'Ben spielt als Polizei (?side=police)');
  check((annaView.remotes[0].look & 0x80) !== 0, 'Anna sieht Ben als Polizisten');
  check((seen.look & 0x80) === 0, 'Ben sieht Anna als Crew');
  check(
    annaView.self?.health === 100 && annaView.self?.status === 0,
    'Anna kennt ihren eigenen Zustand vom Server (Leben 100, lebt)',
  );

  if (screenshotPath) {
    await ben.bringToFront();
    await ben.waitForTimeout(300);
    await ben.screenshot({ path: screenshotPath });
    console.log(`  Bildschirmfoto: ${screenshotPath}`);
  }
  check(
    errors.length === 0,
    `keine Fehler in der Browser-Konsole${errors.length ? `: ${errors.join(' | ')}` : ''}`,
  );
  await browser.close();
}

main()
  .then(() => {
    stopAll();
    console.log('Rauchtest bestanden.');
    process.exit(0);
  })
  .catch((error) => {
    stopAll();
    console.error(error.message);
    process.exit(1);
  });
