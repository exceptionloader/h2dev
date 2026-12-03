/**
 * Kern von M3 (docs/design/M3.md 4.1 und Arbeitspaket M3-A): Party und Team aus dem Ticket,
 * Figuren, die nicht Teil der Welt sind, Handles, Objekte und Team-Marker im Snapshot, der Frame
 * für die Sichtbarkeitsberechnung, Zähler und Grenzwerte. Die Regeln der einzelnen Systeme
 * (interest, interact, hide, objects, sound, env) prüfen deren eigene Testdateien.
 */
import { CONTAINER_ID_BASE, FOGTEST_LEVEL, FOGTEST_MARKS } from '@heatrush/content';
import {
  Button,
  DOOR_ID_BASE,
  EntityField,
  HANDLE_MAX,
  HANDLE_MIN,
  HIDE_SPOT_ID_BASE,
  KickReason,
  MAX_SNAPSHOT_BYTES,
  ObjectKind,
  ObjectState,
  PlayerStatus,
  ROUND_MESSAGE_BYTES,
  ENV_MESSAGE_BYTES,
  SELF_FIELD_MASK,
  SelfField,
  SNAPSHOT_HEADER_BYTES,
  Weather,
  isHandle,
  packEnv,
  quantizeMarker,
} from '@heatrush/protocol';
import { DAY, SimWorld, steadyEnv } from '@heatrush/sim';
import { afterEach, describe, expect, it } from 'vitest';
import { isServerCode } from '../../client/vite.config';
import {
  DEFAULT_LIMITS,
  FOGTEST_SERVER,
  MemoryTelemetry,
  OpenPvs,
  OpenVisibility,
  Shard,
  StatCounters,
  VIS_SLOTS,
  VIS_SLOT_REUSE_TICKS,
  VisBit,
  VisFlag,
  WorkerVisibility,
  createVisFrame,
  fillVisFrame,
  leadReach,
  levelBounds,
  loadPvs,
  resolveLimits,
  sameTeam,
  serverLevelFor,
  startGameServer,
  type CaptureSink,
  type EnvSystem,
  type InteractSystem,
  type InterestSystem,
  type LifecycleSystem,
  type MovementApi,
  type ObjectsSystem,
} from '../src/index';
import {
  SECRET,
  ScriptedVisibility,
  createHarness,
  openPvs,
  type FakeConnection,
  type Harness,
} from './helpers';

/**
 * Seit M5: ganzer eigener Zustand einer Figur zu Fuß (fullSelfMask). Drive bekommt nur der
 * Fahrer, ein leerer Sitz und leere Polizei-Werkzeuge stehen nicht im ersten Snapshot.
 */
const FOOT_SELF_MASK = SELF_FIELD_MASK & ~SelfField.Drive & ~SelfField.Seat & ~SelfField.Police;

let h: Harness;

afterEach(() => h?.dispose());

const everyone = (conns: readonly FakeConnection[]) => (): void =>
  conns.forEach((conn) => h.input(conn));

describe('Party und Team (docs/design/M3.md 2.2)', () => {
  it('liest die Party nur aus dem Ticket: Team ist gleiche Seite und gleiche Party ungleich 0', async () => {
    h = await createHarness();
    h.join('a', 'A', { party: 3 });
    h.join('b', 'B', { party: 3 });
    h.join('c', 'C', { party: 4 });
    h.join('p', 'P', { party: 3, side: 'police' });
    h.join('x', 'X');
    h.join('y', 'Y');
    const [a, b, c, p, x, y] = ['a', 'b', 'c', 'p', 'x', 'y'].map((uid) => h.player(uid));
    expect([a!.party, c!.party, x!.party]).toEqual([3, 4, 0]);
    expect(sameTeam(a!, b!)).toBe(true);
    expect(sameTeam(b!, a!)).toBe(true);
    // Andere Party, andere Seite, allein: kein Team.
    expect(sameTeam(a!, c!)).toBe(false);
    expect(sameTeam(a!, p!)).toBe(false);
    expect(sameTeam(x!, y!)).toBe(false);
    expect(sameTeam(a!, x!)).toBe(false);
    // Niemand ist sein eigenes Teammitglied.
    expect(sameTeam(a!, a!)).toBe(false);
  });

  it('lässt sich die Party nicht über eine Nachricht des Clients ändern: Es gibt kein Feld dafür', async () => {
    h = await createHarness();
    const a = h.join('a', 'A', { party: 3 });
    // Eine zweite Anmeldung desselben Kontos mit anderer Party übernimmt die Figur, wie sie ist.
    const again = h.join('a', 'A', { party: 9 });
    expect(a.kick()?.reason).toBe(KickReason.Replaced);
    expect(again.welcome()!.resumed).toBe(true);
    expect(h.player('a').party).toBe(3);
  });

  it('zeigt ein Teammitglied ohne Sichtkontakt als Marker und mit Sichtkontakt als Entität auf demselben Platz', async () => {
    let apart = true;
    h = await createHarness({ visible: () => !apart });
    const a = h.join('a', 'Anna', { party: 1 });
    const b = h.join('b', 'Ben', { party: 1 });
    const stranger = h.join('s', 'Sven');
    const run = everyone([a, b, stranger]);
    h.ticks(DEFAULT_LIMITS.fog.slowIntervalTicks + 1, run);
    const ben = h.player('b');
    const last = a.lastSnapshot()!;
    expect(last.entities).toEqual([]);
    expect(last.team).toEqual([
      {
        slot: 1,
        x: quantizeMarker(ben.state.x),
        y: quantizeMarker(ben.state.y),
        z: quantizeMarker(ben.state.z),
        status: PlayerStatus.Alive,
      },
    ]);
    // Der Name kommt mit dem Marker, einmal. Der Fremde bekommt nichts über das Team.
    expect(a.playerInfos()).toEqual([{ type: 'playerInfo', id: 1, name: 'Ben' }]);
    expect(stranger.lastSnapshot()!.team).toEqual([]);
    expect(stranger.lastSnapshot()!.entities).toEqual([]);
    expect(stranger.playerInfos()).toEqual([]);
    // Marker kommen nur alle paar Ticks: höchstens 5 pro Sekunde.
    const withMarker = a.snapshots().filter((snapshot) => snapshot.raw.team.length > 0);
    expect(withMarker.length).toBeLessThanOrEqual(2);

    apart = false;
    h.ticks(2, run);
    expect(a.lastSnapshot()!.team).toEqual([]);
    expect(
      a
        .lastSnapshot()!
        .entities.map((entity) => entity.id)
        .sort(),
    ).toEqual([1, h.handleOf(a, h.player('s'))].sort());
    expect(a.playerInfos()).toHaveLength(1);
  });
});

