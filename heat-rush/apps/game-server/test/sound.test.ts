import { FOGTEST_LEVEL, type HideSpotDef, type LevelDef } from '@heatrush/content';
import {
  Button,
  CRIME_TARGET_ID_BASE,
  EventType,
  HELICOPTER_ID,
  HidePhase,
  PlayerStatus,
  SOUND_SECTORS,
  SoundKind,
  SoundRange,
  StateFlag,
  eventSize,
  quantizePos,
  type InputMessage,
  type ServerEvent,
  type SoundEvent,
} from '@heatrush/protocol';
import { anglesTo, type Angles } from '@heatrush/redteam';
import { CAMERA, INTERACT, SNEAK_SPEED, cameraPosition } from '@heatrush/sim';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  DEFAULT_LIMITS,
  MAX_HEALTH,
  type CaptureSink,
  type HideSystem,
  type LifecycleSystem,
  type OutgoingEvent,
  type Player,
  type Pvs,
  type System,
  type Vehicle,
} from '../src/index';
import {
  LOOP_INTERVAL_TICKS,
  MAX_QUEUED_NOISES,
  VEHICLE_SOUND_RANGE,
  type SoundSystem,
} from '../src/systems/sound';
import type { VehiclesSystem } from '../src/systems/vehicles';
import { VisBit } from '../src/visibility/types';
import {
  createHarness,
  openPvs,
  type FakeConnection,
  type Harness,
  type HarnessOptions,
} from './helpers';

type Fields = Partial<Omit<InputMessage, 'type' | 'tick'>>;

interface Actor {
  conn: FakeConnection;
  player: Player;
}

/** Ein Sound-Ereignis mit dem Tick des Pakets, in dem es ankam. */
interface Heard extends SoundEvent {
  tick: number;
}

/**
 * Freifläche: 640 × 640 m ebener Boden ohne Hindernis. Hier zählen nur Entfernungen, und die
 * größte Hörweite (Schuss, 200 m) passt in jede Richtung hinein.
 */
const FIELD: LevelDef = {
  id: 77,
  name: 'Freifläche',
  killY: -25,
  spawns: [
    { position: [0, 0.05, 0], yaw: 0, side: 'crew' },
    { position: [4, 0.05, 0], yaw: 0, side: 'police' },
  ],
  boxes: [{ id: 'ground', kind: 'ground', center: [0, -0.5, 0], halfExtents: [320, 0.5, 320] }],
  bounds: { center: [0, 20, 0], halfExtents: [320, 40, 320] },
};

/** Ohne Abweichung: Richtung und Entfernung kommen genau so an, wie sie sind. */
const EXACT = { angleOffsetMax: 0, rangeFactorSpread: 0 };
const SOUND = DEFAULT_LIMITS.sound;

let h: Harness;
let actors: Actor[] = [];
let sound: SoundSystem;
let life: LifecycleSystem;
/** Wer wen übertragen bekommt. Standard in dieser Datei: niemand irgendwen. */
let sees: (viewer: Player, target: Player) => boolean = () => false;
/**
 * Läuft einmal mitten im nächsten Tick, nach allen Spielsystemen und vor interest.update():
 * So entsteht ein Geräusch wie bei combat im Tick selbst, nicht zwischen zwei Ticks.
 */
let inTick: (() => void) | null = null;
const SCRIPT: System = {
  name: 'test-script',
  tick: () => {
    const action = inTick;
    inTick = null;
    action?.();
  },
};

async function setup(options: HarnessOptions = {}): Promise<void> {
  sees = () => false;
  inTick = null;
  h = await createHarness({
    level: FIELD,
    visible: (viewer, target) => sees(viewer, target),
    extraSystems: [SCRIPT],
    ...options,
  });
  actors = [];
  sound = h.system<SoundSystem>('sound');
  life = h.system<LifecycleSystem>('lifecycle');
}

/** Wie setup(), aber ohne Abweichung von Richtung und Entfernung. */
function setupExact(options: HarnessOptions = {}): Promise<void> {
  return setup({
    ...options,
    limits: { ...options.limits, sound: { ...EXACT, ...options.limits?.sound } },
  });
}

afterEach(() => h.dispose());

function join(uid: string, side: 'crew' | 'police' = 'crew', party = 0): Actor {
  const conn = h.join(uid, uid, { side, party });
  const actor = { conn, player: h.player(uid) };
  actors.push(actor);
  return actor;
}

