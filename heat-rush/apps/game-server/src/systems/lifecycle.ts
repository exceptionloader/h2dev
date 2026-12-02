import {
  ACTION_OK,
  ActionError,
  ActionKind,
  ArrestKind,
  Button,
  EntityFlag,
  EventType,
  PlayerStatus,
  SelfFlag,
  TICK_RATE,
  type ActionCode,
  type ActionMessage,
  type CharacterState,
  type PlayerEntity,
  type SelfState,
} from '@heatrush/protocol';
import type { Player } from '../world/player';
import type { World } from '../world/world';
import type { LeaveReason, System } from './system';
import type { WantedSystem } from './wanted';

/** Lebenspunkte einer frischen Figur. */
export const MAX_HEALTH = 100;
/** Wartezeit nach dem Tod, bis die Aktion Respawn erlaubt ist (Prompt Kapitel 6: 60 Sekunden). */
export const RESPAWN_WAIT_TICKS = 60 * TICK_RATE;
/** So lange nach Ablauf der Wartezeit steigt der Server ohne Aktion selbst ein (M2.md 1.1). */
export const AUTO_RESPAWN_DELAY_TICKS = 10 * TICK_RATE;
/** Spawn-Schutz (Prompt Kapitel 6, Schutzzonen): 8 Sekunden, endet beim ersten Schuss. */
export const SPAWN_PROTECTION_TICKS = 8 * TICK_RATE;
/** Zellenzeit nach einer Verhaftung (Prompt Kapitel 6): nach Ergeben 20 s, nach Taser 45 s. */
export const JAIL_TICKS: Readonly<Record<ArrestKind, number>> = {
  [ArrestKind.Surrender]: 20 * TICK_RATE,
  [ArrestKind.Taser]: 45 * TICK_RATE,
};
/**
 * So lange nach eigenem Schuss oder erlittenem Schaden gilt eine Figur als im Gefecht (wie
 * "in den letzten 30 Sekunden geschossen", Prompt Kapitel 6).
 */
export const COMBAT_MEMORY_TICKS = 30 * TICK_RATE;
/** SelfState.statusTicks ist u16. */
const MAX_STATUS_TICKS = 0xffff;

export interface LifeState {
  health: number;
  status: PlayerStatus;
  /**
   * Verbleibende Ticks des Status (0 = unbegrenzt oder abgelaufen). Bei Dead: Ticks bis die
   * Aktion Respawn erlaubt ist. lifecycle zählt bei jedem Status herunter.
   */
  statusTicks: number;
  /** Bis vor diesen Tick gilt der Spawn-Schutz. */
  protectedUntilTick: number;
  /**
   * Art der Verhaftung (ArrestKind), solange die Figur gefesselt ist oder in der Zelle sitzt,
   * sonst 0. Bestimmt die Zellenzeit, auch wenn die Figur gefesselt die Welt verlässt.
   */
  jailReason: ArrestKind | 0;
  /** Nur bei Dead: In diesem Tick steigt der Server selbst ein. */
  autoRespawnTick: number;
  /** Shard-ID dessen, der zuletzt Schaden gemacht hat (0 = niemand), für Prämien ab M4. */
  lastDamageFrom: number;
  /** Tick des letzten erlittenen Schadens (-Infinity = nie). */
  lastDamageTick: number;
}

declare module '../world/player' {
  interface PlayerComponents {
    life: LifeState;
  }
}

export interface DamageResult {
  /** Tatsächlich abgezogene Lebenspunkte (0, wenn das Ziel keinen Schaden nehmen kann). */
  applied: number;
  /** true, wenn dieser Schaden die Figur getötet hat. */
  killed: boolean;
}

/**
 * Erlaubte Übergänge (M2.md 3.2). Dazu kommt der Tod aus Stunned und Surrendering: Betäubte und
 * Figuren, die sich gerade ergeben, nehmen Schaden (Prompt Kapitel 6 nennt nur Geschützte,
 * Ergebene, Gefesselte und Tote als unverwundbar). Aus Dead und Jailed führt nur respawn().
 */
