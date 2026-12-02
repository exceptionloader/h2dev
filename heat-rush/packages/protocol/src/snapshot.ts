/**
 * Snapshot ab Protokoll Version 3 (docs/design/M3.md 2.3): Kopf, eigener Zustand als Delta und
 * Abschnitte für entfernte Entitäten, Entitäten, Welt-Objekte und Team-Marker.
 *
 * Wichtig für den Anti-Cheat (Prompt 8.2 "Sparsam pro Feld"): Ein EntityRecord enthält nur, was
 * man einer Figur ansieht. Es gibt kein Feld für Leben, Munition, Seite, Team, Name oder die
 * Shard-ID eines Fremden. Der Decoder ist genauso streng wie der des Servers.
 */
import { ByteReader, ByteWriter, ProtocolError } from './codec';
import {
  Activity,
  EntityField,
  EntityKind,
  HidePhase,
  MAX_HEAT,
  MAX_SNAPSHOT_BYTES,
  MAX_SNAPSHOT_ENTITIES,
  ObjectKind,
  PlayerStatus,
  SELF_FIELD_MASK,
  SELF_FLAG_MASK,
  SNAPSHOT_SECTION_MASK,
  SelfField,
  SnapshotSection,
  WEAPON_SLOTS,
  isActivity,
  isContainerId,
  isDoorId,
  isEntityId,
  isEntityKind,
  isEntityStatus,
  isHidePhase,
  isHideSpotId,
  isObjectState,
  isPlayerStatus,
  isTargetId,
  isTeamSlot,
  isValidLook,
  type ObjectState,
} from './constants';
import { CHARACTER_STATE_BYTES, readState, writeState, type CharacterState } from './state';

/** Opcode der Snapshot-Nachricht (ServerOp.Snapshot). */
export const SNAPSHOT_OP = 0x82;

/**
 * Eigener Zustand im Snapshot. Nur der Spieler selbst bekommt diese Werte. Lebenspunkte,
 * Munition, Heat und Feuerstoß-Zähler anderer Spieler werden nie übertragen.
 */
export interface SelfState {
  /** Autoritativer Bewegungszustand nach dem Tick des Snapshots. */
  state: CharacterState;
  health: number;
  status: PlayerStatus;
  /**
   * Verbleibende Ticks des Status (0, wenn unbegrenzt). Der Server sendet den Wert bei einem
   * Wechsel, dazwischen zählt der Client selbst herunter.
   */
  statusTicks: number;
  /** Fahndungsstufe 0 bis MAX_HEAT. */
  heat: number;
  /** Waffen-Slot, den der Server gerade als gewählt führt. */
  slot: number;
  /** Munition im Magazin und in Reserve für den gewählten Slot. */
  ammo: number;
  reserve: number;
  /** Schuss-Zähler im laufenden Feuerstoß (bestimmt den Rückstoß). */
  burst: number;
  /** Bitmaske aus SelfFlag. */
  flags: number;
  /** Eigene Interaktion: Art, Restzeit in 0,1 s und Ziel (Handle oder Objekt-ID, 0 = keins). */
  activity: Activity;
  activityLeft: number;
  activityTarget: number;
  /** Eigenes Versteck (Objekt-ID, 0 = keins) und Phase. */
  hideSpot: number;
  hidePhase: HidePhase;
}

/** Eigener Zustand mit lauter neutralen Werten. Jeder Aufruf liefert ein neues Objekt. */
export function emptySelfState(): SelfState {
  return {
    state: { x: 0, y: 0, z: 0, vx: 0, vy: 0, vz: 0, flags: 0 },
    health: 0,
    status: PlayerStatus.Alive,
    statusTicks: 0,
    heat: 0,
    slot: 0,
    ammo: 0,
    reserve: 0,
    burst: 0,
    flags: 0,
    activity: Activity.None,
    activityLeft: 0,
    activityTarget: 0,
    hideSpot: 0,
    hidePhase: HidePhase.None,
  };
}

