import { GRAYBOX_LEVEL } from '@heatrush/content';
import {
  ACTION_OK,
  ActionKind,
  Button,
  CrimeKind,
  EventType,
  ExtractPhase,
  HELICOPTER_ID,
  IncidentState,
  KickReason,
  PayoutReason,
  PlayerStatus,
  SEEN_AGE_NONE,
  SoundKind,
  TICK_RATE,
  quantizeMarker,
  type ActionResultMessage,
  type IncidentEvent,
  type PayoutEvent,
  type SoundEvent,
} from '@heatrush/protocol';
import { dispatchSize, type Vec3 } from '@heatrush/sim';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { LOOP_SERVER, serverContentFor, type LoopServerLevelDef } from '../src/content/loop.server';
import type { CarrySummary, InterestSystem, LootApi, RoundApi } from '../src/systems/api';
import { CUFF_HOLD_TICKS } from '../src/systems/arrest';
import { DEFAULT_LIMITS } from '../src/limits';
import type { DispatchSystem } from '../src/systems/dispatch';
import type { CarriedItem, LootSystem } from '../src/systems/loot';
import type { VehiclesSystem } from '../src/systems/vehicles';
import {
  VisBit,
  WORLD_TARGET_SLOT_BASE,
  type HeatSystem,
  type LifecycleSystem,
  type LimitOverrides,
  type Player,
  type VisFrame,
} from '../src/index';
import type { WorldTargetHost, WorldTargetWriter } from '../src/visibility/world-targets';
import {
  createHarness,
  ScriptedVisibility,
  type FakeConnection,
  type Harness,
  type JoinOptions,
} from './helpers';

const harnesses: Harness[] = [];
afterEach(() => {
  for (const h of harnesses.splice(0)) h.dispose();
  vi.restoreAllMocks();
});

interface Member {
  conn: FakeConnection;
  player: Player;
}

interface Rig {
  h: Harness;
  vis: ScriptedVisibility;
  heat: HeatSystem;
  dispatch: DispatchSystem;
  conns: FakeConnection[];
  /**
   * Läuft count Ticks, jede Verbindung schickt in jedem Tick eine Eingabe (ohne fields: leer).
   */
  run(count: number, fields?: (conn: FakeConnection) => Parameters<Harness['input']>[1]): void;
  join(uid: string, side?: 'crew' | 'police', options?: JoinOptions): Member;
}

/** Graybox mit den sechs Extraction-Punkten des Kioskviertels (nur ihre Lage zählt hier). */
function grayboxWithPoints(): LoopServerLevelDef {
  return {
    ...serverContentFor(GRAYBOX_LEVEL.id, GRAYBOX_LEVEL.killY),
    crimeTargets: [],
    cameras: [],
    extractionPoints: LOOP_SERVER.extractionPoints,
    crimeTypes: LOOP_SERVER.crimeTypes,
    lootTypes: LOOP_SERVER.lootTypes,
  };
}

/**
 * ScriptedVisibility mit Welt-Zielen: interest vergibt dann Slots ab WORLD_TARGET_SLOT_BASE,
 * und rule entscheidet auch, wer den Hubschrauber übertragen bekommt.
 */
class WorldTargetVisibility extends ScriptedVisibility implements WorldTargetHost {
  private writer: WorldTargetWriter | null = null;

  setWorldTargetWriter(writer: WorldTargetWriter | null): void {
    this.writer = writer;
  }

  override submit(frame: VisFrame): void {
    this.writer?.writeWorldTargets(frame);
    super.submit(frame);
  }
}

async function rig(
  options: { limits?: LimitOverrides; content?: LoopServerLevelDef; vis?: ScriptedVisibility } = {},
): Promise<Rig> {
  const vis = options.vis ?? new ScriptedVisibility();
  const h = await createHarness({
    visibility: vis,
    ...(options.limits ? { limits: options.limits } : {}),
    ...(options.content ? { content: options.content } : {}),
  });
  harnesses.push(h);
  const conns: FakeConnection[] = [];
  return {
    h,
    vis,
    heat: h.system<HeatSystem>('heat'),
    dispatch: h.system<DispatchSystem>('dispatch'),
    conns,
    run(count, fields) {
      h.ticks(count, () => {
        for (const conn of conns) if (!conn.closed) h.input(conn, fields?.(conn) ?? {});
      });
    },
    join(uid, side = 'crew', options = {}) {
      const conn = enter(h, uid, { side, ...options });
      conns.push(conn);
      return { conn, player: h.player(uid) };
    },
  };
}

/**
 * Meldet an und wartet, bis die Figur in der Welt steht: Seit M4 entsteht sie erst nach dem
 * Commit der Buchung enter (docs/design/M4.md 4.1), also frühestens im nächsten Tick.
 */
function enter(h: Harness, uid: string, options: JoinOptions = {}): FakeConnection {
  const conn = h.join(uid, uid, options);
  for (let i = 0; i < 10 && conn.welcome() === undefined && !conn.closed; i++) h.ticks(1);
  if (conn.welcome() === undefined) throw new Error(`Beitritt von ${uid} kam nicht durch`);
  return conn;
}

function place(player: Player, x: number, z: number): void {
  player.state = { x, y: 0.05, z, vx: 0, vy: 0, vz: 0, flags: 0 };
}

function at(x: number, z: number): Vec3 {
  return { x, y: 0.05, z };
}

/** Alle Incident-Ereignisse, die diese Verbindung bekam. */
function incidents(conn: FakeConnection): IncidentEvent[] {
  return incidentTicks(conn).map((entry) => entry.event);
}

/** Wie incidents, mit dem Tick der Nachricht. */
function incidentTicks(conn: FakeConnection): { tick: number; event: IncidentEvent }[] {
  return conn
    .events()
    .flatMap((message) =>
      message.events
        .filter((event): event is IncidentEvent => event.type === EventType.Incident)
        .map((event) => ({ tick: message.tick, event })),
    );
}

function assignedTo(r: Rig, suspect: Player, cops: readonly Member[]): string[] {
  return cops.filter((cop) => r.dispatch.isAssigned(cop.player, suspect)).map((c) => c.player.uid);
}

/** Lässt loot für diese Figuren gemeldete Beute melden (Zustand der Beute gehört loot). */
function reportedLoot(h: Harness, carriers: Player[]): void {
  const loot = h.system<LootApi>('loot');
  const original = loot.carried.bind(loot);
  vi.spyOn(loot, 'carried').mockImplementation((player: Player): CarrySummary =>
    carriers.includes(player)
      ? { ...original(player), items: 1, reported: true }
      : original(player),
  );
}

let serial = 0;

/** Gebuchte, gemeldete Beute im Ledger des Harness, getragen wie loot sie hält. */
function carry(h: Harness, player: Player, count: number): string[] {
  const ledger = h.ledger!;
  const accountId = h.system<RoundApi>('round').accountOf(player)!;
  const crime = ledger.execSync(`dispatch-test:${++serial}`, {
    kind: 'openCrime',
    roundId: h.roundId,
    accountId,
    targetKey: `kiosk-${serial}`,
    crime: 1,
    tick: h.world.tick,
    reported: true,
    useCharge: false,
  });
  if (!crime.ok || crime.data.kind !== 'openCrime') throw new Error('openCrime');
  const items: CarriedItem[] = [];
  for (let i = 0; i < count; i++) {
    const minted = ledger.execSync(`dispatch-test:${++serial}`, {
      kind: 'mintLoot',
      roundId: h.roundId,
      crimeEventId: crime.data.crimeEventId,
      itemType: 12,
      category: 1,
      baseValue: 600,
    });
    if (!minted.ok || minted.data.kind !== 'mintLoot') throw new Error('mintLoot');
    const { itemId, value } = minted.data;
    items.push({ itemId, item: 12, value, weight: 5, volume: 5, reported: true });
  }
  const loot = h.system<LootSystem>('loot') as unknown as {
    add(player: Player, items: CarriedItem[]): void;
  };
  loot.add(player, items);
  return items.map((item) => item.itemId);
}

