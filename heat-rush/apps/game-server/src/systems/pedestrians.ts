import { Faction } from '@heatrush/protocol';
import { speedOf, type Vec3 } from '@heatrush/sim';
import { isPortSolanoContent, type PortSolanoServerDef } from '../content/portsolano.server';
import { PedestrianPlan } from '../content/plan';
import { NPC_CAPACITY, NPC_REGIONS, NpcFlag, NpcKind, NpcState } from '../world/npcs';
import type { Player } from '../world/player';
import type { Vehicle } from '../world/vehicle';
import type { World } from '../world/world';
import type {
  DispatchApi,
  EnvSystem,
  HeatApi,
  PedestriansApi,
  PlanPose,
  VehiclesApi,
  WitnessActKind,
} from './api';
import {
  byPriority,
  cellOfPoint,
  collectActiveCells,
  selectByQuota,
  NPC_GONE_Y,
  type TrafficSystem,
} from './traffic';

/** Kopf und Brust eines Passanten über dem Fußpunkt (Strahl Kopf zu Brust, 4.5). */
export const PED_HEAD = 1.6;
export const PED_CHEST = 1.2;
/** Flucht: so viel schneller als der Plan auf dem eigenen Gehweg (Gehweg-Kurse sind frei). */
const FLEE_RATE = 2;
/** Rückkehr: Rückstand oder Vorsprung schrumpft um so viele Ticks pro Tick (Gehen mit 150 %). */
const RETURN_RATE = 0.5;
/** Ausweichen: seitlicher Schritt (m), Dauer (Ticks), Erkennung (m, m/s). */
const DODGE_STEP = 1.2;
const DODGE_TICKS = 45;
const DODGE_RANGE = 8;
const DODGE_MIN_SPEED = 3;
/** Erster Platz, auf dem ein Passant liegen kann (sein Bereich, dahinter der Ausweich-Bereich). */
const PED_FIRST = Math.min(NPC_REGIONS.pedestrians.base, NPC_REGIONS.displaced.base);
/** Eine Tat, die kein Strahl-Budget mehr bekam, verfällt nach so vielen Durchgängen. */
const ACT_MAX_ROUNDS = 2;

/** Eine gemeldete Tat, die auf die nächste Zeugen-Prüfung wartet. */
interface Act {
  actor: Player;
  kind: WitnessActKind;
  x: number;
  y: number;
  z: number;
  rounds: number;
}

/** Ein Zeuge: Er flieht und meldet nach reportTicks den Täter (nur ihn). */
interface Witness {
  npc: number;
  generation: number;
  actor: Player;
  reportAt: number;
}

/**
 * System pedestrians (docs/design/M5.md 4.5): Passanten nach Fahrplan, Zeugen, Ausweichen.
 * Besitzt die Passanten im NpcStore (kind Pedestrian).
 *
 * - 900 Plan-Passanten auf den Gehweg-Kursen, eine reine Funktion aus Tick und dem Startwert der
 *   Runde (world.random in init). Höchstens 200 instanziiert, Auswahl wie traffic (Zelle,
 *   Kontingent je Bezirk und Tageszeit, Vorrang aus dem Plan), Lage mit 10 Hz.
 * - Zeugen: Taten kommen über witnessAct in eine Liste. Alle witnessCheckTicks prüft das System
 *   Passanten bis 20 m mit einem Strahl Kopf zu Brust, nahe zuerst, höchstens 100 pro Sekunde.
 *   Ein Zeuge flieht 300 Ticks und meldet nach 150 Ticks: heat.raise (durch Zeugen höchstens bis
 *   Heat 2, pro Täter einmal in 900 Ticks) und dispatch.sighting. Die Meldung nennt nur den Täter.
 * - Flucht, Ausweichen und Festhalten (Taschendiebstahl) sind Störungen nach der Schattenregel:
 *   nur mit freiem Schatten-Platz (traffic). Rückkehr auf den Plan mit 150 % oder sofort, sobald
 *   niemand den Passanten übertragen bekommt.
 */
export class PedestriansSystem implements PedestriansApi {
  readonly name = 'pedestrians';

