/**
 * Gemeinsame Regeln aus M4 im Shard (docs/design/M4.md 2 und 4.1, Stufe 1): Nachricht Round,
 * Beitritt mit Seiten-Sperre, Schritt 0 "Ledger-Ergebnisse", Zeitbudget der neuen Aktionen und
 * die Prüfung von a und b je Art. Die Systeme selbst sind hier noch Gerüste.
 */
import { LOOP_LEVEL } from '@heatrush/content';
import {
  ActionError,
  ActionKind,
  CONTAINER_ID_BASE,
  CRIME_TARGET_ID_BASE,
  ClientOp,
  KickReason,
  RoundPhase,
  encodeClientMessage,
  type RoundMessage,
} from '@heatrush/protocol';
import type { ShardOp } from '@heatrush/ledger';
import { ROUND } from '@heatrush/sim';
import { afterEach, describe, expect, it } from 'vitest';
import { ImmediateLedgerQueue } from '../src/ledger/queue';
import type { LedgerOutcome } from '../src/ledger/types';
import type { RoundApi } from '../src/systems/api';
import type { System } from '../src/systems/system';
import type { World } from '../src/world/world';
import { createHarness, type FakeConnection, type Harness } from './helpers';

let h: Harness;

afterEach(() => {
  h?.dispose();
});

const rounds = (conn: FakeConnection): RoundMessage[] =>
  conn.sent.filter((message): message is RoundMessage => message.type === 'round');

describe('Nachricht Round', () => {
  it('folgt direkt auf Welcome und nennt Phase, Ende, Beitritt und die Zahl je Seite', async () => {
    h = await createHarness();
    const crew = h.join('c1', 'Cora');
    h.join('c2', 'Carl');
    const cop = h.join('p1', 'Paul', { side: 'police' });
    expect(crew.sent[0]?.type).toBe('welcome');
    expect(crew.sent[1]).toEqual({
      type: 'round',
      phase: RoundPhase.Running,
      endTick: ROUND.ticks,
      joinOpen: true,
      crew: 1,
      police: 0,
    });
    // Die Punktetafel wird träge erneuert (höchstens alle 300 Ticks): Wer kurz danach kommt,
    // sieht noch die alte Zahl. So verrät sie nicht, wann genau jemand beitritt.
    expect(rounds(cop)).toEqual([{ ...rounds(crew)[0]!, crew: 1, police: 0 }]);
  });

  it('geht bei jedem Phasenwechsel einmal an alle, mit kurzer Runde aus ShardOptions.round', async () => {
    h = await createHarness({ round: { ticks: 90, joinUntilTick: 30, finalFromTick: 60 } });
    const a = h.join('a');
    const b = h.join('b', 'b', { side: 'police' });
    h.ticks(100, () => {
      h.input(a);
      h.input(b);
    });
    for (const conn of [a, b]) {
      expect(rounds(conn).map((round) => [round.phase, round.joinOpen])).toEqual([
        [RoundPhase.Running, true],
        [RoundPhase.Final, false],
        [RoundPhase.Ended, false],
      ]);
      expect(rounds(conn).every((round) => round.endTick === 90)).toBe(true);
    }
    expect(h.system<RoundApi>('round').phase()).toBe(RoundPhase.Ended);
  });

  it('lehnt einen unsinnigen Ablauf der Runde beim Start ab', async () => {
    await expect(createHarness({ round: { ticks: 0 } })).rejects.toThrow(/Runde/);
    await expect(createHarness({ round: { ticks: 100, joinUntilTick: 101 } })).rejects.toThrow(
      /Runde/,
    );
    await expect(createHarness({ round: { finalFromTick: 1.5 } })).rejects.toThrow(/Runde/);
  });
});

