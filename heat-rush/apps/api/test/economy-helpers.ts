// Bausteine der Tests für Konto, Schließfach, Hehler und Laden (M4): Anmeldung über die echte
// Route, Anfragen mit Sitzung und ein kleiner Ablauf des Shards (Runde, Einstieg, Delikt, Beute,
// Extraction) direkt am Ledger, damit Items im Schließfach liegen.
import { randomUUID } from 'node:crypto';
import type { LedgerClient, ShardOp, ShardResult } from '@heatrush/ledger';
import { verifyTicket } from '@heatrush/session';
import type { InjectOptions, LightMyRequestResponse } from 'fastify';
import type { AppDeps } from '../src/index';
import { SECRET, startApp, type TestApp } from './helpers';

/** Feste Startzeit (UTC), damit Hehler-Perioden in jedem Lauf gleich liegen. */
export const T0 = Date.UTC(2026, 11, 2, 12, 0, 0);

export class FakeClock {
  ms = T0;
  readonly now = (): number => this.ms;
  advance(ms: number): void {
    this.ms += ms;
  }
}

export const DEV_CONFIG = {
  authMode: 'dev',
  discordClientId: null,
  discordClientSecret: null,
} as const;

/** App im Entwicklermodus mit dem angegebenen Ledger. */
export function devApp(deps: AppDeps): TestApp {
  return startApp(DEV_CONFIG, deps);
}

export interface Login {
  session: string;
  ticket: string;
  name: string;
  uid: string;
}

export async function devLogin(test: TestApp, body: object = {}): Promise<Login> {
  const response = await test.app.inject({ method: 'POST', url: '/api/dev-login', payload: body });
  if (response.statusCode !== 200) throw new Error(`dev-login: ${response.statusCode}`);
  const { session, ticket, name } = response.json<{
    session: string;
    ticket: string;
    name: string;
  }>();
  // Ohne Ablaufprüfung: Die Tests laufen mit einer festen, falschen Uhr.
  const claims = verifyTicket(ticket, SECRET, 0);
  if (!claims.ok) throw new Error('Ticket ungültig');
  return { session, ticket, name, uid: claims.claims.uid };
}

/** Anfrage mit `Authorization: Bearer <session>`. */
export function call(
  test: TestApp,
  session: string | null,
  method: 'GET' | 'POST',
  url: string,
  payload?: object,
  headers: Record<string, string> = {},
): Promise<LightMyRequestResponse> {
  const options: InjectOptions = {
    method,
    url,
    headers: { ...(session === null ? {} : { authorization: `Bearer ${session}` }), ...headers },
    ...(payload === undefined ? {} : { payload }),
  };
  return test.app.inject(options);
}

/**
 * Bucht wie die Warteschlange des Shards mit fortlaufenden Schlüssels `<roundId>:<n>`. So kommen
 * Items auf denselben Wegen ins Schließfach wie im Spiel.
 */
export class ShardDriver {
  private seq = 0;
  constructor(
    readonly ledger: LedgerClient,
    readonly roundId: string,
  ) {}

  async ok<K extends ShardResult['kind']>(
    op: ShardOp & { kind: K },
  ): Promise<Extract<ShardResult, { kind: K }>> {
    const out = await this.ledger.exec(`${this.roundId}:${++this.seq}`, op);
    if (!out.ok) throw new Error(`Buchung ${op.kind} abgelehnt: ${JSON.stringify(out)}`);
    return out.data as Extract<ShardResult, { kind: K }>;
  }

  async enter(uid: string, side: 'crew' | 'police' = 'crew'): Promise<number> {
    return (await this.ok({ kind: 'enter', roundId: this.roundId, uid, side })).accountId;
  }

  /** Ein Delikt mit Stücken der genannten Grundwerte, noch im Umlauf. */
  async loot(accountId: number, values: number[], category = 1): Promise<string[]> {
    const crime = await this.ok({
      kind: 'openCrime',
      roundId: this.roundId,
      accountId,
      targetKey: `kiosk:${randomUUID().slice(0, 8)}`,
      crime: 1,
      tick: 100,
      reported: false,
      useCharge: false,
    });
    const ids: string[] = [];
    for (const baseValue of values) {
      const minted = await this.ok({
        kind: 'mintLoot',
        roundId: this.roundId,
        crimeEventId: crime.crimeEventId,
        itemType: 1,
        category,
        baseValue,
      });
      ids.push(minted.itemId);
    }
    return ids;
  }

  async extract(accountId: number, itemIds: string[]): Promise<void> {
    await this.ok({ kind: 'extract', roundId: this.roundId, accountId, itemIds });
  }

  /** Einstieg, Delikt, Extraction: Die Items liegen danach im Schließfach, die Figur ist draußen. */
  async lockerFor(uid: string, values: number[], category = 1): Promise<string[]> {
    const accountId = await this.enter(uid);
    const ids = await this.loot(accountId, values, category);
    await this.extract(accountId, ids);
    return ids;
  }
}
