import type { Side, Vec3 as LevelVec3 } from '@heatrush/content';
import {
  Activity,
  ArrestKind,
  Button,
  EventType,
  ExtractPhase,
  Faction,
  FeedKind,
  PlayerStatus,
  TICK_RATE,
} from '@heatrush/protocol';
import { headPosition, speedOf, type Vec3 } from '@heatrush/sim';
import type { Player, PlayerComponents } from '../world/player';
import type { World } from '../world/world';
import {
  isPlayerTarget,
  type BountyApi,
  type BountyArrestKind,
  type HideSystem,
  type InteractDenied,
  type InteractStart,
  type InteractSystem,
  type InteractTarget,
  type InterestSystem,
  type LootApi,
  type MovementApi,
  type StreetApi,
  type VehiclesApi,
} from './api';
import { JAIL_TICKS, type LifecycleSystem } from './lifecycle';
import type { System } from './system';
import type { HeatSystem } from './heat';

/** Ergeben: so lange muss die Taste gültig gehalten werden (Prompt Kapitel 6: 2 Sekunden). */
export const SURRENDER_HOLD_TICKS = 2 * TICK_RATE;
/** Ergeben nur, wenn ein Polizist höchstens so weit entfernt freie Sicht hat (Meter). */
export const SURRENDER_SIGHT_RANGE = 30;
/** Legt niemand Handschellen an, verhaftet der Server nach dieser Zeit selbst (15 Sekunden). */
export const AUTO_ARREST_TICKS = 15 * TICK_RATE;
/** Handschellen: so lange muss der Polizist Interact gültig halten (2 Sekunden). */
export const CUFF_HOLD_TICKS = 2 * TICK_RATE;
/** Reichweite für Handschellen in Metern (Prompt 8.5: höchstens 2 m). */
export const CUFF_RANGE = 2;
/**
 * So lange bleibt eine gefesselte Figur am Ort der Verhaftung, bevor sie in die Zelle kommt.
 * Das Ereignis Arrested geht dadurch an die Zeugen am Tatort, nicht an die an der Zelle.
 */
export const CUFFED_TICKS = TICK_RATE;

/**
 * Handschellen an einem Insassen nur, solange sein Fahrzeug höchstens so schnell ist (m/s,
 * docs/design/M5.md 4.10). Aus einem fahrenden Auto zieht niemand einen Verdächtigen.
 */
export const CUFF_MAX_VEHICLE_SPEED = 2;

/** Seite, an deren Spawn die Zelle liegt, wenn das Level keine Zellen nennt. */
const JAIL_SIDE: Side = 'police';

/** Eine Zelle im Zellentrakt: Fußpunkt und Blickrichtung (Protokoll-Einheiten). */
export interface JailCellDef {
  position: LevelVec3;
  yaw: number;
}

declare module '../content/types' {
  interface ServerLevelDef {
    /**
     * Seit M5: Zellen im Zellentrakt der Wache (Port Solano: PSPD-Hauptquartier). Ohne Angabe
     * sitzt die Strafe wie in M2 an einem Spawn der Polizei ab.
     */
    jailCells?: readonly JailCellDef[];
  }
}

/** Handschellen als Interaktion: Dauer und Reichweite gelten über die ganze Zeit. */
const CUFFS: InteractStart = Object.freeze({
  ticks: CUFF_HOLD_TICKS,
  activity: Activity.Cuff,
  range: CUFF_RANGE,
});
const DENIED_STATE: InteractDenied = Object.freeze({ denied: 'state' });
const DENIED_TARGET: InteractDenied = Object.freeze({ denied: 'target' });

export interface ArrestState {
  /** Räuber: Ticks in Folge, in denen Surrender gültig gehalten wurde. */
  surrenderHeld: number;
  /** Verdächtiger: Grund der laufenden Verhaftung (gilt für die Zellenzeit), sonst 0. */
  arrestKind: ArrestKind | 0;
  /**
   * Verdächtiger: Polizist, dem die Verhaftung zählt (Shard-ID, 0 = niemand). Verhaftet der
   * Server selbst, ist es der nächste Polizist mit Sichtkontakt (für Prämien ab M4).
   */
  arrestedBy: number;
}

declare module '../world/player' {
  interface PlayerComponents {
    arrest: ArrestState;
  }
}

