import {
  ActionError,
  ActionKind,
  BUTTON_MASK,
  Button,
  ClientOp,
  EntityFlag,
  Faction,
  InputDevice,
  KickReason,
  LEAD_UNKNOWN,
  PITCH_LIMIT,
  PROTOCOL_VERSION,
  PlayerStatus,
  StateFlag,
  TICK_DT,
  WEAPON_SLOTS,
  encodeClientMessage,
  packEntityPitch,
  packLook,
  unpackLook,
} from '@heatrush/protocol';
import { malformedSamples } from '@heatrush/redteam';
import { issueTicket } from '@heatrush/session';
import { MAX_INPUT_REPEATS, MOVE } from '@heatrush/sim';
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

const hello = (
  ticket: string,
  protocolVersion = PROTOCOL_VERSION,
  device: InputDevice = InputDevice.MouseKeyboard,
): Uint8Array => encodeClientMessage({ type: 'hello', protocolVersion, device, ticket });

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

  it('übernimmt die geprüfte Activity-Instanz aus dem Ticket', () => {
    const iid = 'i-123-gc-456-789';
    const conn = h.connect();
    const ticket = issueTicket({
      uid: '5',
      name: 'A',
      secret: SECRET,
      now: h.clock.now,
      instanceId: iid,
    });
    h.shard.onMessage(conn, hello(ticket), true);
    expect(h.shard.getPlayerByUid('5')!.instanceId).toBe(iid);
    h.join('6');
    expect(h.shard.getPlayerByUid('6')!.instanceId).toBeNull();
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
  const distanceFrom = (uid: string, start: { x: number; z: number }): number => {
    const state = h.shard.getPlayerByUid(uid)!.state;
    return Math.hypot(state.x - start.x, state.z - start.z);
  };

  it('bewegt einen ehrlichen Client mit genau einem Schritt pro Tick', () => {
    const conn = h.join('1');
    const start = { ...h.shard.getPlayerByUid('1')!.state };
    h.ticks(90, () => h.input(conn, sprint));
    const player = h.shard.getPlayerByUid('1')!;
    const distance = distanceFrom('1', start);
    // 3 Sekunden Sprint minus Beschleunigungsphase und zwei Ticks Vorlauf
    expect(distance).toBeGreaterThan(MOVE.sprintSpeed * 3 - 2);
    expect(distance).toBeLessThanOrEqual(MOVE.sprintSpeed * 3 + 1e-3);
    expect(player.lastAppliedTick).toBe(h.shard.currentTick);
    expect(player.lateInputs).toBe(0);
    expect(player.earlyInputs).toBe(0);
    expect(h.telemetry.violations()).toHaveLength(0);
    expect(h.telemetry.count('audit_fail')).toBe(0);
  });

  it('simuliert jede Eingabe genau in ihrem Tick, egal wann sie ankommt', () => {
    const conn = h.join('1');
    const start = { ...h.shard.getPlayerByUid('1')!.state };
    // Acht Eingaben für die nächsten acht Ticks kommen auf einmal an.
    const first = h.shard.currentTick + 1;
    for (let i = 0; i < 8; i++) h.input(conn, { ...sprint, tick: first + i });
    h.ticks(1);
    // Nach einem Tick ist genau ein Schritt simuliert, nicht acht.
    expect(distanceFrom('1', start)).toBeLessThanOrEqual(MOVE.sprintSpeed * TICK_DT + 1e-3);
    expect(h.shard.getPlayerByUid('1')!.lastAppliedTick).toBe(first);
    h.ticks(7);
    expect(h.shard.getPlayerByUid('1')!.lastAppliedTick).toBe(first + 7);
    expect(distanceFrom('1', start)).toBeLessThanOrEqual(8 * MOVE.sprintSpeed * TICK_DT + 1e-3);
  });

  it('macht Speedhacks wirkungslos: Eine doppelt so schnelle Client-Uhr bringt keine Strecke', async () => {
    const honest = h.join('honest');
    const honestStart = { ...h.shard.getPlayerByUid('honest')!.state };
    h.ticks(60, () => h.input(honest, sprint));
    const honestDistance = distanceFrom('honest', honestStart);

    // Eigener Shard mit hoher Kick-Schwelle, damit wir die Strecke über die volle Zeit messen.
    const lenient = await createHarness({ limits: { violationKickScore: 1e9 } });
    const cheater = lenient.join('cheater');
    const start = { ...lenient.shard.getPlayerByUid('cheater')!.state };
    let clientTick = lenient.shard.currentTick + 2;
    lenient.ticks(60, () => {
      // Zwei Eingaben pro Server-Tick: Die Uhr des Clients läuft doppelt so schnell.
      lenient.input(cheater, { ...sprint, tick: ++clientTick });
      lenient.input(cheater, { ...sprint, tick: ++clientTick });
    });
    const cheaterPlayer = lenient.shard.getPlayerByUid('cheater')!;
    const cheaterState = cheaterPlayer.state;
    const cheaterDistance = Math.hypot(cheaterState.x - start.x, cheaterState.z - start.z);
    // Kein Meter mehr als der ehrliche Spieler. Tatsächlich deutlich weniger: Die meisten
    // Eingaben liegen zu weit in der Zukunft und verfallen.
    expect(cheaterDistance).toBeLessThanOrEqual(honestDistance + 1e-3);
    expect(cheaterPlayer.earlyInputs).toBeGreaterThan(40);
    lenient.dispose();
  });

  it('erkennt und trennt einen Client, dessen Uhr schneller läuft als die des Servers', () => {
    const conn = h.join('cheater');
    let clientTick = h.shard.currentTick + 2;
    let kickedAt = -1;
    h.ticks(600, (tick) => {
      if (conn.closed) {
        if (kickedAt < 0) kickedAt = tick;
        return;
      }
      h.input(conn, { ...sprint, tick: ++clientTick });
      h.input(conn, { ...sprint, tick: ++clientTick });
    });
    expect(conn.kick()?.reason).toBe(KickReason.Violation);
    expect(h.telemetry.violations('input_early').length).toBeGreaterThan(100);
    // Doppelte Geschwindigkeit fällt innerhalb weniger Sekunden auf.
    expect(kickedAt).toBeGreaterThan(0);
    expect(kickedAt).toBeLessThan(150);
    expect(h.shard.playerCount).toBe(0);
  });

  it('trennt auch bei nur 5 % zu schneller Uhr', () => {
    const conn = h.join('cheater');
    let clientTick = h.shard.currentTick + 2;
    let carry = 0;
    h.ticks(1800, () => {
      if (conn.closed) return;
      carry += 1.05;
      while (carry >= 1) {
        carry -= 1;
        h.input(conn, { ...sprint, tick: ++clientTick });
      }
    });
    expect(conn.kick()?.reason).toBe(KickReason.Violation);
  });

  it('bestraft keinen ehrlichen Client nach einem Netzwerkhänger', () => {
    const conn = h.join('1');
    let clientTick = h.shard.currentTick + 2;
    h.ticks(30, () => h.input(conn, { ...sprint, tick: ++clientTick }));
    // 4 Sekunden kommt nichts an. Der Client hat weiter Eingaben erzeugt, sie treffen danach
    // alle auf einmal ein und sind zu spät.
    h.ticks(120);
    for (let i = 0; i < 120; i++) h.input(conn, { ...sprint, tick: ++clientTick });
    expect(h.shard.getPlayerByUid('1')!.lateInputs).toBeGreaterThan(100);
    // Danach läuft die Uhr des Clients wieder passend.
    clientTick = h.shard.currentTick + 2;
    h.ticks(60, () => h.input(conn, { ...sprint, tick: ++clientTick }));
    expect(conn.closed).toBe(false);
    expect(h.telemetry.violations()).toHaveLength(0);
  });

  it('macht den Lag-Switch wirkungslos: Zurückgehaltene Eingaben werden nie nachgeholt', () => {
    const conn = h.join('1');
    let clientTick = h.shard.currentTick + 2;
    h.ticks(30, () => h.input(conn, { ...sprint, tick: ++clientTick }));
    // 1 Sekunde lang nichts senden. Der Server wiederholt kurz die letzte Eingabe und rechnet
    // dann ohne Tasten weiter.
    h.ticks(30);
    const before = { ...h.shard.getPlayerByUid('1')!.state };
    expect(Math.hypot(before.vx, before.vz)).toBe(0);
    // Jetzt kommen alle 30 zurückgehaltenen Eingaben auf einmal.
    for (let i = 0; i < 30; i++) h.input(conn, { ...sprint, tick: ++clientTick });
    h.ticks(1);
    const player = h.shard.getPlayerByUid('1')!;
    // Höchstens ein normaler Schritt, kein Sprung nach vorn.
    expect(distanceFrom('1', before)).toBeLessThanOrEqual(MOVE.sprintSpeed * TICK_DT + 1e-3);
    expect(player.lateInputs).toBeGreaterThanOrEqual(27);
  });

  it('wiederholt bei fehlenden Eingaben kurz die letzte und rechnet dann ohne Tasten weiter', () => {
    const conn = h.join('1');
    h.ticks(30, () => h.input(conn, sprint));
    // Zwei Eingaben sind noch unterwegs (Vorlauf), danach kommt nichts mehr.
    h.ticks(2);
    const start = { ...h.shard.getPlayerByUid('1')!.state };
    h.ticks(MAX_INPUT_REPEATS);
    const repeated = distanceFrom('1', start);
    expect(repeated).toBeCloseTo(MAX_INPUT_REPEATS * MOVE.sprintSpeed * TICK_DT, 2);
    h.ticks(30);
    const state = h.shard.getPlayerByUid('1')!.state;
    expect(Math.hypot(state.vx, state.vz)).toBe(0);
    // Nach dem Wiederholen kommt nur noch der Bremsweg dazu.
    expect(distanceFrom('1', start)).toBeLessThan(repeated + 0.6);
  });

  it('lässt niemanden in der Luft stehen: Ohne Eingaben rechnet der Server die Schwerkraft weiter', () => {
    const conn = h.join('1');
    h.ticks(10, () => h.input(conn));
    h.input(conn, { buttons: Button.Jump });
    h.ticks(6);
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
    const minY = Math.min(...snapshots.map((s) => s.self.state.y));
    expect(minY).toBeLessThan(-5);
    expect(state.x).toBeGreaterThan(-60.5);
  });
});