/** Bytes der Self-Felder zu einer Maske (ohne die Maske selbst). */
export function selfFieldsSize(mask: number): number {
  let size = 0;
  if ((mask & SelfField.State) !== 0) size += CHARACTER_STATE_BYTES;
  if ((mask & SelfField.Health) !== 0) size += 1;
  if ((mask & SelfField.Status) !== 0) size += 3;
  if ((mask & SelfField.Heat) !== 0) size += 1;
  if ((mask & SelfField.Weapon) !== 0) size += 4;
  if ((mask & SelfField.Burst) !== 0) size += 1;
  if ((mask & SelfField.Flags) !== 0) size += 1;
  if ((mask & SelfField.Activity) !== 0) size += 4;
  if ((mask & SelfField.Hide) !== 0) size += 3;
  return size;
}

/**
 * Welche Self-Felder sich zwischen zwei Zuständen unterscheiden. previous ist der zuletzt
 * gesendete Stand, elapsedTicks die Zeit seitdem: statusTicks zählt der Client selbst herunter,
 * das Feld Status ist deshalb nur fällig, wenn der Status wechselt oder die Restzeit von dieser
 * Erwartung abweicht.
 */
export function diffSelf(previous: SelfState, next: SelfState, elapsedTicks = 0): number {
  let mask = 0;
  const a = previous.state;
  const b = next.state;
  if (
    a.x !== b.x ||
    a.y !== b.y ||
    a.z !== b.z ||
    a.vx !== b.vx ||
    a.vy !== b.vy ||
    a.vz !== b.vz ||
    a.flags !== b.flags
  ) {
    mask |= SelfField.State;
  }
  if (previous.health !== next.health) mask |= SelfField.Health;
  if (
    previous.status !== next.status ||
    next.statusTicks !== Math.max(0, previous.statusTicks - elapsedTicks)
  ) {
    mask |= SelfField.Status;
  }
  if (previous.heat !== next.heat) mask |= SelfField.Heat;
  if (
    previous.slot !== next.slot ||
    previous.ammo !== next.ammo ||
    previous.reserve !== next.reserve
  ) {
    mask |= SelfField.Weapon;
  }
  if (previous.burst !== next.burst) mask |= SelfField.Burst;
  if (previous.flags !== next.flags) mask |= SelfField.Flags;
  if (
    previous.activity !== next.activity ||
    previous.activityLeft !== next.activityLeft ||
    previous.activityTarget !== next.activityTarget
  ) {
    mask |= SelfField.Activity;
  }
  if (previous.hideSpot !== next.hideSpot || previous.hidePhase !== next.hidePhase) {
    mask |= SelfField.Hide;
  }
  return mask;
}

/** Übernimmt die Felder der Maske aus update in eine Kopie von base. */
export function mergeSelf(base: SelfState, mask: number, update: SelfState): SelfState {
  const out: SelfState = { ...base };
  if ((mask & SelfField.State) !== 0) out.state = update.state;
  if ((mask & SelfField.Health) !== 0) out.health = update.health;
  if ((mask & SelfField.Status) !== 0) {
    out.status = update.status;
    out.statusTicks = update.statusTicks;
  }
  if ((mask & SelfField.Heat) !== 0) out.heat = update.heat;
  if ((mask & SelfField.Weapon) !== 0) {
    out.slot = update.slot;
    out.ammo = update.ammo;
    out.reserve = update.reserve;
  }
  if ((mask & SelfField.Burst) !== 0) out.burst = update.burst;
  if ((mask & SelfField.Flags) !== 0) out.flags = update.flags;
  if ((mask & SelfField.Activity) !== 0) {
    out.activity = update.activity;
    out.activityLeft = update.activityLeft;
    out.activityTarget = update.activityTarget;
  }
  if ((mask & SelfField.Hide) !== 0) {
    out.hideSpot = update.hideSpot;
    out.hidePhase = update.hidePhase;
  }
  return out;
}

/**
 * Zustand einer fremden Entität in Leitungs-Einheiten: Position in 1/POS_UNIT m, Yaw in 256
 * Schritten, Pose und Aussehen gepackt (packPose, packLook). Server und Client führen pro
 * Betrachter und Entität genau diesen Stand und wenden darauf dieselben Deltas an.
 */
