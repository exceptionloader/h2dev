// Server-URL innerhalb eines Vitest-Tests. Reihenfolge: globales Setup (`inject`), dann
// HR_TEST_DATABASE_URL, sonst startet der Testprozess selbst einen Server, der mit ihm endet.
import { inject } from 'vitest';
import { startPostgres, type PgServer } from './index';
import './global-setup';

let own: Promise<PgServer> | undefined;

export async function testServerUrl(): Promise<string> {
  let injected: string | undefined;
  try {
    injected = inject('hrPgUrl');
  } catch {
    injected = undefined;
  }
  if (injected !== undefined && injected !== '') return injected;
  const fromEnv = process.env.HR_TEST_DATABASE_URL;
  if (fromEnv !== undefined && fromEnv !== '') return fromEnv;
  own ??= startPostgres();
  return (await own).url;
}
