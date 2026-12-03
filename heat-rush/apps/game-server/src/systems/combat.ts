import type { ShotRecord, ShotSink, ViewAngles } from '@heatrush/anticheat';
import type { Side } from '@heatrush/content';
import {
  Activity,
  Button,
  EventType,
  Faction,
  PlayerStatus,
  SelfFlag,
  ShotImpact,
  SoundKind,
  TICK_RATE,
  VIEW_DELAY_UNITS_PER_TICK,
  type SelfState,
  type ShotEvent,
} from '@heatrush/protocol';
import {
  CAMERA,
  MAX_BURST,
  MAX_WEAPON_RANGE,
  applyAngles,
  cameraPosition,
  chestPosition,
  damageAt,
  deviate,
  muzzlePosition,
  nextBurst,
  rayVsCharacter,
  recoilOffset,
  spreadAngle,
  viewDirection,
  weaponInSlot,
  type HitZone,
  type Vec3,
  type WeaponDef,
} from '@heatrush/sim';
import type { OutgoingEvent } from '../net/events';
import type {
  BountyApi,
  DamageRule,
  EntityView,
  InteractSystem,
  InterestSystem,
  SoundSystem,
} from './api';
import { sameTeam, type Player } from '../world/player';
import type { World } from '../world/world';
import type { EngagementSystem } from './engagement';
import { PoseHistory, type Pose } from './history';
import type { LifecycleSystem } from './lifecycle';
import type { LeaveReason, System } from './system';
import type { HeatSystem } from './heat';

/** Interpolationsverzögerung der Clients: 100 ms (Prompt 9). */
export const VIEW_INTERPOLATION_TICKS = 3;
/**
 * So weit darf der gemeldete Sicht-Tick vom Server-Wert abweichen (Prompt 8.3). Was weiter
 * abweicht, wird auf diese Grenze geklemmt.
 */
export const VIEW_TOLERANCE_TICKS = 1;
/**
 * Harte Grenze der Rückspulzeit: 12 Ticks (400 ms) = 200 ms RTT + 100 ms Interpolation +
 * 2 Ticks Eingabe-Puffer + 1 Tick Rundung (Prompt 8.3). Wer mehr Latenz hat, muss vorhalten.
 */
export const MAX_REWIND_TICKS = 12;
/**
 * Waffe ziehen nach einem Slot-Wechsel. So lang wie die längste Erholzeit einer Waffe, die
 * einen Feuerstoß aufbaut (Pistole): Ein Wechsel hin und zurück setzt den Rückstoß also nie
 * schneller zurück als einfaches Warten, und er verkürzt nie die Abklingzeit der Waffe davor.
 */
export const DRAW_TICKS = 12;
/** So viele Blickwinkel vor dem Schuss stehen im Schuss-Datensatz (ShotRecord). */
export const ANGLE_HISTORY = 8;

/** Mittelpunkt und Radius einer Kugel, die alle Trefferzonen bei jeder Drehung enthält. */
const BODY_CENTER_Y = 0.9;
const BODY_RADIUS = 1;
/** Kürzer ist keine Richtung (Zielpunkt liegt auf der Mündung). */
const MIN_AIM_LENGTH = 1e-6;
/** Obergrenze des Zählers, damit er nie überläuft. Jede Erholzeit ist viel kürzer. */
const MAX_TICKS_SINCE_SHOT = 1 << 20;
/** Obergrenze der Umlaufzeit im Schuss-Datensatz (Millisekunden). */
const MAX_RECORDED_RTT_MS = 0xffff;
/**
 * Status ohne Körper: Kugeln fliegen durch. Ergebene und Gefesselte "blockieren niemanden"
 * (Prompt Kapitel 6). Sonst wäre ein ergebener Räuber, den die Polizei nicht verletzen darf, ein
 * Kugelschild für seine Crew.
 */
const NO_BODY: ReadonlySet<PlayerStatus> = new Set([
  PlayerStatus.Dead,
  PlayerStatus.Surrendered,
  PlayerStatus.Cuffed,
  PlayerStatus.Jailed,
]);
/** Protokoll-Einheiten pro Bogenmaß (65536 = 2π). */
const UNITS_PER_RADIAN = 32768 / Math.PI;

/** Munition eines Slots. */
export interface SlotAmmo {
  /** Patronen im Magazin. */
  ammo: number;
  /** Patronen außerhalb des Magazins. */
  reserve: number;
}

export interface CombatState {
  /** Munition pro Slot der eigenen Ladung (Index = Slot aus LOADOUTS). */
  slots: SlotAmmo[];
  /** Aktiver Slot. Liegt immer in der Ladung: Ein Wunsch außerhalb wird nicht übernommen. */
  slot: number;
  /** Ticks bis zum nächsten möglichen Schuss (Feuerrate, Waffe ziehen). */
  cooldownTicks: number;
  /** Verbleibende Ticks des Nachladens, 0 = lädt nicht. */
  reloadTicks: number;
  /** Schüsse im laufenden Feuerstoß (bestimmt Rückstoß und Streuung des nächsten Schusses). */
  burst: number;
  ticksSinceShot: number;
  /**
   * Fire ist seit dem letzten Schuss ununterbrochen gedrückt. Halbautomatische Waffen schießen
   * erst wieder nach dem Loslassen: ein Tastendruck, höchstens ein Schuss.
   */
  fireHeld: boolean;
  /** Blickwinkel der letzten Ticks aus der Eingabe (Ring), ältester bei recentNext. */
  readonly recentYaw: Uint16Array;
  readonly recentPitch: Int16Array;
  recentCount: number;
  recentNext: number;
  /** Abgegebene Schüsse seit dem Einstieg. */
  shotsFired: number;
  /**
   * Schüsse, bei denen der gemeldete Sicht-Tick mehr als 1 Tick älter war als der Server-Wert
   * (die Richtung, in der Backtracking liegt). Kein Einzel-Flag, ein schwaches Signal für M7
   * (Prompt 8.3).
   */
  viewTickBacktracks: number;
  /**
   * Schüsse, bei denen der gemeldete Sicht-Tick mehr als 1 Tick neuer war als der Server-Wert.
   * Das passiert ehrlichen Clients auf unruhiger Leitung und bringt keinem Cheat etwas. Getrennt
   * gezählt, damit es das Signal oben nicht füllt.
   */
  viewTickAhead: number;
}

