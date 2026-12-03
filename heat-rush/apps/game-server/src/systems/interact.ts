import {
  Activity,
  Button,
  ExtractPhase,
  HidePhase,
  PlayerStatus,
  RoundPhase,
  packActivityLeft,
  type SelfState,
} from '@heatrush/protocol';
import { BODY, INTERACT, headPosition, inReach, type Vec3 } from '@heatrush/sim';
import type { StatName } from '../telemetry';
import type { Player, PlayerComponents } from '../world/player';
import type { World } from '../world/world';
import {
  isPlayerTarget,
  type CancelReason,
  type DenyReason,
  type EntityView,
  type HideSystem,
  type InteractHandler,
  type InteractKind,
  type InteractSystem as InteractApi,
  type InteractStart,
  type InteractTarget,
  type InterestSystem,
  type RoundApi,
  type TargetObject,
} from './api';
import { pointInDoor } from './objects';
import type { LeaveReason } from './system';

export interface InteractState {
  /** Art des Ziels der laufenden Interaktion, null = keine. */
  targetKind: InteractKind | null;
  /** Ziel, wie der Client es genannt hat (sein Handle oder die Objekt-ID), 0 = keine. */
  targetId: number;
  /** Das aufgelöste Ziel der laufenden Interaktion. */
  target: InteractTarget | null;
  activity: Activity;
  ticksLeft: number;
  /** Reichweite, die über die ganze Dauer gilt (vom zuständigen System). */
  range: number;
  /** Wo die Figur beim Start stand (für "höchstens 0,3 m bewegt"). */
  startX: number;
  startY: number;
  startZ: number;
  /**
   * Aktionen (startAction): Bis einschließlich zu diesem Tick gilt die Position nach der
   * Bewegung als Start, weil die Eingaben aus dem Vorlauf des Clients noch ankommen.
   */
  anchorTick: number;
  /** Interact war im letzten Tick gedrückt: Eine Interaktion beginnt nur mit neuem Tastendruck. */
  held: boolean;
  /** Tick der letzten eigenen Wirkung (Schuss, Taser, Handschellen). */
  lastEffectTick: number;
  /**
   * Abgelehnte Versuche dieser Figur seit dem Einstieg. Kein Verstoß, ein Signal für M7: Ein
   * ehrlicher Client drückt selten ins Leere, ein Skript probiert.
   */
  denied: number;
  /** Laufende Aktion ohne gehaltene Taste (startAction, seit M4), null = keine. */
  action: RunningAction | null;
}

/** Eine Aktion aus startAction: Ziel ist optional, die Wirkung kommt vom aufrufenden System. */
interface RunningAction {
  target: TargetObject | null;
  onDone: () => void;
  onCancel: ((reason: CancelReason) => void) | undefined;
}

declare module '../world/player' {
  interface PlayerComponents {
    interact: InteractState;
  }
}

/** Was interact von lifecycle braucht. */
interface StatusSource {
  statusOf(player: Player): PlayerStatus;
}

/** Was interest zusätzlich zur Schnittstelle anbietet: Figur ohne gültige Position. */
interface PositionSource {
  positionInvalid?(player: Player): boolean;
}

const DENIED_STAT: Readonly<Record<DenyReason, StatName>> = {
  range: 'interact_denied_range',
  sight: 'interact_denied_sight',
  state: 'interact_denied_state',
  target: 'interact_denied_target',
  busy: 'interact_denied_busy',
  handler: 'interact_denied_handler',
};

/**
 * So weit um den Quader einer Tür darf der Sichtstrahl enden und gilt als "trifft die Tür
 * selbst" (Meter). Kleiner als jede Wandstärke: Eine Wand vor der Tür bleibt eine Wand.
 */
const DOOR_HIT_SLACK = 0.05;

/**
 * So viele Ticks nach dem Eintreffen einer Aktion darf ihre Startposition höchstens wandern:
 * höchster angestrebter Vorlauf eines ehrlichen Clients (LEAD_TARGET_MAX = 4 in client-core)
 * plus der Tick, falls die Aktion vor der Eingabe desselben Frames ankommt (Red-Team M4-RT6).
 */
const ACTION_ANCHOR_MAX_TICKS = 5;

