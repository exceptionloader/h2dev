import {
  ANGLE_UNITS_PER_TURN,
  TIER_INTERVAL_TICKS,
  VEHICLE_SPEED_UNIT,
  VEHICLE_TILT_MAX,
  dequantizePos,
  unpackVehicleLook,
  type VehicleRecordState,
  type VehicleState,
} from '@heatrush/protocol';
import {
  NEUTRAL_VEHICLE_INPUT,
  VEHICLES,
  forwardSpeedOf,
  isValidVehicleState,
  isVehicleModelId,
  pushOut,
  rainQ8,
  tileOf,
  vehicleInput,
  vehicleMods,
  type EnvState,
  type Obb,
  type SimInput,
  type SimWorld,
  type VehicleDef,
  type VehicleInput,
} from '@heatrush/sim';
import { TIER_DELAY_TICKS } from './interpolation';
import type { VehicleUpdate } from './snapshot';

/**
 * Abgleich des eigenen Fahrzeugs (docs/design/M5.md 6 und 8.4): Weicht die Vorhersage für den
 * bestätigten Tick um mehr als 10 cm oder 2° ab, übernimmt der Client den Server-Zustand und
 * rechnet höchstens 30 offene Ticks neu. Der sichtbare Fehler verschwindet über 120 ms.
 */
export const VEHICLE_RECONCILE = Object.freeze({
  distance: 0.1,
  angle: (2 * Math.PI) / 180,
  maxReplayTicks: 30,
  blendMs: 120,
  /** Darüber kein Ausblenden: ein Sprung (Bergung, neuer Sitz) wird sofort gezeigt. */
  snapDistance: 5,
  snapAngle: Math.PI / 4,
});

/** Fremde Fahrzeuge zählen nur in diesem Umkreis als Hindernis (Meter, waagerecht). */
const OBSTACLE_RANGE = 30;
/** So viele Ticks merkt sich die Vorhersage (wie MAX_PENDING_INPUTS in client.ts). */
const MAX_ENTRIES = 90;
/** Stände pro Fahrzeug für die Interpolation: gut eine Sekunde bei 30 Ticks. */
const HISTORY_TICKS = 40;

export interface Quaternion {
  x: number;
  y: number;
  z: number;
  w: number;
}

/**
 * Lage eines Fahrzeugs aus den Winkeln der Leitung (VehicleRecord): Yaw in Protokoll-Einheiten
 * (0 = +z, Viertel = +x), Neigung und Rollen int8 mit 127 = 90°. Gegenstück zur Rechnung im
 * Server (Bug nach oben positiv, Rollen nach rechts positiv): q = Y(yaw) · X(−pitch) · Z(roll).
 */
export function vehicleQuaternion(
  yaw: number,
  pitch: number,
  roll: number,
  out: Quaternion = { x: 0, y: 0, z: 0, w: 1 },
): Quaternion {
  const toTilt = Math.PI / 2 / VEHICLE_TILT_MAX;
  const halfYaw = (((yaw & 0xffff) / ANGLE_UNITS_PER_TURN) * 2 * Math.PI) / 2;
  const halfPitch = (-pitch * toTilt) / 2;
  const halfRoll = (roll * toTilt) / 2;
  const sy = Math.sin(halfYaw);
  const cy = Math.cos(halfYaw);
  const sp = Math.sin(halfPitch);
  const cp = Math.cos(halfPitch);
  const sr = Math.sin(halfRoll);
  const cr = Math.cos(halfRoll);
  // Y · X: (0, sy, 0, cy) · (sp, 0, 0, cp)
  const ax = cy * sp;
  const ay = sy * cp;
  const az = -sy * sp;
  const aw = cy * cp;
  // (Y · X) · Z mit Z = (0, 0, sr, cr)
  out.x = ax * cr + ay * sr;
  out.y = ay * cr - ax * sr;
  out.z = aw * sr + az * cr;
  out.w = aw * cr - az * sr;
  return out;
}