describe('Figuren außerhalb der Welt (detached)', () => {
  it('simuliert eine Figur mit detached nicht und überträgt sie Fremden nicht, dem Team als Marker', async () => {
    h = await createHarness();
    const hider = h.join('h', 'Hanna', { party: 2 });
    const mate = h.join('m', 'Mia', { party: 2 });
    const stranger = h.join('s', 'Sven');
    const run = everyone([hider, mate, stranger]);
    h.ticks(5, run);
    const movement = h.system<MovementApi>('movement');
    const player = h.player('h');
    expect(isHandle(h.handleOf(stranger, player))).toBe(true);

    movement.detach(player, { x: 12, y: 5, z: -7 });
    expect(player.detached).toBe(true);
    // Auch mit gedrückten Tasten und mitten in der Luft bewegt sie sich nicht.
    h.ticks(12, () => {
      h.input(hider, { moveZ: 127, buttons: Button.Sprint | Button.Jump });
      h.input(mate);
      h.input(stranger);
    });
    expect(player.state).toEqual({ x: 12, y: 5, z: -7, vx: 0, vy: 0, vz: 0, flags: 0 });
    expect(h.handleOf(stranger, player)).toBe(0);
    expect(stranger.lastSnapshot()!.entities.map((entity) => entity.id)).toEqual([
      h.handleOf(stranger, h.player('m')),
    ]);
    // Der Client des Fremden hat sie ausdrücklich entfernt bekommen.
    expect(stranger.snapshots().some((snapshot) => snapshot.raw.removed.length === 1)).toBe(true);
    expect(mate.lastSnapshot()!.team.map((marker) => marker.slot)).toEqual([1]);
    expect(h.system<InteractSystem>('interact').canAct(player)).toBe(false);
    // Sie selbst bekommt weiter ihren eigenen Zustand.
    expect(hider.lastSnapshot()!.self.state).toEqual(player.state);

    movement.attach(player, { x: 3, y: 0.05, z: 4 }, 16384);
    expect(player.detached).toBe(false);
    expect(player.yaw).toBe(16384);
    h.ticks(2, run);
    // Wieder da: als voller Datensatz, unter demselben Handle (kürzer als die Handle-Frist weg).
    const back = stranger.lastSnapshot()!;
    expect(back.entities).toHaveLength(2);
    // (Die Blickrichtung aus attach gilt, bis die nächste Eingabe des Clients sie ersetzt, und
    // die noch wartenden Eingaben von vorhin bewegen die Figur schon wieder ein Stück.)
    const seen = h.seen(stranger, player)!;
    expect(Math.hypot(seen.x - 3, seen.z - 4)).toBeLessThan(0.5);
    expect(h.system<InteractSystem>('interact').canAct(player)).toBe(true);
  });

  it('versetzt eine Figur nur mit Protokolleintrag (Prompt 8.4)', async () => {
    h = await createHarness();
    const conn = h.join('a');
    h.ticks(3, () => h.input(conn));
    const player = h.player('a');
    const movement = h.system<MovementApi>('movement');
    movement.resetTo(player, { ...player.state, x: -20, z: 15, vx: 5, vy: 3, vz: -5 }, 'test');
    expect(player.state).toMatchObject({ x: -20, z: 15, vx: 0, vy: 0, vz: 0 });
    expect(h.telemetry.events).toContainEqual({
      type: 'teleport',
      tick: h.world.tick,
      uid: 'a',
      playerId: player.id,
      reason: 'test',
    });
  });

  it('findet Figuren im Umkreis über das Raster, ohne die, die nicht Teil der Welt sind', async () => {
    h = await createHarness();
    const conns = ['a', 'b', 'c', 'd'].map((uid) => h.join(uid));
    const [a, b, c, d] = ['a', 'b', 'c', 'd'].map((uid) => h.player(uid));
    const put = (player: typeof a, x: number, z: number): void => {
      player!.state = { x, y: 0.05, z, vx: 0, vy: 0, vz: 0, flags: 0 };
    };
    put(a, 0, 0);
    put(b, 10, 0);
    put(c, 40, 40);
    put(d, -31.9, 0.2);
    const movement = h.system<MovementApi>('movement');
    h.ticks(1, everyone(conns));
    const near = (x: number, z: number, radius: number): string[] =>
      movement
        .near(x, z, radius)
        .map((player) => player.uid)
        .sort();
    expect(near(0, 0, 5)).toEqual(['a']);
    expect(near(0, 0, 10.5)).toEqual(['a', 'b']);
    expect(near(0, 0, 35)).toEqual(['a', 'b', 'd']);
    expect(near(0, 0, 100)).toEqual(['a', 'b', 'c', 'd']);
    expect(near(40, 40, 1)).toEqual(['c']);
    expect(near(500, 500, 10)).toEqual([]);
    // Ungültige Abfragen liefern nichts, statt alle zu liefern.
    expect(near(Number.NaN, 0, 10)).toEqual([]);
    expect(near(0, 0, -1)).toEqual([]);
    expect(near(0, 0, Number.NaN)).toEqual([]);
    movement.detach(b!, { x: 10, y: 0.05, z: 0 });
    h.ticks(1, everyone(conns));
    expect(near(0, 0, 100)).toEqual(['a', 'c', 'd']);
    // Nach dem Versetzen mitten im Tick steht die Figur sofort am neuen Ort im Raster.
    movement.attach(b!, { x: 41, y: 0.05, z: 41 }, 0);
    expect(near(40, 40, 3)).toEqual(['b', 'c']);
    expect(near(10, 0, 3)).toEqual([]);
  });

  it('überträgt eine Figur in der Zelle nicht (ihr Status wäre auf der Leitung ungültig)', async () => {
    h = await createHarness();
    const robber = h.join('r');
    const cop = h.join('c', 'Cop', { side: 'police' });
    const run = everyone([robber, cop]);
    h.ticks(3, run);
    const life = h.system<LifecycleSystem>('lifecycle');
    const player = h.player('r');
    const handle = h.handleOf(cop, player);
    expect(life.stun(player, 100)).toBe(true);
    expect(life.setStatus(player, PlayerStatus.Cuffed, 30, 2)).toBe(true);
    h.ticks(2, run);
    expect(h.seen(cop, player)?.status).toBe(PlayerStatus.Cuffed);
    expect(life.setStatus(player, PlayerStatus.Jailed, 300, 2)).toBe(true);
    h.ticks(2, run);
    expect(h.handleOf(cop, player)).toBe(0);
    expect(cop.entity(handle)).toBeUndefined();
    expect(cop.lastSnapshot()!.entities).toEqual([]);
    // Der Häftling selbst erfährt seinen Status aus dem eigenen Zustand.
    expect(robber.lastSnapshot()!.self.status).toBe(PlayerStatus.Jailed);
  });
});

