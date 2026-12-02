import {
  AMMO_WARNING_KEYS,
  DamageMarks,
  FeedLog,
  HIT_MARKER_MS,
  relativeYaw,
  type AmmoWarning,
  type DownedScreen,
  type HitMarkerKind,
} from './combat-model';
import { bindText, byId, el } from './dom';
import { getLocale, msg, t, tm, type Locale, type Message } from './i18n';

/** Was die Kampf-Anzeige in einem Frame zeigt. Alles stammt vom Server oder ist reine Anzeige. */
export interface CombatHudFrame {
  nowMs: number;
  /** Blickrichtung der Kamera in Protokoll-Einheiten (für die Treffer-Richtungen). */
  cameraYaw: number;
  /**
   * Ring um das Fadenkreuz, 0 bis 1: Ergeben (zählt der Client mit, als Hinweis) oder eine
   * Interaktion, deren Fortschritt der Server meldet (Handschellen, Öffnen, Versteck verlassen).
   * seconds ist die Restzeit in ganzen Sekunden. null ohne Halten.
   */
  hold: {
    kind: 'surrender' | 'cuff' | 'open' | 'leave';
    progress: number;
    seconds: number;
  } | null;
  /** Hinweis, warum Ergeben gerade nicht geht. */
  surrenderNeedsHeat: boolean;
  ammo: AmmoWarning;
  /** Nachladen: Anteil 0..1, NaN bei unbekanntem Fortschritt, null ohne Nachladen. */
  reload: number | null;
  downed: DownedScreen | null;
  /** Ob der Spieler ein Team hat: Dann nennt der Bildschirm für K. o. und Zelle dessen Marker. */
  hasTeam: boolean;
}

const NOTICE_MS = 3500;
const CLICK_MS = 350;

/** Startet eine CSS-Animation neu, auch wenn sie gerade läuft. */
function restart(element: HTMLElement, className: string): void {
  element.classList.remove(className);
  // Erzwingt ein Layout, damit der Browser das Entfernen sieht. Nur bei Ereignissen.
  void element.offsetWidth;
  element.classList.add(className);
}

/**
 * Anzeige für den Kampf: Treffer-Markierung, Richtung erlittener Treffer, Meldungen am Rand,
 * Ring für Ergeben und Handschellen, Nachladen, Munitionswarnung, Klick bei leerem Magazin,
 * Hinweise auf abgelehnte Aktionen und der Bildschirm für K. o. und Zelle.
 *
 * Texte kommen immer über t() und werden als Text gesetzt, nie als HTML: Namen in den Meldungen
 * stammen von anderen Spielern.
 */
export class CombatHud {
  private readonly root = byId('hud');
  private readonly hit = el('div', 'hit-marker');
  private readonly damageRing = el('div', 'damage-ring');
  private readonly damageArrows: HTMLElement[] = [];
  private readonly marks = new DamageMarks();
  private readonly feedList = el('ul', 'combat-feed');
  private readonly feed = new FeedLog();
  private readonly holdRing = el('div', 'hold-ring');
  private readonly holdLabel = el('div', 'hold-label');
  private readonly clickCue = el('div', 'click-cue');
  private readonly notice = el('div', 'combat-notice');
  private readonly ammoWarning = el('div', 'ammo-warning');
  private readonly reloadBar = el('div', 'reload-bar');
  private readonly reloadFill = el('div', 'reload-fill');
  private readonly downed = el('div', 'downed');
  private readonly downedTitle = el('h2', 'downed-title');
  private readonly downedTime = el('p', 'downed-time');
  private readonly downedHint = el('p', 'downed-hint');
  private readonly downedView = el('p', 'downed-view');
  private readonly respawn = el('button', 'downed-respawn');

  private hitUntilMs = 0;
  private noticeUntilMs = 0;
  private clickUntilMs = 0;
  private shownFeed = '';
  private shownLocale: Locale | null = null;
  private shownDowned = '';
  private shownHold = '';
  private shownAmmo: AmmoWarning = 'none';

  /** Zähler für die Entwickler-Anzeige und den Browser-Test. */
  readonly counts = { hitMarkers: 0, headMarkers: 0, lethalMarkers: 0, damage: 0, feed: 0 };

