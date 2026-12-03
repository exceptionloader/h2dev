// PgLedger gegen ein echtes PostgreSQL 16 (Entwurf M4, 5.3 bis 5.6, Abschnitt 7). Jede Buchung
// einzeln: Erfolg, jede Ablehnung, Wiederholung, gleichzeitiges Duplikat, Trigger und Rechte.
import { randomBytes, randomUUID } from 'node:crypto';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { migrate } from '../src/migrate';
import { createLedgerPool, PgLedger, type LedgerAlarm } from '../src/pg';
import {
  CRIME_KIND_MAX,
  ECONOMY,
  fencePeriod,
  fencePrice,
  SHOP_OFFERS,
  VEHICLE_ITEM_CATEGORY,
} from '../src/rules';
import { createTestDatabase, type TestDatabase } from '../src/testing';
import { FakeClock, RoundDriver, T0 } from './fixture';

const HOUR = 3_600_000;
const DAY = 24 * HOUR;

let db: TestDatabase;
let clock: FakeClock;
let alarms: LedgerAlarm[];
let ledger: PgLedger;
let uidSeq = 0;

function uid(): string {
  return `u${++uidSeq}`;
}

async function round(shard = `shard-${++uidSeq}`): Promise<RoundDriver> {
  return new RoundDriver(ledger, await ledger.openRound(shard, 'test'));
}

beforeAll(async () => {
  db = await createTestDatabase({ max: 24 });
}, 60_000);

afterAll(async () => {
  await db?.drop();
});

beforeEach(() => {
  clock = new FakeClock();
  // Jeder Test rückt die Uhr weit vor: Zeitfenster früherer Tests (24 Stunden) stören nicht.
  clock.ms = T0 + uidSeq * 10 * DAY;
  alarms = [];
  ledger = new PgLedger(db.pool, {
    clock: clock.now,
    random: (min, max) => Math.floor((min + max) / 2),
    onAlarm: (a) => alarms.push(a),
  });
});

describe('Schema und Migration', () => {
  it('der Pool setzt die Zeitgrenzen aus 5.3', async () => {
    const c = await db.pool.connect();
    try {
      const get = async (name: string) =>
        (await c.query<Record<string, string>>(`SHOW ${name}`)).rows[0]?.[name];
      expect(await get('statement_timeout')).toBe('2s');
      expect(await get('lock_timeout')).toBe('1s');
      expect(await get('idle_in_transaction_session_timeout')).toBe('5s');
    } finally {
      c.release();
    }
  });

  it('zweite Migration ändert nichts, die Systemkonten stehen fest', async () => {
    expect(await migrate(db.pool)).toEqual([]);
    const r = await db.pool.query<{ name: string }>(
      "SELECT name FROM ledger_accounts WHERE kind <> 'player' ORDER BY id",
    );
    expect(r.rows.map((x) => x.name)).toEqual([
      'mint:fence',
      'mint:bounty',
      'mint:salary',
      'mint:rep',
      'mint:compensation',
      'sink:shop',
    ]);
  });
});

// Vor allen anderen Tests mit poolAs: pg meldet die Warnung nur einmal pro Prozess.
describe('Rolle des Pools (5.3)', () => {
  it('Rolle gilt ab der ersten Abfrage, ohne parallele Abfrage', async () => {
    const warnings: string[] = [];
    const onWarning = (warning: Error): void => {
      warnings.push(warning.message);
    };
    process.on('warning', onWarning);
    const login = `hr_nomember_${randomBytes(4).toString('hex')}`;
    try {
      const shard = db.poolAs('hr_shard', 1);
      const first = await shard.query<{ who: string; login: string }>(
        'SELECT current_user AS who, session_user AS login',
      );
      expect(first.rows[0]).toEqual({ who: 'hr_shard', login: 'postgres' });
      // process.emitWarning meldet erst im nächsten Durchlauf der Ereignisschleife.
      await new Promise((resolve) => setImmediate(resolve));
      expect(warnings.filter((m) => m.includes('already executing a query'))).toEqual([]);

      // Ein Login ohne Mitgliedschaft in hr_api: Die Verbindung scheitert, statt still mit den
      // Rechten des Logins zu laufen (fail closed).
      await db.pool.query(`CREATE ROLE ${login} LOGIN`);
      const url = new URL(db.url);
      url.username = login;
      const stranger = createLedgerPool(url.toString(), { role: 'hr_api', max: 1 });
      try {
        await expect(stranger.query('SELECT current_user AS who')).rejects.toMatchObject({
          code: '42501',
        });
      } finally {
        await stranger.end();
      }
    } finally {
      process.off('warning', onWarning);
      await db.pool.query(`DROP ROLE IF EXISTS ${login}`);
    }
  });

  it('eine Adresse mit eigenem options oder eine fremde Rolle startet keinen Pool', () => {
    // pg nimmt options aus der Adresse vor dem aus der Konfiguration: Die Rolle fiele still weg.
    const url = `${db.url}?options=${encodeURIComponent('-c search_path=public')}`;
    expect(() => createLedgerPool(url, { role: 'hr_shard' })).toThrow(/options/);
    // Nur die beiden festen Rollen: Der Name landet ungeprüft in den Startparametern.
    const role = 'hr_shard -c role=postgres' as 'hr_shard';
    expect(() => createLedgerPool(db.url, { role })).toThrow(/Rolle/);
  });
});

describe('enter', () => {
  it('legt das Konto an, trägt die Seite ein und meldet das Werkzeug', async () => {
    const r = await round();
    const out = await r.ok({ kind: 'enter', roundId: r.roundId, uid: uid(), side: 'crew' });
    expect(out).toMatchObject({ kind: 'enter', prybar: false, charges: 0 });
    const acc = await ledger.account(out.accountId);
    expect(acc?.inCity).toBe(true);
    expect(acc?.cityRound).toBe(r.roundId);
  });

  it('Seite wechseln in derselben Runde: side_locked', async () => {
    const r = await round();
    const u = uid();
    await r.enter(u, 'crew');
    expect(await r.exec({ kind: 'enter', roundId: r.roundId, uid: u, side: 'police' })).toEqual({
      ok: false,
      error: 'rejected',
      reason: 'side_locked',
    });
    // Wiedereinstieg mit derselben Seite bleibt erlaubt.
    expect((await r.exec({ kind: 'enter', roundId: r.roundId, uid: u, side: 'crew' })).ok).toBe(
      true,
    );
  });

  it('zweiter Shard mit derselben Figur: in_other_round', async () => {
    const a = await round();
    const b = await round();
    const u = uid();
    await a.enter(u);
    expect(await b.exec({ kind: 'enter', roundId: b.roundId, uid: u, side: 'crew' })).toEqual({
      ok: false,
      error: 'rejected',
      reason: 'in_other_round',
    });
  });

  it('unbekannte oder beendete Runde: round_closed', async () => {
    const ghost = new RoundDriver(ledger, randomUUID());
    expect(
      await ghost.exec({ kind: 'enter', roundId: ghost.roundId, uid: uid(), side: 'crew' }),
    ).toMatchObject({ reason: 'round_closed' });
    const r = await round();
    await r.ok({ kind: 'closeRound', roundId: r.roundId, salaries: [] });
    expect(
      await r.exec({ kind: 'enter', roundId: r.roundId, uid: uid(), side: 'crew' }),
    ).toMatchObject({ reason: 'round_closed' });
  });
});

