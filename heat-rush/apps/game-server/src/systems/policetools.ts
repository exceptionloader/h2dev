import {
  ACTION_OK,
  ActionError,
  ActionKind,
  Activity,
  Faction,
  MAX_OWN_SPIKES,
  MAX_POLICE_SITES,
  PlayerStatus,
  SITE_ID_MAX,
  SPIKE_ID_BASE,
  SPIKE_ID_COUNT,
  SoundKind,
  TICK_RATE,
  emptyPolice,
  type ActionCode,
  type ActionMessage,
  type PoliceSite,
  type PoliceState,
  type SelfState,
} from '@heatrush/protocol';
import { CHEST_HEIGHT, HEAD_HEIGHT, VEHICLES, type Vec3 } from '@heatrush/sim';
import { isLoopContent } from '../content/loop.server';
import { PORT_SOLANO, PORT_SOLANO_MARKS } from '../content/plan/map';
import { nearestLane } from '../content/plan/lanes';
import type { RoadblockSite } from '../content/plan/sites';
import { isPortSolanoContent } from '../content/portsolano.server';
import { NpcKind } from '../world/npcs';
import type { Player } from '../world/player';
import type { Vehicle } from '../world/vehicle';
import type { World } from '../world/world';
import type {
  DispatchApi,
  EngagementApi,
  InteractSystem,
  InterestSystem,
  MovementApi,
  PtoolsApi,
  SoundSystem,
  SpikeObject,
  VehicleEntity,
  VehiclesApi,
} from './api';
import { roundRunning } from './round';
import type { LeaveReason, System } from './system';

/** Dienstwagen (VEHICLES in packages/sim): Nur sein Fahrer schaltet die Sirene. */
const SERVICE_MODEL = 5;
/** Absperrung (VEHICLES in packages/sim): zwei davon quer über die Straße bilden eine Sperre. */
const BARRIER_MODEL = 7;
/** Länge (längs, lokale z-Achse) und Breite einer Absperrung in Metern. */
const BARRIER_LENGTH = 2 * VEHICLES[BARRIER_MODEL].half.z;
const BARRIER_WIDTH = 2 * VEHICLES[BARRIER_MODEL].half.x;
/** Rand um die Sperre, in dem bei der Aufstellung keine Figur und kein Fahrzeug stehen darf. */
const BLOCK_MARGIN = 1;
/** Halber Durchmesser einer Figur für die Platzprüfungen. */
const FIGURE_RADIUS = 0.4;
/** Suchradius über das Rechteck hinaus: halbe Diagonale des größten Fahrzeugs, aufgerundet. */
const VEHICLE_REACH = 8;
/** NPC-Fahrzeug ohne bekanntes Modell: Maße eines Pkw. */
const NPC_CAR_HALF_WIDTH = 1;
const NPC_CAR_HALF_LENGTH = 2.5;
/** Einen eigenen Nagelgurt einsammeln: höchstens so weit (waagerecht), so lange. */
export const SPIKE_PICKUP_RANGE = 2;
export const SPIKE_PICKUP_TICKS = TICK_RATE;
/** Eine freigewordene Gurt-ID wird so lange nicht neu vergeben (keine Wiedererkennung). */
const SPIKE_ID_REUSE_TICKS = 60 * TICK_RATE;
/** Bodensuche unter einem Gurt: so weit über und unter den Füßen des Polizisten. */
const GROUND_ABOVE = 1;
const GROUND_BELOW = 2;
/** Bodensuche unter einer Stelle: so weit über und unter der Höhe aus den Daten. */
const SITE_GROUND_ABOVE = 3;
const SITE_GROUND_BELOW = 6;
/** Gurt etwas über dem Boden: Der Strahl zur Mitte soll nicht im Asphalt enden. */
const SPIKE_SIGHT_LIFT = 0.1;
const TAU = 2 * Math.PI;

/** Eigener Zustand eines Polizisten (docs/design/M5.md 4.7). */
export interface PtoolsState {
  /** IDs der eigenen Nagelgurte, höchstens maxStripsPerCop. */
  strips: number[];
  /** Eigene Sperre (Roadblock.id), 0 = keine. */
  block: number;
  stripReadyTick: number;
  blockReadyTick: number;
  /** siteIds aus der letzten Erneuerung, die nächsten zuerst. Nur sie darf er anfordern. */
  sites: number[];
  /** Tick der nächsten Erneuerung der Stellen. */
  sitesTick: number;
  /** Zuletzt geschriebenes Self.Police. Wird nie verändert, nur ersetzt. */
  police: PoliceState;
}

declare module '../world/player' {
  interface PlayerComponents {
    ptools: PtoolsState;
  }
}

/** Eine Stelle zur Laufzeit: Daten, Wert für Self.Police, statisch gültig (50-m-Regel). */
interface SiteRuntime {
  readonly def: RoadblockSite;
  readonly x: number;
  readonly y: number;
  readonly z: number;
  readonly wire: PoliceSite;
}

/** Eine Straßensperre: erst angefordert, nach blockDelayTicks gestellt. */
interface Roadblock {
  readonly id: number;
  readonly site: SiteRuntime;
  /** Player.id und uid des Polizisten, der sie angefordert hat. owner 0: hat die Welt verlassen. */
  owner: number;
  readonly uid: string;
  /** Einsatz des Polizisten bei der Anforderung. */
  readonly incident: number;
  placed: boolean;
  readonly placeTick: number;
  /** Bis hierher wartet die Aufstellung auf freien Platz, danach Absage. */
  readonly deadline: number;
  /** Ende der Dauer nach der Aufstellung. */
  endTick: number;
  /** Ende nach dem Einsatz (blockAfterIncidentTicks), -1 solange der Einsatz läuft. */
  incidentEndTick: number;
  readonly barriers: Vehicle[];
}