function freshState(): ArrestState {
  return { surrenderHeld: 0, arrestKind: 0, arrestedBy: 0 };
}

function distanceSq(a: Vec3, b: Vec3): number {
  const dx = b.x - a.x;
  const dy = b.y - a.y;
  const dz = b.z - a.z;
  return dx * dx + dy * dy + dz * dz;
}

/**
 * Verhaftung (M2.md 3.5, Prompt Kapitel 6 und 8.5). Besitzt player.comp.arrest. Der Client
 * meldet nur gehaltene Tasten und ein Ziel. Ob daraus Ergeben, Handschellen und Zelle werden,
 * prüft der Server in jedem Tick neu: Seite aus dem Ticket, Status, Heat, Abstand und Sicht.
 *
 * Ablauf: Alive -> (2 s Surrender) -> Surrendered -> (15 s oder Handschellen) -> Cuffed ->
 * (1 s) -> Jailed -> lifecycle.respawn. Aus Stunned führen Handschellen ebenso nach Cuffed.
 *
 * Seit M3 laufen Handschellen über das System interact (Ziel "player"): Es prüft Tastendruck,
 * Übertragung des Ziels, Reichweite, Sicht und Stillstand in jedem Tick. arrest steuert bei,
 * wer wem Handschellen anlegen darf, und führt die Verhaftung aus.
 */
export class ArrestSystem implements System {
  readonly name = 'arrest';
  private world!: World;
  private life!: LifecycleSystem;
  private wanted!: HeatSystem;
  private interest!: InterestSystem;
  private interact!: InteractSystem;
  private hide!: HideSystem;
  private movement!: MovementApi;
  private loot: LootApi | undefined;
  private bounty: BountyApi | undefined;
  private vehicles: VehiclesApi | undefined;
  private street: StreetApi | undefined;
  private jailSpawns = 0;
  private nextJailSpawn = 0;

  init(world: World): void {
    this.world = world;
    this.life = world.system<LifecycleSystem>('lifecycle');
    this.wanted = world.system<HeatSystem>('heat');
    this.interest = world.system<InterestSystem>('interest');
    this.interact = world.system<InteractSystem>('interact');
    this.hide = world.system<HideSystem>('hide');
    this.movement = world.system<MovementApi>('movement');
    this.loot = world.findSystem<LootApi>('loot');
    this.bounty = world.findSystem<BountyApi>('bounty');
    this.vehicles = world.findSystem<VehiclesApi>('vehicles');
    this.street = world.findSystem<StreetApi>('street');
    this.interact.register('player', {
      begin: (officer, target) => this.mayCuff(officer, target),
      complete: (officer, target) => this.finishCuffs(officer, target),
    });
    for (const spawn of world.level.spawns) if (spawn.side === JAIL_SIDE) this.jailSpawns++;
  }

  onJoin(player: Player, resumed: boolean): void {
    if (resumed) return;
    player.comp.arrest = freshState();
    // lifecycle stellt eine offene Zellenstrafe nach einem Rauswurf wieder her. Abgesessen wird
    // sie in der Zelle, nicht am Spawn der Crew.
    if (this.life.statusOf(player) === PlayerStatus.Jailed) this.moveToJail(player);
  }

  onRespawn(player: Player): void {
    player.comp.arrest = freshState();
  }

  tick(): void {
    const players = this.world.players;
    for (const player of players.values()) {
      const life = player.comp.life;
      switch (life.status) {
        case PlayerStatus.Alive:
          this.updateSurrender(player);
          break;
        case PlayerStatus.Surrendering:
          // updateSurrender geht in einem Schritt durch diesen Status. Setzt ihn jemand anders,
          // gilt die Figur nach seiner Restzeit als ergeben.
          if (life.statusTicks === 0) {
            this.life.setStatus(player, PlayerStatus.Surrendered, AUTO_ARREST_TICKS);
          }
          break;
        case PlayerStatus.Surrendered:
          // Handschellen zuerst: Wer im selben Tick fertig wird, in dem die 15 Sekunden
          // ablaufen, bekommt die Verhaftung, nicht der Server. interact läuft nach arrest,
          // deshalb wartet der Server diesen einen Tick ab.
          if (life.statusTicks === 0 && !this.cuffsFinishing(player)) {
            this.arrest(player, this.nearestOfficerInSight(player, Number.POSITIVE_INFINITY));
          }
          break;
        case PlayerStatus.Cuffed:
          if (life.statusTicks === 0) this.jail(player);
          break;
        default:
          break;
      }
      if (life.status !== PlayerStatus.Alive) player.comp.arrest.surrenderHeld = 0;
    }
  }