describe('Idempotenz (5.4)', () => {
  it('Wiederholung mit demselben Schlüssel liefert dasselbe Ergebnis und bucht einmal', async () => {
    const r = await round();
    const acc = await r.enter(uid());
    const items = await r.loot(acc, 2, 1000);
    const key = r.key();
    const op = { kind: 'extract', roundId: r.roundId, accountId: acc, itemIds: items } as const;
    const first = await r.exec(op, key);
    const second = await r.exec(op, key);
    expect(second).toEqual(first);
    expect(await ledger.balance(acc, 'rep')).toBe(15);
  });

  it('alter Schlüssel mit neuem Inhalt: key_reuse und Alarm', async () => {
    const r = await round();
    const acc = await r.enter(uid());
    const key = r.key();
    await r.exec({ kind: 'leave', roundId: r.roundId, accountId: acc, activeMinutes: 0 }, key);
    expect(
      await r.exec({ kind: 'leave', roundId: r.roundId, accountId: acc, activeMinutes: 5 }, key),
    ).toEqual({ ok: false, error: 'rejected', reason: 'key_reuse' });
    expect(alarms.map((a) => a.kind)).toEqual(['key_reuse']);
  });

  it('gleichzeitige Duplikate buchen genau einmal', async () => {
    const r = await round();
    const cop = await r.enter(uid(), 'police');
    const key = r.key();
    const op = { kind: 'leave', roundId: r.roundId, accountId: cop, activeMinutes: 10 } as const;
    const outs = await Promise.all(Array.from({ length: 12 }, () => r.exec(op, key)));
    for (const o of outs) expect(o).toEqual(outs[0]);
    expect(await ledger.balance(cop)).toBe(600);
  });

  it('auch Ablehnungen stehen unter dem Schlüssel', async () => {
    const r = await round();
    const acc = await r.enter(uid());
    const key = r.key();
    const op = {
      kind: 'openCrime',
      roundId: r.roundId,
      accountId: acc,
      targetKey: 'atm:1',
      crime: 3,
      tick: 5,
      reported: false,
      useCharge: true,
    } as const;
    expect(await r.exec(op, key)).toMatchObject({ reason: 'no_charge' });
    // Kauft der Spieler danach Ladungen, bleibt die alte Buchung abgelehnt: Ihr Ausgang steht fest.
    await r.ok({ kind: 'leave', roundId: r.roundId, accountId: acc, activeMinutes: 0 });
    await grant(acc, 2000);
    await ledger.buy(acc, randomUUID(), 'tool.prybar', 1);
    await ledger.buy(acc, randomUUID(), 'tool.prybar.charge', 1);
    expect(await r.exec(op, key)).toMatchObject({ reason: 'no_charge' });
  });
});

/**
 * Gibt einem Konto Cash wie im Spiel: Gehalt der Polizei in eigenen Runden, 60 pro Minute. Die Figur
 * darf dabei in keiner laufenden Runde stehen.
 */
async function grant(accountId: number, cash: number): Promise<void> {
  const r = await db.pool.query<{ discord_uid: string }>(
    'SELECT discord_uid FROM accounts WHERE id = $1',
    [accountId],
  );
  const u = r.rows[0]?.discord_uid ?? '';
  for (let left = cash; left > 0;) {
    const minutes = Math.min(40, Math.ceil(left / ECONOMY.salaryPerMinute));
    const d = new RoundDriver(ledger, await ledger.openRound(`grant-${randomUUID()}`, 'test'));
    await d.enter(u, 'police');
    await d.ok({
      kind: 'closeRound',
      roundId: d.roundId,
      salaries: [{ accountId, activeMinutes: minutes }],
    });
    left -= minutes * ECONOMY.salaryPerMinute;
  }
}