  private world!: World;
  private content: PortSolanoServerDef | undefined;
  private plan: PedestrianPlan | undefined;
  private traffic: TrafficSystem | undefined;
  private heat: HeatApi | undefined;
  private dispatch: DispatchApi | undefined;
  private env: EnvSystem | undefined;
  private vehicles: VehiclesApi | undefined;
  private planNpc = new Int32Array(0);
  private order = new Int32Array(0);
  private wanted = new Uint8Array(0);
  private cells = new Float64Array(0);
  /** Plan-Passanten, die in dieser Runde bestohlen wurden. */
  private pickedPlan = new Uint8Array(0);
  private readonly cellUsed = new Map<number, number>();
  private instances = 0;
  /** Pro NPC: Rückstand auf den Plan in Ticks (negativ: Vorsprung), Ende der Störung. */
  private readonly lag = new Float64Array(NPC_CAPACITY);
  private readonly until = new Int32Array(NPC_CAPACITY);
  /** Flucht vorwärts (+1) oder rückwärts (-1) auf dem Gehweg. */
  private readonly fleeDir = new Int8Array(NPC_CAPACITY);
  /** Seitlicher Versatz beim Ausweichen (m), Richtung als Einheitsvektor. */
  private readonly offset = new Float64Array(NPC_CAPACITY);
  private readonly offsetX = new Float64Array(NPC_CAPACITY);
  private readonly offsetZ = new Float64Array(NPC_CAPACITY);
  /** Gerade festgehalten (Taschendiebstahl): steht, bis until. */
  private readonly held = new Uint8Array(NPC_CAPACITY);
  private readonly acts: Act[] = [];
  private readonly witnesses: Witness[] = [];
  /** Player.id -> Tick der letzten Heat-Erhöhung durch Zeugen. */
  private readonly lastHeat = new Map<number, number>();
  private readonly activeCells = new Set<number>();
  private readonly cellCount = new Map<number, number>();
  private readonly pose: PlanPose = { x: 0, y: 0, z: 0, yaw: 0, speed: 0 };
  private readonly near: number[] = [];
  private readonly nearDistance = new Float64Array(NPC_CAPACITY);
  /** Strahlen in der laufenden Sekunde (Budget witnessRaysPerSecond). */
  private raysThisSecond = 0;
  private raySecond = -1;

  init(world: World): void {
    this.world = world;
    this.traffic = world.findSystem<TrafficSystem>('traffic');
    this.heat = world.findSystem<HeatApi>('heat');
    this.dispatch = world.findSystem<DispatchApi>('dispatch');
    this.env = world.findSystem<EnvSystem>('env');
    this.vehicles = world.findSystem<VehiclesApi>('vehicles');
    const content = world.content;
    if (!isPortSolanoContent(content)) return;
    const limits = world.limits.ped;
    this.content = content;
    // Eigener Startwert: Ein Passant verrät nichts über den Verkehr und umgekehrt.
    const seed = world.random.int(0x7fff_ffff);
    // Fester Platz je Plan-Passant im NpcStore (npcs.ts): mehr, als der Bereich fasst, nicht.
    const planned = Math.min(limits.planPedestrians, NPC_REGIONS.pedestrians.size);
    this.plan = new PedestrianPlan(content.sidewalks, seed, planned);
    this.planNpc = new Int32Array(planned).fill(-1);
    this.order = byPriority(planned, seed ^ 0x3e11);
    this.wanted = new Uint8Array(planned);
    this.cells = new Float64Array(planned);
    this.pickedPlan = new Uint8Array(planned);
  }

  onLeave(player: Player): void {
    this.lastHeat.delete(player.id);
    // Wer geht, wird nicht mehr gemeldet (die Figur gibt es nicht mehr).
    for (let i = this.acts.length - 1; i >= 0; i--) {
      if (this.acts[i]!.actor === player) this.acts.splice(i, 1);
    }
    for (let i = this.witnesses.length - 1; i >= 0; i--) {
      if (this.witnesses[i]!.actor === player) this.witnesses.splice(i, 1);
    }
  }

  tick(tick: number): void {
    if (!this.plan) return;
    const npcs = this.world.npcs;
    const limits = this.world.limits;
    // Passanten liegen in ihrem Bereich und, verdrängt, im Ausweich-Bereich dahinter (npcs.ts).
    for (let npc = PED_FIRST; npc < NPC_CAPACITY; npc++) {
      if (npcs.kind[npc] !== NpcKind.Pedestrian || npcs.state[npc] === NpcState.Plan) continue;
      this.advanceDisturbed(npc, tick);
    }
    const every = Math.max(1, limits.traffic.updateEveryTicks);
    if (tick % every === 0) this.sweep(tick);
    if (tick % Math.max(1, limits.ped.witnessCheckTicks) === 0) this.checkWitnesses(tick);
    this.report(tick);
  }

