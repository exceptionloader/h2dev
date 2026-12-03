// Nur Tests: eine frische, migrierte Datenbank pro Testdatei (Entwurf M4, 8.1). Ein PostgreSQL pro
// Testlauf (tools/pgtest), darin je Datei eine eigene Datenbank: Dateien laufen parallel, ohne sich
// zu stören. Nicht in index.ts, damit kein Produktionscode Vitest lädt.
import { randomBytes } from 'node:crypto';
import { Pool } from 'pg';
import { withDatabase } from '../../../tools/pgtest/src/index';
import { testServerUrl } from '../../../tools/pgtest/src/vitest';
import { migrate } from './migrate';
import { createLedgerPool } from './pg';

export interface TestDatabase {
  /** URL der neuen Datenbank als Superuser. */
  readonly url: string;
  /** Pool als Superuser (4 Verbindungen, Zeitgrenzen aus 5.3). */
  readonly pool: Pool;
  /** Weiterer Pool mit einer Rolle, z. B. um die Rechte von hr_api zu prüfen. */
  poolAs(role: 'hr_shard' | 'hr_api', max?: number): Pool;
  /** Schließt alle Pools und löscht die Datenbank. */
  drop(): Promise<void>;
}

export async function createTestDatabase(options: { max?: number } = {}): Promise<TestDatabase> {
  const server = await testServerUrl();
  const admin = new Pool({ connectionString: server, max: 1 });
  admin.on('error', () => undefined);
  const name = `hr_${process.pid}_${randomBytes(4).toString('hex')}`;
  // template0: Niemand ist mit ihr verbunden, gleichzeitige Testdateien stören sich nicht.
  await admin.query(`CREATE DATABASE ${name} TEMPLATE template0`);
  const url = withDatabase(server, name);
  const pool = createLedgerPool(url, { max: options.max ?? 4, applicationName: 'hr-test' });
  await migrate(pool);
  const extra: Pool[] = [];
  return {
    url,
    pool,
    poolAs(role, max = 4) {
      const p = createLedgerPool(url, { max, role, applicationName: `hr-test-${role}` });
      extra.push(p);
      return p;
    },
    async drop() {
      await Promise.all([pool.end(), ...extra.map((p) => p.end())]);
      await admin.query(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`);
      await admin.end();
    },
  };
}