describe('openCrime und mintLoot', () => {
  it('sechstes Delikt am selben Ziel bringt 20 %, nach einer Stunde wieder 100 %', async () => {
    const r = await round();
    const acc = await r.enter(uid());
    const factors: number[] = [];
    for (let i = 0; i < 7; i++) {
      const out = await r.ok({
        kind: 'openCrime',
        roundId: r.roundId,
        accountId: acc,
        targetKey: 'kiosk:7',
        crime: 1,
        tick: i,
        reported: true,
        useCharge: false,
      });
      factors.push(out.factorPct);
      clock.advance(60_000);
    }
    expect(factors).toEqual([100, 84, 68, 52, 36, 20, 20]);
    // Ein anderes Ziel zählt getrennt (Rotation ist Spiel).
    expect((await r.ok({ ...crimeOp(r, acc), targetKey: 'kiosk:8' })).factorPct).toBe(100);
    clock.advance(HOUR);
    expect((await r.ok({ ...crimeOp(r, acc), targetKey: 'kiosk:7' })).factorPct).toBe(100);
  });

  it('sinkende Erträge gelten über Runden hinweg', async () => {
    const u = uid();
    const a = await round();
    const acc = await a.enter(u);
    await a.ok({ ...crimeOp(a, acc), targetKey: 'atm:2' });
    await a.ok({ kind: 'closeRound', roundId: a.roundId, salaries: [] });
    const b = await round();
    await b.enter(u);
    expect((await b.ok({ ...crimeOp(b, acc), targetKey: 'atm:2' })).factorPct).toBe(84);
  });

  it('Geldautomat ohne Brecheisen oder Ladung: no_charge, mit Ladung wird sie abgezogen', async () => {
    const r = await round();
    const u = uid();
    const acc = await r.enter(u);
    expect(await r.exec({ ...crimeOp(r, acc), useCharge: true })).toMatchObject({
      reason: 'no_charge',
    });
    await r.ok({ kind: 'leave', roundId: r.roundId, accountId: acc, activeMinutes: 0 });
    await grant(acc, 1100);
    expect((await ledger.buy(acc, randomUUID(), 'tool.prybar.charge', 2)).ok).toBe(true);
    await r.enter(u);
    // Ladung ohne Brecheisen reicht nicht.
    expect(await r.exec({ ...crimeOp(r, acc), useCharge: true })).toMatchObject({
      reason: 'no_charge',
    });
    await r.ok({ kind: 'leave', roundId: r.roundId, accountId: acc, activeMinutes: 0 });
    expect((await ledger.buy(acc, randomUUID(), 'tool.prybar', 1)).ok).toBe(true);
    expect(await r.enter(u)).toBe(acc);
    const out = await r.ok({ ...crimeOp(r, acc), useCharge: true });
    expect(out.charges).toBe(1);
  });

  it('Delikt nur für Teilnehmer der Runde', async () => {
    const a = await round();
    const b = await round();
    const acc = await a.enter(uid());
    expect(await b.exec(crimeOp(b, acc))).toMatchObject({ reason: 'not_in_round' });
  });

  it('Wert nach Faktor, höchstens 12 Items pro Delikt, keine Werte über 50.000', async () => {
    const r = await round();
    const acc = await r.enter(uid());
    await r.ok({ ...crimeOp(r, acc), targetKey: 'kiosk:9' });
    const second = (await r.ok({ ...crimeOp(r, acc), targetKey: 'kiosk:9' })).crimeEventId;
    const minted = await r.ok({
      kind: 'mintLoot',
      roundId: r.roundId,
      crimeEventId: second,
      itemType: 2,
      category: 1,
      baseValue: 333,
    });
    expect(minted.value).toBe(279); // 333 × 84 %
    expect(
      await r.exec({
        kind: 'mintLoot',
        roundId: r.roundId,
        crimeEventId: second,
        itemType: 2,
        category: 1,
        baseValue: 50_001,
      }),
    ).toMatchObject({ reason: 'value' });
    // Gleichzeitig 20 Stück: Die Sperre auf dem Delikt lässt genau 12 durch.
    const crime = await r.crime(acc, 'kiosk:10');
    const outs = await Promise.all(
      Array.from({ length: 20 }, () =>
        r.exec({
          kind: 'mintLoot',
          roundId: r.roundId,
          crimeEventId: crime,
          itemType: 1,
          category: 1,
          baseValue: 100,
        }),
      ),
    );
    expect(outs.filter((o) => o.ok)).toHaveLength(12);
    expect(
      outs.filter((o) => !o.ok && o.error === 'rejected' && o.reason === 'limit'),
    ).toHaveLength(8);
  });

  it('Delikt einer anderen Runde: unknown_crime', async () => {
    const a = await round();
    const b = await round();
    const crime = await a.crime(await a.enter(uid()));
    expect(
      await b.exec({
        kind: 'mintLoot',
        roundId: b.roundId,
        crimeEventId: crime,
        itemType: 1,
        category: 1,
        baseValue: 1,
      }),
    ).toMatchObject({ reason: 'unknown_crime' });
  });
});

function crimeOp(r: RoundDriver, accountId: number) {
  return {
    kind: 'openCrime',
    roundId: r.roundId,
    accountId,
    targetKey: 'kiosk:1',
    crime: 1,
    tick: 1,
    reported: true,
    useCharge: false,
  } as const;
}

describe('extract', () => {
  it('Items ins Schließfach, Ruf gutgeschrieben, Figur nicht mehr in der Stadt', async () => {
    const r = await round();
    const acc = await r.enter(uid());
    const items = await r.loot(acc, 3, 2000);
    const out = await r.ok({ kind: 'extract', roundId: r.roundId, accountId: acc, itemIds: items });
    expect(out).toEqual({ kind: 'extract', items: 3, value: 6000, rep: 40 });
    expect(await ledger.balance(acc, 'rep')).toBe(40);
    expect((await ledger.account(acc))?.inCity).toBe(false);
    expect((await ledger.locker(acc)).items.map((i) => i.id).sort()).toEqual([...items].sort());
  });

  it('doppelt extrahieren mit zwei Schlüsseln: einmal gebucht, einmal conflict', async () => {
    const r = await round();
    const acc = await r.enter(uid());
    const items = await r.loot(acc, 2);
    const op = { kind: 'extract', roundId: r.roundId, accountId: acc, itemIds: items } as const;
    const outs = await Promise.all([r.exec(op), r.exec(op)]);
    expect(outs.filter((o) => o.ok)).toHaveLength(1);
    expect(outs.filter((o) => !o.ok && o.error === 'conflict')).toHaveLength(1);
    expect(await ledger.balance(acc, 'rep')).toBe(5);
  });

  it('ohne Items: empty. Fremde Runde: conflict. Abgebrochene Runde: round_aborted', async () => {
    const a = await round();
    const b = await round();
    const acc = await a.enter(uid());
    const items = await a.loot(acc, 1);
    expect(
      await a.exec({ kind: 'extract', roundId: a.roundId, accountId: acc, itemIds: [] }),
    ).toMatchObject({ reason: 'empty' });
    expect(
      await b.exec({ kind: 'extract', roundId: b.roundId, accountId: acc, itemIds: items }),
    ).toEqual({ ok: false, error: 'conflict' });
    expect(await ledger.abortRound(a.roundId, clock.now(), false)).toBe(true);
    expect(
      await a.exec({ kind: 'extract', roundId: a.roundId, accountId: acc, itemIds: items }),
    ).toEqual({ ok: false, error: 'round_aborted' });
  });
});

