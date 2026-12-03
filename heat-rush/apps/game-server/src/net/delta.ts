import {
  Activity,
  EntityField,
  EntityKind,
  PlayerStatus,
  SelfField,
  VEHICLE_SPEED_UNIT,
  VEHICLE_TILT_MAX,
  VEHICLE_WIRE,
  VehicleField,
  isEntityStatus,
  isVehicleModel,
  packActivityLeft,
  packLook,
  packPose,
  packVehicleLook,
  packYaw8,
  quantizePos,
  type EntityRecord,
  type EntityState,
  type Look,
  type LootTier,
  type SelfState,
  type VehicleLook,
  type VehicleRecord,
  type VehicleRecordState,
} from '@heatrush/protocol';
import type { EntityView, VehicleEntity } from '../systems/api';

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
const IN_VEHICLE = Activity.InVehicle;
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
  // Eine Figur im Fahrzeug trägt keine Pos-Deltas (docs/design/M5.md 2.3): Der Client hängt sie
  // an den Sitz. Solange sie sitzt, bleibt ihre Lage beim gesendeten Stand. Beim Ein- und
  // Aussteigen geht der volle Datensatz hinaus, wie diffEntityState im Protokoll.
  const seated = sent.activity === IN_VEHICLE && next.activity === IN_VEHICLE;
  const dx = seated ? 0 : next.x - sent.x;
  const dy = seated ? 0 : next.y - sent.y;
  const dz = seated ? 0 : next.z - sent.z;
  let mask = 0;
  let size = RECORD_HEADER_BYTES;
  if (dx !== 0 || dy !== 0 || dz !== 0) {
    if (sent.activity === IN_VEHICLE || next.activity === IN_VEHICLE) {
      return fullRecord(handle, next, out);
    }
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
  if (seated) {
    out.x = sent.x;
    out.y = sent.y;
    out.z = sent.z;
  }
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
  // Seit Protokoll 5: Sitz, Fahrzeugzustand und Polizei-Werkzeuge, ebenfalls nur ersetzt. Ohne
  // sie hielte der gesendete Stand die leeren Werte, und jeder Snapshot trüge die Felder neu.
  if ((mask & SelfField.Seat) !== 0) sent.seat = update.seat;
  if ((mask & SelfField.Drive) !== 0) sent.drive = update.drive;
  if ((mask & SelfField.Police) !== 0) sent.police = update.police;
}

// ---------------------------------------------------------------------------
// Fahrzeuge (seit M5, docs/design/M5.md 2.3): wie die Figuren ohne Objekte im Tick
// ---------------------------------------------------------------------------

/** Bytes eines vollen VehicleRecord samt Kopf. */
export const FULL_VEHICLE_BYTES = 28;
const VEHICLE_HEADER_BYTES = 3;
const V_FULL = VehicleField.Full;
const V_POS8 = VehicleField.Pos8;
const V_POS16 = VehicleField.Pos16;
const V_ROT = VehicleField.Rot;
const V_DRIVE = VehicleField.Drive;
const V_LOOK = VehicleField.Look;
const V_SEATS = VehicleField.Seats;
const SPEED_MAX = VEHICLE_WIRE.hardSpeed * VEHICLE_SPEED_UNIT;
const TILT_MAX = VEHICLE_TILT_MAX;
const HALF_PI = Math.PI / 2;
const TAU = Math.PI * 2;
const toVehicleLook = packVehicleLook;
const validModel = isVehicleModel;
const SPEED_UNIT = VEHICLE_SPEED_UNIT;

/** Arbeitsfeld für packVehicleLook. */
const VLOOK: VehicleLook = {
  paint: 0,
  siren: false,
  light: false,
  flat: 0,
  damage: 0,
  tier: 0,
  mine: false,
  seizable: false,
};

