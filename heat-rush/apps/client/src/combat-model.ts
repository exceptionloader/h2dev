import type { RemoteEntity } from '@heatrush/client-core';
import type { Side } from '@heatrush/content';
import {
  ACTION_OK,
  ActionError,
  ArrestKind,
  Button,
  EventType,
  FeedKind,
  HitZone,
  PlayerStatus,
  SelfFlag,
  TICK_RATE,
  isPoliceOutfit,
  unpackLook,
  type ActionCode,
  type SelfState,
  type ServerEvent,
  type ShotEvent,
} from '@heatrush/protocol';
import { nextBurst, recoilOffset, weaponInSlot, type WeaponDef } from '@heatrush/sim';
import { statusSeconds } from './hud-model';
import { msg, type Message, type TextKey } from './i18n';

/*
 * Alles hier ist Anzeige. Der Client sagt einen Schuss, einen Feuerstoß oder ein Ergeben nur
 * voraus, damit der Spieler sofort etwas sieht. Ob ein Schuss fällt, trifft oder schadet,
 * entscheidet allein der Server. Nichts aus diesem Modul geht als Behauptung an ihn.
 */

/**
 * Nach einem Waffenwechsel fällt so lange kein Schuss (wie DRAW_TICKS im Server). Der Wert ist
 * eine öffentliche Spielregel. Weicht er ab, stimmt nur die kosmetische Spur kurz nicht.
 */
export const DRAW_TICKS = 12;
/** Ergeben und Handschellen: Taste 2 Sekunden halten (Prompt Kapitel 6). */
export const SURRENDER_HOLD_TICKS = 2 * TICK_RATE;
export const CUFF_HOLD_TICKS = 2 * TICK_RATE;
/** So viele eigene Schüsse merkt sich die Vorhersage. Ältere hat der Server längst bestätigt. */
const SHOT_MEMORY = 64;
/** Weiter als so viele Ticks rechnet der Feuerstoß nicht voraus (Snapshot sehr alt). */
const MAX_FOLD_TICKS = 128;

/** Was der Server zuletzt über die eigene Figur gesagt hat. */
export interface ServerView {
  readonly self: Readonly<SelfState> | null;
  /** Server-Tick des Snapshots, aus dem `self` stammt. */
  readonly selfTick: number;
  readonly side: Side | null;
}

export interface TickPrediction {
  /** Kosmetischer Schuss in diesem Tick: Spur und Mündungsfeuer, nie ein Treffer. */
  readonly fired: boolean;
  /** Abzug bei leerem Magazin (Klick). Einmal pro Tastendruck. */
  readonly dryFire: boolean;
  /** Feuerstoß-Zähler vor diesem Schuss (bestimmt den Rückstoß dieses Schusses). */
  readonly burst: number;
  readonly weapon: WeaponDef | undefined;
}

const NO_PREDICTION: TickPrediction = Object.freeze({
  fired: false,
  dryFire: false,
  burst: 0,
  weapon: undefined,
});

/**
 * Sagt eigene Schüsse und den Feuerstoß-Zähler voraus (Rückstoß-Kick ohne Verzögerung).
 *
 * Grundlage ist immer der letzte Snapshot: Feuerstoß, Munition, Nachladen und Slot kommen vom
 * Server. Darauf rechnet die Vorhersage nur die eigenen Ticks danach, nach denselben Regeln wie
 * der Server (Feuerrate, Halbautomatik, Nachladen, Waffenwechsel). Weicht der Server ab, gilt
 * mit dem nächsten Snapshot sein Wert. Das ist dieselbe Idee wie beim Abgleich der Bewegung.
 */
export class ShotPredictor {
  /** Ticks der vorhergesagten eigenen Schüsse, aufsteigend. */
  private shots: number[] = [];
  private lastTick = 0;
  private slot = -1;
  private switchTick = -Infinity;
  private fireHeld = false;
  private dryHeld = false;
  private reloadStart = -Infinity;
  private reloadUntil = -Infinity;

