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
import { VOLUME_CHANNELS, VOLUME_STEP, type VolumeChannel } from './audio-model';
import { bindText, byId, el } from './dom';
import { msg, onLocaleChange, t, tm, type Message } from './i18n';
import { icon } from './icons';
import { PERF_RUN_MINUTES, perfResultLines, type PerfReport, type PerfRunMinutes } from './perf';
import { QUALITY_CHOICES, type QualityChoice } from './quality';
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

const VOLUME_LABELS: Readonly<Record<VolumeChannel, Message>> = Object.freeze({
  music: msg('settings.volumeMusic'),
  effects: msg('settings.volumeEffects'),
  voices: msg('settings.volumeVoices'),
});

/** Zustand des Versands eines Messberichts. */
type SendState = 'idle' | 'sending' | 'sent' | 'unavailable';

const QUALITY_LABELS: Readonly<Record<QualityChoice, Message>> = Object.freeze({
  auto: msg('quality.auto'),
  low: msg('quality.low'),
  medium: msg('quality.medium'),
  high: msg('quality.high'),
});

/** Was der Abschnitt "Leistung" zeigt (seit M5). Zahlen kommen aus der Szene. */
export interface PerfView {
  fps: number;
  frameMs: number;
  drawCalls: number;
  triangles: number;
  thermal: number;
  /** Laufender Messlauf 0..1, null ohne. */
  run: number | null;
}

/** Wert der Auswahl "Sprache von Discord oder vom Browser übernehmen". */
const AUTO = 'auto';
const CLICK_AFTER_CAPTURE_MS = 700;
/** Kurz nach dem Öffnen durch die freigegebene Maus zählt Esc nicht noch einmal. */
const ESCAPE_GUARD_MS = 300;

export interface SettingsPanelOptions {
  settings: SettingsStore;
  /** Wird beim Öffnen und Schließen gerufen (Maus freigeben, Tasten loslassen). */
  onToggle: (open: boolean) => void;
  /** Seit M5: Messlauf mit 5 oder 20 Minuten starten. */
  onPerfRun?: (minutes: PerfRunMinutes) => void;
  /**
   * Seit M5: Bericht eines Messlaufs an /api/perf-report senden, nur nach einem Klick (M5.md 6).
   * true: angenommen. false: abgelehnt oder nicht erreichbar (PERF_REPORT aus).
   */
  onPerfSend?: (report: PerfReport) => Promise<boolean>;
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
  private readonly qualityButtons = new Map<QualityChoice, HTMLButtonElement>();
  private readonly perfLines = el('div', 'settings-perf');
  private readonly perfButtons: HTMLButtonElement[] = [];
  private perfMinutes: PerfRunMinutes = PERF_RUN_MINUTES[0];
  private readonly onPerfRun: ((minutes: PerfRunMinutes) => void) | null;
  private readonly onPerfSend: ((report: PerfReport) => Promise<boolean>) | null;
  private readonly volumeInputs = new Map<VolumeChannel, HTMLInputElement>();
  private readonly volumeValues = new Map<VolumeChannel, HTMLOutputElement>();
  /** Ergebnisbild des letzten Messlaufs mit Knopf zum Senden. */
  private readonly perfResult = el('div', 'settings-perf');
  private readonly perfSend = el('button', 'settings-reset');
  private readonly perfSendState = el('p', 'settings-perf');
  private report: PerfReport | null = null;
  private sendState: SendState = 'idle';
  private capture: { action: Action; index: number } | null = null;
  /** Bis zu diesem Zeitpunkt wird ein Klick verschluckt (er gehört zur gerade belegten Maustaste). */
  private swallowClickUntil = -Infinity;
  private ignoreEscapeUntil = -Infinity;

