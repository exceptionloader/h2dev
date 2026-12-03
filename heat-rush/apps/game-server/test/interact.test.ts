import { FOGTEST_LEVEL, type DoorDef } from '@heatrush/content';
import {
  Activity,
  BAG_ID_BASE,
  Button,
  CONTAINER_ID_BASE,
  CRIME_TARGET_ID_BASE,
  DOOR_ID_BASE,
  EventType,
  HANDLE_MAX,
  HANDLE_MIN,
  KickReason,
  PlayerStatus,
  isHandle,
  type InputMessage,
} from '@heatrush/protocol';
import { INTERACT, MAX_INPUT_REPEATS } from '@heatrush/sim';
import { afterEach, describe, expect, it } from 'vitest';
import {
  FOGTEST_SERVER,
  MAX_HEALTH,
  RESPAWN_WAIT_TICKS,
  type ContainerDef,
  type InteractSystem,
  type LifecycleSystem,
  type MovementApi,
  type ObjectsSystem,
  type Player,
} from '../src/index';
import { createHarness, type FakeConnection, type Harness, type HarnessOptions } from './helpers';

type Fields = Partial<Omit<InputMessage, 'type' | 'tick'>>;

interface Actor {
  conn: FakeConnection;
  player: Player;
}

let h: Harness;
let actors: Actor[] = [];
let interact: InteractSystem;
let objects: ObjectsSystem;
let life: LifecycleSystem;

/** Blockviertel. Jeder sieht jeden: Hier geht es um den Zustandsautomaten der Interaktionen. */
async function setup(options: HarnessOptions = {}): Promise<void> {
  h = await createHarness({ level: FOGTEST_LEVEL, visible: () => true, ...options });
  actors = [];
  interact = h.system<InteractSystem>('interact');
  objects = h.system<ObjectsSystem>('objects');
  life = h.system<LifecycleSystem>('lifecycle');
}

afterEach(() => h.dispose());

function join(uid: string, side: 'crew' | 'police' = 'crew', party = 0): Actor {
  const conn = h.join(uid, uid, { side, party });
  const actor = { conn, player: h.player(uid) };
  actors.push(actor);
  return actor;
}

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

/** Südtür von Haus 2/2, zu Beginn geschlossen. Davor ist die Straße. */
const DOOR = doorAt(-32, -51.8);
const AT_DOOR = { x: -32, z: -53.3 };
/** Südtür von Haus 5/5 in der anderen Ecke der Karte: von AT_DOOR aus über 250 m entfernt. */
const FAR_DOOR = doorAt(160, 140.2);
/** Kasse im Erdgeschoss von Haus 2/2 (45 Ticks). */
const REGISTER = containerAt(-42, -51.2);
const AT_REGISTER = { x: -42, z: -49.8 };
const OPEN_TICKS = INTERACT.containerTicks.small;

function contentsCount(actor: Actor): number {
  return actor.conn
    .events()
    .flatMap((message) => message.events)
    .filter((event) => event.type === EventType.Contents).length;
}

const unknownViolations = (): number => h.telemetry.violations('target_unknown').length;

// ---------------------------------------------------------------------------

