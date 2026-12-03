import type { ClientStatus, GameClient } from '@heatrush/client-core';
import type { Side } from '@heatrush/content';
import { sideNameKey } from '@heatrush/content';
import type { LoopDebug } from './loop-hud';
import type { MenuDebug } from './menu';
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
import { getLocale, msg, t, tm, type Locale, type Message, type TextKey } from './i18n';
import { icon, sideIcon } from './icons';
import {
  SECTOR_WIDTH,
  SOUND_ICONS,
  SOUND_KIND_KEYS,
  SOUND_RANGE_KEYS,
  sectorBearing,
  teamStatusKey,
  type MarkerPlace,
  type SoundMark,
} from './sense-model';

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
  /** Ziel im Blick und in Reichweite (Handle, Team-Platz oder Objekt-ID), 0 = keins. */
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
        action:
          'fire' | 'moveForward' | 'sprint' | 'aim' | 'reload' | 'surrender' | 'interact' | 'sneak',
        down: boolean,
      ): void;
      selectSlot(slot: number): void;
      /** Wiedereinstieg wie über den Knopf. */
      respawn(): void;
      /** Sinne und Interaktion (M3): was Ring, Marker, Hinweis und Liste gerade zeigen. */
      getSense(): SenseDebug;
      /** Crime-Loop (M4): was Uhr, Beute, Extraction, Einsatz-Karte und Menü gerade zeigen. */
      getLoop(): LoopDebug & { menu: MenuDebug };
      /** Wunsch "Nehmen" für einen Platz der offenen Liste, wie über den Knopf. */
      take(slot: number): void;
      /** Wunsch "Beute ablegen", wie über G. */
      dropLoot(): void;
      /** Wunsch "Extraction" an einem Punkt (1 bis 6). Liefert die requestId oder null. */
      extract(point: number): number | null;
      /** Wunsch "Kleidung wechseln", wie über T. */
      changeOutfit(): void;
      /** Einstieg auf einer Seite, wie über die Knöpfe im Menü. */
      play(side: Side): Promise<void>;
      /** Wiedereinstieg nach der Extraction, wie über den Knopf im Menü. */
      reenter(): void;
      /** Alles im Schließfach auswählen und verkaufen, wie per Klick. */
      sellAll(): Promise<void>;
      /** Seit M5: Stadt, Fahrzeuge, Qualität und Zählwerk, wie auf dem Bildschirm. */
      getCity(): CityDebug;
    };
  }
}

/** Stadt (M5) für automatisierte Tests: nur, was auch auf dem Bildschirm steht. */
export interface CityDebug {
  drive: boolean;
  police: boolean;
  tile: 'none' | 'loading' | 'failed';
  reduced: boolean;
  map: boolean;
  quality: 'low' | 'medium' | 'high';
  seated: boolean;
  vehicles: number;
  tilesLoaded: number;
  tileMisses: number;
  drawCalls: number;
  triangles: number;
  fullFigures: number;
  crowd: number;
  rainDrops: number;
}

/** Anzeige der Sinne für automatisierte Tests. Enthält nur, was auch auf dem Bildschirm steht. */
export interface SenseDebug {
  /** Geräusche auf dem Ring: Art, Sektor (Welt) und Entfernungsstufe, wie vom Server gemeldet. */
  sounds: { kind: number; sector: number; range: number }[];
  /** Gezeigte Team-Marker (Team-Plätze). */
  teamMarkers: number[];
  /** Hinweis am Ziel als Text, null ohne Ziel. */
  hint: string | null;
  /** Fortschritt der eigenen Interaktion 0 bis 1, null ohne. */
  progress: number | null;
  hidden: boolean;
  sneaking: boolean;
  /** Zeilen der Container-Liste, null wenn sie zu ist. */
  container: string[] | null;
  /** Angeforderte Töne nach Art (SoundKind). */
  tones: Record<number, number>;
  /** Dargestellte Türen (offen), Container und fremde Figuren. */
  doorsOpen: number;
  containers: number;
  figures: number;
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
          activity: self.activity,
          activityLeft: self.activityLeft,
          activityTarget: self.activityTarget,
          hideSpot: self.hideSpot,
          hidePhase: self.hidePhase,
          carry: self.carry,
          extract: self.extract,
          charges: self.charges,
          seat: self.seat,
          drive: self.drive,
          police: self.police,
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
  /** Was im Blick und in Reichweite ist (Name eines Teammitglieds, sonst was man sieht). */
  targetName: Message | string | null;
  /**
   * Was die Taste "interagieren" hier tut. key ist die Beschriftung der Taste (null mit
   * Touch-Bedienung: Dort trägt der Knopf den Hinweis).
   */
  hint: { key: Message | string | null; action: Message } | null;
  /** Eigene Figur sitzt im Versteck: kein Fadenkreuz, die Welt nur durch den Schlitz. */
  hidden: boolean;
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
  private readonly hint = el('div', 'hud-hint');
  private readonly hintKey = el('kbd', 'hud-hint-key');
  private readonly hintKeyText: TextCell;
  private readonly hintText: TextCell;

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
    // Symbol, Zahl und Segmente: Die Stufe ist nie nur an der Farbe zu erkennen (6a).
    const heatIcon = icon('heat');
    heatIcon.classList.add('hud-heat-icon');
    this.heat.append(heatIcon, heatLabel, pipRow, heatNumber);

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
    const hintText = el('span');
    this.hint.append(this.hintKey, hintText);
    this.hintKeyText = new TextCell(this.hintKey);
    this.hintText = new TextCell(hintText);
    this.hint.hidden = true;

