/**
 * Delta-Snapshots (docs/design/M3.md 2.3 und 4.5): Aus den Paketen des Servers entsteht beim
 * Client nach jedem Tick genau der Stand, den der Server ihm schuldet. Der Client ist hier das
 * echte Modell aus packages/client-core (SnapshotState), nicht ein Nachbau im Test.
 */
import { SnapshotState } from '@heatrush/client-core';
import { FOGTEST_LEVEL } from '@heatrush/content';
import {
  Button,
  EntityField,
  EntityKind,
  MAX_SNAPSHOT_BYTES,
  ObjectKind,
  ObjectState,
  PROTOCOL_VERSION,
  PlayerStatus,
  ROUND_MESSAGE_BYTES,
  ENV_MESSAGE_BYTES,
  SELF_FIELD_MASK,
  SelfField,
  applyEntityRecord,
  decodeServerMessage,
  diffEntityState,
  emptySelfState,
  encodeServerMessage,
  isTeamSlot,
  objectRecordSize,
  quantizeMarker,
  unpackLook,
  type EntityRecord,
  type EntityState,
  type SnapshotMessage,
} from '@heatrush/protocol';
import { afterEach, describe, expect, it } from 'vitest';
import {
  CaptureKind,
  CaptureRecorder,
  DEFAULT_LIMITS,
  SnapshotWriter,
  blankEntityRecord,
  blankEntityState,
  diffEntity,
  fullRecord,
  quantizeView,
  readCapture,
  readCaptureHeader,
  type CaptureInterest,
  type InterestSystem,
  type LifecycleSystem,
  type MovementApi,
  type Player,
} from '../src/index';
import { createHarness, type FakeConnection, type Harness, type HarnessOptions } from './helpers';

/**
 * Seit M5: ganzer eigener Zustand einer Figur zu Fuß (fullSelfMask). Drive bekommt nur der
 * Fahrer, ein leerer Sitz und leere Polizei-Werkzeuge stehen nicht im ersten Snapshot.
 */
const FOOT_SELF_MASK = SELF_FIELD_MASK & ~SelfField.Drive & ~SelfField.Seat & ~SelfField.Police;

let h: Harness;

afterEach(() => h?.dispose());

/** Was ein Client hält: Jeder Snapshot seiner Verbindung läuft durch das Modell des Clients. */
class Mirror {
  readonly state = new SnapshotState();
  private index = 0;

  constructor(readonly conn: FakeConnection) {}

  /** Wendet alle neuen Snapshots an und liefert sie. Ein unpassendes Delta wirft hier. */
  sync(): SnapshotMessage[] {
    const fresh: SnapshotMessage[] = [];
    for (; this.index < this.conn.sent.length; this.index++) {
      const message = this.conn.sent[this.index]!;
      if (message.type !== 'snapshot') continue;
      this.state.apply(message);
      fresh.push(message);
    }
    return fresh;
  }
}

/** Der Stand, den der Server einem Betrachter für eine Figur schuldet, in Leitungs-Einheiten. */
function owed(probe: SnapshotWriter, viewer: Player, target: Player, tier: number): EntityState {
  const state = blankEntityState();
  expect(quantizeView(probe.entityOf(viewer, target), tier, state)).toBe(true);
  return state;
}

function rng(seedInit: number): () => number {
  let seed = seedInit;
  return () => {
    seed ^= seed << 13;
    seed ^= seed >>> 17;
    seed ^= seed << 5;
    return (seed >>> 0) / 0x100000000;
  };
}

const everyone = (conns: readonly FakeConnection[]) => (): void =>
  conns.forEach((conn) => h.input(conn));

describe('Delta-Kodierung (net/delta.ts)', () => {
  it('liefert für jedes Paar aus altem und neuem Stand einen Datensatz, der genau zum neuen führt', () => {
    const random = rng(0xde17a);
    const pick = (max: number): number => Math.floor(random() * max);
    const randomState = (near?: EntityState): EntityState => {
      // Mal ein kleiner Schritt (Pos8), mal ein großer (Pos16), mal quer durch die Welt (voll).
      const span = [3, 40, 3000, 70_000][pick(4)]!;
      const step = (): number => pick(span * 2 + 1) - span;
      return {
        kind: EntityKind.Character,
        x: (near?.x ?? 0) + step(),
        y: Math.max(-0x8000, Math.min(0x7fff, (near?.y ?? 0) + Math.round(step() / 4))),
        z: (near?.z ?? 0) + step(),
        yaw: random() < 0.5 && near ? near.yaw : pick(256),
        pose: random() < 0.5 && near ? near.pose : pick(256),
        status: random() < 0.7 && near ? near.status : (pick(6) as PlayerStatus),
        look: random() < 0.7 && near ? near.look : pick(6) | (pick(64) << 3) | (pick(6) << 12),
        activity: random() < 0.7 && near ? near.activity : (pick(5) as EntityState['activity']),
        left: random() < 0.7 && near ? near.left : pick(256),
      };
    };
    const record = blankEntityRecord();
    const sizes = new Set<number>();
    for (let round = 0; round < 20_000; round++) {
      const sent = randomState();
      const next = random() < 0.05 ? { ...sent } : randomState(sent);
      const size = diffEntity(300, sent, next, record);
      const reference = diffEntityState(300, sent, next);
      if (size === 0) {
        expect(reference).toBeNull();
        expect(next).toEqual(sent);
        continue;
      }
      sizes.add(size);
      // Derselbe Datensatz wie die Referenz im Protokoll, und der Client kommt damit bei next an.
      expect(record).toEqual(reference);
      expect(applyEntityRecord(sent, { ...record })).toEqual(next);
      // Die gemeldete Größe stimmt mit den Bytes auf der Leitung überein.
      expect(encodeOne(record)).toBe(size);
    }
    // Vom kleinsten Delta (ein Feld) bis zum vollen Datensatz kam alles vor.
    expect(Math.min(...sizes)).toBe(4);
    expect(Math.max(...sizes)).toBe(19);
    expect(fullRecord(300, randomState(), record)).toBe(19);
    expect(record.mask).toBe(EntityField.Full);
  });
});

