import { ProtocolError, type ByteReader, type ByteWriter } from './codec';
import { STATE_FLAG_MASK, VEHICLE_STATE_FLAG_MASK, VEHICLE_WIRE } from './constants';

/** Autoritativer Bewegungszustand einer Spielfigur. Alle Werte sind exakt als float32 darstellbar. */
export interface CharacterState {
  /** Position der Füße in Metern. */
  x: number;
  y: number;
  z: number;
  /** Geschwindigkeit in m/s. */
  vx: number;
  vy: number;
  vz: number;
  /** Bitmaske aus StateFlag. */
  flags: number;
}

export const CHARACTER_STATE_BYTES = 25;

export function writeState(writer: ByteWriter, state: CharacterState): void {
  writer
    .f32(state.x)
    .f32(state.y)
    .f32(state.z)
    .f32(state.vx)
    .f32(state.vy)
    .f32(state.vz)
    .u8(state.flags);
}

export function readState(reader: ByteReader): CharacterState {
  const x = reader.f32();
  const y = reader.f32();
  const z = reader.f32();
  const vx = reader.f32();
  const vy = reader.f32();
  const vz = reader.f32();
  const flags = reader.u8();
  if ((flags & ~STATE_FLAG_MASK) !== 0) throw new ProtocolError('Unbekannte Zustands-Flags');
  return { x, y, z, vx, vy, vz, flags };
}

/**
 * Seit M5: voller Zustand eines Fahrzeugs, wie der Server ihn rechnet (stepVehicle in
 * packages/sim). Nur der Fahrer bekommt ihn (Self.Drive), damit seine Vorhersage vom
 * Server-Zustand weiterrechnen kann. Alle Werte sind float32.
 */
export interface VehicleState {
  /** Bodenpunkt unter der Mitte des Fahrzeugs in Metern (wie packages/sim). */
  x: number;
  y: number;
  z: number;
  /** Lage als Quaternion (Länge 1). */
  qx: number;
  qy: number;
  qz: number;
  qw: number;
  /** Geschwindigkeit in m/s. */
  vx: number;
  vy: number;
  vz: number;
  /** Drehgeschwindigkeit in rad/s. */
  wx: number;
  wy: number;
  wz: number;
  /** Lenkeinschlag -1..1 (positiv = rechts). */
  steer: number;
  /** Einfederung der vier Räder 0..1. */
  susp: [number, number, number, number];
  /** Bitmaske aus VehicleStateFlag. */
  flags: number;
}

/** 18 float32 und ein Byte Flags. */
export const VEHICLE_STATE_BYTES = 73;

/**
 * Prüft einen Fahrzeugzustand gegen die Grenzen der Leitung: alles endlich, Quaternion der Länge
 * 0,99..1,01, Tempo höchstens VEHICLE_WIRE.hardSpeed, Lenkung -1..1, Einfederung 0..1, nur
 * bekannte Flags. Liefert den Grund oder null.
 */
export function vehicleStateProblem(state: VehicleState): string | null {
  const values = [
    state.x,
    state.y,
    state.z,
    state.qx,
    state.qy,
    state.qz,
    state.qw,
    state.vx,
    state.vy,
    state.vz,
    state.wx,
    state.wy,
    state.wz,
    state.steer,
    ...state.susp,
  ];
  for (const value of values) {
    if (typeof value !== 'number' || !Number.isFinite(value)) return 'nicht endlich';
  }
  if (state.susp.length !== 4) return 'Einfederung braucht vier Räder';
  const q = state.qx * state.qx + state.qy * state.qy + state.qz * state.qz + state.qw * state.qw;
  const qMin = VEHICLE_WIRE.quatMin * VEHICLE_WIRE.quatMin;
  const qMax = VEHICLE_WIRE.quatMax * VEHICLE_WIRE.quatMax;
  if (!(q >= qMin && q <= qMax)) return 'Quaternion ohne Länge 1';
  const speedSq = state.vx * state.vx + state.vy * state.vy + state.vz * state.vz;
  if (speedSq > VEHICLE_WIRE.hardSpeed * VEHICLE_WIRE.hardSpeed) return 'Tempo über der Grenze';
  if (state.steer < -1 || state.steer > 1) return 'Lenkung außerhalb von -1..1';
  for (const susp of state.susp) if (susp < 0 || susp > 1) return 'Einfederung außerhalb von 0..1';
  if (!Number.isInteger(state.flags) || (state.flags & ~VEHICLE_STATE_FLAG_MASK) !== 0) {
    return 'Unbekannte Fahrzeug-Flags';
  }
  return null;
}

export function writeVehicleState(writer: ByteWriter, state: VehicleState): void {
  const problem = vehicleStateProblem(state);
  if (problem) throw new ProtocolError(`Ungültiger Fahrzeugzustand: ${problem}`);
  writer
    .f32(state.x)
    .f32(state.y)
    .f32(state.z)
    .f32(state.qx)
    .f32(state.qy)
    .f32(state.qz)
    .f32(state.qw)
    .f32(state.vx)
    .f32(state.vy)
    .f32(state.vz)
    .f32(state.wx)
    .f32(state.wy)
    .f32(state.wz)
    .f32(state.steer);
  for (const susp of state.susp) writer.f32(susp);
  writer.u8(state.flags);
}

export function readVehicleState(reader: ByteReader): VehicleState {
  const state: VehicleState = {
    x: reader.f32(),
    y: reader.f32(),
    z: reader.f32(),
    qx: reader.f32(),
    qy: reader.f32(),
    qz: reader.f32(),
    qw: reader.f32(),
    vx: reader.f32(),
    vy: reader.f32(),
    vz: reader.f32(),
    wx: reader.f32(),
    wy: reader.f32(),
    wz: reader.f32(),
    steer: reader.f32(),
    susp: [reader.f32(), reader.f32(), reader.f32(), reader.f32()],
    flags: reader.u8(),
  };
  const problem = vehicleStateProblem(state);
  if (problem) throw new ProtocolError(`Ungültiger Fahrzeugzustand: ${problem}`);
  return state;
}
