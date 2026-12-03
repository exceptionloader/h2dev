/**
 * Ereignis-Filter der Netzschicht (docs/design/M3.md 4.5 und Abschnitt 7 "Ereignisse"): Ein
 * Ereignis verrät nie mehr als der Snapshot. Zeugen sind genau die, denen die Figur übertragen
 * wird, Entitäts-Felder tragen die Handles des Empfängers, und wer eine genannte Figur nicht
 * kennt, bekommt die verhüllte Fassung oder nichts.
 */
import { SnapshotState } from '@heatrush/client-core';
import {
  ArrestKind,
  CONTAINER_ID_BASE,
  EVENTS_HEADER_BYTES,
  EventType,
  Faction,
  FeedKind,
  HitZone,
  ID_SELF,
  MAX_EVENTS_BYTES,
  MAX_EVENTS_PER_MESSAGE,
  MAX_SNAPSHOT_BYTES,
  ShotImpact,
  SoundKind,
  SoundRange,
  eventSize,
  isHandle,
  isTeamSlot,
  type ServerEvent,
  type ShotEvent,
} from '@heatrush/protocol';
import { afterEach, describe, expect, it } from 'vitest';
import {
  DEFAULT_LIMITS,
  EVENT_RANKS,
  eventRank,
  reserveEventBytes,
  selectEvents,
  type CaptureSink,
  type InterestSystem,
  type LifecycleSystem,
  type OutgoingEvent,
  type Player,
} from '../src/index';
import { createHarness, type FakeConnection, type Harness } from './helpers';

let h: Harness;

afterEach(() => h?.dispose());

const everyone = (conns: readonly FakeConnection[]) => (): void =>
  conns.forEach((conn) => h.input(conn));

/** Alle Ereignisse, die eine Verbindung seit dem Tick `since` bekommen hat. */
const received = (conn: FakeConnection, since = 0): ServerEvent[] =>
  conn
    .events()
    .filter((message) => message.tick > since)
    .flatMap((message) => message.events);

const shot = (
  shooter: number,
  end: [number, number, number] = [5, 1, 5],
  impact = 1,
): ShotEvent => ({
  type: EventType.Shot,
  shooter,
  weapon: 1,
  ox: 0,
  oy: 1.5,
  oz: 0,
  ex: end[0],
  ey: end[1],
  ez: end[2],
  impact: impact as ShotEvent['impact'],
});

/** Die Figur, die ein Ereignis nennt (Handle des Empfängers), oder undefined. */
function namedEntity(event: ServerEvent): number | undefined {
  switch (event.type) {
    case EventType.Shot:
      return event.shooter;
    case EventType.Died:
    case EventType.Stunned:
      return event.victim;
    case EventType.Arrested:
      return event.suspect;
    default:
      return undefined;
  }
}

/** Sucht die vier Bytes einer float32-Zahl (Little Endian) in einem Paket. */
function containsFloat(bytes: Uint8Array, value: number): boolean {
  const needle = new Uint8Array(new Float32Array([value]).buffer);
  for (let at = 0; at + 4 <= bytes.byteLength; at++) {
    if (
      bytes[at] === needle[0] &&
      bytes[at + 1] === needle[1] &&
      bytes[at + 2] === needle[2] &&
      bytes[at + 3] === needle[3]
    ) {
      return true;
    }
  }
  return false;
}

