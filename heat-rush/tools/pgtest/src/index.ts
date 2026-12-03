// Wegwerf-PostgreSQL für Tests (Entwurf M4, Abschnitt 8.1). Startet die lokalen Binärdateien in
// einem Temp-Verzeichnis auf einem freien Port über 3200 und räumt danach alles weg. Kein npm-Paket:
// Das Werkzeug soll ohne Datenbank-Treiber laufen, damit es jedes Paket benutzen kann.
import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { chownSync, existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { randomInt } from 'node:crypto';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

export interface PgServer {
  /** Verbindungs-URL zur Datenbank `postgres` als Superuser `postgres`. */
  readonly url: string;
  readonly port: number;
  /** Temp-Verzeichnis mit Daten, Socket und Protokoll. Nach stop() gelöscht. */
  readonly dir: string;
  /** Beendet den Server (schnelles Herunterfahren) und löscht das Temp-Verzeichnis. */
  stop(): Promise<void>;
}

export interface StartOptions {
  /** Verzeichnis mit `initdb`, `postgres`, `pg_isready`. Standard: HR_PG_BIN oder Version 16. */
  binDir?: string;
  /** Zeit bis der Server antworten muss. */
  startTimeoutMs?: number;
}

const DEFAULT_BIN = '/usr/lib/postgresql/16/bin';
// Der Port des Rauchtests und die festen Ports der Entwicklung bleiben frei.
const RESERVED_PORTS = new Set([3101, 3102, 5273, 5432]);

export function findPgBin(explicit?: string): string {
  const candidates = [explicit, process.env.HR_PG_BIN, DEFAULT_BIN];
  if (existsSync('/usr/lib/postgresql')) {
    for (const v of readdirSync('/usr/lib/postgresql').sort().reverse()) {
      candidates.push(join('/usr/lib/postgresql', v, 'bin'));
    }
  }
  for (const dir of candidates) {
    if (dir !== undefined && dir !== '' && existsSync(join(dir, 'postgres'))) return dir;
  }
  // Fehlt PostgreSQL, schlägt der Test fehl. Es wird nichts übersprungen (Entwurf 8.1).
  throw new Error(
    `PostgreSQL nicht gefunden (gesucht in ${DEFAULT_BIN} und HR_PG_BIN). Für Tests mit Datenbank ` +
      'PostgreSQL 16 installieren oder HR_TEST_DATABASE_URL setzen.',
  );
}

interface PgUser {
  uid: number;
  gid: number;
}

/** Als root darf PostgreSQL nicht laufen: Dann übernimmt der Systembenutzer `postgres`. */
function serviceUser(): PgUser | undefined {
  if (typeof process.getuid !== 'function' || process.getuid() !== 0) return undefined;
  const passwd = readFileSync('/etc/passwd', 'utf8');
  for (const line of passwd.split('\n')) {
    const parts = line.split(':');
    if (parts[0] === 'postgres' && parts[2] !== undefined && parts[3] !== undefined) {
      return { uid: Number(parts[2]), gid: Number(parts[3]) };
    }
  }
  throw new Error('Als root gestartet, aber es gibt keinen Systembenutzer "postgres".');
}

function portFree(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const srv = createServer();
    srv.once('error', () => resolve(false));
    srv.listen(port, '127.0.0.1', () => srv.close(() => resolve(true)));
  });
}

async function pickPort(): Promise<number> {
  // Zufällig statt fortlaufend: Mehrere Testläufe auf derselben Maschine treffen sich selten.
  for (let i = 0; i < 50; i++) {
    const port = randomInt(3201, 60_000);
    if (RESERVED_PORTS.has(port)) continue;
    if (await portFree(port)) return port;
  }
  throw new Error('Kein freier Port über 3200 für PostgreSQL gefunden.');
}

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

// Der Wächter startet den Postmaster und beendet ihn, sobald der Testprozess verschwindet, auch
// nach SIGKILL. So bleibt nie ein PostgreSQL-Prozess oder ein Datenverzeichnis zurück.
const WATCHDOG = `
"$PGBIN/postgres" -D "$ROOT/data" -p "$PORT" -k "$ROOT" \\
  -c listen_addresses=127.0.0.1 -c fsync=off -c synchronous_commit=off \\
  -c full_page_writes=off -c max_connections=200 -c log_min_messages=fatal \\
  >"$ROOT/log" 2>&1 &
PG=$!
cleanup() { kill -INT "$PG" 2>/dev/null; wait "$PG" 2>/dev/null; rm -rf "$ROOT"; exit 0; }
trap cleanup TERM INT HUP
while [ -d "/proc/$OWNER" ] && kill -0 "$PG" 2>/dev/null; do sleep 1 & wait $!; done
cleanup
`;

