import type { RemoteEntity } from '@heatrush/client-core';
import {
  CONTAINER_KINDS,
  OUTFITS,
  type DoorDef,
  type HideSpotDef,
  type LevelDef,
  type Side,
  type TextKey,
} from '@heatrush/content';
import {
  ACTIVITY_LEFT_UNITS_PER_SECOND,
  ANGLE_UNITS_PER_TURN,
  Activity,
  BAG_STATE_REACHABLE,
  Button,
  GarageType,
  HidePhase,
  ObjectKind,
  ObjectState,
  PlayerStatus,
  TICK_MS,
  TICK_RATE,
  dequantizePos,
  isBagId,
  isContainerId,
  isCrimeTargetId,
  isDoorId,
  isHideSpotId,
  isGarageId,
  isPoliceOutfit,
  isSpikeId,
  unpackLook,
  unpackVehicleLook,
  type ObjectRecord,
  type SelfState,
} from '@heatrush/protocol';
import { INTERACT, STREET_ACT, VEHICLE_ACT, type Vec3 } from '@heatrush/sim';
import { msg, type Message } from './i18n';
import type { IconName } from './icons';
import { bagHint, crimeTargetHint, recordPoint, type GearKnowledge } from './loop-model';
import { looksLikePedestrian } from './npc-model';
import type { ObjectTarget, Target, TargetKind } from './targeting';
import { vehicleHint } from './vehicle-model';

/*
 * Alles hier ist Anzeige und Zielwahl. Ob eine Interaktion beginnt, läuft und endet, entscheidet
 * der Server (Reichweite, Sicht, Dauer, Abklingzeit). Der Client zeigt nur, was er aus dem
 * eigenen Zustand im Snapshot ablesen kann, und rät bei Abbrüchen den wahrscheinlichsten Grund:
 * Das Protokoll nennt ihn absichtlich nicht.
 */

/** Handschellen: 2 Sekunden halten (wie CUFF_HOLD_TICKS im Server, öffentliche Spielregel). */
export const CUFF_TICKS = 2 * TICK_RATE;
/**
 * Nach eigenem Schuss, Taser oder Handschellen nimmt der Server so lange kein Versteck an
 * (Entwurf M3, 4.7). Öffentliche Spielregel, hier nur für den Hinweistext.
 */
export const HIDE_AFTER_EFFECT_TICKS = 3 * TICK_RATE;
/** Nach so vielen Ticks ohne sichtbare Wirkung gilt ein Versuch als abgelehnt (für den Hinweis). */
export const DENY_WAIT_TICKS = TICK_RATE;
/** Beim Verlassen eines Verstecks zählt ein eigener Tastendruck so lange als Ursache. */
const LEAVE_GRACE_TICKS = TICK_RATE;
/** Ein Treffer so kurz vor dem Abbruch gilt als dessen Grund. */
const DAMAGE_GRACE_TICKS = 15;
/** Restzeit (0,1 s), unter der das Ende einer Aktivität als "fertig" gilt statt als Abbruch. */
const DONE_LEFT = 1;
const MS_PER_LEFT_UNIT = 1000 / ACTIVITY_LEFT_UNITS_PER_SECOND;
/** Vorauswahl: Objekte weiter weg sind sicher außer Reichweite (Meter, waagerecht). */
const NEAR_RADIUS = INTERACT.range + 1;

export function targetKindOf(id: number): TargetKind | null {
  if (isDoorId(id)) return 'door';
  if (isHideSpotId(id)) return 'hideSpot';
  if (isContainerId(id)) return 'container';
  if (isCrimeTargetId(id)) return 'crimeTarget';
  if (isBagId(id)) return 'bag';
  if (isGarageId(id)) return 'garage';
  if (isSpikeId(id)) return 'spike';
  return id > 0 ? 'player' : null;
}

