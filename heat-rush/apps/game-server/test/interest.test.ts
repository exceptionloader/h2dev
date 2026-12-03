/**
 * System interest (docs/design/M3.md 4.4, Prompt 8.2 und 8.4): wer bekommt wen, und warum.
 * Reihenfolge der Regeln, Nachlauf, Handles, Team, force, refresh, ungültige Positionen,
 * Rückfallregel, Ausfall der Berechnung, Objekte und der Wächter gegen unsichtbaren Schaden.
 *
 * Die Sichtbarkeit kommt hier nach Drehbuch (ScriptedVisibility): Geprüft wird, was interest aus
 * den Zeilen macht, nicht, wie die Strahlen sie berechnen (visibility.test.ts).
 */
import { FOGTEST_LEVEL, GRAYBOX_LEVEL } from '@heatrush/content';
import {
  DOOR_ID_BASE,
  EntityField,
  HANDLE_MAX,
  HANDLE_MIN,
  HIDE_SPOT_ID_BASE,
  PlayerStatus,
  Weather,
  isHandle,
} from '@heatrush/protocol';
import { VIEW_RANGE, inSlit, inZone } from '@heatrush/sim';
import { afterEach, describe, expect, it } from 'vitest';
import {
  DEFAULT_LIMITS,
  SeededRandom,
  VIS_SLOT_REUSE_TICKS,
  VisBit,
  type CaptureSink,
  type HideSystem,
  type InteractSystem,
  type InterestReason,
  type LifecycleSystem,
  type MovementApi,
  type Player,
  type RandomSource,
  type HeatSystem,
  type Vehicle,
  type WorldObject,
} from '../src/index';
import type { InterestSystem } from '../src/systems/interest';
import type { VehiclesSystem } from '../src/systems/vehicles';
import {
  ScriptedVisibility,
  createHarness,
  type FakeConnection,
  type Harness,
  type HarnessOptions,
} from './helpers';

const FOG = DEFAULT_LIMITS.fog;
const SEEN = VisBit.Potential | VisBit.Los;

let h: Harness;
let visibility: ScriptedVisibility;
let interest: InterestSystem;
let conns: FakeConnection[];
/** Die Verbindung jeder Figur, auch wenn die Figur die Welt schon verlassen hat. */
let connOf: Map<Player, FakeConnection>;

afterEach(() => h?.dispose());

/** Shard mit Sichtbarkeit nach Drehbuch. Ohne Angabe sieht jeder jeden. */
async function setup(options: HarnessOptions = {}): Promise<void> {
  visibility = new ScriptedVisibility();
  h = await createHarness({ visibility, ...options });
  interest = h.system<InterestSystem>('interest');
  conns = [];
  connOf = new Map();
}

function join(uid: string, options: Parameters<Harness['join']>[2] = {}): Player {
  const connection = h.join(uid, uid, options);
  conns.push(connection);
  connOf.set(h.player(uid), connection);
  return h.player(uid);
}

/** Lässt Ticks laufen. Jede Verbindung schickt pro Tick eine Eingabe ohne Bewegung. */
function run(count: number): void {
  h.ticks(count, () => {
    for (const conn of conns) if (!conn.closed) h.input(conn);
  });
}

/** Stellt eine Figur an einen Ort (Testabkürzung statt hinlaufen). */
function put(player: Player, x: number, z: number, y = 0.05): void {
  player.state = { x, y, z, vx: 0, vy: 0, vz: 0, flags: 0 };
}

const conn = (player: Player): FakeConnection => connOf.get(player)!;
const entry = (viewer: Player, target: Player) =>
  interest.view(viewer).entities.find((candidate) => candidate.target === target);
const reason = (viewer: Player, target: Player): InterestReason | undefined =>
  entry(viewer, target)?.reason;
const counter = (name: Parameters<Harness['world']['stats']['get']>[0]): number =>
  h.world.stats.get(name);

function kill(player: Player): void {
  const life = h.system<LifecycleSystem>('lifecycle');
  life.breakProtection(player);
  expect(life.applyDamage(player, 1000, null).killed).toBe(true);
}

function jail(player: Player): void {
  const life = h.system<LifecycleSystem>('lifecycle');
  expect(life.stun(player, 100)).toBe(true);
  expect(life.setStatus(player, PlayerStatus.Cuffed, 30, 2)).toBe(true);
  expect(life.setStatus(player, PlayerStatus.Jailed, 300, 2)).toBe(true);
}

// ---------------------------------------------------------------------------

