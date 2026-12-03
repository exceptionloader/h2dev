import { Activity, Faction, HidePhase, PlayerStatus, TICK_RATE } from '@heatrush/protocol';
import { CHEST_HEIGHT, HEAD_HEIGHT } from '@heatrush/sim';
import type { CameraDef } from '../content/loop.server';
import { isLoopContent } from '../content/loop.server';
import type { Player } from '../world/player';
import type { World } from '../world/world';
import type {
  CamerasApi,
  DispatchApi,
  HeatApi,
  HideSystem,
  LootApi,
  MovementApi,
  Vehicle,
  VehiclesApi,
} from './api';
import type { LeaveReason, System } from './system';

/** Jede Kamera wird alle so viele Ticks geprüft (2 Hz bei 30 Ticks pro Sekunde). */
export const CAMERA_CHECK_TICKS = 15;
/** Höchstens so viele Kameras (Objekt-IDs 0xF400..0xF7FF). */
export const MAX_CAMERAS = 1024;
/** Der Strahl endet so knapp vor dem Zielpunkt: Er soll Wände treffen, nicht den Boden am Ziel. */
const RAY_SLACK = 0.05;
/** Waagerecht näher als das (m) steht die Figur unter der Kamera: Der Kegel gilt als getroffen. */
const BELOW_CAMERA = 0.5;
/** Kosten eines Strahls im Guthaben: Das Guthaben zählt in 1/TICK_RATE Strahlen. */
const RAY_UNITS = TICK_RATE;
/** Protokoll-Einheiten pro Radiant (65536 = 360°). */
const UNITS_PER_RADIAN = 32768 / Math.PI;

/** Eine Kamera zur Laufzeit: Lage, Blickrichtung und wen sie bei ihrer letzten Prüfung erfasste. */
interface CameraRuntime {
  readonly def: CameraDef;
  readonly x: number;
  readonly y: number;
  readonly z: number;
  /** Waagerechte Blickrichtung (Einheitsvektor). */
  readonly dirX: number;
  readonly dirZ: number;
  readonly cosHalf: number;
  readonly range: number;
  /** Shard-IDs, die die letzte Prüfung erfasste. */
  seen: number[];
  /** Shard-IDs, für die das Strahl-Budget nicht reichte: Sie kommen in der nächsten Prüfung zuerst. */
  readonly deferred: Set<number>;
  /** Pro Shard-ID der Tick, an dem diese Kamera die Heat zuletzt erhöht hat. */
  readonly raisedAt: Map<number, number>;
}

/**
 * Ein Kandidat einer Prüfung mit Abstand (Arbeitsfeld): eine Figur zu Fuß oder ein Fahrzeug mit
 * den Insassen, die für Kameras zählen (seit M5, docs/design/M5.md 4.10).
 */
interface Candidate {
  player: Player | null;
  vehicle: Vehicle | null;
  riders: Player[];
  distance: number;
  deferred: boolean;
}

/** Dachmitte eines Fahrzeugs (Arbeitsfeld). */
interface Point {
  x: number;
  y: number;
  z: number;
}

/** Was cameras von lifecycle braucht. */
interface StatusSource {
  statusOf(player: Player): PlayerStatus;
}

/**
 * Kameras (docs/design/M4.md 4.4). Besitzt die Kameras aus loop.server.ts (höchstens 1.024) und
 * pro Kamera die zuletzt erfassten Spieler. In M4 sind alle immer aktiv.
 *
 * Pro Tick wird ein Fünfzehntel der Kameras geprüft (2 Hz pro Kamera): Kandidaten aus dem
 * 32-m-Raster von movement, waagerechter Kegel um die Blickrichtung (35°, 25 m), dann ein Strahl
 * zur Brust und bei Bedarf einer zum Kopf. Höchstens cameraRaysPerSecond Strahlen, nahe Spieler
 * zuerst, wer leer ausging, kommt in der nächsten Prüfung derselben Kamera zuerst.
 *
 * Seit M5 (docs/design/M5.md 4.10) erfassen Kameras Fahrzeuge: ein Strahl zur Dachmitte, und
 * ist er frei, gelten alle Insassen als erfasst. Insassen prüft keine Kamera einzeln.
 *
 * Geprüft wird nur, wer für Heat und Einsatz zählt: Crew mit Heat, mit gemeldeter Beute, beim
 * Aufbrechen oder Nehmen oder als Täter eines Einsatzes. Versteckte und Figuren außerhalb der
 * Welt (detached) sieht keine Kamera. Wirkung: heat.markObserved, heat.raise(player, 'camera')
 * für Täter beim Aufbrechen, Nehmen oder mit gemeldeter Beute (je Kamera und Spieler einmal pro
 * cameraCooldownTicks, durch Kameras höchstens bis cameraMaxHeat) und dispatch.sighting.
 */
