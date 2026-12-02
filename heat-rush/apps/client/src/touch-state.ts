import { Button, MOVE_AXIS_MAX } from '@heatrush/protocol';
import { SNEAK_AXIS_MAX, type AnalogSource } from './input-state';

/** Feste Knöpfe der Touch-Bedienung (Prompt 6a). */
export const TOUCH_BUTTONS = [
  'fire',
  'aim',
  'jump',
  'interact',
  'surrender',
  'reload',
  'switchWeapon',
] as const;
export type TouchButton = (typeof TOUCH_BUTTONS)[number];

export function isTouchButton(value: unknown): value is TouchButton {
  return typeof value === 'string' && (TOUCH_BUTTONS as readonly string[]).includes(value);
}

/** Knöpfe, die gelten, solange ein Finger darauf liegt. */
const HOLD_BITS: Readonly<Partial<Record<TouchButton, number>>> = Object.freeze({
  fire: Button.Fire,
  jump: Button.Jump,
  interact: Button.Interact,
  surrender: Button.Surrender,
  reload: Button.Reload,
});

/** Innerhalb dieses Anteils des Stick-Radius gilt der Stick als nicht ausgelenkt. */
const STICK_DEADZONE = 0.12;
/** Ab diesem Anteil des Radius sprintet die Figur (äußerer Ring des Sticks). */
export const STICK_SPRINT_ZONE = 0.92;
/**
 * Innerer Bereich des Sticks: Bis zu diesem Anteil des Radius schleicht die Figur (Entwurf M3,
 * Abschnitt 6). Der Stick zeigt die Grenze als Ring. Der Server hört nur am Tempo, ob jemand
 * schleicht: Deshalb bleibt die Auslenkung hier sicher unter der Grenze aus input-state.ts.
 */
export const STICK_SNEAK_ZONE = 0.45;
const SNEAK_MAGNITUDE = SNEAK_AXIS_MAX / MOVE_AXIS_MAX;
/** Mehr Finger verfolgt die Bedienung nicht (Schutz vor endlos vielen erfundenen Zeiger-IDs). */
const MAX_POINTERS = 10;

type Role = 'stick' | 'look' | 'button' | 'idle';

interface Pointer {
  role: Role;
  button: TouchButton | null;
  /** Ob Ziehen mit diesem Finger die Blickrichtung dreht. */
  looks: boolean;
  lastX: number;
  lastY: number;
}

export interface StickView {
  /** Mittelpunkt des Sticks (dort hat der Finger aufgesetzt) und Lage des Knaufs, in Pixeln. */
  originX: number;
  originY: number;
  knobX: number;
  knobY: number;
}

/**
 * Zustand der Touch-Bedienung, ohne Browser. Links ein virtueller Stick (er entsteht dort, wo
 * der Finger aufsetzt), die rechte Bildschirmhälfte dreht die Blickrichtung, dazu feste Knöpfe.
 * Jeder Finger wird über seine Zeiger-ID einzeln verfolgt: Laufen, Zielen und Feuern gehen
 * gleichzeitig.
 *
 * Bewusst nicht enthalten (Prompt 6a): kein Abbremsen des Fadenkreuzes, kein Nachführen auf
 * Ziele, kein automatisches Feuern. Die Blickbewegung ist die Fingerbewegung mal einem festen
 * Faktor, und "Feuer" gilt genau so lange, wie ein Finger auf dem Knopf liegt.
 */
export class TouchState {
  private readonly pointers = new Map<number, Pointer>();
  private stickId: number | null = null;
  private stickOriginX = 0;
  private stickOriginY = 0;
  private stickX = 0;
  private stickY = 0;
  private stickSprint = false;
  private stickSneak = false;
  private lookX = 0;
  private lookY = 0;
  private slotSteps = 0;
  private aimToggle = false;

  constructor(
    private width: number,
    private stickRadius: number,
  ) {}

  /** Neue Bildschirmgröße (Drehen des Geräts, Größenänderung des Fensters). */
  resize(width: number, stickRadius: number): void {
    if (width > 0) this.width = width;
    if (stickRadius > 0) this.stickRadius = stickRadius;
  }

  pointerDown(id: number, x: number, y: number, button: TouchButton | null): void {
    if (!Number.isFinite(x) || !Number.isFinite(y)) return;
    if (this.pointers.has(id) || this.pointers.size >= MAX_POINTERS) return;
    const rightHalf = x >= this.width / 2;
    let role: Role;
    if (button !== null) {
      role = 'button';
      // Zielen ist ein Schalter: Halten, Ziehen und Feuern bräuchte sonst drei Finger.
      if (button === 'aim') this.aimToggle = !this.aimToggle;
      if (button === 'switchWeapon') this.slotSteps++;
    } else if (rightHalf) {
      role = 'look';
    } else if (this.stickId === null) {
      role = 'stick';
      this.stickId = id;
      this.stickOriginX = x;
      this.stickOriginY = y;
      this.stickX = 0;
      this.stickY = 0;
      this.stickSprint = false;
      this.stickSneak = false;
    } else {
      // Ein zweiter Finger links hat keine Aufgabe. Er wird gemerkt, damit sein Loslassen
      // nichts anderes beendet.
      role = 'idle';
    }
    // Auch ein Finger auf einem Knopf der rechten Hälfte dreht beim Ziehen die Blickrichtung:
    // So lässt sich mit einem Daumen feuern und gleichzeitig nachziehen.
    const looks = role === 'look' || (role === 'button' && rightHalf);
    this.pointers.set(id, { role, button, looks, lastX: x, lastY: y });
  }