/**
 * Interaktionen als Zustandsautomat im Server (docs/design/M3.md 4.6, Prompt 8.5). Besitzt
 * player.comp.interact. Der Client sendet nur "Interact gedrückt" und ein Ziel. Ob daraus eine
 * Interaktion wird, wie lange sie dauert und ob sie endet, entscheidet nur der Server:
 *
 * - Start nur mit neuem Tastendruck, handlungsfähig (Alive, canAct), Ziel diesem Client gerade
 *   übertragen (interest.resolve), in Reichweite, mit freier Sicht und mit Zustimmung des
 *   Systems, das diese Art von Ziel bedient.
 * - Danach gilt in jedem Tick dasselbe, dazu: Taste gehalten, dasselbe Ziel, höchstens 0,3 m
 *   bewegt. Schaden, Statuswechsel und eine eigene Wirkung (Schuss) brechen ab. Nach einem
 *   Abbruch beginnt nichts von selbst neu: Es braucht einen neuen Tastendruck.
 * - Es läuft immer nur eine Interaktion pro Figur. Die Dauer zählt nur der Server.
 *
 * Der Client erfährt nie, warum etwas nicht begann. Abgelehnte Versuche werden nur gezählt.
 */
export class InteractSystem implements InteractApi {
  readonly name = 'interact';
  private world!: World;
  private life: StatusSource | undefined;
  private interest!: InterestSystem & PositionSource;
  private hide: HideSystem | undefined;
  private round: RoundApi | undefined;
  private readonly handlers = new Map<InteractKind, InteractHandler>();
  /** Arbeitsfeld für die Reichweite zu einer Figur, damit der Tick nichts anlegt. */
  private readonly point = { x: 0, y: 0, z: 0 };

  init(world: World): void {
    this.world = world;
    this.life = world.findSystem<StatusSource & { name: string }>('lifecycle');
    this.interest = world.system<InterestSystem & PositionSource>('interest');
    this.hide = world.findSystem<HideSystem>('hide');
    this.round = world.findSystem<RoundApi>('round');
  }

  onJoin(player: Player, resumed: boolean): void {
    if (resumed) return;
    player.comp.interact = {
      targetKind: null,
      targetId: 0,
      target: null,
      activity: Activity.None,
      ticksLeft: 0,
      range: 0,
      startX: 0,
      startY: 0,
      startZ: 0,
      anchorTick: 0,
      held: false,
      lastEffectTick: Number.NEGATIVE_INFINITY,
      denied: 0,
      action: null,
    };
  }

  onLeave(player: Player, _reason: LeaveReason): void {
    this.cancel(player, 'status');
    // Niemand interagiert mit einer Figur weiter, die es nicht mehr gibt.
    for (const other of this.world.players.values()) {
      if (other.comp.interact.target === player) this.cancel(other, 'target');
    }
  }

  onRespawn(player: Player): void {
    this.cancel(player, 'status');
  }

  register(kind: InteractKind, handler: InteractHandler): void {
    if (this.handlers.has(kind)) {
      throw new Error(`Für Ziele der Art "${kind}" ist schon ein System angemeldet`);
    }
    this.handlers.set(kind, handler);
  }

  canAct(player: Player): boolean {
    // Nicht Teil der Welt (Versteck, Zelle, tot): Wer nicht übertragen wird, wirkt nicht
    // (Prompt 8.4 Regel 1).
    if (player.detached) return false;
    // Seit M4: Nach dem Ende der Runde handelt niemand mehr, und solange die Buchung der
    // Extraction aussteht, ist die Figur wie ergeben (docs/design/M4.md 4.2, 4.8).
    const phase = this.round?.phase();
    if (phase === RoundPhase.Ended || phase === RoundPhase.Aborted) return false;
    const comp: Partial<PlayerComponents> = player.comp;
    if (comp.extract?.phase === ExtractPhase.Booking) return false;
    // Beim Verlassen eines Verstecks ist die Figur schon sichtbar, aber noch wehrlos.
    if (this.hide && this.hide.phaseOf(player) !== HidePhase.None) return false;
    // Ohne gültige Position (unter der Karte, in einer Wand) wirkt niemand (Prompt 8.4 Regel 2).
    return !this.positionInvalid(player);
  }

  cancel(player: Player, reason: CancelReason): void {
    const state = player.comp.interact;
    const action = state.action;
    if (action !== null) {
      this.clear(state);
      action.onCancel?.(reason);
      return;
    }
    const target = state.target;
    const kind = state.targetKind;
    if (target === null || kind === null) return;
    this.clear(state);
    this.handlers.get(kind)?.cancel?.(player, target, reason);
  }

