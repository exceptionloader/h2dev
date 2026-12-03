/**
 * Nagelgurte im Snapshot (docs/design/M5.md 2.1 und 4.7, Objekt-Art 7): ptools meldet jeden Gurt
 * als Welt-Ziel bei interest an, net schickt ihn nur, solange interest ihn dem Betrachter
 * auflöst. Ein Datensatz trägt ID, Lage, Richtung und Zustand (Bit 0 scharf, Bit 1 ausgelöst),
 * nie, wer ihn gelegt hat. Verschwindet er (eingesammelt, abgelaufen) oder gerät er außer Sicht,
 * kommt Removed.
 *
 * Der Angriff dahinter ist ESP für Gurte: Ein Räuber hinter einer Wand darf nicht erfahren, dass
 * und wo vor ihm ein Gurt liegt. Darum rechnet hier die echte Sichtbarkeit im Haupt-Thread
 * (InlineVisibility mit Strahlen, Welt-Ziele in eigenen Slots), keine Sicht nach Drehbuch.
 *
 * Aufbau wie in ptools.test.ts: eine ebene Fläche abseits der Stadt mit einer Fahrspur, Wachen
 * und Extraction-Punkte aus den echten Daten, ohne NPC-Verkehr. Dazu eine hohe Wand quer über
 * die Spur hinter dem Gurt.
 */
import { GRAYBOX_LEVEL, type BoxDef, type LevelDef } from '@heatrush/content';
import {
  ACTION_OK,
  ActionKind,
  ObjectKind,
  SPIKE_ID_BASE,
  SPIKE_ID_COUNT,
  SpikeState,
  dequantizePos,
  type InputMessage,
  type SpikeStripRecord,
} from '@heatrush/protocol';
import { afterEach, describe, expect, it } from 'vitest';
import type { LaneSegment } from '../src/content/plan/lanes';
import { PORTSOLANO_SERVER, type PortSolanoServerDef } from '../src/content/portsolano.server';
import type { LimitOverrides } from '../src/index';
import type { SpikeObject } from '../src/systems/api';
import { SPIKE_PICKUP_TICKS, type PtoolsSystem } from '../src/systems/policetools';
import { recordObjectIds } from '../src/visibility/pvs';
import { OpenPvs } from '../src/visibility/types';
import type { Player } from '../src/world/player';
import { createHarness, type FakeConnection, type Harness, type JoinOptions } from './helpers';

type Fields = Partial<Omit<InputMessage, 'type' | 'tick'>>;

/** Mitte des Testgebiets: weit weg von Wachen, Spawns und Extraction-Punkten. */
const C = { x: 1150, z: 1150 };
/** Q16-Richtungen der Figur: Nord (+z), Süd (-z), West (-x). */
const NORTH = 0;
const SOUTH = 32768;
const WEST = 49152;

/** Eine freie Fahrspur nach Norden. */
const LANE_X = C.x + 2;
const LANES: LaneSegment[] = [
  { x0: LANE_X, z0: C.z + 100, x1: LANE_X, z1: C.z + 300, yaw: 0, circuit: 0 },
];
/** Hier steht der Polizist. Der Gurt liegt 1,5 m vor ihm in Blickrichtung. */
const COP = { x: LANE_X, z: C.z + 150 };
const STRIP_Z = C.z + 151.5;
/** Wand quer über die Spur, 18,5 m hinter dem Gurt: 6 m hoch, 40 m breit, 40 cm dick. */
const WALL_Z = C.z + 170;
/** Ein Platz für eine Figur, mit Blick in Richtung Gurt. */
interface Spot {
  x: number;
  z: number;
  yaw: number;
}
/**
 * Hinter der Wand, 24,5 m vom Gurt, Blick zu ihm: näher als die PVS-Regel für Welt-Ziele ohne
 * Slot (30 m). Ohne die Wand sähe er ihn (Gegenprobe im Test).
 */
