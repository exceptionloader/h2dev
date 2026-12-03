import {
  ACTION_OK,
  ActionError,
  ActionKind,
  ArrestKind,
  Button,
  EntityFlag,
  EventType,
  Faction,
  FeedKind,
  PlayerStatus,
  SelfFlag,
  TICK_RATE,
  type ActionCode,
  type ActionMessage,
  type CharacterState,
  type SelfState,
} from '@heatrush/protocol';
import { ROUND, inZone } from '@heatrush/sim';
import { sameTeam, type Player, type PlayerComponents } from '../world/player';
import type { World } from '../world/world';
import type {
  EntityView,
  HeatApi,
  HideSystem,
  InteractSystem,
  InterestSystem,
  LootApi,
  MovementApi,
  RoundApi,
  VehiclesApi,
} from './api';
import type { LeaveReason, System } from './system';

/** Lebenspunkte einer frischen Figur. */
export const MAX_HEALTH = 100;
/** Wartezeit nach dem Tod, bis die Aktion Respawn erlaubt ist (Prompt Kapitel 6: 60 Sekunden). */
export const RESPAWN_WAIT_TICKS = 60 * TICK_RATE;
/** So lange nach Ablauf der Wartezeit steigt der Server ohne Aktion selbst ein (M2.md 1.1). */
export const AUTO_RESPAWN_DELAY_TICKS = 10 * TICK_RATE;
/**
 * Spawn-Schutz (Prompt Kapitel 6, Schutzzonen): 8 Sekunden. Er gilt nur in einer Schutzzone, mit
 * Heat 0 und ohne Beute, und endet beim ersten Schuss, beim Aufheben von Beute und beim
 * Verlassen der Zone (endProtection).
 */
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
  /**
   * Nur bei Dead: Ab diesem Tick ist die Figur nicht mehr Teil der Welt. Bis dahin liegt sie
   * sichtbar am Ort ihres Todes (2 Sekunden), danach wird sie niemandem mehr übertragen.
   */
  vanishTick: number;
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
  [PlayerStatus.Alive]: [
    PlayerStatus.Dead,
    PlayerStatus.Stunned,
    PlayerStatus.Surrendering,
    PlayerStatus.Extracted,
  ],
  [PlayerStatus.Dead]: [],
  [PlayerStatus.Stunned]: [PlayerStatus.Alive, PlayerStatus.Cuffed, PlayerStatus.Dead],
  [PlayerStatus.Surrendering]: [PlayerStatus.Surrendered, PlayerStatus.Dead],
  [PlayerStatus.Surrendered]: [PlayerStatus.Cuffed],
  [PlayerStatus.Cuffed]: [PlayerStatus.Jailed],
  [PlayerStatus.Jailed]: [],
  // Seit M4: extraction setzt Extracted nach dem Commit der Buchung extract, nur aus Alive.
  // Hinaus führt nur respawn nach dem Wiedereinstieg (Respawn -> round.reenter -> Commit).
  [PlayerStatus.Extracted]: [],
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
  | {
      /** Extrahiert: Die Wartezeit bis zum Wiedereinstieg läuft weiter. */
      status: typeof PlayerStatus.Extracted;
      remainingTicks: number;
    }
);

/**
 * Leben, Status und Spawn (M2.md 3.2). Besitzt player.comp.life. Andere Systeme ändern den
 * Status nur über applyDamage, stun, setStatus, respawn und breakProtection.
 *
 * Seit M3 nimmt lifecycle Figuren aus der Welt, die niemand mehr sehen soll (movement.detach):
 * Tote 2 Sekunden nach dem Umfallen, Häftlinge sofort. Der Respawn stellt sie wieder hinein
 * (movement.attach) und jeder Beobachter bekommt sie komplett neu (Prompt 8.4 Regel 1 und 3).
 * Schaden und jeder Statuswechsel beenden ein Versteck und eine laufende Interaktion.
 */
export class LifecycleSystem implements System {
  readonly name = 'lifecycle';
  readonly actions = [ActionKind.Respawn] as const;
  private world!: World;
  private movement!: MovementApi;
  private interact!: InteractSystem;
  private hide!: HideSystem;
  private interest!: InterestSystem;
  private heat: HeatApi | undefined;
  private loot: LootApi | undefined;
  private round: RoundApi | undefined;
  private vehicles: VehiclesApi | undefined;
  private readonly spawnCount = { crew: 0, police: 0 };
  private readonly penalties = new Map<string, Penalty>();