/** Ein Nagelgurt zur Laufzeit. */
interface Strip extends SpikeObject {
  readonly position: { x: number; y: number; z: number };
  readonly uid: string;
  readonly laidTick: number;
  /** Tick des ersten Treffers, -1 ohne. */
  hitTick: number;
  /** Fahrzeuge, deren Treffer schon gemeldet ist. */
  readonly hit: Set<number>;
}

/** Was ptools von lifecycle braucht. */
interface StatusSource {
  statusOf(player: Player): PlayerStatus;
}

/** Was ptools von dispatch zusätzlich zur Schnittstelle braucht (DispatchSystem). */
interface IncidentHeat {
  incidentHeat?(id: number): number;
}

/** Ein Platz in Koordinaten eines Rechtecks: Mitte, Richtung der langen Seite, halbe Kanten. */
interface Area {
  x: number;
  z: number;
  /** Einheitsvektor der ersten Achse (waagerecht). */
  ax: number;
  az: number;
  /** Halbe Kanten längs der ersten und der zweiten Achse. */
  h1: number;
  h2: number;
}

/**
 * System ptools (docs/design/M5.md 4.7): Sirene, Straßensperre, Nagelgurt (Prompt 8.5). Besitzt
 * player.comp.ptools, die Sperren (höchstens maxBlocksPerShard) und die Gurte (höchstens
 * maxStripsPerShard).
 *
 * Alles ist ein Zustandsautomat im Server. Die Rolle kommt nur aus der Sitzung (player.faction),
 * Stellen nur aus der Liste, die der Server dem Polizisten selbst genannt hat, Ort und Richtung
 * eines Gurts nur aus der Lage der Figur. Jede Grenze, Abklingzeit und Platzprüfung gilt beim
 * Anfordern und noch einmal bei der Wirkung.
 *
 * - Sirene: nur der Fahrer eines Dienstwagens. Setzt vehicle.siren, sonst keine Wirkung.
 * - Stellen: die 4 nächsten gültigen bis siteRange, erneuert alle siteRefreshTicks, nur für den
 *   Fahrer eines Dienstwagens mit Zuteilung zu einem Einsatz ab siteMinHeat. Gültig ist eine
 *   Stelle weiter als siteClearance von Spawns, Wachen und allen 6 Extraction-Punkten (die Regel
 *   gilt für alle 6, verrät also nicht die 4 aktiven) und ohne Sperre.
 * - Sperre: höchstens eine pro Polizist und maxBlocksPerShard pro Shard, Abklingzeit ab der
 *   Anforderung. Nach blockDelayTicks zwei Absperrungen quer über die Straße, wenn dort keine
 *   Figur und kein Fahrzeug steht, sonst höchstens blockWaitTicks warten und absagen.
 * - Nagelgurt: zu Fuß über interact.startAction, 1,5 m vor der Figur quer zur Spur, nur auf einer
 *   Fahrspur, frei von Figuren und Fahrzeugen. Scharf nach stripArmTicks, weg nach stripTicks oder
 *   stripAfterHitTicks nach dem ersten Treffer. affects: nur Fahrzeuge mit einem Insassen ab
 *   Heat 1, nie Dienstwagen, NPC-Verkehr oder Sperren.
 *
 * Der Client erfährt nur ActionResult, Self.Police und die Gurte, die er sieht (ObjectRecord 7).
 */
export class PtoolsSystem implements PtoolsApi {
  readonly name = 'ptools';
  readonly actions = [ActionKind.Siren, ActionKind.Roadblock, ActionKind.SpikeStrip] as const;

  private world!: World;
  private vehicles!: VehiclesApi;
  private movement: MovementApi | undefined;
  private interact: InteractSystem | undefined;
  private interest: InterestSystem | undefined;
  private dispatch: (DispatchApi & IncidentHeat) | undefined;
  private engagement: EngagementApi | undefined;
  private sound: SoundSystem | undefined;
  private life: StatusSource | undefined;
  private round: System | undefined;

  /** Alle Stellen des Levels, die die 50-m-Regel erfüllen, nach siteId. */
  private readonly sites = new Map<number, SiteRuntime>();
  /** Spawns, Wachen und Extraction-Punkte: Kein Gurt näher als siteClearance. */
  private blockedPoints: { x: number; z: number }[] = [];
  private readonly blocks = new Map<number, Roadblock>();
  /** Sperre pro siteId (angefordert oder gestellt). */
  private readonly blockAt = new Map<number, Roadblock>();
  private nextBlockId = 1;
  private readonly stripList: Strip[] = [];
  /** Pro Gurt-ID (Index ab SPIKE_ID_BASE): ab diesem Tick wieder frei. */
  private readonly idFreeAt = new Float64Array(SPIKE_ID_COUNT);
  private readonly idUsed = new Uint8Array(SPIKE_ID_COUNT);
  /** Fahrzeuge mit Sirene: ein Dauergeräusch pro Tick. */
  private readonly sirens = new Set<Vehicle>();
  /** Arbeitsfelder. */
  private readonly nearest: SiteRuntime[] = [];
  private readonly area: Area = { x: 0, z: 0, ax: 1, az: 0, h1: 0, h2: 0 };
  private roundOver = false;

  init(world: World): void {
    this.world = world;
    this.vehicles = world.system<VehiclesApi>('vehicles');
    this.movement = world.findSystem<MovementApi>('movement');
    this.interact = world.findSystem<InteractSystem>('interact');
    this.interest = world.findSystem<InterestSystem>('interest');
    this.dispatch = world.findSystem<DispatchApi & IncidentHeat>('dispatch');
    this.engagement = world.findSystem<EngagementApi>('engagement');
    this.sound = world.findSystem<SoundSystem>('sound');
    this.life = world.findSystem<StatusSource & System>('lifecycle');
    this.round = world.findSystem('round');
    this.idFreeAt.fill(0);
    this.loadSites();
  }