export interface EntityState {
  kind: EntityKind;
  x: number;
  y: number;
  z: number;
  yaw: number;
  pose: number;
  status: PlayerStatus;
  look: number;
  activity: Activity;
  /** Restzeit der Aktivität in 0,1 s. */
  left: number;
}

/**
 * Ein Datensatz im Abschnitt Entities. Gültig sind nur die Felder, deren Bit in mask gesetzt
 * ist: Full trägt alles außer dx, dy, dz und steht immer allein. Pos8 und Pos16 tragen dx, dy,
 * dz gegen den zuletzt gesendeten Wert.
 */
export interface EntityRecord {
  /** Team-Platz (1..15) oder Handle (256..49151) dieses Betrachters. */
  handle: number;
  /** Bitmaske aus EntityField, nie 0. */
  mask: number;
  kind: EntityKind;
  x: number;
  y: number;
  z: number;
  dx: number;
  dy: number;
  dz: number;
  yaw: number;
  pose: number;
  status: PlayerStatus;
  look: number;
  activity: Activity;
  left: number;
}

const ENTITY_HEADER_BYTES = 3;
const ENTITY_FULL_BYTES = 16;

/** Bytes eines EntityRecord mit dieser Maske (mit handle und mask). */
export function entityRecordSize(mask: number): number {
  if ((mask & EntityField.Full) !== 0) return ENTITY_HEADER_BYTES + ENTITY_FULL_BYTES;
  let size = ENTITY_HEADER_BYTES;
  if ((mask & EntityField.Pos8) !== 0) size += 3;
  if ((mask & EntityField.Pos16) !== 0) size += 6;
  if ((mask & EntityField.Yaw) !== 0) size += 1;
  if ((mask & EntityField.Pose) !== 0) size += 1;
  if ((mask & EntityField.Status) !== 0) size += 1;
  if ((mask & EntityField.Look) !== 0) size += 2;
  if ((mask & EntityField.Activity) !== 0) size += 2;
  return size;
}

/** Voller Datensatz zu einem Zustand (neu oder wieder übertragene Entität). */
export function fullEntityRecord(handle: number, state: EntityState): EntityRecord {
  return {
    handle,
    mask: EntityField.Full,
    kind: state.kind,
    x: state.x,
    y: state.y,
    z: state.z,
    dx: 0,
    dy: 0,
    dz: 0,
    yaw: state.yaw,
    pose: state.pose,
    status: state.status,
    look: state.look,
    activity: state.activity,
    left: state.left,
  };
}

function fitsI8(value: number): boolean {
  return value >= -128 && value <= 127;
}

function fitsI16(value: number): boolean {
  return value >= -32768 && value <= 32767;
}

/**
 * Kleinster Datensatz, der previous in next überführt. null: nichts hat sich geändert. Ohne
 * previous (neu oder wieder übertragen) und bei einem Sprung über den Bereich von Pos16 hinaus
 * kommt ein voller Datensatz.
 */
export function diffEntityState(
  handle: number,
  previous: EntityState | undefined,
  next: EntityState,
): EntityRecord | null {
  if (!previous || previous.kind !== next.kind) return fullEntityRecord(handle, next);
  const dx = next.x - previous.x;
  const dy = next.y - previous.y;
  const dz = next.z - previous.z;
  let mask = 0;
  if (dx !== 0 || dy !== 0 || dz !== 0) {
    if (fitsI8(dx) && fitsI8(dy) && fitsI8(dz)) mask |= EntityField.Pos8;
    else if (fitsI16(dx) && fitsI16(dy) && fitsI16(dz)) mask |= EntityField.Pos16;
    else return fullEntityRecord(handle, next);
  }
  if (previous.yaw !== next.yaw) mask |= EntityField.Yaw;
  if (previous.pose !== next.pose) mask |= EntityField.Pose;
  if (previous.status !== next.status) mask |= EntityField.Status;
  if (previous.look !== next.look) mask |= EntityField.Look;
  if (previous.activity !== next.activity || previous.left !== next.left) {
    mask |= EntityField.Activity;
  }
  if (mask === 0) return null;
  return {
    handle,
    mask,
    kind: next.kind,
    x: next.x,
    y: next.y,
    z: next.z,
    dx,
    dy,
    dz,
    yaw: next.yaw,
    pose: next.pose,
    status: next.status,
    look: next.look,
    activity: next.activity,
    left: next.left,
  };
}

