/**
 * Ledger-Warteschlange des Shards (docs/design/M4.md 4.1, Abschnitt 7 "Rückstau", 8.1): Im Tick
 * wird nur eingereiht, Buchungen laufen zwischen den Ticks, Ergebnisse kommen in Schritt 0 nach
 * opSeq. Wiederholung mit demselben Schlüssel, nie aufgeben, Rückstau, eine Buchung pro Konto.
 */
import { MemoryLedger, type LedgerClient, type ShardOp, type ShardOutcome } from '@heatrush/ledger';
import { afterEach, describe, expect, it } from 'vitest';
import { ClientLedgerQueue, rejectReasonOf } from '../src/ledger/queue';
import type { LedgerOutcome } from '../src/ledger/types';
import type { RoundApi } from '../src/systems/api';
import { DEFAULT_LIMITS } from '../src/limits';
import type { System } from '../src/systems/system';
import { MemoryTelemetry, StatCounters } from '../src/telemetry';
import type { Player } from '../src/world/player';
import type { World } from '../src/world/world';
import { createHarness, type Harness } from './helpers';

interface Call {
  idem: string;
  op: ShardOp;
  resolve(outcome: ShardOutcome): void;
  reject(error: unknown): void;
}

/** LedgerClient, dessen Antworten der Test selbst gibt. Merkt, ob er im Tick gerufen wurde. */
class GatedClient implements LedgerClient {
  readonly calls: Call[] = [];
  inTick = false;
  callsInTick = 0;

  exec(idem: string, op: ShardOp): Promise<ShardOutcome> {
    if (this.inTick) this.callsInTick++;
    return new Promise((resolve, reject) => this.calls.push({ idem, op, resolve, reject }));
  }

  heartbeat(): Promise<'ok' | 'aborted'> {
    return Promise.resolve('ok');
  }
}

/** Ein MemoryLedger nur mit der asynchronen Schnittstelle (wie PgLedger). */
function asyncClient(ledger: MemoryLedger, spy?: GatedClient): LedgerClient {
  return {
    exec(idem, op) {
      if (spy?.inTick) spy.callsInTick++;
      return ledger.exec(idem, op);
    },
    heartbeat: (roundId) => ledger.heartbeat(roundId),
  };
}

/** Wartet, bis alle erledigten Promises ihre Antwort abgegeben haben. */
async function flush(): Promise<void> {
  for (let i = 0; i < 3; i++) await new Promise<void>((resolve) => setImmediate(resolve));
}

const ROUND = '11111111-1111-4111-8111-111111111111';
const OK: ShardOutcome = { ok: true, data: { kind: 'leave', cash: 0 } };

function leave(accountId: number): ShardOp {
  return { kind: 'leave', roundId: ROUND, accountId, activeMinutes: 0 };
}

function fakePlayer(uid: string, accountId: number): Player {
  return { uid, comp: { round: { accountId } } } as unknown as Player;
}

interface Rig {
  queue: ClientLedgerQueue;
  clock: { now: number; tick: number };
  stats: StatCounters;
  telemetry: MemoryTelemetry;
}

function rig(client: LedgerClient, roundId = ROUND): Rig {
  const clock = { now: 0, tick: 0 };
  const queue = new ClientLedgerQueue({ client, roundId, now: () => clock.now });
  const stats = new StatCounters();
  const telemetry = new MemoryTelemetry();
  queue.attach({ stats, telemetry, tick: () => clock.tick });
  return { queue, clock, stats, telemetry };
}

