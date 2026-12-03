import { defaultOutfit } from '@heatrush/content';
import {
  ActionError,
  ActionKind,
  Activity,
  BUTTON_MASK,
  Button,
  ClientOp,
  EntityFlag,
  EventType,
  Faction,
  BAG_ID_BASE,
  HidePhase,
  ID_SELF,
  InputDevice,
  KickReason,
  LEAD_UNKNOWN,
  M4_OBJECTS_PER_KIND,
  MAX_CLIENT_MESSAGE_BYTES,
  MAX_TICKET_BYTES,
  PITCH_LIMIT,
  POS_UNIT,
  PROTOCOL_VERSION,
  PlayerStatus,
  SNAPSHOT_RATE,
  SelfFlag,
  StateFlag,
  TICK_DT,
  TICK_RATE,
  WEAPON_SLOTS,
  emptyCarry,
  emptyDrive,
  emptyExtract,
  emptyPolice,
  emptySeat,
  encodeClientMessage,
  isHandle,
  isPoliceOutfit,
  packLook,
  packPose,
  quantizePos,
  unpackLook,
  unpackPose,
} from '@heatrush/protocol';
import { malformedSamples } from '@heatrush/redteam';
import { issueTicket } from '@heatrush/session';
import { LOADOUTS, MAX_INPUT_REPEATS, MOVE } from '@heatrush/sim';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { DEFAULT_LIMITS } from '../src/index';
import { FakeConnection, SECRET, createHarness, type Harness } from './helpers';