  constructor(onRespawn: () => void) {
    this.hit.setAttribute('aria-hidden', 'true');
    for (const corner of ['a', 'b', 'c', 'd']) this.hit.append(el('i', `hit-${corner}`));
    this.hit.hidden = true;
    this.damageRing.setAttribute('aria-hidden', 'true');
    this.feedList.setAttribute('aria-live', 'polite');
    this.holdRing.setAttribute('aria-hidden', 'true');
    this.holdRing.hidden = true;
    this.holdLabel.hidden = true;
    this.clickCue.hidden = true;
    bindText(this.clickCue, msg('combat.click'));
    this.notice.setAttribute('role', 'status');
    this.notice.hidden = true;
    this.ammoWarning.hidden = true;
    this.reloadBar.append(this.reloadFill);
    this.reloadBar.hidden = true;
    bindText(this.reloadBar, msg('hud.reloading'), 'aria-label');
    this.reloadBar.setAttribute('role', 'progressbar');

    this.root.append(
      this.damageRing,
      this.hit,
      this.holdRing,
      this.holdLabel,
      this.clickCue,
      this.notice,
      this.ammoWarning,
      this.reloadBar,
    );
    // Die Meldungen liegen über dem Bildschirm für K. o. und Zelle: Wer dort wartet, sieht die
    // Welt nicht mehr, aber weiter, was mit ihm und seinem Team passiert (Entwurf M3, 6).
    byId('hud-top').append(this.feedList);

    // Eigene Ebene über der Touch-Bedienung: Der Knopf muss auch dort antippbar sein.
    this.respawn.type = 'button';
    bindText(this.respawn, msg('combat.respawn'));
    this.respawn.addEventListener('click', () => onRespawn());
    const panel = el('div', 'downed-panel');
    panel.append(this.downedTitle, this.downedTime, this.respawn, this.downedHint, this.downedView);
    this.downed.append(panel);
    this.downed.setAttribute('role', 'dialog');
    this.downed.hidden = true;
    document.body.append(this.downed);
  }

  hitMarker(kind: HitMarkerKind, nowMs: number): void {
    this.hit.dataset.kind = kind;
    this.hit.hidden = false;
    restart(this.hit, 'show');
    this.hitUntilMs = nowMs + HIT_MARKER_MS[kind];
    this.counts.hitMarkers++;
    if (kind === 'head') this.counts.headMarkers++;
    if (kind === 'lethal') this.counts.lethalMarkers++;
  }

  damage(fromYaw: number, amount: number, nowMs: number): void {
    this.marks.add(fromYaw, amount, nowMs);
    this.counts.damage++;
  }

  feedLine(message: Message, nowMs: number): void {
    this.feed.push(message, nowMs);
    this.counts.feed++;
  }

  click(nowMs: number): void {
    this.clickCue.hidden = false;
    restart(this.clickCue, 'show');
    this.clickUntilMs = nowMs + CLICK_MS;
  }

  showNotice(message: Message, nowMs: number): void {
    bindText(this.notice, message);
    this.notice.hidden = false;
    this.noticeUntilMs = nowMs + NOTICE_MS;
  }

  /** Neue Verbindung: alles aus der alten Sitzung ausblenden. */
  reset(): void {
    this.marks.clear();
    this.feed.clear();
    this.hit.hidden = true;
    this.notice.hidden = true;
    this.clickCue.hidden = true;
    this.downed.hidden = true;
    this.shownDowned = '';
    this.shownFeed = '';
    this.feedList.replaceChildren();
  }

  /** frame = null: nicht im Spiel. */
  update(frame: CombatHudFrame | null): void {
    if (frame === null) {
      if (!this.downed.hidden) this.downed.hidden = true;
      this.shownDowned = '';
      return;
    }
    const now = frame.nowMs;
    const locale = getLocale();
    const localeChanged = locale !== this.shownLocale;
    this.shownLocale = locale;

    if (!this.hit.hidden && now >= this.hitUntilMs) this.hit.hidden = true;
    if (!this.clickCue.hidden && now >= this.clickUntilMs) this.clickCue.hidden = true;
    if (!this.notice.hidden && now >= this.noticeUntilMs) this.notice.hidden = true;

    this.updateDamage(frame);
    this.updateFeed(now, localeChanged);
    this.updateHold(frame, localeChanged);
    this.updateAmmo(frame, localeChanged);
    this.updateDowned(frame.downed, frame.hasTeam, localeChanged);
  }

  /** Für den Browser-Test: was gerade sichtbar ist. */
  get visible(): { downed: boolean; respawnEnabled: boolean; damageMarks: number; feed: string[] } {
    return {
      downed: !this.downed.hidden,
      respawnEnabled: !this.downed.hidden && !this.respawn.hidden && !this.respawn.disabled,
      damageMarks: this.damageArrows.filter((arrow) => !arrow.hidden).length,
      feed: Array.from(this.feedList.children, (item) => item.textContent ?? ''),
    };
  }

  private updateDamage(frame: CombatHudFrame): void {
    const visible = this.marks.visible(frame.nowMs);
    while (this.damageArrows.length < visible.length) {
      const arrow = el('div', 'damage-arrow');
      this.damageArrows.push(arrow);
      this.damageRing.append(arrow);
    }
    this.damageArrows.forEach((arrow, index) => {
      const entry = visible[index];
      arrow.hidden = entry === undefined;
      if (!entry) return;
      // Nur die Richtung relativ zur Kamera, nie ein Ort: Die Marke dreht mit dem Blick mit.
      const angle = relativeYaw(entry.mark.fromYaw, frame.cameraYaw);
      arrow.style.transform = `rotate(${angle.toFixed(3)}rad)`;
      arrow.style.opacity = entry.alpha.toFixed(2);
    });
  }