/** Winkel zwischen zwei Lagen in Radiant (0..π). */
export function quaternionAngle(a: Quaternion, b: Quaternion): number {
  const dot = Math.abs(a.x * b.x + a.y * b.y + a.z * b.z + a.w * b.w);
  return 2 * Math.acos(Math.min(1, dot));
}

function multiply(a: Quaternion, b: Quaternion, out: Quaternion): Quaternion {
  const x = a.w * b.x + a.x * b.w + a.y * b.z - a.z * b.y;
  const y = a.w * b.y - a.x * b.z + a.y * b.w + a.z * b.x;
  const z = a.w * b.z + a.x * b.y - a.y * b.x + a.z * b.w;
  const w = a.w * b.w - a.x * b.x - a.y * b.y - a.z * b.z;
  out.x = x;
  out.y = y;
  out.z = z;
  out.w = w;
  return out;
}

/** Normierte Mischung zweier Lagen auf dem kürzeren Weg (für kleine Winkel genau genug). */
function nlerp(a: Quaternion, b: Quaternion, t: number, out: Quaternion): Quaternion {
  const sign = a.x * b.x + a.y * b.y + a.z * b.z + a.w * b.w < 0 ? -1 : 1;
  const x = a.x + (b.x * sign - a.x) * t;
  const y = a.y + (b.y * sign - a.y) * t;
  const z = a.z + (b.z * sign - a.z) * t;
  const w = a.w + (b.w * sign - a.w) * t;
  const length = Math.hypot(x, y, z, w) || 1;
  out.x = x / length;
  out.y = y / length;
  out.z = z / length;
  out.w = w / length;
  return out;
}

const IDENTITY: Readonly<Quaternion> = Object.freeze({ x: 0, y: 0, z: 0, w: 1 });

function quatOf(state: VehicleState): Quaternion {
  return { x: state.qx, y: state.qy, z: state.qz, w: state.qw };
}

/** Quader eines Fahrzeugs aus dem Datensatz der Leitung (Bodenpunkt, Winkel, Modell). */
export function vehicleRecordObb(record: VehicleRecordState): Obb | null {
  if (!isVehicleModelId(record.model)) return null;
  const def = VEHICLES[record.model];
  const q = vehicleQuaternion(record.yaw, record.pitch, record.roll);
  return obbAt(dequantizePos(record.x), dequantizePos(record.y), dequantizePos(record.z), q, def);
}

function obbAt(x: number, y: number, z: number, q: Quaternion, def: VehicleDef): Obb {
  // Mitte = Bodenpunkt + gedrehte Hochachse · half.y (wie vehicleObb in packages/sim).
  const h = def.half.y;
  return {
    x: x + 2 * (q.x * q.y - q.w * q.z) * h,
    y: y + (1 - 2 * (q.x * q.x + q.z * q.z)) * h,
    z: z + 2 * (q.y * q.z + q.w * q.x) * h,
    hx: def.half.x,
    hy: def.half.y,
    hz: def.half.z,
    qx: q.x,
    qy: q.y,
    qz: q.z,
    qw: q.w,
  };
}

// ---------------------------------------------------------------------------------------------
// Fremde Fahrzeuge: Interpolation
// ---------------------------------------------------------------------------------------------

/** Ein fremdes Fahrzeug für die Darstellung (interpoliert). Lage als Bodenpunkt in Metern. */
export interface RemoteVehicle {
  /** Handle beim Client, gilt nur, solange das Fahrzeug übertragen wird. */
  id: number;
  model: number;
  x: number;
  y: number;
  z: number;
  qx: number;
  qy: number;
  qz: number;
  qw: number;
  /** Tempo längs in m/s (auf 0,5 m/s genau). */
  speed: number;
  /** Lenkeinschlag −1..1. */
  steer: number;
  /** VehicleLook gepackt (unpackVehicleLook). */
  look: number;
  /** Handles der Insassen, 0 = frei. */
  seats: readonly [number, number, number, number];
  tier: number;
}

