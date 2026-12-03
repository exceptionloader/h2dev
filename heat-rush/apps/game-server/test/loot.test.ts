/**
 * Beute (docs/design/M4.md 4.7): Nehmen mit Mindestzeit und Buchung, Grenzen, Taschen, Verfall,
 * Sicherstellen und die Angriffe aus Abschnitt 7 "Nehmen" und "Taschen".
 */
import { LOOP_LEVEL } from '@heatrush/content';
import { takeTicks } from '@heatrush/ledger';
import {
  ACTION_OK,
  ActionError,
  ActionKind,
  Activity,
  BAG_STATE_REACHABLE,
  BookingCode,
  BookingOp,
  Button,
  CRIME_TARGET_ID_BASE,
  CarryFlag,
  CrimeTargetType,
  EventType,
  LootLostReason,
  PlayerStatus,
  isBagId,
  type ActionResultMessage,
  type BookingEvent,
  type ContentsEvent,
  type InputMessage,
  type LootLostEvent,
} from '@heatrush/protocol';
import type { ShardOp } from '@heatrush/ledger';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { FOGTEST_SERVER } from '../src/content/index';
import {
  LOOP_SERVER,
  type CrimeTargetDef,
  type LoopServerLevelDef,
} from '../src/content/loop.server';
import type { BountyApi, EntityView, HeatApi } from '../src/systems/api';
import type { LifecycleSystem } from '../src/systems/lifecycle';
import type { CarriedItem, LootSystem } from '../src/systems/loot';
import type { TelemetryEvent } from '../src/telemetry';
import { OpenPvs } from '../src/visibility/types';
import { recordObjectIds } from '../src/visibility/pvs';
import type { Player } from '../src/world/player';
import { createHarness, type FakeConnection, type Harness, type HarnessOptions } from './helpers';

type Fields = Partial<Omit<InputMessage, 'type' | 'tick'>>;

interface Actor {
  conn: FakeConnection;
  player: Player;
}

let h: Harness;
let actors: Actor[] = [];
let loot: LootSystem;

afterEach(() => h?.dispose());

const KIOSK: CrimeTargetDef = LOOP_SERVER.crimeTargets.find(
  (target) => target.type === CrimeTargetType.Kiosk,
)!;
const AT_KIOSK = { x: KIOSK.position[0], z: KIOSK.position[2] + 1 };

/** Kasse im Erdgeschoss von Haus 2/2 (wie im Blockviertel) und der Platz davor. */
const REGISTER = FOGTEST_SERVER.containers.find(
  (c) => Math.abs(c.position[0] + 42) < 1e-6 && Math.abs(c.position[2] + 51.2) < 1e-6,
)!;
const AT_REGISTER = { x: -42, z: -49.8 };

/** Kameras aus: Sie heben die Heat beim Aufbrechen selbst (heat, M4-D), hier geht es um Beute. */
const QUIET: LoopServerLevelDef = { ...LOOP_SERVER, cameras: [] };

async function setup(options: HarnessOptions = {}): Promise<void> {
  const ids = [
    ...recordObjectIds(LOOP_LEVEL, LOOP_SERVER),
    ...LOOP_SERVER.crimeTargets.map((target) => target.id),
  ];
  h = await createHarness({
    level: LOOP_LEVEL,
    visible: () => true,
    pvs: new OpenPvs(LOOP_LEVEL, ids),
    content: QUIET,
    ...options,
  });
  actors = [];
  loot = h.system<LootSystem>('loot');
}

function join(uid: string, side: 'crew' | 'police' = 'crew', party?: number): Actor {
  const conn = h.join(uid, uid, { side, ...(party === undefined ? {} : { party }) });
  const actor = { conn, player: h.player(uid) };
  actors.push(actor);
  return actor;
}

function place(actor: Actor, at: { x: number; z: number }): void {
  actor.player.state = { x: at.x, y: 0.05, z: at.z, vx: 0, vy: 0, vz: 0, flags: 0 };
}

