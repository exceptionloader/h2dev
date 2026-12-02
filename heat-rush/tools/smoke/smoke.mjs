#!/usr/bin/env node
/**
 * Rauchtest im echten Browser: startet API, Game-Server und Client und prüft in zwei Phasen.
 *
 * Phase 1 (Entwickler-Login): zwei Browserfenster, eins als Crew, eins als Polizei. Bewegung,
 * gegenseitige Sicht und die Seiten. Danach Kampf (M2): Anna (Crew) schießt, Ben (Polizei)
 * tasert sie, legt ihr Handschellen an, und Anna sieht den Zellen-Bildschirm. Gesteuert wird
 * über den Entwickler-Zugang window.__heatrush (aim, hold, selectSlot), wie mit Maus und Tasten.
 *
 * Phase 2 (nachgebautes Discord): Der API-Server läuft mit AUTH_MODE=discord, die Discord-HTTP-API
 * ersetzt mock-discord-http.mjs. Eine Seite spielt den Discord-Client und bettet das Spiel als
 * iframe ein, wie Discord es tut. Sie beantwortet das Protokoll des Embedded App SDK (Handshake,
 * READY, AUTHORIZE, AUTHENTICATE). Geprüft wird der ganze Anmeldeweg des Clients in Discord:
 * SDK, Code, /.proxy/api/token mit Instanzprüfung, Ticket, /.proxy/ws, Spiel.
 * Nicht geprüft: Discords echte CSP, der echte Proxy und das echte SDK-Gegenstück im Client.
 *
 * Braucht Playwright mit Chromium (nicht Teil der Projekt-Abhängigkeiten):
 *   pnpm add -Dw playwright && pnpm exec playwright install chromium
 * Das ändert package.json und pnpm-lock.yaml lokal. Diese Änderung nicht committen.
 * Aufruf: node tools/smoke/smoke.mjs [--screenshot pfad.png]
 * Mit --screenshot entsteht zusätzlich pfad-zelle.png: Annas Zellen-Bildschirm.
 */
import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { createRequire } from 'node:module';
import { createConnection } from 'node:net';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { MOCK_DISCORD } from './mock-discord-http.mjs';

const root = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const require = createRequire(import.meta.url);

let chromium;
try {
  ({ chromium } = require('playwright'));
} catch {
  console.error(
    'Playwright ist nicht installiert. Lokal installieren (nicht committen):\n' +
      '  pnpm add -Dw playwright && pnpm exec playwright install chromium',
  );
  process.exit(2);
}

const screenshotIndex = process.argv.indexOf('--screenshot');
const screenshotPath = screenshotIndex > 0 ? process.argv[screenshotIndex + 1] : null;

const API_PORT = 3101;
const GAME_PORT = 3102;
const CLIENT_PORT = 5273;
const ORIGIN = `http://127.0.0.1:${CLIENT_PORT}`;
/** Öffentliche Client-ID der nachgebauten Discord-Anwendung (Phase 2). */
const DISCORD_CLIENT_ID = '123456789012345678';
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
  // Für Phase 2. Außerhalb von Discord (Phase 1) liest der Client sie nicht.
  VITE_DISCORD_CLIENT_ID: DISCORD_CLIENT_ID,
};

const children = new Set();
/**
 * Startet einen Prozess in einer eigenen Prozessgruppe. So beendet stop() auch alles, was er
 * selbst gestartet hat (pnpm startet Vite als Kindprozess), und kein Port bleibt belegt.
 */
function start(name, command, args, cwd, extraEnv = {}) {
  const child = spawn(command, args, {
    cwd,
    env: { ...env, ...extraEnv },
    stdio: ['ignore', 'pipe', 'pipe'],
    detached: true,
  });
  const log = (chunk) => {
    if (process.env.SMOKE_VERBOSE) process.stderr.write(`[${name}] ${chunk}`);
  };
  child.stdout.on('data', log);
  child.stderr.on('data', log);
  child.exited = new Promise((resolve) => child.once('exit', resolve));
  children.add(child);
  return child;
}

/** Startet einen der beiden Server direkt mit Node und tsx (ohne pnpm dazwischen). */
function startServer(name, dir, extraArgs = [], extraEnv = {}) {
  return start(
    name,
    process.execPath,
    ['--import', 'tsx', ...extraArgs, 'src/main.ts'],
    join(root, 'apps', dir),
    extraEnv,
  );
}