const TRANSITIONS: Readonly<Record<PlayerStatus, readonly PlayerStatus[]>> = {
  [PlayerStatus.Alive]: [PlayerStatus.Dead, PlayerStatus.Stunned, PlayerStatus.Surrendering],
  [PlayerStatus.Dead]: [],
  [PlayerStatus.Stunned]: [PlayerStatus.Alive, PlayerStatus.Cuffed, PlayerStatus.Dead],
  [PlayerStatus.Surrendering]: [PlayerStatus.Surrendered, PlayerStatus.Dead],
  [PlayerStatus.Surrendered]: [PlayerStatus.Cuffed],
  [PlayerStatus.Cuffed]: [PlayerStatus.Jailed],
  [PlayerStatus.Jailed]: [],
};

/** Ob der Übergang from -> to über setStatus erlaubt ist. Gleicher Status ist kein Übergang. */
export function canTransition(from: PlayerStatus, to: PlayerStatus): boolean {
  return TRANSITIONS[from].includes(to);
}

/** Wer in diesem Status Schaden nehmen kann (Spawn-Schutz kommt dazu). */
const DAMAGEABLE: ReadonlySet<PlayerStatus> = new Set([
  PlayerStatus.Alive,
  PlayerStatus.Stunned,
  PlayerStatus.Surrendering,
]);

/**
 * Was eine Figur bei ihrer Rückkehr erwartet, wenn sie die Welt nicht unversehrt und frei
 * verlassen hat. Ein Rauswurf wegen Verstoß nimmt die Figur sofort aus der Welt. Ohne diese
 * Aufzeichnung wäre ein absichtlich provozierter Verstoß mit sofortiger Neuanmeldung der
 * schnellste Weg aus Tod, Handschellen, Zelle, einem Gefecht oder einer Verletzung.
 */
type Penalty = {
  /** Ab diesem Tick ist die Strafe verbüßt und verfällt. */
  untilTick: number;
} & (
  | {
      status: typeof PlayerStatus.Dead | typeof PlayerStatus.Jailed;
      /** Bei Dead: verbleibende Wartezeit. Bei Jailed: verbleibende Zellenzeit. */
      remainingTicks: number;
      jailReason: ArrestKind | 0;
    }
  | {
      status: typeof PlayerStatus.Alive;
      health: number;
      /** Nur nach einem Gefecht: Die Figur kehrt dorthin zurück, wo sie die Welt verließ. */
      place: { state: CharacterState; yaw: number; pitch: number } | null;
    }
);

/**
 * Leben, Status und Spawn (M2.md 3.2). Besitzt player.comp.life. Andere Systeme ändern den
 * Status nur über applyDamage, stun, setStatus, respawn und breakProtection.
 */
export class LifecycleSystem implements System {
  readonly name = 'lifecycle';
  readonly actions = [ActionKind.Respawn] as const;
  private world!: World;
  private readonly spawnCount = { crew: 0, police: 0 };
  private readonly penalties = new Map<string, Penalty>();

  init(world: World): void {
    this.world = world;
    for (const spawn of world.level.spawns) this.spawnCount[spawn.side]++;
  }

  onJoin(player: Player, resumed: boolean): void {
    // Reconnect: Die Figur stand in der Welt, ihr Zustand bleibt, wie er ist.
    if (resumed) return;
    const tick = this.world.tick;
    player.comp.life = {
      health: MAX_HEALTH,
      status: PlayerStatus.Alive,
      statusTicks: 0,
      protectedUntilTick: tick + SPAWN_PROTECTION_TICKS,
      jailReason: 0,
      autoRespawnTick: 0,
      lastDamageFrom: 0,
      lastDamageTick: Number.NEGATIVE_INFINITY,
    };
    player.frozen = false;
    const penalty = this.penalties.get(player.uid);
    if (!penalty) return;
    this.penalties.delete(player.uid);
    if (penalty.untilTick <= tick) return;
    const life = player.comp.life;
    // Wer mit offener Rechnung zurückkommt, bekommt keinen frischen Spawn-Schutz.
    life.protectedUntilTick = 0;
    switch (penalty.status) {
      case PlayerStatus.Dead:
        this.enterDead(player, null, penalty.remainingTicks, false);
        break;
      case PlayerStatus.Jailed:
        this.enter(player, PlayerStatus.Jailed, penalty.remainingTicks);
        life.jailReason = penalty.jailReason;
        break;
      case PlayerStatus.Alive:
        life.health = penalty.health;
        if (penalty.place) {
          player.state = penalty.place.state;
          player.yaw = penalty.place.yaw;
          player.pitch = penalty.place.pitch;
          player.lastInput = { moveX: 0, moveZ: 0, yaw: player.yaw, buttons: 0 };
        }
        break;
    }
  }