function run(count: number, ...plan: (readonly [Actor, Fields])[]): void {
  for (let i = 0; i < count; i++) {
    for (const actor of actors) {
      if (actor.conn.closed) continue;
      const fields = plan.find(([who]) => who === actor)?.[1] ?? {};
      h.input(actor.conn, { ...fields, tick: h.shard.currentTick + 1 });
    }
    h.ticks(1);
  }
}

const use = (id: number): Fields => ({ buttons: Button.Interact, target: id });

function eventsOf<T extends { type: number }>(conn: FakeConnection, type: T['type']): T[] {
  return conn
    .events()
    .flatMap((message) => message.events)
    .filter((event): event is never => event.type === type) as T[];
}

/** Sendet eine Aktion zwischen zwei Ticks und liefert ihren Code. */
function act(actor: Actor, kind: ActionKind, a = 0, b = 0): number {
  const id = h.action(actor.conn, { kind, a, b });
  const result = actor.conn.sent.find(
    (m): m is ActionResultMessage => m.type === 'actionResult' && m.requestId === id,
  );
  if (!result) throw new Error('Keine Antwort (Zeitbudget?)');
  return result.code;
}

function submitted(kind: ShardOp['kind']): ShardOp[] {
  return vi
    .mocked(h.world.ledger.submit)
    .mock.calls.map((call) => call[1])
    .filter((op) => op.kind === kind);
}

function telemetry<K extends TelemetryEvent['type']>(
  type: K,
): Extract<TelemetryEvent, { type: K }>[] {
  return h.telemetry.events.filter(
    (event): event is Extract<TelemetryEvent, { type: K }> => event.type === type,
  );
}

/** Bricht den Kiosk auf (240 Ticks) und wartet den Commit ab. Liefert die Zahl der Plätze. */
function openKiosk(actor: Actor): number {
  run(240, [actor, use(KIOSK.id)]);
  run(2);
  const contents = eventsOf<ContentsEvent>(actor.conn, EventType.Contents);
  return contents.at(-1)!.items.length;
}

/** Nimmt ein Stück und wartet Mindestzeit und Commit ab. */
function takeOne(actor: Actor, id: number, slot: number, weight = 5): void {
  expect(act(actor, ActionKind.Take, id, slot)).toBe(ACTION_OK);
  run(takeTicks(weight) + 1);
}

/** Füllt das Inventar mit erfundenen Stücken (nur für Grenzen und Anzeige, ohne Ledger). */
function stuff(actor: Actor, count: number, volume = 5, value = 100): void {
  const items: CarriedItem[] = Array.from({ length: count }, (_, i) => ({
    itemId: `00000000-0000-4000-8000-${String(i).padStart(12, '0')}`,
    item: 9,
    value,
    weight: 5,
    volume,
    reported: false,
  }));
  (loot as unknown as { add(player: Player, items: CarriedItem[]): void }).add(actor.player, items);
}

/** Die Tasche, die zuletzt entstanden ist. */
function lastBag(): number {
  const drop = telemetry('bag_drop').at(-1);
  if (!drop) throw new Error('Keine Tasche');
  return drop.bag;
}