/**
 * Wendet einen Datensatz auf den bisherigen Stand an und liefert den neuen. Ein Delta ohne
 * bisherigen Stand ist ein Protokollfehler: Der Server schickt eine neu übertragene Entität
 * immer zuerst als Full.
 */
export function applyEntityRecord(
  previous: EntityState | undefined,
  record: EntityRecord,
): EntityState {
  if ((record.mask & EntityField.Full) !== 0) {
    return {
      kind: record.kind,
      x: record.x,
      y: record.y,
      z: record.z,
      yaw: record.yaw,
      pose: record.pose,
      status: record.status,
      look: record.look,
      activity: record.activity,
      left: record.left,
    };
  }
  if (!previous) throw new ProtocolError('Delta für eine unbekannte Entität');
  const next: EntityState = { ...previous };
  if ((record.mask & (EntityField.Pos8 | EntityField.Pos16)) !== 0) {
    next.x += record.dx;
    next.y += record.dy;
    next.z += record.dz;
  }
  if ((record.mask & EntityField.Yaw) !== 0) next.yaw = record.yaw;
  if ((record.mask & EntityField.Pose) !== 0) next.pose = record.pose;
  if ((record.mask & EntityField.Status) !== 0) next.status = record.status;
  if ((record.mask & EntityField.Look) !== 0) next.look = record.look;
  if ((record.mask & EntityField.Activity) !== 0) {
    next.activity = record.activity;
    next.left = record.left;
  }
  return next;
}

/** Zustand einer Tür. Ihre Lage steht in den Level-Daten (packages/content). */
export interface DoorRecord {
  id: number;
  kind: typeof ObjectKind.Door;
  state: ObjectState;
}

/**
 * Ein Container. Seine Lage kennt der Client nur aus diesem Datensatz, und den bekommt er nur
 * aus Zellen, aus denen der Container sichtbar ist. Der Inhalt steht hier nie (ContentsEvent).
 */
export interface ContainerRecord {
  id: number;
  kind: typeof ObjectKind.Container;
  state: ObjectState;
  /** Art des Containers (CONTAINER_KINDS in packages/content), 1 bis 255. */
  containerType: number;
  /** Lage in 1/POS_UNIT m. */
  x: number;
  y: number;
  z: number;
  /** Ausrichtung in 256 Schritten. */
  yaw: number;
}

export type ObjectRecord = DoorRecord | ContainerRecord;

const DOOR_RECORD_BYTES = 4;
const CONTAINER_RECORD_BYTES = 14;

export function objectRecordSize(record: ObjectRecord): number {
  return record.kind === ObjectKind.Door ? DOOR_RECORD_BYTES : CONTAINER_RECORD_BYTES;
}

/** Ein Teammitglied ohne Sichtkontakt: grobe Lage (0,5 m) und Status, 5 Mal pro Sekunde. */
export interface TeamMarker {
  /** Team-Platz 1 bis 15. */
  slot: number;
  x: number;
  y: number;
  z: number;
  status: PlayerStatus;
}

export const TEAM_MARKER_BYTES = 8;
/** Opcode, Tick, Vorlauf, selfMask und sections. */
export const SNAPSHOT_HEADER_BYTES = 9;