  /** Neue Verbindung oder Respawn: nichts aus dem alten Leben mitnehmen. */
  reset(): void {
    this.shots = [];
    this.lastTick = 0;
    this.slot = -1;
    this.switchTick = -Infinity;
    this.fireHeld = false;
    this.dryHeld = false;
    this.reloadStart = -Infinity;
    this.reloadUntil = -Infinity;
  }

  /**
   * Einmal pro Eingabe-Tick, mit genau der Eingabe, die an den Server geht.
   *
   * @param tick Server-Tick, für den die Eingabe gilt (streng steigend)
   */
  sample(tick: number, buttons: number, slot: number, view: ServerView): TickPrediction {
    if (!Number.isInteger(tick) || tick <= this.lastTick) return NO_PREDICTION;
    this.lastTick = tick;
    if (slot !== this.slot) {
      // Der Server bricht beim Wechsel das Nachladen ab und setzt den Feuerstoß zurück.
      if (this.slot !== -1) {
        this.switchTick = tick;
        this.reloadUntil = -Infinity;
      }
      this.slot = slot;
    }
    const fire = (buttons & Button.Fire) !== 0;
    const self = view.self;
    const weapon = view.side === null ? undefined : weaponInSlot(view.side, slot);
    let result = NO_PREDICTION;

    // Nur mit bestätigtem Slot: Munition und Feuerstoß im Snapshot gehören zu dessen Waffe.
    if (self && self.status === PlayerStatus.Alive && weapon && self.slot === slot) {
      const burst = this.burstAt(tick, weapon, view);
      let reloading = this.reloadingAt(tick, view);
      const ammo = this.ammoAt(tick, weapon, view);
      // Reihenfolge wie im Server: erst Nachladen, dann Abzug.
      if (
        !reloading &&
        (buttons & Button.Reload) !== 0 &&
        ammo < weapon.magazine &&
        self.reserve > 0
      ) {
        this.startReload(tick, weapon);
        reloading = true;
      }
      const trigger = fire && (weapon.automatic || !this.fireHeld);
      const lastShot = this.shots.at(-1) ?? -Infinity;
      const ready =
        tick - lastShot >= weapon.fireIntervalTicks && tick - this.switchTick >= DRAW_TICKS;
      if (trigger && !reloading && ready) {
        if (ammo > 0) {
          this.shots.push(tick);
          if (this.shots.length > SHOT_MEMORY) this.shots.shift();
          this.fireHeld = true;
          result = { fired: true, dryFire: false, burst, weapon };
        } else {
          // Leeres Magazin: Der Server lädt mit Reserve selbst nach, sonst passiert nichts.
          if (self.reserve > 0) this.startReload(tick, weapon);
          result = { fired: false, dryFire: !this.dryHeld, burst, weapon };
        }
      }
    }
    if (!fire) this.fireHeld = false;
    this.dryHeld = fire;
    return result;
  }

  /**
   * Waffe und Rückstoß, die das Fadenkreuz gerade zeigen soll: der Rückstoß, mit dem ein Schuss
   * im nächsten Tick fiele. So zeigt das Fadenkreuz dorthin, wohin der Server schießt.
   */
  aimOffset(view: ServerView): {
    weapon: WeaponDef | undefined;
    burst: number;
    yaw: number;
    pitch: number;
  } {
    const self = view.self;
    const weapon = view.side === null ? undefined : weaponInSlot(view.side, this.slot);
    if (!weapon || !self || self.status !== PlayerStatus.Alive) {
      return { weapon, burst: 0, yaw: 0, pitch: 0 };
    }
    const burst = this.burstAt(this.lastTick + 1, weapon, view);
    const offset = recoilOffset(weapon, burst);
    return { weapon, burst, yaw: offset.yaw, pitch: offset.pitch };
  }

  /**
   * Nachladen im nächsten Tick: Anteil 0..1, wenn die Vorhersage den Beginn kennt, null ohne
   * Nachladen, NaN, wenn nur der Server es meldet (Beginn unbekannt).
   */
  reloadProgress(view: ServerView): number | null {
    const tick = this.lastTick + 1;
    if (tick < this.reloadUntil) {
      return (tick - this.reloadStart) / (this.reloadUntil - this.reloadStart);
    }
    return this.reloadingAt(tick, view) ? Number.NaN : null;
  }