/**
 * Was von einer Figur bleibt, die wegen eines Verstoßes entfernt wurde: Munition und der Stand
 * der Waffe. Zeiten stehen als absolute Ticks da. Sie laufen weiter, während die Figur fehlt,
 * aber eine Neuanmeldung setzt sie nicht zurück.
 */
interface CarriedWeapons {
  side: Side;
  slots: SlotAmmo[];
  slot: number;
  /** Ab diesem Tick darf die Waffe wieder schießen. */
  readyAtTick: number;
  /** In diesem Tick ist das Nachladen fertig, 0 = lud nicht nach. */
  reloadEndTick: number;
  burst: number;
  lastShotTick: number;
  /** Danach verfällt der Eintrag. */
  untilTick: number;
}

declare module '../world/player' {
  interface PlayerComponents {
    combat: CombatState;
  }
}

/**
 * Was ein Treffer nach den Einsatzregeln bewirken darf (vom Server erzwungen).
 * - none: kein Schaden, keine Betäubung (eigenes Team, Polizei gegen Heat 0, Schutzzone, ...)
 * - damage: Lebenspunkte abziehen
 * - stun: betäuben (Taser)
 */
export type HitEffect = 'none' | 'damage' | 'stun';

/**
 * Wirkung einer Waffe unter der Regel aus engagement.mayDamage (docs/design/M4.md 4.9):
 * "nonlethal" lässt nur den Taser wirken. Ob das Ziel gerade Schaden nehmen kann, prüft danach
 * zusätzlich lifecycle.
 */
export function hitEffect(weapon: WeaponDef, rule: DamageRule): HitEffect {
  if (rule === 'none') return 'none';
  if (weapon.lethal && rule !== 'full') return 'none';
  return weapon.stunTicks > 0 ? 'stun' : 'damage';
}

/** Eine Figur, zurückgespult auf den Sicht-Tick des Schützen. */
interface Body extends Pose {
  player: Player;
}

/** Ein Strahl eines Schusses (Schrot: mehrere). */
interface Pellet {
  ex: number;
  ey: number;
  ez: number;
  /** Richtung des Strahls (für die Richtung im Damage-Ereignis). */
  dx: number;
  dy: number;
  dz: number;
  impact: ShotImpact;
  target: Player | null;
  zone: HitZone | 0;
  /** Mündung bis Einschlag in Metern, 0 ohne Einschlag. */
  distance: number;
  /**
   * Wo der Strahl ohne die getroffene Figur geendet hätte: Einschlag in der Welt dahinter oder
   * das Ende der Reichweite. Das ist der Endpunkt für alle, denen das Opfer nicht übertragen
   * wird. Ohne getroffene Figur gleich dem echten Endpunkt.
   */
  wx: number;
  wy: number;
  wz: number;
  worldImpact: ShotImpact;
}

/** Ein Schuss dieses Ticks, berechnet gegen die zurückgespulte Welt, noch ohne Wirkung. */
interface ShotPlan {
  shooter: Player;
  weapon: WeaponDef;
  /** Feuerstoß-Zähler vor dem Schuss. */
  burst: number;
  viewTick: number;
  reportedViewTick: number;
  /** Blickwinkel der Ticks vor dem Schuss, ältester zuerst. */
  previousAngles: ViewAngles[];
  muzzle: Vec3;
  pellets: Pellet[];
}

/** Sammelt die Wirkung eines Schusses auf ein Ziel (Schrot: mehrere Kugeln). */
interface TargetHits {
  target: Player;
  damage: number;
  zone: HitZone;
  pellet: Pellet;
}

/** Verwirft Schuss-Datensätze (Standard, bis der Server eine Senke einträgt). */
const DISCARD_SHOTS: ShotSink = { record: () => undefined };

export interface CombatOptions {
  /** Senke für Schuss-Datensätze (packages/anticheat). Standard: verwerfen. */
  shots?: ShotSink;
}

/**
 * Kampf (M2.md 3.4, Prompt 8.3). Besitzt player.comp.combat und die Positions-Historie aller
 * Figuren. Der Client sendet nur Tasten, Blickrichtung, Slot und seine Bestätigung. Feuerrate,
 * Munition, Nachladen, Rückstoß, Streuung, Sicht-Tick, Treffer und Schaden bestimmt nur der
 * Server.
 *
 * Ablauf pro Tick: Historie festhalten, dann für jede Figur Waffe, Nachladen und Schuss
 * berechnen (gegen die zurückgespulte Welt), dann erst die Wirkung aller Schüsse anwenden. So
 * entscheidet nicht die Reihenfolge der Spieler, wer in einem gleichzeitigen Schusswechsel
 * zuerst trifft: Beide Schüsse fallen.
 */