  markEffect(player: Player): void {
    player.comp.interact.lastEffectTick = this.world.tick;
    // Eine zweite Aktion beendet die laufende (Prompt 8.5): Wer schießt, öffnet nichts weiter.
    this.cancel(player, 'status');
  }

  lastEffectTick(player: Player): number {
    return player.comp.interact.lastEffectTick;
  }

  busy(player: Player): boolean {
    const state = player.comp.interact;
    return state.target !== null || state.action !== null;
  }

  startAction(
    player: Player,
    target: TargetObject | null,
    action: InteractStart,
    onDone: () => void,
    onCancel?: (reason: CancelReason) => void,
  ): DenyReason | null {
    const state = player.comp.interact;
    let denied: DenyReason | null = null;
    if (this.busy(player)) denied = 'busy';
    else if (!this.mayInteract(player)) denied = 'state';
    else if (target !== null && !this.reaches(player, target, action.range)) denied = 'range';
    else if (target !== null && !this.sees(player, target)) denied = 'sight';
    if (denied !== null) {
      this.deny(player, denied);
      return denied;
    }
    state.targetKind = null;
    state.targetId = target?.id ?? 0;
    state.target = null;
    state.action = { target, onDone, onCancel };
    state.activity = action.activity;
    state.ticksLeft = Number.isFinite(action.ticks) ? Math.max(1, Math.floor(action.ticks)) : 1;
    state.range = action.range;
    state.startX = player.state.x;
    state.startY = player.state.y;
    state.startZ = player.state.z;
    // Die Aktion kommt zwischen zwei Ticks an, die Eingaben des Clients für die nächsten Ticks
    // (Vorlauf) sind schon da und bewegen die Figur noch: Wer stehen bleibt und im selben Frame
    // T drückt, liefe sonst aus seiner eigenen Startposition hinaus. Gemessen wird ab dem Tick
    // nach seiner neuesten Eingabe, höchstens ACTION_ANCHOR_MAX_TICKS weit. Reichweite und
    // Sicht gelten trotzdem in jedem Tick.
    const tick = this.world.tick;
    state.anchorTick = Math.min(
      Math.max(player.lastReceivedTick, tick) + 1,
      tick + ACTION_ANCHOR_MAX_TICKS,
    );
    return null;
  }

  tick(): void {
    for (const player of this.world.players.values()) {
      const state = player.comp.interact;
      const pressed = (player.input.buttons & Button.Interact) !== 0;
      const edge = pressed && !state.held;
      state.held = pressed;
      const action = state.action;
      if (action !== null) {
        // Aktionen ohne Taste: dieselben Prüfungen, nur "gehalten" und "dasselbe Ziel in der
        // Eingabe" entfallen. Der Tick des Starts zählt mit wie bei Interaktionen.
        const reason = this.actionInterrupted(player, state, action);
        if (reason !== null) {
          this.cancel(player, reason);
          continue;
        }
        state.ticksLeft--;
        if (state.ticksLeft > 0) continue;
        this.clear(state);
        action.onDone();
        continue;
      }
      if (state.target !== null) {
        const reason = this.interrupted(player, state, pressed);
        if (reason !== null) {
          this.cancel(player, reason);
          continue;
        }
      } else if (edge) {
        this.tryStart(player, state);
      }
      const target = state.target;
      const kind = state.targetKind;
      if (target === null || kind === null) continue;
      // Der Tick des Starts zählt mit: Eine Interaktion mit Dauer 1 wirkt im selben Tick.
      state.ticksLeft--;
      if (state.ticksLeft > 0) continue;
      // Erst beenden, dann wirken: Das zuständige System darf in complete() selbst wieder
      // markEffect oder cancel aufrufen.
      this.clear(state);
      this.handlers.get(kind)?.complete(player, target);
    }
  }

  writeSelf(player: Player, out: SelfState): void {
    const state = player.comp.interact;
    if (state.target === null && state.action === null) return;
    out.activity = state.activity;
    out.activityLeft = packActivityLeft(state.ticksLeft);
    out.activityTarget = state.targetId;
  }

  writeEntity(_viewer: Player, target: Player, out: EntityView): void {
    const state = target.comp.interact;
    if (state.target === null && state.action === null) return;
    // Andere sehen nur, dass die Figur etwas tut und wie lange noch, nie womit.
    out.activity = state.activity;
    out.activityTicks = state.ticksLeft;
  }

  // -------------------------------------------------------------------------