describe('Handles (docs/design/M3.md 2.1)', () => {
  it('vergibt Handles zufällig im Bereich 256 bis 49151, pro Betrachter und Ziel eindeutig', async () => {
    h = await createHarness();
    const conns = Array.from({ length: 30 }, (_, i) => h.join(`u${i}`));
    h.ticks(3, everyone(conns));
    const players = conns.map((conn) => h.playerOf(conn));
    const perTarget = new Map<number, Set<number>>();
    for (const viewer of players) {
      const handles = players
        .filter((target) => target !== viewer)
        .map((target) => h.handleOf(viewer, target));
      expect(handles.every((handle) => handle >= HANDLE_MIN && handle <= HANDLE_MAX)).toBe(true);
      expect(new Set(handles).size).toBe(29);
      for (const target of players) {
        if (target === viewer) continue;
        const set = perTarget.get(target.id) ?? new Set();
        set.add(h.handleOf(viewer, target));
        perTarget.set(target.id, set);
      }
    }
    // Dieselbe Figur hat bei (fast) jedem Betrachter ein anderes Handle: kein gemeinsamer Schlüssel.
    for (const set of perTarget.values()) expect(set.size).toBeGreaterThanOrEqual(28);
    // Und die Handles hängen nicht an der Shard-ID.
    const first = players[0]!;
    const sorted = players.slice(1).sort((x, y) => x.id - y.id);
    const order = sorted.map((target) => h.handleOf(first, target));
    expect(order).not.toEqual([...order].sort((x, y) => x - y));
  });

  it('behält ein Handle nach 149 Ticks ohne Übertragung und vergibt nach 151 ein neues', async () => {
    const ttl = DEFAULT_LIMITS.fog.handleTtlTicks;
    expect(ttl).toBe(150);
    for (const [gap, same] of [
      [ttl - 1, true],
      [ttl + 1, false],
    ] as const) {
      let hidden = false;
      h = await createHarness({ visible: () => !hidden });
      const a = h.join('a');
      const b = h.join('b');
      const run = everyone([a, b]);
      h.ticks(3, run);
      const target = h.player('b');
      const before = h.handleOf(a, target);
      hidden = true;
      h.ticks(gap - 1, run);
      expect(h.handleOf(a, target)).toBe(0);
      hidden = false;
      h.ticks(1, run);
      const after = h.handleOf(a, target);
      expect(isHandle(after)).toBe(true);
      expect(after === before, `Lücke ${gap}`).toBe(same);
      // In jedem Fall kommt die Figur als voller Datensatz wieder.
      expect(a.lastSnapshot()!.raw.entities.map((record) => record.mask)).toEqual([
        EntityField.Full,
      ]);
      if (!same) {
        // Das alte Handle bleibt gesperrt und galt bis eben noch als bekannt.
        const interest = h.system<InterestSystem>('interest');
        expect(interest.resolve(h.player('a'), before)).toBeUndefined();
        expect(interest.wasKnown(h.player('a'), before)).toBe(true);
      }
      h.dispose();
    }
    h = await createHarness();
  });

  it('löst nur IDs auf, die dem Betrachter gerade übertragen werden', async () => {
    let hidden = false;
    h = await createHarness({
      level: FOGTEST_LEVEL,
      // Ohne Nachlauf: Hier geht es um das Auflösen von IDs, den Nachlauf prüft interest.test.ts.
      limits: { fog: { lingerTicks: 0 } },
      visible: (viewer, target) => !(hidden && viewer.uid === 'a' && target.uid === 'b'),
    });
    const a = h.join('a');
    const b = h.join('b');
    const run = everyone([a, b]);
    h.ticks(3, run);
    const interest = h.system<InterestSystem>('interest');
    const viewer = h.player('a');
    const target = h.player('b');
    const handle = h.handleOf(a, target);
    expect(interest.resolve(viewer, handle)).toBe(target);
    // Das Handle gilt nur für diesen Betrachter.
    expect(interest.resolve(target, handle)).toBeUndefined();
    // Geratene IDs: Shard-IDs, Nachbarn des echten Handles, reservierter Bereich, 0.
    for (const guess of [0, target.id, viewer.id, 16, 255, handle + 1, handle - 1, 0xffff]) {
      expect(interest.resolve(viewer, guess), String(guess)).toBeUndefined();
      expect(interest.wasKnown(viewer, guess), String(guess)).toBe(false);
    }
    // Türen und Container nur, wenn sie zu den Objekten des Betrachters gehören.
    const door = interest.resolve(viewer, DOOR_ID_BASE);
    expect(door && 'kind' in door && door.kind).toBe('door');
    const container = interest.resolve(viewer, CONTAINER_ID_BASE);
    expect(container && 'kind' in container && container.kind).toBe('container');
    const spot = interest.resolve(viewer, HIDE_SPOT_ID_BASE);
    expect(spot && 'kind' in spot && spot.kind).toBe('hideSpot');
    expect(interest.resolve(viewer, DOOR_ID_BASE + 40)).toBeUndefined();
    expect(interest.resolve(viewer, CONTAINER_ID_BASE + 4000)).toBeUndefined();

    hidden = true;
    h.ticks(1, run);
    expect(interest.resolve(viewer, handle)).toBeUndefined();
    // Gerade erst entfernt ist nicht geraten: Das unterscheidet stale von unknown.
    expect(interest.wasKnown(viewer, handle)).toBe(true);
    h.ticks(DEFAULT_LIMITS.interact.unknownTargetTicks + 1, run);
    expect(interest.wasKnown(viewer, handle)).toBe(false);
  });

  it('erzwingt die Übertragung eines Angreifers und stellt ihn im vollsten Paket nach vorn', async () => {
    h = await createHarness({ visible: (_viewer, target) => target.name !== 'Angreifer' });
    const others = Array.from({ length: 78 }, (_, i) => h.join(`o${i}`));
    const attackerConn = h.join('x', 'Angreifer');
    h.ticks(3, everyone([...others, attackerConn]));
    // Das Opfer kommt neu dazu: 78 neue Figuren passen nicht in ein Paket.
    const victim = h.join('v', 'Opfer');
    const interest = h.system<InterestSystem>('interest');
    const attacker = h.player('x');
    expect(interest.handleOf(h.player('v'), attacker)).toBe(0);
    interest.force(h.player('v'), attacker, DEFAULT_LIMITS.fog.forceTicks);
    h.ticks(1, everyone([...others, attackerConn, victim]));
    const first = victim.snapshots()[0]!;
    expect(first.raw.entities.length).toBeLessThan(79);
    // Der erzwungene Eintrag steht ganz vorn, vor allen anderen neuen Figuren.
    expect(first.raw.entities[0]!.handle).toBe(h.handleOf(victim, attacker));
    expect(
      interest.view(h.player('v')).entities.find((entry) => entry.target === attacker),
    ).toMatchObject({
      reason: 'forced',
      fresh: true,
    });
    // Nach Ablauf der Frist endet die Übertragung wieder.
    h.ticks(DEFAULT_LIMITS.fog.forceTicks + 1, everyone([...others, attackerConn, victim]));
    expect(interest.handleOf(h.player('v'), attacker)).toBe(0);
    expect(victim.lastSnapshot()!.entities).toHaveLength(78);
  });
});

