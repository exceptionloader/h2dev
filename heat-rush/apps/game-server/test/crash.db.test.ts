/**
 * Absturz-Test (docs/design/M4.md 1.3 "crash", 8.3): Der Shard läuft als Kindprozess mit 12 Bots
 * gegen echtes PostgreSQL und stirbt mit SIGKILL, 20-mal zu zufälligen Zeitpunkten und an je 3
 * festen Stellen für extract und seize (HR_CRASH_AT, nur mit NODE_ENV=test). Nach jedem Absturz
 * räumt abortStaleRounds auf wie die API. Danach gilt jedes Mal:
 *   verifyLedger ist sauber, kein Item ist mehr im Umlauf, jedes Item hat genau einen Ursprung
 *   und höchstens einen Ausgang aus dem Umlauf, und jeder Teilnehmer der abgestürzten Runde
 *   bekommt genau eine Entschädigung.
 * Läuft im Vitest-Projekt db. Startwert fest, bei einem Fehler in der Meldung.
 *
 * Seit M5 dazu Diebesgut auf Rädern (docs/design/M5.md 4.6): Der Shard stirbt an je 3 Stellen
 * für mintLoot, extract und seize eines kurzgeschlossenen Autos. Diese Läufe brauchen den
 * Fahrplan von Port Solano und laufen im Testprozess: Der Shard hört an der Stelle einfach auf
 * (kein Tick, keine Antwort, kein Abmelden), wie nach SIGKILL. Danach gelten dieselben Prüfungen.
 */
import { spawn, type ChildProcess } from 'node:child_process';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { GRAYBOX_LEVEL, type BoxDef, type LevelDef } from '@heatrush/content';
import {
  ECONOMY,
  PgLedger,
  verifyLedger,
  type LedgerClient,
  type ShardOp,
  type ShardOutcome,
} from '@heatrush/ledger';
import { createTestDatabase, type TestDatabase } from '@heatrush/ledger/testing';
import {
  ACTION_OK,
  ActionKind,
  Button,
  type ActionResultMessage,
  type InputMessage,
} from '@heatrush/protocol';
import { VEHICLES, doorPosition, vehicleSpawn, type VehicleModelId } from '@heatrush/sim';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { PORTSOLANO_SERVER, type PortSolanoServerDef } from '../src/content/portsolano.server';
import { ClientLedgerQueue } from '../src/ledger/queue';
import type { InterestSystem, NpcTarget, VehicleTarget, VehiclesApi } from '../src/systems/api';
import type { ExtractionSystem } from '../src/systems/extraction';
import type { StreetSystem } from '../src/systems/streetcrime';
import { yawUnitsOf, type TrafficSystem } from '../src/systems/traffic';
import { recordObjectIds } from '../src/visibility/pvs';
import { OpenPvs } from '../src/visibility/types';
import type { Vehicle } from '../src/world/vehicle';
import { createHarness, type FakeConnection, type Harness } from './helpers';

const HERE = dirname(fileURLToPath(import.meta.url));
const SERVER_DIR = resolve(HERE, '..');
const CHILD = resolve(HERE, '../../../tools/redteam/src/crash-child.ts');
const SEED = 0x4d34_0001;
const HOUR = 3_600_000;

let db: TestDatabase;
let ledger: PgLedger;
const children = new Set<ChildProcess>();

beforeAll(async () => {
  db = await createTestDatabase();
  ledger = new PgLedger(db.pool);
});

afterAll(async () => {
  // Kein Kindprozess darf den Test überleben.
  for (const child of children) child.kill('SIGKILL');
  await db?.drop();
});

/** xorshift32: dieselben Zeitpunkte in jedem Lauf. */
function seeded(seed: number): () => number {
  let state = seed >>> 0 || 1;
  return () => {
    state ^= state << 13;
    state ^= state >>> 17;
    state ^= state << 5;
    return (state >>> 0) / 0x100000000;
  };
}