    this.root.append(
      vitals,
      this.heat,
      weapon,
      this.protection,
      this.banner,
      this.crosshair,
      this.target,
      this.blockedLabel,
      this.hint,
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
    this.crosshair.hidden = !alive || frame.hidden;
    const blocked = alive && !frame.hidden && frame.blocked;
    this.crosshair.classList.toggle('blocked', blocked);
    this.blockedLabel.hidden = !blocked;
    const hasTarget = frame.targetName !== null && alive;
    this.crosshair.classList.toggle('on-target', hasTarget);
    this.target.hidden = !hasTarget;
    const name = frame.targetName ?? '';
    this.targetText.set(
      hasTarget ? t('hud.target', { name: typeof name === 'string' ? name : tm(name) }) : '',
    );
    // Hinweis am Ziel: Taste und was sie hier tut. Im Versteck heißt sie "verlassen".
    const hint = alive ? frame.hint : null;
    this.hint.hidden = hint === null;
    if (hint) {
      const key = hint.key;
      this.hintKey.hidden = key === null;
      this.hintKeyText.set(key === null ? '' : typeof key === 'string' ? key : tm(key));
      this.hintText.set(tm(hint.action));
    }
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

/** Ein Teammitglied für den Marker: Platz im Bild, Name, Entfernung und Status. */
export interface TeamMark {
  /** Team-Platz 1 bis 15. */
  readonly slot: number;
  /** Spielname, undefined solange der Server ihn noch nicht genannt hat. */
  readonly name: string | undefined;
  readonly place: MarkerPlace;
  readonly meters: number;
  readonly status: PlayerStatus;
}

export interface SenseFrame {
  /** Blickrichtung der Kamera in Protokoll-Einheiten (dreht den Geräusch-Ring mit). */
  readonly cameraYaw: number;
  readonly sounds: readonly { mark: SoundMark; alpha: number }[];
  readonly team: readonly TeamMark[];
  /** Eigene Figur sitzt im Versteck: Blende mit Sehschlitz und Hinweis. */
  readonly hidden: boolean;
}

interface SoundElement {
  readonly root: HTMLElement;
  readonly badge: HTMLElement;
  readonly kind: TextCell;
  readonly range: TextCell;
  shownIcon: number;
}

interface TeamElement {
  readonly root: HTMLElement;
  readonly arrow: HTMLElement;
  readonly name: TextCell;
  readonly distance: TextCell;
  readonly status: TextCell;
  readonly statusElement: HTMLElement;
}

/**
 * Anzeige der Sinne (M3): Geräusch-Ring um die Bildmitte, Marker der Teammitglieder und die
 * Blende im Versteck.
 *
 * Der Ring zeigt genau das, was der Server zu einem Geräusch nennt: Art, Sektor (22,5° breit)
 * und Entfernungsstufe. Ein Bogen deckt den ganzen Sektor ab, nie einen Punkt darin. Jede Art
 * hat ein eigenes Symbol und ihren Namen, die Stufe steht als Wort da: Nichts hängt allein an
 * der Farbe. Namen der Teammitglieder kommen von anderen Spielern und werden nur als Text gesetzt.
 */
export class SenseHud {
  private readonly ring = el('div', 'sound-ring');
  private readonly sounds: SoundElement[] = [];
  private readonly top = byId('hud-top');
  private readonly teamLayer = el('div', 'team-layer');
  private readonly team: TeamElement[] = [];
  private readonly slit = el('div', 'slit-view');
  private shownSounds: SoundMark[] = [];
  private shownTeam: number[] = [];

  constructor() {
    this.ring.setAttribute('role', 'status');
    this.ring.style.setProperty('--sector', `${SECTOR_WIDTH.toFixed(4)}rad`);
    byId('hud').append(this.ring);
    this.top.append(this.teamLayer);
    const slitText = el('p', 'slit-text');
    bindText(slitText, msg('hide.hidden'));
    this.slit.append(el('i', 'slit-top'), el('i', 'slit-bottom'), slitText);
    this.slit.hidden = true;
    // Unter der Anzeige, über dem Bild: Die Blende gehört zur Welt, nicht zu den Werten.
    byId('hud').prepend(this.slit);
    this.top.hidden = true;
  }

  /** frame = null: nicht im Spiel, alles verschwindet. */
  update(frame: SenseFrame | null): void {
    if (this.top.hidden !== (frame === null)) this.top.hidden = frame === null;
    if (frame === null) {
      this.shownSounds = [];
      this.shownTeam = [];
      for (const element of this.sounds) element.root.hidden = true;
      for (const element of this.team) element.root.hidden = true;
      this.slit.hidden = true;
      return;
    }
    if (this.slit.hidden === frame.hidden) this.slit.hidden = !frame.hidden;
    this.updateSounds(frame);
    this.updateTeam(frame.team);
  }

  /** Für den Browser-Test: was gerade zu sehen ist. */
  get visible(): Pick<SenseDebug, 'sounds' | 'teamMarkers'> {
    return {
      sounds: this.shownSounds.map(({ kind, sector, range }) => ({ kind, sector, range })),
      teamMarkers: [...this.shownTeam],
    };
  }

  private updateSounds(frame: SenseFrame): void {
    const visible = frame.sounds;
    while (this.sounds.length < visible.length) this.sounds.push(this.createSound());
    this.shownSounds = visible.map((entry) => entry.mark);
    this.sounds.forEach((element, index) => {
      const entry = visible[index];
      element.root.hidden = entry === undefined;
      if (!entry) return;
      const { mark } = entry;
      // Nur die Mitte des Sektors relativ zum Blick. Der Bogen ist so breit wie der Sektor.
      const bearing = sectorBearing(mark.sector, frame.cameraYaw);
      element.root.style.transform = `rotate(${bearing.toFixed(3)}rad)`;
      element.badge.style.transform = `translateX(-50%) rotate(${(-bearing).toFixed(3)}rad)`;
      element.root.style.opacity = (0.35 + 0.65 * entry.alpha).toFixed(2);
      element.root.dataset.volume = String(mark.volume);
      element.root.dataset.range = String(mark.range);
      if (element.shownIcon !== mark.kind) {
        element.shownIcon = mark.kind;
        element.badge.querySelector('svg')?.remove();
        element.badge.prepend(icon(SOUND_ICONS[mark.kind]));
      }
      element.kind.set(t(SOUND_KIND_KEYS[mark.kind]));
      element.range.set(t(SOUND_RANGE_KEYS[mark.range]));
    });
  }

  private createSound(): SoundElement {
    const root = el('div', 'sound-mark');
    const badge = el('div', 'sound-badge');
    const kind = el('span', 'sound-kind');
    const range = el('span', 'sound-range');
    badge.append(kind, range);
    root.append(el('i', 'sound-arc'), badge);
    this.ring.append(root);
    return {
      root,
      badge,
      kind: new TextCell(kind),
      range: new TextCell(range),
      shownIcon: 0,
    };
  }

  private updateTeam(marks: readonly TeamMark[]): void {
    while (this.team.length < marks.length) this.team.push(this.createTeam());
    this.shownTeam = marks.map((mark) => mark.slot);
    this.team.forEach((element, index) => {
      const mark = marks[index];
      element.root.hidden = mark === undefined;
      if (!mark) return;
      const { place } = mark;
      element.root.style.left = `${((place.x + 1) * 50).toFixed(2)}%`;
      element.root.style.top = `${((1 - place.y) * 50).toFixed(2)}%`;
      // Am Bildrand zeigt ein Pfeil, wohin man sich drehen muss.
      element.arrow.hidden = place.inside;
      if (!place.inside) element.arrow.style.transform = `rotate(${place.angle.toFixed(3)}rad)`;
      element.name.set(mark.name ?? t('team.marker'));
      element.distance.set(t('team.distance', { meters: Math.round(mark.meters) }));
      const status = teamStatusKey(mark.status);
      element.statusElement.hidden = status === null;
      element.status.set(status === null ? '' : t(status));
      element.root.dataset.status = String(mark.status);
    });
  }

  private createTeam(): TeamElement {
    const root = el('div', 'team-marker');
    const arrow = el('i', 'team-arrow');
    const name = el('span', 'team-name');
    const distance = el('span', 'team-distance');
    const status = el('span', 'team-status');
    const text = el('div', 'team-text');
    text.append(name, distance, status);
    root.append(arrow, icon('team'), text);
    this.teamLayer.append(root);
    return {
      root,
      arrow,
      name: new TextCell(name),
      distance: new TextCell(distance),
      status: new TextCell(status),
      statusElement: status,
    };
  }
}
