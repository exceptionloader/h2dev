import type { Side } from '@heatrush/content';
import {
  ArrestKind,
  Button,
  EventType,
  Faction,
  PlayerStatus,
  TICK_RATE,
} from '@heatrush/protocol';
import { headPosition, type Vec3 } from '@heatrush/sim';
import type { Player } from '../world/player';
import type { World } from '../world/world';
import { JAIL_TICKS, type LifecycleSystem } from './lifecycle';
import type { System } from './system';
import type { WantedSystem } from './wanted';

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

/** Seite, an deren Spawn die Zelle liegt (Platzhalter bis zur Wache in M5). */
const JAIL_SIDE: Side = 'police';

export interface ArrestState {
  /** Räuber: Ticks in Folge, in denen Surrender gültig gehalten wurde. */
  surrenderHeld: number;
  /** Polizist: Ziel der laufenden Handschellen (Shard-ID, 0 = keins). */
  cuffTarget: number;
  /** Polizist: Ticks in Folge, in denen Interact gültig auf cuffTarget gehalten wurde. */
  cuffHeld: number;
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
  return { surrenderHeld: 0, cuffTarget: 0, cuffHeld: 0, arrestKind: 0, arrestedBy: 0 };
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
 */
export class ArrestSystem implements System {
  readonly name = 'arrest';
  private world!: World;
  private life!: LifecycleSystem;
  private wanted!: WantedSystem;
  private jailSpawns = 0;
  private nextJailSpawn = 0;

  init(world: World): void {
    this.world = world;
    this.life = world.system<LifecycleSystem>('lifecycle');
    this.wanted = world.system<WantedSystem>('wanted');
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
    // Handschellen zuerst: Wer im selben Tick fertig wird, in dem die 15 Sekunden ablaufen,
    // bekommt die Verhaftung, nicht der Server.
    for (const officer of players.values()) {
      if (officer.faction === Faction.Police) this.updateCuffs(officer);
    }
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
          if (life.statusTicks === 0) {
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
      if (!this.life.isAlive(officer)) continue;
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
    if (this.wanted.heatOf(player) < 1) return false;
    return this.nearestOfficerInSight(player) !== null;
  }

  // -------------------------------------------------------------------------
  // Handschellen
  // -------------------------------------------------------------------------

  /**
   * Zählt, solange der Polizist Interact gültig auf dasselbe Ziel hält. Reichweite, Sicht und
   * Zustand gelten über die ganze Dauer (Prompt 8.5): Jede Lücke beginnt von vorn.
   */
  private updateCuffs(officer: Player): void {
    const state = officer.comp.arrest;
    const suspect = this.cuffableTarget(officer);
    if (!suspect) {
      state.cuffTarget = 0;
      state.cuffHeld = 0;
      return;
    }
    if (state.cuffTarget !== suspect.id) {
      state.cuffTarget = suspect.id;
      state.cuffHeld = 0;
    }
    state.cuffHeld++;
    if (state.cuffHeld < CUFF_HOLD_TICKS) return;
    state.cuffTarget = 0;
    state.cuffHeld = 0;
    this.arrest(suspect, officer);
  }

  /** Das Ziel, dem dieser Polizist gerade gültig Handschellen anlegt, sonst null. */
  private cuffableTarget(officer: Player): Player | null {
    const input = officer.input;
    if ((input.buttons & Button.Interact) === 0) return null;
    // Rolle nur aus dem Ticket, nie aus der Nachricht.
    if (officer.faction !== Faction.Police || !this.life.isAlive(officer)) return null;
    const id = input.target;
    if (id === 0 || id === officer.id) return null;
    const suspect = this.world.players.get(id);
    if (!suspect || suspect.faction !== Faction.Crew) return null;
    const status = this.life.statusOf(suspect);
    if (status !== PlayerStatus.Stunned && status !== PlayerStatus.Surrendered) return null;
    // Nur ein Ziel, das dem Polizisten übertragen wurde (Prompt 8.5). Ab M3 entscheidet das
    // Fog-of-War, in M2 sieht jeder jeden.
    if (!officer.known.has(suspect.id)) return null;
    if (distanceSq(officer.state, suspect.state) > CUFF_RANGE * CUFF_RANGE) return null;
    if (!this.clearSight(headPosition(officer.state), headPosition(suspect.state))) return null;
    return suspect;
  }

  // -------------------------------------------------------------------------
  // Verhaftung und Zelle
  // -------------------------------------------------------------------------

  /** Fesselt den Verdächtigen und meldet die Verhaftung den Zeugen. */
  private arrest(suspect: Player, officer: Player | null): void {
    const kind =
      this.life.statusOf(suspect) === PlayerStatus.Surrendered
        ? ArrestKind.Surrender
        : ArrestKind.Taser;
    // lifecycle merkt sich die Art schon jetzt: Verlässt die Figur gefesselt die Welt (Rauswurf),
    // stellt es die Zelle dieser Verhaftung wieder her.
    if (!this.life.setStatus(suspect, PlayerStatus.Cuffed, CUFFED_TICKS, kind)) return;
    const state = suspect.comp.arrest;
    state.arrestKind = kind;
    state.arrestedBy = officer?.id ?? 0;
    // TODO(HR) M4: Beute sperren und sicherstellen (loot.lock), Prämie buchen
    // (bounty.onArrest(officer, suspect, kind)) mit dem Heat zum Zeitpunkt der Verhaftung.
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
      to: { kind: 'witnesses', of: [suspect.id] },
    });
  }

  private jail(suspect: Player): void {
    const kind = suspect.comp.arrest.arrestKind || ArrestKind.Taser;
    if (!this.life.setStatus(suspect, PlayerStatus.Jailed, JAIL_TICKS[kind], kind)) return;
    this.moveToJail(suspect);
  }

  /**
   * Platzhalter für die Zelle: die Figur steht eingefroren und unverwundbar (lifecycle) am
   * Spawn der Polizei. Nach der Zellenzeit setzt lifecycle.respawn sie an einen Crew-Spawn.
   */
  private moveToJail(player: Player): void {
    // TODO(HR) M5: echte Zelle in der Polizeiwache statt eines Spawns der Polizei.
    const n = this.jailSpawns > 0 ? this.nextJailSpawn++ % this.jailSpawns : 0;
    player.state = this.world.sim.spawnStateFor(JAIL_SIDE, n);
    player.yaw = this.world.sim.spawnYawFor(JAIL_SIDE, n);
    player.pitch = 0;
    player.lastInput = { ...player.lastInput, moveX: 0, moveZ: 0, buttons: 0 };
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
