import type { RoundInfo } from '@heatrush/client-core';
import { sideNameKey, type Side } from '@heatrush/content';
import { TICK_RATE, type SelfState } from '@heatrush/protocol';
import { extractionTicks, type Vec3 } from '@heatrush/sim';
import { bindText, byId, el } from './dom';
import { msg, t, tm, type Message } from './i18n';
import { icon, type IconName } from './icons';
import {
  carryView,
  extractMarks,
  extractProgress,
  roundBanner,
  roundClock,
  scoreboardLines,
  type ExtractMark,
  type IncidentCard,
} from './loop-model';
import { placeMarker, type ViewCamera } from './sense-model';

/** Was die Anzeige des Crime-Loops in einem Frame zeigt. */
export interface LoopFrame {
  readonly nowMs: number;
  readonly round: Readonly<RoundInfo> | null;
  readonly ticksLeft: number | null;
  readonly self: Readonly<SelfState> | null;
  readonly side: Side | null;
  readonly feet: Vec3;
  readonly camera: ViewCamera;
  readonly fovY: number;
  readonly aspect: number;
  /** Punkt, an dem der Knopf "Extraction starten" gilt, sonst null. */
  readonly extractAt: ExtractMark | null;
  readonly canDrop: boolean;
  /** Tastenbeschriftungen (null mit Touch-Bedienung: Dort gibt es Knöpfe). */
  readonly keys: {
    readonly interact: Message | string | null;
    readonly drop: Message | string | null;
  };
  readonly scoreboard: boolean;
  /** Namen des eigenen Teams (mit dem eigenen), für die Punktetafel. */
  readonly team: readonly string[];
  readonly incident: IncidentCard | null;
  readonly touch: boolean;
}

/** Was die Anzeige gerade zeigt, für den Browser-Test (nur, was auch auf dem Bildschirm steht). */
export interface LoopDebug {
  clock: string | null;
  banner: string | null;
  carry: string | null;
  extract: string | null;
  extractButton: boolean;
  dropButton: boolean;
  marks: number[];
  incident: string | null;
  notices: string[];
}

const NOTICE_MS = 5000;
const MAX_NOTICES = 4;
const REFRESH_MS = 50;
/** Marken stehen etwas über dem Boden, damit sie nicht im Gelände verschwinden (Meter). */
const MARK_HEIGHT = 1.5;

type NoticeTone = 'good' | 'bad' | 'info';

/** Setzt Text nur bei einer Änderung: Jede Änderung im DOM kostet ein Layout. */
class Cell {
  private last: string | null = null;
  constructor(readonly element: HTMLElement) {}
  set(value: string): void {
    if (value === this.last) return;
    this.last = value;
    this.element.textContent = value;
  }
  get text(): string {
    return this.last ?? '';
  }
}

function labeled(iconName: IconName, className: string): { root: HTMLElement; text: Cell } {
  const root = el('div', className);
  const text = el('span');
  root.append(icon(iconName), text);
  return { root, text: new Cell(text) };
}

function keyText(key: Message | string | null): string {
  if (key === null) return '';
  return typeof key === 'string' ? key : tm(key);
}

interface MarkElement {
  readonly root: HTMLElement;
  readonly arrow: HTMLElement;
  readonly name: Cell;
  readonly distance: Cell;
  shownIcon: IconName | null;
}

/**
 * Anzeige des Crime-Loops (Entwurf M4, Abschnitt 6): Uhr und Schlussphase, Punktetafel, Beute,
 * Extraction mit Marken und Balken, Einsatz-Karte der Polizei und Meldungen. Alle Werte kommen
 * vom Server und werden nur gezeigt. Jede Angabe hat Text oder ein eigenes Symbol, nie nur Farbe.
 */
