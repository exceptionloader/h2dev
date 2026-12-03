import { FOGTEST_LEVEL, FOGTEST_MARKS } from '@heatrush/content';
import {
  BAG_ID_BASE,
  EntityKind,
  EventType,
  LootTier,
  ObjectKind,
  ID_SELF,
  ShotImpact,
  emptySelfState,
  encodeServerMessage,
  fullEntityRecord,
  packLook,
  quantizePos,
} from '@heatrush/protocol';
import { beforeAll, describe, expect, it } from 'vitest';
import {
  captureRecords,
  checkCapture,
  ensurePvs,
  formatReport,
  runCapture,
  type PreparedPvs,
} from '../../../tools/fogcheck/src/index';
import { CaptureKind, CaptureRecorder, VisBit, type Player } from '../src/index';
import { ScriptedVisibility, createHarness, type FakeConnection, type Harness } from './helpers';

/**
 * Abnahme "Mitschnitt" (docs/design/M3.md 1.3 und 8.3 Punkt 1, Prompt Kapitel 12 M3): Kein Byte
 * an einen Client handelt von einer Figur, die er laut Server nicht sehen konnte. Hier läuft
 * die Kurzfassung im Zeitraffer, die lange Fassung ist "pnpm fog:capture" (10 Minuten Echtzeit).
 * CAPTURE_TICKS stellt die Länge ein.
 */
const TICKS = Number(process.env.CAPTURE_TICKS ?? 3600);
const BOTS = 80;
const ROOM = FOGTEST_MARKS.sealedRoom;

let prepared: PreparedPvs;

beforeAll(async () => {
  prepared = await ensurePvs(FOGTEST_LEVEL);
}, 180_000);

function concat(chunks: readonly Uint8Array[]): Uint8Array {
  const out = new Uint8Array(chunks.reduce((sum, chunk) => sum + chunk.byteLength, 0));
  let at = 0;
  for (const chunk of chunks) {
    out.set(chunk, at);
    at += chunk.byteLength;
  }
  return out;
}

/** Ein Datensatz "gesendet", wie der CaptureRecorder ihn schreibt. */
function sentRecord(tick: number, viewer: number, bytes: Uint8Array): Uint8Array {
  const out = new Uint8Array(9 + bytes.byteLength);
  const view = new DataView(out.buffer);
  view.setUint8(0, CaptureKind.Sent);
  view.setUint32(1, tick, true);
  view.setUint16(5, viewer, true);
  view.setUint16(7, bytes.byteLength, true);
  out.set(bytes, 9);
  return out;
}

interface Scene {
  h: Harness;
  recorder: CaptureRecorder;
  viewer: FakeConnection;
  hidden: FakeConnection;
  viewerPlayer: Player;
  hiddenPlayer: Player;
  run(ticks: number): void;
}

/**
 * Zwei Figuren im Blockviertel: eine steht im Raum ohne Öffnung, die andere 5 m davor. Mit
 * visibility lässt sich ein kaputter Server nachstellen, der trotzdem überträgt.
 */
async function sealedScene(visibility?: ScriptedVisibility): Promise<Scene> {
  const recorder = new CaptureRecorder(FOGTEST_LEVEL.id);
  const h = await createHarness({
    level: FOGTEST_LEVEL,
    capture: recorder,
    ...(visibility ? { visibility } : {}),
  });
  recorder.bind(h.world);
  const viewer = h.join('viewer');
  const hidden = h.join('hidden', 'hidden', { side: 'police' });
  const viewerPlayer = h.player('viewer');
  const hiddenPlayer = h.player('hidden');
  const at = (point: readonly [number, number, number]) => ({
    x: point[0],
    y: point[1],
    z: point[2],
    vx: 0,
    vy: 0,
    vz: 0,
    flags: 0,
  });
  viewerPlayer.state = at(ROOM.outside);
  hiddenPlayer.state = at(ROOM.inside);
  return {
    h,
    recorder,
    viewer,
    hidden,
    viewerPlayer,
    hiddenPlayer,
    run(ticks) {
      for (let index = 0; index < ticks; index++) {
        h.input(viewer, { tick: h.shard.currentTick + 1 });
        h.input(hidden, { tick: h.shard.currentTick + 1 });
        h.ticks(1);
      }
    },
  };
}