describe('Reihenfolge der Regeln (docs/design/M3.md 4.4)', () => {
  it('gibt einem toten Betrachter keine Entität und kein Objekt, nur die Marker seines Teams, auch nicht erzwungen', async () => {
    await setup({ level: FOGTEST_LEVEL });
    const viewer = join('v', { party: 4 });
    const mate = join('m', { party: 4 });
    const stranger = join('s');
    run(3);
    const view = interest.view(viewer);
    expect(view.entities.map((e) => e.reason).sort()).toEqual(['potential', 'team']);
    expect(view.objects.length).toBeGreaterThan(0);
    const strangerHandle = interest.handleOf(viewer, stranger);
    expect(interest.resolve(viewer, strangerHandle)).toBe(stranger);
    expect(interest.resolve(viewer, DOOR_ID_BASE + 9)).toBeDefined();

    kill(viewer);
    const diedAt = h.world.tick;
    // Auch wer ihn erschossen hat, kommt nicht mehr: Tote schauen nicht zu (Prompt 8.2).
    interest.force(viewer, stranger, FOG.forceTicks);
    run(1);
    expect(view.entities).toEqual([]);
    expect(view.objects).toEqual([]);
    expect(view.team).toEqual([{ target: mate, slot: 1 }]);
    expect(interest.handleOf(viewer, stranger)).toBe(0);
    expect(interest.handleOf(viewer, mate)).toBe(0);
    // Nichts davon ist für ihn noch ein Ziel: weder Figur noch Tür noch Versteck.
    expect(interest.resolve(viewer, strangerHandle)).toBeUndefined();
    expect(interest.resolve(viewer, 1)).toBeUndefined();
    expect(interest.resolve(viewer, DOOR_ID_BASE + 9)).toBeUndefined();
    expect(interest.resolve(viewer, HIDE_SPOT_ID_BASE)).toBeUndefined();

    run(FOG.slowIntervalTicks + 20);
    const client = conn(viewer);
    // Sein Client hat beide Figuren entfernt bekommen und hält nur noch den Marker.
    expect(client.lastSnapshot()!.entities).toEqual([]);
    expect(client.lastSnapshot()!.team.map((marker) => marker.slot)).toEqual([1]);
    const after = client.snapshots().filter((snapshot) => snapshot.tick > diedAt);
    expect(after.length).toBeGreaterThan(20);
    expect(after.every((snapshot) => snapshot.raw.entities.length === 0)).toBe(true);
    expect(after.every((snapshot) => snapshot.raw.objects.length === 0)).toBe(true);
    // Die anderen sehen den Toten weiter liegen.
    expect(isHandle(interest.handleOf(stranger, viewer))).toBe(true);

    // Neu eingestiegen: wieder alles, und alles als voller Datensatz.
    h.system<LifecycleSystem>('lifecycle').respawn(viewer);
    run(1);
    expect(view.entities).toHaveLength(2);
    expect(view.entities.every((e) => e.fresh)).toBe(true);
    expect(view.objects.length).toBeGreaterThan(0);
    expect(view.team).toEqual([]);
  });

  it('gibt einem Häftling als Betrachter nur die Marker seines Teams', async () => {
    await setup();
    const viewer = join('v', { party: 9 });
    const mate = join('m', { party: 9 });
    const cop = join('c', { side: 'police' });
    run(3);
    expect(interest.view(viewer).entities).toHaveLength(2);
    jail(viewer);
    interest.force(viewer, cop, FOG.forceTicks);
    run(1);
    expect(interest.view(viewer).entities).toEqual([]);
    expect(interest.view(viewer).team).toEqual([{ target: mate, slot: 1 }]);
    // Und niemand bekommt den Häftling: Sein Status wäre auf der Leitung ungültig.
    expect(interest.handleOf(cop, viewer)).toBe(0);
    expect(interest.hasLos(cop, viewer)).toBe(false);
    expect(interest.view(mate).team).toEqual([{ target: viewer, slot: 1 }]);
  });

  it('überträgt ein Ziel, das nicht Teil der Welt ist, nie: nicht erzwungen, nicht im Nachlauf, nicht als "ungültig"', async () => {
    await setup();
    const viewer = join('a');
    const target = join('t', { party: 7 });
    const mate = join('m', { party: 7 });
    run(3);
    const handle = interest.handleOf(viewer, target);
    expect(isHandle(handle)).toBe(true);

    const movement = h.system<MovementApi>('movement');
    // Der Ort hat keine Zelle. Für eine Figur außerhalb der Welt ist das kein Fehler.
    movement.detach(target, { x: 500, y: -80, z: 500 });
    interest.force(viewer, target, FOG.forceTicks);
    run(1);
    expect(interest.handleOf(viewer, target)).toBe(0);
    expect(conn(viewer).entity(handle)).toBeUndefined();
    expect(conn(viewer).lastSnapshot()!.raw.removed).toEqual([handle]);
    // Das Team behält den Marker, mehr nicht.
    expect(interest.view(mate).entities.map((e) => e.target)).toEqual([viewer]);
    expect(interest.view(mate).team).toEqual([{ target, slot: 1 }]);

    run(FOG.invalidResetTicks + 10);
    expect(interest.handleOf(viewer, target)).toBe(0);
    expect(h.telemetry.count('position_invalid')).toBe(0);
    expect(h.telemetry.count('teleport')).toBe(0);
    expect(target.state).toMatchObject({ x: 500, y: -80, z: 500 });
    expect(interest.positionInvalid(target)).toBe(false);

    // Wieder in der Welt: sofort übertragen (die erzwungene Frist läuft noch), als voller
    // Datensatz und, weil die Lücke kurz war, unter demselben Handle.
    movement.attach(target, { x: 5, y: 0.05, z: 5 }, 0);
    run(1);
    expect(entry(viewer, target)).toMatchObject({ handle, fresh: true, reason: 'forced' });
  });

  it('überträgt Teammitglieder immer: mit Sicht als Entität auf festem Platz, sonst als Marker', async () => {
    await setup();
    visibility.defaultBits = 0;
    const a = join('a', { party: 3 });
    const b = join('b', { party: 3 });
    const stranger = join('s');
    // Gleiche Party, andere Seite: kein Team.
    const cop = join('c', { side: 'police', party: 3 });
    run(2);
    expect(interest.view(a).entities).toEqual([]);
    expect(interest.view(a).team).toEqual([{ target: b, slot: 1 }]);
    expect(interest.handleOf(a, b)).toBe(0);
    for (const outsider of [stranger, cop]) {
      expect(interest.view(outsider).entities).toEqual([]);
      expect(interest.view(outsider).team).toEqual([]);
    }

    visibility.set(a, b, VisBit.Potential);
    run(1);
    expect(interest.view(a).team).toEqual([]);
    expect(entry(a, b)).toMatchObject({ handle: 1, reason: 'team', fresh: true });

    // Sicht weg: Auch im Team gilt der Nachlauf, sonst flackert die Figur an jeder Kante.
    visibility.set(a, b, 0);
    run(FOG.lingerTicks);
    expect(entry(a, b)).toMatchObject({ handle: 1, reason: 'team', fresh: false });
    run(1);
    expect(entry(a, b)).toBeUndefined();
    expect(interest.view(a).team).toEqual([{ target: b, slot: 1 }]);

    // Erzwungen: als Entität, aber unter dem Team-Platz und mit Grund "team" (Regel 3 vor 4).
    interest.force(a, b, 5);
    run(1);
    expect(entry(a, b)).toMatchObject({ handle: 1, reason: 'team', fresh: true });

    // Ein zweites Mitglied bekommt den nächsten Platz. Der erste bleibt, wo er ist.
    const d = join('d', { party: 3 });
    run(6);
    expect(interest.view(a).team).toEqual([
      { target: b, slot: 1 },
      { target: d, slot: 2 },
    ]);
    expect(interest.view(d).team.map((marker) => marker.target)).toEqual([a, b]);
    // Der Fremde hat in all der Zeit nichts erfahren, auch keinen Namen.
    expect(conn(stranger).lastSnapshot()!.entities).toEqual([]);
    expect(conn(stranger).lastSnapshot()!.team).toEqual([]);
    expect(conn(stranger).playerInfos()).toEqual([]);
  });

  it('erzwingt die Übertragung im selben Snapshot, genau für die Frist und ohne Nachlauf', async () => {
    await setup();
    visibility.defaultBits = 0;
    const victim = join('v');
    const attacker = join('x');
    run(3);
    expect(interest.handleOf(victim, attacker)).toBe(0);

    // Ungültige Fristen und die eigene Figur bewirken nichts.
    interest.force(victim, attacker, 0);
    interest.force(victim, attacker, -5);
    interest.force(victim, attacker, 1.5);
    interest.force(victim, attacker, Number.NaN);
    interest.force(victim, victim, 90);
    run(1);
    expect(interest.view(victim).entities).toEqual([]);

    const forcedAt = h.world.tick;
    interest.force(victim, attacker, FOG.forceTicks);
    // Eine kürzere Frist danach verkürzt die längere nicht.
    interest.force(victim, attacker, 3);
    run(1);
    expect(entry(victim, attacker)).toMatchObject({ reason: 'forced', fresh: true });
    const snapshot = conn(victim).lastSnapshot()!;
    expect(snapshot.tick).toBe(forcedAt + 1);
    expect(snapshot.raw.entities.map((record) => record.handle)).toEqual([
      interest.handleOf(victim, attacker),
    ]);
    // Die Gegenrichtung bleibt dunkel: Erzwungen wird nur für den Betroffenen.
    expect(interest.handleOf(attacker, victim)).toBe(0);

    // Auch mit Sicht bleibt der Grund "erzwungen" (Regel 4 vor 6).
    visibility.set(victim, attacker, SEEN);
    run(1);
    expect(reason(victim, attacker)).toBe('forced');
    visibility.set(victim, attacker, 0);

    run(FOG.forceTicks - 2);
    expect(h.world.tick).toBe(forcedAt + FOG.forceTicks);
    expect(reason(victim, attacker)).toBe('forced');
    run(1);
    expect(interest.handleOf(victim, attacker)).toBe(0);
    expect(conn(victim).lastSnapshot()!.entities).toEqual([]);
  });
});

// ---------------------------------------------------------------------------

