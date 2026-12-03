// Migrationen aus packages/ledger/sql in Dateinamen-Reihenfolge. Jede Datei läuft in einer eigenen
// Transaktion und genau einmal (Tabelle schema_migrations).
import { readdirSync, readFileSync } from 'node:fs';
import type { Pool } from 'pg';

const SQL_DIR = new URL('../sql/', import.meta.url);
// Fester Schlüssel für die Sperre: Zwei Prozesse, die gleichzeitig starten, migrieren nacheinander.
const MIGRATION_LOCK = 0x4852_4d47; // "HRMG"
// Rollen gelten für den ganzen Cluster. Legen zwei Datenbanken sie gleichzeitig an, kann der Katalog
// melden, dass die Zeile gerade geändert wird: dann die ganze Datei wiederholen.
const RETRY_CODES = new Set(['23505', '42710', 'XX000', '40001', '40P01']);

export function migrationFiles(): string[] {
  return readdirSync(SQL_DIR)
    .filter((f) => /^\d{3}_[a-z0-9_]+\.sql$/.test(f))
    .sort();
}

/** Bringt die Datenbank auf den neuesten Stand. Liefert die neu angewendeten Dateien. */
export async function migrate(pool: Pool): Promise<string[]> {
  const client = await pool.connect();
  const applied: string[] = [];
  try {
    await client.query('SELECT pg_advisory_lock($1)', [MIGRATION_LOCK]);
    await client.query(
      'CREATE TABLE IF NOT EXISTS schema_migrations (name text PRIMARY KEY, applied_at timestamptz NOT NULL DEFAULT now())',
    );
    const done = new Set(
      (await client.query<{ name: string }>('SELECT name FROM schema_migrations')).rows.map(
        (r) => r.name,
      ),
    );
    for (const file of migrationFiles()) {
      if (done.has(file)) continue;
      const sql = readFileSync(new URL(file, SQL_DIR), 'utf8');
      for (let attempt = 0; ; attempt++) {
        try {
          await client.query('BEGIN');
          await client.query(sql);
          await client.query('INSERT INTO schema_migrations (name) VALUES ($1)', [file]);
          await client.query('COMMIT');
          break;
        } catch (err) {
          await client.query('ROLLBACK').catch(() => undefined);
          const code = (err as { code?: string }).code;
          if (attempt >= 5 || code === undefined || !RETRY_CODES.has(code)) {
            throw new Error(`Migration ${file} fehlgeschlagen: ${(err as Error).message}`, {
              cause: err,
            });
          }
          await new Promise((r) => setTimeout(r, 20 * (attempt + 1)));
        }
      }
      applied.push(file);
    }
  } finally {
    await client.query('SELECT pg_advisory_unlock($1)', [MIGRATION_LOCK]).catch(() => undefined);
    client.release();
  }
  return applied;
}