describe('Mitschnitt mit 80 Bots (Kurzfassung im Zeitraffer)', () => {
  it(
    `enthält über ${TICKS} Ticks keine Figur, die laut Server unsichtbar war`,
    { timeout: 900_000 },
    async () => {
      const chunks: Uint8Array[] = [];
      const result = await runCapture({
        level: FOGTEST_LEVEL,
        bots: BOTS,
        ticks: TICKS,
        mode: 'lockstep',
        worker: true,
        pvsFile: prepared.file,
        seed: 3,
        sink: (chunk) => chunks.push(chunk),
        // Die Seiten beginnen 180 m auseinander: Zuerst laufen alle in die mittleren Blöcke.
        first: { minX: -56, maxX: 56, minZ: -56, maxZ: 56 },
        // Im Gleichschritt wartet der Test auf jeden Durchlauf. Der Abbruch nach 8 ms Echtzeit
        // hinge dann nur an der Last der Maschine und nicht am Server. Das Zeit-Budget prüft
        // fog-load.test.ts, das Strahlen-Budget gilt auch hier.
        limits: { fog: { passAbortMs: 1e9 } },
      });
      console.log(
        `Mitschnitt: ${result.ticks} Ticks in ${(result.wallMs / 1000).toFixed(1)} s, ` +
          `${(result.captureBytes / 1e6).toFixed(1)} MB, Bots ${JSON.stringify(result.started)}, ` +
          `Container ${result.containersOpened}, Tick p99 ${result.tickMs.p99.toFixed(2)} ms, ` +
          `Zähler ${JSON.stringify(result.counters)}`,
      );

      // Der Lauf ist gültig: niemand flog raus, kein Client sah ein ungültiges Paket.
      expect(result.ticks).toBe(TICKS);
      expect(result.kicks).toBe(0);
      expect(result.protocolErrors).toBe(0);
      expect(result.vis.workerRestarts).toBe(0);
      expect(result.vis.fallbacks).toBe(0);
      // Die Bots haben alles getan, was die Abnahme verlangt: laufen, schießen, verstecken,
      // Türen und Container öffnen, sterben.
      expect(result.started.walk).toBeGreaterThan(BOTS);
      expect(result.started.door).toBeGreaterThan(10);
      expect(result.started.hide).toBeGreaterThan(10);
      expect(result.started.container).toBeGreaterThan(10);
      expect(result.started.fight).toBeGreaterThan(10);
      expect(result.containersOpened).toBeGreaterThan(0);
      // Der Wächter aus 8.4: kein Schaden von einem Schützen, der dem Opfer nicht übertragen wurde.
      expect(result.counters.invisible_damage_total ?? 0).toBe(0);

      const report = await checkCapture(chunks, { level: FOGTEST_LEVEL });
      console.log(formatReport(report));
      expect(report.findings).toEqual([]);
      expect(report.ok).toBe(true);
      expect(report.ticks).toBe(TICKS);
      expect(report.viewers).toBe(BOTS);
      // Kein Eintrag aus Überlast oder Ausfall: Sonst bewiese der Lauf nichts.
      expect(report.reasons.fallback).toBe(0);
      expect(report.reasons.workerDown).toBe(0);
      // Jede Art von Eintrag und Datensatz kam vor und wurde geprüft.
      expect(report.reasons.potential).toBeGreaterThan(10_000);
      expect(report.reasons.linger).toBeGreaterThan(0);
      expect(report.reasons.forced).toBeGreaterThan(0);
      expect(report.reasons.team).toBeGreaterThan(0);
      expect(report.records).toBeGreaterThan(10_000);
      expect(report.removed).toBeGreaterThan(0);
      expect(report.objects).toBeGreaterThan(0);
      expect(report.markers).toBeGreaterThan(0);
      expect(report.eventHandles).toBeGreaterThan(0);
      expect(report.ghosts).toBe(0);
      // (b) 1 % der Einträge "potential", von der unabhängigen Referenz bestätigt.
      expect(report.referenceSampled).toBeGreaterThan(report.reasons.potential * 0.005);
      expect(report.findingCount.b).toBe(0);
      // (c) Es gab verborgene Figuren, und keine ihrer Positionen stand in einem Paket.
      expect(report.hiddenPairs).toBeGreaterThan(100_000);
      expect(report.findingCount.c).toBe(0);
      // Kapitel 9: Snapshot und Ereignisse eines Ticks bleiben unter 1.000 Byte.
      expect(report.maxTickBytes).toBeLessThanOrEqual(1000);
    },
  );
});