  constructor(options: SettingsPanelOptions) {
    this.settings = options.settings;
    this.onToggle = options.onToggle;
    this.onPerfRun = options.onPerfRun ?? null;
    this.onPerfSend = options.onPerfSend ?? null;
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

  /** Zahlen des Abschnitts "Leistung". Nur bei offenem Fenster, höchstens viermal pro Sekunde. */
  showPerf(view: PerfView): void {
    if (!this.open) return;
    const lines: string[] = [
      t('perf.fps', { fps: Math.round(view.fps) }),
      t('perf.frameTime', { ms: view.frameMs.toFixed(1) }),
      t('perf.drawCalls', { count: view.drawCalls }),
      t('perf.triangles', { count: view.triangles }),
      t('perf.thermal', { level: Math.max(0, view.thermal) }),
    ];
    if (view.run !== null) lines.push(`${t('perf.run')} ${Math.round(view.run * 100)} %`);
    const text = lines.join('\n');
    if (this.perfLines.textContent !== text) this.perfLines.textContent = text;
  }

  /**
   * Ergebnisbild eines fertigen Messlaufs (M5.md 6). Gesendet wird erst, wenn der Spieler auf
   * "Ergebnis senden" klickt. null räumt das Bild (neuer Lauf).
   */
  showPerfResult(report: PerfReport | null): void {
    this.report = report;
    this.sendState = 'idle';
    this.renderPerfResult();
  }

  private renderPerfResult(): void {
    const report = this.report;
    this.perfResult.hidden = report === null;
    this.perfResult.textContent = report ? perfResultLines(report).map(tm).join('\n') : '';
    this.perfSend.hidden = report === null || this.onPerfSend === null;
    this.perfSend.disabled = this.sendState !== 'idle';
    const state =
      this.sendState === 'sent'
        ? t('perf.sent')
        : this.sendState === 'unavailable'
          ? t('perf.sendUnavailable')
          : '';
    this.perfSendState.hidden = state === '';
    this.perfSendState.textContent = state;
  }

  private async sendReport(): Promise<void> {
    const report = this.report;
    if (!report || !this.onPerfSend || this.sendState !== 'idle') return;
    this.sendState = 'sending';
    this.renderPerfResult();
    let accepted = false;
    try {
      accepted = await this.onPerfSend(report);
    } catch {
      accepted = false;
    }
    // Ein neuer Lauf hat das Bild inzwischen ersetzt: Die alte Antwort zählt nicht mehr.
    if (this.report !== report) return;
    this.sendState = accepted ? 'sent' : 'unavailable';
    this.renderPerfResult();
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

    // Grafik (M5): Profil wählen. "auto" nimmt auf dem Handy "niedrig".
    const qualities = el('div', 'settings-choice');
    qualities.setAttribute('role', 'group');
    bindText(qualities, msg('quality.title'), 'aria-label');
    for (const choice of QUALITY_CHOICES) {
      const button = el('button');
      button.type = 'button';
      bindText(button, QUALITY_LABELS[choice]);
      button.addEventListener('click', () => this.settings.update({ quality: choice }));
      this.qualityButtons.set(choice, button);
      qualities.append(button);
    }
    const qualityRow = el('div', 'settings-row');
    const qualityName = el('span', 'settings-name');
    bindText(qualityName, msg('quality.title'));
    qualityRow.append(qualityName, qualities);

    // Leistung (M5): Bildrate, Bildzeit, Draw Calls, Dreiecke, Hitze und der Messlauf.
    const perfTitle = el('h3');
    bindText(perfTitle, msg('perf.title'));
    const perfRow = el('div', 'settings-row');
    const minutes = el('div', 'settings-choice');
    minutes.setAttribute('role', 'group');
    bindText(minutes, msg('perf.run'), 'aria-label');
    for (const value of PERF_RUN_MINUTES) {
      const button = el('button');
      button.type = 'button';
      bindText(button, msg('perf.duration', { minutes: value }));
      button.addEventListener('click', () => {
        this.perfMinutes = value;
        this.render(this.settings.current);
      });
      button.dataset.minutes = String(value);
      this.perfButtons.push(button);
      minutes.append(button);
    }
    const run = el('button', 'settings-reset');
    run.type = 'button';
    bindText(run, msg('perf.run'));
    run.addEventListener('click', () => {
      this.showPerfResult(null);
      this.onPerfRun?.(this.perfMinutes);
    });
    run.hidden = this.onPerfRun === null;
    perfRow.append(minutes, run);
    this.perfSend.type = 'button';
    bindText(this.perfSend, msg('perf.send'));
    this.perfSend.addEventListener('click', () => void this.sendReport());
    this.perfSendState.setAttribute('role', 'status');
    this.renderPerfResult();

    // Ton (M5, Prompt 6a): Musik, Effekte und Stimmen getrennt.
    const volumeTitle = el('h3');
    bindText(volumeTitle, msg('settings.volume'));
    const volumeRows: HTMLElement[] = [];
    for (const channel of VOLUME_CHANNELS) {
      const input = el('input');
      input.type = 'range';
      input.min = '0';
      input.max = '1';
      input.step = String(VOLUME_STEP);
      input.addEventListener('input', () => {
        this.settings.update({
          volume: { ...this.settings.current.volume, [channel]: Number(input.value) },
        });
      });
      bindText(input, VOLUME_LABELS[channel], 'aria-label');
      const value = el('output');
      const slider = el('span', 'settings-slider');
      slider.append(input, value);
      this.volumeInputs.set(channel, input);
      this.volumeValues.set(channel, value);
      volumeRows.push(row(VOLUME_LABELS[channel], slider));
    }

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
      volumeTitle,
      ...volumeRows,
      qualityRow,
      perfTitle,
      this.perfLines,
      perfRow,
      this.perfResult,
      this.perfSend,
      this.perfSendState,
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
    for (const channel of VOLUME_CHANNELS) {
      const level = settings.volume[channel];
      const input = this.volumeInputs.get(channel);
      if (input) input.value = String(level);
      const value = this.volumeValues.get(channel);
      if (value) value.textContent = t('settings.volumeValue', { percent: Math.round(level * 100) });
    }
    for (const [choice, button] of this.qualityButtons) {
      button.setAttribute('aria-pressed', choice === settings.quality ? 'true' : 'false');
    }
    for (const button of this.perfButtons) {
      const chosen = button.dataset.minutes === String(this.perfMinutes);
      button.setAttribute('aria-pressed', chosen ? 'true' : 'false');
    }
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