describe('seize und Prämien', () => {
  function seizeOp(r: RoundDriver, cop: number | null, suspect: number, itemIds: string[]) {
    return {
      kind: 'seize',
      roundId: r.roundId,
      copId: cop,
      suspectId: suspect,
      itemIds,
      bounty: 'arrest',
      heat: 2,
      eligible: true,
      afterPoliceKo: false,
    } as const;
  }

  it('Verhaftung mit Beute: Items sichergestellt, Prämie, Ruf und Rang', async () => {
    const r = await round();
    const cop = await r.enter(uid(), 'police');
    const crew = await r.enter(uid());
    const items = await r.loot(crew, 2, 1000);
    const out = await r.ok(seizeOp(r, cop, crew, items));
    expect(out).toEqual({
      kind: 'seize',
      items: 2,
      value: 2000,
      cash: 600 + 400,
      rep: 10 + 15,
      rank: 20 + 4,
      flags: 0,
    });
    expect(await ledger.balance(cop)).toBe(1000);
    expect(await ledger.balance(cop, 'rank')).toBe(24);
    // Sichergestellt heißt: auch der Räuber kann sie nicht mehr extrahieren.
    expect(
      await r.exec({ kind: 'extract', roundId: r.roundId, accountId: crew, itemIds: items }),
    ).toEqual({ ok: false, error: 'conflict' });
  });

  it('dritte Belohnung desselben Paars ist 0, auch über Runden, nach 24 Stunden wieder voll', async () => {
    const uc = uid();
    const us = uid();
    const cash: number[] = [];
    const flags: number[] = [];
    for (let i = 0; i < 4; i++) {
      const r = await round();
      const cop = await r.enter(uc, 'police');
      const crew = await r.enter(us);
      const out = await r.ok(seizeOp(r, cop, crew, []));
      cash.push(out.cash);
      flags.push(out.flags);
      await r.ok({ kind: 'closeRound', roundId: r.roundId, salaries: [] });
      clock.advance(HOUR);
    }
    expect(cash).toEqual([600, 300, 0, 0]);
    expect(flags).toEqual([0, 1, 3, 3]);
    clock.advance(DAY);
    const r = await round();
    const out = await r.ok(seizeOp(r, await r.enter(uc, 'police'), await r.enter(us), []));
    expect(out.cash).toBe(600);
  });

  it('gleichzeitige Prämien desselben Paars zählen nacheinander', async () => {
    const r = await round();
    const cop = await r.enter(uid(), 'police');
    const crew = await r.enter(uid());
    const outs = await Promise.all(
      Array.from({ length: 6 }, () => r.exec(seizeOp(r, cop, crew, []))),
    );
    const paid = outs.map((o) => (o.ok && o.data.kind === 'seize' ? o.data.cash : -1));
    expect(paid.sort((a, b) => b - a)).toEqual([600, 300, 0, 0, 0, 0]);
  });

  it('ohne Anspruch: Beute trotzdem ausgebucht, Betrag 0, flags 2', async () => {
    const r = await round();
    const cop = await r.enter(uid(), 'police');
    const crew = await r.enter(uid());
    const items = await r.loot(crew, 1, 5000);
    const out = await r.ok({ ...seizeOp(r, cop, crew, items), eligible: false });
    expect(out).toMatchObject({ items: 1, cash: 0, rep: 0, rank: 0, flags: 2 });
    expect(await ledger.balance(cop)).toBe(0);
    const server = await r.ok({ ...seizeOp(r, null, crew, []) });
    expect(server.flags).toBe(2);
  });

  it('abgelegte Tasche ohne Einsatz bringt 0, verknüpfte Konten bekommen 0 und Alarm', async () => {
    const r = await round();
    const cop = await r.enter(uid(), 'police');
    const crew = await r.enter(uid());
    const items = await r.loot(crew, 2, 1000);
    const bag = await r.ok({
      ...seizeOp(r, cop, crew, [items[0] ?? '']),
      bounty: 'bag',
      eligible: false,
    });
    expect(bag.cash).toBe(0);
    await db.pool.query('INSERT INTO party_links VALUES ($1, $2, now())', [
      Math.min(cop, crew),
      Math.max(cop, crew),
    ]);
    const linked = await r.ok({ ...seizeOp(r, cop, crew, [items[1] ?? '']), bounty: 'bag' });
    expect(linked).toMatchObject({ cash: 0, rep: 0, rank: 0, flags: 3 });
    expect(alarms.map((a) => a.kind)).toContain('linked_accounts');
  });
});

describe('voidItems, leave, closeRound', () => {
  it('voidItems bucht aus, eine zweite Buchung derselben Items ist conflict', async () => {
    const r = await round();
    const items = await r.loot(await r.enter(uid()), 2);
    expect(
      await r.ok({ kind: 'voidItems', roundId: r.roundId, itemIds: items, reason: 'bag_expired' }),
    ).toEqual({ kind: 'voidItems', items: 2, value: 600 });
    expect(
      await r.exec({ kind: 'voidItems', roundId: r.roundId, itemIds: items, reason: 'other' }),
    ).toEqual({ ok: false, error: 'conflict' });
  });

  it('Gehalt nur für Polizei, höchstens 40 Minuten pro Runde über leave und closeRound', async () => {
    const r = await round();
    const u = uid();
    const cop = await r.enter(u, 'police');
    const crew = await r.enter(uid());
    expect(
      (await r.ok({ kind: 'leave', roundId: r.roundId, accountId: cop, activeMinutes: 30 })).cash,
    ).toBe(1800);
    expect(
      (await r.ok({ kind: 'leave', roundId: r.roundId, accountId: crew, activeMinutes: 30 })).cash,
    ).toBe(0);
    await r.enter(u, 'police');
    const close = await r.ok({
      kind: 'closeRound',
      roundId: r.roundId,
      salaries: [
        { accountId: cop, activeMinutes: 25 },
        { accountId: crew, activeMinutes: 25 },
      ],
    });
    expect(close.salaries).toEqual([{ accountId: cop, cash: 600 }]);
    expect(await ledger.balance(cop)).toBe(2400);
    expect(await ledger.balance(crew)).toBe(0);
  });

  it('closeRound: restliche Beute verfällt, alle verlassen die Stadt, die Runde ist zu', async () => {
    const r = await round();
    const acc = await r.enter(uid());
    const items = await r.loot(acc, 3);
    const out = await r.ok({ kind: 'closeRound', roundId: r.roundId, salaries: [] });
    expect(out.voided).toBe(3);
    expect((await ledger.account(acc))?.inCity).toBe(false);
    expect(
      await r.exec({ kind: 'extract', roundId: r.roundId, accountId: acc, itemIds: items }),
    ).toEqual({ ok: false, error: 'conflict' });
    expect(await r.exec({ kind: 'closeRound', roundId: r.roundId, salaries: [] })).toMatchObject({
      reason: 'round_closed',
    });
    expect((await ledger.verify()).problems).toEqual([]);
  });
});

describe('Absturz-Regel (5.5)', () => {
  it('veraltete Runde: Beute verfällt, Entschädigung für alle, Shard bekommt round_aborted', async () => {
    const r = await round();
    // Runden früherer Tests liegen Tage zurück: zuerst aufräumen, damit nur diese zählt.
    await ledger.abortStaleRounds(clock.now());
    const crew = await r.enter(uid());
    const cop = await r.enter(uid(), 'police');
    const items = await r.loot(crew, 2);
    clock.advance(30_000);
    expect(await ledger.heartbeat(r.roundId)).toBe('ok');
    expect(await ledger.abortStaleRounds(clock.now() + 59_000)).toBe(0);
    expect(await ledger.abortStaleRounds(clock.now() + 61_000)).toBe(1);
    expect(await ledger.balance(crew)).toBe(500);
    expect(await ledger.balance(cop)).toBe(500);
    expect(await ledger.heartbeat(r.roundId)).toBe('aborted');
    expect(
      await r.exec({ kind: 'extract', roundId: r.roundId, accountId: crew, itemIds: items }),
    ).toEqual({ ok: false, error: 'round_aborted' });
    const view = await ledger.account(crew);
    expect(view?.inCity).toBe(false);
    expect(view?.notices).toEqual([
      { kind: 'compensation', cash: 500, roundId: r.roundId, at: clock.now() + 61_000 },
    ]);
    const state = await db.pool.query<{ state: string }>(
      'SELECT state FROM items WHERE id = ANY($1::uuid[])',
      [items],
    );
    expect(state.rows.map((x) => x.state)).toEqual(['void', 'void']);
  });

  it('vierte Entschädigung in 24 Stunden ist 0', async () => {
    const u = uid();
    let acc = 0;
    for (let i = 0; i < 4; i++) {
      const r = await round();
      acc = await r.enter(u);
      expect(await ledger.abortRound(r.roundId, clock.now(), false)).toBe(true);
      clock.advance(HOUR);
    }
    expect(await ledger.balance(acc)).toBe(1500);
  });

  it('openRound bricht die alte Runde desselben Shards ab', async () => {
    const shard = `restart-${randomUUID()}`;
    const first = await ledger.openRound(shard, 'a');
    const second = await ledger.openRound(shard, 'b');
    expect(second).not.toBe(first);
    expect(await ledger.heartbeat(first)).toBe('aborted');
    expect(await ledger.heartbeat(second)).toBe('ok');
  });

  it('gleichzeitige Abbrüche derselben Runde entschädigen einmal', async () => {
    const r = await round();
    const acc = await r.enter(uid());
    const outs = await Promise.all(
      Array.from({ length: 5 }, () => ledger.abortRound(r.roundId, clock.now(), false)),
    );
    expect(outs.filter(Boolean)).toHaveLength(1);
    expect(await ledger.balance(acc)).toBe(500);
  });
});

