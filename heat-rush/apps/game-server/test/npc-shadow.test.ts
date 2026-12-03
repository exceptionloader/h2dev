/**
 * Schattenregel (docs/design/M5.md 4.4, Abschnitt 7 "NPC als Sonar"): Ohne Sichtlinie bleibt ein
 * gestörter NPC für den Betrachter auf dem Plan. Differenztest: zwei Läufe mit gleichem
 * Startwert, im zweiten stört ein verdeckter Spieler den Verkehr. Was ein Betrachter ohne
 * Sichtlinie bekommt, ist Byte für Byte gleich: über den gestörten NPC und über alles andere. Wer
 * Sichtlinie hat, sieht die Störung.
 *
 * Dafür hat jedes Plan-Fahrzeug einen festen Platz im NpcStore (world/npcs.ts), und gestörte NPCs
 * belegen ihren Platz im Kontingent ihrer Plan-Zelle weiter (traffic.ts): Eine Störung verschiebt
 * weder, welcher Platz ein später erscheinendes Plan-Fahrzeug bekommt, noch welches erscheint.
 */
import { GRAYBOX_LEVEL, type BoxDef, type LevelDef } from '@heatrush/content';
import { decodeServerMessage, type SnapshotMessage } from '@heatrush/protocol';
import { afterEach, describe, expect, it } from 'vitest';
import { PORTSOLANO_SERVER, type PortSolanoServerDef } from '../src/content/portsolano.server';
import type { VehiclesApi } from '../src/systems/api';
import type { InterestSystem } from '../src/systems/interest';
import { yawUnitsOf } from '../src/systems/traffic';
import { recordObjectIds } from '../src/visibility/pvs';
import { OpenPvs } from '../src/visibility/types';
import { NpcFlag, NpcKind, NpcState } from '../src/world/npcs';
import type { Player } from '../src/world/player';
import { createHarness, type FakeConnection, type Harness } from './helpers';

const FLOOR: BoxDef = {
  id: 'floor',
  kind: 'ground',
  center: [512, -1, 512],
  halfExtents: [720, 1, 720],
};

/** Ein Raum ohne Öffnung (Wände 4 m, Dach) um den Punkt (x, z): Von innen sieht man nichts. */
function room(x: number, z: number): BoxDef[] {
  const half = 3;
  return [
    { id: 'room-n', kind: 'wall', center: [x, 2, z + half], halfExtents: [half + 0.5, 2, 0.5] },
    { id: 'room-s', kind: 'wall', center: [x, 2, z - half], halfExtents: [half + 0.5, 2, 0.5] },
    { id: 'room-e', kind: 'wall', center: [x + half, 2, z], halfExtents: [0.5, 2, half + 0.5] },
    { id: 'room-w', kind: 'wall', center: [x - half, 2, z], halfExtents: [0.5, 2, half + 0.5] },
    {
      id: 'room-roof',
      kind: 'wall',
      center: [x, 4.25, z],
      halfExtents: [half + 0.5, 0.25, half + 0.5],
    },
  ];
}

const CONTENT: PortSolanoServerDef = { ...PORTSOLANO_SERVER, cameras: [] };

/** Ein Punkt auf einer Fahrspur in Bezirk 1 (wie in traffic.test.ts). */
function laneSpot(): { x: number; z: number } {
  const circuit = CONTENT.laneGraph.circuits.find((c) => !c.outer && c.district === 1)!;
  return { x: circuit.sections[5]!, z: circuit.sections[6]! };
}

const SPOT = laneSpot();
/** Der Raum des Betrachters liegt 40 m neben der Spur, in Reichweite der NPC-Übertragung. */
const HIDDEN = { x: SPOT.x + 28, z: SPOT.z + 28 };

const LEVEL: LevelDef = {
  ...GRAYBOX_LEVEL,
  boxes: [FLOOR, ...room(HIDDEN.x, HIDDEN.z)],
  bounds: { center: [512, 40, 512], halfExtents: [720, 80, 720] },
  safeZones: [],
};

const runs: Harness[] = [];

afterEach(() => {
  for (const run of runs.splice(0)) run.dispose();
});

interface Run {
  h: Harness;
  viewer: FakeConnection;
  watcher: FakeConnection;
  robber: Player;
  /** Jedes Paket an den Betrachter im Raum, roh und in Reihenfolge, als Hex-Text. */
  viewerBytes: string[];
}

