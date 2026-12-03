// verifyLedger() (Entwurf M4, 5.6): prüft die Bücher als Ganzes. Läuft in den Tests, nach jedem
// closeRound und stündlich in der API. Jede Zeile in `problems` ist ein Alarm (ledger_alarm).
import type { Pool } from 'pg';
import type { VerifyReport } from './contract';

interface Check {
  name: string;
  sql: string;
}

// Jede Abfrage liefert höchstens 20 Beispiele der Verletzung. Leer heißt: in Ordnung.
const CHECKS: Check[] = [
  {
    name: 'Summe aller Einträge pro Posten ist nicht 0',
    sql: `SELECT asset AS k, sum(amount)::text AS v FROM ledger_entries GROUP BY asset
          HAVING sum(amount) <> 0 LIMIT 20`,
  },
  {
    name: 'Buchung nicht ausgeglichen',
    sql: `SELECT tx_id::text || ':' || asset AS k, sum(amount)::text AS v FROM ledger_entries
          GROUP BY tx_id, asset HAVING sum(amount) <> 0 LIMIT 20`,
  },
  {
    name: 'Saldo weicht von der Summe der Einträge ab',
    sql: `SELECT coalesce(b.account_id, e.account_id)::text || ':' || coalesce(b.asset, e.asset) AS k,
                 coalesce(b.amount, 0)::text || ' statt ' || coalesce(e.total, 0)::text AS v
          FROM balances b
          FULL OUTER JOIN (SELECT account_id, asset, sum(amount) AS total FROM ledger_entries
                           GROUP BY account_id, asset) e
            ON e.account_id = b.account_id AND e.asset = b.asset
          WHERE coalesce(b.amount, 0) <> coalesce(e.total, 0) LIMIT 20`,
  },
  {
    name: 'Spielerkonto im Minus',
    sql: `SELECT l.id::text || ':' || e.asset AS k, sum(e.amount)::text AS v
          FROM ledger_entries e JOIN ledger_accounts l ON l.id = e.account_id
          WHERE l.kind = 'player' GROUP BY l.id, e.asset HAVING sum(e.amount) < 0 LIMIT 20`,
  },
  {
    name: 'Zustand des Items passt nicht zur letzten Bewegung',
    sql: `SELECT i.id::text AS k, i.state || '/' || coalesce(m.to_state, 'keine Bewegung') AS v
          FROM items i
          LEFT JOIN LATERAL (SELECT to_state, to_holder FROM item_moves
                             WHERE item_id = i.id ORDER BY id DESC LIMIT 1) m ON true
          WHERE m.to_state IS DISTINCT FROM i.state OR m.to_holder IS DISTINCT FROM i.holder
          LIMIT 20`,
  },
  {
    name: 'Bewegungen eines Items bilden keine Kette',
    sql: `SELECT item_id::text AS k, coalesce(from_state, '-') || ' nach ' || coalesce(prev, '-') AS v
          FROM (SELECT item_id, from_state,
                       lag(to_state) OVER (PARTITION BY item_id ORDER BY id) AS prev,
                       row_number() OVER (PARTITION BY item_id ORDER BY id) AS n
                FROM item_moves) x
          WHERE (n = 1 AND from_state IS NOT NULL) OR (n > 1 AND from_state IS DISTINCT FROM prev)
          LIMIT 20`,
  },
  {
    name: 'Item im Umlauf in einer Runde, die nicht läuft',
    sql: `SELECT i.id::text AS k, coalesce(r.state, 'unbekannt') AS v FROM items i
          LEFT JOIN rounds r ON r.id = i.round_id
          WHERE i.state = 'in_play' AND (r.state IS NULL OR r.state <> 'running') LIMIT 20`,
  },
  {
    name: 'Item ohne Delikt-Eintrag',
    sql: `SELECT i.id::text AS k, i.crime_event_id::text AS v FROM items i
          LEFT JOIN crime_events c ON c.id = i.crime_event_id WHERE c.id IS NULL LIMIT 20`,
  },
  {
    name: 'Mehr Items als erlaubt zu einem Delikt',
    sql: `SELECT crime_event_id::text AS k, count(*)::text AS v FROM items
          GROUP BY crime_event_id HAVING count(*) > 12 LIMIT 20`,
  },
  {
    name: 'Buchung ohne Ergebnis',
    sql: `SELECT id::text AS k, idem_key AS v FROM ledger_tx WHERE result IS NULL LIMIT 20`,
  },
  {
    name: 'Konto in der Stadt einer Runde, die nicht läuft',
    sql: `SELECT a.id::text AS k, r.state AS v FROM accounts a JOIN rounds r ON r.id = a.city_round
          WHERE r.state <> 'running' LIMIT 20`,
  },
];

export async function verifyLedger(pool: Pool): Promise<VerifyReport> {
  const problems: string[] = [];
  for (const check of CHECKS) {
    const r = await pool.query<{ k: string; v: string }>(check.sql);
    for (const row of r.rows) problems.push(`${check.name}: ${row.k} (${row.v})`);
  }
  const stats = await pool.query<{ tx: number; entries: number; items: number; in_play: number }>(
    `SELECT (SELECT count(*)::int FROM ledger_tx) AS tx,
            (SELECT count(*)::int FROM ledger_entries) AS entries,
            (SELECT count(*)::int FROM items) AS items,
            (SELECT count(*)::int FROM items WHERE state = 'in_play') AS in_play`,
  );
  const s = stats.rows[0];
  return {
    ok: problems.length === 0,
    problems,
    stats: {
      tx: s?.tx ?? 0,
      entries: s?.entries ?? 0,
      items: s?.items ?? 0,
      inPlay: s?.in_play ?? 0,
    },
  };
}