describe('Objekte im Snapshot (Blockviertel)', () => {
  it('meldet jede Tür und jeden Container einmal und danach nur Änderungen', async () => {
    h = await createHarness({ level: FOGTEST_LEVEL });
    const conn = h.join('a');
    h.ticks(8, () => h.input(conn));
    const objects = conn.lastSnapshot()!.objects;
    const doors = objects.filter((record) => record.kind === ObjectKind.Door);
    const containers = objects.filter((record) => record.kind === ObjectKind.Container);
    // Objekte kommen nur innerhalb der Sichtweite (250 m bei klarem Wetter).
    const at = h.player('a').state;
    const inRange = (p: readonly [number, number, number]): boolean =>
      Math.hypot(p[0] - at.x, p[1] - at.y, p[2] - at.z) <= 250;
    const nearDoors = (FOGTEST_LEVEL.doors ?? []).filter((door) => inRange(door.center));
    expect(nearDoors.length).toBeGreaterThan(30);
    expect(doors).toHaveLength(nearDoors.length);
    expect(containers).toHaveLength(
      FOGTEST_SERVER.containers.filter((container) => inRange(container.position)).length,
    );
    for (const door of nearDoors) {
      expect(doors).toContainEqual({
        id: door.id,
        kind: ObjectKind.Door,
        state: door.closed ? ObjectState.Closed : ObjectState.Open,
      });
    }
    // Kein Paket über dem Budget, auch nicht das erste mit allen Objekten.
    expect(conn.maxMessageBytes).toBeLessThanOrEqual(MAX_SNAPSHOT_BYTES);
    const sentBefore = conn.snapshots().reduce((n, s) => n + s.raw.objects.length, 0);
    expect(sentBefore).toBe(objects.length);
    // Ruhe: Ohne Änderung kommt kein Objekt noch einmal.
    h.ticks(30, () => h.input(conn));
    expect(conn.snapshots().reduce((n, s) => n + s.raw.objects.length, 0)).toBe(sentBefore);

    // Eine Tür schaltet: genau ein neuer Datensatz mit dem neuen Zustand.
    const door = FOGTEST_LEVEL.doors![0]!;
    h.sim.setOccluder(door.id, !door.closed);
    h.ticks(2, () => h.input(conn));
    expect(conn.snapshots().reduce((n, s) => n + s.raw.objects.length, 0)).toBe(sentBefore + 1);
    expect(conn.lastSnapshot()!.objects).toContainEqual({
      id: door.id,
      kind: ObjectKind.Door,
      state: door.closed ? ObjectState.Open : ObjectState.Closed,
    });
    const objectsSystem = h.system<ObjectsSystem>('objects');
    expect(objectsSystem.isDoorClosed(door.id)).toBe(!door.closed);
    expect(objectsSystem.stateOf(HIDE_SPOT_ID_BASE)).toBeUndefined();
    expect(objectsSystem.stateOf(0x1234)).toBeUndefined();
  });

  it('nennt von einem Container Art, Lage und Zustand, nie den Inhalt, und von Verstecken gar nichts', async () => {
    h = await createHarness({ level: FOGTEST_LEVEL });
    const conn = h.join('a');
    h.ticks(8, () => h.input(conn));
    const record = conn.lastSnapshot()!.objects.find((entry) => entry.id === CONTAINER_ID_BASE)!;
    expect(Object.keys(record).sort()).toEqual(
      ['containerType', 'id', 'kind', 'state', 'x', 'y', 'yaw', 'z'].sort(),
    );
    expect(record.state).toBe(ObjectState.Closed);
    const ids = conn.lastSnapshot()!.objects.map((entry) => entry.id);
    expect(ids.some((id) => id >= HIDE_SPOT_ID_BASE && id < CONTAINER_ID_BASE)).toBe(false);
    // Die Welt kennt alle Objekte, jedes unter genau einer ID.
    expect(h.world.objects.size).toBe(40 + 24 + FOGTEST_SERVER.containers.length);
    expect(h.world.objects.get(HIDE_SPOT_ID_BASE)?.kind).toBe('hideSpot');
  });

  it('lehnt Server-Daten ab, die eine Objekt-ID doppelt vergeben', async () => {
    const sim = await SimWorld.create(FOGTEST_LEVEL);
    const twice = {
      ...FOGTEST_SERVER,
      containers: [FOGTEST_SERVER.containers[0]!, FOGTEST_SERVER.containers[0]!],
    };
    expect(() => new Shard({ sim, sessionSecret: SECRET, maxPlayers: 4, content: twice })).toThrow(
      /doppelt/,
    );
    sim.dispose();
    h = await createHarness();
  });
});

