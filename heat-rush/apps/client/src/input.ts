import {
  pitchToRadians,
  quantizeAxis,
  quantizePitch,
  quantizeYaw,
  type InputSample,
} from '@heatrush/client-core';
import { Button, InputDevice, PITCH_LIMIT } from '@heatrush/protocol';

const TWO_PI = Math.PI * 2;
const MAX_PITCH = pitchToRadians(PITCH_LIMIT);
/** Leicht nach unten geneigt, damit die Kamera beim Start hinter und über der Figur steht. */
const START_PITCH = -0.3;
/** Bogenmaß pro Pixel Mausbewegung. */
const MOUSE_SENSITIVITY = 0.0022;
/** Bogenmaß pro Sekunde bei voll ausgelenktem rechten Stick. */
const PAD_LOOK_SPEED = 2.8;
const PAD_DEADZONE = 0.18;

const KEYS = {
  forward: ['KeyW', 'ArrowUp'],
  back: ['KeyS', 'ArrowDown'],
  left: ['KeyA', 'ArrowLeft'],
  right: ['KeyD', 'ArrowRight'],
  sprint: ['ShiftLeft', 'ShiftRight'],
  jump: ['Space'],
} as const;
const GAME_KEYS: ReadonlySet<string> = new Set(Object.values(KEYS).flat());

interface PadState {
  moveX: number;
  moveZ: number;
  jump: boolean;
  sprint: boolean;
}
const NO_PAD: PadState = { moveX: 0, moveZ: 0, jump: false, sprint: false };

function stick(value: number | undefined): number {
  const raw = value ?? 0;
  const magnitude = Math.abs(raw);
  if (magnitude < PAD_DEADZONE) return 0;
  return (Math.sign(raw) * (magnitude - PAD_DEADZONE)) / (1 - PAD_DEADZONE);
}

/**
 * Tastatur, Maus und Gamepad. Liefert nur Eingaben in Protokoll-Einheiten. Was daraus wird
 * (Position, Tempo), entscheidet die Simulation, maßgeblich die auf dem Server.
 */
export class InputController {
  /** Blickrichtung in Bogenmaß. Yaw 0 blickt nach +Z, positiver Pitch nach oben. */
  yaw = 0;
  pitch = START_PITCH;

  private readonly keys = new Set<string>();
  private pad: PadState = NO_PAD;
  private padAllowed = true;
  private lastUpdateMs: number | null = null;
  private lastDevice: InputDevice = InputDevice.MouseKeyboard;

  constructor(private readonly canvas: HTMLCanvasElement) {
    window.addEventListener('keydown', (event) => this.onKey(event, true));
    window.addEventListener('keyup', (event) => this.onKey(event, false));
    // Ohne Fokus kommt kein keyup mehr an. Tasten würden sonst "hängen bleiben".
    window.addEventListener('blur', () => this.release());
    document.addEventListener('visibilitychange', () => this.release());
    document.addEventListener('pointerlockchange', () => {
      if (!this.pointerLocked) this.release();
    });
    document.addEventListener('mousemove', (event) => {
      if (!this.pointerLocked) return;
      this.lastDevice = InputDevice.MouseKeyboard;
      this.look(event.movementX * MOUSE_SENSITIVITY, -event.movementY * MOUSE_SENSITIVITY);
    });
    canvas.addEventListener('click', () => {
      if (this.pointerLocked) return;
      // Ältere Browser liefern kein Promise. Ein abgelehnter Versuch ist harmlos.
      Promise.resolve(canvas.requestPointerLock()).catch(() => undefined);
    });
  }

  get pointerLocked(): boolean {
    return document.pointerLockElement === this.canvas;
  }

  /**
   * Gerät, von dem die letzte Eingabe kam. Der Client nennt es beim Anmelden. Der Server
   * benutzt die Angabe nur für die Auswertung, sie bringt keinen Vorteil.
   */
  get device(): InputDevice {
    return this.lastDevice;
  }