/**
 * Türen und Verstecke aus den öffentlichen Level-Daten, nach Objekt-ID, und die Liste der
 * Objekte in der Nähe für die Zielwahl. Türen und Container stehen nur darin, wenn der Server
 * sie diesem Client gemeldet hat: Der Client nennt nie eine ID, die er nicht bekommen hat
 * (das wäre der Verstoß target_unknown). Verstecke haben keinen Datensatz und sind öffentlich.
 */
export class LevelObjects {
  readonly doors: ReadonlyMap<number, DoorDef>;
  readonly hideSpots: ReadonlyMap<number, HideSpotDef>;
  private readonly doorTargets = new Map<number, ObjectTarget>();
  private readonly hideTargets: ObjectTarget[] = [];
  private readonly containerTargets = new Map<number, ObjectTarget>();
  private readonly crimeTargets = new Map<number, ObjectTarget>();

  constructor(level: LevelDef) {
    const doors = new Map<number, DoorDef>();
    for (const door of level.doors ?? []) {
      doors.set(door.id, door);
      const [x, y, z] = door.center;
      const [hx, hy, hz] = door.halfExtents;
      this.doorTargets.set(door.id, {
        id: door.id,
        kind: 'door',
        point: { x, y, z },
        // Gedrehte Türen gibt es in den Leveln bis M3 nicht. Für sie gilt ein Würfel um die Mitte.
        halfExtents: door.rotation
          ? { x: Math.max(hx, hz), y: hy, z: Math.max(hx, hz) }
          : { x: hx, y: hy, z: hz },
      });
    }
    this.doors = doors;
    const hideSpots = new Map<number, HideSpotDef>();
    for (const spot of level.hideSpots ?? []) {
      hideSpots.set(spot.id, spot);
      // Zielpunkt wie im Server: die Front des Verstecks auf Griffhöhe (der Sehschlitz).
      const [x, y, z] = spot.slit.origin;
      this.hideTargets.push({ id: spot.id, kind: 'hideSpot', point: { x, y, z } });
    }
    this.hideSpots = hideSpots;
  }

  /** Ein einzelnes Objekt, wenn der Client es kennt (Tür und Container nur mit Datensatz). */
  find(id: number, records: ReadonlyMap<number, ObjectRecord>): ObjectTarget | undefined {
    if (isHideSpotId(id)) return this.hideTargets.find((target) => target.id === id);
    const record = records.get(id);
    if (!record) return undefined;
    return this.targetOf(record);
  }

  private targetOf(record: ObjectRecord): ObjectTarget | undefined {
    switch (record.kind) {
      case ObjectKind.Door:
        return this.doorTargets.get(record.id);
      case ObjectKind.Container:
        return this.containerTarget(record);
      case ObjectKind.CrimeTarget: {
        // Delikt-Ziele stehen fest im Level: einmal anlegen.
        let target = this.crimeTargets.get(record.id);
        if (!target) {
          target = { id: record.id, kind: 'crimeTarget', point: recordPoint(record) };
          this.crimeTargets.set(record.id, target);
        }
        return target;
      }
      case ObjectKind.Bag:
        // Eine Tasche ist nur anwählbar, wenn der Server sagt, dass dieser Spieler sie aufheben
        // oder sicherstellen darf. Ihre ID kann später an anderer Stelle neu vergeben werden.
        return (record.state & BAG_STATE_REACHABLE) !== 0
          ? { id: record.id, kind: 'bag', point: recordPoint(record) }
          : undefined;
      case ObjectKind.Garage:
        // Seit M5: Tor einer Garage (Fahrzeug rufen). Welche Seite sie nutzen darf, prüft der Server.
        return { id: record.id, kind: 'garage', point: garagePoint(record) };
      case ObjectKind.SpikeStrip:
        // Nagelgurt: Einsammeln geht nur mit dem eigenen, das weiß allein der Server.
        return { id: record.id, kind: 'spike', point: recordPoint(record) };
      default:
        // Kameras und der Hubschrauber sind nie ein Ziel.
        return undefined;
    }
  }