  // -------------------------------------------------------------------------
  // PedestriansApi
  // -------------------------------------------------------------------------

  witnessAct(actor: Player, kind: WitnessActKind, pos: Vec3, witness = -1): void {
    // Polizisten bekommen keine Heat und werden nicht gemeldet.
    if (!this.plan || actor.faction === Faction.Police) return;
    if (!Number.isFinite(pos.x) || !Number.isFinite(pos.y) || !Number.isFinite(pos.z)) return;
    if (witness >= 0) {
      // Ein bestimmter Passant (bemerkter Taschendiebstahl): ohne Strahl, er stand daneben.
      if (this.isPedestrian(witness)) this.becomeWitness(witness, actor, pos, this.world.tick);
      return;
    }
    this.acts.push({ actor, kind, x: pos.x, y: pos.y, z: pos.z, rounds: 0 });
  }

  dodge(npc: number, vehicle: Vehicle): void {
    if (!this.isPedestrian(npc)) return;
    const npcs = this.world.npcs;
    const state = npcs.state[npc]!;
    if (state === NpcState.Flee || this.held[npc]) return;
    if (state === NpcState.Plan && !this.traffic?.takeShadow(npc)) return;
    // Weg von der Fahrspur des Fahrzeugs: zur Seite, auf der der Passant schon steht.
    const vx = vehicle.state.vx;
    const vz = vehicle.state.vz;
    const speed = Math.hypot(vx, vz);
    const dx = npcs.x[npc]! - vehicle.state.x;
    const dz = npcs.z[npc]! - vehicle.state.z;
    let sx = speed > 0.1 ? -vz / speed : 1;
    let sz = speed > 0.1 ? vx / speed : 0;
    if (dx * sx + dz * sz < 0) {
      sx = -sx;
      sz = -sz;
    }
    const tick = this.world.tick;
    if (state === NpcState.Plan) this.lag[npc] = 0;
    npcs.state[npc] = NpcState.Dodge;
    npcs.since[npc] = tick;
    this.until[npc] = tick + DODGE_TICKS;
    this.offsetX[npc] = sx;
    this.offsetZ[npc] = sz;
    // Nur so weit zur Seite, wie Platz ist (nie in eine Wand).
    this.offset[npc] = this.room(npc, sx, sz);
  }

  stateOf(npc: number): number {
    if (!this.isPedestrian(npc)) return -1;
    return this.world.npcs.state[npc]!;
  }

  markPicked(npc: number): void {
    if (!this.isPedestrian(npc)) return;
    const npcs = this.world.npcs;
    npcs.flags[npc]! |= NpcFlag.Picked;
    // Am Plan-Passanten gemerkt, nicht nur am Platz im Store: Wer weggeht und wiederkommt, findet
    // denselben Passanten neu instanziiert, aber weiter bestohlen (einmal pro Runde, 4.6).
    const index = npcs.plan[npc]!;
    if (index >= 0 && index < this.pickedPlan.length) this.pickedPlan[index] = 1;
  }

  // -------------------------------------------------------------------------
  // Für street und Tests
  // -------------------------------------------------------------------------

  /**
   * Hält den Passanten ticks Ticks an (Taschendiebstahl, 4.6: Wer bestohlen wird, bleibt kurz
   * stehen, sonst liefe er nach 1,5 m aus der Reichweite). Eine Störung nach der Schattenregel:
   * false ohne freien Schatten-Platz oder wenn der Passant nicht auf dem Plan ist.
   */
  hold(npc: number, ticks: number): boolean {
    if (!this.isPedestrian(npc)) return false;
    const npcs = this.world.npcs;
    if (this.held[npc]) {
      this.until[npc] = Math.max(this.until[npc]!, this.world.tick + ticks);
      return true;
    }
    if (npcs.state[npc] !== NpcState.Plan || !this.traffic?.takeShadow(npc)) return false;
    npcs.state[npc] = NpcState.Dodge;
    npcs.since[npc] = this.world.tick;
    this.lag[npc] = 0;
    this.offset[npc] = 0;
    this.held[npc] = 1;
    this.until[npc] = this.world.tick + Math.max(1, Math.floor(ticks));
    return true;
  }