  private startReload(tick: number, weapon: WeaponDef): void {
    this.reloadStart = tick;
    this.reloadUntil = tick + weapon.reloadTicks;
  }

  private reloadingAt(tick: number, view: ServerView): boolean {
    if (tick < this.reloadUntil) return true;
    const self = view.self;
    if (!self || (self.flags & SelfFlag.Reloading) === 0) return false;
    // Meldet der Server das Nachladen, das die Vorhersage schon kennt, endet es zu deren Zeit.
    // Sonst gilt es, bis ein Snapshot das Gegenteil sagt.
    return !(this.reloadStart <= view.selfTick && view.selfTick < this.reloadUntil);
  }

  /** Feuerstoß-Zähler, mit dem ein Schuss in `tick` fiele (nach der Erholung in diesem Tick). */
  private burstAt(tick: number, weapon: WeaponDef, view: ServerView): number {
    const self = view.self;
    if (!self || self.slot !== this.slot) return 0;
    let burst = self.burst;
    const confirmed = this.lastShotAtOrBefore(view.selfTick);
    // Ticks seit dem letzten Schuss zum Zeitpunkt des Snapshots. Ohne bekannten eigenen Schuss
    // gilt ein laufender Feuerstoß als frisch: Das unterschätzt die Erholung nie.
    let sinceShot =
      confirmed === undefined
        ? burst > 0
          ? 0
          : Number.POSITIVE_INFINITY
        : view.selfTick - confirmed;
    const from = Math.max(view.selfTick + 1, tick - MAX_FOLD_TICKS);
    let next = 0;
    while (next < this.shots.length && this.shots[next]! < from) next++;
    for (let t = from; t <= tick; t++) {
      if (t === this.switchTick) burst = 0;
      sinceShot++;
      burst = nextBurst(weapon, burst, sinceShot, false);
      if (t < tick && this.shots[next] === t) {
        next++;
        burst = nextBurst(weapon, burst, sinceShot, true);
        sinceShot = 0;
      }
    }
    return burst;
  }

  /** Munition im Magazin vor einem Schuss in `tick`. */
  private ammoAt(tick: number, weapon: WeaponDef, view: ServerView): number {
    const self = view.self;
    if (!self) return 0;
    const count = (after: number, before: number): number =>
      this.shots.filter((shot) => shot > after && shot < before).length;
    let ammo = self.ammo;
    if (this.reloadUntil > view.selfTick && this.reloadUntil <= tick) {
      // Ein vorhergesagtes Nachladen ist nach dem Snapshot fertig geworden: Magazin aus der
      // Reserve auffüllen wie der Server, danach die Schüsse seitdem abziehen.
      ammo -= count(view.selfTick, this.reloadStart);
      ammo += Math.max(0, Math.min(weapon.magazine - ammo, self.reserve));
      ammo -= count(this.reloadUntil - 1, tick);
    } else {
      ammo -= count(view.selfTick, tick);
    }
    return Math.max(0, ammo);
  }

  private lastShotAtOrBefore(tick: number): number | undefined {
    for (let i = this.shots.length - 1; i >= 0; i--) {
      if (this.shots[i]! <= tick) return this.shots[i];
    }
    return undefined;
  }
}

/** Zählt Ticks, solange eine Taste gültig gehalten wird. Jede Lücke beginnt von vorn. */
export class HoldTracker {
  private held = 0;
  private key = 0;

  constructor(private readonly total: number) {}

  /** @param key wofür gehalten wird (zum Beispiel das Ziel). Ein neuer Schlüssel beginnt neu. */
  update(active: boolean, key = 1): void {
    if (!active) {
      this.held = 0;
      this.key = 0;
      return;
    }
    if (key !== this.key) {
      this.key = key;
      this.held = 0;
    }
    this.held = Math.min(this.total, this.held + 1);
  }

  /** 0 bis 1. Voll heißt nur: Jetzt entscheidet der Server. */
  get progress(): number {
    return this.held / this.total;
  }

  get target(): number {
    return this.key;
  }

  reset(): void {
    this.update(false);
  }
}

export type SurrenderHint = 'none' | 'holding' | 'needHeat';