describe('Ledger-Warteschlange: Ablauf (docs/design/M4.md 4.1)', () => {
  it('reiht nur ein: submit ruft den LedgerClient nicht auf, erst pump()', () => {
    const client = new GatedClient();
    const { queue } = rig(client);
    const seq = queue.submit('round', leave(7), 0);
    expect(seq).toBe(1);
    expect(client.calls).toHaveLength(0);
    queue.pump();
    expect(client.calls).toHaveLength(1);
    // Der Schlüssel entsteht nur im Server: Runde und laufende Nummer.
    expect(client.calls[0]!.idem).toBe(`${ROUND}:1`);
  });

  it('liefert die Ergebnisse nach opSeq sortiert, auch wenn die Antworten anders herum kommen', async () => {
    const client = new GatedClient();
    const { queue } = rig(client);
    for (const account of [1, 2, 3]) queue.submit('round', leave(account), account);
    queue.pump();
    expect(client.calls).toHaveLength(3);
    for (const call of [...client.calls].reverse()) call.resolve(OK);
    await flush();
    const outcomes = queue.drain();
    expect(outcomes.map((o) => o.opSeq)).toEqual([1, 2, 3]);
    expect(outcomes.map((o) => o.tag)).toEqual([1, 2, 3]);
    expect(queue.drain()).toEqual([]);
    expect(queue.pending()).toBe(0);
  });

  it('lässt pro Konto nur eine Buchung zur selben Zeit laufen, in der Reihenfolge von opSeq', async () => {
    const client = new GatedClient();
    const { queue } = rig(client);
    queue.submit('round', leave(7), 1);
    queue.submit('round', leave(7), 2);
    queue.submit('round', leave(8), 3);
    queue.pump();
    expect(client.calls.map((c) => c.idem)).toEqual([`${ROUND}:1`, `${ROUND}:3`]);
    queue.pump();
    expect(client.calls).toHaveLength(2);
    client.calls[0]!.resolve(OK);
    await flush();
    queue.pump();
    expect(client.calls.map((c) => c.idem)).toEqual([`${ROUND}:1`, `${ROUND}:3`, `${ROUND}:2`]);
  });

  it('sperrt bei enter mit bekanntem Konto auch das Konto: leave überholt den Wiedereinstieg nicht', async () => {
    const client = new GatedClient();
    const { queue } = rig(client);
    queue.submit('round', { kind: 'enter', roundId: ROUND, uid: 'u1', side: 'crew' }, 0);
    queue.pump();
    client.calls[0]!.resolve({
      ok: true,
      data: { kind: 'enter', accountId: 42, prybar: false, charges: 0, vehicles: [] },
    });
    await flush();
    queue.pump();
    queue.drain();
    // Wiedereinstieg (enter) und danach leave desselben Kontos: leave wartet auf enter.
    queue.submit('round', { kind: 'enter', roundId: ROUND, uid: 'u1', side: 'crew' }, 0);
    queue.submit('round', leave(42), 0);
    queue.pump();
    expect(client.calls.map((c) => c.op.kind)).toEqual(['enter', 'enter']);
    expect(queue.busy(fakePlayer('u1', 42))).toBe(true);
  });

  it('nutzt höchstens 4 Verbindungen und beginnt höchstens 16 neue Buchungen pro pump()', () => {
    const client = new GatedClient();
    const { queue } = rig(client);
    for (let account = 1; account <= 10; account++) queue.submit('round', leave(account), 0);
    queue.pump();
    expect(client.calls).toHaveLength(DEFAULT_LIMITS.ledger.connections);

    // Mit einem synchronen Ledger gilt nur die Grenze pro pump().
    const memory = new MemoryLedger({ clock: () => 0 });
    const roundId = memory.openRoundSync('shard-a', 'test');
    const sync = new ClientLedgerQueue({ client: memory, roundId, now: () => 0 });
    for (let i = 0; i < 40; i++) {
      sync.submit('round', { kind: 'enter', roundId, uid: `u${i}`, side: 'crew' }, i);
    }
    sync.pump();
    expect(sync.drain()).toHaveLength(DEFAULT_LIMITS.ledger.maxNewPerPump);
    sync.pump();
    sync.pump();
    expect(sync.drain()).toHaveLength(40 - DEFAULT_LIMITS.ledger.maxNewPerPump);
  });

  it('schreibt eine econ-Zeile pro Buchung und den Höchstwert der Wartezeit', async () => {
    const client = new GatedClient();
    const { queue, clock, stats, telemetry } = rig(client);
    queue.submit('round', leave(7), 0);
    queue.pump();
    clock.now = 37;
    client.calls[0]!.resolve({ ok: true, data: { kind: 'leave', cash: 120 } });
    await flush();
    const econ = telemetry.events.filter((e) => e.type === 'econ');
    expect(econ).toEqual([
      expect.objectContaining({
        op: 'leave',
        account: 7,
        value: 120,
        counter: 'mint:salary',
        ok: true,
      }),
    ]);
    expect(stats.get('ledger_pending_max_ms')).toBe(37);
  });
});