  // -------------------------------------------------------------------------
  // Abfragen
  // -------------------------------------------------------------------------

  /**
   * Nächster lebender, verbundener Polizist mit freier Sicht Kopf zu Kopf, höchstens range Meter
   * entfernt, sonst null.
   */
  nearestOfficerInSight(suspect: Player, range = SURRENDER_SIGHT_RANGE): Player | null {
    const head = headPosition(suspect.state);
    const rangeSq = range * range;
    const candidates: { officer: Player; distSq: number }[] = [];
    for (const officer of this.world.players.values()) {
      if (officer.faction !== Faction.Police || !officer.connected) continue;
      // Wer nicht Teil der Welt ist (Versteck), sieht hier niemanden.
      if (!this.life.isAlive(officer) || officer.detached) continue;
      const distSq = distanceSq(head, headPosition(officer.state));
      if (distSq <= rangeSq) candidates.push({ officer, distSq });
    }
    // Erst nach Abstand sortieren, dann die teuren Sichtprüfungen nur bis zum ersten Treffer.
    candidates.sort((a, b) => a.distSq - b.distSq || a.officer.id - b.officer.id);
    for (const { officer } of candidates) {
      if (this.clearSight(headPosition(officer.state), head)) return officer;
    }
    return null;
  }

  // -------------------------------------------------------------------------
  // Ergeben
  // -------------------------------------------------------------------------

  /**
   * Zählt, solange ein Räuber Surrender gültig hält. Jede Lücke beginnt von vorn. Der Snapshot
   * verrät während des Haltens nichts: Sonst prüfte ein Cheater mit kurzem Antippen kostenlos,
   * ob ihn ein Polizist sieht.
   */
  private updateSurrender(player: Player): void {
    const state = player.comp.arrest;
    if (!this.maySurrender(player)) {
      state.surrenderHeld = 0;
      return;
    }
    state.surrenderHeld++;
    if (state.surrenderHeld < SURRENDER_HOLD_TICKS) return;
    state.surrenderHeld = 0;
    // Das Halten war der abbrechbare Teil. Danach ist die Figur in einem Schritt ergeben:
    // unbeweglich, unverwundbar, nicht abbrechbar. Surrendering ist nur der Weg dorthin, den
    // lifecycle vorschreibt (Alive -> Surrendering -> Surrendered).
    if (!this.life.setStatus(player, PlayerStatus.Surrendering)) return;
    this.life.setStatus(player, PlayerStatus.Surrendered, AUTO_ARREST_TICKS);
  }

  private maySurrender(player: Player): boolean {
    const buttons = player.input.buttons;
    if ((buttons & Button.Surrender) === 0) return false;
    // Wer nebenbei schießt, ergibt sich nicht: sonst ein Knopf für Unverwundbarkeit mitten im
    // Gefecht.
    if ((buttons & Button.Fire) !== 0) return false;
    if (player.faction !== Faction.Crew) return false;
    // Im Fahrzeug gibt es kein Ergeben (docs/design/M5.md 4.2): erst aussteigen.
    if (player.mount !== null) return false;
    if (this.wanted.heatOf(player) < 1) return false;
    // Ergeben macht unverwundbar: Aus einem Versteck heraus oder beim Verlassen geht das nicht
    // (Prompt 8.4 Regel 1).
    if (!this.interact.canAct(player)) return false;
    return this.nearestOfficerInSight(player) !== null;
  }

  // -------------------------------------------------------------------------
  // Handschellen
  // -------------------------------------------------------------------------