/**
 * Was die Anzeige zum Ergeben zeigt. Ob ein Polizist in Sicht ist, weiß nur der Server, und er
 * verrät es während des Haltens absichtlich nicht. Der Ring ist deshalb nur ein Hinweis.
 */
export function surrenderHint(
  buttons: number,
  side: Side | null,
  self: Readonly<SelfState> | null,
): SurrenderHint {
  if ((buttons & Button.Surrender) === 0 || side !== 'crew') return 'none';
  if (!self || self.status !== PlayerStatus.Alive) return 'none';
  // Wer nebenbei feuert, ergibt sich nicht (Regel des Servers).
  if ((buttons & Button.Fire) !== 0) return 'none';
  return self.heat >= 1 ? 'holding' : 'needHeat';
}

/**
 * Ziel, dem dieser Polizist gerade Handschellen anlegen will, sonst 0. Nur nach dem, was der
 * Client ohnehin sieht (Uniform, Haltung). Abstand, Sicht und Status prüft der Server.
 */
export function cuffTarget(
  buttons: number,
  side: Side | null,
  self: Readonly<SelfState> | null,
  target: RemoteEntity | undefined,
): number {
  if ((buttons & Button.Interact) === 0 || side !== 'police' || !target) return 0;
  if (!self || self.status !== PlayerStatus.Alive) return 0;
  // Die Seite ist kein Datenfeld: Polizei erkennt man an der Uniform.
  if (isPoliceOutfit(unpackLook(target.look).outfit)) return 0;
  const cuffable =
    target.status === PlayerStatus.Stunned || target.status === PlayerStatus.Surrendered;
  return cuffable ? target.id : 0;
}

// ---------------------------------------------------------------------------
// Rückmeldungen des Servers
// ---------------------------------------------------------------------------

export type HitMarkerKind = 'body' | 'head' | 'lethal';

/** Wie lange eine Treffer-Anzeige steht. Tödlich und Kopf etwas länger, damit man sie bemerkt. */
export const HIT_MARKER_MS: Readonly<Record<HitMarkerKind, number>> = Object.freeze({
  body: 220,
  head: 320,
  lethal: 650,
});

export function hitMarkerKind(zone: HitZone, lethal: boolean): HitMarkerKind {
  if (lethal) return 'lethal';
  return zone === HitZone.Head ? 'head' : 'body';
}

const YAW_UNITS = 65536;

/**
 * Richtung, aus der ein Treffer kam, relativ zur Blickrichtung, in Bogenmaß von −π bis π.
 * 0 = von vorn, positiv = von rechts. Der Server schickt nur diese Richtung, nie eine Position.
 */
export function relativeYaw(fromYaw: number, viewYaw: number): number {
  if (!Number.isFinite(fromYaw) || !Number.isFinite(viewYaw)) return 0;
  const diff = (((fromYaw - viewYaw) % YAW_UNITS) + YAW_UNITS) % YAW_UNITS;
  const signed = diff > YAW_UNITS / 2 ? diff - YAW_UNITS : diff;
  return (signed / YAW_UNITS) * Math.PI * 2;
}

export interface DamageMark {
  readonly fromYaw: number;
  readonly amount: number;
  readonly startMs: number;
}

export const DAMAGE_MARK_MS = 1600;
const DAMAGE_MARKS_MAX = 6;

/** Treffer-Richtungen der letzten Sekunden. Sie drehen mit der Kamera mit. */
export class DamageMarks {
  private marks: DamageMark[] = [];

  add(fromYaw: number, amount: number, nowMs: number): void {
    this.marks.push({ fromYaw, amount, startMs: nowMs });
    if (this.marks.length > DAMAGE_MARKS_MAX) this.marks.shift();
  }

  /** Sichtbare Marken mit ihrer Deckkraft (1 frisch, 0 abgelaufen). */
  visible(nowMs: number): { mark: DamageMark; alpha: number }[] {
    this.marks = this.marks.filter((mark) => nowMs - mark.startMs < DAMAGE_MARK_MS);
    return this.marks.map((mark) => ({
      mark,
      alpha: Math.max(0, Math.min(1, 1 - (nowMs - mark.startMs) / DAMAGE_MARK_MS)),
    }));
  }

