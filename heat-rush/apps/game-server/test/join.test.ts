/**
 * Beitritt (docs/design/M4.md 4.1, 4.2, Abschnitt 7 "Runde"): Hello mit Ticket, round.canJoin,
 * Buchung enter, erst nach dem Commit Welcome, Round und Spawn. Seiten-Sperre, Beitrittsschluss,
 * Zeitüberschreitung, Reconnect während der Buchung.
 */
import { LOOP_LEVEL } from '@heatrush/content';
import { MemoryLedger, type LedgerClient, type ShardOp, type ShardOutcome } from '@heatrush/ledger';
import {
  Button,
  CrimeTargetPhase,
  CrimeTargetType,
  Faction,
  KickReason,
  RoundPhase,
  unpackCrimeTargetState,
  type RoundMessage,
} from '@heatrush/protocol';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { LOOP_SERVER, type LoopServerLevelDef } from '../src/content/loop.server';
import { ClientLedgerQueue } from '../src/ledger/queue';
import type { RoundApi } from '../src/systems/api';
import type { CrimeSystem } from '../src/systems/crime';
import { recordObjectIds } from '../src/visibility/pvs';
import { OpenPvs } from '../src/visibility/types';
import { createHarness, type FakeConnection, type Harness } from './helpers';

interface Held {
  idem: string;
  op: ShardOp;
  resolve(outcome: ShardOutcome): void;
}

/** MemoryLedger, dessen Antworten der Test einzeln freigibt (wie eine langsame Datenbank). */
class HeldLedger implements LedgerClient {
  readonly held: Held[] = [];
  readonly memory = new MemoryLedger({ clock: () => 1_000_000 });
  readonly roundId = this.memory.openRoundSync('shard-test', 'test');

  exec(idem: string, op: ShardOp): Promise<ShardOutcome> {
    return new Promise((resolve) => this.held.push({ idem, op, resolve }));
  }

  heartbeat(roundId: string): Promise<'ok' | 'aborted'> {
    return this.memory.heartbeat(roundId);
  }

  /** Bucht alle gehaltenen Buchungen jetzt und gibt die Antworten frei. */
  releaseAll(): void {
    for (const call of this.held.splice(0)) call.resolve(this.memory.execSync(call.idem, call.op));
  }

  kinds(): string[] {
    return this.held.map((call) => call.op.kind);
  }
}

async function flush(): Promise<void> {
  for (let i = 0; i < 3; i++) await new Promise<void>((resolve) => setImmediate(resolve));
}

function rounds(conn: FakeConnection): RoundMessage[] {
  return conn.sent.filter((m): m is RoundMessage => m.type === 'round');
}