describe('Frame für die Sichtbarkeitsberechnung', () => {
  it('begrenzt den Vorhalt auf 250 bis 400 ms: 1,75 bis 2,8 m, auch bei vorgetäuschter Latenz', () => {
    const fog = DEFAULT_LIMITS.fog;
    expect(leadReach(0, fog)).toBeCloseTo(1.75, 9);
    expect(leadReach(50, fog)).toBeCloseTo(1.75, 9);
    expect(leadReach(100, fog)).toBeCloseTo(2.1, 9);
    expect(leadReach(200, fog)).toBeCloseTo(2.8, 9);
    // Mehr Ping bringt nicht mehr Vorhalt.
    for (const rtt of [201, 400, 2000, 1e9, Number.POSITIVE_INFINITY]) {
      expect(leadReach(rtt, fog)).toBeCloseTo(2.8, 9);
    }
    for (const rtt of [-1, -1e9, Number.NaN]) expect(leadReach(rtt, fog)).toBeCloseTo(1.75, 9);
  });

  it('enthält pro Figur Lage, Blick, Vorhalt und Sichtweite, und die Verdecker als Bitset', async () => {
    const visibility = new ScriptedVisibility();
    h = await createHarness({
      level: FOGTEST_LEVEL,
      visibility,
      env: { weather: Weather.Rain, night: false },
    });
    const a = h.join('a');
    const b = h.join('b');
    h.ticks(3, () => {
      h.input(a, { yaw: 1000, pitch: -500, buttons: Button.Aim });
      h.input(b);
    });
    const frame = visibility.frame!;
    expect(visibility.submits).toBe(3);
    expect(frame.tick).toBe(h.world.tick);
    expect(frame.env).toBe(packEnv({ weather: Weather.Rain, night: false }));
    const [pa, pb] = [h.player('a'), h.player('b')];
    expect(new Set([pa.visSlot, pb.visSlot])).toEqual(new Set([0, 1]));
    expect(frame.count).toBe(2);
    expect(frame.flags[pa.visSlot]).toBe(VisFlag.Target | VisFlag.Viewer | VisFlag.Aiming);
    expect(frame.flags[pb.visSlot]).toBe(VisFlag.Target | VisFlag.Viewer);
    expect(frame.x[pa.visSlot]).toBe(pa.state.x);
    expect(frame.yaw[pa.visSlot]).toBe(1000);
    expect(frame.pitch[pa.visSlot]).toBe(-500);
    expect(frame.reach[pa.visSlot]).toBeCloseTo(1.75, 5);
    expect(frame.viewRange[pb.visSlot]).toBe(120);
    expect(frame.hideSpot[pa.visSlot]).toBe(0);
    // Verdecker in der Reihenfolge der Level-Daten: Bit gesetzt = Tür geschlossen.
    const doors = FOGTEST_LEVEL.doors!;
    doors.forEach((door, index) => {
      expect((frame.occluders[index >> 3]! >> (index & 7)) & 1, String(door.id)).toBe(
        door.closed ? 1 : 0,
      );
    });
    const revision = frame.occluderRevision;
    h.sim.setOccluder(doors[0]!.id, !doors[0]!.closed);
    h.ticks(1, everyone([a, b]));
    expect(frame.occluderRevision).toBe(revision + 1);
    expect(frame.occluders[0]! & 1).toBe(doors[0]!.closed ? 0 : 1);

    // Ohne Verbindung keine Zeile, aber weiter ein Ziel. Nicht in der Welt: kein Ziel.
    h.disconnect(b);
    h.system<MovementApi>('movement').detach(pa, { x: 0, y: 0, z: 0 });
    h.ticks(1, () => h.input(a));
    expect(frame.flags[pb.visSlot]).toBe(VisFlag.Target);
    expect(frame.flags[pa.visSlot]! & VisFlag.Target).toBe(0);
    // Freie Plätze sind leer.
    expect(frame.flags.slice(2).every((value) => value === 0)).toBe(true);
    const fresh = createVisFrame();
    fillVisFrame(fresh, h.world);
    expect(fresh.count).toBe(2);
    expect(fresh.flags.length).toBe(VIS_SLOTS);
  });

  it('gibt jeder Figur einen eigenen Platz, vergibt freie neu und nimmt höchstens 128 Figuren an', async () => {
    h = await createHarness({ limits: { reconnectHoldTicks: 5 } });
    const conns = ['a', 'b', 'c'].map((uid) => h.join(uid));
    expect(conns.map((conn) => h.playerOf(conn).visSlot)).toEqual([0, 1, 2]);
    h.disconnect(conns[1]!);
    h.ticks(6, () => {
      h.input(conns[0]!);
      h.input(conns[2]!);
    });
    expect(h.shard.playerCount).toBe(2);
    // Der frei gewordene Platz 1 bleibt eine Sekunde gesperrt: Der Durchlauf der Sichtbarkeit
    // soll ihn in einem Frame leer sehen, bevor eine neue Figur ihn bekommt (kein Ergebnis der
    // alten Figur gilt für die neue).
    const early = h.join('d');
    expect(h.player('d').visSlot).toBe(3);
    h.ticks(VIS_SLOT_REUSE_TICKS, () => {
      h.input(conns[0]!);
      h.input(conns[2]!);
      h.input(early);
    });
    h.join('e');
    expect(h.player('e').visSlot).toBe(1);
    const sim = await SimWorld.create(FOGTEST_LEVEL);
    // Seit M4 nur 80: Die Slots 80 bis 127 gehören den Welt-Zielen (docs/design/M4.md 4.11).
    expect(() => new Shard({ sim, sessionSecret: SECRET, maxPlayers: 81 })).toThrow(/80/);
    expect(() => new Shard({ sim, sessionSecret: SECRET, maxPlayers: 80 })).not.toThrow();
    sim.dispose();
  });

  it('gibt die Sichtbarkeitsberechnung beim Herunterfahren frei', async () => {
    const visibility = new ScriptedVisibility();
    h = await createHarness({ visibility });
    h.join('a');
    h.shard.shutdown();
    expect(visibility.disposed).toBe(true);
  });
});

