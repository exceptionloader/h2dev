/**
 * Kindprozesse für die Abnahmetests (loop, economy-chaos): API oder Shard mit `node --import tsx`,
 * eine JSON-Zeile pro Ereignis auf stdout. Nur Tests; jeder Aufrufer beendet seine Prozesse
 * selbst (stop), damit nach dem Lauf nichts übrig bleibt.
 */
import { spawn, type ChildProcess } from 'node:child_process';

export interface JsonChild {
  child: ChildProcess;
  /** Die Zeile, auf die gewartet wurde (z. B. type "listening"). */
  ready: Record<string, unknown>;
  lines: Record<string, unknown>[];
  /** SIGTERM, nach 5 s SIGKILL. Wartet auf das Ende. */
  stop(): Promise<void>;
}

/**
 * Startet entry (relativ zu cwd) und wartet auf die erste JSON-Zeile mit type = readyType.
 * Endet der Prozess vorher oder dauert es zu lange, wirft die Funktion mit dem Ende von stderr.
 */
export function startJsonChild(
  entry: string,
  cwd: string,
  env: Record<string, string>,
  readyType: string,
  timeoutMs = 30_000,
): Promise<JsonChild> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ['--import', 'tsx', entry], {
      cwd,
      env: { ...process.env, ...env },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    const lines: Record<string, unknown>[] = [];
    let buffer = '';
    let stderr = '';
    let done = false;
    const stop = async (): Promise<void> => {
      if (child.exitCode !== null || child.signalCode !== null) return;
      const exited = new Promise<void>((finish) => child.once('exit', () => finish()));
      child.kill('SIGTERM');
      const timer = setTimeout(() => child.kill('SIGKILL'), 5000);
      await exited;
      clearTimeout(timer);
    };
    const guard = setTimeout(() => {
      if (done) return;
      done = true;
      child.kill('SIGKILL');
      reject(new Error(`${entry} startet nicht: ${stderr.slice(-600)}`));
    }, timeoutMs);
    child.stderr?.on('data', (chunk: Buffer) => {
      stderr += chunk.toString();
    });
    child.stdout?.on('data', (chunk: Buffer) => {
      buffer += chunk.toString();
      let index: number;
      while ((index = buffer.indexOf('\n')) >= 0) {
        const text = buffer.slice(0, index);
        buffer = buffer.slice(index + 1);
        let line: Record<string, unknown>;
        try {
          line = JSON.parse(text) as Record<string, unknown>;
        } catch {
          continue;
        }
        lines.push(line);
        if (!done && line.type === readyType) {
          done = true;
          clearTimeout(guard);
          resolve({ child, ready: line, lines, stop });
        }
      }
    });
    child.on('exit', (code, signal) => {
      if (done) return;
      done = true;
      clearTimeout(guard);
      reject(new Error(`${entry} endete (${code ?? signal}): ${stderr.slice(-600)}`));
    });
  });
}

/** Die API (apps/api) als Kindprozess mit LEDGER=pg und Entwickler-Anmeldung. */
export async function startApiChild(
  apiDir: string,
  options: { secret: string; databaseUrl: string; shardId: string },
): Promise<{ url: string; stop(): Promise<void> }> {
  const api = await startJsonChild(
    'src/main.ts',
    apiDir,
    {
      NODE_ENV: 'test',
      AUTH_MODE: 'dev',
      SESSION_SECRET: options.secret,
      API_HOST: '127.0.0.1',
      API_PORT: '0',
      LEDGER: 'pg',
      API_DATABASE_URL: options.databaseUrl,
      SHARD_ID: options.shardId,
      ALLOWED_ORIGINS: '',
      LOG_LEVEL: 'warn',
    },
    'listening',
  );
  return { url: `http://127.0.0.1:${String(api.ready.port)}`, stop: api.stop };
}

/** Konto-ID aus einem Ticket der API: Der Inhalt ist signiert, aber nicht geheim. */
export function uidOfTicket(ticket: string): string {
  const payload = ticket.split('.')[0] ?? '';
  return (JSON.parse(Buffer.from(payload, 'base64url').toString('utf8')) as { uid: string }).uid;
}

/** Eine Anfrage an die API mit JSON und optionaler Sitzung. */
export async function apiCall(
  baseUrl: string,
  method: 'GET' | 'POST',
  path: string,
  session: string | null,
  body?: unknown,
): Promise<{ status: number; body: Record<string, unknown> }> {
  const response = await fetch(`${baseUrl}${path}`, {
    method,
    headers: {
      ...(body === undefined ? {} : { 'content-type': 'application/json' }),
      ...(session === null ? {} : { authorization: `Bearer ${session}` }),
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const text = await response.text();
  return {
    status: response.status,
    body: text.length > 0 ? (JSON.parse(text) as Record<string, unknown>) : {},
  };
}