describe('Beitritt: erst die Buchung enter, dann Welcome (docs/design/M4.md 4.1)', () => {
  let h: Harness | undefined;
  afterEach(() => {
    h?.dispose();
    h = undefined;
  });

  async function heldHarness(options: Parameters<typeof createHarness>[0] = {}) {
    const ledger = new HeldLedger();
    const queue = new ClientLedgerQueue({ client: ledger, roundId: ledger.roundId });
    h = await createHarness({ ...options, ledger: queue });
    return { h, ledger };
  }

  it('schickt Welcome, Round und Spawn erst nach dem Commit von enter', async () => {
    const { h, ledger } = await heldHarness();
    const conn = h.join('anna', 'Anna');
    expect(conn.welcome()).toBeUndefined();
    expect(conn.sent).toHaveLength(0);
    expect(h.shard.playerCount).toBe(0);
    expect(ledger.kinds()).toEqual(['enter']);
    // Ticks vergehen, ohne dass der Client etwas erfährt oder eine Figur entsteht.
    h.ticks(10);
    expect(conn.sent).toHaveLength(0);
    expect(h.shard.playerCount).toBe(0);

    ledger.releaseAll();
    await flush();
    h.ticks(1);
    expect(conn.welcome()).toBeDefined();
    expect(conn.sent[0]?.type).toBe('welcome');
    expect(conn.sent[1]).toMatchObject({
      type: 'round',
      phase: RoundPhase.Running,
      joinOpen: true,
    });
    const player = h.playerOf(conn);
    const account = h.system<RoundApi>('round').accountOf(player);
    expect(account).toBeGreaterThan(0);
    expect((await ledger.memory.account(account!))?.cityRound).toBe(ledger.roundId);
  });

  it('wirft nach 300 Ticks ohne Commit mit ServerError hinaus, der späte Commit bucht leave', async () => {
    const { h, ledger } = await heldHarness();
    const conn = h.join('anna', 'Anna');
    h.ticks(300);
    expect(conn.kick()).toBeUndefined();
    h.ticks(1);
    expect(conn.kick()?.reason).toBe(KickReason.ServerError);
    expect(conn.closed).toBe(true);
    // Die Buchung wird nie aufgegeben. Kommt der Commit, verlässt das Konto die Runde gleich
    // wieder: Sonst stünde city_round bis zum Rundenende, und Hehler und Laden blieben gesperrt.
    ledger.releaseAll();
    await flush();
    h.ticks(1);
    expect(h.shard.playerCount).toBe(0);
    expect(ledger.kinds()).toEqual(['leave']);
    ledger.releaseAll();
    await flush();
    h.ticks(1);
    const accountId = (await ledger.memory.login('anna')).accountId;
    expect((await ledger.memory.account(accountId))?.cityRound).toBeNull();
  });

  it('übernimmt bei Reconnect während der Buchung den Beitritt, ohne zweite Buchung', async () => {
    const { h, ledger } = await heldHarness();
    const first = h.join('anna', 'Anna');
    h.ticks(5);
    const second = h.join('anna', 'Anna');
    expect(first.kick()?.reason).toBe(KickReason.Replaced);
    expect(ledger.kinds()).toEqual(['enter']);
    ledger.releaseAll();
    await flush();
    h.ticks(1);
    expect(second.welcome()).toBeDefined();
    expect(first.welcome()).toBeUndefined();
    expect(h.shard.playerCount).toBe(1);
  });

  it('lehnt während der Buchung ein Ticket der anderen Seite ab (SideLocked)', async () => {
    const { h, ledger } = await heldHarness();
    const first = h.join('anna', 'Anna');
    const other = h.join('anna', 'Anna', { side: 'police' });
    expect(other.kick()?.reason).toBe(KickReason.SideLocked);
    expect(first.kick()).toBeUndefined();
    expect(ledger.kinds()).toEqual(['enter']);
  });

  it('zählt wartende Beitritte gegen maxPlayers', async () => {
    const { h, ledger } = await heldHarness({ maxPlayers: 2 });
    h.join('a');
    h.join('b');
    const third = h.join('c');
    expect(third.kick()?.reason).toBe(KickReason.ServerFull);
    expect(ledger.kinds()).toEqual(['enter', 'enter']);
  });

  it('schickt Welcome im selben Aufruf, wenn das Ledger sofort antwortet (MemoryLedger)', async () => {
    h = await createHarness();
    const conn = h.join('anna', 'Anna');
    expect(conn.welcome()).toBeDefined();
    expect(rounds(conn)).toHaveLength(1);
    // Reconnect auf die stehende Figur: keine zweite Buchung enter.
    h.join('anna', 'Anna');
    const enters = h.telemetry.events.filter((e) => e.type === 'econ' && e.op === 'enter');
    expect(enters).toHaveLength(1);
  });
});