/** Bytes eines einzelnen Datensatzes auf der Leitung: Snapshot mit ihm minus Snapshot ohne. */
function encodeOne(record: EntityRecord): number {
  const base: SnapshotMessage = {
    type: 'snapshot',
    tick: 1,
    lead: 0,
    selfMask: 0,
    self: emptySelfState(),
    removed: [],
    entities: [],
    vehicles: [],
    objects: [],
    team: [],
  };
  const bytes = encodeServerMessage({ ...base, entities: [record] });
  // Der strenge Decoder des Clients nimmt an, was der Server kodiert.
  expect(decodeServerMessage(bytes).type).toBe('snapshot');
  // Ohne den Abschnitt selbst (ein Byte für die Zahl der Datensätze).
  return bytes.byteLength - encodeServerMessage(base).byteLength - 1;
}

describe('Der Client hält nach jedem Tick den Stand des Servers', () => {
  it('über 20 Sekunden mit Laufen, Schießen, Nachladen, Sterben und wechselnder Sicht', async () => {
    const options: HarnessOptions = {
      // Die Sicht wechselt alle paar Ticks pro Paar: Figuren tauchen auf und verschwinden.
      visible: (viewer, target) =>
        ((h.world.tick >> 4) * 7 + viewer.id * 13 + target.id * 5) % 4 !== 0,
    };
    h = await createHarness(options);
    const conns = [
      ...Array.from({ length: 3 }, (_, i) => h.join(`crew-${i}`)),
      ...Array.from({ length: 2 }, (_, i) => h.join(`team-${i}`, `Team ${i}`, { party: 4 })),
      ...Array.from({ length: 3 }, (_, i) => h.join(`cop-${i}`, `Cop ${i}`, { side: 'police' })),
    ];
    const probe = new SnapshotWriter(h.world);
    const interest = h.system<InterestSystem>('interest');
    const mirrors = conns.map((conn) => new Mirror(conn));
    const random = rng(0x5eed5);
    const inputs = conns.map(() => ({ yaw: 0, pitch: 0, buttons: 0, slot: 0, moveX: 0 }));
    let records = 0;
    let fulls = 0;
    let removals = 0;
    for (let tick = 0; tick < 600; tick++) {
      conns.forEach((conn, index) => {
        const input = inputs[index]!;
        if (tick % 20 === (index * 3) % 20) {
          input.yaw = Math.floor(random() * 65536);
          input.pitch = Math.floor(random() * 4000) - 2000;
          input.moveX = Math.floor(random() * 255) - 127;
          input.slot = Math.floor(random() * 3);
          input.buttons =
            (random() < 0.5 ? Button.Sprint : 0) |
            (random() < 0.2 ? Button.Jump : 0) |
            (random() < 0.4 ? Button.Fire : 0) |
            (random() < 0.3 ? Button.Aim : 0) |
            (random() < 0.2 ? Button.Reload : 0) |
            (random() < 0.1 ? Button.Surrender : 0);
        }
        h.input(conn, { ...input, moveZ: 127 });
      });
      h.ticks(1);
      mirrors.forEach((mirror) => {
        const before = new Set(mirror.state.entities.keys());
        const snapshots = mirror.sync();
        const viewer = h.playerOf(mirror.conn);
        // Genau ein Snapshot pro Tick, nie über dem Budget.
        expect(snapshots).toHaveLength(1);
        const snapshot = snapshots[0]!;
        expect(snapshot.tick).toBe(h.world.tick);
        const view = interest.view(viewer);

        // Entitäten: genau die des Interest-Sets, jede mit dem Stand von jetzt.
        expect([...mirror.state.entities.keys()].sort()).toEqual(
          view.entities.map((entry) => entry.handle).sort(),
        );
        for (const entry of view.entities) {
          expect(mirror.state.entities.get(entry.handle)).toEqual(
            owed(probe, viewer, entry.target, entry.tier),
          );
        }
        // Eigener Zustand: Feld für Feld der des Servers, auch die Restzeit des Status, die
        // der Client zwischen zwei Meldungen selbst herunterzählt.
        expect(mirror.state.self).toEqual(probe.selfOf(viewer));
        // Team: wer nicht als Figur kommt, steht als Marker da.
        expect([...mirror.state.team.keys()].sort()).toEqual(
          view.team.map((member) => member.slot).sort(),
        );

        // Volle Datensätze nur für Neues oder ausdrücklich neu Übertragenes.
        for (const record of snapshot.entities) {
          records++;
          if ((record.mask & EntityField.Full) === 0) continue;
          fulls++;
          const entry = view.entities.find((candidate) => candidate.handle === record.handle)!;
          expect(!before.has(record.handle) || entry.fresh).toBe(true);
        }
        removals += snapshot.removed.length;
      });
    }
    // Es ist wirklich etwas passiert: Figuren kamen und gingen, und fast alles lief als Delta.
    expect(removals).toBeGreaterThan(50);
    expect(fulls).toBeGreaterThan(50);
    expect(fulls).toBeLessThan(records / 10);
    for (const conn of conns) expect(conn.maxMessageBytes).toBeLessThanOrEqual(MAX_SNAPSHOT_BYTES);
  });

  it('sendet für eine geradeaus laufende Figur sechs Byte pro Tick und für eine stehende nichts', async () => {
    h = await createHarness({ visible: () => true });
    const watcher = h.join('watcher');
    const runner = h.join('runner');
    const mirror = new Mirror(watcher);
    const run = (): void => {
      h.input(watcher);
      h.input(runner, { moveZ: 127, buttons: Button.Sprint });
    };
    // Anlaufen lassen: Die ersten Eingaben liegen noch im Puffer des Servers.
    h.ticks(20, everyone([watcher, runner]));
    h.ticks(10, run);
    mirror.sync();
    const sizes: number[] = [];
    let last = watcher.totalBytes;
    for (let tick = 0; tick < 20; tick++) {
      h.ticks(1, run);
      sizes.push(watcher.totalBytes - last);
      last = watcher.totalBytes;
      const [snapshot] = mirror.sync();
      // Nur die Position ändert sich: ein Datensatz mit drei Bytes Unterschied.
      expect(snapshot!.entities.map((record) => record.mask)).toEqual([EntityField.Pos8]);
      expect(snapshot!.selfMask).toBe(0);
    }
    // Kopf (9), Zahl der Datensätze (1), Handle und Maske (3), dx, dy, dz (3).
    expect(sizes).toEqual(Array.from({ length: 20 }, () => 16));
    // Sie bleibt stehen: noch ein Tick Ausrollen, dann ist das Paket leer.
    h.ticks(30, everyone([watcher, runner]));
    last = watcher.totalBytes;
    h.ticks(10, everyone([watcher, runner]));
    expect(watcher.totalBytes - last).toBe(10 * 9);
  });

  it('sendet vom eigenen Zustand nur geänderte Felder und die Restzeit des Status nur bei einem Wechsel', async () => {
    h = await createHarness({ visible: () => true });
    const conn = h.join('me');
    const mirror = new Mirror(conn);
    const probe = new SnapshotWriter(h.world);
    const player = h.player('me');
    h.ticks(30, everyone([conn]));
    const settled = mirror.sync();
    expect(settled[0]!.selfMask).toBe(FOOT_SELF_MASK);
    // Sie steht: Der eigene Zustand ändert sich nicht, es kommt kein Feld.
    expect(settled.slice(-5).map((snapshot) => snapshot.selfMask)).toEqual([0, 0, 0, 0, 0]);

    // Sie läuft: nur der Bewegungszustand.
    h.ticks(10, () => h.input(conn, { moveZ: 127 }));
    expect(mirror.sync().at(-1)!.selfMask).toBe(SelfField.State);

    // Sie stirbt: Status und Leben wechseln einmal. Die Wartezeit läuft danach im Server
    // jeden Tick herunter, gesendet wird sie nicht mehr: Der Client zählt selbst.
    player.comp.life.protectedUntilTick = 0;
    h.system<LifecycleSystem>('lifecycle').applyDamage(player, 1000, null);
    h.ticks(1, everyone([conn]));
    const [died] = mirror.sync();
    expect(died!.selfMask & (SelfField.Status | SelfField.Health)).toBe(
      SelfField.Status | SelfField.Health,
    );
    const waitAtDeath = mirror.state.self!.statusTicks;
    expect(waitAtDeath).toBeGreaterThan(100);
    let statusFields = 0;
    for (let tick = 0; tick < 90; tick++) {
      h.ticks(1, everyone([conn]));
      for (const snapshot of mirror.sync()) {
        if ((snapshot.selfMask & SelfField.Status) !== 0) statusFields++;
      }
      expect(mirror.state.self).toEqual(probe.selfOf(player));
    }
    expect(statusFields).toBe(0);
    expect(mirror.state.self!.statusTicks).toBe(waitAtDeath - 90);
    expect(mirror.state.self!.status).toBe(PlayerStatus.Dead);
  });

  it('entfernt eine Figur im ersten Tick ohne Übertragung und bringt sie beim Wiedereintritt komplett', async () => {
    let hidden = false;
    h = await createHarness({ visible: (_viewer, target) => !(hidden && target.uid === 'target') });
    const watcher = h.join('watcher', 'W', { side: 'police' });
    const target = h.join('target');
    const mirror = new Mirror(watcher);
    const interest = h.system<InterestSystem>('interest');
    h.ticks(5, everyone([watcher, target]));
    mirror.sync();
    const handle = h.handleOf(watcher, h.player('target'));
    expect(mirror.state.entities.has(handle)).toBe(true);

    hidden = true;
    let removedAt = -1;
    for (let tick = 0; tick < DEFAULT_LIMITS.fog.lingerTicks + 3 && removedAt < 0; tick++) {
      h.ticks(1, everyone([watcher, target]));
      for (const snapshot of mirror.sync()) {
        // Solange interest sie überträgt (Nachlauf), bleibt sie. Im ersten Tick danach ist sie weg.
        const transmitted = interest.handleOf(h.player('watcher'), h.player('target')) !== 0;
        expect(snapshot.removed.includes(handle)).toBe(!transmitted);
        if (!transmitted) removedAt = snapshot.tick;
      }
    }
    expect(removedAt).toBeGreaterThan(0);
    expect(mirror.state.entities.size).toBe(0);

    // Verborgen wechselt sie die Waffe und lädt nach. Davon erfährt der Betrachter nichts.
    const bytesBefore = watcher.totalBytes;
    h.ticks(4, () => {
      h.input(watcher);
      h.input(target, { slot: 1, buttons: Button.Reload, yaw: 20000, pitch: 3000 });
    });
    expect(watcher.totalBytes - bytesBefore).toBe(4 * 9);
    expect(mirror.sync().every((snapshot) => snapshot.entities.length === 0)).toBe(true);

    // Wiedereintritt (Prompt 8.2): der komplette Zustand in einem vollen Datensatz.
    hidden = false;
    h.ticks(1, () => {
      h.input(watcher);
      h.input(target, { slot: 1, yaw: 20000, pitch: 3000 });
    });
    const [back] = mirror.sync();
    expect(back!.entities).toHaveLength(1);
    const record = back!.entities[0]!;
    expect(record.mask).toBe(EntityField.Full);
    expect(record.handle).toBe(h.handleOf(watcher, h.player('target')));
    const probe = new SnapshotWriter(h.world);
    expect(mirror.state.entities.get(record.handle)).toEqual(
      owed(probe, h.player('watcher'), h.player('target'), 0),
    );
    // Die Waffe in der Hand ist die neue: Das Bild stimmt sofort.
    expect(unpackLook(record.look).weapon).toBe(
      unpackLook(owed(probe, h.player('watcher'), h.player('target'), 0).look).weapon,
    );
    expect(unpackLook(record.look).weapon).not.toBe(0);
  });

  it('schickt nach refresh() und nach einem Sprung einen vollen Datensatz unter demselben Handle', async () => {
    h = await createHarness({ visible: () => true });
    const watcher = h.join('watcher');
    const mover = h.join('mover');
    const mirror = new Mirror(watcher);
    const interest = h.system<InterestSystem>('interest');
    const player = h.player('mover');
    h.ticks(5, everyone([watcher, mover]));
    mirror.sync();
    const handle = h.handleOf(watcher, player);
    const recordsOf = (): EntityRecord[] => mirror.sync().flatMap((snapshot) => snapshot.entities);

    // Ruhe: kein Datensatz.
    h.ticks(2, everyone([watcher, mover]));
    expect(recordsOf()).toEqual([]);

    // refresh (Respawn, Reconnect, Verlassen eines Verstecks): voll, auch wenn sich nichts
    // geändert hat (Prompt 8.4 Regel 3).
    interest.refresh(player);
    h.ticks(1, everyone([watcher, mover]));
    expect(recordsOf()).toMatchObject([{ handle, mask: EntityField.Full }]);

    // Ein großer, aber möglicher Schritt (3 m in einem Tick) bleibt ein Delta ...
    player.state = { ...player.state, x: player.state.x + 3 };
    h.ticks(1, everyone([watcher, mover]));
    const stepped = recordsOf();
    expect(stepped).toHaveLength(1);
    expect(stepped[0]!.mask & EntityField.Pos16).not.toBe(0);
    // ... ein Sprung über 30 m nicht: Der Client soll die Figur dort zeigen, nicht gleiten lassen.
    player.state = { ...player.state, x: player.state.x - 30 };
    h.ticks(1, everyone([watcher, mover]));
    expect(recordsOf()).toMatchObject([{ handle, mask: EntityField.Full }]);

    // Echter Respawn über lifecycle: ebenfalls voll, gleicher Stand wie der Server.
    const life = h.system<LifecycleSystem>('lifecycle');
    player.comp.life.protectedUntilTick = 0;
    expect(life.applyDamage(player, 1000, null).killed).toBe(true);
    h.ticks(2, everyone([watcher, mover]));
    expect(recordsOf().some((record) => record.status === PlayerStatus.Dead)).toBe(true);
    life.respawn(player);
    h.ticks(1, everyone([watcher, mover]));
    const respawned = recordsOf().filter((record) => record.handle === h.handleOf(watcher, player));
    expect(respawned).toHaveLength(1);
    expect(respawned[0]!.mask).toBe(EntityField.Full);
    const probe = new SnapshotWriter(h.world);
    expect(mirror.state.entities.get(respawned[0]!.handle)).toEqual(
      owed(probe, h.player('watcher'), player, 0),
    );
  });
});

