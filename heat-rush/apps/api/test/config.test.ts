import { describe, expect, it } from 'vitest';
import { loadConfig } from '../src/index';
import buildOptions from '../tsup.config';
import { SECRET } from './helpers';

const DISCORD_ENV = {
  SESSION_SECRET: SECRET,
  DISCORD_CLIENT_ID: '112233445566778899',
  DISCORD_CLIENT_SECRET: 'client-secret-GEHEIM',
  DISCORD_BOT_TOKEN: 'bot-token-GEHEIM',
};
const DEV_ENV = { SESSION_SECRET: SECRET, AUTH_MODE: 'dev' };
const ORIGIN = 'https://112233445566778899.discordsays.com';
const DB_URL = 'postgres://hr_api@127.0.0.1:5432/heatrush';

describe('loadConfig', () => {
  it('liefert sichere Standardwerte', () => {
    expect(loadConfig(DISCORD_ENV)).toEqual({
      host: '127.0.0.1',
      port: 3001,
      sessionSecret: SECRET,
      authMode: 'discord',
      discordClientId: '112233445566778899',
      discordClientSecret: 'client-secret-GEHEIM',
      instanceCheck: true,
      discordBotToken: 'bot-token-GEHEIM',
      allowedOrigins: null,
      ledger: 'memory',
      databaseUrl: null,
      shardId: null,
      perfReport: false,
    });
    // Leere Einträge aus der .env zählen wie fehlende.
    const empty = loadConfig({ ...DISCORD_ENV, AUTH_MODE: '', API_HOST: '', API_PORT: '' });
    expect(empty).toEqual(loadConfig(DISCORD_ENV));
  });

  it('übernimmt Host und Port', () => {
    const config = loadConfig({
      SESSION_SECRET: SECRET,
      AUTH_MODE: 'discord',
      DISCORD_CLIENT_ID: '123456789012345678',
      DISCORD_CLIENT_SECRET: 'geheim',
      DISCORD_BOT_TOKEN: 'geheim',
      API_HOST: '0.0.0.0',
      API_PORT: '8080',
    });
    expect(config.host).toBe('0.0.0.0');
    expect(config.port).toBe(8080);
  });

  it('lehnt ungültige Ports ab', () => {
    for (const port of ['abc', '70000', '-1', '3001.5', '3001x']) {
      expect(() => loadConfig({ ...DEV_ENV, API_PORT: port }), port).toThrow(/API_PORT/);
    }
  });

  it('verlangt ein ausreichend langes SESSION_SECRET und zitiert es nicht', () => {
    expect(() => loadConfig({ AUTH_MODE: 'dev' })).toThrow(/SESSION_SECRET/);
    const short = 'kurzes-geheimnis';
    expect(() => loadConfig({ ...DEV_ENV, SESSION_SECRET: short })).toThrow(/SESSION_SECRET/);
    expect(() => loadConfig({ ...DEV_ENV, SESSION_SECRET: short })).not.toThrow(short);
    expect(loadConfig({ ...DEV_ENV, SESSION_SECRET: 'x'.repeat(32) }).sessionSecret).toHaveLength(
      32,
    );
  });

  it('kennt nur die Anmeldearten "discord" und "dev"', () => {
    expect(() => loadConfig({ ...DISCORD_ENV, AUTH_MODE: 'none' })).toThrow(/AUTH_MODE/);
    expect(() => loadConfig({ ...DISCORD_ENV, AUTH_MODE: 'DEV' })).toThrow(/AUTH_MODE/);
    expect(loadConfig({ ...DISCORD_ENV, AUTH_MODE: 'discord' }).authMode).toBe('discord');
  });

  it('verlangt im Discord-Modus Client-ID und Client-Secret', () => {
    const withoutId = { ...DISCORD_ENV, DISCORD_CLIENT_ID: undefined };
    const withoutSecret = { ...DISCORD_ENV, DISCORD_CLIENT_SECRET: '' };
    expect(() => loadConfig(withoutId)).toThrow(/DISCORD_CLIENT_ID/);
    expect(() => loadConfig({ ...DISCORD_ENV, DISCORD_CLIENT_ID: 'meine-app' })).toThrow(
      /DISCORD_CLIENT_ID/,
    );
    expect(() => loadConfig(withoutSecret)).toThrow(/DISCORD_CLIENT_SECRET/);
    expect(() => loadConfig({ ...DISCORD_ENV, DISCORD_CLIENT_SECRET: '  ' })).toThrow(
      /DISCORD_CLIENT_SECRET/,
    );
    // Ohne AUTH_MODE gilt "discord": Fehlende Zugangsdaten fallen sofort auf.
    expect(() => loadConfig({ SESSION_SECRET: SECRET })).toThrow(/DISCORD_CLIENT_ID/);
  });

  it('braucht im Entwicklermodus keine Discord-Zugangsdaten', () => {
    const config = loadConfig(DEV_ENV);
    expect(config.authMode).toBe('dev');
    expect(config.discordClientId).toBeNull();
    expect(config.discordClientSecret).toBeNull();
  });

  it('verweigert den Entwicklermodus in Produktion', () => {
    const env = { ...DEV_ENV, NODE_ENV: 'production', ALLOWED_ORIGINS: ORIGIN };
    expect(() => loadConfig(env)).toThrow(/AUTH_MODE=dev.*nie in Produktion/);
    // Auch vollständige Discord-Zugangsdaten ändern daran nichts.
    expect(() => loadConfig({ ...DISCORD_ENV, ...env })).toThrow(/nie in Produktion/);
    expect(loadConfig({ ...DEV_ENV, NODE_ENV: 'development' }).authMode).toBe('dev');
  });

  it('baut einen Produktionsserver: Der Build setzt NODE_ENV fest auf production', () => {
    // Ohne das liefe ein gebauter Server ohne NODE_ENV mit Entwickler-Anmeldung.
    expect(buildOptions).toMatchObject({ env: { NODE_ENV: 'production' } });
  });

  it('liest NODE_ENV unabhängig von Schreibweise und lehnt unbekannte Werte ab', () => {
    // Früher galt nur genau "production": Mit "Production" lief die Entwickler-Anmeldung.
    for (const value of ['Production', ' production ', 'PRODUCTION\n']) {
      const env = { ...DEV_ENV, NODE_ENV: value, ALLOWED_ORIGINS: ORIGIN };
      expect(() => loadConfig(env), JSON.stringify(value)).toThrow(/nie in Produktion/);
    }
    for (const value of ['prod', 'staging', 'live', 'dev']) {
      expect(() => loadConfig({ ...DEV_ENV, NODE_ENV: value }), value).toThrow(/NODE_ENV/);
    }
    for (const value of ['', 'development', 'Development', 'test']) {
      expect(loadConfig({ ...DEV_ENV, NODE_ENV: value }).authMode, value).toBe('dev');
    }
  });

  it('verlangt für die Instanzprüfung ein Bot-Token und lässt sie nur lokal abschalten', () => {
    const withoutToken: Record<string, string> = { ...DISCORD_ENV };
    delete withoutToken.DISCORD_BOT_TOKEN;
    expect(() => loadConfig(withoutToken)).toThrow(/DISCORD_BOT_TOKEN/);
    const off = loadConfig({ ...withoutToken, DISCORD_INSTANCE_CHECK: 'off' });
    expect(off.instanceCheck).toBe(false);
    expect(off.discordBotToken).toBeNull();
    expect(() => loadConfig({ ...DISCORD_ENV, DISCORD_INSTANCE_CHECK: 'vielleicht' })).toThrow(
      /DISCORD_INSTANCE_CHECK/,
    );
    expect(() =>
      loadConfig({
        ...DISCORD_ENV,
        DISCORD_INSTANCE_CHECK: 'off',
        NODE_ENV: 'production',
        ALLOWED_ORIGINS: ORIGIN,
      }),
    ).toThrow(/DISCORD_INSTANCE_CHECK=off/);
    // Im Entwicklermodus gibt es keine Instanzen.
    expect(loadConfig(DEV_ENV).instanceCheck).toBe(false);
  });

  it('erlaubt die Entwickler-Anmeldung nur auf der lokalen Schnittstelle', () => {
    for (const host of ['127.0.0.1', '::1', 'localhost']) {
      expect(loadConfig({ ...DEV_ENV, API_HOST: host }).host).toBe(host);
    }
    for (const host of ['0.0.0.0', '::', '192.168.1.10', 'api.example.com']) {
      expect(() => loadConfig({ ...DEV_ENV, API_HOST: host })).toThrow(
        /nicht aus dem Netz erreichbar/,
      );
    }
  });

  it('verlangt in Produktion erlaubte Origins', () => {
    const production = { ...DISCORD_ENV, NODE_ENV: 'production', DATABASE_URL: DB_URL };
    expect(() => loadConfig(production)).toThrow(/ALLOWED_ORIGINS/);
    expect(() => loadConfig({ ...production, ALLOWED_ORIGINS: ' , ' })).toThrow(/ALLOWED_ORIGINS/);
    expect(loadConfig({ ...production, ALLOWED_ORIGINS: ORIGIN }).allowedOrigins).toEqual([ORIGIN]);
  });

  it('liest mehrere Origins und lehnt ungenaue Schreibweisen ab', () => {
    const list = ` ${ORIGIN} ,, http://localhost:5173 `;
    expect(loadConfig({ ...DEV_ENV, ALLOWED_ORIGINS: list }).allowedOrigins).toEqual([
      ORIGIN,
      'http://localhost:5173',
    ]);
    for (const bad of [`${ORIGIN}/`, `${ORIGIN}/pfad`, 'discordsays.com', '*', 'ftp://a.test']) {
      expect(() => loadConfig({ ...DEV_ENV, ALLOWED_ORIGINS: bad }), bad).toThrow(
        /ALLOWED_ORIGINS/,
      );
    }
  });
});