  init(world: World): void {
    this.world = world;
    this.movement = world.system<MovementApi>('movement');
    this.interact = world.system<InteractSystem>('interact');
    this.hide = world.system<HideSystem>('hide');
    this.interest = world.system<InterestSystem>('interest');
    this.heat = world.findSystem<HeatApi>('heat');
    this.loot = world.findSystem<LootApi>('loot');
    this.round = world.findSystem<RoundApi>('round');
    this.vehicles = world.findSystem<VehiclesApi>('vehicles');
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
      vanishTick: 0,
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
        // Dieser Tod ist längst gemeldet: Am Spawn liegt keine Leiche, die jemand sehen könnte.
        life.vanishTick = tick;
        this.movement.detach(player, player.state);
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
      case PlayerStatus.Extracted:
        // Sonst wäre ein provozierter Rauswurf ein Wiedereinstieg ohne Wartezeit und ohne
        // Buchung (docs/design/M4.md 7, "Runde").
        this.enter(player, PlayerStatus.Extracted, penalty.remainingTicks);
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
    if (life.status === PlayerStatus.Extracted) {
      if (life.statusTicks > 0) return ActionError.TooEarly;
      // Wiedereinstieg nach einer Extraction: erst die Buchung enter, nach dem Commit ruft round
      // respawn. Ohne Runde (Werkzeuge, alte Tests) gibt es keinen Wiedereinstieg.
      if (!this.round || !this.round.reenter(player)) return ActionError.Unavailable;
      return ACTION_OK;
    }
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
          // Wer am Boden liegt, bleibt kurz sichtbar und ist dann nicht mehr Teil der Welt.
          else if (!player.detached && tick >= life.vanishTick) {
            this.movement.detach(player, player.state);
          }
          break;
        case PlayerStatus.Stunned:
          if (life.statusTicks === 0) this.enter(player, PlayerStatus.Alive, 0);
          break;
        case PlayerStatus.Jailed:
          if (life.statusTicks === 0) this.respawn(player);
          break;
        case PlayerStatus.Alive:
          if (life.protectedUntilTick > tick && !this.protectionHolds(player)) {
            this.endProtection(player);
          }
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

  writeEntity(_viewer: Player, target: Player, out: EntityView): void {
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

  /**
   * Spawn-Schutz aktiv: Die Figur nimmt keinen Schaden. Die Bedingungen (Zone, Heat 0, keine
   * Beute) prüft tick() vor engagement und combat und beendet den Schutz, sobald eine fehlt.
   */
  isProtected(player: Player): boolean {
    const life = player.comp.life;
    return life.status === PlayerStatus.Alive && this.world.tick < life.protectedUntilTick;
  }

  /** Steht die Figur in einer Schutzzone ihrer Seite? Ein Level ohne Zonen hat keine Bindung. */
  private protectionHolds(player: Player): boolean {
    if ((this.heat?.heatOf(player) ?? 0) >= 1) return false;
    if (this.loot !== undefined && this.loot.carried(player).items > 0) return false;
    const zones = this.world.level.safeZones;
    // Levels aus M2 und M3 ohne Schutzzonen: Der Schutz hängt dort nur an der Zeit wie in M2.
    if (zones === undefined || zones.length === 0) return true;
    for (const zone of zones) {
      if (zone.side === player.side && inZone(zone, player.state)) return true;
    }
    return false;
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
    // Schaden beendet ein Versteck und jede laufende Interaktion (Prompt 8.2 und 8.5).
    this.hide.forceLeave(target, 'damage');
    this.interact.cancel(target, 'damage');
    life.health -= applied;
    if (source) life.lastDamageFrom = source.id;
    life.lastDamageTick = this.world.tick;
    if (life.health > 0) return { applied, killed: false };
    this.enterDead(target, source, RESPAWN_WAIT_TICKS);
    // Ein K. o. eines Polizisten treibt die Fahndung nach dem Angreifer hoch (4.3).
    if (source && target.faction === Faction.Police) this.heat?.raise(source, 'policeKo');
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
      to: { kind: 'witnesses', of: [{ kind: 'player', id: target.id }] },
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

  /** Beendet den Spawn-Schutz sofort (beim Schießen). Gleich endProtection. */
  breakProtection(player: Player): void {
    this.endProtection(player);
  }

  /**
   * Beendet den Spawn-Schutz sofort: Schuss (combat), Aufheben von Beute (loot), Verlassen der
   * Zone, Heat (tick), seit M5 das Einsteigen in ein Fahrzeug (vehicles, Kapitel 6).
   */
  endProtection(player: Player): void {
    player.comp.life.protectedUntilTick = 0;
  }

  /**
   * Die Figur hat extrahiert (extraction nach dem Commit der Buchung extract): Sie verlässt die
   * Welt und darf nach ticks Ticks mit Respawn wieder einsteigen (über round.reenter). Gleich
   * setStatus(player, Extracted, ticks), nur aus Alive.
   */
  enterExtracted(player: Player, ticks: number = ROUND.reentryTicks): boolean {
    return this.setStatus(player, PlayerStatus.Extracted, ticks);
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
    // Niemand steigt sitzend neu ein: Der Sitz wird frei, bevor die Figur an den Spawn kommt.
    if (player.mount !== null) this.vehicles?.eject(player, 'leave');
    // Zurück in die Welt: Nur movement versetzt Figuren und hebt detached auf.
    this.movement.attach(
      player,
      world.sim.spawnStateFor(player.side, n),
      world.sim.spawnYawFor(player.side, n),
    );
    life.health = MAX_HEALTH;
    life.jailReason = 0;
    life.autoRespawnTick = 0;
    life.vanishTick = 0;
    life.lastDamageFrom = 0;
    life.lastDamageTick = Number.NEGATIVE_INFINITY;
    life.protectedUntilTick = tick + SPAWN_PROTECTION_TICKS;
    this.enter(player, PlayerStatus.Alive, 0);
    for (const system of world.systems) {
      if (system !== this) system.onRespawn?.(player);
    }
    // Jeder Beobachter bekommt die Figur komplett neu, kein Delta über den Sprung hinweg
    // (Prompt 8.4 Regel 3).
    this.interest.refresh(player);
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
    if (status !== PlayerStatus.Alive) {
      // Wer nicht mehr handlungsfähig ist, sitzt in keinem Versteck und öffnet nichts weiter.
      // In onJoin (wiederhergestellte Strafe) gibt es die Komponenten dafür noch nicht.
      const comp: Partial<PlayerComponents> = player.comp;
      if (comp.hide) {
        this.hide.forceLeave(player, status === PlayerStatus.Cuffed ? 'arrest' : 'damage');
      }
      if (comp.interact) this.interact.cancel(player, 'status');
    }
    // Zelle und Extraction nehmen die Figur aus der Stadt: Ihr Sitz wird vorher frei (M5 4.10).
    // In onJoin (wiederhergestellte Strafe) sitzt niemand.
    if (
      (status === PlayerStatus.Jailed || status === PlayerStatus.Extracted) &&
      player.mount !== null
    ) {
      this.vehicles?.eject(player, 'leave');
    }
    life.status = status;
    life.statusTicks = ticks;
    if (status !== PlayerStatus.Jailed && status !== PlayerStatus.Cuffed) life.jailReason = 0;
    player.frozen = status !== PlayerStatus.Alive;
    // In der Zelle ist die Figur nicht Teil der Welt: nicht treffbar, niemandem übertragen.
    // Wohin sie kommt, bestimmt arrest (moveToJail). Bis dahin bleibt sie, wo sie ist.
    if (status === PlayerStatus.Jailed) this.movement.detach(player, player.state);
    // Extrahiert: nicht mehr in der Stadt. extraction nimmt die Figur meist schon vorher heraus.
    if (status === PlayerStatus.Extracted) {
      life.protectedUntilTick = 0;
      if (!player.detached) this.movement.detach(player, player.state);
    }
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
    life.vanishTick = tick + this.world.limits.fog.deadVisibleTicks;
    this.enter(target, PlayerStatus.Dead, waitTicks);
    if (!announce) return;
    // K. o. im Fahrzeug (docs/design/M5.md 4.10): Die Figur kommt am Ausstiegspunkt heraus, den
    // vehicles sucht. Die Tasche liegt dann dort und nie im Fahrzeug.
    if (target.mount !== null) this.vehicles?.eject(target, 'knockout');
    // K. o.: Die Beute fällt als Tasche an den Ort des Umfallens (docs/design/M4.md 4.7).
    this.loot?.dropAll(target, 'knockout');
    this.world.emit({
      event: { type: EventType.Died, victim: target.id },
      to: { kind: 'witnesses', of: [{ kind: 'player', id: target.id }] },
    });
    this.feed(FeedKind.Knockout, source, target);
    this.world.telemetry.emit({
      type: 'death',
      tick,
      uid: target.uid,
      playerId: target.id,
      by: source?.id ?? 0,
    });
  }

  /**
   * Meldung an die Beteiligten und ihr Team (Prompt 8.2): Spielnamen, kein Ort, keine Entität.
   * Wer nicht beteiligt war, erfährt nichts. Ein Kill-Feed an alle wäre ein Radar ("wer lebt
   * noch, wer kämpft gerade") und verriete Namen von Fremden. actor = null: niemand (Sturz,
   * Verhaftung durch den Server).
   */
  feed(kind: FeedKind, actor: Player | null, subject: Player): void {
    const event = {
      type: EventType.Feed,
      kind,
      actor: actor?.name ?? '',
      subject: subject.name,
    } as const;
    for (const player of this.world.players.values()) {
      const involved =
        player === subject ||
        player === actor ||
        sameTeam(player, subject) ||
        (actor !== null && sameTeam(player, actor));
      if (involved) this.world.emit({ event, to: { kind: 'player', id: player.id } });
    }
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
    const wanted = this.heat;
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
      case PlayerStatus.Extracted:
        // Wer extrahiert hat, ist nicht in der Stadt. Die Wartezeit bis zum Wiedereinstieg
        // bleibt aber, sonst wäre ein Rauswurf ein Wiedereinstieg ohne Wartezeit.
        if (life.statusTicks === 0) return null;
        return {
          status: PlayerStatus.Extracted,
          remainingTicks: life.statusTicks,
          untilTick: tick + this.world.limits.reconnectHoldTicks,
        };
    }
  }
}