export class CombatSystem implements System {
  readonly name = 'combat';
  /** Hitbox-Historie über 15 Ticks (Prompt 8.3). */
  readonly history = new PoseHistory();
  /** Zu alt gemeldete Sicht-Ticks aller Spieler (siehe CombatState.viewTickBacktracks). */
  viewTickBacktracks = 0;
  /** Zu neu gemeldete Sicht-Ticks aller Spieler (siehe CombatState.viewTickAhead). */
  viewTickAhead = 0;
  private world!: World;
  private lifecycle!: LifecycleSystem;
  private wanted!: HeatSystem;
  private interact!: InteractSystem;
  private interest!: InterestSystem;
  private engagement!: EngagementSystem;
  private sound: SoundSystem | undefined;
  private bounty: BountyApi | undefined;
  private shotSink: ShotSink;
  /**
   * Munition und Stand der Waffe von Figuren, die wegen eines Verstoßes entfernt wurden, nach
   * Konto. Sonst wäre ein provozierter Rauswurf mit sofortiger Neuanmeldung ein Nachladen ohne
   * Wartezeit und setzte Abklingzeit und Feuerstoß zurück (höhere Feuerrate, kein Rückstoß).
   */
  private readonly carried = new Map<string, CarriedWeapons>();
  private readonly plans: ShotPlan[] = [];
  /** Shot-Ereignisse für Zeugen, gesendet nach allen persönlichen Ereignissen des Ticks. */
  private readonly witnessShots: OutgoingEvent[] = [];
  private readonly bodies: Body[] = [];
  private bodyCount = 0;
  private readonly rayOrigin = { x: 0, y: 0, z: 0 };
  private readonly rayDir = { x: 0, y: 0, z: 0 };
  private readonly carrierPose: Pose = { x: 0, y: 0, z: 0, yaw: 0 };

  constructor(options: CombatOptions = {}) {
    this.shotSink = options.shots ?? DISCARD_SHOTS;
  }

  /** Tauscht die Senke für Schuss-Datensätze (Server-Start, Tests). */
  setShotSink(sink: ShotSink): void {
    this.shotSink = sink;
  }

  init(world: World): void {
    this.world = world;
    this.lifecycle = world.system<LifecycleSystem>('lifecycle');
    this.wanted = world.system<HeatSystem>('heat');
    this.interact = world.system<InteractSystem>('interact');
    this.interest = world.system<InterestSystem>('interest');
    this.engagement = world.system<EngagementSystem>('engagement');
    this.sound = world.findSystem<SoundSystem>('sound');
    this.bounty = world.findSystem<BountyApi>('bounty');
  }

  onJoin(player: Player, resumed: boolean): void {
    if (resumed) return;
    player.comp.combat = {
      slots: fullAmmo(player),
      slot: 0,
      cooldownTicks: 0,
      reloadTicks: 0,
      burst: 0,
      ticksSinceShot: MAX_TICKS_SINCE_SHOT,
      fireHeld: false,
      recentYaw: new Uint16Array(ANGLE_HISTORY),
      recentPitch: new Int16Array(ANGLE_HISTORY),
      recentCount: 0,
      recentNext: 0,
      shotsFired: 0,
      viewTickBacktracks: 0,
      viewTickAhead: 0,
    };
    const carried = this.carried.get(player.uid);
    if (!carried) return;
    this.carried.delete(player.uid);
    const tick = this.world.tick;
    if (carried.untilTick <= tick) return;
    const combat = player.comp.combat;
    carried.slots.forEach((saved, i) => {
      const slot = combat.slots[i];
      if (!slot) return;
      slot.ammo = Math.min(slot.ammo, saved.ammo);
      slot.reserve = Math.min(slot.reserve, saved.reserve);
    });
    // Die Abklingzeit gilt in jedem Fall weiter. Wechselt die erste Eingabe den Slot, bleibt
    // der größere Wert aus ihr und der Zeit zum Ziehen (siehe updatePlayer).
    combat.cooldownTicks = Math.max(0, carried.readyAtTick - tick);
    // Slot, Feuerstoß und Nachladen gehören zur Ladung einer Seite. Wer mit einem Ticket der
    // anderen Seite zurückkommt, beginnt damit neu.
    if (carried.side !== player.side || !weaponInSlot(player.side, carried.slot)) return;
    combat.slot = carried.slot;
    combat.ticksSinceShot = Math.min(MAX_TICKS_SINCE_SHOT, tick - carried.lastShotTick);
    combat.burst = nextBurst(this.weaponOf(player), carried.burst, combat.ticksSinceShot, false);
    // Ein laufendes Nachladen endet zur selben Zeit wie ohne Rauswurf, frühestens im nächsten
    // Tick: Die Patronen wandern nur auf dem normalen Weg ins Magazin.
    if (carried.reloadEndTick > 0) combat.reloadTicks = Math.max(1, carried.reloadEndTick - tick);
  }

  onLeave(player: Player, reason: LeaveReason): void {
    this.history.forget(player.id);
    if (reason !== 'kicked') return;
    const combat = player.comp.combat;
    const tick = this.world.tick;
    this.carried.set(player.uid, {
      side: player.side,
      slots: combat.slots.map((slot) => ({ ...slot })),
      slot: combat.slot,
      readyAtTick: tick + combat.cooldownTicks,
      reloadEndTick: combat.reloadTicks > 0 ? tick + combat.reloadTicks : 0,
      burst: combat.burst,
      lastShotTick: tick - combat.ticksSinceShot,
      untilTick: tick + this.world.limits.reconnectHoldTicks,
    });
  }

  /** Nach Tod und Zelle: volle Munition, kein Feuerstoß, kein Nachladen. */
  onRespawn(player: Player): void {
    const combat = player.comp.combat;
    this.refill(player);
    combat.cooldownTicks = 0;
    combat.reloadTicks = 0;
    combat.burst = 0;
    combat.ticksSinceShot = MAX_TICKS_SINCE_SHOT;
  }