  /** Füllt `out` mit den anwählbaren Objekten in der Nähe der eigenen Figur. */
  collect(feet: Vec3, records: ReadonlyMap<number, ObjectRecord>, out: ObjectTarget[]): void {
    out.length = 0;
    const near = (point: Vec3): boolean => {
      const dx = point.x - feet.x;
      const dz = point.z - feet.z;
      return dx * dx + dz * dz <= NEAR_RADIUS * NEAR_RADIUS;
    };
    for (const record of records.values()) {
      const target = this.targetOf(record);
      if (target && near(target.point)) out.push(target);
    }
    for (const target of this.hideTargets) {
      if (near(target.point)) out.push(target);
    }
  }

  private containerTarget(record: ObjectRecord): ObjectTarget | undefined {
    if (record.kind !== ObjectKind.Container) return undefined;
    let target = this.containerTargets.get(record.id);
    if (!target) {
      target = {
        id: record.id,
        kind: 'container',
        point: {
          x: dequantizePos(record.x),
          y: dequantizePos(record.y),
          z: dequantizePos(record.z),
        },
      };
      this.containerTargets.set(record.id, target);
    }
    return target;
  }

  /** Neue Verbindung: Container aus der alten Sitzung vergessen. */
  reset(): void {
    this.containerTargets.clear();
    this.crimeTargets.clear();
  }
}

/**
 * Figuren, an denen dieser Spieler etwas tun kann: Ein Polizist legt betäubten oder ergebenen
 * Räubern Handschellen an. Nur nach dem, was der Client ohnehin sieht (Uniform, Haltung).
 */
export function cuffableFigures(
  side: Side | null,
  self: Readonly<SelfState> | null,
  remotes: readonly RemoteEntity[],
): RemoteEntity[] {
  if (side !== 'police' || !self || self.status !== PlayerStatus.Alive) return [];
  return remotes.filter(
    (entity) =>
      (entity.status === PlayerStatus.Stunned || entity.status === PlayerStatus.Surrendered) &&
      !isPoliceOutfit(unpackLook(entity.look).outfit),
  );
}

/**
 * Seit M5: Passanten, denen die Crew in die Tasche greifen kann. Nur nach dem, was jeder sieht
 * (Stufe, Aussehen, Flucht). Ob es klappt und wer es bemerkt, entscheidet der Server.
 */
export function pickpocketFigures(
  side: Side | null,
  self: Readonly<SelfState> | null,
  remotes: readonly RemoteEntity[],
): RemoteEntity[] {
  if (side !== 'crew' || !self || self.status !== PlayerStatus.Alive) return [];
  if (self.seat.vehicle !== 0) return [];
  return remotes.filter(
    (entity) => looksLikePedestrian(entity) && entity.activity !== Activity.Flee,
  );
}

/** Zielpunkt einer Garage: Mitte des Tors auf Hüfthöhe (Garagen stehen fest). */
function garagePoint(record: { x: number; y: number; z: number }): Vec3 {
  const point = recordPoint(record);
  return { x: point.x, y: point.y + 1, z: point.z };
}

export interface InteractHint {
  /** Was die Taste hier tut. */
  readonly action: Message;
  /** Was im Blick ist ("In Reichweite: ..."). */
  readonly name: Message | string;
  readonly icon: IconName;
}

const HIDE_NAMES: Readonly<Record<HideSpotDef['kind'], TextKey>> = Object.freeze({
  closet: 'hide.closet',
  crate: 'hide.crate',
});

const UNKNOWN_GEAR: GearKnowledge = Object.freeze({ charges: 0, prybar: null });

export interface HintContext {
  readonly objects: LevelObjects;
  readonly records: ReadonlyMap<number, ObjectRecord>;
  readonly remotes: readonly RemoteEntity[];
  /** Name eines Teammitglieds nach Team-Platz. Fremde haben keinen. */
  nameOf(id: number): string | undefined;
  /** Seit M4: eigene Seite und Ausrüstung, für Delikt-Ziele und Taschen. */
  readonly side?: Side | null;
  readonly gear?: GearKnowledge;
  /** Seit M5: Aussehen der Fahrzeuge im Blick nach Handle (VehicleLook). */
  readonly vehicleLooks?: ReadonlyMap<number, number>;
}