export class LoopHud {
  private readonly root = el('div', 'loop-hud');
  private readonly actions = el('div', 'loop-actions');
  private readonly clock = labeled('clock', 'loop-clock');
  private readonly banner = el('div', 'loop-banner');
  private readonly bannerText = el('div', 'loop-banner-text');
  private readonly score = el('div', 'loop-score');
  private readonly carry = el('div', 'loop-carry');
  private readonly carryLine: Cell;
  private readonly carryFlags = el('div', 'loop-carry-flags');
  private readonly hot = labeled('heat', 'loop-flag loop-hot');
  private readonly locked = labeled('clock', 'loop-flag loop-locked');
  private readonly heavy = labeled('drop', 'loop-flag loop-heavy');
  private readonly dropHint = el('div', 'loop-key-hint');
  private readonly dropKey = el('kbd', 'hud-hint-key');
  private readonly extract = el('div', 'loop-extract');
  private readonly extractText: Cell;
  private readonly extractFill = el('div', 'loop-extract-fill');
  private readonly extractHint = el('div', 'loop-key-hint loop-extract-hint');
  private readonly extractKey = el('kbd', 'hud-hint-key');
  private readonly extractHintText: Cell;
  private readonly dropButton = el('button', 'loop-button loop-drop');
  private readonly extractButton = el('button', 'loop-button loop-start-extract');
  private readonly incident = el('div', 'loop-incident');
  private readonly incidentLines: Cell[] = [];
  private readonly notices = el('div', 'loop-notices');
  private readonly marks: MarkElement[] = [];
  private readonly marksLayer = el('div', 'loop-marks');
  private noticeList: { root: HTMLElement; untilMs: number; text: string }[] = [];
  private lastRefreshMs = -Infinity;
  private shownMarks: number[] = [];
  private shownScore = '';

  constructor(handlers: { onExtract(): void; onDrop(): void }) {
    this.root.setAttribute('role', 'status');
    this.banner.setAttribute('role', 'alert');
    this.banner.append(icon('alarm'), this.bannerText);
    this.banner.hidden = true;
    this.score.hidden = true;

    const carryText = el('span', 'loop-carry-text');
    this.carryLine = new Cell(carryText);
    const carryHead = el('div', 'loop-carry-head');
    carryHead.append(icon('bag'), carryText);
    bindText(this.hot.text.element, msg('loot.hot'));
    bindText(this.locked.text.element, msg('loot.locked'));
    bindText(this.heavy.text.element, msg('loot.heavy'));
    this.carryFlags.append(this.hot.root, this.locked.root, this.heavy.root);
    const dropText = el('span');
    bindText(dropText, msg('loot.drop'));
    this.dropHint.append(this.dropKey, dropText);
    this.carry.append(carryHead, this.carryFlags, this.dropHint);
    this.carry.hidden = true;

    const extractText = el('span', 'loop-extract-text');
    this.extractText = new Cell(extractText);
    const bar = el('div', 'loop-extract-bar');
    bar.setAttribute('aria-hidden', 'true');
    bar.append(this.extractFill);
    const extractHead = el('div', 'loop-extract-head');
    extractHead.append(icon('extract'), extractText);
    this.extract.append(extractHead, bar);
    this.extract.hidden = true;
    const extractHintText = el('span');
    this.extractHintText = new Cell(extractHintText);
    this.extractHint.append(this.extractKey, extractHintText);
    this.extractHint.hidden = true;

    this.incident.hidden = true;
    this.marksLayer.setAttribute('aria-hidden', 'true');

    this.root.append(
      this.marksLayer,
      this.clock.root,
      this.banner,
      this.score,
      this.notices,
      this.carry,
      this.extract,
      this.extractHint,
      this.incident,
    );
    byId('hud').append(this.root);

    // Knöpfe für Touch: eigene Ebene über der Touch-Bedienung, nur wenn sie etwas tun können.
    this.dropButton.type = 'button';
    this.dropButton.append(icon('drop'));
    const dropLabel = el('span');
    bindText(dropLabel, msg('loot.drop'));
    this.dropButton.append(dropLabel);
    bindText(this.dropButton, msg('loot.drop'), 'aria-label');
    this.extractButton.type = 'button';
    this.extractButton.append(icon('extract'));
    const extractLabel = el('span');
    bindText(extractLabel, msg('extract.start'));
    this.extractButton.append(extractLabel);
    bindText(this.extractButton, msg('extract.start'), 'aria-label');
    this.dropButton.hidden = true;
    this.extractButton.hidden = true;
    // pointerdown statt click: Auf dem Handy liegt oft schon ein Finger auf dem Stick.
    this.dropButton.addEventListener('pointerdown', (event) => {
      event.preventDefault();
      handlers.onDrop();
    });
    this.extractButton.addEventListener('pointerdown', (event) => {
      event.preventDefault();
      handlers.onExtract();
    });
    this.actions.append(this.dropButton, this.extractButton);
    document.body.append(this.actions);
    this.root.hidden = true;
  }

