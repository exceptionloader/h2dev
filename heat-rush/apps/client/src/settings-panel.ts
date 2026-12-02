import { LOCALES, isLocale, type Locale } from '@heatrush/content';
import {
  ACTIONS,
  ACTION_LABELS,
  BINDINGS_PER_ACTION,
  DEFAULT_BINDINGS,
  codeLabel,
  isBindableCode,
  mouseCode,
  rebind,
  wheelCode,
  type Action,
} from './bindings';
import { bindText, byId, el } from './dom';
import { msg, onLocaleChange, t, tm, type Message } from './i18n';
import { icon } from './icons';
import {
  SENSITIVITY_MAX,
  SENSITIVITY_MIN,
  SENSITIVITY_STEP,
  TEXT_SIZES,
  type Settings,
  type SettingsStore,
  type TextSize,
} from './settings';

const LOCALE_NAMES: Readonly<Record<Locale, Message>> = Object.freeze({
  de: msg('settings.languageDe'),
  en: msg('settings.languageEn'),
});

const TEXT_SIZE_NAMES: Readonly<Record<TextSize, Message>> = Object.freeze({
  0: msg('settings.textSizeSmall'),
  1: msg('settings.textSizeNormal'),
  2: msg('settings.textSizeLarge'),
});

/** Wert der Auswahl "Sprache von Discord oder vom Browser übernehmen". */
const AUTO = 'auto';
const CLICK_AFTER_CAPTURE_MS = 700;
/** Kurz nach dem Öffnen durch die freigegebene Maus zählt Esc nicht noch einmal. */
const ESCAPE_GUARD_MS = 300;

export interface SettingsPanelOptions {
  settings: SettingsStore;
  /** Wird beim Öffnen und Schließen gerufen (Maus freigeben, Tasten loslassen). */
  onToggle: (open: boolean) => void;
}

/**
 * Einstellungen: Sprache, Schriftgröße, Empfindlichkeit, Bildschirmwackeln, Tastenbelegung.
 * Öffnet mit Esc oder dem Zahnrad. Das Spiel läuft dahinter weiter (es gibt keine Pause in
 * einer Runde mit anderen), die Figur bekommt solange keine Eingaben.
 */
export class SettingsPanel {
  private readonly root = byId('settings');
  private readonly settings: SettingsStore;
  private readonly onToggle: (open: boolean) => void;
  private readonly language = el('select');
  private readonly sizeButtons = new Map<TextSize, HTMLButtonElement>();
  private readonly sensitivity = el('input');
  private readonly sensitivityValue = el('output');
  private readonly shake = el('button', 'toggle');
  private readonly bindingButtons = new Map<string, HTMLButtonElement>();
  private capture: { action: Action; index: number } | null = null;
  /** Bis zu diesem Zeitpunkt wird ein Klick verschluckt (er gehört zur gerade belegten Maustaste). */
  private swallowClickUntil = -Infinity;
  private ignoreEscapeUntil = -Infinity;

  constructor(options: SettingsPanelOptions) {
    this.settings = options.settings;
    this.onToggle = options.onToggle;
    this.build();
    this.render(this.settings.current);
    this.settings.subscribe((settings) => this.render(settings));
    onLocaleChange(() => this.render(this.settings.current));

    const gear = byId<HTMLButtonElement>('gear');
    gear.append(icon('gear'));
    bindText(gear, msg('settings.title'), 'aria-label');
    gear.addEventListener('click', () => this.toggle());

    // In der Fangphase, vor der Spielsteuerung: Beim Umbelegen darf die Taste nichts auslösen.
    window.addEventListener('keydown', (event) => this.onKeyDown(event), { capture: true });
    window.addEventListener('mousedown', (event) => this.onMouseDown(event), { capture: true });
    window.addEventListener(
      'click',
      (event) => {
        if (performance.now() < this.swallowClickUntil) this.swallow(event);
        this.swallowClickUntil = -Infinity;
      },
      { capture: true },
    );
    window.addEventListener('wheel', (event) => this.onWheel(event), {
      capture: true,
      passive: false,
    });
  }

  get open(): boolean {
    return !this.root.hidden;
  }