/** Name eines Fremden: das, was man ihm ansieht (seine Kleidung). */
export function outfitName(look: number): Message {
  const outfit = unpackLook(look).outfit;
  const def = Object.hasOwn(OUTFITS, outfit) ? OUTFITS[outfit] : undefined;
  if (def) return msg(def.nameKey);
  return msg(isPoliceOutfit(outfit) ? 'side.police' : 'side.crew');
}

/** Hinweis zu einem Ziel im Blick. null, wenn der Client das Ziel nicht (mehr) kennt. */
export function describeTarget(target: Target, context: HintContext): InteractHint | null {
  switch (target.kind) {
    case 'door': {
      const record = context.records.get(target.id);
      if (!record) return null;
      const open = record.state === ObjectState.Open;
      return {
        action: msg(open ? 'interact.hintDoorClose' : 'interact.hintDoorOpen'),
        name: msg('door.name'),
        icon: 'door',
      };
    }
    case 'container': {
      const record = context.records.get(target.id);
      if (!record || record.kind !== ObjectKind.Container) return null;
      const type = record.containerType;
      const kind = Object.hasOwn(CONTAINER_KINDS, type) ? CONTAINER_KINDS[type] : undefined;
      return {
        action: msg('interact.hintContainer'),
        name: msg(kind?.nameKey ?? 'container.crate'),
        icon: 'container',
      };
    }
    case 'hideSpot': {
      const spot = context.objects.hideSpots.get(target.id);
      if (!spot) return null;
      return {
        action: msg('interact.hintHide'),
        name: msg(HIDE_NAMES[spot.kind]),
        icon: 'hideSpot',
      };
    }
    case 'crimeTarget': {
      const record = context.records.get(target.id);
      if (record?.kind !== ObjectKind.CrimeTarget) return null;
      return crimeTargetHint(record, context.side ?? null, context.gear ?? UNKNOWN_GEAR);
    }
    case 'bag': {
      const record = context.records.get(target.id);
      if (record?.kind !== ObjectKind.Bag) return null;
      return bagHint(record, context.side ?? null);
    }
    case 'player': {
      const entity = context.remotes.find((candidate) => candidate.id === target.id);
      if (!entity) return null;
      // Seit M5: Die Crew greift Passanten in die Tasche, die Polizei legt Handschellen an.
      if (context.side === 'crew' && looksLikePedestrian(entity)) {
        return {
          action: msg('interact.hintPickpocket'),
          name: outfitName(entity.look),
          icon: 'pickpocket',
        };
      }
      return {
        action: msg('interact.hintCuff'),
        name: context.nameOf(target.id) ?? outfitName(entity.look),
        icon: 'cuff',
      };
    }
    case 'garage': {
      const record = context.records.get(target.id);
      if (record?.kind !== ObjectKind.Garage) return null;
      return {
        action: msg('interact.hintGarage'),
        name: msg(record.garageType === GarageType.Police ? 'garage.police' : 'garage.crew'),
        icon: 'garage',
      };
    }
    case 'spike': {
      const record = context.records.get(target.id);
      if (record?.kind !== ObjectKind.SpikeStrip || context.side !== 'police') return null;
      return { action: msg('interact.hintSpike'), name: msg('police.spikeCollect'), icon: 'spike' };
    }
    case 'vehicle': {
      const look = context.vehicleLooks?.get(target.id);
      if (look === undefined) return null;
      const hint = vehicleHint(look);
      return {
        action: msg(hint === 'vehicle.hintEnter' ? 'interact.hintEnter' : 'interact.hintHotwire'),
        name: msg(unpackVehicleLook(look).mine ? 'vehicle.yours' : 'vehicle.stolen'),
        icon: 'car',
      };
    }
  }
}

