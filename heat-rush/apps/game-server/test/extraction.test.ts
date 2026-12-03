/**
 * Extraction (docs/design/M4.md 4.8): jeder ungültige Start, 20 s und 40 s, Abbruch, Meldung nur
 * bei Heat ≥ 1, Punkt 6, die Buchung extract und Abschnitt 7 "Extraction".
 */
import { LOOP_LEVEL } from '@heatrush/content';
import type { ShardOp } from '@heatrush/ledger';
import {
  ACTION_OK,
  ActionError,
  ActionKind,
  Activity,
  BookingCode,
  BookingOp,
  CarryFlag,
  EventType,
  ExtractPhase,
  ExtractPointFlag,
  PayoutReason,
  PlayerStatus,
  quantizeMarker,
  type ActionResultMessage,
  type BookingEvent,
  type InputMessage,
  type PayoutEvent,
} from '@heatrush/protocol';
import { ROUND } from '@heatrush/sim';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  LOOP_SERVER,
  type ExtractionPointDef,
  type LoopServerLevelDef,
} from '../src/content/loop.server';
import type {
  DispatchApi,
  EntityView,
  HeatApi,
  InteractSystem,
  MovementApi,
  RoundApi,
} from '../src/systems/api';
import { PORTSOLANO_SERVER } from '../src/content/portsolano.server';
import type { ExtractionSystem } from '../src/systems/extraction';
import type { VehiclesSystem } from '../src/systems/vehicles';
import type { LifecycleSystem } from '../src/systems/lifecycle';
import type { CarriedItem, LootSystem } from '../src/systems/loot';
import { OpenPvs } from '../src/visibility/types';
import { recordObjectIds } from '../src/visibility/pvs';
import type { Player } from '../src/world/player';
import type { Vehicle } from '../src/world/vehicle';
import { createHarness, type FakeConnection, type Harness, type HarnessOptions } from './helpers';

type Fields = Partial<Omit<InputMessage, 'type' | 'tick'>>;

interface Actor {
  conn: FakeConnection;
  player: Player;
}

let h: Harness;
let actors: Actor[] = [];
let extraction: ExtractionSystem;
let loot: LootSystem;
let serial = 0;

afterEach(() => h?.dispose());

function point(id: number): ExtractionPointDef {
  const found = LOOP_SERVER.extractionPoints.find((p) => p.id === id);
  if (!found) throw new Error(`Kein Punkt ${id}`);
  return found;
}

/** Kameras aus: Sie heben die Heat (heat, M4-D). Hier geht es um die Extraction. */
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
  extraction = h.system<ExtractionSystem>('extraction');
  loot = h.system<LootSystem>('loot');
}

/** Legt die aktiven Punkte fest. Gezogen werden sie mit world.random, hier zählt die Regel. */
function activate(...ids: number[]): void {
  (extraction as unknown as { activate(ids: readonly number[]): void }).activate(ids);
}

function join(uid: string, side: 'crew' | 'police' = 'crew', party?: number): Actor {
  const conn = h.join(uid, uid, { side, ...(party === undefined ? {} : { party }) });
  const actor = { conn, player: h.player(uid) };
  actors.push(actor);
  return actor;
}

function place(actor: Actor, x: number, z: number, y = 0): void {
  actor.player.state = { x, y: y + 0.05, z, vx: 0, vy: 0, vz: 0, flags: 0 };
}

