import {
  Button,
  KickReason,
  PROTOCOL_VERSION,
  StateFlag,
  TICK_DT,
  encodeClientMessage,
} from '@heatrush/protocol';
import { malformedSamples } from '@heatrush/redteam';
import { issueTicket } from '@heatrush/session';
import { MOVE } from '@heatrush/sim';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { DEFAULT_LIMITS } from '../src/index';
import { SECRET, createHarness, type Harness } from './helpers';

let h: Harness;

beforeEach(async () => {
  h = await createHarness();
});

afterEach(() => {
  h.dispose();
});

const hello = (ticket: string, protocolVersion = PROTOCOL_VERSION): Uint8Array =>
  encodeClientMessage({ type: 'hello', protocolVersion, ticket });

describe('Anmeldung', () => {
  it('nimmt ein gültiges Ticket an und schickt Welcome', () => {
    const conn = h.join('1001', 'Mara');
    const welcome = conn.welcome();
    expect(welcome).toBeDefined();
    expect(welcome!.tickRate).toBe(30);
    expect(welcome!.levelId).toBe(1);
    expect(h.shard.playerCount).toBe(1);
    expect(h.shard.getPlayerByUid('1001')!.name).toBe('Mara');
    expect(h.telemetry.count('join')).toBe(1);
  });

  it('lehnt gefälschte, abgelaufene und fremd signierte Tickets ab', () => {
    const cases = [
      'kein-ticket',
      issueTicket({ uid: '1', name: 'A', secret: 'x'.repeat(40), now: h.clock.now }),
      issueTicket({ uid: '1', name: 'A', secret: SECRET, now: h.clock.now - 120_000 }),
    ];
    for (const ticket of cases) {
      const conn = h.connect();
      h.shard.onMessage(conn, hello(ticket), true);
      expect(conn.kick()?.reason).toBe(KickReason.AuthFailed);
      expect(conn.closed).toBe(true);
    }
    expect(h.shard.playerCount).toBe(0);
    expect(h.shard.pendingConnections).toBe(0);
    expect(h.telemetry.count('auth_failed')).toBe(3);
  });

  it('lässt jedes Ticket nur einmal zu', () => {
    const ticket = issueTicket({ uid: '7', name: 'A', secret: SECRET, now: h.clock.now });
    const first = h.connect();
    h.shard.onMessage(first, hello(ticket), true);
    expect(first.welcome()).toBeDefined();
    const second = h.connect();
    h.shard.onMessage(second, hello(ticket), true);
    expect(second.kick()?.reason).toBe(KickReason.AuthFailed);
    // Die erste Verbindung bleibt bestehen.
    expect(first.closed).toBe(false);
    expect(h.shard.playerCount).toBe(1);
  });

  it('lehnt falsche Protokollversionen ab', () => {
    const conn = h.connect();
    const ticket = issueTicket({ uid: '1', name: 'A', secret: SECRET, now: h.clock.now });
    h.shard.onMessage(conn, hello(ticket, PROTOCOL_VERSION + 1), true);
    expect(conn.kick()?.reason).toBe(KickReason.BadVersion);
  });

  it('ersetzt die alte Verbindung, wenn sich dasselbe Konto erneut anmeldet', () => {
    const first = h.join('42');
    const second = h.join('42');
    expect(first.kick()?.reason).toBe(KickReason.Replaced);
    expect(first.closed).toBe(true);
    expect(second.welcome()).toBeDefined();
    expect(h.shard.playerCount).toBe(1);
  });

  it('lehnt ab, wenn der Shard voll ist', async () => {
    h.dispose();
    h = await createHarness({ maxPlayers: 2 });
    h.join('a');
    h.join('b');
    const third = h.join('c');
    expect(third.kick()?.reason).toBe(KickReason.ServerFull);
    expect(h.shard.playerCount).toBe(2);
  });

  it('trennt Verbindungen, die kein Hello senden', () => {
    const conn = h.connect();
    h.ticks(DEFAULT_LIMITS.helloTimeoutTicks);
    expect(conn.closed).toBe(false);
    h.ticks(2);
    expect(conn.kick()?.reason).toBe(KickReason.Timeout);
    expect(h.shard.pendingConnections).toBe(0);
  });

  it('begrenzt die Zahl wartender Verbindungen', async () => {
    h.dispose();
    h = await createHarness({ limits: { maxPendingConnections: 3 } });
    const accepted = [h.connect(), h.connect(), h.connect()];
    const rejected = h.connect();
    expect(accepted.every((conn) => !conn.closed)).toBe(true);
    expect(rejected.closed).toBe(true);
    expect(h.shard.pendingConnections).toBe(3);
  });

  it('trennt bei einem zweiten Hello auf derselben Verbindung', () => {
    const conn = h.join('1');
    const ticket = issueTicket({ uid: '1', name: 'A', secret: SECRET, now: h.clock.now });
    h.shard.onMessage(conn, hello(ticket), true);
    expect(conn.kick()?.reason).toBe(KickReason.ProtocolError);
  });
});

