/**
 * Gemeinsame Protokoll-Konstanten für Client und Server.
 * Hier stehen bewusst keine geheimen Werte (Anti-Cheat-Schwellen liegen nur im Server).
 */

/** Wird bei jeder inkompatiblen Änderung am Nachrichtenformat erhöht. */
export const PROTOCOL_VERSION = 1;

/** Simulationsrate des Servers und der Client-Prediction. */
export const TICK_RATE = 30;
export const TICK_DT = 1 / TICK_RATE;
export const TICK_MS = 1000 / TICK_RATE;

/** Snapshots pro Sekunde an jeden Client. */
export const SNAPSHOT_RATE = 20;

export const MAX_TICKET_BYTES = 1024;
export const MAX_NAME_CHARS = 32;
export const MAX_SNAPSHOT_ENTITIES = 255;

/** Größte erlaubte Client-Nachricht (Hello: Opcode + Version + Längenfeld + Ticket). */
export const MAX_CLIENT_MESSAGE_BYTES = 1 + 2 + 2 + MAX_TICKET_BYTES;

/** Tasten-Bitmaske in Eingabe-Frames. Unbekannte Bits sind ein Protokollfehler. */
export const Button = {
  Jump: 1,
  Sprint: 2,
} as const;
export const BUTTON_MASK = Button.Jump | Button.Sprint;

/** Bewegungsachsen sind int8 im Bereich -127..127 (-128 ist ungültig). */
export const MOVE_AXIS_MAX = 127;

/** Winkel: 65536 Einheiten = 360° (Yaw als uint16, Pitch als int16). */
export const ANGLE_UNITS_PER_TURN = 65536;
/** Pitch-Grenze ±88°. */
export const PITCH_LIMIT = 16019;

/** Zustands-Flags der Spielfigur. */
export const StateFlag = {
  Grounded: 1,
  JumpHeld: 2,
} as const;
export const STATE_FLAG_MASK = StateFlag.Grounded | StateFlag.JumpHeld;

/** Wert von SnapshotMessage.lead, solange der Server noch keine Eingabe des Clients kennt. */
export const LEAD_UNKNOWN = -128;
export const LEAD_MAX = 127;
export const LEAD_MIN = -127;

/** Gründe, aus denen der Server eine Verbindung beendet. */
export const KickReason = {
  ProtocolError: 1,
  BadVersion: 2,
  AuthFailed: 3,
  ServerFull: 4,
  Replaced: 5,
  Timeout: 6,
  Violation: 7,
  Shutdown: 8,
} as const;
export type KickReason = (typeof KickReason)[keyof typeof KickReason];

const KICK_REASON_VALUES: ReadonlySet<number> = new Set(Object.values(KickReason));
export function isKickReason(value: number): value is KickReason {
  return KICK_REASON_VALUES.has(value);
}