describe('Der Stand hängt nur am Gesendeten', () => {
  /** Derselbe Ablauf mit vier Figuren, nur die Bestätigungen von Konto "a" macht ack. */
  async function play(ack: (honest: number, tick: number) => number): Promise<SnapshotMessage[]> {
    const harness = await createHarness({
      visible: (viewer, target) => ((harness.world.tick >> 5) + viewer.id + target.id) % 3 !== 0,
    });
    try {
      const a = harness.join('a');
      const others = ['b', 'c', 'd'].map((uid) => harness.join(uid));
      for (let tick = 0; tick < 240; tick++) {
        const honest = a.lastSnapshot()?.tick ?? 0;
        harness.input(a, { ackTick: ack(honest, tick), moveZ: 100, yaw: (tick * 300) & 0xffff });
        others.forEach((conn, index) =>
          harness.input(conn, {
            moveZ: 127,
            yaw: (tick * 500 + index * 9000) & 0xffff,
            buttons: tick % 40 < 20 ? Button.Sprint : 0,
          }),
        );
        harness.ticks(1);
      }
      expect(harness.telemetry.violations()).toHaveLength(0);
      return a.snapshots().map((snapshot) => snapshot.raw);
    } finally {
      harness.dispose();
    }
  }

  it('gefälschte Acks ändern den Inhalt nicht', async () => {
    const honest = await play((tick) => tick);
    // Bestätigungen zurückhalten, in Schüben nachliefern oder auf einem alten Stand verharren:
    // alles gültige Werte, die ein veränderter Client senden könnte.
    const delayed = await play((tick) => Math.max(0, tick - 8));
    const bursts = await play((tick, at) => (at % 10 === 9 ? tick : Math.max(0, tick - 9)));
    expect(honest).toHaveLength(240);
    for (const forged of [delayed, bursts]) {
      // Jeder Snapshot, den der Fälscher bekommt, ist Byte für Byte der des ehrlichen Clients:
      // kein Feld mehr, kein voller Datensatz mehr.
      expect(forged).toEqual(honest);
    }
    const fulls = (list: SnapshotMessage[]): number =>
      list.reduce(
        (sum, snapshot) =>
          sum + snapshot.entities.filter((record) => record.mask === EntityField.Full).length,
        0,
      );
    expect(fulls(delayed)).toBe(fulls(honest));
  });

  it('pausiert ohne Bestätigungen und macht danach mit Deltas weiter, nie mit einem vollen Zustand', async () => {
    h = await createHarness({ visible: () => true });
    const silent = h.join('silent');
    const mover = h.join('mover');
    const mirror = new Mirror(silent);
    const probe = new SnapshotWriter(h.world);
    h.ticks(10, everyone([silent, mover]));
    mirror.sync();
    const frozenAck = silent.lastSnapshot()!.tick;
    const handle = h.handleOf(silent, h.player('mover'));
    const heldBefore = { ...mirror.state.entities.get(handle)! };

    // Der Client bestätigt nichts mehr. Nach kurzer Zeit kommen keine Snapshots mehr.
    const walk = (): void => {
      h.input(silent, { ackTick: frozenAck });
      h.input(mover, { moveZ: 127, buttons: Button.Sprint });
    };
    h.ticks(DEFAULT_LIMITS.ackPauseTicks + 20, walk);
    const during = mirror.sync();
    expect(during.length).toBeLessThanOrEqual(DEFAULT_LIMITS.ackPauseTicks + 1);
    const lastTick = silent.lastSnapshot()!.tick;
    h.ticks(10, walk);
    expect(silent.lastSnapshot()!.tick).toBe(lastTick);

    // Er bestätigt wieder: Der nächste Snapshot ist ein Delta gegen das zuletzt Gesendete.
    h.ticks(1, () => {
      h.input(silent);
      h.input(mover, { moveZ: 127, buttons: Button.Sprint });
    });
    const [resumed] = mirror.sync();
    expect(resumed!.selfMask).not.toBe(FOOT_SELF_MASK);
    expect(resumed!.entities).toHaveLength(1);
    expect(resumed!.entities[0]!.mask & EntityField.Full).toBe(0);
    expect(resumed!.entities[0]!.mask & EntityField.Pos16).not.toBe(0);
    expect(mirror.state.entities.get(handle)).toEqual(
      owed(probe, h.player('silent'), h.player('mover'), 0),
    );
    expect(mirror.state.entities.get(handle)).not.toEqual(heldBefore);
  });

  it('lässt den Stand bei vollem Sendepuffer stehen und holt danach alles nach', async () => {
    let gone = false;
    h = await createHarness({
      visible: (_viewer, target) => !(gone && target.uid === 'leaver') && target.uid !== 'late',
    });
    const slow = h.join('slow');
    const leaver = h.join('leaver');
    const mover = h.join('mover');
    const late = h.join('late');
    const all = [slow, leaver, mover, late];
    const mirror = new Mirror(slow);
    const probe = new SnapshotWriter(h.world);
    const interest = h.system<InterestSystem>('interest');
    h.ticks(8, everyone(all));
    mirror.sync();
    expect(mirror.state.entities.size).toBe(2);
    const leaverHandle = h.handleOf(slow, h.player('leaver'));

    // Stau: Der Sendepuffer ist voll, es geht nichts raus. Inzwischen verschwindet eine Figur,
    // eine läuft weiter, und eine dritte wird dem Betrachter aufgezwungen.
    slow.buffered = DEFAULT_LIMITS.maxSendBufferBytes + 1;
    gone = true;
    const count = slow.sent.length;
    h.ticks(DEFAULT_LIMITS.fog.lingerTicks + 4, () => {
      h.input(slow, { ackTick: slow.lastSnapshot()!.tick });
      h.input(leaver);
      h.input(mover, { moveZ: 127, buttons: Button.Sprint });
      h.input(late);
    });
    expect(slow.sent.length).toBe(count);
    interest.force(h.player('slow'), h.player('late'), 30);

    slow.buffered = 0;
    h.ticks(1, () => {
      h.input(slow, { ackTick: slow.lastSnapshot()!.tick });
      h.input(leaver);
      h.input(mover, { moveZ: 127, buttons: Button.Sprint });
      h.input(late);
    });
    const [catchUp] = mirror.sync();
    // Ein Paket: die Verschwundene entfernt, die Neue voll und vorn, die Läuferin als Delta.
    expect(catchUp!.removed).toEqual([leaverHandle]);
    expect(catchUp!.entities.map((record) => record.mask === EntityField.Full)).toEqual([
      true,
      false,
    ]);
    expect(catchUp!.entities[0]!.handle).toBe(h.handleOf(slow, h.player('late')));
    const viewer = h.player('slow');
    for (const entry of interest.view(viewer).entities) {
      expect(mirror.state.entities.get(entry.handle)).toEqual(
        owed(probe, viewer, entry.target, entry.tier),
      );
    }
    expect(mirror.state.entities.size).toBe(2);
  });

  it('beginnt nach einem Reconnect von vorn: voller eigener Zustand, volle Datensätze, Namen', async () => {
    h = await createHarness({ level: FOGTEST_LEVEL, visible: () => true });
    const first = h.join('me', 'Ich', { party: 9 });
    const mate = h.join('mate', 'Mia', { party: 9 });
    const stranger = h.join('stranger');
    h.ticks(12, everyone([first, mate, stranger]));
    const before = new Mirror(first);
    before.sync();
    expect(before.state.entities.size).toBe(2);
    expect(before.state.objects.size).toBeGreaterThan(0);
    expect(first.playerInfos()).toEqual([{ type: 'playerInfo', id: 1, name: 'Mia' }]);

    h.disconnect(first);
    h.ticks(5, everyone([mate, stranger]));
    const again = h.join('me', 'Ich', { party: 9 });
    expect(again.welcome()!.resumed).toBe(true);
    const mirror = new Mirror(again);
    h.ticks(12, everyone([again, mate, stranger]));
    const snapshots = mirror.sync();
    // Der neue Client hält nichts: Jedes Delta gegen den alten Stand wäre ein Protokollfehler.
    expect(snapshots[0]!.selfMask).toBe(FOOT_SELF_MASK);
    expect(snapshots[0]!.removed).toEqual([]);
    expect(snapshots[0]!.entities.map((record) => record.mask)).toEqual([
      EntityField.Full,
      EntityField.Full,
    ]);
    expect(again.playerInfos()).toEqual([{ type: 'playerInfo', id: 1, name: 'Mia' }]);
    // Auch Türen und Container kommen neu, in Portionen.
    expect(mirror.state.objects.size).toBe(before.state.objects.size);
    expect([...mirror.state.entities.keys()].sort()).toEqual(
      [...before.state.entities.keys()].sort(),
    );
  });
});