function signal(child, name) {
  try {
    process.kill(-child.pid, name);
  } catch {
    // Schon beendet
  }
}

async function stop(child) {
  if (!children.has(child)) return;
  children.delete(child);
  if (child.exitCode !== null || child.signalCode !== null) return;
  signal(child, 'SIGTERM');
  const timer = setTimeout(() => signal(child, 'SIGKILL'), 5000);
  await child.exited;
  clearTimeout(timer);
}

function stopAll() {
  for (const child of children) signal(child, 'SIGTERM');
  children.clear();
}

function probe(port) {
  return new Promise((resolve) => {
    const socket = createConnection({ port, host: '127.0.0.1' });
    socket.once('connect', () => {
      socket.destroy();
      resolve(true);
    });
    socket.once('error', () => {
      socket.destroy();
      resolve(false);
    });
  });
}

async function waitForPort(port, open = true, timeoutMs = 30_000) {
  const deadline = Date.now() + timeoutMs;
  while ((await probe(port)) !== open) {
    if (Date.now() > deadline) {
      throw new Error(`Port ${port} wurde nicht ${open ? 'erreichbar' : 'frei'}`);
    }
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
}

async function health() {
  const response = await globalThis.fetch(`http://127.0.0.1:${GAME_PORT}/healthz`);
  return response.json();
}

async function waitFor(condition, what, timeoutMs = 15_000) {
  const deadline = Date.now() + timeoutMs;
  while (!(await condition())) {
    if (Date.now() > deadline) throw new Error(`Zeitüberschreitung: ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
}

function check(condition, message) {
  if (!condition) throw new Error(`Prüfung fehlgeschlagen: ${message}`);
  console.log(`  ok  ${message}`);
}

/** Seite, die den Discord-Client spielt: bettet das Spiel ein und beantwortet das SDK. */
function mockDiscordPage() {
  const frameUrl = `/?frame_id=smoke-frame&instance_id=${MOCK_DISCORD.instanceId}&platform=desktop`;
  return `<!doctype html>
<meta charset="utf-8">
<title>Discord (nachgebaut)</title>
<style>html, body { margin: 0; height: 100%; } iframe { border: 0; width: 100%; height: 100%; }</style>
<iframe src="${frameUrl}" allow="autoplay; fullscreen; pointer-lock"></iframe>
<script>
  window.seen = [];
  const user = ${JSON.stringify({
    username: MOCK_DISCORD.username,
    discriminator: '0',
    id: MOCK_DISCORD.userId,
    public_flags: 0,
  })};
  window.addEventListener('message', (event) => {
    if (!Array.isArray(event.data)) return;
    const [opcode, payload] = event.data;
    const reply = (message) => event.source.postMessage([1, message], '*');
    if (opcode === 0) {
      window.seen.push('HANDSHAKE');
      reply({ cmd: 'DISPATCH', evt: 'READY', nonce: null, data: { v: 1, config: {
        api_endpoint: '//discord.com/api', environment: 'production' } } });
      return;
    }
    if (opcode !== 1) return;
    const { cmd, nonce, args } = payload;
    window.seen.push(cmd);
    if (cmd === 'AUTHORIZE') {
      reply({ cmd, evt: null, nonce, data: { code: 'mock-code-' + args.client_id } });
    } else if (cmd === 'AUTHENTICATE') {
      reply({ cmd, evt: null, nonce, data: { access_token: args.access_token, user,
        scopes: ['identify'], expires: new Date(Date.now() + 3600e3).toISOString(),
        application: { id: '${DISCORD_CLIENT_ID}', description: '', name: 'HEAT RUSH' } } });
    } else if (cmd === 'USER_SETTINGS_GET_LOCALE') {
      reply({ cmd, evt: null, nonce, data: { locale: 'de' } });
    } else if (cmd === 'CAPTURE_LOG') {
      reply({ cmd, evt: null, nonce, data: null });
    } else {
      reply({ cmd, evt: 'ERROR', nonce, data: { code: 1000, message: 'nicht nachgebaut' } });
    }
  });
</script>`;
}

const PlayerStatus = { Alive: 0, Stunned: 2, Cuffed: 5, Jailed: 6 };
const TASER_SLOT = 1;

/**
 * Zielt mit der Schulterkamera auf die dargestellte Figur id, height Meter über ihren Füßen.
 * Die Kamera sitzt 2,2 m hinter und 0,5 m rechts vom Drehpunkt (packages/sim, CAMERA). Weil
 * der Strahl an der Kamera beginnt, wird die Richtung einige Male nachgerechnet. Liefert den
 * Abstand am Boden oder null, wenn die Figur nicht zu sehen ist.
 */
async function aimAt(page, id, height) {
  return page.evaluate(
    ([targetId, targetHeight]) => {
      const { client, aim } = window.__heatrush;
      const self = client.predictedState;
      const other = client.getRemoteEntities(performance.now()).find((e) => e.id === targetId);
      if (!other) return null;
      let yaw = Math.atan2(other.x - self.x, other.z - self.z);
      let pitch = 0;
      for (let i = 0; i < 6; i++) {
        const dir = {
          x: Math.sin(yaw) * Math.cos(pitch),
          y: Math.sin(pitch),
          z: Math.cos(yaw) * Math.cos(pitch),
        };
        const camera = {
          x: self.x + Math.cos(yaw) * 0.5 - dir.x * 2.2,
          y: self.y + 1.6 - dir.y * 2.2,
          z: self.z - Math.sin(yaw) * 0.5 - dir.z * 2.2,
        };
        const dx = other.x - camera.x;
        const dz = other.z - camera.z;
        yaw = Math.atan2(dx, dz);
        pitch = Math.atan2(other.y + targetHeight - camera.y, Math.hypot(dx, dz));
      }
      aim(yaw, pitch);
      return Math.hypot(other.x - self.x, other.z - self.z);
    },
    [id, height],
  );
}

const hold = (page, action, down) =>
  page.evaluate(([a, d]) => window.__heatrush.hold(a, d), [action, down]);

/** Drückt eine Aktion kurz (lange genug für mindestens einen Tick, auch bei wenigen FPS). */
async function tap(page, action) {
  await hold(page, action, true);
  await page.waitForTimeout(200);
  await hold(page, action, false);
}

const selfOf = (page) => page.evaluate(() => window.__heatrush.client.self);

/** Geht auf die Figur id zu, bis der Abstand höchstens distance Meter beträgt. */
async function walkTo(page, id, distance) {
  const deadline = Date.now() + 20_000;
  let gap = await aimAt(page, id, 1.2);
  await hold(page, 'moveForward', true);
  while (gap !== null && gap > distance && Date.now() < deadline) {
    await page.waitForTimeout(40);
    gap = await aimAt(page, id, 1.2);
  }
  await hold(page, 'moveForward', false);
  return gap;
}

/**
 * Kampf über die echte Oberfläche: Anna schießt (Heat), Ben tasert sie, legt Handschellen an,
 * Anna sieht den Zellen-Bildschirm. Ben steht am Spawn der Polizei, Anna läuft zu ihm hin.
 */
async function combatPhase(anna, ben, read) {
  console.log('Phase 1b: Kampf und Verhaftung');
  const annaId = await anna.evaluate(() => window.__heatrush.client.playerId);
  const benId = await ben.evaluate(() => window.__heatrush.client.playerId);

  // Ein Schuss mit der Pistole in die Luft: Wer eine tödliche Waffe abfeuert, ist gesucht.
  await anna.bringToFront();
  await anna.evaluate(() => window.__heatrush.aim(0, 0.6));
  await tap(anna, 'fire');
  await waitFor(async () => ((await selfOf(anna))?.heat ?? 0) >= 3, 'Anna hat Heat 3', 5000);
  check(true, 'Anna hat geschossen und ist gesucht (Heat 3)');

  const gap = await walkTo(anna, benId, 5);
  check(gap !== null && gap <= 5.5, `Anna steht vor Ben (${gap?.toFixed(1)} m)`);

  // Ben zieht den Taser (Slot 2, Ziehen dauert 12 Ticks) und trifft. Ein Fehlschuss leert das
  // Magazin: Der nächste Druck lädt nach, der übernächste schießt.
  await ben.bringToFront();
  await ben.evaluate((slot) => window.__heatrush.selectSlot(slot), TASER_SLOT);
  await ben.waitForTimeout(800);
  let stunned = false;
  for (let attempt = 0; attempt < 3 && !stunned; attempt++) {
    await aimAt(ben, annaId, 1.2);
    await tap(ben, 'fire');
    const deadline = Date.now() + 1500;
    while (!stunned && Date.now() < deadline) {
      stunned = (await selfOf(anna))?.status === PlayerStatus.Stunned;
      if (!stunned) await ben.waitForTimeout(50);
    }
    if (!stunned) {
      await tap(ben, 'fire');
      await ben.waitForTimeout(2800);
    }
  }
  check(stunned, 'Ben hat Anna mit dem Taser betäubt');
  // Meldungen stehen nur 6 Sekunden: Jede wird geprüft, solange sie steht. feed zählt alle
  // Meldungen seit dem Start, visible.feed sind die gerade sichtbaren.
  const feedOf = (page) =>
    page.evaluate(() => {
      const combat = window.__heatrush.getCombat();
      return { count: combat.feed, lines: combat.visible.feed };
    });
  await waitFor(
    async () => (await feedOf(ben)).lines.some((line) => line.includes('Anna')),
    'Ben sieht die Betäubung in der Meldungsliste',
    3000,
  );
  const afterStun = await feedOf(ben);
  check(true, `Ben sieht die Betäubung in der Meldungsliste (${afterStun.lines.join(' | ')})`);

  await walkTo(ben, annaId, 1.4);
  await aimAt(ben, annaId, 1.1);
  await hold(ben, 'interact', true);
  await waitFor(
    async () => ((await selfOf(anna))?.status ?? 0) >= PlayerStatus.Cuffed,
    'Anna ist gefesselt',
    5000,
  );
  await hold(ben, 'interact', false);
  check(true, 'Ben hat Anna Handschellen angelegt (2 Sekunden Interact)');
  await waitFor(
    async () => {
      const now = await feedOf(ben);
      return now.count > afterStun.count && now.lines.some((line) => line.includes('Anna'));
    },
    'Ben sieht die Verhaftung in der Meldungsliste',
    3000,
  );
  check(
    true,
    `Ben sieht die Verhaftung in der Meldungsliste (${(await feedOf(ben)).lines.join(' | ')})`,
  );

  await waitFor(
    () =>
      anna.evaluate(() => {
        const screen = window.document.querySelector('.downed');
        return (
          window.__heatrush.client.self?.status === 6 &&
          screen !== null &&
          !screen.hidden &&
          screen.dataset.kind === 'jailed'
        );
      }),
    'Anna sieht den Zellen-Bildschirm',
    5000,
  );
  if (screenshotPath) {
    const jailShot = screenshotPath.replace(/(\.png)?$/, '-zelle.png');
    await anna.bringToFront();
    await anna.screenshot({ path: jailShot });
    console.log(`  Bildschirmfoto Zelle: ${jailShot}`);
  }
  const jailed = await selfOf(anna);
  check(
    jailed.status === PlayerStatus.Jailed && jailed.statusTicks > 1200,
    `Anna sitzt in der Zelle und sieht den Zellen-Bildschirm (noch ${Math.ceil(jailed.statusTicks / 30)} s)`,
  );
  const annaView = await read(anna);
  check(annaView.status === 'playing', 'Anna bleibt verbunden');
}

async function main() {
  let api = startServer('api', 'api');
  startServer('game', 'game-server');
  start(
    'client',
    'pnpm',
    ['exec', 'vite', '--port', String(CLIENT_PORT), '--strictPort', '--host', '127.0.0.1'],
    join(root, 'apps', 'client'),
  );
  await Promise.all([waitForPort(API_PORT), waitForPort(GAME_PORT), waitForPort(CLIENT_PORT)]);

  const browser = await chromium.launch({
    args: ['--use-angle=swiftshader', '--enable-unsafe-swiftshader'],
  });
  const errors = [];
  const contexts = [];
  const open = async (name, side, viewport, deviceScaleFactor) => {
    const context = await browser.newContext({ viewport, deviceScaleFactor });
    contexts.push(context);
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

  console.log('Phase 1: Entwickler-Login');
  // Anna läuft zuerst allein und in einem kleinen Fenster, damit die Messung nicht unter dem
  // Software-Rendering der Testumgebung leidet. Ben kommt danach als Polizist dazu.
  const anna = await open('Anna', 'crew', { width: 640, height: 360 }, 1);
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
  if (frames >= 25) {
    check(
      after.stats.corrections <= 2,
      `Vorhersage brauchte ${after.stats.corrections} Korrekturen`,
    );
  } else {
    // Sichtbar machen, statt still zu überspringen: Sonst fällt nie auf, dass die Prüfung fehlt.
    console.log(`  --  Prüfung der Korrekturen übersprungen: nur ${frames} FPS (mindestens 25)`);
  }
  check(after.stats.maxCorrection < 2, 'keine Korrektur war größer als 2 m');

  const ben = await open('Ben', 'police', { width: 1280, height: 720 }, 2);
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
  // Jede Seite hat eigene Spawns: Ben steht am Sammelpunkt der Polizei, weit weg von der Crew.
  const apart = Math.hypot(
    benView.position.x - annaView.position.x,
    benView.position.z - annaView.position.z,
  );
  check(apart > 25, `Crew und Polizei starten getrennt (Abstand ${apart.toFixed(1)} m)`);

  // Seiten (Protokoll Version 2): 0 = Crew, 1 = Polizei. Bit 7 im Aussehen zeigt die Polizei.
  check(annaView.faction === 0, 'Anna spielt als Crew (Standard)');
  check(benView.faction === 1, 'Ben spielt als Polizei (?side=police)');
  check((annaView.remotes[0].look & 0x80) !== 0, 'Anna sieht Ben als Polizisten');
  check((seen.look & 0x80) === 0, 'Ben sieht Anna als Crew');
  check(
    annaView.self?.health === 100 && annaView.self?.status === 0,
    'Anna kennt ihren eigenen Zustand vom Server (Leben 100, lebt)',
  );

  await combatPhase(anna, ben, read);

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
  for (const context of contexts) await context.close();
  await waitFor(async () => (await health()).players === 0, 'Anna und Ben sind abgemeldet');

  console.log('Phase 2: Anmeldung über nachgebautes Discord');
  await stop(api);
  await waitForPort(API_PORT, false);
  const mock = pathToFileURL(join(root, 'tools', 'smoke', 'mock-discord-http.mjs')).href;
  api = startServer('api-discord', 'api', ['--import', mock], {
    AUTH_MODE: 'discord',
    DISCORD_CLIENT_ID,
    DISCORD_CLIENT_SECRET: 'smoke-client-secret',
    DISCORD_BOT_TOKEN: 'smoke-bot-token',
    ALLOWED_ORIGINS: ORIGIN,
  });
  await waitForPort(API_PORT);

  const context = await browser.newContext({ viewport: { width: 960, height: 540 } });
  const page = await context.newPage();
  const discordErrors = [];
  page.on('pageerror', (error) => discordErrors.push(error.message));
  page.on('console', (message) => {
    if (message.type() === 'error') discordErrors.push(message.text());
  });
  // Die Seite des "Discord-Clients" liegt auf demselben Origin wie das Spiel. Das SDK nimmt
  // Nachrichten nur von bekannten Origins an, der eigene gehört dazu.
  await page.route(`${ORIGIN}/mock-discord.html`, (route) =>
    route.fulfill({ contentType: 'text/html', body: mockDiscordPage() }),
  );
  await page.goto(`${ORIGIN}/mock-discord.html`);
  const frame = await (await page.waitForSelector('iframe')).contentFrame();
  // In Discord wählt der Spieler seine Seite im Spiel selbst.
  await frame.click('button[data-side="police"]', { timeout: 30_000 });
  await frame.waitForFunction(() => window.__heatrush?.client?.status === 'playing', null, {
    timeout: 30_000,
  });
  check(true, 'Spieler im iframe ist über Discord angemeldet und spielt');
  const sdkSteps = await page.evaluate(() => window.seen);
  check(
    ['HANDSHAKE', 'AUTHORIZE', 'AUTHENTICATE'].every((step) => sdkSteps.includes(step)),
    `Client spricht das SDK-Protokoll (${sdkSteps.filter((cmd) => cmd !== 'CAPTURE_LOG').join(', ')})`,
  );
  const faction = await frame.evaluate(() => window.__heatrush.client.faction);
  check(faction === 1, 'Die gewählte Seite (Polizei) kommt über das Ticket an');
  const status = await health();
  check(status.players === 1, `Game-Server meldet genau einen Spieler (${status.players})`);
  check(
    discordErrors.length === 0,
    `keine Fehler in der Browser-Konsole${discordErrors.length ? `: ${discordErrors.join(' | ')}` : ''}`,
  );
  await context.close();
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
