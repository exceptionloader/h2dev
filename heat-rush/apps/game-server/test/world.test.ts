import { GRAYBOX_LEVEL } from '@heatrush/content';
import {
  ActionError,
  EventType,
  Faction,
  KickReason,
  MAX_EVENTS_PER_MESSAGE,
  type ServerEvent,
} from '@heatrush/protocol';
import { SimWorld } from '@heatrush/sim';
import { afterEach, describe, expect, it } from 'vitest';
import {
  CryptoRandom,
  DEFAULT_LIMITS,
  LifecycleSystem,
  MAX_PENDING_EVENTS,
  SeededRandom,
  Shard,
  type LeaveReason,
  type Player,
  type System,
  type World,
} from '../src/index';
import { SECRET, createHarness, type FakeConnection, type Harness } from './helpers';

let h: Harness;

afterEach(() => h?.dispose());

/** Zeichnet auf, wann und wie die Welt ein System aufruft. */
class ProbeSystem implements System {
  readonly name = 'probe';
  readonly calls: string[] = [];
  world: World | null = null;
  onTick: ((tick: number) => void) | null = null;

  init(world: World): void {
    this.world = world;
    this.calls.push('init');
  }

  onJoin(player: Player, resumed: boolean): void {
    this.calls.push(`join ${player.uid} ${resumed}`);
  }

  onLeave(player: Player, reason: LeaveReason): void {
    this.calls.push(`leave ${player.uid} ${reason}`);
  }

  onRespawn(player: Player): void {
    this.calls.push(`respawn ${player.uid}`);
  }

  tick(tick: number): void {
    this.onTick?.(tick);
  }
}

const died = (victim: number): ServerEvent => ({ type: EventType.Died, victim });
const received = (conn: FakeConnection): ServerEvent[] =>
  conn.events().flatMap((message) => message.events);

describe('Zufall', () => {
  it('liefert mit festem Startwert immer dieselbe Folge, mit anderem eine andere', () => {
    const a = new SeededRandom(42);
    const b = new SeededRandom(42);
    const c = new SeededRandom(43);
    const seqA = Array.from({ length: 50 }, () => a.next());
    expect(Array.from({ length: 50 }, () => b.next())).toEqual(seqA);
    expect(Array.from({ length: 50 }, () => c.next())).not.toEqual(seqA);
  });

  it('bleibt in [0, 1) und int in [0, max), auch kryptografisch', () => {
    for (const random of [new SeededRandom(7), new CryptoRandom()]) {
      const counts = new Array<number>(6).fill(0);
      for (let i = 0; i < 6000; i++) {
        const value = random.next();
        expect(value).toBeGreaterThanOrEqual(0);
        expect(value).toBeLessThan(1);
        counts[random.int(6)]!++;
      }
      // Grob gleichverteilt: jede Zahl etwa 1000-mal.
      for (const count of counts) expect(count).toBeGreaterThan(800);
      expect(() => random.int(0)).toThrow(RangeError);
      expect(() => random.int(2.5)).toThrow(RangeError);
    }
  });
});

describe('Welt und Systeme', () => {
  it('ruft init einmal mit der Welt auf und lässt Systeme einander finden', async () => {
    const probe = new ProbeSystem();
    h = await createHarness({ extraSystems: [probe] });
    expect(probe.calls).toEqual(['init']);
    expect(probe.world).toBe(h.world);
    expect(h.system<ProbeSystem>('probe')).toBe(probe);
    expect(h.system('lifecycle')).toBeInstanceOf(LifecycleSystem);
    expect(h.world.systems.map((system) => system.name)).toEqual([
      'movement',
      'lifecycle',
      'wanted',
      'combat',
      'arrest',
      'probe',
    ]);
    expect(() => h.world.system('gibt-es-nicht')).toThrow();
    expect(h.world.findSystem('gibt-es-nicht')).toBeUndefined();
  });

  it('lehnt doppelte Systemnamen und doppelt vergebene Aktionen ab', async () => {
    const sim = await SimWorld.create(GRAYBOX_LEVEL);
    const options = { sim, sessionSecret: SECRET, maxPlayers: 4 };
    expect(() => new Shard({ ...options, extraSystems: [new LifecycleSystem()] })).toThrow();
    const thief: System = { name: 'dieb', actions: [1] as const };
    expect(() => new Shard({ ...options, extraSystems: [thief] })).toThrow(/Aktion/);
    sim.dispose();
    h = await createHarness();
  });

  it('läuft jeden Tick nach movement und lifecycle und sieht die Eingabe dieses Ticks', async () => {
    const probe = new ProbeSystem();
    h = await createHarness({ extraSystems: [probe] });
    const conn = h.join('1');
    const seen: [number, number, boolean][] = [];
    probe.onTick = (tick) => {
      const player = h.player('1');
      seen.push([tick, player.input.moveZ, player.input.fresh]);
    };
    const tick = h.shard.currentTick + 2;
    h.input(conn, { tick, moveZ: 99 });
    h.ticks(3);
    expect(seen).toEqual([
      [tick - 1, 0, false],
      [tick, 99, true],
      [tick + 1, 99, false],
    ]);
  });

  it('meldet Eintritt, Reconnect und Austritt mit Grund', async () => {
    const probe = new ProbeSystem();
    h = await createHarness({ extraSystems: [probe], limits: { reconnectHoldTicks: 10 } });
    const a = h.join('a');
    h.disconnect(a);
    h.join('a');
    const b = h.join('b');
    h.disconnect(b);
    h.ticks(10);
    const c = h.join('c');
    h.shard.onMessage(c, new TextEncoder().encode('x'), false);
    h.shard.shutdown();
    expect(probe.calls).toEqual([
      'init',
      'join a false',
      'join a true',
      'join b false',
      'leave b expired',
      'join c false',
      'leave c kicked',
      'leave a shutdown',
    ]);
    expect(h.shard.playerCount).toBe(0);
  });
});

