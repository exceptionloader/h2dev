import { Button, MOVE_AXIS_MAX, PlayerStatus } from '@heatrush/protocol';
import {
  FogClient,
  RouteDriver,
  aimFromCamera,
  connectDirect,
  nearestVehicles,
  vehicleFrame,
  type DirectLink,
  type InputFields,
  type RoutePoint,
} from '@heatrush/redteam';
import { VEHICLES, doorPosition, type VehicleModelId } from '@heatrush/sim';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  COLUMNS,
  DISTRICT_IDS,
  PORT_SOLANO_MARKS,
  ROWS,
  STREET_X,
  STREET_Z,
  districtAt,
  hasStreetX,
  hasStreetZ,
  type DistrictId,
  type Fixture,
} from '../src/content/plan/map';
import type { LifecycleSystem } from '../src/index';
import type { Player } from '../src/world/player';
import type { Vehicle } from '../src/world/vehicle';
import {
  createPortSolanoShard,
  placePlayer,
  seatInNewVehicle,
  type PortSolanoShard,
} from '../../../tools/bots/src/index';
import { SECRET } from './helpers';

/**
 * Abnahme "Vollständige Map mit allen Bezirken" (docs/design/M5.md 1.3, 8.3): Ein Bot fährt eine
 * Route durch alle Bezirke von Port Solano und läuft zu jedem Delikt-Ziel, ohne Zurücksetzen.
 * Er steigt dafür am Straßenrand aus, geht zum Standpunkt vor der Theke oder dem Automaten, prüft
 * die Reichweite und steigt wieder in dasselbe Fahrzeug. Der Server rechnet jede Bewegung (echte
 * Kollisions-Kacheln, echter Shard), der Bot schickt nur Eingaben wie ein ehrlicher Client.
 * Verkehr und Passanten sind aus: Geprüft wird die Karte, nicht das Ausweichen.
 *
 * "Ohne Zurücksetzen" heißt: kein Sprung der Figur oder des Fahrzeugs, kein K. o., kein Respawn,
 * kein neues Fahrzeug. Rückwärts rangieren darf der Bot (RouteDriver), das zählt der Bericht.
 */
const MODEL: VehicleModelId = 1;
const CRUISE = 14;
/** Höchster Schritt pro Tick zu Fuß und im Fahrzeug, darüber ist es ein Sprung (Meter). */
const FOOT_STEP = 0.6;
const DRIVE_STEP = VEHICLES[MODEL].maxSpeed / 30 + 0.3;
/** Ein- und Aussteigen setzt die Figur vom Sitz an die Tür: nur dann darf sie weiter springen. */
const SEAT_STEP = 4;

// ---------------------------------------------------------------------------------------------
// Straßennetz (Kreuzungen und Straßenstücke aus dem Grundriss)
// ---------------------------------------------------------------------------------------------

interface NodeRef {
  i: number;
  j: number;
}

/** Eine Stelle auf der Mittellinie eines Straßenstücks zwischen zwei Kreuzungen. */
interface Spot {
  x: number;
  z: number;
  a: NodeRef;
  b: NodeRef;
}

function nodeKey(node: NodeRef): number {
  return node.j * (COLUMNS + 1) + node.i;
}

function nodeOf(key: number): NodeRef {
  return { i: key % (COLUMNS + 1), j: Math.floor(key / (COLUMNS + 1)) };
}

function nodePoint(node: NodeRef): RoutePoint {
  return { x: STREET_X[node.i]!, z: STREET_Z[node.j]! };
}

function neighbours(node: NodeRef): NodeRef[] {
  const { i, j } = node;
  const out: NodeRef[] = [];
  if (hasStreetX(i, j)) out.push({ i, j: j + 1 });
  if (hasStreetX(i, j - 1)) out.push({ i, j: j - 1 });
  if (hasStreetZ(i, j)) out.push({ i: i + 1, j });
  if (hasStreetZ(i - 1, j)) out.push({ i: i - 1, j });
  return out;
}

/**
 * Nächste Stelle auf einer Straßen-Mittellinie. Mit facing nur Stellen in dieser Richtung: Eine
 * Theke ist von der Straße vor ihr erreichbar, nicht von der hinter dem Laden.
 */