  onLeave(player: Player, reason: LeaveReason): void {
    if (reason === 'shutdown') return;
    const penalty = this.penaltyFor(player);
    if (penalty) this.penalties.set(player.uid, penalty);
  }

  onAction(player: Player, action: ActionMessage): ActionCode {
    // Bisher ist Respawn die einzige Aktion dieses Systems.
    if (action.kind !== ActionKind.Respawn) return ActionError.Unsupported;
    const life = player.comp.life;
    if (life.status !== PlayerStatus.Dead) return ActionError.InvalidState;
    if (life.statusTicks > 0) return ActionError.TooEarly;
    this.respawn(player);
    return ACTION_OK;
  }

  tick(tick: number): void {
    for (const player of this.world.players.values()) {
      const life = player.comp.life;
      if (life.statusTicks > 0) life.statusTicks--;
      switch (life.status) {
        case PlayerStatus.Dead:
          if (tick >= life.autoRespawnTick) this.respawn(player);
          break;
        case PlayerStatus.Stunned:
          if (life.statusTicks === 0) this.enter(player, PlayerStatus.Alive, 0);
          break;
        case PlayerStatus.Jailed:
          if (life.statusTicks === 0) this.respawn(player);
          break;
        default:
          // Surrendering, Surrendered, Cuffed: lifecycle zählt nur herunter. Was danach
          // passiert, entscheidet das System, das den Status gesetzt hat (arrest).
          break;
      }
    }
    if (this.penalties.size > 0 && tick % TICK_RATE === 0) {
      for (const [uid, penalty] of this.penalties) {
        if (penalty.untilTick <= tick) this.penalties.delete(uid);
      }
    }
  }

  writeSelf(player: Player, out: SelfState): void {
    const life = player.comp.life;
    out.health = life.health;
    out.status = life.status;
    out.statusTicks = Math.min(MAX_STATUS_TICKS, life.statusTicks);
    if (this.isProtected(player)) out.flags |= SelfFlag.Protected;
  }

  writeEntity(_viewer: Player, target: Player, out: PlayerEntity): void {
    const life = target.comp.life;
    out.status = life.status;
    // Zielen sieht man nur an einer handlungsfähigen Figur, und nur aus der simulierten Eingabe.
    if (life.status === PlayerStatus.Alive && (target.input.buttons & Button.Aim) !== 0) {
      out.flags |= EntityFlag.Aiming;
    }
  }

  // -------------------------------------------------------------------------
  // Abfragen
  // -------------------------------------------------------------------------

  statusOf(player: Player): PlayerStatus {
    return player.comp.life.status;
  }

  isAlive(player: Player): boolean {
    return player.comp.life.status === PlayerStatus.Alive;
  }

  /** Spawn-Schutz aktiv: Die Figur nimmt keinen Schaden. */
  isProtected(player: Player): boolean {
    const life = player.comp.life;
    return life.status === PlayerStatus.Alive && this.world.tick < life.protectedUntilTick;
  }

  /** Ob applyDamage gerade Wirkung hätte. */
  canTakeDamage(player: Player): boolean {
    return DAMAGEABLE.has(player.comp.life.status) && !this.isProtected(player);
  }

  // -------------------------------------------------------------------------
  // Änderungen für andere Systeme
  // -------------------------------------------------------------------------

  /**
   * Zieht Lebenspunkte ab. Geschützte, Ergebene, Gefesselte, Inhaftierte und Tote nehmen keinen
   * Schaden. Ob ein Treffer überhaupt zählt (Seite, Heat), prüft der Aufrufer (combat).
   * Bei 0 Lebenspunkten stirbt die Figur und ihre Zeugen bekommen das Ereignis Died.
   */
  applyDamage(target: Player, amount: number, source: Player | null): DamageResult {
    if (!Number.isFinite(amount) || amount <= 0 || !this.canTakeDamage(target)) {
      return { applied: 0, killed: false };
    }
    const life = target.comp.life;
    const applied = Math.min(life.health, Math.floor(amount));
    if (applied <= 0) return { applied: 0, killed: false };
    life.health -= applied;
    if (source) life.lastDamageFrom = source.id;
    life.lastDamageTick = this.world.tick;
    if (life.health > 0) return { applied, killed: false };
    this.enterDead(target, source, RESPAWN_WAIT_TICKS);
    return { applied, killed: true };
  }