export function blankVehicleState(): VehicleRecordState {
  return {
    model: 1,
    x: 0,
    y: 0,
    z: 0,
    yaw: 0,
    pitch: 0,
    roll: 0,
    speed: 0,
    steer: 0,
    look: 0,
    seats: [0, 0, 0, 0],
  };
}

export function blankVehicleRecord(): VehicleRecord {
  return { handle: 0, mask: 0, dx: 0, dy: 0, dz: 0, ...blankVehicleState() };
}

/** Ein leeres Bild eines Fahrzeugs (VehicleEntity) zum Wiederverwenden. */
export function blankVehicleEntity(): VehicleEntity {
  return {
    model: 1,
    x: 0,
    y: 0,
    z: 0,
    qx: 0,
    qy: 0,
    qz: 0,
    qw: 1,
    speed: 0,
    steer: 0,
    paint: 0,
    flat: 0,
    damage: 0,
    light: false,
    siren: false,
    mine: false,
    seizable: false,
    seats: [0, 0, 0, 0],
  };
}

function tilt(rad: number): number {
  const value = Math.round((rad / HALF_PI) * TILT_MAX);
  // Der Vergleich fängt auch NaN ab.
  return value >= -TILT_MAX ? (value <= TILT_MAX ? value : TILT_MAX) : -TILT_MAX;
}

/** Richtung in Protokoll-Einheiten (65536 = 360°, 0 = +z, ein Viertel = +x) aus rad. */
export function yawUnits(rad: number): number {
  if (!Number.isFinite(rad)) return 0;
  const turns = rad / TAU;
  return Math.round((turns - Math.floor(turns)) * 65_536) & 0xffff;
}

/**
 * Rundet, was ein Betrachter von einem Fahrzeug sieht, auf Leitungs-Einheiten. Die Winkel
 * kommen aus der Quaternion: yaw um +Y (0 = +z), pitch als Neigung der Längsachse (Bug hoch
 * positiv), roll um die Längsachse (rechte Seite hoch positiv). Zusammengesetzt ist das
 * q = Y(yaw) · X(−pitch) · Z(roll), packages/client-core rechnet es so zurück. seats trägt der
 * Aufrufer danach ein (Handles des Betrachters). false: Das Modell gibt es nicht.
 */
export function quantizeVehicle(
  view: VehicleEntity,
  tier: number,
  out: VehicleRecordState,
): boolean {
  if (!validModel(view.model)) return false;
  const { qx, qy, qz, qw } = view;
  // Spalten der Drehmatrix: Längsachse (z), Querachse (x) und Hochachse (y).
  const fx = 2 * (qx * qz + qw * qy);
  const fy = 2 * (qy * qz - qw * qx);
  const fz = 1 - 2 * (qx * qx + qy * qy);
  const ry = 2 * (qx * qy + qw * qz);
  const uy = 1 - 2 * (qx * qx + qz * qz);
  const y = toPos(view.y);
  out.model = view.model;
  out.x = toPos(view.x);
  out.y = y < I16_MIN ? I16_MIN : y > I16_MAX ? I16_MAX : y;
  out.z = toPos(view.z);
  out.yaw = yawUnits(Math.atan2(fx, fz));
  out.pitch = tilt(Math.asin(fy > 1 ? 1 : fy < -1 ? -1 : fy));
  out.roll = tilt(Math.atan2(ry, uy));
  const speed = Math.round(view.speed * SPEED_UNIT);
  out.speed = speed >= -SPEED_MAX ? (speed <= SPEED_MAX ? speed : SPEED_MAX) : -SPEED_MAX;
  const steer = Math.round(view.steer * TILT_MAX);
  out.steer = steer >= -TILT_MAX ? (steer <= TILT_MAX ? steer : TILT_MAX) : -TILT_MAX;
  VLOOK.paint = view.paint & 15;
  VLOOK.siren = view.siren;
  VLOOK.light = view.light;
  VLOOK.flat = view.flat & 15;
  VLOOK.damage = view.damage >= 0 ? (view.damage <= 3 ? view.damage | 0 : 3) : 0;
  VLOOK.tier = tier;
  VLOOK.mine = view.mine;
  VLOOK.seizable = view.seizable;
  out.look = toVehicleLook(VLOOK);
  return true;
}

