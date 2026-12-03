// tools/pgtest (Entwurf M4, 8.1): Der Wegwerf-Server läuft auf einem freien Port über 3200 und
// hinterlässt nach dem Beenden weder Prozess noch Datenverzeichnis.
import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { findPgBin, startPostgres, withDatabase } from '../src/index';

describe('tools/pgtest', () => {
  it('startet PostgreSQL 16 auf einem Port über 3200 und räumt danach alles weg', async () => {
    const server = await startPostgres();
    try {
      expect(server.port).toBeGreaterThan(3200);
      expect([3101, 3102, 5273]).not.toContain(server.port);
      const psql = spawnSync(
        join(findPgBin(), 'psql'),
        [server.url, '-tAc', 'SHOW server_version'],
        {
          encoding: 'utf8',
        },
      );
      expect(psql.stdout.trim()).toMatch(/^16\./);
      expect(existsSync(join(server.dir, 'data', 'PG_VERSION'))).toBe(true);
    } finally {
      await server.stop();
    }
    expect(existsSync(server.dir)).toBe(false);
    const ready = spawnSync(join(findPgBin(), 'pg_isready'), [
      '-h',
      '127.0.0.1',
      '-p',
      String(server.port),
    ]);
    expect(ready.status).not.toBe(0);
  }, 60_000);

  it('ersetzt den Datenbanknamen in einer URL', () => {
    expect(withDatabase('postgres://postgres@127.0.0.1:4000/postgres', 'hr_x')).toBe(
      'postgres://postgres@127.0.0.1:4000/hr_x',
    );
  });

  it('findet die Binärdateien oder meldet klar, was fehlt', () => {
    expect(existsSync(join(findPgBin(), 'postgres'))).toBe(true);
  });
});
