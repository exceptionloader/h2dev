import {
  pitchToRadians,
  quantizeAxis,
  quantizePitch,
  quantizeYaw,
  type InputSample,
} from '@heatrush/client-core';
import { BUTTON_MASK, Button, PITCH_LIMIT, WEAPON_SLOTS } from '@heatrush/protocol';
import { isEdgeAction, type Action } from './bindings';

const TWO_PI = Math.PI * 2;
const MAX_PITCH = pitchToRadians(PITCH_LIMIT);
/** Leicht nach unten geneigt, damit beim Einstieg der Boden vor der Figur zu sehen ist. */
export const START_PITCH = -0.15;
const MAX_TARGET = 0xffff;
/**
 * Größte Auslenkung der Bewegungsachsen beim Schleichen (von 127). Der Server macht Schritte ab
 * mehr als SNEAK_SPEED (2,0 m/s). Gehen ist 4,5 m/s: 56 von 127 ergibt 1,98 m/s und bleibt
 * lautlos, 57 wäre schon zu hören. "Achsen halbieren" (63) reicht deshalb nicht.
 */
export const SNEAK_AXIS_MAX = 56;

/** Kürzt den Bewegungsvektor auf höchstens `max`, ohne seine Richtung zu ändern. */
export function limitAxes(moveX: number, moveZ: number, max: number): [number, number] {
  const length = Math.hypot(moveX, moveZ);
  if (!(length > max)) return [moveX, moveZ];
  const scale = max / length;
  // Zur Null hin abschneiden: Aufrunden könnte die Länge wieder über die Grenze heben.
  return [Math.trunc(moveX * scale) + 0, Math.trunc(moveZ * scale) + 0];
}

function validTarget(target: number): number {
  return Number.isInteger(target) && target > 0 && target <= MAX_TARGET ? target : 0;
}

/**
 * Macht aus der gehaltenen Taste "interagieren" das, was der Server erwartet (Entwurf M3, 4.6):
 * Eine Interaktion beginnt nur mit einem neuen Tastendruck und nur mit einem Ziel, und das Ziel
 * im Eingabe-Frame darf sich danach nicht ändern, solange die Taste unten bleibt.
 *
 * Deshalb zählt ein Druck erst, wenn es ein Ziel gibt (wer die Taste schon auf dem Weg zur Tür
 * hält, drückt für den Server in dem Moment, in dem die Tür in Reichweite kommt), und dieses
 * Ziel bleibt bis zum Loslassen stehen. Ein Druck gilt für höchstens eine Interaktion: Bricht
 * sie ab oder lehnt der Server sie ab, braucht es einen neuen Druck. Im Versteck heißt die
 * Taste "verlassen" und braucht kein Ziel.
 *
 * Ob daraus etwas wird, entscheidet der Server (Reichweite, Sicht, Dauer).
 */
export class InteractLatch {
  private sent = false;
  private current = 0;

  /** Ziel, das seit dem Druck im Eingabe-Frame steht (0 ohne Druck oder im Versteck). */
  get target(): number {
    return this.current;
  }

  /** true: Die Taste ist unten und der Druck ist beim Server angekommen oder unterwegs. */
  get pressed(): boolean {
    return this.sent;
  }

  /**
   * Einmal pro Eingabe-Frame.
   *
   * @param held Taste gerade unten
   * @param candidate Ziel im Blick und in Reichweite (0 = keins)
   * @param hidden eigene Figur sitzt in einem Versteck
   */
  update(held: boolean, candidate: number, hidden: boolean): boolean {
    if (!held) {
      this.sent = false;
      this.current = 0;
      return false;
    }
    if (this.sent) return true;
    if (hidden) {
      this.sent = true;
      this.current = 0;
    } else if (candidate !== 0) {
      this.sent = true;
      this.current = candidate;
    }
    return this.sent;
  }

  reset(): void {
    this.sent = false;
    this.current = 0;
  }
}

/** Beitrag eines analogen Geräts (Gamepad, Touch): Achsen -1..1 und Tasten als Bitmaske. */
export interface AnalogSource {
  readonly moveX: number;
  readonly moveZ: number;
  readonly buttons: number;
}
export const NO_SOURCE: AnalogSource = Object.freeze({ moveX: 0, moveZ: 0, buttons: 0 });