  tick(tick: number): void {
    const world = this.world;
    // 1. Historie: die Posen dieses Ticks, wie sie gleich im Snapshot stehen. Den Stand der
    // Einsatzregeln vor allen Schüssen dieses Ticks hält engagement (läuft direkt davor).
    for (const player of world.players.values()) {
      // Wer nicht Teil der Welt ist (Versteck, Zelle), hat keinen Körper: Auch ein
      // zurückgespulter Schuss trifft ihn für diese Ticks nicht.
      const present = !player.detached && !NO_BODY.has(player.comp.life.status);
      this.history.record(tick, player.id, player.state, player.yaw, present);
    }
    // 2. Waffen und Schüsse, noch ohne Wirkung.
    const plans = this.plans;
    plans.length = 0;
    for (const player of world.players.values()) {
      const plan = this.updatePlayer(player, tick);
      if (plan) plans.push(plan);
    }
    // 3. Wirkung aller Schüsse dieses Ticks.
    for (const plan of plans) this.resolve(plan, tick);
    plans.length = 0;
    // Pro Client gehen höchstens 32 Ereignisse raus, ältere zuerst. Fremde Schüsse kommen
    // deshalb zuletzt: In einem großen Gefecht verfällt eher eine fremde Schuss-Spur als der
    // eigene Treffer, der eigene Schaden oder ein Tod.
    for (const event of this.witnessShots) world.emit(event);
    this.witnessShots.length = 0;
    if (this.carried.size > 0 && tick % TICK_RATE === 0) {
      for (const [uid, entry] of this.carried) {
        if (entry.untilTick <= tick) this.carried.delete(uid);
      }
    }
  }

  writeSelf(player: Player, out: SelfState): void {
    const combat = player.comp.combat;
    const slot = combat.slots[combat.slot];
    out.slot = combat.slot;
    out.ammo = slot?.ammo ?? 0;
    out.reserve = Math.min(0xffff, slot?.reserve ?? 0);
    out.burst = Math.min(MAX_BURST, combat.burst);
    if (combat.reloadTicks > 0) out.flags |= SelfFlag.Reloading;
  }

  writeEntity(_viewer: Player, target: Player, out: EntityView): void {
    const combat = target.comp.combat;
    // Andere sehen die Waffe, die der Server führt, nicht den Wunsch aus der Eingabe.
    out.weapon = weaponInSlot(target.side, combat.slot)?.id ?? 0;
    // Nachladen sieht man der Figur an. Munition und Magazin stehen nie im Datensatz.
    if (combat.reloadTicks > 0) {
      out.activity = Activity.Reload;
      out.activityTicks = combat.reloadTicks;
    }
  }

  // -------------------------------------------------------------------------
  // Abfragen und Änderungen für andere Systeme
  // -------------------------------------------------------------------------

  /** Die Waffe im aktiven Slot. */
  weaponOf(player: Player): WeaponDef {
    const weapon = weaponInSlot(player.side, player.comp.combat.slot);
    if (!weapon) throw new Error(`Slot ${player.comp.combat.slot} ohne Waffe`);
    return weapon;
  }

  isReloading(player: Player): boolean {
    return player.comp.combat.reloadTicks > 0;
  }

  /** Volle Munition in allen Slots (Respawn, später Ausrüsten zwischen den Einsätzen). */
  refill(player: Player): void {
    const full = fullAmmo(player);
    const slots = player.comp.combat.slots;
    full.forEach((slot, i) => {
      slots[i] = slot;
    });
    slots.length = full.length;
  }

  // -------------------------------------------------------------------------
  // Pro Figur und Tick
  // -------------------------------------------------------------------------

  private updatePlayer(player: Player, tick: number): ShotPlan | null {
    const combat = player.comp.combat;
    const input = player.input;
    const fire = (input.buttons & Button.Fire) !== 0;
    if (combat.cooldownTicks > 0) combat.cooldownTicks--;
    if (combat.ticksSinceShot < MAX_TICKS_SINCE_SHOT) combat.ticksSinceShot++;
    let weapon = this.weaponOf(player);
    combat.burst = nextBurst(weapon, combat.burst, combat.ticksSinceShot, false);
    let plan: ShotPlan | null = null;

    if (player.comp.life.status === PlayerStatus.Alive) {
      // 1. Slot-Wechsel. Nur Slots der eigenen Ladung, alles andere bleibt ein Wunsch.
      if (input.slot !== combat.slot) {
        const next = weaponInSlot(player.side, input.slot);
        if (next) {
          combat.slot = input.slot;
          combat.reloadTicks = 0;
          combat.cooldownTicks = Math.max(combat.cooldownTicks, DRAW_TICKS);
          combat.burst = 0;
          weapon = next;
        }
      }
      const ammo = combat.slots[combat.slot]!;
      // 2. Nachladen.
      if (combat.reloadTicks > 0) {
        combat.reloadTicks--;
        if (combat.reloadTicks === 0) {
          const moved = Math.min(weapon.magazine - ammo.ammo, ammo.reserve);
          ammo.ammo += moved;
          ammo.reserve -= moved;
        }
      } else if (
        (input.buttons & Button.Reload) !== 0 &&
        ammo.ammo < weapon.magazine &&
        ammo.reserve > 0
      ) {
        combat.reloadTicks = weapon.reloadTicks;
      }
      // 3. Schuss. Wer nicht wirken darf (Versteck, beim Verlassen, ohne gültige Position),
      // dessen Abzug verfällt: Wer nicht übertragen wird, schießt nicht (Prompt 8.4 Regel 1).
      const trigger =
        fire && (weapon.automatic || !combat.fireHeld) && this.interact.canAct(player);
      if (trigger && combat.reloadTicks === 0 && combat.cooldownTicks === 0) {
        if (ammo.ammo > 0) {
          plan = this.fire(player, weapon, tick);
          ammo.ammo--;
        } else if (ammo.reserve > 0) {
          // Leeres Magazin: Der Abzug lädt nach, statt nichts zu tun.
          combat.reloadTicks = weapon.reloadTicks;
        }
      }
    } else {
      // Tot, betäubt, ergeben, gefesselt, in der Zelle: keine Waffe, kein Nachladen.
      combat.reloadTicks = 0;
    }
    if (!fire) combat.fireHeld = false;
    this.rememberAngles(combat, input.yaw, input.pitch);
    return plan;
  }

