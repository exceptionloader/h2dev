// Globales Setup für das Vitest-Projekt `db`: ein PostgreSQL pro Testlauf. Jede Testdatei legt sich
// darin eine eigene Datenbank an (packages/ledger/src/testing.ts).
import type { TestProject } from 'vitest/node';
import { startPostgres } from './index';

declare module 'vitest' {
  export interface ProvidedContext {
    hrPgUrl: string;
  }
}

export default async function setup(project: TestProject): Promise<(() => Promise<void>) | void> {
  const fromEnv = process.env.HR_TEST_DATABASE_URL;
  if (fromEnv !== undefined && fromEnv !== '') {
    project.provide('hrPgUrl', fromEnv);
    return;
  }
  const server = await startPostgres();
  project.provide('hrPgUrl', server.url);
  return () => server.stop();
}