describe('Ereignisse (ARCHITECTURE.md 2.4)', () => {
  it('verteilt an einen Spieler, an eine Seite und an alle', async () => {
    h = await createHarness();
    const a = h.join('a');
    const b = h.join('b');
    const p = h.join('p', 'Paul', { side: 'police' });
    const [idA, idB, idP] = [a, b, p].map((conn) => conn.welcome()!.playerId) as [
      number,
      number,
      number,
    ];
    h.world.emit({ event: died(1), to: { kind: 'player', id: idB } });
    h.world.emit({ event: died(2), to: { kind: 'faction', faction: Faction.Police } });
    h.world.emit({ event: died(3), to: { kind: 'faction', faction: Faction.Crew } });
    h.world.emit({ event: died(4), to: { kind: 'all' } });
    h.ticks(1, () => [a, b, p].forEach((conn) => h.input(conn)));
    expect(received(a)).toEqual([died(3), died(4)]);
    expect(received(b)).toEqual([died(1), died(3), died(4)]);
    expect(received(p)).toEqual([died(2), died(4)]);
    // Ein Paket pro Client und Tick, mit dem Tick, in dem verteilt wurde.
    for (const conn of [a, b, p]) {
      expect(conn.events()).toHaveLength(1);
      expect(conn.events()[0]!.tick).toBe(h.shard.currentTick);
    }
    expect(new Set([idA, idB, idP]).size).toBe(3);
  });

  it('gibt Ereignisse an Zeugen nur, wem die Figur auch im Snapshot übertragen wird', async () => {
    h = await createHarness({
      interest: {
        isRelevant: (viewer, target) => !(viewer.name === 'Blind' && target.name === 'X'),
      },
    });
    const x = h.join('x', 'X');
    const seer = h.join('s', 'Seher');
    const blind = h.join('b', 'Blind');
    const idX = x.welcome()!.playerId;
    h.world.emit({ event: died(idX), to: { kind: 'witnesses', of: [idX] } });
    h.ticks(1, () => [x, seer, blind].forEach((conn) => h.input(conn)));
    expect(received(seer)).toEqual([died(idX)]);
    // Wer X nicht übertragen bekommt, erfährt auch nichts von ihm (Fog-of-War gilt mit).
    expect(received(blind)).toEqual([]);
    expect(blind.lastSnapshot()!.entities.map((entity) => entity.id)).not.toContain(idX);
    // Eine Figur ist nie Zeuge ihrer selbst.
    expect(received(x)).toEqual([]);
    // Mehrere Figuren: Es reicht, eine davon zu sehen.
    const idSeer = seer.welcome()!.playerId;
    h.world.emit({ event: died(idX), to: { kind: 'witnesses', of: [idX, idSeer] } });
    h.ticks(1, () => [x, seer, blind].forEach((conn) => h.input(conn)));
    expect(received(blind)).toEqual([died(idX)]);
  });

  it('sendet höchstens 32 Ereignisse pro Client und Tick, ältere zuerst, und zählt den Rest', async () => {
    h = await createHarness();
    const conn = h.join('a');
    for (let i = 0; i < 40; i++) h.world.emit({ event: died(i), to: { kind: 'all' } });
    h.ticks(1, () => h.input(conn));
    expect(received(conn)).toEqual(
      Array.from({ length: MAX_EVENTS_PER_MESSAGE }, (_, i) => died(i)),
    );
    expect(h.player('a').droppedEvents).toBe(40 - MAX_EVENTS_PER_MESSAGE);
    expect(h.telemetry.events).toContainEqual(
      expect.objectContaining({ type: 'events_dropped', clients: 1, count: 8 }),
    );
    // Der Rest kommt auch im nächsten Tick nicht nach.
    h.ticks(1, () => h.input(conn));
    expect(conn.events()).toHaveLength(1);
  });

  it('schreibt für verworfene Ereignisse eine Telemetrie-Zeile pro Tick für den ganzen Shard, nicht eine pro Client', async () => {
    // Sonst flutet ein großes Gefecht (oder ein Griefer, der eines anzettelt) das Protokoll:
    // 80 Zeugen ergäben 80 Zeilen pro Tick.
    h = await createHarness();
    const conns = Array.from({ length: 12 }, (_, i) => h.join(`w-${i}`));
    h.ticks(2, () => conns.forEach((conn) => h.input(conn)));
    const lines = () => h.telemetry.events.filter((event) => event.type === 'events_dropped');
    for (let round = 0; round < 3; round++) {
      for (let i = 0; i < 40; i++) h.world.emit({ event: died(i), to: { kind: 'all' } });
      h.ticks(1, () => conns.forEach((conn) => h.input(conn)));
      expect(lines()).toHaveLength(round + 1);
      expect(lines().at(-1)).toEqual({
        type: 'events_dropped',
        tick: h.world.tick,
        clients: 12,
        count: 12 * (40 - MAX_EVENTS_PER_MESSAGE),
      });
    }
    // Pro Spieler wird weiter gezählt.
    for (let i = 0; i < 12; i++) {
      expect(h.player(`w-${i}`).droppedEvents).toBe(3 * (40 - MAX_EVENTS_PER_MESSAGE));
    }
    // Ein Tick ohne Verluste schreibt nichts, und nichts wird in den nächsten Tick mitgezählt.
    h.world.emit({ event: died(1), to: { kind: 'all' } });
    h.ticks(2, () => conns.forEach((conn) => h.input(conn)));
    expect(lines()).toHaveLength(3);
  });

  it('begrenzt den Ereignis-Ausgang der Welt gegen ein System, das in einer Schleife sendet', async () => {
    h = await createHarness();
    for (let i = 0; i < MAX_PENDING_EVENTS + 5; i++) {
      h.world.emit({ event: died(1), to: { kind: 'all' } });
    }
    expect(h.world.droppedEvents).toBe(5);
    h.ticks(1);
    expect(h.world.drainEvents()).toHaveLength(0);
  });

  it('schickt einem Client ohne Bestätigungen und einer Figur ohne Verbindung nichts', async () => {
    h = await createHarness();
    const silent = h.join('s');
    const gone = h.join('g');
    h.disconnect(gone);
    h.ticks(DEFAULT_LIMITS.ackPauseTicks + 2, () => h.input(silent, { ackTick: 0 }));
    const before = silent.sent.length;
    h.world.emit({ event: died(1), to: { kind: 'all' } });
    h.ticks(1, () => h.input(silent, { ackTick: 0 }));
    expect(silent.sent.length).toBe(before);
    expect(gone.events()).toHaveLength(0);
  });
});

