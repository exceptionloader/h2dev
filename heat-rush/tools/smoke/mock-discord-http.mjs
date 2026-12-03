/**
 * Nachgebaute Discord-HTTP-API für den Rauchtest. Wird mit `node --import` vor den API-Server
 * geladen und ersetzt globalThis.fetch nur für Adressen unter https://discord.com/api/. Alles
 * andere geht unverändert an das echte fetch.
 *
 * Nachgebaut sind genau die drei Aufrufe, die der API-Server bei einer Anmeldung macht:
 * Code eintauschen, Konto-ID abfragen, Activity-Instanz abfragen. Werte, die der Rauchtest
 * prüft, stehen in MOCK_DISCORD (auch für smoke.mjs).
 */
import { URL, URLSearchParams } from 'node:url';

// Die Web-APIs von Node über globalThis: Die ESLint-Konfiguration für .mjs kennt sie nicht.
const { Headers, Response } = globalThis;

export const MOCK_DISCORD = {
  userId: '223344556677889900',
  username: 'rauchtest',
  accessToken: 'mock-access-token-0123456789',
  instanceId: 'i-1-gc-2-3',
};

const API = 'https://discord.com/api/';
const realFetch = globalThis.fetch;

const json = (status, body) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });

globalThis.fetch = async (input, init) => {
  const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
  if (!url.startsWith(API)) return realFetch(input, init);
  const path = url.slice(API.length);
  if (path === 'oauth2/token') {
    // Jeder nicht leere Code gilt. Die Prüfung des Codes ist Discords Sache, nicht unsere.
    const code = new URLSearchParams(String(init?.body ?? '')).get('code');
    if (!code) return json(400, { error: 'invalid_grant' });
    return json(200, { access_token: MOCK_DISCORD.accessToken, token_type: 'Bearer' });
  }
  if (path === 'users/@me') {
    const authorization = new Headers(init?.headers).get('authorization');
    if (authorization !== `Bearer ${MOCK_DISCORD.accessToken}`) return json(401, {});
    return json(200, { id: MOCK_DISCORD.userId, username: MOCK_DISCORD.username });
  }
  const instance = /^applications\/\d+\/activity-instances\/([A-Za-z0-9_-]+)$/.exec(path);
  if (instance) {
    // Nur die eine Instanz gibt es, und nur der eine Spieler sitzt darin.
    if (instance[1] !== MOCK_DISCORD.instanceId) return json(404, {});
    return json(200, { users: [MOCK_DISCORD.userId] });
  }
  return json(404, {});
};
