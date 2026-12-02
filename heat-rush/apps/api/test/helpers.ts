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
    allowedOrigins: null,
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
}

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