  /** Eine Meldung (Gutschrift, Verlust, Buchung, Einsatz) für einige Sekunden. */
  notice(lines: readonly Message[], nowMs: number, tone: NoticeTone = 'info'): void {
    if (lines.length === 0) return;
    const root = el('div', `loop-notice loop-notice-${tone}`);
    for (const line of lines) {
      const row = el('p');
      bindText(row, line);
      root.append(row);
    }
    this.notices.append(root);
    this.noticeList.push({
      root,
      untilMs: nowMs + NOTICE_MS,
      text: lines.map((line) => tm(line)).join(' '),
    });
    while (this.noticeList.length > MAX_NOTICES) this.noticeList.shift()?.root.remove();
  }

  reset(): void {
    for (const entry of this.noticeList) entry.root.remove();
    this.noticeList = [];
  }

  /** frame = null: nicht im Spiel, alles verschwindet (Meldungen laufen ab). */
  update(frame: LoopFrame | null): void {
    if (frame === null) {
      if (!this.root.hidden) this.root.hidden = true;
      this.dropButton.hidden = true;
      this.extractButton.hidden = true;
      return;
    }
    const now = frame.nowMs;
    this.noticeList = this.noticeList.filter((entry) => {
      if (entry.untilMs > now) return true;
      entry.root.remove();
      return false;
    });
    // Knöpfe sofort, der Rest höchstens 20-mal pro Sekunde.
    const carrying = (frame.self?.carry.items ?? 0) > 0;
    this.dropButton.hidden = !(frame.touch && frame.canDrop);
    this.extractButton.hidden = !(frame.touch && frame.extractAt !== null);
    if (now - this.lastRefreshMs < REFRESH_MS) return;
    this.lastRefreshMs = now;
    if (this.root.hidden) this.root.hidden = false;

    const clock = roundClock(frame.ticksLeft);
    this.clock.root.hidden = clock === null;
    this.clock.text.set(
      clock ? t('round.timeLeft', { minutes: clock.minutes, seconds: clock.seconds }) : '',
    );

    const banner = roundBanner(frame.round, frame.ticksLeft, carrying);
    this.banner.hidden = banner === null;
    if (banner) {
      this.banner.dataset.kind = banner.kind;
      const text = banner.lines.map((line) => tm(line)).join(' ');
      if (this.bannerText.textContent !== text) this.bannerText.textContent = text;
    }

    this.updateScore(frame);
    this.updateCarry(frame);
    this.updateExtract(frame);
    this.updateIncident(frame);
    this.updateMarks(frame);
  }

  private updateScore(frame: LoopFrame): void {
    this.score.hidden = !frame.scoreboard;
    if (!frame.scoreboard) return;
    const lines = scoreboardLines(frame.round, frame.side).map((line) => tm(line));
    const side = frame.side ? t(sideNameKey(frame.side)) : '';
    const signature = [side, ...lines, ...frame.team].join('\n');
    if (signature === this.shownScore) return;
    this.shownScore = signature;
    const title = el('h2');
    title.textContent = side;
    const names = el('ul');
    for (const name of frame.team) {
      const entry = el('li');
      entry.textContent = name;
      names.append(entry);
    }
    const counts = el('p', 'loop-score-counts');
    counts.textContent = lines.join('  ·  ');
    this.score.replaceChildren(title, names, counts);
  }