  /** Neue Verbindung: Blickrichtung vom Spawn übernehmen und alte Tasten vergessen. */
  reset(yaw: number): void {
    this.yaw = yaw;
    this.pitch = START_PITCH;
    this.release();
  }

  /** Einmal pro Frame: Gamepad abfragen. Der rechte Stick dreht mit der Frame-Zeit. */
  update(nowMs: number): void {
    const dt = this.lastUpdateMs === null ? 0 : Math.min(0.1, (nowMs - this.lastUpdateMs) / 1000);
    this.lastUpdateMs = nowMs;
    const pad = this.readPad();
    if (!pad) {
      this.pad = NO_PAD;
      return;
    }
    const pressed = (index: number): boolean => pad.buttons[index]?.pressed === true;
    this.pad = {
      moveX: stick(pad.axes[0]),
      moveZ: -stick(pad.axes[1]),
      jump: pressed(0),
      // Linker Stick gedrückt oder rechte Schultertaste
      sprint: pressed(10) || pressed(5),
    };
    const lookX = stick(pad.axes[2]);
    const lookY = stick(pad.axes[3]);
    const used = this.pad.moveX !== 0 || this.pad.moveZ !== 0 || this.pad.jump || this.pad.sprint;
    if (used || lookX !== 0 || lookY !== 0) this.lastDevice = InputDevice.Gamepad;
    const turn = PAD_LOOK_SPEED * dt;
    this.look(lookX * turn, -lookY * turn);
  }

  /** Wird von GameClient einmal pro Simulations-Tick aufgerufen. */
  sample(): InputSample {
    const key = (codes: readonly string[]): boolean => codes.some((code) => this.keys.has(code));
    const axis = (plus: readonly string[], minus: readonly string[]): number =>
      (key(plus) ? 1 : 0) - (key(minus) ? 1 : 0);
    let buttons = 0;
    if (key(KEYS.jump) || this.pad.jump) buttons |= Button.Jump;
    if (key(KEYS.sprint) || this.pad.sprint) buttons |= Button.Sprint;
    return {
      moveX: quantizeAxis(axis(KEYS.right, KEYS.left) + this.pad.moveX),
      moveZ: quantizeAxis(axis(KEYS.forward, KEYS.back) + this.pad.moveZ),
      yaw: quantizeYaw(this.yaw),
      pitch: quantizePitch(this.pitch),
      buttons,
      // Waffenwahl und Interaktion bekommen ihre Tasten mit dem Kampf (M2).
      slot: 0,
      target: 0,
    };
  }

  /** Lässt alle Tasten und Sticks los. Die Blickrichtung bleibt. */
  private release(): void {
    this.keys.clear();
    this.pad = NO_PAD;
  }

  private look(deltaYaw: number, deltaPitch: number): void {
    const yaw = (this.yaw + deltaYaw) % TWO_PI;
    this.yaw = yaw < 0 ? yaw + TWO_PI : yaw;
    this.pitch = Math.max(-MAX_PITCH, Math.min(MAX_PITCH, this.pitch + deltaPitch));
  }

  private onKey(event: KeyboardEvent, down: boolean): void {
    if (!GAME_KEYS.has(event.code)) return;
    if (!down) {
      this.keys.delete(event.code);
      return;
    }
    // Eingabefelder und Browser-Kürzel (z. B. Strg+W) nicht abfangen.
    if (event.target instanceof HTMLInputElement) return;
    if (event.ctrlKey || event.metaKey || event.altKey) return;
    // Leertaste und Pfeiltasten würden sonst die Seite scrollen.
    event.preventDefault();
    this.keys.add(event.code);
    this.lastDevice = InputDevice.MouseKeyboard;
  }

  private readPad(): Gamepad | null {
    if (!this.padAllowed) return null;
    try {
      for (const pad of navigator.getGamepads()) {
        if (pad?.connected && pad.mapping === 'standard') return pad;
      }
    } catch {
      // In einem iframe ohne Gamepad-Freigabe wirft der Browser. Dann nicht weiter abfragen.
      this.padAllowed = false;
    }
    return null;
  }
}