export interface SnapshotMessage {
  type: 'snapshot';
  /** Server-Tick, zu dem dieser Zustand gehört. Alle Eingaben bis zu diesem Tick sind verarbeitet. */
  tick: number;
  /**
   * Vorlauf der Eingaben dieses Clients in Ticks: neueste empfangene Eingabe minus aktueller
   * Server-Tick. Negativ heißt, die Eingaben kommen zu spät an. LEAD_UNKNOWN, solange der
   * Server noch keine Eingabe erhalten hat. Der Client regelt damit sein Simulationstempo.
   */
  lead: number;
  /** Bitmaske aus SelfField: welche Felder von self in diesem Snapshot stehen. */
  selfMask: number;
  /**
   * Eigener Zustand. Gültig sind nur die Felder der Maske, der Rest steht auf neutralen Werten
   * (siehe mergeSelf). Der erste Snapshot nach Welcome trägt alle Felder.
   */
  self: SelfState;
  /** Entitäten, die dieser Client ab sofort nicht mehr bekommt. Er entfernt sie ohne Nachbild. */
  removed: number[];
  entities: EntityRecord[];
  objects: ObjectRecord[];
  team: TeamMarker[];
}

function fail(message: string): never {
  throw new ProtocolError(message);
}

function writeSelfFields(writer: ByteWriter, mask: number, self: SelfState): void {
  if ((mask & SelfField.State) !== 0) writeState(writer, self.state);
  if ((mask & SelfField.Health) !== 0) writer.u8(self.health);
  if ((mask & SelfField.Status) !== 0) writer.u8(self.status).u16(self.statusTicks);
  if ((mask & SelfField.Heat) !== 0) writer.u8(self.heat);
  if ((mask & SelfField.Weapon) !== 0) writer.u8(self.slot).u8(self.ammo).u16(self.reserve);
  if ((mask & SelfField.Burst) !== 0) writer.u8(self.burst);
  if ((mask & SelfField.Flags) !== 0) writer.u8(self.flags);
  if ((mask & SelfField.Activity) !== 0) {
    writer.u8(self.activity).u8(self.activityLeft).u16(self.activityTarget);
  }
  if ((mask & SelfField.Hide) !== 0) writer.u16(self.hideSpot).u8(self.hidePhase);
}

function readSelfFields(reader: ByteReader, mask: number): SelfState {
  const self = emptySelfState();
  if ((mask & SelfField.State) !== 0) self.state = readState(reader);
  if ((mask & SelfField.Health) !== 0) self.health = reader.u8();
  if ((mask & SelfField.Status) !== 0) {
    const status = reader.u8();
    if (!isPlayerStatus(status)) fail('Unbekannter Status');
    self.status = status;
    self.statusTicks = reader.u16();
  }
  if ((mask & SelfField.Heat) !== 0) {
    self.heat = reader.u8();
    if (self.heat > MAX_HEAT) fail('Heat außerhalb des Bereichs');
  }
  if ((mask & SelfField.Weapon) !== 0) {
    self.slot = reader.u8();
    self.ammo = reader.u8();
    self.reserve = reader.u16();
    if (self.slot >= WEAPON_SLOTS) fail('Unbekannter Waffen-Slot');
  }
  if ((mask & SelfField.Burst) !== 0) self.burst = reader.u8();
  if ((mask & SelfField.Flags) !== 0) {
    self.flags = reader.u8();
    if ((self.flags & ~SELF_FLAG_MASK) !== 0) fail('Unbekannte Flags im eigenen Zustand');
  }
  if ((mask & SelfField.Activity) !== 0) {
    const activity = reader.u8();
    if (!isActivity(activity)) fail('Unbekannte Aktivität');
    self.activity = activity;
    self.activityLeft = reader.u8();
    self.activityTarget = reader.u16();
    if (!isTargetId(self.activityTarget)) fail('Ungültiges Ziel der Aktivität');
  }
  if ((mask & SelfField.Hide) !== 0) {
    self.hideSpot = reader.u16();
    const phase = reader.u8();
    if (!isHidePhase(phase)) fail('Unbekannte Phase im Versteck');
    self.hidePhase = phase;
    // Phase und Versteck gehören zusammen: kein Versteck ohne Phase und umgekehrt.
    if (phase === HidePhase.None ? self.hideSpot !== 0 : !isHideSpotId(self.hideSpot)) {
      fail('Versteck und Phase passen nicht zusammen');
    }
  }
  return self;
}