  /** Versucht, mit dem Ziel aus der Eingabe eine Interaktion zu beginnen. */
  private tryStart(player: Player, state: InteractState): void {
    const world = this.world;
    const id = player.input.target;
    // Taste ohne Ziel: nichts zu tun. Im Versteck heißt die Taste "verlassen", das erkennt hide.
    if (id === 0) return;
    if (this.hide && this.hide.phaseOf(player) === HidePhase.Hidden) return;
    // Seit M5: Im Fahrzeug heißt die Taste "aussteigen", das erkennt vehicles. Kein Ziel aus dem
    // Fahrzeug heraus: keine Tür, kein Container, kein Versteck, keine Figur (docs/design/M5.md 4.10).
    if (player.mount !== null) return;
    // Erst der eigene Zustand, dann das Ziel: Wer tot ist oder in der Zelle sitzt, bekommt
    // keine Objekte mehr gemeldet. Sein ehrlicher Client hält trotzdem alte Türen und nennt sie
    // beim Druck auf die Taste. Das darf kein Verstoß sein.
    if (!this.mayInteract(player)) {
      this.deny(player, 'state');
      return;
    }
    const target = this.interest.resolve(player, id);
    if (target === undefined || target === player) {
      // Aufgelöst wird nur, was genau diesem Client gerade übertragen wird. Ein Ziel, das er
      // gerade noch hatte, ist ehrlich (die Eingabe war unterwegs). Eines, das er nie bekam,
      // hat er geraten oder aus einem fremden Client: Das ist ein Verstoß.
      if (target === undefined && !this.interest.wasKnown(player, id)) {
        world.stats.add('target_unknown');
        world.violate(
          player,
          'target_unknown',
          world.limits.violationWeights.targetUnknown,
          `target=${id}`,
        );
      } else {
        world.stats.add('target_stale');
      }
      this.deny(player, 'target');
      return;
    }
    const kind: InteractKind = isPlayerTarget(target) ? 'player' : target.kind;
    const handler = this.handlers.get(kind);
    if (!handler) {
      this.deny(player, 'handler');
      return;
    }
    // begin() ändert nichts. Die Reichweite kommt vom zuständigen System, geprüft wird sie
    // trotzdem zuerst: So zählt ein Versuch aus der Ferne immer als "range".
    const start = handler.begin(player, target);
    const denied = 'denied' in start;
    const range = denied ? INTERACT.range : start.range;
    if (!this.reaches(player, target, range)) {
      this.deny(player, 'range');
      return;
    }
    if (!this.sees(player, target)) {
      this.deny(player, 'sight');
      return;
    }
    if (denied) {
      this.deny(player, start.denied);
      return;
    }
    state.targetKind = kind;
    state.targetId = id;
    state.target = target;
    state.activity = start.activity;
    state.ticksLeft = Number.isFinite(start.ticks) ? Math.max(1, Math.floor(start.ticks)) : 1;
    state.range = range;
    state.startX = player.state.x;
    state.startY = player.state.y;
    state.startZ = player.state.z;
  }

  /** Warum die laufende Interaktion in diesem Tick endet, sonst null. */
  private interrupted(player: Player, state: InteractState, pressed: boolean): CancelReason | null {
    const target = state.target;
    const kind = state.targetKind;
    if (target === null || kind === null) return null;
    if (!pressed) return 'released';
    if (!this.mayInteract(player)) return 'status';
    // Ein anderes Ziel in der Eingabe ist eine zweite Aktion, kein Weiterhalten.
    if (player.input.target !== state.targetId) return 'target';
    // Das Ziel muss dem Client in jedem Tick noch übertragen werden (Prompt 8.5).
    if (this.interest.resolve(player, state.targetId) !== target) return 'target';
    if (!this.reaches(player, target, state.range)) return 'range';
    const dx = player.state.x - state.startX;
    const dy = player.state.y - state.startY;
    const dz = player.state.z - state.startZ;
    if (dx * dx + dy * dy + dz * dz > INTERACT.moveCancel * INTERACT.moveCancel) return 'moved';
    if (!this.sees(player, target)) return 'sight';
    // Der Zustand des Ziels gilt über die ganze Dauer: Das zuständige System stimmt in jedem
    // Tick neu zu (begin ändert nichts).
    const handler = this.handlers.get(kind);
    if (!handler || 'denied' in handler.begin(player, target)) return 'status';
    return null;
  }