  clear(): void {
    this.marks = [];
  }
}

/**
 * Zeile für die Meldungen am Rand, nur für Ereignisse, die dieser Client bekommen hat: als Zeuge
 * (Died, Stunned, Arrested mit dem Handle der Figur) oder als Beteiligter und dessen Team (Feed
 * mit Spielnamen, ohne Ort). Eine Liste aller Tode im Spiel gibt es absichtlich nicht.
 *
 * @param selfId ID, unter der die eigene Figur in Ereignissen steht (ID_SELF)
 * @param nameOf Name zu einem Handle oder Team-Platz. Fremde haben keinen Spielnamen: Der
 *   Aufrufer nennt für sie, was man sieht (ihre Kleidung).
 */
export function feedMessage(
  event: ServerEvent,
  selfId: number | null,
  nameOf: (id: number) => string | undefined,
): Message | null {
  const name = (id: number): string => nameOf(id) ?? `#${id}`;
  switch (event.type) {
    case EventType.Died:
      return event.victim === selfId
        ? msg('combat.feedYouDied')
        : msg('combat.feedDied', { name: name(event.victim) });
    case EventType.Stunned:
      return event.victim === selfId
        ? msg('combat.feedYouStunned')
        : msg('combat.feedStunned', { name: name(event.victim) });
    case EventType.Arrested:
      if (event.suspect === selfId) return msg('combat.feedYouArrested');
      return msg(
        event.kind === ArrestKind.Surrender
          ? 'combat.feedArrestedSurrender'
          : 'combat.feedArrestedTaser',
        { name: name(event.suspect) },
      );
    case EventType.Feed: {
      const { actor, subject } = event;
      if (event.kind === FeedKind.Knockout) {
        return actor.length > 0
          ? msg('feed.knockout', { actor, subject })
          : msg('feed.knockoutNoActor', { subject });
      }
      return actor.length > 0
        ? msg('feed.arrested', { actor, subject })
        : msg('feed.arrestedNoActor', { subject });
    }
    default:
      return null;
  }
}

export const FEED_MS = 6000;
const FEED_MAX = 5;

export class FeedLog {
  private entries: { message: Message; untilMs: number }[] = [];

  push(message: Message, nowMs: number): void {
    this.entries.push({ message, untilMs: nowMs + FEED_MS });
    if (this.entries.length > FEED_MAX) this.entries.shift();
  }

  visible(nowMs: number): Message[] {
    this.entries = this.entries.filter((entry) => entry.untilMs > nowMs);
    return this.entries.map((entry) => entry.message);
  }

  clear(): void {
    this.entries = [];
  }
}

/** Text für jede Antwort des Servers auf eine Aktion. null bei Erfolg. */
export const ACTION_ERROR_KEYS: Readonly<Record<ActionError, TextKey>> = Object.freeze({
  [ActionError.Unsupported]: 'combat.errorUnsupported',
  [ActionError.InvalidState]: 'combat.errorInvalidState',
  [ActionError.TooEarly]: 'combat.errorTooEarly',
  // Seit M4: Der Server nennt bewusst keinen Grund (docs/design/M4.md 2.2), der Text auch nicht.
  [ActionError.Denied]: 'interact.denied',
  [ActionError.Busy]: 'interact.busy',
  [ActionError.Full]: 'interact.full',
  [ActionError.Unavailable]: 'interact.unavailable',
  // Seit M5: Garage, Sperre und Nagelgurt haben eine Abklingzeit. Die Restzeit steht für die
  // Polizei in Self.Police, an der Garage nennt der Server sie nicht.
  [ActionError.Cooldown]: 'error.cooldown',
});

export function actionErrorKey(code: ActionCode): TextKey | null {
  if (code === ACTION_OK) return null;
  return Object.hasOwn(ACTION_ERROR_KEYS, code)
    ? ACTION_ERROR_KEYS[code]
    : 'combat.errorUnsupported';
}