  /** Gibt einen festgehaltenen Passanten frei (Abbruch): Er kehrt auf den Plan zurück. */
  unhold(npc: number): void {
    if (!this.isPedestrian(npc) || !this.held[npc]) return;
    this.until[npc] = this.world.tick;
  }

  /** Wird der Passant gerade festgehalten? */
  isHeld(npc: number): boolean {
    return this.isPedestrian(npc) && this.held[npc] === 1;
  }

  /** Lage des Passanten laut Plan bei tick (reine Funktion, für Tests und M5-F). */
  planAt(npc: number, tick: number, out: PlanPose): boolean {
    if (!this.isPedestrian(npc) || !this.plan) return false;
    return this.plan.poseAt(this.world.npcs.plan[npc]!, tick, out);
  }

  /** NPC-Index eines Plan-Passanten, -1: nicht instanziiert (Tests). */
  npcOfPlan(index: number): number {
    return this.planNpc[index] ?? -1;
  }

  /** Instanziierte Passanten (Tests, Telemetrie). */
  count(): number {
    return this.instances;
  }

  /** Wartende Meldungen (Tests). */
  pendingReports(): number {
    return this.witnesses.length;
  }

  // -------------------------------------------------------------------------
  // Auswahl und Plan
  // -------------------------------------------------------------------------

  private sweep(tick: number): void {
    const plan = this.plan!;
    const content = this.content!;
    const npcs = this.world.npcs;
    const limits = this.world.limits;
    const size = content.npcDensity.cellSize;
    collectActiveCells(this.world, size, limits.traffic.activationRange, this.activeCells);
    const density = this.env?.isNight() ? content.npcDensity.night : content.npcDensity.day;
    const counts = this.cellCount;
    counts.clear();
    const maxInstances = limits.ped.maxInstances;
    const wanted = this.wanted;
    const cells = this.cells;
    const pose = this.pose;
    // Die Auswahl ist eine reine Funktion des Plans (wie traffic): Gestörte belegen mit ihrer
    // Plan-Lage ihren Platz im Kontingent. Sonst stünde für einen fliehenden Passanten ein anderer
    // in der Zelle, und ein Betrachter ohne Sichtlinie sähe die Flucht (Abschnitt 7 "NPC als Sonar").
    for (let index = 0; index < plan.count; index++) {
      plan.poseAt(index, tick, pose);
      const cell = cellOfPoint(pose.x, pose.z, size);
      cells[index] = this.activeCells.has(cell) ? cell : -1;
    }
    selectByQuota(
      this.order,
      cells,
      (index) => density[plan.circuit(index)!.district].pedestrians,
      maxInstances,
      counts,
      this.cellUsed,
      wanted,
    );
    for (let index = 0; index < plan.count; index++) {
      const npc = this.planNpc[index]!;
      if (npc < 0) continue;
      if (!wanted[index]) {
        // Ein Gestörter, den der Plan nicht mehr will, bleibt als Waise bis zum Ende seiner
        // Störung, ohne Plan-Lage (kein Schatten) und ohne Zählung unter den 200.
        if (npcs.state[npc] === NpcState.Plan) this.remove(npc);
        else this.drop(npc);
        continue;
      }
      if (npcs.state[npc] !== NpcState.Plan) continue;
      this.placeOnPlan(npc, tick, 0);
      this.watchTraffic(npc);
    }
    for (let index = 0; index < plan.count; index++) {
      if (this.instances >= maxInstances) break;
      if (this.planNpc[index]! < 0 && wanted[index]) {
        const slot = NPC_REGIONS.pedestrians.base + index;
        // Der feste Platz gehört noch der Waise desselben Plan-Passanten: Sie weicht aus.
        if (npcs.kind[slot] === NpcKind.Pedestrian && npcs.plan[slot] === index)
          this.displace(slot);
        const created = npcs.allocAt(slot, NpcKind.Pedestrian);
        if (created < 0) continue;
        npcs.plan[created] = index;
        if (this.pickedPlan[index]) npcs.flags[created] = NpcFlag.Picked;
        npcs.model[created] = plan.outfit[index]!;
        npcs.since[created] = tick;
        this.resetNpc(created);
        this.planNpc[index] = created;
        this.instances++;
        this.placeOnPlan(created, tick, 0);
      }
    }
  }