describe('Zeugen und Handles', () => {
  it('schickt ein Ereignis nur denen, die die Figur übertragen bekommen, jedem mit seinem eigenen Handle', async () => {
    h = await createHarness({
      visible: (viewer, target) => !(viewer.uid === 'blind' && target.uid === 'shooter'),
    });
    const shooterConn = h.join('shooter');
    const one = h.join('one');
    const two = h.join('two', 'Zwei', { side: 'police' });
    const blind = h.join('blind');
    const all = [shooterConn, one, two, blind];
    h.ticks(4, everyone(all));
    const shooter = h.player('shooter');
    const since = h.world.tick;
    h.world.emit({
      event: shot(shooter.id),
      to: { kind: 'witnesses', of: [{ kind: 'player', id: shooter.id }] },
    });
    h.world.emit({ event: shot(shooter.id), to: { kind: 'player', id: shooter.id } });
    h.ticks(1, everyone(all));

    const forOne = received(one, since);
    const forTwo = received(two, since);
    expect(forOne).toEqual([shot(h.handleOf(one, shooter))]);
    expect(forTwo).toEqual([shot(h.handleOf(two, shooter))]);
    // Zwei Zeugen, zwei verschiedene Handles: Über die ID lässt sich niemand wiedererkennen.
    expect(namedEntity(forOne[0]!)).not.toBe(namedEntity(forTwo[0]!));
    expect(isHandle(namedEntity(forOne[0]!)!)).toBe(true);
    // Die Shard-ID des Schützen (seine Welcome.playerId) steht in keinem Ereignis an andere.
    expect(namedEntity(forOne[0]!)).not.toBe(shooter.id);
    // Wer den Schützen nicht bekommt, erfährt nichts von dem Schuss.
    expect(received(blind, since)).toEqual([]);
    // Der Schütze ist kein Zeuge seiner selbst. Sein eigenes Ereignis nennt ihn als ID_SELF.
    expect(received(shooterConn, since)).toEqual([shot(ID_SELF)]);
  });

  it('nennt ein Teammitglied unter seinem festen Platz', async () => {
    h = await createHarness({ visible: () => true });
    const a = h.join('a', 'Anna', { party: 3 });
    const b = h.join('b', 'Ben', { party: 3 });
    h.ticks(4, everyone([a, b]));
    const ben = h.player('b');
    h.world.emit({
      event: { type: EventType.Stunned, victim: ben.id },
      to: { kind: 'witnesses', of: [{ kind: 'player', id: ben.id }] },
    });
    h.ticks(1, everyone([a, b]));
    const [event] = received(a);
    expect(isTeamSlot(namedEntity(event!)!)).toBe(true);
    expect(namedEntity(event!)).toBe(h.handleOf(a, ben));
  });

  it('behandelt den Nachlauf wie die Snapshots: Zeuge, solange die Figur übertragen wird, danach nicht mehr', async () => {
    let hidden = false;
    h = await createHarness({ visible: (_viewer, target) => !(hidden && target.uid === 'target') });
    const watcher = h.join('watcher');
    const targetConn = h.join('target');
    h.ticks(4, everyone([watcher, targetConn]));
    const target = h.player('target');
    const interest = h.system<InterestSystem>('interest');
    hidden = true;
    let witnessed = 0;
    let silent = 0;
    for (let tick = 0; tick < DEFAULT_LIMITS.fog.lingerTicks + 4; tick++) {
      const since = h.world.tick;
      h.world.emit({
        event: { type: EventType.Died, victim: target.id },
        to: { kind: 'witnesses', of: [{ kind: 'player', id: target.id }] },
      });
      h.ticks(1, everyone([watcher, targetConn]));
      const transmitted = interest.handleOf(h.player('watcher'), target) !== 0;
      expect(received(watcher, since)).toHaveLength(transmitted ? 1 : 0);
      if (transmitted) witnessed++;
      else silent++;
    }
    expect(witnessed).toBeGreaterThan(0);
    expect(silent).toBeGreaterThan(0);
  });

  it('gibt einem toten Betrachter keine Ereignisse über Figuren mehr, nur noch seine eigenen', async () => {
    h = await createHarness({ visible: () => true });
    const deadConn = h.join('dead');
    const other = h.join('other');
    h.ticks(4, everyone([deadConn, other]));
    const dead = h.player('dead');
    const otherPlayer = h.player('other');
    dead.comp.life.protectedUntilTick = 0;
    const life = h.system<LifecycleSystem>('lifecycle');
    expect(life.applyDamage(dead, 1000, null).killed).toBe(true);
    h.ticks(2, everyone([deadConn, other]));
    expect(h.handleOf(deadConn, otherPlayer)).toBe(0);
    const since = h.world.tick;
    h.world.emit({
      event: shot(otherPlayer.id),
      to: { kind: 'witnesses', of: [{ kind: 'player', id: otherPlayer.id }] },
    });
    h.world.emit({
      event: { type: EventType.Feed, kind: FeedKind.Knockout, actor: 'Wer', subject: 'Du' },
      to: { kind: 'player', id: dead.id },
    });
    h.ticks(1, everyone([deadConn, other]));
    expect(received(deadConn, since)).toEqual([
      { type: EventType.Feed, kind: FeedKind.Knockout, actor: 'Wer', subject: 'Du' },
    ]);
  });
});