  toggle(): void {
    this.setOpen(!this.open);
  }

  /**
   * Öffnet, weil der Browser die gefangene Maus freigegeben hat (in der Regel durch Esc). Je
   * nach Browser kommt dieselbe Esc-Taste zusätzlich als Tastendruck an. Der zählt dann nicht.
   */
  openAfterPointerRelease(): void {
    if (this.open) return;
    this.ignoreEscapeUntil = performance.now() + ESCAPE_GUARD_MS;
    this.setOpen(true);
  }

  setOpen(open: boolean): void {
    if (open === this.open) return;
    this.capture = null;
    this.root.hidden = !open;
    this.onToggle(open);
    if (open) {
      this.render(this.settings.current);
      this.language.focus();
    }
  }

  private build(): void {
    const panel = el('div', 'settings-panel');
    panel.setAttribute('role', 'dialog');
    bindText(panel, msg('settings.title'), 'aria-label');

    const header = el('div', 'settings-header');
    const title = el('h2');
    bindText(title, msg('settings.title'));
    const close = el('button', 'settings-close');
    close.type = 'button';
    bindText(close, msg('settings.close'));
    close.addEventListener('click', () => this.setOpen(false));
    header.append(title, close);

    const row = (label: Message, control: HTMLElement): HTMLElement => {
      const line = el('label', 'settings-row');
      const name = el('span', 'settings-name');
      bindText(name, label);
      line.append(name, control);
      return line;
    };

    const auto = el('option');
    auto.value = AUTO;
    bindText(auto, msg('settings.languageAuto'));
    this.language.append(auto);
    for (const locale of LOCALES) {
      const option = el('option');
      option.value = locale;
      bindText(option, LOCALE_NAMES[locale]);
      this.language.append(option);
    }
    this.language.addEventListener('change', () => {
      const value = this.language.value;
      this.settings.update({ locale: isLocale(value) ? value : null });
    });

    const sizes = el('div', 'settings-choice');
    sizes.setAttribute('role', 'group');
    bindText(sizes, msg('settings.textSize'), 'aria-label');
    for (const size of TEXT_SIZES) {
      const button = el('button');
      button.type = 'button';
      bindText(button, TEXT_SIZE_NAMES[size]);
      button.addEventListener('click', () => this.settings.update({ textSize: size }));
      this.sizeButtons.set(size, button);
      sizes.append(button);
    }
    const sizeRow = el('div', 'settings-row');
    const sizeName = el('span', 'settings-name');
    bindText(sizeName, msg('settings.textSize'));
    sizeRow.append(sizeName, sizes);

    this.sensitivity.type = 'range';
    this.sensitivity.min = String(SENSITIVITY_MIN);
    this.sensitivity.max = String(SENSITIVITY_MAX);
    this.sensitivity.step = String(SENSITIVITY_STEP);
    this.sensitivity.addEventListener('input', () => {
      this.settings.update({ sensitivity: Number(this.sensitivity.value) });
    });
    const sensitivity = el('span', 'settings-slider');
    sensitivity.append(this.sensitivity, this.sensitivityValue);

    this.shake.type = 'button';
    this.shake.setAttribute('role', 'switch');
    this.shake.addEventListener('click', () => {
      this.settings.update({ screenShake: !this.settings.current.screenShake });
    });
    const shakeRow = el('div', 'settings-row');
    const shakeName = el('span', 'settings-name');
    bindText(shakeName, msg('settings.screenShake'));
    bindText(this.shake, msg('settings.screenShake'), 'aria-label');
    shakeRow.append(shakeName, this.shake);

    const bindingsTitle = el('h3');
    bindText(bindingsTitle, msg('settings.bindings'));
    const bindings = el('div', 'settings-bindings');
    for (const action of ACTIONS) {
      const line = el('div', 'settings-row');
      const name = el('span', 'settings-name');
      bindText(name, ACTION_LABELS[action]);
      const keys = el('span', 'settings-keys');
      for (let index = 0; index < BINDINGS_PER_ACTION; index++) {
        const button = el('button', 'settings-key');
        button.type = 'button';
        button.addEventListener('click', () => this.beginCapture(action, index));
        this.bindingButtons.set(`${action}:${index}`, button);
        keys.append(button);
      }
      line.append(name, keys);
      bindings.append(line);
    }
    const reset = el('button', 'settings-reset');
    reset.type = 'button';
    bindText(reset, msg('settings.resetBindings'));
    reset.addEventListener('click', () => {
      this.capture = null;
      this.settings.update({ bindings: DEFAULT_BINDINGS });
    });

    panel.append(
      header,
      row(msg('settings.language'), this.language),
      sizeRow,
      row(msg('settings.sensitivity'), sensitivity),
      shakeRow,
      bindingsTitle,
      bindings,
      reset,
    );
    this.root.append(panel);
    // Klick neben das Fenster schließt es.
    this.root.addEventListener('click', (event) => {
      if (event.target === this.root) this.setOpen(false);
    });
  }