describe('Team-Marker', () => {
  it('macht aus einer Figur ohne Sichtkontakt im selben Paket einen Marker und sendet ihn danach nur bei Änderung', async () => {
    let apart = false;
    h = await createHarness({ visible: () => !apart });
    const a = h.join('a', 'Anna', { party: 1 });
    const b = h.join('b', 'Ben', { party: 1 });
    const mirror = new Mirror(a);
    h.ticks(5, everyone([a, b]));
    mirror.sync();
    expect([...mirror.state.entities.keys()]).toEqual([1]);
    expect(mirror.state.team.size).toBe(0);

    apart = true;
    let swapped: SnapshotMessage | undefined;
    for (let tick = 0; tick < DEFAULT_LIMITS.fog.lingerTicks + 3 && !swapped; tick++) {
      h.ticks(1, everyone([a, b]));
      swapped = mirror.sync().find((snapshot) => snapshot.removed.includes(1));
    }
    // Figur weg und Marker da, in einem Paket: Das Teammitglied verschwindet nie ganz.
    const ben = h.player('b');
    expect(swapped!.team).toEqual([
      {
        slot: 1,
        x: quantizeMarker(ben.state.x),
        y: quantizeMarker(ben.state.y),
        z: quantizeMarker(ben.state.z),
        status: PlayerStatus.Alive,
      },
    ]);
    expect(mirror.state.entities.size).toBe(0);

    // Ben steht: Der Marker kommt nicht noch einmal.
    h.ticks(30, everyone([a, b]));
    expect(mirror.sync().every((snapshot) => snapshot.team.length === 0)).toBe(true);

    // Ben läuft: höchstens fünf Marker pro Sekunde, jeder mit neuer Lage.
    h.ticks(30, () => {
      h.input(a);
      h.input(b, { moveZ: 127, buttons: Button.Sprint });
    });
    const moving = mirror.sync().filter((snapshot) => snapshot.team.length > 0);
    expect(moving.length).toBeGreaterThanOrEqual(3);
    expect(moving.length).toBeLessThanOrEqual(5);
    // Der Marker ist höchstens ein Intervall alt: weniger als 1,5 m (drei halbe Meter) daneben.
    const marker = mirror.state.team.get(1)!;
    expect(Math.abs(marker.x - quantizeMarker(ben.state.x))).toBeLessThanOrEqual(3);
    expect(Math.abs(marker.z - quantizeMarker(ben.state.z))).toBeLessThanOrEqual(3);
    for (let index = 1; index < moving.length; index++) {
      expect(moving[index]!.tick - moving[index - 1]!.tick).toBe(
        DEFAULT_LIMITS.fog.slowIntervalTicks,
      );
    }
  });

  it('entfernt den Marker, wenn das Mitglied die Welt verlässt', async () => {
    h = await createHarness({ visible: () => false, limits: { reconnectHoldTicks: 20 } });
    const a = h.join('a', 'Anna', { party: 1 });
    const b = h.join('b', 'Ben', { party: 1 });
    const mirror = new Mirror(a);
    h.ticks(8, everyone([a, b]));
    mirror.sync();
    expect([...mirror.state.team.keys()]).toEqual([1]);

    // Ben verliert die Verbindung. Seine Figur bleibt für die Reconnect-Frist, der Marker auch.
    h.disconnect(b);
    h.ticks(10, everyone([a]));
    mirror.sync();
    expect([...mirror.state.team.keys()]).toEqual([1]);
    // Danach verlässt die Figur die Welt: Der Platz wird ausdrücklich entfernt.
    h.ticks(15, everyone([a]));
    const snapshots = mirror.sync();
    expect(snapshots.filter((snapshot) => snapshot.removed.length > 0)).toHaveLength(1);
    expect(snapshots.find((snapshot) => snapshot.removed.length > 0)!.removed).toEqual([1]);
    expect(isTeamSlot(1)).toBe(true);
    expect(mirror.state.team.size).toBe(0);
  });
});