  /**
   * Darf dieser Polizist diesem Ziel jetzt Handschellen anlegen? interact fragt beim Beginn und
   * danach in jedem Tick: Rolle und Zustand des Ziels gelten über die ganze Dauer (Prompt 8.5).
   * Übertragung des Ziels, Reichweite, Sicht und der eigene Status prüft interact. Ändert nichts.
   */
  private mayCuff(officer: Player, target: InteractTarget): InteractStart | InteractDenied {
    if (!isPlayerTarget(target) || target === officer) return DENIED_TARGET;
    // Rolle nur aus dem Ticket, nie aus der Nachricht.
    if (officer.faction !== Faction.Police || target.faction !== Faction.Crew) return DENIED_STATE;
    const status = this.life.statusOf(target);
    if (status !== PlayerStatus.Stunned && status !== PlayerStatus.Surrendered) return DENIED_STATE;
    // Ein betäubter Insasse (docs/design/M5.md 4.10): nur, solange sein Fahrzeug fast steht. Das
    // gilt in jedem Tick der Handschellen, ein anfahrendes Auto bricht sie ab.
    if (target.mount !== null) {
      const vehicle = this.vehicles?.vehicleOf(target);
      if (!vehicle || speedOf(vehicle.state) > CUFF_MAX_VEHICLE_SPEED) return DENIED_STATE;
    }
    return CUFFS;
  }

  /** Die 2 Sekunden sind um, alle Prüfungen haben in jedem Tick gegolten. */
  private finishCuffs(officer: Player, target: InteractTarget): void {
    // Zwei Polizisten können im selben Tick fertig werden: Nur der erste verhaftet.
    if (!isPlayerTarget(target) || 'denied' in this.mayCuff(officer, target)) return;
    if (!this.arrest(target, officer)) return;
    // Handschellen sind eine Wirkung: Der Polizist bleibt dem Verdächtigen 3 Sekunden
    // übertragen und kommt so lange in kein Versteck (Prompt 8.4 Regel 1).
    this.interact.markEffect(officer);
    this.interest.force(target, officer, this.world.limits.fog.forceTicks);
  }

  /** Legt gerade ein Polizist diesem Verdächtigen Handschellen an und wird in diesem Tick fertig? */
  private cuffsFinishing(suspect: Player): boolean {
    for (const officer of this.world.players.values()) {
      const interact = officer.comp.interact;
      if (interact.target === suspect && interact.ticksLeft <= 1) return true;
    }
    return false;
  }

  // -------------------------------------------------------------------------
  // Verhaftung und Zelle
  // -------------------------------------------------------------------------

  /**
   * Verhaftung durch den Server nach Prompt Kapitel 9 (heat ruft das, nachdem es die Beute als
   * Tasche abgelegt hat): Wer getrennt bleibt und gesucht ist, kommt ohne Prämie in die Zelle,
   * auch ohne Verbindung. Tote, Gefesselte, Häftlinge und Extrahierte bleiben, wie sie sind, ebenso
   * eine Figur, deren Buchung extract aussteht (ihre Beute ist gesperrt, das Ledger entscheidet).
   */
  autoArrest(player: Player): void {
    const status = this.life.statusOf(player);
    const comp: Partial<PlayerComponents> = player.comp;
    if (comp.extract?.phase === ExtractPhase.Booking) return;
    if (status === PlayerStatus.Alive) this.hide.forceLeave(player, 'disconnect');
    // Nur über erlaubte Übergänge zu Cuffed: Alive -> Surrendering -> Surrendered -> Cuffed.
    if (status === PlayerStatus.Alive && !this.life.setStatus(player, PlayerStatus.Surrendering)) {
      return;
    }
    if (this.life.statusOf(player) === PlayerStatus.Surrendering) {
      this.life.setStatus(player, PlayerStatus.Surrendered, AUTO_ARREST_TICKS);
    }
    const now = this.life.statusOf(player);
    if (now !== PlayerStatus.Surrendered && now !== PlayerStatus.Stunned) return;
    this.arrest(player, null, true);
    // Ohne Verbindung wartet niemand auf das Ereignis am Tatort: sofort in die Zelle.
    if (!player.connected) this.jail(player);
  }