const HELD_BITS: Readonly<Partial<Record<Action, number>>> = Object.freeze({
  jump: Button.Jump,
  sprint: Button.Sprint,
  fire: Button.Fire,
  aim: Button.Aim,
  reload: Button.Reload,
  interact: Button.Interact,
  surrender: Button.Surrender,
});

/** Einmalige Wünsche aus dem Crime-Loop (M4). main.ts holt sie ab und schickt die Aktion. */
export type LoopRequest = 'take' | 'dropLoot' | 'outfit';
const LOOP_REQUESTS: ReadonlySet<Action> = new Set<Action>(['take', 'dropLoot', 'outfit']);
/** Mehr Wünsche bleiben nicht liegen: Wer zehnmal drückt, meint nicht zehn Aktionen. */
const MAX_LOOP_REQUESTS = 4;

const SLOT_ACTIONS: Readonly<Partial<Record<Action, number>>> = Object.freeze({
  slot1: 0,
  slot2: 1,
  slot3: 2,
  slot4: 3,
});

/**
 * Zustand aller Eingaben, ohne Browser. Tastatur, Maus, Gamepad und Touch tragen hier ein, was
 * gerade gedrückt ist. sample() macht daraus einen Eingabe-Frame in Protokoll-Einheiten.
 *
 * Der Frame enthält nur Wünsche. Was daraus wird (Bewegung, Schuss, Verhaftung), entscheidet
 * der Server. Deshalb gibt es hier keine Regeln wie Feuerrate oder Munition.
 */
export class InputState {
  /** Blickrichtung in Bogenmaß. Yaw 0 blickt nach +Z, positiver Pitch nach oben. */
  yaw = 0;
  pitch = START_PITCH;
  pad: AnalogSource = NO_SOURCE;
  touch: AnalogSource = NO_SOURCE;

  /** Eigene Figur sitzt in einem Versteck: Dort heißt "interagieren" verlassen. */
  hidden = false;

  /**
   * Seit M5: Die eigene Figur sitzt laut Server in einem Fahrzeug (Self.Seat). Dann heißt
   * "springen" Handbremse und "interagieren" ohne Ziel aussteigen (M5.md 2.2). Der Frame bleibt
   * derselbe: Der Server deutet jede Taste nach seinem eigenen Zustand, nicht nach diesem.
   */
  seated = false;

  private readonly held = new Set<Action>();
  private readonly latch = new InteractLatch();
  private selectedSlot = 0;
  private slotCount = WEAPON_SLOTS;
  private loopRequests: LoopRequest[] = [];

  /** Gewählter Waffen-Slot (0 bis slotCount - 1). */
  get slot(): number {
    return this.selectedSlot;
  }

  /** Ob gerade gezielt wird (für die Kamera). Der Server liest dasselbe Bit aus dem Frame. */
  get aiming(): boolean {
    return (this.buttons() & Button.Aim) !== 0;
  }

  /** Ziel, mit dem die Taste "interagieren" gerade beim Server gedrückt ist (0 = keins). */
  get interactTarget(): number {
    return this.latch.target;
  }

  /** Schleichen (Aktion gehalten): begrenzt die Bewegungsachsen, siehe SNEAK_AXIS_MAX. */
  get sneak(): boolean {
    return this.held.has('sneak');
  }

  /** Punktetafel und Karte (seit M5 in der Belegung, Standard Tab). Geht nie an den Server. */
  get scoreboard(): boolean {
    return this.held.has('scoreboard');
  }

  /** Ob "interagieren" gehalten wird, egal ob der Druck schon ein Ziel hat. */
  get interactHeld(): boolean {
    return (this.buttons() & Button.Interact) !== 0;
  }

  /** Taste oder Maustaste einer gehaltenen Aktion gedrückt oder losgelassen. */
  setHeld(action: Action, down: boolean): void {
    if (isEdgeAction(action)) return;
    if (down) this.held.add(action);
    else this.held.delete(action);
  }

  /** Einmalige Aktion (Waffe wählen oder weiterschalten, seit M4 auch Beute und Kleidung). */
  trigger(action: Action): void {
    if (LOOP_REQUESTS.has(action)) {
      if (this.loopRequests.length < MAX_LOOP_REQUESTS) {
        this.loopRequests.push(action as LoopRequest);
      }
      return;
    }
    const slot = SLOT_ACTIONS[action];
    if (slot !== undefined) this.selectSlot(slot);
    else if (action === 'slotNext') this.cycleSlot(1);
    else if (action === 'slotPrev') this.cycleSlot(-1);
  }