function nearestSpot(x: number, z: number, facing?: { dx: number; dz: number }): Spot {
  let best: Spot | null = null;
  let bestDistance = Infinity;
  const consider = (spot: Spot): void => {
    if (facing && (spot.x - x) * facing.dx + (spot.z - z) * facing.dz <= 0) return;
    const distance = Math.hypot(spot.x - x, spot.z - z);
    if (distance < bestDistance) {
      bestDistance = distance;
      best = spot;
    }
  };
  for (let j = 0; j <= ROWS; j++) {
    for (let i = 0; i <= COLUMNS; i++) {
      if (hasStreetX(i, j)) {
        const z0 = STREET_Z[j]!;
        const z1 = STREET_Z[j + 1]!;
        consider({ x: STREET_X[i]!, z: clamp(z, z0, z1), a: { i, j }, b: { i, j: j + 1 } });
      }
      if (hasStreetZ(i, j)) {
        const x0 = STREET_X[i]!;
        const x1 = STREET_X[i + 1]!;
        consider({ x: clamp(x, x0, x1), z: STREET_Z[j]!, a: { i, j }, b: { i: i + 1, j } });
      }
    }
  }
  if (!best) throw new Error('Kein Straßenstück');
  return best;
}

function clamp(value: number, low: number, high: number): number {
  return Math.max(low, Math.min(high, value));
}

/**
 * Kürzester Weg zwischen zwei Kreuzungen (Dijkstra, gut 400 Knoten). Ohne das Stück zurück zu
 * came: An der ersten Kreuzung wendet der Bot nicht, er fährt um den Block.
 */
function shortestPath(from: NodeRef, to: NodeRef, came: NodeRef): NodeRef[] {
  const distance = new Map<number, number>([[nodeKey(from), 0]]);
  const previous = new Map<number, number>();
  const done = new Set<number>();
  for (;;) {
    let current = -1;
    let currentDistance = Infinity;
    for (const [key, value] of distance) {
      if (!done.has(key) && value < currentDistance) {
        current = key;
        currentDistance = value;
      }
    }
    if (current < 0) throw new Error('Kreuzung nicht erreichbar');
    if (current === nodeKey(to)) break;
    done.add(current);
    const node = nodeOf(current);
    const here = nodePoint(node);
    for (const next of neighbours(node)) {
      if (current === nodeKey(from) && nodeKey(next) === nodeKey(came)) continue;
      const there = nodePoint(next);
      const candidate = currentDistance + Math.hypot(there.x - here.x, there.z - here.z);
      if (candidate < (distance.get(nodeKey(next)) ?? Infinity)) {
        distance.set(nodeKey(next), candidate);
        previous.set(nodeKey(next), current);
      }
    }
  }
  const path: NodeRef[] = [to];
  for (let key = nodeKey(to); previous.has(key);) {
    key = previous.get(key)!;
    path.unshift(nodeOf(key));
  }
  return path;
}

function pathLength(points: readonly RoutePoint[]): number {
  let total = 0;
  for (let n = 1; n < points.length; n++) {
    total += Math.hypot(points[n]!.x - points[n - 1]!.x, points[n]!.z - points[n - 1]!.z);
  }
  return total;
}

/**
 * Strecke von einer Stelle zur nächsten über die Kreuzungen. Wenden kostet einen Aufschlag:
 * Der Bot fährt lieber um den Block als auf der Straße zu drehen.
 */
function planRoute(from: Spot, heading: { fx: number; fz: number }, to: Spot): RoutePoint[] {
  const same =
    (nodeKey(from.a) === nodeKey(to.a) && nodeKey(from.b) === nodeKey(to.b)) ||
    (nodeKey(from.a) === nodeKey(to.b) && nodeKey(from.b) === nodeKey(to.a));
  const ahead = (x: number, z: number): boolean =>
    (x - from.x) * heading.fx + (z - from.z) * heading.fz >= 0;
  if (same && ahead(to.x, to.z)) return [from, to];
  let best: RoutePoint[] = [];
  let bestCost = Infinity;
  for (const [start, came] of [
    [from.a, from.b],
    [from.b, from.a],
  ] as const) {
    for (const end of [to.a, to.b]) {
      const nodes = shortestPath(start, end, came).map(nodePoint);
      const points = [{ x: from.x, z: from.z }, ...nodes, { x: to.x, z: to.z }];
      const first = nodes[0]!;
      const cost = pathLength(points) + (ahead(first.x, first.z) ? 0 : 1000);
      if (cost < bestCost) {
        bestCost = cost;
        best = points;
      }
    }
  }
  return best;
}