  private updateFeed(nowMs: number, localeChanged: boolean): void {
    const messages = this.feed.visible(nowMs);
    const texts = messages.map((message) => tm(message));
    const signature = texts.join('\n');
    if (signature === this.shownFeed && !localeChanged) return;
    this.shownFeed = signature;
    this.feedList.replaceChildren(
      ...texts.map((text) => {
        const item = el('li');
        item.textContent = text;
        return item;
      }),
    );
  }

  private updateHold(frame: CombatHudFrame, localeChanged: boolean): void {
    const hold = frame.hold;
    this.holdRing.hidden = hold === null;
    if (hold) {
      this.holdRing.style.setProperty('--progress', hold.progress.toFixed(3));
    }
    const kind = hold ? hold.kind : frame.surrenderNeedsHeat ? 'needHeat' : '';
    // Die Restzeit steht nur bei Dingen, deren Dauer der Server zählt und meldet.
    const state = hold && hold.kind === 'open' ? `open:${hold.seconds}` : kind;
    this.holdLabel.hidden = state === '';
    if (state === this.shownHold && !localeChanged) return;
    this.shownHold = state;
    if (kind === 'surrender') this.holdLabel.textContent = t('combat.surrendering');
    else if (kind === 'cuff') this.holdLabel.textContent = t('combat.cuffing');
    else if (kind === 'leave') this.holdLabel.textContent = t('hide.leaving');
    else if (kind === 'open') {
      this.holdLabel.textContent = t('interact.progress', { seconds: hold?.seconds ?? 0 });
    } else if (kind === 'needHeat') this.holdLabel.textContent = t('combat.surrenderNeedHeat');
  }

  private updateAmmo(frame: CombatHudFrame, localeChanged: boolean): void {
    const warning = frame.ammo;
    if (warning !== this.shownAmmo || localeChanged) {
      this.shownAmmo = warning;
      this.ammoWarning.hidden = warning === 'none';
      this.ammoWarning.dataset.level = warning;
      if (warning !== 'none') this.ammoWarning.textContent = t(AMMO_WARNING_KEYS[warning]);
    }
    const reload = frame.reload;
    this.reloadBar.hidden = reload === null;
    if (reload === null) return;
    const known = Number.isFinite(reload);
    this.reloadBar.classList.toggle('unknown', !known);
    if (known) {
      const percent = Math.max(0, Math.min(1, reload)) * 100;
      this.reloadFill.style.width = `${percent.toFixed(1)}%`;
      this.reloadBar.setAttribute('aria-valuenow', percent.toFixed(0));
    } else {
      this.reloadBar.removeAttribute('aria-valuenow');
    }
  }

  private updateDowned(
    downed: DownedScreen | null,
    hasTeam: boolean,
    localeChanged: boolean,
  ): void {
    const signature = downed
      ? `${downed.kind}:${downed.seconds}:${downed.canRespawn}:${hasTeam}`
      : '';
    if (signature === this.shownDowned && !localeChanged) return;
    this.shownDowned = signature;
    this.downed.hidden = downed === null;
    if (!downed) return;
    this.downed.dataset.kind = downed.kind;
    this.downedTitle.textContent = t(
      downed.kind === 'dead' ? 'combat.deadTitle' : 'combat.jailTitle',
    );
    const dead = downed.kind === 'dead';
    if (downed.seconds !== null) {
      this.downedTime.textContent = t(dead ? 'combat.respawnIn' : 'combat.jailLeft', {
        seconds: downed.seconds,
      });
    } else {
      this.downedTime.textContent = '';
    }
    // Der Knopf erscheint mit der Wartezeit, ist aber erst danach aktiv. Ob der Wiedereinstieg
    // gilt, entscheidet trotzdem der Server (Antwort TooEarly, wenn die Uhren abweichen).
    this.respawn.hidden = !dead;
    this.respawn.disabled = !downed.canRespawn;
    this.downedHint.hidden = !(dead && downed.canRespawn);
    this.downedHint.textContent = t('combat.respawnAuto');
    // Tote und Häftlinge bekommen vom Server keine Figuren mehr, nur die Marker ihres Teams.
    this.downedView.textContent = dead
      ? t(hasTeam ? 'death.teamOnly' : 'death.noView')
      : t('death.jailNoView');
    if (dead && downed.canRespawn && document.activeElement !== this.respawn) {
      this.respawn.focus({ preventScroll: true });
    }
  }
}
