import {
  Activity,
  Button,
  HidePhase,
  SoundKind,
  packActivityLeft,
  type SelfState,
} from '@heatrush/protocol';
import { INTERACT } from '@heatrush/sim';
import type { Player } from '../world/player';
import type { World } from '../world/world';
import {
  isPlayerTarget,
  type EntityView,
  type HideLeaveReason,
  type HideSpotObject,
  type HideSystem as HideApi,
  type InteractDenied,
  type InteractStart,
  type InteractSystem,
  type InteractTarget,
  type InterestSystem,
  type MovementApi,
  type SoundSystem,
} from './api';
import type { LeaveReason } from './system';

export interface HideState {
  /** Versteck der Figur (Objekt-ID), 0 = keins. */
  spot: number;
  phase: HidePhase;
  /** Restzeit der Phase Leaving in Ticks. */
  ticks: number;
  /** Interact war im letzten Tick gedrückt: Verlassen braucht einen neuen Tastendruck. */
  held: boolean;
}

declare module '../world/player' {
  interface PlayerComponents {
    hide: HideState;
  }
}

/** Öffnen und Betreten: gleiche Dauer, gleiche Reichweite, ob leer oder belegt. */
const OPEN: InteractStart = Object.freeze({
  ticks: INTERACT.hideOpenTicks,
  activity: Activity.Open,
  range: INTERACT.range,
});
const DENIED_STATE: InteractDenied = Object.freeze({ denied: 'state' });
const DENIED_TARGET: InteractDenied = Object.freeze({ denied: 'target' });

/**
 * Verstecke (docs/design/M3.md 4.7, Prompt 8.2). Besitzt player.comp.hide und die Belegung pro
 * Versteck. Die Belegung steht nur hier: Es gibt dafür kein Feld auf der Leitung, und nichts,
 * was ein Fremder vor Ablauf des Öffnens beobachten kann, hängt von ihr ab.
 *
 * - Öffnen und Betreten sind dieselbe Interaktion (30 Ticks aus höchstens 2 m). Leer: Die Figur
 *   sitzt danach darin und ist nicht mehr Teil der Welt. Belegt: Der Insasse wird hinausgesetzt,
 *   wer geöffnet hat, bleibt draußen.
 * - Wer gerade gewirkt hat (Schuss, Taser, Handschellen), kommt 3 Sekunden lang in kein
 *   Versteck: So lange muss er sichtbar bleiben (Prompt 8.4 Regel 1).
 * - Verlassen: neuer Tastendruck oder forceLeave. Die Figur steht sofort am Ausgang, ist
 *   sichtbar und hörbar, kann aber 18 Ticks lang nichts bewirken (Phase Leaving).
 */
export class HideSystem implements HideApi {
  readonly name = 'hide';
  private world!: World;
  private interact!: InteractSystem;
  private interest!: InterestSystem;
  private movement!: MovementApi;
  private sound: SoundSystem | undefined;
  /** Versteck (Objekt-ID) -> Insasse. Nur im Server. */
  private readonly occupants = new Map<number, Player>();

  init(world: World): void {
    this.world = world;
    this.interact = world.system<InteractSystem>('interact');
    this.interest = world.system<InterestSystem>('interest');
    this.movement = world.system<MovementApi>('movement');
    this.sound = world.findSystem<SoundSystem>('sound');
    this.interact.register('hideSpot', {
      begin: (player, target) => this.begin(player, target),
      complete: (player, target) => this.complete(player, target),
    });
  }

  onJoin(player: Player, resumed: boolean): void {
    if (resumed) return;
    player.comp.hide = { spot: 0, phase: HidePhase.None, ticks: 0, held: false };
  }

  onLeave(player: Player, _reason: LeaveReason): void {
    // Die Figur gibt es nicht mehr: Ihr Versteck ist wieder frei.
    this.release(player);
  }

  /** Neu eingestiegen (lifecycle hat die Figur schon an den Spawn gestellt): kein Versteck mehr. */
  onRespawn(player: Player): void {
    this.release(player);
  }

  tick(): void {
    for (const player of this.world.players.values()) {
      const hide = player.comp.hide;
      const pressed = (player.input.buttons & Button.Interact) !== 0;
      const edge = pressed && !hide.held;
      hide.held = pressed;
      if (hide.phase === HidePhase.Hidden) {
        // Ohne Verbindung endet das Versteck (Prompt 8.2): Niemand parkt seine Figur
        // unsichtbar und unverwundbar, indem er die Leitung trennt.
        if (!player.connected) this.forceLeave(player, 'disconnect');
        else if (edge) this.forceLeave(player, 'self');
      } else if (hide.phase === HidePhase.Leaving) {
        hide.ticks--;
        if (hide.ticks <= 0) {
          hide.phase = HidePhase.None;
          hide.spot = 0;
          hide.ticks = 0;
        }
      }
    }
  }