  /** Lage auf dem Plan bei tick − lag, mit seitlichem Versatz. Plan-Lage immer bei tick. */
  private placeOnPlan(npc: number, tick: number, lag: number): void {
    const npcs = this.world.npcs;
    const plan = this.plan!;
    const index = npcs.plan[npc]!;
    const pose = this.pose;
    plan.poseAt(index, tick, pose);
    npcs.planX[npc] = pose.x;
    npcs.planY[npc] = pose.y;
    npcs.planZ[npc] = pose.z;
    npcs.planYaw[npc] = pose.yaw;
    if (lag !== 0) plan.poseAt(index, tick - lag, pose);
    const offset = this.offset[npc]!;
    npcs.x[npc] = pose.x + this.offsetX[npc]! * offset;
    npcs.y[npc] = pose.y;
    npcs.z[npc] = pose.z + this.offsetZ[npc]! * offset;
    npcs.yaw[npc] = pose.yaw;
    npcs.speed[npc] = pose.speed;
    // Eine Waise hat keine Plan-Lage mehr: kein Schatten für Betrachter ohne Sichtlinie.
    if (this.orphan(npc)) npcs.planY[npc] = NPC_GONE_Y;
  }

  /** Gestört und ohne eigenen Plan-Platz (der Plan will ihn nicht mehr oder hat einen Zwilling). */
  private orphan(npc: number): boolean {
    const index = this.world.npcs.plan[npc]!;
    return index < 0 || index >= this.planNpc.length || this.planNpc[index] !== npc;
  }

  /** Der Plan will einen gestörten Passanten nicht mehr: Er wird zur Waise (siehe sweep). */
  private drop(npc: number): void {
    const npcs = this.world.npcs;
    const index = npcs.plan[npc]!;
    if (index >= 0 && index < this.planNpc.length && this.planNpc[index] === npc) {
      this.planNpc[index] = -1;
      this.instances--;
    }
    npcs.planY[npc] = NPC_GONE_Y;
  }

  /** Eine Waise auf dem festen Platz ihres Plan-Passanten weicht auf den Ausweich-Platz aus. */
  private displace(npc: number): void {
    if (this.world.npcs.state[npc] === NpcState.Plan || !this.orphan(npc)) return;
    const to = this.traffic?.displaceNpc(npc) ?? -1;
    if (to < 0) return;
    this.lag[to] = this.lag[npc]!;
    this.until[to] = this.until[npc]!;
    this.fleeDir[to] = this.fleeDir[npc]!;
    this.offset[to] = this.offset[npc]!;
    this.offsetX[to] = this.offsetX[npc]!;
    this.offsetZ[to] = this.offsetZ[npc]!;
    this.held[to] = this.held[npc]!;
    this.resetNpc(npc);
  }

  /** Kommt ein schnelles Fahrzeug auf den Passanten zu? Dann weicht er aus (4.5). */
  private watchTraffic(npc: number): void {
    const vehicles = this.vehicles;
    if (!vehicles) return;
    const npcs = this.world.npcs;
    const x = npcs.x[npc]!;
    const z = npcs.z[npc]!;
    for (const vehicle of vehicles.near(x, z, DODGE_RANGE)) {
      const state = vehicle.state;
      const speed = speedOf(state);
      if (speed < DODGE_MIN_SPEED) continue;
      const dx = x - state.x;
      const dz = z - state.z;
      // Voraus in Fahrtrichtung und höchstens 1,5 m neben der Bahn.
      const along = (dx * state.vx + dz * state.vz) / speed;
      const lateral = Math.abs(dx * state.vz - dz * state.vx) / speed;
      if (along > 0 && lateral <= 1.5 + vehicle.def.half.x) {
        this.dodge(npc, vehicle);
        return;
      }
    }
  }

  // -------------------------------------------------------------------------
  // Störungen
  // -------------------------------------------------------------------------