/** Prüft die Maske eines EntityRecord: nie 0, Full allein, Pos8 nie mit Pos16. */
function checkEntityMask(mask: number): void {
  if (mask === 0) fail('EntityRecord ohne Felder');
  if ((mask & EntityField.Full) !== 0 && mask !== EntityField.Full) {
    fail('Full verträgt kein weiteres Feld');
  }
  if ((mask & EntityField.Pos8) !== 0 && (mask & EntityField.Pos16) !== 0) {
    fail('Pos8 und Pos16 schließen sich aus');
  }
}

function checkEntityValues(mask: number, record: EntityRecord): void {
  const full = (mask & EntityField.Full) !== 0;
  if (full && !isEntityKind(record.kind)) fail('Unbekannte Art einer Entität');
  if ((full || (mask & EntityField.Status) !== 0) && !isEntityStatus(record.status)) {
    fail('Ungültiger Status einer Entität');
  }
  if ((full || (mask & EntityField.Look) !== 0) && !isValidLook(record.look)) {
    fail('Ungültiges Aussehen');
  }
  if ((full || (mask & EntityField.Activity) !== 0) && !isActivity(record.activity)) {
    fail('Unbekannte Aktivität');
  }
}

function writeEntityRecord(writer: ByteWriter, record: EntityRecord): void {
  const mask = record.mask;
  if (!isEntityId(record.handle)) fail('Ungültiges Handle');
  if (!Number.isInteger(mask) || mask < 0 || mask > 0xff) fail('Ungültige Maske');
  checkEntityMask(mask);
  checkEntityValues(mask, record);
  writer.u16(record.handle).u8(mask);
  if ((mask & EntityField.Full) !== 0) {
    if (record.y < -0x8000 || record.y > 0x7fff) fail('Höhe außerhalb des Bereichs');
    writer
      .u8(record.kind)
      .i24(record.x)
      .i16(record.y)
      .i24(record.z)
      .u8(record.yaw)
      .u8(record.pose)
      .u8(record.status)
      .u16(record.look)
      .u8(record.activity)
      .u8(record.left);
    return;
  }
  if ((mask & EntityField.Pos8) !== 0) {
    if (!fitsI8(record.dx) || !fitsI8(record.dy) || !fitsI8(record.dz)) {
      fail('Pos8 außerhalb des Bereichs');
    }
    writer.i8(record.dx).i8(record.dy).i8(record.dz);
  }
  if ((mask & EntityField.Pos16) !== 0) {
    if (!fitsI16(record.dx) || !fitsI16(record.dy) || !fitsI16(record.dz)) {
      fail('Pos16 außerhalb des Bereichs');
    }
    writer.i16(record.dx).i16(record.dy).i16(record.dz);
  }
  if ((mask & EntityField.Yaw) !== 0) writer.u8(record.yaw);
  if ((mask & EntityField.Pose) !== 0) writer.u8(record.pose);
  if ((mask & EntityField.Status) !== 0) writer.u8(record.status);
  if ((mask & EntityField.Look) !== 0) writer.u16(record.look);
  if ((mask & EntityField.Activity) !== 0) writer.u8(record.activity).u8(record.left);
}

function readEntityRecord(reader: ByteReader): EntityRecord {
  const handle = reader.u16();
  if (!isEntityId(handle)) fail('Ungültiges Handle');
  const mask = reader.u8();
  checkEntityMask(mask);
  const record: EntityRecord = {
    handle,
    mask,
    kind: EntityKind.Character,
    x: 0,
    y: 0,
    z: 0,
    dx: 0,
    dy: 0,
    dz: 0,
    yaw: 0,
    pose: 0,
    status: PlayerStatus.Alive,
    look: 0,
    activity: Activity.None,
    left: 0,
  };
  if ((mask & EntityField.Full) !== 0) {
    // Die Art wird erst unten geprüft, bis dahin ist sie nur eine Zahl.
    record.kind = reader.u8() as EntityKind;
    record.x = reader.i24();
    record.y = reader.i16();
    record.z = reader.i24();
    record.yaw = reader.u8();
    record.pose = reader.u8();
    record.status = reader.u8() as PlayerStatus;
    record.look = reader.u16();
    record.activity = reader.u8() as Activity;
    record.left = reader.u8();
  } else {
    if ((mask & EntityField.Pos8) !== 0) {
      record.dx = reader.i8();
      record.dy = reader.i8();
      record.dz = reader.i8();
    }
    if ((mask & EntityField.Pos16) !== 0) {
      record.dx = reader.i16();
      record.dy = reader.i16();
      record.dz = reader.i16();
    }
    if ((mask & EntityField.Yaw) !== 0) record.yaw = reader.u8();
    if ((mask & EntityField.Pose) !== 0) record.pose = reader.u8();
    if ((mask & EntityField.Status) !== 0) record.status = reader.u8() as PlayerStatus;
    if ((mask & EntityField.Look) !== 0) record.look = reader.u16();
    if ((mask & EntityField.Activity) !== 0) {
      record.activity = reader.u8() as Activity;
      record.left = reader.u8();
    }
  }
  checkEntityValues(mask, record);
  return record;
}