  /** Warum die laufende Aktion (startAction) in diesem Tick endet, sonst null. */
  private actionInterrupted(
    player: Player,
    state: InteractState,
    action: RunningAction,
  ): CancelReason | null {
    if (!this.mayInteract(player)) return 'status';
    if (this.world.tick <= state.anchorTick) {
      // Noch im Vorlauf: Die Startposition läuft mit (startAction).
      state.startX = player.state.x;
      state.startY = player.state.y;
      state.startZ = player.state.z;
    } else {
      const dx = player.state.x - state.startX;
      const dy = player.state.y - state.startY;
      const dz = player.state.z - state.startZ;
      if (dx * dx + dy * dy + dz * dz > INTERACT.moveCancel * INTERACT.moveCancel) return 'moved';
    }
    const target = action.target;
    if (target === null) return null;
    // Das Ziel muss dem Client weiter übertragen werden (Prompt 8.5), in Reichweite und Sicht.
    if (this.interest.resolve(player, state.targetId) !== target) return 'target';
    if (!this.reaches(player, target, state.range)) return 'range';
    if (!this.sees(player, target)) return 'sight';
    return null;
  }

  private mayInteract(player: Player): boolean {
    const status = this.life ? this.life.statusOf(player) : PlayerStatus.Alive;
    return status === PlayerStatus.Alive && this.canAct(player);
  }

  private positionInvalid(player: Player): boolean {
    const interest = this.interest;
    if (interest.positionInvalid) return interest.positionInvalid(player);
    const at = player.state;
    return this.world.pvs.cellOf(at.x, at.y, at.z) < 0;
  }

  /**
   * Reichweite: waagerecht höchstens range, senkrecht höchstens INTERACT.heightRange von der
   * Körpermitte. Zu einer Figur zusätzlich nie weiter als range von Fußpunkt zu Fußpunkt
   * (Prompt 8.5: höchstens 2 m).
   */
  private reaches(player: Player, target: InteractTarget, range: number): boolean {
    const feet = player.state;
    if (!isPlayerTarget(target)) return inReach(feet, this.aimOf(player, target), range);
    const other = target.state;
    const dx = other.x - feet.x;
    const dy = other.y - feet.y;
    const dz = other.z - feet.z;
    if (!(dx * dx + dy * dy + dz * dz <= range * range)) return false;
    this.point.x = other.x;
    this.point.y = other.y + BODY.halfHeight;
    this.point.z = other.z;
    return inReach(feet, this.point, range);
  }

  /** Freie Sicht vom Kopf zum Zielpunkt (bei einer Figur zu ihrem Kopf). */
  private sees(player: Player, target: InteractTarget): boolean {
    const from = headPosition(player.state);
    const to = isPlayerTarget(target) ? headPosition(target.state) : this.aimOf(player, target);
    const dx = to.x - from.x;
    const dy = to.y - from.y;
    const dz = to.z - from.z;
    const distance = Math.sqrt(dx * dx + dy * dy + dz * dz);
    if (distance === 0) return true;
    const hit = this.world.sim.raycast(from.x, from.y, from.z, dx, dy, dz, distance);
    if (hit === null) return true;
    if (isPlayerTarget(target) || target.kind !== 'door') return false;
    // Der Zielpunkt einer Tür liegt in ihrem Quader. Ist sie zu, endet der Strahl an ihr
    // selbst: Das ist freie Sicht auf die Tür. Alles, was davor trifft, verdeckt sie.
    const t = hit.distance / distance;
    return pointInDoor(
      target.def,
      from.x + dx * t,
      from.y + dy * t,
      from.z + dz * t,
      DOOR_HIT_SLACK,
    );
  }

  /**
   * Zielpunkt eines Objekts für Reichweite und Sicht. Seit M5 kann der Handler der Art ihn
   * liefern (Fahrzeug: Tür des Sitzes, NPC: Brust), sonst gilt die Lage des Objekts.
   */
  private aimOf(player: Player, target: Exclude<InteractTarget, Player>): Vec3 {
    const handler = this.handlers.get(target.kind);
    return handler?.aimPoint ? handler.aimPoint(player, target) : target.position;
  }

  private deny(player: Player, reason: DenyReason): void {
    player.comp.interact.denied++;
    this.world.stats.add(DENIED_STAT[reason]);
  }

  private clear(state: InteractState): void {
    state.action = null;
    state.targetKind = null;
    state.targetId = 0;
    state.target = null;
    state.activity = Activity.None;
    state.ticksLeft = 0;
    state.range = 0;
  }
}
