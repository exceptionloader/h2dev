import { CONTAINER_KINDS, FOGTEST_LEVEL, type DoorDef } from '@heatrush/content';
import {
  Activity,
  Button,
  EventType,
  MAX_CONTENTS_ITEMS,
  ObjectKind,
  ObjectState,
  SoundKind,
  type ContentsEvent,
  type InputMessage,
} from '@heatrush/protocol';
import { INTERACT } from '@heatrush/sim';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { ensurePvs, type PreparedPvs } from '../../../tools/fogcheck/src/index';
import {
  FOGTEST_SERVER,
  LOOT_TABLES,
  type ContainerDef,
  type LifecycleSystem,
  type MovementApi,
  type ObjectsSystem,
  type Player,
  type SoundSystem,
} from '../src/index';
import { doorBounds, pointInDoor } from '../src/systems/objects';
import { createHarness, type FakeConnection, type Harness, type HarnessOptions } from './helpers';

type Fields = Partial<Omit<InputMessage, 'type' | 'tick'>>;

interface Actor {
  conn: FakeConnection;
  player: Player;
}

let h: Harness;
let actors: Actor[] = [];
let objects: ObjectsSystem;

/** Blockviertel. Jeder sieht jeden: Hier geht es um die Regeln der Türen und Container. */
async function setup(options: HarnessOptions = {}): Promise<void> {
  h = await createHarness({ level: FOGTEST_LEVEL, visible: () => true, ...options });
  actors = [];
  objects = h.system<ObjectsSystem>('objects');
}

// Reine Rechentests bauen keinen Shard: Läuft einer allein (-t), gibt es noch keinen.
afterEach(() => h?.dispose());

function join(uid: string, side: 'crew' | 'police' = 'crew'): Actor {
  const conn = h.join(uid, uid, { side });
  const actor = { conn, player: h.player(uid) };
  actors.push(actor);
  return actor;
}

/** Stellt eine Figur auf eine Lauffläche (Testabkürzung statt hinlaufen). */
function place(actor: Actor, x: number, z: number, floor = 0): void {
  actor.player.state = { x, y: floor + 0.05, z, vx: 0, vy: 0, vz: 0, flags: 0 };
}

/** Jede verbundene Figur schickt pro Tick genau eine Eingabe: die aus plan oder eine ohne Tasten. */
function run(count: number, ...plan: (readonly [Actor, Fields | ((i: number) => Fields)])[]): void {
  for (let i = 0; i < count; i++) {
    for (const actor of actors) {
      if (actor.conn.closed) continue;
      const entry = plan.find(([who]) => who === actor)?.[1] ?? {};
      const fields = typeof entry === 'function' ? entry(i) : entry;
      h.input(actor.conn, { ...fields, tick: h.shard.currentTick + 1 });
    }
    h.ticks(1);
  }
}

const use = (id: number): Fields => ({ buttons: Button.Interact, target: id });

function doorAt(x: number, z: number): DoorDef {
  const door = (FOGTEST_LEVEL.doors ?? []).find((d) => d.center[0] === x && d.center[2] === z);
  if (!door) throw new Error(`Keine Tür bei ${x}, ${z}`);
  return door;
}

function containerAt(x: number, z: number): ContainerDef {
  const found = FOGTEST_SERVER.containers.find(
    (c) => Math.abs(c.position[0] - x) < 1e-6 && Math.abs(c.position[2] - z) < 1e-6,
  );
  if (!found) throw new Error(`Kein Container bei ${x}, ${z}`);
  return found;
}

/** Südtür von Haus 2/2 (Mitte bei -32, -32): zu Beginn geschlossen. Draußen ist Süden. */
const DOOR = doorAt(-32, -51.8);
const OUTSIDE = { x: -32, z: -53.3 };
const INSIDE = { x: -32, z: -50.3 };
/** Südtür von Haus 3/3: zu Beginn offen. */
const OPEN_DOOR = doorAt(32, 12.2);
/** Kasse im Erdgeschoss von Haus 2/2 an der Südwand (klein: 45 Ticks). */
const REGISTER = containerAt(-42, -51.2);
const AT_REGISTER = { x: -42, z: -49.8 };
/** Tresor im Obergeschoss von Haus 2/2 an der Nordwand (groß: 90 Ticks). */
const SAFE = containerAt(-36, -12.8);
const UPPER_FLOOR = 3.5;