describe('Sichtbarkeit nach Drehbuch und Tabelle "alles möglich"', () => {
  it('liefert ohne Angabe "jeder sieht jeden" und lässt einzelne Paare festlegen', async () => {
    const visibility = new ScriptedVisibility();
    // Ohne Nachlauf: Hier geht es um das Drehbuch, den Nachlauf prüft interest.test.ts.
    h = await createHarness({ visibility, limits: { fog: { lingerTicks: 0 } } });
    const a = h.join('a');
    const b = h.join('b');
    const c = h.join('c');
    const run = everyone([a, b, c]);
    h.ticks(2, run);
    const [pa, pb, pc] = [h.player('a'), h.player('b'), h.player('c')];
    expect(a.lastSnapshot()!.entities).toHaveLength(2);
    visibility.hide(pa, pb);
    h.ticks(1, run);
    expect(h.handleOf(a, pb)).toBe(0);
    expect(isHandle(h.handleOf(a, pc))).toBe(true);
    // Die Gegenrichtung bleibt: b sieht a weiter.
    expect(isHandle(h.handleOf(b, pa))).toBe(true);
    const interest = h.system<InterestSystem>('interest');
    // Potential ohne Los: übertragen (Vorhalt), aber kein echter Sichtkontakt.
    visibility.set(pa, pb, VisBit.Potential);
    h.ticks(1, run);
    expect(isHandle(h.handleOf(a, pb))).toBe(true);
    expect(interest.hasLos(pa, pb)).toBe(false);
    expect(interest.hasLos(pa, pc)).toBe(true);
    visibility.reset();
    visibility.rule = () => 0;
    h.ticks(1, run);
    expect(a.lastSnapshot()!.entities).toEqual([]);
    // Eine alte Zeile nennt ihren Tick: Daran erkennt interest einen langsamen Worker.
    visibility.lagTicks = 5;
    h.ticks(1, run);
    expect(visibility.row(pa.visSlot).tick).toBe(h.world.tick - 5);
    visibility.down = true;
    h.ticks(3, run);
    expect(visibility.row(pa.visSlot).tick).toBe(h.world.tick - 8);
  });

  it('kennt mit OpenVisibility nur Figuren in der Welt als Ziel', () => {
    const backend = new OpenVisibility();
    const frame = createVisFrame();
    frame.tick = 7;
    frame.count = 3;
    frame.flags[0] = VisFlag.Target | VisFlag.Viewer;
    frame.flags[2] = VisFlag.Target;
    backend.submit(frame);
    const row = backend.row(0);
    expect(row.tick).toBe(7);
    expect([row.state[0], row.state[1], row.state[2]]).toEqual([
      VisBit.Potential | VisBit.Los,
      0,
      VisBit.Potential | VisBit.Los,
    ]);
    expect(backend.stats().passes).toBe(1);
    expect(backend.stats().passes).toBe(0);
  });

  it('ordnet mit OpenPvs jedem Punkt in den Grenzen eine Zelle zu und schließt nichts aus', () => {
    const pvs = openPvs(FOGTEST_LEVEL);
    expect(pvs.levelId).toBe(2);
    const inside = FOGTEST_MARKS.sealedRoom.inside;
    const cell = pvs.cellOf(inside[0], inside[1], inside[2]);
    expect(cell).toBeGreaterThanOrEqual(0);
    expect(pvs.cellOf(0, 0.05, 0)).not.toBe(cell);
    // 24 × 24 Zellen zu 16 m.
    const cells = new Set<number>();
    for (let x = -191; x < 192; x += 16) {
      for (let z = -191; z < 192; z += 16) cells.add(pvs.cellOf(x, 1, z));
    }
    expect(cells.size).toBe(24 * 24);
    expect(cells.has(-1)).toBe(false);
    // Außerhalb der Karte, unter ihr und für ungültige Werte: keine Zelle.
    for (const [x, y, z] of [
      [193, 1, 0],
      [0, 1, -192.5],
      [0, -30, 0],
      [0, 51, 0],
      [Number.NaN, 1, 0],
      [0, Number.NaN, 0],
      [0, 1, Number.POSITIVE_INFINITY],
    ] as const) {
      expect(pvs.cellOf(x, y, z), `${x}/${y}/${z}`).toBe(-1);
    }
    expect(pvs.canSee(cell, 0)).toBe(true);
    expect(pvs.canSee(-1, cell)).toBe(false);
    expect(pvs.objectsFrom(cell)).toHaveLength(40 + FOGTEST_SERVER.containers.length);
    expect(pvs.objectsFrom(-1)).toEqual([]);
    // Ein Level ohne angegebene Grenzen bekommt die Hülle seiner Quader.
    const graybox = levelBounds(h?.world.level ?? { ...FOGTEST_LEVEL, bounds: undefined as never });
    expect(graybox.halfExtents[0]).toBeGreaterThan(0);
    const custom = new OpenPvs({ ...FOGTEST_LEVEL, id: 9 }, [1, 2]);
    expect(custom.objectsFrom(0)).toEqual([1, 2]);
  });

  it('lädt ohne Datei die Tabelle "alles möglich" und lehnt eine Datei ab, die es nicht lesen kann', () => {
    const content = serverLevelFor(FOGTEST_LEVEL.id);
    expect(content).toBe(FOGTEST_SERVER);
    expect(
      loadPvs({ level: FOGTEST_LEVEL, content, file: null }).cellOf(0, 1, 0),
    ).toBeGreaterThanOrEqual(0);
    // Solange das Gerüst keine Datei lesen kann, startet ein Server mit PVS-Datei nicht.
    expect(() => loadPvs({ level: FOGTEST_LEVEL, content, file: 'data/2.pvs' })).toThrow();
    // Ein Level ohne eigene Server-Daten hat keine Container.
    expect(serverLevelFor(999, -10)).toEqual({
      levelId: 999,
      containers: [],
      pvsLayers: [{ name: 'ground', yMin: -10 }],
    });
  });
});