export class CamerasSystem implements CamerasApi {
  readonly name = 'cameras';
  private world!: World;
  private runtime: CameraRuntime[] = [];
  private movement: MovementApi | undefined;
  private heat: HeatApi | undefined;
  private dispatch: DispatchApi | undefined;
  private loot: LootApi | undefined;
  private hide: HideSystem | undefined;
  private life: StatusSource | undefined;
  private vehicles: VehiclesApi | undefined;
  /** Strahl-Guthaben in 1/TICK_RATE Strahlen: pro Tick kommen cameraRaysPerSecond dazu. */
  private credit = 0;
  /** Pro Shard-ID: Zahl der Kameras, deren letzte Prüfung die Figur erfasste. */
  private readonly seenBy = new Map<number, number>();
  private readonly candidates: Candidate[] = [];
  private readonly nextSeen: number[] = [];
  private readonly roof: Point = { x: 0, y: 0, z: 0 };
  /** Strahlen seit dem Start (für Tests und Messungen des Budgets). */
  raysCast = 0;

  init(world: World): void {
    this.world = world;
    const defs = isLoopContent(world.content) ? world.content.cameras : [];
    if (defs.length > MAX_CAMERAS) {
      throw new Error(`Zu viele Kameras: ${defs.length} (höchstens ${MAX_CAMERAS})`);
    }
    this.runtime = defs.map((def) => {
      const angle = (def.yaw & 0xffff) / UNITS_PER_RADIAN;
      // Kegel und Reichweite aus den Daten, nie weiter als die Grenzwerte erlauben.
      const limits = world.limits.heat;
      const half = Math.min(
        def.halfAngle / UNITS_PER_RADIAN,
        (limits.cameraHalfAngleDeg * Math.PI) / 180,
      );
      return {
        def,
        x: def.position[0],
        y: def.position[1],
        z: def.position[2],
        dirX: Math.sin(angle),
        dirZ: Math.cos(angle),
        cosHalf: Math.cos(half),
        range: Math.min(def.range, limits.cameraRange),
        seen: [],
        deferred: new Set(),
        raisedAt: new Map(),
      };
    });
    this.movement = world.findSystem<MovementApi>('movement');
    this.heat = world.findSystem<HeatApi>('heat');
    this.dispatch = world.findSystem<DispatchApi>('dispatch');
    this.loot = world.findSystem<LootApi>('loot');
    this.hide = world.findSystem<HideSystem>('hide');
    this.life = world.findSystem<StatusSource & System>('lifecycle');
    this.vehicles = world.findSystem<VehiclesApi & System>('vehicles');
    this.credit = this.creditCap();
  }

  /** Die Kameras des Levels (höchstens 1.024). */
  get cameras(): readonly CameraDef[] {
    return this.runtime.map((camera) => camera.def);
  }

  onLeave(player: Player, _reason: LeaveReason): void {
    this.seenBy.delete(player.id);
    for (const camera of this.runtime) {
      camera.deferred.delete(player.id);
      camera.raisedAt.delete(player.id);
      const index = camera.seen.indexOf(player.id);
      if (index >= 0) camera.seen.splice(index, 1);
    }
  }

  tick(tick: number): void {
    const rate = this.world.limits.heat.cameraRaysPerSecond;
    this.credit = Math.min(this.creditCap(), this.credit + Math.max(0, rate));
    const cameras = this.runtime;
    for (
      let index = tick % CAMERA_CHECK_TICKS;
      index < cameras.length;
      index += CAMERA_CHECK_TICKS
    ) {
      this.check(cameras[index]!, tick);
    }
  }

  sees(player: Player): boolean {
    return (this.seenBy.get(player.id) ?? 0) > 0;
  }

  // -------------------------------------------------------------------------

  /** Höchstens eine halbe Sekunde Strahlen auf Vorrat: ein voller Umlauf aller Kameras. */
  private creditCap(): number {
    return Math.max(0, this.world.limits.heat.cameraRaysPerSecond) * (TICK_RATE / 2);
  }