function payouts(conn: FakeConnection): PayoutEvent[] {
  return conn
    .events()
    .flatMap((message) => message.events)
    .filter((event): event is PayoutEvent => event.type === EventType.Payout);
}

describe('Einsatzzuteilung: Soll und Auswahl (Prompt Kapitel 6, docs/design/M4.md 4.5)', () => {
  it('Soll-Größen: Täter × 1,5, ab Heat 4 × 2, bei Heat 5 × 2,5, mindestens 2, die nächsten zuerst', async () => {
    const r = await rig();
    const cops: Member[] = [];
    for (let i = 0; i < 9; i++) cops.push(r.join(`c${i}`, 'police'));
    // Der Abstand zum Alarm wächst mit der Nummer: c0 steht am nächsten.
    cops.forEach((cop, i) => place(cop.player, -50 + 12 * i, 50));
    const a = r.join('a').player;
    const b = r.join('b').player;
    const c = r.join('c').player;
    for (const robber of [a, b, c]) place(robber, -52, 48);
    const alarm = at(-52, 48);

    r.heat.setHeat(a, 1);
    r.dispatch.report(CrimeKind.Kiosk, alarm, [a]);
    expect(assignedTo(r, a, cops)).toEqual(['c0', 'c1']);
    expect(dispatchSize(1, 1)).toBe(2);
    // Heat 4: n × 2 = 2. Heat 5: ceil(2,5) = 3.
    r.heat.setHeat(a, 4);
    expect(assignedTo(r, a, cops)).toHaveLength(2);
    r.heat.setHeat(a, 5);
    expect(assignedTo(r, a, cops)).toEqual(['c0', 'c1', 'c2']);
    // Ein weiterer Täter hängt sich an den Einsatz: 2 Täter bei Heat 5 = 5.
    r.heat.setHeat(b, 1);
    r.dispatch.report(CrimeKind.Kiosk, alarm, [a, b]);
    expect(r.dispatch.incidentOf(b)).toBe(r.dispatch.incidentOf(a));
    expect(assignedTo(r, a, cops)).toHaveLength(dispatchSize(2, 5));
    // Dritter Täter, gemeldet zusammen mit einem bekannten: derselbe Einsatz, 3 × 2,5 = 8.
    r.heat.setHeat(c, 1);
    r.dispatch.report(CrimeKind.GasStation, alarm, [c, a]);
    expect(assignedTo(r, a, cops)).toEqual(['c0', 'c1', 'c2', 'c3', 'c4', 'c5', 'c6', 'c7']);
    expect(dispatchSize(3, 5)).toBe(8);
    // Zugeteilt heißt: jeder bekommt genau ein New, wer frei bleibt, bekommt nichts.
    r.run(1);
    for (const cop of cops.slice(0, 8)) {
      expect(incidents(cop.conn).filter((e) => e.state === IncidentState.New)).toHaveLength(1);
    }
    expect(incidents(cops[8]!.conn)).toEqual([]);
  });

  it('teilt ein Team nur gemeinsam zu, das Soll darf dabei überschritten werden', async () => {
    const r = await rig();
    const solo = r.join('s0', 'police');
    const team = [1, 2, 3].map((i) => r.join(`p${i}`, 'police', { party: 7 }));
    const last = r.join('s4', 'police');
    place(solo.player, 10, -50);
    team.forEach((cop, i) => place(cop.player, 20 + i, -50));
    place(last.player, 50, -50);
    const cops = [solo, ...team, last];
    const a = r.join('a').player;
    place(a, 5, -50);
    r.heat.setHeat(a, 1);
    r.dispatch.report(CrimeKind.Kiosk, at(5, -50), [a]);
    // Soll 2: der nächste allein, dann das ganze Team aus drei.
    expect(assignedTo(r, a, cops)).toEqual(['s0', 'p1', 'p2', 'p3']);
    // Ein Polizist hat höchstens einen Einsatz: Für den zweiten bleibt nur der letzte freie.
    const b = r.join('b').player;
    place(b, -50, 50);
    r.heat.setHeat(b, 1);
    r.dispatch.report(CrimeKind.Atm, at(-50, 50), [b]);
    expect(assignedTo(r, b, cops)).toEqual(['s4']);
    expect(assignedTo(r, a, cops)).toEqual(['s0', 'p1', 'p2', 'p3']);
  });

  it('ersetzt einen ausgefallenen Zugeteilten spätestens nach 150 Ticks', async () => {
    const r = await rig();
    const cops = [0, 1, 2].map((i) => r.join(`c${i}`, 'police'));
    cops.forEach((cop, i) => place(cop.player, -40 + 30 * i, -40));
    const robber = r.join('r').player;
    place(robber, -45, -45);
    r.heat.setHeat(robber, 1);
    // Der dritte sieht den Täter nicht: Er rückt nur über die Neuberechnung nach.
    r.vis.set(cops[2]!.player, robber, VisBit.Potential);
    r.dispatch.report(CrimeKind.Kiosk, at(-45, -45), [robber]);
    expect(assignedTo(r, robber, cops)).toEqual(['c0', 'c1']);
    const life = r.h.system<LifecycleSystem>('lifecycle');
    life.breakProtection(cops[0]!.player);
    expect(life.setStatus(cops[0]!.player, PlayerStatus.Dead)).toBe(true);
    r.run(1);
    expect(assignedTo(r, robber, cops)).toEqual(['c1']);
    expect(incidents(cops[0]!.conn).map((e) => e.state)).toEqual([
      IncidentState.New,
      IncidentState.Ended,
    ]);
    r.run(r.h.world.limits.dispatch.reassignTicks);
    expect(assignedTo(r, robber, cops)).toEqual(['c1', 'c2']);
  });

  it('ein freier Polizist rückt nach 90 Ticks Sichtkontakt nach, solange das Soll fehlt', async () => {
    // Die Neuberechnung alle 150 Ticks ist abgeschaltet: Nur der Sichtkontakt kann zuteilen.
    const r = await rig({ limits: { dispatch: { reassignTicks: 1_000_000 } } });
    const first = r.join('c1', 'police');
    const robber = r.join('r').player;
    place(first.player, -40, -40);
    place(robber, -45, -45);
    r.heat.setHeat(robber, 1);
    r.dispatch.report(CrimeKind.Kiosk, at(-45, -45), [robber]);
    expect(r.dispatch.isAssigned(first.player, robber)).toBe(true);
    const second = r.join('c2', 'police');
    place(second.player, 40, 40);
    // Ohne echten Sichtkontakt (nur Vorhalt) zählt nichts.
    r.vis.set(second.player, robber, VisBit.Potential);
    r.run(300);
    expect(r.dispatch.isAssigned(second.player, robber)).toBe(false);
    r.vis.set(second.player, robber, VisBit.Potential | VisBit.Los);
    r.run(80);
    expect(r.dispatch.isAssigned(second.player, robber)).toBe(false);
    r.run(20);
    expect(r.dispatch.isAssigned(second.player, robber)).toBe(true);
    expect(incidents(second.conn).map((e) => e.state)).toEqual([IncidentState.New]);
    // Das Soll ist erreicht: Ein weiterer mit Sichtkontakt bleibt frei.
    const third = r.join('c3', 'police');
    place(third.player, 40, -40);
    r.run(300);
    expect(r.dispatch.isAssigned(third.player, robber)).toBe(false);
    expect(incidents(third.conn)).toEqual([]);
  });
});