describe('Welcome, Zähler, Grenzwerte, Verstöße', () => {
  it('nennt nach dem Welcome Wetter und Tageszeit des Shards (seit M5 in Env)', async () => {
    h = await createHarness();
    const a = h.join('a');
    expect(a.welcome()!.levelHash).toBe(0);
    expect(a.env()!.weather).toBe(Weather.Clear);
    expect(h.system<EnvSystem>('env').current()).toEqual(steadyEnv(Weather.Clear, 0, 0));
    h.dispose();
    h = await createHarness({ env: { weather: Weather.Fog, night: true } });
    const b = h.join('a');
    expect(b.env()).toEqual({ type: 'env', ...steadyEnv(Weather.Fog, DAY.midnight, 0) });
    expect(h.system<EnvSystem>('env').isNight()).toBe(true);
  });

  it('schickt als ersten Snapshot einer Verbindung den ganzen eigenen Zustand', async () => {
    h = await createHarness();
    const conn = h.join('a');
    h.ticks(1, () => h.input(conn));
    expect(conn.snapshots()[0]!.raw.selfMask).toBe(FOOT_SELF_MASK);
    // Auch nach einem Reconnect: Der neue Client hält noch nichts.
    h.disconnect(conn);
    const again = h.join('a');
    h.ticks(1, () => h.input(again));
    expect(again.snapshots()[0]!.raw.selfMask).toBe(FOOT_SELF_MASK);
  });

  it('zählt Snapshots und ihre Bytes und setzt die Zähler beim Abholen zurück', async () => {
    h = await createHarness();
    const conns = [h.join('a'), h.join('b')];
    h.ticks(10, everyone(conns));
    const bytes = conns.reduce(
      (sum, conn) => sum + conn.snapshots().reduce((n, s) => n + s.raw.entities.length * 19, 0),
      0,
    );
    expect(bytes).toBeGreaterThan(0);
    const stats = h.shard.drainStats();
    expect(stats).toMatchObject({ tick: h.world.tick, players: 2 });
    expect(stats.counters.snapshot_count).toBe(20);
    // Deltas: Stehende Figuren kosten nur den Kopf (9 Byte), der erste Snapshot den ganzen Zustand.
    expect(stats.counters.snapshot_bytes).toBeGreaterThan(20 * SNAPSHOT_HEADER_BYTES);
    expect(stats.counters.snapshot_bytes! / 20).toBeLessThanOrEqual(MAX_SNAPSHOT_BYTES);
    expect(stats.vis.passes).toBe(10);
    // Was 0 ist, steht nicht in der Zeile.
    expect(stats.counters).not.toHaveProperty('invisible_damage_total');
    const again = h.shard.drainStats();
    expect(again.counters).toEqual({});
    expect(again.vis.passes).toBe(0);
    const counters = new StatCounters();
    counters.add('late_reveal');
    counters.add('late_reveal', 4);
    expect(counters.get('late_reveal')).toBe(5);
    expect(counters.drain()).toEqual({ late_reveal: 5 });
    expect(counters.get('late_reveal')).toBe(0);
  });

  it('führt Überschreibungen der Grenzwerte Gruppe für Gruppe zusammen', () => {
    const limits = resolveLimits({
      maxFutureTicks: 4,
      fog: { lingerTicks: 3 },
      sound: { rangeShot: 150 },
      violationWeights: { targetUnknown: 7 },
    });
    expect(limits.maxFutureTicks).toBe(4);
    expect(limits.fog).toEqual({ ...DEFAULT_LIMITS.fog, lingerTicks: 3 });
    expect(limits.sound.rangeShot).toBe(150);
    expect(limits.sound.rangeTaser).toBe(DEFAULT_LIMITS.sound.rangeTaser);
    expect(limits.interact).toEqual(DEFAULT_LIMITS.interact);
    expect(limits.violationWeights).toEqual({
      ...DEFAULT_LIMITS.violationWeights,
      targetUnknown: 7,
    });
    // Die Startwerte aus docs/design/M3.md 10.3.
    expect(DEFAULT_LIMITS.fog).toMatchObject({
      nearRange: 60,
      tier0Range: 150,
      raysPerPass: 2000,
      passAbortMs: 8,
      raysGuaranteed: 40,
      lingerTicks: 9,
      leadMinMs: 250,
      leadMaxMs: 400,
      handleTtlTicks: 150,
      forceTicks: 90,
      muzzleFlashTicks: 30,
    });
    expect(resolveLimits()).toEqual(DEFAULT_LIMITS);
  });

  it('zählt einen Verstoß aus einem System beim Spieler und trennt ihn bei genug Punkten', async () => {
    h = await createHarness();
    const conn = h.join('a');
    h.ticks(2, () => h.input(conn));
    const player = h.player('a');
    const weight = DEFAULT_LIMITS.violationWeights.targetUnknown;
    expect(weight).toBe(2);
    h.world.violate(player, 'target_unknown', weight, 'handle 999');
    expect(h.telemetry.violations('target_unknown')).toEqual([
      expect.objectContaining({ uid: 'a', weight, detail: 'handle 999' }),
    ]);
    expect(conn.closed).toBe(false);
    for (let i = 0; i < DEFAULT_LIMITS.violationKickScore / weight; i++) {
      h.world.violate(player, 'target_unknown', weight);
    }
    expect(conn.kick()?.reason).toBe(KickReason.Violation);
    // Ohne Verbindung zählt nichts und nichts wirft.
    h.world.violate(player, 'target_unknown', weight);
  });
});