const BEHIND: Spot = { x: LANE_X, z: C.z + 176, yaw: SOUTH };
/** Neben dem Gurt mit freier Sicht, 25 m entfernt, Blick zu ihm. */
const BESIDE: Spot = { x: LANE_X + 25, z: STRIP_Z, yaw: WEST };

const FLOOR: BoxDef = {
  id: 'boden',
  kind: 'ground',
  center: [250, -1, 250],
  halfExtents: [1450, 1, 1450],
};
const WALL: BoxDef = {
  id: 'wand',
  kind: 'wall',
  center: [LANE_X, 3, WALL_Z],
  halfExtents: [20, 3, 0.2],
};
const LEVEL: LevelDef = {
  ...GRAYBOX_LEVEL,
  boxes: [FLOOR, WALL],
  bounds: { center: [250, 40, 250], halfExtents: [1450, 80, 1450] },
  safeZones: [],
};
const CONTENT: PortSolanoServerDef = {
  ...PORTSOLANO_SERVER,
  cameras: [],
  crimeTargets: [],
  garages: [],
  roadblockSites: [],
  laneGraph: { circuits: PORTSOLANO_SERVER.laneGraph.circuits, segments: LANES },
};

interface Member {
  conn: FakeConnection;
  player: Player;
  /** Blickrichtung in Q16, die der Test in jeder Eingabe schickt. */
  yaw: number;
}

interface Rig {
  h: Harness;
  ptools: PtoolsSystem;
  members: Member[];
  run(count: number, fields?: (member: Member) => Fields): void;
  join(uid: string, side?: 'crew' | 'police'): Member;
}

const harnesses: Harness[] = [];
afterEach(() => {
  for (const h of harnesses.splice(0)) h.dispose();
});

/** Wie in ptools.test.ts, aber mit echter Sichtbarkeit statt "jeder sieht jeden". */
async function rig(limits: LimitOverrides = {}, level: LevelDef = LEVEL): Promise<Rig> {
  const h = await createHarness({
    level,
    content: CONTENT,
    pvs: new OpenPvs(level, recordObjectIds(level, CONTENT)),
    limits: {
      ...limits,
      traffic: { maxDriving: 0, maxParked: 0, ...limits.traffic },
      actionRates: { vehiclePerSecond: 1000, ...limits.actionRates },
    },
  });
  harnesses.push(h);
  const members: Member[] = [];
  return {
    h,
    ptools: h.system<PtoolsSystem>('ptools'),
    members,
    run(count, fields) {
      h.ticks(count, () => {
        for (const m of members) {
          if (!m.conn.closed) h.input(m.conn, { yaw: m.yaw, ...fields?.(m) });
        }
      });
    },
    join(uid, side = 'police') {
      const conn = enter(h, uid, { side });
      const member = { conn, player: h.player(uid), yaw: NORTH };
      members.push(member);
      return member;
    },
  };
}

/** Meldet an und wartet, bis die Figur in der Welt steht (Buchung enter, docs/design/M4.md 4.1). */
function enter(h: Harness, uid: string, options: JoinOptions = {}): FakeConnection {
  const conn = h.join(uid, uid, options);
  for (let i = 0; i < 10 && conn.welcome() === undefined && !conn.closed; i++) h.ticks(1);
  if (conn.welcome() === undefined) throw new Error(`Beitritt von ${uid} kam nicht durch`);
  return conn;
}

function stand(
  member: Member,
  at: { x: number; z: number; yaw?: number },
  yaw = at.yaw ?? NORTH,
): void {
  member.player.state = { x: at.x, y: 0.05, z: at.z, vx: 0, vy: 0, vz: 0, flags: 0 };
  member.player.yaw = yaw;
  member.yaw = yaw;
}

function act(member: Member, h: Harness, kind: ActionKind, a = 0, b = 0): number {
  const id = h.action(member.conn, { kind, a, b });
  const result = member.conn.actionResults().find((m) => m.requestId === id);
  if (!result) throw new Error('Keine Antwort');
  return result.code;
}