function placeAt(actor: Actor, id: number, dx = 0): void {
  const p = point(id);
  place(actor, p.center[0] + dx, p.center[2], p.center[1]);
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

/** Eine Sekunde warten: Extract hat ein Zeitbudget von 1 pro Sekunde. */
function extract(actor: Actor, id: number): number {
  run(30);
  return act(actor, ActionKind.Extract, id);
}

/**
 * Gebuchte Beute wie nach einem Delikt: openCrime und mintLoot direkt im MemoryLedger, die
 * Stücke landen über loot im Inventar.
 */
function giveLoot(actor: Actor, count: number, weight = 20, volume = 20, value = 600): string[] {
  const ledger = h.ledger!;
  const accountId = h.system<RoundApi>('round').accountOf(actor.player)!;
  const crime = ledger.execSync(`test:${++serial}`, {
    kind: 'openCrime',
    roundId: h.roundId,
    accountId,
    targetKey: `test-${serial}`,
    crime: 1,
    tick: h.world.tick,
    reported: false,
    useCharge: false,
  });
  if (!crime.ok || crime.data.kind !== 'openCrime') throw new Error('openCrime');
  const items: CarriedItem[] = [];
  for (let i = 0; i < count; i++) {
    const minted = ledger.execSync(`test:${++serial}`, {
      kind: 'mintLoot',
      roundId: h.roundId,
      crimeEventId: crime.data.crimeEventId,
      itemType: 12,
      category: 1,
      baseValue: value,
    });
    if (!minted.ok || minted.data.kind !== 'mintLoot') throw new Error('mintLoot');
    items.push({
      itemId: minted.data.itemId,
      item: 12,
      value: minted.data.value,
      weight,
      volume,
      reported: false,
    });
  }
  (loot as unknown as { add(player: Player, items: CarriedItem[]): void }).add(actor.player, items);
  return items.map((item) => item.itemId);
}

function submitted(kind: ShardOp['kind']): ShardOp[] {
  return vi
    .mocked(h.world.ledger.submit)
    .mock.calls.map((call) => call[1])
    .filter((op) => op.kind === kind);
}

describe('Start: jeder ungültige Start (Abschnitt 7 "Extraction")', () => {
  it('ohne Beute InvalidState an jedem Punkt, aktiv oder nicht, in der Zone oder nicht', async () => {
    await setup();
    activate(1, 2, 3, 4);
    const robber = join('robber');
    const cop = join('cop', 'police');
    placeAt(robber, 1);
    placeAt(cop, 1, 1);
    run(2);
    for (const id of [1, 2, 3, 4, 5, 6]) {
      expect(extract(robber, id), `Punkt ${id}`).toBe(ActionError.InvalidState);
    }
    // Polizisten extrahieren nie, auch nicht mit dem richtigen Punkt.
    expect(extract(cop, 1)).toBe(ActionError.InvalidState);
    expect(robber.conn.lastSnapshot()!.self.extract.points).toEqual([]);
  });

  it('mit Beute: inaktiver Punkt, außerhalb, zu hoch, Punkt 6 zu schwer, ohne Handlung: dasselbe Denied', async () => {
    await setup();
    activate(1, 2, 5, 6);
    const robber = join('robber');
    run(2);
    giveLoot(robber, 6, 20, 20);
    // Inaktiver Punkt 3, mitten in seiner Zone.
    placeAt(robber, 3);
    expect(extract(robber, 3)).toBe(ActionError.Denied);
    // Aktiver Punkt 1, aber der Spieler steht an Punkt 3.
    expect(extract(robber, 1)).toBe(ActionError.Denied);
    // Knapp außerhalb des Radius.
    placeAt(robber, 1, point(1).radius + 0.2);
    expect(extract(robber, 1)).toBe(ActionError.Denied);
    // Punkt 5 liegt auf einem Dach: darunter am Boden ist zu tief (senkrecht höchstens 3 m).
    place(robber, point(5).center[0], point(5).center[2], 0);
    expect(extract(robber, 5)).toBe(ActionError.Denied);
    // Punkt 6 nimmt höchstens 10 kg und 30 l: 12 kg sind zu viel.
    placeAt(robber, 6);
    expect(extract(robber, 6)).toBe(ActionError.Denied);
    // Aus der Welt genommen (z. B. im Versteck): kann nicht handeln.
    placeAt(robber, 1);
    const movement = h.system<MovementApi>('movement');
    movement.detach(robber.player, robber.player.state);
    expect(extract(robber, 1)).toBe(ActionError.Denied);
    movement.attach(robber.player, robber.player.state, 0);
    // Und richtig: Start.
    expect(extract(robber, 1)).toBe(ACTION_OK);
    expect(robber.player.comp.extract).toMatchObject({ point: 1, phase: ExtractPhase.Running });
    // Eine Extraction pro Spieler.
    expect(extract(robber, 1)).toBe(ActionError.Busy);
  });

  it('Punkt 6 mit kleiner Beute, Rückstau im Ledger ergibt Unavailable', async () => {
    await setup();
    activate(1, 2, 3, 6);
    const robber = join('robber');
    run(2);
    giveLoot(robber, 5, 20, 20);
    placeAt(robber, 6);
    const healthy = vi.spyOn(h.world.ledger, 'healthy').mockReturnValue(false);
    expect(extract(robber, 6)).toBe(ActionError.Unavailable);
    healthy.mockRestore();
    expect(extract(robber, 6)).toBe(ACTION_OK);
  });

  it('Self.Extract nennt die 4 aktiven Punkte nur, solange der Spieler Beute trägt', async () => {
    await setup();
    activate(2, 4, 5, 6);
    const robber = join('robber');
    const cop = join('cop', 'police');
    run(2);
    expect(robber.conn.lastSnapshot()!.self.extract.points).toEqual([]);
    giveLoot(robber, 1);
    run(1);
    const points = robber.conn.lastSnapshot()!.self.extract.points;
    expect(points.map((p) => p.id)).toEqual([2, 4, 5, 6]);
    expect(points.find((p) => p.id === 6)).toEqual({
      id: 6,
      x: quantizeMarker(point(6).center[0]),
      z: quantizeMarker(point(6).center[2]),
      radius: point(6).radius,
      flags: ExtractPointFlag.FootOnly | ExtractPointFlag.SmallOnly,
    });
    expect(cop.conn.lastSnapshot()!.self.extract.points).toEqual([]);
    act(robber, ActionKind.DropLoot);
    run(1);
    expect(robber.conn.lastSnapshot()!.self.extract.points).toEqual([]);
  });
});

describe('Lauf und Buchung (docs/design/M4.md 4.8)', () => {
  it('20 s in der Zone, dann extract gebucht, Beute im Schließfach, Status Extracted', async () => {
    await setup();
    activate(1, 2, 3, 4);
    const robber = join('robber');
    run(2);
    const ids = giveLoot(robber, 3);
    placeAt(robber, 1);
    const setStatus = vi.spyOn(h.system<LifecycleSystem>('lifecycle'), 'setStatus');
    vi.spyOn(h.world.ledger, 'submit');
    expect(extract(robber, 1)).toBe(ACTION_OK);
    // Bewegung in der Zone bricht nicht ab.
    run(300);
    placeAt(robber, 1, 2);
    run(299);
    expect(robber.player.comp.extract.phase).toBe(ExtractPhase.Running);
    expect(submitted('extract')).toEqual([]);
    run(1);
    // Abgelaufen: Beute gesperrt, Buchung steht aus.
    expect(robber.player.comp.extract.phase).toBe(ExtractPhase.Booking);
    expect(loot.carried(robber.player).locked).toBe(true);
    expect(submitted('extract')).toMatchObject([{ kind: 'extract', itemIds: ids }]);
    run(1);
    expect(robber.player.comp.extract.phase).toBe(ExtractPhase.None);
    expect(loot.carried(robber.player).items).toBe(0);
    for (const id of ids) expect(h.ledger!.itemState(id)?.state).toBe('locker');
    expect(robber.player.detached).toBe(true);
    expect(setStatus).toHaveBeenCalledWith(
      robber.player,
      PlayerStatus.Extracted,
      ROUND.reentryTicks,
    );
    expect(robber.player.comp.life.status).toBe(PlayerStatus.Extracted);
    run(1);
    expect(eventsOf<PayoutEvent>(robber.conn, EventType.Payout)).toEqual([
      {
        type: EventType.Payout,
        reason: PayoutReason.Extraction,
        cash: 0,
        rep: 15,
        rank: 0,
        flags: 0,
      },
    ]);
    expect(eventsOf<BookingEvent>(robber.conn, EventType.Booking)).toEqual([
      { type: EventType.Booking, op: BookingOp.Extract, code: BookingCode.Pending },
      { type: EventType.Booking, op: BookingOp.Extract, code: BookingCode.Booked },
    ]);
    expect(h.telemetry.events.filter((e) => e.type === 'loot_run').at(-1)).toMatchObject({
      end: 'extracted',
      items: 3,
    });
  });

  it('40 s ab Heat 4, auch wenn die Stufe erst während des Laufs steigt', async () => {
    await setup();
    activate(1, 2, 3, 4);
    const robber = join('robber');
    run(2);
    giveLoot(robber, 1);
    placeAt(robber, 1);
    const level = { value: 0 };
    vi.spyOn(h.system<HeatApi>('heat'), 'heatOf').mockImplementation(() => level.value);
    expect(extract(robber, 1)).toBe(ACTION_OK);
    run(500);
    level.value = 4;
    run(200);
    expect(robber.player.comp.extract.phase).toBe(ExtractPhase.Running);
    run(499);
    expect(robber.player.comp.extract.phase).toBe(ExtractPhase.Running);
    run(1);
    expect(robber.player.comp.extract.phase).toBe(ExtractPhase.Booking);
  });

  it('Verlassen der Zone und Betäubung brechen ab, der nächste Start beginnt bei 0', async () => {
    await setup();
    activate(1, 2, 3, 4);
    const robber = join('robber');
    run(2);
    giveLoot(robber, 1);
    placeAt(robber, 1);
    expect(extract(robber, 1)).toBe(ACTION_OK);
    run(400);
    placeAt(robber, 1, point(1).radius + 1);
    run(1);
    expect(robber.player.comp.extract).toMatchObject({ phase: ExtractPhase.None, progress: 0 });
    placeAt(robber, 1);
    expect(extract(robber, 1)).toBe(ACTION_OK);
    run(100);
    expect(robber.player.comp.extract.progress).toBe(100);
    h.system<LifecycleSystem>('lifecycle').stun(robber.player, 60);
    run(1);
    expect(robber.player.comp.extract.phase).toBe(ExtractPhase.None);
  });

  it('kein Verschwinden mit frischer Wirkung: frühestens 90 Ticks nach der letzten', async () => {
    await setup();
    activate(1, 2, 3, 4);
    const robber = join('robber');
    run(2);
    giveLoot(robber, 1);
    placeAt(robber, 1);
    expect(extract(robber, 1)).toBe(ACTION_OK);
    run(590);
    // Schuss kurz vor Ablauf: Die Wirkung zählt, die Extraction läuft weiter.
    h.system<InteractSystem>('interact').markEffect(robber.player);
    const shotAt = h.world.tick;
    run(89);
    expect(robber.player.comp.extract.phase).toBe(ExtractPhase.Running);
    run(1);
    expect(h.world.tick - shotAt).toBe(90);
    expect(robber.player.comp.extract.phase).toBe(ExtractPhase.Booking);
  });

  it('Meldung an dispatch nur bei Heat ≥ 1, pro Punkt höchstens alle 1.800 Ticks', async () => {
    await setup();
    activate(1, 2, 3, 4);
    const robber = join('robber');
    run(2);
    giveLoot(robber, 1);
    const level = { value: 0 };
    vi.spyOn(h.system<HeatApi>('heat'), 'heatOf').mockImplementation(() => level.value);
    const report = vi.spyOn(h.system<DispatchApi>('dispatch'), 'reportExtraction');
    placeAt(robber, 1);
    expect(extract(robber, 1)).toBe(ACTION_OK);
    expect(report).not.toHaveBeenCalled();
    const restart = (id: number): void => {
      placeAt(robber, id, 50);
      run(1);
      placeAt(robber, id);
      expect(extract(robber, id)).toBe(ACTION_OK);
    };
    level.value = 1;
    restart(1);
    expect(report).toHaveBeenCalledTimes(1);
    expect(report).toHaveBeenLastCalledWith(robber.player, 1);
    // Antäuschen am selben Punkt: keine zweite Meldung innerhalb von 60 s.
    restart(1);
    expect(report).toHaveBeenCalledTimes(1);
    // Ein anderer Punkt wird gemeldet.
    restart(2);
    expect(report).toHaveBeenCalledTimes(2);
    expect(report).toHaveBeenLastCalledWith(robber.player, 2);
    // Abbrechen, sonst extrahiert er an Punkt 2. Nach 60 s darf Punkt 1 wieder gemeldet werden.
    placeAt(robber, 2, 50);
    run(1800);
    restart(1);
    expect(report).toHaveBeenCalledTimes(3);
  });

  it('ausstehend kann nicht handeln: Take, DropLoot und Extract sind Busy, die Beute gesperrt', async () => {
    await setup();
    activate(1, 2, 3, 4);
    const robber = join('robber');
    run(2);
    giveLoot(robber, 2);
    placeAt(robber, 1);
    expect(extract(robber, 1)).toBe(ACTION_OK);
    // Langsame Datenbank: Die Buchung extract bleibt über viele Ticks offen.
    const pump = vi.spyOn(h.shard, 'pumpLedger').mockImplementation(() => undefined);
    run(600);
    expect(robber.player.comp.extract.phase).toBe(ExtractPhase.Booking);
    expect(extraction.isBooking(robber.player)).toBe(true);
    expect(act(robber, ActionKind.Take, LOOP_SERVER.crimeTargets[0]!.id, 0)).toBe(ActionError.Busy);
    expect(act(robber, ActionKind.DropLoot)).toBe(ActionError.Busy);
    run(30);
    expect(act(robber, ActionKind.Extract, 1)).toBe(ActionError.Busy);
    run(1);
    expect(robber.conn.lastSnapshot()!.self.carry.flags & CarryFlag.Locked).toBe(CarryFlag.Locked);
    expect(robber.player.comp.extract.phase).toBe(ExtractPhase.Booking);
    // Rundenende während der Buchung: Gesperrte Beute bleibt, die Buchung kommt noch an.
    loot.forfeitAll();
    expect(loot.carried(robber.player).items).toBe(2);
    pump.mockRestore();
    run(2);
    expect(loot.carried(robber.player).items).toBe(0);
    expect(extraction.isBooking(robber.player)).toBe(false);
    expect(eventsOf<BookingEvent>(robber.conn, EventType.Booking).at(-1)).toMatchObject({
      op: BookingOp.Extract,
      code: BookingCode.Booked,
    });
  });

  it('Konflikt: Sind die Items nicht mehr im Umlauf, übernimmt der Shard den Stand der Datenbank', async () => {
    await setup();
    activate(1, 2, 3, 4);
    const robber = join('robber');
    run(2);
    const ids = giveLoot(robber, 1);
    placeAt(robber, 1);
    expect(extract(robber, 1)).toBe(ACTION_OK);
    run(599);
    // Ein anderer Ausgang war schneller (z. B. Sicherstellung): Das Item ist fort.
    h.ledger!.execSync('test:void', {
      kind: 'voidItems',
      roundId: h.roundId,
      itemIds: ids,
      reason: 'other',
    });
    run(1);
    expect(robber.player.comp.extract.phase).toBe(ExtractPhase.Booking);
    run(2);
    expect(robber.player.comp.extract.phase).toBe(ExtractPhase.None);
    expect(loot.carried(robber.player).items).toBe(0);
    expect(robber.player.detached).toBe(false);
    expect(eventsOf<BookingEvent>(robber.conn, EventType.Booking).at(-1)).toMatchObject({
      code: BookingCode.Rejected,
    });
    expect(eventsOf<PayoutEvent>(robber.conn, EventType.Payout)).toEqual([]);
  });

  it('activity 9 nur für das eigene Team', async () => {
    await setup();
    activate(1, 2, 3, 4);
    const robber = join('robber', 'crew', 4);
    const mate = join('mate', 'crew', 4);
    const stranger = join('stranger', 'crew', 8);
    const cop = join('cop', 'police');
    run(2);
    giveLoot(robber, 1);
    placeAt(robber, 1);
    expect(extract(robber, 1)).toBe(ACTION_OK);
    run(10);
    const view = (viewer: Actor): EntityView => {
      const out = { activity: Activity.None, activityTicks: 0 } as EntityView;
      extraction.writeEntity(viewer.player, robber.player, out);
      return out;
    };
    expect(view(mate).activity).toBe(Activity.Extract);
    expect(view(mate).activityTicks).toBe(590);
    expect(view(stranger).activity).toBe(Activity.None);
    expect(view(cop).activity).toBe(Activity.None);
  });
});

describe('Seit M5: Extract im Fahrzeug (docs/design/M5.md 4.10)', () => {
  /** Ein Fahrzeug mitten in der Zone, die Figur auf seat (die Zone prüft die Figur). */
  function ride(actor: Actor, id: number, seat: number): Vehicle {
    const p = point(id);
    const vehicles = h.system<VehiclesSystem>('vehicles');
    const vehicle = vehicles.spawn(
      1,
      { x: p.center[0], y: p.center[1], z: p.center[2] },
      0,
      'owned',
    );
    expect(vehicle).toBeDefined();
    expect(vehicles.board(actor.player, vehicle!, seat)).toBe(true);
    return vehicle!;
  }

  it('geht als Mitfahrer: Buchung extract mit der getragenen Beute, nach dem Commit ausgestiegen', async () => {
    await setup();
    activate(1, 2, 3, 4);
    const robber = join('robber');
    run(2);
    const ids = giveLoot(robber, 2);
    placeAt(robber, 1, 8);
    const vehicle = ride(robber, 1, 1);
    run(2);
    expect(robber.player.mount).toMatchObject({ vehicle: vehicle.id, seat: 1 });
    vi.spyOn(h.world.ledger, 'submit');
    expect(extract(robber, 1)).toBe(ACTION_OK);
    // Das Fahrzeug ist kein Diebesgut: Es bleibt, nur die Figur geht.
    expect(robber.player.comp.extract.vehicle ?? 0).toBe(0);
    run(600);
    expect(submitted('extract')).toMatchObject([{ kind: 'extract', itemIds: ids }]);
    run(2);
    expect(robber.player.mount).toBeNull();
    expect(robber.player.comp.life.status).toBe(PlayerStatus.Extracted);
    expect(h.world.vehicles.get(vehicle.id)).toBe(vehicle);
    expect(vehicle.seats.every((id) => id === 0)).toBe(true);
  });

  it('Punkt 6 (footOnly) lehnt Insassen ab, zu Fuß an derselben Stelle angenommen', async () => {
    await setup();
    activate(1, 2, 3, 6);
    expect(point(6).footOnly).toBe(true);
    const robber = join('robber');
    run(2);
    giveLoot(robber, 2, 20, 20);
    placeAt(robber, 6, 8);
    ride(robber, 6, 0);
    run(2);
    expect(extract(robber, 6)).toBe(ActionError.Denied);
    h.system<VehiclesSystem>('vehicles').eject(robber.player, 'leave');
    run(2);
    placeAt(robber, 6);
    expect(extract(robber, 6)).toBe(ACTION_OK);
  });

  it('wer während des Laufs an Punkt 6 einsteigt, bricht ab', async () => {
    await setup();
    activate(1, 2, 3, 6);
    const robber = join('robber');
    run(2);
    giveLoot(robber, 2, 20, 20);
    placeAt(robber, 6);
    vi.spyOn(h.world.ledger, 'submit');
    expect(extract(robber, 6)).toBe(ACTION_OK);
    run(30);
    expect(robber.player.comp.extract.phase).toBe(ExtractPhase.Running);
    ride(robber, 6, 0);
    run(2);
    expect(robber.player.comp.extract.phase).toBe(ExtractPhase.None);
    run(700);
    expect(submitted('extract')).toEqual([]);
  });

  it('die echten 6 Punkte aus Kapitel 5: Punkt 6 nur zu Fuß und nur kleine Beute', () => {
    const points = PORTSOLANO_SERVER.extractionPoints;
    expect(points.map((p) => p.id)).toEqual([1, 2, 3, 4, 5, 6]);
    for (const p of points.slice(0, 5))
      expect(p).toMatchObject({ footOnly: false, smallOnly: false });
    expect(points[5]).toMatchObject({ footOnly: true, smallOnly: true });
  });
});
