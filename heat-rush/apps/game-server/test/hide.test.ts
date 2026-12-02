import { FOGTEST_LEVEL, type HideSpotDef } from '@heatrush/content';
import {
  Activity,
  Button,
  HidePhase,
  PlayerStatus,
  SoundKind,
  isHandle,
  type InputMessage,
} from '@heatrush/protocol';
import { anglesTo, type Angles } from '@heatrush/redteam';
import { CAMERA, INTERACT, cameraPosition } from '@heatrush/sim';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  MAX_HEALTH,
  type CaptureSink,
  type HideSystem,
  type InteractSystem,
  type LifecycleSystem,
  type MovementApi,
  type Player,
  type SoundSystem,
  type WantedSystem,
} from '../src/index';
import { createHarness, type FakeConnection, type Harness, type HarnessOptions } from './helpers';

type Fields = Partial<Omit<InputMessage, 'type' | 'tick'>>;

interface Actor {
  conn: FakeConnection;
  player: Player;
}

let h: Harness;
let actors: Actor[] = [];
let hide: HideSystem;
let life: LifecycleSystem;

/** Blockviertel. Ohne weitere Angabe sieht jeder jeden: Hier geht es um die Regeln des Verstecks. */
async function setup(options: HarnessOptions = {}): Promise<void> {
  h = await createHarness({ level: FOGTEST_LEVEL, visible: () => true, ...options });
  actors = [];
  hide = h.system<HideSystem>('hide');
  life = h.system<LifecycleSystem>('lifecycle');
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

/**
 * Lässt count Ticks laufen. Jede verbundene Figur schickt pro Tick genau eine Eingabe für genau
 * diesen Tick: die aus plan oder eine ohne Tasten. So zählen Haltezeiten tick-genau.
 */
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

function spotAt(x: number, z: number): HideSpotDef {
  const spot = (FOGTEST_LEVEL.hideSpots ?? []).find((s) => s.anchor[0] === x && s.anchor[2] === z);
  if (!spot) throw new Error(`Kein Versteck bei ${x}, ${z}`);
  return spot;
}

/** Kiste am Rand der Hauptstraße, Front nach Westen: Ausgang bei x = 4,6, Schlitz bei x = 5,3. */
const CRATE = spotAt(6, 20);
/** Eine zweite Kiste, 40 m weiter südlich auf der anderen Straßenseite. */
const OTHER = spotAt(-6, -20);
/** 1,3 m vor der Front der Kiste. */
const FRONT = { x: 4, z: 20 };

/** Interact halten mit dem Versteck als Ziel. */
const open = (spot: HideSpotDef): Fields => ({ buttons: Button.Interact, target: spot.id });
const FIRE: Fields = { buttons: Button.Fire };

/** Steht die Figur an dieser Stelle? (Positionen sind auf float32 gerundet.) */
function expectAt(actor: Actor, x: number, z: number): void {
  expect(actor.player.state.x).toBeCloseTo(x, 4);
  expect(actor.player.state.z).toBeCloseTo(z, 4);
}

/** Winkel, mit denen das Fadenkreuz der Server-Kamera des Schützen auf einen Punkt zeigt. */
function aimAt(shooter: Actor, point: { x: number; y: number; z: number }): Angles {
  const feet = shooter.player.state;
  let angles = anglesTo({ x: feet.x, y: feet.y + CAMERA.pivotHeight, z: feet.z }, point);
  for (let i = 0; i < 8; i++) {
    angles = anglesTo(cameraPosition(h.sim, feet, angles.yaw, angles.pitch, false), point);
  }
  return angles;
}

/** Bringt eine Figur ins Versteck: davorstellen, landen, 30 Ticks halten, loslassen. */
function enter(actor: Actor, spot: HideSpotDef, at = FRONT): void {
  place(actor, at.x, at.z);
  run(5);
  run(INTERACT.hideOpenTicks, [actor, open(spot)]);
  expect(hide.phaseOf(actor.player)).toBe(HidePhase.Hidden);
  run(1);
}

// ---------------------------------------------------------------------------

describe('Betreten (docs/design/M3.md 4.7, Prompt 8.2)', () => {
  it('versteckt eine Figur nach genau 30 Ticks Halten aus höchstens 2 m: Sie ist dann nicht mehr Teil der Welt', async () => {
    await setup();
    const a = join('a');
    const watcher = join('w');
    place(a, FRONT.x, FRONT.z);
    place(watcher, -4, 20);
    run(5);
    const handle = h.handleOf(watcher.conn, a.player);
    expect(isHandle(handle)).toBe(true);

    run(INTERACT.hideOpenTicks - 1, [a, open(CRATE)]);
    expect(hide.phaseOf(a.player)).toBe(HidePhase.None);
    expect(a.player.detached).toBe(false);
    // Die Restzeit zählt nur der Server. Der Client bekommt sie für den Fortschrittsring.
    expect(a.conn.lastSnapshot()!.self).toMatchObject({
      activity: Activity.Open,
      activityLeft: 1,
      activityTarget: CRATE.id,
      hidePhase: HidePhase.None,
    });
    // Wer zusieht, sieht nur, dass die Figur etwas öffnet.
    expect(h.seen(watcher.conn, a.player)).toMatchObject({ activity: Activity.Open, left: 1 });

    run(1, [a, open(CRATE)]);
    expect(hide.phaseOf(a.player)).toBe(HidePhase.Hidden);
    expect(hide.spotOf(a.player)).toBe(CRATE.id);
    expect(a.player.detached).toBe(true);
    expectAt(a, 6, 20);
    expect(a.player.state).toMatchObject({ vx: 0, vy: 0, vz: 0 });
    expect(a.conn.lastSnapshot()!.self).toMatchObject({
      activity: Activity.None,
      hideSpot: CRATE.id,
      hidePhase: HidePhase.Hidden,
    });
    // Der Zuschauer bekommt die Figur im selben Snapshot entfernt und danach nichts mehr.
    expect(h.handleOf(watcher.conn, a.player)).toBe(0);
    expect(watcher.conn.lastSnapshot()!.raw.removed).toEqual([handle]);
    run(60);
    expect(watcher.conn.lastSnapshot()!.entities).toEqual([]);
    // Im Versteck bewegt sich nichts, auch nicht mit gedrückten Tasten.
    run(10, [a, { moveZ: 127, buttons: Button.Sprint | Button.Jump }]);
    expectAt(a, 6, 20);
    expect(a.player.state.y).toBeCloseTo(0.05, 4);
  });

  it('beginnt nicht aus 2,1 m, nicht von hinten und nicht ohne neuen Tastendruck', async () => {
    await setup();
    const a = join('a');
    // 2,1 m vor dem Zielpunkt (Schlitz bei x = 5,3).
    place(a, 3.2, 20);
    run(5);
    run(INTERACT.hideOpenTicks * 2, [a, open(CRATE)]);
    expect(hide.phaseOf(a.player)).toBe(HidePhase.None);
    expect(h.world.stats.get('interact_denied_range')).toBe(1);
    // Herangehen mit gehaltener Taste beginnt nichts: Es braucht einen neuen Tastendruck.
    place(a, FRONT.x, FRONT.z);
    run(INTERACT.hideOpenTicks * 2, [a, open(CRATE)]);
    expect(hide.phaseOf(a.player)).toBe(HidePhase.None);
    // Hinter der Kiste: nah genug, aber die Kiste verdeckt ihre eigene Front.
    place(a, 7.1, 20);
    run(5);
    run(INTERACT.hideOpenTicks * 2, [a, open(CRATE)]);
    expect(hide.phaseOf(a.player)).toBe(HidePhase.None);
    expect(h.world.stats.get('interact_denied_sight')).toBe(1);
    expect(a.player.detached).toBe(false);
  });

  it('bricht ab bei Loslassen, Bewegung und Schaden und zählt danach von vorn', async () => {
    await setup();
    const a = join('a');
    place(a, FRONT.x, FRONT.z);
    run(5);
    life.breakProtection(a.player);
    const cases: (() => void)[] = [
      () => run(1),
      () => {
        place(a, FRONT.x - 0.31, FRONT.z);
        run(1, [a, open(CRATE)]);
        place(a, FRONT.x, FRONT.z);
      },
      () => {
        life.applyDamage(a.player, 5, null);
        run(1, [a, open(CRATE)]);
      },
    ];
    for (const interrupt of cases) {
      run(INTERACT.hideOpenTicks - 1, [a, open(CRATE)]);
      interrupt();
      expect(a.player.comp.interact.target).toBeNull();
      // Die schon gehaltene Zeit ist verfallen: 29 weitere Ticks reichen in keinem Fall.
      run(INTERACT.hideOpenTicks - 1, [a, open(CRATE)]);
      expect(hide.phaseOf(a.player)).toBe(HidePhase.None);
      run(1);
    }
    // Ein neuer Versuch braucht wieder die volle Zeit.
    run(INTERACT.hideOpenTicks - 1, [a, open(CRATE)]);
    expect(hide.phaseOf(a.player)).toBe(HidePhase.None);
    run(1, [a, open(CRATE)]);
    expect(hide.phaseOf(a.player)).toBe(HidePhase.Hidden);
  });

  it('kein Versteck direkt nach dem Schuss: erst 90 Ticks nach der letzten Wirkung (Prompt 8.4 Regel 1)', async () => {
    await setup();
    const a = join('a');
    place(a, FRONT.x, FRONT.z);
    run(5);
    run(1, [a, FIRE]);
    const shotTick = h.world.tick;
    expect(a.player.comp.combat.shotsFired).toBe(1);
    const effectHide = h.world.limits.interact.effectHideTicks;
    // Angriff: schießen und sofort verschwinden.
    run(INTERACT.hideOpenTicks + 5, [a, open(CRATE)]);
    expect(hide.phaseOf(a.player)).toBe(HidePhase.None);
    expect(h.world.stats.get('interact_denied_state')).toBe(1);
    // Im letzten gesperrten Tick drücken und halten: Auch das beginnt nichts.
    run(1);
    run(shotTick + effectHide - 1 - h.world.tick - 1);
    run(1, [a, open(CRATE)]);
    expect(h.world.tick).toBe(shotTick + effectHide - 1);
    expect(a.player.comp.interact.target).toBeNull();
    run(INTERACT.hideOpenTicks + 5, [a, open(CRATE)]);
    expect(hide.phaseOf(a.player)).toBe(HidePhase.None);
    // Genau 90 Ticks nach dem Schuss geht es wieder, mit voller Dauer.
    run(1);
    run(INTERACT.hideOpenTicks - 1, [a, open(CRATE)]);
    expect(hide.phaseOf(a.player)).toBe(HidePhase.None);
    run(1, [a, open(CRATE)]);
    expect(hide.phaseOf(a.player)).toBe(HidePhase.Hidden);
  });

  it('verschwindet nicht, wenn die Figur beim Öffnen schießt: Der Schuss bricht ab', async () => {
    await setup();
    const a = join('a');
    place(a, FRONT.x, FRONT.z);
    run(5);
    run(INTERACT.hideOpenTicks - 1, [a, open(CRATE)]);
    // Im letzten Tick vor dem Verschwinden noch ein Schuss.
    run(1, [a, { ...open(CRATE), buttons: Button.Interact | Button.Fire }]);
    expect(a.player.comp.combat.shotsFired).toBe(1);
    expect(hide.phaseOf(a.player)).toBe(HidePhase.None);
    expect(a.player.detached).toBe(false);
    run(INTERACT.hideOpenTicks, [a, open(CRATE)]);
    expect(hide.phaseOf(a.player)).toBe(HidePhase.None);
  });

  it('macht beim Betreten und beim Verlassen ein Geräusch, dazwischen keins', async () => {
    await setup();
    const a = join('a');
    const noise = vi.spyOn(h.system<SoundSystem>('sound'), 'noise');
    const hideNoises = (): number =>
      noise.mock.calls.filter(([source, kind]) => source === a.player && kind === SoundKind.Hide)
        .length;
    let detachedAtNoise: boolean | null = null;
    noise.mockImplementation((source) => {
      detachedAtNoise = source.detached;
    });
    enter(a, CRATE);
    expect(hideNoises()).toBe(1);
    // Das Geräusch entsteht, solange die Figur noch Teil der Welt ist.
    expect(detachedAtNoise).toBe(false);
    run(120, [a, { moveZ: 127 }]);
    expect(noise.mock.calls.filter(([source]) => source === a.player)).toHaveLength(1);
    run(1, [a, open(CRATE)]);
    expect(hideNoises()).toBe(2);
    expect(detachedAtNoise).toBe(false);
  });
});

// ---------------------------------------------------------------------------

describe('Versteckt und beim Verlassen: keine Wirkung (Prompt 8.2, 8.4 Regel 1)', () => {
  it('keine Wirkung aus dem Versteck: kein Schuss, keine Interaktion, kein Ergeben', async () => {
    await setup();
    const a = join('a');
    const cop = join('c', 'police');
    place(cop, -4, 20);
    h.system<WantedSystem>('wanted').setHeat(a.player, 3);
    enter(a, CRATE);
    const interact = h.system<InteractSystem>('interact');
    expect(interact.canAct(a.player)).toBe(false);
    const ammo = a.player.comp.combat.slots[0]!.ammo;

    // Schießen: Der Abzug verfällt, es fällt kein Schuss und es entsteht kein Ereignis.
    const shotsBefore = cop.conn.events().length;
    run(30, [a, (i) => (i % 2 === 0 ? FIRE : {})]);
    expect(a.player.comp.combat.shotsFired).toBe(0);
    expect(a.player.comp.combat.slots[0]!.ammo).toBe(ammo);
    expect(cop.conn.events().length).toBe(shotsBefore);

    // Ergeben: Aus dem Versteck heraus macht sich niemand unverwundbar.
    run(90, [a, { buttons: Button.Surrender }]);
    expect(life.statusOf(a.player)).toBe(PlayerStatus.Alive);
    expect(hide.phaseOf(a.player)).toBe(HidePhase.Hidden);

    // Interagieren: Ein Ziel zu nennen, öffnet aus dem Versteck nichts. Die Taste heißt nur
    // "verlassen".
    run(1, [a, open(OTHER)]);
    expect(hide.phaseOf(a.player)).toBe(HidePhase.Leaving);
    expect(a.player.comp.interact.target).toBeNull();
    expect(hide.spotOf(a.player)).toBe(0);
  });

  it('verlässt das Versteck mit neuem Tastendruck: sofort sichtbar am Ausgang, 18 Ticks wehrlos', async () => {
    await setup();
    const a = join('a');
    const watcher = join('w');
    place(watcher, -4, 20);
    enter(a, CRATE);
    expect(h.handleOf(watcher.conn, a.player)).toBe(0);
    const interact = h.system<InteractSystem>('interact');

    run(1, [a, open(CRATE)]);
    expect(hide.phaseOf(a.player)).toBe(HidePhase.Leaving);
    expect(a.player.detached).toBe(false);
    expectAt(a, CRATE.exit[0], CRATE.exit[2]);
    expect(a.conn.lastSnapshot()!.self).toMatchObject({
      hideSpot: CRATE.id,
      hidePhase: HidePhase.Leaving,
      activity: Activity.LeaveHide,
      activityLeft: 6,
    });
    // Im selben Snapshot steht die Figur wieder beim Zuschauer, als voller Datensatz.
    const seen = h.seen(watcher.conn, a.player)!;
    expect(seen).toMatchObject({ activity: Activity.LeaveHide, left: 6 });
    expect(Math.hypot(seen.x - CRATE.exit[0], seen.z - CRATE.exit[2])).toBeLessThan(0.05);
    const record = watcher.conn
      .lastSnapshot()!
      .raw.entities.find((entity) => entity.handle === h.handleOf(watcher.conn, a.player))!;
    expect(record.mask).toBe(1);

    // Wehrlos: Der gehaltene Abzug löst erst nach den 18 Ticks aus.
    run(INTERACT.hideLeaveTicks - 1, [a, FIRE]);
    expect(interact.canAct(a.player)).toBe(false);
    expect(a.player.comp.combat.shotsFired).toBe(0);
    expect(hide.phaseOf(a.player)).toBe(HidePhase.Leaving);
    run(1, [a, FIRE]);
    expect(hide.phaseOf(a.player)).toBe(HidePhase.None);
    expect(a.conn.lastSnapshot()!.self).toMatchObject({ hideSpot: 0, hidePhase: HidePhase.None });
    run(1, [a, FIRE]);
    expect(interact.canAct(a.player)).toBe(true);
    expect(a.player.comp.combat.shotsFired).toBe(1);
  });

  it('bleibt beim Halten der Taste nach dem Betreten drin und kommt beim Halten nach dem Verlassen nicht wieder hinein', async () => {
    await setup();
    const a = join('a');
    place(a, FRONT.x, FRONT.z);
    run(5);
    // Die Taste bleibt nach dem Betreten gedrückt: Das ist kein Wunsch zu gehen.
    run(INTERACT.hideOpenTicks + 60, [a, open(CRATE)]);
    expect(hide.phaseOf(a.player)).toBe(HidePhase.Hidden);
    run(1);
    // Neuer Tastendruck: hinaus. Danach weiterhalten: kein Flackern zwischen drinnen und draußen.
    run(INTERACT.hideLeaveTicks + INTERACT.hideOpenTicks + 60, [a, open(CRATE)]);
    expect(hide.phaseOf(a.player)).toBe(HidePhase.None);
    expect(a.player.detached).toBe(false);
  });

  it('ist im Versteck nicht treffbar, nach dem Verlassen wieder', async () => {
    await setup();
    const a = join('a');
    const cop = join('c', 'police');
    h.system<WantedSystem>('wanted').setHeat(a.player, 5);
    enter(a, CRATE);
    life.breakProtection(a.player);
    // Der Polizist steht vor der Kiste und zielt auf die Brust der Figur darin.
    place(cop, CRATE.exit[0] - 3, CRATE.exit[2]);
    run(5);
    const inside = aimAt(cop, { x: CRATE.anchor[0], y: 1.2, z: CRATE.anchor[2] });
    run(1, [cop, { ...inside, buttons: Button.Fire }]);
    expect(cop.player.comp.combat.shotsFired).toBe(1);
    expect(a.player.comp.life.health).toBe(MAX_HEALTH);
    run(20);
    run(1, [a, open(CRATE)]);
    expect(hide.phaseOf(a.player)).toBe(HidePhase.Leaving);
    // Ein paar Ticks später sieht der Polizist die Figur am Ausgang und trifft sie.
    const outside = aimAt(cop, { x: CRATE.exit[0], y: 1.2, z: CRATE.exit[2] });
    run(6, [cop, outside]);
    run(1, [cop, { ...outside, buttons: Button.Fire }]);
    expect(a.player.comp.life.health).toBeLessThan(MAX_HEALTH);
  });
});

// ---------------------------------------------------------------------------

describe('Belegung (Prompt 8.2: "steht in keinem Datenfeld")', () => {
  it('Öffnen setzt hinaus: Der Insasse steht draußen, wer geöffnet hat, bleibt draußen', async () => {
    await setup();
    const inside = join('i');
    const opener = join('o');
    place(opener, -4, 20);
    enter(inside, CRATE);
    place(opener, FRONT.x, 20.8);
    run(5);
    expect(h.handleOf(opener.conn, inside.player)).toBe(0);

    run(INTERACT.hideOpenTicks - 1, [opener, open(CRATE)]);
    expect(hide.phaseOf(inside.player)).toBe(HidePhase.Hidden);
    run(1, [opener, open(CRATE)]);
    expect(hide.phaseOf(inside.player)).toBe(HidePhase.Leaving);
    expect(inside.player.detached).toBe(false);
    expectAt(inside, CRATE.exit[0], CRATE.exit[2]);
    expect(inside.conn.lastSnapshot()!.self.hidePhase).toBe(HidePhase.Leaving);
    // Wer geöffnet hat, sitzt nicht selbst drin und sieht den Insassen im selben Snapshot.
    expect(hide.phaseOf(opener.player)).toBe(HidePhase.None);
    expect(opener.player.detached).toBe(false);
    expect(h.seen(opener.conn, inside.player)).toMatchObject({ activity: Activity.LeaveHide });
    // Der Hinausgesetzte ist 18 Ticks wehrlos.
    run(INTERACT.hideLeaveTicks - 1, [inside, FIRE]);
    expect(inside.player.comp.combat.shotsFired).toBe(0);
    // Danach ist das Versteck frei: Der Öffnende kann es mit einem neuen Tastendruck betreten.
    run(1);
    run(INTERACT.hideOpenTicks, [opener, open(CRATE)]);
    expect(hide.phaseOf(opener.player)).toBe(HidePhase.Hidden);
  });

  it('leer und belegt sind bis Tick 30 nicht unterscheidbar: Jedes Byte an den Öffnenden ist gleich', async () => {
    /**
     * Zwei Läufe mit demselben Zufall. In beiden versteckt sich eine Figur, bevor der Prüfer
     * einsteigt: einmal in der Kiste, die er öffnet, einmal in einer anderen. Der Prüfer tut in
     * beiden Läufen dasselbe. Verglichen wird alles, was der Server ihm schickt.
     */
    async function probe(occupied: boolean): Promise<{ before: string[]; after: string[] }> {
      const before: string[] = [];
      const after: string[] = [];
      let completed = false;
      const capture: CaptureSink = {
        interest() {},
        sent(tick, viewer, bytes) {
          if (viewer.uid !== 'p') return;
          (completed ? after : before).push(`${tick} ${Buffer.from(bytes).toString('hex')}`);
        },
      };
      // Mit der echten Sichtbarkeitsberechnung, nicht nach Drehbuch.
      h = await createHarness({ level: FOGTEST_LEVEL, capture });
      actors = [];
      hide = h.system<HideSystem>('hide');
      const hidden = join('x');
      const spot = occupied ? CRATE : OTHER;
      const front = occupied ? FRONT : { x: -4, z: -20 };
      enter(hidden, spot, front);
      expect(hide.spotOf(hidden.player)).toBe(spot.id);
      const prober = join('p');
      place(prober, FRONT.x, FRONT.z);
      run(10);
      run(INTERACT.hideOpenTicks - 1, [prober, open(CRATE)]);
      completed = true;
      run(1, [prober, open(CRATE)]);
      // Erst jetzt, im 30. Tick, zeigt sich der Unterschied.
      expect(hide.phaseOf(prober.player)).toBe(occupied ? HidePhase.None : HidePhase.Hidden);
      expect(hide.phaseOf(hidden.player)).toBe(occupied ? HidePhase.Leaving : HidePhase.Hidden);
      h.dispose();
      return { before, after };
    }
    const empty = await probe(false);
    const occupied = await probe(true);
    expect(empty.before.length).toBeGreaterThan(INTERACT.hideOpenTicks);
    expect(occupied.before).toEqual(empty.before);
    // Gegenprobe: Der Vergleich erkennt einen Unterschied, sobald es einen gibt.
    expect(occupied.after).not.toEqual(empty.after);
    // afterEach gibt die Welt frei.
    await setup();
  });

  it('beginnt das Öffnen eines belegten Verstecks unter denselben Bedingungen wie eines leeren', async () => {
    await setup();
    const inside = join('i');
    const shooter = join('s');
    enter(inside, CRATE);
    place(shooter, FRONT.x, 20.8);
    run(5);
    // Auch am belegten Versteck gilt die Sperre nach einem Schuss: Sonst verriete der Beginn
    // der Interaktion, dass jemand drin sitzt.
    run(1, [shooter, FIRE]);
    run(INTERACT.hideOpenTicks + 5, [shooter, open(CRATE)]);
    expect(shooter.player.comp.interact.target).toBeNull();
    expect(hide.phaseOf(inside.player)).toBe(HidePhase.Hidden);
    expect(shooter.conn.snapshots().every((s) => s.self.activity === Activity.None)).toBe(true);
  });
});

// ---------------------------------------------------------------------------

describe('Das Versteck endet von selbst (Prompt 8.2)', () => {
  it('bei Schaden und bei einer Betäubung', async () => {
    await setup();
    const a = join('a');
    const b = join('b');
    enter(a, CRATE);
    enter(b, OTHER, { x: -4, z: -20 });
    life.breakProtection(a.player);
    expect(life.applyDamage(a.player, 10, null).applied).toBe(10);
    expect(hide.phaseOf(a.player)).toBe(HidePhase.Leaving);
    expect(a.player.detached).toBe(false);
    expectAt(a, CRATE.exit[0], CRATE.exit[2]);
    expect(life.stun(b.player, 60)).toBe(true);
    expect(hide.phaseOf(b.player)).toBe(HidePhase.Leaving);
    expect(b.player.detached).toBe(false);
  });

  it('bei Verbindungsabbruch: Die Figur steht im nächsten Tick sichtbar am Ausgang', async () => {
    await setup();
    const a = join('a');
    const watcher = join('w');
    place(watcher, -4, 20);
    enter(a, CRATE);
    // Angriff: verstecken und die Leitung trennen, um unsichtbar und unverwundbar zu parken.
    h.disconnect(a.conn);
    run(1);
    expect(hide.phaseOf(a.player)).toBe(HidePhase.Leaving);
    expect(a.player.detached).toBe(false);
    expect(isHandle(h.handleOf(watcher.conn, a.player))).toBe(true);
    run(INTERACT.hideLeaveTicks);
    expect(hide.phaseOf(a.player)).toBe(HidePhase.None);
  });

  it('bei Tod und Respawn, und gibt das Versteck dabei frei', async () => {
    await setup();
    const a = join('a');
    const b = join('b');
    enter(a, CRATE);
    // Von außen gesetzter Status (lifecycle): Die Figur sitzt danach in keinem Versteck mehr.
    expect(life.setStatus(a.player, PlayerStatus.Dead)).toBe(true);
    expect(hide.spotOf(a.player)).toBe(0);
    expect(a.player.detached).toBe(false);
    life.respawn(a.player);
    expect(hide.phaseOf(a.player)).toBe(HidePhase.None);
    // Die Kiste ist frei: Die nächste Figur sitzt nach 30 Ticks selbst darin.
    enter(b, CRATE);
    expect(hide.spotOf(b.player)).toBe(CRATE.id);
    // Respawn direkt aus dem Versteck (z. B. durch ein Admin-Werkzeug): ebenfalls frei.
    life.respawn(b.player);
    expect(hide.phaseOf(b.player)).toBe(HidePhase.None);
    expect(b.player.detached).toBe(false);
    run(INTERACT.hideLeaveTicks + 1);
    enter(a, CRATE);
    expect(hide.spotOf(a.player)).toBe(CRATE.id);
  });

  it('wenn die Figur die Welt verlässt: Das Versteck ist wieder frei', async () => {
    await setup({ limits: { reconnectHoldTicks: 20 } });
    const a = join('a');
    const b = join('b');
    enter(a, CRATE);
    h.disconnect(a.conn);
    run(25);
    expect(h.world.players.has(a.player.id)).toBe(false);
    enter(b, CRATE);
    expect(hide.spotOf(b.player)).toBe(CRATE.id);
  });

  it('forceLeave ohne Versteck tut nichts, und nur movement nimmt Figuren aus der Welt', async () => {
    await setup();
    const a = join('a');
    place(a, FRONT.x, FRONT.z);
    run(5);
    const before = { ...a.player.state };
    hide.forceLeave(a.player, 'opened');
    expect(hide.phaseOf(a.player)).toBe(HidePhase.None);
    expect(a.player.state).toEqual(before);
    // Eine Figur, die ein anderes System aus der Welt genommen hat, gilt nicht als versteckt.
    h.system<MovementApi>('movement').detach(a.player, { x: 0, y: 0.05, z: 0 });
    expect(hide.spotOf(a.player)).toBe(0);
    hide.forceLeave(a.player, 'damage');
    expect(a.player.detached).toBe(true);
  });
});