describe('Hehler und Laden (5.1, 5.2)', () => {
  async function stocked(n: number, value = 1000): Promise<{ acc: number; items: string[] }> {
    const r = await round();
    const acc = await r.enter(uid());
    const items = await r.loot(acc, n, value);
    await r.ok({ kind: 'extract', roundId: r.roundId, accountId: acc, itemIds: items });
    return { acc, items };
  }

  it('Schließfach zeigt Preise der Periode, Verkauf zahlt genau den Hehlerpreis', async () => {
    const { acc, items } = await stocked(2, 1000);
    const view = await ledger.locker(acc);
    expect(view.period).toBe(fencePeriod(clock.now()));
    expect(view.items.map((i) => i.price)).toEqual([1000, 1000]); // Faktor 10.000 im Test
    const out = await ledger.sell(acc, randomUUID(), view.period, items);
    expect(out).toEqual({ ok: true, sold: 2, cash: 2000, balance: 2000 });
    expect((await ledger.locker(acc)).items).toEqual([]);
  });

  it('getragene, fremde oder schon verkaufte Beute: conflict, alle oder keines', async () => {
    const { acc, items } = await stocked(2);
    const other = await stocked(1);
    const period = fencePeriod(clock.now());
    expect(await ledger.sell(acc, randomUUID(), period, [...items, ...other.items])).toEqual({
      ok: false,
      error: 'conflict',
    });
    const r = await round();
    const carrier = await r.enter(uid());
    const carried = await r.loot(carrier, 1);
    await r.ok({ kind: 'leave', roundId: r.roundId, accountId: carrier, activeMinutes: 0 });
    expect(await ledger.sell(carrier, randomUUID(), period, carried)).toEqual({
      ok: false,
      error: 'conflict',
    });
    expect(await ledger.balance(acc)).toBe(0);
  });

  it('mit der Figur in der Stadt: in_city. Alte Periode: price_changed', async () => {
    const u = uid();
    const r = await round();
    const acc = await r.enter(u);
    const items = await r.loot(acc, 1);
    await r.ok({ kind: 'extract', roundId: r.roundId, accountId: acc, itemIds: items });
    await r.enter(u);
    const period = fencePeriod(clock.now());
    expect(await ledger.sell(acc, randomUUID(), period, items)).toEqual({
      ok: false,
      error: 'in_city',
    });
    expect(await ledger.buy(acc, randomUUID(), 'tool.prybar', 1)).toEqual({
      ok: false,
      error: 'in_city',
    });
    await r.ok({ kind: 'leave', roundId: r.roundId, accountId: acc, activeMinutes: 0 });
    expect(await ledger.sell(acc, randomUUID(), period - 1, items)).toEqual({
      ok: false,
      error: 'price_changed',
    });
  });

  it('50 parallele Verkäufe desselben Items buchen einmal', async () => {
    const { acc, items } = await stocked(1, 1000);
    const period = fencePeriod(clock.now());
    const outs = await Promise.all(
      Array.from({ length: 50 }, () => ledger.sell(acc, randomUUID(), period, items)),
    );
    expect(outs.filter((o) => o.ok)).toHaveLength(1);
    expect(outs.filter((o) => !o.ok && o.error === 'conflict')).toHaveLength(49);
    expect(await ledger.balance(acc)).toBe(1000);
    expect((await ledger.verify()).problems).toEqual([]);
  });

  it('Schlüssel mit anderem Inhalt: key_reuse, Schlüssel eines anderen Kontos: eigener Vorgang', async () => {
    const a = await stocked(2);
    const b = await stocked(1);
    const period = fencePeriod(clock.now());
    const key = randomUUID();
    expect((await ledger.sell(a.acc, key, period, [a.items[0] ?? ''])).ok).toBe(true);
    expect(await ledger.sell(a.acc, key, period, [a.items[1] ?? ''])).toEqual({
      ok: false,
      error: 'key_reuse',
    });
    expect((await ledger.sell(b.acc, key, period, b.items)).ok).toBe(true);
    expect(alarms.filter((x) => x.kind === 'key_reuse')).toHaveLength(1);
  });

  it('Hehler-Faktor wird pro Periode und Kategorie einmal gewürfelt', async () => {
    let rolls = 0;
    const rolling = new PgLedger(db.pool, {
      clock: clock.now,
      random: () => 8000 + rolls++,
    });
    const { acc } = await stocked(1, 1000);
    const first = await rolling.locker(acc);
    const second = await rolling.locker(acc);
    expect(second.items[0]?.price).toBe(first.items[0]?.price);
    clock.advance(ECONOMY.fencePeriodSeconds * 1000);
    const next = await rolling.locker(acc);
    expect(next.period).toBe(first.period + 1);
    expect(next.items[0]?.price).toBe(fencePrice(1000, 8000 + rolls - 1));
  });

  it('20 parallele Käufe mit Guthaben für einen', async () => {
    const r = await round();
    const acc = await r.enter(uid());
    await r.ok({ kind: 'leave', roundId: r.roundId, accountId: acc, activeMinutes: 0 });
    await grant(acc, 150);
    const outs = await Promise.all(
      Array.from({ length: 20 }, () => ledger.buy(acc, randomUUID(), 'tool.prybar.charge', 1)),
    );
    expect(outs.filter((o) => o.ok)).toHaveLength(1);
    expect(outs.filter((o) => !o.ok && o.error === 'insufficient')).toHaveLength(19);
    expect(await ledger.balance(acc)).toBe(180 - 150);
  });

  it('Obergrenzen im Laden: ein Brecheisen, zehn Ladungen', async () => {
    const r = await round();
    const acc = await r.enter(uid());
    await r.ok({ kind: 'leave', roundId: r.roundId, accountId: acc, activeMinutes: 0 });
    await grant(acc, 5000);
    expect(await ledger.buy(acc, randomUUID(), 'tool.prybar', 1)).toMatchObject({ ok: true });
    expect(await ledger.buy(acc, randomUUID(), 'tool.prybar', 1)).toEqual({
      ok: false,
      error: 'limit',
    });
    expect(await ledger.buy(acc, randomUUID(), 'tool.prybar.charge', 11)).toEqual({
      ok: false,
      error: 'invalid',
    });
    const ten = await ledger.buy(acc, randomUUID(), 'tool.prybar.charge', 10);
    expect(ten).toMatchObject({ ok: true, balance: 5040 - 800 - 1500 });
    expect(await ledger.buy(acc, randomUUID(), 'tool.prybar.charge', 1)).toEqual({
      ok: false,
      error: 'limit',
    });
    expect(await ledger.buy(acc, randomUUID(), 'cash.gift', 1)).toEqual({
      ok: false,
      error: 'invalid',
    });
  });

  it('Anmeldung erhöht die Epoche und beendet so alte Sitzungen', async () => {
    const u = uid();
    const a = await ledger.login(u);
    const b = await ledger.login(u);
    expect(b.accountId).toBe(a.accountId);
    expect(b.epoch).toBe(a.epoch + 1);
    expect(await ledger.sessionEpoch(a.accountId)).toBe(b.epoch);
  });
});