describe('Nachrichten-Firewall', () => {
  it('trennt bei jeder kaputten oder erfundenen Nachricht (auch nach der Anmeldung)', () => {
    for (const sample of malformedSamples()) {
      const conn = h.join(`uid-${sample.name}`);
      h.shard.onMessage(conn, sample.bytes, true);
      expect(conn.kick()?.reason, sample.name).toBe(KickReason.ProtocolError);
      expect(conn.closed, sample.name).toBe(true);
    }
    expect(h.shard.playerCount).toBe(0);
    expect(h.telemetry.violations('malformed')).toHaveLength(malformedSamples().length);
  });

  it('trennt bei Eingaben vor der Anmeldung', () => {
    const conn = h.connect();
    h.input(conn, { moveZ: 127 });
    expect(conn.kick()?.reason).toBe(KickReason.ProtocolError);
    expect(h.telemetry.violations('input_before_hello')).toHaveLength(1);
  });

  it('trennt bei Text-Frames', () => {
    const conn = h.join('1');
    h.shard.onMessage(conn, new TextEncoder().encode('{"type":"setMoney","amount":50000}'), false);
    expect(conn.kick()?.reason).toBe(KickReason.ProtocolError);
  });

  it('ignoriert Nachrichten nach der Trennung', () => {
    const conn = h.join('1');
    h.shard.onDisconnect(conn);
    expect(() => h.input(conn, { moveZ: 127 })).not.toThrow();
    expect(h.shard.playerCount).toBe(0);
  });
});

