/**
 * Gemeinsame Protokoll-Konstanten für Client und Server.
 * Hier stehen bewusst keine geheimen Werte (Anti-Cheat-Schwellen liegen nur im Server).
 */

/** Wird bei jeder inkompatiblen Änderung am Nachrichtenformat erhöht. */
export const PROTOCOL_VERSION = 5;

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
/** Jeder Abschnitt eines Snapshots zählt seine Einträge in einem Byte. */
export const MAX_SNAPSHOT_ENTITIES = 255;
/** Mehr Ereignisse passen nicht in ein Events-Paket. Der Server sendet höchstens eins pro Tick. */
export const MAX_EVENTS_PER_MESSAGE = 32;
/**
 * Snapshot und Events-Paket eines Ticks haben zusammen höchstens so viele Bytes (Prompt
 * Kapitel 9). Ein einzelner Snapshot darüber ist im Decoder ein Fehler.
 */
export const MAX_SNAPSHOT_BYTES = 1000;
/** Größtes Events-Paket in Bytes (mit Kopf). Was nicht hineinpasst, verfällt im Server gezählt. */
export const MAX_EVENTS_BYTES = 320;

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
  /**
   * Seit M5: Handbremse, nur als Fahrer wirksam. Der Client meldet nie, dass er fährt: Der Server
   * deutet jede Taste nach seinem eigenen Zustand (docs/design/M5.md 2.2).
   */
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