describe('Nehmen (docs/design/M4.md 4.7)', () => {
  it('erst nach takeTicks und dem Commit liegt das Stück im Inventar, mit Wert aus der Datenbank', async () => {
    await setup();
    const robber = join('robber');
    place(robber, AT_KIOSK);
    run(2);
    openKiosk(robber);
    vi.spyOn(h.world.ledger, 'submit');
    expect(act(robber, ActionKind.Take, KIOSK.id, 0)).toBe(ACTION_OK);
    expect(robber.player.comp.interact.activity).toBe(Activity.Take);
    run(takeTicks(5) - 1);
    expect(submitted('mintLoot')).toEqual([]);
    run(1);
    // Mindestzeit um: Platz reserviert, Buchung eingereiht. Getragen wird noch nichts.
    expect(submitted('mintLoot')).toHaveLength(1);
    expect(loot.carried(robber.player).items).toBe(0);
    run(1);
    const carried = loot.carried(robber.player);
    expect(carried.items).toBe(1);
    expect(carried.reported).toBe(true);
    const item = robber.player.comp.loot.items[0]!;
    expect(h.ledger!.itemState(item.itemId)?.state).toBe('in_play');
    expect(carried.value).toBe(item.value);
    // Contents zeigt den genommenen Platz als 0, die Plätze verschieben sich nicht.
    expect(eventsOf<ContentsEvent>(robber.conn, EventType.Contents).at(-1)!.items[0]).toBe(0);
    expect(eventsOf<BookingEvent>(robber.conn, EventType.Booking).slice(-2)).toEqual([
      { type: EventType.Booking, op: BookingOp.Take, code: BookingCode.Pending },
      { type: EventType.Booking, op: BookingOp.Take, code: BookingCode.Booked },
    ]);
    // Gemeldete Beute hält mindestens Heat 1.
    expect(h.system<HeatApi>('heat').heatOf(robber.player)).toBeGreaterThanOrEqual(1);
    run(1);
    expect(robber.conn.lastSnapshot()!.self!.carry).toMatchObject({ items: 1, value: item.value });
  });

  it('Container: Der erste Griff legt openCrime Art 6 an, alle Stücke hängen daran', async () => {
    await setup();
    const robber = join('robber');
    place(robber, AT_REGISTER);
    run(2);
    // Der Inhalt ist Sache von objects (M3). Hier fest: die größte Zahl Stücke der Tabelle.
    const random = h.world.random;
    const int = random.int.bind(random);
    run(44, [robber, use(REGISTER.id)]);
    const fixed = vi.spyOn(random, 'int').mockImplementation((max) => (max === 5 ? 4 : int(max)));
    run(1, [robber, use(REGISTER.id)]);
    fixed.mockRestore();
    run(1);
    const items = eventsOf<ContentsEvent>(robber.conn, EventType.Contents).at(-1)!.items;
    const slots = items.flatMap((item, slot) => (item > 0 ? [slot] : []));
    expect(slots.length).toBeGreaterThanOrEqual(2);
    vi.spyOn(h.world.ledger, 'submit');
    for (const slot of slots.slice(0, 2)) {
      expect(act(robber, ActionKind.Take, REGISTER.id, slot)).toBe(ACTION_OK);
      run(130);
    }
    expect(submitted('openCrime')).toMatchObject([
      { crime: 6, reported: false, useCharge: false, targetKey: `container:3:${REGISTER.id}` },
    ]);
    const mints = submitted('mintLoot') as Extract<ShardOp, { kind: 'mintLoot' }>[];
    expect(mints).toHaveLength(2);
    expect(mints[0]!.crimeEventId).toBe(mints[1]!.crimeEventId);
    expect(loot.carried(robber.player)).toMatchObject({ items: 2, reported: false });
    // Ohne Alarm keine Heat.
    expect(h.system<HeatApi>('heat').heatOf(robber.player)).toBe(0);
  });

  it('Loot-Vacuum: höchstens ein Stück pro takeTicks, aus der Ferne, auf leere und geratene Plätze nichts', async () => {
    await setup();
    const robber = join('robber');
    place(robber, AT_KIOSK);
    run(2);
    const slots = openKiosk(robber);
    vi.spyOn(h.world.ledger, 'submit');
    // Vier Anfragen zwischen zwei Ticks: eine läuft, der Rest ist Busy.
    const codes = [0, 1, 2, 3].map((slot) => act(robber, ActionKind.Take, KIOSK.id, slot));
    expect(codes).toEqual([ACTION_OK, ActionError.Busy, ActionError.Busy, ActionError.Busy]);
    // Ein Client, der in jedem erlaubten Moment drängelt, bekommt trotzdem nur ein Stück pro
    // Mindestzeit (das Zeitbudget erlaubt 4 Take pro Sekunde).
    for (let i = 0; i < 8; i++) {
      run(8);
      act(robber, ActionKind.Take, KIOSK.id, (i % (slots - 1)) + 1);
    }
    const mintTicks = submitted('mintLoot').length;
    expect(mintTicks).toBeLessThanOrEqual(Math.ceil(64 / takeTicks(5)));
    // Ein leerer Platz und ein Platz, den es nicht gibt.
    run(40);
    expect(act(robber, ActionKind.Take, KIOSK.id, 0)).toBe(ActionError.Denied);
    run(30);
    expect(act(robber, ActionKind.Take, KIOSK.id, 11)).toBe(ActionError.Denied);
    // Aus der Ferne: Das Ziel ist übertragen, aber 6 m weg.
    place(robber, { x: AT_KIOSK.x, z: AT_KIOSK.z + 6 });
    run(30);
    expect(act(robber, ActionKind.Take, KIOSK.id, slots - 1)).toBe(ActionError.Denied);
    // Eine geratene ID, die dieser Client nie bekam: Verstoß.
    run(30);
    expect(act(robber, ActionKind.Take, CRIME_TARGET_ID_BASE + 700, 0)).toBe(ActionError.Denied);
    expect(h.telemetry.violations('target_unknown')).toHaveLength(1);
  });

  it('Bewegung bricht ab: kein Stück, der Platz bleibt frei', async () => {
    await setup();
    const robber = join('robber');
    const other = join('other');
    place(robber, AT_KIOSK);
    place(other, { x: AT_KIOSK.x + 0.8, z: AT_KIOSK.z });
    run(2);
    openKiosk(robber);
    vi.spyOn(h.world.ledger, 'submit');
    expect(act(robber, ActionKind.Take, KIOSK.id, 0)).toBe(ACTION_OK);
    run(5);
    place(robber, { x: AT_KIOSK.x - 0.5, z: AT_KIOSK.z });
    run(30);
    expect(robber.player.comp.interact.activity).toBe(Activity.None);
    expect(submitted('mintLoot')).toEqual([]);
    expect(loot.carried(robber.player).items).toBe(0);
    takeOne(other, KIOSK.id, 0);
    expect(loot.carried(other.player).items).toBe(1);
  });

  it('Grenze hält bei Doppel-Anfrage, beim Start und beim Commit', async () => {
    await setup();
    const robber = join('robber');
    place(robber, AT_KIOSK);
    run(2);
    openKiosk(robber);
    // 11 Stücke: Platz für genau eins. Zwei Anfragen im selben Moment ergeben eins.
    stuff(robber, 11);
    expect(act(robber, ActionKind.Take, KIOSK.id, 0)).toBe(ACTION_OK);
    expect(act(robber, ActionKind.Take, KIOSK.id, 1)).toBe(ActionError.Busy);
    run(takeTicks(5) + 1);
    expect(loot.carried(robber.player).items).toBe(12);
    run(10);
    expect(act(robber, ActionKind.Take, KIOSK.id, 1)).toBe(ActionError.Full);
    // Beim Commit: Während der Mindestzeit kam etwas dazu. Das Stück wird nicht gebucht.
    robber.player.comp.loot.items.splice(10, 2);
    vi.spyOn(h.world.ledger, 'submit');
    run(10);
    expect(act(robber, ActionKind.Take, KIOSK.id, 1)).toBe(ACTION_OK);
    stuff(robber, 2);
    run(takeTicks(5) + 2);
    expect(submitted('mintLoot')).toEqual([]);
    expect(loot.carried(robber.player).items).toBe(12);
    // Volumen: 600 l sind die Grenze.
    robber.player.comp.loot.items = [];
    stuff(robber, 1, 598);
    run(10);
    expect(act(robber, ActionKind.Take, KIOSK.id, 1)).toBe(ActionError.Full);
  });

  it('nur Crew, nur lebend, nur in einer laufenden Runde', async () => {
    await setup({ round: { ticks: 600, joinUntilTick: 30, finalFromTick: 500 } });
    const robber = join('robber');
    const cop = join('cop', 'police');
    place(robber, AT_KIOSK);
    place(cop, { x: AT_KIOSK.x + 0.8, z: AT_KIOSK.z });
    run(2);
    openKiosk(robber);
    expect(act(cop, ActionKind.Take, KIOSK.id, 0)).toBe(ActionError.InvalidState);
    h.system<LifecycleSystem>('lifecycle').applyDamage(robber.player, 1000, null);
    expect(act(robber, ActionKind.Take, KIOSK.id, 0)).toBe(ActionError.InvalidState);
    h.system<LifecycleSystem>('lifecycle').respawn(robber.player);
    run(400);
    expect(act(robber, ActionKind.Take, KIOSK.id, 0)).toBe(ActionError.InvalidState);
  });

  it('wer beim Commit nicht mehr Alive ist, verliert das Stück als Tasche an den Ort des Nehmens', async () => {
    await setup();
    const robber = join('robber', 'crew', 3);
    place(robber, AT_KIOSK);
    run(2);
    openKiosk(robber);
    expect(act(robber, ActionKind.Take, KIOSK.id, 0)).toBe(ACTION_OK);
    run(takeTicks(5));
    // Mindestzeit um, Buchung unterwegs: K. o. zwischen zwei Ticks.
    expect(robber.player.comp.loot.pending).not.toBeNull();
    h.system<LifecycleSystem>('lifecycle').applyDamage(robber.player, 1000, null);
    run(1);
    expect(loot.carried(robber.player).items).toBe(0);
    const drop = telemetry('bag_drop').at(-1)!;
    expect(drop).toMatchObject({ uid: 'robber', items: 1, cause: 'lateCommit' });
    const bag = loot.bagOf(drop.bag)!;
    expect(bag.position.x).toBeCloseTo(AT_KIOSK.x, 3);
    expect(bag.position.z).toBeCloseTo(AT_KIOSK.z, 3);
  });

  it('heiße Ware ab einem Wert über 20.000, Fremde sehen nur Stufe und Merkmal', async () => {
    await setup();
    const robber = join('robber');
    const viewer = join('viewer');
    run(2);
    stuff(robber, 2, 5, 10_000);
    expect(loot.isHot(robber.player)).toBe(false);
    stuff(robber, 1, 300, 1);
    expect(loot.isHot(robber.player)).toBe(true);
    run(1);
    expect(robber.conn.lastSnapshot()!.self!.carry.flags & CarryFlag.Hot).toBe(CarryFlag.Hot);
    const view = { loot: 0, hot: false } as EntityView;
    loot.writeEntity(viewer.player, robber.player, view);
    // 310 l: Kiste. Wert und Zahl stehen nicht im Datensatz.
    expect(view).toEqual({ loot: 2, hot: true });
  });
});