  private rememberAngles(combat: CombatState, yaw: number, pitch: number): void {
    combat.recentYaw[combat.recentNext] = yaw;
    combat.recentPitch[combat.recentNext] = pitch;
    combat.recentNext = (combat.recentNext + 1) % ANGLE_HISTORY;
    if (combat.recentCount < ANGLE_HISTORY) combat.recentCount++;
  }

  private previousAngles(combat: CombatState): ViewAngles[] {
    const angles: ViewAngles[] = [];
    const start = (combat.recentNext - combat.recentCount + ANGLE_HISTORY) % ANGLE_HISTORY;
    for (let i = 0; i < combat.recentCount; i++) {
      const index = (start + i) % ANGLE_HISTORY;
      angles.push({ yaw: combat.recentYaw[index]!, pitch: combat.recentPitch[index]! });
    }
    return angles;
  }

  /**
   * Sicht-Tick (Prompt 8.3): Server-Wert = bestätigter Snapshot − 3 Ticks. Der gemeldete Wert
   * gilt bis 1 Tick daneben. Weicht er weiter ab, wird er auf diese Grenze geklemmt, nicht durch
   * den Server-Wert ersetzt: Ein Cheat gewinnt damit nichts, denn jeden Wert im Fenster darf er
   * ohnehin melden. Ein ehrlicher Client, der andere auf unruhiger Leitung kurz mit weniger
   * Verzögerung darstellt, trifft so aber weiter, was er sieht. Nie älter als tick − 12, nie
   * neuer als der laufende Tick.
   *
   * input.ackTick ist die höchste Bestätigung der Verbindung bis zu diesem Frame (shard.ts): Ein
   * Client kann sie nicht für einen einzelnen Schuss zurückdrehen.
   */
  private viewTickOf(player: Player, tick: number): { used: number; reported: number } {
    const input = player.input;
    const serverView = input.ackTick - VIEW_INTERPOLATION_TICKS;
    const reported = input.ackTick - input.viewDelay / VIEW_DELAY_UNITS_PER_TICK;
    const oldest = serverView - VIEW_TOLERANCE_TICKS;
    const newest = serverView + VIEW_TOLERANCE_TICKS;
    let used = reported;
    if (reported < oldest) {
      // Älter als erlaubt: die Richtung, in der Backtracking liegt. Nur das ist ein Signal.
      used = oldest;
      player.comp.combat.viewTickBacktracks++;
      this.viewTickBacktracks++;
    } else if (reported > newest) {
      used = newest;
      player.comp.combat.viewTickAhead++;
      this.viewTickAhead++;
    }
    used = Math.min(tick, Math.max(tick - MAX_REWIND_TICKS, used, 0));
    return { used, reported };
  }

