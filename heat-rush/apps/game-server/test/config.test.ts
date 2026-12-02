import { Weather } from '@heatrush/protocol';
import { describe, expect, it } from 'vitest';
import { loadConfig } from '../src/index';
import buildOptions from '../tsup.config';
import { SECRET } from './helpers';

const ENV = { SESSION_SECRET: SECRET };
const ORIGIN = 'https://112233445566778899.discordsays.com';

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
    });
  });

  it('verlangt in Produktion die gebackene Sichtbarkeits-Tabelle und den Worker', () => {
    const production = { ...ENV, NODE_ENV: 'production', ALLOWED_ORIGINS: ORIGIN };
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

  it('nimmt höchstens 128 Figuren pro Shard an: so viele Plätze hat die Sichtbarkeitsberechnung', () => {
    expect(loadConfig({ ...ENV, MAX_PLAYERS: '128' }).maxPlayers).toBe(128);
    expect(loadConfig({ ...ENV, MAX_PLAYERS: '80' }).maxPlayers).toBe(80);
    expect(() => loadConfig({ ...ENV, MAX_PLAYERS: '129' })).toThrow(/MAX_PLAYERS/);
  });

  it('verlangt in Produktion Discord-Tickets und erlaubte Origins', () => {
    expect(() => loadConfig({ ...ENV, NODE_ENV: 'production' })).toThrow(/ALLOWED_ORIGINS/);
    const config = loadConfig({ ...ENV, NODE_ENV: 'production', ALLOWED_ORIGINS: ORIGIN });
    expect(config.requireDiscordTickets).toBe(true);
    expect(config.allowedOrigins).toEqual([ORIGIN]);
  });

  it('liest NODE_ENV unabhängig von Schreibweise und lehnt unbekannte Werte ab', () => {
    // Früher galt nur genau "production": Mit "Production" nahm der Shard jedes Ticket an.
    for (const value of ['Production', ' production ', 'PRODUCTION']) {
      const config = loadConfig({ ...ENV, NODE_ENV: value, ALLOWED_ORIGINS: ORIGIN });
      expect(config.requireDiscordTickets, JSON.stringify(value)).toBe(true);
    }
    for (const value of ['prod', 'staging', 'live']) {
      expect(() => loadConfig({ ...ENV, NODE_ENV: value }), value).toThrow(/NODE_ENV/);
    }
    for (const value of ['', 'development', 'test']) {
      expect(loadConfig({ ...ENV, NODE_ENV: value }).requireDiscordTickets, value).toBe(false);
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