/** Punkte etwa alle 4 m, dazu 40 m Verlängerung über das Ziel hinaus (RouteDriver fährt im Kreis). */
function densify(points: readonly RoutePoint[]): RoutePoint[] {
  const out: RoutePoint[] = [];
  for (let n = 1; n < points.length; n++) {
    const a = points[n - 1]!;
    const b = points[n]!;
    const steps = Math.max(1, Math.ceil(Math.hypot(b.x - a.x, b.z - a.z) / 4));
    for (let s = 0; s < steps; s++) {
      out.push({ x: a.x + ((b.x - a.x) * s) / steps, z: a.z + ((b.z - a.z) * s) / steps });
    }
  }
  const last = points[points.length - 1]!;
  const before = points[points.length - 2] ?? last;
  const length = Math.hypot(last.x - before.x, last.z - before.z) || 1;
  for (let s = 0; s <= 10; s++) {
    out.push({
      x: last.x + ((last.x - before.x) / length) * 4 * s,
      z: last.z + ((last.z - before.z) / length) * 4 * s,
    });
  }
  return out;
}

// ---------------------------------------------------------------------------------------------
// Ziele: alle Delikt-Ziele (Standpunkt aus den Marken) und ein Halt in jedem Bezirk ohne Ziel
// ---------------------------------------------------------------------------------------------

interface Stop {
  label: string;
  district: DistrictId;
  /** Die Stelle auf der Straße, an der der Bot hält. */
  spot: Spot;
  /** Delikt-Ziel: Standpunkt und Zielpunkt der Theke oder des Automaten. */
  fixture?: Fixture;
}

function fixtureStop(label: string, fixture: Fixture): Stop {
  const [x, , z] = fixture.stand;
  // Blickrichtung der Theke: vom Zielpunkt zum Standpunkt.
  const facing = { dx: x - fixture.face[0], dz: z - fixture.face[2] };
  return { label, district: districtAt(x, z), spot: nearestSpot(x, z, facing), fixture };
}

function plannedStops(): Stop[] {
  const marks = PORT_SOLANO_MARKS;
  const stops: Stop[] = [
    ...marks.kiosks.map((fixture, n) => fixtureStop(`ps:kiosk:${n}`, fixture)),
    ...marks.gasStations.map((station, n) => fixtureStop(`ps:gas:${n}`, station.counter)),
    ...marks.atms.map((fixture, n) => fixtureStop(`ps:atm:${n}`, fixture)),
  ];
  // Bezirke ohne Delikt-Ziel: an der Kreuzung halten, die der Mitte des Bezirks am nächsten liegt.
  for (const district of DISTRICT_IDS) {
    if (stops.some((stop) => stop.district === district)) continue;
    let best: NodeRef | null = null;
    let bestDistance = Infinity;
    const members: NodeRef[] = [];
    for (let j = 0; j <= ROWS; j++) {
      for (let i = 0; i <= COLUMNS; i++) {
        if (neighbours({ i, j }).length === 0) continue;
        const point = nodePoint({ i, j });
        if (districtAt(point.x + 1, point.z + 1) === district) members.push({ i, j });
      }
    }
    const cx = members.reduce((sum, node) => sum + nodePoint(node).x, 0) / members.length;
    const cz = members.reduce((sum, node) => sum + nodePoint(node).z, 0) / members.length;
    for (const node of members) {
      const point = nodePoint(node);
      const distance = Math.hypot(point.x - cx, point.z - cz);
      if (distance < bestDistance) {
        bestDistance = distance;
        best = node;
      }
    }
    if (!best) throw new Error(`Bezirk ${district} ohne Kreuzung`);
    const point = nodePoint(best);
    // Etwas vor der Kreuzung halten: auf dem Straßenstück zum ersten Nachbarn.
    const next = nodePoint(neighbours(best)[0]!);
    const length = Math.hypot(next.x - point.x, next.z - point.z);
    const x = point.x + ((next.x - point.x) / length) * 30;
    const z = point.z + ((next.z - point.z) / length) * 30;
    stops.push({ label: `Bezirk ${district}`, district, spot: nearestSpot(x, z) });
  }
  return stops;
}

/** Reihenfolge nach dem jeweils nächsten Halt (Luftlinie): kurz genug für einen Test. */
function tour(stops: readonly Stop[], from: RoutePoint): Stop[] {
  const left = [...stops];
  const out: Stop[] = [];
  let at = from;
  while (left.length > 0) {
    let index = 0;
    left.forEach((stop, n) => {
      const best = left[index]!;
      if (
        Math.hypot(stop.spot.x - at.x, stop.spot.z - at.z) <
        Math.hypot(best.spot.x - at.x, best.spot.z - at.z)
      ) {
        index = n;
      }
    });
    const stop = left.splice(index, 1)[0]!;
    out.push(stop);
    at = stop.spot;
  }
  return out;
}

