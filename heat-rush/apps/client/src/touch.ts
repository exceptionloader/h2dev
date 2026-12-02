import { InputDevice } from '@heatrush/protocol';
import type { DeviceTracker } from './device';
import { bindText, byId, el } from './dom';
import { msg, type Message } from './i18n';
import { icon, type IconName } from './icons';
import { TOUCH_BUTTONS, TouchState, isTouchButton, type TouchButton } from './touch-state';

const BUTTON_LABELS: Readonly<Record<TouchButton, Message>> = Object.freeze({
  fire: msg('touch.fire'),
  aim: msg('touch.aim'),
  jump: msg('touch.jump'),
  interact: msg('touch.interact'),
  surrender: msg('touch.surrender'),
  reload: msg('touch.reload'),
  switchWeapon: msg('touch.switchWeapon'),
});

const BUTTON_ICONS: Readonly<Record<TouchButton, IconName>> = Object.freeze({
  fire: 'fire',
  aim: 'aim',
  jump: 'jump',
  interact: 'interact',
  surrender: 'surrender',
  reload: 'reload',
  switchWeapon: 'switchWeapon',
});

/** Radius des Sticks als Anteil der kürzeren Bildschirmseite, mit Grenzen in Pixeln. */
function stickRadius(width: number, height: number): number {
  return Math.max(36, Math.min(72, Math.min(width, height) * 0.14));
}

/**
 * Touch-Bedienung im Querformat (Prompt 6a): links der virtuelle Stick, die rechte Hälfte dreht
 * die Blickrichtung, dazu feste Knöpfe. Die Lage der Knöpfe und die Sicherheitsränder von
 * Discord (--discord-safe-area-inset-*) stehen in style.css.
 *
 * Diese Klasse übersetzt nur Zeiger-Ereignisse. Die Regeln (welcher Finger was tut) stehen in
 * touch-state.ts und sind dort ohne Browser getestet.
 */
export class TouchControls {
  readonly state: TouchState;
  private readonly root = byId('touch');
  private readonly stick = el('div', 'touch-stick');
  private readonly knob = el('div', 'touch-knob');
  private readonly buttons = new Map<TouchButton, HTMLElement>();
  private readonly pressed = new Map<TouchButton, boolean>();
  private stickShown = false;
  private radius = 1;
  private enabled = false;

  constructor(private readonly tracker: DeviceTracker) {
    this.state = new TouchState(window.innerWidth, 1);
    this.measure();
    this.stick.append(this.knob);
    this.root.append(this.stick);
    for (const name of TOUCH_BUTTONS) {
      // Kein <button>: Der Browser soll hier weder Fokus setzen noch Klicks erzeugen. Die
      // Knöpfe reagieren allein auf Zeiger-Ereignisse, mehrere gleichzeitig.
      const button = el('div', `touch-button touch-${name}`);
      button.dataset.touch = name;
      button.setAttribute('role', 'button');
      bindText(button, BUTTON_LABELS[name], 'aria-label');
      const label = el('span', 'touch-label');
      bindText(label, BUTTON_LABELS[name]);
      button.append(icon(BUTTON_ICONS[name]), label);
      this.buttons.set(name, button);
      this.root.append(button);
    }

    const root = this.root;
    root.addEventListener('pointerdown', (event) => {
      if (event.pointerType === 'touch') {
        this.tracker.note(InputDevice.Touch);
        // Der erste Finger einer neuen Berührung: Kein anderer liegt mehr auf. Was die Bedienung
        // jetzt noch als gedrückt führt, hat sein Loslassen verpasst.
        if (event.isPrimary) this.state.releasePointers();
      }
      // Verhindert die nachgemachten Maus-Ereignisse (und damit einen Klick auf das Spielfeld).
      event.preventDefault();
      try {
        // Alle weiteren Ereignisse dieses Fingers kommen hier an, auch über anderen Elementen.
        root.setPointerCapture(event.pointerId);
      } catch {
        // Der Zeiger ist schon wieder weg. Dann kommt auch kein weiteres Ereignis.
      }
      const hit = event.target instanceof Element ? event.target.closest('[data-touch]') : null;
      const name = hit instanceof HTMLElement ? hit.dataset.touch : undefined;
      this.state.pointerDown(
        event.pointerId,
        event.clientX,
        event.clientY,
        isTouchButton(name) ? name : null,
      );
    });
    root.addEventListener('pointermove', (event) => {
      this.state.pointerMove(event.pointerId, event.clientX, event.clientY);
    });
    const release = (event: PointerEvent): void => this.state.pointerUp(event.pointerId);
    root.addEventListener('pointerup', release);
    root.addEventListener('pointercancel', release);
    // Langes Drücken öffnet sonst das Kontextmenü des Browsers.
    root.addEventListener('contextmenu', (event) => event.preventDefault());
    window.addEventListener('resize', () => this.measure());
  }

  /** Übernimmt die Bildschirmgröße. Der gezeichnete Stick ist genauso groß wie der gerechnete. */
  private measure(): void {
    this.radius = stickRadius(window.innerWidth, window.innerHeight);
    this.state.resize(window.innerWidth, this.radius);
    this.root.style.setProperty('--stick-radius', `${this.radius}px`);
  }

  get visible(): boolean {
    return this.enabled;
  }

  /** Zeigt oder versteckt die Bedienung. Beim Verstecken wird alles losgelassen. */
  setVisible(visible: boolean): void {
    if (visible === this.enabled) return;
    this.enabled = visible;
    this.root.hidden = !visible;
    document.body.classList.toggle('touch', visible);
    if (!visible) this.state.reset();
  }

  /** Einmal pro Frame: Stick und gedrückte Knöpfe zeichnen. */
  render(): void {
    if (!this.enabled) return;
    const stick = this.state.stick;
    if (stick) {
      // Der Stick sitzt dort, wo der Finger aufgesetzt hat.
      this.stick.style.left = `${stick.originX - this.radius}px`;
      this.stick.style.top = `${stick.originY - this.radius}px`;
      this.stick.style.bottom = 'auto';
      const dx = stick.knobX - stick.originX;
      const dy = stick.knobY - stick.originY;
      this.knob.style.transform = `translate(${dx.toFixed(1)}px, ${dy.toFixed(1)}px)`;
      this.stickShown = true;
    } else if (this.stickShown) {
      // Zurück an den festen Platz aus dem Stylesheet.
      this.stick.style.left = '';
      this.stick.style.top = '';
      this.stick.style.bottom = '';
      this.knob.style.transform = '';
      this.stickShown = false;
    }
    for (const [name, button] of this.buttons) {
      const held = this.state.isHeld(name);
      if (this.pressed.get(name) === held) continue;
      this.pressed.set(name, held);
      button.setAttribute('aria-pressed', held ? 'true' : 'false');
    }
  }
}
