import { ANGLE_UNITS_PER_TURN, MOVE_AXIS_MAX, PITCH_LIMIT } from '@heatrush/protocol';

const TWO_PI = Math.PI * 2;

/** Bogenmaß -> Protokoll-Yaw (uint16). */
export function quantizeYaw(radians: number): number {
  const turns = radians / TWO_PI;
  const wrapped = turns - Math.floor(turns);
  return Math.round(wrapped * ANGLE_UNITS_PER_TURN) & 0xffff;
}

/** Bogenmaß -> Protokoll-Pitch (int16), begrenzt auf ±PITCH_LIMIT. */
export function quantizePitch(radians: number): number {
  const units = Math.round((radians / TWO_PI) * ANGLE_UNITS_PER_TURN);
  return Math.max(-PITCH_LIMIT, Math.min(PITCH_LIMIT, units));
}

/** Achse -1..1 -> int8 -127..127. */
export function quantizeAxis(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return Math.round(Math.max(-1, Math.min(1, value)) * MOVE_AXIS_MAX);
}

export function yawToRadians(yaw: number): number {
  return (yaw / ANGLE_UNITS_PER_TURN) * TWO_PI;
}

export function pitchToRadians(pitch: number): number {
  return (pitch / ANGLE_UNITS_PER_TURN) * TWO_PI;
}