/** Status einer Spielfigur (SelfState.status, EntityRecord.status und TeamMarker.status). */
export const PlayerStatus = {
  Alive: 0,
  Dead: 1,
  Stunned: 2,
  Surrendering: 3,
  Surrendered: 4,
  Cuffed: 5,
  Jailed: 6,
  /**
   * Seit M4: Die Figur hat extrahiert und steht nicht in der Welt. statusTicks zählt bis zum
   * erlaubten Wiedereinstieg. Nur im eigenen Zustand und in Team-Markern, nie im EntityRecord.
   */
  Extracted: 7,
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

/**
 * Was man einer fremden Figur ansieht, als Flags (RemoteEntity.flags im Client, EntityView.flags
 * im Server). Auf der Leitung stehen sie im Pose-Byte (siehe packPose).
 */
export const EntityFlag = {
  Grounded: 1,
  Aiming: 2,
} as const;
export const ENTITY_FLAG_MASK = maskOf(EntityFlag);

// ---------------------------------------------------------------------------
// IDs auf der Leitung (uint16, docs/design/M3.md 2.1)
// ---------------------------------------------------------------------------

/**
 * In Ereignissen: die eigene Figur des Empfängers. In Input.target, SelfState.activityTarget und
 * SelfState.hideSpot: nichts. Die Shard-ID eines Spielers verlässt den Server nur in seinem
 * eigenen Welcome.
 */
export const ID_NONE = 0;
export const ID_SELF = 0;
/** Mitglieder des eigenen Teams haben feste Plätze 1 bis 15, für die ganze Sitzung. */
export const TEAM_SLOT_MIN = 1;
export const TEAM_SLOT_MAX = 15;
/**
 * Handle einer fremden Entität: pro Betrachter zufällig, gilt nur, solange sie übertragen wird
 * (und kurz danach). Zwei Betrachter haben für dieselbe Figur verschiedene Handles.
 */
export const HANDLE_MIN = 256;
export const HANDLE_MAX = 49151;
/** Welt-Objekte haben feste IDs. Pro Art höchstens OBJECTS_PER_KIND. */
export const DOOR_ID_BASE = 0xc000;
export const HIDE_SPOT_ID_BASE = 0xd000;
export const CONTAINER_ID_BASE = 0xe000;
export const OBJECTS_PER_KIND = 4096;
/**
 * Seit M4 (docs/design/M4.md 2.1): Delikt-Ziele, Kameras und Taschen mit je 1.024 festen
 * Plätzen, dazu genau ein Hubschrauber. Taschen-IDs vergibt der Server zufällig: Eine laufende
 * Nummer verriete, wie viele Taschen es gibt. Ab 0xFC01 ist alles reserviert und ein Fehler.
 */
export const CRIME_TARGET_ID_BASE = 0xf000;
export const CAMERA_ID_BASE = 0xf400;
export const BAG_ID_BASE = 0xf800;
export const HELICOPTER_ID = 0xfc00;
export const M4_OBJECTS_PER_KIND = 1024;
/**
 * Seit M5 (docs/design/M5.md 2.1): Garagen haben feste IDs 0xFC10..0xFC7F, Nagelgurte zufällige
 * aus 0xFD00..0xFDFF (wie Taschen: eine laufende Nummer verriete ihre Zahl). Fahrzeuge und NPCs
 * haben nur Handles wie fremde Figuren, auch das eigene Fahrzeug. Der Rest ab 0xFC01 bleibt ein
 * Fehler.
 */
export const GARAGE_ID_BASE = 0xfc10;
export const GARAGE_ID_COUNT = 0x70;
export const SPIKE_ID_BASE = 0xfd00;
export const SPIKE_ID_COUNT = 0x100;
/** Stellen für Straßensperren: siteId 1..SITE_ID_MAX, nur in Self.Police und in der Aktion Roadblock. */
export const SITE_ID_MAX = 1023;

export function isTeamSlot(id: number): boolean {
  return Number.isInteger(id) && id >= TEAM_SLOT_MIN && id <= TEAM_SLOT_MAX;
}

export function isHandle(id: number): boolean {
  return Number.isInteger(id) && id >= HANDLE_MIN && id <= HANDLE_MAX;
}

/** Eine Entität im Snapshot: Team-Platz oder Handle. */
export function isEntityId(id: number): boolean {
  return isTeamSlot(id) || isHandle(id);
}

export function isDoorId(id: number): boolean {
  return Number.isInteger(id) && id >= DOOR_ID_BASE && id < DOOR_ID_BASE + OBJECTS_PER_KIND;
}

export function isHideSpotId(id: number): boolean {
  return (
    Number.isInteger(id) && id >= HIDE_SPOT_ID_BASE && id < HIDE_SPOT_ID_BASE + OBJECTS_PER_KIND
  );
}

export function isContainerId(id: number): boolean {
  return (
    Number.isInteger(id) && id >= CONTAINER_ID_BASE && id < CONTAINER_ID_BASE + OBJECTS_PER_KIND
  );
}

function inBlock(id: number, base: number, size: number): boolean {
  return Number.isInteger(id) && id >= base && id < base + size;
}

export function isCrimeTargetId(id: number): boolean {
  return inBlock(id, CRIME_TARGET_ID_BASE, M4_OBJECTS_PER_KIND);
}

export function isCameraId(id: number): boolean {
  return inBlock(id, CAMERA_ID_BASE, M4_OBJECTS_PER_KIND);
}

export function isBagId(id: number): boolean {
  return inBlock(id, BAG_ID_BASE, M4_OBJECTS_PER_KIND);
}

export function isHelicopterId(id: number): boolean {
  return id === HELICOPTER_ID;
}

export function isGarageId(id: number): boolean {
  return inBlock(id, GARAGE_ID_BASE, GARAGE_ID_COUNT);
}

export function isSpikeId(id: number): boolean {
  return inBlock(id, SPIKE_ID_BASE, SPIKE_ID_COUNT);
}

export function isObjectId(id: number): boolean {
  return (
    isDoorId(id) ||
    isHideSpotId(id) ||
    isContainerId(id) ||
    isCrimeTargetId(id) ||
    isCameraId(id) ||
    isBagId(id) ||
    isHelicopterId(id) ||
    isGarageId(id) ||
    isSpikeId(id)
  );
}

/**
 * Objekte, die verschwinden können (Taschen, Hubschrauber, seit M5 Nagelgurte), stehen dann im
 * Abschnitt Removed neben den Entitäten. Fahrzeuge und NPCs haben Handles und sind damit schon
 * enthalten. Feste Objekte (Türen, Container, Delikt-Ziele, Kameras, Garagen) verschwinden nie.
 */
export function isRemovableId(id: number): boolean {
  return isEntityId(id) || isBagId(id) || isHelicopterId(id) || isSpikeId(id);
}

/**
 * Gültige Form von Input.target: nichts, eine Entität (seit M5 auch Fahrzeug oder NPC über ihr
 * Handle) oder ein Welt-Objekt, mit dem man etwas tun kann (Tür, Versteck, Container, seit M4
 * Delikt-Ziel und Tasche, seit M5 Garage und Nagelgurt). Kameras und der Hubschrauber sind nie
 * ein Ziel, 16 bis 255 und der Rest ab 0xFC01 ist reserviert: Das ist ein Protokollfehler. Ob das
 * Ziel dem Client je übertragen wurde, entscheidet allein der Server.
 */
export function isTargetId(id: number): boolean {
  return (
    id === ID_NONE ||
    isEntityId(id) ||
    isDoorId(id) ||
    isHideSpotId(id) ||
    isContainerId(id) ||
    isCrimeTargetId(id) ||
    isBagId(id) ||
    isGarageId(id) ||
    isSpikeId(id)
  );
}

// ---------------------------------------------------------------------------
// Snapshot (docs/design/M3.md 2.3)
// ---------------------------------------------------------------------------

/** Positionen fremder Entitäten stehen in 1/POS_UNIT Metern (1,6 cm). */
export const POS_UNIT = 64;
const I24_MIN = -0x800000;
const I24_MAX = 0x7fffff;

/** Meter -> Leitungs-Einheiten, begrenzt auf den Bereich von i24. */
export function quantizePos(meters: number): number {
  if (!Number.isFinite(meters)) return 0;
  // "+ 0" macht aus -0 eine 0.
  return Math.max(I24_MIN, Math.min(I24_MAX, Math.round(meters * POS_UNIT))) + 0;
}

export function dequantizePos(units: number): number {
  return units / POS_UNIT;
}

/** Team-Marker stehen in halben Metern (int16). */
export const TEAM_MARKER_UNIT = 2;

export function quantizeMarker(meters: number): number {
  if (!Number.isFinite(meters)) return 0;
  return Math.max(-0x8000, Math.min(0x7fff, Math.round(meters * TEAM_MARKER_UNIT))) + 0;
}

export function dequantizeMarker(units: number): number {
  return units / TEAM_MARKER_UNIT;
}

/** Blickrichtung horizontal einer fremden Entität: 256 Schritte (1,4°). */
export function packYaw8(yaw: number): number {
  return ((yaw + 128) >> 8) & 0xff;
}

export function unpackYaw8(value: number): number {
  return (value & 0xff) << 8;
}

/** Felder des eigenen Zustands (SnapshotMessage.selfMask). Bit gesetzt = Feld folgt. */
export const SelfField = {
  State: 1,
  Health: 2,
  Status: 4,
  Heat: 8,
  Weapon: 16,
  Burst: 32,
  Flags: 64,
  Activity: 128,
  Hide: 256,
  /** Seit M4: getragene Beute (Anzahl, Gewicht, Volumen, Wert, Flags). */
  Carry: 512,
  /** Seit M4: eigene Extraction und die bekannten aktiven Punkte. */
  Extract: 1024,
  /** Seit M4: Ladungen des Brecheisens. */
  Gear: 2048,
  /** Seit M5: Sitz in einem Fahrzeug (Handle, Sitz, Modell, Flags). */
  Seat: 4096,
  /** Seit M5, nur als Fahrer: voller Fahrzeugzustand, Schaden und platte Reifen. */
  Drive: 8192,
  /** Seit M5, nur Polizei: Nagelgurte, Sperre, Abklingzeiten und die Stellen für Sperren. */
  Police: 16384,
} as const;
/** Bit 15 bleibt frei und ist ein Fehler. */
export const SELF_FIELD_MASK = maskOf(SelfField);

/** Abschnitte eines Snapshots, in dieser Reihenfolge. */
export const SnapshotSection = {
  Removed: 1,
  Entities: 2,
  Objects: 4,
  Team: 8,
  /** Seit M5: Fahrzeuge (VehicleRecord). */
  Vehicles: 16,
} as const;
export const SNAPSHOT_SECTION_MASK = maskOf(SnapshotSection);

/** Felder eines EntityRecord (EntityRecord.mask). Full steht immer allein. */
export const EntityField = {
  Full: 1,
  Pos8: 2,
  Pos16: 4,
  Yaw: 8,
  Pose: 16,
  Status: 32,
  Look: 64,
  Activity: 128,
} as const;

/**
 * Art einer Entität. Seit M5 ist Npc (ein Passant) gültig. Fahrzeuge haben einen eigenen
 * Abschnitt (VehicleRecord): Vehicle bleibt im EntityRecord ein Fehler (docs/design/M5.md 10.1).
 */
export const EntityKind = {
  Character: 1,
  Vehicle: 2,
  Npc: 3,
} as const;
export type EntityKind = (typeof EntityKind)[keyof typeof EntityKind];
export function isEntityKind(value: number): boolean {
  return value === EntityKind.Character || value === EntityKind.Npc;
}

/**
 * Status, den eine fremde Entität haben kann: alles außer Jailed und Extracted. Wer in der Zelle
 * sitzt oder extrahiert hat, steht nicht in der Welt und wird nicht übertragen (Prompt 8.4).
 */
export function isEntityStatus(value: number): value is PlayerStatus {
  return isPlayerStatus(value) && value !== PlayerStatus.Jailed && value !== PlayerStatus.Extracted;
}

/** Übertragungsstufe einer Entität: 30, 15, 10 oder 5 Aktualisierungen pro Sekunde. */
export const TIER_COUNT = 4;
/** Passanten (EntityKind.Npc) gehen nur mit Stufe 2 oder 3 hinaus (Prompt Kapitel 9). */
export const NPC_MIN_TIER = 2;
export const TIER_INTERVAL_TICKS: readonly number[] = Object.freeze([1, 2, 3, 6]);

const POSE_PITCH_MASK = 0x0f;
const POSE_GROUNDED = 0x10;
const POSE_AIMING = 0x20;
const POSE_TIER_SHIFT = 6;
/** Der Blick vertikal hat 16 Stufen: 8 nach unten, die Mitte (genau 0) und 7 nach oben. */
const POSE_PITCH_ZERO = 8;
const POSE_PITCH_UP = 7;

export interface Pose {
  /** Blick vertikal in Protokoll-Einheiten (int16, ±PITCH_LIMIT), auf 16 Stufen gerundet. */
  pitch: number;
  /** Bitmaske aus EntityFlag. */
  flags: number;
  /** Übertragungsstufe 0 bis 3. Der Client wählt damit die Interpolationszeit. */
  tier: number;
}

/**
 * Pose-Byte einer fremden Entität: Bits 0..3 Blick vertikal, Bit 4 am Boden, Bit 5 zielt,
 * Bits 6..7 Übertragungsstufe. Bewusst grob: Wer eine Figur sieht, soll nicht ablesen können,
 * ob sie genau auf ihn zielt.
 */
export function packPose(pitch: number, flags: number, tier: number): number {
  if (!Number.isInteger(tier) || tier < 0 || tier >= TIER_COUNT) {
    throw new RangeError(`Ungültige Übertragungsstufe ${tier}`);
  }
  const clamped = Math.max(-PITCH_LIMIT, Math.min(PITCH_LIMIT, pitch));
  const step =
    clamped < 0
      ? Math.round((clamped * POSE_PITCH_ZERO) / PITCH_LIMIT)
      : Math.round((clamped * POSE_PITCH_UP) / PITCH_LIMIT);
  return (
    (step + POSE_PITCH_ZERO) |
    ((flags & EntityFlag.Grounded) !== 0 ? POSE_GROUNDED : 0) |
    ((flags & EntityFlag.Aiming) !== 0 ? POSE_AIMING : 0) |
    (tier << POSE_TIER_SHIFT)
  );
}

export function unpackPose(pose: number): Pose {
  const step = (pose & POSE_PITCH_MASK) - POSE_PITCH_ZERO;
  const pitch =
    step < 0
      ? Math.round((step * PITCH_LIMIT) / POSE_PITCH_ZERO)
      : Math.round((step * PITCH_LIMIT) / POSE_PITCH_UP);
  return {
    // "+ 0" macht aus -0 eine 0.
    pitch: pitch + 0,
    flags:
      ((pose & POSE_GROUNDED) !== 0 ? EntityFlag.Grounded : 0) |
      ((pose & POSE_AIMING) !== 0 ? EntityFlag.Aiming : 0),
    tier: (pose >> POSE_TIER_SHIFT) & 0x03,
  };
}

/** Getragene Beute, wie man sie einer Figur ansieht (seit M4, lootTier in packages/sim). */
export const LootTier = {
  None: 0,
  Bag: 1,
  Crate: 2,
} as const;
export type LootTier = (typeof LootTier)[keyof typeof LootTier];

/** Übertragungsstufe aus einem Pose-Byte, ohne den Rest zu entpacken. */
export function poseTier(pose: number): number {
  return (pose >> POSE_TIER_SHIFT) & 0x03;
}

/** Höchste Waffen-Nummer im Aussehen (WeaponId aus packages/sim, 0 = keine Waffe in der Hand). */
export const LOOK_WEAPON_MAX = 5;
/** Outfits 0 bis 31 gehören der Crew, 32 bis 63 sind Uniformen der Polizei. */
export const OUTFIT_COUNT = 64;
export const POLICE_OUTFIT_MIN = 32;

const LOOK_WEAPON_MASK = 0x0007;
const LOOK_OUTFIT_SHIFT = 3;
const LOOK_OUTFIT_MASK = 0x3f;
const LOOK_LOOT_SHIFT = 9;
const LOOK_LOOT_MASK = 0x03;
const LOOK_HOT_BIT = 0x0800;
const LOOK_HEAT_SHIFT = 12;
const LOOK_HEAT_MASK = 0x07;
const LOOK_RESERVED = 0x8000;

export interface Look {
  /** Waffe in der Hand: 0 keine, sonst WeaponId 1 bis LOOK_WEAPON_MAX. */
  weapon: number;
  /** Outfit 0 bis 63. Die Seite ist kein Datenfeld: Polizei erkennt man an der Uniform. */
  outfit: number;
  loot: LootTier;
  /** Trägt heiße Ware (ab M4). */
  hot: boolean;
  /** Fahndungsstufe. Nur Polizisten bekommen sie, alle anderen Betrachter 0. */
  heat: number;
}

/**
 * EntityRecord.look (uint16): was man einer Figur ansieht. Bits 0..2 Waffe, 3..8 Outfit,
 * 9..10 Beute, 11 heiße Ware, 12..14 Heat, 15 muss 0 sein.
 */
export function packLook(look: Look): number {
  const { weapon, outfit, loot, heat } = look;
  if (!Number.isInteger(weapon) || weapon < 0 || weapon > LOOK_WEAPON_MAX) {
    throw new RangeError(`Ungültige Waffe ${weapon}`);
  }
  if (!Number.isInteger(outfit) || outfit < 0 || outfit >= OUTFIT_COUNT) {
    throw new RangeError(`Ungültiges Outfit ${outfit}`);
  }
  if (loot !== LootTier.None && loot !== LootTier.Bag && loot !== LootTier.Crate) {
    throw new RangeError(`Ungültige Beute-Stufe ${String(loot)}`);
  }
  if (!Number.isInteger(heat) || heat < 0 || heat > MAX_HEAT) {
    throw new RangeError(`Ungültige Heat ${heat}`);
  }
  return (
    weapon |
    (outfit << LOOK_OUTFIT_SHIFT) |
    (loot << LOOK_LOOT_SHIFT) |
    (look.hot ? LOOK_HOT_BIT : 0) |
    (heat << LOOK_HEAT_SHIFT)
  );
}

export function unpackLook(look: number): Look {
  return {
    weapon: look & LOOK_WEAPON_MASK,
    outfit: (look >> LOOK_OUTFIT_SHIFT) & LOOK_OUTFIT_MASK,
    loot: ((look >> LOOK_LOOT_SHIFT) & LOOK_LOOT_MASK) as LootTier,
    hot: (look & LOOK_HOT_BIT) !== 0,
    heat: (look >> LOOK_HEAT_SHIFT) & LOOK_HEAT_MASK,
  };
}

export function isValidLook(look: number): boolean {
  return (
    Number.isInteger(look) &&
    look >= 0 &&
    (look & LOOK_RESERVED) === 0 &&
    (look & LOOK_WEAPON_MASK) <= LOOK_WEAPON_MAX &&
    ((look >> LOOK_LOOT_SHIFT) & LOOK_LOOT_MASK) <= LootTier.Crate &&
    ((look >> LOOK_HEAT_SHIFT) & LOOK_HEAT_MASK) <= MAX_HEAT
  );
}

/**
 * Aussehen eines Passanten (EntityKind.Npc): nur das Outfit, keine Waffe, keine Beute, keine
 * Heat (docs/design/M5.md 2.3).
 */
export function isNpcLook(look: number): boolean {
  return isValidLook(look) && (look & ~(LOOK_OUTFIT_MASK << LOOK_OUTFIT_SHIFT)) === 0;
}

/** true: Dieses Outfit ist eine Uniform der Polizei. */
export function isPoliceOutfit(outfit: number): boolean {
  return outfit >= POLICE_OUTFIT_MIN && outfit < OUTFIT_COUNT;
}

/** Was eine Figur gerade sichtbar tut (EntityRecord.activity und SelfState.activity). */
export const Activity = {
  None: 0,
  Reload: 1,
  Cuff: 2,
  Open: 3,
  LeaveHide: 4,
  /** Seit M4: Delikt-Ziel aufbrechen. */
  Break: 5,
  /** Seit M4: ein Stück Beute nehmen. */
  Take: 6,
  /** Seit M4: Tasche aufheben oder sicherstellen. */
  Bag: 7,
  /** Seit M4: Kleidung wechseln. */
  Outfit: 8,
  /** Seit M4: Extraction. Fremde bekommen sie nie (docs/design/M4.md 2.4), nur das eigene Team. */
  Extract: 9,
  /**
   * Seit M5: sitzt in einem Fahrzeug. left ist hier der Sitz 0..3, der Datensatz trägt keine
   * Pos-Deltas: Der Client hängt die Figur an den Sitz aus VehicleRecord.seats.
   */
  InVehicle: 10,
  /** Seit M5: schließt ein Fahrzeug kurz. */
  Hotwire: 11,
  /** Seit M5: Taschendiebstahl. */
  Pickpocket: 12,
  /** Seit M5: legt einen Nagelgurt. */
  SpikeStrip: 13,
  /** Seit M5, nur Passanten (EntityKind.Npc): flieht. */
  Flee: 14,
} as const;
export type Activity = (typeof Activity)[keyof typeof Activity];
export const isActivity = memberOf(Activity);

/** Sitze eines Fahrzeugs: 0 ist der Fahrer, 1 bis 3 Mitfahrer. */
export const VEHICLE_SEATS = 4;

/** Restzeit einer Aktivität auf der Leitung: Zehntelsekunden in einem Byte. */
export const ACTIVITY_LEFT_UNITS_PER_SECOND = 10;

/** Ticks -> Restzeit in 0,1 s (aufgerundet, höchstens 255). */
export function packActivityLeft(ticks: number): number {
  if (!(ticks > 0)) return 0;
  return Math.min(0xff, Math.ceil((ticks * ACTIVITY_LEFT_UNITS_PER_SECOND) / TICK_RATE));
}

/** Eigenes Versteck (SelfState.hidePhase). */
export const HidePhase = {
  None: 0,
  Hidden: 1,
  Leaving: 2,
} as const;
export type HidePhase = (typeof HidePhase)[keyof typeof HidePhase];
export const isHidePhase = memberOf(HidePhase);

/** Art eines Welt-Objekts im Snapshot. Verstecke haben bewusst keinen Datensatz. */
export const ObjectKind = {
  Door: 1,
  Container: 2,
  /** Seit M4: Kiosk-Kasse, Tankstellen-Kasse, Geldautomat. */
  CrimeTarget: 3,
  Camera: 4,
  /** Seit M4: abgelegte Beute. Verschwindet über den Abschnitt Removed. */
  Bag: 5,
  /** Seit M4: der Hubschrauber-Spotter. Verschwindet über den Abschnitt Removed. */
  Helicopter: 6,
  /** Seit M5: ein Nagelgurt. Verschwindet über den Abschnitt Removed. */
  SpikeStrip: 7,
  /** Seit M5: eine Garage (Fahrzeug rufen). */
  Garage: 8,
} as const;
export type ObjectKind = (typeof ObjectKind)[keyof typeof ObjectKind];

/** ObjectRecord.state: Tür 0 zu und 1 offen, Container 0 zu und 1 geöffnet. */
export const ObjectState = {
  Closed: 0,
  Open: 1,
} as const;
export type ObjectState = (typeof ObjectState)[keyof typeof ObjectState];
export const isObjectState = memberOf(ObjectState);

/** Art eines Delikt-Ziels (CrimeTargetRecord.targetType, CRIME_TARGET_TYPES in packages/content). */
export const CrimeTargetType = {
  Kiosk: 1,
  GasStation: 2,
  Atm: 3,
} as const;
export type CrimeTargetType = (typeof CrimeTargetType)[keyof typeof CrimeTargetType];
export const isCrimeTargetType = memberOf(CrimeTargetType);

/** Zustand eines Delikt-Ziels in CrimeTargetRecord.state, Bits 0..1. */
export const CrimeTargetPhase = {
  Ready: 0,
  Breaking: 1,
  Open: 2,
  Empty: 3,
} as const;
export type CrimeTargetPhase = (typeof CrimeTargetPhase)[keyof typeof CrimeTargetPhase];
/** CrimeTargetRecord.state Bit 2: Der Alarm läuft (hörbar und sichtbar, der stille nie). */
export const CRIME_TARGET_ALARM = 4;
const CRIME_TARGET_PHASE_MASK = 0x03;
export const CRIME_TARGET_STATE_MASK = CRIME_TARGET_PHASE_MASK | CRIME_TARGET_ALARM;

export function packCrimeTargetState(phase: CrimeTargetPhase, alarm: boolean): number {
  return (phase & CRIME_TARGET_PHASE_MASK) | (alarm ? CRIME_TARGET_ALARM : 0);
}

export function unpackCrimeTargetState(state: number): { phase: CrimeTargetPhase; alarm: boolean } {
  return {
    phase: (state & CRIME_TARGET_PHASE_MASK) as CrimeTargetPhase,
    alarm: (state & CRIME_TARGET_ALARM) !== 0,
  };
}

/** BagRecord.state Bit 0: Dieser Betrachter darf die Tasche aufheben oder sicherstellen. */
export const BAG_STATE_REACHABLE = 1;

/** SpikeStripRecord.state (seit M5): Bit 0 scharf, Bit 1 ausgelöst. */
export const SpikeState = {
  Armed: 1,
  Triggered: 2,
} as const;
export const SPIKE_STATE_MASK = maskOf(SpikeState);

/** GarageRecord.garageType (seit M5): Crew-Garage oder Garage der Polizei. */
export const GarageType = {
  Crew: 1,
  Police: 2,
} as const;
export type GarageType = (typeof GarageType)[keyof typeof GarageType];
export const isGarageType = memberOf(GarageType);

/** Wetter eines Shards (Nachricht Env seit Protokoll 5, Welcome.env bis Protokoll 4). */
export const Weather = {
  Clear: 0,
  Rain: 1,
  Fog: 2,
} as const;
export type Weather = (typeof Weather)[keyof typeof Weather];
export const isWeather = memberOf(Weather);

const ENV_WEATHER_MASK = 0x03;
const ENV_NIGHT_BIT = 0x04;

/**
 * Grober Stand von Wetter und Nacht in einem Byte. Seit Protokoll 5 nicht mehr auf der Leitung
 * (dort steht die Nachricht Env mit Tageszeit und Übergang). Der Server benutzt das Byte weiter
 * im VisFrame für die Sichtbarkeitsberechnung.
 */
export interface Env {
  weather: Weather;
  night: boolean;
}

/** Bits 0..1 Wetter, Bit 2 Nacht, der Rest muss 0 sein. */
export function packEnv(env: Env): number {
  if (!isWeather(env.weather)) throw new RangeError(`Ungültiges Wetter ${String(env.weather)}`);
  return env.weather | (env.night ? ENV_NIGHT_BIT : 0);
}

export function unpackEnv(value: number): Env {
  const weather = value & ENV_WEATHER_MASK;
  return {
    weather: isWeather(weather) ? weather : Weather.Clear,
    night: (value & ENV_NIGHT_BIT) !== 0,
  };
}

export function isValidEnv(value: number): boolean {
  return (
    Number.isInteger(value) &&
    value >= 0 &&
    (value & ~(ENV_WEATHER_MASK | ENV_NIGHT_BIT)) === 0 &&
    isWeather(value & ENV_WEATHER_MASK)
  );
}

/** Art eines Geräuschs (SoundEvent.kind). */
export const SoundKind = {
  Step: 1,
  Shot: 2,
  Taser: 3,
  Door: 4,
  Hide: 5,
  /** Seit M4: Alarm eines Delikt-Ziels, höchstens einer pro Sekunde und Quelle. */
  Alarm: 6,
  /** Seit M4: Hubschrauber, höchstens einer pro Sekunde. */
  Helicopter: 7,
  /** Seit M5: Motor, höchstens 2 pro Sekunde und Quelle. */
  Engine: 8,
  /** Seit M5: Sirene, höchstens 2 pro Sekunde und Quelle. */
  Siren: 9,
  /** Seit M5: Aufprall. */
  Crash: 10,
  /** Seit M5: quietschende Reifen. */
  Tires: 11,
} as const;
export type SoundKind = (typeof SoundKind)[keyof typeof SoundKind];
export const isSoundKind = memberOf(SoundKind);

/** Ein Geräusch nennt seine Richtung nur als einen von 16 Sektoren (22,5°), nie als Koordinate. */
export const SOUND_SECTORS = 16;
/** SoundEvent.range: grobe Entfernung. */
export const SoundRange = {
  Near: 1,
  Mid: 2,
  Far: 3,
} as const;
export type SoundRange = (typeof SoundRange)[keyof typeof SoundRange];
export const isSoundRange = memberOf(SoundRange);
/** SoundEvent.volume: 1 leise bis 3 laut. */
export const SOUND_VOLUME_MAX = 3;

/** Art einer Meldung an Beteiligte (FeedEvent.kind). */
export const FeedKind = {
  Knockout: 1,
  Arrested: 2,
} as const;
export type FeedKind = (typeof FeedKind)[keyof typeof FeedKind];
export const isFeedKind = memberOf(FeedKind);

/** Mehr Einträge zeigt ein geöffneter Container nicht (ContentsEvent). */
export const MAX_CONTENTS_ITEMS = 12;

/**
 * Feste Liste der Aktionen. Unbekannte Werte sind ein Protokollfehler, ebenso a und b außerhalb
 * des Bereichs ihrer Art (checkActionParams). Keine Aktion nennt einen Wert, ein Ergebnis, eine
 * Position oder einen anderen Spieler (docs/design/M4.md 2.2).
 */
export const ActionKind = {
  /** Nach Ablauf der Wartezeit sofort wieder einsteigen, seit M4 auch nach der Extraction. */
  Respawn: 1,
  /** Seit M4: ein Stück aus einem offenen Behälter nehmen. a = Objekt-ID, b = Platz. */
  Take: 2,
  /** Seit M4: die ganze getragene Beute als Tasche ablegen. */
  DropLoot: 3,
  /** Seit M4: Extraction an dem Punkt beginnen, in dessen Zone die Figur steht. a = Punkt. */
  Extract: 4,
  /** Seit M4: Kleidung wechseln (nur Crew). a = Outfit. */
  ChangeOutfit: 5,
  /** Seit M5: ein Fahrzeug an einer Garage bereitstellen. a = Garagen-ID, b = Modell 1..5. */
  CallVehicle: 6,
  /** Seit M5: Sirene und Blaulicht. a = 0 aus, 1 an. */
  Siren: 7,
  /** Seit M5: Straßensperre anfordern. a = siteId 1..SITE_ID_MAX. */
  Roadblock: 8,
  /** Seit M5: Nagelgurt. a = 0 legen, 1 eigenen einsammeln. */
  SpikeStrip: 9,
} as const;
export type ActionKind = (typeof ActionKind)[keyof typeof ActionKind];
export const isActionKind = memberOf(ActionKind);

/** Zahl der Extraction-Punkte einer Runde (Prompt Kapitel 5). Punkte heißen 1 bis 6. */
export const EXTRACTION_POINTS = 6;
/** So viele davon sind pro Runde aktiv und stehen höchstens in Self.Extract. */
export const ACTIVE_EXTRACTION_POINTS = 4;
/** Höchste Zahl getragener Stücke und Plätze eines Behälters (CARRY.maxItems in packages/sim). */
export const MAX_CARRY_ITEMS = 12;

/**
 * Zeitbudget pro Spieler für die Aktionen aus M4 (docs/design/M4.md 2.2): Take so oft pro
 * Sekunde, jede andere neue Aktion (DropLoot, Extract, ChangeOutfit) so oft. Darüber verwirft der
 * Server die Aktion ohne Antwort und zählt rate_limit. client-core bleibt mit Abstand darunter.
 */
export const TAKE_ACTIONS_PER_SECOND = 4;
export const OTHER_ACTIONS_PER_SECOND = 1;
/** Seit M5: jede der Aktionen CallVehicle, Siren, Roadblock und SpikeStrip einzeln so oft pro Sekunde. */
export const VEHICLE_ACTIONS_PER_SECOND = 1;
/** Fahrzeug-Modelle 1..VEHICLE_MODEL_MAX (VEHICLES in packages/sim). Bis 5 kann man rufen. */
export const VEHICLE_MODEL_MAX = 7;
export const CALLABLE_MODEL_MAX = 5;

/**
 * Gültige Parameter einer Aktion. Ein Wert außerhalb ist ein Protokollfehler: So bleibt jedes
 * unbenutzte Feld 0 und kann keine Information schmuggeln.
 */
export function isValidActionParams(kind: ActionKind, a: number, b: number): boolean {
  switch (kind) {
    case ActionKind.Respawn:
    case ActionKind.DropLoot:
      return a === 0 && b === 0;
    case ActionKind.Take:
      return (
        (isContainerId(a) || isCrimeTargetId(a)) &&
        Number.isInteger(b) &&
        b >= 0 &&
        b < MAX_CONTENTS_ITEMS
      );
    case ActionKind.Extract:
      return Number.isInteger(a) && a >= 1 && a <= EXTRACTION_POINTS && b === 0;
    case ActionKind.ChangeOutfit:
      return Number.isInteger(a) && a >= 0 && a < POLICE_OUTFIT_MIN && b === 0;
    case ActionKind.CallVehicle:
      return isGarageId(a) && Number.isInteger(b) && b >= 1 && b <= CALLABLE_MODEL_MAX;
    case ActionKind.Siren:
    case ActionKind.SpikeStrip:
      return (a === 0 || a === 1) && b === 0;
    case ActionKind.Roadblock:
      return Number.isInteger(a) && a >= 1 && a <= SITE_ID_MAX && b === 0;
  }
}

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
  /** Seit M4: Eine Bedingung ist nicht erfüllt. Welche, sagt der Server bewusst nicht. */
  Denied: 4,
  /** Seit M4: Es läuft schon eine Aktion oder Buchung dieses Spielers. */
  Busy: 5,
  /** Seit M4: Die Grenze für getragene Beute ist erreicht. */
  Full: 6,
  /** Seit M4: Das Ledger ist im Rückstau, Wirtschafts-Aktionen beginnen gerade nicht. */
  Unavailable: 7,
  /** Seit M5: Eine Abklingzeit läuft (Garage, Sperre, Nagelgurt). */
  Cooldown: 8,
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
  Sound: 7,
  Contents: 8,
  Feed: 9,
  /** Seit M4: Lagebild eines Einsatzes, nur an zugeteilte Polizisten. */
  Incident: 10,
  /** Seit M4: Gutschrift nach dem Commit, nur an den Empfänger. */
  Payout: 11,
  /** Seit M4: getragene Beute verloren, nur an den früheren Träger. */
  LootLost: 12,
  /** Seit M4: Stand einer Buchung, nur an den Spieler. */
  Booking: 13,
  /** Seit M5: Aufprall eines Fahrzeugs, an die Zeugen dieses Fahrzeugs. */
  Crash: 14,
  /** Seit M5: Schaden am eigenen Fahrzeug, nur an die Insassen. */
  VehicleDamage: 15,
} as const;
export type EventType = (typeof EventType)[keyof typeof EventType];

