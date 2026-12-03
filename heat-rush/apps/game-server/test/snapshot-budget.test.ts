/**
 * Budget und Prioritäten der Snapshots (docs/design/M3.md 4.5, Prompt Kapitel 9): höchstens
 * 1.000 Byte pro Tick für Snapshot und Ereignisse zusammen, Pflicht-Einträge vorn, Stufen und
 * der Prioritäts-Akkumulator. Der Client ist in diesen Tests das echte Modell aus
 * packages/client-core (SnapshotState): Geprüft wird, was er nach jedem Paket hält.
 */
import { SnapshotState } from '@heatrush/client-core';
import type { LevelDef } from '@heatrush/content';
import {
  Button,
  EntityField,
  EventType,
  MAX_SNAPSHOT_BYTES,
  TICK_MS,
  TICK_RATE,
  VehicleField,
  unpackPose,
  type EntityState,
  type ServerEvent,
  type SnapshotMessage,
} from '@heatrush/protocol';
import { afterEach, describe, expect, it } from 'vitest';
import {
  DEFAULT_LIMITS,
  DueQueue,
  SnapshotWriter,
  blankEntityState,
  isDue,
  priorityOf,
  quantizeView,
  tierInterval,
  type InterestSystem,
  type Player,
} from '../src/index';
import type { VehiclesSystem } from '../src/systems/vehicles';
import { ScriptedVisibility, createHarness, type FakeConnection, type Harness } from './helpers';

let h: Harness;

afterEach(() => h?.dispose());

/** Was ein Client hält: Jeder Snapshot seiner Verbindung läuft durch das Modell des Clients. */
class Mirror {
  readonly state = new SnapshotState();
  private index = 0;

  constructor(readonly conn: FakeConnection) {}