  private advanceDisturbed(npc: number, tick: number): void {
    const npcs = this.world.npcs;
    const state = npcs.state[npc]!;
    if (npcs.plan[npc]! < 0) {
      this.remove(npc);
      return;
    }
    if (state === NpcState.Flee) {
      // Vorwärts: die Zeit läuft doppelt. Rückwärts: sie läuft doppelt zurück.
      this.lag[npc]! += this.fleeDir[npc]! > 0 ? 1 - FLEE_RATE : 1 + FLEE_RATE;
      if (tick >= this.until[npc]!) this.startReturn(npc, tick);
    } else if (state === NpcState.Dodge) {
      this.lag[npc]! += 1;
      if (tick >= this.until[npc]!) this.startReturn(npc, tick);
    } else if (state === NpcState.Return) {
      const lag = this.lag[npc]!;
      this.lag[npc] = lag > 0 ? Math.max(0, lag - RETURN_RATE) : Math.min(0, lag + RETURN_RATE);
      this.offset[npc] = Math.max(0, this.offset[npc]! - 0.05);
      // Wieder auf dem Plan, oder niemand bekommt ihn: Dann springt er unbemerkt zurück. Eine
      // Waise hat keinen Plan mehr und endet dort.
      if ((this.lag[npc] === 0 && this.offset[npc] === 0) || !this.traffic?.observed(npc)) {
        if (this.orphan(npc)) {
          this.remove(npc);
          return;
        }
        this.toPlan(npc);
      }
    }
    this.placeOnPlan(npc, tick, this.lag[npc]!);
    if (npcs.state[npc] === NpcState.Dodge && this.held[npc]) npcs.speed[npc] = 0;
  }

  private startReturn(npc: number, tick: number): void {
    const npcs = this.world.npcs;
    npcs.state[npc] = NpcState.Return;
    npcs.since[npc] = tick;
    this.held[npc] = 0;
  }

  private toPlan(npc: number): void {
    const npcs = this.world.npcs;
    npcs.state[npc] = NpcState.Plan;
    npcs.since[npc] = this.world.tick;
    this.lag[npc] = 0;
    this.offset[npc] = 0;
    this.held[npc] = 0;
    this.traffic?.freeShadow(npc);
  }

  /** Platz zur Seite bis DODGE_STEP, auf Brusthöhe per Strahl geprüft. */
  private room(npc: number, sx: number, sz: number): number {
    const npcs = this.world.npcs;
    const hit = this.world.sim.raycast(
      npcs.x[npc]!,
      npcs.y[npc]! + PED_CHEST,
      npcs.z[npc]!,
      sx,
      0,
      sz,
      DODGE_STEP + 0.4,
    );
    if (hit === null) return DODGE_STEP;
    return Math.max(0, hit.distance - 0.4);
  }

  // -------------------------------------------------------------------------
  // Zeugen
  // -------------------------------------------------------------------------

  private checkWitnesses(tick: number): void {
    if (this.acts.length === 0) return;
    const limits = this.world.limits.ped;
    const second = Math.floor(tick / 30);
    if (second !== this.raySecond) {
      this.raySecond = second;
      this.raysThisSecond = 0;
    }
    const npcs = this.world.npcs;
    const range = limits.witnessRange;
    const kept: Act[] = [];
    for (const act of this.acts) {
      if (this.world.players.get(act.actor.id) !== act.actor) continue;
      // Kandidaten bis 20 m, nahe zuerst. Wer schon flieht, ist schon Zeuge.
      const near = this.near;
      near.length = 0;
      for (let npc = PED_FIRST; npc < NPC_CAPACITY; npc++) {
        if (npcs.kind[npc] !== NpcKind.Pedestrian || npcs.state[npc] === NpcState.Flee) continue;
        const dx = npcs.x[npc]! - act.x;
        const dz = npcs.z[npc]! - act.z;
        const d = dx * dx + dz * dz;
        if (d > range * range) continue;
        this.nearDistance[npc] = d;
        near.push(npc);
      }
      near.sort((a, b) => this.nearDistance[a]! - this.nearDistance[b]! || a - b);
      let done = true;
      for (const npc of near) {
        if (this.raysThisSecond >= limits.witnessRaysPerSecond) {
          this.world.stats.add('witness_ray_overflow_total');
          done = false;
          break;
        }
        this.raysThisSecond++;
        if (this.sees(npc, act)) this.becomeWitness(npc, act.actor, act, tick);
      }
      if (!done && ++act.rounds < ACT_MAX_ROUNDS) kept.push(act);
    }
    this.acts.length = 0;
    this.acts.push(...kept);
  }

