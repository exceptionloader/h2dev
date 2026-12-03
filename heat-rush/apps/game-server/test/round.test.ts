/**
 * Runde (docs/design/M4.md 4.2, Abnahme 1.3 "Rundenablauf nach Kapitel 3"): Phasen nach Tick,
 * Beitrittsschluss, Ende mit forfeitAll und closeRound, Gehalt, Kick RoundOver, Abbruch,
 * Wiedereinstieg nach der Extraction.
 */
import { MemoryLedger, type LedgerClient, type ShardOp, type ShardOutcome } from '@heatrush/ledger';
import {
  BookingCode,
  BookingOp,
  EventType,
  KickReason,
  PayoutReason,
  PlayerStatus,
  RoundPhase,
  type BookingEvent,
  type PayoutEvent,
  type RoundMessage,
} from '@heatrush/protocol';
import { ROUND } from '@heatrush/sim';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ClientLedgerQueue } from '../src/ledger/queue';
import type { LootApi } from '../src/systems/api';
import type { BountySystem } from '../src/systems/bounty';
import type { HideSystem } from '../src/systems/hide';
import type { LifecycleSystem } from '../src/systems/lifecycle';
import { resolveRoundTiming, type RoundSystem } from '../src/systems/round';
import { createHarness, type FakeConnection, type Harness } from './helpers';

interface Held {
  idem: string;
  op: ShardOp;
  resolve(outcome: ShardOutcome): void;
}

/** MemoryLedger, dessen Antworten der Test freigibt (Buchungen, die noch ausstehen). */
class HeldLedger implements LedgerClient {
  readonly held: Held[] = [];
  readonly memory = new MemoryLedger({ clock: () => 1_000_000 });
  readonly roundId = this.memory.openRoundSync('shard-test', 'test');
  /** Diese Arten antworten sofort, alle anderen warten auf release(). */
  readonly immediate = new Set<ShardOp['kind']>(['enter']);

  exec(idem: string, op: ShardOp): Promise<ShardOutcome> {
    if (this.immediate.has(op.kind)) return this.memory.exec(idem, op);
    return new Promise((resolve) => this.held.push({ idem, op, resolve }));
  }

  heartbeat(roundId: string): Promise<'ok' | 'aborted'> {
    return this.memory.heartbeat(roundId);
  }

