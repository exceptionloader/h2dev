import type { ClientStatus, GameClient } from '@heatrush/client-core';
import type { Side } from '@heatrush/content';
import { sideNameKey } from '@heatrush/content';
import {
  MAX_HEAT,
  PlayerStatus,
  SelfFlag,
  type InputDevice,
  type SelfState,
} from '@heatrush/protocol';
import { LOADOUTS, WEAPONS } from '@heatrush/sim';
import type { CameraPose } from './camera';
import { bindText, byId, el } from './dom';
import {
  DEVICE_KEYS,
  STATUS_KEYS,
  crosshairGap,
  healthFraction,
  heatLevel,
  sideOf,
  statusSeconds,
  weaponFor,
} from './hud-model';
import { getLocale, msg, t, type Locale, type TextKey } from './i18n';
import { icon, sideIcon } from './icons';

/** Eigener Zustand ohne die Bewegungsdaten, so wie er vom Server kam. */
export type SelfSummary = Omit<SelfState, 'state'>;

export interface HudStats {
  /** "idle", solange noch kein GameClient existiert. */
  status: ClientStatus | 'idle';
  playerId: number | null;
  rttMs: number;
  corrections: number;
  maxCorrection: number;
  pendingInputs: number;
  /** Vorlauf der Eingaben in Ticks, wie vom Server gemeldet (null = noch unbekannt). */
  lead: number | null;
  leadTarget: number;
  resyncs: number;
  stalled: boolean;
  snapshotsReceived: number;
  inputsSent: number;
  fps: number;
  /** Vorhergesagte Fußposition der eigenen Figur. */
  x: number;
  y: number;
  z: number;
  /** Eigener Zustand aus dem letzten Snapshot, null vor dem ersten. */
  self: SelfSummary | null;
  /** Eigene Seite, wie der Server sie bestätigt hat. null vor der Anmeldung. */
  side: Side | null;
  /** Eingabegerät, das beim Anmelden genannt wurde oder genannt würde. */
  device: InputDevice;
  locale: Locale;
  /** Blickrichtung in Bogenmaß. */
  yaw: number;
  pitch: number;
  /** Lokal gewählter Waffen-Slot (der Server bestätigt ihn in self.slot). */
  slot: number;
  /** Entität unter dem Fadenkreuz in Reichweite, 0 = keine. */
  target: number;
  /** Kamera des letzten Frames, null ohne eigene Figur. */
  camera: CameraPose | null;
  /** Ob die eigene Figur im letzten Frame gezeichnet wurde. */
  selfVisible: boolean;
  touchLayout: boolean;
}

/** Was der Rest des Clients zu den Netzwerk-Werten beisteuert. */
export type StatsExtra = Pick<
  HudStats,
  'device' | 'yaw' | 'pitch' | 'slot' | 'target' | 'camera' | 'selfVisible' | 'touchLayout'
>;

/** Kampf-Anzeige für automatisierte Tests: Zähler und was gerade zu sehen ist. */
export interface CombatDebug {
  ownShots: number;
  dryFires: number;
  burst: number;
  blocked: boolean;
  events: number;
  respawnRequests: number;
  actionErrors: number;
  ownTracers: number;
  otherTracers: number;
  flashes: number;
  impacts: number;
  hitMarkers: number;
  headMarkers: number;
  lethalMarkers: number;
  damage: number;
  feed: number;
  visible: { downed: boolean; respawnEnabled: boolean; damageMarks: number; feed: string[] };
}

declare global {
  interface Window {
    /** Nur in Entwicklungs-Builds gesetzt, für automatisierte Smoke-Tests. */
    __heatrush?: {
      readonly client: GameClient | null;
      getStats(): HudStats;
      getCombat(): CombatDebug;
      /** Blickrichtung setzen (Bogenmaß), weil headless keine Maus gefangen werden kann. */
      aim(yaw: number, pitch: number): void;
      /** Eine gehaltene Aktion drücken oder loslassen, wie über eine Taste. */
      hold(
        action: 'fire' | 'moveForward' | 'aim' | 'reload' | 'surrender' | 'interact',
        down: boolean,
      ): void;
      selectSlot(slot: number): void;
      /** Wiedereinstieg wie über den Knopf. */
      respawn(): void;
    };
  }
}

const STATE_KEYS: Record<HudStats['status'], TextKey> = {
  idle: 'debug.stateIdle',
  connecting: 'debug.stateConnecting',
  authenticating: 'debug.stateAuthenticating',
  playing: 'debug.statePlaying',
  closed: 'debug.stateClosed',
};
const DEBUG_REFRESH_MS = 250;
/** Die Anzeige folgt den Snapshots. Öfter als 20-mal pro Sekunde lohnt kein Layout. */
const HUD_REFRESH_MS = 50;
/** Platzhalter für "kein Wert" in der Debug-Anzeige. */
const NO_VALUE = '-';

