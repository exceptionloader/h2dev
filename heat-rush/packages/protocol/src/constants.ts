/**
 * Gemeinsame Protokoll-Konstanten für Client und Server.
 * Hier stehen bewusst keine geheimen Werte (Anti-Cheat-Schwellen liegen nur im Server).
 */

/** Wird bei jeder inkompatiblen Änderung am Nachrichtenformat erhöht. */
export const PROTOCOL_VERSION = 2;

/** Simulationsrate des Servers und der Client-Prediction. */
export const TICK_RATE = 30;
export const TICK_DT = 1 / TICK_RATE;
export const TICK_MS = 1000 / TICK_RATE;

/**
 * Snapshots pro Sekunde an jeden Client: einer pro Tick. Ein Takt, der die Tickrate nicht
 * teilt (z. B. 20 bei 30 Ticks), ergäbe abwechselnd 33 und 67 ms Abstand.
 */
export const SNAPSHOT_RATE = TICK_RATE;

/**
 * Größtes Sitzungs-Ticket in Bytes. Ein echtes Ticket mit allen Angaben in voller Länge braucht
 * gut 600 Bytes. Die Grenze hält die größte Client-Nachricht unter 1.000 Bytes.
 */
export const MAX_TICKET_BYTES = 960;
export const MAX_NAME_CHARS = 32;
export const MAX_SNAPSHOT_ENTITIES = 255;
/** Mehr Ereignisse passen nicht in ein Events-Paket. Der Server sendet höchstens eins pro Tick. */
export const MAX_EVENTS_PER_MESSAGE = 32;

/**
 * Größte erlaubte Client-Nachricht (Hello: Opcode + Version + Gerät + Längenfeld + Ticket).
 * Der Transport lehnt alles Größere ab, bevor es den Decoder erreicht. Muss höchstens 1.000
 * Bytes betragen (1 kB = 1.000 Bytes).
 */
export const MAX_CLIENT_MESSAGE_BYTES = 1 + 2 + 1 + 2 + MAX_TICKET_BYTES;

/** Baut aus einer Konstanten-Tabelle eine Prüfung, ob eine Zahl einer ihrer Werte ist. */
function memberOf<T extends number>(
  table: Readonly<Record<string, T>>,
): (value: number) => value is T {
  const values: ReadonlySet<number> = new Set(Object.values(table));
  return (value): value is T => values.has(value);
}

function maskOf(table: Readonly<Record<string, number>>): number {
  let mask = 0;
  for (const bit of Object.values(table)) mask |= bit;
  return mask;
}

/** Seite eines Spielers. Der Shard liest sie nur aus dem Sitzungs-Ticket. */
export const Faction = {
  Crew: 0,
  Police: 1,
} as const;
export type Faction = (typeof Faction)[keyof typeof Faction];
export const isFaction = memberOf(Faction);

/**
 * Eingabegerät, das der Client beim Anmelden nennt. Nur eine Angabe für die Auswertung
 * (Anti-Cheat, Zielhilfe). Sie gibt dem Client keine Rechte.
 */
export const InputDevice = {
  MouseKeyboard: 1,
  Touch: 2,
  Gamepad: 3,
} as const;
export type InputDevice = (typeof InputDevice)[keyof typeof InputDevice];
export const isInputDevice = memberOf(InputDevice);

/**
 * Tasten-Bitmaske in Eingabe-Frames (uint16). Tasten sind Zustände ("gedrückt"), Flanken
 * erkennt der Server selbst. Unbekannte Bits sind ein Protokollfehler.
 */
export const Button = {
  Jump: 1,
  Sprint: 2,
  Fire: 4,
  Aim: 8,
  Reload: 16,
  Interact: 32,
  Surrender: 64,
  /** Für Fahrzeuge (M5) reserviert und schon gültig. */
  Handbrake: 128,
} as const;
export const BUTTON_MASK = maskOf(Button);

/** Bewegungsachsen sind int8 im Bereich -127..127 (-128 ist ungültig). */
export const MOVE_AXIS_MAX = 127;

/** Winkel: 65536 Einheiten = 360° (Yaw als uint16, Pitch als int16). */
export const ANGLE_UNITS_PER_TURN = 65536;
/** Pitch-Grenze ±88°. */
export const PITCH_LIMIT = 16019;

/** Zahl der Waffen-Slots. Gültige Slots sind 0 bis WEAPON_SLOTS - 1. */
export const WEAPON_SLOTS = 4;

/** viewDelay in Eingabe-Frames zählt in Sechzehntel-Ticks. */
export const VIEW_DELAY_UNITS_PER_TICK = 16;

/** Zustands-Flags der Spielfigur. */
export const StateFlag = {
  Grounded: 1,
  JumpHeld: 2,
} as const;
export const STATE_FLAG_MASK = maskOf(StateFlag);

/** Status einer Spielfigur (SelfState.status und PlayerEntity.status). */
export const PlayerStatus = {
  Alive: 0,
  Dead: 1,
  Stunned: 2,
  Surrendering: 3,
  Surrendered: 4,
  Cuffed: 5,
  Jailed: 6,
} as const;
export type PlayerStatus = (typeof PlayerStatus)[keyof typeof PlayerStatus];
export const isPlayerStatus = memberOf(PlayerStatus);