describe('Verhüllte Fassung', () => {
  it('Schuss auf verdecktes Opfer verrät dessen Ort nicht', async () => {
    // Jede Nachricht an "blind" als Rohbytes, wie ein ESP-Client sie mitschneiden würde.
    const raw: Uint8Array[] = [];
    const capture: CaptureSink = {
      interest: () => undefined,
      sent: (_tick, viewer, bytes) => {
        if (viewer.uid === 'blind') raw.push(bytes.slice());
      },
    };
    h = await createHarness({
      capture,
      visible: (viewer, target) => !(viewer.uid === 'blind' && target.uid === 'victim'),
    });
    const shooterConn = h.join('shooter');
    const victimConn = h.join('victim', 'Opfer', { side: 'police' });
    const seer = h.join('seer');
    const blind = h.join('blind');
    const all = [shooterConn, victimConn, seer, blind];
    h.ticks(4, everyone(all));
    const shooter = h.player('shooter');
    const victim = h.player('victim');
    expect(h.handleOf(blind, victim)).toBe(0);
    raw.length = 0;

    // Die Schussbahn endet am Opfer. Die verhüllte Fassung endet an der Wand dahinter.
    const atVictim: [number, number, number] = [victim.state.x + 0.125, 1.4375, victim.state.z];
    const behind: [number, number, number] = [61.5, 1.25, -47.75];
    const full = shot(shooter.id, atVictim, ShotImpact.Character);
    const veiled = shot(shooter.id, behind, ShotImpact.World);
    const since = h.world.tick;
    h.world.emit({
      event: full,
      veiled,
      needs: [victim.id],
      to: { kind: 'witnesses', of: [{ kind: 'player', id: shooter.id }] },
    });
    // HitConfirm verrät, dass da jemand steht: nur für den, der das Opfer übertragen bekommt.
    for (const viewer of [h.player('seer'), h.player('blind')]) {
      h.world.emit({
        event: { type: EventType.HitConfirm, zone: HitZone.Torso, lethal: false },
        needs: [victim.id],
        to: { kind: 'player', id: viewer.id },
      });
    }
    h.ticks(1, everyone(all));

    expect(received(seer, since)).toEqual([
      { ...full, shooter: h.handleOf(seer, shooter) },
      { type: EventType.HitConfirm, zone: HitZone.Torso, lethal: false },
    ]);
    // Das Opfer kennt sich selbst: volle Fassung.
    expect(received(victimConn, since)).toEqual([
      { ...full, shooter: h.handleOf(victimConn, shooter) },
    ]);
    // Wer das Opfer nicht bekommt: Einschlag in der Welt, kein Treffer an einer Figur, kein HitConfirm.
    expect(received(blind, since)).toEqual([{ ...veiled, shooter: h.handleOf(blind, shooter) }]);
    // In seinen Rohbytes steht weder der echte Endpunkt noch die Lage des Opfers.
    expect(raw.length).toBeGreaterThan(0);
    for (const bytes of raw) {
      for (const value of [atVictim[0], atVictim[1], victim.state.x, victim.state.z]) {
        expect(containsFloat(bytes, value)).toBe(false);
      }
    }
    // Gegenprobe: Der verhüllte Endpunkt ist zu finden, die Suche taugt also.
    expect(raw.some((bytes) => containsFloat(bytes, behind[0]))).toBe(true);
  });

  it('schickt nichts, wenn es keine verhüllte Fassung gibt oder auch sie eine unbekannte Figur nennt', async () => {
    h = await createHarness({
      visible: (viewer, target) => viewer.uid !== 'blind' || target.uid === 'seen',
    });
    const blind = h.join('blind');
    const seenConn = h.join('seen');
    const unseenConn = h.join('unseen');
    const all = [blind, seenConn, unseenConn];
    h.ticks(4, everyone(all));
    const viewer = h.player('blind');
    const seen = h.player('seen');
    const unseen = h.player('unseen');
    const since = h.world.tick;
    const cases: OutgoingEvent[] = [
      // Nennt eine Figur, die er nicht bekommt.
      { event: { type: EventType.Died, victim: unseen.id }, to: { kind: 'player', id: viewer.id } },
      // Braucht eine Figur, die er nicht bekommt, ohne verhüllte Fassung.
      {
        event: shot(seen.id),
        needs: [unseen.id],
        to: { kind: 'witnesses', of: [{ kind: 'player', id: seen.id }] },
      },
      // Auch die verhüllte Fassung nennt die Unbekannte.
      {
        event: shot(seen.id),
        needs: [unseen.id],
        veiled: { type: EventType.Stunned, victim: unseen.id },
        to: { kind: 'witnesses', of: [{ kind: 'player', id: seen.id }] },
      },
      // Zeuge wäre er nur über die Unbekannte.
      {
        event: shot(unseen.id),
        to: { kind: 'witnesses', of: [{ kind: 'player', id: unseen.id }] },
      },
      // Eine Shard-ID, die es nicht gibt.
      {
        event: { type: EventType.Arrested, suspect: 9999, kind: ArrestKind.Taser },
        to: { kind: 'all' } as never,
      },
    ];
    for (const outgoing of cases.slice(0, 4)) h.world.emit(outgoing);
    // Zum Vergleich ein Ereignis, das ankommen muss.
    h.world.emit({
      event: { type: EventType.Died, victim: seen.id },
      to: { kind: 'witnesses', of: [{ kind: 'player', id: seen.id }] },
    });
    h.ticks(1, everyone(all));
    expect(received(blind, since)).toEqual([
      { type: EventType.Died, victim: h.handleOf(blind, seen) },
    ]);
    // Nichts davon zählt als verworfen: Es war nie für ihn bestimmt.
    expect(viewer.droppedEvents).toBe(0);

    // Dasselbe direkt am Filter: Die Shard-ID kommt nie durch, auch nicht über "all".
    const direct = selectEvents(viewer, (id) => (id === seen.id ? 300 : 0), cases);
    expect(direct).toEqual({ events: [], bytes: 0, dropped: 0 });
  });

  it('emit an alle mit Entität schlägt fehl', async () => {
    h = await createHarness();
    const conn = h.join('a');
    h.ticks(2, everyone([conn]));
    const id = h.player('a').id;
    const radar: ServerEvent[] = [
      shot(id),
      { type: EventType.Died, victim: id },
      { type: EventType.Stunned, victim: id },
      { type: EventType.Arrested, suspect: id, kind: ArrestKind.Surrender },
      { type: EventType.Damage, amount: 10, fromYaw: 0 },
      { type: EventType.Sound, kind: SoundKind.Shot, sector: 3, range: SoundRange.Mid, volume: 2 },
      { type: EventType.Contents, object: CONTAINER_ID_BASE, items: [1] },
    ];
    const harmless: ServerEvent = { type: EventType.HitConfirm, zone: HitZone.Head, lethal: true };
    for (const event of radar) {
      // Ein Radar an Fog-of-War vorbei: weder an alle noch an eine ganze Seite.
      expect(() => h.world.emit({ event, to: { kind: 'all' } })).toThrow(/darf nicht/);
      expect(() => h.world.emit({ event, to: { kind: 'faction', faction: Faction.Crew } })).toThrow(
        /darf nicht/,
      );
      // Auch nicht versteckt in der verhüllten Fassung.
      expect(() => h.world.emit({ event: harmless, veiled: event, to: { kind: 'all' } })).toThrow(
        /darf nicht/,
      );
    }
    // Nichts davon ist im Ausgang gelandet.
    h.ticks(1, everyone([conn]));
    expect(received(conn)).toEqual([]);
    // Ohne Entität und Ort geht es.
    h.world.emit({ event: harmless, to: { kind: 'faction', faction: Faction.Crew } });
    h.ticks(1, everyone([conn]));
    expect(received(conn)).toEqual([harmless]);
  });
});

