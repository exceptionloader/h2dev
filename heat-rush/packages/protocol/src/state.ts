import { ProtocolError, type ByteReader, type ByteWriter } from './codec';
import { STATE_FLAG_MASK } from './constants';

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