/** Dauer einer eigenen Aktivität in Ticks (öffentliche Regeln aus packages/sim), 0 = unbekannt. */
export function activityTicks(
  activity: Activity,
  target: number,
  records: ReadonlyMap<number, ObjectRecord>,
): number {
  switch (activity) {
    case Activity.Cuff:
      return CUFF_TICKS;
    case Activity.Hotwire:
      return VEHICLE_ACT.hotwireTicks;
    case Activity.Pickpocket:
      return STREET_ACT.pickpocketTicks;
    case Activity.SpikeStrip:
      return STREET_ACT.spikeLayTicks;
    case Activity.LeaveHide:
      return INTERACT.hideLeaveTicks;
    case Activity.Open: {
      if (isHideSpotId(target)) return INTERACT.hideOpenTicks;
      if (isDoorId(target)) return 1;
      const record = records.get(target);
      if (record?.kind !== ObjectKind.Container) return 0;
      const type = record.containerType;
      const kind = Object.hasOwn(CONTAINER_KINDS, type) ? CONTAINER_KINDS[type] : undefined;
      return kind ? INTERACT.containerTicks[kind.size] : 0;
    }
    default:
      return 0;
  }
}

export interface ActivityView {
  readonly activity: Activity;
  readonly target: number;
  /** 0 bis 1. Voll heißt nur: Jetzt entscheidet der Server. */
  readonly progress: number;
  /** Restzeit in ganzen Sekunden, aufgerundet. */
  readonly seconds: number;
}

/**
 * Fortschritt der eigenen Interaktion. Der Server nennt die Restzeit in Zehntelsekunden und nur
 * bei einer Änderung. Dazwischen läuft die Anzeige mit der Uhr weiter, damit der Ring nicht
 * ruckt. Die Dauer selbst zählt nur der Server.
 */
export class ActivityClock {
  private activity: Activity = Activity.None;
  private target = 0;
  private left = 0;
  private changedMs = 0;
  private totalMs = 0;

  update(
    self: Readonly<SelfState> | null,
    records: ReadonlyMap<number, ObjectRecord>,
    nowMs: number,
  ): void {
    const activity = self?.activity ?? Activity.None;
    const target = self?.activityTarget ?? 0;
    const left = self?.activityLeft ?? 0;
    if (activity === Activity.None || activity === Activity.Reload) {
      this.activity = Activity.None;
      return;
    }
    const fresh = activity !== this.activity || target !== this.target;
    if (fresh || left !== this.left) {
      this.left = left;
      this.changedMs = nowMs;
    }
    if (fresh) {
      this.activity = activity;
      this.target = target;
      const known = activityTicks(activity, target, records) * TICK_MS;
      // Unbekannte Dauer: Die erste gemeldete Restzeit gilt als Ganzes.
      this.totalMs = Math.max(known, left * MS_PER_LEFT_UNIT);
    }
  }

  view(nowMs: number): ActivityView | null {
    if (this.activity === Activity.None) return null;
    const elapsed = Math.max(0, nowMs - this.changedMs);
    // Zwischen zwei Meldungen läuft höchstens eine Einheit ab, sonst eilte der Ring voraus.
    const remaining = Math.max(
      0,
      this.left * MS_PER_LEFT_UNIT - Math.min(elapsed, MS_PER_LEFT_UNIT),
    );
    const progress = this.totalMs > 0 ? 1 - remaining / this.totalMs : 1;
    return {
      activity: this.activity,
      target: this.target,
      progress: Math.max(0, Math.min(1, progress)),
      seconds: Math.ceil(remaining / 1000),
    };
  }

  reset(): void {
    this.activity = Activity.None;
  }
}

/** Wie es um ein Ziel aus Sicht des Clients gerade steht (für den geratenen Abbruchgrund). */
export type TargetProbe = 'ok' | 'gone' | 'range' | 'sight';

