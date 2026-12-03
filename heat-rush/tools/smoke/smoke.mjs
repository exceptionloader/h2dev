#!/usr/bin/env node
/**
 * Rauchtest im echten Browser: startet API, Game-Server und Client und prüft in vier Phasen.
 *
 * Phase 1 (Entwickler-Login): zwei Browserfenster, eins als Crew, eins als Polizei. Bewegung,
 * gegenseitige Sicht und die Seiten. Danach Kampf (M2): Anna (Crew) schießt, Ben (Polizei)
 * tasert sie, legt ihr Handschellen an, und Anna sieht den Zellen-Bildschirm. Gesteuert wird
 * über den Entwickler-Zugang window.__heatrush (aim, hold, selectSlot), wie mit Maus und Tasten.
 *
 * Seit Protokoll 3 (M3) kennt ein Client fremde Figuren nur unter einem Handle, das der Server
 * pro Betrachter vergibt, ohne Namen und ohne Feld für die Seite. Die beiden Fenster sehen
 * jeweils genau eine fremde Figur: Gemeint ist immer "die andere", nie eine feste ID.
 *
 * Phase 2 (nachgebautes Discord): Der API-Server läuft mit AUTH_MODE=discord, die Discord-HTTP-API
 * ersetzt mock-discord-http.mjs. Eine Seite spielt den Discord-Client und bettet das Spiel als
 * iframe ein, wie Discord es tut. Sie beantwortet das Protokoll des Embedded App SDK (Handshake,
 * READY, AUTHORIZE, AUTHENTICATE). Geprüft wird der ganze Anmeldeweg des Clients in Discord:
 * SDK, Code, /.proxy/api/token mit Instanzprüfung, Ticket, /.proxy/ws, Spiel.
 * Nicht geprüft: Discords echte CSP, der echte Proxy und das echte SDK-Gegenstück im Client.
 *
 * Phase 3 (Fog-of-War, M3): Der Game-Server läuft neu mit dem Testlevel "Blockviertel"
 * (LEVEL_ID=2) und rechnet die Sichtbarkeit im Worker (VIS_WORKER=on). Anna öffnet eine Tür,
 * öffnet einen Container (Inhalt erst danach), schleicht und versteckt sich in einer Kiste. Cara
 * rennt außerhalb des Sehschlitzes vorbei: Anna bekommt sie nicht übertragen, sondern hört sie
 * auf dem Geräusch-Ring. Hinter einer Sichtschutzwand kommt Cara weiter nicht an, erst mit
 * freier Sicht erscheint sie unter einem Handle. Zum Schluss ein Fenster mit Touch-Emulation.
 * Orte und Wege gehören zum Blockviertel (packages/content/src/fogtest.ts).
 *
 * Phase 4 (Crime-Loop, M4): ein Wegwerf-PostgreSQL aus tools/pgtest (Temp-Verzeichnis, Port über
 * 3200), migriert mit dem Skript hinter `pnpm db:migrate`. Game-Server (Kioskviertel, LEVEL_ID=3)
 * und API buchen dort mit LEDGER=pg und den Rollen hr_shard und hr_api. Anna (Crew) läuft über das
 * Wegnetz der öffentlichen Level-Daten zu Kiosk A, bricht die Kasse auf und nimmt die Beute. Sie
 * ist gesucht, Ben (Polizei) wird dem Einsatz zugeteilt. Anna extrahiert am nächsten bekannten
 * Punkt, das Menü zeigt die Stücke im Schließfach, und der Verkauf hebt ihr Cash um genau den
 * Hehler-Preis. Zum Schluss prüft verifyLedger die Bücher. `--only-loop` startet nur Phase 4.
 *
 * Braucht Playwright mit Chromium (nicht Teil der Projekt-Abhängigkeiten):
 *   pnpm add -Dw playwright && pnpm exec playwright install chromium
 * Das ändert package.json und pnpm-lock.yaml lokal. Diese Änderung nicht committen.
 * Aufruf: node tools/smoke/smoke.mjs [--screenshot pfad.png]
 * Mit --screenshot entstehen zusätzlich pfad-zelle.png (Annas Zellen-Bildschirm) und
 * pfad-versteck.png (Annas Blick durch den Sehschlitz).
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

let chromium;
try {
  ({ chromium } = loadPlaywright());
} catch {
  console.error(
    'Playwright ist nicht installiert. Lokal installieren (nicht committen):\n' +
      '  pnpm add -Dw playwright && pnpm exec playwright install chromium',
  );
  process.exit(2);
}

const screenshotIndex = process.argv.indexOf('--screenshot');
const screenshotPath = screenshotIndex > 0 ? process.argv[screenshotIndex + 1] : null;
/** --only-loop: nur Phase 4 (zur Fehlersuche, die Abnahme läuft immer ganz). */
const onlyLoop = process.argv.includes('--only-loop');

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
 * Zielt mit der Schulterkamera auf die andere Figur, height Meter über ihren Füßen. Das ist
 * die einzige fremde Figur, die der Client gerade hält: Ihr Handle kann nach einem Sichtabriss
 * wechseln, deshalb wird sie jedes Mal neu gesucht. Die Kamera sitzt 2,2 m hinter und 0,5 m
 * rechts vom Drehpunkt (packages/sim, CAMERA). Weil der Strahl an der Kamera beginnt, wird die
 * Richtung einige Male nachgerechnet. Liefert den Abstand am Boden oder null, wenn die Figur
 * nicht zu sehen ist.
 */
