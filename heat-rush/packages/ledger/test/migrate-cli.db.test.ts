// `pnpm db:migrate` (packages/ledger/src/migrate-cli.ts) gegen ein echtes PostgreSQL: Der Aufruf
// migriert genau einmal und gibt die Adresse nie aus, weil sie ein Passwort enthalten kann.
import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { Pool } from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { withDatabase } from '../../../tools/pgtest/src/index';
import { testServerUrl } from '../../../tools/pgtest/src/vitest';
import { migrationFiles } from '../src/migrate';

const ROOT = fileURLToPath(new URL('../../../', import.meta.url));
const CLI = fileURLToPath(new URL('../src/migrate-cli.ts', import.meta.url));

interface CliResult {
  code: number | null;
  stdout: string;
  stderr: string;
}

/** Startet den Aufruf wie `pnpm db:migrate`, aber nur mit den übergebenen Variablen. */
function runCli(env: Record<string, string>): Promise<CliResult> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ['--import', 'tsx', CLI], {
      cwd: ROOT,
      // Keine geerbte DATABASE_URL: Der Test bestimmt allein, welche Adresse der Aufruf sieht.
      env: { PATH: process.env.PATH ?? '', ...env },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk: Buffer) => (stdout += chunk.toString()));
    child.stderr.on('data', (chunk: Buffer) => (stderr += chunk.toString()));
    const timer = setTimeout(() => child.kill('SIGKILL'), 30_000);
    child.once('error', reject);
    child.once('close', (code) => {
      clearTimeout(timer);
      resolve({ code, stdout, stderr });
    });
  });
}

let admin: Pool;
let name: string;
let url: string;
let secret: string;

beforeAll(async () => {
  const server = await testServerUrl();
  admin = new Pool({ connectionString: server, max: 1 });
  admin.on('error', () => undefined);
  // Eine leere Datenbank: createTestDatabase migriert schon, das soll hier der Aufruf tun.
  name = `hr_cli_${process.pid}_${randomBytes(4).toString('hex')}`;
  await admin.query(`CREATE DATABASE ${name} TEMPLATE template0`);
  const target = new URL(withDatabase(server, name));
  // Das Test-PostgreSQL meldet ohne Passwort an (trust) und ignoriert es. Eine Adresse aus
  // HR_TEST_DATABASE_URL bringt ihr eigenes mit.
  if (target.password === '') target.password = `geheim-${randomBytes(6).toString('hex')}`;
  secret = decodeURIComponent(target.password);
  url = target.toString();
}, 60_000);

afterAll(async () => {
  await admin?.query(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`);
  await admin?.end();
});

function expectNoAddress(result: CliResult): void {
  for (const text of [result.stdout, result.stderr]) {
    expect(text).not.toContain(url);
    expect(text).not.toContain(secret);
  }
}

describe('pnpm db:migrate', () => {
  it('migriert eine leere Datenbank einmal und verrät die Adresse nicht', async () => {
    const first = await runCli({ MIGRATE_DATABASE_URL: url });
    expect(first.stderr).toBe('');
    expect(first.code).toBe(0);
    const files = migrationFiles();
    expect(files).toContain('001_ledger.sql');
    for (const file of files) expect(first.stdout).toContain(`Angewendet: ${file}`);
    expectNoAddress(first);

    const db = new Pool({ connectionString: url, max: 1 });
    try {
      const rows = await db.query<{ name: string }>(
        'SELECT name FROM schema_migrations ORDER BY 1',
      );
      expect(rows.rows.map((r) => r.name)).toEqual(files);
    } finally {
      await db.end();
    }

    // Zweiter Lauf über DATABASE_URL (Rückfall): nichts mehr zu tun.
    const second = await runCli({ DATABASE_URL: url });
    expect(second.code).toBe(0);
    expect(second.stdout).toContain('Nichts angewendet');
    expect(second.stdout).not.toContain('Angewendet:');
    expectNoAddress(second);
  });

  it('läuft ohne Adresse nicht und nennt bei einem Fehler nur den Code', async () => {
    const none = await runCli({});
    expect(none.code).toBe(1);
    expect(none.stderr).toContain('MIGRATE_DATABASE_URL');

    // Eine Datenbank, die es nicht gibt: PostgreSQL meldet 3D000 mit ihrem Namen. Ausgegeben
    // wird nur der Code, weder Adresse noch Passwort.
    const missing = new URL(url);
    missing.pathname = `/${name}_fehlt`;
    const failed = await runCli({ MIGRATE_DATABASE_URL: missing.toString() });
    expect(failed.code).toBe(1);
    expect(failed.stdout).toBe('');
    expect(failed.stderr).toContain('Code 3D000');
    for (const text of [failed.stdout, failed.stderr]) {
      expect(text).not.toContain(missing.toString());
      expect(text).not.toContain(secret);
      expect(text).not.toContain(`${name}_fehlt`);
    }
  });
});