/** Alle Datensätze von Nagelgurten, die member bisher bekam, in der Reihenfolge des Empfangs. */
function stripRecords(member: Member): { tick: number; record: SpikeStripRecord }[] {
  const out: { tick: number; record: SpikeStripRecord }[] = [];
  for (const snapshot of member.conn.snapshots()) {
    for (const record of snapshot.raw.objects) {
      if (record.kind === ObjectKind.SpikeStrip) out.push({ tick: snapshot.tick, record });
    }
  }
  return out;
}

/** Ticks der Snapshots, in denen member Removed für diese ID bekam. */
function removedTicks(member: Member, id: number): number[] {
  return member.conn
    .snapshots()
    .filter((snapshot) => snapshot.raw.removed.includes(id))
    .map((snapshot) => snapshot.tick);
}

/**
 * Polizist auf der Spur, Räuber an den Stellen spots. Der Polizist legt einen Gurt; danach liegt
 * er bei (LANE_X, STRIP_Z), noch nicht scharf.
 */
async function laid(
  spots: readonly Spot[],
  limits: LimitOverrides = {},
  level: LevelDef = LEVEL,
): Promise<{ r: Rig; cop: Member; robbers: Member[]; strip: SpikeObject }> {
  const r = await rig(limits, level);
  const cop = r.join('polizist');
  stand(cop, COP);
  const robbers = spots.map((spot, index) => {
    const robber = r.join(`raeuber${index}`, 'crew');
    stand(robber, spot);
    return robber;
  });
  r.run(2);
  expect(act(cop, r.h, ActionKind.SpikeStrip, 0)).toBe(ACTION_OK);
  r.run(r.h.world.limits.ptools.stripLayTicks);
  const [strip] = r.ptools.strips();
  if (!strip) throw new Error('Kein Gurt');
  expect(strip.position.z).toBeCloseTo(STRIP_Z, 3);
  expect(strip.armed).toBe(false);
  return { r, cop, robbers, strip };
}