describe('Einsatzzuteilung: Lagebild (Prompt 8.2, docs/design/M4.md 4.5)', () => {
  it('kein Byte über den Einsatz an andere: Ströme von Freien und Räubern sind gleich', async () => {
    // DispatchSpy: Ein nicht zugeteilter Polizist oder ein Räuber sucht in seinen Rohbytes nach
    // Alarm-Ort, Zuteilung oder Extraction-Punkt. Zwei gleiche Läufe, nur einer mit Meldung.
    const record = async (
      report: boolean,
    ): Promise<{ free: string[]; robber: string[]; other: string[]; assigned: string[] }> => {
      const r = await rig({ content: grayboxWithPoints() });
      const near = [0, 1].map((i) => r.join(`c${i}`, 'police'));
      const free = r.join('c2', 'police');
      const robber = r.join('r');
      const other = r.join('k');
      near.forEach((cop, i) => place(cop.player, -30 + 3 * i, -30));
      place(free.player, 50, 50);
      place(robber.player, -35, -35);
      place(other.player, 45, 45);
      r.heat.setHeat(robber.player, 2);
      const tap = (conn: FakeConnection): string[] => {
        const lines: string[] = [];
        const send = conn.send.bind(conn);
        conn.send = (bytes: Uint8Array): void => {
          lines.push(`${r.h.world.tick}:${Buffer.from(bytes).toString('hex')}`);
          send(bytes);
        };
        return lines;
      };
      const lines = {
        free: tap(free.conn),
        robber: tap(robber.conn),
        other: tap(other.conn),
        assigned: tap(near[0]!.conn),
      };
      r.run(5);
      if (report) {
        r.dispatch.report(CrimeKind.Kiosk, at(-36, -36), [robber.player]);
        r.run(70);
        r.dispatch.reportExtraction(robber.player, 2);
        r.dispatch.sighting(robber.player, 'camera');
      } else {
        r.run(70);
      }
      r.run(200);
      if (report) {
        expect(assignedTo(r, robber.player, [...near, free])).toEqual(['c0', 'c1']);
        expect(incidents(near[0]!.conn).some((e) => e.extract === 2)).toBe(true);
      }
      for (const conn of [free.conn, robber.conn, other.conn]) expect(incidents(conn)).toEqual([]);
      return lines;
    };
    const quiet = await record(false);
    const loud = await record(true);
    expect(loud.free.length).toBeGreaterThan(250);
    expect(loud.free).toEqual(quiet.free);
    expect(loud.robber).toEqual(quiet.robber);
    expect(loud.other).toEqual(quiet.other);
    // Gegenprobe: Der Zugeteilte bekommt tatsächlich etwas anderes.
    expect(loud.assigned).not.toEqual(quiet.assigned);
  });

  it('nennt bei Schüssen nur die Mitte der 32-m-Zelle, nie die Position des Schützen', async () => {
    const r = await rig();
    // Niemand hat echten Sichtkontakt: Es gibt keine Sichtung, nur den Ort des Vorfalls.
    r.vis.defaultBits = VisBit.Potential;
    const cops = [0, 1].map((i) => r.join(`c${i}`, 'police'));
    cops.forEach((cop, i) => place(cop.player, 40 + i, -40));
    const robber = r.join('r').player;
    place(robber, 13.7, -21.3);
    // Ein Polizist, der schießt, ist kein Vorfall.
    r.heat.onShot(cops[0]!.player, true);
    expect(r.dispatch.incidentCount).toBe(0);
    // Ein Räuber mit tödlicher Waffe: Heat 3 und ein Einsatz am Ort der Zelle.
    r.heat.onShot(robber, true);
    expect(r.heat.heatOf(robber)).toBe(3);
    r.run(1);
    const [news] = incidents(cops[0]!.conn);
    expect(news).toMatchObject({
      state: IncidentState.New,
      crime: CrimeKind.Shots,
      heat: 3,
      x: quantizeMarker(16),
      z: quantizeMarker(-16),
      seenAge: SEEN_AGE_NONE,
      extract: 0,
    });
    expect(news!.x).not.toBe(quantizeMarker(13.7));
    // Treffer auf einen Polizisten: Angriff auf die Polizei, im selben Einsatz, ebenfalls gerundet.
    r.heat.onHit(robber, cops[1]!.player);
    r.run(r.h.world.limits.dispatch.lastSeenTicks + 1);
    const changed = incidents(cops[0]!.conn).filter((e) => e.state === IncidentState.Changed);
    expect(changed).toHaveLength(1);
    expect(changed[0]).toMatchObject({ crime: CrimeKind.AssaultOnPolice, x: quantizeMarker(16) });
    expect(r.dispatch.incidentCount).toBe(1);
  });

  it('Sichtung nur aus erlaubten Quellen, höchstens ein Changed pro 60 Ticks', async () => {
    const r = await rig();
    const cops = [0, 1].map((i) => r.join(`c${i}`, 'police'));
    const free = r.join('c2', 'police');
    cops.forEach((cop, i) => place(cop.player, -40 + i, -40));
    place(free.player, 50, 50);
    const robber = r.join('r');
    place(robber.player, -30, -30);
    r.heat.setHeat(robber.player, 2);
    // Die Zugeteilten sehen den Täter nicht, der freie Polizist schon (zählt nicht als Sichtung).
    for (const cop of cops) r.vis.set(cop.player, robber.player, VisBit.Potential);
    r.dispatch.report(CrimeKind.Kiosk, at(-31, -31), [robber.player]);
    r.run(200);
    expect(incidents(cops[0]!.conn).every((e) => e.seenAge === SEEN_AGE_NONE)).toBe(true);
    // Jetzt sieht ein Zugeteilter ihn, der Täter läuft: Die Lage folgt, aber höchstens alle 60 Ticks.
    r.vis.set(cops[0]!.player, robber.player, VisBit.Potential | VisBit.Los);
    const before = incidentTicks(cops[1]!.conn).length;
    for (let i = 0; i < 300; i++) {
      place(robber.player, -30 + i * 0.1, -30);
      r.run(1);
    }
    const every = r.h.world.limits.dispatch.lastSeenTicks;
    const seen = incidentTicks(cops[1]!.conn).slice(before);
    expect(seen.length).toBeGreaterThanOrEqual(3);
    expect(seen.length).toBeLessThanOrEqual(300 / every + 1);
    expect(
      seen.every(({ event }) => event.state === IncidentState.Changed && event.seenAge <= 2),
    ).toBe(true);
    expect(new Set(seen.map(({ event }) => event.seenX)).size).toBeGreaterThanOrEqual(3);
    // Kein Ortungsgerät: Zwischen zwei Lagebildern liegen mindestens 60 Ticks.
    for (let i = 1; i < seen.length; i++) {
      expect(seen[i]!.tick - seen[i - 1]!.tick).toBeGreaterThanOrEqual(every);
    }
  });

  it('Einsatz ruht nach der Ruhezeit und gibt Einheiten frei, eine Sichtung weckt ihn', async () => {
    // Fehlalarm, um Polizei zu binden: Nach der Ruhezeit ohne Sichtung sind die Einheiten frei.
    const quietTicks = 300;
    const r = await rig({ limits: { dispatch: { quietTicks } } });
    r.vis.defaultBits = VisBit.Potential;
    const cops = [0, 1].map((i) => r.join(`c${i}`, 'police'));
    cops.forEach((cop, i) => place(cop.player, -40 + i, -40));
    const robber = r.join('r').player;
    place(robber, 40, 40);
    r.heat.setHeat(robber, 2);
    r.dispatch.report(CrimeKind.Kiosk, at(-35, -35), [robber]);
    expect(assignedTo(r, robber, cops)).toHaveLength(2);
    r.run(quietTicks - 2);
    expect(assignedTo(r, robber, cops)).toHaveLength(2);
    r.run(3);
    expect(assignedTo(r, robber, cops)).toEqual([]);
    for (const cop of cops) {
      expect(r.dispatch.incidentOf(cop.player)).toBe(0);
      expect(incidents(cop.conn).map((e) => e.state)).toEqual([
        IncidentState.New,
        IncidentState.Ended,
      ]);
    }
    // Der Täter bleibt Täter des ruhenden Einsatzes. Eine Kamera sieht ihn: Er wacht auf.
    expect(r.dispatch.incidentOf(robber)).not.toBe(0);
    r.dispatch.sighting(robber, 'camera');
    expect(assignedTo(r, robber, cops)).toHaveLength(2);
    r.run(1);
    expect(incidents(cops[0]!.conn).at(-1)).toMatchObject({ state: IncidentState.New });
    expect(incidents(cops[0]!.conn).at(-1)!.seenAge).toBe(0);
  });

  it('meldet einen Extraction-Punkt nur bei Heat ≥ 1, auch wenn Heat während der Extraction kommt', async () => {
    const r = await rig({ content: grayboxWithPoints() });
    const cops = [0, 1].map((i) => r.join(`c${i}`, 'police'));
    cops.forEach((cop, i) => place(cop.player, -40 + i, -40));
    // Heat 0: Die Polizei erfährt nie von einer Extraction (Kapitel 5).
    const calm = r.join('calm').player;
    r.dispatch.reportExtraction(calm, 2);
    expect(r.dispatch.incidentCount).toBe(0);
    const robber = r.join('r').player;
    place(robber, -30, -30);
    r.heat.setHeat(robber, 1);
    r.dispatch.report(CrimeKind.Kiosk, at(-31, -31), [robber]);
    r.run(r.h.world.limits.dispatch.lastSeenTicks + 1);
    r.dispatch.reportExtraction(robber, 9);
    r.dispatch.reportExtraction(robber, 2);
    r.run(r.h.world.limits.dispatch.lastSeenTicks + 1);
    const [point2] = incidents(cops[0]!.conn).filter((e) => e.extract !== 0);
    const def2 = LOOP_SERVER.extractionPoints.find((p) => p.id === 2)!;
    expect(point2).toMatchObject({
      extract: 2,
      exX: quantizeMarker(def2.center[0]),
      exZ: quantizeMarker(def2.center[2]),
    });
    // Der Täter extrahiert an Punkt 4 und bekommt dabei mehr Heat: Der Einsatz erfährt den Punkt.
    robber.comp.extract = { point: 4, progress: 10, phase: ExtractPhase.Running, lastReport: -1 };
    r.heat.raise(robber, 'camera');
    r.run(r.h.world.limits.dispatch.lastSeenTicks + 1);
    expect(incidents(cops[0]!.conn).at(-1)).toMatchObject({ extract: 4, heat: 2 });
    expect(incidents(cops[1]!.conn).at(-1)).toMatchObject({ extract: 4 });
  });
});