describe('Server: Zähler zwischen den Ticks', () => {
  it('gibt alle paar Ticks eine verdichtete Zeile an die Telemetrie und nimmt die Sichtbarkeit von außen an', async () => {
    const telemetry = new MemoryTelemetry();
    const visibility = new ScriptedVisibility();
    const server = await startGameServer({
      host: '127.0.0.1',
      port: 0,
      path: '/ws',
      sessionSecret: SECRET,
      maxPlayers: 4,
      levelId: FOGTEST_LEVEL.id,
      allowedOrigins: null,
      requireDiscordTickets: false,
      telemetry,
      visibility,
      limits: { statsIntervalTicks: 3 },
      env: { weather: Weather.Fog, night: false },
    });
    try {
      const deadline = Date.now() + 5000;
      while (telemetry.count('stats') < 2 && Date.now() < deadline) {
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
      const lines = telemetry.events.filter((event) => event.type === 'stats');
      expect(lines.length).toBeGreaterThanOrEqual(2);
      for (const line of lines) {
        expect(line.tick % 3).toBe(0);
        expect(line.players).toBe(0);
        expect(line.vis.passes).toBe(3);
      }
      expect(server.shard.world.level.id).toBe(2);
      expect(server.shard.world.objects.size).toBeGreaterThan(64);
      expect(server.shard.world.system<EnvSystem>('env').current().weather).toBe(Weather.Fog);
      expect(visibility.submits).toBeGreaterThanOrEqual(6);
    } finally {
      await server.close();
    }
    expect(visibility.disposed).toBe(true);
  });

  it('startet nicht mit einer PVS-Datei, die er nicht lesen kann', async () => {
    await expect(
      startGameServer({
        host: '127.0.0.1',
        port: 0,
        path: '/ws',
        sessionSecret: SECRET,
        maxPlayers: 4,
        levelId: FOGTEST_LEVEL.id,
        allowedOrigins: null,
        requireDiscordTickets: false,
        telemetry: new MemoryTelemetry(),
        pvsFile: 'data/gibt-es-nicht.pvs',
      }),
    ).rejects.toThrow(/PVS/);
  });
});

describe('Server: Start mit dem Sichtbarkeits-Worker (docs/design/M3.md 11)', () => {
  const base = {
    host: '127.0.0.1',
    port: 0,
    path: '/ws',
    sessionSecret: SECRET,
    maxPlayers: 4,
    levelId: FOGTEST_LEVEL.id,
    allowedOrigins: null,
    requireDiscordTickets: false,
    autoTick: false,
  };

  /** Ein Worker mit eigenem Code statt der echten Berechnung (data:-Adresse, kein Lader nötig). */
  const brokenWorker = (code: string): WorkerVisibility =>
    new WorkerVisibility({
      level: FOGTEST_LEVEL,
      pvs: openPvs(FOGTEST_LEVEL),
      limits: resolveLimits(),
      entry: new URL(`data:text/javascript,${encodeURIComponent(code)}`),
    });

  it('wartet auf den Worker: Wenn der Server steht, kann der Worker schon rechnen', async () => {
    const server = await startGameServer({
      ...base,
      telemetry: new MemoryTelemetry(),
      visibilityWorker: true,
    });
    try {
      const visibility = server.shard.world.visibility;
      expect(visibility).toBeInstanceOf(WorkerVisibility);
      // ready() ist schon entschieden: Sein Folgeschritt läuft vor einem, der erst jetzt entsteht.
      const state = await Promise.race([
        (visibility as WorkerVisibility).ready().then(() => 'bereit'),
        Promise.resolve().then(() => 'offen'),
      ]);
      expect(state).toBe('bereit');
      // Schon der erste Tick bekommt eine gerechnete Zeile, nicht die Regel für einen Ausfall.
      server.shard.tick();
      expect(await (visibility as WorkerVisibility).settle()).toBe(true);
      expect(visibility.row(0).tick).toBe(server.shard.currentTick);
    } finally {
      await server.close();
    }
  });

  it('startet nicht, wenn der Worker beim Hochfahren ausfällt, und räumt ihn weg', async () => {
    const visibility = brokenWorker('throw new Error("Absichtlicher Absturz beim Start");');
    await expect(
      startGameServer({ ...base, telemetry: new MemoryTelemetry(), visibility }),
    ).rejects.toThrow(/Sichtbarkeits-Worker ist nicht gestartet/);
    await visibility.closed();
    // Weggeräumt: Ein weiterer Frame startet keinen neuen Worker mehr.
    expect(visibility.row(0).tick).toBe(-1);
  });

  it('startet nicht, wenn der Worker hängt: Nach der Frist endet der Start mit einer Meldung', async () => {
    const visibility = brokenWorker('setInterval(() => {}, 1000);');
    const startedAt = Date.now();
    await expect(
      startGameServer({
        ...base,
        telemetry: new MemoryTelemetry(),
        visibility,
        visibilityReadyTimeoutMs: 300,
      }),
    ).rejects.toThrow(/nicht rechtzeitig bereit/);
    expect(Date.now() - startedAt).toBeLessThan(5000);
    await visibility.closed();
  });
});

describe('Mitschnitt (CaptureSink)', () => {
  it('bekommt pro Tick das Interest-Protokoll jedes Betrachters und jedes gesendete Byte', async () => {
    const interestLog: { tick: number; viewer: string; targets: string[]; reasons: string[] }[] =
      [];
    const sentLog: { tick: number; viewer: string; bytes: number }[] = [];
    const capture: CaptureSink = {
      interest(tick, viewer, view) {
        interestLog.push({
          tick,
          viewer: viewer.uid,
          targets: view.entities.map((entry) => entry.target.uid),
          reasons: view.entities.map((entry) => entry.reason),
        });
      },
      sent(tick, viewer, bytes) {
        sentLog.push({ tick, viewer: viewer.uid, bytes: bytes.byteLength });
      },
    };
    h = await createHarness({
      capture,
      visible: (viewer, target) => !(viewer.uid === 'a' && target.uid === 'c'),
    });
    const a = h.join('a', 'A', { party: 1 });
    const b = h.join('b', 'B', { party: 1 });
    const c = h.join('c');
    h.ticks(3, everyone([a, b, c]));
    expect(interestLog).toHaveLength(9);
    const lastA = interestLog.filter((entry) => entry.viewer === 'a').at(-1)!;
    expect(lastA).toEqual({ tick: h.world.tick, viewer: 'a', targets: ['b'], reasons: ['team'] });
    const lastC = interestLog.filter((entry) => entry.viewer === 'c').at(-1)!;
    expect(lastC.targets.sort()).toEqual(['a', 'b']);
    expect(lastC.reasons).toEqual(['potential', 'potential']);
    // Jede Nachricht ab dem ersten Tick steht im Mitschnitt: Snapshots und der Name fürs Team.
    // Seit M4 folgt Welcome die Nachricht Round. Beide kommen vor dem ersten Interest-Protokoll
    // und nennen keine Figur.
    for (const conn of [a, b, c]) {
      const uid = h.playerOf(conn).uid;
      const logged = sentLog.filter((entry) => entry.viewer === uid);
      expect(conn.sent[1]).toMatchObject({ type: 'round' });
      // Welcome, Round und seit M5 Env stehen vor dem ersten Interest-Protokoll.
      const afterWelcome = conn.sent.length - 3;
      expect(logged).toHaveLength(afterWelcome);
      // Seit M5: Welcome hat 45 Byte (levelHash statt env), danach kommt Env (auch nicht im
      // Mitschnitt, erst die alle 900 Ticks).
      const welcomeBytes = 45 + ROUND_MESSAGE_BYTES + ENV_MESSAGE_BYTES;
      expect(logged.reduce((sum, entry) => sum + entry.bytes, 0)).toBe(
        conn.totalBytes - welcomeBytes,
      );
    }
    expect(sentLog.filter((entry) => entry.viewer === 'a')).toHaveLength(3 + 1);
  });
});

describe('Schutz des Client-Bundles', () => {
  it('behandelt Sichtbarkeits-Tabellen und Server-Daten der Level als Server-Code', () => {
    for (const id of [
      '@heatrush/game-server',
      '/repo/apps/game-server/src/visibility/pvs.ts',
      '/repo/apps/game-server/src/content/loot.ts',
      'C:\\repo\\apps\\game-server\\src\\visibility\\types.ts',
      '/somewhere/else/game-server/src/content/fogtest.server.ts',
      '/repo/apps/game-server/data/2.pvs',
      '/tmp/kopie/2.pvs',
      './level.pvs?url',
      // Die Werkzeuge des Servers binden Tabellen und Server-Daten über relative Pfade ein.
      '@heatrush/pvs-bake',
      '@heatrush/fogcheck',
      '/repo/tools/pvs-bake/src/index.ts',
      '/repo/tools/fogcheck/src/reference.ts',
    ]) {
      expect(isServerCode(id), id).toBe(true);
    }
    for (const id of [
      '@heatrush/content',
      '/repo/packages/content/src/fogtest.ts',
      '/repo/packages/sim/src/hide.ts',
      '/repo/apps/client/src/pvsync.ts',
    ]) {
      expect(isServerCode(id), id).toBe(false);
    }
  });
});