  /** So viele Slots hat die eigene Seite belegt. Leere Slots lassen sich nicht wählen. */
  setSlotCount(count: number): void {
    if (!Number.isInteger(count)) return;
    this.slotCount = Math.max(1, Math.min(WEAPON_SLOTS, count));
    if (this.selectedSlot >= this.slotCount) this.selectedSlot = 0;
  }

  selectSlot(slot: number): void {
    if (Number.isInteger(slot) && slot >= 0 && slot < this.slotCount) this.selectedSlot = slot;
  }

  cycleSlot(step: number): void {
    if (!Number.isInteger(step)) return;
    const next = (this.selectedSlot + step) % this.slotCount;
    this.selectedSlot = next < 0 ? next + this.slotCount : next;
  }

  /** Dreht die Blickrichtung. Der Pitch bleibt innerhalb der Grenze des Protokolls. */
  look(deltaYaw: number, deltaPitch: number): void {
    if (!Number.isFinite(deltaYaw) || !Number.isFinite(deltaPitch)) return;
    const yaw = (this.yaw + deltaYaw) % TWO_PI;
    this.yaw = yaw < 0 ? yaw + TWO_PI : yaw;
    this.pitch = Math.max(-MAX_PITCH, Math.min(MAX_PITCH, this.pitch + deltaPitch));
  }

  /** Neue Verbindung: Blickrichtung vom Spawn übernehmen und alles loslassen. */
  reset(yaw: number): void {
    this.yaw = yaw;
    this.pitch = START_PITCH;
    this.hidden = false;
    this.seated = false;
    this.latch.reset();
    this.releaseAll();
  }

  /** Holt die Wünsche aus dem Crime-Loop ab, die seit dem letzten Aufruf gedrückt wurden. */
  takeLoopRequests(): LoopRequest[] {
    const requests = this.loopRequests;
    this.loopRequests = [];
    return requests;
  }

  /** Lässt alle Tasten und Sticks los. Blickrichtung und Waffen-Slot bleiben. */
  releaseAll(): void {
    this.loopRequests = [];
    this.held.clear();
    this.pad = NO_SOURCE;
    this.touch = NO_SOURCE;
  }

  private buttons(): number {
    let buttons = (this.pad.buttons | this.touch.buttons) & BUTTON_MASK;
    for (const action of this.held) buttons |= HELD_BITS[action] ?? 0;
    return buttons;
  }

  /**
   * Eingabe-Frame für einen Simulations-Tick.
   *
   * @param candidate Ziel für "interagieren" im Blick und in Reichweite (0 = keins). Es steht nur
   *   im Frame, solange die Taste dafür gedrückt ist, und bleibt dann bis zum Loslassen gleich
   *   (siehe InteractLatch).
   */
  sample(candidate: number): InputSample {
    const axis = (plus: Action, minus: Action): number =>
      (this.held.has(plus) ? 1 : 0) - (this.held.has(minus) ? 1 : 0);
    let moveX = quantizeAxis(axis('moveRight', 'moveLeft') + this.pad.moveX + this.touch.moveX);
    let moveZ = quantizeAxis(axis('moveForward', 'moveBack') + this.pad.moveZ + this.touch.moveZ);
    let buttons = this.buttons();
    if (this.seated) {
      // Im Fahrzeug bremst die Sprungtaste. Sprung und Sprint hätten dort keine Wirkung.
      if ((buttons & Button.Jump) !== 0) buttons |= Button.Handbrake;
      buttons &= ~(Button.Jump | Button.Sprint);
    } else if (this.sneak) {
      [moveX, moveZ] = limitAxes(moveX, moveZ, SNEAK_AXIS_MAX);
      // Sprinten wäre auch mit kleiner Auslenkung zu hören (7 m/s mal 0,44).
      buttons &= ~Button.Sprint;
    }
    const held = (buttons & Button.Interact) !== 0;
    if (!this.latch.update(held, validTarget(candidate), this.hidden || this.seated)) {
      buttons &= ~Button.Interact;
    }
    return {
      moveX,
      moveZ,
      yaw: quantizeYaw(this.yaw),
      pitch: quantizePitch(this.pitch),
      buttons,
      slot: this.selectedSlot,
      target: this.latch.target,
    };
  }
}