describe('Nachlauf (Prompt 8.2 Punkt 4)', () => {
  it('überträgt eine Figur nach dem letzten Sichtkontakt noch genau 9 Ticks', async () => {
    await setup();
    const a = join('a');
    const b = join('b');
    run(3);
    const handle = interest.handleOf(a, b);
    expect(FOG.lingerTicks).toBe(9);

    visibility.hide(a, b);
    for (let i = 1; i <= FOG.lingerTicks; i++) {
      run(1);
      expect(entry(a, b), `Tick ${i}`).toMatchObject({ handle, reason: 'linger', fresh: false });
      expect(conn(a).entity(handle)).toBeDefined();
    }
    run(1);
    expect(interest.handleOf(a, b)).toBe(0);
    expect(conn(a).lastSnapshot()!.raw.removed).toEqual([handle]);
    expect(conn(a).entity(handle)).toBeUndefined();
    // Die Gegenrichtung war nie betroffen.
    expect(reason(b, a)).toBe('potential');
  });

  it('macht aus einem Wiedersehen im Nachlauf keinen neuen Datensatz, aus einem danach schon', async () => {
    await setup();
    const a = join('a');
    const b = join('b');
    run(3);
    visibility.hide(a, b);
    run(5);
    visibility.reset();
    run(1);
    expect(entry(a, b)).toMatchObject({ reason: 'potential', fresh: false });

    visibility.hide(a, b);
    run(FOG.lingerTicks + 1);
    expect(entry(a, b)).toBeUndefined();
    visibility.reset();
    run(1);
    expect(entry(a, b)).toMatchObject({ reason: 'potential', fresh: true });
    expect(
      conn(a)
        .lastSnapshot()!
        .raw.entities.map((record) => record.mask),
    ).toEqual([EntityField.Full]);
  });

  it('holt eine Figur nicht über den Nachlauf zurück, wenn die Übertragung unterbrochen war', async () => {
    await setup();
    const a = join('a');
    const b = join('b');
    run(3);
    const movement = h.system<MovementApi>('movement');
    const at = { x: b.state.x, y: b.state.y, z: b.state.z };
    visibility.hide(a, b);
    run(2);
    expect(reason(a, b)).toBe('linger');
    // Versteckt und gleich wieder heraus: Die Frist des Nachlaufs liefe noch, aber wer einmal
    // weg war, kommt nur mit einem eigenen Grund wieder. Sonst verriete der Nachlauf, dass
    // gerade jemand aus dem Schrank gestiegen ist.
    movement.detach(b, at);
    run(1);
    expect(interest.handleOf(a, b)).toBe(0);
    movement.attach(b, at, 0);
    run(1);
    expect(interest.handleOf(a, b)).toBe(0);
    run(FOG.lingerTicks);
    expect(interest.handleOf(a, b)).toBe(0);
  });

  it('lässt sich über die Grenzwerte abschalten (lingerTicks 0)', async () => {
    await setup({ limits: { fog: { lingerTicks: 0 } } });
    const a = join('a');
    const b = join('b');
    run(3);
    visibility.hide(a, b);
    run(1);
    expect(interest.handleOf(a, b)).toBe(0);
  });
});

// ---------------------------------------------------------------------------

/** Zufall mit Drehbuch für Handles: Werte aus script zuerst, sonst eine feste Folge. */
class RiggedRandom implements RandomSource {
  readonly script: number[] = [];
  private readonly inner = new SeededRandom(7);

  next(): number {
    return this.inner.next();
  }

  int(max: number): number {
    if (max === HANDLE_MAX - HANDLE_MIN + 1 && this.script.length > 0) return this.script.shift()!;
    return this.inner.int(max);
  }
}

describe('Handles (docs/design/M3.md 2.1, Prompt 8.2 "Netz-IDs")', () => {
  it('vergibt ein neues Handle nach 151 Ticks ohne Sichtkontakt und dasselbe nach 149', async () => {
    expect(FOG.handleTtlTicks).toBe(150);
    for (const [gap, same] of [
      [FOG.handleTtlTicks - 1, true],
      [FOG.handleTtlTicks + 1, false],
    ] as const) {
      await setup();
      const a = join('a');
      const b = join('b');
      run(3);
      const before = interest.handleOf(a, b);
      // Letzter Tick mit Sichtkontakt ist der jetzige. Der Nachlauf danach zählt nicht dazu:
      // In ihm ist die Sichtlinie schon weg (Prompt 8.2: "Sichtkontakt länger als 5 s abgerissen").
      visibility.hide(a, b);
      run(gap - 1);
      expect(interest.handleOf(a, b)).toBe(0);
      visibility.reset();
      run(1);
      const after = interest.handleOf(a, b);
      expect(isHandle(after)).toBe(true);
      expect(after === before, `Lücke ${gap}`).toBe(same);
      expect(entry(a, b)!.fresh).toBe(true);
      if (!same) {
        // Das alte Handle zeigt auf niemanden mehr, gilt aber noch als "gerade entfernt".
        expect(interest.resolve(a, before)).toBeUndefined();
        expect(interest.wasKnown(a, before)).toBe(true);
        // Für den anderen Betrachter hat sich nichts geändert.
        expect(entry(b, a)!.fresh).toBe(false);
      }
      h.dispose();
    }
    await setup();
  });

  it('gibt zwei Betrachtern verschiedene Handles für dieselbe Figur, und nie deren Shard-ID', async () => {
    await setup();
    const first = join('v1');
    const second = join('v2');
    const targets = Array.from({ length: 12 }, (_, i) => join(`t${i}`));
    run(3);
    let equal = 0;
    for (const target of targets) {
      const one = interest.handleOf(first, target);
      const two = interest.handleOf(second, target);
      expect(one >= HANDLE_MIN && one <= HANDLE_MAX).toBe(true);
      expect(two >= HANDLE_MIN && two <= HANDLE_MAX).toBe(true);
      if (one === two) equal++;
      // Das Handle des einen löst beim anderen nichts oder jemand anderen auf.
      expect(interest.resolve(second, one) === target).toBe(one === two);
    }
    expect(equal).toBe(0);
    // Auch die Reihenfolge verrät nichts: Sortiert nach Handle stehen die Figuren bei beiden anders.
    const order = (viewer: Player): string[] =>
      [...targets]
        .sort((x, y) => interest.handleOf(viewer, x) - interest.handleOf(viewer, y))
        .map((target) => target.uid);
    expect(order(first)).not.toEqual(order(second));
    expect(order(first)).not.toEqual(targets.map((target) => target.uid));
    // Auf der Leitung steht nirgends eine Shard-ID (alle unter 256).
    for (const snapshot of conn(first).snapshots()) {
      for (const record of snapshot.raw.entities) expect(isHandle(record.handle)).toBe(true);
    }
  });

  it('vergibt ein abgelegtes Handle 300 Ticks lang nicht neu und nie eines, das gerade gilt', async () => {
    const random = new RiggedRandom();
    await setup({ random, limits: { fog: { lingerTicks: 0 } } });
    visibility.defaultBits = 0;
    const a = join('a');
    const b = join('b');
    const c = join('c');
    run(2);

    random.script.push(10);
    visibility.set(a, b, SEEN);
    run(1);
    expect(interest.handleOf(a, b)).toBe(HANDLE_MIN + 10);
    // Der Zufall trifft ein Handle, das gerade gilt: Es wird neu gezogen.
    random.script.push(10, 20);
    visibility.set(a, c, SEEN);
    run(1);
    expect(interest.handleOf(a, c)).toBe(HANDLE_MIN + 20);

    // b verschwindet länger als die Frist. Sein altes Handle ist abgelegt und noch gesperrt.
    visibility.set(a, b, 0);
    const lastSent = h.world.tick;
    run(FOG.handleTtlTicks + 1);
    random.script.push(10, 30);
    visibility.set(a, b, SEEN);
    run(1);
    expect(interest.handleOf(a, b)).toBe(HANDLE_MIN + 30);
    expect(interest.resolve(a, HANDLE_MIN + 10)).toBeUndefined();
    expect(interest.wasKnown(a, HANDLE_MIN + 10)).toBe(true);

    // Erst mehr als 300 Ticks nach dem letzten Senden ist es wieder frei.
    visibility.set(a, b, 0);
    run(FOG.handleTtlTicks + 1);
    expect(h.world.tick - lastSent).toBeGreaterThan(FOG.handleReuseTicks);
    expect(interest.wasKnown(a, HANDLE_MIN + 10)).toBe(false);
    random.script.push(10);
    visibility.set(a, b, SEEN);
    run(1);
    expect(interest.handleOf(a, b)).toBe(HANDLE_MIN + 10);
    expect(random.script).toEqual([]);
  });

  it('löst ein Handle nicht mehr auf, sobald das Ziel sich versteckt oder die Welt verlassen hat', async () => {
    await setup();
    const a = join('a');
    const b = join('b');
    run(3);
    const handle = interest.handleOf(a, b);
    expect(interest.resolve(a, handle)).toBe(b);

    // Noch vor dem nächsten update(): Das Ziel ist schon weg, also wirkt die ID schon nicht mehr.
    const movement = h.system<MovementApi>('movement');
    const at = { x: b.state.x, y: b.state.y, z: b.state.z };
    movement.detach(b, at);
    expect(interest.resolve(a, handle)).toBeUndefined();
    movement.attach(b, at, 0);
    expect(interest.resolve(a, handle)).toBe(b);

    // Rauswurf (Text-Frame): Die Figur verlässt die Welt sofort.
    const slot = b.visSlot;
    h.shard.onMessage(conn(b), new TextEncoder().encode('{}'), false);
    expect(h.world.players.has(b.id)).toBe(false);
    expect(interest.resolve(a, handle)).toBeUndefined();
    expect(interest.wasKnown(a, handle)).toBe(true);
    conn(b).closed = true;
    run(1);
    expect(interest.view(a).entities).toEqual([]);
    expect(conn(a).lastSnapshot()!.raw.removed).toEqual([handle]);

    // Eine neue Figur übernimmt den freien Platz der Sichtbarkeitsberechnung, sobald seine Sperre
    // abgelaufen ist (VIS_SLOT_REUSE_TICKS). Sie erbt nichts: neues Handle, voller Datensatz.
    run(VIS_SLOT_REUSE_TICKS);
    const next = join('n');
    expect(next.visSlot).toBe(slot);
    run(1);
    const fresh = entry(a, next)!;
    expect(fresh.fresh).toBe(true);
    expect(fresh.handle).not.toBe(handle);
    expect(interest.resolve(a, handle)).toBeUndefined();
  });
});