/** Stellt eine Figur auf den Boden (Testabkürzung statt hinlaufen). */
function place(actor: Actor, x: number, z: number): void {
  actor.player.state = { x, y: 0.05, z, vx: 0, vy: 0, vz: 0, flags: 0 };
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

function eventsOf(actor: Actor): ServerEvent[] {
  return actor.conn.events().flatMap((message) => message.events);
}

/** Alle Geräusche, die bei einer Figur ankamen, optional nur eine Art. */
function heard(actor: Actor, kind?: SoundKind): Heard[] {
  const result: Heard[] = [];
  for (const message of actor.conn.events()) {
    for (const event of message.events) {
      if (event.type !== EventType.Sound) continue;
      if (kind === undefined || event.kind === kind) result.push({ ...event, tick: message.tick });
    }
  }
  return result;
}

/** Die Quelle macht jetzt ein Geräusch. Verteilt wird es im nächsten Tick. */
function emit(source: Actor, kind: SoundKind): void {
  sound.noise(source.player, kind);
}

/** Ein Geräusch und der Tick, in dem es verteilt wird. Liefert, was listener neu gehört hat. */
function emitAndHear(source: Actor, kind: SoundKind, listener: Actor): Heard[] {
  const before = heard(listener).length;
  emit(source, kind);
  run(1);
  return heard(listener).slice(before);
}

const SPRINT: Fields = { moveZ: 127, buttons: Button.Sprint };
const WALK: Fields = { moveZ: 127 };

/** Punkt im Abstand radius und in Richtung degrees (0° = +Z, im Uhrzeigersinn) von der Mitte. */
function polar(radius: number, degrees: number): { x: number; z: number } {
  const angle = (degrees * Math.PI) / 180;
  return { x: radius * Math.sin(angle), z: radius * Math.cos(angle) };
}

// ---------------------------------------------------------------------------

describe('Hörweiten (docs/design/M3.md 4.9)', () => {
  it.each([
    ['Schuss', SoundKind.Shot, SOUND.rangeShot],
    ['Taser', SoundKind.Taser, SOUND.rangeTaser],
    ['Tür', SoundKind.Door, SOUND.rangeDoor],
    ['Versteck', SoundKind.Hide, SOUND.rangeHide],
  ] as const)(
    '%s: bis zur Hörweite zu hören, einen halben Meter dahinter nicht',
    async (_name, kind, range) => {
      await setupExact();
      const source = join('s');
      const inside = join('in');
      const outside = join('out');
      place(source, 0, 0);
      place(inside, 0, range - 0.5);
      place(outside, 0, -(range + 0.5));
      run(5);

      emit(source, kind);
      run(1);
      expect(heard(inside)).toHaveLength(1);
      expect(heard(inside)[0]).toMatchObject({ kind, tick: h.world.tick });
      expect(heard(outside)).toEqual([]);
      // Die Quelle selbst bekommt nie ihr eigenes Geräusch.
      expect(heard(source)).toEqual([]);
    },
  );

  it('hört einen Sprint bis 25 m und einen gehenden Schritt bis 12 m', async () => {
    await setupExact();
    const runner = join('r');
    const near = join('near');
    const mid = join('mid');
    const far = join('far');
    place(runner, 0, 0);
    // Quer zur Laufrichtung: Der Abstand ändert sich beim Laufen kaum.
    place(near, 11, 1);
    place(mid, 24, 1);
    place(far, 27, 1);
    run(5);

    run(40, [runner, WALK]);
    expect(heard(near, SoundKind.Step).length).toBeGreaterThanOrEqual(2);
    expect(heard(mid)).toEqual([]);
    expect(heard(far)).toEqual([]);

    place(runner, 0, 0);
    run(5);
    const before = heard(near).length;
    run(12, [runner, SPRINT]);
    expect(heard(near).length).toBeGreaterThan(before);
    expect(heard(mid, SoundKind.Step).length).toBeGreaterThanOrEqual(1);
    expect(heard(far)).toEqual([]);
  });

  it('halbiert die Hörweite, wenn das PVS das Zellpaar ausschließt (Dämpfung durch Wände)', async () => {
    // Eine gedachte Wand bei z = 48: Zellen nördlich davon sehen die südlichen nicht.
    const open = openPvs(FIELD);
    const north = (cell: number): boolean => cell >= open.cellOf(-320, 0, 48);
    const pvs: Pvs = {
      levelId: open.levelId,
      cellOf: (x, y, z) => open.cellOf(x, y, z),
      canSee: (a, b) => open.canSee(a, b) && north(a) === north(b),
      objectsFrom: (cell) => open.objectsFrom(cell),
    };
    await setupExact({ pvs });
    const source = join('s');
    const behindNear = join('bn');
    const behindFar = join('bf');
    const openFar = join('of');
    place(source, 0, 0);
    place(behindNear, 0, 90);
    place(behindFar, 0, 110);
    place(openFar, 0, -110);
    run(5);

    emit(source, SoundKind.Shot);
    run(1);
    // Hinter der Wand reicht der Schuss nur 100 m und klingt leiser als im Freien.
    expect(heard(behindNear)).toMatchObject([{ kind: SoundKind.Shot, volume: 1 }]);
    expect(heard(behindFar)).toEqual([]);
    expect(heard(openFar)).toMatchObject([{ kind: SoundKind.Shot, volume: 2 }]);
  });

  it('dämpft nicht, wenn eine der beiden Zellen ungültig ist', async () => {
    const open = openPvs(FIELD);
    const pvs: Pvs = {
      levelId: open.levelId,
      // Der Hörer steht für die Tabelle außerhalb der Karte.
      cellOf: (x, y, z) => (z > 100 ? -1 : open.cellOf(x, y, z)),
      canSee: (a, b) => open.canSee(a, b),
      objectsFrom: (cell) => open.objectsFrom(cell),
    };
    await setupExact({ pvs });
    const source = join('s');
    const listener = join('l');
    place(source, 0, 0);
    place(listener, 0, 150);
    run(2);
    expect(emitAndHear(source, SoundKind.Shot, listener)).toHaveLength(1);
  });

  it('Hörweite des Alarms kommt aus den Limits', async () => {
    // Startwerte stehen in limits.ts (docs/design/M4.md 4): Eine Überschreibung gilt auch für
    // die Ortsgeräusche, ohne Konstante daneben, die sie aushebelt.
    expect(SOUND).toMatchObject({ alarmRange: 120, helicopterRange: 250 });
    await setupExact({ limits: { sound: { alarmRange: 10 } } });
    const near = join('near');
    const far = join('far');
    // Mit Standardwert (120 m) hörten beide den Alarm, mit 10 m nur der nahe.
    place(near, 0, 5);
    place(far, 0, -15);
    run(5);

    sound.noiseAt(CRIME_TARGET_ID_BASE, { x: 0, y: 0.05, z: 0 }, SoundKind.Alarm);
    run(1);
    expect(heard(near)).toHaveLength(1);
    expect(heard(near)[0]).toMatchObject({ kind: SoundKind.Alarm, tick: h.world.tick });
    expect(heard(far)).toEqual([]);
  });

  it('Hörweite des Hubschraubers kommt aus den Limits', async () => {
    await setupExact({ limits: { sound: { helicopterRange: 90 } } });
    const near = join('near');
    const far = join('far');
    place(near, 0, 0);
    place(far, 60, 0);
    run(5);

    // 80 m über dem Boden: Die Hörweite gilt im Raum (near 80 m, far 100 m entfernt).
    sound.noiseAt(HELICOPTER_ID, { x: 0, y: 80.05, z: 0 }, SoundKind.Helicopter);
    run(1);
    expect(heard(near, SoundKind.Helicopter)).toHaveLength(1);
    expect(heard(far)).toEqual([]);
  });
});

// ---------------------------------------------------------------------------

describe('Schritte', () => {
  it('macht beim Sprinten alle 10 Ticks einen Schritt, beim Gehen alle 15', async () => {
    await setupExact();
    const runner = join('r');
    const listener = join('l');
    place(runner, 0, 0);
    place(listener, 10, 7);
    run(5);

    run(62, [runner, SPRINT]);
    const sprint = heard(listener, SoundKind.Step).map((step) => step.tick);
    expect(sprint.length).toBeGreaterThanOrEqual(5);
    for (let i = 1; i < sprint.length; i++) {
      expect(sprint[i]! - sprint[i - 1]!).toBe(SOUND.stepTicksSprint);
    }

    // Anhalten, zurückstellen, gehen.
    run(10);
    place(runner, 5, 0);
    place(listener, 10, 6);
    run(5);
    const from = heard(listener).length;
    run(80, [runner, WALK]);
    const walk = heard(listener, SoundKind.Step)
      .slice(from)
      .map((step) => step.tick);
    expect(walk.length).toBeGreaterThanOrEqual(4);
    // Der erste Abstand enthält noch den Rest der Phase vom Sprint davor.
    for (let i = 2; i < walk.length; i++) {
      expect(walk[i]! - walk[i - 1]!).toBe(SOUND.stepTicksWalk);
    }
    expect(heard(listener).every((event) => event.kind === SoundKind.Step)).toBe(true);
  });

  it('Schleichen macht keinen Schritt, Stehen auch nicht', async () => {
    await setupExact();
    const sneaker = join('s');
    const listener = join('l');
    place(sneaker, 0, 0);
    place(listener, 3, 4);
    run(5);

    run(60);
    // 56 von 127 auf der Achse sind 1,98 m/s: knapp unter SNEAK_SPEED.
    const startZ = sneaker.player.state.z;
    run(120, [sneaker, { moveZ: 56 }]);
    expect(sneaker.player.state.z - startZ).toBeGreaterThan(7);
    expect(Math.hypot(sneaker.player.state.vx, sneaker.player.state.vz)).toBeLessThan(SNEAK_SPEED);
    expect(heard(listener)).toEqual([]);

    // Ein Schritt mehr auf der Achse (2,02 m/s) ist zu hören: Die Grenze zieht der Server
    // aus der Geschwindigkeit der Figur, nicht aus einer Angabe des Clients.
    place(sneaker, 0, 0);
    run(40, [sneaker, { moveZ: 57 }]);
    expect(heard(listener, SoundKind.Step).length).toBeGreaterThanOrEqual(2);
  });

  it('Angriff Stotter-Lauf: In kurzen Stößen zu rennen ist nicht leiser als durchzurennen', async () => {
    await setupExact();
    const runner = join('r');
    const listener = join('l');
    place(runner, 0, 0);
    // Außerhalb der Hörweite eines gehenden Schritts (12 m), innerhalb der eines Sprints (25 m).
    place(listener, 16, 12);
    run(5);

    // Fünf Ticks rennen, sechs stehen: Kein Stoß reicht allein für einen Schritt (10 Ticks).
    // Begänne die Phase bei jedem Halt neu, fiele nie ein Schritt.
    run(220, [runner, (i) => (i % 11 < 5 ? SPRINT : {})]);
    expect(runner.player.state.z).toBeGreaterThan(15);
    const distance = Math.hypot(16 - runner.player.state.x, 12 - runner.player.state.z);
    expect(distance).toBeGreaterThan(SOUND.rangeWalk);
    expect(heard(listener, SoundKind.Step).length).toBeGreaterThanOrEqual(10);
  });

  it('Angriff: Den Schritt im Gehtempo abzupassen macht ihn nicht leiser', async () => {
    await setupExact();
    const runner = join('r');
    const listener = join('l');
    place(runner, 0, 0);
    place(listener, 18, 10);
    run(5);

    // Acht Ticks rennen, dann vier gehen, damit der fällige Schritt im Gehtempo fällt.
    for (let i = 0; i < 96; i++) {
      run(1, [runner, i % 12 < 8 ? SPRINT : WALK]);
      // Der Hörer steht die ganze Zeit außerhalb der Hörweite eines gehenden Schritts.
      const distance = Math.hypot(18 - runner.player.state.x, 10 - runner.player.state.z);
      expect(distance).toBeGreaterThan(SOUND.rangeWalk);
      expect(distance).toBeLessThan(SOUND.rangeSprint);
    }
    run(1);
    // Jeder Schritt mit einem gerannten Tick ist ein lauter Schritt: Der Hörer bekommt alle.
    expect(heard(listener, SoundKind.Step).length).toBeGreaterThanOrEqual(7);
  });

  it('Angriff Hüpfen: Wer springend rennt, macht den fälligen Schritt bei jeder Landung', async () => {
    await setupExact();
    const hopper = join('h');
    const listener = join('l');
    place(hopper, 0, -15);
    place(listener, 8, 0);
    run(5);

    const grounded = new Map<number, boolean>();
    let airTicks = 0;
    for (let i = 0; i < 132; i++) {
      // Die Sprungtaste jeden zweiten Tick neu drücken: Der Server springt nur bei neuer Flanke.
      run(1, [hopper, { moveZ: 127, buttons: Button.Sprint | (i % 2 === 0 ? Button.Jump : 0) }]);
      const onGround = (hopper.player.state.flags & StateFlag.Grounded) !== 0;
      grounded.set(h.world.tick, onGround);
      if (!onGround) airTicks++;
    }
    // Die Figur war fast die ganze Zeit in der Luft.
    expect(airTicks).toBeGreaterThan(100);
    const steps = heard(listener, SoundKind.Step);
    expect(steps.length).toBeGreaterThanOrEqual(4);
    // Ein Schritt entsteht nur am Boden (er kommt einen Tick später an).
    for (const step of steps) expect(grounded.get(step.tick - 1)).toBe(true);
  });
});

// ---------------------------------------------------------------------------

describe('Wer die Quelle übertragen bekommt, bekommt kein Sound', () => {
  it('schickt Schritte und Schüsse nur an Hörer, denen die Quelle nicht übertragen wird', async () => {
    await setupExact();
    const source = join('s');
    const watcher = join('w');
    const blind = join('b');
    sees = (viewer) => viewer === watcher.player;
    place(source, 0, 0);
    place(watcher, 6, 3);
    place(blind, -6, 3);
    run(6);
    expect(h.handleOf(watcher.conn, source.player)).not.toBe(0);
    expect(h.handleOf(blind.conn, source.player)).toBe(0);

    run(30, [source, SPRINT]);
    emit(source, SoundKind.Shot);
    emit(source, SoundKind.Door);
    run(2);
    expect(heard(watcher)).toEqual([]);
    expect(heard(blind, SoundKind.Step).length).toBeGreaterThanOrEqual(2);
    expect(heard(blind, SoundKind.Shot)).toHaveLength(1);
    expect(heard(blind, SoundKind.Door)).toHaveLength(1);
  });

  it('trennt auch bei vielen Geräuschen im selben Tick: Sound nur von den Quellen, die der Hörer nicht bekommt', async () => {
    await setupExact();
    const listener = join('l');
    place(listener, 0, 0);
    // Zwölf Quellen, jede in ihrem eigenen Sektor. Die mit gerader Nummer sieht der Hörer.
    const sources: Actor[] = [];
    for (let k = 0; k < 12; k++) {
      const actor = join(`s${k}`);
      const at = polar(20 + k, k * 22.5);
      place(actor, at.x, at.z);
      sources.push(actor);
    }
    const visible = new Set(sources.filter((_, k) => k % 2 === 0).map((actor) => actor.player));
    sees = (viewer, target) => viewer === listener.player && visible.has(target);
    run(6);
    expect(listener.conn.lastSnapshot()!.entities).toHaveLength(6);

    // Wenige Geräusche: drei Quellen, davon zwei sichtbar.
    for (const k of [0, 1, 2]) emit(sources[k]!, SoundKind.Shot);
    run(1);
    expect(heard(listener).map((event) => event.sector)).toEqual([1]);

    // Viele Geräusche: alle zwölf im selben Tick.
    for (const actor of sources) emit(actor, SoundKind.Shot);
    run(1);
    expect(
      heard(listener)
        .slice(1)
        .map((event) => event.sector),
    ).toEqual([1, 3, 5, 7, 9, 11]);
  });

  it('gilt für den Stand des Ticks, in dem das Geräusch entstand: Wer die Quelle in diesem Tick neu bekommt, hört nichts doppelt', async () => {
    await setupExact();
    const source = join('s');
    const listener = join('l');
    place(source, 0, 0);
    place(listener, 0, 20);
    run(6);
    /** Ein Schuss mitten im nächsten Tick, wie combat ihn meldet. */
    const shotInNextTick = (): void => {
      inTick = () => emit(source, SoundKind.Shot);
    };

    shotInNextTick();
    run(1);
    // Verteilt wird erst im Tick danach: Erst dann steht fest, wer die Quelle bekam.
    expect(heard(listener)).toEqual([]);
    run(1);
    expect(heard(listener)).toMatchObject([{ kind: SoundKind.Shot, tick: h.world.tick }]);

    // Im Tick des zweiten Schusses wird die Quelle dem Hörer zum ersten Mal übertragen.
    sees = () => true;
    shotInNextTick();
    run(1);
    expect(h.handleOf(listener.conn, source.player)).not.toBe(0);
    run(3);
    expect(heard(listener)).toHaveLength(1);

    // Ist die Quelle wieder weg, kommt das nächste Geräusch wieder als Sound.
    sees = () => false;
    run(h.world.limits.fog.lingerTicks + 2);
    expect(h.handleOf(listener.conn, source.player)).toBe(0);
    shotInNextTick();
    run(2);
    expect(heard(listener)).toHaveLength(2);
  });

  /** Winkel, mit denen das Fadenkreuz der Server-Kamera des Schützen auf die Brust des Ziels zeigt. */
  function aimAt(shooter: Actor, target: Actor): Angles {
    const feet = shooter.player.state;
    const t = target.player.state;
    const chest = { x: t.x, y: t.y + 1.2, z: t.z };
    let angles = anglesTo({ x: feet.x, y: feet.y + CAMERA.pivotHeight, z: feet.z }, chest);
    for (let i = 0; i < 8; i++) {
      angles = anglesTo(cameraPosition(h.sim, feet, angles.yaw, angles.pitch, false), chest);
    }
    return angles;
  }

  it('das Opfer eines unsichtbaren Schützen bekommt ihn samt Schuss-Spur und kein Sound, ein Unbeteiligter nur das Sound', async () => {
    await setupExact();
    const shooter = join('s', 'crew');
    const victim = join('v', 'police');
    const bystander = join('b', 'crew');
    // Nur der Schütze sieht sein Ziel. Dem Opfer und dem Dritten wird er nicht übertragen.
    sees = (viewer) => viewer === shooter.player;
    place(shooter, 0, 0);
    place(victim, 0, 10);
    place(bystander, 30, 0);
    life.breakProtection(victim.player);
    run(6);
    expect(h.handleOf(victim.conn, shooter.player)).toBe(0);

    const aim = aimAt(shooter, victim);
    run(2, [shooter, aim]);
    run(1, [shooter, { ...aim, buttons: Button.Fire }]);
    expect(victim.player.comp.life.health).toBeLessThan(MAX_HEALTH);
    // Derselbe Tick: Der Schütze steht beim Opfer (erzwungen), mit der Spur seines Schusses.
    const handle = h.handleOf(victim.conn, shooter.player);
    expect(handle).not.toBe(0);
    expect(eventsOf(victim)).toContainEqual(
      expect.objectContaining({ type: EventType.Shot, shooter: handle }),
    );
    run(6, [shooter, aim]);
    // Das Opfer macht den Ton aus der Entität: kein Sound, auch nicht für den ersten Schuss.
    expect(heard(victim)).toEqual([]);
    // Der Dritte kennt den Schützen nicht: keine Spur, nur ein Geräusch aus einer Richtung.
    expect(h.handleOf(bystander.conn, shooter.player)).toBe(0);
    expect(eventsOf(bystander).filter((event) => event.type === EventType.Shot)).toEqual([]);
    expect(heard(bystander)).toMatchObject([{ kind: SoundKind.Shot }]);
  });

  it('Teammitglieder ohne Sichtkontakt hören einander', async () => {
    await setupExact();
    const a = join('a', 'crew', 7);
    const b = join('b', 'crew', 7);
    place(a, 0, 0);
    place(b, 0, 40);
    run(6);
    // Nur als Marker, nicht als Entität: Den Ton kann der Client nicht selbst erzeugen.
    expect(h.handleOf(b.conn, a.player)).toBe(0);
    expect(b.conn.lastSnapshot()!.team).toHaveLength(1);
    expect(emitAndHear(a, SoundKind.Shot, b)).toHaveLength(1);
  });
});

// ---------------------------------------------------------------------------

describe('Ein Geräusch überträgt nie die Quelle (Prompt 8.2)', () => {
  /** Kommt needle irgendwo in haystack vor? */
  function contains(haystack: Uint8Array, needle: Uint8Array): boolean {
    outer: for (let start = 0; start + needle.length <= haystack.length; start++) {
      for (let index = 0; index < needle.length; index++) {
        if (haystack[start + index] !== needle[index]) continue outer;
      }
      return true;
    }
    return false;
  }

  /** Eine Position, wie sie in einem EntityRecord stünde: x i24, y i16, z i24 (1/64 m). */
  function quantized(x: number, y: number, z: number): Uint8Array {
    const bytes = new Uint8Array(8);
    const view = new DataView(bytes.buffer);
    const qx = quantizePos(x) & 0xffffff;
    const qz = quantizePos(z) & 0xffffff;
    view.setUint16(0, qx & 0xffff, true);
    view.setUint8(2, qx >> 16);
    view.setInt16(3, quantizePos(y), true);
    view.setUint16(5, qz & 0xffff, true);
    view.setUint8(7, qz >> 16);
    return bytes;
  }

  function float32(value: number): Uint8Array {
    const bytes = new Uint8Array(4);
    new DataView(bytes.buffer).setFloat32(0, value, true);
    return bytes;
  }

  it('nie eine Koordinate: Der Hörer bekommt nur Sektor, Stufe und Lautstärke, kein Byte über Ort oder Figur', async () => {
    const packets: Uint8Array[] = [];
    const capture: CaptureSink = {
      interest: () => undefined,
      sent: (_tick, viewer, bytes) => {
        if (viewer.uid === 'l') packets.push(bytes.slice());
      },
    };
    await setup({ capture });
    const source = join('s');
    const listener = join('l');
    // Krumme Koordinaten: Ein zufälliger Treffer in den Bytes ist damit ausgeschlossen.
    place(source, 37.123456, -11.654321);
    place(listener, 29.5, 3.25);
    run(5);

    const path: { x: number; y: number; z: number }[] = [];
    for (let i = 0; i < 150; i++) {
      if (i % 7 === 0) emit(source, SoundKind.Shot);
      if (i % 40 === 20) emit(source, SoundKind.Door);
      // Hin und her rennen, immer in Hörweite.
      run(1, [source, { ...SPRINT, yaw: i % 80 < 40 ? 0 : 32768 }]);
      path.push({ ...source.player.state });
      // Hörweite allein löst nie eine Übertragung aus.
      expect(h.handleOf(listener.conn, source.player)).toBe(0);
      expect(listener.conn.lastSnapshot()!.entities).toEqual([]);
      expect(listener.conn.lastSnapshot()!.team).toEqual([]);
    }

    const sounds = heard(listener);
    expect(sounds.filter((event) => event.kind === SoundKind.Step).length).toBeGreaterThan(10);
    expect(sounds.filter((event) => event.kind === SoundKind.Shot).length).toBeGreaterThan(15);
    // Die Ereignisse, wie der Decoder des Clients sie liest.
    const decoded = eventsOf(listener).filter(
      (event): event is SoundEvent => event.type === EventType.Sound,
    );
    expect(decoded).toHaveLength(sounds.length);
    for (const event of decoded) {
      // Vier kleine Zahlen, sonst nichts: keine ID, keine Position, kein Handle.
      expect(Object.keys(event).sort()).toEqual(['kind', 'range', 'sector', 'type', 'volume']);
      expect(event.sector).toBeGreaterThanOrEqual(0);
      expect(event.sector).toBeLessThan(SOUND_SECTORS);
      expect([SoundRange.Near, SoundRange.Mid, SoundRange.Far]).toContain(event.range);
      expect([1, 2, 3]).toContain(event.volume);
      expect(eventSize(event)).toBe(5);
    }

    // Wie ein ESP-Client: jedes Byte durchsuchen, das an den Hörer ging.
    expect(packets.length).toBeGreaterThan(150);
    const all = new Uint8Array(packets.reduce((sum, packet) => sum + packet.length, 0));
    let offset = 0;
    for (const packet of packets) {
      all.set(packet, offset);
      offset += packet.length;
    }
    // Gegenprobe: Der eigene Ort des Hörers steht in seinen Paketen, die Suche findet also etwas.
    expect(contains(all, float32(listener.player.state.x))).toBe(true);
    for (const at of path) {
      expect(contains(all, quantized(at.x, at.y, at.z))).toBe(false);
      expect(contains(all, float32(at.x))).toBe(false);
      expect(contains(all, float32(at.z))).toBe(false);
    }
  });

  it('geht an genau einen Hörer, nie an alle oder an eine Seite', async () => {
    await setupExact();
    const source = join('s');
    const listener = join('l', 'police');
    place(source, 0, 0);
    place(listener, 0, 8);
    run(5);
    const emitted: OutgoingEvent[] = [];
    const original = h.world.emit.bind(h.world);
    vi.spyOn(h.world, 'emit').mockImplementation((event) => {
      emitted.push(event);
      original(event);
    });
    emit(source, SoundKind.Shot);
    run(20, [source, SPRINT]);
    const sounds = emitted.filter((outgoing) => outgoing.event.type === EventType.Sound);
    expect(sounds.length).toBeGreaterThanOrEqual(2);
    for (const outgoing of sounds) {
      expect(outgoing.to).toEqual({ kind: 'player', id: listener.player.id });
      expect(outgoing.veiled).toBeUndefined();
    }
  });
});

// ---------------------------------------------------------------------------

describe('Abweichung pro Paar aus Hörer und Quelle (Prompt 8.2)', () => {
  it('Abweichung bleibt 90 Ticks gleich: Viele Geräusche zu mitteln bringt nichts, drehen auch nicht', async () => {
    await setup();
    const source = join('s');
    const listener = join('l');
    place(listener, 0, 0);
    // Genau auf der Grenze zwischen Sektor 0 und 1 und zwischen "nah" und "mittel": Jede neu
    // gewürfelte Abweichung könnte hier Sektor und Stufe kippen.
    const at = polar(SOUND.nearRange, 11.25);
    place(source, at.x, at.z);
    run(5);

    const windows: { sector: number; range: number; angle: number; factor: number }[] = [];
    for (let window = 0; window < 20; window++) {
      let first: Heard | undefined;
      let until = -1;
      for (let i = 0; i < SOUND.offsetTicks; i++) {
        emit(source, SoundKind.Shot);
        // Der Hörer dreht sich wie ein Spinbot: Der Sektor ist eine Richtung in der Welt.
        run(1, [listener, { yaw: (i * 7919) & 0xffff }]);
        const event = heard(listener).at(-1)!;
        expect(event.tick).toBe(h.world.tick);
        const pair = listener.player.comp.sound.pairs.get(source.player.id)!;
        if (first === undefined) {
          first = event;
          until = pair.untilTick;
          expect(until).toBe(h.world.tick + SOUND.offsetTicks);
          windows.push({
            sector: event.sector,
            range: event.range,
            angle: pair.angleOffset,
            factor: pair.rangeFactor,
          });
        }
        // Innerhalb der 90 Ticks: dieselbe Abweichung, also dasselbe Ereignis.
        expect(pair.untilTick).toBe(until);
        expect({ ...event, tick: 0 }).toEqual({ ...first, tick: 0 });
      }
    }
    expect(heard(listener)).toHaveLength(20 * SOUND.offsetTicks);

    // Über viele Fenster hinweg wird wirklich neu gewürfelt, in den Grenzen ±11,25° und ±15 %.
    expect(new Set(windows.map((w) => w.angle)).size).toBeGreaterThan(15);
    for (const w of windows) {
      expect(Math.abs(w.angle)).toBeLessThanOrEqual(SOUND.angleOffsetMax);
      expect(w.factor).toBeGreaterThanOrEqual(1 - SOUND.rangeFactorSpread);
      expect(w.factor).toBeLessThanOrEqual(1 + SOUND.rangeFactorSpread);
      expect(w.sector).toBe(w.angle < 0 ? 0 : 1);
      expect(w.range).toBe(w.factor < 1 ? SoundRange.Near : SoundRange.Mid);
    }
    expect(new Set(windows.map((w) => w.sector))).toEqual(new Set([0, 1]));
    expect(new Set(windows.map((w) => w.range))).toEqual(
      new Set([SoundRange.Near, SoundRange.Mid]),
    );
  });

  it('jedes Paar hat seine eigene Abweichung, und ein Reconnect würfelt nicht neu', async () => {
    await setup();
    const source = join('s');
    const other = join('o');
    const l1 = join('l1');
    const l2 = join('l2');
    place(source, 0, 0);
    place(other, 2, 0);
    place(l1, 0, 20);
    place(l2, 0, 20);
    run(5);
    emit(source, SoundKind.Shot);
    emit(other, SoundKind.Shot);
    run(1);
    const pairOf = (listener: Actor, of: Actor) => {
      const pair = listener.player.comp.sound.pairs.get(of.player.id)!;
      return { angle: pair.angleOffset, factor: pair.rangeFactor, until: pair.untilTick };
    };
    const before = pairOf(l1, source);
    // Zwei Hörer am selben Ort und zwei Quellen für einen Hörer: vier verschiedene Würfe.
    const rolls = [before, pairOf(l2, source), pairOf(l1, other), pairOf(l2, other)];
    expect(new Set(rolls.map((roll) => roll.factor)).size).toBe(4);

    // Neu verbinden, um eine frische Abweichung zu bekommen: Sie hängt an der Figur.
    h.disconnect(l1.conn);
    run(3);
    l1.conn = h.join('l1');
    expect(h.player('l1')).toBe(l1.player);
    run(3);
    emit(source, SoundKind.Shot);
    run(1);
    expect(heard(l1)).toHaveLength(1);
    expect(pairOf(l1, source)).toEqual(before);
  });

  it('Entfernung: Eine gehörte Entfernung pro Paar entscheidet über Hörbarkeit, Stufe und Lautstärke', async () => {
    await setup();
    const source = join('s');
    place(source, 0, 0);
    // 24 Hörer im Kreis genau auf der Grenze der Hörweite des Tasers (30 m).
    const ring: Actor[] = [];
    for (let i = 0; i < 24; i++) {
      const listener = join(`l${i}`);
      const at = polar(SOUND.rangeTaser, i * 15);
      place(listener, at.x, at.z);
      ring.push(listener);
    }
    run(5);
    for (let i = 0; i < 30; i++) {
      emit(source, SoundKind.Taser);
      run(1);
    }
    let hearing = 0;
    for (const listener of ring) {
      const pair = listener.player.comp.sound.pairs.get(source.player.id)!;
      const sounds = heard(listener);
      // Wer hört, hört alle 30, wer nicht hört, keins: Die Grenze flackert nicht, sonst ließe
      // sich aus dem Anteil gehörter Geräusche die echte Entfernung ablesen.
      if (pair.rangeFactor <= 1) {
        expect(sounds).toHaveLength(30);
        hearing++;
      } else {
        expect(sounds).toEqual([]);
      }
    }
    // Die Grenze der Hörweite verrät die Entfernung nicht auf den Meter: Am selben Abstand
    // hören manche und manche nicht.
    expect(hearing).toBeGreaterThan(4);
    expect(hearing).toBeLessThan(20);
  });

  it('Richtung: Der gemeldete Sektor liegt nie mehr als 22,5° neben der wahren Richtung', async () => {
    await setup();
    const listener = join('l');
    place(listener, 0, 0);
    const sources: { actor: Actor; degrees: number }[] = [];
    for (let i = 0; i < 40; i++) {
      const actor = join(`s${i}`);
      const degrees = (i * 360) / 40 + 3.3;
      const at = polar(20 + i, degrees);
      place(actor, at.x, at.z);
      sources.push({ actor, degrees });
    }
    run(5);
    const sectors = new Set<number>();
    for (const { actor, degrees } of sources) {
      const [event] = emitAndHear(actor, SoundKind.Shot, listener);
      expect(event).toBeDefined();
      const off = Math.abs(((event!.sector * 22.5 - degrees + 540) % 360) - 180);
      expect(off).toBeLessThanOrEqual(22.5);
      sectors.add(event!.sector);
    }
    expect(sectors.size).toBe(SOUND_SECTORS);
  });
});

// ---------------------------------------------------------------------------

describe('Sektor, Entfernungsstufe und Lautstärke', () => {
  it('nennt die Richtung in der Welt als einen von 16 Sektoren (0 = +Z, im Uhrzeigersinn)', async () => {
    await setupExact();
    const source = join('s');
    const listener = join('l');
    place(listener, 5, -3);
    run(2);
    const sectorAt = (degrees: number): number => {
      const at = polar(30, degrees);
      place(source, 5 + at.x, -3 + at.z);
      return emitAndHear(source, SoundKind.Shot, listener)[0]!.sector;
    };
    for (let sector = 0; sector < SOUND_SECTORS; sector++) {
      expect(sectorAt(sector * 22.5)).toBe(sector);
    }
    // Gerundet wird auf die nächste Sektormitte.
    expect(sectorAt(11)).toBe(0);
    expect(sectorAt(11.5)).toBe(1);
    expect(sectorAt(349)).toBe(0);
    expect(sectorAt(348.5)).toBe(15);
    expect(sectorAt(90)).toBe(4);
    expect(sectorAt(180)).toBe(8);
    expect(sectorAt(270)).toBe(12);
  });

  it('stuft die Entfernung in nah, mittel und fern, die Lautstärke nach Entfernung durch Hörweite', async () => {
    await setupExact();
    const source = join('s');
    const listener = join('l');
    place(listener, 0, 0);
    run(2);
    const at = (distance: number): { range: number; volume: number } => {
      place(source, 0, distance);
      const [event] = emitAndHear(source, SoundKind.Shot, listener);
      return { range: event!.range, volume: event!.volume };
    };
    expect(at(1)).toEqual({ range: SoundRange.Near, volume: 3 });
    expect(at(14.5)).toEqual({ range: SoundRange.Near, volume: 3 });
    expect(at(15)).toEqual({ range: SoundRange.Mid, volume: 3 });
    expect(at(49.5)).toEqual({ range: SoundRange.Mid, volume: 3 });
    expect(at(50)).toEqual({ range: SoundRange.Far, volume: 3 });
    expect(at(66)).toEqual({ range: SoundRange.Far, volume: 3 });
    expect(at(67)).toEqual({ range: SoundRange.Far, volume: 2 });
    expect(at(133)).toEqual({ range: SoundRange.Far, volume: 2 });
    expect(at(134)).toEqual({ range: SoundRange.Far, volume: 1 });
    expect(at(199.5)).toEqual({ range: SoundRange.Far, volume: 1 });

    // Ein leises Geräusch aus der Nähe: nah, aber am Rand seiner Hörweite.
    place(source, 0, 9.5);
    expect(emitAndHear(source, SoundKind.Hide, listener)).toMatchObject([
      { kind: SoundKind.Hide, range: SoundRange.Near, volume: 1 },
    ]);
  });

  it('rechnet die Höhe mit: Ein Stockwerk tiefer ist weiter weg als daneben', async () => {
    await setupExact();
    const source = join('s');
    const listener = join('l');
    place(listener, 0, 0);
    place(source, 0, 8);
    run(2);
    expect(emitAndHear(source, SoundKind.Hide, listener)).toHaveLength(1);
    // 8 m daneben und 7 m höher sind 10,6 m: außerhalb der Hörweite eines Verstecks.
    source.player.state = { ...source.player.state, y: 7 };
    emit(source, SoundKind.Hide);
    run(1);
    expect(heard(listener)).toHaveLength(1);
  });
});

// ---------------------------------------------------------------------------

describe('Grenzen und Zustände', () => {
  it('höchstens 6 Geräusche pro Hörer und Tick, die nächsten zuerst, in der Reihenfolge des Entstehens', async () => {
    await setupExact();
    const listener = join('l');
    place(listener, 0, 0);
    // Zehn Quellen, jede in ihrem eigenen Sektor, die k-te in 10 × (k + 1) Metern.
    const sources: Actor[] = [];
    for (let k = 0; k < 10; k++) {
      const actor = join(`s${k}`);
      const at = polar(10 * (k + 1), k * 22.5);
      place(actor, at.x, at.z);
      sources.push(actor);
    }
    run(5);
    // Die fernste zuerst: Die Reihenfolge im Paket folgt dem Entstehen, nicht der Entfernung.
    for (let k = 9; k >= 0; k--) emit(sources[k]!, SoundKind.Shot);
    run(1);
    expect(SOUND.maxPerTick).toBe(6);
    expect(heard(listener).map((event) => event.sector)).toEqual([5, 4, 3, 2, 1, 0]);

    // Die Grenze gilt pro Tick: Im nächsten Tick gibt es wieder sechs.
    for (let k = 0; k < 10; k++) emit(sources[k]!, SoundKind.Shot);
    run(1);
    expect(
      heard(listener)
        .slice(6)
        .map((event) => event.sector),
    ).toEqual([0, 1, 2, 3, 4, 5]);
    // Jede Quelle hört selbst die anderen, soweit sie in ihre eigene Auswahl passen.
    expect(heard(sources[9]!).length).toBeLessThanOrEqual(2 * SOUND.maxPerTick);
  });

  it('Tote und Häftlinge hören nichts: Der eigene Tod ist kein Horchposten', async () => {
    await setupExact();
    const source = join('s');
    const dead = join('d');
    const jailed = join('j');
    const alive = join('a');
    place(source, 0, 0);
    place(dead, 0, 6);
    place(jailed, 6, 0);
    place(alive, -6, 0);
    run(5);
    life.breakProtection(dead.player);
    life.applyDamage(dead.player, 1000, null);
    expect(life.statusOf(dead.player)).toBe(PlayerStatus.Dead);
    life.setStatus(jailed.player, PlayerStatus.Surrendering);
    life.setStatus(jailed.player, PlayerStatus.Surrendered);
    life.setStatus(jailed.player, PlayerStatus.Cuffed);
    expect(life.setStatus(jailed.player, PlayerStatus.Jailed, 600)).toBe(true);
    // Die Zelle liegt für diesen Test neben der Quelle: Es zählt der Status, nicht der Ort.
    jailed.player.state = { ...jailed.player.state, x: 6, z: 0 };

    // Vom Umfallen bis nach dem Verschwinden der Figur (2 Sekunden) und darüber hinaus.
    for (let i = 0; i < 80; i++) {
      emit(source, SoundKind.Shot);
      run(1, [source, SPRINT]);
    }
    expect(life.statusOf(dead.player)).toBe(PlayerStatus.Dead);
    expect(heard(dead)).toEqual([]);
    expect(heard(jailed)).toEqual([]);
    expect(heard(alive, SoundKind.Shot)).toHaveLength(80);
    // Und sie machen selbst kein Geräusch, sobald sie nicht mehr Teil der Welt sind.
    expect(dead.player.detached).toBe(true);
    const before = heard(alive).length;
    emit(dead, SoundKind.Shot);
    emit(jailed, SoundKind.Shot);
    run(2);
    expect(heard(alive)).toHaveLength(before);
  });

  it('erzeugt für Figuren ohne Verbindung kein Ereignis', async () => {
    await setupExact();
    const source = join('s');
    const gone = join('g');
    place(source, 0, 0);
    place(gone, 0, 5);
    run(5);
    h.disconnect(gone.conn);
    run(2);
    const emit$ = vi.spyOn(h.world, 'emit');
    emit(source, SoundKind.Shot);
    run(2);
    expect(
      emit$.mock.calls.filter(([outgoing]) => outgoing.event.type === EventType.Sound),
    ).toEqual([]);
    expect(gone.player.comp.sound.pairs.size).toBe(0);
  });

  it('vergisst die Abweichungen für eine Figur, die den Shard verlässt', async () => {
    await setupExact({ limits: { reconnectHoldTicks: 5 } });
    const source = join('s');
    const listener = join('l');
    place(source, 0, 0);
    place(listener, 0, 5);
    run(5);
    expect(sound.lastHeardTick(listener.player, source.player)).toBe(-1);
    expect(emitAndHear(source, SoundKind.Shot, listener)).toHaveLength(1);
    expect(sound.lastHeardTick(listener.player, source.player)).toBe(h.world.tick);
    expect(listener.player.comp.sound.pairs.has(source.player.id)).toBe(true);

    // Ein letztes Geräusch, dann ist die Quelle weg: Es kommt noch an, danach bleibt nichts.
    emit(source, SoundKind.Shot);
    h.disconnect(source.conn);
    run(8);
    expect(h.world.players.has(source.player.id)).toBe(false);
    expect(heard(listener)).toHaveLength(2);
    expect(listener.player.comp.sound.pairs.has(source.player.id)).toBe(false);
    expect(sound.lastHeardTick(listener.player, source.player)).toBe(-1);
  });

  it('hält einer Flut von Geräuschen stand und verwirft unbekannte Arten', async () => {
    await setupExact();
    const source = join('s');
    const listener = join('l');
    place(source, 0, 0);
    place(listener, 0, 5);
    run(5);
    // Ein fehlerhaftes System ruft noise() in einer Schleife.
    for (let i = 0; i < MAX_QUEUED_NOISES + 500; i++) emit(source, SoundKind.Door);
    expect(sound.overflow).toBe(500);
    run(1);
    expect(heard(listener)).toHaveLength(SOUND.maxPerTick);
    run(3);
    expect(heard(listener)).toHaveLength(SOUND.maxPerTick);

    sound.noise(source.player, 99 as SoundKind);
    sound.noise(source.player, 0 as SoundKind);
    run(2);
    expect(heard(listener)).toHaveLength(SOUND.maxPerTick);
    expect(listener.conn.kick()).toBeUndefined();
  });
});

// ---------------------------------------------------------------------------

describe('Verstecke (docs/design/M3.md 4.7)', () => {
  function spotAt(x: number, z: number): HideSpotDef {
    const spot = (FOGTEST_LEVEL.hideSpots ?? []).find(
      (s) => s.anchor[0] === x && s.anchor[2] === z,
    );
    if (!spot) throw new Error(`Kein Versteck bei ${x}, ${z}`);
    return spot;
  }

  it('wer im Versteck sitzt, hört, macht selbst aber kein Geräusch', async () => {
    await setupExact({ level: FOGTEST_LEVEL });
    const hide = h.system<HideSystem>('hide');
    /** Kiste am Rand der Hauptstraße, Front nach Westen. */
    const crate = spotAt(6, 20);
    const hider = join('h');
    const outside = join('o');
    place(hider, 4, 20);
    place(outside, 4, 27);
    run(5);

    run(INTERACT.hideOpenTicks, [hider, { buttons: Button.Interact, target: crate.id }]);
    expect(hide.phaseOf(hider.player)).toBe(HidePhase.Hidden);
    expect(hider.player.detached).toBe(true);
    run(1);
    // Das Betreten klappert: einmal, für Hörer bis 10 m, als Richtung.
    expect(heard(outside)).toMatchObject([{ kind: SoundKind.Hide, range: SoundRange.Near }]);

    // Im Versteck: Geräusche von draußen kommen an.
    expect(emitAndHear(outside, SoundKind.Door, hider)).toMatchObject([{ kind: SoundKind.Door }]);
    run(20, [outside, { ...SPRINT, yaw: 32768 }]);
    expect(heard(hider, SoundKind.Step).length).toBeGreaterThanOrEqual(1);

    // Der Versteckte selbst ist still, auch wenn ein System für ihn ein Geräusch meldet.
    place(outside, 4, 27);
    run(3);
    const before = heard(outside).length;
    emit(hider, SoundKind.Shot);
    emit(hider, SoundKind.Step);
    run(60);
    expect(heard(outside)).toHaveLength(before);

    // Beim Verlassen ist er wieder zu hören.
    run(1, [hider, { buttons: Button.Interact, target: crate.id }]);
    expect(hide.phaseOf(hider.player)).toBe(HidePhase.Leaving);
    run(1);
    expect(heard(outside).slice(before)).toMatchObject([{ kind: SoundKind.Hide }]);
  });
});

// ---------------------------------------------------------------------------
// Seit M5: Fahrzeuge (docs/design/M5.md 4.9)
// ---------------------------------------------------------------------------

describe('Fahrzeuge: Motor, Sirene, Crash und Reifen', () => {
  function vehicles(): VehiclesSystem {
    return h.system<VehiclesSystem>('vehicles');
  }

  function spawnCar(x: number, z: number, origin: Vehicle['origin'] = 'owned'): Vehicle {
    const car = vehicles().spawn(1, { x, y: 0, z }, 0, origin);
    if (!car) throw new Error('Kein Fahrzeug');
    return car;
  }

  it('Motor und Sirene kommen als Schleife höchstens 2-mal pro Sekunde, mit 60 und 150 m Reichweite', async () => {
    await setupExact();
    const driver = join('d', 'police');
    const near = join('n');
    const mid = join('m');
    const far = join('f');
    const car = spawnCar(0, 0);
    expect(vehicles().board(driver.player, car, 0)).toBe(true);
    car.siren = true;
    place(near, 40, 0);
    place(mid, 0, 100);
    place(far, -200, 0);
    run(90);
    const engines = heard(near, SoundKind.Engine);
    const sirens = heard(near, SoundKind.Siren);
    // 3 Sekunden: höchstens 6 Schleifen je Art, und mindestens 5 (eine pro LOOP_INTERVAL_TICKS).
    expect(engines.length).toBeGreaterThanOrEqual(90 / LOOP_INTERVAL_TICKS - 1);
    expect(engines.length).toBeLessThanOrEqual(90 / LOOP_INTERVAL_TICKS);
    expect(sirens.length).toBeGreaterThanOrEqual(90 / LOOP_INTERVAL_TICKS - 1);
    expect(sirens.length).toBeLessThanOrEqual(90 / LOOP_INTERVAL_TICKS);
    for (let i = 1; i < engines.length; i++) {
      expect(engines[i]!.tick - engines[i - 1]!.tick).toBe(LOOP_INTERVAL_TICKS);
    }
    expect(VEHICLE_SOUND_RANGE.engine).toBe(60);
    expect(VEHICLE_SOUND_RANGE.siren).toBe(150);
    expect(heard(mid, SoundKind.Engine)).toEqual([]);
    expect(heard(mid, SoundKind.Siren).length).toBeGreaterThanOrEqual(5);
    expect(heard(far)).toEqual([]);
  });

  it('wer das Fahrzeug übertragen bekommt, hört es nicht: auch nicht der Fahrer selbst', async () => {
    await setupExact();
    const driver = join('d');
    const watcher = join('w');
    const blind = join('b');
    const car = spawnCar(0, 0);
    expect(vehicles().board(driver.player, car, 0)).toBe(true);
    place(watcher, 10, 0);
    place(blind, -10, 0);
    h.visibility!.set(watcher.player, car.visSlot, VisBit.Potential | VisBit.Los);
    run(45);
    expect(heard(watcher, SoundKind.Engine)).toEqual([]);
    expect(heard(driver, SoundKind.Engine)).toEqual([]);
    expect(heard(blind, SoundKind.Engine).length).toBeGreaterThanOrEqual(2);
  });

  it('Crash und quietschende Reifen einmalig mit 80 und 40 m Reichweite', async () => {
    await setupExact();
    const near = join('n');
    const mid = join('m');
    const car = spawnCar(0, 0);
    place(near, 30, 0);
    place(mid, 60, 0);
    run(2);
    inTick = () => {
      sound.vehicleNoise(car, SoundKind.Crash);
      sound.vehicleNoise(car, SoundKind.Tires);
    };
    run(2);
    expect(heard(near, SoundKind.Crash)).toHaveLength(1);
    expect(heard(near, SoundKind.Tires)).toHaveLength(1);
    expect(heard(mid, SoundKind.Crash)).toHaveLength(1);
    expect(heard(mid, SoundKind.Tires)).toEqual([]);
    // Ein geparktes Auto ohne Fahrer und ohne Sirene ist still.
    expect(heard(near, SoundKind.Engine)).toEqual([]);
  });

  it('NPC-Fahrzeuge sind still: Ihr Geräusch verriete Fahrzeuge hinter Wänden (Schattenregel)', async () => {
    await setupExact();
    const listener = join('l');
    const npc = spawnCar(0, 0, 'npc');
    npc.siren = true;
    place(listener, 10, 0);
    inTick = () => {
      sound.loop(npc, SoundKind.Engine);
      sound.vehicleNoise(npc, SoundKind.Crash);
    };
    run(60);
    expect(heard(listener)).toEqual([]);
  });
});