describe('DropLoot und Taschen (docs/design/M4.md 4.7, Abschnitt 7 "Taschen")', () => {
  async function carrying(options: HarnessOptions = {}): Promise<{
    robber: Actor;
    mate: Actor;
    stranger: Actor;
    cop: Actor;
  }> {
    await setup(options);
    const robber = join('robber', 'crew', 7);
    const mate = join('mate', 'crew', 7);
    const stranger = join('stranger', 'crew', 9);
    const cop = join('cop', 'police');
    place(robber, AT_KIOSK);
    for (const [i, actor] of [mate, stranger, cop].entries()) {
      place(actor, { x: AT_KIOSK.x + 0.7 * (i + 1) - 1.4, z: AT_KIOSK.z + 0.8 });
    }
    run(2);
    openKiosk(robber);
    takeOne(robber, KIOSK.id, 0);
    takeOne(robber, KIOSK.id, 1);
    expect(loot.carried(robber.player).items).toBe(2);
    return { robber, mate, stranger, cop };
  }

  it('DropLoot: ohne Beute InvalidState, einmal pro 150 Ticks, mit LootLost und Telemetrie', async () => {
    const { robber, mate } = await carrying();
    expect(act(mate, ActionKind.DropLoot)).toBe(ActionError.InvalidState);
    const value = loot.carried(robber.player).value;
    expect(act(robber, ActionKind.DropLoot)).toBe(ACTION_OK);
    expect(loot.carried(robber.player).items).toBe(0);
    run(1);
    expect(eventsOf<LootLostEvent>(robber.conn, EventType.LootLost)).toEqual([
      { type: EventType.LootLost, reason: LootLostReason.Dropped, items: 2, value },
    ]);
    const bag = lastBag();
    expect(isBagId(bag)).toBe(true);
    expect(telemetry('loot_run').at(-1)).toMatchObject({ uid: 'robber', items: 2, end: 'dropped' });
    // Aufheben und sofort wieder ablegen: zu früh.
    run(1, [robber, use(bag)]);
    run(takeTicks(5) * 2, [robber, use(bag)]);
    expect(loot.carried(robber.player).items).toBe(2);
    expect(act(robber, ActionKind.DropLoot)).toBe(ActionError.TooEarly);
    run(150);
    expect(act(robber, ActionKind.DropLoot)).toBe(ACTION_OK);
  });

  it('fremde Crew bekommt Denied, das eigene Team hebt auf: Telemetrie nennt Geber und Nehmer', async () => {
    const { robber, mate, stranger } = await carrying();
    expect(act(robber, ActionKind.DropLoot)).toBe(ACTION_OK);
    const bag = lastBag();
    expect(loot.bagState(stranger.player, bag)).toBe(0);
    expect(loot.bagState(mate.player, bag)).toBe(BAG_STATE_REACHABLE);
    const denied = h.world.stats.get('interact_denied_target');
    run(200, [stranger, use(bag)]);
    expect(loot.carried(stranger.player).items).toBe(0);
    expect(loot.bagOf(bag)).toBeDefined();
    expect(h.world.stats.get('interact_denied_target')).toBeGreaterThan(denied);
    // Aufheben dauert die Summe der takeTicks.
    run(takeTicks(5) * 2 - 1, [mate, use(bag)]);
    expect(loot.bagOf(bag)).toBeDefined();
    run(1, [mate, use(bag)]);
    expect(loot.bagOf(bag)).toBeUndefined();
    expect(loot.carried(mate.player)).toMatchObject({ items: 2, reported: true });
    expect(telemetry('bag_drop').at(-1)).toMatchObject({ uid: 'robber', bag, cause: 'drop' });
    expect(telemetry('bag_pickup')).toEqual([
      expect.objectContaining({ uid: 'mate', from: 'robber', bag, items: 2, seized: false }),
    ]);
    // Übernahme gemeldeter Beute: Der neue Träger hat sofort Heat 1 (Abschnitt 7 "Heat").
    expect(h.system<HeatApi>('heat').heatOf(mate.player)).toBeGreaterThanOrEqual(1);
  });

  it('zwei Abschlüsse im selben Tick: Die Tasche geht genau einmal weg', async () => {
    const { robber, mate } = await carrying();
    const ids = robber.player.comp.loot.items.map((item) => item.itemId);
    expect(act(robber, ActionKind.DropLoot)).toBe(ACTION_OK);
    const bag = lastBag();
    run(1);
    run(takeTicks(5) * 2, [robber, use(bag)], [mate, use(bag)]);
    // Beide waren im selben Tick fertig. Die Stücke gibt es danach genau einmal.
    const held = [robber, mate].flatMap((actor) =>
      actor.player.comp.loot.items.map((item) => item.itemId),
    );
    expect(held.sort()).toEqual([...ids].sort());
    expect(telemetry('bag_pickup')).toHaveLength(1);
    expect(loot.bagOf(bag)).toBeUndefined();
  });

  it('Tasche verfällt nach der Frist mit voidItems, Ablegen und Aufheben verlängern sie nicht', async () => {
    const { robber, mate } = await carrying({ limits: { loot: { bagTicks: 400 } } });
    const itemIds = robber.player.comp.loot.items.map((item) => item.itemId);
    expect(act(robber, ActionKind.DropLoot)).toBe(ACTION_OK);
    const first = lastBag();
    // 100 Ticks liegen, dann aufheben (dauert noch einmal die Summe der takeTicks).
    run(100);
    run(takeTicks(5) * 2, [mate, use(first)]);
    expect(loot.carried(mate.player).items).toBe(2);
    const pickedAfter = 100 + takeTicks(5) * 2;
    run(150);
    expect(act(mate, ActionKind.DropLoot)).toBe(ACTION_OK);
    const second = lastBag();
    // Es bleiben 400 - (Liegezeit der ersten Tasche), nicht wieder 400.
    run(400 - pickedAfter - 1);
    expect(loot.bagOf(second)).toBeDefined();
    run(1);
    expect(loot.bagOf(second)).toBeUndefined();
    run(1);
    for (const id of itemIds) expect(h.ledger!.itemState(id)?.state).toBe('void');
    // Die Meldung geht an den letzten Träger.
    expect(eventsOf<LootLostEvent>(mate.conn, EventType.LootLost).at(-1)).toMatchObject({
      reason: LootLostReason.BagExpired,
      items: 2,
    });
  });

  it('Polizei stellt sicher: 90 Ticks, solange gesperrt, nach dem Commit weg', async () => {
    const { robber, mate, cop } = await carrying();
    expect(act(robber, ActionKind.DropLoot)).toBe(ACTION_OK);
    const bag = lastBag();
    const bounty = h.system<BountyApi>('bounty');
    let seized: number | undefined;
    vi.spyOn(bounty, 'onBagSeized').mockImplementation((_cop, object) => {
      seized = object.id;
    });
    // Erst wenn die Tasche übertragen wurde, kennt der Client ihre ID.
    run(2);
    run(89, [cop, use(bag)]);
    expect(seized).toBeUndefined();
    run(1, [cop, use(bag)]);
    expect(seized).toBe(bag);
    // Gesperrt: Das Team hebt nicht auf, die Tasche verfällt nicht.
    run(60, [mate, use(bag)]);
    expect(loot.carried(mate.player).items).toBe(0);
    expect(loot.bagSeizeInfo(bag)).toMatchObject({ ownerUid: 'robber', heat: 1 });
    loot.finishBagSeize(bag, true);
    expect(loot.bagOf(bag)).toBeUndefined();
    expect(telemetry('bag_pickup').at(-1)).toMatchObject({
      uid: 'cop',
      from: 'robber',
      seized: true,
    });
  });

  it('K. o.: Die Beute fällt als Tasche, LootLost an den Träger', async () => {
    const { robber, cop } = await carrying();
    robber.player.comp.life.lastDamageFrom = cop.player.id;
    h.system<LifecycleSystem>('lifecycle').applyDamage(robber.player, 1000, cop.player);
    expect(robber.player.comp.life.status).toBe(PlayerStatus.Dead);
    run(1);
    expect(loot.carried(robber.player).items).toBe(0);
    expect(telemetry('bag_drop').at(-1)).toMatchObject({ uid: 'robber', cause: 'knockout' });
    expect(loot.bagSeizeInfo(lastBag())).toMatchObject({ afterPoliceKo: true });
    expect(eventsOf<LootLostEvent>(robber.conn, EventType.LootLost).at(-1)).toMatchObject({
      reason: LootLostReason.Knockout,
      items: 2,
    });
  });

  it('Rundenende: getragene Beute und Taschen verfallen, gesperrte bleibt', async () => {
    const { robber, mate } = await carrying({
      round: { ticks: 1200, joinUntilTick: 30, finalFromTick: 1100 },
    });
    expect(act(robber, ActionKind.DropLoot)).toBe(ACTION_OK);
    const bag = lastBag();
    run(1);
    stuff(mate, 1);
    loot.lock(mate.player);
    loot.forfeitAll();
    expect(loot.bagOf(bag)).toBeUndefined();
    expect(loot.carried(mate.player)).toMatchObject({ items: 1, locked: true });
    loot.unlock(mate.player);
    loot.forfeitAll();
    expect(loot.carried(mate.player).items).toBe(0);
    run(1);
    expect(eventsOf<LootLostEvent>(mate.conn, EventType.LootLost).at(-1)).toMatchObject({
      reason: LootLostReason.RoundEnd,
    });
  });
});