/** Trefferzone einer Figur. */
export const HitZone = {
  Head: 1,
  Torso: 2,
  Legs: 3,
  /** Seit M5: Karosserie eines übertragenen Fahrzeugs. */
  Body: 4,
  /** Seit M5: Reifen eines übertragenen Fahrzeugs. */
  Tire: 5,
} as const;
export type HitZone = (typeof HitZone)[keyof typeof HitZone];
export const isHitZone = memberOf(HitZone);

/** Worin ein Schuss endet (ShotEvent.impact). */
export const ShotImpact = {
  None: 0,
  World: 1,
  Character: 2,
  /** Seit M5: ein Fahrzeug. */
  Vehicle: 3,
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
  /** Seit M4: Die Runde ist regulär zu Ende. */
  RoundOver: 9,
  /** Seit M4: Beitritt nach Minute 25 oder Runde nicht offen. */
  RoundClosed: 10,
  /** Seit M4: Das Konto spielt in dieser Runde schon auf der anderen Seite. */
  SideLocked: 11,
  /** Seit M4: Die Runde wurde abgebrochen oder eine Buchung kam nicht durch. */
  ServerError: 12,
} as const;
export type KickReason = (typeof KickReason)[keyof typeof KickReason];
export const isKickReason = memberOf(KickReason);

