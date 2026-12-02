import { Faction, MAX_HEAT, TICK_RATE, type SelfState } from '@heatrush/protocol';
import type { Player } from '../world/player';
import type { World } from '../world/world';
import type { EntityView } from './api';
import type { System } from './system';

/** Ohne Schuss sinkt Heat alle 30 Sekunden um 1 (M2.md 3.3). */
export const HEAT_DECAY_TICKS = 30 * TICK_RATE;
/** "In den letzten 30 Sekunden geschossen" (Prompt Kapitel 6). */
export const SHOT_MEMORY_TICKS = 30 * TICK_RATE;
/** Ein Räuber, der eine tödliche Waffe abfeuert, hat mindestens diese Stufe. */
export const LETHAL_SHOT_HEAT = 3;
/** Wer einen Polizisten trifft, hat mindestens diese Stufe. */
export const POLICE_HIT_HEAT = 3;

/** Noch nie geschossen. */
const NEVER = Number.NEGATIVE_INFINITY;

export interface WantedState {
  /** Fahndungsstufe 0 bis MAX_HEAT. Polizisten haben immer 0. */
  heat: number;
  /** Tick des letzten eigenen Schusses (jede Waffe). */
  lastShotTick: number;
  /** Ab diesem Tick läuft die Frist, nach der Heat um 1 sinkt. */
  decayFromTick: number;
}

declare module '../world/player' {
  interface PlayerComponents {
    wanted: WantedState;
  }
}

/**
 * Vorstufe des Heat-Systems (M2.md 3.3). Besitzt player.comp.wanted. M4 ersetzt es durch das
 * vollständige Heat-System mit derselben Schnittstelle (heatOf, shotRecently). Die Stufe sehen
 * der Spieler selbst und Polizisten, denen er übertragen wird, sonst niemand.
 */
export class WantedSystem implements System {
  readonly name = 'wanted';
  private world!: World;

  init(world: World): void {
    this.world = world;
  }

  onJoin(player: Player, resumed: boolean): void {
    if (resumed) return;
    player.comp.wanted = { heat: 0, lastShotTick: NEVER, decayFromTick: this.world.tick };
  }

  /** Nach Tod und Zelle gilt immer Heat 0 (Prompt Kapitel 6). */
  onRespawn(player: Player): void {
    const wanted = player.comp.wanted;
    wanted.heat = 0;
    wanted.lastShotTick = NEVER;
    wanted.decayFromTick = this.world.tick;
  }

  tick(tick: number): void {
    for (const player of this.world.players.values()) {
      const wanted = player.comp.wanted;
      if (wanted.heat === 0) continue;
      if (tick - wanted.decayFromTick >= HEAT_DECAY_TICKS) {
        wanted.heat--;
        wanted.decayFromTick = tick;
      }
    }
  }

  writeSelf(player: Player, out: SelfState): void {
    out.heat = player.comp.wanted.heat;
  }

  /**
   * Die Fahndungsstufe einer Figur sehen nur Polizisten, denen sie übertragen wird. Für alle
   * anderen bleibt das Feld 0: Sonst läse ein Räuber am Heat fremder Räuber ab, wer gerade
   * Beute gemacht hat (Prompt 8.2 "Sparsam pro Feld").
   */
  writeEntity(viewer: Player, target: Player, out: EntityView): void {
    if (viewer.faction === Faction.Police) out.heat = target.comp.wanted.heat;
  }

  /** Fahndungsstufe 0 bis MAX_HEAT. */
  heatOf(player: Player): number {
    return player.comp.wanted.heat;
  }

  /** Hat in den letzten 30 Sekunden selbst geschossen (Polizei darf dann tödlich wirken). */
  shotRecently(player: Player): boolean {
    return this.world.tick - player.comp.wanted.lastShotTick <= SHOT_MEMORY_TICKS;
  }

  /** Hebt Heat auf mindestens level. Senkt nie. Polizisten bekommen keine Heat. */
  raiseTo(player: Player, level: number): void {
    if (player.faction === Faction.Police) return;
    const wanted = player.comp.wanted;
    const target = clampHeat(level);
    if (target <= wanted.heat) return;
    wanted.heat = target;
    wanted.decayFromTick = this.world.tick;
  }

  /** Setzt Heat direkt (Tests, später Admin-Werkzeuge). Polizisten bleiben bei 0. */
  setHeat(player: Player, level: number): void {
    const wanted = player.comp.wanted;
    wanted.heat = player.faction === Faction.Police ? 0 : clampHeat(level);
    wanted.decayFromTick = this.world.tick;
  }

  /**
   * Der Spieler hat geschossen (combat ruft das bei jedem Schuss). Merkt den Schuss für
   * shotRecently und hält die Heat. Ein Räuber mit tödlicher Waffe hat danach mindestens 3.
   */
  onShot(shooter: Player, lethal: boolean): void {
    const wanted = shooter.comp.wanted;
    wanted.lastShotTick = this.world.tick;
    wanted.decayFromTick = this.world.tick;
    if (lethal) this.raiseTo(shooter, LETHAL_SHOT_HEAT);
  }

  /** Der Schütze hat victim getroffen (combat). Wer einen Polizisten trifft, hat mindestens 3. */
  onHit(shooter: Player, victim: Player): void {
    if (victim.faction === Faction.Police) this.raiseTo(shooter, POLICE_HIT_HEAT);
  }
}

function clampHeat(level: number): number {
  if (!Number.isFinite(level)) return 0;
  return Math.max(0, Math.min(MAX_HEAT, Math.floor(level)));
}