  private check(camera: CameraRuntime, tick: number): void {
    const candidates = this.collect(camera);
    const previous = camera.seen;
    const next = this.nextSeen;
    next.length = 0;
    const rayCost = this.world.limits.heat.cameraRaysPerSecond > 0 ? RAY_UNITS : Infinity;
    for (const candidate of candidates) {
      if (this.credit < rayCost) {
        // Budget erschöpft: Der Rest behält das letzte Ergebnis bis zur nächsten Prüfung.
        this.defer(camera, candidate, previous, next);
        continue;
      }
      const vehicle = candidate.vehicle;
      if (vehicle !== null) {
        // Ein Strahl zur Dachmitte erfasst das Fahrzeug und damit alle Insassen (4.10).
        for (const rider of candidate.riders) camera.deferred.delete(rider.id);
        roofCenter(vehicle, this.roof);
        if (!this.rayTo(camera, this.roof.x, this.roof.y, this.roof.z)) continue;
        for (const rider of candidate.riders) {
          next.push(rider.id);
          this.captured(camera, rider, tick);
        }
        continue;
      }
      const player = candidate.player;
      if (player === null) continue;
      camera.deferred.delete(player.id);
      if (!this.rayFree(camera, player, CHEST_HEIGHT)) {
        if (this.credit < rayCost) {
          this.defer(camera, candidate, previous, next);
          continue;
        }
        if (!this.rayFree(camera, player, HEAD_HEIGHT)) continue;
      }
      next.push(player.id);
      this.captured(camera, player, tick);
    }
    for (const id of previous) this.seenBy.set(id, (this.seenBy.get(id) ?? 1) - 1);
    for (const id of next) this.seenBy.set(id, (this.seenBy.get(id) ?? 0) + 1);
    for (const id of previous) if ((this.seenBy.get(id) ?? 0) <= 0) this.seenBy.delete(id);
    camera.seen = next.slice();
  }

  /** Ohne Strahl: zuerst in der nächsten Prüfung, bis dahin gilt das letzte Ergebnis. */
  private defer(
    camera: CameraRuntime,
    candidate: Candidate,
    previous: readonly number[],
    next: number[],
  ): void {
    const ids = candidate.vehicle !== null ? candidate.riders : [candidate.player];
    for (const player of ids) {
      if (player === null) continue;
      camera.deferred.add(player.id);
      if (previous.includes(player.id)) next.push(player.id);
    }
  }

  /** Kandidaten im Kegel, nach Vorrang (zuletzt leer ausgegangen, dann nah) sortiert. */
  private collect(camera: CameraRuntime): Candidate[] {
    const out = this.candidates;
    out.length = 0;
    const movement = this.movement;
    if (!movement) return out;
    const near = movement.near(camera.x, camera.z, camera.range);
    for (const player of near) {
      // Insassen erfasst die Kamera nur über ihr Fahrzeug.
      if (player.mount !== null || !this.watchable(player)) continue;
      const distance = this.inCone(
        camera,
        player.state.x,
        player.state.y + CHEST_HEIGHT,
        player.state.z,
      );
      if (distance < 0) continue;
      out.push({
        player,
        vehicle: null,
        riders: [],
        distance,
        deferred: camera.deferred.has(player.id),
      });
    }
    for (const vehicle of this.vehicles?.near(camera.x, camera.z, camera.range) ?? []) {
      let riders: Player[] | null = null;
      for (const id of vehicle.seats) {
        const rider = id === 0 ? undefined : this.world.players.get(id);
        if (rider === undefined || rider.mount?.vehicle !== vehicle.id) continue;
        if (!this.watchable(rider)) continue;
        (riders ??= []).push(rider);
      }
      if (riders === null) continue;
      roofCenter(vehicle, this.roof);
      const distance = this.inCone(camera, this.roof.x, this.roof.y, this.roof.z);
      if (distance < 0) continue;
      out.push({
        player: null,
        vehicle,
        riders,
        distance,
        deferred: riders.some((rider) => camera.deferred.has(rider.id)),
      });
    }
    out.sort(
      (a, b) =>
        Number(b.deferred) - Number(a.deferred) ||
        a.distance - b.distance ||
        candidateId(a) - candidateId(b),
    );
    return out;
  }