describe('Ledger-Warteschlange: Wiederholung mit demselben Schlüssel', () => {
  it('wiederholt nach Zeitüberschreitung nach 100, 200, 400 bis 3.200 ms und gibt nie auf', async () => {
    const client = new GatedClient();
    const { queue, clock, stats, telemetry } = rig(client);
    queue.submit('round', leave(7), 0);
    const starts: number[] = [];
    for (clock.now = 0; clock.now <= 60_000; clock.now += 10) {
      const before = client.calls.length;
      queue.pump();
      if (client.calls.length > before) starts.push(clock.now);
    }
    // Jeder Versuch läuft 2 s, dann folgt die Pause. Kein Versuch endet die Buchung.
    const pauses = starts
      .slice(1)
      .map((at, i) => at - starts[i]! - DEFAULT_LIMITS.ledger.timeoutMs);
    expect(pauses.slice(0, 8)).toEqual([100, 200, 400, 800, 1600, 3200, 3200, 3200]);
    expect(new Set(client.calls.map((c) => c.idem))).toEqual(new Set([`${ROUND}:1`]));
    expect(queue.pending()).toBe(1);
    expect(queue.drain()).toEqual([]);
    // Jeder Versuch außer dem letzten lief in die Zeitüberschreitung.
    expect(stats.get('ledger_retry_total')).toBeGreaterThanOrEqual(starts.length - 1);
    expect(telemetry.count('ledger_retry')).toBeGreaterThan(10);

    // Die Antwort eines alten Versuchs gilt (derselbe Schlüssel bucht nur einmal). Spätere
    // Antworten ändern nichts mehr: genau ein Ergebnis.
    client.calls[0]!.resolve({ ok: true, data: { kind: 'leave', cash: 60 } });
    client.calls.at(-1)!.resolve({ ok: true, data: { kind: 'leave', cash: 60 } });
    await flush();
    const outcomes = queue.drain();
    expect(outcomes).toHaveLength(1);
    expect(outcomes[0]!.result).toEqual({ ok: true, data: { kind: 'leave', cash: 60 } });
    expect(queue.pending()).toBe(0);
  });

  it('wiederholt nach einem Verbindungsfehler mit demselben Schlüssel und zählt ihn', async () => {
    const client = new GatedClient();
    const { queue, clock, stats, telemetry } = rig(client);
    queue.submit('round', leave(7), 0);
    queue.pump();
    client.calls[0]!.reject(new Error('Connection terminated unexpectedly'));
    await flush();
    expect(stats.get('ledger_retry_total')).toBe(1);
    expect(telemetry.events.find((e) => e.type === 'ledger_retry')).toMatchObject({
      opSeq: 1,
      op: 'leave',
      attempt: 1,
      error: 'Connection terminated unexpectedly',
    });
    clock.now = 99;
    queue.pump();
    expect(client.calls).toHaveLength(1);
    clock.now = 100;
    queue.pump();
    expect(client.calls).toHaveLength(2);
    expect(client.calls[1]!.idem).toBe(client.calls[0]!.idem);
  });

  it('bucht nach Abbruch nach dem Commit (Antwort verloren) genau einmal: dasselbe Item', async () => {
    const memory = new MemoryLedger({ clock: () => 0 });
    const roundId = memory.openRoundSync('shard-a', 'test');
    const entered = memory.execSync('setup:1', { kind: 'enter', roundId, uid: 'u1', side: 'crew' });
    if (!entered.ok || entered.data.kind !== 'enter') throw new Error('enter');
    const crime = memory.execSync('setup:2', {
      kind: 'openCrime',
      roundId,
      accountId: entered.data.accountId,
      targetKey: 'kiosk-1',
      crime: 1,
      tick: 0,
      reported: false,
      useCharge: false,
    });
    if (!crime.ok || crime.data.kind !== 'openCrime') throw new Error('openCrime');
    // Der erste Versuch committet, aber die Antwort geht verloren (Verbindung weg).
    let attempts = 0;
    const lossy: LedgerClient = {
      exec(idem, op) {
        attempts++;
        const answer = memory.exec(idem, op);
        return attempts === 1 ? answer.then(() => Promise.reject(new Error('reset'))) : answer;
      },
      heartbeat: (id) => memory.heartbeat(id),
    };
    const { queue, clock } = rig(lossy, roundId);
    queue.submit(
      'loot',
      {
        kind: 'mintLoot',
        roundId,
        crimeEventId: crime.data.crimeEventId,
        itemType: 1,
        category: 1,
        baseValue: 300,
      },
      0,
    );
    queue.pump();
    await flush();
    clock.now = 100;
    queue.pump();
    await flush();
    const outcomes = queue.drain();
    expect(attempts).toBe(2);
    expect(outcomes).toHaveLength(1);
    const result = outcomes[0]!.result;
    expect(result.ok && result.data.kind === 'mintLoot').toBe(true);
    expect(memory.inPlayIds(roundId)).toHaveLength(1);
    if (result.ok && result.data.kind === 'mintLoot') {
      expect(memory.inPlayIds(roundId)).toEqual([result.data.itemId]);
    }
    expect((await memory.verify()).ok).toBe(true);
  });
});