describe('Türen und Container', () => {
  it('verteilt neue Objekte auf mehrere Ticks und meldet eine geschaltete Tür im nächsten Tick', async () => {
    h = await createHarness({ level: FOGTEST_LEVEL, visible: () => true });
    const conn = h.join('a');
    const mirror = new Mirror(conn);
    const interest = h.system<InterestSystem>('interest');
    const perSnapshot: number[] = [];
    h.ticks(10, () => h.input(conn));
    for (const snapshot of mirror.sync()) {
      perSnapshot.push(snapshot.objects.reduce((sum, record) => sum + objectRecordSize(record), 0));
    }
    const view = interest.view(h.player('a')).objects;
    expect(view.length).toBeGreaterThan(40);
    // Mehr als in eine Portion passt: Der Rest kommt in den nächsten Ticks, nicht erst später.
    const total = perSnapshot.reduce((sum, bytes) => sum + bytes, 0);
    expect(total).toBeGreaterThan(240);
    expect(Math.max(...perSnapshot)).toBeLessThanOrEqual(240);
    expect(perSnapshot.slice(0, Math.ceil(total / 240)).every((bytes) => bytes > 0)).toBe(true);
    expect([...mirror.state.objects.keys()].sort()).toEqual(view.map((object) => object.id).sort());
    // Portionen sind kein Engpass: Als "verschoben" zählt nur, was am Budget scheitert.
    expect(h.world.stats.get('snapshot_deferred_total')).toBe(0);

    // Ruhe: kein Objekt kommt zweimal.
    h.ticks(20, () => h.input(conn));
    expect(mirror.sync().every((snapshot) => snapshot.objects.length === 0)).toBe(true);

    // Eine Tür in Sicht schaltet. Der Client sagt seine Bewegung mit ihrem Zustand vorher,
    // deshalb wartet die Meldung nicht auf den nächsten langsamen Tick.
    const door = view.find((object) => object.kind === 'door')!;
    const closed = h.sim.isOccluderActive(door.id);
    for (let round = 0; round < 7; round++) {
      h.sim.setOccluder(door.id, round % 2 === 0 ? !closed : closed);
      h.ticks(1, () => h.input(conn));
      const [snapshot] = mirror.sync();
      expect(snapshot!.objects).toEqual([
        {
          id: door.id,
          kind: ObjectKind.Door,
          state: (round % 2 === 0 ? !closed : closed) ? ObjectState.Closed : ObjectState.Open,
        },
      ]);
    }
  });
});

