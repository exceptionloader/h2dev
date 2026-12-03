import { GRAYBOX_LEVEL } from '@heatrush/content';
import {
  ActionError,
  EventType,
  Faction,
  FeedKind,
  HitZone,
  ID_SELF,
  KickReason,
  MAX_EVENTS_PER_MESSAGE,
  SoundKind,
  SoundRange,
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
/**
 * Eine Meldung ohne Entität und ohne Ort, unterscheidbar an ihrer Nummer. Nur so etwas darf an
 * alle oder an eine ganze Seite gehen. 8 Byte: 32 davon passen in ein Events-Paket.
 */
const note = (n: number): ServerEvent => ({
  type: EventType.Feed,
  kind: FeedKind.Knockout,
  actor: '',
  subject: String(n),
});
const hit: ServerEvent = { type: EventType.HitConfirm, zone: HitZone.Torso, lethal: false };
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
      // Seit M5: der Bewegungsblock in fester Folge, Kollisionen nach dem Schritt aller Beteiligten.
      'vehicles',
      'collisions',
      'traffic',
      'pedestrians',
      // Seit M4: round vor allen Spielsystemen, damit sie im selben Tick die neue Phase sehen.
      'round',
      'lifecycle',
      // Seit M4 heißt wanted heat.
      'heat',
      'cameras',
      'engagement',
      'combat',
      'arrest',
      // Seit M3. interest steht am Ende und hat keinen eigenen Tick: net ruft update().
      'env',
      'interact',
      'hide',
      'objects',
      // Seit M4: der Crime-Loop.
      'crime',
      'loot',
      'extraction',
      'dispatch',
      'bounty',
      // Seit M5: Autodiebstahl, Taschendiebstahl und Polizei-Werkzeuge.
      'street',
      'ptools',
      'sound',
      'interest',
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
    h.world.emit({ event: hit, to: { kind: 'player', id: idB } });
    h.world.emit({ event: note(2), to: { kind: 'faction', faction: Faction.Police } });
    h.world.emit({ event: note(3), to: { kind: 'faction', faction: Faction.Crew } });
    h.world.emit({ event: note(4), to: { kind: 'all' } });
    h.ticks(1, () => [a, b, p].forEach((conn) => h.input(conn)));
    expect(received(a)).toEqual([note(3), note(4)]);
    expect(received(b)).toEqual([hit, note(3), note(4)]);
    expect(received(p)).toEqual([note(2), note(4)]);
    // Ein Paket pro Client und Tick, mit dem Tick, in dem verteilt wurde.
    for (const conn of [a, b, p]) {
      expect(conn.events()).toHaveLength(1);
      expect(conn.events()[0]!.tick).toBe(h.shard.currentTick);
    }
    expect(new Set([idA, idB, idP]).size).toBe(3);
  });

  it('lehnt Ereignisse mit Entität oder Ort an alle oder an eine ganze Seite ab (Radar am Fog-of-War vorbei)', async () => {
    h = await createHarness();
    const leaky: ServerEvent[] = [
      died(1),
      { type: EventType.Stunned, victim: 1 },
      { type: EventType.Arrested, suspect: 1, kind: 1 },
      {
        type: EventType.Shot,
        shooter: 1,
        weapon: 1,
        ox: 0,
        oy: 0,
        oz: 0,
        ex: 1,
        ey: 1,
        ez: 1,
        impact: 0,
      },
      { type: EventType.Damage, amount: 5, fromYaw: 100 },
      { type: EventType.Sound, kind: SoundKind.Shot, sector: 3, range: SoundRange.Mid, volume: 2 },
      { type: EventType.Contents, object: 0xe000, items: [1] },
    ];
    for (const event of leaky) {
      expect(() => h.world.emit({ event, to: { kind: 'all' } }), String(event.type)).toThrow(
        /Entität oder einen Ort/,
      );
      expect(
        () => h.world.emit({ event, to: { kind: 'faction', faction: Faction.Police } }),
        String(event.type),
      ).toThrow(/Entität oder einen Ort/);
      // Auch nicht versteckt in der verhüllten Fassung.
      expect(() => h.world.emit({ event: note(1), veiled: event, to: { kind: 'all' } })).toThrow();
      // An einen Spieler oder an Zeugen ist dasselbe Ereignis erlaubt.
      h.world.emit({ event, to: { kind: 'player', id: 1 } });
      h.world.emit({ event, to: { kind: 'witnesses', of: [{ kind: 'player', id: 1 }] } });
    }
    expect(h.world.drainEvents()).toHaveLength(leaky.length * 2);
    h.world.emit({ event: note(1), to: { kind: 'all' } });
    h.world.emit({ event: hit, to: { kind: 'faction', faction: Faction.Crew } });
    expect(h.world.drainEvents()).toHaveLength(2);
  });

  it('gibt Ereignisse an Zeugen nur, wem die Figur auch im Snapshot übertragen wird', async () => {
    h = await createHarness({
      visible: (viewer, target) => !(viewer.name === 'Blind' && target.name === 'X'),
    });
    const x = h.join('x', 'X');
    const seer = h.join('s', 'Seher');
    const blind = h.join('b', 'Blind');
    const all = (): void => [x, seer, blind].forEach((conn) => h.input(conn));
    h.ticks(2, all);
    const playerX = h.player('x');
    const idX = playerX.id;
    h.world.emit({
      event: died(idX),
      to: { kind: 'witnesses', of: [{ kind: 'player', id: idX }] },
    });
    h.ticks(1, all);
    // Der Zeuge bekommt das Opfer unter seinem eigenen Handle, nie mit der Shard-ID.
    expect(received(seer)).toEqual([died(h.handleOf(seer, playerX))]);
    // Wer X nicht übertragen bekommt, erfährt auch nichts von ihm (Fog-of-War gilt mit).
    expect(received(blind)).toEqual([]);
    expect(h.handleOf(blind, playerX)).toBe(0);
    expect(blind.lastSnapshot()!.entities).toHaveLength(1);
    // Eine Figur ist nie Zeuge ihrer selbst.
    expect(received(x)).toEqual([]);

    // Mehrere Figuren: Es reicht, eine davon zu sehen, um Zeuge zu sein. Wer dabei eine
    // genannte Figur nicht kennt, bekommt aber nur die verhüllte Fassung.
    const veiled: ServerEvent = {
      type: EventType.Sound,
      kind: SoundKind.Shot,
      sector: 4,
      range: SoundRange.Near,
      volume: 3,
    };
    const idSeer = h.player('s').id;
    h.world.emit({
      event: died(idX),
      veiled,
      to: {
        kind: 'witnesses',
        of: [
          { kind: 'player', id: idX },
          { kind: 'player', id: idSeer },
        ],
      },
    });
    h.ticks(1, all);
    expect(received(blind)).toEqual([veiled]);
    expect(received(seer).at(-1)).toEqual(died(h.handleOf(seer, playerX)));
    // X sieht den Seher und ist damit Zeuge: Die eigene Figur steht als ID_SELF im Ereignis.
    expect(received(x)).toEqual([died(ID_SELF)]);
    // Ohne verhüllte Fassung erfährt der Blinde gar nichts.
    h.world.emit({
      event: died(idX),
      to: {
        kind: 'witnesses',
        of: [
          { kind: 'player', id: idX },
          { kind: 'player', id: idSeer },
        ],
      },
    });
    h.ticks(1, all);
    expect(received(blind)).toEqual([veiled]);
  });

  it('verlangt für die volle Fassung auch die Figuren, die ein Ereignis nur verrät (needs)', async () => {
    h = await createHarness({
      visible: (viewer, target) => !(viewer.name === 'Blind' && target.name === 'Opfer'),
    });
    const shooter = h.join('s', 'Schütze');
    const victim = h.join('o', 'Opfer');
    const seer = h.join('z', 'Zeuge');
    const blind = h.join('b', 'Blind');
    const all = (): void => [shooter, victim, seer, blind].forEach((conn) => h.input(conn));
    h.ticks(2, all);
    const shot = (ex: number, impact: 0 | 1 | 2): ServerEvent => ({
      type: EventType.Shot,
      shooter: h.player('s').id,
      weapon: 1,
      ox: 0,
      oy: 1,
      oz: 0,
      ex,
      ey: 1,
      ez: 0,
      impact,
    });
    // Die Schussbahn endet am Opfer. Wer es nicht sieht, bekommt den Einschlag dahinter.
    h.world.emit({
      event: shot(10, 2),
      veiled: shot(40, 1),
      needs: [h.player('o').id],
      to: { kind: 'witnesses', of: [{ kind: 'player', id: h.player('s').id }] },
    });
    h.ticks(1, all);
    expect(received(seer)).toEqual([{ ...shot(10, 2), shooter: h.handleOf(seer, h.player('s')) }]);
    expect(received(blind)).toEqual([
      { ...shot(40, 1), shooter: h.handleOf(blind, h.player('s')) },
    ]);
    // Das Opfer selbst kennt sich: Es bekommt die volle Fassung.
    expect(received(victim)).toEqual([
      { ...shot(10, 2), shooter: h.handleOf(victim, h.player('s')) },
    ]);
  });

  it('sendet höchstens 32 Ereignisse pro Client und Tick, ältere zuerst, und zählt den Rest', async () => {
    h = await createHarness();
    const conn = h.join('a');
    for (let i = 0; i < 40; i++) h.world.emit({ event: note(i), to: { kind: 'all' } });
    h.ticks(1, () => h.input(conn));
    expect(received(conn)).toEqual(
      Array.from({ length: MAX_EVENTS_PER_MESSAGE }, (_, i) => note(i)),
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
      for (let i = 0; i < 40; i++) h.world.emit({ event: note(i), to: { kind: 'all' } });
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
    h.world.emit({ event: note(1), to: { kind: 'all' } });
    h.ticks(2, () => conns.forEach((conn) => h.input(conn)));
    expect(lines()).toHaveLength(3);
  });

  it('begrenzt den Ereignis-Ausgang der Welt gegen ein System, das in einer Schleife sendet', async () => {
    h = await createHarness();
    for (let i = 0; i < MAX_PENDING_EVENTS + 5; i++) {
      h.world.emit({ event: note(1), to: { kind: 'all' } });
    }
    expect(h.world.droppedEvents).toBe(5);
    h.ticks(1);
    expect(h.world.drainEvents()).toHaveLength(0);
  });

  it('hält Snapshot und Ereignisse eines Ticks zusammen unter 1.000 Byte und Ereignisse unter 320', async () => {
    h = await createHarness();
    const conns = Array.from({ length: 80 }, (_, i) => h.join(`b-${i}`));
    const sizes = new Map<number, number>();
    const shotFrom = (id: number): ServerEvent => ({
      type: EventType.Shot,
      shooter: id,
      weapon: 1,
      ox: 0,
      oy: 1,
      oz: 0,
      ex: 5,
      ey: 1,
      ez: 5,
      impact: 1,
    });
    for (let tick = 0; tick < 12; tick++) {
      // Jede Figur schießt: 79 fremde Schuss-Spuren pro Zeuge und Tick, weit über der Grenze.
      for (const player of h.shard.getPlayers()) {
        h.world.emit({
          event: shotFrom(player.id),
          to: { kind: 'witnesses', of: [{ kind: 'player', id: player.id }] },
        });
      }
      const before = conns.map((conn) => conn.totalBytes);
      h.ticks(1, () => conns.forEach((conn) => h.input(conn)));
      conns.forEach((conn, i) => {
        const bytes = conn.totalBytes - before[i]!;
        expect(bytes).toBeLessThanOrEqual(1000);
        sizes.set(i, Math.max(sizes.get(i) ?? 0, bytes));
      });
    }
    // Das Budget wird ausgenutzt, aber nie überschritten.
    expect(Math.max(...sizes.values())).toBeGreaterThan(900);
    for (const conn of conns) {
      // Nach wenigen Ticks hält jeder Client trotzdem alle 79 anderen Figuren.
      expect(conn.lastSnapshot()!.entities).toHaveLength(79);
      for (const message of conn.events()) expect(message.events.length).toBeLessThanOrEqual(10);
    }
    expect(h.player('b-0').droppedEvents).toBeGreaterThan(0);
  });

  it('schickt einem Client ohne Bestätigungen und einer Figur ohne Verbindung nichts', async () => {
    h = await createHarness();
    const silent = h.join('s');
    const gone = h.join('g');
    h.disconnect(gone);
    h.ticks(DEFAULT_LIMITS.ackPauseTicks + 2, () => h.input(silent, { ackTick: 0 }));
    const before = silent.sent.length;
    h.world.emit({ event: note(1), to: { kind: 'all' } });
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