  onJoin(player: Player, resumed: boolean): void {
    if (resumed && player.comp.ptools !== undefined) return;
    player.comp.ptools = {
      strips: [],
      block: 0,
      stripReadyTick: 0,
      blockReadyTick: 0,
      sites: [],
      sitesTick: 0,
      police: emptyPolice(),
    };
  }

  /**
   * Wer die Welt verlässt, nimmt seine Gurte mit: Ein Gurt ohne Polizisten hätte niemanden, nach
   * dessen Einsatzregeln er wirkt. Eine Sperre steht bis zu ihrem Ende weiter.
   */
  onLeave(player: Player, _reason: LeaveReason): void {
    const state = player.comp.ptools;
    if (state === undefined) return;
    for (const id of [...state.strips]) {
      const strip = this.stripById(id);
      if (strip) this.removeStrip(strip);
    }
    state.strips.length = 0;
    const block = this.blocks.get(state.block);
    if (block) block.owner = 0;
    state.block = 0;
  }

  tick(tick: number): void {
    if (!roundRunning(this.round)) {
      if (!this.roundOver) this.endAll();
      this.roundOver = true;
      return;
    }
    this.roundOver = false;
    this.tickBlocks(tick);
    this.tickStrips(tick);
    this.tickSirens();
    const limits = this.world.limits.ptools;
    const every = Math.max(1, limits.siteRefreshTicks);
    for (const player of this.world.players.values()) {
      if (player.faction !== Faction.Police) continue;
      const state = player.comp.ptools;
      // Versetzt pro Spieler: nicht alle Stellenlisten im selben Tick.
      if (tick >= state.sitesTick) {
        state.sitesTick = tick + every;
        this.refreshSites(player, state);
      }
      this.refreshPolice(player, state, tick);
    }
  }

  writeSelf(player: Player, out: SelfState): void {
    if (player.faction !== Faction.Police) return;
    out.police = player.comp.ptools.police;
  }

  writeVehicle(_viewer: Player, vehicle: Vehicle, out: VehicleEntity): void {
    out.siren = vehicle.siren;
  }

  onAction(player: Player, action: ActionMessage): ActionCode {
    switch (action.kind) {
      case ActionKind.Siren:
        return this.siren(player, action.a, action.b);
      case ActionKind.Roadblock:
        return this.requestBlock(player, action.a, action.b);
      case ActionKind.SpikeStrip:
        return this.spikeAction(player, action.a, action.b);
      default:
        return ActionError.Unsupported;
    }
  }

  /**
   * Wirkt dieser Gurt auf das Fahrzeug? Nur scharf, nie auf Dienstwagen, NPC-Verkehr oder Sperren,
   * nur mit einem Insassen ab Heat 1 (Kapitel 6: Heat 0 rollt darüber) und nur, wenn die
   * Einsatzregeln dem Polizisten eine Wirkung erlauben. Der erste Treffer zählt für das Ende.
   */
  affects(strip: SpikeObject, vehicle: Vehicle): boolean {
    const own = this.stripById(strip.id);
    if (own === undefined || own !== strip || !own.armed) return false;
    if (!roundRunning(this.round)) return false;
    if (vehicle.origin === 'npc' || vehicle.origin === 'block' || vehicle.origin === 'service') {
      return false;
    }
    if (vehicle.def.id === SERVICE_MODEL || vehicle.def.id === BARRIER_MODEL) return false;
    let wanted: Player | undefined;
    for (const id of vehicle.seats) {
      const occupant = id === 0 ? undefined : this.world.players.get(id);
      if (occupant === undefined || occupant.faction === Faction.Police) continue;
      const heat = occupant.comp.heat as { level: number } | undefined;
      if ((heat?.level ?? 0) >= 1) {
        wanted = occupant;
        break;
      }
    }
    if (wanted === undefined) return false;
    const owner = this.world.players.get(own.owner);
    if (owner === undefined || owner.faction !== Faction.Police) return false;
    if (this.engagement && this.engagement.mayDamageVehicle(owner, vehicle, 'spike') === 'none') {
      return false;
    }
    if (!own.hit.has(vehicle.id)) {
      own.hit.add(vehicle.id);
      if (own.hitTick < 0) {
        own.hitTick = this.world.tick;
        own.triggered = true;
      }
      const driver = this.world.players.get(vehicle.seats[0] ?? 0) ?? wanted;
      this.world.telemetry.emit({
        type: 'spike',
        tick: this.world.tick,
        uid: own.uid,
        strip: own.id,
        x: own.position.x,
        z: own.position.z,
        hit: driver.uid,
      });
    }
    return true;
  }

  strips(): readonly SpikeObject[] {
    return this.stripList;
  }

  /** Zahl der Sperren, angefordert oder gestellt (Tests, Messungen). */
  get blockCount(): number {
    return this.blocks.size;
  }

  /** Die Absperrungen einer gestellten Sperre an dieser Stelle (Tests). */
  barriersAt(siteId: number): readonly Vehicle[] {
    return this.blockAt.get(siteId)?.barriers ?? [];
  }

  // -------------------------------------------------------------------------
  // Rolle und Zustand
  // -------------------------------------------------------------------------

  /** Polizei aus der Sitzung, Rang ab minRank (bis M6 hat niemand einen Rang: 0). */
  private isOfficer(player: Player): boolean {
    if (player.faction !== Faction.Police) return false;
    return rankOf(player) >= this.world.limits.ptools.minRank;
  }

  private alive(player: Player): boolean {
    if (player.detached || !player.connected) return false;
    return (this.life?.statusOf(player) ?? PlayerStatus.Alive) === PlayerStatus.Alive;
  }

