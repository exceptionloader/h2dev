// `pnpm db:migrate`: bringt die Datenbank des Ledgers auf den neuesten Stand (Entwurf M4, 5.3).
// Game-Server (hr_shard) und API (hr_api) haben keine DDL-Rechte und migrieren deshalb nie selbst.
// Dieser Aufruf braucht einen Eigentümer der Datenbank oder einen Superuser. Nur für den Server.
import { Pool } from 'pg';
import { migrate } from './migrate';

/**
 * Nur der Fehlercode, nie der Meldungstext: Meldungen von pg und Node (etwa eine ungültige
 * Adresse) können die Adresse samt Passwort enthalten, und die Ausgabe landet in Protokollen.
 */
function errorCode(error: unknown): string {
  let current: unknown = error;
  for (let depth = 0; depth < 4 && typeof current === 'object' && current !== null; depth++) {
    const code = (current as { code?: unknown }).code;
    if (typeof code === 'string' && /^[A-Za-z0-9_]{1,40}$/.test(code)) return code;
    current = (current as { cause?: unknown }).cause;
  }
  return 'unbekannt';
}

/** Name der Migrationsdatei aus der eigenen Meldung von migrate(), sonst null. */
function failedFile(error: unknown): string | null {
  const message = error instanceof Error ? error.message : '';
  return /^Migration (\d{3}_[a-z0-9_]+\.sql) fehlgeschlagen/.exec(message)?.[1] ?? null;
}

async function main(): Promise<number> {
  const own = (process.env.MIGRATE_DATABASE_URL ?? '').trim();
  const url = own !== '' ? own : (process.env.DATABASE_URL ?? '').trim();
  if (url === '') {
    console.error(
      'MIGRATE_DATABASE_URL oder DATABASE_URL fehlt. Nötig ist ein Benutzer mit DDL-Rechten ' +
        '(Eigentümer der Datenbank oder Superuser), nicht der Benutzer von Game-Server oder API.',
    );
    return 1;
  }
  let pool: Pool | undefined;
  try {
    // Ohne Rolle und ohne Zeitgrenze für Anweisungen: Eine Migration darf länger als 2 s dauern.
    pool = new Pool({
      connectionString: url,
      max: 1,
      application_name: 'hr-migrate',
      connectionTimeoutMillis: 10_000,
    });
    // Bricht eine ruhende Verbindung ab, entscheidet allein das Ergebnis von migrate().
    pool.on('error', () => undefined);
    const applied = await migrate(pool);
    if (applied.length === 0) {
      console.log('Nichts angewendet: Die Datenbank ist auf dem neuesten Stand.');
    }
    for (const file of applied) console.log(`Angewendet: ${file}`);
    return 0;
  } catch (error) {
    const file = failedFile(error);
    const where = file === null ? '' : ` in ${file}`;
    console.error(`Migration fehlgeschlagen${where} (Code ${errorCode(error)}).`);
    return 1;
  } finally {
    await pool?.end().catch(() => undefined);
  }
}

process.exitCode = await main();
