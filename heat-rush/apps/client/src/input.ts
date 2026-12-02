import type { InputSample } from '@heatrush/client-core';
import { Button, InputDevice } from '@heatrush/protocol';
import {
  buildLookup,
  isEdgeAction,
  isPointerCode,
  mouseCode,
  wheelCode,
  type Action,
} from './bindings';
import type { DeviceTracker } from './device';
import { InputState, NO_SOURCE, type AnalogSource } from './input-state';
import type { SettingsStore } from './settings';
import type { TouchControls } from './touch';

/** Bogenmaß pro Pixel Mausbewegung bei Empfindlichkeit 1. */
const MOUSE_SENSITIVITY = 0.0022;
/** Bogenmaß pro Pixel Fingerbewegung bei Empfindlichkeit 1. Fester Faktor, keine Kurve. */
const TOUCH_SENSITIVITY = 0.0045;
/** Bogenmaß pro Sekunde bei voll ausgelenktem rechten Stick. */
const PAD_LOOK_SPEED = 2.8;
const PAD_DEADZONE = 0.18;
/** Ab diesem Wert gilt ein analoger Trigger als gedrückt. */
const PAD_TRIGGER = 0.5;
/**
 * Das Mausrad kennt kein "gehalten". Liegt eine gehaltene Aktion darauf (z. B. Springen), gilt
 * sie pro Raste so lange als gedrückt. Das sind drei Ticks: Mindestens einer sieht die Taste.
 */
const WHEEL_PULSE_MS = 100;

// Standard-Belegung eines Gamepads (Gamepad.mapping === 'standard').
const PAD = {
  a: 0,
  b: 1,
  x: 2,
  y: 3,
  leftBumper: 4,
  rightBumper: 5,
  leftTrigger: 6,
  rightTrigger: 7,
  leftStick: 10,
} as const;

function stick(value: number | undefined): number {
  const raw = value ?? 0;
  const magnitude = Math.abs(raw);
  if (!(magnitude >= PAD_DEADZONE)) return 0; // auch NaN
  return (Math.sign(raw) * (Math.min(1, magnitude) - PAD_DEADZONE)) / (1 - PAD_DEADZONE);
}

export interface InputOptions {
  canvas: HTMLCanvasElement;
  settings: SettingsStore;
  tracker: DeviceTracker;
  touch: TouchControls;
  /** true, solange ein Menü offen ist: Dann gehen Tasten an das Menü, nicht an die Figur. */
  isBlocked: () => boolean;
}

/**
 * Tastatur, Maus, Gamepad und Touch. Liefert nur Eingaben in Protokoll-Einheiten. Was daraus
 * wird (Position, Schuss, Verhaftung), entscheidet die Simulation, maßgeblich die auf dem Server.
 */
export class InputController {
  readonly state = new InputState();

  private readonly canvas: HTMLCanvasElement;
  private readonly settings: SettingsStore;
  private readonly tracker: DeviceTracker;
  private readonly touch: TouchControls;
  private readonly isBlocked: () => boolean;
  private lookup: ReadonlyMap<string, Action>;
  /** Gedrückte Codes mit der Aktion, die sie beim Drücken ausgelöst haben. */
  private readonly down = new Map<string, Action>();
  /** Mausrad-Impulse: Code und Zeitpunkt, zu dem er wieder "losgelassen" wird. */
  private readonly pulses = new Map<string, number>();
  private padAllowed = true;
  private padBumpers = 0;
  private lastUpdateMs: number | null = null;