  /** Dienstwagen, in dem die Figur am Steuer sitzt, sonst undefined. */
  private serviceCarOf(player: Player): Vehicle | undefined {
    if (player.mount === null || player.mount.seat !== 0) return undefined;
    const vehicle = this.vehicles.vehicleOf(player);
    if (!vehicle || vehicle.seats[0] !== player.id) return undefined;
    if (vehicle.def.id !== SERVICE_MODEL || vehicle.origin !== 'service') return undefined;
    return vehicle;
  }

  /** Darf der Polizist gerade Stellen sehen und anfordern (Fahrer, Einsatz ab siteMinHeat)? */
  private mayBlock(player: Player): boolean {
    if (!this.isOfficer(player) || !this.alive(player)) return false;
    if (this.serviceCarOf(player) === undefined) return false;
    const incident = this.dispatch?.incidentOf(player) ?? 0;
    if (incident === 0) return false;
    const heat = this.dispatch?.incidentHeat?.(incident) ?? -1;
    return heat >= this.world.limits.ptools.siteMinHeat;
  }

  /** Self.Police neu, nur wenn sich etwas geändert hat (samePolice im Netz vergleicht Felder). */
  private refreshPolice(player: Player, state: PtoolsState, tick: number): void {
    const strips = Math.min(MAX_OWN_SPIKES, state.strips.length);
    const block = state.block !== 0 ? 1 : 0;
    const stripCd = cooldownOf(state.stripReadyTick, tick);
    const blockCd = cooldownOf(state.blockReadyTick, tick);
    const current = state.police;
    if (
      current.strips === strips &&
      current.block === block &&
      current.stripCd === stripCd &&
      current.blockCd === blockCd &&
      sameSites(current.sites, state.sites)
    ) {
      return;
    }
    const sites: PoliceSite[] = [];
    for (const id of state.sites) {
      const site = this.sites.get(id);
      if (site && sites.length < MAX_POLICE_SITES) sites.push(site.wire);
    }
    state.police = { strips, block, stripCd, blockCd, sites };
  }

  // -------------------------------------------------------------------------
  // Sirene
  // -------------------------------------------------------------------------

  /** Sirene: nur Polizei, nur am Steuer eines Dienstwagens, a = 0 aus, 1 an. */
  private siren(player: Player, on: number, b: number): ActionCode {
    if ((on !== 0 && on !== 1) || b !== 0) return ActionError.Denied;
    if (player.faction !== Faction.Police) return ActionError.Denied;
    if (!this.alive(player) || player.mount === null || player.mount.seat !== 0) {
      return ActionError.InvalidState;
    }
    const vehicle = this.vehicles.vehicleOf(player);
    if (!vehicle || vehicle.seats[0] !== player.id) return ActionError.InvalidState;
    if (vehicle.def.id !== SERVICE_MODEL || vehicle.origin !== 'service') {
      return ActionError.Denied;
    }
    vehicle.siren = on === 1;
    if (vehicle.siren) this.sirens.add(vehicle);
    else this.sirens.delete(vehicle);
    return ACTION_OK;
  }

  /** Dauergeräusch jeder laufenden Sirene. Ein Wrack oder ein entferntes Fahrzeug verstummt. */
  private tickSirens(): void {
    for (const vehicle of this.sirens) {
      if (this.world.vehicles.get(vehicle.id) !== vehicle || vehicle.health <= 0) {
        vehicle.siren = false;
        this.sirens.delete(vehicle);
        continue;
      }
      if (vehicle.siren) this.sound?.loop(vehicle, SoundKind.Siren);
      else this.sirens.delete(vehicle);
    }
  }

  // -------------------------------------------------------------------------
  // Stellen und Straßensperre
  // -------------------------------------------------------------------------

  /** Stellen aus den Daten, die die 50-m-Regel mit den Grenzwerten dieses Shards erfüllen. */
  private loadSites(): void {
    this.sites.clear();
    const content = this.world.content;
    const points: { x: number; z: number }[] = [];
    for (const spawn of this.world.level.spawns) {
      points.push({ x: spawn.position[0], z: spawn.position[2] });
    }
    if (isLoopContent(content)) {
      for (const point of content.extractionPoints) {
        points.push({ x: point.center[0], z: point.center[2] });
      }
    }
    if (content.levelId === PORT_SOLANO.id) {
      for (const station of PORT_SOLANO_MARKS.stations) {
        points.push({ x: station.center[0], z: station.center[2] });
      }
    }
    this.blockedPoints = points;
    if (!isPortSolanoContent(content)) return;
    for (const def of content.roadblockSites) {
      if (!Number.isInteger(def.id) || def.id < 1 || def.id > SITE_ID_MAX) continue;
      const [x, y, z] = def.position;
      if (!this.clearOfPoints(x, z)) continue;
      this.sites.set(def.id, {
        def,
        x,
        y,
        z,
        wire: Object.freeze({
          id: def.id,
          x: clampI16(Math.round(x * 2)),
          z: clampI16(Math.round(z * 2)),
          yaw: Math.round((wrapAngle(def.yaw) / TAU) * 256) & 0xff,
        }),
      });
    }
  }

  /** Weiter als siteClearance von allen Spawns, Wachen und Extraction-Punkten. */
  private clearOfPoints(x: number, z: number): boolean {
    const clearance = this.world.limits.ptools.siteClearance;
    for (const point of this.blockedPoints) {
      const dx = point.x - x;
      const dz = point.z - z;
      if (dx * dx + dz * dz <= clearance * clearance) return false;
    }
    return true;
  }