describe('Port Solano (docs/design/M5.md 5.2)', () => {
  /** Konto außerhalb der Stadt mit Guthaben für den Laden. */
  async function shopper(cash: number): Promise<{ u: string; acc: number }> {
    const u = uid();
    const r = await round();
    const acc = await r.enter(u);
    await r.ok({ kind: 'leave', roundId: r.roundId, accountId: acc, activeMinutes: 0 });
    await grant(acc, cash);
    return { u, acc };
  }

  it('enter liefert die Fahrzeug-SKUs des Kontos, sortiert, ohne Werkzeug', async () => {
    const { u, acc } = await shopper(9000);
    const before = await round();
    expect(
      await before.ok({ kind: 'enter', roundId: before.roundId, uid: u, side: 'crew' }),
    ).toMatchObject({ vehicles: [], prybar: false });
    await before.ok({ kind: 'closeRound', roundId: before.roundId, salaries: [] });
    expect(await ledger.buy(acc, randomUUID(), 'vehicle.sedan', 1)).toMatchObject({ ok: true });
    expect(await ledger.buy(acc, randomUUID(), 'vehicle.compact', 1)).toMatchObject({ ok: true });
    expect(await ledger.buy(acc, randomUUID(), 'tool.prybar.charge', 1)).toMatchObject({
      ok: true,
    });
    const r = await round();
    const out = await r.ok({ kind: 'enter', roundId: r.roundId, uid: u, side: 'crew' });
    expect(out.vehicles).toEqual(['vehicle.compact', 'vehicle.sedan']);
    expect(out).toMatchObject({ prybar: false, charges: 1 });
  });

  it('liefert bei der Wiederholung eines vor M5 gespeicherten enter eine leere Fahrzeugliste', async () => {
    const r = await round();
    const op = { kind: 'enter', roundId: r.roundId, uid: uid(), side: 'crew' } as const;
    const idem = r.key();
    expect(await r.exec(op, idem)).toMatchObject({ ok: true, data: { vehicles: [] } });
    // Ein Ergebnis wie vor M5: ohne das Feld. Der Trigger schützt gespeicherte Ergebnisse, hier
    // stellt der Test nur den alten Stand nach.
    await db.pool.query('ALTER TABLE ledger_tx DISABLE TRIGGER ledger_tx_result_once');
    try {
      await db.pool.query("UPDATE ledger_tx SET result = result - 'vehicles' WHERE idem_key = $1", [
        idem,
      ]);
    } finally {
      await db.pool.query('ALTER TABLE ledger_tx ENABLE TRIGGER ledger_tx_result_once');
    }
    const again = await r.exec(op, idem);
    expect(again.ok && again.data.kind === 'enter' ? again.data.vehicles : null).toEqual([]);
  });

  it('Laden: je Fahrzeug höchstens eines, Preis aus SHOP_OFFERS', async () => {
    const { acc } = await shopper(5000);
    const start = await ledger.balance(acc);
    expect(await ledger.buy(acc, randomUUID(), 'vehicle.compact', 2)).toEqual({
      ok: false,
      error: 'limit',
    });
    const first = await ledger.buy(acc, randomUUID(), 'vehicle.compact', 1);
    expect(first).toMatchObject({
      ok: true,
      balance: start - SHOP_OFFERS['vehicle.compact'].price,
      inventory: [{ sku: 'vehicle.compact', qty: 1 }],
    });
    expect(await ledger.buy(acc, randomUUID(), 'vehicle.compact', 1)).toEqual({
      ok: false,
      error: 'limit',
    });
    expect(await ledger.buy(acc, randomUUID(), 'vehicle.truck', 1)).toEqual({
      ok: false,
      error: 'invalid',
    });
    // Ohne genug Guthaben bucht der Laden nichts.
    const left = start - SHOP_OFFERS['vehicle.compact'].price;
    expect(left).toBeLessThan(SHOP_OFFERS['vehicle.sedan'].price);
    expect(await ledger.buy(acc, randomUUID(), 'vehicle.sedan', 1)).toEqual({
      ok: false,
      error: 'insufficient',
    });
    expect(await ledger.balance(acc)).toBe(left);
  });

  it('die Datenbank hält die Obergrenze 1 für vehicle.* und kennt nur die Laden-SKUs', async () => {
    const { acc } = await shopper(3000);
    await expect(
      db.pool.query(
        "INSERT INTO inventory (account_id, sku, qty) VALUES ($1, 'vehicle.sedan', 2)",
        [acc],
      ),
    ).rejects.toMatchObject({ code: '23514' });
    await expect(
      db.pool.query("INSERT INTO inventory (account_id, sku, qty) VALUES ($1, 'vehicle.van', 1)", [
        acc,
      ]),
    ).rejects.toMatchObject({ code: '23514' });
    // Die Grenzen aus M4 gelten weiter.
    await expect(
      db.pool.query("INSERT INTO inventory (account_id, sku, qty) VALUES ($1, 'tool.prybar', 2)", [
        acc,
      ]),
    ).rejects.toMatchObject({ code: '23514' });
  });

  it('Delikt-Arten 7 und 8 gelten, 0 und 9 sind invalid, auch in der Datenbank', async () => {
    const r = await round();
    const acc = await r.enter(uid());
    for (const crime of [7, 8]) {
      const out = await r.ok({ ...crimeOp(r, acc), crime, targetKey: `kind:${crime}` });
      expect(out.factorPct).toBe(100);
    }
    expect(CRIME_KIND_MAX).toBe(8);
    for (const crime of [0, 9]) {
      expect(await r.exec({ ...crimeOp(r, acc), crime })).toEqual({
        ok: false,
        error: 'rejected',
        reason: 'invalid',
      });
    }
    const crimes = await db.pool.query<{ kind: number }>(
      'SELECT kind FROM crime_events WHERE account_id = $1 ORDER BY kind',
      [acc],
    );
    expect(crimes.rows.map((c) => c.kind)).toEqual([7, 8]);
    await expect(
      db.pool.query(
        `INSERT INTO crime_events (round_id, account_id, target_key, kind, tick, factor_pct, reported, created_at)
         VALUES ($1, $2, 'x', 9, 0, 100, false, now())`,
        [r.roundId, acc],
      ),
    ).rejects.toMatchObject({ code: '23514' });
  });

  it('sechster Diebstahl im Bezirk bringt 20 %, auch über Runden, Bezirke getrennt', async () => {
    const u = uid();
    const factors: number[] = [];
    let acc = 0;
    // Drei Runden mit je zwei Diebstählen im selben Bezirk: Die Stunde zählt über Runden hinweg.
    for (let n = 0; n < 3; n++) {
      const r = await round();
      acc = await r.enter(u);
      for (let i = 0; i < 2; i++) {
        const out = await r.ok({ ...crimeOp(r, acc), crime: 8, targetKey: 'car:3' });
        factors.push(out.factorPct);
        clock.advance(60_000);
      }
      await r.ok({ kind: 'closeRound', roundId: r.roundId, salaries: [] });
    }
    expect(factors).toEqual([100, 84, 68, 52, 36, 20]);
    const r = await round();
    await r.enter(u);
    expect((await r.ok({ ...crimeOp(r, acc), crime: 8, targetKey: 'car:4' })).factorPct).toBe(100);
    expect((await r.ok({ ...crimeOp(r, acc), crime: 7, targetKey: 'pick:3' })).factorPct).toBe(100);
    clock.advance(HOUR);
    expect((await r.ok({ ...crimeOp(r, acc), crime: 8, targetKey: 'car:3' })).factorPct).toBe(100);
  });

  it('Kategorie vehicle: eigener Hehler-Faktor, Prägen, Extraktion, Verkauf und Sicherstellung', async () => {
    let rolls = 0;
    const rolling = new PgLedger(db.pool, {
      clock: clock.now,
      random: () => 8000 + 100 * rolls++,
    });
    const r = new RoundDriver(rolling, await rolling.openRound(`shard-${++uidSeq}`, 'test'));
    const acc = await r.enter(uid());
    const cop = await r.enter(uid(), 'police');
    const theft = await r.ok({ ...crimeOp(r, acc), crime: 8, targetKey: 'car:1' });
    const mintCar = async (model: number, baseValue: number): Promise<string> =>
      (
        await r.ok({
          kind: 'mintLoot',
          roundId: r.roundId,
          crimeEventId: theft.crimeEventId,
          itemType: 0x100 + model,
          category: VEHICLE_ITEM_CATEGORY,
          baseValue,
        })
      ).itemId;
    const car = await mintCar(2, 3000);
    const other = await mintCar(1, 1500);
    const kiosk = await r.mint(await r.crime(acc, 'kiosk:9'), 1000, 1);
    expect(
      await r.ok({
        kind: 'seize',
        roundId: r.roundId,
        copId: cop,
        suspectId: acc,
        itemIds: [other],
        bounty: 'arrest',
        heat: 2,
        eligible: true,
        afterPoliceKo: false,
      }),
    ).toMatchObject({ items: 1, value: 1500 });
    await r.ok({ kind: 'extract', roundId: r.roundId, accountId: acc, itemIds: [car, kiosk] });
    const view = await rolling.locker(acc);
    const carLine = view.items.find((i) => i.id === car);
    const kioskLine = view.items.find((i) => i.id === kiosk);
    expect(carLine).toMatchObject({
      type: 0x102,
      category: VEHICLE_ITEM_CATEGORY,
      baseValue: 3000,
    });
    const rows = await db.pool.query<{ category: number; factor_bp: number }>(
      'SELECT category, factor_bp FROM fence_prices WHERE period = $1 ORDER BY category',
      [view.period],
    );
    const factor = new Map(rows.rows.map((x) => [x.category, x.factor_bp]));
    expect(factor.has(VEHICLE_ITEM_CATEGORY)).toBe(true);
    expect(factor.get(VEHICLE_ITEM_CATEGORY)).not.toBe(factor.get(1));
    expect(carLine?.price).toBe(fencePrice(3000, factor.get(VEHICLE_ITEM_CATEGORY) ?? 0));
    expect(kioskLine?.price).toBe(fencePrice(1000, factor.get(1) ?? 0));
    const sold = await rolling.sell(acc, randomUUID(), view.period, [car]);
    expect(sold).toMatchObject({ ok: true });
    const before = await rolling.balance(acc);
    expect(sold.ok && sold.balance).toBe(before);
    expect((await rolling.verify()).problems).toEqual([]);
  });
});