// ---------------------------------------------------------------------------------------------
// Der Bot
// ---------------------------------------------------------------------------------------------

interface Report {
  ticks: number;
  driven: number;
  walked: number;
  reached: string[];
  districts: Set<DistrictId>;
  jumps: string[];
  unstuck: number;
  maxReach: number;
}

class MapBot {
  readonly client = new FogClient({ inputLead: 1 });
  readonly link: DirectLink;
  readonly player: Player;
  vehicle!: Vehicle;
  readonly report: Report = {
    ticks: 0,
    driven: 0,
    walked: 0,
    reached: [],
    districts: new Set(),
    jumps: [],
    unstuck: 0,
    maxReach: 0,
  };
  /** Was der Bot gerade tut (für die Meldung eines Sprungs). */
  phase = 'Start';
  private last: RoutePoint | null = null;
  private lastMounted = false;
  private sinceMount = 0;

  constructor(
    private readonly rig: PortSolanoShard,
    uid = 'kartenfahrer',
  ) {
    this.link = connectDirect(rig.shard, this.client, { deferred: true });
    this.client.hello(rig.ticket(uid, 'crew'));
    this.link.flush();
    const player = rig.shard.getPlayerByUid(uid);
    if (!player) throw new Error('Bot ist nicht in der Welt');
    this.player = player;
  }

  /** Lage der Figur laut Server: im Fahrzeug die des Fahrzeugs. */
  private body(): RoutePoint {
    if (this.player.mount) return { x: this.vehicle.state.x, z: this.vehicle.state.z };
    return { x: this.player.state.x, z: this.player.state.z };
  }

  step(fields: InputFields = {}): void {
    this.client.input({ ...fields, tick: this.rig.shard.currentTick + 1 });
    this.rig.shard.tick();
    this.rig.shard.pumpLedger();
    this.link.flush();
    this.report.ticks++;
    const at = this.body();
    const mounted = this.player.mount !== null;
    if (this.last) {
      const moved = Math.hypot(at.x - this.last.x, at.z - this.last.z);
      const limit = mounted !== this.lastMounted ? SEAT_STEP : mounted ? DRIVE_STEP : FOOT_STEP;
      if (moved > limit) {
        this.report.jumps.push(
          `Tick ${this.rig.shard.currentTick}: ${moved.toFixed(2)} m (${mounted ? 'Fahrzeug' : 'zu Fuß'}, ` +
            `${this.phase}, ${this.sinceMount} Ticks nach dem Wechsel)`,
        );
      }
      if (mounted === this.lastMounted) {
        if (mounted) this.report.driven += moved;
        else this.report.walked += moved;
      }
    }
    this.sinceMount = mounted !== this.lastMounted ? 0 : this.sinceMount + 1;
    this.last = at;
    this.lastMounted = mounted;
    this.report.districts.add(districtAt(at.x, at.z));
  }

  /** Fährt über die Strecke bis kurz vor das Ziel und hält mit der Handbremse. */
  drive(route: readonly RoutePoint[], goal: RoutePoint, label: string): void {
    const driver = new RouteDriver({ route: densify(route), cruise: CRUISE });
    const end = route[route.length - 1]!;
    const before = route[route.length - 2] ?? end;
    const limit = Math.ceil((pathLength(route) / 4) * 30) + 900;
    for (let tick = 0; ; tick++) {
      if (tick > limit) {
        const { x, z } = this.vehicle.state;
        throw new Error(
          `${label}: nach ${tick} Ticks nicht angekommen, steht bei (${x.toFixed(1)}, ` +
            `${z.toFixed(1)}), noch ${Math.hypot(goal.x - x, goal.z - z).toFixed(0)} m, ` +
            `${driver.unstuck} Mal rangiert, Strecke ${route.map((p) => `(${p.x.toFixed(0)}, ${p.z.toFixed(0)})`).join(' ')}`,
        );
      }
      const frame = vehicleFrame(this.vehicle.state);
      const remaining = Math.hypot(goal.x - frame.x, goal.z - frame.z);
      // Am Ziel vorbei (auf dem letzten Stück): auch dann halten.
      const passed =
        remaining < 25 &&
        (frame.x - goal.x) * (end.x - before.x) + (frame.z - goal.z) * (end.z - before.z) > 0;
      if (remaining < 9 || passed) break;
      this.step(driver.think(this.client));
    }
    this.report.unstuck += driver.unstuck;
    this.brake(label);
  }