  /** Die 4 nächsten gültigen Stellen bis siteRange, nur für berechtigte Fahrer, sonst keine. */
  private refreshSites(player: Player, state: PtoolsState): void {
    if (!this.mayBlock(player)) {
      if (state.sites.length > 0) state.sites = [];
      return;
    }
    const range = this.world.limits.ptools.siteRange;
    const nearest = this.nearest;
    nearest.length = 0;
    const px = player.state.x;
    const pz = player.state.z;
    for (const site of this.sites.values()) {
      if (this.blockAt.has(site.def.id)) continue;
      const dx = site.x - px;
      const dz = site.z - pz;
      if (dx * dx + dz * dz > range * range) continue;
      nearest.push(site);
    }
    nearest.sort((a, b) => dist2(a, px, pz) - dist2(b, px, pz) || a.def.id - b.def.id);
    const ids = nearest.slice(0, MAX_POLICE_SITES).map((site) => site.def.id);
    if (!sameIds(ids, state.sites)) state.sites = ids;
  }

  /**
   * Aktion Roadblock: Stelle aus der eigenen Liste, eine Sperre pro Polizist, maxBlocksPerShard
   * pro Shard, Abklingzeit ab der Anforderung. Gestellt wird nach blockDelayTicks (tickBlocks).
   */
  private requestBlock(player: Player, siteId: number, b: number): ActionCode {
    if (!Number.isInteger(siteId) || siteId < 1 || siteId > SITE_ID_MAX || b !== 0) {
      return ActionError.Denied;
    }
    if (!this.isOfficer(player)) return ActionError.Denied;
    if (!roundRunning(this.round) || !this.alive(player)) return ActionError.InvalidState;
    if (this.serviceCarOf(player) === undefined) return ActionError.InvalidState;
    const state = player.comp.ptools;
    const limits = this.world.limits.ptools;
    const tick = this.world.tick;
    if (tick < state.blockReadyTick) return ActionError.Cooldown;
    if (state.block !== 0) return ActionError.Denied;
    // Nur eine Stelle, die der Server ihm selbst genannt hat, und nur solange er berechtigt ist.
    if (!state.sites.includes(siteId) || !this.mayBlock(player)) return ActionError.Denied;
    const site = this.sites.get(siteId);
    if (!site || this.blockAt.has(siteId)) return ActionError.Denied;
    if (this.blocks.size >= limits.maxBlocksPerShard) return ActionError.Denied;
    const placeTick = tick + Math.max(0, limits.blockDelayTicks);
    const block: Roadblock = {
      id: this.nextBlockId++,
      site,
      owner: player.id,
      uid: player.uid,
      incident: this.dispatch?.incidentOf(player) ?? 0,
      placed: false,
      placeTick,
      deadline: placeTick + Math.max(0, limits.blockWaitTicks),
      endTick: Number.POSITIVE_INFINITY,
      incidentEndTick: -1,
      barriers: [],
    };
    this.blocks.set(block.id, block);
    this.blockAt.set(siteId, block);
    state.block = block.id;
    state.blockReadyTick = tick + limits.blockCooldownTicks;
    // Die Stelle ist für alle sofort belegt.
    state.sites = state.sites.filter((id) => id !== siteId);
    this.blockTelemetry(block, 'requested');
    return ACTION_OK;
  }

  private tickBlocks(tick: number): void {
    if (this.blocks.size === 0) return;
    const limits = this.world.limits.ptools;
    for (const block of [...this.blocks.values()]) {
      // Ende des Einsatzes: Die Sperre steht noch blockAfterIncidentTicks.
      if (block.incidentEndTick < 0 && (this.dispatch?.incidentHeat?.(block.incident) ?? -1) < 0) {
        block.incidentEndTick = tick + limits.blockAfterIncidentTicks;
      }
      const incidentOver = block.incidentEndTick >= 0 && tick >= block.incidentEndTick;
      if (!block.placed) {
        if (incidentOver) {
          this.endBlock(block, 'cancelled');
          continue;
        }
        if (tick < block.placeTick) continue;
        if (this.place(block, tick)) continue;
        if (tick >= block.deadline) this.endBlock(block, 'cancelled');
        continue;
      }
      // Fahrzeuge einer Sperre räumt nur ptools. Fehlt eines, ist die Sperre zu Ende.
      const intact = block.barriers.every(
        (barrier) => this.world.vehicles.get(barrier.id) === barrier,
      );
      if (!intact || incidentOver || tick >= block.endTick) this.endBlock(block, 'ended');
    }
  }

  /** Stellt zwei Absperrungen quer über die Straße, wenn dort keine Figur und kein Fahrzeug ist. */
  private place(block: Roadblock, tick: number): boolean {
    const site = block.site;
    // Quer zur Straße: Die lange Seite der Absperrung zeigt über die Fahrbahn.
    const across = site.def.yaw + Math.PI / 2;
    const ax = Math.sin(across);
    const az = Math.cos(across);
    const span = Math.max(site.def.halfWidth, BARRIER_LENGTH);
    const area = this.area;
    area.x = site.x;
    area.z = site.z;
    area.ax = ax;
    area.az = az;
    area.h1 = span + BLOCK_MARGIN;
    area.h2 = BARRIER_WIDTH / 2 + BLOCK_MARGIN;
    if (!this.areaFree(area, null)) return false;
    const y =
      this.groundAt(site.x, site.y + SITE_GROUND_ABOVE, site.z, SITE_GROUND_BELOW) ?? site.y;
    const yaw = Math.round((wrapAngle(across) / TAU) * 65536) & 0xffff;
    const half = BARRIER_LENGTH / 2;
    const barriers: Vehicle[] = [];
    for (const side of [-1, 1]) {
      const at = { x: site.x + ax * half * side, y, z: site.z + az * half * side };
      const barrier = this.vehicles.spawn(BARRIER_MODEL, at, yaw, 'block');
      if (!barrier) {
        for (const placed of barriers) this.vehicles.despawn(placed);
        return false;
      }
      barrier.locked = true;
      barriers.push(barrier);
    }
    block.barriers.push(...barriers);
    block.placed = true;
    block.endTick = tick + this.world.limits.ptools.blockTicks;
    this.blockTelemetry(block, 'placed');
    return true;
  }