describe('Ereignisse und Snapshot gehören zusammen', () => {
  it('nennt nie ein Handle, das der Client noch nicht hält, auch wenn die Figur erst später ins Paket passt', async () => {
    let reveal = false;
    h = await createHarness({ visible: (viewer) => viewer.uid !== 'v' || reveal });
    const crowd = Array.from({ length: 79 }, (_, i) => h.join(`c-${i}`));
    const viewerConn = h.join('v');
    const all = [...crowd, viewerConn];
    h.ticks(4, everyone(all));
    const state = new SnapshotState();
    let index = 0;
    let named = 0;
    let largest = 0;
    /** Spielt die Nachrichten in der Reihenfolge auf der Leitung nach. */
    const replay = (): void => {
      for (; index < viewerConn.sent.length; index++) {
        const message = viewerConn.sent[index]!;
        if (message.type === 'snapshot') state.apply(message);
        if (message.type !== 'events') continue;
        expect(message.events.length).toBeLessThanOrEqual(MAX_EVENTS_PER_MESSAGE);
        for (const event of message.events) {
          const handle = namedEntity(event);
          if (handle === undefined) continue;
          named++;
          expect(state.entities.has(handle)).toBe(true);
          expect(state.tick).toBe(message.tick);
        }
      }
    };
    replay();
    // Alle 79 tauchen auf einmal auf, und jede schießt sofort: Die meisten passen erst in die
    // nächsten Pakete. Ihre Schüsse aus diesem Tick kommen dann gar nicht, nie verfrüht.
    reveal = true;
    const viewer = h.player('v');
    for (let tick = 0; tick < 4; tick++) {
      for (const conn of crowd) {
        const shooter = h.playerOf(conn);
        h.world.emit({
          event: shot(shooter.id),
          to: { kind: 'witnesses', of: [{ kind: 'player', id: shooter.id }] },
        });
      }
      const before = viewerConn.totalBytes;
      h.ticks(1, everyone(all));
      largest = Math.max(largest, viewerConn.totalBytes - before);
      replay();
    }
    expect(named).toBeGreaterThan(0);
    expect(state.entities.size).toBe(79);
    // Snapshot und Ereignisse zusammen nie über 1.000 Byte, die Ereignisse nie über 320.
    expect(largest).toBeLessThanOrEqual(MAX_SNAPSHOT_BYTES);
    expect(largest).toBeGreaterThan(900);
    for (const message of viewerConn.events()) {
      const bytes = message.events.reduce(
        (sum, event) => sum + eventSize(event),
        EVENTS_HEADER_BYTES,
      );
      expect(bytes).toBeLessThanOrEqual(MAX_EVENTS_BYTES);
    }
    expect(viewer.droppedEvents).toBeGreaterThan(0);
  });

  it('holt Ereignisse nach einer Pause nicht nach', async () => {
    h = await createHarness({ visible: () => true });
    const slow = h.join('slow');
    const other = h.join('other');
    h.ticks(4, everyone([slow, other]));
    const target = h.player('other');
    slow.buffered = DEFAULT_LIMITS.maxSendBufferBytes + 1;
    h.world.emit({
      event: shot(target.id),
      to: { kind: 'witnesses', of: [{ kind: 'player', id: target.id }] },
    });
    const ack = slow.lastSnapshot()!.tick;
    h.ticks(1, () => {
      h.input(slow, { ackTick: ack });
      h.input(other);
    });
    slow.buffered = 0;
    h.ticks(3, () => {
      h.input(slow, { ackTick: slow.lastSnapshot()!.tick });
      h.input(other);
    });
    expect(received(slow)).toEqual([]);
    expect(received(other)).toEqual([]);
  });
});

