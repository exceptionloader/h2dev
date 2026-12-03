import {
  Activity,
  EntityField,
  EntityKind,
  PlayerStatus,
  SelfField,
  isEntityStatus,
  packActivityLeft,
  packLook,
  packPose,
  packYaw8,
  quantizePos,
  type EntityRecord,
  type EntityState,
  type Look,
  type LootTier,
  type SelfState,
} from '@heatrush/protocol';
import type { EntityView } from '../systems/api';

/**
 * Delta-Kodierung der Snapshots (docs/design/M3.md 2.3 und 4.5). net hält pro Betrachter den
 * zuletzt gesendeten Stand jeder Entität in Leitungs-Einheiten und sendet nur den Unterschied
 * dazu. Maßgeblich ist allein, was gesendet wurde: Bestätigungen des Clients ändern nichts am
 * Inhalt (TCP verliert nichts), und es gibt keine Nachricht, mit der ein Client volle Zustände
 * anfordern könnte.
 *
 * Die Funktionen hier schreiben in vorhandene Objekte: Im Tick laufen sie für jedes Paar aus
 * Betrachter und Figur, dabei soll nichts angelegt werden.
 */

const I16_MIN = -0x8000;
const I16_MAX = 0x7fff;
const I8_MIN = -0x80;
const I8_MAX = 0x7f;

/** Bytes eines vollen Datensatzes und der Kopf jedes Datensatzes (Handle und Maske). */
export const FULL_RECORD_BYTES = 19;
const RECORD_HEADER_BYTES = 3;

// Die Bits der Maske als eigene Konstanten: Die Funktionen unten laufen im Tick für jedes Paar
// aus Betrachter und Figur.
const FULL = EntityField.Full;
const POS8 = EntityField.Pos8;
const POS16 = EntityField.Pos16;
const YAW = EntityField.Yaw;
const POSE = EntityField.Pose;
const STATUS = EntityField.Status;
const LOOK_FIELD = EntityField.Look;
const ACTIVITY = EntityField.Activity;
const CHARACTER = EntityKind.Character;
// Eigene Bindungen für die Funktionen aus dem Protokoll: Unter dem Test-Runner kostet jeder
// Zugriff auf einen Import ein Nachschlagen im Modulobjekt, und die Lasttests messen sonst das.
const toPos = quantizePos;
const toYaw = packYaw8;
const toPose = packPose;
const toLook = packLook;
const toLeft = packActivityLeft;
const validStatus = isEntityStatus;

/** Arbeitsfeld für packLook: Pro Figur und Betrachter soll kein Objekt entstehen. */
const LOOK: Look = { weapon: 0, outfit: 0, loot: 0, hot: false, heat: 0 };

/** Ein Zustand mit neutralen Werten. Jeder Aufruf liefert ein neues Objekt. */
export function blankEntityState(): EntityState {
  return {
    kind: EntityKind.Character,
    x: 0,
    y: 0,
    z: 0,
    yaw: 0,
    pose: 0,
    status: PlayerStatus.Alive,
    look: 0,
    activity: Activity.None,
    left: 0,
  };
}

/** Ein leerer Datensatz zum Wiederverwenden (siehe diffEntity und fullRecord). */
export function blankEntityRecord(): EntityRecord {
  return { handle: 0, mask: 0, dx: 0, dy: 0, dz: 0, ...blankEntityState() };
}

/**
 * Rundet, was ein Betrachter von einer Figur sieht, auf Leitungs-Einheiten. Liefert false,
 * wenn die Figur so nicht auf die Leitung darf (ein Status, den eine Entität nicht haben kann):
 * out ist dann unverändert.
 */
export function quantizeView(view: EntityView, tier: number, out: EntityState): boolean {
  if (!validStatus(view.status)) return false;
  // packLook wirft bei Werten außerhalb des Bereichs: Ein System hat dann Unsinn eingetragen,
  // und das soll im Test auffallen statt beim Client.
  LOOK.weapon = view.weapon;
  LOOK.outfit = view.outfit;
  LOOK.loot = view.loot as LootTier;
  LOOK.hot = view.hot;
  LOOK.heat = view.heat;
  const look = toLook(LOOK);
  const y = toPos(view.y);
  out.kind = CHARACTER;
  out.x = toPos(view.x);
  out.y = y < I16_MIN ? I16_MIN : y > I16_MAX ? I16_MAX : y;
  out.z = toPos(view.z);
  out.yaw = toYaw(view.yaw);
  out.pose = toPose(view.pitch, view.flags, tier);
  out.status = view.status;
  out.look = look;
  out.activity = view.activity;
  out.left = toLeft(view.activityTicks);
  return true;
}

export function copyEntityState(from: EntityState, to: EntityState): void {
  to.kind = from.kind;
  to.x = from.x;
  to.y = from.y;
  to.z = from.z;
  to.yaw = from.yaw;
  to.pose = from.pose;
  to.status = from.status;
  to.look = from.look;
  to.activity = from.activity;
  to.left = from.left;
}