  /** Strahl vom Kopf des Passanten zur Brust am Ort der Tat. */
  private sees(npc: number, act: Act): boolean {
    const npcs = this.world.npcs;
    const ox = npcs.x[npc]!;
    const oy = npcs.y[npc]! + PED_HEAD;
    const oz = npcs.z[npc]!;
    const dx = act.x - ox;
    const dy = act.y + PED_CHEST - oy;
    const dz = act.z - oz;
    const distance = Math.sqrt(dx * dx + dy * dy + dz * dz);
    if (distance === 0) return true;
    return this.world.sim.raycast(ox, oy, oz, dx, dy, dz, distance) === null;
  }

  private becomeWitness(npc: number, actor: Player, at: Vec3 | Act, tick: number): void {
    const npcs = this.world.npcs;
    const limits = this.world.limits.ped;
    // Ein Zeuge meldet einen Täter nur einmal, auch wenn er mehrere Taten sieht.
    const generation = npcs.generation[npc]!;
    const known = this.witnesses.some(
      (w) => w.npc === npc && w.generation === generation && w.actor === actor,
    );
    if (!known)
      this.witnesses.push({ npc, generation, actor, reportAt: tick + limits.reportTicks });
    this.flee(npc, at, tick);
  }

  /** Flucht weg vom Ort der Tat, auf dem eigenen Gehweg (nur mit Schatten-Platz). */
  private flee(npc: number, at: Vec3 | Act, tick: number): void {
    const npcs = this.world.npcs;
    const state = npcs.state[npc]!;
    if (state === NpcState.Plan && !this.traffic?.takeShadow(npc)) return;
    if (state === NpcState.Plan) this.lag[npc] = 0;
    const yaw = npcs.yaw[npc]!;
    const ahead = (at.x - npcs.x[npc]!) * Math.sin(yaw) + (at.z - npcs.z[npc]!) * Math.cos(yaw);
    this.fleeDir[npc] = ahead > 0 ? -1 : 1;
    this.held[npc] = 0;
    npcs.state[npc] = NpcState.Flee;
    npcs.since[npc] = tick;
    this.until[npc] = tick + this.world.limits.ped.fleeTicks;
  }

  /** Meldungen nach reportTicks: Stufe (gedeckelt, mit Abklingzeit) und Sichtung des Täters. */
  private report(tick: number): void {
    if (this.witnesses.length === 0) return;
    const limits = this.world.limits.ped;
    for (let i = this.witnesses.length - 1; i >= 0; i--) {
      const witness = this.witnesses[i]!;
      if (tick < witness.reportAt) continue;
      this.witnesses.splice(i, 1);
      const actor = witness.actor;
      if (this.world.players.get(actor.id) !== actor) continue;
      const heat = this.heat?.heatOf(actor) ?? 0;
      const last = this.lastHeat.get(actor.id) ?? Number.NEGATIVE_INFINITY;
      if (heat < limits.witnessMaxHeat && tick - last >= limits.witnessCooldownTicks) {
        this.lastHeat.set(actor.id, tick);
        this.heat?.raise(actor, 'witness');
      }
      this.dispatch?.sighting(actor, 'witness');
    }
  }

  // -------------------------------------------------------------------------

  private remove(npc: number): void {
    const npcs = this.world.npcs;
    if (!this.isPedestrian(npc)) return;
    const index = npcs.plan[npc]!;
    if (index >= 0 && this.planNpc[index] === npc) {
      this.planNpc[index] = -1;
      this.instances--;
    }
    this.traffic?.freeShadow(npc);
    this.resetNpc(npc);
    npcs.free(npc);
  }

  private resetNpc(npc: number): void {
    this.lag[npc] = 0;
    this.until[npc] = 0;
    this.fleeDir[npc] = 0;
    this.offset[npc] = 0;
    this.offsetX[npc] = 0;
    this.offsetZ[npc] = 0;
    this.held[npc] = 0;
  }

  private isPedestrian(npc: number): boolean {
    return this.world.npcs.isLive(npc) && this.world.npcs.kind[npc] === NpcKind.Pedestrian;
  }
}