  phaseOf(player: Player): HidePhase {
    return player.comp.hide.phase;
  }

  spotOf(player: Player): number {
    return player.comp.hide.phase === HidePhase.Hidden ? player.comp.hide.spot : 0;
  }

  forceLeave(player: Player, _reason: HideLeaveReason): void {
    const hide = player.comp.hide;
    if (hide.phase !== HidePhase.Hidden) return;
    const object = this.world.objects.get(hide.spot);
    if (this.occupants.get(hide.spot) === player) this.occupants.delete(hide.spot);
    if (!object || object.kind !== 'hideSpot') {
      // Kann nur bei kaputten Level-Daten passieren. Die Figur bleibt, wo sie geführt wurde.
      this.movement.attach(player, player.state, player.yaw);
    } else {
      const [x, y, z] = object.def.exit;
      this.movement.attach(player, { x, y, z }, object.def.exitYaw);
    }
    hide.phase = HidePhase.Leaving;
    hide.ticks = INTERACT.hideLeaveTicks;
    // Jeder Beobachter bekommt die Figur komplett neu, kein Delta (Prompt 8.4 Regel 3).
    this.interest.refresh(player);
    // Erst wieder in der Welt, dann das Geräusch: Verstecke klappern beim Verlassen.
    this.sound?.noise(player, SoundKind.Hide);
  }

  writeSelf(player: Player, out: SelfState): void {
    const hide = player.comp.hide;
    out.hideSpot = hide.phase === HidePhase.None ? 0 : hide.spot;
    out.hidePhase = hide.phase;
    if (hide.phase === HidePhase.Leaving) {
      out.activity = Activity.LeaveHide;
      out.activityLeft = packActivityLeft(hide.ticks);
      out.activityTarget = hide.spot;
    }
  }

  writeEntity(_viewer: Player, target: Player, out: EntityView): void {
    const hide = target.comp.hide;
    if (hide.phase !== HidePhase.Leaving) return;
    out.activity = Activity.LeaveHide;
    out.activityTicks = hide.ticks;
  }

  // -------------------------------------------------------------------------
  // Interaktion "Versteck öffnen oder betreten"
  // -------------------------------------------------------------------------

  /**
   * Darf player dieses Versteck öffnen? Die Antwort hängt nie davon ab, ob jemand darin sitzt:
   * Sonst verriete schon der Beginn (oder sein Ausbleiben) die Belegung.
   */
  private begin(player: Player, target: InteractTarget): InteractStart | InteractDenied {
    if (!isHideSpot(target)) return DENIED_TARGET;
    // Seit M5: kein Versteck aus dem Fahrzeug heraus (docs/design/M5.md 4.10). interact lässt
    // das schon nicht zu, das hier gilt auch für jeden späteren Weg dorthin.
    if (player.mount !== null) return DENIED_STATE;
    return this.mayVanish(player) ? OPEN : DENIED_STATE;
  }

  private complete(player: Player, target: InteractTarget): void {
    if (!isHideSpot(target)) return;
    const occupant = this.occupants.get(target.id);
    if (occupant !== undefined && occupant !== player) {
      // Belegt: Der Insasse steht draußen, wer geöffnet hat, bleibt draußen.
      this.forceLeave(occupant, 'opened');
      return;
    }
    // Netz unter interact: Auch wer im letzten Tick des Öffnens noch wirkt, verschwindet nicht.
    if (!this.mayVanish(player) || player.detached) return;
    const hide = player.comp.hide;
    // Das Geräusch entsteht, solange die Figur noch Teil der Welt ist. Danach ist sie still.
    this.sound?.noise(player, SoundKind.Hide);
    const [x, y, z] = target.def.anchor;
    this.movement.detach(player, { x, y, z });
    this.occupants.set(target.id, player);
    hide.spot = target.id;
    hide.phase = HidePhase.Hidden;
    hide.ticks = 0;
  }

  /** Wer gerade gewirkt hat, bleibt erst sichtbar (Prompt 8.4 Regel 1). */
  private mayVanish(player: Player): boolean {
    const since = this.world.tick - this.interact.lastEffectTick(player);
    return since >= this.world.limits.interact.effectHideTicks;
  }

  /** Gibt das Versteck der Figur frei, ohne sie zu versetzen (sie ist fort oder schon woanders). */
  private release(player: Player): void {
    const hide = player.comp.hide;
    if (this.occupants.get(hide.spot) === player) this.occupants.delete(hide.spot);
    hide.spot = 0;
    hide.phase = HidePhase.None;
    hide.ticks = 0;
  }
}

function isHideSpot(target: InteractTarget): target is HideSpotObject {
  return !isPlayerTarget(target) && target.kind === 'hideSpot';
}