export function copyVehicleState(from: VehicleRecordState, to: VehicleRecordState): void {
  to.model = from.model;
  to.x = from.x;
  to.y = from.y;
  to.z = from.z;
  to.yaw = from.yaw;
  to.pitch = from.pitch;
  to.roll = from.roll;
  to.speed = from.speed;
  to.steer = from.steer;
  to.look = from.look;
  to.seats[0] = from.seats[0];
  to.seats[1] = from.seats[1];
  to.seats[2] = from.seats[2];
  to.seats[3] = from.seats[3];
}

function fillVehicle(
  out: VehicleRecord,
  handle: number,
  mask: number,
  next: VehicleRecordState,
): void {
  out.handle = handle;
  out.mask = mask;
  copyVehicleState(next, out);
}

/** Füllt out als vollen Datensatz eines Fahrzeugs. Liefert seine Bytes. */
export function fullVehicle(handle: number, next: VehicleRecordState, out: VehicleRecord): number {
  fillVehicle(out, handle, V_FULL, next);
  out.dx = 0;
  out.dy = 0;
  out.dz = 0;
  return FULL_VEHICLE_BYTES;
}

/**
 * Wie diffEntity für Fahrzeuge: kleinster Datensatz von sent nach next, 0 für unverändert. Ein
 * anderes Modell und ein Sprung über Pos16 hinaus ergeben einen vollen Datensatz.
 */
export function diffVehicle(
  handle: number,
  sent: VehicleRecordState,
  next: VehicleRecordState,
  out: VehicleRecord,
): number {
  if (sent.model !== next.model) return fullVehicle(handle, next, out);
  const dx = next.x - sent.x;
  const dy = next.y - sent.y;
  const dz = next.z - sent.z;
  let mask = 0;
  let size = VEHICLE_HEADER_BYTES;
  if (dx !== 0 || dy !== 0 || dz !== 0) {
    if (
      dx >= I8_MIN &&
      dx <= I8_MAX &&
      dy >= I8_MIN &&
      dy <= I8_MAX &&
      dz >= I8_MIN &&
      dz <= I8_MAX
    ) {
      mask |= V_POS8;
      size += 3;
    } else if (
      dx >= I16_MIN &&
      dx <= I16_MAX &&
      dy >= I16_MIN &&
      dy <= I16_MAX &&
      dz >= I16_MIN &&
      dz <= I16_MAX
    ) {
      mask |= V_POS16;
      size += 6;
    } else {
      return fullVehicle(handle, next, out);
    }
  }
  if (sent.yaw !== next.yaw || sent.pitch !== next.pitch || sent.roll !== next.roll) {
    mask |= V_ROT;
    size += 4;
  }
  if (sent.speed !== next.speed || sent.steer !== next.steer) {
    mask |= V_DRIVE;
    size += 2;
  }
  if (sent.look !== next.look) {
    mask |= V_LOOK;
    size += 2;
  }
  const seats = sent.seats;
  const now = next.seats;
  if (seats[0] !== now[0] || seats[1] !== now[1] || seats[2] !== now[2] || seats[3] !== now[3]) {
    mask |= V_SEATS;
    size += 8;
  }
  if (mask === 0) return 0;
  fillVehicle(out, handle, mask, next);
  out.dx = dx;
  out.dy = dy;
  out.dz = dz;
  return size;
}

/** Übernimmt die absoluten Werte eines gesendeten Fahrzeug-Datensatzes als Stand des Clients. */
export function applySentVehicle(record: VehicleRecord, sent: VehicleRecordState): void {
  copyVehicleState(record, sent);
}