describe('Eingabe-Regeln', () => {
  it('verwirft wiederholte Tick-Nummern und trennt bei Häufung', () => {
    const conn = h.join('1');
    const tick = h.shard.currentTick + 2;
    h.input(conn, { tick, moveZ: 127 });
    h.ticks(2);
    expect(h.shard.getPlayerByUid('1')!.lastAppliedTick).toBe(tick);
    const after = { ...h.shard.getPlayerByUid('1')!.state };
    // Dieselbe und eine ältere Tick-Nummer noch einmal
    h.input(conn, { tick, moveZ: 127 });
    h.input(conn, { tick: tick - 1, moveZ: 127 });
    expect(h.telemetry.violations('seq_replay')).toHaveLength(2);
    expect(h.shard.getPlayerByUid('1')!.state).toEqual(after);
    for (let i = 0; i < 10 && !conn.closed; i++) h.input(conn, { tick: 1 });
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
    expect(count).toBeGreaterThan(5);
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

  it('begrenzt die Nachrichtenrate (Flooding)', async () => {
    // Eine Flut fällt zuerst als "zu weit in der Zukunft" auf.
    const conn = h.join('1');
    for (let i = 0; i < 1000 && !conn.closed; i++) h.input(conn);
    expect(conn.kick()?.reason).toBe(KickReason.Violation);
    expect(h.telemetry.violations('input_early').length).toBeGreaterThan(0);

    // Unabhängig davon greift das Zeitbudget pro Verbindung.
    const bucketOnly = await createHarness({
      limits: { violationWeights: { ...DEFAULT_LIMITS.violationWeights, inputEarly: 0 } },
    });
    const flood = bucketOnly.join('2');
    for (let i = 0; i < 1000 && !flood.closed; i++) bucketOnly.input(flood);
    expect(bucketOnly.telemetry.violations('rate_limit').length).toBeGreaterThanOrEqual(30);
    expect(flood.kick()?.reason).toBe(KickReason.Violation);
    expect(bucketOnly.shard.playerCount).toBe(0);
    bucketOnly.dispose();
  });

  it('baut Verstoß-Punkte mit der Zeit wieder ab', () => {
    const conn = h.join('1');
    h.ticks(5, () => h.input(conn));
    h.input(conn, { tick: 1 });
    h.input(conn, { tick: 1 });
    expect(conn.closed).toBe(false);
    // 20 Sekunden sauber spielen
    h.ticks(600, () => h.input(conn));
    // Danach verträgt der Zähler wieder fünf Wiederholungen, ohne zu trennen.
    for (let i = 0; i < 5; i++) h.input(conn, { tick: 1 });
    expect(conn.closed).toBe(false);
  });
});

describe('Snapshots', () => {
  it('sendet 20 Snapshots pro Sekunde mit dem autoritativen Zustand', () => {
    const conn = h.join('1');
    h.ticks(30, () => h.input(conn));
    expect(conn.snapshots()).toHaveLength(20);
    const last = conn.lastSnapshot()!;
    expect(last.tick).toBe(h.shard.currentTick);
    expect(last.lead).toBe(2);
    expect(last.self.state).toEqual(h.shard.getPlayerByUid('1')!.state);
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
    expect(a.playerInfos()).toEqual([
      { type: 'playerInfo', id: idB, faction: Faction.Crew, name: 'Ben' },
    ]);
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

  it('meldet den Vorlauf der Eingaben', () => {
    const conn = h.join('1');
    h.ticks(3);
    // Noch keine Eingabe gesehen
    expect(conn.lastSnapshot()!.lead).toBe(LEAD_UNKNOWN);
    let clientTick = h.shard.currentTick + 4;
    h.ticks(6, () => h.input(conn, { tick: ++clientTick }));
    expect(conn.lastSnapshot()!.lead).toBe(4);
    // Der Client fällt zurück: Seine Eingaben kommen zu spät.
    h.ticks(9);
    expect(conn.lastSnapshot()!.lead).toBe(-5);
  });
});

describe('Seite und Eingabegerät', () => {
  it('merkt sich das Eingabegerät aus dem Hello', () => {
    h.join('maus');
    h.join('touch', 'Touch', { device: InputDevice.Touch });
    h.join('pad', 'Pad', { device: InputDevice.Gamepad });
    expect(h.shard.getPlayerByUid('maus')!.device).toBe(InputDevice.MouseKeyboard);
    expect(h.shard.getPlayerByUid('touch')!.device).toBe(InputDevice.Touch);
    expect(h.shard.getPlayerByUid('pad')!.device).toBe(InputDevice.Gamepad);
  });

  it('trennt bei einem Hello mit unbekanntem Eingabegerät', () => {
    for (const device of [0, 4, 255]) {
      const conn = h.connect();
      const ticket = issueTicket({
        uid: `d${device}`,
        name: 'A',
        secret: SECRET,
        now: h.clock.now,
      });
      const bytes = hello(ticket);
      bytes[3] = device;
      h.shard.onMessage(conn, bytes, true);
      expect(conn.kick()?.reason, String(device)).toBe(KickReason.ProtocolError);
      expect(conn.closed).toBe(true);
    }
    expect(h.shard.playerCount).toBe(0);
    expect(h.shard.pendingConnections).toBe(0);
    expect(h.telemetry.violations('malformed')).toHaveLength(3);
  });

  it('nimmt die Seite aus dem Ticket: ohne Angabe Crew, sonst wie signiert', () => {
    const crew = h.join('c', 'Cleo');
    const explicit = h.join('e', 'Eva', { side: 'crew' });
    const police = h.join('p', 'Paul', { side: 'police' });
    expect(h.shard.getPlayerByUid('c')!.faction).toBe(Faction.Crew);
    expect(h.shard.getPlayerByUid('e')!.faction).toBe(Faction.Crew);
    expect(h.shard.getPlayerByUid('p')!.faction).toBe(Faction.Police);
    expect(crew.welcome()!.faction).toBe(Faction.Crew);
    expect(explicit.welcome()!.faction).toBe(Faction.Crew);
    expect(police.welcome()!.faction).toBe(Faction.Police);
    // Reconnect gibt es noch nicht: Jede Anmeldung beginnt mit einer neuen Figur.
    expect(police.welcome()!.resumed).toBe(false);
  });

  it('meldet anderen die Seite in den Stammdaten und im Aussehen', () => {
    const robber = h.join('r', 'Rita');
    const cop = h.join('p', 'Paul', { side: 'police' });
    h.ticks(6, () => {
      h.input(robber);
      h.input(cop);
    });
    const copId = cop.welcome()!.playerId;
    const robberId = robber.welcome()!.playerId;
    expect(robber.playerInfos()).toEqual([
      { type: 'playerInfo', id: copId, faction: Faction.Police, name: 'Paul' },
    ]);
    expect(cop.playerInfos()).toEqual([
      { type: 'playerInfo', id: robberId, faction: Faction.Crew, name: 'Rita' },
    ]);
    expect(unpackLook(robber.lastSnapshot()!.entities[0]!.look).faction).toBe(Faction.Police);
    expect(unpackLook(cop.lastSnapshot()!.entities[0]!.look).faction).toBe(Faction.Crew);
  });

  it('lässt die Seite durch keine Nachricht des Clients ändern', () => {
    const conn = h.join('r', 'Rita');
    h.ticks(30, (tick) => {
      h.input(conn, { buttons: BUTTON_MASK, slot: 3, target: 0xffff, viewDelay: 255 });
      if (tick % 5 === 0) h.action(conn, { a: Faction.Police, b: 0xffffffff });
    });
    expect(conn.closed).toBe(false);
    expect(h.shard.getPlayerByUid('r')!.faction).toBe(Faction.Crew);
  });

  it('sagt einem veralteten Client "falsche Version" statt "Protokollfehler"', () => {
    // Hello im Format der Version 1: Opcode, Version, Längenfeld, Ticket (ohne Geräte-Byte).
    // Der Decoder kann das nicht lesen. Die Versionsnummer steht aber an der alten Stelle.
    const ticket = new TextEncoder().encode(
      issueTicket({ uid: 'alt', name: 'A', secret: SECRET, now: h.clock.now }),
    );
    const old = new Uint8Array(5 + ticket.length);
    const view = new DataView(old.buffer);
    view.setUint8(0, ClientOp.Hello);
    view.setUint16(1, 1, true);
    view.setUint16(3, ticket.length, true);
    old.set(ticket, 5);

    const conn = h.connect();
    h.shard.onMessage(conn, old, true);
    expect(conn.kick()?.reason).toBe(KickReason.BadVersion);
    expect(conn.closed).toBe(true);
    // Ein alter Client ist kein Angreifer: kein Verstoß in der Telemetrie.
    expect(h.telemetry.violations()).toHaveLength(0);
    expect(h.shard.playerCount).toBe(0);

    // Kaputtes Hello mit der aktuellen Version bleibt ein Protokollfehler.
    const broken = h.connect();
    h.shard.onMessage(broken, new Uint8Array([ClientOp.Hello, PROTOCOL_VERSION, 0, 1]), true);
    expect(broken.kick()?.reason).toBe(KickReason.ProtocolError);

    // Nach der Anmeldung gibt es kein zweites Hello, egal in welchem Format.
    const active = h.join('neu');
    h.shard.onMessage(active, old, true);
    expect(active.kick()?.reason).toBe(KickReason.ProtocolError);
  });
});

describe('Neue Eingabefelder', () => {
  /** Kodiert eine gültige Eingabe für den übernächsten Tick und verändert danach einzelne Bytes. */
  const rawInput = (mutate: (view: DataView) => void): Uint8Array => {
    const bytes = encodeClientMessage({
      type: 'input',
      tick: h.shard.currentTick + 2,
      ackTick: 0,
      viewDelay: 48,
      moveX: 0,
      moveZ: 0,
      yaw: 0,
      pitch: 0,
      buttons: 0,
      slot: 0,
      target: 0,
    });
    mutate(new DataView(bytes.buffer));
    return bytes;
  };

  it('merkt sich Tasten, Slot, Ziel und Darstellungsverzögerung der simulierten Eingabe', () => {
    const conn = h.join('1');
    const fresh = h.shard.getPlayerByUid('1')!;
    expect(fresh).toMatchObject({ buttons: 0, slot: 0, target: 0, viewDelay: 48, pitch: 0 });

    const buttons = Button.Fire | Button.Aim | Button.Interact;
    h.ticks(5, () => h.input(conn, { buttons, slot: 2, target: 4711, viewDelay: 37, pitch: -900 }));
    expect(h.shard.getPlayerByUid('1')!).toMatchObject({
      buttons,
      slot: 2,
      target: 4711,
      viewDelay: 37,
      pitch: -900,
    });
    expect(h.telemetry.violations()).toHaveLength(0);
  });

  it('nimmt die äußersten gültigen Werte an', () => {
    const conn = h.join('1');
    h.input(conn, {
      tick: h.shard.currentTick + 1,
      buttons: BUTTON_MASK,
      slot: WEAPON_SLOTS - 1,
      target: 0xffff,
      viewDelay: 255,
      pitch: PITCH_LIMIT,
    });
    h.ticks(1);
    expect(h.shard.getPlayerByUid('1')!).toMatchObject({
      buttons: BUTTON_MASK,
      slot: WEAPON_SLOTS - 1,
      target: 0xffff,
      viewDelay: 255,
      pitch: PITCH_LIMIT,
    });
    h.input(conn, { tick: h.shard.currentTick + 1, viewDelay: 0 });
    h.ticks(1);
    expect(h.shard.getPlayerByUid('1')!).toMatchObject({
      buttons: 0,
      slot: 0,
      target: 0,
      viewDelay: 0,
    });
    expect(conn.closed).toBe(false);
    expect(h.telemetry.violations()).toHaveLength(0);
  });

  it('übernimmt die Felder erst in dem Tick, für den die Eingabe gilt', () => {
    const conn = h.join('1');
    const tick = h.shard.currentTick + 4;
    h.input(conn, { tick, buttons: Button.Fire, slot: 1, target: 9 });
    h.ticks(3);
    // Die Eingabe liegt schon beim Server, gilt aber noch nicht: Vorab schießen geht nicht.
    expect(h.shard.getPlayerByUid('1')!).toMatchObject({ buttons: 0, slot: 0, target: 0 });
    h.ticks(1);
    expect(h.shard.getPlayerByUid('1')!).toMatchObject({
      buttons: Button.Fire,
      slot: 1,
      target: 9,
    });
  });

  it('lässt alle Tasten los und vergisst das Ziel, wenn keine Eingaben mehr kommen', () => {
    const conn = h.join('1');
    const held = Button.Fire | Button.Interact | Button.Surrender;
    h.ticks(10, () => h.input(conn, { buttons: held, slot: 3, target: 12 }));
    // Zwei Eingaben sind noch unterwegs (Vorlauf), danach hängt die Verbindung.
    h.ticks(2);
    h.ticks(MAX_INPUT_REPEATS);
    // Solange der Server die letzte Eingabe wiederholt, gelten auch ihre Tasten weiter.
    expect(h.shard.getPlayerByUid('1')!).toMatchObject({ buttons: held, slot: 3, target: 12 });
    h.ticks(1);
    // Danach gilt nichts mehr als gedrückt: Niemand feuert weiter, nur weil sein Netz hängt.
    expect(h.shard.getPlayerByUid('1')!).toMatchObject({ buttons: 0, slot: 3, target: 0 });
    h.ticks(30);
    expect(h.shard.getPlayerByUid('1')!).toMatchObject({ buttons: 0, slot: 3, target: 0 });
  });

  it('bewegt die Figur nur über Achsen, Springen und Sprinten: Die übrigen Felder ändern nichts', async () => {
    const other = await createHarness();
    const plain = h.join('1');
    const loaded = other.join('1');
    const extra =
      Button.Fire |
      Button.Aim |
      Button.Reload |
      Button.Interact |
      Button.Surrender |
      Button.Handbrake;
    for (let tick = 0; tick < 120; tick++) {
      const jump = tick % 40 === 20 ? Button.Jump : 0;
      const base = { moveX: 30, moveZ: 127, yaw: 16384 + tick * 50, buttons: Button.Sprint | jump };
      h.ticks(1, () => h.input(plain, base));
      other.ticks(1, () =>
        other.input(loaded, {
          ...base,
          buttons: base.buttons | extra,
          slot: tick % WEAPON_SLOTS,
          target: 1000 + tick,
          viewDelay: tick,
          pitch: 500,
        }),
      );
    }
    expect(other.shard.getPlayerByUid('1')!.state).toEqual(h.shard.getPlayerByUid('1')!.state);
    // Gegenprobe: Die Figur ist wirklich gelaufen.
    expect(Math.abs(h.shard.getPlayerByUid('1')!.state.x)).toBeGreaterThan(5);
    other.dispose();
  });

  it('trennt bei jedem unbekannten Tasten-Bit', () => {
    for (let bit = 8; bit < 16; bit++) {
      const conn = h.join(`bit-${bit}`);
      h.shard.onMessage(
        conn,
        rawInput((v) => v.setUint16(16, 1 << bit, true)),
        true,
      );
      expect(conn.kick()?.reason, `Bit ${bit}`).toBe(KickReason.ProtocolError);
      expect(conn.closed, `Bit ${bit}`).toBe(true);
    }
    // Auch zusammen mit gültigen Tasten
    const mixed = h.join('mixed');
    h.shard.onMessage(
      mixed,
      rawInput((v) => v.setUint16(16, BUTTON_MASK | 0x0100, true)),
      true,
    );
    expect(mixed.kick()?.reason).toBe(KickReason.ProtocolError);
    expect(h.shard.playerCount).toBe(0);
    expect(h.telemetry.violations('malformed')).toHaveLength(9);
  });

  it('trennt bei einem Waffen-Slot außerhalb von 0 bis 3', () => {
    for (const slot of [WEAPON_SLOTS, 5, 127, 255]) {
      const conn = h.join(`slot-${slot}`);
      h.shard.onMessage(
        conn,
        rawInput((v) => v.setUint8(18, slot)),
        true,
      );
      expect(conn.kick()?.reason, `Slot ${slot}`).toBe(KickReason.ProtocolError);
      expect(conn.closed, `Slot ${slot}`).toBe(true);
    }
    expect(h.shard.playerCount).toBe(0);
  });

  it('trennt bei einer Eingabe im alten Format der Version 1 (16 Byte, Tasten als ein Byte)', () => {
    const conn = h.join('1');
    const old = new Uint8Array(16);
    const view = new DataView(old.buffer);
    view.setUint8(0, ClientOp.Input);
    view.setUint32(1, h.shard.currentTick + 2, true);
    view.setInt8(10, 127);
    h.shard.onMessage(conn, old, true);
    expect(conn.kick()?.reason).toBe(KickReason.ProtocolError);
  });

  it('übernimmt keinen Wert aus einer abgelehnten Eingabe', () => {
    const conn = h.join('1');
    h.ticks(3, () => h.input(conn, { slot: 1, target: 5 }));
    h.ticks(2);
    const before = { ...h.shard.getPlayerByUid('1')! };
    // Zu weit in der Zukunft: verfällt und zählt als Verstoß.
    h.input(conn, { tick: h.shard.currentTick + 100, buttons: Button.Fire, slot: 3, target: 99 });
    h.ticks(MAX_INPUT_REPEATS - 2);
    expect(h.shard.getPlayerByUid('1')!).toMatchObject({
      buttons: before.buttons,
      slot: 1,
      target: 5,
    });
    expect(h.telemetry.violations('input_early')).toHaveLength(1);
  });
});

describe('Snapshot Version 2', () => {
  it('schickt den eigenen Zustand mit festen Startwerten und dem gewählten Slot', () => {
    const conn = h.join('1');
    h.ticks(6, () => h.input(conn, { slot: 2, buttons: Button.Fire }));
    expect(conn.lastSnapshot()!.self).toEqual({
      state: h.shard.getPlayerByUid('1')!.state,
      health: 100,
      status: PlayerStatus.Alive,
      statusTicks: 0,
      heat: 0,
      slot: 2,
      ammo: 0,
      reserve: 0,
      burst: 0,
      flags: 0,
    });
  });

  it('zeigt anderen Blickwinkel, Bodenkontakt, Status und Aussehen', () => {
    const viewer = h.join('v', 'Vera');
    const target = h.join('t', 'Tom', { side: 'police' });
    const seen = () => viewer.lastSnapshot()!.entities[0]!;
    const run = (count: number, fields: Parameters<Harness['input']>[1]): void =>
      h.ticks(count, () => {
        h.input(viewer);
        h.input(target, fields);
      });

    run(6, { pitch: PITCH_LIMIT, slot: 3, yaw: 1234 });
    const player = h.shard.getPlayerByUid('t')!;
    expect(seen()).toEqual({
      id: target.welcome()!.playerId,
      x: player.state.x,
      y: player.state.y,
      z: player.state.z,
      yaw: 1234,
      pitch: 127,
      flags: EntityFlag.Grounded,
      status: PlayerStatus.Alive,
      look: packLook(3, Faction.Police),
    });

    run(6, { pitch: -PITCH_LIMIT, slot: 0 });
    expect(seen().pitch).toBe(-127);
    expect(unpackLook(seen().look)).toEqual({ slot: 0, faction: Faction.Police });
    run(6, { pitch: 4000, slot: 1 });
    expect(seen().pitch).toBe(packEntityPitch(4000));
    expect(seen().pitch).toBe(32);
    expect(unpackLook(seen().look).slot).toBe(1);
  });

  it('verwechselt die internen Zustands-Flags nicht mit den sichtbaren (JumpHeld ist nicht Aiming)', () => {
    const viewer = h.join('v');
    const jumper = h.join('j');
    const flags = new Set<number>();
    let airborne = 0;
    h.ticks(40, () => {
      h.input(viewer);
      // Springen gedrückt halten: Intern steht dann JumpHeld (Wert 2) im Zustand.
      h.input(jumper, { buttons: Button.Jump });
      const entity = viewer.lastSnapshot()?.entities[0];
      if (!entity) return;
      flags.add(entity.flags);
      if (entity.flags === 0) airborne++;
    });
    expect(h.shard.getPlayerByUid('j')!.state.flags & StateFlag.JumpHeld).toBe(StateFlag.JumpHeld);
    // Sichtbar sind nur "am Boden" oder nichts. Zielen kommt erst mit dem Kampfsystem.
    expect([...flags].sort()).toEqual([0, EntityFlag.Grounded]);
    expect(airborne).toBeGreaterThan(5);
  });

  it('schickt noch keine Ereignisse', () => {
    const a = h.join('a');
    const b = h.join('b');
    h.ticks(30, () => {
      h.input(a, { buttons: Button.Fire });
      h.input(b);
    });
    expect(a.events()).toHaveLength(0);
    expect(b.events()).toHaveLength(0);
  });
});

describe('Aktionen', () => {
  it('beantwortet eine gültige Aktion mit einem ActionResult und trennt nicht', () => {
    const conn = h.join('1');
    h.ticks(3, () => h.input(conn));
    const first = h.action(conn);
    const second = h.action(conn, { requestId: 65535, a: 0xffffffff, b: 1 });
    expect(first).toBe(1);
    // Noch verarbeitet kein System Aktionen: Die Antwort lautet "unsupported".
    expect(conn.actionResults()).toEqual([
      { type: 'actionResult', requestId: 1, code: ActionError.Unsupported },
      { type: 'actionResult', requestId: 65535, code: ActionError.Unsupported },
    ]);
    expect(second).toBe(65535);
    expect(conn.closed).toBe(false);
    expect(conn.kick()).toBeUndefined();
    // Eine abgelehnte Aktion ist kein Verstoß, wird aber gezählt.
    expect(h.telemetry.violations()).toHaveLength(0);
    expect(h.shard.getPlayerByUid('1')!.rejectedActions).toBe(2);
    h.ticks(30, () => h.input(conn));
    expect(conn.closed).toBe(false);
  });

  it('ändert durch eine Aktion nichts am Zustand der Figur', () => {
    const conn = h.join('1');
    h.ticks(5, () => h.input(conn));
    const before = { ...h.shard.getPlayerByUid('1')!.state };
    for (let i = 0; i < 10; i++) h.action(conn, { a: i, b: 1_000_000 });
    expect(h.shard.getPlayerByUid('1')!.state).toEqual(before);
    expect(conn.actionResults()).toHaveLength(10);
  });

  it('trennt bei einer unbekannten Aktion', () => {
    for (const kind of [0, 2, 99, 255]) {
      const conn = h.join(`kind-${kind}`);
      const bytes = encodeClientMessage({
        type: 'action',
        requestId: 1,
        kind: ActionKind.Respawn,
        a: 0,
        b: 0,
      });
      bytes[3] = kind;
      h.shard.onMessage(conn, bytes, true);
      expect(conn.kick()?.reason, `Art ${kind}`).toBe(KickReason.ProtocolError);
      expect(conn.closed, `Art ${kind}`).toBe(true);
      expect(conn.actionResults(), `Art ${kind}`).toHaveLength(0);
    }
    expect(h.shard.playerCount).toBe(0);
    expect(h.telemetry.violations('malformed')).toHaveLength(4);
  });

  it('trennt bei einer Aktion vor der Anmeldung', () => {
    const conn = h.connect();
    h.action(conn);
    expect(conn.kick()?.reason).toBe(KickReason.ProtocolError);
    expect(conn.actionResults()).toHaveLength(0);
    expect(h.telemetry.violations('action_before_hello')).toHaveLength(1);
    expect(h.shard.pendingConnections).toBe(0);
  });

  it('zählt Aktionen gegen das Zeitbudget: Eine Flut wird verworfen und führt zur Trennung', () => {
    const conn = h.join('1');
    for (let i = 0; i < 1000 && !conn.closed; i++) h.action(conn, { requestId: i });
    expect(conn.kick()?.reason).toBe(KickReason.Violation);
    expect(h.telemetry.violations('rate_limit').length).toBeGreaterThanOrEqual(30);
    // Beantwortet wurde nur, was ins Budget passte.
    expect(conn.actionResults().length).toBeLessThanOrEqual(DEFAULT_LIMITS.inputBucketCapacity);
    expect(conn.actionResults().length).toBeGreaterThan(0);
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