describe('Bewegung: nur der Server entscheidet', () => {
  const sprint = { moveZ: 127, yaw: 16384, buttons: Button.Sprint };

  it('bewegt einen ehrlichen Client mit genau einem Schritt pro Tick', () => {
    const conn = h.join('1');
    const start = { ...h.shard.getPlayerByUid('1')!.state };
    h.ticks(90, () => h.input(conn, sprint));
    const player = h.shard.getPlayerByUid('1')!;
    const distance = Math.hypot(player.state.x - start.x, player.state.z - start.z);
    // 3 Sekunden Sprint minus Beschleunigungsphase
    expect(distance).toBeGreaterThan(MOVE.sprintSpeed * 3 - 1.5);
    expect(distance).toBeLessThanOrEqual(MOVE.sprintSpeed * 3 + 1e-3);
    expect(player.lastProcessedSeq).toBe(90);
    expect(h.telemetry.violations()).toHaveLength(0);
    expect(h.telemetry.count('audit_fail')).toBe(0);
  });

  it('macht Speedhacks wirkungslos: doppelt so viele Eingaben bringen keine zusätzliche Strecke', async () => {
    const honest = h.join('honest');
    const honestStart = { ...h.shard.getPlayerByUid('honest')!.state };
    h.ticks(60, () => h.input(honest, sprint));
    const honestPlayer = h.shard.getPlayerByUid('honest')!;
    const honestDistance = Math.hypot(
      honestPlayer.state.x - honestStart.x,
      honestPlayer.state.z - honestStart.z,
    );

    // Eigener Shard mit hoher Kick-Schwelle, damit wir die Strecke über die volle Zeit messen.
    const lenient = await createHarness({ limits: { violationKickScore: 1e9 } });
    const cheater = lenient.join('cheater');
    const start = { ...lenient.shard.getPlayerByUid('cheater')!.state };
    lenient.ticks(60, () => {
      lenient.input(cheater, sprint);
      lenient.input(cheater, sprint);
    });
    const cheaterPlayer = lenient.shard.getPlayerByUid('cheater')!;
    const cheaterDistance = Math.hypot(
      cheaterPlayer.state.x - start.x,
      cheaterPlayer.state.z - start.z,
    );
    // Kein Meter mehr als der ehrliche Spieler.
    expect(cheaterDistance).toBeLessThanOrEqual(honestDistance + 1e-3);
    // Die überzähligen Eingaben wurden nie simuliert.
    expect(cheaterPlayer.droppedInputs).toBeGreaterThan(40);
    lenient.dispose();
  });

  it('erkennt und trennt einen Speedhack-Client, sobald sein Zeitbudget leer ist', () => {
    const conn = h.join('cheater');
    let kickedAt = -1;
    h.ticks(600, (tick) => {
      if (conn.closed) {
        if (kickedAt < 0) kickedAt = tick;
        return;
      }
      h.input(conn, sprint);
      h.input(conn, sprint);
    });
    expect(conn.kick()?.reason).toBe(KickReason.Violation);
    expect(h.telemetry.violations('rate_limit').length).toBeGreaterThanOrEqual(30);
    // Doppelte Geschwindigkeit fällt innerhalb von etwa 12 Sekunden auf.
    expect(kickedAt).toBeGreaterThan(0);
    expect(kickedAt).toBeLessThan(360);
    expect(h.shard.playerCount).toBe(0);
  });

  it('bestraft keinen ehrlichen Client nach einem Netzwerkhänger', () => {
    const conn = h.join('1');
    h.ticks(30, () => h.input(conn, sprint));
    // 4 Sekunden kommt nichts an, dann treffen alle aufgestauten Eingaben auf einmal ein.
    h.ticks(120);
    for (let i = 0; i < 120; i++) h.input(conn, sprint);
    h.ticks(60, () => h.input(conn, sprint));
    expect(conn.closed).toBe(false);
    expect(h.telemetry.violations()).toHaveLength(0);
  });

  it('begrenzt den Lag-Switch: Nach einer Pause wird höchstens maxCredits Schritte nachgeholt', () => {
    const conn = h.join('1');
    h.ticks(10, () => h.input(conn));
    const before = { ...h.shard.getPlayerByUid('1')!.state };
    // 1 Sekunde lang nichts senden, dann 30 Eingaben auf einmal
    h.ticks(30);
    for (let i = 0; i < 30; i++) h.input(conn, sprint);
    h.ticks(1);
    const player = h.shard.getPlayerByUid('1')!;
    const jump = Math.hypot(player.state.x - before.x, player.state.z - before.z);
    expect(jump).toBeLessThanOrEqual(DEFAULT_LIMITS.maxCredits * MOVE.sprintSpeed * TICK_DT + 1e-3);
    // Der Rest wurde verworfen oder wartet und wird mit einem Schritt pro Tick abgearbeitet.
    expect(player.droppedInputs).toBe(30 - DEFAULT_LIMITS.maxInputQueue);
  });

  it('lässt niemanden in der Luft stehen: Ohne Eingaben rechnet der Server die Schwerkraft weiter', () => {
    const conn = h.join('1');
    h.ticks(10, () => h.input(conn));
    h.input(conn, { buttons: Button.Jump });
    h.ticks(1);
    h.ticks(3, () => h.input(conn));
    const airborne = h.shard.getPlayerByUid('1')!.state;
    expect(airborne.y).toBeGreaterThan(0.3);
    expect(airborne.flags & StateFlag.Grounded).toBe(0);
    // Client hält alle Pakete zurück
    h.ticks(60);
    const landed = h.shard.getPlayerByUid('1')!.state;
    expect(landed.flags & StateFlag.Grounded).toBe(StateFlag.Grounded);
    expect(landed.y).toBeLessThan(0.1);
  });

  it('setzt Spieler aus dem Abgrund an den Spawn zurück', () => {
    const conn = h.join('1');
    // Spawn 0 liegt bei (0, 0, 4). Nach Westen durch die Lücke in der Wand sprinten.
    h.ticks(400, () => h.input(conn, { moveZ: 127, yaw: 49152, buttons: Button.Sprint }));
    const state = h.shard.getPlayerByUid('1')!.state;
    expect(state.y).toBeGreaterThan(-25);
    // Mindestens einmal gefallen und zurückgesetzt: x liegt wieder östlich der Wandlücke
    expect(h.telemetry.count('audit_fail')).toBe(0);
    const snapshots = conn.snapshots();
    const minY = Math.min(...snapshots.map((s) => s.state.y));
    expect(minY).toBeLessThan(-5);
    expect(state.x).toBeGreaterThan(-60.5);
  });
});