// ---------------------------------------------------------------------------

describe('Voller Datensatz bei Zustandswechseln (Prompt 8.4 Regel 3)', () => {
  it('meldet eine Figur nach refresh() und nach einem Respawn jedem Beobachter neu', async () => {
    await setup();
    const a = join('a');
    const b = join('b');
    const c = join('c');
    run(3);
    const handles = [interest.handleOf(a, b), interest.handleOf(c, b)];
    expect(interest.view(a).entities.some((e) => e.fresh)).toBe(false);

    for (const change of [
      (): void => interest.refresh(b),
      (): void => h.system<LifecycleSystem>('lifecycle').respawn(b),
    ]) {
      change();
      run(1);
      expect(entry(a, b)).toMatchObject({ fresh: true, handle: handles[0] });
      expect(entry(c, b)).toMatchObject({ fresh: true, handle: handles[1] });
      // Nur diese Figur, und nur in diesem einen Tick.
      expect(entry(a, c)!.fresh).toBe(false);
      expect(entry(b, a)!.fresh).toBe(false);
      run(1);
      expect(entry(a, b)!.fresh).toBe(false);
    }
  });

  it('meldet nach einem Reconnect die Figur allen neu und der neuen Verbindung alles neu', async () => {
    await setup();
    const a = join('a');
    const b = join('b');
    const c = join('c');
    run(3);
    const before = interest.handleOf(a, b);

    // Abbruch und neue Verbindung zwischen zwei Ticks: Für interest war b nie weg.
    h.disconnect(conn(b));
    const again = h.join('b');
    conns.push(again);
    connOf.set(b, again);
    expect(again.welcome()!.resumed).toBe(true);
    run(1);
    expect(entry(a, b)).toMatchObject({ fresh: true, handle: before });
    expect(entry(c, b)!.fresh).toBe(true);
    expect(entry(a, c)!.fresh).toBe(false);
    // Die neue Verbindung hält noch nichts: Auch was b schon im vorigen Tick bekam, kommt voll.
    expect(interest.view(b).entities).toHaveLength(2);
    expect(interest.view(b).entities.every((e) => e.fresh)).toBe(true);
    expect(again.snapshots()[0]!.raw.entities.map((record) => record.mask)).toEqual([
      EntityField.Full,
      EntityField.Full,
    ]);
  });

  it('gibt einem Betrachter ohne Verbindung nichts', async () => {
    await setup();
    const a = join('a');
    const b = join('b');
    run(3);
    h.disconnect(conn(a));
    run(3);
    expect(interest.view(a).entities).toEqual([]);
    expect(interest.view(a).objects).toEqual([]);
    expect(interest.handleOf(a, b)).toBe(0);
    expect(interest.resolve(a, HIDE_SPOT_ID_BASE)).toBeUndefined();
    // Die stehen gelassene Figur selbst bleibt für andere sichtbar und angreifbar.
    expect(reason(b, a)).toBe('potential');
  });
});

// ---------------------------------------------------------------------------