describe('Aktionen', () => {
  it('beantwortet höchstens 10 Aktionen am Stück und danach 5 pro Sekunde', async () => {
    h = await createHarness();
    const conn = h.join('1');
    for (let i = 0; i < 15; i++) h.action(conn);
    // Was über dem Budget liegt, verfällt ohne Antwort und zählt als (kleiner) Verstoß.
    expect(conn.actionResults()).toHaveLength(10);
    expect(conn.actionResults().every((result) => result.code === ActionError.InvalidState)).toBe(
      true,
    );
    expect(h.player('1').droppedActions).toBe(5);
    expect(h.player('1').rejectedActions).toBe(10);
    expect(h.telemetry.violations('rate_limit')).toHaveLength(5);
    expect(h.telemetry.violations('rate_limit')[0]!.detail).toBe('action');
    expect(conn.closed).toBe(false);
    h.ticks(30, () => h.input(conn));
    for (let i = 0; i < 10; i++) h.action(conn);
    expect(conn.actionResults()).toHaveLength(15);
  });

  it('trennt bei einer Flut von Aktionen, auch wenn das gemeinsame Budget noch reicht', async () => {
    h = await createHarness();
    const conn = h.join('1');
    h.ticks(10, () => h.input(conn));
    for (let i = 0; i < 100 && !conn.closed; i++) h.action(conn);
    expect(conn.kick()?.reason).toBe(KickReason.Violation);
    expect(conn.actionResults()).toHaveLength(DEFAULT_LIMITS.actionBucketCapacity);
    expect(h.telemetry.violations('rate_limit')).toHaveLength(DEFAULT_LIMITS.violationKickScore);
    // Ein Rauswurf wegen Verstoß nimmt die Figur sofort aus der Welt.
    expect(h.shard.playerCount).toBe(0);
  });
});