  /** Berechnet einen Schuss gegen die zurückgespulte Welt. Wirkung erst in resolve(). */
  private fire(shooter: Player, weapon: WeaponDef, tick: number): ShotPlan {
    const combat = shooter.comp.combat;
    const world = this.world;
    const sim = world.sim;
    const input = shooter.input;
    const burst = combat.burst;
    combat.burst = nextBurst(weapon, burst, combat.ticksSinceShot, true);
    combat.ticksSinceShot = 0;
    combat.cooldownTicks = weapon.fireIntervalTicks;
    combat.fireHeld = true;
    combat.shotsFired++;
    // Wer schießt, verliert den Spawn-Schutz und gilt als "hat geschossen" (Heat).
    this.lifecycle.breakProtection(shooter);
    this.wanted.onShot(shooter, weapon.lethal);
    // Ein Schuss ist eine Wirkung: Danach gibt es 3 Sekunden lang kein Versteck, und eine
    // laufende Interaktion endet (Prompt 8.4 Regel 1, 8.5).
    this.interact.markEffect(shooter);
    // Wer den Schützen nicht übertragen bekommt, hört ihn nur: als Richtung, nie als Ort.
    this.sound?.noise(shooter, weapon.stunTicks > 0 ? SoundKind.Taser : SoundKind.Shot);

    const view = this.viewTickOf(shooter, tick);
    // Dieselben Figuren für den Zielstrahl der Kamera und für jede Kugel: Sonst bliebe der
    // Zielpunkt auf einer durchlässigen Figur liegen und die Kugel flöge am Ziel dahinter vorbei.
    this.collectBodies(shooter, weapon, view.used);

    // Zielpunkt: Strahl von der Kamera, die der Server selbst rechnet, durch das Fadenkreuz.
    // Der Rückstoß ist Teil des Schusses und verschiebt Kamera und Fadenkreuz.
    const recoil = recoilOffset(weapon, burst);
    const aim = applyAngles(input.yaw, input.pitch, recoil.yaw, recoil.pitch);
    const aiming = (input.buttons & Button.Aim) !== 0;
    const feet = shooter.state;
    const camera = cameraPosition(sim, feet, aim.yaw, aim.pitch, aiming);
    const look = viewDirection(aim.yaw, aim.pitch);
    // Was näher an der Kamera liegt als die eigene Figur, zählt nicht.
    const skip = Math.max(
      0,
      (feet.x - camera.x) * look.x +
        (feet.y + CAMERA.pivotHeight - camera.y) * look.y +
        (feet.z - camera.z) * look.z,
    );
    const sx = camera.x + look.x * skip;
    const sy = camera.y + look.y * skip;
    const sz = camera.z + look.z * skip;
    const wall = sim.raycast(sx, sy, sz, look.x, look.y, look.z, MAX_WEAPON_RANGE);
    let aimDistance = wall ? wall.distance : MAX_WEAPON_RANGE;
    const aimBody = this.nearestBody(sx, sy, sz, look.x, look.y, look.z, aimDistance);
    if (aimBody) aimDistance = aimBody.distance;
    const aimX = sx + look.x * aimDistance;
    const aimY = sy + look.y * aimDistance;
    const aimZ = sz + look.z * aimDistance;

    const muzzle = muzzlePosition(feet, shooter.yaw);
    const plan: ShotPlan = {
      shooter,
      weapon,
      burst,
      viewTick: view.used,
      reportedViewTick: view.reported,
      // Der Blickwinkel dieses Ticks kommt erst nach dem Schuss in den Ring.
      previousAngles: this.previousAngles(combat),
      muzzle,
      pellets: [],
    };

    // Liegt zwischen Brust und Mündung Geometrie (Figur steht an der Wand), trifft der Schuss
    // diese Wand. So steckt niemand die Mündung durch eine Wand.
    const chest = chestPosition(feet);
    const cx = muzzle.x - chest.x;
    const cy = muzzle.y - chest.y;
    const cz = muzzle.z - chest.z;
    const reach = Math.sqrt(cx * cx + cy * cy + cz * cz);
    const blocked = sim.raycast(chest.x, chest.y, chest.z, cx, cy, cz, reach);
    if (blocked) {
      const t = blocked.distance / reach;
      plan.pellets.push({
        ex: chest.x + cx * t,
        ey: chest.y + cy * t,
        ez: chest.z + cz * t,
        dx: cx / reach,
        dy: cy / reach,
        dz: cz / reach,
        impact: ShotImpact.World,
        target: null,
        zone: 0,
        distance: 0,
        wx: chest.x + cx * t,
        wy: chest.y + cy * t,
        wz: chest.z + cz * t,
        worldImpact: ShotImpact.World,
      });
      return plan;
    }

    // Schuss von der Mündung zum Zielpunkt, je Strahl um die geheime Streuung verdreht.
    let ax = aimX - muzzle.x;
    let ay = aimY - muzzle.y;
    let az = aimZ - muzzle.z;
    if (ax * ax + ay * ay + az * az < MIN_AIM_LENGTH * MIN_AIM_LENGTH) {
      ax = look.x;
      ay = look.y;
      az = look.z;
    }
    const spread = spreadAngle(weapon, burst);
    const range = weapon.range;
    for (let i = 0; i < weapon.pellets; i++) {
      // Zwei Zahlen aus dem Server-Zufall. Kein Client kennt sie vor dem Schuss.
      const dir = deviate(
        { x: ax, y: ay, z: az },
        spread,
        world.random.next(),
        world.random.next(),
      );
      const hit = sim.raycast(muzzle.x, muzzle.y, muzzle.z, dir.x, dir.y, dir.z, range);
      const worldDistance = hit ? hit.distance : range;
      const worldImpact: ShotImpact = hit ? ShotImpact.World : ShotImpact.None;
      let distance = worldDistance;
      let impact: ShotImpact = worldImpact;
      let target: Player | null = null;
      let zone: HitZone | 0 = 0;
      const body = this.nearestBody(muzzle.x, muzzle.y, muzzle.z, dir.x, dir.y, dir.z, distance);
      if (body) {
        distance = body.distance;
        impact = ShotImpact.Character;
        target = body.player;
        zone = body.zone;
      }
      plan.pellets.push({
        ex: muzzle.x + dir.x * distance,
        ey: muzzle.y + dir.y * distance,
        ez: muzzle.z + dir.z * distance,
        dx: dir.x,
        dy: dir.y,
        dz: dir.z,
        impact,
        target,
        zone,
        distance: impact === ShotImpact.None ? 0 : distance,
        wx: muzzle.x + dir.x * worldDistance,
        wy: muzzle.y + dir.y * worldDistance,
        wz: muzzle.z + dir.z * worldDistance,
        worldImpact,
      });
    }
    return plan;
  }

  /**
   * Alle anderen Figuren, die diesem Schuss im Weg stehen können, zurückgespult auf viewTick.
   *
   * Ein Schuss fliegt durch Räuber anderer Teams, denen er nach den Einsatzregeln nichts tun
   * darf (Polizei gegen Heat 0, Räuber gegen Räuber ohne heiße Ware, Spawn-Schutz, Buchung der
   * Extraction). Sonst wäre ein solcher Räuber ein unverwundbarer Schild für einen Gesuchten oder
   * einen Träger (Prompt Kapitel 6: "damit Heat 0 kein Schutzschild wird"). Das eigene Team und
   * Polizisten fangen Kugeln weiter ab. Die Regel gilt mit dem Stand vom Beginn des Ticks
   * (engagement), so hängt sie nicht an der Reihenfolge der Schützen.
   */
  private collectBodies(shooter: Player, weapon: WeaponDef, viewTick: number): void {
    let count = 0;
    for (const other of this.world.players.values()) {
      if (other === shooter) continue;
      // Wer jetzt nicht Teil der Welt ist (Versteck, Zelle, tot), ist nicht treffbar, auch nicht
      // an der Stelle, an der ihn der Schütze vor ein paar Ticks noch sah.
      if (other.detached) continue;
      if (other.faction === Faction.Crew && !sameTeam(shooter, other)) {
        const rule = this.engagement.mayDamage(shooter, other, weapon.id);
        if (hitEffect(weapon, rule) === 'none') continue;
      }
      let body = this.bodies[count];
      if (!body) {
        body = { player: other, x: 0, y: 0, z: 0, yaw: 0 };
        this.bodies[count] = body;
      }
      if (!this.history.sample(other.id, viewTick, body)) continue;
      body.player = other;
      count++;
    }
    this.bodyCount = count;
  }

