/**
 * Eine Flotte aus Bots auf Port Solano im selben Prozess wie der Shard (docs/design/M5.md 8.3):
 * Fahrer auf den Fahrspuren eines Bezirks und Fußgänger auf seinen Gehwegen. Jeder Bot ist ein
 * FogClient: Er weiß nur, was in den Bytes des Servers steht, und schickt eine Eingabe pro Tick.
 * Ins Fahrzeug kommt ein Fahrer über eine Abkürzung (vehicles.board, wie nach der Garage): Der
 * Lasttest misst das Fahren, nicht den Weg zur Garage.
 */
import { TICK_MS } from '@heatrush/protocol';
import {
  FogClient,
  RouteDriver,
  aimFromCamera,
  connectDirect,
  type DirectLink,
  type InputFields,
  type RoutePoint,
} from '@heatrush/redteam';
import type { VehicleModelId } from '@heatrush/sim';
import type { Shard } from '../../../apps/game-server/src/shard';
import type { System } from '../../../apps/game-server/src/systems/system';
import type { Player } from '../../../apps/game-server/src/world/player';
import type { Vehicle } from '../../../apps/game-server/src/world/vehicle';
import { circuitPose, type Circuit } from '../../../apps/game-server/src/content/plan/index';
import {
  PORTSOLANO_SERVER,
  circuitRoute,
  circuitSpot,
  districtCircuits,
  placePlayer,
  seatInNewVehicle,
  type DistrictId,
  type PortSolanoShard,
} from './portsolano';

/** Ein Gehirn: entscheidet aus dem Stand des Clients über die nächste Eingabe. */
export interface Brain {
  think(client: FogClient): InputFields;
}

/**
 * Läuft eine Strecke im Kreis (Gehweg). Richtung über yaw wie ein ehrlicher Client mit Maus,
 * Tempo über moveZ.
 */
export class RouteWalker implements Brain {
  private index = 0;
  private located = false;

  constructor(private readonly route: readonly RoutePoint[]) {}

  think(client: FogClient): InputFields {
    const at = client.position();
    if (!this.located) {
      let best = Infinity;
      this.route.forEach((point, index) => {
        const distance = Math.hypot(point.x - at.x, point.z - at.z);
        if (distance < best) {
          best = distance;
          this.index = index;
        }
      });
      this.located = true;
    }
    let target = this.route[this.index]!;
    if (Math.hypot(target.x - at.x, target.z - at.z) < 1.5) {
      this.index = (this.index + 1) % this.route.length;
      target = this.route[this.index]!;
    }
    const aim = aimFromCamera(at, { x: target.x, y: at.y + 1.6, z: target.z });
    return { moveZ: 127, yaw: aim.yaw, pitch: 0 };
  }
}

export interface FleetBot {
  readonly index: number;
  readonly uid: string;
  readonly client: FogClient;
  readonly link: DirectLink;
  readonly brain: Brain;
  readonly player: Player;
  readonly vehicle: Vehicle | null;
}

export interface FleetOptions {
  /** Zahl der Bots. */
  bots: number;
  /** Davon fahren so viele (die ersten). Standard: alle. */
  drivers?: number;
  district: DistrictId;
  /** Präfix der Konto-IDs. */
  prefix?: string;
}

/** Modelle der Crew im Wechsel (zivil), die Polizei fährt Dienstwagen. */
const CREW_MODELS: readonly VehicleModelId[] = [1, 2, 3, 4];

/** Gehweg-Rundkurse eines Bezirks. */
export function districtSidewalks(district: DistrictId): Circuit[] {
  return PORTSOLANO_SERVER.sidewalks.filter((circuit) => circuit.district === district);
}

/**
 * Meldet bots Clients am Shard an. Fahrer verteilen sich gleichmäßig auf die Fahrspur-Kurse des
 * Bezirks (versetzt, damit keine zwei Fahrzeuge auf einer Stelle beginnen), Fußgänger auf die
 * Gehwege. Gerade Indizes sind Crew, ungerade Polizei.
 */