  private endBlock(block: Roadblock, how: 'cancelled' | 'ended'): void {
    for (const barrier of block.barriers) this.vehicles.despawn(barrier);
    block.barriers.length = 0;
    this.blocks.delete(block.id);
    if (this.blockAt.get(block.site.def.id) === block) this.blockAt.delete(block.site.def.id);
    const owner = block.owner === 0 ? undefined : this.world.players.get(block.owner);
    if (owner && owner.comp.ptools?.block === block.id) owner.comp.ptools.block = 0;
    this.blockTelemetry(block, how);
  }

  private blockTelemetry(
    block: Roadblock,
    state: 'requested' | 'placed' | 'cancelled' | 'ended',
  ): void {
    this.world.telemetry.emit({
      type: 'roadblock',
      tick: this.world.tick,
      uid: block.uid,
      site: block.site.def.id,
      state,
    });
  }

  // -------------------------------------------------------------------------
  // Nagelgurt
  // -------------------------------------------------------------------------

  private spikeAction(player: Player, a: number, b: number): ActionCode {
    if ((a !== 0 && a !== 1) || b !== 0) return ActionError.Denied;
    if (!this.isOfficer(player)) return ActionError.Denied;
    if (!roundRunning(this.round) || !this.alive(player) || player.mount !== null) {
      return ActionError.InvalidState;
    }
    return a === 0 ? this.layStrip(player) : this.pickUp(player);
  }

  /** Legen: alle Grenzen jetzt, 60 Ticks stillstehen, alle Grenzen noch einmal beim Ablauf. */
  private layStrip(player: Player): ActionCode {
    const state = player.comp.ptools;
    if (this.world.tick < state.stripReadyTick) return ActionError.Cooldown;
    const interact = this.interact;
    if (!interact) return ActionError.Unsupported;
    if (interact.busy(player)) return ActionError.Busy;
    if (!this.stripRoom(state) || this.placeStrip(player) === null) return ActionError.Denied;
    const limits = this.world.limits.ptools;
    const denied = interact.startAction(
      player,
      null,
      { ticks: limits.stripLayTicks, activity: Activity.SpikeStrip, range: 0 },
      () => this.finishLay(player),
    );
    if (denied === 'busy') return ActionError.Busy;
    if (denied !== null) return ActionError.InvalidState;
    return ACTION_OK;
  }

  private finishLay(player: Player): void {
    if (this.world.players.get(player.id) !== player) return;
    if (!this.isOfficer(player) || !roundRunning(this.round) || !this.alive(player)) return;
    if (player.mount !== null) return;
    const state = player.comp.ptools;
    const tick = this.world.tick;
    if (tick < state.stripReadyTick || !this.stripRoom(state)) return;
    const placement = this.placeStrip(player);
    if (placement === null) return;
    const id = this.takeStripId();
    if (id < 0) return;
    const strip: Strip = {
      kind: 'spike',
      id,
      position: { x: placement.x, y: placement.y, z: placement.z },
      yaw: placement.yaw,
      owner: player.id,
      uid: player.uid,
      armed: false,
      triggered: false,
      laidTick: tick,
      hitTick: -1,
      hit: new Set(),
    };
    this.stripList.push(strip);
    state.strips.push(id);
    state.stripReadyTick = tick + this.world.limits.ptools.stripCooldownTicks;
    this.interest?.addWorldTarget(id, strip.position);
    this.world.telemetry.emit({
      type: 'spike',
      tick,
      uid: player.uid,
      strip: id,
      x: strip.position.x,
      z: strip.position.z,
      hit: null,
    });
  }

  /** Platz für einen weiteren Gurt: höchstens maxStripsPerCop eigene und maxStripsPerShard. */
  private stripRoom(state: PtoolsState): boolean {
    const limits = this.world.limits.ptools;
    const perCop = Math.min(MAX_OWN_SPIKES, limits.maxStripsPerCop);
    if (state.strips.length >= perCop) return false;
    return this.stripList.length < Math.min(SPIKE_ID_COUNT, limits.maxStripsPerShard);
  }

  /**
   * Lage eines neuen Gurts aus der Figur: stripAhead vor ihr in Blickrichtung, quer zur nächsten
   * Fahrspur. null, wenn eine Regel nicht erfüllt ist: Fahrspur, 50-m-Regel, Boden, Sicht,
   * Figuren und Fahrzeuge im Quader plus stripClearance.
   */
  private placeStrip(player: Player): { x: number; y: number; z: number; yaw: number } | null {
    const content = this.world.content;
    if (!isPortSolanoContent(content)) return null;
    const limits = this.world.limits.ptools;
    const facing = ((player.yaw & 0xffff) / 65536) * TAU;
    const x = player.state.x + Math.sin(facing) * limits.stripAhead;
    const z = player.state.z + Math.cos(facing) * limits.stripAhead;
    if (!Number.isFinite(x) || !Number.isFinite(z)) return null;
    const lane = nearestLane(content.laneGraph, x, z);
    if (!(lane.distance <= limits.stripLaneRange)) return null;
    if (!this.clearOfPoints(x, z)) return null;
    const y = this.groundAt(x, player.state.y + GROUND_ABOVE, z, GROUND_ABOVE + GROUND_BELOW);
    if (y === null) return null;
    // Freie Sicht von der Brust zum Gurt: Niemand legt ihn durch eine Wand.
    const fromY = player.state.y + CHEST_HEIGHT;
    const dx = x - player.state.x;
    const dy = y + SPIKE_SIGHT_LIFT - fromY;
    const dz = z - player.state.z;
    const length = Math.sqrt(dx * dx + dy * dy + dz * dz);
    if (
      length > 0 &&
      this.world.sim.raycast(player.state.x, fromY, player.state.z, dx, dy, dz, length, 'solid') !==
        null
    ) {
      return null;
    }
    // Der Gurt liegt quer zur Spur: seine lange Seite zeigt quer zur Fahrtrichtung.
    const yaw = wrapAngle(lane.yaw + Math.PI / 2);
    const area = this.area;
    area.x = x;
    area.z = z;
    area.ax = Math.sin(yaw);
    area.az = Math.cos(yaw);
    area.h1 = limits.stripLength / 2 + limits.stripClearance;
    area.h2 = limits.stripWidth / 2 + limits.stripClearance;
    if (!this.areaFree(area, player)) return null;
    return { x, y, z, yaw };
  }