  /** Nächste zurückgespulte Figur auf dem Strahl bis maxDistance (einschließlich). */
  private nearestBody(
    ox: number,
    oy: number,
    oz: number,
    dx: number,
    dy: number,
    dz: number,
    maxDistance: number,
  ): { player: Player; zone: HitZone; distance: number } | null {
    const origin = this.rayOrigin;
    origin.x = ox;
    origin.y = oy;
    origin.z = oz;
    const dir = this.rayDir;
    dir.x = dx;
    dir.y = dy;
    dir.z = dz;
    let best: { player: Player; zone: HitZone; distance: number } | null = null;
    let limit = maxDistance;
    for (let i = 0; i < this.bodyCount; i++) {
      const body = this.bodies[i]!;
      // Grobprüfung: Liegt die Kugel um die Figur weiter von der Strecke weg, trifft nichts.
      const px = body.x - ox;
      const py = body.y + BODY_CENTER_Y - oy;
      const pz = body.z - oz;
      const t = Math.max(0, Math.min(limit, px * dx + py * dy + pz * dz));
      const qx = px - dx * t;
      const qy = py - dy * t;
      const qz = pz - dz * t;
      if (qx * qx + qy * qy + qz * qz > BODY_RADIUS * BODY_RADIUS) continue;
      const hit = rayVsCharacter(origin, dir, body, body.yaw, limit);
      if (!hit || (best !== null && hit.distance >= limit)) continue;
      best = { player: body.player, zone: hit.zone, distance: hit.distance };
      limit = hit.distance;
    }
    return best;
  }

  // -------------------------------------------------------------------------
  // Wirkung
  // -------------------------------------------------------------------------

  private resolve(plan: ShotPlan, tick: number): void {
    const { shooter, weapon, muzzle } = plan;
    const world = this.world;

    // Ereignis Shot: an den Schützen jeder Strahl mit seinem echten Einschlag, an die Zeugen
    // einer pro Schuss (der erste, der eine Figur trifft). Das spart Platz im Ereignis-Paket.
    // Endet ein Strahl an einer Figur, verrät sein Endpunkt deren Ort. Wer das Opfer nicht
    // übertragen bekommt (auch der Schütze selbst, der ins Dunkle schießt), erhält deshalb die
    // verhüllte Fassung: Einschlag in der Welt dahinter, ohne Treffer an einer Figur.
    let shown = plan.pellets[0]!;
    for (const pellet of plan.pellets) {
      world.emit(shotFor(shooter, weapon, muzzle, pellet, { kind: 'player', id: shooter.id }));
      if (shown.impact !== ShotImpact.Character && pellet.impact === ShotImpact.Character) {
        shown = pellet;
      }
    }
    this.witnessShots.push(
      shotFor(shooter, weapon, muzzle, shown, { kind: 'witnesses', of: [shooter.id] }),
    );

    // Treffer pro Ziel zusammenfassen (Schrot: mehrere Kugeln, ein Ereignis pro Ziel).
    const hits: TargetHits[] = [];
    for (const pellet of plan.pellets) {
      const target = pellet.target;
      if (!target || pellet.zone === 0) continue;
      const damage = damageAt(weapon, pellet.zone, pellet.distance);
      const entry = hits.find((candidate) => candidate.target === target);
      if (entry) {
        entry.damage += damage;
        if (pellet.zone < entry.zone) entry.zone = pellet.zone;
      } else {
        hits.push({ target, damage, zone: pellet.zone, pellet });
      }
    }

    // Beschuss eines Trägers heißer Ware: Ab dem nächsten Tick darf sein Team zurückschießen.
    if (shooter.faction === Faction.Crew) this.reportNearMisses(plan);

    for (const hit of hits) {
      const target = hit.target;
      // Wer einen Polizisten trifft, ist gesucht, auch wenn der Treffer nichts bewirkt.
      this.wanted.onHit(shooter, target);
      const rule = this.engagement.mayDamage(shooter, target, weapon.id);
      const effect = hitEffect(weapon, rule);
      if (effect === 'none') {
        if (shooter.faction === Faction.Police && target.faction === Faction.Police) {
          world.stats.add('friendly_fire');
        }
        continue;
      }
      const fromYaw = yawFrom(hit.pellet);
      if (effect === 'stun') {
        if (!this.lifecycle.canTakeDamage(target)) continue;
        if (!this.lifecycle.stun(target, weapon.stunTicks)) continue;
        this.reveal(shooter, target);
        this.confirm(shooter, target, hit.zone, false, 0, fromYaw);
        continue;
      }
      const result = this.lifecycle.applyDamage(target, hit.damage, shooter);
      if (result.applied <= 0) continue;
      this.reveal(shooter, target);
      this.confirm(shooter, target, hit.zone, result.killed, result.applied, fromYaw);
      // Kopfgeld für den K. o. eines Räubers durch die Polizei (bounty prüft den Anspruch).
      if (result.killed) this.bounty?.onPoliceKo(shooter, target);
    }

    const record: ShotRecord = {
      tick,
      shooter: shooter.uid,
      weapon: weapon.id,
      burst: plan.burst,
      yaw: shooter.input.yaw,
      pitch: shooter.input.pitch,
      previousAngles: plan.previousAngles,
      viewTick: plan.viewTick,
      reportedViewTick: plan.reportedViewTick,
      // Bezugswerte für M7: Ohne sie fiele nicht auf, wer gleichmäßig Latenz vortäuscht und
      // seine Bestätigung nur für einzelne Schüsse nach vorn springen lässt.
      ackTick: shooter.input.ackTick,
      rttMs: Math.min(MAX_RECORDED_RTT_MS, Math.round(shooter.rttMs)),
      ackRegressions: shooter.ackRegressions,
      zone: shown.zone,
      distance: shown.distance,
      device: shooter.device,
    };
    this.shotSink.record(record);
  }

