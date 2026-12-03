import {
  Button,
  EntityField,
  Faction,
  KickReason,
  MOVE_AXIS_MAX,
  PlayerStatus,
} from '@heatrush/protocol';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { DEFAULT_LIMITS, MAX_HEALTH, type LifecycleSystem } from '../src/index';
import { createHarness, type Harness } from './helpers';

let h: Harness;

beforeEach(async () => {
  h = await createHarness();
});

afterEach(() => h.dispose());

const HOLD = DEFAULT_LIMITS.reconnectHoldTicks;
const sprint = { moveZ: MOVE_AXIS_MAX, yaw: 16384, buttons: Button.Sprint };

describe('Reconnect (M2.md 3.1)', () => {
  it('lässt die Figur nach einem Abbruch 60 Sekunden still und angreifbar in der Welt', () => {
    const runner = h.join('1');
    const viewer = h.join('2');
    h.ticks(30, () => {
      h.input(runner, sprint);
      h.input(viewer);
    });
    const player = h.player('1');
    h.disconnect(runner);
    expect(player.connected).toBe(false);
    expect(h.telemetry.events).toContainEqual(
      expect.objectContaining({ type: 'disconnect', uid: '1', reason: 'disconnect' }),
    );
    // Nur noch der Bremsweg, keine Wiederholung der letzten Eingabe.
    h.ticks(20, () => h.input(viewer));
    const standing = { ...player.state };
    h.ticks(60, () => h.input(viewer));
    expect(player.state.x).toBeCloseTo(standing.x, 6);
    expect(player.state.z).toBeCloseTo(standing.z, 6);
    expect(player.input).toMatchObject({ moveX: 0, moveZ: 0, buttons: 0, fresh: false });
    // Andere sehen die Figur weiter, und sie nimmt Schaden: Niemand flieht per Disconnect.
    expect(viewer.lastSnapshot()!.entities.map((entity) => entity.id)).toEqual([
      h.handleOf(viewer, player),
    ]);
    const life = h.system<LifecycleSystem>('lifecycle');
    life.breakProtection(player);
    expect(life.applyDamage(player, 30, h.player('2')).applied).toBe(30);
    // Bis zum Ende der Frist bleibt sie, dann verlässt sie die Welt.
    h.ticks(HOLD - 81, () => h.input(viewer));
    expect(h.shard.getPlayerByUid('1')).toBe(player);
    h.ticks(1, () => h.input(viewer));
    expect(h.shard.getPlayerByUid('1')).toBeUndefined();
    expect(h.shard.playerCount).toBe(1);
    expect(viewer.lastSnapshot()!.entities).toHaveLength(0);
    expect(h.telemetry.events).toContainEqual(
      expect.objectContaining({ type: 'leave', uid: '1', reason: 'reconnect_expired' }),
    );
  });

  it('übergibt die Figur einer Neuanmeldung in der Frist, ohne neuen Spawn', () => {
    const first = h.join('1');
    const viewer = h.join('2');
    h.ticks(45, () => {
      h.input(first, sprint);
      h.input(viewer);
    });
    const player = h.player('1');
    const life = h.system<LifecycleSystem>('lifecycle');
    life.breakProtection(player);
    life.applyDamage(player, 35, null);
    h.disconnect(first);
    h.ticks(300, () => h.input(viewer));
    const infosBefore = viewer.playerInfos().length;
    const handleBefore = h.handleOf(viewer, player);

    const second = h.join('1');
    const welcome = second.welcome()!;
    expect(welcome.resumed).toBe(true);
    expect(welcome.playerId).toBe(player.id);
    expect(welcome.state).toEqual(player.state);
    expect(welcome.state.x).toBeGreaterThan(5);
    expect(h.shard.getPlayerByUid('1')).toBe(player);
    expect(h.shard.playerCount).toBe(2);
    expect(h.telemetry.events).toContainEqual(
      expect.objectContaining({ type: 'join', uid: '1', resumed: true }),
    );
    // Leben und Status bleiben, wie sie waren.
    expect(player.comp.life.health).toBe(MAX_HEALTH - 35);
    h.ticks(5, () => {
      h.input(second, sprint);
      h.input(viewer);
    });
    // Die neue Verbindung steuert die Figur und bekommt die anderen Figuren neu, als volle
    // Datensätze: Ihr Client hält noch nichts. Fremde haben dabei keine Stammdaten.
    expect(player.lastAppliedTick).toBe(h.shard.currentTick);
    expect(second.snapshots()[0]!.raw.entities.map((record) => record.mask)).toEqual([
      EntityField.Full,
    ]);
    expect(second.lastSnapshot()!.entities).toHaveLength(1);
    expect(second.playerInfos()).toEqual([]);
    expect(second.lastSnapshot()!.self.health).toBe(MAX_HEALTH - 35);
    // Für die anderen ist es dieselbe Figur unter demselben Handle: keine neuen Stammdaten.
    expect(viewer.playerInfos()).toHaveLength(infosBefore);
    expect(h.handleOf(viewer, player)).toBe(handleBefore);
  });

  it('übergibt auch eine tote Figur tot: Neu anmelden ist kein Respawn', () => {
    const first = h.join('1');
    const player = h.player('1');
    const life = h.system<LifecycleSystem>('lifecycle');
    life.breakProtection(player);
    life.applyDamage(player, MAX_HEALTH, null);
    h.ticks(100, () => h.input(first));
    h.disconnect(first);
    h.ticks(100);
    const second = h.join('1');
    expect(second.welcome()!.resumed).toBe(true);
    h.ticks(1, () => h.input(second));
    expect(second.lastSnapshot()!.self).toMatchObject({
      status: PlayerStatus.Dead,
      statusTicks: 1800 - 201,
    });
  });

  it('ersetzt bei einer zweiten Anmeldung die offene Verbindung und übernimmt die Figur', () => {
    const first = h.join('1');
    h.ticks(30, () => h.input(first, sprint));
    const player = h.player('1');
    const second = h.join('1');
    expect(first.kick()?.reason).toBe(KickReason.Replaced);
    expect(first.closed).toBe(true);
    expect(second.welcome()).toMatchObject({ resumed: true, playerId: player.id });
    expect(h.shard.playerCount).toBe(1);
    expect(h.shard.connectedCount).toBe(1);
    // Die alte Verbindung steuert nichts mehr.
    const before = { ...player.state };
    h.ticks(30, () => {
      h.input(first, sprint);
      h.input(second);
    });
    expect(player.lastAppliedTick).toBe(h.shard.currentTick);
    expect(Math.hypot(player.state.x - before.x, player.state.z - before.z)).toBeLessThan(0.6);
  });

  it('nimmt eine Figur nach einem Rauswurf wegen Verstoß sofort aus der Welt', () => {
    const cheater = h.join('1');
    const viewer = h.join('2');
    h.ticks(5, () => {
      h.input(cheater);
      h.input(viewer);
    });
    const oldId = h.player('1').id;
    h.shard.onMessage(cheater, new Uint8Array([0x7f]), true);
    expect(cheater.kick()?.reason).toBe(KickReason.ProtocolError);
    expect(h.shard.getPlayerByUid('1')).toBeUndefined();
    expect(h.telemetry.events).toContainEqual(
      expect.objectContaining({ type: 'leave', uid: '1', reason: 'malformed' }),
    );
    h.ticks(1, () => h.input(viewer));
    expect(viewer.lastSnapshot()!.entities).toHaveLength(0);
    // Wer neu kommt, bekommt eine neue Figur.
    const again = h.join('1');
    expect(again.welcome()!.resumed).toBe(false);
    expect(again.welcome()!.playerId).not.toBe(oldId);
  });

  it('behandelt eine Zeitüberschreitung wie einen Abbruch: Die Figur bleibt stehen', async () => {
    h.dispose();
    h = await createHarness({ limits: { ackKickTicks: 1e9 } });
    const conn = h.join('1');
    h.ticks(DEFAULT_LIMITS.inputTimeoutTicks + 2);
    expect(conn.kick()?.reason).toBe(KickReason.Timeout);
    expect(h.player('1').connected).toBe(false);
    const again = h.join('1');
    expect(again.welcome()!.resumed).toBe(true);
  });

  it('wechselt durch eine Neuanmeldung mit einem Ticket der anderen Seite nicht die Seite', () => {
    const robber = h.join('1', 'Rita');
    const player = h.player('1');
    h.disconnect(robber);
    // Angriff: Der gesuchte Räuber meldet sich als Polizist an, um seiner Figur zu entkommen.
    const cop = h.join('1', 'Rita', { side: 'police' });
    expect(cop.welcome()).toMatchObject({ resumed: true, faction: Faction.Crew });
    expect(h.player('1')).toBe(player);
    expect(player.faction).toBe(Faction.Crew);
  });

  it('setzt Verstoß-Punkte durch eine Neuanmeldung nicht zurück', () => {
    const conn = h.join('1');
    h.ticks(5, () => h.input(conn));
    // Fünf Wiederholungen ergeben 25 Punkte, die Grenze liegt bei 30.
    for (let i = 0; i < 5; i++) h.input(conn, { tick: 1 });
    expect(conn.closed).toBe(false);
    const fresh = h.join('1');
    expect(conn.kick()?.reason).toBe(KickReason.Replaced);
    h.ticks(5, () => h.input(fresh));
    // Zwei weitere Wiederholungen (10 Punkte) reichen jetzt, wo sie bei einem neuen Konto
    // folgenlos blieben.
    const clean = h.join('2');
    h.ticks(5, () => h.input(clean));
    for (const conn of [fresh, clean]) {
      h.input(conn, { tick: 1 });
      h.input(conn, { tick: 1 });
    }
    expect(fresh.kick()?.reason).toBe(KickReason.Violation);
    expect(clean.closed).toBe(false);
  });

  it('zählt Figuren ohne Verbindung beim Platz im Shard mit, lässt ihr Konto aber zurück', async () => {
    h.dispose();
    h = await createHarness({ maxPlayers: 2 });
    const a = h.join('a');
    h.join('b');
    h.disconnect(a);
    expect(h.join('c').kick()?.reason).toBe(KickReason.ServerFull);
    expect(h.join('a').welcome()!.resumed).toBe(true);
  });

  it('räumt beim Herunterfahren auch Figuren ohne Verbindung ab', () => {
    const a = h.join('a');
    h.join('b');
    h.disconnect(a);
    h.shard.shutdown();
    expect(h.shard.playerCount).toBe(0);
    expect(h.telemetry.events.filter((event) => event.type === 'leave')).toHaveLength(2);
  });

  it('zählt bei einem ehrlichen Client keine rückwärts laufende Bestätigung, auch nicht nach Reconnect und zweiter Anmeldung', () => {
    const first = h.join('1');
    h.ticks(60, () => h.input(first));
    const player = h.player('1');
    expect(player.lastAckedTick).toBeGreaterThan(50);
    h.disconnect(first);
    h.ticks(30);
    // Die neue Verbindung kennt noch keinen Snapshot: Ihre ersten Frames bestätigen Tick 0,
    // weit unter der letzten Bestätigung der alten Verbindung.
    const second = h.join('1');
    expect(second.lastSnapshot()).toBeUndefined();
    h.ticks(60, () => h.input(second));
    expect(second.welcome()!.resumed).toBe(true);
    // Zweite Anmeldung bei noch offener Verbindung: wieder von vorn.
    const third = h.join('1');
    h.ticks(60, () => h.input(third));
    expect(h.shard.getPlayerByUid('1')).toBe(player);
    expect(player.lastAckedTick).toBeGreaterThan(200);
    expect(player.ackRegressions).toBe(0);
    expect(h.telemetry.violations()).toHaveLength(0);
  });

  it('zählt jede Bestätigung, die hinter eine frühere derselben Verbindung zurückfällt, ohne Verstoß und ohne Trennung', () => {
    const conn = h.join('1');
    h.ticks(40, () => h.input(conn));
    const player = h.player('1');
    const highest = player.lastAckedTick;
    expect(highest).toBeGreaterThan(30);
    expect(player.ackRegressions).toBe(0);
    for (let i = 0; i < 5; i++) h.ticks(1, () => h.input(conn, { ackTick: highest - 6 }));
    expect(player.ackRegressions).toBe(5);
    // Die Buchführung der Verbindung läuft nie zurück, und die Eingabe gilt mit der höchsten
    // Bestätigung: Für den Sicht-Tick zählt, was der Client schon einmal bestätigt hat.
    expect(player.lastAckedTick).toBe(highest);
    expect(player.input.fresh).toBe(true);
    expect(player.input.ackTick).toBe(highest);
    expect(h.telemetry.violations()).toHaveLength(0);
    expect(conn.closed).toBe(false);
    // Danach wieder ehrlich: Es kommt nichts dazu.
    h.ticks(10, () => h.input(conn));
    expect(player.ackRegressions).toBe(5);
  });
});