  /** Eigenen Gurt einsammeln: der nächste eigene bis SPIKE_PICKUP_RANGE mit freier Sicht. */
  private pickUp(player: Player): ActionCode {
    const interact = this.interact;
    if (!interact) return ActionError.Unsupported;
    if (interact.busy(player)) return ActionError.Busy;
    const strip = this.ownStripInReach(player);
    if (strip === undefined) return ActionError.Denied;
    const id = strip.id;
    const denied = interact.startAction(
      player,
      null,
      { ticks: SPIKE_PICKUP_TICKS, activity: Activity.SpikeStrip, range: 0 },
      () => {
        if (this.world.players.get(player.id) !== player || !this.alive(player)) return;
        const still = this.ownStripInReach(player);
        if (still === undefined || still.id !== id) return;
        this.removeStrip(still);
      },
    );
    if (denied === 'busy') return ActionError.Busy;
    if (denied !== null) return ActionError.InvalidState;
    return ACTION_OK;
  }

  private ownStripInReach(player: Player): Strip | undefined {
    let best: Strip | undefined;
    let bestDistance = Infinity;
    for (const id of player.comp.ptools.strips) {
      const strip = this.stripById(id);
      if (strip === undefined) continue;
      const dx = strip.position.x - player.state.x;
      const dz = strip.position.z - player.state.z;
      const distance = Math.sqrt(dx * dx + dz * dz);
      if (distance > SPIKE_PICKUP_RANGE || distance >= bestDistance) continue;
      if (!this.sees(player, strip.position)) continue;
      best = strip;
      bestDistance = distance;
    }
    return best;
  }

  private sees(player: Player, point: Vec3): boolean {
    const fromY = player.state.y + HEAD_HEIGHT;
    const dx = point.x - player.state.x;
    const dy = point.y + SPIKE_SIGHT_LIFT - fromY;
    const dz = point.z - player.state.z;
    const length = Math.sqrt(dx * dx + dy * dy + dz * dz);
    if (length <= 0) return true;
    return (
      this.world.sim.raycast(player.state.x, fromY, player.state.z, dx, dy, dz, length, 'sight') ===
      null
    );
  }

  private tickStrips(tick: number): void {
    if (this.stripList.length === 0) return;
    const limits = this.world.limits.ptools;
    for (let i = this.stripList.length - 1; i >= 0; i--) {
      const strip = this.stripList[i]!;
      if (!strip.armed && tick - strip.laidTick >= limits.stripArmTicks) strip.armed = true;
      const expired = tick - strip.laidTick >= limits.stripTicks;
      const spent = strip.hitTick >= 0 && tick - strip.hitTick >= limits.stripAfterHitTicks;
      if (expired || spent) this.removeStrip(strip);
    }
  }

  private removeStrip(strip: Strip): void {
    const index = this.stripList.indexOf(strip);
    if (index < 0) return;
    this.stripList.splice(index, 1);
    const owner = this.world.players.get(strip.owner);
    const own = owner?.comp.ptools?.strips;
    if (own) {
      const at = own.indexOf(strip.id);
      if (at >= 0) own.splice(at, 1);
    }
    this.interest?.removeWorldTarget(strip.id);
    const slot = strip.id - SPIKE_ID_BASE;
    this.idUsed[slot] = 0;
    this.idFreeAt[slot] = this.world.tick + SPIKE_ID_REUSE_TICKS;
  }

  private stripById(id: number): Strip | undefined {
    for (const strip of this.stripList) if (strip.id === id) return strip;
    return undefined;
  }

  /**
   * Zufällige freie ID aus 0xFD00..0xFDFF (world.random): Die ID verrät weder Reihenfolge noch
   * Zahl der Gurte. Eine freigewordene ID ruht SPIKE_ID_REUSE_TICKS. -1, wenn keine frei ist.
   */
  private takeStripId(): number {
    const tick = this.world.tick;
    const start = this.world.random.int(SPIKE_ID_COUNT);
    let fallback = -1;
    for (let i = 0; i < SPIKE_ID_COUNT; i++) {
      const slot = (start + i) % SPIKE_ID_COUNT;
      if (this.idUsed[slot] !== 0) continue;
      if (this.idFreeAt[slot]! <= tick) {
        this.idUsed[slot] = 1;
        return SPIKE_ID_BASE + slot;
      }
      if (fallback < 0) fallback = slot;
    }
    if (fallback < 0) return -1;
    this.idUsed[fallback] = 1;
    return SPIKE_ID_BASE + fallback;
  }

  // -------------------------------------------------------------------------
  // Platz und Boden
  // -------------------------------------------------------------------------