describe('Eingabe-Regeln', () => {
  it('verwirft wiederholte Sequenznummern und trennt bei Häufung', () => {
    const conn = h.join('1');
    h.input(conn, { seq: 5, moveZ: 127 });
    h.ticks(1);
    const after = { ...h.shard.getPlayerByUid('1')!.state };
    h.input(conn, { seq: 5, moveZ: 127 });
    h.input(conn, { seq: 3, moveZ: 127 });
    h.ticks(1, () => undefined);
    expect(h.telemetry.violations('seq_replay')).toHaveLength(2);
    expect(h.shard.getPlayerByUid('1')!.lastProcessedSeq).toBe(5);
    // Wiederholte Eingaben wurden nicht simuliert (die Figur bremst nur aus).
    expect(h.shard.getPlayerByUid('1')!.state.x).toBeCloseTo(after.x, 5);
    for (let i = 0; i < 10 && !conn.closed; i++) h.input(conn, { seq: 1 });
    expect(conn.kick()?.reason).toBe(KickReason.Violation);
  });

  it('wertet Bestätigungen für nie gesendete Snapshots als Verstoß', () => {
    const conn = h.join('1');
    h.ticks(3, () => h.input(conn));
    h.input(conn, { ackTick: h.shard.currentTick + 1000 });
    expect(h.telemetry.violations('ack_invalid')).toHaveLength(1);
    expect(conn.closed).toBe(false);
  });

  it('stoppt Snapshots ohne Bestätigungen und trennt nach Ablauf der Frist', () => {
    const conn = h.join('1');
    // Client sendet weiter Eingaben, bestätigt aber nie einen Snapshot (Event-Blocker).
    h.ticks(DEFAULT_LIMITS.ackPauseTicks + 30, () => h.input(conn, { ackTick: 0 }));
    const count = conn.snapshots().length;
    expect(count).toBeGreaterThan(30);
    expect(count).toBeLessThanOrEqual((DEFAULT_LIMITS.ackPauseTicks * 2) / 3 + 3);
    h.ticks(30, () => h.input(conn, { ackTick: 0 }));
    expect(conn.snapshots().length).toBe(count);
    h.ticks(DEFAULT_LIMITS.ackKickTicks, () => {
      if (!conn.closed) h.input(conn, { ackTick: 0 });
    });
    expect(conn.kick()?.reason).toBe(KickReason.Timeout);
  });

  it('trennt Clients, die keine Eingaben mehr senden', async () => {
    h.dispose();
    h = await createHarness({ limits: { ackKickTicks: 1e9 } });
    const conn = h.join('1');
    h.ticks(DEFAULT_LIMITS.inputTimeoutTicks);
    expect(conn.closed).toBe(false);
    h.ticks(2);
    expect(conn.kick()?.reason).toBe(KickReason.Timeout);
  });

  it('begrenzt die Nachrichtenrate (Flooding)', () => {
    const conn = h.join('1');
    for (let i = 0; i < 1000 && !conn.closed; i++) h.input(conn);
    expect(h.telemetry.violations('rate_limit').length).toBeGreaterThanOrEqual(30);
    expect(conn.kick()?.reason).toBe(KickReason.Violation);
    // Von den Flut-Nachrichten wurde keine einzige simuliert.
    expect(h.shard.playerCount).toBe(0);
  });

  it('baut Verstoß-Punkte mit der Zeit wieder ab', () => {
    const conn = h.join('1');
    h.ticks(5, () => h.input(conn));
    h.input(conn, { seq: 1 });
    h.input(conn, { seq: 1 });
    expect(conn.closed).toBe(false);
    // 20 Sekunden sauber spielen
    h.ticks(600, () => h.input(conn));
    // Danach verträgt der Zähler wieder fünf Wiederholungen, ohne zu trennen.
    for (let i = 0; i < 5; i++) h.input(conn, { seq: 1 });
    expect(conn.closed).toBe(false);
  });
});