describe('Einsatzzuteilung: Extraction weckt einen ruhenden Einsatz (Red-Team M4-RT4)', () => {
  /**
   * Räuber mit Heat 3 meidet jede Sichtung, bis der Einsatz ruht, und extrahiert dann: Ohne
   * Wecken wüsste kein Polizist vom Punkt (Kapitel 5: Meldung bei Heat ≥ 1, Entwurf 4.5: "eine
   * neue Sichtung oder Meldung weckt ihn").
   */
  async function resting(): Promise<{ r: Rig; cops: Member[]; robber: Player }> {
    const quietTicks = 300;
    const r = await rig({ content: grayboxWithPoints(), limits: { dispatch: { quietTicks } } });
    // Potential ohne Los: Niemand sieht jemanden.
    r.vis.defaultBits = VisBit.Potential;
    const cops = [0, 1].map((i) => r.join(`c${i}`, 'police'));
    cops.forEach((cop, i) => place(cop.player, -40 + i, -40));
    const robber = r.join('r').player;
    place(robber, 40, 40);
    r.heat.setHeat(robber, 3);
    r.dispatch.report(CrimeKind.Kiosk, at(-35, -35), [robber]);
    expect(assignedTo(r, robber, cops)).toHaveLength(2);
    return { r, cops, robber };
  }

  function sleep(r: Rig, cops: Member[], robber: Player): void {
    r.run(r.h.world.limits.dispatch.quietTicks + 5);
    expect(assignedTo(r, robber, cops)).toEqual([]);
    expect(r.dispatch.incidentOf(robber)).not.toBe(0);
    expect(r.heat.heatOf(robber)).toBeGreaterThanOrEqual(1);
  }

  it('Start der Extraction mit Heat ≥ 1 weckt einen ruhenden Einsatz und nennt den Punkt', async () => {
    const { r, cops, robber } = await resting();
    sleep(r, cops, robber);
    r.dispatch.reportExtraction(robber, 2);
    expect(assignedTo(r, robber, cops)).toHaveLength(2);
    r.run(1);
    const def2 = LOOP_SERVER.extractionPoints.find((p) => p.id === 2)!;
    for (const cop of cops) {
      expect(incidents(cop.conn).at(-1)).toMatchObject({
        state: IncidentState.New,
        extract: 2,
        exX: quantizeMarker(def2.center[0]),
        exZ: quantizeMarker(def2.center[2]),
      });
    }
    // Geweckt heißt: Die Ruhezeit beginnt neu, die Einheiten bleiben nicht nur einen Tick.
    r.run(r.h.world.limits.dispatch.quietTicks - 5);
    expect(assignedTo(r, robber, cops)).toHaveLength(2);
  });

  it('jede Meldung eines Punkts zählt als Nachricht: Der Einsatz ruht frühestens quietTicks danach', async () => {
    // extraction meldet denselben Punkt höchstens alle 60 s. Ruhte der Einsatz kurz nach einem
    // Start, bliebe ein zweiter Start innerhalb dieser 60 s ungemeldet. Weil jede Meldung die
    // Ruhezeit neu beginnt und sie länger ist als die Sperre, kann das nicht passieren.
    expect(DEFAULT_LIMITS.extract.reportCooldownTicks).toBeLessThan(
      DEFAULT_LIMITS.dispatch.quietTicks,
    );
    const { r, cops, robber } = await resting();
    const quietTicks = r.h.world.limits.dispatch.quietTicks;
    r.run(quietTicks - 50);
    r.dispatch.reportExtraction(robber, 2);
    r.run(quietTicks - 10);
    expect(assignedTo(r, robber, cops)).toHaveLength(2);
    r.run(20);
    expect(assignedTo(r, robber, cops)).toEqual([]);
  });

  it('derselbe Punkt wie vor der Ruhe weckt ebenfalls', async () => {
    const { r, cops, robber } = await resting();
    // Erster Start an Punkt 2 (gemeldet), Abbruch, Warten bis zur Ruhe, neuer Start an Punkt 2.
    r.dispatch.reportExtraction(robber, 2);
    r.run(r.h.world.limits.dispatch.lastSeenTicks + 1);
    expect(incidents(cops[0]!.conn).at(-1)).toMatchObject({ extract: 2 });
    sleep(r, cops, robber);
    expect(incidents(cops[0]!.conn).at(-1)!.state).toBe(IncidentState.Ended);
    r.dispatch.reportExtraction(robber, 2);
    expect(assignedTo(r, robber, cops)).toHaveLength(2);
    r.run(1);
    for (const cop of cops) {
      expect(incidents(cop.conn).at(-1)).toMatchObject({ state: IncidentState.New, extract: 2 });
    }
  });
});

