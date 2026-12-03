/*
 * Anzeigen der Stadt (docs/design/M5.md 6): Fahranzeige mit Tempo, Zustand in vier Stufen mit
 * Symbol und platten Reifen, die Werkzeuge der Polizei mit Abklingzeit, Tageszeit und Wetter
 * sowie Hinweise (Karte lädt, Grafik reduziert). Alles nur Anzeige: Die Werte kommen aus
 * Self.Seat, Self.Drive, Self.Police und Env, also vom Server.
 */
import { el } from './dom';
import { t, type TextKey, type TextParams } from './i18n';
import { icon, type IconName } from './icons';
import { DAMAGE_STAGES, type DriveHud } from './vehicle-model';
import type { TileNotice } from './world/tiles';

/** Polizei-Werkzeuge, wie sie der Knopf und die Anzeige brauchen. */
export interface PoliceHud {
  /** Nagelgurte in der Hand (0..2). */
  strips: number;
  stripSeconds: number;
  blockSeconds: number;
  /** Nächste Sperrstelle aus Self.Police, null ohne Stelle. */
  site: number | null;
  /** Sperre schon angefordert. */
  block: boolean;
  /** Im Dienstwagen am Steuer: Sirene und Sperre gehen nur dort. */
  driving: boolean;
}

export interface CityHudFrame {
  drive: DriveHud | null;
  police: PoliceHud | null;
  tile: TileNotice;
  reduced: boolean;
  sky: { daytime: TextKey; hours: string; minutes: string; weather: TextKey; night: boolean };
  keys: { handbrake: string | null; siren: string | null; tool: string | null };
}

interface Line {
  icon: IconName | null;
  key: TextKey;
  params?: TextParams;
  tone?: 'warn' | 'bad';
  keyLabel?: string | null;
}

/** Ein Block aus Zeilen, neu gebaut nur bei einer Änderung (kein DOM-Umbau pro Frame). */
class Block {
  readonly element: HTMLElement;
  private signature = '';

  constructor(parent: HTMLElement, className: string) {
    this.element = el('div', className);
    this.element.hidden = true;
    parent.append(this.element);
  }

  show(lines: readonly Line[] | null): void {
    const signature = lines === null ? '' : JSON.stringify([lines, t('drive.driver')]);
    if (signature === this.signature) return;
    this.signature = signature;
    this.element.hidden = lines === null;
    this.element.replaceChildren();
    for (const line of lines ?? []) {
      const row = el('div', `city-line${line.tone ? ` ${line.tone}` : ''}`);
      if (line.icon) row.append(icon(line.icon));
      if (line.keyLabel) {
        const key = el('kbd');
        key.textContent = line.keyLabel;
        row.append(key);
      }
      const text = el('span');
      text.textContent = t(line.key, line.params);
      row.append(text);
      this.element.append(row);
    }
  }
}

export class CityHud {
  private readonly root: HTMLElement;
  private readonly driveBlock: Block;
  private readonly policeBlock: Block;
  private readonly skyBlock: Block;
  private readonly noticeBlock: Block;
  /** Für den Browser-Test: was gerade steht. */
  readonly visible = { drive: false, police: false, tile: 'none' as TileNotice, reduced: false };

  constructor(parent: HTMLElement = document.body) {
    this.root = el('div', 'city-hud');
    parent.append(this.root);
    this.skyBlock = new Block(this.root, 'city-sky');
    this.noticeBlock = new Block(this.root, 'city-notice');
    this.driveBlock = new Block(this.root, 'city-drive');
    this.policeBlock = new Block(this.root, 'city-police');
  }

  update(frame: CityHudFrame | null): void {
    this.root.hidden = frame === null;
    if (!frame) return;
    this.skyBlock.show([
      {
        icon: frame.sky.night ? 'moon' : 'sun',
        key: 'daytime.clock',
        params: { hours: frame.sky.hours, minutes: frame.sky.minutes },
      },
      { icon: null, key: frame.sky.daytime },
      { icon: weatherIcon(frame.sky.weather), key: frame.sky.weather },
    ]);

    const notices: Line[] = [];
    if (frame.tile === 'loading') notices.push({ icon: 'map', key: 'drive.tileMiss' });
    if (frame.tile === 'failed') notices.push({ icon: 'map', key: 'error.tileLoad', tone: 'bad' });
    if (frame.reduced) notices.push({ icon: 'gauge', key: 'quality.reduced', tone: 'warn' });
    this.noticeBlock.show(notices.length > 0 ? notices : null);

    this.driveBlock.show(frame.drive ? driveLines(frame.drive, frame.keys.handbrake) : null);
    this.policeBlock.show(frame.police ? policeLines(frame.police, frame.keys) : null);

    this.visible.drive = frame.drive !== null;
    this.visible.police = frame.police !== null;
    this.visible.tile = frame.tile;
    this.visible.reduced = frame.reduced;
  }
}

function weatherIcon(key: TextKey): IconName {
  if (key === 'weather.rain') return 'rain';
  if (key === 'weather.fog') return 'fog';
  return 'sun';
}

function driveLines(drive: DriveHud, handbrake: string | null): Line[] {
  const lines: Line[] = [{ icon: 'car', key: drive.seatKey }];
  if (drive.seat > 1) lines.push({ icon: null, key: 'drive.seat', params: { seat: drive.seat } });
  if (drive.model) lines.push({ icon: null, key: drive.model });
  if (drive.speed !== null) {
    lines.push({ icon: 'gauge', key: 'drive.speed', params: { speed: drive.speed } });
  }
  if (drive.stage !== null) {
    const stage = DAMAGE_STAGES[drive.stage];
    if (stage) {
      const line: Line = { icon: stage.icon as IconName, key: stage.key };
      if (drive.stage >= 2) line.tone = 'bad';
      else if (drive.stage === 1) line.tone = 'warn';
      lines.push(line);
    }
  }
  const flat = drive.flat.filter(Boolean).length;
  if (flat > 0) {
    lines.push({ icon: 'tires', key: 'vehicle.flatTires', params: { count: flat }, tone: 'bad' });
  }
  if (drive.siren) lines.push({ icon: 'siren', key: 'police.sirenOn' });
  if (drive.speed !== null) lines.push({ icon: null, key: 'drive.handbrake', keyLabel: handbrake });
  return lines;
}

function policeLines(police: PoliceHud, keys: CityHudFrame['keys']): Line[] {
  const lines: Line[] = [];
  if (police.driving) {
    lines.push({ icon: 'siren', key: 'police.siren', keyLabel: keys.siren });
    if (police.blockSeconds > 0) {
      lines.push({
        icon: 'roadblock',
        key: 'police.cooldown',
        params: { seconds: police.blockSeconds },
        tone: 'warn',
      });
    } else if (police.site === null) {
      lines.push({ icon: 'roadblock', key: 'police.noSite' });
    } else if (!police.block) {
      lines.push({ icon: 'roadblock', key: 'police.roadblock', keyLabel: keys.tool });
      lines.push({ icon: null, key: 'police.roadblockSite', params: { site: police.site } });
    }
    return lines;
  }
  lines.push({ icon: 'spike', key: 'police.spikeCount', params: { count: police.strips } });
  if (police.stripSeconds > 0) {
    lines.push({
      icon: 'spike',
      key: 'police.cooldown',
      params: { seconds: police.stripSeconds },
      tone: 'warn',
    });
  } else if (police.strips > 0) {
    lines.push({ icon: 'spike', key: 'police.spikeLay', keyLabel: keys.tool });
  }
  return lines;
}