describe('Beitritt (Kapitel 3 und 4)', () => {
  const timing = { ticks: 600, joinUntilTick: 30, finalFromTick: 500 };

  it('nimmt nach joinUntilTick niemanden Neues mehr an', async () => {
    h = await createHarness({ round: timing });
    h.join('early');
    h.ticks(31);
    const late = h.join('late');
    expect(late.kick()?.reason).toBe(KickReason.RoundClosed);
    expect(late.welcome()).toBeUndefined();
    expect(h.shard.getPlayerByUid('late')).toBeUndefined();
    expect(h.telemetry.events.filter((event) => event.type === 'kick').at(-1)).toMatchObject({
      reason: KickReason.RoundClosed,
      detail: 'round_closed',
    });
  });

  it('lässt einen Teilnehmer auch nach Minute 25 zurück, aber nur auf seiner ersten Seite', async () => {
    h = await createHarness({ round: timing, limits: { reconnectHoldTicks: 1 } });
    const first = h.join('rita', 'Rita');
    expect(first.welcome()).toBeDefined();
    h.disconnect(first);
    h.ticks(40);
    // Die Figur ist weg, die Teilnahme bleibt.
    expect(h.shard.getPlayerByUid('rita')).toBeUndefined();

    // Ein Ticket der Gegenseite wechselt die Seite nicht, auch nicht nach dem Verlassen.
    const switched = h.join('rita', 'Rita', { side: 'police' });
    expect(switched.kick()?.reason).toBe(KickReason.SideLocked);
    expect(h.shard.getPlayerByUid('rita')).toBeUndefined();

    const back = h.join('rita', 'Rita');
    expect(back.welcome()).toBeDefined();
    expect(back.kick()).toBeUndefined();
  });

  it('lässt nach dem Ende der Runde niemanden mehr herein, auch keinen Teilnehmer', async () => {
    h = await createHarness({
      round: { ticks: 60, joinUntilTick: 30, finalFromTick: 50 },
      limits: { reconnectHoldTicks: 1 },
    });
    const first = h.join('rita', 'Rita');
    h.disconnect(first);
    h.ticks(61);
    expect(h.system<RoundApi>('round').phase()).toBe(RoundPhase.Ended);
    expect(h.join('rita', 'Rita').kick()?.reason).toBe(KickReason.RoundClosed);
  });

  // Seit M4-C (Stufe 2): enter wird vor Welcome gebucht (docs/design/M4.md 4.1). Die Figur
  // entsteht erst nach dem Commit und kennt ihr Konto ab dem Spawn. Ausführlich: join.test.ts.
  it('bucht beim ersten Beitritt enter vor dem Welcome und kennt das Konto ab dem Spawn', async () => {
    h = await createHarness();
    const conn = h.join('anna', 'Anna');
    const round = h.system<RoundApi>('round');
    // Das MemoryLedger des Harness antwortet sofort: enter ist gebucht, bevor Welcome rausgeht.
    const player = h.playerOf(conn);
    expect(conn.welcome()).toBeDefined();
    expect(round.accountOf(player)).toBeGreaterThan(0);
    expect((await h.ledger!.account(round.accountOf(player)!))?.cityRound).toBe(h.roundId);
    expect(h.world.ledgerQueue.pending()).toBe(0);
    // Ein Reconnect auf die stehende Figur braucht keine neue Buchung.
    h.join('anna', 'Anna');
    expect(h.world.ledgerQueue.pending()).toBe(0);
  });
});

/** Bucht in einem gewählten Tick und merkt sich, wann welches Ergebnis ankam. */
class LedgerProbe implements System {
  readonly name = 'probe';
  readonly seen: { tick: number; outcome: LedgerOutcome }[] = [];
  submitAt = -1;
  submitted: number[] = [];
  private world!: World;

  init(world: World): void {
    this.world = world;
  }

  tick(tick: number): void {
    if (tick !== this.submitAt) return;
    const op = (accountId: number): ShardOp => ({
      kind: 'leave',
      roundId: 'probe',
      accountId,
      activeMinutes: 0,
    });
    this.submitted = [3, 1, 2].map((tag) => this.world.ledger.submit(this.name, op(tag), tag));
  }

  onLedger(outcome: LedgerOutcome): void {
    this.seen.push({ tick: this.world.tick, outcome });
  }
}

describe('Schritt 0: Ledger-Ergebnisse (docs/design/M4.md 4.1)', () => {
  it('liefert jedes Ergebnis im nächsten Tick, nach opSeq sortiert, nur an den Besitzer', async () => {
    const probe = new LedgerProbe();
    // Die Probe bucht leave auf erfundene Konten einer erfundenen Runde: Das echte Ledger lehnt
    // das ab. Hier geht es nur um Reihenfolge und Zustellung, daher die Warteschlange ohne Ledger.
    h = await createHarness({ extraSystems: [probe], ledger: new ImmediateLedgerQueue() });
    h.join('anna');
    probe.submitAt = 5;
    h.ticks(5);
    // Im Tick der Buchung kommt nichts an: Eingereiht ist nicht gebucht.
    expect(h.world.tick).toBe(5);
    expect(probe.seen).toEqual([]);
    h.ticks(1);
    expect(probe.seen.map((entry) => entry.tick)).toEqual([6, 6, 6]);
    expect(probe.seen.map((entry) => entry.outcome.opSeq)).toEqual([...probe.submitted].sort());
    // Die Marke kommt ungeprüft zurück, das Ergebnis gehört zur Art der Buchung.
    expect(probe.seen.map((entry) => entry.outcome.tag)).toEqual([3, 1, 2]);
    expect(probe.seen.every((entry) => entry.outcome.owner === 'probe')).toBe(true);
    expect(probe.seen[0]!.outcome.result).toEqual({ ok: true, data: { kind: 'leave', cash: 0 } });
    // Das enter des Beitritts ging an round, nicht an probe.
    expect(probe.seen.some((entry) => entry.outcome.op.kind === 'enter')).toBe(false);
  });

  it('nimmt eine eigene Warteschlange aus ShardOptions.ledger', async () => {
    const calls: string[] = [];
    h = await createHarness({
      ledger: {
        submit: (owner, op) => {
          calls.push(`${owner}:${op.kind}`);
          return calls.length;
        },
        busy: () => false,
        healthy: () => true,
        pump: () => calls.push('pump'),
        drain: () => [],
        pending: () => 0,
      },
    });
    h.join('anna');
    h.ticks(2);
    // Seit M4-C gibt der Shard enter schon beim Hello weiter (erstes pump), danach nach jedem Tick.
    expect(calls).toEqual(['round:enter', 'pump', 'pump', 'pump']);
  });
});