describe('Einsatzzuteilung: Extraction nach Verdrängung des ruhenden Einsatzes (Red-Team M4-RT4, Nachprüfung)', () => {
  /**
   * Ist kein Platz für einen neuen Einsatz frei, verdrängt open() den ältesten ruhenden. Wer
   * ungesehen bleibt, bis sein Einsatz ruht und verdrängt ist, hat mit Heat ≥ 1 keinen Einsatz
   * mehr: Ohne Gegenmaßnahme bliebe seine Extraction ungemeldet (Kapitel 5). Im Betrieb braucht
   * das 32 gleichzeitige Einsätze, hier genügt ein Platz (maxIncidents 1).
   */
  const ALARM = at(-35, -35);

  /** Graybox mit Punkt 2 dort, wo der Räuber steht (40, 40): erreichbar für die echte Aktion. */
  function pointAtRobber(): LoopServerLevelDef {
    const def2 = LOOP_SERVER.extractionPoints.find((p) => p.id === 2)!;
    return { ...grayboxWithPoints(), extractionPoints: [{ ...def2, center: [40, 0, 40] }] };
  }

  /** Antwort des Servers auf die Aktion requestId. */
  function resultOf(conn: FakeConnection, requestId: number): number | undefined {
    return conn.sent.find(
      (m): m is ActionResultMessage => m.type === 'actionResult' && m.requestId === requestId,
    )?.code;
  }

  /** Räuber r mit Heat 3 und gemeldetem Einsatz, niemand sieht jemanden, die Polizei steht weit weg. */
  async function evictable(options: { quietTicks?: number; content?: LoopServerLevelDef } = {}) {
    const r = await rig({
      content: options.content ?? grayboxWithPoints(),
      limits: {
        dispatch: {
          maxIncidents: 1,
          ...(options.quietTicks === undefined ? {} : { quietTicks: options.quietTicks }),
        },
      },
    });
    r.vis.defaultBits = VisBit.Potential;
    const cops = [0, 1, 2].map((i) => r.join(`c${i}`, 'police'));
    cops.forEach((cop, i) => place(cop.player, -40 + i, -40));
    const rob = r.join('r', 'crew', { party: 5 });
    place(rob.player, 40, 40);
    r.heat.setHeat(rob.player, 3);
    r.dispatch.report(CrimeKind.Kiosk, ALARM, [rob.player]);
    expect(assignedTo(r, rob.player, cops)).toHaveLength(2);
    return { r, cops, rob };
  }

  /** Der Einsatz von robber ruht, dann verdrängt die Meldung eines anderen Räubers ihn. */
  function restAndEvict(r: Rig, cops: Member[], robber: Player): Player {
    r.run(r.h.world.limits.dispatch.quietTicks + 5);
    expect(assignedTo(r, robber, cops)).toEqual([]);
    expect(r.dispatch.incidentOf(robber)).not.toBe(0);
    const other = r.join('b').player;
    place(other, -20, 30);
    r.heat.setHeat(other, 2);
    r.dispatch.report(CrimeKind.Atm, at(-30, 30), [other]);
    expect(r.dispatch.incidentCount).toBe(1);
    expect(r.dispatch.incidentOf(other)).not.toBe(0);
    expect(r.dispatch.incidentOf(robber)).toBe(0);
    return other;
  }

  /** Die Zugeteilten von suspect bekommen New mit Art und Ort des alten Einsatzes und dem Punkt. */
  function expectNewWithPoint(r: Rig, cops: Member[], suspect: Player, point: Vec3): void {
    const assigned = cops.filter((cop) => r.dispatch.isAssigned(cop.player, suspect));
    expect(assigned.length).toBeGreaterThanOrEqual(2);
    r.run(1);
    for (const cop of assigned) {
      expect(incidents(cop.conn).at(-1)).toMatchObject({
        state: IncidentState.New,
        crime: CrimeKind.Kiosk,
        x: quantizeMarker(ALARM.x),
        z: quantizeMarker(ALARM.z),
        extract: 2,
        exX: quantizeMarker(point.x),
        exZ: quantizeMarker(point.z),
      });
    }
  }

  it('echte Aktion Extract mit Standard-Ruhezeit: der verdrängte Täter mit Heat ≥ 1 wird wieder Täter, die Nächsten bekommen New mit dem Punkt', async () => {
    const { r, cops, rob } = await evictable({ content: pointAtRobber() });
    expect(r.h.world.limits.dispatch.quietTicks).toBe(DEFAULT_LIMITS.dispatch.quietTicks);
    // Beute aus dem gemeldeten Delikt: Sie hält mindestens Heat 1 (Kapitel 6).
    carry(r.h, rob.player, 1);
    const other = restAndEvict(r, cops, rob.player);
    // Auch der verdrängende Einsatz ruht irgendwann (b trägt gemeldete Beute, bleibt also Täter).
    reportedLoot(r.h, [other]);
    r.run(r.h.world.limits.dispatch.quietTicks + 5);
    expect(cops.map((cop) => r.dispatch.incidentOf(cop.player))).toEqual([0, 0, 0]);
    expect(r.dispatch.incidentOf(rob.player)).toBe(0);
    expect(r.heat.heatOf(rob.player)).toBeGreaterThanOrEqual(1);
    const id = r.h.action(rob.conn, { kind: ActionKind.Extract, a: 2 });
    expect(resultOf(rob.conn, id)).toBe(ACTION_OK);
    expect(rob.player.comp.extract.phase).toBe(ExtractPhase.Running);
    expect(r.dispatch.incidentOf(rob.player)).not.toBe(0);
    // Der Platz kam vom ältesten ruhenden Einsatz, dem von b.
    expect(r.dispatch.incidentOf(other)).toBe(0);
    expectNewWithPoint(r, cops, rob.player, at(40, 40));
  });

  it('ohne eigene Erinnerung gilt der letzte Einsatz des Teams, auch wenn der Täter die Welt verlassen hat', async () => {
    const { r, cops, rob } = await evictable({ quietTicks: 300 });
    const mate = r.join('m', 'crew', { party: 5 }).player;
    place(mate, 42, 40);
    const other = restAndEvict(r, cops, rob.player);
    r.heat.setHeat(other, 0);
    r.run(2);
    expect(r.dispatch.incidentCount).toBe(0);
    // r wird hinausgeworfen (ein kaputtes Byte). m hat Heat (etwa durch eine Kamera), aber weder
    // einen Einsatz noch eine eigene Erinnerung.
    r.h.shard.onMessage(rob.conn, new Uint8Array([0xff]), true);
    expect(r.h.world.players.has(rob.player.id)).toBe(false);
    r.heat.setHeat(mate, 2);
    expect(r.dispatch.incidentOf(mate)).toBe(0);
    expect(mate.comp.dispatch.lastCrime).toBe(0);
    r.dispatch.reportExtraction(mate, 2);
    expect(r.dispatch.incidentOf(mate)).not.toBe(0);
    const def2 = LOOP_SERVER.extractionPoints.find((p) => p.id === 2)!;
    expectNewWithPoint(r, cops, mate, at(def2.center[0], def2.center[2]));
  });

  it('läuft ein Einsatz gegen sein Team, gehört der Räuber mit Heat ≥ 1 beim Start dazu', async () => {
    const { r, cops, rob } = await evictable({ quietTicks: 300 });
    const mate = r.join('m', 'crew', { party: 5 }).player;
    place(mate, 42, 40);
    r.heat.setHeat(mate, 2);
    expect(r.dispatch.incidentOf(mate)).toBe(0);
    r.dispatch.reportExtraction(mate, 2);
    // Kein zweiter Einsatz (der einzige Platz ist belegt), m ist Täter des Einsatzes von r.
    expect(r.dispatch.incidentCount).toBe(1);
    expect(r.dispatch.incidentOf(mate)).toBe(r.dispatch.incidentOf(rob.player));
    const assigned = cops.filter((cop) => r.dispatch.isAssigned(cop.player, mate));
    expect(assigned.length).toBeGreaterThanOrEqual(2);
    r.run(r.h.world.limits.dispatch.lastSeenTicks + 1);
    for (const cop of assigned) expect(incidents(cop.conn).at(-1)).toMatchObject({ extract: 2 });
  });

  it('kein Platz beim Start: Die nächste Heat-Änderung während der Extraction meldet den Punkt nach', async () => {
    const { r, cops, rob } = await evictable({ quietTicks: 300 });
    const other = restAndEvict(r, cops, rob.player);
    // Alle Plätze laufen: Wie jede Meldung bekommt auch der Start keinen Einsatz.
    r.dispatch.reportExtraction(rob.player, 2);
    expect(r.dispatch.incidentOf(rob.player)).toBe(0);
    r.heat.setHeat(other, 0);
    r.run(2);
    expect(r.dispatch.incidentCount).toBe(0);
    rob.player.comp.extract = {
      point: 2,
      progress: 10,
      phase: ExtractPhase.Running,
      lastReport: -1,
    };
    r.heat.setHeat(rob.player, r.heat.heatOf(rob.player) + 1);
    expect(r.dispatch.incidentOf(rob.player)).not.toBe(0);
    const def2 = LOOP_SERVER.extractionPoints.find((p) => p.id === 2)!;
    expectNewWithPoint(r, cops, rob.player, at(def2.center[0], def2.center[2]));
  });
});