describe('Grenzen und Rang', () => {
  it('ordnet Spielstand vor eigener Spur, Geräusch und fremder Spur', () => {
    const player = { kind: 'player', id: 1 } as const;
    const witnesses = { kind: 'witnesses', of: [{ kind: 'player', id: 2 }] } as const;
    expect(EVENT_RANKS).toBe(4);
    expect(
      eventRank({ type: EventType.HitConfirm, zone: HitZone.Head, lethal: false }, player),
    ).toBe(0);
    expect(eventRank({ type: EventType.Damage, amount: 1, fromYaw: 0 }, player)).toBe(0);
    expect(eventRank({ type: EventType.Died, victim: 2 }, witnesses)).toBe(0);
    expect(
      eventRank({ type: EventType.Contents, object: CONTAINER_ID_BASE, items: [] }, player),
    ).toBe(0);
    expect(
      eventRank(
        { type: EventType.Feed, kind: FeedKind.Arrested, actor: 'a', subject: 'b' },
        player,
      ),
    ).toBe(0);
    expect(eventRank(shot(1), player)).toBe(1);
    expect(
      eventRank(
        {
          type: EventType.Sound,
          kind: SoundKind.Step,
          sector: 0,
          range: SoundRange.Near,
          volume: 1,
        },
        player,
      ),
    ).toBe(2);
    expect(eventRank(shot(2), witnesses)).toBe(3);
  });

  it('lässt im großen Gefecht fremde Schuss-Spuren verfallen, nie den eigenen Treffer oder den Inhalt des Containers', async () => {
    h = await createHarness({ visible: () => true });
    const me = h.join('me');
    const others = Array.from({ length: 12 }, (_, i) => h.join(`o-${i}`));
    const all = [me, ...others];
    h.ticks(4, everyone(all));
    const viewer = h.player('me');
    const players = others.map((conn) => h.playerOf(conn));
    const toMe = { kind: 'player', id: viewer.id } as const;
    const since = h.world.tick;

    // Reihenfolge wie im Tick: erst das Gefecht (combat), danach die Systeme, die später laufen.
    const foreign = players.map((player) => shot(player.id, [player.id, 1, 2]));
    foreign.forEach((event, index) =>
      h.world.emit({
        event,
        to: { kind: 'witnesses', of: [{ kind: 'player', id: players[index]!.id }] },
      }),
    );
    const sounds: ServerEvent[] = [1, 5, 9].map((sector) => ({
      type: EventType.Sound,
      kind: SoundKind.Shot,
      sector,
      range: SoundRange.Far,
      volume: 1,
    }));
    const own: ServerEvent[] = [shot(viewer.id, [1, 1, 1]), shot(viewer.id, [2, 2, 2])];
    const state: ServerEvent[] = [
      { type: EventType.HitConfirm, zone: HitZone.Torso, lethal: true },
      { type: EventType.Damage, amount: 30, fromYaw: 100 },
      { type: EventType.Contents, object: CONTAINER_ID_BASE + 2, items: [4, 4, 8] },
      { type: EventType.Feed, kind: FeedKind.Knockout, actor: 'Anna', subject: 'Ben' },
    ];
    for (const event of [...sounds, ...own, ...state]) h.world.emit({ event, to: toMe });
    h.world.emit({
      event: { type: EventType.Died, victim: players[0]!.id },
      to: { kind: 'witnesses', of: [{ kind: 'player', id: players[0]!.id }] },
    });
    h.ticks(1, everyone(all));

    const got = received(me, since);
    const bytes = got.reduce((sum, event) => sum + eventSize(event), EVENTS_HEADER_BYTES);
    expect(bytes).toBeLessThanOrEqual(MAX_EVENTS_BYTES);
    // Alles, was den Spielstand betrifft, die eigenen Spuren und die Geräusche sind da ...
    for (const event of [...sounds, ...state]) expect(got).toContainEqual(event);
    expect(got).toContainEqual({ type: EventType.Died, victim: h.handleOf(me, players[0]!) });
    expect(
      got.filter((event) => event.type === EventType.Shot && event.shooter === ID_SELF),
    ).toHaveLength(2);
    // ... von den zwölf fremden Spuren nur so viele, wie noch passen: die ältesten.
    const foreignGot = got.filter(
      (event): event is ShotEvent => event.type === EventType.Shot && event.shooter !== ID_SELF,
    );
    expect(foreignGot).toHaveLength(7);
    expect(foreignGot.map((event) => event.ex)).toEqual(
      players.slice(0, 7).map((player) => player.id),
    );
    expect(viewer.droppedEvents).toBe(5);
    // Im Paket stehen sie in der Reihenfolge, in der sie entstanden sind.
    expect(got.map((event) => event.type)).toEqual([
      ...Array.from({ length: 7 }, () => EventType.Shot),
      ...sounds.map(() => EventType.Sound),
      EventType.Shot,
      EventType.Shot,
      EventType.HitConfirm,
      EventType.Damage,
      EventType.Contents,
      EventType.Feed,
      EventType.Died,
    ]);
    // Die anderen sehen je elf fremde Spuren: Zehn passen, eine verfällt. Eine Zeile Telemetrie
    // für den ganzen Tick, gezählt wird pro Client.
    for (const player of players) expect(player.droppedEvents).toBe(1);
    expect(h.telemetry.events).toContainEqual({
      type: 'events_dropped',
      tick: h.world.tick,
      clients: 13,
      count: 5 + 12,
    });
  });

  it('sendet höchstens 32 Ereignisse, die wichtigeren zuerst gewählt', () => {
    const viewer = { id: 7, faction: Faction.Crew } as unknown as Player;
    const toViewer = { kind: 'player', id: 7 } as const;
    const sound = (sector: number): ServerEvent => ({
      type: EventType.Sound,
      kind: SoundKind.Step,
      sector,
      range: SoundRange.Near,
      volume: 1,
    });
    const hit: ServerEvent = { type: EventType.HitConfirm, zone: HitZone.Legs, lethal: false };
    const events: OutgoingEvent[] = [
      ...Array.from({ length: 10 }, (_, i) => ({ event: sound(i), to: toViewer })),
      ...Array.from({ length: 30 }, () => ({ event: hit, to: toViewer })),
      { event: hit, to: { kind: 'player', id: 8 } as const },
    ];
    const selected = selectEvents(viewer, () => 0, events);
    expect(selected.events).toHaveLength(MAX_EVENTS_PER_MESSAGE);
    expect(selected.dropped).toBe(8);
    // Alle 30 Treffer, dazu die zwei ältesten Geräusche, in der Reihenfolge des Entstehens.
    expect(selected.events).toEqual([sound(0), sound(1), ...Array.from({ length: 30 }, () => hit)]);
    expect(selected.bytes).toBe(EVENTS_HEADER_BYTES + 2 * 5 + 30 * 3);
    // Ein knapperes Paket (der Snapshot war groß): Der Rang entscheidet auch hier.
    const tight = selectEvents(viewer, () => 0, events, EVENTS_HEADER_BYTES + 30 * 3 + 4);
    expect(tight.events).toEqual(Array.from({ length: 30 }, () => hit));
    expect(tight.dropped).toBe(10);
    // Nichts für ihn: kein Paket, nichts verworfen.
    expect(selectEvents(viewer, () => 0, events.slice(40))).toEqual({
      events: [],
      bytes: 0,
      dropped: 0,
    });
  });

  it('reserviert für die Ereignisse höchstens 320 Byte des Pakets', () => {
    const viewer = { id: 7, faction: Faction.Crew } as unknown as Player;
    const known = { has: (id: number): boolean => id === 2 };
    const few: OutgoingEvent[] = [
      { event: shot(2), to: { kind: 'witnesses', of: [{ kind: 'player', id: 2 }] } },
      { event: shot(3), to: { kind: 'witnesses', of: [{ kind: 'player', id: 3 }] } },
      {
        event: { type: EventType.HitConfirm, zone: HitZone.Head, lethal: false },
        veiled: shot(2),
        to: { kind: 'player', id: 7 },
      },
    ];
    // Der Schuss von 2 und das Ereignis an ihn selbst mit seiner größeren verhüllten Fassung.
    expect(reserveEventBytes(viewer, known, few)).toBe(EVENTS_HEADER_BYTES + 29 + 29);
    expect(reserveEventBytes(viewer, known, [few[1]!])).toBe(0);
    const many = Array.from({ length: 40 }, () => few[0]!);
    expect(reserveEventBytes(viewer, known, many)).toBe(MAX_EVENTS_BYTES);
  });
});