export interface FeedbackContext {
  /** Kennt der Client das Ziel noch, und ist es in Reichweite und zu sehen? */
  probe(target: number): TargetProbe;
  /** Zustand einer Tür, wie der Server ihn zuletzt gemeldet hat. undefined: nie gemeldet. */
  doorOpen(id: number): boolean | undefined;
  /** Steht eine Figur (auch die eigene) im Quader dieser Tür? */
  doorBlocked(id: number): boolean;
}

interface Attempt {
  target: number;
  kind: TargetKind;
  tick: number;
  doorWasOpen: boolean | undefined;
}

interface Running {
  activity: Activity;
  target: number;
  left: number;
  startX: number;
  startY: number;
  startZ: number;
}

/**
 * Rückmeldung zu Interaktionen, die nicht zustande kamen oder abbrachen. Der Server schickt
 * dafür kein Ereignis: Sein Protokoll sagt nur, was die eigene Figur gerade tut. Der Client
 * liest daraus, ob ein Versuch ohne Wirkung blieb, und nennt den wahrscheinlichsten Grund.
 * Liegt er daneben, ist nur der Text ungenau.
 */
export class InteractFeedback {
  private attempt: Attempt | null = null;
  private running: Running | null = null;
  private wasPressed = false;
  private phase: HidePhase = HidePhase.None;
  private leavePressTick = -Infinity;
  private damageTick = -Infinity;
  private shotTick = -Infinity;
  private lastTick = 0;

  reset(): void {
    this.attempt = null;
    this.running = null;
    this.wasPressed = false;
    this.phase = HidePhase.None;
    this.leavePressTick = -Infinity;
    this.damageTick = -Infinity;
    this.shotTick = -Infinity;
    this.lastTick = 0;
  }

  /** Ein Treffer an der eigenen Figur (Ereignis Damage). */
  noteDamage(): void {
    this.damageTick = this.lastTick;
  }

  /** Ein eigener Schuss (vorhergesagt) in diesem Tick. */
  noteShot(tick: number): void {
    this.shotTick = tick;
  }

  /**
   * Einmal pro Eingabe-Tick mit genau der Eingabe, die an den Server geht.
   *
   * @returns Hinweis für den Spieler, sonst null
   */
  onTick(
    tick: number,
    buttons: number,
    target: number,
    self: Readonly<SelfState> | null,
    feet: Vec3,
    context: FeedbackContext,
  ): Message | null {
    this.lastTick = tick;
    const pressed = (buttons & Button.Interact) !== 0;
    const edge = pressed && !this.wasPressed;
    this.wasPressed = pressed;
    const phase = self?.hidePhase ?? HidePhase.None;
    let notice: Message | null = null;

    if (edge && phase === HidePhase.Hidden) this.leavePressTick = tick;
    if (this.phase === HidePhase.Hidden && phase !== HidePhase.Hidden) {
      // Ohne eigenen Tastendruck hat jemand anderes das Versteck geöffnet (oder ein Treffer).
      if (tick - this.leavePressTick > LEAVE_GRACE_TICKS && self?.status === PlayerStatus.Alive) {
        notice = msg('hide.thrownOut');
      }
    }
    this.phase = phase;

    if (edge && target !== 0 && phase === HidePhase.None) {
      const kind = targetKindOf(target);
      if (kind !== null) {
        this.attempt = { target, kind, tick, doorWasOpen: context.doorOpen(target) };
      }
    }

    const activity = self?.activity ?? Activity.None;
    const running = this.running;
    if (running === null) {
      if (activity !== Activity.None && activity !== Activity.Reload && self) {
        this.running = {
          activity,
          target: self.activityTarget,
          left: self.activityLeft,
          startX: feet.x,
          startY: feet.y,
          startZ: feet.z,
        };
        // Der Versuch hat begonnen: Ab hier zählt der Abbruch, nicht mehr die Ablehnung.
        this.attempt = null;
      }
    } else if (activity === running.activity && self) {
      running.left = self.activityLeft;
    } else {
      this.running = null;
      const finished = running.left <= DONE_LEFT || running.activity === Activity.LeaveHide;
      if (!finished) notice = this.cancelNotice(running, pressed, self, feet, context) ?? notice;
    }

    const attempt = this.attempt;
    if (attempt !== null) {
      if (attempt.kind === 'door' && context.doorOpen(attempt.target) !== attempt.doorWasOpen) {
        this.attempt = null;
      } else if (attempt.kind !== 'door' && !pressed) {
        // Nur angetippt: Dinge mit Dauer brauchen das Halten. Das steht schon im Hinweis.
        this.attempt = null;
      } else if (tick - attempt.tick > DENY_WAIT_TICKS) {
        this.attempt = null;
        notice = this.deniedNotice(attempt, tick, context);
      }
    }
    return notice;
  }