// ---------------------------------------------------------------------------
// Runde, Beute, Extraction und Wirtschaft (seit M4, docs/design/M4.md 2.3)
// ---------------------------------------------------------------------------

/** Round.phase */
export const RoundPhase = {
  Running: 1,
  /** Die letzten 5 Minuten (Prompt Kapitel 3). */
  Final: 2,
  Ended: 3,
  Aborted: 4,
} as const;
export type RoundPhase = (typeof RoundPhase)[keyof typeof RoundPhase];
export const isRoundPhase = memberOf(RoundPhase);

/** Self.Carry.flags */
export const CarryFlag = {
  /** Heiße Ware (Prompt Kapitel 3): Andere Räuber dürfen den Träger angreifen. */
  Hot: 1,
  /** Eine Buchung über diese Beute steht aus (Extraction, Sicherstellung). */
  Locked: 2,
} as const;
export const CARRY_FLAG_MASK = maskOf(CarryFlag);

/** Self.Extract.phase */
export const ExtractPhase = {
  None: 0,
  Running: 1,
  /** Zeit abgelaufen, die Buchung steht aus. */
  Booking: 2,
} as const;
export type ExtractPhase = (typeof ExtractPhase)[keyof typeof ExtractPhase];
export const isExtractPhase = memberOf(ExtractPhase);