describe('Ziel einer Interaktion (docs/design/M3.md 4.6, Prompt 8.5)', () => {
  it('geratene Handles und Objekt-IDs wirken nicht und werden gezählt', async () => {
    await setup();
    const a = join('a');
    const other = join('o');
    place(a, AT_DOOR.x, AT_DOOR.z);
    place(other, AT_DOOR.x + 1, AT_DOOR.z);
    run(8);
    life.stun(other.player, 3000);
    const real = h.handleOf(a.conn, other.player);
    expect(isHandle(real)).toBe(true);
    const revision = h.sim.occluderRevision;
    const guesses = [
      // Handles neben dem echten und an den Rändern des Bereichs
      real + 1,
      real - 1,
      HANDLE_MIN,
      HANDLE_MAX,
      // Team-Plätze und Shard-IDs: Die Figur hat kein Team.
      1,
      other.player.id,
      15,
      // Eine echte Tür, die diesem Client nie gemeldet wurde (über 250 m entfernt)
      FAR_DOOR.id,
      // Objekt-IDs, die es nicht gibt. Seit Protokoll 4 ist 0xFFFF reserviert (Protokollfehler),
      // dafür gibt es Delikt-Ziele und Taschen.
      DOOR_ID_BASE + 4000,
      CONTAINER_ID_BASE + 4000,
      CRIME_TARGET_ID_BASE + 1000,
      BAG_ID_BASE + 1023,
    ];
    expect(guesses).not.toContain(real);
    expect(objects.stateOf(FAR_DOOR.id)).toBeDefined();
    guesses.forEach((target, index) => {
      // Zwischen den Versuchen vergeht Zeit: Hier geht es ums Zählen, nicht um den Rauswurf.
      run(40);
      run(3, [a, use(target)]);
      expect(a.player.comp.interact.target, String(target)).toBeNull();
      expect(unknownViolations(), String(target)).toBe(index + 1);
    });
    expect(h.sim.occluderRevision).toBe(revision);
    expect(life.statusOf(other.player)).toBe(PlayerStatus.Stunned);
    expect(h.world.stats.get('target_unknown')).toBe(guesses.length);
    expect(h.world.stats.get('interact_denied_target')).toBe(guesses.length);
    // Pro Figur mitgezählt, als Signal für die Auswertung in M7.
    expect(a.player.comp.interact.denied).toBe(guesses.length);
    expect(h.telemetry.violations('target_unknown')[0]).toMatchObject({ uid: 'a', weight: 2 });
    // Der Client erfährt von alldem nichts: nie eine Aktivität und kein Ereignis außer der
    // Betäubung vom Anfang.
    expect(a.conn.snapshots().every((s) => s.self.activity === Activity.None)).toBe(true);
    expect(a.conn.events().flatMap((message) => message.events)).toEqual([
      { type: EventType.Stunned, victim: real },
    ]);
    expect(a.conn.kick()).toBeUndefined();
  });

  it('trennt einen Client, der Ziele durchprobiert', async () => {
    await setup();
    const a = join('a');
    place(a, AT_DOOR.x, AT_DOOR.z);
    run(8);
    let guesses = 0;
    // Angriff: Handles durchgehen, um verborgene Figuren zu finden. Ein Versuch alle zwei Ticks.
    for (let handle = HANDLE_MIN; handle < HANDLE_MIN + 400 && !a.conn.closed; handle += 7) {
      run(1, [a, use(handle)]);
      run(1);
      guesses++;
    }
    expect(a.conn.kick()).toMatchObject({ reason: KickReason.Violation });
    expect(guesses).toBeLessThanOrEqual(16);
    expect(h.telemetry.events).toContainEqual(
      expect.objectContaining({ type: 'kick', uid: 'a', detail: 'target_unknown' }),
    );
  });

  it('zählt eine Tür, die der Client je gemeldet bekam, nie als Verstoß: Er behält sie, kein Paket nimmt sie ihm', async () => {
    await setup();
    const a = join('a');
    place(a, AT_DOOR.x, AT_DOOR.z);
    run(8);
    expect(a.conn.lastSnapshot()!.objects.some((record) => record.id === DOOR.id)).toBe(true);
    // Die Figur ist plötzlich weit weg (Testabkürzung). Ihr Client nennt weiter die alte Tür.
    place(a, 150, 150);
    const window = h.world.limits.interact.unknownTargetTicks;
    run(window - 10);
    run(2, [a, use(DOOR.id)]);
    expect(h.world.stats.get('target_stale')).toBe(1);
    expect(unknownViolations()).toBe(0);
    // Auch nach der Frist, die für Handles gilt: Der Datensatz einer Tür verfällt im Client
    // nie, es gibt kein "Removed" für Objekte. Die ID ist ehrlich. Sie wirkt nur nicht.
    run(20);
    run(2, [a, use(DOOR.id)]);
    expect(h.world.stats.get('target_stale')).toBe(2);
    expect(h.world.stats.get('interact_denied_target')).toBe(2);
    expect(unknownViolations()).toBe(0);
    expect(objects.isDoorClosed(DOOR.id)).toBe(true);
    // Eine Tür, die dieser Client nie bekam, bleibt geraten: siehe den ersten Test (FAR_DOOR).
  });

  it('zählt ein Handle, das der Client gerade noch hatte, nicht als Verstoß, nach 300 Ticks schon', async () => {
    let blind = false;
    await setup({ visible: (viewer) => !(blind && viewer.uid === 'a') });
    const a = join('a');
    const other = join('o');
    place(a, AT_DOOR.x, AT_DOOR.z);
    place(other, AT_DOOR.x + 1, AT_DOOR.z);
    run(8);
    const handle = h.handleOf(a.conn, other.player);
    expect(isHandle(handle)).toBe(true);
    blind = true;
    run(h.world.limits.fog.lingerTicks + 2);
    expect(h.handleOf(a.conn, other.player)).toBe(0);
    // Gerade entfernt: Die Eingabe mit dem alten Handle war unterwegs.
    run(2, [a, use(handle)]);
    expect(h.world.stats.get('target_stale')).toBe(1);
    expect(unknownViolations()).toBe(0);
    // Handles verfallen und werden neu vergeben. Wer nach der Frist ein altes nennt, rät.
    run(h.world.limits.interact.unknownTargetTicks + 20);
    run(2, [a, use(handle)]);
    expect(unknownViolations()).toBe(1);
    expect(a.player.comp.interact.target).toBeNull();
  });

  it('macht aus einer Eingabe, die beim Wiedereinstieg noch unterwegs war, keinen Verstoß', async () => {
    await setup();
    const a = join('a');
    place(a, AT_DOOR.x, AT_DOOR.z);
    run(8);
    expect(a.conn.lastSnapshot()!.objects.some((record) => record.id === DOOR.id)).toBe(true);
    life.breakProtection(a.player);
    life.applyDamage(a.player, MAX_HEALTH, null);
    // Tote bekommen keine Objekte gemeldet: Die Tür stand am Ende der Wartezeit länger als
    // 300 Ticks in keiner Liste dieses Clients. Er hält ihren Datensatz trotzdem noch.
    run(RESPAWN_WAIT_TICKS);
    expect(life.statusOf(a.player)).toBe(PlayerStatus.Dead);
    // Der Spieler steigt wieder ein und drückt im selben Augenblick "interagieren". Sein
    // Client steht in diesem Frame noch an der alten Stelle vor der Tür und nennt sie.
    h.action(a.conn);
    run(1, [a, use(DOOR.id)]);
    expect(life.statusOf(a.player)).toBe(PlayerStatus.Alive);
    expect(objects.isDoorClosed(DOOR.id)).toBe(true);
    expect(a.player.comp.interact.target).toBeNull();
    expect(h.world.stats.get('target_stale')).toBe(1);
    expect(unknownViolations()).toBe(0);
  });

  it('macht Tote und Häftlinge nicht zu Verdächtigen, wenn ihr Client alte Ziele nennt', async () => {
    await setup();
    const a = join('a');
    place(a, AT_DOOR.x, AT_DOOR.z);
    run(8);
    life.breakProtection(a.player);
    life.applyDamage(a.player, 100, null);
    // Tote bekommen keine Objekte mehr gemeldet. Nach 400 Ticks wäre die Tür "nie übertragen".
    run(400);
    run(2, [a, use(DOOR.id)]);
    run(1);
    run(2, [a, use(FAR_DOOR.id)]);
    expect(unknownViolations()).toBe(0);
    expect(h.world.stats.get('interact_denied_state')).toBe(2);
    expect(objects.isDoorClosed(DOOR.id)).toBe(true);
  });

  it('nimmt als Ziel im Team den festen Platz des Mitglieds, ohne dass daraus eine Wirkung auf die eigene Seite wird', async () => {
    await setup();
    const cop = join('c', 'police', 9);
    const mate = join('m', 'police', 9);
    place(cop, AT_DOOR.x, AT_DOOR.z);
    place(mate, AT_DOOR.x + 1, AT_DOOR.z);
    run(8);
    const slot = h.handleOf(cop.conn, mate.player);
    expect(slot).toBeGreaterThanOrEqual(1);
    expect(slot).toBeLessThanOrEqual(15);
    life.stun(mate.player, 600);
    run(70, [cop, use(slot)]);
    // Ein gültiges Ziel, aber Handschellen gibt es nur für Räuber: abgelehnt, kein Verstoß.
    expect(life.statusOf(mate.player)).toBe(PlayerStatus.Stunned);
    expect(h.world.stats.get('interact_denied_state')).toBe(1);
    expect(unknownViolations()).toBe(0);
  });
});