/** Startet einen frischen Server. Jeder Aufruf hat sein eigenes Verzeichnis und seinen Port. */
export async function startPostgres(options: StartOptions = {}): Promise<PgServer> {
  const bin = findPgBin(options.binDir);
  const user = serviceUser();
  const timeoutMs = options.startTimeoutMs ?? 30_000;
  // Bis zu drei Versuche: Ein anderer Prozess kann den Port zwischen Prüfung und Start belegen.
  let lastError = '';
  for (let attempt = 0; attempt < 3; attempt++) {
    const started = await startOnce(bin, user, timeoutMs);
    if (typeof started !== 'string') return started;
    lastError = started;
  }
  throw new Error(`PostgreSQL ließ sich nicht starten: ${lastError}`);
}

async function startOnce(
  bin: string,
  user: PgUser | undefined,
  timeoutMs: number,
): Promise<PgServer | string> {
  // Als root liegt das Verzeichnis direkt in /tmp: Der Benutzer postgres muss es erreichen können.
  const base = user !== undefined ? '/tmp' : tmpdir();
  const root = mkdtempSync(join(base, 'hr-pgtest-'));
  if (user !== undefined) chownSync(root, user.uid, user.gid);
  const ids = user !== undefined ? { uid: user.uid, gid: user.gid } : {};

  const init = spawnSync(
    join(bin, 'initdb'),
    ['-D', join(root, 'data'), '-U', 'postgres', '-A', 'trust', '-E', 'UTF8', '--locale=C'].concat([
      '--no-sync',
      '--no-instructions',
    ]),
    { ...ids, encoding: 'utf8', cwd: root },
  );
  if (init.status !== 0) {
    rmSync(root, { recursive: true, force: true });
    throw new Error(`initdb fehlgeschlagen: ${init.stderr || init.stdout || String(init.error)}`);
  }

  const port = await pickPort();
  const child: ChildProcess = spawn('/bin/sh', ['-c', WATCHDOG], {
    ...ids,
    cwd: root,
    detached: true,
    stdio: 'ignore',
    env: {
      PGBIN: bin,
      ROOT: root,
      PORT: String(port),
      OWNER: String(process.pid),
      PATH: '/usr/bin:/bin',
    },
  });
  let dead = false;
  const exited = new Promise<void>((resolve) =>
    child.once('exit', () => {
      dead = true;
      resolve();
    }),
  );
  const deadline = Date.now() + timeoutMs;
  while (!dead && Date.now() < deadline) {
    const ready = spawnSync(join(bin, 'pg_isready'), ['-h', '127.0.0.1', '-p', String(port), '-q']);
    if (ready.status === 0) return makeServer(root, port, child, exited);
    await sleep(100);
  }
  if (!dead) {
    child.kill('SIGTERM');
    await exited;
    rmSync(root, { recursive: true, force: true });
    throw new Error(`PostgreSQL antwortet nicht innerhalb von ${timeoutMs} ms.`);
  }
  // Der Wächter hat das Verzeichnis samt Protokoll schon gelöscht.
  rmSync(root, { recursive: true, force: true });
  return `Server auf Port ${port} beendet sich sofort`;
}

function makeServer(
  root: string,
  port: number,
  child: ChildProcess,
  exited: Promise<void>,
): PgServer {
  let stopping: Promise<void> | undefined;
  const onExit = (): void => {
    // Letzte Rettung beim Beenden des Testprozesses: Der Wächter räumt danach selbst auf.
    try {
      if (child.pid !== undefined) process.kill(child.pid, 'SIGTERM');
    } catch {
      // schon beendet
    }
  };
  process.once('exit', onExit);
  return {
    url: `postgres://postgres@127.0.0.1:${port}/postgres`,
    port,
    dir: root,
    stop(): Promise<void> {
      stopping ??= (async () => {
        process.removeListener('exit', onExit);
        child.kill('SIGTERM');
        // Der Zeitgeber darf den Prozess nicht am Leben halten, wenn der Server schneller endet.
        let timer: ReturnType<typeof setTimeout> | undefined;
        const timeout = new Promise<'timeout'>((resolve) => {
          timer = setTimeout(() => resolve('timeout'), 15_000);
          timer.unref();
        });
        const result = await Promise.race([exited.then(() => 'exited' as const), timeout]);
        clearTimeout(timer);
        if (result === 'timeout') {
          child.kill('SIGKILL');
          killPostmaster(root);
        }
        rmSync(root, { recursive: true, force: true });
      })();
      return stopping;
    },
  };
}

function killPostmaster(root: string): void {
  try {
    const pid = Number(readFileSync(join(root, 'data', 'postmaster.pid'), 'utf8').split('\n')[0]);
    if (Number.isInteger(pid) && pid > 0) process.kill(pid, 'SIGQUIT');
  } catch {
    // kein Postmaster mehr
  }
}

/** Ersetzt in einer Server-URL den Datenbanknamen. */
export function withDatabase(url: string, database: string): string {
  const u = new URL(url);
  u.pathname = `/${database}`;
  return u.toString();
}