/** KnownPoint.flags */
export const ExtractPointFlag = {
  /** Nur zu Fuß (ab M5 mit Fahrzeugen wirksam). */
  FootOnly: 1,
  /** Nur mit wenig Beute (Punkt 6: höchstens 10 kg und 30 l). */
  SmallOnly: 2,
} as const;
export const EXTRACT_POINT_FLAG_MASK = maskOf(ExtractPointFlag);

/** Incident.state */
export const IncidentState = {
  New: 1,
  Changed: 2,
  Ended: 3,
} as const;
export type IncidentState = (typeof IncidentState)[keyof typeof IncidentState];
export const isIncidentState = memberOf(IncidentState);

/** Incident.crime (CRIME_KINDS in packages/content). Art 6 (Behälter) gibt es nur im Ledger. */
export const CrimeKind = {
  Kiosk: 1,
  GasStation: 2,
  Atm: 3,
  Shots: 4,
  AssaultOnPolice: 5,
  /** Seit M5. */
  Pickpocket: 7,
  /** Seit M5. */
  CarTheft: 8,
} as const;
export type CrimeKind = (typeof CrimeKind)[keyof typeof CrimeKind];
export const isCrimeKind = memberOf(CrimeKind);
/** Incident.seenAge, wenn es keine Sichtung gibt. */
export const SEEN_AGE_NONE = 255;