interface VehicleSample {
  tick: number;
  state: VehicleRecordState;
  q: Quaternion;
}

/**
 * Fremde Fahrzeuge zwischen zwei Ständen (docs/design/M5.md 6): wie Figuren, mit der Verzögerung
 * ihrer Übertragungsstufe (NPC-Fahrzeuge 200 oder 400 ms) und Lage als Quaternion. Ein voller
 * Datensatz zeigt das Fahrzeug sofort an seinem Ort. Über den neuesten Stand hinaus wird nichts
 * vorausgerechnet: Ein Fahrzeug, das stehen bleibt, soll nicht weiterrollen und zurückspringen.
 */
export class VehicleInterpolator {
  private readonly tracks = new Map<number, VehicleSample[]>();
  private newestTick = 0;

  push(tick: number, removed: readonly number[], updates: readonly VehicleUpdate[]): void {
    if (tick <= this.newestTick) return;
    this.newestTick = tick;
    for (const handle of removed) this.tracks.delete(handle);
    for (const update of updates) {
      const state = update.state;
      const sample: VehicleSample = {
        tick,
        state,
        q: vehicleQuaternion(state.yaw, state.pitch, state.roll),
      };
      const samples = this.tracks.get(update.handle);
      if (samples === undefined || update.full) {
        this.tracks.set(update.handle, [sample]);
        continue;
      }
      samples.push(sample);
      while (samples.length > 2 && samples[1]!.tick <= tick - HISTORY_TICKS) samples.shift();
    }
  }

  /**
   * Stände zum geschätzten Server-Tick serverTick (mit Nachkommastellen, siehe
   * SnapshotInterpolator.estimateServerTick). skip lässt ein Handle aus (das eigene Fahrzeug).
   */
  sample(serverTick: number | null, skip = 0): RemoteVehicle[] {
    const result: RemoteVehicle[] = [];
    for (const [id, samples] of this.tracks) {
      if (id === skip) continue;
      const newest = samples[samples.length - 1]!;
      const tier = unpackVehicleLook(newest.state.look).tier;
      const delay = TIER_DELAY_TICKS[tier] ?? 3;
      const at = serverTick === null ? newest.tick : Math.min(this.newestTick, serverTick - delay);
      result.push(sampleTrack(id, samples, at));
    }
    return result;
  }

  get size(): number {
    return this.tracks.size;
  }

  clear(): void {
    this.tracks.clear();
    this.newestTick = 0;
  }
}

function sampleTrack(id: number, samples: readonly VehicleSample[], at: number): RemoteVehicle {
  let index = samples.length - 1;
  while (index > 0 && samples[index]!.tick > at) index--;
  const from = samples[index]!;
  const to = samples[index + 1];
  if (to === undefined || from.tick >= at) return remoteVehicle(id, from, from, 0);
  const interval = TIER_INTERVAL_TICKS[unpackVehicleLook(to.state.look).tier] ?? 1;
  // Lange Lücke: Das Fahrzeug stand, die Bewegung gehört ins letzte Intervall (wie bei Figuren).
  const start = to.tick - from.tick <= 2 * interval ? from.tick : to.tick - interval;
  const alpha = at <= start ? 0 : Math.min(1, (at - start) / (to.tick - start));
  return remoteVehicle(id, from, to, alpha);
}

const mixed: Quaternion = { x: 0, y: 0, z: 0, w: 1 };

function remoteVehicle(
  id: number,
  from: VehicleSample,
  to: VehicleSample,
  alpha: number,
): RemoteVehicle {
  const a = from.state;
  const b = to.state;
  const discrete = alpha > 0 ? b : a;
  const q = nlerp(from.q, to.q, alpha, mixed);
  return {
    id,
    model: discrete.model,
    x: dequantizePos(a.x + (b.x - a.x) * alpha),
    y: dequantizePos(a.y + (b.y - a.y) * alpha),
    z: dequantizePos(a.z + (b.z - a.z) * alpha),
    qx: q.x,
    qy: q.y,
    qz: q.z,
    qw: q.w,
    speed: (a.speed + (b.speed - a.speed) * alpha) / VEHICLE_SPEED_UNIT,
    steer: (a.steer + (b.steer - a.steer) * alpha) / VEHICLE_TILT_MAX,
    look: discrete.look,
    seats: [discrete.seats[0], discrete.seats[1], discrete.seats[2], discrete.seats[3]],
    tier: unpackVehicleLook(discrete.look).tier,
  };
}