describe('Figur ohne gültige Position (Prompt 8.4 Regel 2)', () => {
  /** Niemand sieht jemanden. near steht 75 m vom ungültigen Ort, far 197 m. */
  async function scene(): Promise<{ target: Player; near: Player; far: Player }> {
    await setup();
    visibility.defaultBits = 0;
    const target = join('t');
    const near = join('n');
    const far = join('f');
    put(target, 20, 20);
    put(near, 40, 50);
    put(far, -50, -50);
    run(5);
    expect(interest.view(near).entities).toEqual([]);
    expect(interest.positionInvalid(target)).toBe(false);
    return { target, near, far };
  }

  /** Außerhalb der Grenzen des Levels: Dort gibt es keine Zelle. */
  const OUTSIDE = { x: 40, z: 125 };

  it('Figur ohne Zelle ist für alle im Umkreis von 150 m sichtbar, auch ohne Sichtlinie', async () => {
    const { target, near, far } = await scene();
    expect(h.world.pvs.cellOf(OUTSIDE.x, 0.05, OUTSIDE.z)).toBe(-1);
    put(target, OUTSIDE.x, OUTSIDE.z);
    // Schon bevor interest wieder läuft, gilt die Figur als ungültig platziert.
    expect(interest.positionInvalid(target)).toBe(true);
    run(1);
    expect(entry(near, target)).toMatchObject({ reason: 'invalid', fresh: true });
    expect(isHandle(interest.handleOf(near, target))).toBe(true);
    expect(conn(near).lastSnapshot()!.entities).toHaveLength(1);
    // Weiter als 150 m entfernt erfährt niemand etwas.
    expect(interest.handleOf(far, target)).toBe(0);
    // Die Figur selbst bekommt dadurch nichts: Unsichtbar machen und zuschauen geht nicht.
    expect(interest.view(target).entities).toEqual([]);

    // Sie fällt weiter. Der Umkreis zählt waagerecht: Nach unten entkommt sie ihm nicht.
    run(FOG.invalidResetTicks - 2);
    expect(target.state.y).toBeLessThan(-5);
    expect(reason(near, target)).toBe('invalid');
    expect(interest.handleOf(far, target)).toBe(0);
    expect(interest.positionInvalid(target)).toBe(true);
    // Eine Meldung pro Vorfall, nicht eine pro Tick.
    expect(h.telemetry.events.filter((event) => event.type === 'position_invalid')).toEqual([
      { type: 'position_invalid', tick: h.world.tick - 28, uid: 't', playerId: target.id },
    ]);
    expect(counter('position_invalid')).toBe(1);
    expect(h.telemetry.count('teleport')).toBe(0);
  });

  it('setzt sie nach 30 Ticks an die letzte gültige Position zurück, mit Protokolleintrag und vollem Datensatz', async () => {
    const { target, near, far } = await scene();
    const valid = { ...target.state };
    expect(Math.hypot(valid.x - 20, valid.z - 20)).toBeLessThan(0.01);
    put(target, OUTSIDE.x, OUTSIDE.z);
    run(FOG.invalidResetTicks - 1);
    expect(target.state.z).toBeCloseTo(OUTSIDE.z, 3);
    run(1);
    expect(target.state).toMatchObject({ x: valid.x, y: valid.y, z: valid.z, vx: 0, vy: 0, vz: 0 });
    const teleports = h.telemetry.events.filter((event) => event.type === 'teleport');
    expect(teleports).toHaveLength(1);
    expect(teleports[0]).toMatchObject({ tick: h.world.tick, uid: 't', playerId: target.id });
    // Der Ort des Vorfalls steht im Eintrag: Das Level-Design findet die Stelle damit.
    expect((teleports[0] as { reason: string }).reason).toMatch(/^position_invalid 40\.00 -?\d/);

    // Versetzt heißt voller Datensatz. In diesem Tick sehen sie noch alle im Umkreis des neuen
    // Orts, danach hält sie der Nachlauf, bis die Sichtbarkeitsberechnung den Ort kennt.
    expect(entry(near, target)).toMatchObject({ reason: 'invalid', fresh: true });
    expect(entry(far, target)).toMatchObject({ reason: 'invalid', fresh: true });
    expect(interest.positionInvalid(target)).toBe(false);
    run(1);
    expect(reason(near, target)).toBe('linger');
    run(FOG.lingerTicks);
    expect(interest.handleOf(near, target)).toBe(0);
    expect(h.telemetry.count('position_invalid')).toBe(1);
    expect(h.telemetry.count('teleport')).toBe(1);
  });

  it('eine Figur ohne gültige Zelle kann nicht wirken (interact.canAct), danach wieder', async () => {
    const { target } = await scene();
    const interact = h.system<InteractSystem>('interact');
    expect(interact.canAct(target)).toBe(true);
    put(target, OUTSIDE.x, OUTSIDE.z);
    for (let i = 0; i < FOG.invalidResetTicks - 1; i++) {
      run(1);
      expect(interact.canAct(target), `Tick ${i}`).toBe(false);
    }
    run(2);
    expect(interact.canAct(target)).toBe(true);
  });

  it('setzt eine Figur, die nie gültig stand, an ihren Spawn', async () => {
    await setup();
    const target = join('t');
    const spawn = h.sim.spawnStateFor(target.side, target.spawnIndex);
    put(target, -200, 0);
    run(FOG.invalidResetTicks);
    expect(target.state).toMatchObject({ x: spawn.x, z: spawn.z });
    expect(h.telemetry.count('teleport')).toBe(1);
  });

  it('erkennt eine Figur, die in Geometrie steckt, und setzt auch sie zurück', async () => {
    const { target, near } = await scene();
    // Mitten im Podest der Treppe (stair-top): Die Zelle ist gültig, der Ort nicht.
    expect(h.sim.isInsideGeometry(-17, 0.05, 0)).toBe(true);
    expect(h.world.pvs.cellOf(-17, 0.05, 0)).toBeGreaterThanOrEqual(0);
    put(target, -17, 0);
    // Die Prüfung gegen die Geometrie läuft pro Figur nur alle paar Ticks.
    run(6);
    expect(reason(near, target)).toBe('invalid');
    expect(interest.positionInvalid(target)).toBe(true);
    run(FOG.invalidResetTicks);
    expect(Math.hypot(target.state.x - 20, target.state.z - 20)).toBeLessThan(0.01);
    expect(h.telemetry.count('teleport')).toBe(1);
    expect(interest.positionInvalid(target)).toBe(false);
  });
});

// ---------------------------------------------------------------------------

describe('Rückfallregel und Ausfall der Berechnung (docs/design/M3.md 4.2)', () => {
  it('traut einer Zeile bis 9 Ticks Alter und wendet danach die Rückfallregel an: bis 60 m sichtbar, darüber nicht', async () => {
    await setup();
    const viewer = join('a');
    const close = join('b');
    const distant = join('c');
    put(viewer, -40, -40);
    put(close, -40, -10);
    put(distant, -40, 55);
    // Laut Zeile: der Nahe verdeckt, der Ferne zu sehen.
    visibility.hide(viewer, close);
    run(FOG.lingerTicks + 3);
    expect(interest.view(viewer).entities.map((e) => [e.target, e.reason])).toEqual([
      [distant, 'potential'],
    ]);

    visibility.lagTicks = FOG.staleTicks;
    run(2);
    expect(interest.view(viewer).entities.map((e) => [e.target, e.reason])).toEqual([
      [distant, 'potential'],
    ]);
    expect(counter('vis_budget_exceeded_total')).toBe(0);

    // Ein Tick älter: Die Zeile zählt nicht mehr. Es entscheidet allein die Entfernung.
    visibility.lagTicks = FOG.staleTicks + 1;
    run(1);
    expect(entry(viewer, close)).toMatchObject({ reason: 'fallback', fresh: true });
    expect(reason(viewer, distant)).toBe('linger');
    run(FOG.lingerTicks);
    expect(interest.view(viewer).entities.map((e) => [e.target, e.reason])).toEqual([
      [close, 'fallback'],
    ]);
    // Gezählt wird der Eintritt in die Rückfallregel, pro Paar einmal (viewer und close sehen
    // einander beide nur noch so, distant sieht niemanden mehr).
    expect(counter('vis_budget_exceeded_total')).toBe(2);
    expect(h.telemetry.count('vis_worker_down')).toBe(0);

    // Die Berechnung holt auf: Es gilt wieder die Zeile.
    visibility.lagTicks = 0;
    run(1);
    expect(entry(viewer, distant)).toMatchObject({ reason: 'potential', fresh: true });
    expect(reason(viewer, close)).toBe('linger');
  });

  it('protokolliert ein ungeprüftes Paar aus der Berechnung (VisBit.Fallback) als "fallback"', async () => {
    await setup();
    const a = join('a');
    const b = join('b');
    visibility.set(a, b, VisBit.Potential | VisBit.Fallback);
    run(3);
    expect(reason(a, b)).toBe('fallback');
    expect(reason(b, a)).toBe('potential');
    expect(counter('vis_budget_exceeded_total')).toBe(1);
  });

  it('überträgt bei einem Ausfall alle Figuren bis 150 m und meldet ihn genau einmal', async () => {
    await setup();
    visibility.defaultBits = 0;
    const viewer = join('a');
    const b = join('b');
    const c = join('c');
    const d = join('d');
    put(viewer, -55, -55);
    put(b, -55, 0); // 55 m
    put(c, 40, 40); // 134 m
    put(d, 55, 55); // 156 m
    run(3);
    expect(interest.view(viewer).entities).toEqual([]);

    visibility.down = true;
    run(FOG.staleTicks);
    expect(interest.view(viewer).entities).toEqual([]);
    run(1);
    expect(interest.view(viewer).entities.map((e) => [e.target, e.reason])).toEqual([
      [b, 'fallback'],
    ]);
    run(FOG.workerDownTicks - FOG.staleTicks - 1);
    expect(interest.view(viewer).entities.map((e) => e.reason)).toEqual(['fallback']);
    expect(h.telemetry.count('vis_worker_down')).toBe(0);

    // 31 Ticks ohne Zeile: Fehler heißen "sichtbar".
    run(1);
    expect(interest.view(viewer).entities.map((e) => [e.target, e.reason])).toEqual([
      [b, 'workerDown'],
      [c, 'workerDown'],
    ]);
    expect(interest.handleOf(viewer, d)).toBe(0);
    expect(h.telemetry.events.filter((event) => event.type === 'vis_worker_down')).toEqual([
      {
        type: 'vis_worker_down',
        tick: h.world.tick,
        detail: expect.stringContaining('row_age=31'),
      },
    ]);
    run(200);
    expect(h.telemetry.count('vis_worker_down')).toBe(1);
    expect(counter('vis_worker_down')).toBe(1);

    // Der Worker läuft wieder: Es gilt die Zeile, die Figuren klingen über den Nachlauf aus.
    visibility.down = false;
    run(1);
    expect(interest.view(viewer).entities.map((e) => e.reason)).toEqual(['linger', 'linger']);
    run(FOG.lingerTicks);
    expect(interest.view(viewer).entities).toEqual([]);

    // Ein späterer Ausfall ist ein neuer Vorfall.
    run(FOG.workerDownTicks);
    visibility.down = true;
    run(FOG.workerDownTicks + 1);
    expect(h.telemetry.count('vis_worker_down')).toBe(2);
  });

  it('überträgt auch bei einem Ausfall nichts jenseits der Sichtweite (Nacht, unbeleuchtet)', async () => {
    await setup({ env: { weather: Weather.Clear, night: true } });
    visibility.defaultBits = 0;
    const viewer = join('a');
    const inside = join('b');
    const outside = join('c');
    put(viewer, -50, -50);
    put(inside, -50, 0); // 50 m
    put(outside, -50, 50); // 100 m, nachts ohne Licht nur 60 m weit zu sehen
    run(3);
    visibility.down = true;
    run(FOG.workerDownTicks + 1);
    expect(interest.view(viewer).entities.map((e) => [e.target, e.reason])).toEqual([
      [inside, 'workerDown'],
    ]);
  });
});