function checkObjectRecord(record: ObjectRecord): void {
  if (!isObjectState(record.state)) fail('Unbekannter Zustand eines Objekts');
  if (record.kind === ObjectKind.Door) {
    if (!isDoorId(record.id)) fail('Tür mit ungültiger ID');
    return;
  }
  if (!isContainerId(record.id)) fail('Container mit ungültiger ID');
  if (record.containerType === 0) fail('Container ohne Art');
}

function writeObjectRecord(writer: ByteWriter, record: ObjectRecord): void {
  checkObjectRecord(record);
  writer.u16(record.id).u8(record.kind).u8(record.state);
  if (record.kind === ObjectKind.Container) {
    if (record.y < -0x8000 || record.y > 0x7fff) fail('Höhe außerhalb des Bereichs');
    writer.u8(record.containerType).i24(record.x).i16(record.y).i24(record.z).u8(record.yaw);
  }
}

function readObjectRecord(reader: ByteReader): ObjectRecord {
  const id = reader.u16();
  const kind = reader.u8();
  const state = reader.u8() as ObjectState;
  let record: ObjectRecord;
  if (kind === ObjectKind.Door) {
    record = { id, kind, state };
  } else if (kind === ObjectKind.Container) {
    const containerType = reader.u8();
    const x = reader.i24();
    const y = reader.i16();
    const z = reader.i24();
    const yaw = reader.u8();
    record = { id, kind, state, containerType, x, y, z, yaw };
  } else {
    return fail('Unbekannte Art eines Objekts');
  }
  checkObjectRecord(record);
  return record;
}

function checkTeamMarker(marker: TeamMarker): void {
  if (!isTeamSlot(marker.slot)) fail('Team-Marker mit ungültigem Platz');
  if (!isPlayerStatus(marker.status)) fail('Unbekannter Status');
}

function checkCount(count: number, what: string): void {
  if (count > MAX_SNAPSHOT_ENTITIES) fail(`Zu viele Einträge im Abschnitt ${what}`);
}

/**
 * Kodiert einen Snapshot. Wirft ProtocolError bei jedem Wert, den der Decoder ablehnen würde,
 * und bei mehr als MAX_SNAPSHOT_BYTES: Der Server muss sein Budget selbst einhalten.
 */
export function encodeSnapshot(message: SnapshotMessage): Uint8Array {
  const mask = message.selfMask;
  if (!Number.isInteger(mask) || (mask & ~SELF_FIELD_MASK) !== 0) fail('Unbekannte Self-Felder');
  checkCount(message.removed.length, 'Removed');
  checkCount(message.entities.length, 'Entities');
  checkCount(message.objects.length, 'Objects');
  checkCount(message.team.length, 'Team');
  const sections =
    (message.removed.length > 0 ? SnapshotSection.Removed : 0) |
    (message.entities.length > 0 ? SnapshotSection.Entities : 0) |
    (message.objects.length > 0 ? SnapshotSection.Objects : 0) |
    (message.team.length > 0 ? SnapshotSection.Team : 0);

  const writer = new ByteWriter(256);
  writer.u8(SNAPSHOT_OP).u32(message.tick).i8(message.lead).u16(mask);
  writeSelfFields(writer, mask, message.self);
  writer.u8(sections);
  if (message.removed.length > 0) {
    writer.u8(message.removed.length);
    for (const handle of message.removed) {
      if (!isEntityId(handle)) fail('Ungültiges Handle');
      writer.u16(handle);
    }
  }
  if (message.entities.length > 0) {
    writer.u8(message.entities.length);
    for (const record of message.entities) writeEntityRecord(writer, record);
  }
  if (message.objects.length > 0) {
    writer.u8(message.objects.length);
    for (const record of message.objects) writeObjectRecord(writer, record);
  }
  if (message.team.length > 0) {
    writer.u8(message.team.length);
    for (const marker of message.team) {
      checkTeamMarker(marker);
      writer.u8(marker.slot).i16(marker.x).i16(marker.y).i16(marker.z).u8(marker.status);
    }
  }
  if (writer.length > MAX_SNAPSHOT_BYTES) fail('Snapshot zu groß');
  return writer.finish();
}