/** Zeichnet die Rohbytes jedes Pakets an conn auf (vor dem Dekodieren im FakeConnection). */
function recordBytes(conn: FakeConnection): string[] {
  const frames: string[] = [];
  const send = conn.send.bind(conn);
  conn.send = (bytes: Uint8Array): void => {
    frames.push(Buffer.from(bytes).toString('hex'));
    send(bytes);
  };
  return frames;
}

function place(player: Player, x: number, z: number): void {
  player.state = { x, y: 0.05, z, vx: 0, vy: 0, vz: 0, flags: 0 };
}

async function start(): Promise<Run> {
  const h = await createHarness({
    level: LEVEL,
    content: CONTENT,
    pvs: new OpenPvs(LEVEL, recordObjectIds(LEVEL, CONTENT)),
  });
  runs.push(h);
  const viewer = h.join('v', 'v');
  const viewerBytes = recordBytes(viewer);
  const watcher = h.join('w', 'w');
  h.join('r', 'r');
  const robber = h.player('r');
  place(h.player('v'), HIDDEN.x, HIDDEN.z);
  place(h.player('w'), SPOT.x + 25, SPOT.z);
  place(robber, SPOT.x, SPOT.z);
  return { h, viewer, watcher, robber, viewerBytes };
}

/** Alle Figuren stehen still an ihrer Stelle, jede schickt eine Eingabe ohne Tasten. */
function step(run: Run, ticks: number): void {
  const players = [...run.h.world.players.values()];
  const spots = players.map((p) => ({ p, x: p.state.x, z: p.state.z }));
  for (let i = 0; i < ticks; i++) {
    for (const conn of [run.viewer, run.watcher]) {
      run.h.input(conn, { tick: run.h.shard.currentTick + 1 });
    }
    run.h.ticks(1, () => {
      for (const { p, x, z } of spots) place(p, x, z);
    });
  }
}

/**
 * Was der Betrachter pro Snapshot über ein Handle bekommt (Datensatz im Abschnitt Vehicles oder
 * Entities, Removed), als Text. Leer: in diesem Tick nichts.
 */
function recordsOf(conn: FakeConnection, handle: number): string[] {
  return conn.sent
    .filter((m): m is SnapshotMessage => m.type === 'snapshot')
    .map((m) =>
      JSON.stringify([
        m.vehicles.filter((r) => r.handle === handle),
        m.entities.filter((r) => r.handle === handle),
        m.removed.includes(handle),
      ]),
    )
    .map((text) => (text === '[[],[],false]' ? '' : text));
}

/** Felder, die Handles tragen: Sie werden in die Reihenfolge ihres ersten Auftretens übersetzt. */
const HANDLE_FIELDS = new Set([
  'handle',
  'removed',
  'seats',
  'vehicle',
  'shooter',
  'victim',
  'suspect',
  'target',
  'activityTarget',
]);

/**
 * Jedes Paket an den Betrachter als Text, mit allen Feldern, aber Handles als laufende Nummer
 * ihres ersten Auftretens im Strom (0 bleibt 0).
 */
function canonicalFrames(frames: readonly string[]): string[] {
  const order = new Map<number, number>();
  const rename = (value: unknown): unknown => {
    if (typeof value === 'number') {
      if (value === 0) return 0;
      if (!order.has(value)) order.set(value, order.size + 1);
      return `h${order.get(value)!}`;
    }
    return Array.isArray(value) ? value.map(rename) : value;
  };
  const walk = (value: unknown): unknown => {
    if (Array.isArray(value)) return value.map(walk);
    if (value === null || typeof value !== 'object') return value;
    const out: Record<string, unknown> = {};
    for (const [key, field] of Object.entries(value)) {
      out[key] = HANDLE_FIELDS.has(key) ? rename(field) : walk(field);
    }
    return out;
  };
  return frames.map((hex) =>
    JSON.stringify(walk(decodeServerMessage(new Uint8Array(Buffer.from(hex, 'hex'))))),
  );
}