/** Hindernisse für pushOut: fremde Fahrzeuge im Umkreis, an ihrer dargestellten Stelle. */
export function obstaclesNear(
  vehicles: readonly RemoteVehicle[],
  x: number,
  z: number,
  range = OBSTACLE_RANGE,
): Obb[] {
  const out: Obb[] = [];
  for (const vehicle of vehicles) {
    if (!isVehicleModelId(vehicle.model)) continue;
    const dx = vehicle.x - x;
    const dz = vehicle.z - z;
    if (dx * dx + dz * dz > range * range) continue;
    const q = { x: vehicle.qx, y: vehicle.qy, z: vehicle.qz, w: vehicle.qw };
    out.push(obbAt(vehicle.x, vehicle.y, vehicle.z, q, VEHICLES[vehicle.model]));
  }
  return out;
}

// ---------------------------------------------------------------------------------------------
// Eigenes Fahrzeug: Vorhersage und Abgleich
// ---------------------------------------------------------------------------------------------

/** Was die Vorhersage aus dem letzten Snapshot über das eigene Fahrzeug weiß. */
export interface DriveContext {
  /** Modell 1..7 aus Self.Seat. */
  model: number;
  /** Zustand 0..100 und platte Reifen aus Self.Drive. */
  health: number;
  tires: number;
  /** Stand aus der Nachricht Env (Regen macht glatt), null vor der ersten. */
  env: EnvState | null;
  /** Fremde Fahrzeuge als unbewegliche Hindernisse (obstaclesNear). */
  obstacles: readonly Obb[];
  /** false: Der Server rechnet ohne Fahrer (Figur nicht handlungsfähig) oder hält alles an. */
  control: boolean;
  /** true: Runde vorbei, der Server bewegt nichts mehr. */
  stopped: boolean;
}

interface DriveEntry {
  tick: number;
  input: SimInput;
  /** Vorhergesagter Zustand nach diesem Tick, null, wenn nicht vorhergesagt (kein Fahrer, Kachel fehlt). */
  after: VehicleState | null;
}

/** Das eigene Fahrzeug für die Darstellung. Lage als Bodenpunkt in Metern. */
export interface VehicleRenderState {
  handle: number;
  model: number;
  x: number;
  y: number;
  z: number;
  qx: number;
  qy: number;
  qz: number;
  qw: number;
  /** Tempo längs in m/s. */
  speed: number;
  steer: number;
  /** false: Die Vorhersage pausiert (Kachel fehlt), gezeigt wird der Server-Zustand. */
  predicted: boolean;
}

export interface VehiclePredictionStats {
  /** Abgleiche mit übernommenem Server-Zustand. */
  corrections: number;
  /** Größte Abweichung eines Abgleichs in Metern. */
  maxCorrection: number;
  /** Meiste in einem Abgleich neu gerechnete Ticks (höchstens maxReplayTicks). */
  maxReplay: number;
  /** Ticks, in denen die Kachel unter dem Fahrzeug fehlte (tile_miss). */
  tileMisses: number;
}

/** Die Teile von SimWorld, die die Vorhersage braucht (Tests können sie ersetzen). */
export type VehicleWorld = Pick<
  SimWorld,
  'stepVehicle' | 'hasTile' | 'raycast' | 'castBox' | 'level'
>;