  /**
   * Fesselt den Verdächtigen und meldet die Verhaftung den Zeugen. Liefert false, wenn der
   * Status des Verdächtigen das nicht zulässt. Sperrt die Beute und lässt bounty die Verhaftung
   * buchen (Sicherstellung und Prämie) mit dem Heat dieses Ticks.
   */
  private arrest(suspect: Player, officer: Player | null, auto = false): boolean {
    // Kapitel 9: Die Verhaftung durch den Server nach einem Abbruch zählt wie ein Taser-Treffer.
    const kind =
      !auto && this.life.statusOf(suspect) === PlayerStatus.Surrendered
        ? ArrestKind.Surrender
        : ArrestKind.Taser;
    // Eine Verhaftung beendet jedes Versteck (Prompt 8.2).
    this.hide.forceLeave(suspect, 'arrest');
    // lifecycle merkt sich die Art schon jetzt: Verlässt die Figur gefesselt die Welt (Rauswurf),
    // stellt es die Zelle dieser Verhaftung wieder her.
    if (!this.life.setStatus(suspect, PlayerStatus.Cuffed, CUFFED_TICKS, kind)) return false;
    const state = suspect.comp.arrest;
    state.arrestKind = kind;
    state.arrestedBy = officer?.id ?? 0;
    // Die Beute ist gesperrt, bis bounty die Sicherstellung gebucht hat (docs/design/M4.md 4.7).
    this.loot?.lock(suspect);
    const claim: BountyArrestKind = auto
      ? 'auto'
      : kind === ArrestKind.Surrender
        ? 'surrender'
        : 'arrest';
    this.bounty?.onArrest(officer ?? undefined, suspect, claim);
    // Diebesgut auf Rädern geht in dieselbe Buchung (street, 4.6). Erst danach steigt der
    // Verhaftete aus: street erkennt ihn so noch auf seinem Sitz.
    this.street?.onArrest(suspect);
    if (suspect.mount !== null) this.vehicles?.eject(suspect, 'cuffed');
    this.world.telemetry.emit({
      type: 'arrest',
      tick: this.world.tick,
      uid: suspect.uid,
      playerId: suspect.id,
      by: state.arrestedBy,
      kind,
    });
    this.world.emit({
      event: { type: EventType.Arrested, suspect: suspect.id, kind },
      to: { kind: 'witnesses', of: [{ kind: 'player', id: suspect.id }] },
    });
    // Namen nur an die Beteiligten und ihr Team, ohne Ort.
    this.life.feed(FeedKind.Arrested, officer, suspect);
    return true;
  }

  private jail(suspect: Player): void {
    const kind = suspect.comp.arrest.arrestKind || ArrestKind.Taser;
    if (!this.life.setStatus(suspect, PlayerStatus.Jailed, JAIL_TICKS[kind], kind)) return;
    this.moveToJail(suspect);
  }

  /**
   * Die Zelle (docs/design/M5.md 4.10): Die Figur wird in einer Zelle des Levels geführt (ohne
   * Zellen am Spawn der Polizei), ist aber nicht Teil der Welt (movement.detach): nicht treffbar,
   * niemandem übertragen, ohne Wirkung. Nach der Zellenzeit stellt lifecycle.respawn sie an einen
   * Crew-Spawn.
   */
  private moveToJail(player: Player): void {
    const cells = this.world.content.jailCells;
    if (cells !== undefined && cells.length > 0) {
      // Zellen der Reihe nach: Zwei Verhaftete teilen sich erst eine, wenn alle belegt sind. Die
      // Figur bleibt detached, die Gitter sind nur Bild.
      const cell = cells[this.nextJailSpawn++ % cells.length]!;
      const [x, y, z] = cell.position;
      this.movement.detach(player, { x, y, z });
      player.yaw = cell.yaw & 0xffff;
    } else {
      const n = this.jailSpawns > 0 ? this.nextJailSpawn++ % this.jailSpawns : 0;
      this.movement.detach(player, this.world.sim.spawnStateFor(JAIL_SIDE, n));
      player.yaw = this.world.sim.spawnYawFor(JAIL_SIDE, n);
    }
    player.pitch = 0;
    const life = player.comp.life;
    this.world.telemetry.emit({
      type: 'jail',
      tick: this.world.tick,
      uid: player.uid,
      playerId: player.id,
      kind: life.jailReason,
      ticks: life.statusTicks,
    });
  }

  private clearSight(from: Vec3, to: Vec3): boolean {
    const dx = to.x - from.x;
    const dy = to.y - from.y;
    const dz = to.z - from.z;
    const distance = Math.sqrt(dx * dx + dy * dy + dz * dz);
    if (distance === 0) return true;
    return this.world.sim.raycast(from.x, from.y, from.z, dx, dy, dz, distance) === null;
  }
}