function contentsOf(actor: Actor): ContentsEvent[] {
  return actor.conn
    .events()
    .flatMap((message) => message.events)
    .filter((event): event is ContentsEvent => event.type === EventType.Contents);
}

/** Zustand eines Objekts, wie der Client der Figur ihn zuletzt gemeldet bekam. */
function reported(actor: Actor, id: number): ObjectState | undefined {
  // Türen und Container tragen ObjectState. Seit Protokoll 4 ist state je Art ein anderes Feld.
  return actor.conn.lastSnapshot()!.objects.find((record) => record.id === id)?.state as
    ObjectState | undefined;
}

// ---------------------------------------------------------------------------

describe('Türen (docs/design/M3.md 4.8)', () => {
  it('schaltet eine Tür mit einem Tastendruck im selben Tick um: Verdecker, Zustand für alle, Geräusch', async () => {
    await setup();
    const a = join('a');
    const watcher = join('w');
    place(a, OUTSIDE.x, OUTSIDE.z);
    place(watcher, -32, -60);
    run(8);
    const noise = vi.spyOn(h.system<SoundSystem>('sound'), 'noise');
    expect(objects.isDoorClosed(DOOR.id)).toBe(true);
    expect(reported(watcher, DOOR.id)).toBe(ObjectState.Closed);

    run(1, [a, use(DOOR.id)]);
    expect(objects.isDoorClosed(DOOR.id)).toBe(false);
    expect(objects.stateOf(DOOR.id)).toBe(ObjectState.Open);
    expect(h.sim.isOccluderActive(DOOR.id)).toBe(false);
    expect(noise.mock.calls).toEqual([[a.player, SoundKind.Door]]);
    // Die Interaktion dauert einen Tick: Danach läuft nichts mehr.
    expect(a.player.comp.interact.target).toBeNull();
    run(INTERACT.doorCooldownTicks - 1);
    // Wer die Tür sieht, bekommt den neuen Zustand als Datensatz.
    for (const viewer of [a, watcher]) {
      expect(reported(viewer, DOOR.id)).toBe(ObjectState.Open);
      expect(
        viewer.conn.lastSnapshot()!.objects.find((record) => record.id === DOOR.id),
      ).toMatchObject({ kind: ObjectKind.Door });
    }
    // Und wieder zu.
    run(1, [a, use(DOOR.id)]);
    expect(objects.isDoorClosed(DOOR.id)).toBe(true);
    expect(noise).toHaveBeenCalledTimes(2);
  });

  it('blockiert geschlossen die Bewegung und gibt sie offen frei', async () => {
    await setup();
    const a = join('a');
    place(a, OUTSIDE.x, OUTSIDE.z);
    run(5);
    // Blick nach +z (Norden), geradeaus gegen die Tür.
    run(60, [a, { moveZ: 127, yaw: 0 }]);
    expect(a.player.state.z).toBeLessThan(DOOR.center[2] - DOOR.halfExtents[2]);
    run(1, [a, use(DOOR.id)]);
    expect(objects.isDoorClosed(DOOR.id)).toBe(false);
    run(60, [a, { moveZ: 127, yaw: 0 }]);
    expect(a.player.state.z).toBeGreaterThan(DOOR.center[2] + 1);
  });

  it('Abklingzeit: frühestens 15 Ticks nach dem letzten Schalten, pro Tür und nicht pro Spieler', async () => {
    await setup();
    const a = join('a');
    const b = join('b');
    place(a, OUTSIDE.x, OUTSIDE.z);
    place(b, INSIDE.x, INSIDE.z);
    run(8);
    run(1, [a, use(DOOR.id)]);
    expect(objects.isDoorClosed(DOOR.id)).toBe(false);
    // Halten schaltet nicht noch einmal, auch nicht nach der Abklingzeit.
    run(INTERACT.doorCooldownTicks * 3, [a, use(DOOR.id)]);
    expect(objects.isDoorClosed(DOOR.id)).toBe(false);
    run(1);
    run(1, [a, use(DOOR.id)]);
    expect(objects.isDoorClosed(DOOR.id)).toBe(true);
    const toggled = h.world.tick;
    // Angriff: Zwei Spieler drücken abwechselnd, um die Tür flackern zu lassen.
    for (let tick = 1; tick < INTERACT.doorCooldownTicks; tick++) {
      const presser = tick % 2 === 0 ? a : b;
      run(1, [presser, use(DOOR.id)]);
      expect(objects.isDoorClosed(DOOR.id), `Tick ${tick}`).toBe(true);
    }
    expect(h.world.stats.get('interact_denied_busy')).toBeGreaterThan(0);
    run(1);
    run(1, [b, use(DOOR.id)]);
    expect(h.world.tick - toggled).toBe(INTERACT.doorCooldownTicks + 1);
    expect(objects.isDoorClosed(DOOR.id)).toBe(false);
  });

  it('Tür-Spam: 300 Ticks Dauerdrücken schalten höchstens alle 15 Ticks', async () => {
    await setup();
    const a = join('a');
    place(a, OUTSIDE.x, OUTSIDE.z);
    run(8);
    const revision = h.sim.occluderRevision;
    run(300, [a, (i) => (i % 2 === 0 ? use(DOOR.id) : {})]);
    const toggles = h.sim.occluderRevision - revision;
    expect(toggles).toBeGreaterThan(0);
    expect(toggles).toBeLessThanOrEqual(300 / INTERACT.doorCooldownTicks);
  });

  it('schließt nicht auf Figur: weder auf eine fremde noch auf die eigene', async () => {
    await setup();
    const a = join('a');
    const b = join('b');
    place(a, OUTSIDE.x, OUTSIDE.z);
    run(8);
    run(1, [a, use(DOOR.id)]);
    expect(objects.isDoorClosed(DOOR.id)).toBe(false);
    run(INTERACT.doorCooldownTicks);
    // b steht mitten in der Türöffnung oder nur mit dem Rücken in der Türebene: Die Tür bleibt
    // offen. Sonst steckte die Figur danach in Geometrie.
    for (const z of [DOOR.center[2], DOOR.center[2] + 0.45]) {
      place(b, DOOR.center[0], z);
      run(3);
      run(1, [a, use(DOOR.id)]);
      expect(objects.isDoorClosed(DOOR.id), `z=${z}`).toBe(false);
      const at = b.player.state;
      expect(h.sim.isInsideGeometry(at.x, at.y, at.z)).toBe(false);
      run(1);
    }
    expect(h.world.stats.get('interact_denied_state')).toBe(2);
    // Auch wer selbst in der Tür steht, schließt sie nicht um sich herum.
    place(b, INSIDE.x, INSIDE.z + 5);
    place(a, DOOR.center[0], DOOR.center[2] - 0.3);
    run(3);
    run(1, [a, use(DOOR.id)]);
    expect(objects.isDoorClosed(DOOR.id)).toBe(false);
    // Tritt die Figur heraus, schließt die Tür.
    place(a, OUTSIDE.x, OUTSIDE.z);
    run(3);
    run(1, [a, use(DOOR.id)]);
    expect(objects.isDoorClosed(DOOR.id)).toBe(true);
  });

  it('lässt eine Figur, die nicht Teil der Welt ist, keine Tür blockieren', async () => {
    await setup();
    const a = join('a');
    const gone = join('g');
    place(a, 32, 10.7);
    run(8);
    expect(objects.isDoorClosed(OPEN_DOOR.id)).toBe(false);
    // Wie eine Leiche nach 2 Sekunden: an ihrem Platz geführt, aber aus der Welt genommen.
    h.system<MovementApi>('movement').detach(gone.player, {
      x: OPEN_DOOR.center[0],
      y: 0.05,
      z: OPEN_DOOR.center[2],
    });
    run(1, [a, use(OPEN_DOOR.id)]);
    expect(objects.isDoorClosed(OPEN_DOOR.id)).toBe(true);
  });

  it('schaltet nicht aus 2,1 m, nicht durch die Decke und nicht für Betäubte oder Tote', async () => {
    await setup();
    const a = join('a');
    const life = h.system<LifecycleSystem>('lifecycle');
    const attempt = (): void => {
      run(3);
      run(2, [a, use(DOOR.id)]);
      run(1);
      expect(objects.isDoorClosed(DOOR.id)).toBe(true);
    };
    place(a, OUTSIDE.x, DOOR.center[2] - 2.1);
    attempt();
    // Im Obergeschoss genau über der Tür: waagerecht nah, senkrecht zu weit.
    place(a, INSIDE.x, INSIDE.z, UPPER_FLOOR);
    attempt();
    expect(h.world.stats.get('interact_denied_range')).toBe(2);
    place(a, OUTSIDE.x, OUTSIDE.z);
    run(3);
    life.stun(a.player, 30);
    attempt();
    run(30);
    life.breakProtection(a.player);
    life.applyDamage(a.player, 100, null);
    attempt();
    expect(h.world.stats.get('interact_denied_state')).toBe(2);
    expect(h.telemetry.violations()).toEqual([]);
  });

  it('rechnet gedrehte Türen im eigenen Koordinatensystem und umschließt sie für die Figur-Prüfung', () => {
    // 90° um die Hochachse: Die Tür steht quer, ihre lange Seite zeigt nach z.
    const half = Math.SQRT1_2;
    const rotated: DoorDef = {
      id: DOOR.id,
      center: [10, 1.1, 20],
      halfExtents: [0.7, 1.1, 0.1],
      rotation: [0, half, 0, half],
      closed: true,
    };
    const bounds = doorBounds(rotated);
    expect(bounds.center).toEqual({ x: 10, y: 1.1, z: 20 });
    expect(bounds.halfExtents.x).toBeCloseTo(0.1, 6);
    expect(bounds.halfExtents.y).toBeCloseTo(1.1, 6);
    expect(bounds.halfExtents.z).toBeCloseTo(0.7, 6);
    expect(pointInDoor(rotated, 10.05, 1.1, 20.6, 0.01)).toBe(true);
    expect(pointInDoor(rotated, 10.6, 1.1, 20, 0.01)).toBe(false);
    // Ohne Drehung bleibt der Quader, wie er ist.
    expect(doorBounds(DOOR).halfExtents).toEqual({ x: 0.7, y: 1.1, z: 0.1 });
    expect(pointInDoor(DOOR, -32.6, 1.1, -51.8, 0.01)).toBe(true);
    expect(pointInDoor(DOOR, -32.6, 1.1, -51.6, 0.01)).toBe(false);
  });
});