/**
 * Vorhersage des eigenen Fahrzeugs (docs/design/M5.md 6): nur als Fahrer, nur gegen die statische
 * Geometrie der eigenen SimWorld, mit den Abzügen aus Self.Drive und Env. Fremde Fahrzeuge
 * schieben nur heraus (pushOut), Stöße und Schaden rechnet allein der Server.
 *
 * Die Eingaben jedes Ticks merkt sich die Vorhersage auch zu Fuß: Steigt der Spieler ein, kann
 * sie vom ersten Drive-Stand aus die schon gesendeten Ticks nachrechnen.
 */
export class VehiclePredictor {
  private readonly entries: DriveEntry[] = [];
  private handle = 0;
  private model = 0;
  private current: VehicleState | null = null;
  private previous: VehicleState | null = null;
  /** Letzter Zustand vom Server (für die Pause bei fehlender Kachel). */
  private server: VehicleState | null = null;
  private paused = false;
  private readonly offset = { x: 0, y: 0, z: 0 };
  private readonly offsetRot: Quaternion = { x: 0, y: 0, z: 0, w: 1 };
  private blendStartMs = -Infinity;
  private readonly scratch: Quaternion = { x: 0, y: 0, z: 0, w: 1 };
  readonly stats: VehiclePredictionStats = {
    corrections: 0,
    maxCorrection: 0,
    maxReplay: 0,
    tileMisses: 0,
  };

  constructor(private readonly world: VehicleWorld) {}

  /** Sagt die Vorhersage gerade ein Fahrzeug vorher? */
  get active(): boolean {
    return this.current !== null;
  }

  /** Handle des vorhergesagten Fahrzeugs, 0 ohne. */
  get vehicle(): number {
    return this.handle;
  }

  /** Vorhergesagter Zustand nach dem letzten Tick, null ohne Fahrzeug. */
  get state(): Readonly<VehicleState> | null {
    return this.current;
  }

  /**
   * Ein Tick: merkt die Eingabe und rechnet das Fahrzeug weiter, wenn eines vorhergesagt wird.
   * input ist, was beim Server in die Bewegung eingeht (effectiveInput im Client).
   */
  advance(tick: number, input: SimInput, context: DriveContext): void {
    let after: VehicleState | null = null;
    if (this.current !== null) {
      this.previous = this.current;
      const next = this.step(this.current, input, tick, context);
      if (next === null) {
        // Kachel fehlt: anhalten und zeigen, was der Server sagt.
        this.paused = true;
        this.current = this.server ?? this.current;
        this.previous = this.current;
      } else {
        this.paused = false;
        this.current = next;
        after = next;
      }
    }
    this.entries.push({ tick, input, after });
    if (this.entries.length > MAX_ENTRIES) this.entries.shift();
  }

  /**
   * Abgleich mit dem Snapshot zu Server-Tick tick. server ist Self.Drive.state, solange der
   * Spieler fährt, sonst null (zu Fuß, Mitfahrer, Fahrzeug unbekannt): Dann endet die Vorhersage.
   *
   * @returns true, wenn der Server-Zustand übernommen wurde
   */
  reconcile(
    tick: number,
    handle: number,
    server: VehicleState | null,
    context: DriveContext,
    nowMs: number,
  ): boolean {
    let expected: VehicleState | null = null;
    let known = false;
    let drop = 0;
    for (const entry of this.entries) {
      if (entry.tick > tick) break;
      drop++;
      if (entry.tick === tick) {
        expected = entry.after;
        known = true;
      }
    }
    if (drop > 0) this.entries.splice(0, drop);

    if (server === null || handle === 0 || !isVehicleModelId(context.model)) {
      this.stop();
      return false;
    }
    this.server = server;
    const switched = handle !== this.handle || context.model !== this.model;
    if (
      !switched &&
      this.current !== null &&
      known &&
      expected !== null &&
      !exceeds(expected, server)
    ) {
      return false;
    }

    // Neu eingestiegen, Vorhersage falsch oder nicht prüfbar: vom Server-Zustand aus neu rechnen.
    const before = switched ? null : this.current;
    this.handle = handle;
    this.model = context.model;
    const replayed = this.replay(server, context);
    if (before === null) {
      this.resetBlend();
      return true;
    }
    // Nur eine geprüfte, falsche Vorhersage ist eine Korrektur. Ein Tick ohne Vorhersage (Kachel
    // fehlte) wird übernommen, zählt aber nicht.
    if (expected !== null) {
      this.stats.corrections++;
      const distance = Math.hypot(
        expected.x - server.x,
        expected.y - server.y,
        expected.z - server.z,
      );
      this.stats.maxCorrection = Math.max(this.stats.maxCorrection, distance);
    }
    this.blend(before, replayed, nowMs);
    return true;
  }

