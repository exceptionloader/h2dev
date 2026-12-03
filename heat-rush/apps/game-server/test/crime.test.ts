/**
 * Delikte (docs/design/M4.md 4.6): der Zustandsautomat Ready -> Breaking -> Opening -> Open ->
 * Empty -> Ready mit seinen Zeiten, der Alarm, die Buchung openCrime und jeder ungültige
 * Übergang aus Abschnitt 7 "Aufbrechen".
 */
import { LOOP_LEVEL } from '@heatrush/content';
import {
  ActionError,
  ActionKind,
  Activity,
  BookingCode,
  BookingOp,
  Button,
  CrimeKind,
  CrimeTargetPhase,
  CrimeTargetType,
  EventType,
  SoundKind,
  unpackCrimeTargetState,
  type ActionResultMessage,
  type BookingEvent,
  type ContentsEvent,
  type InputMessage,
} from '@heatrush/protocol';
import type { ShardOp } from '@heatrush/ledger';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  LOOP_SERVER,
  type CrimeTargetDef,
  type CrimeTypeDef,
  type LoopServerLevelDef,
} from '../src/content/loop.server';
import type { Vec3 } from '@heatrush/sim';
import type { DispatchApi, HeatApi, RoundApi, SoundSystem } from '../src/systems/api';
import type { CrimeSystem } from '../src/systems/crime';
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
let crime: CrimeSystem;

afterEach(() => h?.dispose());

function targetOf(type: CrimeTargetType): CrimeTargetDef {
  const found = LOOP_SERVER.crimeTargets.find((target) => target.type === type);
  if (!found) throw new Error(`Kein Ziel der Art ${type}`);
  return found;
}

const KIOSK = targetOf(CrimeTargetType.Kiosk);
const GAS = targetOf(CrimeTargetType.GasStation);
const ATM = targetOf(CrimeTargetType.Atm);

/** Standort vor dem Ziel: vor der Theke (Norden) oder vor dem Automaten (Westen). */
function spotFor(target: CrimeTargetDef): { x: number; z: number } {
  const [x, , z] = target.position;
  return target.type === CrimeTargetType.Atm ? { x: x - 1, z } : { x, z: z + 1 };
}

/**
 * Kioskviertel ohne Kameras: Eine Kamera hebt die Heat beim Aufbrechen selbst (heat, M4-D). Hier
 * geht es nur um den Alarm des Ziels.
 */
const QUIET: LoopServerLevelDef = { ...LOOP_SERVER, cameras: [] };

/** Kioskviertel mit allen Delikt-Zielen im PVS. Jeder sieht jeden. */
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
  crime = h.system<CrimeSystem>('crime');
}

/** Kioskviertel mit geänderten Regeln einer Ziel-Art (kurze Zeiten, fester stiller Alarm). */
function withRules(type: CrimeTargetType, rules: Partial<CrimeTypeDef>): LoopServerLevelDef {
  return {
    ...QUIET,
    crimeTypes: { ...QUIET.crimeTypes, [type]: { ...QUIET.crimeTypes[type], ...rules } },
  };
}

function join(uid: string, side: 'crew' | 'police' = 'crew'): Actor {
  const conn = h.join(uid, uid, { side });
  const actor = { conn, player: h.player(uid) };
  actors.push(actor);
  return actor;
}

function place(actor: Actor, at: { x: number; z: number }): void {
  actor.player.state = { x: at.x, y: 0.05, z: at.z, vx: 0, vy: 0, vz: 0, flags: 0 };
}

/** Jede verbundene Figur schickt pro Tick genau eine Eingabe: die aus plan oder eine ohne Tasten. */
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

const use = (target: CrimeTargetDef): Fields => ({ buttons: Button.Interact, target: target.id });

function phaseOf(target: CrimeTargetDef): CrimeTargetPhase {
  return unpackCrimeTargetState(crime.stateOf(target.id)!).phase;
}

function alarmOf(target: CrimeTargetDef): boolean {
  return unpackCrimeTargetState(crime.stateOf(target.id)!).alarm;
}

function eventsOf<T extends { type: number }>(conn: FakeConnection, type: T['type']): T[] {
  return conn
    .events()
    .flatMap((message) => message.events)
    .filter((event): event is never => event.type === type) as T[];
}

function results(conn: FakeConnection): ActionResultMessage[] {
  return conn.sent.filter((m): m is ActionResultMessage => m.type === 'actionResult');
}