// ---------------------------------------------------------------------------

/**
 * Red-Team M3-RT-1 „Türzustand als Radar“ (Entwurf 7): Den Zustand einer Tür oder eines
 * Containers bekommt jeder, dessen PVS-Zelle das Objekt in ihrer Objektliste hat. Gebacken wird
 * diese Liste mit allen Türen offen und um einen Ring Nachbarzellen erweitert (Entwurf 4.3). So
 * erreicht der Zustand auch Zellen ohne eigene Sicht auf das Objekt. Gemessen: Die Zelle des
 * Beobachters hat 0 Punkte mit Sicht auf die Tür, die 8 Zellen ihres Rings 292.
 */
describe('Türzustand als Radar (Red-Team M3-RT-1, gebackene Tabelle)', () => {
  let prepared: PreparedPvs;

  beforeAll(async () => {
    prepared = await ensurePvs(FOGTEST_LEVEL);
  }, 180_000);

  /** Blinder Ort im Erdgeschoss eines geschlossenen Hauses, 126 m von der Tür entfernt. */
  const BLIND = { x: -150, z: -96 };
  /**
   * Tresor im Obergeschoss von Haus 1/1 an der Nordwand (gleicher Grundriss wie Haus 2/2, um
   * 64 m versetzt). Die Zelle des Beobachters führt ihn in ihrer Liste, ohne Sicht auf ihn.
   */
  const FAR_SAFE = containerAt(-100, -76.8);

  interface Radar {
    /** Zustand beim Client des Beobachters vor dem ersten Vorgang (undefined: nie gemeldet). */
    before: ObjectState | undefined;
    /** Zustand des Objekts im Server nach jedem Vorgang. */
    server: (ObjectState | undefined)[];
    /** Derselbe Zustand, wie der Client des Beobachters ihn danach hält. */
    watcher: (ObjectState | undefined)[];
    /** Zustand beim Client des Beobachters nach jedem Tick der Vorgänge, nicht nur am Ende. */
    during: (ObjectState | undefined)[];
    /** Bekam der Beobachter den Öffnenden je als Figur? */
    openerSeen: boolean;
    distance: number;
  }

  interface Scene {
    target: number;
    center: readonly [number, number, number];
    /** Standort des Öffnenden auf der Lauffläche floor. */
    at: { x: number; z: number; floor: number };
    /** Pro Vorgang: so lange Interact halten, dann so lange loslassen (Ticks). */
    hold: number;
    rest: number;
    times: number;
  }

  /** Vor der Tür: ein Druck schaltet, danach die Abklingzeit abwarten. Viermal. */
  const DOOR_SCENE: Scene = {
    target: DOOR.id,
    center: DOOR.center,
    at: { x: OUTSIDE.x, z: OUTSIDE.z, floor: 0 },
    hold: 1,
    rest: INTERACT.doorCooldownTicks + 1,
    times: 4,
  };
  /** Vor dem Tresor: die volle Dauer halten, einmal (ein Container geht nur einmal auf). */
  const SAFE_SCENE: Scene = {
    target: FAR_SAFE.id,
    center: FAR_SAFE.position,
    at: { x: FAR_SAFE.position[0], z: FAR_SAFE.position[2] - 1.4, floor: UPPER_FLOOR },
    hold: INTERACT.containerTicks.large,
    rest: 4,
    times: 1,
  };

  /** Der Öffnende bedient das Objekt, der Beobachter am blinden Ort schaut nur zu. */
  async function stageRadar(scene: Scene): Promise<Radar> {
    // Echte Sichtbarkeit mit der gebackenen Tabelle: kein Drehbuch, das jeden alles sehen lässt.
    h = await createHarness({ level: FOGTEST_LEVEL, pvs: prepared.pvs });
    actors = [];
    objects = h.system<ObjectsSystem>('objects');
    const opener = join('opener');
    const watcher = join('watcher');
    place(opener, scene.at.x, scene.at.z, scene.at.floor);
    place(watcher, BLIND.x, BLIND.z);
    let openerSeen = false;
    // Die Spur beginnt erst mit dem ersten Vorgang: Davor ist der Bezug (before) noch offen.
    const during: (ObjectState | undefined)[] = [];
    let tracking = false;
    const step = (count: number, fields: Fields = {}): void => {
      for (let i = 0; i < count; i++) {
        run(1, [opener, fields]);
        if (h.handleOf(watcher.conn, opener.player) !== 0) openerSeen = true;
        if (tracking) during.push(reported(watcher, scene.target));
      }
    };
    // Bis der Öffnende das Objekt gemeldet bekam: Erst dann darf er es anwählen.
    step(8);
    const radar: Radar = {
      // Vor dem ersten Vorgang festgehalten: Der Stand nach dem ersten wäre schon verraten.
      before: reported(watcher, scene.target),
      server: [],
      watcher: [],
      during,
      openerSeen: false,
      distance: Math.hypot(BLIND.x - scene.center[0], BLIND.z - scene.center[2]),
    };
    tracking = true;
    for (let time = 0; time < scene.times; time++) {
      step(scene.hold, use(scene.target));
      step(scene.rest);
      radar.server.push(objects.stateOf(scene.target));
      radar.watcher.push(reported(watcher, scene.target));
    }
    radar.openerSeen = openerSeen;
    return radar;
  }

  /**
   * Die Forderung: Der Client des Beobachters hält bis zum Schluss den Stand von vor dem ersten
   * Vorgang, nach jedem Tick. Verglichen wird mit dem Stand davor, nicht mit dem nach dem ersten
   * Vorgang: Sonst bestünde eine halbe Lösung, die nur den ersten Wechsel verrät.
   */
  function expectNoRadar(radar: Radar): void {
    const stale = radar.watcher.map(() => radar.before);
    expect(radar.watcher, 'Zustand beim Beobachter nach jedem Vorgang').toEqual(stale);
    const changed = radar.during.filter((state) => state !== radar.before);
    expect(changed, 'abweichender Zustand beim Beobachter in einem Tick').toEqual([]);
  }

  it('die Forderung erkennt auch einen Beobachter, der nur den ersten Wechsel mitbekommt', () => {
    const { Open, Closed } = ObjectState;
    const sealed: Radar = {
      before: Closed,
      server: [Open, Closed, Open, Closed],
      watcher: [Closed, Closed, Closed, Closed],
      during: [Closed, Closed, Closed, Closed, Closed, Closed],
      openerSeen: false,
      distance: 126,
    };
    expect(() => expectNoRadar(sealed)).not.toThrow();
    // Nie gemeldet ist ebenso dicht.
    const unknown = { ...sealed, before: undefined };
    expect(() =>
      expectNoRadar({ ...unknown, watcher: [undefined, undefined], during: [undefined] }),
    ).not.toThrow();
    // Lernt „zu → offen“ und dann nichts mehr: Das ist schon das Signal „jemand ist an Tür X“.
    // Die Spur bleibt hier unauffällig, damit allein der Vergleich der Proben anschlagen muss.
    expect(() => expectNoRadar({ ...sealed, watcher: [Open, Open, Open, Open] })).toThrow();
    // Ein Wechsel hin und zurück zwischen zwei Proben fällt nur in der Spur nach jedem Tick auf.
    expect(() => expectNoRadar({ ...sealed, during: [Closed, Open, Closed] })).toThrow();
  });

  it('Aufbau: Die Tür schaltet viermal, der Beobachter ist 126 m entfernt und sieht den Öffnenden nie', async () => {
    const radar = await stageRadar(DOOR_SCENE);
    expect(radar.server).toEqual([
      ObjectState.Open,
      ObjectState.Closed,
      ObjectState.Open,
      ObjectState.Closed,
    ]);
    expect(radar.during).toHaveLength(4 * (DOOR_SCENE.hold + DOOR_SCENE.rest));
    expect(radar.distance).toBeGreaterThan(120);
    expect(radar.openerSeen).toBe(false);
  });

  // TODO(HR): Bekannte Lücke bis M6 (docs/OFFEN.md, Abschnitt M3, Eintrag M3-RT-1, verschoben
  // in M5). Heute folgt der Client des Beobachters jedem Wechsel (offen, zu, offen, zu), der Test
  // scheitert also wie erwartet. Mit der Ring-Abstimmung in M6 bekommen Zustandswechsel nur noch
  // die Zellen der Blickpunkte des Betrachters: Dann besteht der Test, it.fails schlägt an und wird
  // zu it.
  it.fails(
    'ein Beobachter ohne Sicht auf die Tür bekommt keinen der vier Wechsel mit',
    async () => {
      expectNoRadar(await stageRadar(DOOR_SCENE));
    },
  );

  it('Aufbau Container: Der Tresor geht auf, der Beobachter ist über 50 m entfernt und sieht den Öffnenden nie', async () => {
    expect(FAR_SAFE.id).toBe(0xe001);
    expect(CONTAINER_KINDS[FAR_SAFE.kind]!.size).toBe('large');
    const radar = await stageRadar(SAFE_SCENE);
    expect(radar.server).toEqual([ObjectState.Open]);
    expect(radar.during).toHaveLength(SAFE_SCENE.hold + SAFE_SCENE.rest);
    expect(radar.distance).toBeGreaterThan(50);
    expect(radar.openerSeen).toBe(false);
  });

  // TODO(HR): Dieselbe Lücke bis M6 über denselben Weg (collectObjects mit Ring): Heute geht der
  // Zustand des Tresors beim Beobachter von zu auf offen. Wird mit dem Test oben zu it.
  it.fails('ein Beobachter ohne Sicht auf den Tresor bekommt sein Öffnen nicht mit', async () => {
    expectNoRadar(await stageRadar(SAFE_SCENE));
  });
});