  brake(label: string): void {
    for (let tick = 0; tick < 300; tick++) {
      if (vehicleFrame(this.vehicle.state).speed < 0.2) return;
      this.step({ buttons: Button.Handbrake });
    }
    throw new Error(`${label}: Fahrzeug hält nicht`);
  }

  /** Steigt aus (Flanke von Interact ohne Ziel). */
  exit(label: string): void {
    this.step({});
    for (let tick = 0; tick < 10 && this.player.mount; tick++) {
      this.step({ buttons: Button.Interact });
    }
    if (this.player.mount) throw new Error(`${label}: Aussteigen abgelehnt`);
    this.step({});
  }

  /** Geht geradeaus zu einem Punkt. Ohne Fortschritt über 2 Sekunden: festgelaufen. */
  walkTo(point: RoutePoint, tolerance: number, label: string): void {
    let best = Infinity;
    let since = 0;
    for (;;) {
      const at = this.client.position();
      const distance = Math.hypot(point.x - at.x, point.z - at.z);
      if (distance <= tolerance) return;
      this.phase = label;
      if (distance < best - 0.2) {
        best = distance;
        since = 0;
      } else if (++since > 60) {
        throw new Error(
          `${label}: festgelaufen bei (${at.x.toFixed(1)}, ${at.z.toFixed(1)}), ` +
            `noch ${distance.toFixed(1)} m bis (${point.x.toFixed(1)}, ${point.z.toFixed(1)})`,
        );
      }
      const aim = aimFromCamera(at, { x: point.x, y: at.y + 1.6, z: point.z });
      // Kurz vor dem Punkt langsamer, sonst pendelt die Figur um ihn herum.
      const moveZ = distance < 1 ? Math.round(MOVE_AXIS_MAX / 3) : MOVE_AXIS_MAX;
      this.step({ moveZ, yaw: aim.yaw, pitch: 0 });
    }
  }

  /** Steigt über die Fahrertür ein: hinlaufen, Interact auf das Handle halten. */
  enter(label: string): void {
    const def = this.vehicle.def;
    const door = doorPosition(this.vehicle.state, def, 0);
    // Einen halben Meter vor der Tür stehen bleiben: Wer in den Fahrzeug-Quader läuft, den
    // schiebt der Server hinaus (collisions.ts), und das sähe hier wie ein Sprung aus.
    const outX = door.x - this.vehicle.state.x;
    const outZ = door.z - this.vehicle.state.z;
    const out = Math.hypot(outX, outZ) || 1;
    const front = { x: door.x + (outX / out) * 0.5, z: door.z + (outZ / out) * 0.5 };
    this.walkTo(front, 0.3, `${label} (Tür)`);
    this.step({});
    const handle = nearestVehicles(this.client)[0] ?? 0;
    if (handle === 0) throw new Error(`${label}: Fahrzeug nicht im Snapshot`);
    for (let tick = 0; tick < 120 && !this.player.mount; tick++) {
      this.step({ buttons: Button.Interact, target: handle });
    }
    if (this.player.mount?.vehicle !== this.vehicle.id)
      throw new Error(`${label}: Einsteigen abgelehnt`);
    this.step({});
  }

  /**
   * Läuft vom haltenden Fahrzeug zum Standpunkt und zurück. Um das Fahrzeug herum über einen
   * Punkt vor oder hinter ihm, je nachdem, wo die Stelle liegt.
   */
  visit(stop: Stop, reach: number): void {
    const fixture = stop.fixture;
    if (!fixture) return;
    const frame = vehicleFrame(this.vehicle.state);
    const half = this.vehicle.def.half.z + 2.5;
    const side =
      (stop.spot.x - frame.x) * frame.fx + (stop.spot.z - frame.z) * frame.fz >= 0 ? 1 : -1;
    this.exit(stop.label);
    const at = this.client.position();
    const along = (at.x - frame.x) * frame.fx + (at.z - frame.z) * frame.fz;
    const flank = {
      x: at.x + frame.fx * (side * half - along),
      z: at.z + frame.fz * (side * half - along),
    };
    const middle = { x: frame.x + frame.fx * side * half, z: frame.z + frame.fz * side * half };
    const stand = { x: fixture.stand[0], z: fixture.stand[2] };
    const path = [flank, middle, stop.spot, stand];
    path.forEach((point, n) => this.walkTo(point, n === path.length - 1 ? 0.3 : 0.8, stop.label));
    // Reichweite zur Theke wie im Server: waagerecht vom Fußpunkt.
    const feet = this.client.position();
    const distance = Math.hypot(fixture.face[0] - feet.x, fixture.face[2] - feet.z);
    this.report.maxReach = Math.max(this.report.maxReach, distance);
    if (distance > reach) throw new Error(`${stop.label}: Theke ${distance.toFixed(2)} m entfernt`);
    this.report.reached.push(stop.label);
    for (const point of [stop.spot, middle, flank]) this.walkTo(point, 0.8, `${stop.label} zurück`);
    this.enter(stop.label);
  }
}