describe('Einsatzzuteilung: Täter und Ende', () => {
  it('wer gemeldete Beute übernimmt, wird Täter, auch mit schon höherem Heat', async () => {
    const r = await rig();
    const cops = [0, 1].map((i) => r.join(`c${i}`, 'police'));
    cops.forEach((cop, i) => place(cop.player, -40 + i, -40));
    const a = r.join('a', 'crew', { party: 5 }).player;
    const b = r.join('b', 'crew', { party: 5 }).player;
    const c = r.join('c', 'crew', { party: 5 }).player;
    r.heat.setHeat(a, 2);
    // c hat schon Heat 3 (Kamera), aber keinen Einsatz: Ohne Meldung rückt niemand aus.
    r.heat.setHeat(c, 3);
    expect(r.dispatch.incidentOf(c)).toBe(0);
    r.dispatch.report(CrimeKind.Kiosk, at(-30, -30), [a]);
    reportedLoot(r.h, [b, c]);
    // b hatte Heat 0: Die Untergrenze hebt ihn auf 1, er gehört zum Einsatz seines Teams.
    r.heat.setFloor(b, 'reportedLoot', 1);
    expect(r.heat.heatOf(b)).toBe(1);
    expect(r.dispatch.incidentOf(b)).toBe(r.dispatch.incidentOf(a));
    // Bei c ändert die Untergrenze die Stufe nicht. Täter wird er trotzdem.
    r.heat.setFloor(c, 'reportedLoot', 1);
    expect(r.heat.heatOf(c)).toBe(3);
    expect(r.dispatch.incidentOf(c)).toBe(r.dispatch.incidentOf(a));
    expect(r.dispatch.isAssigned(cops[0]!.player, c)).toBe(true);
  });

  it('endet mit dem letzten Täter: Ended an die Zugeteilten, Telemetrie mit Ausgang', async () => {
    const r = await rig();
    const cops = [0, 1].map((i) => r.join(`c${i}`, 'police'));
    cops.forEach((cop, i) => place(cop.player, -40 + i, -40));
    const robber = r.join('r').player;
    const calm = r.join('k').player;
    place(robber, -30, -30);
    r.heat.setHeat(robber, 2);
    r.heat.setHeat(calm, 1);
    r.dispatch.report(CrimeKind.Kiosk, at(-31, -31), [robber]);
    r.dispatch.report(CrimeKind.Atm, at(30, 30), [calm]);
    expect(r.dispatch.incidentCount).toBe(2);
    const life = r.h.system<LifecycleSystem>('lifecycle');
    life.breakProtection(robber);
    expect(life.setStatus(robber, PlayerStatus.Dead)).toBe(true);
    r.run(2);
    // Heat 0 ohne gemeldete Beute: Auch dieser Einsatz endet.
    r.heat.setHeat(calm, 0);
    r.run(2);
    expect(r.dispatch.incidentCount).toBe(0);
    for (const cop of cops) {
      expect(r.dispatch.incidentOf(cop.player)).toBe(0);
      expect(incidents(cop.conn).at(-1)!.state).toBe(IncidentState.Ended);
    }
    const ends = r.h.telemetry.events.filter((event) => event.type === 'incident');
    expect(ends).toHaveLength(2);
    expect(ends[0]).toMatchObject({ suspects: ['r'], end: 'knockout', crime: CrimeKind.Kiosk });
    expect(ends[1]).toMatchObject({ suspects: ['k'], end: 'lost' });
    expect(ends[0]).toHaveProperty('assigned', expect.arrayContaining(['c0', 'c1']));
  });

  it('Heat 0 mit gemeldeter Beute bleibt Täter', async () => {
    const r = await rig();
    const robber = r.join('r').player;
    r.heat.setHeat(robber, 1);
    r.dispatch.report(CrimeKind.Kiosk, at(-31, -31), [robber]);
    reportedLoot(r.h, [robber]);
    r.heat.setHeat(robber, 0);
    r.run(3);
    expect(r.dispatch.incidentOf(robber)).not.toBe(0);
  });
});