describe('Ledger-Warteschlange: Rückstau und Alarme (Abschnitt 7 "Rückstau")', () => {
  it('ist ab 257 offenen Buchungen nicht mehr gesund', () => {
    const client = new GatedClient();
    const { queue } = rig(client);
    for (let i = 0; i < DEFAULT_LIMITS.ledger.maxOpen; i++)
      queue.submit('round', leave(1000 + i), 0);
    expect(queue.healthy()).toBe(true);
    queue.submit('round', leave(5000), 0);
    expect(queue.healthy()).toBe(false);
  });

  it('ist nicht mehr gesund, wenn die älteste Buchung über 150 Ticks wartet', async () => {
    const client = new GatedClient();
    const { queue, clock } = rig(client);
    clock.tick = 10;
    queue.submit('round', leave(7), 0);
    queue.pump();
    clock.tick = 160;
    expect(queue.healthy()).toBe(true);
    clock.tick = 161;
    expect(queue.healthy()).toBe(false);
    client.calls[0]!.resolve(OK);
    await flush();
    expect(queue.healthy()).toBe(true);
  });

  it('zählt viele pump()-Aufrufe zwischen zwei Ticks nicht als Alter (Flut von Anmeldungen)', () => {
    const client = new GatedClient();
    const { queue } = rig(client);
    queue.submit('round', leave(7), 0);
    for (let i = 0; i < 1000; i++) queue.pump();
    expect(queue.healthy()).toBe(true);
  });

  it('busy gilt nur für den Spieler mit offener Buchung, nach Konto oder Discord-ID', async () => {
    const client = new GatedClient();
    const { queue } = rig(client);
    const anna = fakePlayer('anna', 7);
    const ben = fakePlayer('ben', 8);
    const neu = fakePlayer('neu', 0);
    queue.submit('round', leave(7), 0);
    queue.submit('round', { kind: 'enter', roundId: ROUND, uid: 'neu', side: 'crew' }, 0);
    expect(queue.busy(anna)).toBe(true);
    expect(queue.busy(ben)).toBe(false);
    expect(queue.busy(neu)).toBe(true);
    queue.pump();
    client.calls[0]!.resolve(OK);
    await flush();
    expect(queue.busy(anna)).toBe(false);
  });

  it('Flut eines Spielers blockiert andere nicht', async () => {
    const client = new GatedClient();
    const { queue } = rig(client);
    for (let i = 0; i < 100; i++) queue.submit('round', leave(7), i);
    queue.submit('round', leave(8), 999);
    queue.pump();
    // Der Flutende belegt eine Verbindung, der andere bekommt sofort seine.
    expect(client.calls.map((c) => (c.op.kind === 'leave' ? c.op.accountId : 0))).toEqual([7, 8]);
    client.calls[1]!.resolve(OK);
    await flush();
    expect(queue.drain().map((o) => o.tag)).toEqual([999]);

    // Dasselbe mit dem synchronen MemoryLedger: Das Ergebnis des anderen kommt im ersten pump().
    // Der Flutende bekommt nur den Rest der 16 neuen Buchungen pro pump(), nacheinander.
    const memory = new MemoryLedger({ clock: () => 0 });
    const roundId = memory.openRoundSync('shard-a', 'test');
    const sync = new ClientLedgerQueue({ client: memory, roundId, now: () => 0 });
    for (let i = 0; i < 100; i++) {
      sync.submit('round', { kind: 'enter', roundId, uid: 'flut', side: 'crew' }, i);
    }
    sync.submit('round', { kind: 'enter', roundId, uid: 'other', side: 'crew' }, 999);
    sync.pump();
    const first = sync.drain().map((o) => o.tag);
    expect(first).toContain(999);
    expect(first).toEqual([...Array.from({ length: 15 }, (_, i) => i), 999]);
    sync.pump();
    expect(sync.drain().map((o) => o.tag)).toEqual(Array.from({ length: 16 }, (_, i) => 15 + i));
  });

  it('bucht mit MemoryLedger leave und den Wiedereinstieg desselben Kontos im selben pump()', async () => {
    const memory = new MemoryLedger({ clock: () => 0 });
    const roundId = memory.openRoundSync('shard-a', 'test');
    const sync = new ClientLedgerQueue({ client: memory, roundId, now: () => 0 });
    sync.submit('round', { kind: 'enter', roundId, uid: 'anna', side: 'crew' }, 1);
    sync.pump();
    const [entered] = sync.drain();
    const accountId =
      entered?.result.ok && entered.result.data.kind === 'enter'
        ? entered.result.data.accountId
        : 0;
    expect(accountId).toBeGreaterThan(0);
    // Rauswurf und sofortige Neuanmeldung zwischen zwei Ticks.
    sync.submit('round', { kind: 'leave', roundId, accountId, activeMinutes: 0 }, 2);
    sync.submit('round', { kind: 'enter', roundId, uid: 'anna', side: 'crew' }, 3);
    sync.pump();
    const outcomes = sync.drain();
    expect(outcomes.map((o) => [o.op.kind, o.result.ok])).toEqual([
      ['leave', true],
      ['enter', true],
    ]);
    // Der Wiedereinstieg commitet nach leave: Das Konto steht wieder in der Runde.
    expect((await memory.account(accountId))?.cityRound).toBe(roundId);
  });

  it('meldet Ablehnungsgründe nur im Server und zählt key_reuse und Konflikte als Alarm', async () => {
    const client = new GatedClient();
    const { queue, stats, telemetry } = rig(client);
    queue.submit('round', leave(7), 0);
    queue.submit('round', leave(8), 0);
    queue.submit('round', leave(9), 0);
    queue.pump();
    client.calls[0]!.resolve({ ok: false, error: 'rejected', reason: 'key_reuse' });
    client.calls[1]!.resolve({ ok: false, error: 'conflict' });
    client.calls[2]!.resolve({ ok: false, error: 'rejected', reason: 'not_in_round' });
    await flush();
    const outcomes = queue.drain();
    expect(outcomes.map((o) => o.result.ok)).toEqual([false, false, false]);
    expect(rejectReasonOf(outcomes[0]!.result)).toBe('key_reuse');
    expect(rejectReasonOf(outcomes[1]!.result)).toBeUndefined();
    expect(rejectReasonOf(outcomes[2]!.result)).toBe('not_in_round');
    expect(stats.get('ledger_conflict_total')).toBe(2);
    expect(
      telemetry.events.filter((e) => e.type === 'ledger_conflict').map((e) => e.detail),
    ).toEqual(['key_reuse', 'conflict']);
  });

  it('meldet einmal einen Alarm, wenn eine Buchung länger als 2 s aussteht', () => {
    const client = new GatedClient();
    const { queue, clock, telemetry } = rig(client);
    queue.submit('round', leave(7), 0);
    queue.pump();
    clock.now = 1999;
    queue.pump();
    expect(telemetry.events.filter((e) => e.type === 'ledger_conflict')).toHaveLength(0);
    for (clock.now = 2000; clock.now < 10_000; clock.now += 100) queue.pump();
    const slow = telemetry.events.filter((e) => e.type === 'ledger_conflict');
    expect(slow).toEqual([expect.objectContaining({ detail: 'slow', opSeq: 1 })]);
  });
});