  private render(settings: Settings): void {
    this.language.value = settings.locale ?? AUTO;
    for (const [size, button] of this.sizeButtons) {
      button.setAttribute('aria-pressed', size === settings.textSize ? 'true' : 'false');
    }
    this.sensitivity.value = String(settings.sensitivity);
    this.sensitivityValue.textContent = t('settings.sensitivityValue', {
      percent: Math.round(settings.sensitivity * 100),
    });
    this.shake.setAttribute('aria-checked', settings.screenShake ? 'true' : 'false');
    this.shake.textContent = t(settings.screenShake ? 'settings.on' : 'settings.off');
    for (const action of ACTIONS) {
      for (let index = 0; index < BINDINGS_PER_ACTION; index++) {
        const button = this.bindingButtons.get(`${action}:${index}`);
        if (!button) continue;
        const capturing = this.capture?.action === action && this.capture.index === index;
        button.classList.toggle('capturing', capturing);
        const code = settings.bindings[action][index];
        if (capturing) {
          button.textContent = t('settings.bindingPrompt');
        } else if (code === undefined) {
          button.textContent = t('settings.bindingNone');
        } else {
          const label = codeLabel(code);
          button.textContent = typeof label === 'string' ? label : tm(label);
        }
      }
    }
  }

  private beginCapture(action: Action, index: number): void {
    this.capture = { action, index };
    this.render(this.settings.current);
  }

  /** Übernimmt die nächste Taste für die gewählte Aktion. */
  private finishCapture(code: string | null): void {
    const capture = this.capture;
    if (!capture) return;
    this.capture = null;
    if (code !== null && isBindableCode(code)) {
      this.settings.update({
        bindings: rebind(this.settings.current.bindings, capture.action, capture.index, code),
      });
    } else {
      this.render(this.settings.current);
    }
  }

  private swallow(event: Event): void {
    event.preventDefault();
    event.stopPropagation();
  }

  private onKeyDown(event: KeyboardEvent): void {
    if (this.capture) {
      this.swallow(event);
      // Esc bricht ab und lässt die alte Belegung stehen.
      this.finishCapture(event.code === 'Escape' ? null : event.code);
      return;
    }
    if (event.code !== 'Escape' || event.repeat) return;
    event.preventDefault();
    if (performance.now() < this.ignoreEscapeUntil) return;
    this.toggle();
  }

  private onMouseDown(event: MouseEvent): void {
    if (!this.capture) return;
    // Ein Klick auf ein Bedienelement der Einstellungen meint dieses Element, nicht "belege die
    // linke Maustaste". Die Aufnahme endet dann ohne Änderung.
    if (event.target instanceof Element && event.target.closest('button, select, input')) {
      this.finishCapture(null);
      return;
    }
    this.swallow(event);
    // Der Klick, der auf dieses Drücken folgt, soll nichts mehr auslösen (z. B. das Fenster
    // schließen).
    this.swallowClickUntil = performance.now() + CLICK_AFTER_CAPTURE_MS;
    this.finishCapture(mouseCode(event.button));
  }

  private onWheel(event: WheelEvent): void {
    if (!this.capture) return;
    this.swallow(event);
    this.finishCapture(wheelCode(event.deltaY));
  }
}