/** Höchste gültige ID in Input.target seit Protokoll 4: die letzte Taschen-ID. */
const MAX_TARGET = BAG_ID_BASE + M4_OBJECTS_PER_KIND - 1;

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

  it('nimmt ein echtes Ticket mit allen Angaben in voller Länge an (Hello unter 1.000 Bytes)', () => {
    const ticket = issueTicket({
      uid: '9'.repeat(64),
      name: '🚓'.repeat(32),
      secret: SECRET,
      now: h.clock.now,
      side: 'police',
      instanceId: 'i'.repeat(128),
    });
    const bytes = hello(ticket);
    expect(new TextEncoder().encode(ticket).byteLength).toBeLessThanOrEqual(MAX_TICKET_BYTES);
    expect(bytes.byteLength).toBeLessThanOrEqual(MAX_CLIENT_MESSAGE_BYTES);
    expect(MAX_CLIENT_MESSAGE_BYTES).toBeLessThanOrEqual(1000);
    const conn = h.connect();
    h.shard.onMessage(conn, bytes, true);
    expect(conn.welcome()).toBeDefined();
    expect(h.shard.getPlayerByUid('9'.repeat(64))).toMatchObject({
      name: '🚓'.repeat(32),
      instanceId: 'i'.repeat(128),
      faction: Faction.Police,
    });
  });

  it('lehnt ein Ticket ab, das älter als 30 Sekunden ist', () => {
    const fresh = issueTicket({ uid: 'a', name: 'A', secret: SECRET, now: h.clock.now - 29_000 });
    const stale = issueTicket({ uid: 'b', name: 'B', secret: SECRET, now: h.clock.now - 30_000 });
    const ok = h.connect();
    h.shard.onMessage(ok, hello(fresh), true);
    expect(ok.welcome()).toBeDefined();
    const late = h.connect();
    h.shard.onMessage(late, hello(stale), true);
    expect(late.kick()?.reason).toBe(KickReason.AuthFailed);
    expect(h.telemetry.events.filter((event) => event.type === 'auth_failed')).toEqual([
      expect.objectContaining({ error: 'expired' }),
    ]);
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

  it('nimmt in Produktion nur Discord-Tickets mit geprüfter Instanz an', async () => {
    h.dispose();
    h = await createHarness({ requireDiscordTickets: true });
    const ticket = (uid: string, instanceId?: string): string =>
      issueTicket({
        uid,
        name: 'A',
        secret: SECRET,
        now: h.clock.now,
        ...(instanceId === undefined ? {} : { instanceId }),
      });
    // Richtig signiert, aber aus der Entwickler-Anmeldung oder ohne Instanzprüfung: Ein falsch
    // konfigurierter API-Server mit demselben Geheimnis darf damit niemanden ins Spiel bringen.
    const rejected = [
      ticket('dev:0123456789ab', 'i-1-gc-2-3'),
      ticket('dev:0123456789ab'),
      ticket('112233445566778899'),
      ticket('abc', 'i-1-gc-2-3'),
      ticket('1234', 'i-1-gc-2-3'),
    ];
    for (const value of rejected) {
      const conn = h.connect();
      h.shard.onMessage(conn, hello(value), true);
      expect(conn.kick()?.reason).toBe(KickReason.AuthFailed);
      expect(conn.welcome()).toBeUndefined();
    }
    expect(h.telemetry.events.filter((event) => event.type === 'auth_failed')).toEqual(
      rejected.map(() => expect.objectContaining({ error: 'not_discord_ticket' })),
    );
    expect(h.shard.playerCount).toBe(0);
    // Ein echtes Discord-Ticket mit Instanz kommt herein.
    const ok = h.connect();
    h.shard.onMessage(ok, hello(ticket('112233445566778899', 'i-1-gc-2-3')), true);
    expect(ok.welcome()).toBeDefined();
    expect(h.shard.playerCount).toBe(1);
  });

  it('nimmt Entwickler-Tickets ohne diese Vorgabe weiter an (lokale Entwicklung, Tests)', () => {
    const conn = h.connect();
    const ticket = issueTicket({ uid: 'dev:abc', name: 'A', secret: SECRET, now: h.clock.now });
    h.shard.onMessage(conn, hello(ticket), true);
    expect(conn.welcome()).toBeDefined();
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

  it('begrenzt die Zahl wartender Verbindungen und verdrängt dafür die älteste', async () => {
    h.dispose();
    h = await createHarness({ limits: { maxPendingConnections: 3 } });
    const [first, second, third] = [h.connect(), h.connect(), h.connect()];
    const fourth = h.connect();
    // Nicht die neue Verbindung fliegt raus, sondern die, die am längsten stumm geblieben ist.
    expect(first.closed).toBe(true);
    expect(first.kick()?.reason).toBe(KickReason.Timeout);
    expect([second, third, fourth].map((conn) => conn.closed)).toEqual([false, false, false]);
    expect(h.shard.pendingConnections).toBe(3);
    const fifth = h.connect();
    expect(second.closed).toBe(true);
    expect([third, fourth, fifth].map((conn) => conn.closed)).toEqual([false, false, false]);
    expect(h.shard.pendingConnections).toBe(3);
    expect(
      h.telemetry.events.filter((event) => event.type === 'kick').map((event) => event.detail),
    ).toEqual(['pending_evicted', 'pending_evicted']);
  });

  it('lässt sich durch stumme Verbindungen nicht für neue Spieler sperren', async () => {
    h.dispose();
    h = await createHarness({ limits: { maxPendingConnections: 4 } });
    // Ein Angreifer hält alle Warteplätze besetzt und füllt jeden frei werdenden sofort nach.
    const attacker = Array.from({ length: 4 }, () => h.connect());
    for (let i = 0; i < 20; i++) {
      const honest = h.join(`ehrlich-${i}`);
      expect(honest.welcome(), `Anmeldung ${i}`).toBeDefined();
      expect(honest.closed, `Anmeldung ${i}`).toBe(false);
      attacker.push(h.connect());
    }
    expect(h.shard.playerCount).toBe(20);
    expect(h.shard.pendingConnections).toBe(4);
    // Verdrängt werden nur wartende Verbindungen, nie angemeldete Spieler.
    expect(h.telemetry.count('leave')).toBe(0);
    expect(attacker.filter((conn) => !conn.closed)).toHaveLength(4);
  });

  it('nimmt keine Verbindung an, wenn es keinen Warteplatz gibt', async () => {
    h.dispose();
    h = await createHarness({ limits: { maxPendingConnections: 0 } });
    const conn = h.connect();
    expect(conn.closed).toBe(true);
    expect(h.shard.onConnect(new FakeConnection())).toBe(false);
    expect(h.shard.pendingConnections).toBe(0);
    h.ticks(3);
    expect(h.shard.playerCount).toBe(0);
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
    // Erkannt als Text-Frame, nicht erst als kaputte Binärnachricht im Decoder.
    expect(h.telemetry.violations('text_frame')).toHaveLength(1);
    expect(h.telemetry.violations('malformed')).toHaveLength(0);
  });

  it('ignoriert Nachrichten nach der Trennung', () => {
    const conn = h.join('1');
    const start = { ...h.player('1').state };
    h.shard.onDisconnect(conn);
    expect(() => h.input(conn, { moveZ: 127 })).not.toThrow();
    h.ticks(10, () => h.input(conn, { moveZ: 127 }));
    // Die Figur bleibt für die Reconnect-Frist stehen, aber die alte Verbindung steuert nichts mehr.
    expect(h.shard.playerCount).toBe(1);
    expect(h.shard.connectedCount).toBe(0);
    expect(h.player('1').state.x).toBeCloseTo(start.x, 6);
    expect(h.player('1').state.z).toBeCloseTo(start.z, 6);
    expect(h.player('1').lastAppliedTick).toBe(0);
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
    // Erst vier Sekunden normal spielen, dann die Uhr auf doppelte Geschwindigkeit stellen.
    h.ticks(120, () => h.input(conn, { ...sprint, tick: ++clientTick }));
    expect(h.telemetry.violations()).toHaveLength(0);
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

  it('trennt auch einen Client, dessen Uhr vom ersten Tick an zu schnell läuft', () => {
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
    // Direkt nach der Anmeldung gilt die Schonfrist (die Tick-Uhr des Clients ist da nur
    // geschätzt). Danach dauert es so lange wie sonst auch.
    expect(kickedAt).toBeGreaterThan(DEFAULT_LIMITS.earlyGraceTicks);
    expect(kickedAt).toBeLessThan(DEFAULT_LIMITS.earlyGraceTicks + 100);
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
    // Genau so viele, wie in die Frist ohne Bestätigung passen: einer pro Tick.
    expect(count).toBe(DEFAULT_LIMITS.ackPauseTicks);
    h.ticks(30, () => h.input(conn, { ackTick: 0 }));
    expect(conn.snapshots().length).toBe(count);
    h.ticks(DEFAULT_LIMITS.ackKickTicks, () => {
      if (!conn.closed) h.input(conn, { ackTick: 0 });
    });
    expect(conn.kick()?.reason).toBe(KickReason.Timeout);
  });

  it('wertet nur Bestätigungen für künftige Ticks als Verstoß: Sie sind ein Lebenszeichen, kein Empfangsbeweis', () => {
    const conn = h.join('1');
    const joinTick = h.shard.currentTick;
    // Der Client liest keine einzige Nachricht des Servers und bestätigt nach der Uhr.
    h.ticks(300, (tick) =>
      h.input(conn, { tick: joinTick + tick + 3, ackTick: Math.max(0, joinTick + tick - 2) }),
    );
    // Bekannte Grenze: Das fällt nicht auf. Die Bestätigung belegt nur, dass der Client lebt.
    expect(conn.closed).toBe(false);
    expect(h.telemetry.violations()).toHaveLength(0);
    // Was auffällt, ist allein eine Bestätigung für einen Tick, den es noch nicht gab.
    h.input(conn, { ackTick: h.shard.currentTick + 1 });
    expect(h.telemetry.violations('ack_invalid')).toHaveLength(1);
  });

  it('pausiert Snapshots nicht bei hoher, aber gleichmäßiger Latenz', () => {
    const conn = h.join('1');
    const ticks = 300;
    // Jede Bestätigung kommt 20 Ticks nach ihrem Snapshot an (rund 670 ms Umlaufzeit). Die
    // Verbindung ist langsam, hängt aber nicht.
    h.ticks(ticks, () => h.input(conn, { ackTick: Math.max(0, h.shard.currentTick - 20) }));
    expect(conn.closed).toBe(false);
    // Nur ganz am Anfang fehlen ein paar: Die erste Bestätigung braucht eben 20 Ticks.
    expect(conn.snapshots().length).toBeGreaterThan((ticks * SNAPSHOT_RATE) / TICK_RATE - 10);
  });

  it('bremst eine Leitung, die langsamer abfließt, als der Server sendet, obwohl Bestätigungen eintreffen', () => {
    const conn = h.join('1');
    h.ticks(30, () => h.input(conn));
    // Die Leitung schafft nur 10 Snapshots pro Sekunde: Der Client bestätigt jeden dritten Tick
    // den nächsten Snapshot, den er tatsächlich gelesen hat. Die Bestätigungen schreiten also
    // voran, aber immer langsamer als der Server sendet.
    const sentTicks = (): number[] => conn.snapshots().map((snapshot) => snapshot.tick);
    let read = sentTicks().length;
    let ack = sentTicks().at(-1)!;
    let maxLag = 0;
    h.ticks(1800, (tick) => {
      if (tick % 3 === 0 && read < sentTicks().length) ack = sentTicks()[read++]!;
      h.input(conn, { ackTick: ack });
      maxLag = Math.max(maxLag, h.shard.currentTick - ack);
    });
    expect(conn.closed).toBe(false);
    // Ohne Grenze wüchse der Stau in einer Minute auf rund 1.200 Snapshots, und der gelesene
    // Snapshot wäre 40 Sekunden alt. Mit Grenze sendet der Server nur noch, was abfließt: Der
    // Stau bleibt unter 45 Snapshots, der gelesene Snapshot unter 5 Sekunden alt.
    expect(sentTicks().length - read).toBeLessThanOrEqual(DEFAULT_LIMITS.ackMaxLagTicks);
    expect(maxLag).toBeLessThan(5 * TICK_RATE);
    // Die Leitung bleibt dabei ausgelastet: rund 10 Snapshots pro Sekunde kommen an.
    expect(read).toBeGreaterThan(550);
  });

  it('pausiert weiter, wenn die Bestätigungen stehen bleiben, und setzt danach sofort fort', () => {
    const conn = h.join('1');
    h.ticks(60, () => h.input(conn));
    const frozenAck = conn.lastSnapshot()!.tick;
    const before = conn.snapshots().length;
    // Die Leitung hängt: Der Client sendet weiter, sieht aber keine neuen Snapshots.
    h.ticks(90, () => h.input(conn, { ackTick: frozenAck }));
    const during = conn.snapshots().length - before;
    expect(during).toBeGreaterThan(0);
    expect(during).toBeLessThanOrEqual(DEFAULT_LIMITS.ackPauseTicks + 1);
    // Sobald wieder eine neuere Bestätigung eintrifft, läuft es im vollen Takt weiter.
    const resumedAt = conn.snapshots().length;
    h.ticks(30, () => h.input(conn));
    expect(conn.snapshots().length - resumedAt).toBeGreaterThanOrEqual(SNAPSHOT_RATE - 1);
    expect(conn.closed).toBe(false);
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
    h.ticks(DEFAULT_LIMITS.earlyGraceTicks + 10, () => h.input(conn));
    for (let i = 0; i < 1000 && !conn.closed; i++) h.input(conn);
    expect(conn.kick()?.reason).toBe(KickReason.Violation);
    expect(h.telemetry.violations('input_early').length).toBeGreaterThan(0);

    // Direkt nach der Anmeldung zählen zu frühe Eingaben noch nicht (Schonfrist). Eine Flut
    // stoppt dann das Zeitbudget.
    const early = h.join('früh');
    for (let i = 0; i < 1000 && !early.closed; i++) h.input(early);
    expect(early.kick()?.reason).toBe(KickReason.Violation);
    expect(h.telemetry.violations('rate_limit').length).toBeGreaterThanOrEqual(30);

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

describe('Zu frühe Eingaben ohne Schuld des Clients', () => {
  const sprint = { moveZ: 127, yaw: 16384, buttons: Button.Sprint };

  it('zählt zu frühe Eingaben 90 Ticks lang nicht, nachdem der Server selbst einen Rückstand gemeldet hat', () => {
    const conn = h.join('1');
    let clientTick = h.shard.currentTick + 2;
    h.ticks(30, () => h.input(conn, { ...sprint, tick: ++clientTick }));
    // Aussetzer der Leitung: 10 Ticks kommt nichts an. Der Server meldet einen negativen Vorlauf.
    h.ticks(10);
    const report = conn.lastSnapshot()!;
    expect(report.lead).toBeLessThan(0);
    const graceEnd = report.tick + DEFAULT_LIMITS.earlyGraceTicks;
    // Der Client stellt seine Uhr vor, während seine verspäteten Eingaben noch unterwegs sind,
    // und landet dadurch zu weit vorn.
    clientTick = h.shard.currentTick + 11;
    let early = 0;
    while (h.shard.currentTick < graceEnd) {
      h.ticks(1, () => h.input(conn, { ...sprint, tick: ++clientTick }));
      early++;
    }
    expect(early).toBeGreaterThan(80);
    // Die Eingaben verfallen wie immer, zählen aber nicht als Verstoß.
    expect(h.shard.getPlayerByUid('1')!.earlyInputs).toBe(early);
    expect(h.telemetry.violations()).toHaveLength(0);
    expect(conn.closed).toBe(false);
    // Die Schonfrist endet 90 Ticks nach der letzten Meldung. Wer dann immer noch zu weit vorn
    // ist, hat die Rückmeldung des Servers ignoriert.
    h.ticks(10, () => h.input(conn, { ...sprint, tick: ++clientTick }));
    expect(h.telemetry.violations('input_early')).toHaveLength(10);
  });

  it('simuliert zu frühe Eingaben auch in der Schonfrist nie (kein Tempogewinn)', () => {
    const conn = h.join('1');
    let clientTick = h.shard.currentTick + 2;
    h.ticks(30, () => h.input(conn, { ...sprint, tick: ++clientTick }));
    h.ticks(20);
    const start = { ...h.shard.getPlayerByUid('1')!.state };
    // Doppelt so viele Eingaben wie Ticks, alle weit voraus.
    clientTick = h.shard.currentTick + 20;
    h.ticks(60, () => {
      h.input(conn, { ...sprint, tick: ++clientTick });
      h.input(conn, { ...sprint, tick: ++clientTick });
    });
    const state = h.shard.getPlayerByUid('1')!.state;
    expect(Math.hypot(state.x - start.x, state.z - start.z)).toBeLessThan(0.01);
    expect(h.shard.getPlayerByUid('1')!.earlyInputs).toBe(120);
  });

  it('zählt zu frühe Eingaben direkt nach der Anmeldung nicht: Die Tick-Uhr ist da nur geschätzt', () => {
    const conn = h.join('1');
    const joinTick = h.shard.currentTick;
    // Das Hello kam verzögert an: Der Client schätzt den Server 30 Ticks zu weit voraus.
    let clientTick = joinTick + 30;
    h.ticks(10, () => h.input(conn, { ...sprint, tick: ++clientTick }));
    expect(h.shard.getPlayerByUid('1')!.earlyInputs).toBe(10);
    expect(h.telemetry.violations()).toHaveLength(0);
    // Wer nach der Schonfrist immer noch zu weit vorn ist, hat die Rückmeldung ignoriert.
    h.ticks(DEFAULT_LIMITS.earlyGraceTicks - 10, () =>
      h.input(conn, { ...sprint, tick: ++clientTick }),
    );
    expect(h.telemetry.violations()).toHaveLength(0);
    h.ticks(5, () => h.input(conn, { ...sprint, tick: ++clientTick }));
    expect(h.telemetry.violations('input_early')).toHaveLength(5);
  });

  it('gibt keine Schonfrist, solange der Server keinen Rückstand gemeldet hat', () => {
    const conn = h.join('1');
    let clientTick = h.shard.currentTick + 2;
    h.ticks(DEFAULT_LIMITS.earlyGraceTicks + 10, () =>
      h.input(conn, { ...sprint, tick: ++clientTick }),
    );
    // Ohne vorherigen Aussetzer: Diese Uhr läuft einfach zu weit vorn.
    clientTick = h.shard.currentTick + 11;
    h.ticks(10, () => h.input(conn, { ...sprint, tick: ++clientTick }));
    expect(h.telemetry.violations('input_early')).toHaveLength(10);
  });

  describe('Rückstand der Tick-Schleife', () => {
    let behind = 0;

    beforeEach(async () => {
      behind = 0;
      h.dispose();
      h = await createHarness({ ticksBehind: () => behind });
    });

    it('misst zu frühe Eingaben an der Uhr, nicht am Tick-Zähler, wenn Ticks fällig sind', () => {
      const conn = h.join('1');
      h.ticks(10, () => h.input(conn, sprint));
      // Der Prozess stand 14 Ticks lang (z. B. Garbage Collection). Die Eingaben der ehrlichen
      // Clients aus dieser Zeit werden gelesen, bevor die Ticks nachgeholt sind.
      behind = 14;
      const tick = h.shard.currentTick;
      const limit = tick + behind + DEFAULT_LIMITS.maxFutureTicks;
      for (let t = tick + 4; t <= limit; t++) h.input(conn, { ...sprint, tick: t });
      expect(h.shard.getPlayerByUid('1')!.earlyInputs).toBe(0);
      expect(h.telemetry.violations()).toHaveLength(0);
      // Jede dieser Eingaben wird in ihrem Tick simuliert, wenn die Schleife aufholt.
      behind = 0;
      h.ticks(limit - tick);
      expect(h.shard.getPlayerByUid('1')!.lastAppliedTick).toBe(limit);
      expect(h.shard.getPlayerByUid('1')!.lateInputs).toBe(0);
    });

    it('lässt auch im Rückstand nichts zu, was weiter als 8 Ticks vor der Uhr liegt', () => {
      const conn = h.join('1');
      h.ticks(10, () => h.input(conn, sprint));
      behind = 14;
      const tooFar = h.shard.currentTick + behind + DEFAULT_LIMITS.maxFutureTicks + 1;
      h.input(conn, { ...sprint, tick: tooFar });
      expect(h.shard.getPlayerByUid('1')!.earlyInputs).toBe(1);
      behind = 0;
      h.ticks(40);
      expect(h.shard.getPlayerByUid('1')!.lastAppliedTick).toBeLessThan(tooFar);
    });

    it('zählt nach einem eigenen Rückstand eine Zeit lang niemandem zu frühe Eingaben an', () => {
      const a = h.join('a');
      const b = h.join('b');
      h.ticks(10, () => {
        h.input(a, sprint);
        h.input(b, sprint);
      });
      behind = 14;
      h.input(a, { ...sprint, tick: h.shard.currentTick + 40 });
      behind = 0;
      // Nach dem Aufholen sind die Uhren der Clients durcheinander. Das gilt für alle, auch für
      // die, die während des Rückstands gar nichts geschickt haben.
      const grace = DEFAULT_LIMITS.earlyGraceTicks + 14;
      let tickA = h.shard.currentTick + 60;
      let tickB = h.shard.currentTick + 60;
      h.ticks(grace, () => {
        h.input(a, { ...sprint, tick: ++tickA });
        h.input(b, { ...sprint, tick: ++tickB });
      });
      expect(h.shard.getPlayerByUid('b')!.earlyInputs).toBe(grace);
      expect(h.telemetry.violations()).toHaveLength(0);
      h.ticks(5, () => {
        h.input(a, { ...sprint, tick: ++tickA });
        h.input(b, { ...sprint, tick: ++tickB });
      });
      expect(h.telemetry.violations('input_early')).toHaveLength(10);
    });

    it('wertet einen einzelnen fälligen Tick nicht als Rückstand des Servers', () => {
      const conn = h.join('1');
      h.ticks(DEFAULT_LIMITS.earlyGraceTicks + 10, () => h.input(conn, sprint));
      // Der Zeitgeber feuert eine Millisekunde zu spät: Das ist Alltag und keine Entschuldigung.
      behind = 1;
      h.input(conn, { ...sprint, tick: h.shard.currentTick + 40 });
      expect(h.telemetry.violations('input_early')).toHaveLength(1);
    });

    it('begrenzt einen unsinnig gemeldeten Rückstand', () => {
      const conn = h.join('1');
      h.ticks(10, () => h.input(conn, sprint));
      for (const value of [1e9, Infinity, NaN, -5]) {
        behind = value;
        const far =
          h.shard.currentTick + DEFAULT_LIMITS.maxBacklogTicks + DEFAULT_LIMITS.maxFutureTicks + 1;
        const before = h.shard.getPlayerByUid('1')!.earlyInputs;
        h.input(conn, { ...sprint, tick: far + before });
        expect(h.shard.getPlayerByUid('1')!.earlyInputs, String(value)).toBe(before + 1);
      }
    });
  });
});

describe('Snapshots', () => {
  it('sendet in jedem Tick einen Snapshot mit dem autoritativen Zustand (30 pro Sekunde)', () => {
    const conn = h.join('1');
    const joinTick = h.shard.currentTick;
    h.ticks(30, () => h.input(conn));
    expect(SNAPSHOT_RATE).toBe(30);
    expect(conn.snapshots()).toHaveLength(SNAPSHOT_RATE);
    // Lückenlos: Jeder Tick hat seinen Snapshot, die Abstände sind gleichmäßig.
    expect(conn.snapshots().map((snapshot) => snapshot.tick)).toEqual(
      Array.from({ length: 30 }, (_, i) => joinTick + 1 + i),
    );
    const last = conn.lastSnapshot()!;
    expect(last.tick).toBe(h.shard.currentTick);
    expect(last.lead).toBe(2);
    expect(last.self.state).toEqual(h.shard.getPlayerByUid('1')!.state);
    expect(last.entities).toHaveLength(0);
  });

  it('zeigt Fremde unter einem Handle: ohne Namen, ohne Konto-ID und ohne ihre Shard-ID', () => {
    // Ein paar Figuren vorweg, damit die Shard-IDs nicht zufällig wie Handles aussehen.
    const a = h.join('discord-id-a', 'Anna');
    const b = h.join('discord-id-b', 'Benedikt');
    h.ticks(6, () => {
      h.input(a);
      h.input(b);
    });
    const handle = h.handleOf(a, h.player('discord-id-b'));
    expect(isHandle(handle)).toBe(true);
    expect(a.lastSnapshot()!.entities.map((entity) => entity.id)).toEqual([handle]);
    // Die Shard-ID von B (aus seinem eigenen Welcome) ist nicht sein Handle bei A.
    expect(handle).not.toBe(b.welcome()!.playerId);
    // Fremde haben keinen Namen auf der Leitung (Prompt 8.2).
    expect(a.playerInfos()).toEqual([]);
    const wire = JSON.stringify(a.sent);
    expect(wire).not.toContain('Benedikt');
    // In keiner Nachricht an A taucht die Konto-ID von B auf.
    expect(wire).not.toContain('discord-id-b');
  });

  it('gibt zwei Betrachtern verschiedene Handles für dieselbe Figur', () => {
    const a = h.join('a');
    const b = h.join('b');
    const c = h.join('c');
    h.ticks(6, () => {
      h.input(a);
      h.input(b);
      h.input(c);
    });
    const target = h.player('c');
    const forA = h.handleOf(a, target);
    const forB = h.handleOf(b, target);
    expect(isHandle(forA) && isHandle(forB)).toBe(true);
    expect(forA).not.toBe(forB);
    // Und jeder Betrachter hat pro Figur ein eigenes.
    expect(h.handleOf(a, h.player('b'))).not.toBe(forA);
  });

  it('nennt Teammitglieder beim Namen, auf festen Plätzen ab 1, und nur sie', async () => {
    h.dispose();
    h = await createHarness({ limits: { reconnectHoldTicks: 60 } });
    const a = h.join('a', 'Anna', { party: 7 });
    let b = h.join('b', 'Ben', { party: 7 });
    // Gleiche Party, aber andere Seite, und gleiche Seite, aber andere Party: kein Team.
    const cop = h.join('p', 'Paula', { party: 7, side: 'police' });
    const other = h.join('o', 'Otto', { party: 8 });
    const all = (): void => {
      h.input(a);
      h.input(b);
      h.input(cop);
      h.input(other);
    };
    h.ticks(30, all);
    expect(a.playerInfos()).toEqual([{ type: 'playerInfo', id: 1, name: 'Ben' }]);
    expect(h.handleOf(a, h.player('b'))).toBe(1);
    expect(isHandle(h.handleOf(a, h.player('p')))).toBe(true);
    expect(isHandle(h.handleOf(a, h.player('o')))).toBe(true);
    expect(cop.playerInfos()).toEqual([]);
    expect(other.playerInfos()).toEqual([]);
    h.shard.onDisconnect(b);
    // Die Figur ohne Verbindung bleibt sichtbar, bis die Reconnect-Frist abläuft.
    h.ticks(3, all);
    expect(h.seen(a, h.player('b'))).toBeDefined();
    h.ticks(60, all);
    expect(a.lastSnapshot()!.entities).toHaveLength(2);
    // Stammdaten kommen nur einmal, nach einem Wiedereintritt als neue Figur erneut.
    expect(a.playerInfos()).toHaveLength(1);
    b = h.join('b', 'Ben', { party: 7 });
    h.ticks(3, all);
    expect(a.playerInfos()).toHaveLength(2);
    expect(a.lastSnapshot()!.entities).toHaveLength(3);
    expect(b.playerInfos()).toEqual([{ type: 'playerInfo', id: 1, name: 'Anna' }]);
  });

  it('überträgt nur, was die Sichtbarkeit erlaubt (Fog-of-War)', async () => {
    h.dispose();
    h = await createHarness({ visible: (_viewer, target) => target.name !== 'Versteckt' });
    const viewer = h.join('v', 'Sucher');
    const hidden = h.join('x', 'Versteckt');
    const visible = h.join('y', 'Sichtbar');
    h.ticks(6, () => {
      h.input(viewer);
      h.input(hidden);
      h.input(visible);
    });
    const ids = viewer.lastSnapshot()!.entities.map((entity) => entity.id);
    expect(ids).toEqual([h.handleOf(viewer, h.player('y'))]);
    expect(h.handleOf(viewer, h.player('x'))).toBe(0);
    expect(h.seen(viewer, h.player('x'))).toBeUndefined();
    // Der Versteckte selbst sieht beide anderen.
    expect(hidden.lastSnapshot()!.entities).toHaveLength(2);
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
    // Ein neues Konto bekommt eine neue Figur, nichts wird übernommen.
    expect(police.welcome()!.resumed).toBe(false);
  });

  it('zeigt anderen die Seite nur am Aussehen, nie als Datenfeld in den Stammdaten', () => {
    const robber = h.join('r', 'Rita');
    const cop = h.join('p', 'Paul', { side: 'police' });
    h.ticks(6, () => {
      h.input(robber);
      h.input(cop);
    });
    // Fremde haben gar keine Stammdaten.
    expect(robber.playerInfos()).toEqual([]);
    expect(cop.playerInfos()).toEqual([]);
    // Dass Paul Polizist ist, sieht man an seiner Uniform (Outfit ab 32).
    expect(isPoliceOutfit(robber.lastSnapshot()!.entities[0]!.outfit)).toBe(true);
    expect(isPoliceOutfit(cop.lastSnapshot()!.entities[0]!.outfit)).toBe(false);
    expect(Object.keys(unpackLook(robber.lastSnapshot()!.entities[0]!.look))).not.toContain(
      'faction',
    );
    // Außerhalb von Welcome (eigene Seite) und look steht die Seite in keiner Nachricht.
    for (const message of [...robber.sent, ...cop.sent]) {
      if (message.type !== 'welcome') expect(message).not.toHaveProperty('faction');
    }
  });

  it('lässt Crew und Polizei getrennt an den Spawns ihrer Seite einsteigen', () => {
    const level = h.world.level;
    const at = (side: 'crew' | 'police', n: number) => {
      const spawns = level.spawns.filter((spawn) => spawn.side === side);
      const spawn = spawns[n % spawns.length]!;
      return { x: spawn.position[0], z: spawn.position[2], yaw: spawn.yaw };
    };
    const place = (conn: FakeConnection) => {
      const welcome = conn.welcome()!;
      return { x: welcome.state.x, z: welcome.state.z, yaw: welcome.yaw };
    };
    const near = (actual: { x: number; z: number; yaw: number }, expected: typeof actual): void => {
      expect(actual.x).toBeCloseTo(expected.x, 4);
      expect(actual.z).toBeCloseTo(expected.z, 4);
      expect(actual.yaw).toBe(expected.yaw);
    };
    // Abwechselnd anmelden: Jede Seite zählt ihre Spawns für sich durch.
    const crew: FakeConnection[] = [];
    const police: FakeConnection[] = [];
    for (let i = 0; i < 10; i++) {
      crew.push(h.join(`crew-${i}`));
      if (i < 6) police.push(h.join(`police-${i}`, 'Polizei', { side: 'police' }));
    }
    crew.forEach((conn, n) => near(place(conn), at('crew', n)));
    police.forEach((conn, n) => near(place(conn), at('police', n)));
    // Mehr Spieler als Spawns: Es geht bei den Spawns der eigenen Seite von vorn los.
    expect(level.spawns.filter((spawn) => spawn.side === 'crew')).toHaveLength(8);
    expect(level.spawns.filter((spawn) => spawn.side === 'police')).toHaveLength(4);
    near(place(crew[8]!), at('crew', 0));
    near(place(police[4]!), at('police', 0));
    // Niemand steigt am Sammelpunkt der Gegenseite ein: Der liegt über 30 m entfernt.
    for (const conn of crew) expect(Math.hypot(place(conn).x, place(conn).z)).toBeLessThan(5);
    for (const conn of police) expect(Math.hypot(place(conn).x, place(conn).z)).toBeGreaterThan(35);
  });

  it('setzt eine Figur nach dem Sturz in den Abgrund an den Spawn der eigenen Seite zurück', () => {
    const cop = h.join('p', 'Paul', { side: 'police' });
    const spawn = { ...cop.welcome()!.state };
    // Vom Polizei-Spawn im Südosten zur Lücke in der Westwand sprinten (sie reicht von z = -10
    // bis z = 10). Bei z = -5 liegt kein Hindernis im Weg.
    let minY = 0;
    let respawned = false;
    h.ticks(900, () => {
      const state = h.shard.getPlayerByUid('p')!.state;
      const wasFalling = minY < -5;
      minY = Math.min(minY, state.y);
      if (wasFalling && state.y > -1) respawned = true;
      if (respawned) {
        h.input(cop);
      } else if (state.z < -6) {
        // Erst nach Norden bis auf Höhe der Lücke, dann nach Westen.
        h.input(cop, { moveZ: 127, yaw: 0, buttons: Button.Sprint });
      } else {
        h.input(cop, { moveZ: 127, yaw: 49152, buttons: Button.Sprint });
      }
    });
    expect(minY).toBeLessThan(-5);
    expect(respawned).toBe(true);
    const state = h.shard.getPlayerByUid('p')!.state;
    // Wieder am eigenen Spawn (bis auf die Schritte der Eingaben, die noch unterwegs waren),
    // nicht bei der Crew in der Mitte.
    expect(Math.hypot(state.x - spawn.x, state.z - spawn.z)).toBeLessThan(1);
    expect(Math.hypot(state.x, state.z)).toBeGreaterThan(35);
    expect(h.telemetry.count('audit_fail')).toBe(0);
  });

  it('lässt die Seite durch keine Nachricht des Clients ändern', () => {
    const conn = h.join('r', 'Rita');
    h.ticks(30, (tick) => {
      // Seit Protokoll 4 ist die letzte Taschen-ID die höchste gültige Ziel-ID, und a und b
      // einer Aktion sind je Art geprüft. Die einzige Aktion mit freiem Wert ist ChangeOutfit.
      h.input(conn, { buttons: BUTTON_MASK, slot: 3, target: MAX_TARGET, viewDelay: 255 });
      if (tick % 5 === 0) h.action(conn);
      if (tick === 0) h.action(conn, { kind: ActionKind.ChangeOutfit, a: Faction.Police });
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
    // Seit M3: Interagieren mit einem Ziel, das diesem Client nie übertragen wurde, ist der
    // Verstoß target_unknown (docs/design/M3.md 4.6), einmal pro Tastendruck, nicht pro Tick.
    expect(h.telemetry.violations().map((violation) => violation.kind)).toEqual(['target_unknown']);
  });

  it('nimmt die äußersten gültigen Werte an', () => {
    const conn = h.join('1');
    // Seit Protokoll 4 sind Hubschrauber und 0xFC01..0xFFFF kein Ziel: Die höchste gültige
    // Ziel-ID ist die letzte Taschen-ID.
    h.input(conn, {
      tick: h.shard.currentTick + 1,
      buttons: BUTTON_MASK,
      slot: WEAPON_SLOTS - 1,
      target: MAX_TARGET,
      viewDelay: 255,
      pitch: PITCH_LIMIT,
    });
    h.ticks(1);
    expect(h.shard.getPlayerByUid('1')!).toMatchObject({
      buttons: BUTTON_MASK,
      slot: WEAPON_SLOTS - 1,
      target: MAX_TARGET,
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
    // Die Werte sind gültig kodiert. Das geratene Ziel bei gedrücktem Interagieren zählt seit
    // M3 trotzdem genau einmal als target_unknown (docs/design/M3.md 4.6).
    expect(h.telemetry.violations().map((violation) => violation.kind)).toEqual(['target_unknown']);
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
    h.ticks(DEFAULT_LIMITS.earlyGraceTicks + 10, () => h.input(conn, { slot: 1, target: 5 }));
    // (5 und 999 sind der Form nach gültige Ziele: ein Team-Platz und ein Handle.)
    // Zu weit in der Zukunft: verfällt und zählt als Verstoß.
    const tooEarly = h.shard.currentTick + 100;
    h.input(conn, { tick: tooEarly, buttons: Button.Fire, slot: 3, target: 999 });
    expect(h.telemetry.violations('input_early')).toHaveLength(1);
    // Die beiden Eingaben davor liegen noch beim Server und gelten wie gehabt.
    h.ticks(2);
    expect(h.shard.getPlayerByUid('1')!).toMatchObject({ buttons: 0, slot: 1, target: 5 });
    // Auch wenn der Tick der abgelehnten Eingabe gekommen ist, gilt nichts von ihr.
    for (let i = 0; i < 105; i++) {
      h.ticks(1);
      const player = h.shard.getPlayerByUid('1')!;
      expect(player.buttons).toBe(0);
      expect(player.slot).toBe(1);
      expect(player.target).not.toBe(999);
    }
    expect(h.shard.currentTick).toBeGreaterThan(tooEarly);
    expect(h.shard.getPlayerByUid('1')!.lastAppliedTick).toBeLessThan(tooEarly);
  });
});

describe('Snapshot Version 3', () => {
  it('schickt den eigenen Zustand mit Startwerten, Spawn-Schutz und dem gewählten Slot', () => {
    const conn = h.join('1');
    h.ticks(6, () => h.input(conn, { slot: 2, buttons: Button.Fire }));
    // Leben, Status und Spawn-Schutz kommen aus lifecycle, Heat aus heat, Slot und Munition
    // aus combat. Slot 2 der Crew ist die Schrotflinte. Nach dem Wechsel dauert das Ziehen
    // 12 Ticks: Kein Schuss in 6 Ticks, also bleibt auch der Spawn-Schutz.
    expect(conn.lastSnapshot()!.self).toEqual({
      state: h.shard.getPlayerByUid('1')!.state,
      health: 100,
      status: PlayerStatus.Alive,
      statusTicks: 0,
      heat: 0,
      slot: 2,
      ammo: 6,
      reserve: 24,
      burst: 0,
      flags: SelfFlag.Protected,
      activity: Activity.None,
      activityLeft: 0,
      activityTarget: 0,
      hideSpot: 0,
      hidePhase: HidePhase.None,
      // Seit M4: keine Beute, keine Extraction, keine Ladungen.
      carry: emptyCarry(),
      extract: emptyExtract(),
      charges: 0,
      // Seit M5: zu Fuß, ohne Fahrzeug und ohne Polizei-Anzeige.
      seat: emptySeat(),
      drive: emptyDrive(),
      police: emptyPolice(),
    });
  });

  it('zeigt anderen Blickwinkel, Bodenkontakt, Status und Aussehen, aber keinen Slot außerhalb der Ladung', () => {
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
    const policeLoadout = LOADOUTS.police;
    // Slot 3 gibt es in der Ladung der Polizei nicht. Andere sehen die Waffe, die der Server
    // führt, nicht den Wunsch aus der Eingabe.
    const look = packLook({
      weapon: policeLoadout[0]!,
      outfit: defaultOutfit('police'),
      loot: 0,
      hot: false,
      heat: 0,
    });
    expect(seen()).toEqual({
      id: h.handleOf(viewer, player),
      // Positionen fremder Figuren kommen in 1/64 m an.
      x: quantizePos(player.state.x) / POS_UNIT,
      y: quantizePos(player.state.y) / POS_UNIT,
      z: quantizePos(player.state.z) / POS_UNIT,
      // Der Blick horizontal kommt in 256 Schritten an, vertikal in 16 Stufen.
      yaw: 1280,
      pitch: PITCH_LIMIT,
      flags: EntityFlag.Grounded,
      tier: 0,
      status: PlayerStatus.Alive,
      look,
      weapon: policeLoadout[0]!,
      outfit: defaultOutfit('police'),
      heat: 0,
      activity: Activity.None,
      left: 0,
    });
    expect(Math.abs(seen().x - player.state.x)).toBeLessThanOrEqual(1 / 128);

    run(6, { pitch: -PITCH_LIMIT, slot: 0 });
    expect(seen().pitch).toBe(-PITCH_LIMIT);
    expect(seen().weapon).toBe(policeLoadout[0]);
    run(6, { pitch: 4000, slot: 1 });
    // 4000 Einheiten (22°) liegen zwischen den Stufen 1/7 und 2/7 von 88°, näher an 2/7.
    expect(seen().pitch).toBe(unpackPose(packPose(4000, 0, 0)).pitch);
    expect(seen().pitch).toBe(Math.round((2 * PITCH_LIMIT) / 7));
    expect(seen().weapon).toBe(policeLoadout[1]);
    // Die Seite steht in keinem Feld: nur das Outfit zeigt die Uniform.
    expect(isPoliceOutfit(seen().outfit)).toBe(true);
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
    // Sichtbar sind nur "am Boden" oder nichts. Zielen zeigt nur die Taste Aim.
    expect([...flags].sort()).toEqual([0, EntityFlag.Grounded]);
    expect(airborne).toBeGreaterThan(5);
  });

  it('schickt bei gehaltenem Abzug der Pistole genau einen Schuss an Schützen und Zeugen', () => {
    const a = h.join('a');
    const b = h.join('b');
    h.ticks(30, () => {
      h.input(a, { buttons: Button.Fire });
      h.input(b);
    });
    // Halbautomatisch: Ein gehaltener Abzug schießt einmal, nicht 30-mal.
    const own = a.events().flatMap((message) => message.events);
    const witnessed = b.events().flatMap((message) => message.events);
    expect(own).toHaveLength(1);
    // Im eigenen Ereignis steht die eigene Figur als ID_SELF, nie mit ihrer Shard-ID.
    expect(own[0]).toMatchObject({ type: EventType.Shot, shooter: ID_SELF });
    // Der Zeuge sieht denselben Schuss, mit seinem Handle für den Schützen. Gleiche Seite: kein
    // Treffer-Ereignis, kein Schaden.
    expect(witnessed).toEqual([{ ...own[0], shooter: h.handleOf(b, h.player('a')) }]);
  });
});

describe('Aktionen', () => {
  it('beantwortet eine gültige Aktion mit einem ActionResult und trennt nicht', () => {
    const conn = h.join('1');
    h.ticks(3, () => h.input(conn));
    const first = h.action(conn);
    // Seit Protokoll 4 müssen a und b bei Respawn 0 sein (sonst Protokollfehler, siehe
    // "trennt bei Parametern außerhalb ihrer Art" in shard-m4.test.ts).
    const second = h.action(conn, { requestId: 65535 });
    expect(first).toBe(1);
    // Respawn ist nur für eine tote Figur erlaubt: Die Antwort nennt den falschen Zustand.
    expect(conn.actionResults()).toEqual([
      { type: 'actionResult', requestId: 1, code: ActionError.InvalidState },
      { type: 'actionResult', requestId: 65535, code: ActionError.InvalidState },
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
    for (let i = 0; i < 10; i++) h.action(conn, { requestId: 100 + i });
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

describe('Telemetrie tick_share und npc_shadow (docs/design/M5.md 4.11)', () => {
  it('drainStats enthält tick_share: Summe und längster Tick je System, dahinter net', () => {
    const a = h.join('a');
    // Ein System mit messbarer Arbeit: Die Zeit muss bei genau diesem Namen landen.
    const cameras = h.world.systems.find((system) => system.name === 'cameras')!;
    const original = cameras.tick?.bind(cameras);
    cameras.tick = (tick: number): void => {
      const until = performance.now() + 0.2;
      while (performance.now() < until) {
        // Warten: 0,2 ms je Tick.
      }
      original?.(tick);
    };
    h.ticks(20, () => h.input(a));
    const stats = h.shard.drainStats();
    const share = stats.tickShare;
    expect(share.ticks).toBe(20);
    const names = new Set([...h.world.systems.map((system) => system.name), 'net']);
    for (const [name, row] of Object.entries(share.systems)) {
      expect(names.has(name)).toBe(true);
      // Auf µs gerundet: Summe und Höchstwert dürfen je Tick um eine halbe µs abweichen.
      const rounding = 0.0005 * share.ticks + 0.001;
      expect(row.maxMs).toBeGreaterThanOrEqual(0);
      expect(row.sumMs + 0.001).toBeGreaterThanOrEqual(row.maxMs);
      expect(row.sumMs).toBeLessThanOrEqual(row.maxMs * share.ticks + rounding);
    }
    expect(share.systems.cameras!.sumMs).toBeGreaterThanOrEqual(20 * 0.2);
    expect(share.systems.cameras!.maxMs).toBeGreaterThanOrEqual(0.2);
    expect(share.systems.movement).toBeDefined();
    expect(share.systems.net).toBeDefined();
    // Nur Systemnamen und Zahlen, keine Spieler: Die Zeile ist unabhängig von Konten.
    expect(JSON.stringify(stats.tickShare)).not.toContain('"a"');
    // Abholen setzt zurück.
    const again = h.shard.drainStats().tickShare;
    expect(again).toEqual({ ticks: 0, systems: {} });
  });

  it('npc_shadow ohne Port Solano: leere Zeile, keine Ausnahme', () => {
    h.ticks(5);
    expect(h.shard.drainStats().npcShadow).toEqual({
      vehicle: { count: 0, active: 0, ended: 0, ticksSum: 0, ticksMax: 0, rejected: 0 },
      pedestrian: { count: 0, active: 0, ended: 0, ticksSum: 0, ticksMax: 0, rejected: 0 },
    });
  });
});