  /** Beendet die Vorhersage (Aussteigen, Sitzwechsel, Verbindungsende). Eingaben bleiben gemerkt. */
  stop(): void {
    this.handle = 0;
    this.model = 0;
    this.current = null;
    this.previous = null;
    this.server = null;
    this.paused = false;
    for (const entry of this.entries) entry.after = null;
    this.resetBlend();
  }

  /** Vergisst alles (neue Verbindung). */
  clear(): void {
    this.stop();
    this.entries.length = 0;
  }

  /**
   * Geglätteter Zustand für den aktuellen Frame. alpha ist der Anteil des laufenden Ticks (0..1),
   * wie bei der eigenen Figur.
   */
  render(alpha: number, nowMs: number): VehicleRenderState | null {
    const current = this.current;
    if (current === null) return null;
    const previous = this.previous ?? current;
    const t = Math.max(0, Math.min(1, alpha));
    const weight = Math.max(0, 1 - (nowMs - this.blendStartMs) / VEHICLE_RECONCILE.blendMs);
    const q = nlerp(quatOf(previous), quatOf(current), t, this.scratch);
    if (weight > 0) {
      const correction = nlerp(IDENTITY, this.offsetRot, weight, { x: 0, y: 0, z: 0, w: 1 });
      multiply(correction, q, q);
    }
    return {
      handle: this.handle,
      model: this.model,
      x: previous.x + (current.x - previous.x) * t + this.offset.x * weight,
      y: previous.y + (current.y - previous.y) * t + this.offset.y * weight,
      z: previous.z + (current.z - previous.z) * t + this.offset.z * weight,
      qx: q.x,
      qy: q.y,
      qz: q.z,
      qw: q.w,
      speed: forwardSpeedOf(current),
      steer: current.steer,
      predicted: !this.paused,
    };
  }

  /** Ein Tick wie im Server (vehicles.ts, dann pushOut statt collisions). null: Kachel fehlt. */
  private step(
    state: VehicleState,
    input: SimInput,
    tick: number,
    context: DriveContext,
  ): VehicleState | null {
    const tile = tileOf(state.x, state.z);
    if (!this.world.hasTile(tile.tx, tile.tz)) {
      this.stats.tileMisses++;
      return null;
    }
    if (context.stopped) return { ...state, vx: 0, vy: 0, vz: 0, wx: 0, wy: 0, wz: 0 };
    if (!isVehicleModelId(context.model)) return state;
    const def = VEHICLES[context.model];
    // Self.Drive.health ist 0..100 vom vollen Wert des Modells (aufgerundet).
    const health = (context.health * def.health) / 100;
    const rain = context.env === null ? 0 : rainQ8(context.env, tick);
    const mods = vehicleMods(def, health, context.tires, rain);
    const drive: VehicleInput =
      context.control && health > 0 ? vehicleInput(input) : NEUTRAL_VEHICLE_INPUT;
    const next = pushOut(
      this.world.stepVehicle(state, drive, def, mods),
      def,
      context.obstacles,
      this.world,
    );
    // Wie der Server (vehicles.ts): Ein ungültiges Ergebnis oder eines außerhalb des Levels
    // ersetzt er durch den letzten gültigen Zustand ohne Tempo.
    if (isValidVehicleState(next) && this.inBounds(next)) return next;
    return { ...state, vx: 0, vy: 0, vz: 0, wx: 0, wy: 0, wz: 0 };
  }