  constructor(options: InputOptions) {
    this.canvas = options.canvas;
    this.settings = options.settings;
    this.tracker = options.tracker;
    this.touch = options.touch;
    this.isBlocked = options.isBlocked;
    this.lookup = buildLookup(this.settings.current.bindings);
    this.settings.subscribe((settings) => {
      this.lookup = buildLookup(settings.bindings);
      // Eine Taste, die während des Umbelegens unten war, soll nicht hängen bleiben.
      this.release();
    });

    const canvas = this.canvas;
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
      const factor = MOUSE_SENSITIVITY * this.settings.current.sensitivity;
      this.state.look(event.movementX * factor, -event.movementY * factor);
    });
    document.addEventListener('mousedown', (event) => {
      // Maustasten zählen nur mit gefangener Maus. Der Klick, der sie fängt, feuert nicht.
      if (!this.pointerLocked || this.isBlocked()) return;
      const code = mouseCode(event.button);
      if (code === null) return;
      event.preventDefault();
      this.tracker.note(InputDevice.MouseKeyboard);
      this.press(code);
    });
    document.addEventListener('mouseup', (event) => {
      const code = mouseCode(event.button);
      if (code !== null) this.lift(code);
    });
    canvas.addEventListener(
      'wheel',
      (event) => {
        if (!this.pointerLocked || this.isBlocked()) return;
        // Das Rad würde sonst die Seite scrollen oder zoomen.
        event.preventDefault();
        const code = wheelCode(event.deltaY);
        if (code === null) return;
        const action = this.lookup.get(code);
        if (action === undefined) return;
        if (isEdgeAction(action)) {
          this.state.trigger(action);
        } else {
          this.press(code);
          this.pulses.set(code, performance.now() + WHEEL_PULSE_MS);
        }
      },
      { passive: false },
    );
    // Die rechte Maustaste zielt. Das Kontextmenü würde die Maus wieder freigeben.
    canvas.addEventListener('contextmenu', (event) => event.preventDefault());
    canvas.addEventListener('click', (event) => {
      if (this.pointerLocked || this.isBlocked()) return;
      // Ein Finger fängt keine Maus: Auf Touch-Geräten liegt die Touch-Bedienung über dem Bild.
      if (event instanceof PointerEvent && event.pointerType === 'touch') return;
      // Ältere Browser liefern kein Promise. Ein abgelehnter Versuch ist harmlos.
      Promise.resolve(canvas.requestPointerLock()).catch(() => undefined);
    });
  }

  get pointerLocked(): boolean {
    return document.pointerLockElement === this.canvas;
  }

  get yaw(): number {
    return this.state.yaw;
  }

  get pitch(): number {
    return this.state.pitch;
  }

  /** Neue Verbindung: Blickrichtung vom Spawn übernehmen und alte Tasten vergessen. */
  reset(yaw: number): void {
    this.release();
    this.state.reset(yaw);
  }

  /** Lässt alle Tasten, Sticks und Finger los. Blickrichtung und Waffen-Slot bleiben. */
  release(): void {
    this.down.clear();
    this.pulses.clear();
    this.touch.state.reset();
    this.state.releaseAll();
  }

  /** Einmal pro Frame: Gamepad und Touch abfragen. Sticks drehen mit der Frame-Zeit. */
  update(nowMs: number): void {
    const dt = this.lastUpdateMs === null ? 0 : Math.min(0.1, (nowMs - this.lastUpdateMs) / 1000);
    this.lastUpdateMs = nowMs;

    for (const [code, until] of this.pulses) {
      if (nowMs < until) continue;
      this.pulses.delete(code);
      this.lift(code);
    }

    if (this.isBlocked()) {
      this.state.pad = NO_SOURCE;
      this.state.touch = NO_SOURCE;
      this.touch.state.reset();
      return;
    }
    this.updatePad(dt);
    this.updateTouch();
  }

  /**
   * Wird von GameClient einmal pro Simulations-Tick aufgerufen.
   *
   * @param target Entität unter dem Fadenkreuz in Reichweite (0 = keine)
   */
  sample(target: number): InputSample {
    return this.state.sample(target);
  }

  private press(code: string): void {
    const action = this.lookup.get(code);
    if (action === undefined) return;
    if (isEdgeAction(action)) {
      this.state.trigger(action);
      return;
    }
    this.down.set(code, action);
    this.state.setHeld(action, true);
  }

  private lift(code: string): void {
    const action = this.down.get(code);
    if (action === undefined) return;
    this.down.delete(code);
    // Die Aktion bleibt gehalten, solange ihre zweite Taste noch unten ist.
    for (const other of this.down.values()) {
      if (other === action) return;
    }
    this.state.setHeld(action, false);
  }

  private onKey(event: KeyboardEvent, down: boolean): void {
    if (!down) {
      this.lift(event.code);
      return;
    }
    if (this.isBlocked() || isPointerCode(event.code)) return;
    if (!this.lookup.has(event.code)) return;
    // Eingabefelder und Browser-Kürzel (z. B. Strg+R) nicht abfangen.
    if (event.target instanceof HTMLInputElement || event.target instanceof HTMLSelectElement) {
      return;
    }
    if (this.isShortcut(event)) return;
    // Leertaste und Pfeiltasten würden sonst die Seite scrollen.
    event.preventDefault();
    this.tracker.note(InputDevice.MouseKeyboard);
    // Die Tastenwiederholung des Betriebssystems ist kein neuer Tastendruck.
    if (event.repeat) return;
    this.press(event.code);
  }

  /**
   * Gehört dieser Tastendruck dem Browser (Strg+R, Alt+Pfeil)? Eine Zusatztaste zählt nicht,
   * wenn sie selbst im Spiel etwas tut: Wer mit Strg schleicht, läuft dabei mit W los, und Strg
   * allein meldet der Browser auch schon mit gesetztem ctrlKey.
   */
  private isShortcut(event: KeyboardEvent): boolean {
    const used = (left: string, right: string): boolean =>
      [left, right].some(
        (code) => event.code === code || this.down.has(code) || this.lookup.has(code),
      );
    if (event.ctrlKey && !used('ControlLeft', 'ControlRight')) return true;
    if (event.altKey && !used('AltLeft', 'AltRight')) return true;
    return event.metaKey && !used('MetaLeft', 'MetaRight');
  }

  private updatePad(dt: number): void {
    const pad = this.readPad();
    if (!pad) {
      this.state.pad = NO_SOURCE;
      this.padBumpers = 0;
      return;
    }
    const pressed = (index: number): boolean => pad.buttons[index]?.pressed === true;
    const pulled = (index: number): boolean =>
      pressed(index) || (pad.buttons[index]?.value ?? 0) >= PAD_TRIGGER;

    let buttons = 0;
    if (pressed(PAD.a)) buttons |= Button.Jump;
    if (pressed(PAD.leftStick)) buttons |= Button.Sprint;
    if (pulled(PAD.rightTrigger)) buttons |= Button.Fire;
    if (pulled(PAD.leftTrigger)) buttons |= Button.Aim;
    if (pressed(PAD.x)) buttons |= Button.Reload;
    if (pressed(PAD.y)) buttons |= Button.Interact;
    // B halten: ergeben. Wie lange gehalten werden muss, zählt der Server.
    if (pressed(PAD.b)) buttons |= Button.Surrender;
    const source: AnalogSource = {
      moveX: stick(pad.axes[0]),
      moveZ: -stick(pad.axes[1]) + 0,
      buttons,
    };
    this.state.pad = source;

    // Schultertasten schalten die Waffe weiter, einmal pro Druck.
    const bumpers = (pressed(PAD.leftBumper) ? 1 : 0) | (pressed(PAD.rightBumper) ? 2 : 0);
    const fresh = bumpers & ~this.padBumpers;
    this.padBumpers = bumpers;
    if ((fresh & 1) !== 0) this.state.cycleSlot(-1);
    if ((fresh & 2) !== 0) this.state.cycleSlot(1);

    const lookX = stick(pad.axes[2]);
    const lookY = stick(pad.axes[3]);
    const used = source.moveX !== 0 || source.moveZ !== 0 || buttons !== 0 || bumpers !== 0;
    if (used || lookX !== 0 || lookY !== 0) this.tracker.note(InputDevice.Gamepad);
    const turn = PAD_LOOK_SPEED * dt;
    this.state.look(lookX * turn, -lookY * turn);
  }

  private updateTouch(): void {
    if (!this.touch.visible) {
      this.state.touch = NO_SOURCE;
      return;
    }
    const touch = this.touch.state;
    this.state.touch = touch.source;
    const look = touch.takeLook();
    // Fingerbewegung mal fester Faktor: kein Abbremsen über Zielen, kein Nachführen (Prompt 6a).
    const factor = TOUCH_SENSITIVITY * this.settings.current.sensitivity;
    this.state.look(look.dx * factor, -look.dy * factor);
    const steps = touch.takeSlotSteps();
    for (let i = 0; i < steps; i++) this.state.cycleSlot(1);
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