  release(kind: ShardOp['kind']): void {
    for (let i = this.held.length - 1; i >= 0; i--) {
      const call = this.held[i]!;
      if (call.op.kind !== kind) continue;
      this.held.splice(i, 1);
      call.resolve(this.memory.execSync(call.idem, call.op));
    }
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

function eventsOf<T extends { type: number }>(conn: FakeConnection, type: T['type']): T[] {
  return conn
    .events()
    .flatMap((message) => message.events)
    .filter((event): event is never => event.type === type) as T[];
}

const SHORT = { ticks: 60, joinUntilTick: 30, finalFromTick: 50 };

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

describe('Runde: Ablauf in Ticks (docs/design/M4.md 4.2)', () => {
  let h: Harness | undefined;
  afterEach(() => {
    h?.dispose();
    h = undefined;
    vi.restoreAllMocks();
  });

  it('prüft einen gekürzten Ablauf und lehnt unsinnige Werte ab', () => {
    expect(resolveRoundTiming()).toEqual(ROUND);
    expect(resolveRoundTiming(SHORT)).toEqual({ ...SHORT, reentryTicks: ROUND.reentryTicks });
    expect(() => resolveRoundTiming({ ticks: 0 })).toThrow(/Runde/);
    expect(() => resolveRoundTiming({ ticks: 100, joinUntilTick: 101 })).toThrow(/Runde/);
    expect(() => resolveRoundTiming({ ticks: 100, finalFromTick: 1.5 })).toThrow(/Runde/);
    expect(() => resolveRoundTiming({ reentryTicks: -1 })).toThrow(/Runde/);
  });

  it('Zeitraffer über 72.000 Ticks: Beitritt bis 45.000, Schlussphase ab 63.000, Ende bei 72.000', async () => {
    h = await createHarness({ limits: { reconnectHoldTicks: 1 } });
    const round = h.system<RoundSystem>('round');
    const forfeit = vi.spyOn(h.system<LootApi>('loot'), 'forfeitAll');
    const anna = h.join('anna', 'Anna');
    expect(rounds(anna)[0]).toMatchObject({
      phase: RoundPhase.Running,
      endTick: 72_000,
      joinOpen: true,
    });
    h.disconnect(anna);

    h.ticks(45_000);
    const ben = h.join('ben', 'Ben');
    expect(ben.welcome()).toBeDefined();
    h.disconnect(ben);
    h.ticks(1);
    expect(h.world.tick).toBe(45_001);
    expect(h.join('carl', 'Carl').kick()?.reason).toBe(KickReason.RoundClosed);

    h.ticks(62_990 - h.world.tick);
    // Anna war in der Runde und darf nach Minute 25 zurück (Kapitel 3 begrenzt nur das Beitreten).
    const back = h.join('anna', 'Anna');
    expect(back.welcome()).toBeDefined();
    expect(rounds(back)[0]?.phase).toBe(RoundPhase.Running);
    h.ticks(10, () => h!.input(back));
    expect(h.world.tick).toBe(63_000);
    expect(round.phase()).toBe(RoundPhase.Final);
    expect(rounds(back).at(-1)?.phase).toBe(RoundPhase.Final);
    expect(rounds(back)).toHaveLength(2);
    h.disconnect(back);

    h.ticks(72_000 - h.world.tick - 1);
    expect(round.phase()).toBe(RoundPhase.Final);
    expect(forfeit).not.toHaveBeenCalled();
    h.ticks(1);
    // Ende: Getragene Beute verfällt für alle, closeRound ist eingereiht.
    expect(round.phase()).toBe(RoundPhase.Ended);
    expect(forfeit).toHaveBeenCalledTimes(1);
    expect(h.join('anna', 'Anna').kick()?.reason).toBe(KickReason.RoundClosed);
    h.ticks(1);
    expect(round.announcedPhase()).toBe(RoundPhase.Ended);
    h.ticks(149);
    expect(h.shard.finished()).toBeNull();
    h.ticks(1);
    expect(h.shard.finished()).toEqual({ code: 0, reason: 'over' });
    const closes = h.telemetry.events.filter((e) => e.type === 'econ' && e.op === 'closeRound');
    expect(closes).toEqual([expect.objectContaining({ ok: true })]);
    // Alle Konten sind wieder frei für Hehler und Laden.
    const annaAccount = (await h.ledger!.login('anna')).accountId;
    expect((await h.ledger!.account(annaAccount))?.inCity).toBe(false);
    expect((await h.ledger!.verify()).ok).toBe(true);
  });

  it('holt am Ende jede Figur aus ihrem Versteck (hide.forceLeave mit roundEnd)', async () => {
    // Türen und Container setzt das Ende nicht zurück: Ein Shard lebt genau eine Runde, main.ts
    // startet für die nächste einen neuen. Verstecke dagegen gelten für Figuren dieser Runde.
    h = await createHarness({ round: SHORT });
    const anna = h.join('anna', 'Anna');
    const ben = h.join('ben', 'Ben', { side: 'police' });
    const leave = vi.spyOn(h.system<HideSystem>('hide'), 'forceLeave');
    const both = (): void => {
      h!.input(anna);
      h!.input(ben);
    };
    const atEnd = () => leave.mock.calls.filter(([, cause]) => cause === 'roundEnd');
    h.ticks(SHORT.ticks - 2 - h.world.tick, both);
    expect(atEnd()).toEqual([]);
    h.ticks(4, both);
    expect(h.system<RoundSystem>('round').phase()).toBe(RoundPhase.Ended);
    expect(atEnd().map(([player]) => player)).toEqual(
      expect.arrayContaining([h.player('anna'), h.player('ben')]),
    );
    expect(atEnd()).toHaveLength(2);
  });

  it('erneuert die Punktetafel höchstens alle 300 Ticks', async () => {
    h = await createHarness();
    const anna = h.join('anna', 'Anna');
    expect(rounds(anna)[0]).toMatchObject({ crew: 1, police: 0 });
    h.ticks(10, () => h!.input(anna));
    const ben = h.join('ben', 'Ben', { side: 'police' });
    expect(rounds(ben)[0]).toMatchObject({ crew: 1, police: 0 });
    h.ticks(290, () => {
      h!.input(anna);
      h!.input(ben);
    });
    const carl = h.join('carl', 'Carl');
    expect(rounds(carl)[0]).toMatchObject({ crew: 2, police: 1 });
  });
});

describe('Runde: Ende, Gehalt und Abbruch (docs/design/M4.md 4.2)', () => {
  let h: Harness | undefined;
  afterEach(() => {
    h?.dispose();
    h = undefined;
    vi.restoreAllMocks();
  });

  async function heldHarness(options: Parameters<typeof createHarness>[0] = {}) {
    const ledger = new HeldLedger();
    const queue = new ClientLedgerQueue({ client: ledger, roundId: ledger.roundId });
    h = await createHarness({ round: SHORT, ...options, ledger: queue });
    return { h, ledger };
  }

  async function joined(target: Harness, uid: string, side: 'crew' | 'police' = 'crew') {
    const conn = target.join(uid, uid, { side });
    await flush();
    target.shard.pumpLedger();
    target.ticks(1);
    expect(conn.welcome()).toBeDefined();
    return conn;
  }

  it('wartet mit closeRound, bis offene Buchungen auslaufen, und meldet das Ende erst nach dem Commit', async () => {
    const { h, ledger } = await heldHarness();
    const cop = await joined(h, 'olga', 'police');
    const keep = (): void => h.input(cop);
    h.ticks(55 - h.world.tick, keep);
    // Eine Buchung, die über das Ende hinaus aussteht (z. B. eine Extraction kurz vor Schluss).
    h.world.ledger.submit(
      'probe',
      { kind: 'enter', roundId: ledger.roundId, uid: 'spaet', side: 'crew' },
      0,
    );
    ledger.immediate.delete('enter');
    h.ticks(60 - h.world.tick, keep);
    const round = h.system<RoundSystem>('round');
    expect(round.phase()).toBe(RoundPhase.Ended);
    h.ticks(5, keep);
    // closeRound erst, wenn nichts mehr aussteht. Clients sehen bis zum Commit die Schlussphase.
    expect(ledger.kinds()).toEqual(['enter']);
    expect(rounds(cop).at(-1)?.phase).toBe(RoundPhase.Final);
    ledger.release('enter');
    await flush();
    h.ticks(2, keep);
    expect(ledger.kinds()).toEqual(['closeRound']);
    expect(rounds(cop).at(-1)?.phase).toBe(RoundPhase.Final);
    ledger.release('closeRound');
    await flush();
    h.ticks(1, keep);
    expect(rounds(cop).at(-1)?.phase).toBe(RoundPhase.Ended);
    h.ticks(149, keep);
    expect(cop.kick()).toBeUndefined();
    h.ticks(1, keep);
    expect(cop.kick()?.reason).toBe(KickReason.RoundOver);
    expect(h.shard.finished()).toEqual({ code: 0, reason: 'over' });
    expect(h.shard.playerCount).toBe(0);
  });

  it('endet mit Code 1, wenn closeRound nicht rechtzeitig committet', async () => {
    const { h, ledger } = await heldHarness({ limits: { round: { closeTimeoutMs: 1000 } } });
    const cop = await joined(h, 'olga', 'police');
    const keep = (): void => h.input(cop);
    h.ticks(61 - h.world.tick, keep);
    expect(ledger.kinds()).toEqual(['closeRound']);
    // Ende bei Tick 60, Frist 1.000 ms = 30 Ticks.
    h.ticks(89 - h.world.tick, keep);
    expect(h.shard.finished()).toBeNull();
    h.ticks(1, keep);
    expect(h.shard.finished()).toEqual({ code: 1, reason: 'failed' });
    expect(cop.kick()?.reason).toBe(KickReason.ServerError);
  });

  it('bucht Gehälter mit closeRound und meldet sie erst nach dem Commit', async () => {
    h = await createHarness({ round: SHORT });
    const cop = h.join('olga', 'Olga', { side: 'police' });
    const robber = h.join('rudi', 'Rudi');
    const bounty = h.system<BountySystem>('bounty');
    vi.spyOn(bounty, 'activeMinutes').mockReturnValue(5);
    // Bei Tick 60 endet die Runde, closeRound geht nach dem Tick an das Ledger.
    h.ticks(60, () => {
      h!.input(cop);
      h!.input(robber);
    });
    expect(eventsOf<PayoutEvent>(cop, EventType.Payout)).toEqual([]);
    h.ticks(1, () => h!.input(cop));
    expect(eventsOf<PayoutEvent>(cop, EventType.Payout)).toEqual([
      { type: EventType.Payout, reason: PayoutReason.Salary, cash: 300, rep: 0, rank: 0, flags: 0 },
    ]);
    expect(eventsOf<PayoutEvent>(robber, EventType.Payout)).toEqual([]);
    const olga = (await h.ledger!.login('olga')).accountId;
    expect(await h.ledger!.balance(olga)).toBe(300);
  });

  it('bucht beim endgültigen Gehen leave: city_round leer, Gehalt bis dahin', async () => {
    h = await createHarness({ limits: { reconnectHoldTicks: 5 } });
    const cop = h.join('olga', 'Olga', { side: 'police' });
    vi.spyOn(h.system<BountySystem>('bounty'), 'activeMinutes').mockReturnValue(3);
    const olga = (await h.ledger!.login('olga')).accountId;
    expect((await h.ledger!.account(olga))?.inCity).toBe(true);
    h.disconnect(cop);
    h.ticks(7);
    expect(h.shard.playerCount).toBe(0);
    expect((await h.ledger!.account(olga))?.inCity).toBe(false);
    expect(await h.ledger!.balance(olga)).toBe(180);
  });

  it('bricht nach einem Lebenszeichen "aborted" ab: Round Phase 4, Kick ServerError, Code 1', async () => {
    h = await createHarness();
    const anna = h.join('anna', 'Anna');
    h.ticks(5, () => h!.input(anna));
    h.shard.abortRound();
    expect(anna.kick()).toBeUndefined();
    h.ticks(1);
    expect(rounds(anna).at(-1)?.phase).toBe(RoundPhase.Aborted);
    expect(anna.kick()?.reason).toBe(KickReason.ServerError);
    expect(h.shard.finished()).toEqual({ code: 1, reason: 'aborted' });
    // Ohne Wertung: Kein leave, kein closeRound, die Datenbank räumt nach 5.5 auf.
    const ops = h.telemetry.events.filter((e) => e.type === 'econ').map((e) => e.op);
    expect(ops).toEqual(['enter']);
  });

  it('bricht ab, wenn irgendeine Buchung round_aborted meldet', async () => {
    h = await createHarness({ limits: { reconnectHoldTicks: 1 } });
    const anna = h.join('anna', 'Anna');
    const ben = h.join('ben', 'Ben');
    h.ledger!.abortRoundSync(h.roundId, h.clock.now, false);
    // Anna geht: leave trifft auf die abgebrochene Runde.
    h.disconnect(anna);
    h.ticks(3, () => h!.input(ben));
    expect(h.system<RoundSystem>('round').phase()).toBe(RoundPhase.Aborted);
    expect(ben.kick()?.reason).toBe(KickReason.ServerError);
    expect(h.shard.finished()).toEqual({ code: 1, reason: 'aborted' });
  });
});

describe('Runde: Wiedereinstieg nach der Extraction (docs/design/M4.md 4.2)', () => {
  let h: Harness | undefined;
  afterEach(() => {
    h?.dispose();
    h = undefined;
    vi.restoreAllMocks();
  });

  function bookings(conn: FakeConnection): BookingEvent[] {
    return eventsOf<BookingEvent>(conn, EventType.Booking);
  }

  it('bucht enter und setzt die Figur erst nach dem Commit neu ein', async () => {
    h = await createHarness();
    const conn = h.join('anna', 'Anna');
    const player = h.playerOf(conn);
    const round = h.system<RoundSystem>('round');
    const lifecycle = h.system<LifecycleSystem>('lifecycle');
    // Den Übergang Alive -> Extracted baut extraction/lifecycle. Hier zählt nur die Runde.
    vi.spyOn(lifecycle, 'statusOf').mockReturnValue(PlayerStatus.Extracted);
    const respawn = vi.spyOn(lifecycle, 'respawn').mockImplementation(() => undefined);

    player.comp.life.statusTicks = 30;
    expect(round.reenter(player)).toBe(false);
    player.comp.life.statusTicks = 0;
    expect(round.reenter(player)).toBe(true);
    // Doppelt drücken bucht nicht doppelt.
    expect(round.reenter(player)).toBe(false);
    expect(respawn).not.toHaveBeenCalled();
    h.ticks(1, () => h!.input(conn));
    expect(bookings(conn).map((b) => b.code)).toEqual([BookingCode.Pending]);
    expect(respawn).not.toHaveBeenCalled();
    h.ticks(1, () => h!.input(conn));
    expect(respawn).toHaveBeenCalledTimes(1);
    expect(bookings(conn)).toEqual([
      { type: EventType.Booking, op: BookingOp.Enter, code: BookingCode.Pending },
      { type: EventType.Booking, op: BookingOp.Enter, code: BookingCode.Booked },
    ]);
    const enters = h.telemetry.events.filter((e) => e.type === 'econ' && e.op === 'enter');
    expect(enters).toHaveLength(2);
  });

  it('setzt nicht ein, wenn die Datenbank ablehnt, und nur aus dem Status Extracted', async () => {
    h = await createHarness();
    const conn = h.join('anna', 'Anna');
    const player = h.playerOf(conn);
    const round = h.system<RoundSystem>('round');
    const lifecycle = h.system<LifecycleSystem>('lifecycle');
    expect(round.reenter(player)).toBe(false);
    vi.spyOn(lifecycle, 'statusOf').mockReturnValue(PlayerStatus.Extracted);
    const respawn = vi.spyOn(lifecycle, 'respawn').mockImplementation(() => undefined);
    // Die Seite gilt für die ganze Runde: Ein verfälschter Wunsch scheitert in der Datenbank.
    player.comp.round.side = 'police';
    expect(round.reenter(player)).toBe(true);
    h.ticks(2, () => h!.input(conn));
    expect(respawn).not.toHaveBeenCalled();
    expect(bookings(conn).map((b) => b.code)).toEqual([BookingCode.Pending, BookingCode.Rejected]);
  });

  it('Wiedereinstieg erneuert die Ladungen', async () => {
    h = await createHarness();
    const ledger = h.ledger!;
    const accountId = await buyGear(ledger, 'anna', 3);
    const conn = h.join('anna', 'Anna');
    const player = h.playerOf(conn);
    const keep = (): void => h!.input(conn);
    h.ticks(2, keep);
    expect(conn.lastSnapshot()?.self.charges).toBe(3);
    // Eine Ladung verbraucht openCrime im Ledger (wie am Geldautomaten). Der Stand im Shard ist
    // nur eine Kopie: Hier erfährt er davon nichts, die Wahrheit bringt erst das nächste enter.
    const used = ledger.execSync('test:atm', {
      kind: 'openCrime',
      roundId: h.roundId,
      accountId,
      targetKey: 'atm-test',
      crime: 3,
      tick: h.world.tick,
      reported: false,
      useCharge: true,
    });
    expect(used).toMatchObject({ ok: true, data: { charges: 2 } });
    player.comp.gear.noCharge = true;
    // Extraction: Status Extracted mit kurzer Wartezeit, dann Respawn -> round.reenter -> enter.
    const lifecycle = h.system<LifecycleSystem>('lifecycle');
    expect(lifecycle.enterExtracted(player, 5)).toBe(true);
    h.ticks(6, keep);
    h.action(conn);
    h.ticks(3, keep);
    expect(bookings(conn).map((b) => b.code)).toEqual([BookingCode.Pending, BookingCode.Booked]);
    expect(lifecycle.statusOf(player)).toBe(PlayerStatus.Alive);
    // Neuer Stand aus enter, auch die Sperre nach no_charge ist aufgehoben.
    expect(player.comp.gear).toEqual({ prybar: true, charges: 2, noCharge: false });
    expect(conn.lastSnapshot()?.self.charges).toBe(2);
  });

  it('beginnt keinen Wiedereinstieg bei Rückstau oder nach dem Ende der Runde', async () => {
    h = await createHarness({ round: SHORT });
    const conn = h.join('anna', 'Anna');
    const player = h.playerOf(conn);
    const round = h.system<RoundSystem>('round');
    vi.spyOn(h.system<LifecycleSystem>('lifecycle'), 'statusOf').mockReturnValue(
      PlayerStatus.Extracted,
    );
    const healthy = vi.spyOn(h.world.ledger, 'healthy').mockReturnValue(false);
    expect(round.reenter(player)).toBe(false);
    healthy.mockRestore();
    const busy = vi.spyOn(h.world.ledger, 'busy').mockReturnValue(true);
    expect(round.reenter(player)).toBe(false);
    busy.mockRestore();
    h.ticks(60, () => h!.input(conn));
    expect(round.phase()).toBe(RoundPhase.Ended);
    expect(round.reenter(player)).toBe(false);
  });
});