export function joinFleet(rig: PortSolanoShard, options: FleetOptions): FleetBot[] {
  const lanes = districtCircuits(options.district);
  const walks = districtSidewalks(options.district);
  if (lanes.length === 0 || walks.length === 0) throw new Error('Bezirk ohne Kurse');
  const drivers = options.drivers ?? options.bots;
  const prefix = options.prefix ?? 'bot';
  const bots: FleetBot[] = [];
  const pose = { x: 0, y: 0, z: 0, yaw: 0, speed: 0 };
  for (let index = 0; index < options.bots; index++) {
    const uid = `${prefix}-${index}`;
    const side: 'crew' | 'police' = index % 2 === 0 ? 'crew' : 'police';
    const client = new FogClient({ inputLead: 1 });
    const link = connectDirect(rig.shard, client, { deferred: true });
    client.hello(rig.ticket(uid, side));
    link.flush();
    const player = rig.shard.getPlayerByUid(uid);
    if (!player) throw new Error(`${uid} ist nicht in der Welt`);
    let brain: Brain;
    let vehicle: Vehicle | null = null;
    if (index < drivers) {
      const circuit = lanes[index % lanes.length]!;
      const lap = Math.floor(index / lanes.length);
      const laps = Math.ceil(drivers / lanes.length);
      const spot = circuitSpot(circuit, (lap + 0.37) / laps);
      vehicle =
        side === 'police'
          ? seatInNewVehicle(rig, player, 5, spot, 'service')
          : seatInNewVehicle(rig, player, CREW_MODELS[index % CREW_MODELS.length]!, spot);
      brain = new RouteDriver({ route: circuitRoute(circuit), cruise: 9 + (index % 5) });
    } else {
      const walk = walks[index % walks.length]!;
      circuitPose(walk, ((index * 7919) % 1000) * (walk.lapTicks / 1000), pose);
      placePlayer(player, pose.x, pose.z);
      brain = new RouteWalker(circuitRoute(walk, 3));
    }
    bots.push({ index, uid, client, link, brain, player, vehicle });
  }
  return bots;
}

/**
 * Misst die Zeit einzelner Systeme und des Netz-Teils pro Tick (docs/design/M5.md 4.11). Die
 * Messung umschließt die Methoden der Instanzen, wie load.test.ts für die Systeme aus M4.
 */
export class SystemTimer {
  /** Zeit pro Tick und Gruppe in Millisekunden. */
  readonly samples = new Map<string, number[]>();
  private current = new Map<string, number>();

  constructor(shard: Shard, groups: Readonly<Record<string, readonly string[]>>) {
    for (const [group, names] of Object.entries(groups)) {
      this.samples.set(group, []);
      for (const name of names) {
        if (name === 'net') {
          this.wrapNet(shard, group);
          continue;
        }
        const system: System = shard.world.system(name);
        const tick = system.tick?.bind(system);
        if (tick) system.tick = this.timed(group, tick);
      }
    }
  }

  private timed<A extends unknown[]>(group: string, run: (...args: A) => void) {
    return (...args: A): void => {
      const started = performance.now();
      run(...args);
      this.current.set(group, (this.current.get(group) ?? 0) + performance.now() - started);
    };
  }

  /** interest.update und das Schreiben der Snapshots (private Felder des Shards, nur hier). */
  private wrapNet(shard: Shard, group: string): void {
    const inner = shard as unknown as {
      interest: { update(tick: number): void };
      snapshots: { send(...args: unknown[]): void };
    };
    inner.interest.update = this.timed(group, inner.interest.update.bind(inner.interest));
    inner.snapshots.send = this.timed(group, inner.snapshots.send.bind(inner.snapshots));
  }

  /** Schließt den laufenden Tick ab. */
  next(): void {
    for (const [group, list] of this.samples) list.push(this.current.get(group) ?? 0);
    this.current.clear();
  }

  /** Verwirft alles Gemessene (nach dem Einlaufen). */
  reset(): void {
    for (const list of this.samples.values()) list.length = 0;
    this.current.clear();
  }
}

export interface Percentiles {
  p50: number;
  p99: number;
  max: number;
  mean: number;
}

export function percentiles(values: readonly number[]): Percentiles {
  if (values.length === 0) return { p50: 0, p99: 0, max: 0, mean: 0 };
  const sorted = [...values].sort((a, b) => a - b);
  const at = (share: number): number =>
    sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * share))]!;
  return {
    p50: at(0.5),
    p99: at(0.99),
    max: sorted[sorted.length - 1]!,
    mean: sorted.reduce((sum, value) => sum + value, 0) / sorted.length,
  };
}

/**
 * Ein Tick im Gleichschritt: alle Eingaben, dann shard.tick() (gemessen), Buchungen weitergeben,
 * Pakete an die Clients. Mit Worker wartet der Lauf danach, bis der Frame gerechnet ist
 * (Zeitraffer wie fog-load.test.ts: Die Zahl der Durchläufe hängt nicht an der Uhr).
 */
export async function fleetTick(
  rig: PortSolanoShard,
  bots: readonly FleetBot[],
  clock: { now: number },
): Promise<number> {
  const tick = rig.shard.currentTick + 1;
  for (const bot of bots) {
    if (bot.client.closed || bot.client.kicked) continue;
    bot.client.input({ ...bot.brain.think(bot.client), tick });
  }
  clock.now += TICK_MS;
  const started = performance.now();
  rig.shard.tick();
  const elapsed = performance.now() - started;
  rig.shard.pumpLedger();
  for (const bot of bots) bot.link.flush();
  if (rig.worker) await rig.worker.settle();
  return elapsed;
}
