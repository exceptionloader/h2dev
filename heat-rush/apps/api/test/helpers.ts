import type { FastifyInstance } from 'fastify';
import { buildApp, type ApiConfig, type AppDeps, type DiscordGateway } from '../src/index';

export const SECRET = 'test-secret-test-secret-test-secret-1234';
export const USER_ID = '123456789012345678';
export const ACCESS_TOKEN = 'tokenGEHEIM.abc-123_XYZ';
export const CODE = 'codeGEHEIM0123456789abcdef';

export function configFor(overrides: Partial<ApiConfig> = {}): ApiConfig {
  return {
    host: '127.0.0.1',
    port: 0,
    sessionSecret: SECRET,
    authMode: 'discord',
    discordClientId: '112233445566778899',
    discordClientSecret: 'client-secret-GEHEIM',
    instanceCheck: false,
    discordBotToken: null,
    allowedOrigins: null,
    ledger: 'memory',
    databaseUrl: null,
    shardId: null,
    perfReport: false,
    ...overrides,
  };
}

/** Attrappe für Discord. Merkt sich die Aufrufe und kann pro Schritt einen Fehler werfen. */
export class FakeDiscord implements DiscordGateway {
  readonly codes: string[] = [];
  readonly tokens: string[] = [];
  exchangeError: Error | null = null;
  userError: Error | null = null;
  userId = USER_ID;
  /** Antworten auf Instanzabfragen, der Reihe nach. Die letzte gilt für alle weiteren. */
  instanceAnswers: (string[] | null | Error)[] = [[USER_ID]];
  readonly instanceIds: string[] = [];

  async exchangeCode(code: string): Promise<string> {
    this.codes.push(code);
    if (this.exchangeError) throw this.exchangeError;
    return ACCESS_TOKEN;
  }

  async fetchUserId(accessToken: string): Promise<string> {
    this.tokens.push(accessToken);
    if (this.userError) throw this.userError;
    return this.userId;
  }

  async fetchInstanceUserIds(instanceId: string): Promise<string[] | null> {
    this.instanceIds.push(instanceId);
    const index = Math.min(this.instanceIds.length, this.instanceAnswers.length) - 1;
    const answer = this.instanceAnswers[index];
    if (answer instanceof Error) throw answer;
    return answer ?? null;
  }
}

export const INSTANCE_ID = 'i-1234567890-gc-912952092627435520-912954213460484116';

export interface TestApp {
  app: FastifyInstance;
  discord: FakeDiscord;
  /** Alle Logzeilen, die der Server geschrieben hat. */
  logs: string[];
}

const open: FastifyInstance[] = [];

export function startApp(overrides: Partial<ApiConfig> = {}, deps: AppDeps = {}): TestApp {
  const discord = new FakeDiscord();
  const logs: string[] = [];
  const app = buildApp(configFor(overrides), {
    discord,
    logStream: { write: (line) => void logs.push(line) },
    ...deps,
  });
  open.push(app);
  return { app, discord, logs };
}

export async function closeApps(): Promise<void> {
  await Promise.all(open.splice(0).map((app) => app.close()));
}