function fill(out: EntityRecord, handle: number, mask: number, next: EntityState): void {
  out.handle = handle;
  out.mask = mask;
  out.kind = next.kind;
  out.x = next.x;
  out.y = next.y;
  out.z = next.z;
  out.yaw = next.yaw;
  out.pose = next.pose;
  out.status = next.status;
  out.look = next.look;
  out.activity = next.activity;
  out.left = next.left;
}

/** Füllt out als vollen Datensatz (neu oder wieder übertragene Entität). Liefert seine Bytes. */
export function fullRecord(handle: number, next: EntityState, out: EntityRecord): number {
  fill(out, handle, FULL, next);
  out.dx = 0;
  out.dy = 0;
  out.dz = 0;
  return FULL_RECORD_BYTES;
}

/**
 * Füllt out mit dem kleinsten Datensatz, der sent (den Stand des Clients) in next überführt,
 * und liefert seine Bytes. 0: nichts hat sich geändert, out ist dann ohne Bedeutung. Ein Sprung
 * über den Bereich von Pos16 hinaus ergibt einen vollen Datensatz.
 *
 * out trägt neben dem Delta immer auch die absoluten Werte von next: Wer den Datensatz sendet,
 * übernimmt sie mit applySent als neuen Stand.
 */
export function diffEntity(
  handle: number,
  sent: EntityState,
  next: EntityState,
  out: EntityRecord,
): number {
  if (sent.kind !== next.kind) return fullRecord(handle, next, out);
  const dx = next.x - sent.x;
  const dy = next.y - sent.y;
  const dz = next.z - sent.z;
  let mask = 0;
  let size = RECORD_HEADER_BYTES;
  if (dx !== 0 || dy !== 0 || dz !== 0) {
    if (
      dx >= I8_MIN &&
      dx <= I8_MAX &&
      dy >= I8_MIN &&
      dy <= I8_MAX &&
      dz >= I8_MIN &&
      dz <= I8_MAX
    ) {
      mask |= POS8;
      size += 3;
    } else if (
      dx >= I16_MIN &&
      dx <= I16_MAX &&
      dy >= I16_MIN &&
      dy <= I16_MAX &&
      dz >= I16_MIN &&
      dz <= I16_MAX
    ) {
      mask |= POS16;
      size += 6;
    } else {
      return fullRecord(handle, next, out);
    }
  }
  if (sent.yaw !== next.yaw) {
    mask |= YAW;
    size += 1;
  }
  if (sent.pose !== next.pose) {
    mask |= POSE;
    size += 1;
  }
  if (sent.status !== next.status) {
    mask |= STATUS;
    size += 1;
  }
  if (sent.look !== next.look) {
    mask |= LOOK_FIELD;
    size += 2;
  }
  if (sent.activity !== next.activity || sent.left !== next.left) {
    mask |= ACTIVITY;
    size += 2;
  }
  if (mask === 0) return 0;
  fill(out, handle, mask, next);
  out.dx = dx;
  out.dy = dy;
  out.dz = dz;
  return size;
}

/** Übernimmt die absoluten Werte eines gesendeten Datensatzes als neuen Stand des Clients. */
export function applySent(record: EntityRecord, sent: EntityState): void {
  sent.kind = record.kind;
  sent.x = record.x;
  sent.y = record.y;
  sent.z = record.z;
  sent.yaw = record.yaw;
  sent.pose = record.pose;
  sent.status = record.status;
  sent.look = record.look;
  sent.activity = record.activity;
  sent.left = record.left;
}

/**
 * Übernimmt die Felder der Maske aus update in den gesendeten eigenen Zustand (wie mergeSelf im
 * Protokoll, aber ohne ein neues Objekt). state wird nie verändert, nur ersetzt.
 */
export function applySentSelf(sent: SelfState, mask: number, update: SelfState): void {
  if ((mask & SelfField.State) !== 0) sent.state = update.state;
  if ((mask & SelfField.Health) !== 0) sent.health = update.health;
  if ((mask & SelfField.Status) !== 0) {
    sent.status = update.status;
    sent.statusTicks = update.statusTicks;
  }
  if ((mask & SelfField.Heat) !== 0) sent.heat = update.heat;
  if ((mask & SelfField.Weapon) !== 0) {
    sent.slot = update.slot;
    sent.ammo = update.ammo;
    sent.reserve = update.reserve;
  }
  if ((mask & SelfField.Burst) !== 0) sent.burst = update.burst;
  if ((mask & SelfField.Flags) !== 0) sent.flags = update.flags;
  if ((mask & SelfField.Activity) !== 0) {
    sent.activity = update.activity;
    sent.activityLeft = update.activityLeft;
    sent.activityTarget = update.activityTarget;
  }
  if ((mask & SelfField.Hide) !== 0) {
    sent.hideSpot = update.hideSpot;
    sent.hidePhase = update.hidePhase;
  }
  // Seit Protokoll 4. carry und extract werden wie state nur ersetzt, nie verändert.
  if ((mask & SelfField.Carry) !== 0) sent.carry = update.carry;
  if ((mask & SelfField.Extract) !== 0) sent.extract = update.extract;
  if ((mask & SelfField.Gear) !== 0) sent.charges = update.charges;
}
