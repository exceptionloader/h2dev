import { Activity, Faction, HidePhase, PlayerStatus, TICK_RATE } from '@heatrush/protocol';
import { CHEST_HEIGHT, HEAD_HEIGHT } from '@heatrush/sim';
import type { CameraDef } from '../content/loop.server';
import { isLoopContent } from '../content/loop.server';
import type { Player } from '../world/player';
import type { World } from '../world/world';
import type { CamerasApi, DispatchApi, HeatApi, HideSystem, LootApi, MovementApi } from './api';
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

/** Ein Kandidat einer Prüfung mit Abstand (Arbeitsfeld). */
interface Candidate {
  player: Player;
  distance: number;
  deferred: boolean;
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
  /** Strahl-Guthaben in 1/TICK_RATE Strahlen: pro Tick kommen cameraRaysPerSecond dazu. */
  private credit = 0;
  /** Pro Shard-ID: Zahl der Kameras, deren letzte Prüfung die Figur erfasste. */
  private readonly seenBy = new Map<number, number>();
  private readonly candidates: Candidate[] = [];
  private readonly nextSeen: number[] = [];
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
      const player = candidate.player;
      if (this.credit < rayCost) {
        // Budget erschöpft: Der Rest behält das letzte Ergebnis bis zur nächsten Prüfung.
        camera.deferred.add(player.id);
        if (previous.includes(player.id)) next.push(player.id);
        continue;
      }
      camera.deferred.delete(player.id);
      if (!this.rayFree(camera, player, CHEST_HEIGHT)) {
        if (this.credit < rayCost) {
          camera.deferred.add(player.id);
          if (previous.includes(player.id)) next.push(player.id);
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

  /** Kandidaten im Kegel, nach Vorrang (zuletzt leer ausgegangen, dann nah) sortiert. */
  private collect(camera: CameraRuntime): Candidate[] {
    const out = this.candidates;
    out.length = 0;
    const movement = this.movement;
    if (!movement) return out;
    const near = movement.near(camera.x, camera.z, camera.range);
    for (const player of near) {
      if (!this.watchable(player)) continue;
      const dx = player.state.x - camera.x;
      const dz = player.state.z - camera.z;
      const dy = player.state.y + CHEST_HEIGHT - camera.y;
      const flat = Math.sqrt(dx * dx + dz * dz);
      const distance = Math.sqrt(flat * flat + dy * dy);
      if (distance > camera.range) continue;
      if (flat >= BELOW_CAMERA && dx * camera.dirX + dz * camera.dirZ < camera.cosHalf * flat) {
        continue;
      }
      out.push({ player, distance, deferred: camera.deferred.has(player.id) });
    }
    out.sort(
      (a, b) =>
        Number(b.deferred) - Number(a.deferred) ||
        a.distance - b.distance ||
        a.player.id - b.player.id,
    );
    return out;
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
    this.credit -= RAY_UNITS;
    this.raysCast++;
    const dx = player.state.x - camera.x;
    const dy = player.state.y + height - camera.y;
    const dz = player.state.z - camera.z;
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