  /**
   * Meldet engagement jeden Träger heißer Ware eines anderen Teams, an dem eine Kugel dieses
   * Schusses näher als nearMissRange vorbeiging oder den sie traf (docs/design/M4.md 4.9). Der
   * Träger steht dabei dort, wo der Schütze ihn sah (zurückgespult auf den Sicht-Tick).
   */
  private reportNearMisses(plan: ShotPlan): void {
    const carriers = this.engagement.hotCarriers();
    if (carriers.length === 0) return;
    const { shooter, muzzle } = plan;
    const range = this.world.limits.bounty.nearMissRange;
    const rangeSq = range * range;
    const pose = this.carrierPose;
    for (const carrier of carriers) {
      if (carrier === shooter || sameTeam(shooter, carrier)) continue;
      if (!this.history.sample(carrier.id, plan.viewTick, pose)) continue;
      const cy = pose.y + BODY_CENTER_Y;
      for (const pellet of plan.pellets) {
        const distSq = segmentPointDistanceSq(
          muzzle.x,
          muzzle.y,
          muzzle.z,
          pellet.ex,
          pellet.ey,
          pellet.ez,
          pose.x,
          cy,
          pose.z,
        );
        if (distSq <= rangeSq) {
          this.engagement.recordShotAt(shooter, carrier);
          break;
        }
      }
    }
  }

  /**
   * Wer wirkt, muss sichtbar sein (Prompt 8.4 Regel 1): Der Schütze wird dem Getroffenen ab dem
   * Snapshot dieses Ticks übertragen und bleibt es 3 Sekunden. Davor prüft der Wächter, ob er
   * ihm schon übertragen wurde. Wenn nicht, ist das ein Fehler bei uns und wird gezählt.
   */
  private reveal(shooter: Player, target: Player): void {
    this.interest.auditDamage(shooter, target);
    this.interest.force(target, shooter, this.world.limits.fog.forceTicks);
  }

  /**
   * HitConfirm an den Schützen, Damage an den Getroffenen (nur Richtung, nie Position). Die
   * Bestätigung gibt es nur, wenn das Opfer dem Schützen übertragen wird: Sonst wäre jeder
   * Schuss ins Dunkle oder durch Nebel ein Sonar.
   */
  private confirm(
    shooter: Player,
    target: Player,
    zone: HitZone,
    lethal: boolean,
    amount: number,
    fromYaw: number,
  ): void {
    this.world.emit({
      event: { type: EventType.HitConfirm, zone, lethal },
      to: { kind: 'player', id: shooter.id },
      needs: [target.id],
    });
    this.world.emit({
      event: { type: EventType.Damage, amount: Math.min(0xff, amount), fromYaw },
      to: { kind: 'player', id: target.id },
    });
  }
}

/** Quadrat des Abstands von Punkt p zur Strecke a-b. */
function segmentPointDistanceSq(
  ax: number,
  ay: number,
  az: number,
  bx: number,
  by: number,
  bz: number,
  px: number,
  py: number,
  pz: number,
): number {
  const dx = bx - ax;
  const dy = by - ay;
  const dz = bz - az;
  const lengthSq = dx * dx + dy * dy + dz * dz;
  let t = 0;
  if (lengthSq > 0) {
    t = ((px - ax) * dx + (py - ay) * dy + (pz - az) * dz) / lengthSq;
    t = Math.max(0, Math.min(1, t));
  }
  const qx = ax + dx * t - px;
  const qy = ay + dy * t - py;
  const qz = az + dz * t - pz;
  return qx * qx + qy * qy + qz * qz;
}

function fullAmmo(player: Player): SlotAmmo[] {
  const slots: SlotAmmo[] = [];
  for (let slot = 0; ; slot++) {
    const weapon = weaponInSlot(player.side, slot);
    if (!weapon) return slots;
    slots.push({ ammo: weapon.magazine, reserve: weapon.reserve });
  }
}

function shotEvent(shooter: Player, weapon: WeaponDef, muzzle: Vec3, pellet: Pellet): ShotEvent {
  return {
    type: EventType.Shot,
    shooter: shooter.id,
    weapon: weapon.id,
    ox: muzzle.x,
    oy: muzzle.y,
    oz: muzzle.z,
    ex: pellet.ex,
    ey: pellet.ey,
    ez: pellet.ez,
    impact: pellet.impact,
  };
}

/**
 * Das Shot-Ereignis eines Strahls für einen Empfängerkreis. Trifft der Strahl eine Figur, gilt
 * die echte Fassung nur für Empfänger, denen diese Figur übertragen wird. Alle anderen
 * bekommen die verhüllte: denselben Schuss mit dem Einschlag in der Welt hinter dem Opfer.
 */
function shotFor(
  shooter: Player,
  weapon: WeaponDef,
  muzzle: Vec3,
  pellet: Pellet,
  to: OutgoingEvent['to'],
): OutgoingEvent {
  const event = shotEvent(shooter, weapon, muzzle, pellet);
  if (pellet.target === null) return { event, to };
  return {
    event,
    to,
    needs: [pellet.target.id],
    veiled: { ...event, ex: pellet.wx, ey: pellet.wy, ez: pellet.wz, impact: pellet.worldImpact },
  };
}

/** Richtung, aus der der Schuss kam (entgegen der Flugrichtung), als Yaw in Protokoll-Einheiten. */
function yawFrom(pellet: Pellet): number {
  return Math.round(Math.atan2(-pellet.dx, -pellet.dz) * UNITS_PER_RADIAN) & 0xffff;
}