// ---------------------------------------------------------------------------

describe('Ablauf einer Interaktion (docs/design/M3.md 4.6, Prompt 8.5)', () => {
  it('beginnt nur mit neuem Tastendruck und nur mit einem Ziel', async () => {
    await setup();
    const a = join('a');
    // Taste schon gedrückt, bevor ein Ziel da ist.
    place(a, AT_REGISTER.x, AT_REGISTER.z + 3);
    run(8);
    run(5, [a, use(0)]);
    run(5, [a, use(REGISTER.id)]);
    place(a, AT_REGISTER.x, AT_REGISTER.z);
    run(OPEN_TICKS * 2, [a, use(REGISTER.id)]);
    expect(contentsCount(a)).toBe(0);
    expect(a.player.comp.interact.target).toBeNull();
    // Nur das Ziel ohne Taste: ebenfalls nichts.
    run(OPEN_TICKS * 2, [a, { target: REGISTER.id }]);
    expect(contentsCount(a)).toBe(0);
    run(OPEN_TICKS, [a, use(REGISTER.id)]);
    expect(contentsCount(a)).toBe(1);
    // Kein Ziel ist kein Verstoß.
    expect(h.telemetry.violations()).toEqual([]);
  });

  it('zählt die Dauer nur im Server: Eingaben im Voraus oder im Schub beschleunigen nichts', async () => {
    await setup();
    const a = join('a');
    place(a, AT_REGISTER.x, AT_REGISTER.z);
    run(8);
    const start = h.shard.currentTick;
    // Angriff "Instant-Open": Der Client schickt sofort so viele Frames, wie der Server annimmt.
    const ahead = h.world.limits.maxFutureTicks;
    for (let tick = start + 1; tick <= start + ahead; tick++) {
      h.input(a.conn, { ...use(REGISTER.id), tick });
    }
    h.ticks(ahead);
    expect(a.player.comp.interact.ticksLeft).toBe(OPEN_TICKS - ahead);
    run(OPEN_TICKS - ahead - 1, [a, use(REGISTER.id)]);
    expect(contentsCount(a)).toBe(0);
    run(1, [a, use(REGISTER.id)]);
    expect(h.shard.currentTick).toBe(start + OPEN_TICKS);
    expect(contentsCount(a)).toBe(1);
  });

  it('läuft nicht weiter, wenn die Verbindung hängt oder abbricht', async () => {
    await setup();
    const a = join('a');
    place(a, AT_REGISTER.x, AT_REGISTER.z);
    run(8);
    run(10, [a, use(REGISTER.id)]);
    expect(a.player.comp.interact.target).not.toBeNull();
    // Keine Eingaben mehr: Der Server wiederholt die letzte nur kurz.
    h.ticks(MAX_INPUT_REPEATS);
    expect(a.player.comp.interact.target).not.toBeNull();
    h.ticks(1);
    expect(a.player.comp.interact.target).toBeNull();
    // Dasselbe bei einem Abbruch: Die Figur bleibt stehen, öffnet aber nichts weiter.
    run(1);
    run(10, [a, use(REGISTER.id)]);
    h.disconnect(a.conn);
    h.ticks(OPEN_TICKS);
    expect(a.player.comp.interact.target).toBeNull();
    expect(objects.stateOf(REGISTER.id)).toBe(0);
  });

  it('bricht ab bei Schaden, Betäubung und Tod und zeigt danach keine Aktivität mehr', async () => {
    await setup();
    const a = join('a');
    const watcher = join('w');
    place(a, AT_REGISTER.x, AT_REGISTER.z);
    place(watcher, AT_REGISTER.x + 1, AT_REGISTER.z + 1);
    run(8);
    life.breakProtection(a.player);
    const effects: (() => void)[] = [
      () => life.applyDamage(a.player, 1, null),
      () => life.stun(a.player, 5),
      () => life.applyDamage(a.player, 1000, null),
    ];
    for (const effect of effects) {
      run(10, [a, use(REGISTER.id)]);
      expect(h.seen(watcher.conn, a.player)).toMatchObject({ activity: Activity.Open });
      effect();
      expect(a.player.comp.interact.target).toBeNull();
      run(OPEN_TICKS, [a, use(REGISTER.id)]);
      expect(a.conn.lastSnapshot()!.self.activity).toBe(Activity.None);
      expect(h.seen(watcher.conn, a.player)?.activity ?? Activity.None).toBe(Activity.None);
      run(1);
    }
    expect(contentsCount(a)).toBe(0);
  });

  it('beginnt nichts ohne gültige Position und nichts für Figuren, die nicht Teil der Welt sind', async () => {
    await setup();
    const a = join('a');
    place(a, AT_DOOR.x, AT_DOOR.z);
    run(8);
    expect(interact.canAct(a.player)).toBe(true);
    // In der Wand neben der Tür: nah genug, aber keine gültige Position (Prompt 8.4 Regel 2).
    place(a, DOOR.center[0] - 1.6, DOOR.center[2]);
    expect(h.sim.isInsideGeometry(a.player.state.x, 0.05, a.player.state.z)).toBe(true);
    run(7);
    expect(interact.canAct(a.player)).toBe(false);
    run(2, [a, use(DOOR.id)]);
    expect(objects.isDoorClosed(DOOR.id)).toBe(true);
    expect(h.world.stats.get('interact_denied_state')).toBe(1);
    // Aus der Welt genommen (wie im Versteck oder in der Zelle): ebenfalls nichts.
    place(a, AT_DOOR.x, AT_DOOR.z);
    run(8);
    h.system<MovementApi>('movement').detach(a.player, { x: AT_DOOR.x, y: 0.05, z: AT_DOOR.z });
    expect(interact.canAct(a.player)).toBe(false);
    run(2, [a, use(DOOR.id)]);
    expect(objects.isDoorClosed(DOOR.id)).toBe(true);
    expect(h.world.stats.get('interact_denied_state')).toBe(2);
  });

  it('zählt abgelehnte Versuche nach Grund, zuerst die Reichweite', async () => {
    await setup();
    const a = join('a');
    // Zu weit weg und dazu noch gesperrt (gerade geschaltet): Es zählt die Reichweite.
    place(a, AT_DOOR.x, AT_DOOR.z);
    run(8);
    run(1, [a, use(DOOR.id)]);
    expect(objects.isDoorClosed(DOOR.id)).toBe(false);
    place(a, AT_DOOR.x, AT_DOOR.z - 1);
    run(2);
    run(1, [a, use(DOOR.id)]);
    expect(h.world.stats.get('interact_denied_range')).toBe(1);
    expect(h.world.stats.get('interact_denied_busy')).toBe(0);
    place(a, AT_DOOR.x, AT_DOOR.z);
    run(2);
    run(1, [a, use(DOOR.id)]);
    expect(h.world.stats.get('interact_denied_busy')).toBe(1);
    expect(objects.isDoorClosed(DOOR.id)).toBe(false);
  });

  it('lässt pro Art von Ziel nur ein zuständiges System zu', async () => {
    await setup();
    const handler = { begin: () => ({ denied: 'state' as const }), complete: () => undefined };
    for (const kind of ['player', 'door', 'hideSpot', 'container'] as const) {
      expect(() => interact.register(kind, handler)).toThrow();
    }
  });
});