async function aimAt(page, height) {
  return page.evaluate(
    ([targetHeight]) => {
      const { client, aim } = window.__heatrush;
      const self = client.predictedState;
      const other = client.getRemoteEntities(performance.now())[0];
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
    [height],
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

/** Geht auf die andere Figur zu, bis der Abstand höchstens distance Meter beträgt. */
async function walkTo(page, distance) {
  const deadline = Date.now() + 20_000;
  let gap = await aimAt(page, 1.2);
  await hold(page, 'moveForward', true);
  while (gap !== null && gap > distance && Date.now() < deadline) {
    await page.waitForTimeout(40);
    gap = await aimAt(page, 1.2);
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

  // Ein Schuss mit der Pistole in die Luft: Wer eine tödliche Waffe abfeuert, ist gesucht.
  await anna.bringToFront();
  await anna.evaluate(() => window.__heatrush.aim(0, 0.6));
  await tap(anna, 'fire');
  await waitFor(async () => ((await selfOf(anna))?.heat ?? 0) >= 3, 'Anna hat Heat 3', 5000);
  check(true, 'Anna hat geschossen und ist gesucht (Heat 3)');

  // Seit M4 macht aus einer Schutzzone heraus niemand Schaden (Prompt Kapitel 6). Ben verlässt
  // die Zone um den Spawn der Polizei (30/-30, halbe Kante 4 m), bevor Anna zu ihm kommt.
  await ben.bringToFront();
  await walkToPoint(ben, 24, -24, 0.5, false);
  const benAt = await positionOf(ben);
  check(
    Math.abs(benAt.x - 30) > 4.5 || Math.abs(benAt.z + 30) > 4.5,
    `Ben steht außerhalb der Schutzzone (${benAt.x.toFixed(1)}/${benAt.z.toFixed(1)})`,
  );
  await anna.bringToFront();

  // Anna geht bis auf rund 1,7 m an Ben heran (Handschellen reichen 2 m). So bleibt nach dem
  // Taser ohne Laufweg genug von den 5 Sekunden Betäubung für 2 Sekunden Handschellen.
  const gap = await walkTo(anna, 1.7);
  check(gap !== null && gap <= 1.9, `Anna steht vor Ben (${gap?.toFixed(1)} m)`);

  // Ben zieht den Taser (Slot 2, Ziehen dauert 12 Ticks) und trifft. Ein Fehlschuss leert das
  // Magazin: Der nächste Druck lädt nach, der übernächste schießt.
  await ben.bringToFront();
  await ben.evaluate((slot) => window.__heatrush.selectSlot(slot), TASER_SLOT);
  await ben.waitForTimeout(800);
  let stunned = false;
  for (let attempt = 0; attempt < 3 && !stunned; attempt++) {
    await aimAt(ben, 1.2);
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
    async () => (await feedOf(ben)).lines.length > 0,
    'Ben sieht die Betäubung in der Meldungsliste',
    3000,
  );
  const afterStun = await feedOf(ben);
  check(true, `Ben sieht die Betäubung in der Meldungsliste (${afterStun.lines.join(' | ')})`);
  // Eine fremde Figur hat keinen Namen auf der Leitung (Prompt 8.2): Die Zeile nennt keinen.
  check(
    !afterStun.lines.some((line) => line.includes('Anna')),
    'Die Meldung zur Betäubung nennt den Namen der Fremden nicht',
  );

  // Seit M3 beginnt eine Interaktion nur mit einem neuen Druck auf die Taste, und der Server
  // bricht sie ab, sobald sich der Polizist mehr als 0,3 m vom Startpunkt bewegt. Fiele der Druck
  // in einen Frame, in dem der Client Anna noch nicht als Ziel gefunden hat, oder in ein
  // Ausrollen, wirkte das weitere Halten nicht mehr. Deshalb erst stehen und zielen, bis Anna
  // das Ziel ist, dann drücken.
  await waitFor(
    async () => {
      await aimAt(ben, 1.1);
      const at = await positionOf(ben);
      return Math.hypot(at.vx, at.vz) < 0.05 && isHandle((await statsOf(ben)).target);
    },
    'Ben steht und hat Anna als Ziel im Blick',
    3000,
  );
  await hold(ben, 'interact', true);
  const trace = [];
  try {
    await waitFor(
      async () => {
        const [annaSelf, benSelf, benStats] = await Promise.all([
          selfOf(anna),
          selfOf(ben),
          statsOf(ben),
        ]);
        trace.push(
          `${annaSelf?.status}/${annaSelf?.statusTicks}:${benSelf?.activity}/${benStats.target}`,
        );
        return (annaSelf?.status ?? 0) >= PlayerStatus.Cuffed;
      },
      'Anna ist gefesselt',
      5000,
    );
  } catch (error) {
    // Verlauf (Annas Status/Restzeit : Bens Tätigkeit/Ziel), damit ein Fehlschlag seinen Grund
    // nennt.
    throw new Error(`${error.message} [${trace.filter((_, i) => i % 5 === 0).join(' ')}]`);
  }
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

/** Bereiche der IDs (packages/protocol, Protokoll 3): Handles fremder Figuren, dann Objekte. */
const isHandle = (id) => id >= 256 && id < 0xc000;
const isDoorId = (id) => id >= 0xc000 && id < 0xd000;
const isHideSpotId = (id) => id >= 0xd000 && id < 0xe000;
const isContainerId = (id) => id >= 0xe000;
const HidePhase = { None: 0, Hidden: 1, Leaving: 2 };
const SOUND_STEP = 1;
const SOUND_DOOR = 4;

const positionOf = (page) => page.evaluate(() => ({ ...window.__heatrush.client.predictedState }));
const senseOf = (page) => page.evaluate(() => window.__heatrush.getSense());
const statsOf = (page) => page.evaluate(() => window.__heatrush.getStats());
const remotesOf = (page) =>
  page.evaluate(() => {
    const { client } = window.__heatrush;
    return client.getRemoteEntities(performance.now()).map((entity) => entity.id);
  });
const aim = (page, yaw, pitch = -0.15) =>
  page.evaluate(([y, p]) => window.__heatrush.aim(y, p), [yaw, pitch]);

/** Läuft geradeaus zum Punkt (x, z), bis der Abstand höchstens stopAt Meter beträgt. */
async function walkToPoint(page, x, z, stopAt = 0.25, sprint = true) {
  const deadline = Date.now() + 30_000;
  await hold(page, 'sprint', sprint);
  await hold(page, 'moveForward', true);
  for (;;) {
    const at = await positionOf(page);
    const gap = Math.hypot(x - at.x, z - at.z);
    if (gap <= stopAt) break;
    if (Date.now() > deadline) {
      await hold(page, 'moveForward', false);
      throw new Error(
        `Zeitüberschreitung: Weg nach ${x}, ${z} endet bei ${at.x.toFixed(2)}, ${at.z.toFixed(2)}`,
      );
    }
    await aim(page, Math.atan2(x - at.x, z - at.z));
    // Kurz vor dem Ziel langsamer, damit die Figur nicht darüber hinausläuft.
    if (gap < 2.5) await hold(page, 'sprint', false);
    await page.waitForTimeout(gap < 1.2 ? 15 : 40);
  }
  await hold(page, 'moveForward', false);
  await hold(page, 'sprint', false);
  await page.waitForTimeout(350);
}

/** Wartet, bis ein Ziel der gewünschten Art im Blick und in Reichweite ist, und liefert seine ID. */
async function targetOf(page, accepts, what) {
  let target = 0;
  await waitFor(
    async () => {
      target = (await statsOf(page)).target;
      return accepts(target);
    },
    what,
    5000,
  );
  return target;
}

/**
 * Fog-of-War über die echte Oberfläche im Blockviertel (M3): Tür, Container, Schleichen,
 * Versteck, Geräusch statt Figur, Wand, Touch.
 */
async function fogPhase(browser) {
  const errors = [];
  const contexts = [];
  const open = async (name, options = {}) => {
    const context = await browser.newContext({
      viewport: { width: 640, height: 360 },
      deviceScaleFactor: 1,
      ...options,
    });
    contexts.push(context);
    const page = await context.newPage();
    page.on('pageerror', (error) => errors.push(`${name}: ${error.message}`));
    page.on('console', (message) => {
      if (message.type() === 'error') errors.push(`${name}: ${message.text()}`);
    });
    await page.goto(`http://127.0.0.1:${CLIENT_PORT}/?name=${name}&side=crew&level=2`);
    await page.waitForFunction(() => window.__heatrush?.client?.status === 'playing', null, {
      timeout: 60_000,
    });
    return page;
  };

  const anna = await open('Anna');
  await anna.waitForFunction(() => window.__heatrush.client.stats.snapshotsReceived > 10);
  let sense = await senseOf(anna);
  check(
    sense.hint === null && !sense.hidden && sense.container === null,
    'Anna spielt im Blockviertel: kein Hinweis, kein Versteck, keine Liste',
  );

  // --- Tür: Südtür des Hauses vor dem Crew-Spawn, von der Straße aus.
  await walkToPoint(anna, -32, -60);
  await walkToPoint(anna, -32, -53.3, 0.2, false);
  await aim(anna, 0, -0.1);
  const door = await targetOf(anna, isDoorId, 'eine Tür ist das Ziel im Blick');
  sense = await senseOf(anna);
  check(
    typeof sense.hint === 'string' && sense.hint.length > 0,
    `Hinweis an der Tür (${sense.hint})`,
  );
  const doorsOpen = sense.doorsOpen;
  await tap(anna, 'interact');
  await waitFor(
    () => anna.evaluate((id) => window.__heatrush.client.getObjects().get(id)?.state === 1, door),
    'die Tür ist laut Server offen',
    5000,
  );
  sense = await senseOf(anna);
  check(sense.doorsOpen === doorsOpen + 1, 'Anna hat die Tür geöffnet, die Szene zeigt sie offen');
  check(sense.tones[SOUND_DOOR] >= 1, 'die eigene Tür macht einen Ton');
  await anna.waitForTimeout(800);

  // --- Container: durch die Tür ins Haus, dann nach Westen zur Kasse.
  await walkToPoint(anna, -32, -49.6, 0.25, false);
  await walkToPoint(anna, -41.6, -49.8, 0.25, false);
  await aim(anna, Math.PI, -0.35);
  const container = await targetOf(anna, isContainerId, 'ein Container ist das Ziel im Blick');
  sense = await senseOf(anna);
  const known = await anna.evaluate((id) => window.__heatrush.client.getContents(id), container);
  check(
    sense.container === null && known === undefined,
    'vor dem Öffnen kennt der Client den Inhalt des Containers nicht',
  );
  await hold(anna, 'interact', true);
  await waitFor(
    async () => {
      const progress = (await senseOf(anna)).progress;
      return progress !== null && progress > 0 && progress < 1;
    },
    'der Fortschrittsring läuft',
    3000,
  );
  check(true, 'der Fortschrittsring läuft, solange Anna die Taste hält');
  await waitFor(
    async () => (await senseOf(anna)).container !== null,
    'die Liste des Inhalts erscheint',
    6000,
  );
  await hold(anna, 'interact', false);
  sense = await senseOf(anna);
  check(
    Array.isArray(sense.container),
    `nach dem Öffnen steht der Inhalt in der Liste (${sense.container.length} Einträge)`,
  );

  // --- Schleichen: unter 2 m/s macht der Server keine Schritte.
  await aim(anna, Math.PI / 2);
  const sneakFrom = await positionOf(anna);
  await hold(anna, 'sneak', true);
  await hold(anna, 'moveForward', true);
  await anna.waitForTimeout(1500);
  const sneakTo = await positionOf(anna);
  const sneaking = (await senseOf(anna)).sneaking;
  await hold(anna, 'moveForward', false);
  await hold(anna, 'sneak', false);
  const sneakSpeed = Math.hypot(sneakTo.vx, sneakTo.vz);
  check(
    sneaking && sneakSpeed > 1.5 && sneakSpeed <= 2.0,
    `Anna schleicht mit ${sneakSpeed.toFixed(2)} m/s (höchstens 2 m/s)`,
  );
  check(
    Math.hypot(sneakTo.x - sneakFrom.x, sneakTo.z - sneakFrom.z) > 1,
    'Anna kommt beim Schleichen voran',
  );

  // --- Versteck: zurück auf die Straße und zur Kiste hinter der Sichtschutzwand.
  await walkToPoint(anna, -32, -49.6, 0.3, false);
  await walkToPoint(anna, -32, -58);
  await walkToPoint(anna, -68, -58);
  await walkToPoint(anna, -68, -20.1);
  await walkToPoint(anna, -60.45, -20.1, 0.2, false);
  await aim(anna, Math.PI / 2, -0.2);
  const spot = await targetOf(anna, isHideSpotId, 'ein Versteck ist das Ziel im Blick');
  // Cara steigt erst jetzt ein: Sie steht am Crew-Spawn, rund 40 m entfernt und ohne Sicht.
  const cara = await open('Cara');
  await hold(anna, 'interact', true);
  await waitFor(
    async () => (await selfOf(anna))?.hidePhase === HidePhase.Hidden,
    'Anna sitzt im Versteck',
    6000,
  );
  await hold(anna, 'interact', false);
  const hiddenSelf = await selfOf(anna);
  sense = await senseOf(anna);
  check(
    hiddenSelf.hideSpot === spot && sense.hidden,
    'Anna sitzt im Versteck und sieht durch den Sehschlitz',
  );
  const slitView = await statsOf(anna);
  await aim(anna, 0, 1);
  await anna.waitForTimeout(250);
  const clamped = await statsOf(anna);
  check(
    Math.abs(clamped.yaw - slitView.yaw) <= 1.1 && Math.abs(clamped.pitch) <= 0.3,
    'der Blick bleibt im Kegel des Sehschlitzes',
  );
  if (screenshotPath) {
    const hideShot = screenshotPath.replace(/(\.png)?$/, '-versteck.png');
    await anna.bringToFront();
    await anna.screenshot({ path: hideShot });
    console.log(`  Bildschirmfoto Versteck: ${hideShot}`);
  }

  // --- Geräusch statt Figur: Cara rennt die Straße hinauf, außerhalb des Schlitzes.
  const stepTones = sense.tones[SOUND_STEP];
  await hold(cara, 'sprint', true);
  await hold(cara, 'moveForward', true);
  let heard = [];
  let seenWhileHidden = 0;
  for (let i = 0; i < 80 && heard.length === 0; i++) {
    const at = await positionOf(cara);
    if (at.z > -24) break;
    await aim(cara, Math.atan2(-66 - at.x, -18 - at.z));
    await anna.waitForTimeout(100);
    heard = (await senseOf(anna)).sounds;
    seenWhileHidden = Math.max(seenWhileHidden, (await remotesOf(anna)).length);
  }
  await hold(cara, 'moveForward', false);
  await hold(cara, 'sprint', false);
  sense = await senseOf(anna);
  check(
    heard.length > 0 && heard.every((mark) => mark.kind === SOUND_STEP),
    'Anna hört Caras Schritte: Der Geräusch-Ring zeigt sie an',
  );
  check(
    heard.every((mark) => Number.isInteger(mark.sector) && mark.sector >= 0 && mark.sector < 16),
    `das Geräusch nennt nur einen Sektor und eine Stufe (Sektor ${heard[0].sector}, Stufe ${heard[0].range})`,
  );
  check(sense.tones[SOUND_STEP] > stepTones, 'zum Geräusch spielt ein Ton');
  check(
    seenWhileHidden === 0,
    'Cara wird Anna dabei nicht übertragen (keine Figur ohne Sichtlinie)',
  );
  // Cara bleibt nicht am Westende der Wand stehen: Der Kamera-Bereich des Servers reicht vom
  // Ausgang der Kiste mit Vorhalt rund 5 m weit, also um das Wandende bei x = -64 herum. Dort
  // stünde sie je nach Umlaufzeit mal im Bereich, mal nicht. Hinter der Wandmitte deckt die
  // Wand auch den größten Bereich ab.
  await walkToPoint(cara, -57, -30);

  // --- Verlassen: neuer Druck auf "interagieren".
  await hold(anna, 'interact', true);
  await waitFor(
    async () => (await selfOf(anna))?.hidePhase !== HidePhase.Hidden,
    'Anna verlässt das Versteck',
    4000,
  );
  await hold(anna, 'interact', false);
  await waitFor(
    async () => (await selfOf(anna))?.hidePhase === HidePhase.None,
    'Anna steht wieder draußen',
    4000,
  );
  check(true, 'Anna hat das Versteck verlassen und steht am Ausgang');
  await anna.waitForTimeout(700);
  check(
    (await remotesOf(anna)).length === 0,
    'hinter der Sichtschutzwand kommt Cara weiter nicht an',
  );
  // Um die Wand herum: Jetzt liegt die Straße frei.
  await walkToPoint(anna, -68, -20.5, 0.3, false);
  const caraAt = await positionOf(cara);
  await aim(anna, Math.atan2(caraAt.x + 68, caraAt.z + 20.5), -0.05);
  let seen = [];
  await waitFor(
    async () => {
      seen = await remotesOf(anna);
      return seen.length === 1;
    },
    'Anna sieht Cara mit freier Sicht',
    5000,
  );
  check(seen[0] >= 256, 'mit freier Sicht erscheint Cara, unter einem Handle und ohne Namen');
  check((await senseOf(anna)).figures === 1, 'die Szene zeigt genau eine fremde Figur');

  // --- Touch (Emulation): Schleich-Ring im Stick und Knopf zum Interagieren.
  const finn = await open('Finn', {
    viewport: { width: 740, height: 360 },
    hasTouch: true,
    isMobile: true,
  });
  await finn.waitForTimeout(800);
  const touchUi = await finn.evaluate(() => ({
    touch: window.document.body.classList.contains('touch'),
    ring: window.document.querySelector('.touch-sneak-ring') !== null,
    interact: window.document.querySelector('.touch-interact') !== null,
  }));
  check(
    touchUi.touch && touchUi.ring && touchUi.interact,
    'Touch-Bedienung zeigt den Schleich-Ring im Stick und den Knopf zum Interagieren',
  );

  for (const [name, page] of [
    ['Anna', anna],
    ['Cara', cara],
  ]) {
    const status = await page.evaluate(() => window.__heatrush.client.status);
    check(status === 'playing', `${name} ist bis zum Ende verbunden (kein Rauswurf)`);
  }
  check(
    errors.length === 0,
    `keine Fehler in der Browser-Konsole${errors.length ? `: ${errors.join(' | ')}` : ''}`,
  );
  for (const context of contexts) await context.close();
}

// --- Phase 4: Crime-Loop (M4) ------------------------------------------------------------------

/** Wegwerf-PostgreSQL der Phase 4. Wird auch bei einem Fehler wieder gestoppt. */
let pgServer = null;

/**
 * TypeScript-Module des Projekts (Wegnetz, Level, Wegwerf-PostgreSQL, Ledger-Prüfung) über die
 * Lade-Schnittstelle von tsx. Der Rauchtest selbst bleibt reines JavaScript.
 */
async function loadTs(path) {
  const { tsImport } = await import('tsx/esm/api');
  return tsImport(pathToFileURL(join(root, path)).href, import.meta.url);
}

/** Startet node --import tsx mit einem Skript und wartet auf das Ende. Liefert den Exit-Code. */
function runScript(script, extraEnv) {
  const child = start('script', process.execPath, ['--import', 'tsx', script], root, extraEnv);
  return child.exited;
}

const isCrimeTargetId = (id) => id >= 0xf000 && id < 0xf400;
const CRIME_PHASE_OPEN = 2;
const STATUS_EXTRACTED = 7;
const EXTRACT_RUNNING = 1;
/** Der Punkt auf dem Dach (Prompt Kapitel 5): Das Wegnetz am Boden kommt dort nicht hin. */
const ROOF_POINT = 5;

/**
 * Läuft über das Wegnetz (tools/redteam NavGrid, nur aus den öffentlichen Level-Daten) zum Ziel,
 * wie ein Spieler mit Maus und Tasten: zielen, vorwärts, an Türen stehen bleiben und öffnen.
 */
async function walkPath(page, nav, doors, goal, stopAt = 0.3) {
  const start = await positionOf(page);
  const from = nav.nearestFree(start.x, start.z);
  const to = nav.nearestFree(goal.x, goal.z);
  const nodes = from < 0 || to < 0 ? null : nav.path(from, to);
  if (!nodes)
    throw new Error(
      `Kein Weg von ${start.x.toFixed(1)}/${start.z.toFixed(1)} nach ${goal.x}/${goal.z}`,
    );
  const points = nodes.map((node) => ({
    x: nav.nodeX(node),
    z: nav.nodeZ(node),
    door: nav.doorOf(node),
  }));
  const deadline = Date.now() + 90_000;
  let index = 0;
  let sprinting = true;
  await hold(page, 'sprint', true);
  await hold(page, 'moveForward', true);
  try {
    while (index < points.length) {
      const at = await positionOf(page);
      if (Date.now() > deadline) {
        const next = points[index];
        throw new Error(
          `Zeitüberschreitung auf dem Weg nach ${goal.x}/${goal.z}: Figur bei ` +
            `${at.x.toFixed(1)}/${at.z.toFixed(1)}, Knoten ${index + 1} von ${points.length} ` +
            `bei ${next.x}/${next.z}`,
        );
      }
      // Auf den nächstliegenden der kommenden Knoten vorrücken: Unter Last kommt die Position
      // seltener an, die Figur schneidet Ecken und verpasst einzelne Knoten. Ohne das kreist sie um
      // den folgenden Knoten, weil der verpasste nie als erreicht gilt.
      let nearest = index;
      let nearestGap = Infinity;
      for (let ahead = index; ahead < Math.min(points.length, index + 6); ahead++) {
        const gap = Math.hypot(points[ahead].x - at.x, points[ahead].z - at.z);
        if (gap < nearestGap) {
          nearest = ahead;
          nearestGap = gap;
        }
      }
      index = nearest;
      // Weiter zum nächsten Knoten, sobald der aktuelle erreicht ist (Knoten liegen 1 m auseinander).
      while (
        index < points.length - 1 &&
        Math.hypot(points[index].x - at.x, points[index].z - at.z) < 1.2
      ) {
        index++;
      }
      // Eine geschlossene Tür in den nächsten 2 m: stehen bleiben, zielen, öffnen.
      const ahead = points.slice(index, index + 3).find((point) => point.door !== 0);
      if (ahead) {
        const open = await page.evaluate(
          (id) => window.__heatrush.client.getObjects().get(id)?.state === 1,
          ahead.door,
        );
        if (!open) {
          await hold(page, 'moveForward', false);
          await hold(page, 'sprint', false);
          await page.waitForTimeout(400);
          const door = doors.get(ahead.door);
          // Auf 1,5 m an die Tür heran (Reichweite der Interaktion 2 m), dann zielen.
          const [doorX, , doorZ] = door.center;
          let here = await positionOf(page);
          if (Math.hypot(doorX - here.x, doorZ - here.z) > 1.6) {
            const dz = here.z < doorZ ? -1.5 : 1.5;
            await walkToPoint(page, doorX, doorZ + dz, 0.3, false);
            here = await positionOf(page);
          }
          await aim(page, Math.atan2(doorX - here.x, doorZ - here.z), -0.1);
          const state = await page.evaluate(
            (id) => JSON.stringify(window.__heatrush.client.getObjects().get(id) ?? null),
            ahead.door,
          );
          await targetOf(
            page,
            (id) => id === ahead.door,
            `die Tür ${ahead.door} (${doorX}/${doorZ}) auf dem Weg ist das Ziel, ` +
              `Figur bei ${here.x.toFixed(1)}/${here.z.toFixed(1)}, Stand ${state}`,
          );
          await tap(page, 'interact');
          await waitFor(
            () =>
              page.evaluate(
                (id) => window.__heatrush.client.getObjects().get(id)?.state === 1,
                ahead.door,
              ),
            'die Tür auf dem Weg ist offen',
            5000,
          );
          sprinting = points.length - index >= 5;
          await hold(page, 'sprint', sprinting);
          await hold(page, 'moveForward', true);
          continue;
        }
      }
      const last = index === points.length - 1;
      const target = points[Math.min(index + 1, points.length - 1)];
      const gap = Math.hypot(goal.x - at.x, goal.z - at.z);
      if (last && gap <= Math.max(stopAt, 1)) break;
      // Die letzten Meter ohne Rennen, sonst schießt die Figur unter Last über das Ziel hinaus.
      if (sprinting && points.length - index < 5) {
        sprinting = false;
        await hold(page, 'sprint', false);
      }
      await aim(page, Math.atan2(target.x - at.x, target.z - at.z));
      await page.waitForTimeout(40);
    }
  } finally {
    await hold(page, 'moveForward', false);
    await hold(page, 'sprint', false);
  }
  // Das letzte Stück genau, ohne Rennen.
  await walkToPoint(page, goal.x, goal.z, stopAt, false);
}

/**
 * Der Loop aus Entwurf 1.3 im Browser: Anna (Crew) bricht die Kasse von Kiosk A auf, nimmt die
 * Beute, ist gesucht, Ben (Polizei) wird zugeteilt, Anna extrahiert, das Schließfach zeigt die
 * Stücke, der Verkauf hebt das Cash um genau den Hehler-Preis. Game-Server und API buchen in einem
 * Wegwerf-PostgreSQL mit den Rollen hr_shard und hr_api, migriert mit pnpm db:migrate.
 */
async function loopPhase(browser) {
  const [{ NavGrid }, content, pgtest, ledger] = await Promise.all([
    loadTs('tools/redteam/src/bots.ts'),
    loadTs('packages/content/src/index.ts'),
    loadTs('tools/pgtest/src/index.ts'),
    loadTs('packages/ledger/src/index.ts'),
  ]);
  pgServer = await pgtest.startPostgres();
  const url = pgServer.url;
  const migrated = await runScript('packages/ledger/src/migrate-cli.ts', {
    MIGRATE_DATABASE_URL: url,
  });
  check(migrated === 0, 'pnpm db:migrate legt das Ledger in einer leeren Datenbank an');

  const ledgerEnv = { LEDGER: 'pg', DATABASE_URL: url, API_DATABASE_URL: url, SHARD_ID: 'smoke' };
  const game = startServer('game-kioskviertel', 'game-server', [], { ...ledgerEnv, LEVEL_ID: '3' });
  const api = startServer('api-loop', 'api', [], ledgerEnv);
  await Promise.all([waitForPort(API_PORT), waitForPort(GAME_PORT, true, 60_000)]);

  const errors = [];
  const contexts = [];
  const open = async (name, side) => {
    const context = await browser.newContext({
      viewport: { width: 640, height: 360 },
      deviceScaleFactor: 1,
    });
    contexts.push(context);
    const page = await context.newPage();
    page.on('pageerror', (error) => errors.push(`${name}: ${error.message}`));
    page.on('console', (message) => {
      if (message.type() === 'error') errors.push(`${name}: ${message.text()}`);
    });
    await page.goto(`http://127.0.0.1:${CLIENT_PORT}/?name=${name}&side=${side}&level=3`);
    await page.waitForFunction(() => window.__heatrush?.client?.status === 'playing', null, {
      timeout: 60_000,
    });
    await page.waitForFunction(() => window.__heatrush.client.stats.snapshotsReceived > 10);
    return page;
  };
  const anna = await open('Anna', 'crew');
  const ben = await open('Ben', 'police');
  check(true, 'Anna (Crew) und Ben (Polizei) spielen im Kioskviertel, Buchungen in PostgreSQL');
  const loopOf = (page) => page.evaluate(() => window.__heatrush.getLoop());

  // --- Kiosk A: Kasse aufbrechen. Die Theke steht im Haus 1/1, man steht dahinter (Norden).
  const nav = new NavGrid(content.LOOP_LEVEL);
  const doors = new Map((content.LOOP_LEVEL.doors ?? []).map((door) => [door.id, door]));
  const [kioskX, , kioskZ] = content.LOOP_MARKS.kiosks[0];
  await anna.bringToFront();
  await walkPath(anna, nav, doors, { x: kioskX, z: kioskZ + 1 }, 0.2);
  await aim(anna, Math.PI, -0.35);
  const kiosk = await targetOf(anna, isCrimeTargetId, 'die Kasse ist das Ziel im Blick');
  const phaseOf = () =>
    anna.evaluate((id) => (window.__heatrush.client.getObjects().get(id)?.state ?? 0) & 3, kiosk);
  await hold(anna, 'interact', true);
  try {
    await waitFor(
      async () => (await phaseOf()) === CRIME_PHASE_OPEN,
      'die Kasse ist offen',
      20_000,
    );
  } finally {
    await hold(anna, 'interact', false);
  }
  check(true, 'Anna hat die Kasse aufgebrochen (Interact halten, 8 Sekunden)');
  await waitFor(
    async () => ((await senseOf(anna)).container?.length ?? 0) > 0,
    'Anna sieht den Inhalt der Kasse',
    5000,
  );

  // --- Beute nehmen: Stück für Stück, jedes ist ein Wunsch an den Server.
  const contents = await anna.evaluate(
    (id) => [...(window.__heatrush.client.getContents(id) ?? [])],
    kiosk,
  );
  for (let slot = 0; slot < contents.length; slot++) {
    if (contents[slot] === 0) continue;
    const before = (await selfOf(anna)).carry.items;
    await anna.evaluate((s) => window.__heatrush.take(s), slot);
    await waitFor(
      async () => (await selfOf(anna)).carry.items > before,
      `Anna trägt das Stück aus Platz ${slot}`,
      5000,
    );
  }
  const carry = (await selfOf(anna)).carry;
  check(carry.items >= 2, `Anna trägt ${carry.items} Stücke im Wert von ${carry.value} Cash`);
  await waitFor(async () => (await selfOf(anna)).heat >= 1, 'Anna ist gesucht', 10_000);
  check(true, `Anna ist gesucht (Heat ${(await selfOf(anna)).heat})`);
  await waitFor(async () => (await loopOf(ben)).incident !== null, 'Ben ist zugeteilt', 15_000);
  check(true, `Ben ist dem Einsatz zugeteilt (${(await loopOf(ben)).incident})`);

  // --- Extraction am nächsten bekannten Punkt (nur wer Beute trägt, kennt sie).
  const points = (await selfOf(anna)).extract.points.filter((point) => point.id !== ROOF_POINT);
  check(points.length >= 3, `Anna kennt ${points.length} aktive Punkte am Boden`);
  const here = await positionOf(anna);
  const from = nav.nearestFree(here.x, here.z);
  let best = null;
  for (const point of points) {
    const goal = { x: point.x / 2, z: point.z / 2 };
    const path = nav.path(from, nav.nearestFree(goal.x, goal.z));
    if (path && (!best || path.length < best.length)) best = { point, goal, length: path.length };
  }
  check(best !== null, `Weg zu Punkt ${best?.point.id} (${best?.length} m)`);
  await walkPath(anna, nav, doors, best.goal, 1);
  const extractId = await anna.evaluate((id) => window.__heatrush.extract(id), best.point.id);
  check(extractId !== null, `Anna wünscht die Extraction an Punkt ${best.point.id}`);
  await waitFor(
    async () => (await selfOf(anna)).extract.phase === EXTRACT_RUNNING,
    'die Extraction läuft',
    5000,
  );
  const left = (await selfOf(anna)).extract.left;
  check(true, `Die Extraction läuft (${Math.ceil(left / 30)} s)`);
  await waitFor(
    async () => (await selfOf(anna)).status === STATUS_EXTRACTED,
    'Anna ist extrahiert',
    left * (1000 / 30) + 15_000,
  );
  check(true, 'Anna ist extrahiert (Buchung im Ledger, Status Extracted)');

  // --- Schließfach und Hehler im Menü.
  const menuOf = async () => (await loopOf(anna)).menu;
  await waitFor(
    async () => {
      const menu = await menuOf();
      return (
        menu.visible &&
        menu.mode === 'extracted' &&
        menu.locker === carry.items &&
        menu.inCity === false
      );
    },
    'das Menü zeigt die Stücke im Schließfach',
    15_000,
  );
  const stocked = await menuOf();
  check(true, `Schließfach: ${stocked.locker} Stücke, Hehler zahlt ${stocked.lockerValue} Cash`);
  await anna.evaluate(() => window.__heatrush.sellAll());
  await waitFor(
    async () => {
      const menu = await menuOf();
      return menu.locker === 0 && menu.cash === stocked.cash + stocked.lockerValue;
    },
    'der Verkauf hebt das Cash um den Hehler-Preis',
    10_000,
  );
  const sold = await menuOf();
  check(
    sold.cash - stocked.cash === stocked.lockerValue,
    `Verkauf hebt das Cash um genau den Hehler-Preis (${stocked.cash} -> ${sold.cash})`,
  );

  // --- Bücher: Jede Buchung stimmt, jedes Stück ist verkauft.
  const pool = ledger.createLedgerPool(url, { max: 1, applicationName: 'hr-smoke' });
  try {
    const report = await ledger.verifyLedger(pool);
    check(
      report.problems.length === 0,
      `verifyLedger findet nichts (${report.problems.join('; ')})`,
    );
    const states = await pool.query('SELECT state, count(*)::int AS n FROM items GROUP BY state');
    check(
      states.rows.length === 1 &&
        states.rows[0].state === 'sold' &&
        states.rows[0].n === carry.items,
      `alle ${carry.items} Stücke sind verkauft (${JSON.stringify(states.rows)})`,
    );
  } finally {
    await pool.end();
  }

  for (const [name, page] of [
    ['Anna', anna],
    ['Ben', ben],
  ]) {
    const status = await page.evaluate(() => window.__heatrush.client.status);
    check(status === 'playing', `${name} ist bis zum Ende verbunden (kein Rauswurf)`);
  }
  check(
    errors.length === 0,
    `keine Fehler in der Browser-Konsole${errors.length ? `: ${errors.join(' | ')}` : ''}`,
  );
  for (const context of contexts) await context.close();
  await stop(api);
  await stop(game);
  await pgServer.stop();
  pgServer = null;
}

async function main() {
  if (onlyLoop) {
    start(
      'client',
      'pnpm',
      ['exec', 'vite', '--port', String(CLIENT_PORT), '--strictPort', '--host', '127.0.0.1'],
      join(root, 'apps', 'client'),
    );
    await waitForPort(CLIENT_PORT);
    const browser = await chromium.launch({
      args: ['--use-angle=swiftshader', '--enable-unsafe-swiftshader'],
    });
    console.log('Phase 4: Crime-Loop im Kioskviertel (PostgreSQL)');
    await loopPhase(browser);
    await browser.close();
    return;
  }
  let api = startServer('api', 'api');
  let game = startServer('game', 'game-server');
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
  // Fremde haben seit Protokoll 3 kein Namensschild: Namen gibt es nur im eigenen Team.
  const annaView = await read(anna);
  check(
    annaView.remotes.length === 1 && !annaView.remotes[0].name,
    'Anna sieht Ben, aber nicht seinen Namen',
  );

  const benView = await read(ben);
  check(
    benView.remotes.length === 1 && !benView.remotes[0].name,
    'Ben sieht Anna, aber nicht ihren Namen',
  );
  // Das Handle vergibt der Server pro Betrachter (256 bis 49151), nie die Shard-ID der Figur.
  check(
    annaView.remotes[0].id >= 256 && benView.remotes[0].id >= 256,
    'Fremde Figuren tragen ein Handle, keine feste ID',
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

  // Seiten: Die eigene steht im Welcome (0 = Crew, 1 = Polizei). Bei Fremden ist die Seite kein
  // Datenfeld mehr (Protokoll 3): Man erkennt sie am Outfit, Uniformen sind die Outfits ab 32.
  // Das Outfit steht in den Bits 3 bis 8 des Aussehens.
  const isPolice = (look) => ((look >> 3) & 0x3f) >= 32;
  check(annaView.faction === 0, 'Anna spielt als Crew (Standard)');
  check(benView.faction === 1, 'Ben spielt als Polizei (?side=police)');
  check(isPolice(annaView.remotes[0].look), 'Anna sieht Ben in Uniform');
  check(!isPolice(seen.look), 'Ben sieht Anna ohne Uniform');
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

  console.log('Phase 3: Fog-of-War im Blockviertel (Worker)');
  await stop(api);
  await stop(game);
  await Promise.all([waitForPort(API_PORT, false), waitForPort(GAME_PORT, false)]);
  api = startServer('api-dev', 'api');
  // Der Server wartet beim Start auf den Sichtbarkeits-Worker: Der Port öffnet erst danach.
  game = startServer('game-blockviertel', 'game-server', [], { LEVEL_ID: '2', VIS_WORKER: 'on' });
  await Promise.all([waitForPort(API_PORT), waitForPort(GAME_PORT, true, 60_000)]);
  await fogPhase(browser);

  console.log('Phase 4: Crime-Loop im Kioskviertel (PostgreSQL)');
  await stop(api);
  await stop(game);
  await Promise.all([waitForPort(API_PORT, false), waitForPort(GAME_PORT, false)]);
  await loopPhase(browser);
  await browser.close();
}

/** Beendet alle Kindprozesse und das Wegwerf-PostgreSQL, auch nach einem Fehler. */
async function cleanup() {
  stopAll();
  const pg = pgServer;
  pgServer = null;
  await pg?.stop().catch(() => undefined);
}

for (const name of ['SIGINT', 'SIGTERM']) {
  process.once(name, () => {
    void cleanup().finally(() => process.exit(130));
  });
}

main()
  .then(async () => {
    await cleanup();
    console.log('Rauchtest bestanden.');
    process.exit(0);
  })
  .catch(async (error) => {
    await cleanup();
    console.error(error.message);
    process.exit(1);
  });