  /** Abstand zum Punkt, wenn er in Reichweite und im waagerechten Kegel liegt, sonst -1. */
  private inCone(camera: CameraRuntime, x: number, y: number, z: number): number {
    const dx = x - camera.x;
    const dz = z - camera.z;
    const dy = y - camera.y;
    const flat = Math.sqrt(dx * dx + dz * dz);
    const distance = Math.sqrt(flat * flat + dy * dy);
    if (!(distance <= camera.range)) return -1;
    if (flat >= BELOW_CAMERA && dx * camera.dirX + dz * camera.dirZ < camera.cosHalf * flat) {
      return -1;
    }
    return distance;
  }

  /** Zählt die Figur für Kameras? Nur Crew in der Welt, die für Heat oder Einsatz von Belang ist. */
  private watchable(player: Player): boolean {
    if (player.faction !== Faction.Crew || player.detached) return false;
    if (this.hide !== undefined && this.hide.phaseOf(player) === HidePhase.Hidden) return false;
    const status = this.life?.statusOf(player) ?? PlayerStatus.Alive;
    if (
      status === PlayerStatus.Dead ||
      status === PlayerStatus.Jailed ||
      status === PlayerStatus.Extracted
    ) {
      return false;
    }
    if ((this.heat?.heatOf(player) ?? 0) > 0) return true;
    if (this.offending(player)) return true;
    return (this.dispatch?.incidentOf(player) ?? 0) !== 0;
  }

  /** Bricht auf, nimmt oder trägt gemeldete Beute: Nur das hebt die Heat durch eine Kamera. */
  private offending(player: Player): boolean {
    const interact = player.comp.interact as { activity: Activity } | undefined;
    const activity = interact?.activity;
    if (activity === Activity.Break || activity === Activity.Take) return true;
    return this.loot?.carried(player).reported === true;
  }

  private rayFree(camera: CameraRuntime, player: Player, height: number): boolean {
    return this.rayTo(camera, player.state.x, player.state.y + height, player.state.z);
  }

  /** Ein Strahl von der Kamera zum Punkt. Kostet einen Strahl aus dem Guthaben. */
  private rayTo(camera: CameraRuntime, x: number, y: number, z: number): boolean {
    this.credit -= RAY_UNITS;
    this.raysCast++;
    const dx = x - camera.x;
    const dy = y - camera.y;
    const dz = z - camera.z;
    const length = Math.sqrt(dx * dx + dy * dy + dz * dz);
    if (length <= RAY_SLACK) return true;
    return (
      this.world.sim.raycast(
        camera.x,
        camera.y,
        camera.z,
        dx,
        dy,
        dz,
        length - RAY_SLACK,
        'sight',
      ) === null
    );
  }

  private captured(camera: CameraRuntime, player: Player, tick: number): void {
    const heat = this.heat;
    heat?.markObserved(player);
    if (heat && this.offending(player)) {
      const last = camera.raisedAt.get(player.id);
      const cooldown = this.world.limits.heat.cameraCooldownTicks;
      if (
        heat.heatOf(player) < this.world.limits.heat.cameraMaxHeat &&
        (last === undefined || tick - last >= cooldown)
      ) {
        camera.raisedAt.set(player.id, tick);
        heat.raise(player, 'camera');
      }
    }
    this.dispatch?.sighting(player, 'camera');
  }
}

/** Kleinste Shard-ID eines Kandidaten: feste Reihenfolge bei gleichem Abstand. */
function candidateId(candidate: Candidate): number {
  if (candidate.player !== null) return candidate.player.id;
  let id = Number.MAX_SAFE_INTEGER;
  for (const rider of candidate.riders) id = Math.min(id, rider.id);
  return id;
}

/**
 * Dachmitte eines Fahrzeugs in Weltkoordinaten: Oberkante der Kabine über ihrer Mitte, gedreht
 * mit der Lage des Fahrzeugs (v' = v + w·t + q × t mit t = 2·(q × v)). Der Zustand ist der
 * Bodenpunkt (vehicleObb).
 */
function roofCenter(vehicle: Vehicle, out: Point): void {
  const state = vehicle.state;
  const cabin = vehicle.def.cabin;
  const lx = cabin.center.x;
  const ly = cabin.center.y + cabin.half.y;
  const lz = cabin.center.z;
  const { qx, qy, qz, qw } = state;
  const tx = 2 * (qy * lz - qz * ly);
  const ty = 2 * (qz * lx - qx * lz);
  const tz = 2 * (qx * ly - qy * lx);
  out.x = state.x + lx + qw * tx + (qy * tz - qz * ty);
  out.y = state.y + ly + qw * ty + (qz * tx - qx * tz);
  out.z = state.z + lz + qw * tz + (qx * ty - qy * tx);
}