describe('loadConfig, Ledger (seit M4)', () => {
  const PROD = { ...DISCORD_ENV, NODE_ENV: 'production', ALLOWED_ORIGINS: ORIGIN };

  it('bucht in der Entwicklung im Speicher, in Produktion nur in PostgreSQL', () => {
    expect(loadConfig(DEV_ENV)).toMatchObject({ ledger: 'memory', databaseUrl: null });
    expect(loadConfig({ ...PROD, DATABASE_URL: DB_URL })).toMatchObject({
      ledger: 'pg',
      databaseUrl: DB_URL,
    });
    expect(() => loadConfig({ ...PROD, LEDGER: 'memory', DATABASE_URL: DB_URL })).toThrow(
      /LEDGER=memory.*Produktion/,
    );
    expect(() => loadConfig({ ...DEV_ENV, LEDGER: 'redis' })).toThrow(/LEDGER/);
  });

  it('verlangt bei LEDGER=pg eine PostgreSQL-Adresse und zitiert sie nicht', () => {
    expect(() => loadConfig(PROD)).toThrow(/DATABASE_URL/);
    const secretUrl = 'mysql://nutzer:passwortGEHEIM@host/db';
    expect(() => loadConfig({ ...DEV_ENV, LEDGER: 'pg', DATABASE_URL: secretUrl })).toThrow(
      /DATABASE_URL/,
    );
    expect(() => loadConfig({ ...DEV_ENV, LEDGER: 'pg', DATABASE_URL: secretUrl })).not.toThrow(
      /passwortGEHEIM/,
    );
    expect(loadConfig({ ...DEV_ENV, LEDGER: 'PG ', DATABASE_URL: DB_URL }).ledger).toBe('pg');
  });

  it('nimmt API_DATABASE_URL vor DATABASE_URL: eigener Benutzer neben dem Game-Server', () => {
    const own = 'postgresql://hr_api_login@db.intern:5432/heatrush';
    const shared = 'postgres://hr_shard_login@db.intern/heatrush';
    expect(
      loadConfig({ ...DEV_ENV, LEDGER: 'pg', DATABASE_URL: shared, API_DATABASE_URL: own })
        .databaseUrl,
    ).toBe(own);
    expect(
      loadConfig({ ...DEV_ENV, LEDGER: 'pg', DATABASE_URL: shared, API_DATABASE_URL: ' ' })
        .databaseUrl,
    ).toBe(shared);
  });

  it('liest SHARD_ID für die Runde in /api/join und /api/me', () => {
    expect(loadConfig(DEV_ENV).shardId).toBeNull();
    expect(loadConfig({ ...DEV_ENV, SHARD_ID: ' shard-a ' }).shardId).toBe('shard-a');
    expect(() => loadConfig({ ...DEV_ENV, SHARD_ID: 'x'.repeat(65) })).toThrow(/SHARD_ID/);
  });

  it('PERF_REPORT: Standard aus, nur on oder off, in Produktion nie an (M5 5.1)', () => {
    expect(loadConfig(DEV_ENV).perfReport).toBe(false);
    expect(loadConfig({ ...DEV_ENV, PERF_REPORT: 'off' }).perfReport).toBe(false);
    expect(loadConfig({ ...DEV_ENV, PERF_REPORT: ' ON ' }).perfReport).toBe(true);
    expect(() => loadConfig({ ...DEV_ENV, PERF_REPORT: 'yes' })).toThrow(/PERF_REPORT/);
    const production = {
      ...DISCORD_ENV,
      NODE_ENV: 'production',
      DATABASE_URL: DB_URL,
      ALLOWED_ORIGINS: ORIGIN,
    };
    expect(loadConfig(production).perfReport).toBe(false);
    expect(() => loadConfig({ ...production, PERF_REPORT: 'on' })).toThrow(/PERF_REPORT/);
  });
});