describe('Snapshots', () => {
  it('sendet 20 Snapshots pro Sekunde mit dem autoritativen Zustand', () => {
    const conn = h.join('1');
    h.ticks(30, () => h.input(conn));
    expect(conn.snapshots()).toHaveLength(20);
    const last = conn.lastSnapshot()!;
    expect(last.ackSeq).toBe(30);
    expect(last.state).toEqual(h.shard.getPlayerByUid('1')!.state);
    expect(last.entities).toHaveLength(0);
  });

  it('zeigt andere Spieler mit Namen, aber ohne Konto-ID', () => {
    const a = h.join('discord-id-a', 'Anna');
    const b = h.join('discord-id-b', 'Ben');
    h.ticks(6, () => {
      h.input(a);
      h.input(b);
    });
    const idB = b.welcome()!.playerId;
    expect(a.lastSnapshot()!.entities.map((entity) => entity.id)).toEqual([idB]);
    expect(a.playerInfos()).toEqual([{ type: 'playerInfo', id: idB, name: 'Ben' }]);
    // In keiner Nachricht an A taucht die Konto-ID von B auf.
    expect(JSON.stringify(a.sent)).not.toContain('discord-id-b');
  });

  it('schickt Stammdaten nur einmal und nach einem Wiedereintritt erneut', () => {
    const a = h.join('a', 'Anna');
    let b = h.join('b', 'Ben');
    h.ticks(30, () => {
      h.input(a);
      h.input(b);
    });
    expect(a.playerInfos()).toHaveLength(1);
    h.shard.onDisconnect(b);
    h.ticks(3, () => h.input(a));
    expect(a.lastSnapshot()!.entities).toHaveLength(0);
    b = h.join('b', 'Ben');
    h.ticks(3, () => {
      h.input(a);
      h.input(b);
    });
    expect(a.playerInfos()).toHaveLength(2);
    expect(a.lastSnapshot()!.entities).toHaveLength(1);
  });

  it('überträgt nur, was die Interest-Regel erlaubt (Grundlage für Fog-of-War in M3)', async () => {
    h.dispose();
    h = await createHarness({
      interest: { isRelevant: (_viewer, target) => target.name !== 'Versteckt' },
    });
    const viewer = h.join('v', 'Sucher');
    const hidden = h.join('x', 'Versteckt');
    const visible = h.join('y', 'Sichtbar');
    h.ticks(6, () => {
      h.input(viewer);
      h.input(hidden);
      h.input(visible);
    });
    const ids = viewer.lastSnapshot()!.entities.map((entity) => entity.id);
    expect(ids).toEqual([visible.welcome()!.playerId]);
    expect(viewer.playerInfos().map((info) => info.name)).toEqual(['Sichtbar']);
  });

  it('lässt Snapshots aus, wenn der Sendepuffer des Clients voll ist', () => {
    const conn = h.join('1');
    h.ticks(6, () => h.input(conn));
    const count = conn.snapshots().length;
    conn.buffered = DEFAULT_LIMITS.maxSendBufferBytes + 1;
    h.ticks(6, () => h.input(conn));
    expect(conn.snapshots().length).toBe(count);
  });

  it('meldet den Rückstau an Eingaben', async () => {
    h.dispose();
    h = await createHarness({ limits: { violationKickScore: 1e9 } });
    const conn = h.join('1');
    h.ticks(4, () => h.input(conn));
    for (let i = 0; i < 12; i++) h.input(conn);
    h.ticks(1);
    // 12 Eingaben auf einmal: Die Warteschlange fasst 8, simuliert wird nur nach Zeitbudget.
    expect(conn.lastSnapshot()!.backlog).toBeGreaterThanOrEqual(2);
  });
});

describe('Herunterfahren', () => {
  it('trennt alle Verbindungen mit Grund Shutdown', () => {
    const a = h.join('a');
    const pending = h.connect();
    h.shard.shutdown();
    expect(a.kick()?.reason).toBe(KickReason.Shutdown);
    expect(pending.kick()?.reason).toBe(KickReason.Shutdown);
    expect(h.shard.playerCount).toBe(0);
    expect(h.shard.pendingConnections).toBe(0);
  });
});