describe('Beitritt: Seite und Beitrittsschluss (docs/design/M4.md 4.2, Abschnitt 7 "Runde")', () => {
  let h: Harness | undefined;
  let other: Harness | undefined;
  afterEach(() => {
    h?.dispose();
    other?.dispose();
    h = undefined;
    other = undefined;
  });

  it('lässt einen Teilnehmer nur mit seiner ersten Seite zurück', async () => {
    h = await createHarness({ limits: { reconnectHoldTicks: 1 } });
    const first = h.join('anna', 'Anna');
    h.disconnect(first);
    h.ticks(2);
    expect(h.shard.playerCount).toBe(0);
    const police = h.join('anna', 'Anna', { side: 'police' });
    expect(police.kick()?.reason).toBe(KickReason.SideLocked);
    expect(h.shard.playerCount).toBe(0);
    const crew = h.join('anna', 'Anna');
    expect(crew.welcome()?.faction).toBe(Faction.Crew);
  });

  it('wechselt die Seite auch nicht über eine stehende Figur', async () => {
    h = await createHarness();
    h.join('anna', 'Anna');
    const again = h.join('anna', 'Anna', { side: 'police' });
    expect(again.welcome()?.faction).toBe(Faction.Crew);
    expect(h.player('anna').faction).toBe(Faction.Crew);
  });

  it('folgt der Seiten-Sperre der Datenbank, auch wenn der Shard das Konto nicht kennt', async () => {
    h = await createHarness();
    // Das Konto steht in dieser Runde schon als Polizist (z. B. vor einem Neustart des Prozesses).
    const booked = h.ledger!.execSync('extern:1', {
      kind: 'enter',
      roundId: h.roundId,
      uid: 'anna',
      side: 'police',
    });
    expect(booked.ok).toBe(true);
    const conn = h.join('anna', 'Anna');
    expect(conn.kick()?.reason).toBe(KickReason.SideLocked);
    expect(conn.welcome()).toBeUndefined();
    expect(h.shard.playerCount).toBe(0);
  });

  it('wirft ein Konto hinaus, das schon in einer anderen laufenden Runde ist (ServerError)', async () => {
    const ledger = new MemoryLedger({ clock: () => 1_000_000 });
    h = await createHarness({ sharedLedger: ledger, shardId: 'shard-a' });
    other = await createHarness({ sharedLedger: ledger, shardId: 'shard-b' });
    expect(h.join('anna', 'Anna').welcome()).toBeDefined();
    const second = other.join('anna', 'Anna');
    expect(second.kick()?.reason).toBe(KickReason.ServerError);
    expect(other.shard.playerCount).toBe(0);
  });

  it('nimmt neue Konten bis Tick joinUntilTick, danach nur Teilnehmer der Runde', async () => {
    h = await createHarness({
      round: { ticks: 600, joinUntilTick: 100, finalFromTick: 500 },
      limits: { reconnectHoldTicks: 1 },
    });
    const anna = h.join('anna', 'Anna');
    h.disconnect(anna);
    h.ticks(100);
    expect(h.world.tick).toBe(100);
    const late = h.join('ben', 'Ben');
    expect(late.welcome()).toBeDefined();
    expect(rounds(late)[0]?.joinOpen).toBe(true);
    h.ticks(1);
    const tooLate = h.join('carl', 'Carl');
    expect(tooLate.kick()?.reason).toBe(KickReason.RoundClosed);
    // Für ein abgelehntes Konto gibt es keine Buchung.
    const carl = h.telemetry.events.filter(
      (e) => e.type === 'econ' && e.op === 'enter' && e.tick >= 101,
    );
    expect(carl).toHaveLength(0);
    // Anna war in der Runde: Sie kommt auch nach dem Beitrittsschluss zurück.
    const back = h.join('anna', 'Anna');
    expect(back.welcome()).toBeDefined();
    expect(rounds(back)[0]?.joinOpen).toBe(false);
  });

  it('bricht die Runde ab, wenn enter round_aborted meldet', async () => {
    h = await createHarness();
    h.ledger!.abortRoundSync(h.roundId, h.clock.now, false);
    const conn = h.join('anna', 'Anna');
    expect(conn.kick()?.reason).toBe(KickReason.ServerError);
    expect(h.system<RoundApi>('round').phase()).toBe(RoundPhase.Aborted);
    h.ticks(1);
    expect(h.shard.finished()).toEqual({ code: 1, reason: 'aborted' });
  });
});

/**
 * Kauft im Laden Brecheisen und Ladungen, wie ein Spieler vor der Runde (nur außerhalb der Stadt).
 * Das Bargeld stammt aus dem Gehalt einer früheren Runde als Polizist: Geld entsteht im Ledger
 * nur aus einer Buchung, nie von Hand.
 */