describe('Aktionen aus M4 im Shard', () => {
  it('trennt bei Parametern außerhalb ihrer Art (Protokoll 4)', async () => {
    h = await createHarness();
    // Respawn mit Werten, Take auf eine Tür, Extract auf Punkt 7, ChangeOutfit mit Uniform.
    const cases: [number, number, number][] = [
      [ActionKind.Respawn, 1, 0],
      [ActionKind.Take, 0xc000, 0],
      [ActionKind.Take, CONTAINER_ID_BASE, 12],
      [ActionKind.DropLoot, 0, 1],
      [ActionKind.Extract, 7, 0],
      [ActionKind.ChangeOutfit, 32, 0],
    ];
    for (const [index, [kind, a, b]] of cases.entries()) {
      const conn = h.join(`p${index}`);
      const bytes = encodeClientMessage({ type: 'action', requestId: 1, kind: 1, a: 0, b: 0 });
      // Den Encoder umgehen: Er nimmt ungültige Werte gar nicht erst an.
      const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
      expect(view.getUint8(0)).toBe(ClientOp.Action);
      view.setUint8(3, kind);
      view.setUint32(4, a, true);
      view.setUint32(8, b, true);
      h.shard.onMessage(conn, bytes, true);
      expect(conn.kick()?.reason, `Art ${kind}`).toBe(KickReason.ProtocolError);
      expect(conn.sent.some((message) => message.type === 'actionResult')).toBe(false);
    }
    expect(h.telemetry.violations('malformed')).toHaveLength(cases.length);
  });

  it('hält das Zeitbudget pro Figur: Take 4, jede andere neue Aktion 1 pro Sekunde', async () => {
    h = await createHarness();
    const conn = h.join('vacuum');
    h.ticks(3, () => h.input(conn));
    // Loot-Vacuum: zehn Take im selben Tick. Vier bekommen eine Antwort, der Rest verfällt.
    for (let slot = 0; slot < 10; slot++) {
      h.action(conn, { kind: ActionKind.Take, a: CRIME_TARGET_ID_BASE, b: slot });
    }
    const results = () => conn.sent.filter((message) => message.type === 'actionResult');
    expect(results()).toHaveLength(4);
    expect(h.telemetry.violations('rate_limit')).toHaveLength(6);
    expect(h.telemetry.violations('rate_limit')[0]).toMatchObject({ detail: 'action_kind' });

    // Ablegen, Extraction und Umziehen teilen sich ein Budget. Erst eine Sekunde warten: Die Flut
    // hat auch das allgemeine Budget der Verbindung geleert.
    h.ticks(30, () => h.input(conn));
    h.action(conn, { kind: ActionKind.DropLoot });
    h.action(conn, { kind: ActionKind.Extract, a: 1 });
    h.action(conn, { kind: ActionKind.ChangeOutfit, a: 2 });
    expect(results()).toHaveLength(5);
    // Ohne Beute lehnt das Gerüst ab, ohne zu sagen, ob es den Punkt gibt.
    expect(results().at(-1)).toMatchObject({ code: ActionError.InvalidState });

    // Nach einer Sekunde ist wieder Platz.
    h.ticks(30, () => h.input(conn));
    h.action(conn, { kind: ActionKind.Extract, a: 1 });
    expect(results()).toHaveLength(6);
  });

  it('füllt das Budget nicht durch neues Verbinden auf', async () => {
    h = await createHarness();
    const first = h.join('vacuum');
    h.ticks(3, () => h.input(first));
    for (let slot = 0; slot < 4; slot++) {
      h.action(first, { kind: ActionKind.Take, a: CRIME_TARGET_ID_BASE, b: slot });
    }
    const second = h.join('vacuum');
    expect(first.kick()?.reason).toBe(KickReason.Replaced);
    h.action(second, { kind: ActionKind.Take, a: CRIME_TARGET_ID_BASE, b: 4 });
    expect(second.sent.some((message) => message.type === 'actionResult')).toBe(false);
    expect(h.telemetry.violations('rate_limit')).toHaveLength(1);
  });
});

describe('Kioskviertel (Level 3)', () => {
  it('lädt ohne Angabe die Server-Daten des Crime-Loops', async () => {
    h = await createHarness({ level: LOOP_LEVEL });
    const targets = [...h.world.objects.values()].filter((object) => object.kind === 'crimeTarget');
    expect(targets.map((object) => object.id)).toEqual(
      [0, 1, 2, 3, 4].map((i) => CRIME_TARGET_ID_BASE + i),
    );
    const conn = h.join('anna');
    expect(conn.welcome()?.levelId).toBe(LOOP_LEVEL.id);
  });
});