// ---------------------------------------------------------------------------

describe('Container (docs/design/M3.md 4.8, Prompt 8.2 "Loot und Container")', () => {
  it('kein Inhalt vor Ablauf der Dauer: Er entsteht erst beim Öffnen und geht nur an den Öffnenden', async () => {
    await setup();
    const a = join('a');
    const watcher = join('w');
    place(a, AT_REGISTER.x, AT_REGISTER.z);
    place(watcher, AT_REGISTER.x + 1, AT_REGISTER.z);
    run(8);
    const rolls = vi.spyOn(h.world.random, 'int');
    const ticks = INTERACT.containerTicks.small;
    expect(CONTAINER_KINDS[REGISTER.kind]!.size).toBe('small');

    run(ticks - 1, [a, use(REGISTER.id)]);
    // Bis hierhin gibt es den Inhalt nirgends: nicht beim Client und nicht im Server.
    expect(contentsOf(a)).toEqual([]);
    expect(objects.stateOf(REGISTER.id)).toBe(ObjectState.Closed);
    expect(rolls).not.toHaveBeenCalled();
    expect(a.conn.lastSnapshot()!.self).toMatchObject({
      activity: Activity.Open,
      activityLeft: 1,
      activityTarget: REGISTER.id,
    });
    expect(h.seen(watcher.conn, a.player)).toMatchObject({ activity: Activity.Open, left: 1 });

    run(1, [a, use(REGISTER.id)]);
    expect(rolls).toHaveBeenCalledTimes(1);
    const contents = contentsOf(a);
    expect(contents).toHaveLength(1);
    expect(contents[0]!.object).toBe(REGISTER.id);
    const table = LOOT_TABLES[REGISTER.table]!;
    expect(contents[0]!.items.length).toBeLessThanOrEqual(table.max);
    for (const item of contents[0]!.items) {
      expect(table.entries.map((entry) => entry.item)).toContain(item);
    }
    expect(objects.stateOf(REGISTER.id)).toBe(ObjectState.Open);
    // Wer daneben steht, sieht nur, dass der Container offen ist. Den Inhalt bekommt er nie.
    run(8, [a, use(REGISTER.id)]);
    expect(contentsOf(watcher)).toEqual([]);
    expect(reported(watcher, REGISTER.id)).toBe(ObjectState.Open);
    expect(
      watcher.conn.lastSnapshot()!.objects.find((record) => record.id === REGISTER.id),
    ).toMatchObject({ kind: ObjectKind.Container, containerType: REGISTER.kind });
    // Weiterhalten öffnet nicht noch einmal.
    expect(contentsOf(a)).toHaveLength(1);
  });

  it('behält den Inhalt für die Runde: Wer später öffnet, braucht wieder die volle Zeit und sieht dasselbe', async () => {
    await setup();
    const a = join('a');
    const b = join('b');
    place(a, AT_REGISTER.x, AT_REGISTER.z);
    place(b, AT_REGISTER.x + 0.5, AT_REGISTER.z);
    run(8);
    const ticks = INTERACT.containerTicks.small;
    run(ticks, [a, use(REGISTER.id)]);
    const first = contentsOf(a)[0]!;
    const rolls = vi.spyOn(h.world.random, 'int');
    run(1);
    // Ein schon geöffneter Container geht nicht schneller auf: Die Dauer verrät nichts.
    run(ticks - 1, [b, use(REGISTER.id)]);
    expect(contentsOf(b)).toEqual([]);
    run(1, [b, use(REGISTER.id)]);
    expect(contentsOf(b)).toEqual([first]);
    expect(rolls).not.toHaveBeenCalled();
    expect(contentsOf(a)).toHaveLength(1);
  });

  it('Öffnen aus 3 m oder durch die Wand scheitert', async () => {
    await setup();
    const a = join('a');
    const ticks = INTERACT.containerTicks.small;
    // 3 m entfernt im selben Raum.
    place(a, REGISTER.position[0], REGISTER.position[2] + 3);
    run(8);
    run(ticks * 2, [a, use(REGISTER.id)]);
    expect(h.world.stats.get('interact_denied_range')).toBe(1);
    run(1);
    // Draußen vor der Südwand: 1,8 m entfernt, aber die Wand steht dazwischen. Der Container
    // wird dem Client hier sogar gemeldet (ohne gebackene Tabelle), öffnen lässt er sich nicht.
    place(a, REGISTER.position[0], REGISTER.position[2] - 1.8);
    run(8);
    expect(reported(a, REGISTER.id)).toBe(ObjectState.Closed);
    run(ticks * 2, [a, use(REGISTER.id)]);
    expect(h.world.stats.get('interact_denied_sight')).toBe(1);
    expect(contentsOf(a)).toEqual([]);
    expect(objects.stateOf(REGISTER.id)).toBe(ObjectState.Closed);
    expect(a.conn.snapshots().every((s) => s.self.activity === Activity.None)).toBe(true);
  });

  it('bricht ab bei Loslassen, Bewegung, anderem Ziel und Schuss: Die gehaltene Zeit verfällt', async () => {
    await setup();
    const a = join('a');
    place(a, AT_REGISTER.x, AT_REGISTER.z);
    run(8);
    const ticks = INTERACT.containerTicks.small;
    const interrupts: (() => void)[] = [
      () => run(1),
      () => {
        place(a, AT_REGISTER.x + 0.31, AT_REGISTER.z);
        run(1, [a, use(REGISTER.id)]);
        place(a, AT_REGISTER.x, AT_REGISTER.z);
      },
      () => run(1, [a, use(DOOR.id)]),
      () => run(1, [a, { ...use(REGISTER.id), buttons: Button.Interact | Button.Fire }]),
    ];
    for (const interrupt of interrupts) {
      // Angriff "Instant-Open": kurz vor Schluss abbrechen und sofort weitermachen.
      run(ticks - 1, [a, use(REGISTER.id)]);
      interrupt();
      expect(a.player.comp.interact.target).toBeNull();
      run(ticks - 1, [a, use(REGISTER.id)]);
      expect(contentsOf(a)).toEqual([]);
      run(1);
    }
    expect(objects.stateOf(REGISTER.id)).toBe(ObjectState.Closed);
    run(ticks, [a, use(REGISTER.id)]);
    expect(contentsOf(a)).toHaveLength(1);
  });

  it('braucht für einen großen Container 90 Ticks, leer und voll gleich lang', async () => {
    await setup();
    const a = join('a');
    place(a, SAFE.position[0], SAFE.position[2] - 1.4, UPPER_FLOOR);
    run(10);
    expect(CONTAINER_KINDS[SAFE.kind]!.size).toBe('large');
    run(INTERACT.containerTicks.large - 1, [a, use(SAFE.id)]);
    expect(contentsOf(a)).toEqual([]);
    run(1, [a, use(SAFE.id)]);
    expect(contentsOf(a)).toHaveLength(1);
  });

  it('würfelt 0 bis 12 Einträge aus world.random und nie mehr als die Grenze im Server erlaubt', async () => {
    const ticks = INTERACT.containerTicks.small;
    const openAll = async (options: HarnessOptions): Promise<number[][]> => {
      await setup(options);
      const a = join('a');
      const registers = FOGTEST_SERVER.containers.filter(
        (container) => CONTAINER_KINDS[container.kind]!.size === 'small',
      );
      expect(registers).toHaveLength(16);
      for (const register of registers) {
        place(a, register.position[0], register.position[2] + 1.4);
        run(6);
        run(ticks, [a, use(register.id)]);
        run(1);
      }
      const all = contentsOf(a);
      expect(all.map((event) => event.object)).toEqual(registers.map((register) => register.id));
      return all.map((event) => event.items);
    };
    const normal = await openAll({});
    const table = LOOT_TABLES[REGISTER.table]!;
    for (const items of normal) {
      expect(items.length).toBeGreaterThanOrEqual(table.min);
      expect(items.length).toBeLessThanOrEqual(Math.min(table.max, MAX_CONTENTS_ITEMS));
    }
    // Der Inhalt ist nicht fest: Verschiedene Container haben verschiedenen Inhalt.
    expect(new Set(normal.map((items) => items.join(','))).size).toBeGreaterThan(1);
    h.dispose();
    const capped = await openAll({ limits: { interact: { maxContainerItems: 1 } } });
    for (const items of capped) expect(items.length).toBeLessThanOrEqual(1);
  });
});