export function collectStats(client: GameClient | null, fps: number, extra: StatsExtra): HudStats {
  const stats = client?.stats;
  const state = client?.predictedState;
  const self = client?.self ?? null;
  return {
    status: client?.status ?? 'idle',
    playerId: client?.playerId ?? null,
    rttMs: stats?.rttMs ?? 0,
    corrections: stats?.corrections ?? 0,
    maxCorrection: stats?.maxCorrection ?? 0,
    pendingInputs: stats?.pendingInputs ?? 0,
    lead: stats?.lead ?? null,
    leadTarget: stats?.leadTarget ?? 0,
    resyncs: stats?.resyncs ?? 0,
    stalled: stats?.stalled ?? false,
    snapshotsReceived: stats?.snapshotsReceived ?? 0,
    inputsSent: stats?.inputsSent ?? 0,
    // Vor dem ersten Frame meldet die Engine Infinity.
    fps: Number.isFinite(fps) ? fps : 0,
    x: state?.x ?? 0,
    y: state?.y ?? 0,
    z: state?.z ?? 0,
    self: self
      ? {
          health: self.health,
          status: self.status,
          statusTicks: self.statusTicks,
          heat: self.heat,
          slot: self.slot,
          ammo: self.ammo,
          reserve: self.reserve,
          burst: self.burst,
          flags: self.flags,
        }
      : null,
    side: sideOf(client?.faction ?? null),
    locale: getLocale(),
    ...extra,
  };
}

/** Kleine Debug-Anzeige auf F3. Zeigt nur Werte, die der Client ohnehin kennt. */
export class DebugPanel {
  private readonly element = byId('debug');
  private lastRefreshMs = -Infinity;

  constructor() {
    this.element.hidden = !import.meta.env.DEV;
    window.addEventListener('keydown', (event) => {
      if (event.code !== 'F3') return;
      // F3 öffnet sonst die Suche des Browsers.
      event.preventDefault();
      this.element.hidden = !this.element.hidden;
      this.lastRefreshMs = -Infinity;
    });
  }

  update(nowMs: number, read: () => HudStats): void {
    // Text nur ein paar Mal pro Sekunde erneuern: Jede Änderung kostet ein Layout.
    if (this.element.hidden || nowMs - this.lastRefreshMs < DEBUG_REFRESH_MS) return;
    this.lastRefreshMs = nowMs;
    const stats = read();
    const rows: [label: string, value: string][] = [
      [t('debug.state'), t(STATE_KEYS[stats.status])],
      [t('debug.playerId'), stats.playerId === null ? NO_VALUE : String(stats.playerId)],
      [t('debug.device'), t(DEVICE_KEYS[stats.device])],
      [t('debug.latency'), t('debug.latencyValue', { ms: stats.rttMs.toFixed(0) })],
      [
        t('debug.corrections'),
        t('debug.correctionsValue', {
          count: stats.corrections,
          max: stats.maxCorrection.toFixed(2),
        }),
      ],
      [t('debug.pending'), String(stats.pendingInputs)],
      [
        t('debug.lead'),
        t('debug.leadValue', {
          lead: stats.lead ?? NO_VALUE,
          target: stats.leadTarget,
          resyncs: stats.resyncs,
        }),
      ],
      [t('debug.stalled'), t(stats.stalled ? 'debug.yes' : 'debug.no')],
      [t('debug.fps'), stats.fps.toFixed(0)],
      [
        t('debug.position'),
        [stats.x, stats.y, stats.z].map((value) => value.toFixed(2)).join('  '),
      ],
    ];
    // Die Namen sind je nach Sprache verschieden lang: auf die längste Spalte auffüllen.
    const width = Math.max(...rows.map(([label]) => label.length)) + 2;
    this.element.textContent = rows.map(([label, value]) => label.padEnd(width) + value).join('\n');
  }
}

/** Was die Anzeige in einem Frame zeigt. */
export interface HudFrame {
  /** Eigener Zustand vom Server, null vor dem ersten Snapshot oder ohne Verbindung. */
  self: Readonly<SelfState> | null;
  side: Side | null;
  /** Lokal gewählter Waffen-Slot (für die Markierung in der Waffenliste). */
  selectedSlot: number;
  /** Name der Figur unter dem Fadenkreuz in Reichweite, null ohne Ziel. */
  targetName: string | null;
  /** Schussbahn von der Mündung zum Zielpunkt blockiert (der Schuss träfe die Deckung). */
  blocked: boolean;
  fovY: number;
  viewportHeight: number;
}