  private inBounds(state: VehicleState): boolean {
    const level = this.world.level;
    if (state.y < level.killY) return false;
    const bounds = level.bounds;
    if (bounds === undefined) return true;
    return (
      Math.abs(state.x - bounds.center[0]) <= bounds.halfExtents[0] &&
      Math.abs(state.z - bounds.center[2]) <= bounds.halfExtents[2]
    );
  }

  /** Server-Zustand übernehmen und die offenen Ticks neu rechnen, höchstens maxReplayTicks. */
  private replay(server: VehicleState, context: DriveContext): VehicleState {
    let state = server;
    const limit = VEHICLE_RECONCILE.maxReplayTicks;
    // Bei sehr großer Verzögerung zählen nur die jüngsten Eingaben: Ältere offene Ticks bleiben
    // ohne Vorhersage und werden beim nächsten Snapshot wieder geprüft. So kostet ein Abgleich
    // nie mehr als 30 Schritte.
    const first = Math.max(0, this.entries.length - limit);
    let replayed = 0;
    let paused = false;
    for (let index = 0; index < this.entries.length; index++) {
      const entry = this.entries[index]!;
      if (index < first || paused) {
        entry.after = null;
        continue;
      }
      const next = this.step(state, entry.input, entry.tick, context);
      replayed++;
      if (next === null) {
        paused = true;
        entry.after = null;
        continue;
      }
      state = next;
      entry.after = next;
    }
    this.stats.maxReplay = Math.max(this.stats.maxReplay, replayed);
    this.paused = paused;
    this.current = state;
    this.previous = state;
    return state;
  }

  private blend(before: VehicleState, after: VehicleState, nowMs: number): void {
    const dx = before.x - after.x;
    const dy = before.y - after.y;
    const dz = before.z - after.z;
    const qBefore = quatOf(before);
    const qAfter = quatOf(after);
    if (
      Math.hypot(dx, dy, dz) > VEHICLE_RECONCILE.snapDistance ||
      quaternionAngle(qBefore, qAfter) > VEHICLE_RECONCILE.snapAngle
    ) {
      this.resetBlend();
      return;
    }
    // Was gerade noch an Fehler gezeigt wird, bleibt: neuer Fehler = Rest + neue Abweichung.
    const weight = Math.max(0, 1 - (nowMs - this.blendStartMs) / VEHICLE_RECONCILE.blendMs);
    this.offset.x = this.offset.x * weight + dx;
    this.offset.y = this.offset.y * weight + dy;
    this.offset.z = this.offset.z * weight + dz;
    const rest = nlerp(IDENTITY, this.offsetRot, weight, { x: 0, y: 0, z: 0, w: 1 });
    // Gezeigt war rest · qBefore, gezeigt werden soll offsetRot · qAfter: offsetRot = rest · qBefore · qAfter⁻¹.
    const inverse = { x: -qAfter.x, y: -qAfter.y, z: -qAfter.z, w: qAfter.w };
    multiply(multiply(rest, qBefore, this.offsetRot), inverse, this.offsetRot);
    this.blendStartMs = nowMs;
  }

  private resetBlend(): void {
    this.offset.x = 0;
    this.offset.y = 0;
    this.offset.z = 0;
    this.offsetRot.x = 0;
    this.offsetRot.y = 0;
    this.offsetRot.z = 0;
    this.offsetRot.w = 1;
    this.blendStartMs = -Infinity;
  }
}

/** Mehr als 10 cm oder 2° daneben? */
export function exceeds(expected: VehicleState, server: VehicleState): boolean {
  const distance = Math.hypot(expected.x - server.x, expected.y - server.y, expected.z - server.z);
  if (!(distance <= VEHICLE_RECONCILE.distance)) return true;
  return !(quaternionAngle(quatOf(expected), quatOf(server)) <= VEHICLE_RECONCILE.angle);
}