describe('Trigger, Constraints und Rechte (5.3)', () => {
  async function soldItem(): Promise<string> {
    const r = await round();
    const acc = await r.enter(uid());
    const items = await r.loot(acc, 1);
    await r.ok({ kind: 'extract', roundId: r.roundId, accountId: acc, itemIds: items });
    const out = await ledger.sell(acc, randomUUID(), fencePeriod(clock.now()), items);
    expect(out.ok).toBe(true);
    return items[0] ?? '';
  }

  it('Trigger lehnt sold → locker ab', async () => {
    const id = await soldItem();
    await expect(
      db.pool.query("UPDATE items SET state = 'locker', holder = 1 WHERE id = $1", [id]),
    ).rejects.toThrow(/verboten/);
  });

  it('Items entstehen nur im Umlauf, werden nie gelöscht, Stammdaten bleiben', async () => {
    const id = await soldItem();
    await expect(db.pool.query('DELETE FROM items WHERE id = $1', [id])).rejects.toThrow();
    await expect(
      db.pool.query('UPDATE items SET base_value = 50000 WHERE id = $1', [id]),
    ).rejects.toThrow(/unveränderlich/);
    const ce = await db.pool.query<{ id: string }>('SELECT id FROM crime_events LIMIT 1');
    await expect(
      db.pool.query(
        `INSERT INTO items (item_type, category, base_value, state, holder, crime_event_id, created_at)
         VALUES (1, 1, 10, 'locker', 1, $1, now())`,
        [ce.rows[0]?.id],
      ),
    ).rejects.toThrow();
  });

  it('Einträge und Bewegungen sind nur zum Anfügen', async () => {
    await soldItem();
    await expect(db.pool.query('UPDATE ledger_entries SET amount = 1')).rejects.toThrow();
    await expect(db.pool.query('DELETE FROM ledger_entries')).rejects.toThrow();
    await expect(db.pool.query('DELETE FROM item_moves')).rejects.toThrow();
    await expect(db.pool.query('TRUNCATE ledger_entries CASCADE')).rejects.toThrow();
  });

  it('nicht ausgeglichene Buchung scheitert beim Commit, Spielerkonto nie im Minus', async () => {
    const c = await db.pool.connect();
    try {
      await c.query('BEGIN');
      const tx = await c.query<{ id: string }>(
        `INSERT INTO ledger_tx (idem_key, payload_hash, kind, created_at)
         VALUES ($1, '\\x00', 'test', now()) RETURNING id`,
        [`test:${randomUUID()}`],
      );
      await c.query(
        "INSERT INTO ledger_entries (tx_id, account_id, asset, amount) VALUES ($1, 1, 'cash', 5)",
        [tx.rows[0]?.id],
      );
      await expect(c.query('COMMIT')).rejects.toThrow(/nicht ausgeglichen/);
    } finally {
      c.release();
    }
    const r = await round();
    const acc = await r.enter(uid());
    const player = await db.pool.query<{ id: string }>(
      'SELECT id FROM ledger_accounts WHERE owner = $1',
      [acc],
    );
    const c2 = await db.pool.connect();
    try {
      await c2.query('BEGIN');
      const tx = await c2.query<{ id: string }>(
        `INSERT INTO ledger_tx (idem_key, payload_hash, kind, created_at)
         VALUES ($1, '\\x00', 'test', now()) RETURNING id`,
        [`test:${randomUUID()}`],
      );
      await expect(
        c2.query(
          `INSERT INTO ledger_entries (tx_id, account_id, asset, amount)
           VALUES ($1, $2, 'cash', -10), ($1, 6, 'cash', 10)`,
          [tx.rows[0]?.id, player.rows[0]?.id],
        ),
      ).rejects.toThrow(/balances/);
      await c2.query('ROLLBACK');
    } finally {
      c2.release();
    }
  });

  it('das Ergebnis einer Buchung steht genau einmal fest', async () => {
    const r = await round();
    await r.enter(uid());
    await expect(
      db.pool.query(`UPDATE ledger_tx SET result = '{"ok":true}' WHERE kind = 'enter'`),
    ).rejects.toThrow(/abgeschlossen/);
  });

  it('hr_api legt keine Items an, hr_shard schreibt keine Salden und ändert keine Einträge', async () => {
    const api = db.poolAs('hr_api', 1);
    const shard = db.poolAs('hr_shard', 1);
    const ce = await db.pool.query<{ id: string; round_id: string }>(
      'SELECT id, round_id FROM crime_events LIMIT 1',
    );
    await expect(
      api.query(
        `INSERT INTO items (item_type, category, base_value, state, round_id, crime_event_id, created_at)
         VALUES (1, 1, 10, 'in_play', $1, $2, now())`,
        [ce.rows[0]?.round_id, ce.rows[0]?.id],
      ),
    ).rejects.toThrow(/permission denied/);
    await expect(shard.query('UPDATE balances SET amount = 999999')).rejects.toThrow(
      /permission denied/,
    );
    await expect(shard.query('UPDATE ledger_entries SET amount = 1')).rejects.toThrow(
      /permission denied/,
    );
    await expect(shard.query('INSERT INTO fence_prices VALUES (1, 1, 9000)')).rejects.toThrow(
      /permission denied/,
    );
  });

  it('der Shard bucht mit der Rolle hr_shard, die API mit hr_api', async () => {
    const shardLedger = new PgLedger(db.poolAs('hr_shard', 2), { clock: clock.now });
    const apiLedger = new PgLedger(db.poolAs('hr_api', 2), {
      clock: clock.now,
      random: () => 10_000,
    });
    const roundId = await shardLedger.openRound(`roles-${randomUUID()}`, 'test');
    const r = new RoundDriver(shardLedger, roundId);
    const acc = await r.enter(uid());
    const items = await r.loot(acc, 2, 500);
    await r.ok({ kind: 'extract', roundId, accountId: acc, itemIds: items });
    expect(await shardLedger.heartbeat(roundId)).toBe('ok');
    const sold = await apiLedger.sell(acc, randomUUID(), fencePeriod(clock.now()), items);
    expect(sold).toMatchObject({ ok: true, cash: 1000 });
    expect(await apiLedger.abortStaleRounds(clock.now() + 120_000)).toBeGreaterThanOrEqual(1);
    expect((await apiLedger.verify()).problems).toEqual([]);
  });
});

