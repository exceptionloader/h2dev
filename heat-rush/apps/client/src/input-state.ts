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

  private readonly held = new Set<Action>();
  private selectedSlot = 0;
  private slotCount = WEAPON_SLOTS;

  /** Gewählter Waffen-Slot (0 bis slotCount - 1). */
  get slot(): number {
    return this.selectedSlot;
  }

  /** Ob gerade gezielt wird (für die Kamera). Der Server liest dasselbe Bit aus dem Frame. */
  get aiming(): boolean {
    return (this.buttons() & Button.Aim) !== 0;
  }

  /** Taste oder Maustaste einer gehaltenen Aktion gedrückt oder losgelassen. */
  setHeld(action: Action, down: boolean): void {
    if (isEdgeAction(action)) return;
    if (down) this.held.add(action);
    else this.held.delete(action);
  }

  /** Einmalige Aktion (Waffe wählen oder weiterschalten). */
  trigger(action: Action): void {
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
    this.releaseAll();
  }

  /** Lässt alle Tasten und Sticks los. Blickrichtung und Waffen-Slot bleiben. */
  releaseAll(): void {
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
   * @param target Entität unter dem Fadenkreuz für "interagieren" (0 = keine)
   */
  sample(target: number): InputSample {
    const axis = (plus: Action, minus: Action): number =>
      (this.held.has(plus) ? 1 : 0) - (this.held.has(minus) ? 1 : 0);
    return {
      moveX: quantizeAxis(axis('moveRight', 'moveLeft') + this.pad.moveX + this.touch.moveX),
      moveZ: quantizeAxis(axis('moveForward', 'moveBack') + this.pad.moveZ + this.touch.moveZ),
      yaw: quantizeYaw(this.yaw),
      pitch: quantizePitch(this.pitch),
      buttons: this.buttons(),
      slot: this.selectedSlot,
      target: Number.isInteger(target) && target > 0 && target <= MAX_TARGET ? target : 0,
    };
  }
}