// ---------------------------------------------------------------------------

describe('Wächter gegen unsichtbaren Schaden (Prompt 8.4)', () => {
  const damageEvents = () =>
    h.telemetry.events.filter((event) => event.type === 'invisible_damage');

  it('zählt Schaden von einem Angreifer, der dem Opfer nie übertragen wurde', async () => {
    await setup();
    const victim = join('v');
    const attacker = join('x');
    put(victim, 0, -30);
    put(attacker, 0, -10);
    visibility.hide(victim, attacker);
    run(20);
    expect(interest.handleOf(victim, attacker)).toBe(0);
    interest.auditDamage(attacker, victim);
    expect(counter('invisible_damage_total')).toBe(1);
    expect(counter('invisible_damage_env_total')).toBe(0);
    expect(damageEvents()).toEqual([
      { type: 'invisible_damage', tick: h.world.tick, attacker: 'x', victim: 'v', env: false },
    ]);
    // Die Gegenrichtung ist in Ordnung: Der Angreifer bekommt das Opfer.
    interest.auditDamage(victim, attacker);
    expect(counter('invisible_damage_total')).toBe(1);
  });

  it('lässt Schaden gelten, wenn der Angreifer in den 15 Ticks davor übertragen wurde, und zählt ab dem 16.', async () => {
    expect(FOG.auditTicks).toBe(15);
    await setup({ limits: { fog: { lingerTicks: 0 } } });
    const victim = join('v');
    const attacker = join('x');
    run(3);
    // Sichtbar: nie ein Fall.
    interest.auditDamage(attacker, victim);
    expect(damageEvents()).toEqual([]);

    visibility.hide(victim, attacker);
    run(FOG.auditTicks);
    expect(interest.handleOf(victim, attacker)).toBe(0);
    interest.auditDamage(attacker, victim);
    expect(damageEvents()).toEqual([]);
    run(1);
    interest.auditDamage(attacker, victim);
    expect(damageEvents()).toHaveLength(1);
    expect(counter('invisible_damage_total')).toBe(1);
  });

  it('zählt auch den Nachlauf als Übertragung und erzwungene Einträge sowieso', async () => {
    await setup();
    visibility.defaultBits = 0;
    const victim = join('v');
    const attacker = join('x');
    run(3);
    // Wer getroffen hat, wird dem Opfer erzwungen übertragen: Der zweite Treffer ist sichtbar.
    interest.force(victim, attacker, FOG.forceTicks);
    run(1);
    interest.auditDamage(attacker, victim);
    expect(damageEvents()).toEqual([]);
  });

  it('zählt Schaden aus der Dunkelheit jenseits der Sichtweite getrennt und ohne Alarm', async () => {
    await setup({ env: { weather: Weather.Clear, night: true } });
    visibility.defaultBits = 0;
    const victim = join('v');
    const dark = join('d');
    const close = join('c');
    put(victim, -50, -50);
    put(dark, -50, 50); // 100 m: nachts ohne Licht nicht zu sehen
    put(close, -50, -10); // 40 m: zu sehen, wäre da nicht die Wand im Drehbuch
    run(20);

    // Der Schuss selbst hellt die Figur auf (Mündungsfeuer). Für den Wächter zählt, wie weit
    // sie vor dem Schuss zu sehen war.
    h.system<HeatSystem>('heat').onShot(dark, true);
    interest.auditDamage(dark, victim);
    expect(counter('invisible_damage_env_total')).toBe(1);
    expect(counter('invisible_damage_total')).toBe(0);
    expect(damageEvents()).toEqual([
      { type: 'invisible_damage', tick: h.world.tick, attacker: 'd', victim: 'v', env: true },
    ]);

    // Innerhalb der Sichtweite ist derselbe Fall ein Fehler bei uns.
    interest.auditDamage(close, victim);
    expect(counter('invisible_damage_total')).toBe(1);
    expect(counter('invisible_damage_env_total')).toBe(1);
  });

  it('zählt nicht im Team, nicht bei einem Opfer ohne Verbindung und nicht bei eigenem Schaden', async () => {
    await setup();
    visibility.defaultBits = 0;
    const victim = join('v', { party: 2 });
    const mate = join('m', { party: 2 });
    const stranger = join('s');
    run(20);
    // Das Team kennt den Ort immer, mindestens über den Marker.
    expect(interest.view(victim).team).toEqual([{ target: mate, slot: 1 }]);
    interest.auditDamage(mate, victim);
    interest.auditDamage(victim, victim);
    expect(damageEvents()).toEqual([]);

    // Ohne Verbindung schaut niemand zu: Eine stehen gelassene Figur bleibt angreifbar.
    h.disconnect(conn(victim));
    run(20);
    interest.auditDamage(stranger, victim);
    expect(damageEvents()).toEqual([]);
    expect(counter('invisible_damage_total')).toBe(0);
  });
});

// ---------------------------------------------------------------------------