/** Setzt Text nur bei einer Änderung: Jede Änderung im DOM kostet ein Layout. */
class TextCell {
  private last: string | null = null;

  constructor(private readonly element: HTMLElement) {}

  set(value: string): void {
    if (this.last === value) return;
    this.last = value;
    this.element.textContent = value;
  }
}

/**
 * Anzeige im Spiel: Leben, Munition, Waffe, Heat, Status mit Restzeit, Fadenkreuz, Spawn-Schutz.
 *
 * Alle Werte kommen vom Server (SelfState im Snapshot) und werden hier nur gezeigt, nie
 * vorhergesagt. Seite, Heat und Status sind nie allein über Farbe erkennbar: Die Seite hat ein
 * eigenes Symbol und ihren Namen, Heat zeigt gefüllte und leere Punkte plus die Zahl, der
 * Status steht als Text da.
 */
export class Hud {
  private readonly root = byId('hud');
  private readonly sideBadge = el('div', 'hud-side');
  private readonly sideName = el('span');
  private readonly healthBar = el('div', 'hud-bar');
  private readonly healthFill = el('div', 'hud-bar-fill');
  private readonly healthNumber: TextCell;
  private readonly statusLine: TextCell;
  private readonly banner = el('div', 'hud-banner');
  private readonly bannerText: TextCell;
  private readonly heat = el('div', 'hud-heat');
  private readonly pips: HTMLElement[] = [];
  private readonly heatNumber: TextCell;
  private readonly weaponName: TextCell;
  private readonly ammo: TextCell;
  private readonly reloading = el('div', 'hud-reloading');
  private readonly slots = el('ol', 'hud-slots');
  private readonly protection = el('div', 'hud-protected');
  private readonly crosshair = el('div', 'crosshair');
  private readonly target = el('div', 'hud-target');
  private readonly targetText: TextCell;
  private readonly blockedLabel = el('div', 'hud-blocked');

  private lastRefreshMs = -Infinity;
  private shownSide: Side | null | undefined;
  private shownLocale: Locale | null = null;
  private shownHealth = -1;
  private shownHeat = -1;
  private shownGap = -1;
  private shownSlot = -1;

  constructor() {
    const vitals = el('div', 'hud-vitals');
    this.sideBadge.append(this.sideName);
    const health = el('div', 'hud-health');
    const healthLabel = el('span', 'hud-label');
    bindText(healthLabel, msg('hud.health'));
    this.healthBar.setAttribute('role', 'meter');
    this.healthBar.setAttribute('aria-valuemin', '0');
    this.healthBar.setAttribute('aria-valuemax', '100');
    bindText(this.healthBar, msg('hud.health'), 'aria-label');
    this.healthBar.append(this.healthFill);
    const healthNumber = el('span', 'hud-number');
    health.append(healthLabel, this.healthBar, healthNumber);
    this.healthNumber = new TextCell(healthNumber);
    const statusLine = el('div', 'hud-status');
    this.statusLine = new TextCell(statusLine);
    vitals.append(this.sideBadge, health, statusLine);

    this.bannerText = new TextCell(this.banner);
    this.banner.setAttribute('role', 'status');

    const heatLabel = el('span', 'hud-label');
    bindText(heatLabel, msg('hud.heat'));
    const pipRow = el('div', 'hud-pips');
    for (let i = 0; i < MAX_HEAT; i++) {
      const pip = el('span', 'hud-pip');
      this.pips.push(pip);
      pipRow.append(pip);
    }
    const heatNumber = el('span', 'hud-number');
    this.heatNumber = new TextCell(heatNumber);
    this.heat.append(heatLabel, pipRow, heatNumber);

    const weapon = el('div', 'hud-weapon');
    const weaponName = el('div', 'hud-weapon-name');
    this.weaponName = new TextCell(weaponName);
    const ammoRow = el('div', 'hud-ammo');
    const ammoLabel = el('span', 'hud-label');
    bindText(ammoLabel, msg('hud.ammo'));
    const ammoValue = el('span', 'hud-number');
    this.ammo = new TextCell(ammoValue);
    ammoRow.append(ammoLabel, ammoValue);
    bindText(this.reloading, msg('hud.reloading'));
    weapon.append(weaponName, ammoRow, this.reloading, this.slots);

    const protectionText = el('span');
    bindText(protectionText, msg('hud.protected'));
    this.protection.append(icon('shield'), protectionText);

    for (const part of ['top', 'right', 'bottom', 'left', 'dot']) {
      this.crosshair.append(el('i', `crosshair-${part}`));
    }
    this.crosshair.setAttribute('aria-hidden', 'true');
    this.targetText = new TextCell(this.target);
    // Nicht nur Form und Farbe: Eine blockierte Schussbahn steht auch als Text da.
    bindText(this.blockedLabel, msg('combat.blocked'));
    this.blockedLabel.hidden = true;

    this.root.append(
      vitals,
      this.heat,
      weapon,
      this.protection,
      this.banner,
      this.crosshair,
      this.target,
      this.blockedLabel,
    );
    this.root.hidden = true;
  }