describe('Einsatzzuteilung: gemeldete Beute nach dem Verschwinden des Täters (Red-Team M4-RT2)', () => {
  interface Scene {
    r: Rig;
    copConn: FakeConnection;
    cop: Player;
    robConn: FakeConnection;
    robber: Player;
    mateConn: FakeConnection;
    mate: Player;
  }

  /** Räuber r und Mitspieler m (Party 5). r trägt 2 gemeldete Stücke mit Heat 2, c ist zugeteilt. */
  async function scene(): Promise<Scene> {
    const r = await rig();
    const { conn: copConn, player: cop } = r.join('c', 'police');
    const { conn: robConn, player: robber } = r.join('r', 'crew', { party: 5 });
    const { conn: mateConn, player: mate } = r.join('m', 'crew', { party: 5 });
    place(robber, 0, 0);
    place(mate, 1.2, 0);
    place(cop, 0, 20);
    carry(r.h, robber, 2);
    r.heat.setHeat(robber, 2);
    r.dispatch.report(CrimeKind.Kiosk, at(0, 0), [robber]);
    expect(r.dispatch.isAssigned(cop, robber)).toBe(true);
    r.run(2);
    return { r, copConn, cop, robConn, robber, mateConn, mate };
  }

  function bagOf(r: Rig): number {
    const drops = r.h.telemetry.events.filter((e) => e.type === 'bag_drop');
    expect(drops).toHaveLength(1);
    return drops[0]!.type === 'bag_drop' ? drops[0]!.bag : 0;
  }

  /**
   * m hebt die Tasche auf (Interact halten). Danach muss er Täter eines Einsatzes sein, dem c
   * zugeteilt ist, und c bekommt für Handschellen an m die Prämie (flags 0).
   */
  function takeOverAndArrest(s: Scene): void {
    const { r, copConn, cop, mateConn, mate } = s;
    expect(r.h.world.players.has(s.robber.id)).toBe(false);
    // Der alte Einsatz ist mit dem letzten Täter zu Ende, c ist frei.
    expect(r.dispatch.incidentCount).toBe(0);
    expect(r.dispatch.incidentOf(cop)).toBe(0);
    const bag = bagOf(r);
    const loot = r.h.system<LootSystem>('loot');
    for (let i = 0; i < 300 && loot.carried(mate).items < 2; i++) {
      r.run(1, (c) => (c === mateConn ? { buttons: Button.Interact, target: bag } : {}));
    }
    expect(loot.carried(mate)).toMatchObject({ items: 2, reported: true });
    expect(r.heat.heatOf(mate)).toBeGreaterThanOrEqual(1);
    // Entwurf 4.5: Wer gemeldete Beute übernimmt, wird Täter, mit Art und Ort des letzten
    // Einsatzes seines Teams. Der zuständige Polizist bekommt ihn zugeteilt.
    expect(r.dispatch.incidentOf(mate)).not.toBe(0);
    expect(r.dispatch.isAssigned(cop, mate)).toBe(true);
    r.run(1);
    expect(incidents(copConn).at(-1)).toMatchObject({
      state: IncidentState.New,
      crime: CrimeKind.Kiosk,
      x: quantizeMarker(0),
      z: quantizeMarker(0),
    });
    // c betäubt m und legt Handschellen an: Prämie mit Anspruch.
    place(cop, 1.2, 1.5);
    const life = r.h.system<LifecycleSystem>('lifecycle');
    life.breakProtection(mate);
    expect(life.stun(mate, 600)).toBe(true);
    r.run(CUFF_HOLD_TICKS + 2, (c) =>
      c === copConn ? { buttons: Button.Interact, target: r.h.handleOf(copConn, mate) } : {},
    );
    expect(r.h.system<LifecycleSystem>('lifecycle').statusOf(mate)).toBe(PlayerStatus.Cuffed);
    r.run(3);
    const arrests = payouts(copConn).filter((p) => p.reason === PayoutReason.Arrest);
    expect(arrests).toHaveLength(1);
    expect(arrests[0]!.flags).toBe(0);
    expect(arrests[0]!.cash).toBeGreaterThan(0);
  }

  it('Mitspieler hebt nach Rauswurf mit Heat die Tasche auf und wird Täter eines Einsatzes, ein Polizist wird zugeteilt', async () => {
    const s = await scene();
    // Ein kaputtes Byte: Rauswurf, die Beute bleibt als Tasche liegen (heat.test.ts).
    s.r.h.shard.onMessage(s.robConn, new Uint8Array([0xff]), true);
    expect(s.robConn.kick()?.reason).toBe(KickReason.ProtocolError);
    takeOverAndArrest(s);
  });

  it('Mitspieler hebt nach Abbruch und 1.800 Ticks die Tasche auf und wird Täter eines Einsatzes, Zugeteilter bekommt Prämie', async () => {
    const s = await scene();
    // Ohne Cheat: Verbindung weg (Kapitel 9), nach der Frist ist die Figur aus der Welt.
    s.r.h.disconnect(s.robConn);
    s.r.run(s.r.h.world.limits.reconnectHoldTicks + 10);
    takeOverAndArrest(s);
  });
});

describe('Einsatzzuteilung: Hubschrauber (Kapitel 6, Prompt 8.2 Punkt 7)', () => {
  it('kreist ab Heat 5 über der Lage, höchstens einer, verschwindet 1.800 Ticks nach Heat 5', async () => {
    const r = await rig();
    const interest = r.h.system<InterestSystem>('interest');
    const add = vi.spyOn(interest, 'addWorldTarget');
    const remove = vi.spyOn(interest, 'removeWorldTarget');
    const a = r.join('a').player;
    const b = r.join('b').player;
    place(a, -30, -30);
    place(b, 30, 30);
    r.heat.setHeat(a, 4);
    r.heat.setHeat(b, 4);
    r.dispatch.report(CrimeKind.Kiosk, at(-30, -30), [a]);
    r.dispatch.report(CrimeKind.Atm, at(30, 30), [b]);
    r.run(1);
    expect(r.dispatch.helicopter()).toBeNull();
    r.heat.setHeat(a, 5);
    r.run(1);
    const first = r.dispatch.helicopter();
    expect(first).not.toBeNull();
    expect(first!.id).toBe(HELICOPTER_ID);
    // Ein zweiter Einsatz mit Heat 5 bringt keinen zweiten Hubschrauber.
    r.heat.setHeat(b, 5);
    const step = r.h.world.limits.dispatch.helicopterSpeed / TICK_RATE;
    let last = first!;
    for (let i = 0; i < 300; i++) {
      r.run(1);
      const now = r.dispatch.helicopter()!;
      expect(Math.hypot(now.x - last.x, now.y - last.y, now.z - last.z)).toBeLessThanOrEqual(
        step + 1e-9,
      );
      last = now;
    }
    // Höchstens einer pro Shard, auf seiner Kreisbahn um die Lage (40 m Radius, 80 m Höhe).
    expect(add).toHaveBeenCalledTimes(1);
    // Er bleibt beim ersten Einsatz, solange dort Heat 5 gilt.
    const radius = Math.hypot(last.x + 30, last.z + 30);
    expect(radius).toBeGreaterThan(38);
    expect(radius).toBeLessThan(42);
    expect(last.y).toBeCloseTo(0.05 + 80, 0);
    // Kein Täter mehr auf Heat 5: noch 1.800 Ticks, dann ist er weg.
    r.heat.setHeat(a, 4);
    r.heat.setHeat(b, 4);
    r.run(r.h.world.limits.dispatch.helicopterLingerTicks - 5);
    expect(r.dispatch.helicopter()).not.toBeNull();
    r.run(10);
    expect(r.dispatch.helicopter()).toBeNull();
    expect(remove).toHaveBeenCalledWith(HELICOPTER_ID);
  });

  it('Hubschrauber ist einmal pro Sekunde zu hören', async () => {
    // ENTSCHEIDUNGEN M4-11: ein Ton pro Sekunde. Wer den Hubschrauber nicht übertragen bekommt,
    // hört ihn als Ortsgeräusch (Art 7), nie öfter: Sonst ließe sich seine Bahn aus dichten
    // Peilungen nachzeichnen.
    const vis = new WorldTargetVisibility();
    // Figuren sehen sich, Welt-Ziele sieht niemand.
    vis.rule = (_viewer, target) =>
      target >= WORLD_TARGET_SLOT_BASE ? 0 : VisBit.Potential | VisBit.Los;
    const r = await rig({ vis });
    const interest = r.h.system<InterestSystem>('interest');
    const a = r.join('a').player;
    const listener = r.join('l', 'police');
    place(a, -30, -30);
    // Höchstens etwa 95 m vom Hubschrauber (80 m Höhe, 40 m Radius): weit unter 250 m.
    place(listener.player, -20, -30);
    r.heat.setHeat(a, 4);
    r.dispatch.report(CrimeKind.Kiosk, at(-30, -30), [a]);
    r.run(1);
    expect(r.dispatch.helicopter()).toBeNull();
    r.heat.setHeat(a, 5);
    r.run(1);
    expect(r.dispatch.helicopter()).not.toBeNull();
    // Bis die erste Zeile den Hubschrauber kennt, gilt die Rückfallregel und ihr Nachlauf.
    r.run(r.h.world.limits.fog.lingerTicks + 5);

    const seconds = 10;
    const start = r.h.world.tick;
    for (let i = 0; i < seconds * TICK_RATE; i++) {
      r.run(1);
      expect(interest.seesObject(listener.player, HELICOPTER_ID)).toBe(false);
    }
    const ticks = listener.conn
      .events()
      .filter((message) => message.tick > start)
      .flatMap((message) =>
        message.events
          .filter((event): event is SoundEvent => event.type === EventType.Sound)
          .filter((event) => event.kind === SoundKind.Helicopter)
          .map(() => message.tick),
      );
    expect(ticks.length).toBeGreaterThanOrEqual(seconds - 1);
    expect(ticks.length).toBeLessThanOrEqual(seconds + 1);
    for (let i = 1; i < ticks.length; i++) {
      expect(ticks[i]! - ticks[i - 1]!).toBeGreaterThanOrEqual(TICK_RATE);
    }
  });

  it('sieht Täter im Freien, aber nicht unter Dächern, höchstens 8 Strahlen pro Prüfung', async () => {
    const spotted = async (x: number, z: number, count: number): Promise<number[]> => {
      const r = await rig();
      const sighting = vi.spyOn(r.dispatch, 'sighting');
      const suspects: Player[] = [];
      for (let i = 0; i < count; i++) {
        const player = r.join(`r${i}`).player;
        place(player, x + (i % 4) * 0.8, z + Math.floor(i / 4) * 0.8);
        r.heat.setHeat(player, 5);
        suspects.push(player);
      }
      r.dispatch.report(CrimeKind.Kiosk, at(x, z), suspects);
      sighting.mockClear();
      const perCheck: number[] = [];
      const every = r.h.world.limits.dispatch.helicopterCheckTicks;
      for (let i = 0; i < 10; i++) {
        const before = sighting.mock.calls.filter(([, source]) => source === 'helicopter').length;
        r.run(every);
        perCheck.push(
          sighting.mock.calls.filter(([, source]) => source === 'helicopter').length - before,
        );
      }
      return perCheck;
    };
    // Im Freien: jeder Täter im Kegel, aber nie mehr als 8 Strahlen pro Prüfung.
    const open = await spotted(-30, -40, 10);
    expect(open.every((n) => n === 8)).toBe(true);
    const single = await spotted(-30, -40, 1);
    expect(single.every((n) => n === 1)).toBe(true);
    // Unter der Plattform (Decke 1,85 m) trifft der Strahl Geometrie.
    const roof = await spotted(0, 30, 1);
    expect(roof.every((n) => n === 0)).toBe(true);
  });
});