  private updateCarry(frame: LoopFrame): void {
    const view = carryView(frame.self?.carry);
    this.carry.hidden = view === null;
    if (!view) return;
    this.carryLine.set(
      t('loot.carry', {
        items: view.items,
        weight: view.kilograms.toFixed(1),
        value: view.value,
      }),
    );
    this.hot.root.hidden = !view.hot;
    this.locked.root.hidden = !view.locked;
    this.heavy.root.hidden = !view.heavy;
    this.carry.classList.toggle('hot', view.hot);
    const key = frame.keys.drop;
    this.dropHint.hidden = !frame.canDrop || key === null;
    this.dropKey.textContent = keyText(key);
  }

  private updateExtract(frame: LoopFrame): void {
    const progress = extractProgress(frame.self?.extract);
    this.extract.hidden = progress === null;
    if (progress) {
      this.extractText.set(tm(progress.text));
      this.extract.dataset.phase = progress.booking ? 'booking' : 'running';
      const total = extractionTicks(frame.self?.heat ?? 0) / TICK_RATE;
      const left = progress.booking ? 0 : Math.min(total, progress.seconds);
      const fraction = total > 0 ? 1 - left / total : 1;
      this.extractFill.style.width = `${(Math.max(0, Math.min(1, fraction)) * 100).toFixed(1)}%`;
    }
    const at = frame.extractAt;
    const key = frame.keys.interact;
    this.extractHint.hidden = at === null || frame.touch || key === null;
    if (at && key !== null) {
      this.extractKey.textContent = keyText(key);
      this.extractHintText.set(`${t('extract.start')} · ${t(at.name)}`);
    }
  }

  private updateIncident(frame: LoopFrame): void {
    const card = frame.incident;
    this.incident.hidden = card === null;
    if (!card) return;
    const lines: [IconName, string][] = [
      ['incident', `${t('dispatch.title')}: ${t(card.crime)}`],
      ['heat', t('heat.level', { level: card.heat })],
      [
        'alarm',
        `${t('dispatch.alarm')} · ${t('team.distance', { meters: distance(frame.feet, card.alarm) })}`,
      ],
      [
        'team',
        card.seen ? t('dispatch.lastSeen', { seconds: card.seen.seconds }) : t('dispatch.notSeen'),
      ],
    ];
    // Seit M5: womit der Gesuchte zuletzt gesehen wurde. Modell und Lack als Text und Symbol,
    // nie nur als Farbe (Kapitel 6a).
    if (card.vehicle === 'foot') {
      lines.push(['team', t('dispatch.seenOnFoot')]);
    } else if (card.vehicle) {
      lines.push([
        'car',
        t('dispatch.seenVehicle', { vehicle: t(card.vehicle.model), paint: t(card.vehicle.paint) }),
      ]);
    }
    if (card.extract) {
      lines.push(['extract', t('dispatch.extract', { point: t(card.extract.name) })]);
    }
    if (card.ended) lines.push(['incident', t('dispatch.ended')]);
    while (this.incidentLines.length < lines.length) {
      const row = el('p', 'loop-incident-line');
      row.append(icon('incident'), el('span'));
      this.incident.append(row);
      this.incidentLines.push(new Cell(row.lastElementChild as HTMLElement));
    }
    this.incidentLines.forEach((cell, index) => {
      const line = lines[index];
      const row = cell.element.parentElement!;
      row.hidden = line === undefined;
      if (!line) return;
      if (row.dataset.icon !== line[0]) {
        row.dataset.icon = line[0];
        row.querySelector('svg')?.replaceWith(icon(line[0]));
      }
      cell.set(line[1]);
    });
    this.incident.classList.toggle('ended', card.ended);
  }