export interface DownedScreen {
  readonly kind: 'dead' | 'jailed';
  /** Restzeit in Sekunden, null wenn abgelaufen. */
  readonly seconds: number | null;
  /** Ob der Server die Aktion Respawn jetzt annimmt (Wartezeit abgelaufen). */
  readonly canRespawn: boolean;
}

/** Tod- und Zellen-Bildschirm. Restzeit aus statusTicks, die der Server zählt. */
export function downedScreen(self: Readonly<SelfState> | null): DownedScreen | null {
  if (!self) return null;
  const seconds = statusSeconds(self.statusTicks);
  if (self.status === PlayerStatus.Dead) {
    return { kind: 'dead', seconds, canRespawn: self.statusTicks === 0 };
  }
  if (self.status === PlayerStatus.Jailed) return { kind: 'jailed', seconds, canRespawn: false };
  return null;
}

export type AmmoWarning = 'none' | 'low' | 'empty' | 'out';

export function ammoWarning(
  weapon: WeaponDef | undefined,
  self: Readonly<SelfState> | null,
  reloading: boolean,
): AmmoWarning {
  if (!weapon || !self || self.status !== PlayerStatus.Alive || reloading) return 'none';
  if (self.ammo <= 0) return self.reserve > 0 ? 'empty' : 'out';
  // Ein Magazin mit einem Schuss (Elektroschocker) ist nie "fast leer".
  if (weapon.magazine >= 4 && self.ammo <= Math.ceil(weapon.magazine / 4)) return 'low';
  return 'none';
}

export const AMMO_WARNING_KEYS: Readonly<Record<Exclude<AmmoWarning, 'none'>, TextKey>> =
  Object.freeze({
    low: 'combat.ammoLow',
    empty: 'combat.ammoEmpty',
    out: 'combat.ammoOut',
  });

/** Längste Spur, die gezeichnet wird. Weiter reicht keine Waffe (MAX_WEAPON_RANGE ist 250 m). */
export const MAX_TRACER_LENGTH = 300;

export interface Segment {
  readonly from: { x: number; y: number; z: number };
  readonly to: { x: number; y: number; z: number };
}

/** Spur eines Schusses aus dem Ereignis, null bei unbrauchbaren Werten (nichts zeichnen). */
export function shotSegment(event: ShotEvent): Segment | null {
  const values = [event.ox, event.oy, event.oz, event.ex, event.ey, event.ez];
  if (!values.every((value) => Number.isFinite(value))) return null;
  const length = Math.hypot(event.ex - event.ox, event.ey - event.oy, event.ez - event.oz);
  if (length > MAX_TRACER_LENGTH) return null;
  return {
    from: { x: event.ox, y: event.oy, z: event.oz },
    to: { x: event.ex, y: event.ey, z: event.ez },
  };
}

/**
 * Bildschirmwackeln: nur ein kurzes Kippen um die Blickachse und ein paar Zentimeter Versatz.
 * Die Blickrichtung selbst bleibt, das Fadenkreuz zeigt also weiter dorthin, wohin der Server
 * schießt. Abschaltbar in den Einstellungen (Prompt 6a).
 */
export class Shake {
  private strength = 0;
  private startMs = 0;

  static readonly DURATION_MS = 180;

  kick(strength: number, nowMs: number): void {
    if (!(strength > 0)) return;
    const current = this.amount(nowMs);
    this.strength = Math.min(1, current + strength);
    this.startMs = nowMs;
  }

  private amount(nowMs: number): number {
    const t = (nowMs - this.startMs) / Shake.DURATION_MS;
    if (!(t >= 0) || t >= 1) return 0;
    return this.strength * (1 - t);
  }

  /** Kippwinkel in Bogenmaß und Versatz in Metern für diesen Frame. */
  offset(nowMs: number): { roll: number; x: number; y: number } {
    const amount = this.amount(nowMs);
    if (amount === 0) return { roll: 0, x: 0, y: 0 };
    const phase = (nowMs - this.startMs) / 16;
    return {
      roll: 0.02 * amount * Math.sin(phase * 1.7),
      x: 0.03 * amount * Math.sin(phase * 2.3),
      y: 0.03 * amount * Math.cos(phase * 1.9),
    };
  }

  reset(): void {
    this.strength = 0;
  }
}