/** Payout.reason */
export const PayoutReason = {
  Extraction: 1,
  Arrest: 2,
  Knockout: 3,
  Seizure: 4,
  Salary: 5,
} as const;
export type PayoutReason = (typeof PayoutReason)[keyof typeof PayoutReason];
export const isPayoutReason = memberOf(PayoutReason);

/** Payout.flags */
export const PayoutFlag = {
  /** Gekürzt (wiederholte Paarung, Prompt 8.10a). */
  Reduced: 1,
  /** Kein Anspruch auf eine Prämie. */
  NoBounty: 2,
} as const;
export const PAYOUT_FLAG_MASK = maskOf(PayoutFlag);

/** LootLost.reason */
export const LootLostReason = {
  Knockout: 1,
  Arrested: 2,
  RoundEnd: 3,
  Dropped: 4,
  BagExpired: 5,
  /** Seit M5: Diebesgut-Fahrzeug sichergestellt. */
  VehicleSeized: 6,
  /** Seit M5: Diebesgut-Fahrzeug verfallen. */
  VehicleExpired: 7,
} as const;
export type LootLostReason = (typeof LootLostReason)[keyof typeof LootLostReason];
export const isLootLostReason = memberOf(LootLostReason);

/** Booking.op */
export const BookingOp = {
  Take: 1,
  Break: 2,
  Extract: 3,
  Enter: 4,
  /** Seit M5: Kurzschließen (openCrime, beim geparkten NPC-Fahrzeug mit mintLoot). */
  Hotwire: 5,
} as const;
export type BookingOp = (typeof BookingOp)[keyof typeof BookingOp];
export const isBookingOp = memberOf(BookingOp);

