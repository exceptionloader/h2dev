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
      maxPlayers: 80,
      levelId: 1,
      allowedOrigins: null,
      requireDiscordTickets: false,
    });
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