  /**
   * Marken am Bildrand und im Bild: die bekannten Extraction-Punkte (nur solange Beute getragen
   * wird) und für zugeteilte Polizisten die Orte aus dem Einsatz. Andere Marken gibt es nicht.
   * Dieselben Marken zeigt seit M5 die Karte auf Tab (map.ts).
   */
  private updateMarks(frame: LoopFrame): void {
    const wanted: { id: number; icon: IconName; name: string; x: number; z: number }[] = [];
    for (const mark of extractMarks(frame.self?.extract)) {
      const name = mark.smallOnly ? `${t(mark.name)} · ${t('extract.smallOnly')}` : t(mark.name);
      wanted.push({ id: mark.id, icon: 'extract', name, x: mark.x, z: mark.z });
    }
    const card = frame.incident;
    if (card && !card.ended) {
      wanted.push({ id: 100, icon: 'alarm', name: t('dispatch.alarm'), ...card.alarm });
      if (card.seen) {
        wanted.push({
          id: 101,
          icon: 'team',
          name: t('dispatch.lastSeen', { seconds: card.seen.seconds }),
          x: card.seen.x,
          z: card.seen.z,
        });
      }
      if (card.extract) {
        wanted.push({
          id: 102,
          icon: 'extract',
          name: t(card.extract.name),
          x: card.extract.x,
          z: card.extract.z,
        });
      }
    }
    while (this.marks.length < wanted.length) this.marks.push(this.createMark());
    this.shownMarks = wanted.map((entry) => entry.id);
    this.marks.forEach((element, index) => {
      const entry = wanted[index];
      element.root.hidden = entry === undefined;
      if (!entry) return;
      const place = placeMarker(frame.camera, frame.fovY, frame.aspect, {
        x: entry.x,
        y: frame.feet.y + MARK_HEIGHT,
        z: entry.z,
      });
      element.root.style.left = `${((place.x + 1) * 50).toFixed(2)}%`;
      element.root.style.top = `${((1 - place.y) * 50).toFixed(2)}%`;
      element.arrow.hidden = place.inside;
      if (!place.inside) element.arrow.style.transform = `rotate(${place.angle.toFixed(3)}rad)`;
      if (element.shownIcon !== entry.icon) {
        element.shownIcon = entry.icon;
        element.root.querySelector('svg')?.replaceWith(icon(entry.icon));
      }
      element.name.set(entry.name);
      element.distance.set(t('team.distance', { meters: distance(frame.feet, entry) }));
    });
  }

  private createMark(): MarkElement {
    const root = el('div', 'loop-mark');
    const arrow = el('i', 'team-arrow');
    const text = el('div', 'team-text');
    const name = el('span', 'team-name');
    const meters = el('span', 'team-distance');
    text.append(name, meters);
    root.append(arrow, icon('extract'), text);
    this.marksLayer.append(root);
    return { root, arrow, name: new Cell(name), distance: new Cell(meters), shownIcon: 'extract' };
  }

  /** Für den Browser-Test: was gerade zu sehen ist. */
  get visible(): LoopDebug {
    const shown = (element: HTMLElement): boolean => !this.root.hidden && !element.hidden;
    return {
      clock: shown(this.clock.root) ? this.clock.text.text : null,
      banner: shown(this.banner) ? (this.bannerText.textContent ?? '') : null,
      carry: shown(this.carry) ? this.carryLine.text : null,
      extract: shown(this.extract) ? this.extractText.text : null,
      extractButton: !this.extractButton.hidden || shown(this.extractHint),
      dropButton: !this.dropButton.hidden || (shown(this.carry) && !this.dropHint.hidden),
      marks: [...this.shownMarks],
      incident: shown(this.incident) ? (this.incidentLines[0]?.text ?? '') : null,
      notices: this.noticeList.map((entry) => entry.text),
    };
  }
}

function distance(feet: Vec3, point: { x: number; z: number }): number {
  return Math.round(Math.hypot(point.x - feet.x, point.z - feet.z));
}