function submitted(kind: ShardOp['kind']): ShardOp[] {
  const spy = vi.mocked(h.world.ledger.submit);
  return spy.mock.calls.map((call) => call[1]).filter((op) => op.kind === kind);
}

function heatOf(actor: Actor): number {
  return h.system<HeatApi>('heat').heatOf(actor.player);
}

/** Gibt dem Konto im MemoryLedger Brecheisen und Ladungen (gekauft wird außerhalb der Stadt). */
function giveCharges(actor: Actor, charges: number): void {
  const account = h.system<RoundApi>('round').accountOf(actor.player)!;
  const inventory = (h.ledger as unknown as { inventoryQty: Map<string, number> }).inventoryQty;
  inventory.set(`${account}:tool.prybar`, 1);
  inventory.set(`${account}:tool.prybar.charge`, charges);
  crime.setGear(actor.player, true, charges);
}

/** Bricht das Ziel ganz auf und wartet den Commit von openCrime ab. */
function breakOpen(actor: Actor, target: CrimeTargetDef): void {
  const ticks = LOOP_SERVER.crimeTypes[target.type].breakTicks;
  run(ticks, [actor, use(target)]);
  run(2);
}

describe('Aufbrechen: Zeiten, Alarm und Buchung (docs/design/M4.md 4.6)', () => {
  it('Kiosk: 240 Ticks, Alarm 90 Ticks nach Beginn, erst nach dem Commit offen', async () => {
    await setup();
    const robber = join('robber');
    place(robber, spotFor(KIOSK));
    run(2);
    const report = vi.spyOn(h.system<DispatchApi>('dispatch'), 'report');
    run(1, [robber, use(KIOSK)]);
    expect(robber.player.comp.interact.activity).toBe(Activity.Break);
    expect(phaseOf(KIOSK)).toBe(CrimeTargetPhase.Breaking);
    // Bis Tick 89 nach dem Beginn bleibt alles still.
    run(89, [robber, use(KIOSK)]);
    expect(alarmOf(KIOSK)).toBe(false);
    expect(heatOf(robber)).toBe(0);
    expect(report).not.toHaveBeenCalled();
    run(1, [robber, use(KIOSK)]);
    expect(alarmOf(KIOSK)).toBe(true);
    expect(heatOf(robber)).toBe(1);
    expect(report).toHaveBeenCalledWith(CrimeKind.Kiosk, h.world.objects.get(KIOSK.id)!.position, [
      robber.player,
    ]);
    // Der Alarm meldet den Ort des Ziels, nie die Position des Täters.
    vi.spyOn(h.world.ledger, 'submit');
    run(148, [robber, use(KIOSK)]);
    expect(submitted('openCrime')).toEqual([]);
    run(1, [robber, use(KIOSK)]);
    // Abgelaufen: Die Buchung steht aus, der Client sieht weiter "wird aufgebrochen".
    expect(submitted('openCrime')).toMatchObject([
      { kind: 'openCrime', crime: CrimeKind.Kiosk, targetKey: KIOSK.key, reported: true },
    ]);
    expect(phaseOf(KIOSK)).toBe(CrimeTargetPhase.Breaking);
    expect(eventsOf<ContentsEvent>(robber.conn, EventType.Contents)).toEqual([]);
    run(1);
    expect(phaseOf(KIOSK)).toBe(CrimeTargetPhase.Open);
    const contents = eventsOf<ContentsEvent>(robber.conn, EventType.Contents);
    expect(contents).toHaveLength(1);
    expect(contents[0]!.object).toBe(KIOSK.id);
    expect(contents[0]!.items.length).toBeGreaterThanOrEqual(2);
    expect(contents[0]!.items.length).toBeLessThanOrEqual(4);
    for (const item of contents[0]!.items) expect([9, 10, 11]).toContain(item);
    expect(eventsOf<BookingEvent>(robber.conn, EventType.Booking)).toEqual([
      { type: EventType.Booking, op: BookingOp.Break, code: BookingCode.Pending },
      { type: EventType.Booking, op: BookingOp.Break, code: BookingCode.Booked },
    ]);
  });

  it('Tankstelle: Alarm schon bei Beginn, Heat 2, 900 Ticks Alarm-Bit, ein Ton pro Sekunde', async () => {
    await setup();
    const robber = join('robber');
    place(robber, spotFor(GAS));
    const noise = vi.spyOn(
      h.system<SoundSystem & { noiseAt(id: number, at: Vec3, kind: SoundKind): void }>('sound'),
      'noiseAt',
    );
    run(2);
    run(1, [robber, use(GAS)]);
    expect(alarmOf(GAS)).toBe(true);
    expect(heatOf(robber)).toBe(2);
    run(359, [robber, use(GAS)]);
    run(1);
    expect(phaseOf(GAS)).toBe(CrimeTargetPhase.Open);
    // Das Alarm-Bit läuft 900 Ticks ab dem Alarm, auch nach dem Öffnen.
    run(900 - 361);
    expect(alarmOf(GAS)).toBe(true);
    run(1);
    expect(alarmOf(GAS)).toBe(false);
    // Hörbar: 900 Ticks lang ein Alarm-Ton pro Sekunde am Ort des Ziels, danach Ruhe.
    expect(noise).toHaveBeenCalledTimes(30);
    expect(noise).toHaveBeenLastCalledWith(GAS.id, expect.anything(), SoundKind.Alarm);
    run(300);
    expect(noise).toHaveBeenCalledTimes(30);
  });

  it('Geldautomat: zieht in derselben Buchung genau eine Ladung ab, stiller Alarm ohne Bit', async () => {
    await setup({ content: withRules(CrimeTargetType.Atm, { silentAlarmPct: 100 }) });
    const robber = join('robber');
    place(robber, spotFor(ATM));
    run(2);
    giveCharges(robber, 2);
    vi.spyOn(h.world.ledger, 'submit');
    breakOpen(robber, ATM);
    expect(submitted('openCrime')).toMatchObject([{ useCharge: true, crime: CrimeKind.Atm }]);
    expect(phaseOf(ATM)).toBe(CrimeTargetPhase.Open);
    expect(robber.player.comp.gear.charges).toBe(1);
    const account = h.system<RoundApi>('round').accountOf(robber.player)!;
    expect(h.ledger!.inventorySheet().get(`${account}:tool.prybar.charge`)).toBe(1);
    // Still: gemeldet und gesucht, aber ohne Alarm-Bit und ohne Ton.
    expect(heatOf(robber)).toBe(1);
    expect(alarmOf(ATM)).toBe(false);
  });

  it('Geldautomat: Der stille Alarm kann ausbleiben', async () => {
    await setup({ content: withRules(CrimeTargetType.Atm, { silentAlarmPct: 0 }) });
    const robber = join('robber');
    place(robber, spotFor(ATM));
    run(2);
    giveCharges(robber, 1);
    breakOpen(robber, ATM);
    expect(phaseOf(ATM)).toBe(CrimeTargetPhase.Open);
    expect(heatOf(robber)).toBe(0);
  });

  it('wer ein offenes Ziel anwählt, bekommt Contents, ohne es neu aufzubrechen', async () => {
    await setup();
    const robber = join('robber');
    const later = join('later');
    place(robber, spotFor(KIOSK));
    place(later, { x: spotFor(KIOSK).x + 0.8, z: spotFor(KIOSK).z });
    run(2);
    breakOpen(robber, KIOSK);
    vi.spyOn(h.world.ledger, 'submit');
    run(1, [later, use(KIOSK)]);
    const contents = eventsOf<ContentsEvent>(later.conn, EventType.Contents);
    expect(contents).toEqual(eventsOf<ContentsEvent>(robber.conn, EventType.Contents));
    expect(submitted('openCrime')).toEqual([]);
    expect(phaseOf(KIOSK)).toBe(CrimeTargetPhase.Open);
  });

  it('Open endet nach openTicks, Empty wird nach der Nachfüllzeit wieder Ready', async () => {
    await setup({
      content: withRules(CrimeTargetType.Kiosk, { restockTicks: 400 }),
      limits: { crime: { openTicks: 100 } },
    });
    const robber = join('robber');
    place(robber, spotFor(KIOSK));
    run(2);
    breakOpen(robber, KIOSK);
    expect(phaseOf(KIOSK)).toBe(CrimeTargetPhase.Open);
    // breakOpen endet einen Tick nach dem Commit.
    run(98);
    expect(phaseOf(KIOSK)).toBe(CrimeTargetPhase.Open);
    run(1);
    expect(phaseOf(KIOSK)).toBe(CrimeTargetPhase.Empty);
    run(299);
    expect(phaseOf(KIOSK)).toBe(CrimeTargetPhase.Empty);
    run(1);
    expect(phaseOf(KIOSK)).toBe(CrimeTargetPhase.Ready);
  });

  it('wer nach dem Alarm nimmt, ist sofort gemeldet', async () => {
    await setup();
    const robber = join('robber');
    const helper = join('helper');
    place(robber, spotFor(KIOSK));
    place(helper, { x: spotFor(KIOSK).x + 0.8, z: spotFor(KIOSK).z });
    run(2);
    breakOpen(robber, KIOSK);
    expect(heatOf(helper)).toBe(0);
    const report = vi.spyOn(h.system<DispatchApi>('dispatch'), 'report');
    const id = h.action(helper.conn, { kind: ActionKind.Take, a: KIOSK.id, b: 0 });
    expect(results(helper.conn).find((r) => r.requestId === id)?.code).toBe(0);
    run(40);
    expect(heatOf(helper)).toBe(1);
    expect(report).toHaveBeenCalledWith(CrimeKind.Kiosk, expect.anything(), [helper.player]);
  });
});