/** Booking.code */
export const BookingCode = {
  Booked: 0,
  Rejected: 1,
  Pending: 2,
} as const;
export type BookingCode = (typeof BookingCode)[keyof typeof BookingCode];
export const isBookingCode = memberOf(BookingCode);

/** Self.Carry: Gewicht in 0,1 kg und Volumen in 0,1 l (CARRY in packages/sim rechnet so). */
export const CARRY_UNITS_PER_KG = 10;

// ---------------------------------------------------------------------------
// Fahrzeuge, Umgebung und Polizei-Werkzeuge (seit M5, docs/design/M5.md 2)
// ---------------------------------------------------------------------------

/** Ursache eines Fahrzeugschadens (VehicleDamage.cause). */
export const VehicleDamageCause = {
  Shot: 1,
  Impact: 2,
  Spike: 3,
  Water: 4,
} as const;
export type VehicleDamageCause = (typeof VehicleDamageCause)[keyof typeof VehicleDamageCause];
export const isVehicleDamageCause = memberOf(VehicleDamageCause);

/** Crash.force: 1 leicht bis 3 schwer. */
export const CRASH_FORCE_MAX = 3;

/** Self.Seat.flags */
export const SeatFlag = {
  /** Das Fahrzeug gehört dem Spieler oder seinem Team oder ist Diebesgut seines Teams. */
  Mine: 1,
  /** Das Fahrzeug ist Diebesgut (nur für die eigenen Insassen). */
  Loot: 2,
  /** Sirene und Blaulicht laufen. */
  Siren: 4,
} as const;
export const SEAT_FLAG_MASK = maskOf(SeatFlag);