  /** frame = null: nicht im Spiel, die Anzeige verschwindet. */
  update(nowMs: number, frame: HudFrame | null): void {
    if (frame === null) {
      if (!this.root.hidden) this.root.hidden = true;
      this.lastRefreshMs = -Infinity;
      return;
    }
    if (nowMs - this.lastRefreshMs < HUD_REFRESH_MS) return;
    this.lastRefreshMs = nowMs;
    if (this.root.hidden) this.root.hidden = false;

    const locale = getLocale();
    const localeChanged = locale !== this.shownLocale;
    this.shownLocale = locale;
    if (frame.side !== this.shownSide || localeChanged) this.showSide(frame.side);

    const self = frame.self;
    const health = self?.health ?? 0;
    if (health !== this.shownHealth) {
      this.shownHealth = health;
      this.healthFill.style.width = `${(healthFraction(health) * 100).toFixed(1)}%`;
      this.healthBar.setAttribute('aria-valuenow', String(health));
    }
    this.healthNumber.set(String(health));

    const status = self?.status ?? PlayerStatus.Alive;
    const statusName = t(STATUS_KEYS[status]);
    const seconds = statusSeconds(self?.statusTicks ?? 0);
    const statusText =
      seconds === null ? statusName : t('hud.statusTime', { status: statusName, seconds });
    this.statusLine.set(statusText);
    const alive = status === PlayerStatus.Alive;
    // K. o. und Zelle haben einen eigenen Bildschirm mit Restzeit (combat-hud.ts).
    const ownScreen = status === PlayerStatus.Dead || status === PlayerStatus.Jailed;
    this.banner.hidden = alive || ownScreen;
    this.bannerText.set(alive || ownScreen ? '' : statusText);
    this.root.dataset.status = String(status);

    const heat = heatLevel(self?.heat ?? 0);
    if (heat !== this.shownHeat) {
      this.shownHeat = heat;
      this.pips.forEach((pip, index) => pip.classList.toggle('filled', index < heat));
    }
    this.heatNumber.set(String(heat));

    // Waffe und Munition gehören zum Slot, den der Server bestätigt hat.
    const weapon = weaponFor(frame.side, self?.slot ?? frame.selectedSlot);
    this.weaponName.set(t(weapon?.nameKey ?? 'hud.noWeapon'));
    this.ammo.set(t('hud.ammoValue', { magazine: self?.ammo ?? 0, reserve: self?.reserve ?? 0 }));
    const flags = self?.flags ?? 0;
    this.reloading.hidden = (flags & SelfFlag.Reloading) === 0;
    this.protection.hidden = (flags & SelfFlag.Protected) === 0;
    if (frame.selectedSlot !== this.shownSlot) {
      this.shownSlot = frame.selectedSlot;
      Array.from(this.slots.children).forEach((entry, index) => {
        if (index === frame.selectedSlot) entry.setAttribute('aria-current', 'true');
        else entry.removeAttribute('aria-current');
      });
    }

    const gap = Math.round(
      crosshairGap(weapon, self?.burst ?? 0, frame.fovY, frame.viewportHeight),
    );
    if (gap !== this.shownGap) {
      this.shownGap = gap;
      this.crosshair.style.setProperty('--gap', `${gap}px`);
    }
    this.crosshair.hidden = !alive;
    const blocked = alive && frame.blocked;
    this.crosshair.classList.toggle('blocked', blocked);
    this.blockedLabel.hidden = !blocked;
    const hasTarget = frame.targetName !== null && alive;
    this.crosshair.classList.toggle('on-target', hasTarget);
    this.target.hidden = !hasTarget;
    this.targetText.set(hasTarget ? t('hud.target', { name: frame.targetName ?? '' }) : '');
  }

  private showSide(side: Side | null): void {
    this.shownSide = side;
    this.shownSlot = -1;
    this.sideBadge.hidden = side === null;
    this.slots.replaceChildren();
    if (side === null) return;
    this.sideBadge.dataset.side = side;
    this.sideBadge.replaceChildren(sideIcon(side), this.sideName);
    this.sideName.textContent = t(sideNameKey(side));
    LOADOUTS[side].forEach((id, index) => {
      const entry = el('li', 'hud-slot');
      entry.textContent = t('hud.slotEntry', {
        number: index + 1,
        weapon: t(WEAPONS[id].nameKey),
      });
      this.slots.append(entry);
    });
  }
}