async function buyGear(ledger: MemoryLedger, uid: string, charges: number): Promise<number> {
  const { accountId } = await ledger.login(uid);
  const earlier = ledger.openRoundSync(`frueher-${uid}`, 'test');
  const op = { kind: 'enter', roundId: earlier, uid, side: 'police' } as const;
  expect(ledger.execSync(`frueher:${uid}:enter`, op).ok).toBe(true);
  const salaries = [{ accountId, activeMinutes: 40 }];
  const closed = { kind: 'closeRound', roundId: earlier, salaries } as const;
  expect(ledger.execSync(`frueher:${uid}:close`, closed).ok).toBe(true);
  expect(await ledger.buy(accountId, `kauf:${uid}:1`, 'tool.prybar', 1)).toMatchObject({
    ok: true,
  });
  expect(await ledger.buy(accountId, `kauf:${uid}:2`, 'tool.prybar.charge', charges)).toMatchObject(
    { ok: true },
  );
  return accountId;
}

describe('Beitritt: Ausrüstung aus enter (docs/design/M4.md 4.6, Entwurf 6 "Hinweis am Geldautomaten")', () => {
  let h: Harness | undefined;
  afterEach(() => {
    h?.dispose();
    h = undefined;
    vi.restoreAllMocks();
  });

  it('Einstieg übernimmt Brecheisen und Ladungen aus enter', async () => {
    h = await createHarness();
    await buyGear(h.ledger!, 'anna', 3);
    const conn = h.join('anna', 'Anna');
    expect(conn.welcome()).toBeDefined();
    // Schon vor der ersten Buchung am Geldautomaten: Der Hinweis dort liest Self.Gear.
    expect(h.playerOf(conn).comp.gear).toEqual({ prybar: true, charges: 3, noCharge: false });
    h.ticks(4, () => h!.input(conn));
    expect(conn.snapshots()[0]?.self.charges).toBe(3);
    expect(conn.lastSnapshot()?.self.charges).toBe(3);
  });

  it('Ohne Brecheisen startet am Geldautomaten kein Aufbrechen und keine Buchung', async () => {
    // Kioskviertel ohne Kameras, alle Delikt-Ziele im PVS (wie crime.test.ts).
    const quiet: LoopServerLevelDef = { ...LOOP_SERVER, cameras: [] };
    const ids = [
      ...recordObjectIds(LOOP_LEVEL, LOOP_SERVER),
      ...LOOP_SERVER.crimeTargets.map((target) => target.id),
    ];
    h = await createHarness({
      level: LOOP_LEVEL,
      visible: () => true,
      pvs: new OpenPvs(LOOP_LEVEL, ids),
      content: quiet,
    });
    const atm = LOOP_SERVER.crimeTargets.find((target) => target.type === CrimeTargetType.Atm)!;
    const conn = h.join('rudi', 'Rudi');
    const robber = h.playerOf(conn);
    // Das Konto hat nie gekauft: enter meldet kein Brecheisen und 0 Ladungen.
    expect(robber.comp.gear).toEqual({ prybar: false, charges: 0, noCharge: false });
    robber.state = {
      x: atm.position[0] - 1,
      y: 0.05,
      z: atm.position[2],
      vx: 0,
      vy: 0,
      vz: 0,
      flags: 0,
    };
    const submit = vi.spyOn(h.world.ledger, 'submit');
    const crime = h.system<CrimeSystem>('crime');
    const breakTicks = LOOP_SERVER.crimeTypes[CrimeTargetType.Atm].breakTicks;
    // Der Client hält Interact die ganze Zeit des Aufbrechens und darüber hinaus.
    h.ticks(breakTicks + 10, () => h!.input(conn, { buttons: Button.Interact, target: atm.id }));
    expect(unpackCrimeTargetState(crime.stateOf(atm.id)!).phase).toBe(CrimeTargetPhase.Ready);
    const opened = submit.mock.calls.filter((call) => call[1].kind === 'openCrime');
    expect(opened).toEqual([]);
    expect(conn.lastSnapshot()?.self.charges).toBe(0);
  });
});