function readCount(reader: ByteReader): number {
  const count = reader.u8();
  if (count === 0) fail('Leerer Abschnitt');
  return count;
}

/**
 * Dekodiert und prüft einen Snapshot. Fehler sind: unbekannte Bits, Pos8 mit Pos16, ein leerer
 * Abschnitt, ein Handle im reservierten Bereich, Beute-Stufe 3, Heat über 5, eine Maske 0, Full
 * mit weiteren Bits, doppelte Einträge und mehr als MAX_SNAPSHOT_BYTES.
 */
export function decodeSnapshot(bytes: Uint8Array): SnapshotMessage {
  if (bytes.byteLength > MAX_SNAPSHOT_BYTES) fail('Snapshot zu groß');
  const reader = new ByteReader(bytes);
  if (reader.u8() !== SNAPSHOT_OP) fail('Kein Snapshot');
  const tick = reader.u32();
  const lead = reader.i8();
  const selfMask = reader.u16();
  if ((selfMask & ~SELF_FIELD_MASK) !== 0) fail('Unbekannte Self-Felder');
  const self = readSelfFields(reader, selfMask);
  const sections = reader.u8();
  if ((sections & ~SNAPSHOT_SECTION_MASK) !== 0) fail('Unbekannter Abschnitt');

  const removed: number[] = [];
  const entities: EntityRecord[] = [];
  const objects: ObjectRecord[] = [];
  const team: TeamMarker[] = [];
  const seen = new Set<number>();
  if ((sections & SnapshotSection.Removed) !== 0) {
    const count = readCount(reader);
    for (let i = 0; i < count; i++) {
      const handle = reader.u16();
      if (!isEntityId(handle)) fail('Ungültiges Handle');
      if (seen.has(handle)) fail('Handle doppelt entfernt');
      seen.add(handle);
      removed.push(handle);
    }
  }
  if ((sections & SnapshotSection.Entities) !== 0) {
    const count = readCount(reader);
    seen.clear();
    for (let i = 0; i < count; i++) {
      const record = readEntityRecord(reader);
      if (seen.has(record.handle)) fail('Entität doppelt im Snapshot');
      seen.add(record.handle);
      entities.push(record);
    }
  }
  if ((sections & SnapshotSection.Objects) !== 0) {
    const count = readCount(reader);
    seen.clear();
    for (let i = 0; i < count; i++) {
      const record = readObjectRecord(reader);
      if (seen.has(record.id)) fail('Objekt doppelt im Snapshot');
      seen.add(record.id);
      objects.push(record);
    }
  }
  if ((sections & SnapshotSection.Team) !== 0) {
    const count = readCount(reader);
    seen.clear();
    for (let i = 0; i < count; i++) {
      const marker: TeamMarker = {
        slot: reader.u8(),
        x: reader.i16(),
        y: reader.i16(),
        z: reader.i16(),
        status: reader.u8() as PlayerStatus,
      };
      checkTeamMarker(marker);
      if (seen.has(marker.slot)) fail('Team-Platz doppelt im Snapshot');
      seen.add(marker.slot);
      team.push(marker);
    }
  }
  reader.expectEnd();
  return { type: 'snapshot', tick, lead, selfMask, self, removed, entities, objects, team };
}