  /**
   * Steht im Rechteck keine Figur (außer except) und kein Fahrzeug, auch kein NPC-Fahrzeug?
   * Figuren zählen mit ihrem Umkreis, Fahrzeuge mit ihrem Quader (auf die Achsen des Rechtecks
   * projiziert: eher zu streng als zu lax).
   */
  private areaFree(area: Area, except: Player | null): boolean {
    const reach = Math.hypot(area.h1, area.h2);
    for (const other of this.movement?.near(area.x, area.z, reach + FIGURE_RADIUS) ?? []) {
      if (other === except || other.detached) continue;
      if (inArea(area, other.state.x, other.state.z, FIGURE_RADIUS)) return false;
    }
    for (const vehicle of this.vehicles.near(area.x, area.z, reach + VEHICLE_REACH)) {
      const { qx, qy, qz, qw } = vehicle.state;
      // Vorwärts (lokal +z) in der Welt, waagerecht.
      const fx = 2 * (qx * qz + qw * qy);
      const fz = 1 - 2 * (qx * qx + qy * qy);
      const half = vehicle.def.half;
      if (boxInArea(area, vehicle.state.x, vehicle.state.z, fx, fz, half.x, half.z)) return false;
    }
    const npcs = this.world.npcs;
    for (let npc = 0; npc < npcs.capacity; npc++) {
      if (npcs.kind[npc] !== NpcKind.Car) continue;
      const x = npcs.x[npc]!;
      const z = npcs.z[npc]!;
      if (Math.abs(x - area.x) > reach + VEHICLE_REACH) continue;
      if (Math.abs(z - area.z) > reach + VEHICLE_REACH) continue;
      const model = VEHICLES[npcs.model[npc] as keyof typeof VEHICLES];
      const yaw = npcs.yaw[npc]!;
      const hx = model?.half.x ?? NPC_CAR_HALF_WIDTH;
      const hz = model?.half.z ?? NPC_CAR_HALF_LENGTH;
      if (boxInArea(area, x, z, Math.sin(yaw), Math.cos(yaw), hx, hz)) return false;
    }
    return true;
  }

  /** Höhe des Bodens unter (x, z), gesucht ab fromY nach unten über depth Meter. */
  private groundAt(x: number, fromY: number, z: number, depth: number): number | null {
    const hit = this.world.sim.raycast(x, fromY, z, 0, -1, 0, depth, 'solid');
    if (hit === null || !(hit.distance > 0)) return null;
    return fromY - hit.distance;
  }

  /** Rundenende: Sperren räumen, Gurte einsammeln. */
  private endAll(): void {
    for (const block of [...this.blocks.values()]) this.endBlock(block, 'ended');
    for (const strip of [...this.stripList]) this.removeStrip(strip);
  }
}

/** Rang eines Polizisten. Bis M6 (Karriere) gibt es keinen: 0, minRank > 0 sperrt also alle. */
function rankOf(_player: Player): number {
  return 0;
}

/**
 * Restliche Abklingzeit in Ticks für Self.Police, auf volle Sekunden aufgerundet: Der Wert ändert
 * sich so nur einmal pro Sekunde statt in jedem Snapshot.
 */
function cooldownOf(readyTick: number, tick: number): number {
  const left = readyTick - tick;
  if (!(left > 0)) return 0;
  return Math.min(0xffff, Math.ceil(left / TICK_RATE) * TICK_RATE);
}

function sameSites(sites: readonly PoliceSite[], ids: readonly number[]): boolean {
  if (sites.length !== Math.min(ids.length, MAX_POLICE_SITES)) return false;
  for (let i = 0; i < sites.length; i++) if (sites[i]!.id !== ids[i]) return false;
  return true;
}

function sameIds(a: readonly number[], b: readonly number[]): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
  return true;
}

function dist2(site: SiteRuntime, x: number, z: number): number {
  const dx = site.x - x;
  const dz = site.z - z;
  return dx * dx + dz * dz;
}

/**
 * Berührt der Quader (Mitte x, z, Vorwärts fx, fz, halbe Breite hw, halbe Länge hl) das Rechteck?
 * Geprüft auf den beiden Achsen des Rechtecks: eher zu streng als zu lax.
 */
function boxInArea(
  area: Area,
  x: number,
  z: number,
  fx: number,
  fz: number,
  hw: number,
  hl: number,
): boolean {
  const length = Math.hypot(fx, fz);
  const ux = length > 1e-6 ? fx / length : 0;
  const uz = length > 1e-6 ? fz / length : 1;
  const dx = x - area.x;
  const dz = z - area.z;
  const u = dx * area.ax + dz * area.az;
  const v = dx * area.az - dz * area.ax;
  // Vorwärts (ux, uz) und rechts (uz, -ux) auf die Achsen a = (ax, az) und b = (az, -ax).
  const fa = ux * area.ax + uz * area.az;
  const fb = ux * area.az - uz * area.ax;
  const ra = uz * area.ax - ux * area.az;
  const rb = uz * area.az + ux * area.ax;
  const extentA = Math.abs(fa) * hl + Math.abs(ra) * hw;
  const extentB = Math.abs(fb) * hl + Math.abs(rb) * hw;
  return Math.abs(u) <= area.h1 + extentA && Math.abs(v) <= area.h2 + extentB;
}

/** Liegt der Kreis (x, z, radius) im Rechteck oder berührt er es? */
function inArea(area: Area, x: number, z: number, radius: number): boolean {
  const dx = x - area.x;
  const dz = z - area.z;
  const u = dx * area.ax + dz * area.az;
  const v = dx * area.az - dz * area.ax;
  return Math.abs(u) <= area.h1 + radius && Math.abs(v) <= area.h2 + radius;
}

function wrapAngle(angle: number): number {
  const a = angle % TAU;
  return a < 0 ? a + TAU : a;
}

function clampI16(value: number): number {
  return Math.max(-0x8000, Math.min(0x7fff, value));
}