  /** Wendet alle neuen Snapshots an und liefert sie. */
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

/** Jede Figur läuft im Kreis und dreht sich dabei: Position und Blick ändern sich in jedem Tick. */
function wander(conns: readonly FakeConnection[], tick: number): void {
  conns.forEach((conn, index) => {
    h.input(conn, {
      moveZ: 127,
      yaw: (index * 811 + tick * 600) & 0xffff,
      buttons: Button.Sprint,
    });
  });
}

/**
 * Wie wander, dazu wechselt jede Figur in jedem Tick Waffe, Zielen und Blickhöhe: So wird jeder
 * Datensatz größer (Look, Pose), und schon 80 Figuren passen nicht mehr in ein Paket.
 */
function restless(conns: readonly FakeConnection[], tick: number): void {
  conns.forEach((conn, index) => {
    const odd = (index + tick) % 2 === 1;
    h.input(conn, {
      moveZ: 127,
      yaw: (index * 811 + tick * 600) & 0xffff,
      pitch: odd ? 3000 : -3000,
      buttons: Button.Sprint | (odd ? Button.Aim : 0),
      slot: odd ? 1 : 0,
    });
  });
}

const shot = (shooter: number): ServerEvent => ({
  type: EventType.Shot,
  shooter,
  weapon: 1,
  ox: 0,
  oy: 1,
  oz: 0,
  ex: 5,
  ey: 1,
  ez: 5,
  impact: 1,
});

describe('Prioritäts-Akkumulator (net/priority.ts)', () => {
  it('macht Stufe 0 jeden Tick fällig, Stufe 1 jeden zweiten, Stufe 2 jeden dritten, Stufe 3 jeden sechsten', () => {
    expect([0, 1, 2, 3].map(tierInterval)).toEqual([1, 2, 3, 6]);
    for (const [tier, interval] of [
      [0, 1],
      [1, 2],
      [2, 3],
      [3, 6],
    ] as const) {
      expect(isDue(interval - 1, tier)).toBe(false);
      expect(isDue(interval, tier)).toBe(true);
      // Fällig heißt Priorität 1: gewartete Ticks mal Gewicht der Stufe.
      expect(priorityOf(interval, tier)).toBe(1);
    }
    // Eine unbekannte Stufe zählt wie die langsamste, nie schneller.
    expect(tierInterval(9)).toBe(6);
  });

  it('stellt das am längsten Überfällige nach vorn, bei Gleichstand das Nähere', () => {
    const queue = new DueQueue();
    const far = queue.add(priorityOf(1, 0), 900, 7);
    const near = queue.add(priorityOf(1, 0), 4, 7);
    const waiting = queue.add(priorityOf(3, 0), 2500, 9);
    const slowTier = queue.add(priorityOf(4, 1), 1, 6);
    expect(queue.count).toBe(4);
    expect(queue.totalBytes).toBe(29);
    expect([...queue.sorted().subarray(0, 4)]).toEqual([waiting, slowTier, near, far]);
    expect(queue.bytesOf(waiting)).toBe(9);
    // Wiederverwendbar, auch über die erste Größe hinaus.
    queue.clear();
    for (let index = 0; index < 300; index++) queue.add(index % 7, index, 7);
    expect(queue.count).toBe(300);
    const order = queue.sorted();
    expect(order[0]).toBe(6);
    expect(order[299]).toBe(294);
  });
});

describe('Budget von 1.000 Byte pro Tick', () => {
  it('hält mit 80 bewegten Figuren jedes Paket unter 1.000 Byte und jede Figur in jedem Paket aktuell', async () => {
    h = await createHarness({ visible: () => true });
    const conns = Array.from({ length: 80 }, (_, i) => h.join(`b-${i}`));
    const probe = new SnapshotWriter(h.world);
    const interest = h.system<InterestSystem>('interest');
    const watched = [0, 17, 42, 79].map((index) => new Mirror(conns[index]!));
    let largest = 0;
    let total = 0;
    const settle = 6;
    const ticks = 150;
    for (let tick = 0; tick < settle + ticks; tick++) {
      const before = conns.map((conn) => conn.totalBytes);
      h.ticks(1, () => wander(conns, tick));
      conns.forEach((conn, index) => {
        const bytes = conn.totalBytes - before[index]!;
        expect(bytes).toBeLessThanOrEqual(MAX_SNAPSHOT_BYTES);
        largest = Math.max(largest, bytes);
        if (tick >= settle) total += bytes;
      });
      for (const mirror of watched) {
        mirror.sync();
        if (tick < settle) continue;
        const viewer = h.playerOf(mirror.conn);
        const view = interest.view(viewer);
        expect(view.entities).toHaveLength(79);
        expect(mirror.state.entities.size).toBe(79);
        // Bis 150 m steckt jede sichtbare Figur in jedem Paket (Prompt Kapitel 9): Der Client
        // hält nach jedem Tick genau den Stand des Servers.
        for (const entry of view.entities) {
          expect(entry.tier).toBe(0);
          expect(mirror.state.entities.get(entry.handle)).toEqual(
            owed(probe, viewer, entry.target, entry.tier),
          );
        }
      }
    }
    const perSecond = (total / (ticks * conns.length)) * TICK_RATE;
    console.log(
      `80 bewegte Figuren, jede sieht alle: ${(perSecond / 1000).toFixed(1)} kB/s pro Client, größtes Paket ${largest} Byte`,
    );
    // Hartes Budget 30 kB/s. Das Durchschnittsziel von 15 kB/s gilt für das normale Spiel, in dem
    // niemand 79 rennende Figuren gleichzeitig sieht.
    expect(perSecond).toBeLessThan(30_000);
    expect(h.world.stats.get('snapshot_deferred_total')).toBeLessThan(80 * 79);
  });

  it('braucht für stehende Figuren fast nichts: neun Byte Kopf pro Snapshot', async () => {
    h = await createHarness({ visible: () => true });
    const conns = Array.from({ length: 20 }, (_, i) => h.join(`s-${i}`));
    h.ticks(40, () => conns.forEach((conn) => h.input(conn)));
    const before = conns.map((conn) => conn.totalBytes);
    h.ticks(30, () => conns.forEach((conn) => h.input(conn)));
    conns.forEach((conn, index) => {
      expect(conn.totalBytes - before[index]!).toBe(30 * 9);
    });
  });

  it('stellt einen Angreifer bei 79 neuen Figuren in dasselbe Paket, ganz nach vorn', async () => {
    // Der Angriff: Ein Cheater sorgt dafür, dass beim Opfer viele Figuren auf einmal auftauchen,
    // damit der eigene Angriff dort erst Ticks später sichtbar wird.
    let reveal = false;
    h = await createHarness({
      visible: (viewer, target) => viewer.uid !== 'v' || (reveal && target.uid !== 'x'),
    });
    const crowd = Array.from({ length: 78 }, (_, i) => h.join(`c-${i}`));
    const attackerConn = h.join('x', 'Angreifer', { side: 'police' });
    const victimConn = h.join('v', 'Opfer');
    const all = [...crowd, attackerConn, victimConn];
    const mirror = new Mirror(victimConn);
    h.ticks(4, () => all.forEach((conn) => h.input(conn)));
    mirror.sync();
    expect(mirror.state.entities.size).toBe(0);

    const interest = h.system<InterestSystem>('interest');
    const victim = h.player('v');
    const attacker = h.player('x');
    // Der Angreifer steht von allen am weitesten weg (Polizei-Spawn): Nach Entfernung käme er
    // als Letzter an die Reihe.
    reveal = true;
    interest.force(victim, attacker, DEFAULT_LIMITS.fog.forceTicks);
    // Dazu ein großes Gefecht: Die Ereignisse beanspruchen ihren Teil des Pakets.
    for (const conn of crowd) {
      const shooter = h.playerOf(conn);
      h.world.emit({
        event: shot(shooter.id),
        to: { kind: 'witnesses', of: [{ kind: 'player', id: shooter.id }] },
      });
    }
    const deferredBefore = h.world.stats.get('snapshot_deferred_total');
    const bytesBefore = victimConn.totalBytes;
    h.ticks(1, () => all.forEach((conn) => h.input(conn)));
    const [first] = mirror.sync();
    expect(first!.entities.length).toBeLessThan(79);
    expect(first!.entities.length).toBeGreaterThan(25);
    expect(first!.entities[0]).toMatchObject({
      handle: h.handleOf(victimConn, attacker),
      mask: EntityField.Full,
    });
    expect(victimConn.totalBytes - bytesBefore).toBeLessThanOrEqual(MAX_SNAPSHOT_BYTES);
    // Die übrigen neuen Figuren kommen nahe vor fernen. Was nicht passt, wartet und wird gezählt.
    const distanceTo = (target: Player): number =>
      Math.hypot(
        target.state.x - victim.state.x,
        target.state.y - victim.state.y,
        target.state.z - victim.state.z,
      );
    const sent = first!.entities
      .slice(1)
      .map((record) => distanceTo(h.playerByHandle(victimConn, record.handle)!));
    const waiting = interest
      .view(victim)
      .entities.filter((entry) => !mirror.state.entities.has(entry.handle))
      .map((entry) => distanceTo(entry.target));
    expect(waiting.length).toBeGreaterThan(0);
    expect(Math.max(...sent)).toBeLessThanOrEqual(Math.min(...waiting) + 1e-9);
    expect(h.world.stats.get('snapshot_deferred_total') - deferredBefore).toBe(waiting.length);

    // Nach wenigen Ticks hält das Opfer alle 79, ohne dass ein Paket das Budget sprengt.
    h.ticks(3, () => all.forEach((conn) => h.input(conn)));
    mirror.sync();
    expect(mirror.state.entities.size).toBe(79);
    expect(victimConn.maxMessageBytes).toBeLessThanOrEqual(MAX_SNAPSHOT_BYTES);
  });

  it('lässt bei dauerhafter Überlast niemanden verhungern: Jede Figur kommt mindestens jeden zweiten Tick', async () => {
    // Seit M4 höchstens 80 Figuren (die Slots 80 bis 127 gehören den Welt-Zielen). Die
    // Überlast kommt deshalb aus größeren Datensätzen statt aus mehr Figuren (restless).
    h = await createHarness({ visible: () => true, maxPlayers: 80 });
    const conns = Array.from({ length: 80 }, (_, i) => h.join(`o-${i}`));
    const probe = new SnapshotWriter(h.world);
    const interest = h.system<InterestSystem>('interest');
    const watched = [3, 40, 76].map((index) => new Mirror(conns[index]!));
    const players = conns.map((conn) => h.playerOf(conn));
    /** Pro Betrachter und Handle: seit wie vielen Ticks der Client einen alten Stand hält. */
    const stale = watched.map(() => new Map<number, number>());
    let worst = 0;
    let largest = 0;
    h.ticks(8, () => restless(conns, 0));
    watched.forEach((mirror) => mirror.sync());
    const deferredBefore = h.world.stats.get('snapshot_deferred_total');
    for (let tick = 1; tick <= 60; tick++) {
      // Zwölf Schüsse pro Tick, die jeder sieht: Die Ereignisse belegen ihre 320 Byte, für 79
      // bewegte Figuren bleibt zu wenig Platz.
      for (let index = 0; index < 12; index++) {
        const shooter = players[(tick * 12 + index) % players.length]!;
        h.world.emit({
          event: shot(shooter.id),
          to: { kind: 'witnesses', of: [{ kind: 'player', id: shooter.id }] },
        });
      }
      const before = conns.map((conn) => conn.totalBytes);
      h.ticks(1, () => restless(conns, tick));
      conns.forEach((conn, index) => {
        largest = Math.max(largest, conn.totalBytes - before[index]!);
      });
      watched.forEach((mirror, slot) => {
        mirror.sync();
        const viewer = h.playerOf(mirror.conn);
        for (const entry of interest.view(viewer).entities) {
          const current = mirror.state.entities.get(entry.handle);
          expect(current).toBeDefined();
          const same =
            JSON.stringify(current) ===
            JSON.stringify(owed(probe, viewer, entry.target, entry.tier));
          const waited = same ? 0 : (stale[slot]!.get(entry.handle) ?? 0) + 1;
          stale[slot]!.set(entry.handle, waited);
          worst = Math.max(worst, waited);
        }
      });
    }
    expect(largest).toBeLessThanOrEqual(MAX_SNAPSHOT_BYTES);
    expect(largest).toBeGreaterThan(900);
    // Es war wirklich zu viel für ein Paket ...
    expect(h.world.stats.get('snapshot_deferred_total')).toBeGreaterThan(deferredBefore + 1000);
    // ... und trotzdem ist kein Stand je älter als ein Tick.
    expect(worst).toBe(1);
  });
});

describe('Stufen (Prompt Kapitel 9)', () => {
  it('sendet nahe Figuren in jedem Tick und ferne in jedem zweiten', async () => {
    // Im Graybox-Gelände stehen die Crew-Spawns 4 m um die Mitte, die der Polizei gut 40 m
    // entfernt. Mit einer Grenze von 20 m ist die Polizistin für die Crew "fern".
    h = await createHarness({ visible: () => true, limits: { fog: { tier0Range: 20 } } });
    const viewerConn = h.join('viewer');
    const nearConn = h.join('near');
    const farConn = h.join('far', 'Fern', { side: 'police' });
    const mirror = new Mirror(viewerConn);
    const spin = (tick: number): void => {
      h.input(viewerConn);
      // Beide drehen sich auf der Stelle: In jedem Tick ändert sich ihr Blick.
      h.input(nearConn, { yaw: (tick * 700) & 0xffff });
      h.input(farConn, { yaw: (tick * 700) & 0xffff });
    };
    for (let tick = 0; tick < 10; tick++) h.ticks(1, () => spin(tick));
    mirror.sync();
    const near = h.handleOf(viewerConn, h.player('near'));
    const far = h.handleOf(viewerConn, h.player('far'));
    expect(unpackPose(mirror.state.entities.get(near)!.pose).tier).toBe(0);
    expect(unpackPose(mirror.state.entities.get(far)!.pose).tier).toBe(1);

    const ticksWith = { near: [] as number[], far: [] as number[] };
    for (let tick = 10; tick < 50; tick++) {
      h.ticks(1, () => spin(tick));
      for (const snapshot of mirror.sync()) {
        for (const record of snapshot.entities) {
          expect(record.mask & EntityField.Full).toBe(0);
          if (record.handle === near) ticksWith.near.push(snapshot.tick);
          if (record.handle === far) ticksWith.far.push(snapshot.tick);
        }
      }
    }
    expect(ticksWith.near).toHaveLength(40);
    expect(ticksWith.far).toHaveLength(20);
    // Genau jeder zweite Tick, nicht zwei in Folge und dann eine Lücke.
    expect(
      ticksWith.far.every((tick, index) => index === 0 || tick - ticksWith.far[index - 1]! === 2),
    ).toBe(true);
  });
});

describe('Rechenzeit', () => {
  it('kodiert die Snapshots für 80 Betrachter mit je 79 bewegten Figuren in wenigen Millisekunden', async () => {
    h = await createHarness({ visible: () => true });
    const conns = Array.from({ length: 80 }, (_, i) => h.join(`t-${i}`));
    h.ticks(10, () => wander(conns, 0));
    // Ab hier zählt nur noch der Server: Die Verbindungen dekodieren nichts mehr, und jede
    // Eingabe bestätigt den Snapshot des Ticks davor.
    let sentBytes = 0;
    for (const conn of conns) {
      conn.send = (bytes) => {
        sentBytes += bytes.byteLength;
      };
    }
    const measure = (ticks: number, offset: number, ackTick?: number): number => {
      const durations: number[] = [];
      for (let tick = 0; tick < ticks; tick++) {
        conns.forEach((conn, index) => {
          h.input(conn, {
            ackTick: ackTick ?? h.shard.currentTick,
            moveZ: 127,
            yaw: (index * 811 + (offset + tick) * 600) & 0xffff,
            buttons: Button.Sprint,
          });
        });
        h.clock.now += TICK_MS;
        const startedAt = performance.now();
        h.shard.tick();
        durations.push(performance.now() - startedAt);
      }
      durations.sort((a, b) => a - b);
      return durations[Math.floor(durations.length / 2)]!;
    };
    measure(60, 10);
    sentBytes = 0;
    const withSnapshots = measure(200, 70);
    expect(sentBytes / (200 * 80)).toBeGreaterThan(400);
    // Dieselbe Last ohne Snapshots: Ein voller Sendepuffer hält sie zurück.
    for (const conn of conns) conn.buffered = Number.MAX_SAFE_INTEGER;
    sentBytes = 0;
    const without = measure(200, 270, h.shard.currentTick);
    expect(sentBytes).toBe(0);
    const net = withSnapshots - without;
    console.log(
      `80 Betrachter, je 79 bewegte Figuren: Tick im Median ${withSnapshots.toFixed(2)} ms, davon Snapshots ${net.toFixed(2)} ms (Budget für net: 4 ms mit interest)`,
    );
    // Großzügige Grenze, damit der Test auch auf langsamen CI-Maschinen stabil bleibt. Ohne
    // Testrahmen gemessen sind es auf der Build-Maschine rund 2 ms.
    expect(net).toBeLessThan(TICK_MS / 2);
  });
});

// ---------------------------------------------------------------------------
// Seit M5: Fahrzeuge im Budget (docs/design/M5.md 4.9)
// ---------------------------------------------------------------------------

describe('Fahrzeuge im Budget (docs/design/M5.md 4.9)', () => {
  /** 400 × 400 m ebener Boden: Platz für 60 Fahrzeuge und 70 Figuren. */
  const LOT: LevelDef = {
    id: 79,
    name: 'Parkplatz',
    killY: -25,
    spawns: [
      { position: [0, 0.05, -60], yaw: 0, side: 'crew' },
      { position: [4, 0.05, -60], yaw: 0, side: 'police' },
    ],
    boxes: [{ id: 'ground', kind: 'ground', center: [0, -0.5, 0], halfExtents: [200, 0.5, 200] }],
    bounds: { center: [0, 20, 0], halfExtents: [200, 40, 200] },
  };

  it('Überlast: das eigene Fahrzeug in jedem Paket, Sitze nur mit gehaltenen Handles, niemand verhungert', async () => {
    // Jeder sieht alles, auch alle Fahrzeuge: weit mehr, als in 1.000 Byte passt.
    h = await createHarness({ level: LOT, visibility: new ScriptedVisibility() });
    const driverConn = h.join('d');
    const driver = h.playerOf(driverConn);
    const others = Array.from({ length: 70 }, (_, i) => h.join(`o-${i}`));
    const vehicles = h.system<VehiclesSystem>('vehicles');
    const interest = h.system<InterestSystem>('interest');
    const own = vehicles.spawn(1, { x: 0, y: 0, z: -40 }, 0, 'owned')!;
    expect(vehicles.board(driver, own, 0)).toBe(true);
    for (let i = 0; i < 60; i++) {
      vehicles.spawn(1, { x: (i % 10) * 7 - 35, y: 0, z: Math.floor(i / 10) * 9 }, 0, 'owned');
    }
    // Ein zweiter Fahrer: Seine Figur kommt mit Fahrzeug (occupant).
    const otherCar = vehicles.spawn(2, { x: 20, y: 0, z: -40 }, 0, 'owned')!;
    expect(vehicles.board(h.playerOf(others[0]!), otherCar, 0)).toBe(true);
    const mirror = new Mirror(driverConn);
    let ownHandle = 0;
    for (let tick = 0; tick < 90; tick++) {
      const before = driverConn.totalBytes;
      h.ticks(1, () => {
        h.input(driverConn, { moveZ: 127 });
        wander(others, tick);
      });
      expect(driverConn.totalBytes - before).toBeLessThanOrEqual(MAX_SNAPSHOT_BYTES);
      for (const snapshot of mirror.sync()) {
        // Sitze nennen nur Handles, die der Client nach diesem Paket hält.
        for (const record of snapshot.vehicles) {
          if ((record.mask & VehicleField.Full) === 0) continue;
          for (const seat of record.seats) {
            if (seat === 0) continue;
            expect(mirror.state.entities.has(seat)).toBe(true);
          }
        }
        if (tick < 3) continue;
        ownHandle = mirror.state.self?.seat.vehicle ?? 0;
        expect(ownHandle).not.toBe(0);
        // Das eigene Fahrzeug fährt: Es steckt in jedem Paket (reservierter Platz).
        expect(snapshot.vehicles.some((record) => record.handle === ownHandle)).toBe(true);
      }
    }
    // Niemand verhungert: Nach 3 Sekunden hält der Client jedes Fahrzeug, das er bekommen soll.
    const view = interest.view(driver).vehicles ?? [];
    expect(view.length).toBeGreaterThan(55);
    for (const entry of view) expect(mirror.state.vehicles.has(entry.handle)).toBe(true);
    expect(mirror.state.vehicles.has(ownHandle)).toBe(true);
  });
});