describe('verifyLedger (5.6)', () => {
  it('die Bücher stimmen nach allen Tests dieser Datei', async () => {
    const report = await ledger.verify();
    expect(report.problems).toEqual([]);
    expect(report.stats.tx).toBeGreaterThan(50);
  });

  it('findet Manipulationen an der Datenbank vorbei', async () => {
    const extra = await createTestDatabase({ max: 2 });
    try {
      const l = new PgLedger(extra.pool, { clock: clock.now, random: () => 10_000 });
      const r = new RoundDriver(l, await l.openRound('verify', 'test'));
      const acc = await r.enter(uid());
      const items = await r.loot(acc, 2);
      expect((await l.verify()).ok).toBe(true);
      // Trigger umgehen, wie es nur ein Superuser kann: verify muss es trotzdem sehen.
      const c = await extra.pool.connect();
      try {
        await c.query("SET session_replication_role = 'replica'");
        await c.query(
          "UPDATE items SET state = 'locker', holder = $2, round_id = NULL WHERE id = $1",
          [items[0], acc],
        );
        await c.query("INSERT INTO balances VALUES (4, 'rep', 777, false)");
        await c.query("UPDATE ledger_tx SET result = NULL WHERE kind = 'enter'");
        await c.query("UPDATE rounds SET state = 'closed', closed_at = now()");
      } finally {
        c.release();
      }
      const report = await l.verify();
      expect(report.ok).toBe(false);
      const text = report.problems.join('\n');
      expect(text).toMatch(/passt nicht zur letzten Bewegung/);
      expect(text).toMatch(/Saldo weicht von der Summe der Einträge ab/);
      expect(text).toMatch(/Buchung ohne Ergebnis/);
      expect(text).toMatch(/Runde, die nicht läuft/);
    } finally {
      await extra.drop();
    }
  });
});