describe('Einsatzzuteilung: Fahrzeug im Lagebild (docs/design/M5.md 4.10)', () => {
  it('Modell und Lack nur aus einer erlaubten Sichtung im Fahrzeug, zu Fuß 0 und 0', async () => {
    const r = await rig();
    r.vis.defaultBits = VisBit.Potential;
    const cops = [0, 1].map((i) => r.join(`c${i}`, 'police'));
    cops.forEach((cop, i) => place(cop.player, -40 + i, -40));
    const robber = r.join('r').player;
    place(robber, -20, -30);
    r.heat.setHeat(robber, 2);
    const vehicles = r.h.system<VehiclesSystem>('vehicles');
    const car = vehicles.spawn(2, { x: -30, y: 0, z: -25 }, 0, 'owned', { paint: 3 });
    expect(car).toBeDefined();
    r.dispatch.report(CrimeKind.Kiosk, at(-31, -31), [robber]);
    r.run(1);
    expect(incidents(cops[0]!.conn).at(-1)).toMatchObject({
      state: IncidentState.New,
      seenAge: SEEN_AGE_NONE,
      seenModel: 0,
      seenPaint: 0,
    });
    // Ohne Sichtung nennt das Lagebild kein Fahrzeug, auch wenn der Täter längst fährt.
    expect(vehicles.board(robber, car!, 0)).toBe(true);
    r.run(r.h.world.limits.dispatch.lastSeenTicks + 1);
    expect(incidents(cops[0]!.conn).every((e) => e.seenModel === 0 && e.seenPaint === 0)).toBe(
      true,
    );
    // Eine Kamera sieht ihn im Fahrzeug: Modell und Lack gehen mit der Sichtung an die Zugeteilten.
    r.dispatch.sighting(robber, 'camera');
    r.run(1);
    const inCar = incidents(cops[1]!.conn).at(-1)!;
    expect(inCar).toMatchObject({
      state: IncidentState.Changed,
      seenAge: 0,
      seenModel: 2,
      seenPaint: 3,
      seenX: quantizeMarker(robber.state.x),
    });
    // Ein Zeuge weckt nur, er nennt weder Ort noch Fahrzeug (seine Meldung kommt 150 Ticks spät).
    r.run(r.h.world.limits.dispatch.lastSeenTicks + 1);
    vehicles.eject(robber, 'leave');
    place(robber, 20, 20);
    const count = incidents(cops[1]!.conn).length;
    r.dispatch.sighting(robber, 'witness');
    r.run(2);
    expect(incidents(cops[1]!.conn)).toHaveLength(count);
    // Wieder gesehen, jetzt zu Fuß: 0 und 0, der neue Ort.
    r.dispatch.sighting(robber, 'camera');
    r.run(1);
    expect(incidents(cops[1]!.conn).at(-1)).toMatchObject({
      state: IncidentState.Changed,
      seenAge: 0,
      seenModel: 0,
      seenPaint: 0,
      seenX: quantizeMarker(20),
    });
    // incidentHeat (für ptools): das höchste Heat der Täter, -1 ohne Einsatz.
    const id = r.dispatch.incidentOf(robber);
    expect(r.dispatch.incidentHeat(id)).toBe(2);
    r.heat.setHeat(robber, 4);
    expect(r.dispatch.incidentHeat(id)).toBe(4);
    expect(r.dispatch.incidentHeat(0)).toBe(-1);
    expect(r.dispatch.incidentHeat(id + 1000)).toBe(-1);
    r.heat.setHeat(robber, 0);
    r.run(2);
    expect(r.dispatch.incidentHeat(id)).toBe(-1);
  });

  it('ein Zeuge weckt einen ruhenden Einsatz, ohne ein Lagebild mit Ort', async () => {
    const quietTicks = 300;
    const r = await rig({ limits: { dispatch: { quietTicks } } });
    r.vis.defaultBits = VisBit.Potential;
    const cops = [0, 1].map((i) => r.join(`c${i}`, 'police'));
    cops.forEach((cop, i) => place(cop.player, -40 + i, -40));
    const robber = r.join('r').player;
    place(robber, 40, 40);
    r.heat.setHeat(robber, 2);
    r.dispatch.report(CrimeKind.Kiosk, at(-35, -35), [robber]);
    r.run(quietTicks + 2);
    expect(assignedTo(r, robber, cops)).toEqual([]);
    r.dispatch.sighting(robber, 'witness');
    expect(assignedTo(r, robber, cops)).toHaveLength(2);
    r.run(1);
    expect(incidents(cops[0]!.conn).at(-1)).toMatchObject({
      state: IncidentState.New,
      seenAge: SEEN_AGE_NONE,
      seenX: 0,
      seenZ: 0,
      seenModel: 0,
    });
  });
});