  pointerMove(id: number, x: number, y: number): void {
    const pointer = this.pointers.get(id);
    if (!pointer || !Number.isFinite(x) || !Number.isFinite(y)) return;
    if (pointer.looks) {
      this.lookX += x - pointer.lastX;
      this.lookY += y - pointer.lastY;
    }
    pointer.lastX = x;
    pointer.lastY = y;
    if (pointer.role === 'stick') this.updateStick(x, y);
  }

  pointerUp(id: number): void {
    const pointer = this.pointers.get(id);
    if (!pointer) return;
    this.pointers.delete(id);
    if (pointer.role === 'stick') {
      this.stickId = null;
      this.stickX = 0;
      this.stickY = 0;
      this.stickSprint = false;
      this.stickSneak = false;
    }
  }

  /**
   * Vergisst alle Finger, behält aber, was noch nicht abgeholt ist. Für den Fall, dass ein
   * Loslassen nie ankam (der Browser hat die Berührung an eine Systemgeste abgegeben): Sonst
   * liefe die Figur mit einem "hängenden" Stick für immer weiter.
   */
  releasePointers(): void {
    this.pointers.clear();
    this.stickId = null;
    this.stickX = 0;
    this.stickY = 0;
    this.stickSprint = false;
    this.stickSneak = false;
  }

  /** Schaltet Zielen aus (K. o., Zelle): Nach dem Wiedereinstieg beginnt die Figur ohne Zoom. */
  releaseAim(): void {
    this.aimToggle = false;
  }

  /** Lässt alles los (Fokus verloren, Einstellungen geöffnet). Der Zielen-Schalter bleibt. */
  reset(): void {
    this.releasePointers();
    this.lookX = 0;
    this.lookY = 0;
    this.slotSteps = 0;
  }

  private updateStick(x: number, y: number): void {
    const dx = (x - this.stickOriginX) / this.stickRadius;
    const dy = (y - this.stickOriginY) / this.stickRadius;
    const length = Math.hypot(dx, dy);
    if (!(length > STICK_DEADZONE)) {
      this.stickX = 0;
      this.stickY = 0;
      this.stickSprint = false;
      this.stickSneak = false;
      return;
    }
    const clamped = Math.min(1, length);
    this.stickSneak = length < STICK_SNEAK_ZONE;
    // Hinter der Totzone bei 0 beginnen, damit langsames Gehen möglich bleibt.
    let magnitude = (clamped - STICK_DEADZONE) / (1 - STICK_DEADZONE);
    // Im inneren Bereich nie schneller als lautlos, auch wenn sich die Kurve einmal ändert.
    if (this.stickSneak) magnitude = Math.min(magnitude, SNEAK_MAGNITUDE);
    const scale = magnitude / length;
    this.stickX = dx * scale;
    this.stickY = dy * scale;
    this.stickSprint = length >= STICK_SPRINT_ZONE;
  }

  isHeld(button: TouchButton): boolean {
    if (button === 'aim') return this.aimToggle;
    for (const pointer of this.pointers.values()) {
      if (pointer.button === button) return true;
    }
    return false;
  }

  /** Ob der Stick im inneren Bereich steht: Die Figur schleicht (kein Schritt-Geräusch). */
  get sneaking(): boolean {
    return this.stickSneak;
  }

  /** Achsen und Tasten für den Eingabe-Frame. Auf dem Bildschirm zeigt +Y nach unten. */
  get source(): AnalogSource {
    let buttons = this.aimToggle ? Button.Aim : 0;
    if (this.stickSprint) buttons |= Button.Sprint;
    for (const pointer of this.pointers.values()) {
      if (pointer.button !== null) buttons |= HOLD_BITS[pointer.button] ?? 0;
    }
    // "+ 0" macht aus -0 eine 0.
    return { moveX: this.stickX, moveZ: -this.stickY + 0, buttons };
  }

  /** Lage des Sticks für die Darstellung, null ohne Finger auf dem Stick. */
  get stick(): StickView | null {
    if (this.stickId === null) return null;
    const pointer = this.pointers.get(this.stickId);
    if (!pointer) return null;
    let dx = pointer.lastX - this.stickOriginX;
    let dy = pointer.lastY - this.stickOriginY;
    const length = Math.hypot(dx, dy);
    if (length > this.stickRadius) {
      dx *= this.stickRadius / length;
      dy *= this.stickRadius / length;
    }
    return {
      originX: this.stickOriginX,
      originY: this.stickOriginY,
      knobX: this.stickOriginX + dx,
      knobY: this.stickOriginY + dy,
    };
  }

  /** Seit dem letzten Aufruf gezogene Strecke in Pixeln (rechts und unten positiv). */
  takeLook(): { dx: number; dy: number } {
    const look = { dx: this.lookX, dy: this.lookY };
    this.lookX = 0;
    this.lookY = 0;
    return look;
  }

  /** Wie oft seit dem letzten Aufruf "Waffe wechseln" getippt wurde. */
  takeSlotSteps(): number {
    const steps = this.slotSteps;
    this.slotSteps = 0;
    return steps;
  }
}
