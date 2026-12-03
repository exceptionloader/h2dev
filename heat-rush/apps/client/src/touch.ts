import { InputDevice } from '@heatrush/protocol';
import type { DeviceTracker } from './device';
import { bindText, byId, el } from './dom';
import { msg, type Message } from './i18n';
import { icon, type IconName } from './icons';
import {
  STICK_SNEAK_ZONE,
  TOUCH_BUTTONS,
  TouchState,
  isTouchButton,
  type TouchButton,
} from './touch-state';

/** Was der Knopf "interagieren" gerade zeigt. */
export interface TouchInteract {
  /** Symbol des Ziels, sonst das allgemeine Symbol. */
  readonly icon: IconName;
  /** Beschriftung. Im Versteck heißt der Knopf "verlassen". */
  readonly label: Message;
  /** Ob es gerade etwas zu tun gibt (Ziel im Blick oder im Versteck). */
  readonly available: boolean;
  /** Fortschritt der laufenden Interaktion 0 bis 1 (zählt der Server), null ohne. */
  readonly progress: number | null;
}

/**
 * Seit M5: Knöpfe der Polizei-Werkzeuge. Sie erscheinen nur, wenn sie gerade möglich sind
 * (Sirene am Steuer eines Dienstwagens, Sperre mit Stelle und ohne Abklingzeit, Nagelgurt zu
 * Fuß mit Gurt in der Hand). Ein Druck ist nur ein Wunsch, der Server prüft alles.
 */
export type TouchTool = 'siren' | 'roadblock' | 'spike';
const TOUCH_TOOLS: readonly TouchTool[] = ['siren', 'roadblock', 'spike'];
const TOOL_LABELS: Readonly<Record<TouchTool, Message>> = Object.freeze({
  siren: msg('police.siren'),
  roadblock: msg('police.roadblock'),
  spike: msg('police.spikeLay'),
});
const TOOL_ICONS: Readonly<Record<TouchTool, IconName>> = Object.freeze({
  siren: 'siren',
  roadblock: 'roadblock',
  spike: 'spike',
});
/** Knöpfe ohne Wirkung im Fahrzeug: Sie verschwinden dort (M5.md 6, Touch). */
const HIDDEN_WHEN_DRIVING: readonly TouchButton[] = [
  'fire',
  'aim',
  'reload',
  'switchWeapon',
  'surrender',
];
const HANDBRAKE_LABEL = msg('drive.handbrake');

const IDLE_INTERACT: TouchInteract = Object.freeze({
  icon: 'interact',
  label: msg('touch.interact'),
  available: false,
  progress: null,
});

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
  private readonly sneakRing = el('div', 'touch-sneak-ring');
  private readonly labels = new Map<TouchButton, HTMLElement>();
  private interact: TouchInteract = IDLE_INTERACT;
  private shownSneak = false;
  private readonly buttons = new Map<TouchButton, HTMLElement>();
  private readonly pressed = new Map<TouchButton, boolean>();
  private stickShown = false;
  private radius = 1;
  private enabled = false;
  private driving = false;
  private readonly tools = new Map<TouchTool, HTMLElement>();
  private onTool: ((tool: TouchTool) => void) | null = null;

  constructor(private readonly tracker: DeviceTracker) {
    this.state = new TouchState(window.innerWidth, 1);
    this.measure();
    // Innerer Ring: Bis hierhin ausgelenkt schleicht die Figur (kein Schritt-Geräusch).
    this.sneakRing.style.setProperty('--zone', String(STICK_SNEAK_ZONE));
    this.stick.append(this.sneakRing, this.knob);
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
      this.labels.set(name, label);
      this.root.append(button);
    }

    for (const tool of TOUCH_TOOLS) {
      const button = el('div', `touch-button touch-tool touch-${tool}`);
      button.dataset.tool = tool;
      button.setAttribute('role', 'button');
      bindText(button, TOOL_LABELS[tool], 'aria-label');
      const label = el('span', 'touch-label');
      bindText(label, TOOL_LABELS[tool]);
      button.append(icon(TOOL_ICONS[tool]), label);
      button.hidden = true;
      this.tools.set(tool, button);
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
      const toolHit = event.target instanceof Element ? event.target.closest('[data-tool]') : null;
      const tool = toolHit instanceof HTMLElement ? toolHit.dataset.tool : undefined;
      if (tool === 'siren' || tool === 'roadblock' || tool === 'spike') {
        this.onTool?.(tool);
        return;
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

  /**
   * Zeigt am Knopf "interagieren", was er gerade tut: das Symbol des Ziels, den Fortschritt als
   * Ring und im Versteck "verlassen". Der Knopf selbst bleibt eine gehaltene Taste. Was daraus
   * wird, entscheidet der Server.
   */
  setInteract(view: TouchInteract | null): void {
    const next = view ?? IDLE_INTERACT;
    const previous = this.interact;
    this.interact = next;
    const button = this.buttons.get('interact');
    const label = this.labels.get('interact');
    if (!button || !label) return;
    if (next.icon !== previous.icon) {
      button.querySelector('svg')?.replaceWith(icon(next.icon));
    }
    if (next.label !== previous.label) {
      bindText(button, next.label, 'aria-label');
      bindText(label, next.label);
    }
    if (next.available !== previous.available) {
      button.dataset.available = next.available ? 'true' : 'false';
    }
    if (next.progress !== previous.progress) {
      if (next.progress === null) button.style.removeProperty('--progress');
      else button.style.setProperty('--progress', next.progress.toFixed(3));
      button.classList.toggle('busy', next.progress !== null);
    }
  }

  /**
   * Seit M5: im Fahrzeug. Die Sprungtaste heißt dann Handbremse (input-state.ts), Waffenknöpfe
   * verschwinden. Der linke Stick lenkt und gibt Gas, wie zu Fuß die Bewegung.
   */
  setDriving(driving: boolean): void {
    if (driving === this.driving) return;
    this.driving = driving;
    for (const name of HIDDEN_WHEN_DRIVING) {
      const button = this.buttons.get(name);
      if (button) button.hidden = driving;
    }
    const jump = this.buttons.get('jump');
    const label = this.labels.get('jump');
    if (jump && label) {
      const text = driving ? HANDBRAKE_LABEL : BUTTON_LABELS.jump;
      bindText(jump, text, 'aria-label');
      bindText(label, text);
    }
  }

  /** Seit M5: welche Polizei-Knöpfe gerade möglich sind, und wer den Druck bekommt. */
  setTools(available: ReadonlySet<TouchTool>, onTool: (tool: TouchTool) => void): void {
    this.onTool = onTool;
    for (const [tool, button] of this.tools) {
      const show = available.has(tool);
      if (button.hidden === show) button.hidden = !show;
    }
  }

  /** Einmal pro Frame: Stick und gedrückte Knöpfe zeichnen. */
  render(): void {
    if (!this.enabled) return;
    const sneaking = this.state.sneaking;
    if (sneaking !== this.shownSneak) {
      this.shownSneak = sneaking;
      this.stick.classList.toggle('sneaking', sneaking);
    }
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