interface ChildRun {
  lines: Record<string, unknown>[];
  roundId: string;
  crashLine: Record<string, unknown> | undefined;
  signal: NodeJS.Signals | null;
  code: number | null;
}

/**
 * Startet den Kindprozess, wartet auf "ready" und beendet ihn nach killAfterMs mit SIGKILL (oder
 * wartet, bis er sich an der festen Stelle selbst beendet).
 */
function runChild(env: Record<string, string>, killAfterMs: number | null): Promise<ChildRun> {
  return new Promise((resolveRun, reject) => {
    const child = spawn(process.execPath, ['--import', 'tsx', CHILD], {
      cwd: SERVER_DIR,
      env: { ...process.env, NODE_ENV: 'test', DATABASE_URL: db.url, ...env },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    children.add(child);
    const lines: Record<string, unknown>[] = [];
    let roundId = '';
    let buffer = '';
    let stderr = '';
    const guard = setTimeout(() => {
      child.kill('SIGKILL');
      reject(new Error(`Kindprozess hängt (${JSON.stringify(env)}): ${stderr.slice(-400)}`));
    }, 90_000);
    child.stderr.on('data', (chunk: Buffer) => {
      stderr += chunk.toString();
    });
    child.stdout.on('data', (chunk: Buffer) => {
      buffer += chunk.toString();
      let index: number;
      while ((index = buffer.indexOf('\n')) >= 0) {
        const text = buffer.slice(0, index);
        buffer = buffer.slice(index + 1);
        let line: Record<string, unknown>;
        try {
          line = JSON.parse(text) as Record<string, unknown>;
        } catch {
          continue;
        }
        lines.push(line);
        if (line.type === 'ready') {
          roundId = String(line.roundId);
          if (killAfterMs !== null) setTimeout(() => child.kill('SIGKILL'), killAfterMs);
        }
      }
    });
    child.on('exit', (code, signal) => {
      clearTimeout(guard);
      children.delete(child);
      if (roundId === '') {
        reject(new Error(`Kindprozess ohne ready beendet (${code}): ${stderr.slice(-800)}`));
        return;
      }
      resolveRun({
        lines,
        roundId,
        crashLine: lines.find((line) => line.type === 'crash'),
        signal,
        code,
      });
    });
  });
}

/** Alle Prüfungen nach dem Aufräumen einer abgestürzten Runde. */
async function checkAfterAbort(roundId: string, context: string): Promise<void> {
  const report = await verifyLedger(db.pool);
  expect(report.problems, context).toEqual([]);
  expect(report.ok, context).toBe(true);

  const inPlay = await db.pool.query<{ n: number }>(
    "SELECT count(*)::int AS n FROM items WHERE state = 'in_play'",
  );
  expect(inPlay.rows[0]?.n, `${context}: Items im Umlauf`).toBe(0);

  // Jedes Item entsteht genau einmal und verlässt den Umlauf höchstens einmal.
  const origins = await db.pool.query<{ id: string; minted: number; left: number }>(
    `SELECT i.id,
            count(*) FILTER (WHERE m.from_state IS NULL)::int AS minted,
            count(*) FILTER (WHERE m.from_state = 'in_play')::int AS left
       FROM items i LEFT JOIN item_moves m ON m.item_id = i.id
      WHERE i.round_id = $1
      GROUP BY i.id
     HAVING count(*) FILTER (WHERE m.from_state IS NULL) <> 1
         OR count(*) FILTER (WHERE m.from_state = 'in_play') <> 1`,
    [roundId],
  );
  expect(origins.rows, `${context}: Items ohne genau einen Ursprung und Ausgang`).toEqual([]);

  const round = await db.pool.query<{ state: string }>('SELECT state FROM rounds WHERE id = $1', [
    roundId,
  ]);
  expect(round.rows[0]?.state, context).toBe('aborted');

  // Genau eine Entschädigung für jeden Teilnehmer, keine für andere.
  const players = await db.pool.query<{ account_id: string }>(
    'SELECT account_id FROM round_players WHERE round_id = $1 ORDER BY account_id',
    [roundId],
  );
  const paid = await db.pool.query<{ owner: string; n: number; cash: string }>(
    `SELECT la.owner, count(*)::int AS n, sum(e.amount)::text AS cash
       FROM ledger_tx t
       JOIN ledger_entries e ON e.tx_id = t.id
       JOIN ledger_accounts la ON la.id = e.account_id
      WHERE t.kind = 'abort_round' AND t.round_id = $1 AND la.kind = 'player' AND e.asset = 'cash'
      GROUP BY la.owner ORDER BY la.owner`,
    [roundId],
  );
  expect(players.rows.length, `${context}: Teilnehmer`).toBeGreaterThan(0);
  expect(
    paid.rows.map((row) => ({ account: row.owner, n: row.n, cash: Number(row.cash) })),
    context,
  ).toEqual(
    players.rows.map((row) => ({
      account: row.account_id,
      n: 1,
      cash: ECONOMY.compensationCash,
    })),
  );
  const accounts = await db.pool.query<{ n: number }>(
    'SELECT count(*)::int AS n FROM accounts WHERE city_round = $1',
    [roundId],
  );
  expect(accounts.rows[0]?.n, `${context}: city_round`).toBe(0);
}

/** Feste Stellen: je 3 für extract und seize. */
const FIXED = [
  'extract:before-send',
  'extract:after-commit',
  'extract:before-deliver',
  'seize:before-send',
  'seize:after-commit',
  'seize:before-deliver',
] as const;
const RANDOM_RUNS = 20;

describe('Absturz des Shards', () => {
  it('verliert und verdoppelt nach 26 SIGKILL nichts und entschädigt jeden Teilnehmer genau einmal', async () => {
    const random = seeded(SEED);
    let run = 0;
    const plan: { crashAt: string | null; killAfterMs: number | null }[] = [
      ...FIXED.map((crashAt) => ({ crashAt, killAfterMs: null })),
      ...Array.from({ length: RANDOM_RUNS }, () => ({
        crashAt: null,
        killAfterMs: 150 + Math.floor(random() * 2500),
      })),
    ];
    for (const step of plan) {
      run++;
      const seed = (SEED + run) >>> 0;
      const context = `Lauf ${run}, Startwert ${seed}, ${step.crashAt ?? `SIGKILL nach ${step.killAfterMs} ms`}`;
      const result = await runChild(
        {
          SHARD_ID: 'crash',
          SEED: String(seed),
          HR_CRASH_AT: step.crashAt ?? '',
        },
        step.killAfterMs,
      );
      expect(result.signal, `${context}: ${JSON.stringify(result.lines.slice(-2))}`).toBe(
        'SIGKILL',
      );
      if (step.crashAt !== null) {
        // Der Prozess starb wirklich an der festen Stelle, nicht vorher.
        expect(result.crashLine, context).toMatchObject({
          op: step.crashAt.split(':')[0],
          point: step.crashAt.split(':')[1],
        });
        const idem = String(result.crashLine?.idem);
        const booked = await db.pool.query<{ n: number }>(
          'SELECT count(*)::int AS n FROM ledger_tx WHERE idem_key = $1',
          [idem],
        );
        // Vor dem Senden ist nichts gebucht, danach genau einmal.
        expect(booked.rows[0]?.n, context).toBe(step.crashAt.endsWith('before-send') ? 0 : 1);
      }
      // Wie die API: Runden ohne Lebenszeichen abbrechen. Jeder Lauf liegt 25 Stunden nach dem
      // vorigen, damit die Grenze von 3 Entschädigungen pro Tag hier nicht greift (die prüft
      // packages/ledger/test/pg.test.ts).
      const now = Date.now() + run * 25 * HOUR + ECONOMY.staleRoundMs + 1000;
      const aborted = await ledger.abortStaleRounds(now);
      expect(aborted, context).toBe(1);
      await checkAfterAbort(result.roundId, context);
    }
    // Nach allen Abstürzen: noch einmal das ganze Ledger.
    const final = await verifyLedger(db.pool);
    expect(final.ok, final.problems.join('; ')).toBe(true);
    const tx = await db.pool.query<{ kind: string; n: number }>(
      'SELECT kind, count(*)::int AS n FROM ledger_tx GROUP BY kind ORDER BY kind',
    );
    console.log(
      `Absturz-Test: ${run} Läufe, Buchungen ${tx.rows.map((row) => `${row.kind}=${row.n}`).join(', ')}`,
    );
  }, 600_000);
});

// ---------------------------------------------------------------------------------------------
// Seit M5: Absturz mit Diebesgut auf Rädern (docs/design/M5.md 4.6, 5.2)
// ---------------------------------------------------------------------------------------------

type VehicleCrashOp = 'mintLoot' | 'extract' | 'seize';
type VehicleCrashPoint = 'before-send' | 'after-commit' | 'before-deliver';

/**
 * LedgerClient, an dem der Shard "stirbt": Ab der ersten passenden Buchung geht nichts mehr
 * hinaus und keine Antwort mehr herein. before-send: nicht gesendet. after-commit: gebucht, die
 * Antwort geht verloren. before-deliver: Die Antwort liegt in der Warteschlange, aber der Shard
 * tickt nie wieder (der Test hört auf).
 */
class StoppingLedger implements LedgerClient {
  /** Schlüssel der Buchung, an der der Shard starb. */
  stoppedAt: string | null = null;
  /** Erfüllt, sobald die Buchung (außer bei before-send) in der Datenbank steht. */
  committed: Promise<void> = Promise.resolve();

  constructor(
    private readonly inner: LedgerClient,
    private readonly op: VehicleCrashOp,
    private readonly point: VehicleCrashPoint,
  ) {}

  exec(idem: string, op: ShardOp): Promise<ShardOutcome> {
    const never = new Promise<ShardOutcome>(() => undefined);
    if (this.stoppedAt !== null) return never;
    if (op.kind !== this.op) return this.inner.exec(idem, op);
    this.stoppedAt = idem;
    if (this.point === 'before-send') return never;
    const result = this.inner.exec(idem, op);
    this.committed = result.then(() => undefined);
    return this.point === 'after-commit' ? this.committed.then(() => never) : result;
  }

  heartbeat(roundId: string): Promise<'ok' | 'aborted'> {
    return this.inner.heartbeat(roundId);
  }
}

const STREET_FLOOR: BoxDef = {
  id: 'floor',
  kind: 'ground',
  center: [0, -1, 0],
  halfExtents: [1100, 1, 1100],
};
const STREET_LEVEL: LevelDef = {
  ...GRAYBOX_LEVEL,
  boxes: [STREET_FLOOR],
  bounds: { center: [0, 40, 0], halfExtents: [1100, 80, 1100] },
  safeZones: [],
};
const STREET_CONTENT: PortSolanoServerDef = { ...PORTSOLANO_SERVER, cameras: [] };

/**
 * Ein Autodiebstahl bis zur Stelle des Absturzes, dann Schluss: Der Shard tickt nie wieder.
 * Liefert die Runde und den Schlüssel der Buchung, an der er starb.
 */
async function vehicleCrash(
  op: VehicleCrashOp,
  point: VehicleCrashPoint,
  run: number,
): Promise<{ roundId: string; idem: string }> {
  const pg = new PgLedger(db.poolAs('hr_shard'));
  const roundId = await pg.openRound(`crash-street-${run}`, 'crash-test');
  const stopping = new StoppingLedger(pg, op, point);
  const queue = new ClientLedgerQueue({ client: stopping, roundId });
  const h: Harness = await createHarness({
    level: STREET_LEVEL,
    content: STREET_CONTENT,
    pvs: new OpenPvs(STREET_LEVEL, recordObjectIds(STREET_LEVEL, STREET_CONTENT)),
    visible: () => true,
    ledger: queue,
  });
  const shown = new Map<number, Map<number, NpcTarget | VehicleTarget>>();
  const interest = h.system<InterestSystem>('interest');
  const resolve = interest.resolve.bind(interest);
  interest.resolve = (viewer, id) => shown.get(viewer.id)?.get(id) ?? resolve(viewer, id);
  const show = (viewer: FakeConnection, target: NpcTarget | VehicleTarget): number => {
    const player = h.playerOf(viewer);
    if (!shown.has(player.id)) shown.set(player.id, new Map());
    shown.get(player.id)!.set(target.id, target);
    return target.id;
  };
  const dead = (): boolean => stopping.stoppedAt !== null;
  const settle = async (): Promise<void> => {
    const start = Date.now();
    while (queue.inFlight() > 0 && !dead()) {
      if (Date.now() - start > 10_000) throw new Error('Zeitüberschreitung: offene Buchungen');
      await new Promise<void>((done) => setTimeout(done, 2));
      h.shard.pumpLedger();
    }
  };
  const conns: FakeConnection[] = [];
  const tick = async (
    count: number,
    plan: Map<FakeConnection, Partial<Omit<InputMessage, 'type' | 'tick'>>> = new Map(),
  ): Promise<void> => {
    for (let i = 0; i < count && !dead(); i++) {
      for (const conn of conns) h.input(conn, { ...plan.get(conn), tick: h.shard.currentTick + 1 });
      h.ticks(1);
      await settle();
    }
  };
  const place = (conn: FakeConnection, x: number, z: number): void => {
    h.playerOf(conn).state = { x, y: 0.05, z, vx: 0, vy: 0, vz: 0, flags: 0 };
  };
  const standAt = (conn: FakeConnection, center: { x: number; z: number }, door: Vec): void => {
    const dx = door.x - center.x;
    const dz = door.z - center.z;
    const length = Math.hypot(dx, dz);
    place(conn, door.x + (dx / length) * 0.6, door.z + (dz / length) * 0.6);
  };
  try {
    const thief = h.join(`crash-thief-${run}`, 'Dieb', { side: 'crew' });
    const cop = h.join(`crash-cop-${run}`, 'Polizist', { side: 'police' });
    conns.push(thief, cop);
    await settle();
    expect(thief.welcome()).toBeDefined();
    const spot = STREET_CONTENT.parking[0]!;
    place(thief, spot.position[0] + 8, spot.position[2]);
    place(cop, spot.position[0] + 30, spot.position[2]);
    await tick(6);
    const npc = h.system<TrafficSystem>('traffic').parkedAt(spot.index);
    expect(npc).toBeGreaterThanOrEqual(0);
    const npcs = h.world.npcs;
    const at = { x: npcs.x[npc]!, y: npcs.y[npc]!, z: npcs.z[npc]! };
    const model = npcs.model[npc]! as VehicleModelId;
    standAt(
      thief,
      at,
      doorPosition(vehicleSpawn(at, yawUnitsOf(npcs.yaw[npc]!)), VEHICLES[model], 0),
    );
    const npcHandle = show(thief, {
      kind: 'npc',
      id: 300,
      index: npc,
      generation: npcs.generation[npc]!,
      position: at,
    });
    // Alarm (Würfel 0 von 100): Das Diebesgut ist gemeldet, die Polizei darf es sicherstellen.
    const random = h.world.random;
    const original = random.int.bind(random);
    vi.spyOn(random, 'int').mockImplementation((max) => (max === 100 ? 0 : original(max)));
    await tick(150, new Map([[thief, { buttons: Button.Interact, target: npcHandle }]]));
    vi.mocked(random.int).mockRestore();
    await tick(3);
    if (op !== 'mintLoot') {
      const mount = h.playerOf(thief).mount;
      expect(mount).not.toBeNull();
      const vehicle: Vehicle = h.world.vehicles.get(mount!.vehicle)!;
      expect(h.system<StreetSystem>('street').itemIdOf(vehicle)).toBeDefined();
      if (op === 'extract') {
        const point = STREET_CONTENT.extractionPoints.find((p) => p.id === 1)!;
        const extraction = h.system<ExtractionSystem>('extraction');
        (extraction as unknown as { activate(ids: readonly number[]): void }).activate([1]);
        const state = vehicleSpawn({ x: point.center[0], y: 0, z: point.center[2] }, 0);
        vehicle.state = state;
        vehicle.lastValid = state;
        await tick(30);
        const id = h.action(thief, { kind: ActionKind.Extract, a: 1, b: 0 });
        const reply = thief.sent.find(
          (m): m is ActionResultMessage => m.type === 'actionResult' && m.requestId === id,
        );
        expect(reply?.code).toBe(ACTION_OK);
        await tick(1800);
      } else {
        h.system<VehiclesApi>('vehicles').eject(h.playerOf(thief), 'leave');
        place(thief, vehicle.state.x + 40, vehicle.state.z);
        await tick(2);
        standAt(cop, vehicle.state, doorPosition(vehicle.state, vehicle.def, 0));
        const handle = show(cop, { kind: 'vehicle', id: 301, vehicle, position: vehicle.state });
        await tick(120, new Map([[cop, { buttons: Button.Interact, target: handle }]]));
      }
    }
    expect(stopping.stoppedAt, `${op}:${point} erreicht`).not.toBeNull();
    await stopping.committed;
    // Eine Antwort, die schon in der Warteschlange liegt, wendet der tote Shard nie an.
    return { roundId, idem: stopping.stoppedAt! };
  } finally {
    h.dispose();
  }
}

interface Vec {
  x: number;
  z: number;
}

describe('Absturz des Shards mit Diebesgut auf Rädern', () => {
  const ops: readonly VehicleCrashOp[] = ['mintLoot', 'extract', 'seize'];
  const points: readonly VehicleCrashPoint[] = ['before-send', 'after-commit', 'before-deliver'];
  it('verliert und verdoppelt kein Auto: mintLoot, extract und seize an je 3 Stellen', async () => {
    let run = 100;
    for (const op of ops) {
      for (const point of points) {
        run++;
        const context = `Diebesgut, ${op}:${point}`;
        const { roundId, idem } = await vehicleCrash(op, point, run);
        const booked = await db.pool.query<{ n: number }>(
          'SELECT count(*)::int AS n FROM ledger_tx WHERE idem_key = $1',
          [idem],
        );
        expect(booked.rows[0]?.n, context).toBe(point === 'before-send' ? 0 : 1);
        // Wie die API: Runden ohne Lebenszeichen abbrechen, weit hinter den Läufen oben.
        const now = Date.now() + run * 25 * HOUR + ECONOMY.staleRoundMs + 1000;
        const aborted = await ledger.abortStaleRounds(now);
        expect(aborted, context).toBe(1);
        await checkAfterAbort(roundId, context);
        // Das Auto dieser Runde: höchstens einmal geprägt (vor dem Senden von mintLoot gar
        // nicht) und danach genau einmal aus dem Umlauf, ins Schließfach, sichergestellt oder
        // beim Abbruch verfallen. items.round_id ist danach leer: Gezählt wird über die Buchungen.
        const cars = await db.pool.query<{ minted: number; left: number }>(
          `SELECT count(*) FILTER (WHERE m.from_state IS NULL)::int AS minted,
                  count(*) FILTER (WHERE m.from_state = 'in_play')::int AS left
             FROM item_moves m
            WHERE m.item_id IN (
              SELECT i.id FROM items i
                JOIN item_moves o ON o.item_id = i.id AND o.from_state IS NULL
                JOIN ledger_tx t ON t.id = o.tx_id
               WHERE t.round_id = $1 AND i.category = 6)`,
          [roundId],
        );
        const expected = op === 'mintLoot' && point === 'before-send' ? 0 : 1;
        expect(cars.rows[0], `${context}: Auto`).toEqual({ minted: expected, left: expected });
      }
    }
  }, 300_000);
});