/** Bucht in tick() auf erfundene Discord-IDs und sammelt, wann welches Ergebnis ankam. */
class EnterProbe implements System {
  readonly name = 'enterprobe';
  private world!: World;
  readonly submitted: { tick: number; opSeq: number }[] = [];
  readonly seen: { tick: number; outcome: LedgerOutcome }[] = [];
  private count = 0;

  init(world: World): void {
    this.world = world;
  }

  tick(tick: number): void {
    if (tick % 3 !== 0 || this.count >= 6) return;
    const uid = `probe-${this.count++}`;
    const opSeq = this.world.ledger.submit(
      this.name,
      { kind: 'enter', roundId: this.world.system<RoundApi>('round').roundId(), uid, side: 'crew' },
      tick,
    );
    this.submitted.push({ tick, opSeq });
  }

  onLedger(outcome: LedgerOutcome): void {
    this.seen.push({ tick: this.world.tick, outcome });
  }
}

describe('Ledger-Warteschlange im Shard', () => {
  let h: Harness | undefined;
  afterEach(() => {
    h?.dispose();
    h = undefined;
  });

  it('ruft den LedgerClient nie im Tick auf, Ergebnisse kommen frühestens im nächsten Tick', async () => {
    const memory = new MemoryLedger({ clock: () => 0 });
    const roundId = memory.openRoundSync('shard-a', 'test');
    const spy = new GatedClient();
    const queue = new ClientLedgerQueue({ client: asyncClient(memory, spy), roundId });
    const probe = new EnterProbe();
    h = await createHarness({ ledger: queue, extraSystems: [probe] });
    for (let i = 0; i < 30; i++) {
      spy.inTick = true;
      h.clock.now += 1000 / 30;
      h.shard.tick();
      spy.inTick = false;
      h.shard.pumpLedger();
      await flush();
    }
    expect(spy.callsInTick).toBe(0);
    expect(probe.submitted).toHaveLength(6);
    expect(probe.seen).toHaveLength(6);
    for (const { tick, opSeq } of probe.submitted) {
      const seen = probe.seen.find((s) => s.outcome.opSeq === opSeq)!;
      expect(seen.tick).toBeGreaterThan(tick);
      expect(seen.outcome.result.ok).toBe(true);
    }
    // Nur der Besitzer bekommt das Ergebnis, nach opSeq sortiert.
    const order = probe.seen.map((s) => s.outcome.opSeq);
    expect(order).toEqual([...order].sort((a, b) => a - b));
  });

  it('zählt Wiederholungen und Konflikte in den Zählern des Shards', async () => {
    const client = new GatedClient();
    const queue = new ClientLedgerQueue({ client, roundId: ROUND });
    h = await createHarness({ ledger: queue });
    queue.submit('round', leave(7), 0);
    h.shard.pumpLedger();
    client.calls[0]!.reject(new Error('reset'));
    await flush();
    expect(h.shard.drainStats().counters.ledger_retry_total).toBe(1);
    expect(h.telemetry.count('ledger_retry')).toBe(1);
  });
});