  /**
   * Betäubt eine Figur für ticks Ticks (Taser). Aus Alive oder erneut aus Stunned (die längere
   * Restzeit gilt). Liefert false, wenn das im aktuellen Status nicht geht.
   */
  stun(target: Player, ticks: number): boolean {
    if (!Number.isInteger(ticks) || ticks <= 0) return false;
    const life = target.comp.life;
    if (life.status === PlayerStatus.Stunned) {
      life.statusTicks = Math.max(life.statusTicks, ticks);
    } else if (life.status === PlayerStatus.Alive) {
      this.enter(target, PlayerStatus.Stunned, ticks);
    } else {
      return false;
    }
    this.world.emit({
      event: { type: EventType.Stunned, victim: target.id },
      to: { kind: 'witnesses', of: [target.id] },
    });
    return true;
  }

  /**
   * Setzt einen Status nach der Übergangstabelle (canTransition). ticks: Dauer des Status
   * (0 = unbegrenzt). reason: Art der Verhaftung, nur bei Cuffed und Jailed. Dead nur über
   * applyDamage, Alive aus Dead oder Jailed nur über respawn. Liefert false und ändert nichts
   * bei einem ungültigen Übergang.
   */
  setStatus(target: Player, status: PlayerStatus, ticks = 0, reason: ArrestKind | 0 = 0): boolean {
    const life = target.comp.life;
    if (!Number.isInteger(ticks) || ticks < 0) return false;
    // Betäubung und Zelle enden, wenn ihre Zeit abläuft: Ohne Dauer gäbe es sie gar nicht.
    if ((status === PlayerStatus.Stunned || status === PlayerStatus.Jailed) && ticks === 0) {
      return false;
    }
    if (!canTransition(life.status, status)) return false;
    if (status === PlayerStatus.Dead) {
      this.enterDead(target, null, RESPAWN_WAIT_TICKS);
      return true;
    }
    this.enter(target, status, ticks);
    if (status === PlayerStatus.Jailed || status === PlayerStatus.Cuffed) life.jailReason = reason;
    return true;
  }

  /** Beendet den Spawn-Schutz sofort (beim Schießen, später auch Fahrzeug und Beute). */
  breakProtection(player: Player): void {
    player.comp.life.protectedUntilTick = 0;
  }

  /**
   * Steigt neu ein: an einem Spawn der eigenen Seite, mit vollem Leben und Spawn-Schutz. Andere
   * Systeme setzen in onRespawn ihren Zustand zurück (Heat 0, Munition). Ein serverseitiger
   * Teleport, deshalb mit Telemetrie.
   */
  respawn(player: Player): void {
    const world = this.world;
    const tick = world.tick;
    const life = player.comp.life;
    const cause = life.status;
    const count = this.spawnCount[player.side];
    const n = count > 0 ? world.random.int(count) : 0;
    player.state = world.sim.spawnStateFor(player.side, n);
    player.yaw = world.sim.spawnYawFor(player.side, n);
    player.pitch = 0;
    player.lastInput = { ...player.lastInput, moveX: 0, moveZ: 0, buttons: 0 };
    life.health = MAX_HEALTH;
    life.jailReason = 0;
    life.autoRespawnTick = 0;
    life.lastDamageFrom = 0;
    life.lastDamageTick = Number.NEGATIVE_INFINITY;
    life.protectedUntilTick = tick + SPAWN_PROTECTION_TICKS;
    this.enter(player, PlayerStatus.Alive, 0);
    for (const system of world.systems) {
      if (system !== this) system.onRespawn?.(player);
    }
    world.telemetry.emit({
      type: 'respawn',
      tick,
      uid: player.uid,
      playerId: player.id,
      from: cause,
    });
  }

  // -------------------------------------------------------------------------

  private enter(player: Player, status: PlayerStatus, ticks: number): void {
    const life = player.comp.life;
    life.status = status;
    life.statusTicks = ticks;
    if (status !== PlayerStatus.Jailed && status !== PlayerStatus.Cuffed) life.jailReason = 0;
    player.frozen = status !== PlayerStatus.Alive;
  }