/** VehicleState.flags: Bits 0..3 Rad am Boden, Bit 4 Handbremse. */
export const VehicleStateFlag = {
  Wheel0: 1,
  Wheel1: 2,
  Wheel2: 4,
  Wheel3: 8,
  Handbrake: 16,
} as const;
export const VEHICLE_STATE_FLAG_MASK = maskOf(VehicleStateFlag);

/**
 * Grenzen eines Fahrzeugzustands auf der Leitung. Dieselben Zahlen gelten im Server als harte
 * Grenzen (VEHICLE_LIMITS in packages/sim): Kein Modell fährt schneller als hardSpeed.
 */
export const VEHICLE_WIRE = Object.freeze({
  /** Tempo in m/s. */
  hardSpeed: 45,
  /** Zulässige Länge der Quaternion. */
  quatMin: 0.99,
  quatMax: 1.01,
});

/** Felder eines VehicleRecord (VehicleRecord.mask). Full steht immer allein, Bit 7 bleibt 0. */
export const VehicleField = {
  Full: 1,
  Pos8: 2,
  Pos16: 4,
  Rot: 8,
  Drive: 16,
  Look: 32,
  Seats: 64,
} as const;
export const VEHICLE_FIELD_MASK = maskOf(VehicleField);

/** Fahrzeug-Tempo auf der Leitung in 0,5 m/s (int8, vorwärts positiv). */
export const VEHICLE_SPEED_UNIT = 2;
/** Neigung und Rollen auf der Leitung: 127 = 90°. */
export const VEHICLE_TILT_MAX = 127;
/** Schadensstufe eines Fahrzeugs (VehicleLook.damage). */
export const VehicleDamageLevel = {
  Intact: 0,
  Damaged: 1,
  Heavy: 2,
  Wreck: 3,
} as const;
/** Lackfarben eines Fahrzeugs: 0..VEHICLE_PAINT_COUNT - 1 (VEHICLE_PAINTS in packages/content). */
export const VEHICLE_PAINT_COUNT = 16;

/** Was man einem Fahrzeug ansieht (VehicleRecord.look, docs/design/M5.md 2.3). */
export interface VehicleLook {
  /** Lack 0..15. */
  paint: number;
  siren: boolean;
  light: boolean;
  /** Platte Reifen als Bitmaske 0..15. */
  flat: number;
  /** Schadensstufe 0..3 (VehicleDamageLevel). */
  damage: number;
  /** Übertragungsstufe 0..3. */
  tier: number;
  /** Gehört dem Betrachter oder seinem Team oder ist Diebesgut seines Teams. */
  mine: boolean;
  /** Nur für einen Polizisten, der dieses gemeldete Diebesgut sicherstellen darf. */
  seizable: boolean;
}

const VLOOK_PAINT_MASK = 0x000f;
const VLOOK_SIREN = 0x0010;
const VLOOK_LIGHT = 0x0020;
const VLOOK_FLAT_SHIFT = 6;
const VLOOK_DAMAGE_SHIFT = 10;
const VLOOK_TIER_SHIFT = 12;
const VLOOK_MINE = 0x4000;
const VLOOK_SEIZABLE = 0x8000;

/** VehicleRecord.look (uint16): Bits 0..3 Lack, 4 Sirene, 5 Licht, 6..9 platte Reifen, 10..11 Schaden, 12..13 Stufe, 14 Mine, 15 Seizable. */
export function packVehicleLook(look: VehicleLook): number {
  const { paint, flat, damage, tier } = look;
  if (!Number.isInteger(paint) || paint < 0 || paint >= VEHICLE_PAINT_COUNT) {
    throw new RangeError(`Ungültiger Lack ${paint}`);
  }
  if (!Number.isInteger(flat) || flat < 0 || flat > 0x0f) {
    throw new RangeError(`Ungültige Reifen ${flat}`);
  }
  if (!Number.isInteger(damage) || damage < 0 || damage > VehicleDamageLevel.Wreck) {
    throw new RangeError(`Ungültiger Schaden ${damage}`);
  }
  if (!Number.isInteger(tier) || tier < 0 || tier >= TIER_COUNT) {
    throw new RangeError(`Ungültige Übertragungsstufe ${tier}`);
  }
  return (
    paint |
    (look.siren ? VLOOK_SIREN : 0) |
    (look.light ? VLOOK_LIGHT : 0) |
    (flat << VLOOK_FLAT_SHIFT) |
    (damage << VLOOK_DAMAGE_SHIFT) |
    (tier << VLOOK_TIER_SHIFT) |
    (look.mine ? VLOOK_MINE : 0) |
    (look.seizable ? VLOOK_SEIZABLE : 0)
  );
}

export function unpackVehicleLook(value: number): VehicleLook {
  return {
    paint: value & VLOOK_PAINT_MASK,
    siren: (value & VLOOK_SIREN) !== 0,
    light: (value & VLOOK_LIGHT) !== 0,
    flat: (value >> VLOOK_FLAT_SHIFT) & 0x0f,
    damage: (value >> VLOOK_DAMAGE_SHIFT) & 0x03,
    tier: (value >> VLOOK_TIER_SHIFT) & 0x03,
    mine: (value & VLOOK_MINE) !== 0,
    seizable: (value & VLOOK_SEIZABLE) !== 0,
  };
}

/** Jede Zahl 0..0xFFFF ist ein gültiges Aussehen: Alle Bits sind belegt. */
export function isValidVehicleLook(value: number): boolean {
  return Number.isInteger(value) && value >= 0 && value <= 0xffff;
}

export function isVehicleModel(value: number): boolean {
  return Number.isInteger(value) && value >= 1 && value <= VEHICLE_MODEL_MAX;
}

/** Self.Police: höchstens so viele Stellen für Sperren und so viele eigene Nagelgurte. */
export const MAX_POLICE_SITES = 4;
export const MAX_OWN_SPIKES = 2;

/** Env (seit Protokoll 5): Ein Tageszyklus hat 65536 Einheiten dayPhase. */
export const DAY_PHASE_UNITS = 65536;
/** Env.rampLeft: höchstens so viele Ticks dauert ein Wetterwechsel (WEATHER in packages/sim). */
export const WEATHER_RAMP_TICKS = 900;