describe('Auswertung des Mitschnitts: Sie findet, was sie finden soll', () => {
  it('besteht einen ehrlichen Lauf und liest ihn auch in zerschnittenen Stücken', async () => {
    const scene = await sealedScene();
    scene.run(60);
    const chunks = scene.recorder.drain();
    // Der Server überträgt die Figur hinter der Wand nicht.
    expect(scene.h.handleOf(scene.viewer, scene.hiddenPlayer)).toBe(0);
    const report = await checkCapture(chunks, { level: FOGTEST_LEVEL, sampleRate: 1 });
    expect(report.findings).toEqual([]);
    expect(report.packets).toBeGreaterThan(100);
    expect(report.hiddenPairs).toBeGreaterThan(100);

    // Dieselben Bytes in Stücken von 7 und von 1.000 Byte: gleiche Datensätze.
    const whole = concat(chunks);
    const count = [...captureRecords([whole])].length;
    for (const size of [7, 1000]) {
      const pieces: Uint8Array[] = [];
      for (let at = 0; at < whole.byteLength; at += size)
        pieces.push(whole.subarray(at, at + size));
      expect([...captureRecords(pieces)]).toHaveLength(count);
    }
    // Ein abgeschnittener Mitschnitt fällt auf.
    expect(() => [...captureRecords([whole.subarray(0, whole.byteLength - 3)])]).toThrow();
    scene.h.dispose();
  });

  it('(b) meldet eine Figur, die der Server hinter einer geschlossenen Wand überträgt', async () => {
    // Ein kaputter Server: Die Sichtbarkeit behauptet, jeder sehe jeden.
    const scene = await sealedScene(new ScriptedVisibility());
    scene.run(10);
    expect(scene.h.handleOf(scene.viewer, scene.hiddenPlayer)).not.toBe(0);
    const report = await checkCapture(scene.recorder.drain(), {
      level: FOGTEST_LEVEL,
      sampleRate: 1,
    });
    expect(report.ok).toBe(false);
    expect(report.findingCount.b).toBeGreaterThan(10);
    expect(report.findings[0]!.detail).toContain('keine mögliche Sicht');
    // (a) und (c) sind dabei sauber: Was übertragen wurde, stand auch im Protokoll.
    expect(report.findingCount.a).toBe(0);
    expect(report.findingCount.c).toBe(0);
    scene.h.dispose();
  });

  it('(a) und (c) melden einen Datensatz ohne Eintrag mit der Lage einer verborgenen Figur', async () => {
    const scene = await sealedScene();
    scene.run(30);
    const chunks = scene.recorder.drain();
    const tick = scene.h.shard.currentTick;
    const spot = scene.hiddenPlayer.state;
    // Ein Server, der der Figur vor der Wand doch einen Datensatz über die dahinter schickt.
    const leak = encodeServerMessage({
      type: 'snapshot',
      tick,
      lead: 0,
      selfMask: 0,
      self: emptySelfState(),
      removed: [],
      entities: [
        fullEntityRecord(4242, {
          kind: EntityKind.Character,
          x: quantizePos(spot.x),
          y: quantizePos(spot.y),
          z: quantizePos(spot.z),
          yaw: 0,
          pose: 0,
          status: 0,
          look: packLook({ weapon: 0, outfit: 32, loot: 0, hot: false, heat: 0 }),
          activity: 0,
          left: 0,
        }),
      ],
      objects: [],
      team: [],
    });
    const report = await checkCapture([...chunks, sentRecord(tick, scene.viewerPlayer.id, leak)], {
      level: FOGTEST_LEVEL,
      reference: false,
    });
    expect(report.ok).toBe(false);
    expect(report.findingCount.a).toBe(1);
    expect(report.findingCount.c).toBe(1);
    expect(report.findings.map((finding) => finding.detail).join('\n')).toContain('als i24');
    scene.h.dispose();
  });

  it('(c) meldet die Lage einer verborgenen Figur auch als f32 in einem Ereignis', async () => {
    const scene = await sealedScene();
    scene.run(30);
    const chunks = scene.recorder.drain();
    const tick = scene.h.shard.currentTick;
    const spot = scene.hiddenPlayer.state;
    const leak = encodeServerMessage({
      type: 'events',
      tick,
      events: [
        {
          type: EventType.Shot,
          shooter: ID_SELF,
          weapon: 1,
          ox: spot.x,
          oy: spot.y,
          oz: spot.z,
          ex: 5,
          ey: 1,
          ez: 5,
          impact: ShotImpact.World,
        },
      ],
    });
    const report = await checkCapture([...chunks, sentRecord(tick, scene.viewerPlayer.id, leak)], {
      level: FOGTEST_LEVEL,
      reference: false,
    });
    expect(report.findingCount.c).toBe(1);
    expect(report.findings[0]!.detail).toContain('als f32');
    scene.h.dispose();
  });

  it('(a) prüft Taschen gegen die Welt-Ziele des Betrachters, auch beim Verschwinden', async () => {
    // Seit M4 stehen Taschen und der Hubschrauber als Objekte im Snapshot und in Removed. Der
    // Mitschnitt nennt die Welt-Ziele des Betrachters mit den Objekten in Sicht.
    const scene = await sealedScene();
    scene.run(30);
    const tick = scene.h.shard.currentTick;
    const viewer = scene.viewerPlayer;
    const known = BAG_ID_BASE + 17;
    const unseen = BAG_ID_BASE + 18;
    const snapshot = (at: number, objects: number[], removed: number[]): Uint8Array =>
      encodeServerMessage({
        type: 'snapshot',
        tick: at,
        lead: 0,
        selfMask: 0,
        self: emptySelfState(),
        removed,
        entities: [],
        objects: objects.map((id) => ({
          id,
          kind: ObjectKind.Bag,
          state: 0,
          tier: LootTier.Bag,
          x: quantizePos(1.5),
          y: quantizePos(0.2),
          z: quantizePos(-3.25),
        })),
        team: [],
      });
    const view = (worldTargets: number[]) => ({
      entities: [],
      objects: [],
      worldTargets,
      team: [],
    });
    // Tick 1: Die bekannte Tasche ist Welt-Ziel des Betrachters, die zweite nicht.
    scene.recorder.interest(tick + 1, viewer, view([known]));
    scene.recorder.sent(tick + 1, viewer, snapshot(tick + 1, [known, unseen], []));
    // Tick 2: Beide verschwinden. Removed für die nie gemeldete Tasche verriete sie.
    scene.recorder.interest(tick + 2, viewer, view([]));
    scene.recorder.sent(tick + 2, viewer, snapshot(tick + 2, [], [known, BAG_ID_BASE + 19]));
    const chunks = scene.recorder.drain();
    const records = [...captureRecords(chunks)];
    const logged = records.find(
      (record) => record.kind === CaptureKind.Interest && record.tick === tick + 1,
    );
    expect(logged?.kind === CaptureKind.Interest ? logged.objects : null).toEqual([known]);
    const report = await checkCapture(chunks, { level: FOGTEST_LEVEL, reference: false });
    const details = report.findings.map((finding) => finding.detail);
    expect(details).toEqual([
      `Objekt ${unseen} gemeldet, ohne in Sicht zu sein`,
      `Removed für Objekt ${BAG_ID_BASE + 19}, das der Client nicht hält`,
    ]);
    scene.h.dispose();
  });

  it('erklärt einen Lauf mit Einträgen aus der Rückfallregel für ungültig', async () => {
    const visibility = new ScriptedVisibility();
    visibility.defaultBits = VisBit.Potential | VisBit.Fallback;
    const scene = await sealedScene(visibility);
    scene.run(20);
    const report = await checkCapture(scene.recorder.drain(), {
      level: FOGTEST_LEVEL,
      reference: false,
    });
    expect(report.ok).toBe(false);
    expect(report.reasons.fallback).toBeGreaterThan(0);
    expect(report.findingCount.invalid).toBe(report.reasons.fallback);
    scene.h.dispose();
  });

  it('besteht keinen leeren Mitschnitt', async () => {
    const report = await checkCapture([], { level: FOGTEST_LEVEL, reference: false });
    expect(report.ok).toBe(false);
    expect(report.ticks).toBe(0);
  });
});