describe('Mitschnitt (net/capture.ts)', () => {
  it('hält pro Tick die Lage aller Figuren, das Interest-Protokoll und jedes gesendete Byte fest', async () => {
    const recorder = new CaptureRecorder(1);
    let apart = false;
    h = await createHarness({
      capture: recorder,
      visible: (viewer, target) => !(apart && viewer.uid === 'a' && target.uid === 'c'),
    });
    recorder.bind(h.world);
    const a = h.join('a', 'A', { party: 2 });
    const b = h.join('b', 'B', { party: 2 });
    const c = h.join('c', 'C', { side: 'police' });
    const all = [a, b, c];
    h.ticks(10, () => all.forEach((conn) => h.input(conn, { moveZ: 90 })));
    apart = true;
    h.ticks(20, () => all.forEach((conn) => h.input(conn, { moveZ: 90 })));
    const hiddenFrom = h.player('a');
    const hiddenTarget = h.player('c');

    const header = readCaptureHeader(recorder.header());
    expect(header).toMatchObject({ version: 1, protocolVersion: PROTOCOL_VERSION, levelId: 1 });
    const chunks = recorder.drain();
    expect(recorder.drain()).toEqual([]);
    const records = chunks.flatMap((chunk) => [...readCapture(chunk)]);
    expect(recorder.totalBytes).toBe(chunks.reduce((sum, chunk) => sum + chunk.byteLength, 0));

    // Pro Tick ein Frame mit allen Figuren, vor allen anderen Datensätzen des Ticks.
    const frames = records.filter((record) => record.kind === CaptureKind.Frame);
    expect(frames).toHaveLength(30);
    const lastFrame = frames.at(-1)!;
    expect(lastFrame.tick).toBe(h.world.tick);
    expect(lastFrame.figures.map((figure) => figure.id).sort()).toEqual(
      [...h.world.players.keys()].sort(),
    );
    const figureC = lastFrame.figures.find((figure) => figure.id === hiddenTarget.id)!;
    expect(figureC).toMatchObject({ connected: true, detached: false, faction: 1, party: 0 });
    expect(figureC.x).toBeCloseTo(hiddenTarget.state.x, 4);
    expect(figureC.z).toBeCloseTo(hiddenTarget.state.z, 4);
    let lastTick = 0;
    for (const record of records) {
      expect(record.kind === CaptureKind.Frame).toBe(record.tick !== lastTick);
      lastTick = record.tick;
    }

    // Das Interest-Protokoll nennt den Grund. Nach dem Nachlauf fehlt die verborgene Figur.
    const interestOf = (viewer: Player, tick: number): CaptureInterest =>
      records.find(
        (record): record is CaptureInterest =>
          record.kind === CaptureKind.Interest &&
          record.viewer === viewer.id &&
          record.tick === tick,
      )!;
    const early = interestOf(hiddenFrom, 5);
    expect(early.entities.map((entry) => entry.reason).sort()).toEqual(['potential', 'team']);
    const late = interestOf(hiddenFrom, h.world.tick);
    expect(late.entities.map((entry) => entry.target)).toEqual([h.player('b').id]);

    // Jedes gesendete Byte steht im Mitschnitt, und jeder Datensatz darin gehört zu einem
    // Eintrag im Interest-Protokoll desselben Ticks (die Prüfung der Abnahme im Kleinen).
    for (const conn of all) {
      const player = h.playerOf(conn);
      const sent = records.filter(
        (record) => record.kind === CaptureKind.Sent && record.viewer === player.id,
      );
      // Welcome und seit M4 Round stehen nicht im Mitschnitt (vor dem ersten Interest-Protokoll).
      // Seit M5: Welcome hat 45 Byte (levelHash statt env), danach kommt Env (auch nicht im
      // Mitschnitt, erst die alle 900 Ticks).
      const welcomeBytes = 45 + ROUND_MESSAGE_BYTES + ENV_MESSAGE_BYTES;
      const sentBytes = sent.reduce(
        (sum, record) => sum + (record.kind === CaptureKind.Sent ? record.bytes.byteLength : 0),
        0,
      );
      expect(sentBytes).toBe(conn.totalBytes - welcomeBytes);
      for (const record of sent) {
        if (record.kind !== CaptureKind.Sent) continue;
        const message = decodeServerMessage(record.bytes);
        if (message.type !== 'snapshot') continue;
        const allowed = new Set(
          interestOf(player, record.tick).entities.map((entry) => entry.handle),
        );
        for (const entity of message.entities) expect(allowed.has(entity.handle)).toBe(true);
      }
    }
  });
});

describe('Bewegung über movement (Zurücksetzen)', () => {
  it('überträgt eine zurückgesetzte Figur als vollen Datensatz', async () => {
    h = await createHarness({ visible: () => true });
    const watcher = h.join('watcher');
    const mover = h.join('mover');
    const mirror = new Mirror(watcher);
    h.ticks(5, everyone([watcher, mover]));
    mirror.sync();
    const player = h.player('mover');
    const movement = h.system<MovementApi>('movement');
    movement.resetTo(
      player,
      { ...player.state, x: player.state.x + 12, z: player.state.z - 9 },
      'test',
    );
    h.ticks(1, everyone([watcher, mover]));
    const [snapshot] = mirror.sync();
    expect(snapshot!.entities).toMatchObject([
      { handle: h.handleOf(watcher, player), mask: EntityField.Full },
    ]);
    expect(h.telemetry.count('teleport')).toBe(1);
  });
});