/** Flags im eigenen Zustand (SelfState.flags). */
export const SelfFlag = {
  /** Spawn-Schutz */
  Protected: 1,
  Reloading: 2,
} as const;
export const SELF_FLAG_MASK = maskOf(SelfFlag);

/** Höchste Fahndungsstufe. Der Client bekommt Heat nur als ganze Stufe 0 bis MAX_HEAT. */
export const MAX_HEAT = 5;

/** Flags, die andere von einer Spielfigur sehen (PlayerEntity.flags). */
export const EntityFlag = {
  Grounded: 1,
  Aiming: 2,
} as const;
export const ENTITY_FLAG_MASK = maskOf(EntityFlag);

/** PlayerEntity.pitch: ±ENTITY_PITCH_MAX Schritte stehen für ±PITCH_LIMIT (-128 ist ungültig). */
export const ENTITY_PITCH_MAX = 127;

/** Blick vertikal (int16, ±PITCH_LIMIT) -> PlayerEntity.pitch (int8, ±ENTITY_PITCH_MAX). */
export function packEntityPitch(pitch: number): number {
  const clamped = Math.max(-PITCH_LIMIT, Math.min(PITCH_LIMIT, pitch));
  // "+ 0" macht aus -0 eine 0.
  return Math.round((clamped * ENTITY_PITCH_MAX) / PITCH_LIMIT) + 0;
}

/** PlayerEntity.pitch (int8) -> Blick vertikal in Protokoll-Einheiten (int16). */
export function unpackEntityPitch(value: number): number {
  const clamped = Math.max(-ENTITY_PITCH_MAX, Math.min(ENTITY_PITCH_MAX, value));
  return Math.round((clamped * PITCH_LIMIT) / ENTITY_PITCH_MAX) + 0;
}

/**
 * PlayerEntity.look: was man einer Figur ansieht. Untere 3 Bit = sichtbarer Waffen-Slot,
 * Bit 7 = Seite (0 Crew, 1 Polizei). Die übrigen Bits sind reserviert und müssen 0 sein.
 */
export const LOOK_SLOT_MASK = 0x07;
export const LOOK_POLICE_BIT = 0x80;

export function packLook(slot: number, faction: Faction): number {
  if (!Number.isInteger(slot) || slot < 0 || slot >= WEAPON_SLOTS) {
    throw new RangeError(`Ungültiger Waffen-Slot ${slot}`);
  }
  return slot | (faction === Faction.Police ? LOOK_POLICE_BIT : 0);
}

export function unpackLook(look: number): { slot: number; faction: Faction } {
  return {
    slot: look & LOOK_SLOT_MASK,
    faction: (look & LOOK_POLICE_BIT) !== 0 ? Faction.Police : Faction.Crew,
  };
}

export function isValidLook(look: number): boolean {
  return (
    (look & ~(LOOK_SLOT_MASK | LOOK_POLICE_BIT)) === 0 && (look & LOOK_SLOT_MASK) < WEAPON_SLOTS
  );
}

/** Feste Liste der Aktionen. Unbekannte Werte sind ein Protokollfehler. */
export const ActionKind = {
  /** Nach Ablauf der Wartezeit sofort wieder einsteigen. */
  Respawn: 1,
} as const;
export type ActionKind = (typeof ActionKind)[keyof typeof ActionKind];
export const isActionKind = memberOf(ActionKind);

/** ActionResult.code bei Erfolg. Jeder andere Wert ist ein Fehlercode aus ActionError. */
export const ACTION_OK = 0;

/** Warum der Server eine Aktion abgelehnt hat. */
export const ActionError = {
  /** Die Aktion gibt es im Protokoll, aber dieser Server verarbeitet sie (noch) nicht. */
  Unsupported: 1,
  /** Im aktuellen Zustand der Figur nicht erlaubt (z. B. Respawn, obwohl sie lebt). */
  InvalidState: 2,
  /** Eine Wartezeit läuft noch. */
  TooEarly: 3,
} as const;
export type ActionError = (typeof ActionError)[keyof typeof ActionError];
export type ActionCode = typeof ACTION_OK | ActionError;
const isActionError = memberOf(ActionError);
export function isActionCode(value: number): value is ActionCode {
  return value === ACTION_OK || isActionError(value);
}

/** Erstes Byte jedes Ereignisses im Events-Paket. */
export const EventType = {
  Shot: 1,
  HitConfirm: 2,
  Damage: 3,
  Died: 4,
  Arrested: 5,
  Stunned: 6,
} as const;
export type EventType = (typeof EventType)[keyof typeof EventType];

/** Trefferzone einer Figur. */
export const HitZone = {
  Head: 1,
  Torso: 2,
  Legs: 3,
} as const;
export type HitZone = (typeof HitZone)[keyof typeof HitZone];
export const isHitZone = memberOf(HitZone);

/** Worin ein Schuss endet (ShotEvent.impact). */
export const ShotImpact = {
  None: 0,
  World: 1,
  Character: 2,
} as const;
export type ShotImpact = (typeof ShotImpact)[keyof typeof ShotImpact];
export const isShotImpact = memberOf(ShotImpact);

/** Wie eine Verhaftung zustande kam (ArrestedEvent.kind). */
export const ArrestKind = {
  Surrender: 1,
  Taser: 2,
} as const;
export type ArrestKind = (typeof ArrestKind)[keyof typeof ArrestKind];
export const isArrestKind = memberOf(ArrestKind);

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
export const isKickReason = memberOf(KickReason);