describe('Aufbrechen: jeder ungültige Übergang (Abschnitt 7 "Aufbrechen")', () => {
  it('Abbruch vor dem Ende kostet nichts und bringt nichts: kein openCrime, kein Alarm', async () => {
    await setup();
    const robber = join('robber');
    place(robber, spotFor(KIOSK));
    run(2);
    vi.spyOn(h.world.ledger, 'submit');
    // Loslassen nach 80 Ticks: vor dem verzögerten Alarm.
    run(80, [robber, use(KIOSK)]);
    run(1);
    expect(phaseOf(KIOSK)).toBe(CrimeTargetPhase.Ready);
    run(30);
    expect(alarmOf(KIOSK)).toBe(false);
    expect(heatOf(robber)).toBe(0);
    // Bewegung bricht ab: neu ansetzen, nach 100 Ticks 1 m weg.
    run(100, [robber, use(KIOSK)]);
    place(robber, { x: spotFor(KIOSK).x + 1, z: spotFor(KIOSK).z });
    run(1, [robber, use(KIOSK)]);
    expect(phaseOf(KIOSK)).toBe(CrimeTargetPhase.Ready);
    expect(robber.player.comp.interact.activity).toBe(Activity.None);
    expect(submitted('openCrime')).toEqual([]);
  });

  it('Geldautomat: Abbruch kurz vor Schluss lässt die Ladung, wiederholt bleibt es bei einer', async () => {
    await setup();
    const robber = join('robber');
    place(robber, spotFor(ATM));
    run(2);
    giveCharges(robber, 1);
    vi.spyOn(h.world.ledger, 'submit');
    for (let attempt = 0; attempt < 3; attempt++) {
      run(599, [robber, use(ATM)]);
      run(1);
      expect(phaseOf(ATM)).toBe(CrimeTargetPhase.Ready);
    }
    expect(submitted('openCrime')).toEqual([]);
    const account = h.system<RoundApi>('round').accountOf(robber.player)!;
    expect(h.ledger!.inventorySheet().get(`${account}:tool.prybar.charge`)).toBe(1);
    breakOpen(robber, ATM);
    expect(phaseOf(ATM)).toBe(CrimeTargetPhase.Open);
    expect(h.ledger!.inventorySheet().get(`${account}:tool.prybar.charge`)).toBeUndefined();
  });

  it('Geldautomat ohne Ladung: Die Buchung lehnt ab, das Ziel ist wieder bereit', async () => {
    await setup();
    const robber = join('robber');
    place(robber, spotFor(ATM));
    run(2);
    // Seit dem Beitritt kennt der Shard den Stand aus enter (keine Ladung). Die Kopie im Shard ist
    // hier veraltet (1 Ladung), das Ledger kennt keine: Es entscheidet.
    crime.setGear(robber.player, true, 1);
    breakOpen(robber, ATM);
    expect(phaseOf(ATM)).toBe(CrimeTargetPhase.Ready);
    expect(eventsOf<BookingEvent>(robber.conn, EventType.Booking).at(-1)).toEqual({
      type: EventType.Booking,
      op: BookingOp.Break,
      code: BookingCode.Rejected,
    });
    expect(eventsOf<ContentsEvent>(robber.conn, EventType.Contents)).toEqual([]);
    // Danach beginnt kein zweiter Versuch mehr: Kaufen geht nur außerhalb der Stadt.
    const denied = h.world.stats.get('interact_denied_state');
    run(1);
    run(5, [robber, use(ATM)]);
    expect(robber.player.comp.interact.activity).toBe(Activity.None);
    expect(h.world.stats.get('interact_denied_state')).toBe(denied + 1);
  });

  it('ein Bearbeiter pro Ziel: zwei im selben Tick, ein dritter später', async () => {
    await setup();
    const a = join('a');
    const b = join('b');
    const c = join('c');
    const spot = spotFor(KIOSK);
    place(a, spot);
    place(b, { x: spot.x + 0.8, z: spot.z });
    place(c, { x: spot.x - 0.8, z: spot.z });
    run(2);
    run(1, [a, use(KIOSK)], [b, use(KIOSK)]);
    const breaking = [a, b].filter((x) => x.player.comp.interact.activity === Activity.Break);
    expect(breaking).toHaveLength(1);
    const busy = h.world.stats.get('interact_denied_busy');
    run(5, [a, use(KIOSK)], [b, use(KIOSK)], [c, use(KIOSK)]);
    expect(c.player.comp.interact.activity).toBe(Activity.None);
    expect(h.world.stats.get('interact_denied_busy')).toBeGreaterThan(busy);
    vi.spyOn(h.world.ledger, 'submit');
    run(240, [a, use(KIOSK)], [b, use(KIOSK)], [c, use(KIOSK)]);
    expect(submitted('openCrime')).toHaveLength(1);
  });

  it('Polizei bricht nicht auf, Take vor dem Öffnen und während der Buchung ist Denied', async () => {
    await setup();
    const cop = join('cop', 'police');
    const robber = join('robber');
    place(cop, spotFor(KIOSK));
    place(robber, { x: spotFor(KIOSK).x + 0.8, z: spotFor(KIOSK).z });
    run(2);
    run(5, [cop, use(KIOSK)]);
    expect(phaseOf(KIOSK)).toBe(CrimeTargetPhase.Ready);
    // Ready: nichts zu nehmen.
    const take = (): number => {
      const id = h.action(robber.conn, { kind: ActionKind.Take, a: KIOSK.id, b: 0 });
      return results(robber.conn).find((r) => r.requestId === id)!.code;
    };
    expect(take()).toBe(ActionError.Denied);
    // Breaking: nichts zu nehmen, und der Bearbeiter selbst ist beschäftigt.
    run(30, [robber, use(KIOSK)]);
    expect(take()).toBe(ActionError.Busy);
    run(30);
    // Opening (Buchung steht aus): Nach Ablauf zwischen zwei Ticks nehmen geht nicht.
    run(240, [robber, use(KIOSK)]);
    run(1);
    expect(phaseOf(KIOSK)).toBe(CrimeTargetPhase.Open);
    expect(take()).toBe(0);
  });

  it('Empty: weder aufbrechen noch nehmen bis zum Nachfüllen', async () => {
    await setup({
      content: withRules(CrimeTargetType.Kiosk, { restockTicks: 2000 }),
      limits: { crime: { openTicks: 10 } },
    });
    const robber = join('robber');
    place(robber, spotFor(KIOSK));
    run(2);
    breakOpen(robber, KIOSK);
    run(10);
    expect(phaseOf(KIOSK)).toBe(CrimeTargetPhase.Empty);
    vi.spyOn(h.world.ledger, 'submit');
    run(1);
    run(300, [robber, use(KIOSK)]);
    expect(phaseOf(KIOSK)).toBe(CrimeTargetPhase.Empty);
    const id = h.action(robber.conn, { kind: ActionKind.Take, a: KIOSK.id, b: 0 });
    expect(results(robber.conn).find((r) => r.requestId === id)?.code).toBe(ActionError.Denied);
    expect(submitted('openCrime')).toEqual([]);
    expect(submitted('mintLoot')).toEqual([]);
  });

  it('nach Rundenende beginnt kein Aufbrechen mehr', async () => {
    await setup({ round: { ticks: 60, joinUntilTick: 30, finalFromTick: 40 } });
    const robber = join('robber');
    place(robber, spotFor(KIOSK));
    run(70);
    run(10, [robber, use(KIOSK)]);
    expect(phaseOf(KIOSK)).toBe(CrimeTargetPhase.Ready);
  });
});