/** Ein fahrendes NPC-Fahrzeug nahe der Spur, das der Betrachter als NPC übertragen bekommt. */
function movingCar(run: Run): number {
  const npcs = run.h.world.npcs;
  const interest = run.h.system<InterestSystem>('interest');
  const viewer = run.h.player('v');
  for (let npc = 0; npc < npcs.capacity; npc++) {
    if (npcs.kind[npc] !== NpcKind.Car || (npcs.flags[npc]! & NpcFlag.Parked) !== 0) continue;
    if (!(npcs.speed[npc]! > 7)) continue;
    if (Math.hypot(npcs.x[npc]! - SPOT.x, npcs.z[npc]! - SPOT.z) > 40) continue;
    if (interest.handleOfRef(viewer, { kind: 'npc', id: npc }) === 0) continue;
    return npc;
  }
  return -1;
}

describe('npc-shadow: Differenztest (docs/design/M5.md 7 "NPC als Sonar")', () => {
  it('ein verdeckter Störer ändert nichts an dem, was der Betrachter ohne Sichtlinie vom NPC bekommt', async () => {
    const quiet = await start();
    const loud = await start();
    step(quiet, 3);
    step(loud, 3);
    const npc = movingCar(loud);
    expect(npc).toBeGreaterThanOrEqual(0);
    expect(movingCar(quiet)).toBe(npc);

    // Lauf 2: ein Fahrzeug quer vor das NPC-Fahrzeug. Es bremst und wird gestört.
    const npcs = loud.h.world.npcs;
    const yaw = npcs.yaw[npc]!;
    const ahead = {
      x: npcs.x[npc]! + Math.sin(yaw) * 9,
      y: 0,
      z: npcs.z[npc]! + Math.cos(yaw) * 9,
    };
    loud.h.system<VehiclesApi>('vehicles').spawn(1, ahead, yawUnitsOf(yaw + Math.PI / 2), 'owned');
    step(quiet, 60);
    step(loud, 60);
    expect(npcs.state[npc]).toBe(NpcState.Disturbed);
    expect(quiet.h.world.npcs.state[npc]).toBe(NpcState.Plan);

    // Der Betrachter im Raum bekommt den gestörten NPC weiter, als Schatten auf dem Plan: unter
    // demselben Handle, Tick für Tick mit denselben Datensätzen wie ohne Störung.
    const viewerHandle = loud.h
      .system<InterestSystem>('interest')
      .handleOfRef(loud.h.player('v'), { kind: 'npc', id: npc });
    expect(viewerHandle).not.toBe(0);
    expect(
      quiet.h
        .system<InterestSystem>('interest')
        .handleOfRef(quiet.h.player('v'), { kind: 'npc', id: npc }),
    ).toBe(viewerHandle);
    expect(recordsOf(loud.viewer, viewerHandle)).toEqual(recordsOf(quiet.viewer, viewerHandle));
    expect(recordsOf(loud.viewer, viewerHandle).filter((r) => r !== '').length).toBeGreaterThan(5);
    // Und nichts an den Betrachter unterscheidet die beiden Läufe: kein anderes Fahrzeug erscheint,
    // keines verschiebt sich, kein Datensatz wird voll. Verglichen wird jedes Paket vollständig,
    // nur die Werte der Handles in der Reihenfolge ihres ersten Auftretens: interest zieht neue
    // Handles aus dem gemeinsamen world.random, und der Beobachter mit Sichtlinie bekommt im lauten
    // Lauf neue Handles (docs/OFFEN.md, M5: Handles je Betrachter).
    expect(quiet.viewerBytes.length).toBeGreaterThan(60);
    expect(loud.viewerBytes.length).toBe(quiet.viewerBytes.length);
    const quietFrames = canonicalFrames(quiet.viewerBytes);
    const loudFrames = canonicalFrames(loud.viewerBytes);
    const firstDiff = loudFrames.findIndex((frame, i) => frame !== quietFrames[i]);
    expect(firstDiff === -1 ? '' : `${firstDiff}: ${loudFrames[firstDiff]}`).toBe('');

    // Gegenprobe: Wer Sichtlinie hat, sieht die Störung (sonst bewiese der Test nichts).
    const watcherHandle = loud.h
      .system<InterestSystem>('interest')
      .handleOfRef(loud.h.player('w'), { kind: 'npc', id: npc });
    expect(watcherHandle).not.toBe(0);
    expect(recordsOf(loud.watcher, watcherHandle)).not.toEqual(
      recordsOf(quiet.watcher, watcherHandle),
    );
  });
});
