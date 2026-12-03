import { Weather } from '@heatrush/protocol';
import { describe, expect, it } from 'vitest';
import { devTilesDir, loadConfig } from '../src/index';
import buildOptions from '../tsup.config';
import { SECRET } from './helpers';

const ENV = { SESSION_SECRET: SECRET };
const ORIGIN = 'https://112233445566778899.discordsays.com';
/** Seit M4 bucht ein Produktionsserver in PostgreSQL und braucht dafür eine Adresse. */
const DATABASE_URL = 'postgres://shard@127.0.0.1:5432/heatrush';

describe('loadConfig (Game-Server)', () => {
  it('liefert Standardwerte und nimmt außerhalb von Produktion auch Entwickler-Tickets an', () => {
    expect(loadConfig(ENV)).toEqual({
      host: '0.0.0.0',
      port: 3002,
      path: '/ws',
      sessionSecret: SECRET,
      // Seit M3: 48 statt 80. Mit 80 hält das Budget der Sichtbarkeit nicht (docs/M3.md).
      maxPlayers: 48,
      levelId: 1,
      allowedOrigins: null,
      requireDiscordTickets: false,
      // Seit M3: ohne gebackene Tabelle und ohne Worker, klares Wetter bei Tag.
      pvsFile: null,
      visibilityWorker: false,
      env: { weather: Weather.Clear, night: false },
      // Seit M4: Außerhalb von Produktion bucht der Shard im Speicher.
      ledger: 'memory',
      databaseUrl: null,
    });
  });

  it('verlangt in Produktion die gebackene Sichtbarkeits-Tabelle und den Worker', () => {
    const production = { ...ENV, NODE_ENV: 'production', ALLOWED_ORIGINS: ORIGIN, DATABASE_URL };
    expect(loadConfig(production)).toMatchObject({
      pvsFile: 'data/1.pvs',
      visibilityWorker: true,
    });
    expect(loadConfig({ ...production, LEVEL_ID: '2', PVS: '/srv/pvs/2.pvs' }).pvsFile).toBe(
      '/srv/pvs/2.pvs',
    );
    // "Alles möglich" und die Berechnung im Haupt-Thread sind nur für Entwicklung und Tests.
    expect(() => loadConfig({ ...production, PVS: 'off' })).toThrow(/PVS/);
    expect(() => loadConfig({ ...production, PVS: ' OFF ' })).toThrow(/PVS/);
    expect(() => loadConfig({ ...production, VIS_WORKER: 'off' })).toThrow(/VIS_WORKER/);
    expect(loadConfig({ ...ENV, PVS: 'off', VIS_WORKER: 'on' })).toMatchObject({
      pvsFile: null,
      visibilityWorker: true,
    });
    expect(() => loadConfig({ ...ENV, VIS_WORKER: 'vielleicht' })).toThrow(/VIS_WORKER/);
  });

  it('braucht für Port Solano Kacheln: außerhalb von Produktion aus map:build, in Produktion Pflicht', () => {
    // Levels ohne Kacheln bekommen kein Verzeichnis (siehe Standardwerte oben).
    expect(loadConfig({ ...ENV, LEVEL_ID: '3' }).tilesDir).toBeUndefined();
    // Entwicklung: das Verzeichnis, in das pnpm map:build schreibt, im Repository.
    const dev = loadConfig({ ...ENV, LEVEL_ID: '4' }).tilesDir;
    expect(dev).toBe(devTilesDir(4));
    expect(dev?.replaceAll('\\', '/')).toMatch(/\/tools\/mapgen\/dist\/tiles\/4$/);
    expect(loadConfig({ ...ENV, LEVEL_ID: '4', TILES_DIR: ' /srv/tiles/4 ' }).tilesDir).toBe(
      '/srv/tiles/4',
    );
    // Produktion: nie still Kacheln aus einem Arbeitsverzeichnis, die Tabelle bleibt data/4.pvs.
    const production = { ...ENV, NODE_ENV: 'production', ALLOWED_ORIGINS: ORIGIN, DATABASE_URL };
    expect(() => loadConfig({ ...production, LEVEL_ID: '4' })).toThrow(/TILES_DIR/);
    expect(loadConfig({ ...production, LEVEL_ID: '4', TILES_DIR: '/srv/tiles/4' })).toMatchObject({
      tilesDir: '/srv/tiles/4',
      pvsFile: 'data/4.pvs',
    });
  });

  it('liest Wetter und Tageszeit des Shards und lehnt unbekannte Werte ab', () => {
    expect(loadConfig({ ...ENV, ENV_WEATHER: 'fog', ENV_NIGHT: 'on' }).env).toEqual({
      weather: Weather.Fog,
      night: true,
    });
    expect(loadConfig({ ...ENV, ENV_WEATHER: ' Rain ' }).env).toEqual({
      weather: Weather.Rain,
      night: false,
    });
    expect(() => loadConfig({ ...ENV, ENV_WEATHER: 'schnee' })).toThrow(/ENV_WEATHER/);
    expect(() => loadConfig({ ...ENV, ENV_NIGHT: 'ja' })).toThrow(/ENV_NIGHT/);
  });

  it('nimmt höchstens 80 Figuren pro Shard an: Die übrigen Plätze der Sichtbarkeit gehören den Welt-Zielen', () => {
    expect(loadConfig({ ...ENV, MAX_PLAYERS: '80' }).maxPlayers).toBe(80);
    expect(loadConfig({ ...ENV, MAX_PLAYERS: '48' }).maxPlayers).toBe(48);
    expect(() => loadConfig({ ...ENV, MAX_PLAYERS: '81' })).toThrow(/MAX_PLAYERS/);
    expect(() => loadConfig({ ...ENV, MAX_PLAYERS: '128' })).toThrow(/MAX_PLAYERS/);
  });

  it('verlangt in Produktion Discord-Tickets und erlaubte Origins', () => {
    expect(() => loadConfig({ ...ENV, NODE_ENV: 'production' })).toThrow(/ALLOWED_ORIGINS/);
    const config = loadConfig({
      ...ENV,
      NODE_ENV: 'production',
      ALLOWED_ORIGINS: ORIGIN,
      DATABASE_URL,
    });
    expect(config.requireDiscordTickets).toBe(true);
    expect(config.allowedOrigins).toEqual([ORIGIN]);
  });

  it('liest NODE_ENV unabhängig von Schreibweise und lehnt unbekannte Werte ab', () => {
    // Früher galt nur genau "production": Mit "Production" nahm der Shard jedes Ticket an.
    for (const value of ['Production', ' production ', 'PRODUCTION']) {
      const config = loadConfig({ ...ENV, NODE_ENV: value, ALLOWED_ORIGINS: ORIGIN, DATABASE_URL });
      expect(config.requireDiscordTickets, JSON.stringify(value)).toBe(true);
    }
    for (const value of ['prod', 'staging', 'live']) {
      expect(() => loadConfig({ ...ENV, NODE_ENV: value }), value).toThrow(/NODE_ENV/);
    }
    for (const value of ['', 'development', 'test']) {
      expect(loadConfig({ ...ENV, NODE_ENV: value }).requireDiscordTickets, value).toBe(false);
    }
  });

  it('bucht in Produktion immer in PostgreSQL: LEDGER=memory startet dort nicht', () => {
    const production = { ...ENV, NODE_ENV: 'production', ALLOWED_ORIGINS: ORIGIN };
    expect(loadConfig({ ...production, DATABASE_URL })).toMatchObject({
      ledger: 'pg',
      databaseUrl: DATABASE_URL,
    });
    expect(() => loadConfig({ ...production, DATABASE_URL, LEDGER: 'memory' })).toThrow(/LEDGER/);
    expect(() => loadConfig({ ...production, DATABASE_URL, LEDGER: ' Memory ' })).toThrow(/LEDGER/);
    // Ohne Adresse startet kein Produktionsserver, statt still ohne Ledger zu laufen.
    expect(() => loadConfig(production)).toThrow(/DATABASE_URL/);
  });

  it('liest LEDGER und DATABASE_URL außerhalb von Produktion', () => {
    expect(loadConfig({ ...ENV, LEDGER: 'memory' })).toMatchObject({
      ledger: 'memory',
      databaseUrl: null,
    });
    expect(loadConfig({ ...ENV, LEDGER: 'PG', DATABASE_URL })).toMatchObject({
      ledger: 'pg',
      databaseUrl: DATABASE_URL,
    });
    expect(
      loadConfig({ ...ENV, LEDGER: 'pg', DATABASE_URL: 'postgresql://shard@db/heatrush' })
        .databaseUrl,
    ).toBe('postgresql://shard@db/heatrush');
    for (const bad of ['', 'mysql://db/heatrush', 'db:5432', 'postgres://']) {
      expect(() => loadConfig({ ...ENV, LEDGER: 'pg', DATABASE_URL: bad }), bad).toThrow(
        /DATABASE_URL/,
      );
    }
    for (const bad of ['sqlite', 'postgres', 'mem']) {
      expect(() => loadConfig({ ...ENV, LEDGER: bad }), bad).toThrow(/LEDGER/);
    }
  });

  it('liest mehrere Origins und lehnt ungenaue Schreibweisen ab', () => {
    // Der Handshake vergleicht exakt: Mit Schrägstrich am Ende liefe der Server scheinbar
    // normal und wiese jeden Spieler ab.
    const list = ` ${ORIGIN} ,, http://localhost:5173 `;
    expect(loadConfig({ ...ENV, ALLOWED_ORIGINS: list }).allowedOrigins).toEqual([
      ORIGIN,
      'http://localhost:5173',
    ]);
    for (const bad of [`${ORIGIN}/`, `${ORIGIN}/pfad`, 'discordsays.com', '*', 'ftp://a.test']) {
      expect(() => loadConfig({ ...ENV, ALLOWED_ORIGINS: bad }), bad).toThrow(/ALLOWED_ORIGINS/);
    }
  });

  it('baut einen Produktionsserver: Der Build setzt NODE_ENV fest auf production', () => {
    // Ohne das schaltete ein vergessenes NODE_ENV beim Start des gebauten Servers still alle
    // Schutzmaßnahmen ab (Origin-Pflicht, nur Discord-Tickets).
    expect(buildOptions).toMatchObject({ env: { NODE_ENV: 'production' } });
  });

  it('verlangt ein ausreichend langes Geheimnis', () => {
    expect(() => loadConfig({ SESSION_SECRET: 'zu kurz' })).toThrow(/SESSION_SECRET/);
  });
});