  private cancelNotice(
    running: Running,
    pressed: boolean,
    self: Readonly<SelfState> | null,
    feet: Vec3,
    context: FeedbackContext,
  ): Message | null {
    if (!pressed) return msg('interact.cancelReleased');
    if (this.lastTick - this.damageTick <= DAMAGE_GRACE_TICKS) return msg('interact.cancelDamage');
    if (self && self.status !== PlayerStatus.Alive) return msg('interact.cancelStatus');
    const moved = Math.hypot(
      feet.x - running.startX,
      feet.y - running.startY,
      feet.z - running.startZ,
    );
    if (moved > INTERACT.moveCancel) return msg('interact.cancelMoved');
    switch (context.probe(running.target)) {
      case 'gone':
        return msg('interact.cancelTarget');
      case 'range':
        return msg('interact.cancelRange');
      case 'sight':
        return msg('interact.cancelSight');
      default:
        return msg('interact.cancelStatus');
    }
  }

  private deniedNotice(attempt: Attempt, tick: number, context: FeedbackContext): Message {
    if (attempt.kind === 'door') {
      // Schließen auf eine Figur lehnt der Server ab. Sonst bleibt die Abklingzeit der Tür.
      const closing = attempt.doorWasOpen === true;
      return msg(closing && context.doorBlocked(attempt.target) ? 'door.blocked' : 'door.busy');
    }
    if (attempt.kind === 'hideSpot' && tick - this.shotTick < HIDE_AFTER_EFFECT_TICKS) {
      return msg('hide.cooldown');
    }
    return msg('interact.denied');
  }
}

const TWO_PI = Math.PI * 2;

function unitsToRadians(units: number): number {
  return (units / ANGLE_UNITS_PER_TURN) * TWO_PI;
}

/**
 * Blickrichtung im Versteck: Man sieht nur durch den Schlitz, also höchstens halfAngle neben
 * und halfPitch über oder unter dessen Richtung. Der Server überträgt aus dem Versteck ohnehin
 * nur, was in diesem Kegel liegt. Die Kamera bleibt deshalb darin.
 *
 * @param yaw, pitch gewünschte Blickrichtung in Bogenmaß
 * @returns Blickrichtung innerhalb des Schlitzes in Bogenmaß (Yaw 0 bis 2π)
 */
export function clampToSlit(
  yaw: number,
  pitch: number,
  slit: HideSpotDef['slit'],
): { yaw: number; pitch: number } {
  const center = unitsToRadians(slit.yaw);
  const halfAngle = unitsToRadians(slit.halfAngle);
  const halfPitch = unitsToRadians(slit.halfPitch);
  let diff = (Number.isFinite(yaw) ? yaw : center) - center;
  diff -= Math.round(diff / TWO_PI) * TWO_PI;
  const clampedYaw = center + Math.max(-halfAngle, Math.min(halfAngle, diff));
  const wrapped = clampedYaw - Math.floor(clampedYaw / TWO_PI) * TWO_PI;
  const safePitch = Number.isFinite(pitch) ? pitch : 0;
  return { yaw: wrapped, pitch: Math.max(-halfPitch, Math.min(halfPitch, safePitch)) };
}