describe('Objekte (Blockviertel)', () => {
  const records = (): WorldObject[] =>
    [...h.world.objects.values()].filter((object) => object.kind !== 'hideSpot');
  const ids = (objects: readonly WorldObject[]): number[] =>
    objects.map((object) => object.id).sort((x, y) => x - y);
  const distance = (object: WorldObject, from: { x: number; y: number; z: number }): number =>
    Math.hypot(object.position.x - from.x, object.position.y - from.y, object.position.z - from.z);
  const lit = (object: WorldObject): boolean =>
    (FOGTEST_LEVEL.lightZones ?? []).some((zone) => inZone(zone, object.position));

  it('überträgt Türen und Container nur innerhalb der Sichtweite: 250 m klar, 120 m im Nebel', async () => {
    for (const [weather, range] of [
      [Weather.Clear, VIEW_RANGE.clear],
      [Weather.Fog, VIEW_RANGE.fog],
    ] as const) {
      await setup({ level: FOGTEST_LEVEL, env: { weather, night: false } });
      const viewer = join('a');
      run(3);
      const expected = records().filter((object) => distance(object, viewer.state) <= range);
      expect(expected.length).toBeGreaterThan(10);
      expect(expected.length).toBeLessThan(records().length);
      expect(ids(interest.view(viewer).objects)).toEqual(ids(expected));

      // Was er nicht bekommt, kann er auch nicht anwählen. Die ID zu raten ist ein Verstoß.
      const hidden = records().find((object) => distance(object, viewer.state) > range)!;
      expect(interest.resolve(viewer, hidden.id)).toBeUndefined();
      expect(interest.wasKnown(viewer, hidden.id)).toBe(false);
      expect(interest.resolve(viewer, expected[0]!.id)).toBe(expected[0]);
      expect(interest.wasKnown(viewer, expected[0]!.id)).toBe(true);
      // Sein Client hat genau diese Objekte gemeldet bekommen.
      run(10);
      expect(
        conn(viewer)
          .lastSnapshot()!
          .objects.map((record) => record.id)
          .sort((x, y) => x - y),
      ).toEqual(ids(expected));
      h.dispose();
    }
    await setup();
  });

  it('überträgt nachts unbeleuchtete Objekte nur bis 60 m, beleuchtete so weit wie am Tag', async () => {
    await setup({ level: FOGTEST_LEVEL, env: { weather: Weather.Clear, night: true } });
    const viewer = join('a');
    run(3);
    const expected = records().filter(
      (object) =>
        distance(object, viewer.state) <= (lit(object) ? VIEW_RANGE.clear : VIEW_RANGE.nightUnlit),
    );
    const got = interest.view(viewer).objects;
    expect(ids(got)).toEqual(ids(expected));
    // Beides kommt wirklich vor: ein beleuchtetes Objekt jenseits von 60 m und ein dunkles,
    // das deshalb fehlt.
    expect(got.some((object) => lit(object) && distance(object, viewer.state) > 60)).toBe(true);
    expect(records().some((object) => !lit(object) && distance(object, viewer.state) <= 250)).toBe(
      true,
    );
    expect(got.every((object) => lit(object) || distance(object, viewer.state) <= 60)).toBe(true);
  });

  it('gibt einem Versteckten nur Objekte im Kegel seines Sehschlitzes', async () => {
    await setup({ level: FOGTEST_LEVEL });
    const viewer = join('a');
    run(3);
    const outside = interest.view(viewer).objects.length;

    const spot = FOGTEST_LEVEL.hideSpots![4]!;
    const other = FOGTEST_LEVEL.hideSpots![5]!;
    // Versteckt, ohne den Weg dorthin: Das System hide meldet den Platz, movement nimmt die
    // Figur aus der Welt.
    const hide = h.system<HideSystem>('hide');
    hide.spotOf = (player) => (player === viewer ? spot.id : 0);
    const [x, y, z] = spot.anchor;
    h.system<MovementApi>('movement').detach(viewer, { x, y, z });
    run(1);

    const [ox, oy, oz] = spot.slit.origin;
    const expected = records().filter(
      (object) =>
        distance(object, { x: ox, y: oy, z: oz }) <= VIEW_RANGE.clear &&
        inSlit(spot, object.position),
    );
    expect(expected.length).toBeGreaterThan(0);
    expect(expected.length).toBeLessThan(outside);
    expect(ids(interest.view(viewer).objects)).toEqual(ids(expected));
    // Eine Tür im Rücken ist für ihn kein Ziel mehr.
    const behind = records().find((object) => !inSlit(spot, object.position))!;
    expect(interest.resolve(viewer, behind.id)).toBeUndefined();
    // Das eigene Versteck bleibt auflösbar (zum Verlassen), ein fremdes nicht.
    expect(interest.resolve(viewer, spot.id)).toBe(h.world.objects.get(spot.id));
    expect(interest.resolve(viewer, other.id)).toBeUndefined();
  });

  it('löst Verstecke nur für Figuren auf, die selbst etwas sehen, und nur echte IDs', async () => {
    await setup({ level: FOGTEST_LEVEL });
    const viewer = join('a');
    // Vor dem ersten update() bekommt die Figur noch nichts, also auch kein Ziel.
    expect(interest.resolve(viewer, HIDE_SPOT_ID_BASE)).toBeUndefined();
    run(2);
    const spot = interest.resolve(viewer, HIDE_SPOT_ID_BASE);
    expect(spot).toBe(h.world.objects.get(HIDE_SPOT_ID_BASE));
    // Verstecke haben keinen Datensatz: Sie stehen nie in der Liste der Objekte.
    expect(interest.view(viewer).objects.some((object) => object.kind === 'hideSpot')).toBe(false);
    // Eine ID ohne Versteck dahinter ist geraten.
    const unused = HIDE_SPOT_ID_BASE + (FOGTEST_LEVEL.hideSpots ?? []).length;
    expect(interest.resolve(viewer, unused)).toBeUndefined();
    expect(interest.wasKnown(viewer, unused)).toBe(false);
    expect(interest.wasKnown(viewer, HIDE_SPOT_ID_BASE)).toBe(true);

    kill(viewer);
    run(1);
    expect(interest.resolve(viewer, HIDE_SPOT_ID_BASE)).toBeUndefined();
  });
});

// ---------------------------------------------------------------------------

describe('Stufen, Sichtkontakt, Zähler, Protokoll', () => {
  it('überträgt bis 150 m in Stufe 0 und darüber in Stufe 1', async () => {
    await setup();
    const viewer = join('a');
    const inside = join('b');
    const beyond = join('c');
    expect(FOG.tier0Range).toBe(150);
    put(viewer, -55, -55);
    put(inside, 50, 50); // 148,5 m
    put(beyond, 55, 55); // 155,6 m
    run(3);
    expect(entry(viewer, inside)!.tier).toBe(0);
    expect(entry(viewer, beyond)!.tier).toBe(1);
    expect(h.seen(conn(viewer), beyond)!.tier).toBe(1);
  });

  it('meldet echten Sichtkontakt nur mit VisBit.Los und überträgt im Zweifel', async () => {
    await setup();
    visibility.defaultBits = 0;
    const a = join('a');
    const b = join('b');
    visibility.set(a, b, VisBit.Potential);
    run(2);
    expect(reason(a, b)).toBe('potential');
    expect(interest.hasLos(a, b)).toBe(false);
    // Los ohne Potential dürfte die Berechnung nie liefern. Kommt es doch vor, gilt "sichtbar".
    visibility.set(a, b, VisBit.Los);
    run(1);
    expect(reason(a, b)).toBe('potential');
    expect(interest.hasLos(a, b)).toBe(true);
    expect(interest.hasLos(b, a)).toBe(false);
    expect(interest.hasLos(a, a)).toBe(false);
    // Eine zu alte Zeile taugt nicht als Messwert für echten Sichtkontakt.
    visibility.lagTicks = FOG.staleTicks + 1;
    run(1);
    expect(interest.hasLos(a, b)).toBe(false);
    visibility.lagTicks = 0;
    run(1);
    expect(interest.hasLos(a, b)).toBe(true);
    const at = { x: b.state.x, y: b.state.y, z: b.state.z };
    h.system<MovementApi>('movement').detach(b, at);
    expect(interest.hasLos(a, b)).toBe(false);
  });

  it('zählt late_reveal, wenn eine Figur erst mit echtem Sichtkontakt ankommt, nicht bei Vorhalt oder Einstieg', async () => {
    await setup();
    const a = join('a');
    const b = join('b');
    // Einstieg mit freier Sicht ist kein Pop-in.
    run(FOG.staleTicks + FOG.lingerTicks + 3);
    expect(counter('late_reveal')).toBe(0);

    // Verdeckt, dann zuerst nur über den Vorhalt gemeldet: so soll es sein.
    visibility.hide(a, b);
    run(FOG.lingerTicks + 1);
    visibility.set(a, b, VisBit.Potential);
    run(1);
    visibility.set(a, b, SEEN);
    run(1);
    expect(counter('late_reveal')).toBe(0);

    // Verdeckt, dann sofort mit echtem Sichtkontakt: Der Vorhalt hat nicht gereicht.
    visibility.hide(a, b);
    run(FOG.lingerTicks + 1);
    visibility.set(a, b, SEEN);
    run(3);
    expect(counter('late_reveal')).toBe(1);

    // Ein neuer Spieler und ein Respawn zählen nicht.
    join('c');
    run(3);
    h.system<LifecycleSystem>('lifecycle').respawn(b);
    run(3);
    expect(counter('late_reveal')).toBe(1);
  });

  it('Crew-Betrachter bekommt Heat 0, ein Polizist mit Sicht die Stufe', async () => {
    await setup();
    const robber = join('r');
    const crew = join('k');
    const cop = join('c', { side: 'police' });
    h.system<HeatSystem>('heat').setHeat(robber, 3);
    run(3);
    expect(conn(robber).lastSnapshot()!.self.heat).toBe(3);
    expect(h.seen(conn(crew), robber)!.heat).toBe(0);
    expect(h.seen(conn(cop), robber)!.heat).toBe(3);
  });

  it('gibt jede Entscheidung mit ihrem Grund ins Interest-Protokoll', async () => {
    const log: string[] = [];
    const capture: CaptureSink = {
      interest(tick, viewer, view) {
        if (viewer.uid !== 'a') return;
        const entries = view.entities.map((e) => `${e.target.uid}:${e.reason}`).sort();
        const markers = view.team.map((marker) => `${marker.target.uid}:marker`);
        log.push(`${tick} ${[...entries, ...markers].join(' ')}`.trim());
      },
      sent() {},
    };
    await setup({ capture });
    visibility.defaultBits = 0;
    const a = join('a', { party: 5 });
    const mate = join('m', { party: 5 });
    const seen = join('s');
    const shooter = join('x');
    visibility.set(a, seen, SEEN);
    run(2);
    const start = h.world.tick;
    interest.force(a, shooter, 2);
    visibility.set(a, mate, SEEN);
    run(1);
    visibility.set(a, seen, 0);
    run(2);
    expect(log.slice(-3)).toEqual([
      `${start + 1} m:team s:potential x:forced`,
      `${start + 2} m:team s:linger x:forced`,
      `${start + 3} m:team s:linger`,
    ]);
    expect(log[0]).toBe(`${start - 1} s:potential m:marker`);
  });
});