describe('Nagelgurt im Snapshot (Objekt-Art 7)', () => {
  it('ein Räuber mit Sicht bekommt Datensatz 7, nach der Scharf-Zeit mit dem Bit scharf', async () => {
    const { r, robbers, strip } = await laid([BESIDE]);
    const robber = robbers[0]!;
    r.run(2);
    const first = stripRecords(robber);
    expect(first.length).toBeGreaterThan(0);
    const record = first[0]!.record;
    // Genau diese Felder: ID, Art, Zustand, Lage, Richtung. Kein Feld für den Polizisten.
    expect(Object.keys(record).sort()).toEqual(['id', 'kind', 'state', 'x', 'y', 'yaw', 'z']);
    expect(record.id).toBe(strip.id);
    expect(record.id).toBeGreaterThanOrEqual(SPIKE_ID_BASE);
    expect(record.id).toBeLessThan(SPIKE_ID_BASE + SPIKE_ID_COUNT);
    expect(record.state).toBe(0);
    expect(dequantizePos(record.x)).toBeCloseTo(strip.position.x, 1);
    expect(dequantizePos(record.z)).toBeCloseTo(strip.position.z, 1);
    // Quer zur Spur nach Norden: π/2, also ein Viertel von 256 Schritten.
    expect(record.yaw).toBe(64);

    // Ohne Änderung kein neuer Datensatz.
    const before = stripRecords(robber).length;
    r.run(5);
    expect(stripRecords(robber).length).toBe(before);

    // Scharf nach stripArmTicks: Der Wechsel kommt sofort, mit Bit 0.
    r.run(r.h.world.limits.ptools.stripArmTicks);
    expect(strip.armed).toBe(true);
    const armed = stripRecords(robber).filter(({ record: next }) => next.state !== 0);
    expect(armed).toHaveLength(1);
    expect(armed[0]!.record.state).toBe(SpikeState.Armed);
    expect(armed[0]!.record.id).toBe(strip.id);
    // Der Client hält den Gurt nach dem Snapshot.
    expect(robber.conn.lastSnapshot()!.objects.some((object) => object.id === strip.id)).toBe(true);
  });

  it('ein Räuber hinter einer Wand bekommt nichts, ein Räuber daneben mit Sicht schon', async () => {
    const { r, robbers, strip } = await laid([BEHIND, BESIDE]);
    const [hidden, seeing] = robbers as [Member, Member];
    r.run(r.h.world.limits.ptools.stripArmTicks + 60);
    expect(strip.armed).toBe(true);
    // Die Gegenprobe: dieselbe Entfernung, freie Sicht.
    expect(stripRecords(seeing).length).toBeGreaterThan(0);
    // Hinter der Wand: weder Datensatz noch Removed, keine Spur der ID in irgendeinem Paket.
    expect(stripRecords(hidden)).toEqual([]);
    expect(removedTicks(hidden, strip.id)).toEqual([]);
    expect(hidden.conn.lastSnapshot()!.objects.some((object) => object.id === strip.id)).toBe(
      false,
    );
  });

  it('Gegenprobe: ohne die Wand sieht derselbe Räuber vom selben Platz den Gurt', async () => {
    const open: LevelDef = { ...LEVEL, boxes: [FLOOR] };
    const { r, robbers, strip } = await laid([BEHIND], {}, open);
    r.run(5);
    const records = stripRecords(robbers[0]!);
    expect(records.length).toBeGreaterThan(0);
    expect(records[0]!.record.id).toBe(strip.id);
  });

  it('wer aus der Sicht geht, bekommt Removed', async () => {
    const { r, robbers, strip } = await laid([BESIDE]);
    const robber = robbers[0]!;
    r.run(5);
    expect(stripRecords(robber).length).toBeGreaterThan(0);
    expect(removedTicks(robber, strip.id)).toEqual([]);
    // Hinter die Wand: Nach dem Nachlauf verschwindet der Gurt beim Client.
    stand(robber, BEHIND);
    r.run(r.h.world.limits.fog.lingerTicks + 5);
    expect(removedTicks(robber, strip.id)).toHaveLength(1);
    // Und dort bleibt es still, solange er hinter der Wand steht.
    const count = stripRecords(robber).length;
    r.run(30);
    expect(stripRecords(robber).length).toBe(count);
  });

  it(`Removed nach dem Einsammeln (${SPIKE_PICKUP_TICKS} Ticks)`, async () => {
    const { r, cop, robbers, strip } = await laid([BESIDE]);
    const robber = robbers[0]!;
    r.run(5);
    expect(stripRecords(robber).length).toBeGreaterThan(0);
    expect(act(cop, r.h, ActionKind.SpikeStrip, 1)).toBe(ACTION_OK);
    r.run(SPIKE_PICKUP_TICKS - 1);
    expect(r.ptools.strips()).toEqual([strip]);
    expect(removedTicks(robber, strip.id)).toEqual([]);
    r.run(2);
    expect(r.ptools.strips()).toEqual([]);
    expect(removedTicks(robber, strip.id)).toHaveLength(1);
    // Danach kommt nichts mehr über diese ID.
    const count = stripRecords(robber).length;
    r.run(20);
    expect(stripRecords(robber).length).toBe(count);
    expect(removedTicks(robber, strip.id)).toHaveLength(1);
  });

  it('Removed nach Ablauf der Liegezeit', async () => {
    const stripTicks = 200;
    const { r, robbers, strip } = await laid([BESIDE], { ptools: { stripTicks } });
    const robber = robbers[0]!;
    r.run(5);
    expect(stripRecords(robber).length).toBeGreaterThan(0);
    // Bis zum Ablauf kein Removed. Im Tick, in dem ptools den Gurt entfernt, kommt es.
    let ticks = 5;
    while (r.ptools.strips().length > 0 && ticks < stripTicks + 10) {
      expect(removedTicks(robber, strip.id)).toEqual([]);
      r.run(1);
      ticks++;
    }
    expect(r.ptools.strips()).toEqual([]);
    expect(ticks).toBeGreaterThanOrEqual(stripTicks - 1);
    expect(ticks).toBeLessThanOrEqual(stripTicks + 1);
    expect(removedTicks(robber, strip.id)).toHaveLength(1);
  });
});