  /** announce = false: Ein früherer Tod wird nur wiederhergestellt, nicht neu gemeldet. */
  private enterDead(
    target: Player,
    source: Player | null,
    waitTicks: number,
    announce = true,
  ): void {
    const life = target.comp.life;
    const tick = this.world.tick;
    life.health = 0;
    life.autoRespawnTick = tick + waitTicks + AUTO_RESPAWN_DELAY_TICKS;
    this.enter(target, PlayerStatus.Dead, waitTicks);
    if (!announce) return;
    this.world.emit({
      event: { type: EventType.Died, victim: target.id },
      to: { kind: 'witnesses', of: [target.id] },
    });
    this.world.telemetry.emit({
      type: 'death',
      tick,
      uid: target.uid,
      playerId: target.id,
      by: source?.id ?? 0,
    });
  }

  private penaltyFor(player: Player): Penalty | null {
    const life = player.comp.life;
    const tick = this.world.tick;
    const jail = (kind: ArrestKind, remaining: number): Penalty => ({
      status: PlayerStatus.Jailed,
      remainingTicks: remaining,
      jailReason: kind,
      untilTick: tick + remaining,
    });
    const wanted = this.world.findSystem<WantedSystem>('wanted');
    const inCombat =
      tick - life.lastDamageTick <= COMBAT_MEMORY_TICKS ||
      (wanted !== undefined && wanted.shotRecently(player));
    // Im Gefecht ist der Rauswurf der Ausweg vor der tödlichen Kugel: Die Figur ist sofort weg.
    // Wer dabei noch sterben konnte, sitzt deshalb mindestens so lange wie die Wartezeit nach
    // dem Tod, sonst lohnte sich ein Byte Müll gegenüber dem Stehenbleiben.
    const atLeastDeath = (ticks: number): number =>
      inCombat ? Math.max(ticks, RESPAWN_WAIT_TICKS) : ticks;
    switch (life.status) {
      case PlayerStatus.Dead: {
        const remaining = Math.max(0, life.autoRespawnTick - tick - AUTO_RESPAWN_DELAY_TICKS);
        return {
          status: PlayerStatus.Dead,
          remainingTicks: remaining,
          jailReason: 0,
          untilTick: tick + remaining,
        };
      }
      case PlayerStatus.Jailed:
        return jail(life.jailReason || ArrestKind.Taser, life.statusTicks);
      case PlayerStatus.Stunned:
        // Betäubte nehmen Schaden: Auf den Taser kann die Pistole folgen.
        return jail(ArrestKind.Taser, atLeastDeath(JAIL_TICKS[ArrestKind.Taser]));
      case PlayerStatus.Cuffed: {
        // Die Zelle der laufenden Verhaftung: Wer sich ergeben hat, sitzt auch nach einem
        // Rauswurf in der Sekunde mit Handschellen nur die kürzere Zeit ab.
        const kind = life.jailReason || ArrestKind.Taser;
        return jail(kind, JAIL_TICKS[kind]);
      }
      case PlayerStatus.Surrendering:
        // Bis das Ergeben abgeschlossen ist, bleibt die Figur verwundbar.
        return jail(ArrestKind.Surrender, atLeastDeath(JAIL_TICKS[ArrestKind.Surrender]));
      case PlayerStatus.Surrendered:
        return jail(ArrestKind.Surrender, JAIL_TICKS[ArrestKind.Surrender]);
      case PlayerStatus.Alive: {
        // Prompt Kapitel 9: Wer gesucht ist und nicht zurückkommt, gilt als verhaftet. Sonst
        // flieht ein Räuber mit Heat durch einen absichtlichen Rauswurf an den Spawn.
        if (wanted && wanted.heatOf(player) >= 1) {
          return jail(ArrestKind.Taser, atLeastDeath(JAIL_TICKS[ArrestKind.Taser]));
        }
        // Wer gerade im Gefecht war (auch ein Polizist), kehrt an dieselbe Stelle zurück, nicht
        // an den Spawn. Verletzungen heilt ein Rauswurf ebenfalls nicht.
        if (!inCombat && life.health >= MAX_HEALTH) return null;
        return {
          status: PlayerStatus.Alive,
          health: life.health,
          place: inCombat ? { state: player.state, yaw: player.yaw, pitch: player.pitch } : null,
          untilTick: tick + this.world.limits.reconnectHoldTicks,
        };
      }
    }
  }
}