// Die Werte, auf die sich die Tests oben stützen, stammen aus dem Level, nicht aus dem Kopf.
describe('Voraussetzungen der Szenen', () => {
  it('liegen im Graybox-Gelände innerhalb der Grenzen und auf dem Boden', async () => {
    await setup();
    for (const [x, z] of [
      [20, 20],
      [40, 50],
      [-50, -50],
      [-55, -55],
      [55, 55],
      [-40, 50],
    ] as const) {
      expect(h.world.pvs.cellOf(x, 0.05, z), `${x}/${z}`).toBeGreaterThanOrEqual(0);
      expect(h.sim.isInsideGeometry(x, 0.05, z), `${x}/${z}`).toBe(false);
    }
    expect(GRAYBOX_LEVEL.lightZones ?? []).toEqual([]);
  });
});

// ---------------------------------------------------------------------------
// Seit M5: Fahrzeuge (docs/design/M5.md 4.9, 8.4 Regel 3)
// ---------------------------------------------------------------------------

describe('Fahrzeuge im Interest (docs/design/M5.md 4.9)', () => {
  function vehicles(): VehiclesSystem {
    return h.system<VehiclesSystem>('vehicles');
  }

  function car(x: number, z: number): Vehicle {
    const vehicle = vehicles().spawn(1, { x, y: 0, z }, 0, 'owned');
    if (!vehicle) throw new Error('Kein Fahrzeug');
    return vehicle;
  }

  const vehicleReason = (viewer: Player, vehicle: Vehicle): InterestReason | undefined =>
    interest.view(viewer).vehicles?.find((candidate) => candidate.vehicle === vehicle)?.reason;

  it('überträgt ein Fahrzeug nur mit Sichtlinie, ohne nie', async () => {
    await setup();
    visibility.defaultBits = 0;
    const viewer = join('v');
    put(viewer, 0, 0);
    const parked = car(20, 0);
    run(3);
    expect(vehicleReason(viewer, parked)).toBeUndefined();
    visibility.set(viewer, parked.visSlot, SEEN);
    run(1);
    expect(vehicleReason(viewer, parked)).toBe('potential');
    // Angriff: Der Client kann keine Fahrzeuge anfordern. Ohne Sicht endet die Übertragung nach
    // dem Nachlauf.
    visibility.hide(viewer, parked.visSlot);
    run(FOG.lingerTicks + 2);
    expect(vehicleReason(viewer, parked)).toBeUndefined();
  });

  it('das eigene Fahrzeug kommt immer, auch ohne Sichtlinie (own)', async () => {
    await setup();
    visibility.defaultBits = 0;
    const driver = join('d');
    put(driver, 0, 0);
    const ride = car(0, 0);
    expect(vehicles().board(driver, ride, 0)).toBe(true);
    run(2);
    expect(vehicleReason(driver, ride)).toBe('own');
    const handle = interest.handleOfRef(driver, { kind: 'vehicle', id: ride.id });
    expect(handle).not.toBe(0);
    // Ein voller Datensatz des Fahrzeugs, und Self.Seat nennt dasselbe Handle.
    const full = conn(driver)
      .snapshots()
      .flatMap((s) => s.raw.vehicles)
      .find((r) => r.handle === handle && (r.mask & 1) !== 0);
    expect(full).toBeDefined();
    expect(conn(driver).lastSnapshot()!.self.seat.vehicle).toBe(handle);
  });

  it('ein übertragener Insasse erzwingt sein Fahrzeug (occupant), die Sitze nennen nur gehaltene Handles', async () => {
    await setup();
    visibility.defaultBits = 0;
    const viewer = join('v');
    const driver = join('d');
    const passenger = join('p');
    put(viewer, 0, 0);
    const ride = car(30, 0);
    expect(vehicles().board(driver, ride, 0)).toBe(true);
    expect(vehicles().board(passenger, ride, 1)).toBe(true);
    // Der Betrachter sieht nur den Fahrer, nicht das Fahrzeug und nicht den Mitfahrer.
    visibility.set(viewer, driver, SEEN);
    run(3);
    expect(vehicleReason(viewer, ride)).toBe('occupant');
    const handle = interest.handleOfRef(viewer, { kind: 'vehicle', id: ride.id });
    expect(handle).not.toBe(0);
    const driverHandle = h.handleOf(viewer, driver);
    expect(driverHandle).not.toBe(0);
    expect(h.handleOf(viewer, passenger)).toBe(0);
    // Der volle Datensatz des Fahrzeugs nennt den Fahrer, den Mitfahrer nicht.
    const full = conn(viewer)
      .snapshots()
      .flatMap((s) => s.raw.vehicles)
      .find((r) => r.handle === handle && (r.mask & 1) !== 0);
    expect(full).toBeDefined();
    expect(full!.seats).toEqual([driverHandle, 0, 0, 0]);
  });

  it('Fahrzeuge des eigenen Teams kommen immer (team)', async () => {
    await setup();
    visibility.defaultBits = 0;
    const viewer = join('v', { party: 7 });
    const mate = join('m', { party: 7 });
    put(viewer, 0, 0);
    const ride = car(100, 0);
    expect(vehicles().board(mate, ride, 0)).toBe(true);
    run(3);
    expect(vehicleReason(viewer, ride)).toBe('team');
  });
});