describe('Karte: alle Bezirke befahren, jedes Delikt-Ziel zu Fuß erreicht (docs/design/M5.md 1.3)', () => {
  let rig: PortSolanoShard;

  beforeAll(async () => {
    rig = await createPortSolanoShard({
      secret: SECRET,
      maxPlayers: 4,
      visibility: 'open',
      limits: { traffic: { maxDriving: 0, maxParked: 0 }, ped: { maxInstances: 0 } },
    });
  }, 120_000);

  afterAll(async () => {
    await rig?.dispose();
  });

  it(
    'ein Bot fährt durch alle 7 Bezirke und läuft zu allen 20 Delikt-Zielen, ohne Zurücksetzen',
    { timeout: 300_000 },
    () => {
      const bot = new MapBot(rig);
      const life = rig.shard.world.system<LifecycleSystem>('lifecycle');
      const reach = rig.shard.world.limits.crime.range;
      // Start wie nach der Garage: am Straßenrand neben dem Spawn ans Steuer.
      const spawn = bot.player.state;
      const start = nearestSpot(spawn.x, spawn.z);
      const towards = nodePoint(start.b);
      const startYaw = Math.atan2(towards.x - start.x, towards.z - start.z);
      bot.vehicle = seatInNewVehicle(rig, bot.player, MODEL, {
        x: start.x,
        z: start.z,
        yaw: startYaw,
      });
      const carId = bot.vehicle.id;
      for (let tick = 0; tick < 10; tick++) bot.step({});

      const stops = tour(plannedStops(), start);
      expect(stops.filter((stop) => stop.fixture).length).toBe(rig.content.crimeTargets.length);
      for (const stop of stops) {
        const frame = vehicleFrame(bot.vehicle.state);
        const here = nearestSpot(frame.x, frame.z);
        const route = planRoute(here, frame, stop.spot);
        bot.drive(route, stop.spot, stop.label);
        bot.visit(stop, reach);
        expect(life.statusOf(bot.player), stop.label).toBe(PlayerStatus.Alive);
        expect(bot.player.mount?.vehicle, stop.label).toBe(carId);
      }

      const report = bot.report;
      console.log(
        `Karte: ${report.ticks} Ticks (${(report.ticks / 30 / 60).toFixed(1)} min Spielzeit), ` +
          `${(report.driven / 1000).toFixed(2)} km gefahren, ${report.walked.toFixed(0)} m gelaufen, ` +
          `${report.reached.length} Ziele, Bezirke ${[...report.districts].sort().join(', ')}, ` +
          `${report.unstuck} Mal rangiert, größter Abstand zur Theke ${report.maxReach.toFixed(2)} m`,
      );
      expect(report.jumps).toEqual([]);
      expect(report.reached).toHaveLength(rig.content.crimeTargets.length);
      expect([...report.districts].sort()).toEqual([...DISTRICT_IDS].sort());
      expect(rig.shard.world.vehicles.get(carId)).toBe(bot.vehicle);
      expect(life.statusOf(bot.player)).toBe(PlayerStatus.Alive);
    },
  );

  it('die Prüfung ist nicht leer: ein Versetzen der Figur fällt als Sprung auf', () => {
    const bot = new MapBot(rig, 'gegenprobe');
    for (let tick = 0; tick < 5; tick++) bot.step({});
    expect(bot.report.jumps).toEqual([]);
    placePlayer(bot.player, bot.player.state.x + 40, bot.player.state.z);
    bot.step({});
    expect(bot.report.jumps).toHaveLength(1);
  });
});
