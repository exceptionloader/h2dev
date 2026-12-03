import { describe, expect, it } from 'vitest';
import {
  Activity,
  CONTAINER_ID_BASE,
  DOOR_ID_BASE,
  EntityField,
  EntityFlag,
  EntityKind,
  HANDLE_MAX,
  HANDLE_MIN,
  HIDE_SPOT_ID_BASE,
  HidePhase,
  LEAD_UNKNOWN,
  LootTier,
  MAX_HEAT,
  MAX_SNAPSHOT_BYTES,
  MAX_SNAPSHOT_ENTITIES,
  ObjectKind,
  ObjectState,
  PlayerStatus,
  BAG_ID_BASE,
  BAG_STATE_REACHABLE,
  CAMERA_ID_BASE,
  CRIME_TARGET_ID_BASE,
  CarryFlag,
  CrimeTargetPhase,
  CrimeTargetType,
  EXTRACTION_POINTS,
  ExtractPhase,
  ExtractPointFlag,
  HELICOPTER_ID,
  MAX_CARRY_ITEMS,
  DRIVE_BYTES,
  GARAGE_ID_BASE,
  GarageType,
  MAX_OWN_SPIKES,
  MAX_POLICE_SITES,
  NPC_MIN_TIER,
  SITE_ID_MAX,
  SPIKE_ID_BASE,
  SeatFlag,
  SpikeState,
  VEHICLE_HEALTH_MAX,
  VEHICLE_STATE_BYTES,
  VehicleDamageLevel,
  VehicleField,
  VehicleStateFlag,
  applyVehicleRecord,
  diffVehicleState,
  emptyCarry,
  emptyDrive,
  emptyExtract,
  emptyPolice,
  fullSelfMask,
  emptySeat,
  fullVehicleRecord,
  packVehicleLook,
  unpackVehicleLook,
  vehicleRecordSize,
  type GarageRecord,
  type SpikeStripRecord,
  type VehicleRecord,
  type VehicleRecordState,
  type VehicleState,
  packCrimeTargetState,
  unpackCrimeTargetState,
  type BagRecord,
  type CameraRecord,
  type CrimeTargetRecord,
  type HelicopterRecord,
  type ObjectRecord,
  ProtocolError,
  SELF_FIELD_MASK,
  SNAPSHOT_HEADER_BYTES,
  SelfField,
  SelfFlag,
  ServerOp,
  StateFlag,
  TEAM_MARKER_BYTES,
  WEAPON_SLOTS,
  applyEntityRecord,
  decodeServerMessage,
  decodeSnapshot,
  diffEntityState,
  diffSelf,
  selfFieldsFor,
  emptySelfState,
  encodeServerMessage,
  encodeSnapshot,
  entityRecordSize,
  fullEntityRecord,
  mergeSelf,
  objectRecordSize,
  packLook,
  packPose,
  quantizePos,
  selfFieldsSize,
  type ContainerRecord,
  type DoorRecord,
  type EntityRecord,
  type EntityState,
  type SelfState,
  type SnapshotMessage,
  type TeamMarker,
} from '../src/index';

const state = { x: 1.5, y: 0.25, z: -3.75, vx: 0.5, vy: -1.5, vz: 2, flags: 1 };

const self: SelfState = {
  state,
  health: 100,
  status: PlayerStatus.Stunned,
  statusTicks: 65535,
  heat: MAX_HEAT,
  slot: WEAPON_SLOTS - 1,
  ammo: 255,
  reserve: 65535,
  burst: 255,
  flags: SelfFlag.Protected | SelfFlag.Reloading,
  activity: Activity.Open,
  activityLeft: 255,
  activityTarget: CONTAINER_ID_BASE + 3,
  hideSpot: HIDE_SPOT_ID_BASE + 5,
  hidePhase: HidePhase.Leaving,
  carry: {
    items: MAX_CARRY_ITEMS,
    weight: 65535,
    volume: 600,
    value: 0xffffffff,
    flags: CarryFlag.Hot | CarryFlag.Locked,
  },
  extract: {
    point: EXTRACTION_POINTS,
    phase: ExtractPhase.Booking,
    left: 65535,
    points: [
      { id: 6, x: -32768, z: 32767, radius: 255, flags: ExtractPointFlag.SmallOnly },
      { id: 1, x: 120, z: -40, radius: 12, flags: ExtractPointFlag.FootOnly },
    ],
  },
  charges: 255,
  // Seit M5. Zu Fuß: kein Sitz, kein Fahrzeugzustand (den bekommt nur der Fahrer, siehe driver).
  seat: emptySeat(),
  drive: emptyDrive(),
  police: {
    strips: MAX_OWN_SPIKES,
    block: 1,
    stripCd: 65535,
    blockCd: 1,
    sites: [
      { id: SITE_ID_MAX, x: -32768, z: 32767, yaw: 255 },
      { id: 1, x: 10, z: -10, yaw: 0 },
    ],
  },
};

/** Fahrzeugzustand des Fahrers. Alle Werte sind in float32 exakt darstellbar. */
const driveState: SelfState['drive'] = {
  state: {
    x: -812.25,
    y: 1.5,
    z: 640.75,
    qx: 0.5,
    qy: 0.5,
    qz: 0.5,
    qw: 0.5,
    vx: 30,
    vy: -2,
    vz: -30,
    wx: 0.5,
    wy: -6,
    wz: 0.25,
    steer: -1,
    susp: [0, 0.25, 0.5, 1],
    flags: VehicleStateFlag.Wheel1 | VehicleStateFlag.Handbrake,
  },
  health: VEHICLE_HEALTH_MAX,
  tires: 0x0f,
};

/** Alle Self-Felder aus M4 (Bits 0 bis 11). */
const M4_MASK = 0x0fff;
/** Alle Self-Felder, die eine Figur zu Fuß bekommen kann: ohne Drive (nur der Fahrer). */
const FOOT_MASK = SELF_FIELD_MASK & ~SelfField.Drive;

const entityState: EntityState = {
  kind: EntityKind.Character,
  x: quantizePos(-1000.5),
  y: quantizePos(3.5),
  z: quantizePos(1000.25),
  yaw: 255,
  pose: packPose(-4000, EntityFlag.Grounded | EntityFlag.Aiming, 3),
  status: PlayerStatus.Cuffed,
  look: packLook({ weapon: 5, outfit: 63, loot: LootTier.Crate, hot: true, heat: MAX_HEAT }),
  activity: Activity.LeaveHide,
  left: 255,
};
const full: EntityRecord = fullEntityRecord(HANDLE_MIN, entityState);

/** Ein Delta-Datensatz mit den Feldern der Maske und sonst neutralen Werten. */
function delta(handle: number, mask: number, fields: Partial<EntityRecord> = {}): EntityRecord {
  return {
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
    ...fields,
  };
}

const door: DoorRecord = { id: DOOR_ID_BASE + 39, kind: ObjectKind.Door, state: ObjectState.Open };
const container: ContainerRecord = {
  id: CONTAINER_ID_BASE + 4095,
  kind: ObjectKind.Container,
  state: ObjectState.Closed,
  containerType: 2,
  x: quantizePos(-180.5),
  y: quantizePos(3.5),
  z: quantizePos(96),
  yaw: 128,
};
const marker: TeamMarker = { slot: 15, x: -384, y: 14, z: 384, status: PlayerStatus.Jailed };

const base: SnapshotMessage = {
  type: 'snapshot',
  tick: 1000,
  lead: -3,
  selfMask: 0,
  self: emptySelfState(),
  removed: [],
  entities: [],
  objects: [],
  team: [],
  vehicles: [],
};

const snapshot: SnapshotMessage = {
  ...base,
  selfMask: FOOT_MASK,
  self,
  removed: [HANDLE_MAX, 3],
  entities: [
    full,
    delta(HANDLE_MIN + 1, EntityField.Pos8 | EntityField.Yaw, { dx: -128, dy: 127, dz: 1, yaw: 7 }),
    delta(2, EntityField.Pos16 | EntityField.Pose | EntityField.Status, {
      dx: -32768,
      dy: 32767,
      dz: -1,
      pose: 0xff,
      status: PlayerStatus.Dead,
    }),
    delta(HANDLE_MAX, EntityField.Look | EntityField.Activity, {
      look: packLook({ weapon: 1, outfit: 32, loot: LootTier.Bag, hot: false, heat: 3 }),
      activity: Activity.Cuff,
      left: 20,
    }),
  ],
  objects: [door, container],
  team: [marker, { slot: 1, x: 0, y: 0, z: 0, status: PlayerStatus.Alive }],
};

// --- Fixtures für Protokoll 5 ------------------------------------------------------------------

/** Der Fahrer: Sitz 0, Fahrzeugzustand, kein State (die Lage folgt aus dem Fahrzeug). */
const driver: SelfState = {
  ...self,
  seat: { vehicle: HANDLE_MAX, seat: 0, model: 7, flags: SeatFlag.Mine | SeatFlag.Siren },
  drive: driveState,
};
const DRIVER_MASK = SELF_FIELD_MASK & ~SelfField.State;

const vehicleState: VehicleRecordState = {
  model: 3,
  x: quantizePos(-900.5),
  y: quantizePos(2),
  z: quantizePos(900.25),
  yaw: 65535,
  pitch: -127,
  roll: 127,
  speed: -90,
  steer: 127,
  look: 0xffff,
  seats: [HANDLE_MIN, 0, 15, 1],
};
const fullVehicle: VehicleRecord = fullVehicleRecord(HANDLE_MIN + 7, vehicleState);
/** Ein Delta: Felder außerhalb der Maske stehen auf den neutralen Werten des Decoders. */
const vehicleDelta: VehicleRecord = {
  handle: HANDLE_MIN + 8,
  mask: VehicleField.Pos8 | VehicleField.Rot | VehicleField.Drive | VehicleField.Seats,
  model: 0,
  x: 0,
  y: 0,
  z: 0,
  dx: -128,
  dy: 0,
  dz: 127,
  yaw: 65535,
  pitch: -127,
  roll: 127,
  speed: -90,
  steer: 127,
  look: 0,
  seats: [0, 0, 0, 0],
};

const npcState: EntityState = {
  kind: EntityKind.Npc,
  x: quantizePos(5),
  y: 0,
  z: quantizePos(-5),
  yaw: 9,
  pose: packPose(0, EntityFlag.Grounded, NPC_MIN_TIER),
  status: PlayerStatus.Alive,
  look: packLook({ weapon: 0, outfit: 17, loot: LootTier.None, hot: false, heat: 0 }),
  activity: Activity.Flee,
  left: 0,
};
const npcRecord: EntityRecord = fullEntityRecord(HANDLE_MIN + 20, npcState);
/** Ein Insasse: Aktivität InVehicle, left ist der Sitz. */
const passenger: EntityRecord = fullEntityRecord(HANDLE_MIN + 21, {
  ...entityState,
  status: PlayerStatus.Alive,
  activity: Activity.InVehicle,
  left: 3,
});

const spike: SpikeStripRecord = {
  id: SPIKE_ID_BASE + 255,
  kind: ObjectKind.SpikeStrip,
  state: SpikeState.Armed | SpikeState.Triggered,
  x: quantizePos(-3),
  y: quantizePos(0.25),
  z: quantizePos(7),
  yaw: 200,
};
const garage: GarageRecord = {
  id: GARAGE_ID_BASE,
  kind: ObjectKind.Garage,
  state: 0,
  garageType: GarageType.Police,
  x: quantizePos(400),
  y: quantizePos(1),
  z: quantizePos(-400),
  yaw: 64,
};

/** Im Snapshot ohne Self-Felder steht sections bei Byte 8, der erste Abschnitt beginnt bei 9. */
const SECTIONS_AT = 8;
const FIRST_AT = 10;

const tamper = (message: SnapshotMessage, mutate: (view: DataView) => void): Uint8Array => {
  const bytes = encodeSnapshot(message);
  mutate(new DataView(bytes.buffer));
  return bytes;
};
const rejects = (message: SnapshotMessage, mutate: (view: DataView) => void, pattern: RegExp) => {
  expect(() => decodeSnapshot(tamper(message, mutate))).toThrow(ProtocolError);
  expect(() => decodeSnapshot(tamper(message, mutate))).toThrow(pattern);
};

describe('Snapshot (Protokoll 3)', () => {
  it('kodiert und dekodiert einen Snapshot mit allen Feldern und allen Abschnitten', () => {
    const bytes = encodeSnapshot(snapshot);
    expect(decodeSnapshot(bytes)).toEqual(snapshot);
    // Derselbe Weg über die allgemeinen Funktionen
    expect(encodeServerMessage(snapshot)).toEqual(bytes);
    expect(decodeServerMessage(bytes)).toEqual(snapshot);
    expect(bytes[0]).toBe(ServerOp.Snapshot);
    const expected =
      SNAPSHOT_HEADER_BYTES +
      selfFieldsSize(FOOT_MASK, self) +
      (1 + 2 * 2) +
      (1 + snapshot.entities.reduce((sum, record) => sum + entityRecordSize(record.mask), 0)) +
      (1 + snapshot.objects.reduce((sum, record) => sum + objectRecordSize(record), 0)) +
      (1 + 2 * TEAM_MARKER_BYTES);
    expect(bytes.byteLength).toBe(expected);
  });

  it('braucht 9 Byte, wenn sich nichts geändert hat', () => {
    const bytes = encodeSnapshot({ ...base, lead: LEAD_UNKNOWN });
    expect(bytes.byteLength).toBe(SNAPSHOT_HEADER_BYTES);
    expect(decodeSnapshot(bytes)).toEqual({ ...base, lead: LEAD_UNKNOWN });
  });

  it('braucht 19 Byte für einen vollen Datensatz und 7 für eine Figur in Bewegung', () => {
    expect(entityRecordSize(EntityField.Full)).toBe(19);
    expect(entityRecordSize(EntityField.Pos8 | EntityField.Yaw)).toBe(7);
    // M3: 43 Byte. M4: Beute 10, Ausrüstung 1, Extraction 5 plus 7 pro Punkt (höchstens 4).
    expect(selfFieldsSize(SELF_FIELD_MASK & 0x1ff)).toBe(43);
    // Ohne Zustand: kein bekannter Punkt. Mit Zustand: genau so viele, wie self nennt.
    expect(selfFieldsSize(M4_MASK)).toBe(43 + 10 + 1 + 5);
    expect(selfFieldsSize(M4_MASK, self)).toBe(43 + 10 + 1 + 5 + 2 * 7);
    const full = {
      ...self,
      extract: { ...self.extract, points: [...self.extract.points, ...self.extract.points] },
    };
    expect(selfFieldsSize(M4_MASK, full)).toBe(43 + 10 + 1 + 5 + 4 * 7);
    // M5: Sitz 5, Fahrzeugzustand 75, Polizei 7 plus 7 pro Stelle (höchstens 4).
    expect(selfFieldsSize(SELF_FIELD_MASK)).toBe(43 + 10 + 1 + 5 + 5 + 75 + 7);
    expect(selfFieldsSize(SELF_FIELD_MASK, self)).toBe(43 + 10 + 1 + 5 + 2 * 7 + 5 + 75 + 7 + 14);
    expect(objectRecordSize(door)).toBe(4);
    expect(objectRecordSize(container)).toBe(14);
    // 79 bewegte Figuren passen mit dem eigenen Zustand in ein Paket.
    const entities = Array.from({ length: 79 }, (_, i) =>
      delta(HANDLE_MIN + i, EntityField.Pos8 | EntityField.Yaw, { dx: 1, yaw: i }),
    );
    const bytes = encodeSnapshot({
      ...snapshot,
      selfMask: M4_MASK,
      removed: [],
      objects: [],
      team: [],
      entities,
    });
    expect(bytes.byteLength).toBe(9 + 73 + 1 + 79 * 7);
    expect(bytes.byteLength).toBeLessThanOrEqual(MAX_SNAPSHOT_BYTES);
  });

  it('kodiert jedes Self-Feld einzeln und lässt die übrigen auf neutralen Werten', () => {
    for (const bit of Object.values(SelfField)) {
      const message: SnapshotMessage = { ...base, selfMask: bit, self };
      const bytes = encodeSnapshot(message);
      expect(bytes.byteLength, String(bit)).toBe(SNAPSHOT_HEADER_BYTES + selfFieldsSize(bit, self));
      const decoded = decodeSnapshot(bytes);
      expect(decoded.selfMask).toBe(bit);
      expect(decoded.self, String(bit)).toEqual(mergeSelf(emptySelfState(), bit, self));
      // Was nicht in der Maske steht, verrät der Snapshot nicht.
      expect(mergeSelf(self, bit, decoded.self), String(bit)).toEqual(self);
    }
  });

  it('kodiert jeden Status im eigenen Zustand und im Team-Marker, in Entitäten alle außer Jailed und Extracted', () => {
    for (const status of Object.values(PlayerStatus)) {
      const message: SnapshotMessage = {
        ...base,
        selfMask: SelfField.Status,
        self: { ...emptySelfState(), status, statusTicks: 7 },
        team: [{ ...marker, status }],
      };
      expect(decodeSnapshot(encodeSnapshot(message))).toEqual(message);
      const withEntity: SnapshotMessage = { ...base, entities: [{ ...full, status }] };
      if (status === PlayerStatus.Jailed || status === PlayerStatus.Extracted) {
        // Wer in der Zelle sitzt oder extrahiert hat, wird nicht übertragen (Prompt 8.4).
        expect(() => encodeSnapshot(withEntity)).toThrow(/Status einer Entität/);
      } else {
        expect(decodeSnapshot(encodeSnapshot(withEntity))).toEqual(withEntity);
      }
    }
  });

  it('kodiert jedes Feld eines Datensatzes einzeln', () => {
    const fields: [number, Partial<EntityRecord>][] = [
      [EntityField.Pos8, { dx: 5, dy: -5, dz: 127 }],
      [EntityField.Pos16, { dx: 500, dy: -500, dz: 32767 }],
      [EntityField.Yaw, { yaw: 200 }],
      [EntityField.Pose, { pose: 0xa5 }],
      [EntityField.Status, { status: PlayerStatus.Surrendered }],
      [
        EntityField.Look,
        { look: packLook({ weapon: 5, outfit: 63, loot: 2, hot: true, heat: 5 }) },
      ],
      [EntityField.Activity, { activity: Activity.Reload, left: 12 }],
    ];
    for (const [mask, values] of fields) {
      const message: SnapshotMessage = { ...base, entities: [delta(1, mask, values)] };
      const bytes = encodeSnapshot(message);
      expect(bytes.byteLength, String(mask)).toBe(9 + 1 + entityRecordSize(mask));
      expect(decodeSnapshot(bytes), String(mask)).toEqual(message);
    }
  });

  it('kodiert 255 Einträge pro Abschnitt und lehnt den 256. ab', () => {
    const removed = Array.from({ length: MAX_SNAPSHOT_ENTITIES }, (_, i) => HANDLE_MIN + i);
    const message: SnapshotMessage = { ...base, removed };
    expect(decodeSnapshot(encodeSnapshot(message))).toEqual(message);
    expect(() => encodeSnapshot({ ...base, removed: [...removed, 5] })).toThrow(/Zu viele/);
    const doors = Array.from({ length: 200 }, (_, i) => ({ ...door, id: DOOR_ID_BASE + i }));
    const withDoors: SnapshotMessage = { ...base, objects: doors };
    expect(decodeSnapshot(encodeSnapshot(withDoors))).toEqual(withDoors);
  });

  it('lehnt jeden Snapshot über 1.000 Byte ab, beim Kodieren und beim Dekodieren', () => {
    expect(MAX_SNAPSHOT_BYTES).toBe(1000);
    const many = (count: number): SnapshotMessage => ({
      ...base,
      entities: Array.from({ length: count }, (_, i) => ({ ...full, handle: HANDLE_MIN + i })),
    });
    // 9 + 1 + 52 × 19 = 998 Byte passen, der 53. volle Datensatz nicht mehr.
    const fits = encodeSnapshot(many(52));
    expect(fits.byteLength).toBe(998);
    expect(decodeSnapshot(fits).entities).toHaveLength(52);
    expect(() => encodeSnapshot(many(53))).toThrow(/Snapshot zu groß/);
    // Von Hand gebaut: gültiger Inhalt, aber 1.017 Byte.
    const big = new Uint8Array(998 + 19);
    big.set(fits);
    big[9] = 53;
    big.set(fits.subarray(10, 29), 998);
    new DataView(big.buffer).setUint16(998, HANDLE_MAX, true);
    expect(() => decodeSnapshot(big)).toThrow(/Snapshot zu groß/);
    expect(() => decodeServerMessage(big)).toThrow(/Snapshot zu groß/);
  });

  it('lehnt abgeschnittene Snapshots und angehängte Bytes ab', () => {
    const bytes = encodeSnapshot(snapshot);
    for (let length = 0; length < bytes.length; length++) {
      expect(() => decodeServerMessage(bytes.subarray(0, length)), String(length)).toThrow(
        ProtocolError,
      );
    }
    const extended = new Uint8Array(bytes.length + 1);
    extended.set(bytes);
    expect(() => decodeSnapshot(extended)).toThrow(/Unerwartete Bytes/);
    expect(() => decodeSnapshot(new Uint8Array([ServerOp.Welcome, 0, 0]))).toThrow(/Kein Snapshot/);
  });

  describe('ungültige Werte (docs/design/M3.md 3.3)', () => {
    const withSelf: SnapshotMessage = { ...base, selfMask: FOOT_MASK, self };
    const oneFull: SnapshotMessage = { ...base, entities: [full] };
    /** Im Datensatz ab FIRST_AT: handle 0..1, mask 2, dann die Felder. */
    const E = FIRST_AT;

    it('selfMask: Bit 15 (Bits 12 bis 14 kamen mit Protokoll 5)', () => {
      rejects(base, (v) => v.setUint16(6, 1 << 15, true), /Unbekannte Self-Felder/);
      expect(() => encodeSnapshot({ ...base, selfMask: 1 << 15 })).toThrow(ProtocolError);
    });

    it('sections: jedes unbekannte Bit', () => {
      for (const bit of [0x20, 0x40, 0x80]) {
        rejects(base, (v) => v.setUint8(SECTIONS_AT, bit), /Unbekannter Abschnitt/);
      }
    });

    it('count 0 in jedem Abschnitt', () => {
      const cases: SnapshotMessage[] = [
        { ...base, removed: [300] },
        oneFull,
        { ...base, objects: [door] },
        { ...base, team: [marker] },
      ];
      for (const message of cases) {
        // Ohne den Inhalt wäre ein Abschnitt mit count 0 formal lesbar. Er ist trotzdem ein Fehler.
        const bytes = encodeSnapshot(message).slice(0, FIRST_AT);
        bytes[SECTIONS_AT + 1] = 0;
        expect(() => decodeSnapshot(bytes)).toThrow(/Leerer Abschnitt/);
      }
    });

    it('Handle im reservierten Bereich 16 bis 255, Handle 0 und IDs von Objekten', () => {
      for (const handle of [0, 16, 100, 255, HANDLE_MAX + 1, DOOR_ID_BASE, 0xffff]) {
        rejects(oneFull, (v) => v.setUint16(E, handle, true), /Ungültiges Handle/);
        rejects(
          { ...base, removed: [300] },
          (v) => v.setUint16(E, handle, true),
          /Ungültiges Handle/,
        );
        expect(() => encodeSnapshot({ ...base, entities: [{ ...full, handle }] })).toThrow(
          /Ungültiges Handle/,
        );
        expect(() => encodeSnapshot({ ...base, removed: [handle] })).toThrow(/Ungültiges Handle/);
      }
    });

    it('mask 0', () => {
      rejects(oneFull, (v) => v.setUint8(E + 2, 0), /ohne Felder/);
      expect(() => encodeSnapshot({ ...base, entities: [delta(300, 0)] })).toThrow(/ohne Felder/);
    });

    it('Full mit jedem weiteren Bit', () => {
      for (let bit = 1; bit <= 7; bit++) {
        const mask = EntityField.Full | (1 << bit);
        rejects(oneFull, (v) => v.setUint8(E + 2, mask), /Full verträgt kein weiteres Feld/);
        expect(() => encodeSnapshot({ ...base, entities: [{ ...full, mask }] })).toThrow(
          ProtocolError,
        );
      }
    });

    it('Pos8 zusammen mit Pos16', () => {
      const both = EntityField.Pos8 | EntityField.Pos16;
      const message: SnapshotMessage = { ...base, entities: [delta(300, EntityField.Pos8)] };
      rejects(message, (v) => v.setUint8(E + 2, both), /schließen sich aus/);
      rejects(message, (v) => v.setUint8(E + 2, both | EntityField.Yaw), /schließen sich aus/);
      expect(() => encodeSnapshot({ ...base, entities: [delta(300, both)] })).toThrow(
        ProtocolError,
      );
    });

    it('Beute-Stufe 3, Heat über 5, Waffe über 5 und Bit 15 im Aussehen', () => {
      const lookAt = E + 3 + 12;
      for (const look of [3 << 9, 6 << 12, 7 << 12, 6, 7, 0x8000, 0xffff]) {
        rejects(oneFull, (v) => v.setUint16(lookAt, look, true), /Aussehen/);
        const message: SnapshotMessage = { ...base, entities: [delta(300, EntityField.Look)] };
        rejects(message, (v) => v.setUint16(E + 3, look, true), /Aussehen/);
        expect(() => encodeSnapshot({ ...base, entities: [{ ...full, look }] })).toThrow(
          /Aussehen/,
        );
      }
    });

    it('Entität: unbekannte Art (Fahrzeuge stehen seit M5 im eigenen Abschnitt)', () => {
      for (const kind of [0, EntityKind.Vehicle, 4, 255]) {
        rejects(oneFull, (v) => v.setUint8(E + 3, kind), /Art einer Entität/);
      }
    });

    it('Entität: Status Jailed, Extracted und unbekannte Status', () => {
      for (const status of [PlayerStatus.Jailed, PlayerStatus.Extracted, 8, 255]) {
        rejects(oneFull, (v) => v.setUint8(E + 3 + 11, status), /Status einer Entität/);
        const message: SnapshotMessage = { ...base, entities: [delta(300, EntityField.Status)] };
        rejects(message, (v) => v.setUint8(E + 3, status), /Status einer Entität/);
      }
    });

    it('Entität: unbekannte Aktivität', () => {
      for (const activity of [15, 16, 255]) {
        rejects(oneFull, (v) => v.setUint8(E + 3 + 14, activity), /Aktivität/);
        const message: SnapshotMessage = { ...base, entities: [delta(300, EntityField.Activity)] };
        rejects(message, (v) => v.setUint8(E + 3, activity), /Aktivität/);
      }
    });

    it('Entität: Fehler im zweiten Datensatz fällt ebenfalls auf', () => {
      const two: SnapshotMessage = { ...base, entities: [full, { ...full, handle: 301 }] };
      rejects(two, (v) => v.setUint8(E + 19 + 2, 0), /ohne Felder/);
      rejects(two, (v) => v.setUint16(E + 19, 20, true), /Ungültiges Handle/);
    });

    it('dieselbe Entität, dasselbe Objekt oder derselbe Team-Platz zweimal in einem Snapshot', () => {
      const twice: SnapshotMessage = { ...base, entities: [full, { ...full, handle: 301 }] };
      rejects(twice, (v) => v.setUint16(E + 19, full.handle, true), /doppelt/);
      rejects({ ...base, removed: [300, 301] }, (v) => v.setUint16(E + 2, 300, true), /doppelt/);
      rejects(
        { ...base, objects: [door, { ...door, id: DOOR_ID_BASE }] },
        (v) => v.setUint16(E + 4, door.id, true),
        /doppelt/,
      );
      rejects(
        { ...base, team: [marker, { ...marker, slot: 1 }] },
        (v) => v.setUint8(E + TEAM_MARKER_BYTES, marker.slot),
        /doppelt/,
      );
      // Entfernt und im selben Snapshot neu übertragen ist dagegen erlaubt.
      const again: SnapshotMessage = { ...base, removed: [full.handle], entities: [full] };
      expect(decodeSnapshot(encodeSnapshot(again))).toEqual(again);
    });

    it('Delta außerhalb des Bereichs und Höhe außerhalb von int16 (nur beim Kodieren möglich)', () => {
      for (const value of [-129, 128]) {
        expect(() =>
          encodeSnapshot({ ...base, entities: [delta(300, EntityField.Pos8, { dy: value })] }),
        ).toThrow(/Pos8/);
      }
      for (const value of [-32769, 32768]) {
        expect(() =>
          encodeSnapshot({ ...base, entities: [delta(300, EntityField.Pos16, { dz: value })] }),
        ).toThrow(/Pos16/);
      }
      expect(() => encodeSnapshot({ ...base, entities: [{ ...full, y: 32768 }] })).toThrow(/Höhe/);
      expect(() => encodeSnapshot({ ...base, entities: [{ ...full, x: 0x800000 }] })).toThrow(
        /3 Bytes/,
      );
    });

    it('Objekt: unbekannte Art, unbekannter Zustand, ID aus dem falschen Bereich', () => {
      const withDoor: SnapshotMessage = { ...base, objects: [door] };
      const withContainer: SnapshotMessage = { ...base, objects: [container] };
      for (const kind of [0, 9, 255]) {
        rejects(withDoor, (v) => v.setUint8(E + 2, kind), /Art eines Objekts/);
      }
      for (const value of [2, 255]) {
        rejects(withDoor, (v) => v.setUint8(E + 3, value), /Zustand eines Objekts/);
        rejects(withContainer, (v) => v.setUint8(E + 3, value), /Zustand eines Objekts/);
      }
      for (const id of [0, 300, HIDE_SPOT_ID_BASE, CONTAINER_ID_BASE, 0xf000]) {
        rejects(withDoor, (v) => v.setUint16(E, id, true), /Tür/);
      }
      for (const id of [0, 300, DOOR_ID_BASE, HIDE_SPOT_ID_BASE, 0xf000]) {
        rejects(withContainer, (v) => v.setUint16(E, id, true), /Container/);
      }
      rejects(withContainer, (v) => v.setUint8(E + 4, 0), /ohne Art/);
    });

    it('Verstecke haben keinen Datensatz: kein Objekt mit der ID eines Verstecks', () => {
      const id = HIDE_SPOT_ID_BASE + 1;
      expect(() => encodeSnapshot({ ...base, objects: [{ ...door, id }] })).toThrow(ProtocolError);
      expect(() => encodeSnapshot({ ...base, objects: [{ ...container, id }] })).toThrow(
        ProtocolError,
      );
    });

    it('Team-Marker: Platz 0 und über 15, unbekannter Status', () => {
      const withMarker: SnapshotMessage = { ...base, team: [marker] };
      for (const slot of [0, 16, 255]) {
        rejects(withMarker, (v) => v.setUint8(E, slot), /Team-Marker/);
      }
      for (const status of [8, 255]) {
        rejects(withMarker, (v) => v.setUint8(E + 7, status), /Status/);
      }
    });

    it('eigener Zustand: NaN und Unendlich, unbekannte Flags', () => {
      for (const offset of [8, 12, 16, 20, 24, 28]) {
        rejects(withSelf, (v) => v.setFloat32(offset, Number.NaN, true), /Fließkommazahl/);
        rejects(
          withSelf,
          (v) => v.setFloat32(offset, Number.NEGATIVE_INFINITY, true),
          /Fließkommazahl/,
        );
      }
      rejects(withSelf, (v) => v.setUint8(32, 0x80), /Zustands-Flags/);
      expect(() =>
        decodeSnapshot(
          encodeSnapshot({ ...withSelf, self: { ...self, state: { ...state, x: Number.NaN } } }),
        ),
      ).toThrow(ProtocolError);
      expect(StateFlag.Grounded | StateFlag.JumpHeld).toBe(3);
    });

    it('eigener Zustand: unbekannter Status, Heat über 5, Slot über 3, unbekannte Flags', () => {
      for (const status of [8, 9, 255]) rejects(withSelf, (v) => v.setUint8(34, status), /Status/);
      for (const heat of [MAX_HEAT + 1, 255])
        rejects(withSelf, (v) => v.setUint8(37, heat), /Heat/);
      for (const slot of [WEAPON_SLOTS, 255]) {
        rejects(withSelf, (v) => v.setUint8(38, slot), /Waffen-Slot/);
      }
      for (const flags of [4, 8, 0x80, 0xff]) {
        rejects(withSelf, (v) => v.setUint8(43, flags), /Flags im eigenen Zustand/);
      }
    });

    it('eigener Zustand: unbekannte Aktivität und Ziel im reservierten Bereich', () => {
      for (const activity of [15, 255]) {
        rejects(withSelf, (v) => v.setUint8(44, activity), /Aktivität/);
      }
      for (const target of [16, 255, CAMERA_ID_BASE, HELICOPTER_ID, 0xffff]) {
        rejects(withSelf, (v) => v.setUint16(46, target, true), /Ziel der Aktivität/);
      }
    });

    it('eigener Zustand: Versteck und Phase passen nicht zusammen', () => {
      for (const phase of [3, 255]) rejects(withSelf, (v) => v.setUint8(50, phase), /Phase/);
      // Phase "keins" mit einem Versteck
      rejects(withSelf, (v) => v.setUint8(50, HidePhase.None), /passen nicht zusammen/);
      // Phase "versteckt" ohne Versteck oder mit einer ID, die kein Versteck ist
      for (const spot of [0, 5, 300, DOOR_ID_BASE, CONTAINER_ID_BASE]) {
        rejects(withSelf, (v) => v.setUint16(48, spot, true), /passen nicht zusammen/);
      }
    });
  });

  it('hat in einem vollen Datensatz kein Feld für Leben, Munition, Seite, Namen oder Shard-ID', () => {
    // Jedes Byte eines vollen Datensatzes ist einem Feld aus docs/design/M3.md 2.4 zugeordnet.
    expect(Object.keys(full).sort()).toEqual(
      [
        'handle',
        'mask',
        'kind',
        'x',
        'y',
        'z',
        'dx',
        'dy',
        'dz',
        'yaw',
        'pose',
        'status',
        'look',
        'activity',
        'left',
      ].sort(),
    );
    // Ein Aufrufer, der mehr mitgibt, bekommt trotzdem nur die 19 Byte.
    const leaky = { ...full, health: 100, ammo: 30, faction: 1, name: 'Ben', playerId: 7 };
    const bytes = encodeSnapshot({ ...base, entities: [leaky] });
    expect(bytes.byteLength).toBe(9 + 1 + 19);
    expect(decodeSnapshot(bytes).entities[0]).toEqual(full);
  });

  it('wirft bei zufälligen und bei verfälschten Bytes ausschließlich ProtocolError (Fuzzing)', () => {
    let seed = 0x2545f491;
    const next = (): number => {
      seed ^= seed << 13;
      seed ^= seed >>> 17;
      seed ^= seed << 5;
      return (seed >>> 0) / 0x100000000;
    };
    const pick = (count: number): number => Math.floor(next() * count);
    const samples = [
      encodeSnapshot(snapshot),
      encodeSnapshot(base),
      encodeSnapshot({ ...base, selfMask: FOOT_MASK, self }),
      encodeSnapshot({ ...base, selfMask: DRIVER_MASK, self: driver }),
      encodeSnapshot({ ...base, vehicles: [fullVehicle, vehicleDelta] }),
      encodeSnapshot({ ...base, entities: [npcRecord, passenger], objects: [spike, garage] }),
      encodeSnapshot({ ...base, entities: snapshot.entities }),
      encodeSnapshot({ ...base, removed: snapshot.removed, objects: snapshot.objects }),
      encodeSnapshot({ ...base, team: snapshot.team }),
    ];
    let accepted = 0;
    let rejected = 0;
    const run = (bytes: Uint8Array): void => {
      let message: SnapshotMessage;
      try {
        message = decodeSnapshot(bytes);
      } catch (error) {
        expect(error).toBeInstanceOf(ProtocolError);
        rejected++;
        return;
      }
      // Angenommen heißt: Wieder kodiert kommen exakt dieselben Bytes heraus.
      expect(Array.from(encodeSnapshot(message))).toEqual(Array.from(bytes));
      accepted++;
    };
    for (let i = 0; i < 6000; i++) {
      const bytes = new Uint8Array(1 + pick(80));
      for (let j = 0; j < bytes.length; j++) bytes[j] = pick(256);
      bytes[0] = ServerOp.Snapshot;
      // Oft eine kleine Maske, damit der Decoder bis in die Abschnitte kommt.
      if (bytes.length > 8 && next() < 0.7) {
        bytes[6] = 0;
        bytes[7] = 0;
        bytes[8] = pick(16);
      }
      run(bytes);
    }
    for (let i = 0; i < 14000; i++) {
      const sample = samples[pick(samples.length)]!;
      const mode = next();
      let bytes: Uint8Array;
      if (mode < 0.1) {
        bytes = sample.slice(0, pick(sample.length));
      } else if (mode < 0.2) {
        bytes = new Uint8Array(sample.length + 1 + pick(4));
        bytes.set(sample);
        for (let j = sample.length; j < bytes.length; j++) bytes[j] = pick(256);
      } else {
        bytes = sample.slice();
        const flips = 1 + pick(3);
        for (let j = 0; j < flips; j++) bytes[pick(bytes.length)] = pick(256);
      }
      run(bytes);
    }
    expect(rejected).toBeGreaterThan(5000);
    expect(accepted).toBeGreaterThan(500);
  });

  describe('Protokoll 4: Beute, Extraction, Ausrüstung und neue Objekte', () => {
    const withSelf: SnapshotMessage = { ...base, selfMask: FOOT_MASK, self };
    /** Hinter den Feldern aus M3 (9 + 43 Byte) beginnt Self.Carry. */
    const CARRY_AT = SNAPSHOT_HEADER_BYTES - 1 + 43;
    const EXTRACT_AT = CARRY_AT + 10;
    const POINT_AT = EXTRACT_AT + 5;

    const crimeTarget: CrimeTargetRecord = {
      id: CRIME_TARGET_ID_BASE + 1023,
      kind: ObjectKind.CrimeTarget,
      state: packCrimeTargetState(CrimeTargetPhase.Open, true),
      targetType: CrimeTargetType.Atm,
      x: quantizePos(-12.5),
      y: quantizePos(1),
      z: quantizePos(40),
      yaw: 64,
    };
    const camera: CameraRecord = {
      id: CAMERA_ID_BASE,
      kind: ObjectKind.Camera,
      state: 0,
      x: quantizePos(3),
      y: quantizePos(4),
      z: quantizePos(5),
      yaw: 255,
    };
    const bag: BagRecord = {
      id: BAG_ID_BASE + 1023,
      kind: ObjectKind.Bag,
      state: BAG_STATE_REACHABLE,
      tier: LootTier.Crate,
      x: quantizePos(1),
      y: 0,
      z: quantizePos(-1),
    };
    const helicopter: HelicopterRecord = {
      id: HELICOPTER_ID,
      kind: ObjectKind.Helicopter,
      state: 0,
      x: quantizePos(100),
      y: quantizePos(80),
      z: quantizePos(-100),
      yaw: 3,
    };
    const objects: SnapshotMessage = { ...base, objects: [crimeTarget, camera, bag, helicopter] };

    it('kodiert und dekodiert Delikt-Ziel, Kamera, Tasche und Hubschrauber', () => {
      const bytes = encodeSnapshot(objects);
      expect(decodeSnapshot(bytes)).toEqual(objects);
      // objectRecordSize nennt genau die Bytes, die der Encoder schreibt.
      expect(bytes.byteLength).toBe(SNAPSHOT_HEADER_BYTES + 1 + 14 + 13 + 13 + 13);
      expect([crimeTarget, camera, bag, helicopter].map(objectRecordSize)).toEqual([
        14, 13, 13, 13,
      ]);
      for (let state = 0; state <= 7; state++) {
        const message: SnapshotMessage = { ...base, objects: [{ ...crimeTarget, state }] };
        expect(decodeSnapshot(encodeSnapshot(message))).toEqual(message);
        expect(
          packCrimeTargetState(
            unpackCrimeTargetState(state).phase,
            unpackCrimeTargetState(state).alarm,
          ),
        ).toBe(state);
      }
      for (const type of Object.values(CrimeTargetType)) {
        const message: SnapshotMessage = {
          ...base,
          objects: [{ ...crimeTarget, targetType: type }],
        };
        expect(decodeSnapshot(encodeSnapshot(message))).toEqual(message);
      }
      const bagOff: SnapshotMessage = {
        ...base,
        objects: [{ ...bag, state: 0, tier: LootTier.Bag }],
      };
      expect(decodeSnapshot(encodeSnapshot(bagOff))).toEqual(bagOff);
    });

    it('nennt an einer Tasche nie Besitzer, Team, Inhalt, Wert oder Restzeit', () => {
      expect(Object.keys(bag).sort()).toEqual(['id', 'kind', 'state', 'tier', 'x', 'y', 'z']);
      const leaky = { ...bag, owner: 7, team: 3, value: 9000, items: [1, 2], expireTick: 99 };
      const bytes = encodeSnapshot({ ...base, objects: [leaky] });
      expect(bytes.byteLength).toBe(SNAPSHOT_HEADER_BYTES + 1 + 13);
      expect(decodeSnapshot(bytes).objects[0]).toEqual(bag);
    });

    it('lässt Taschen und den Hubschrauber über Removed verschwinden, feste Objekte nie', () => {
      const removed: SnapshotMessage = { ...base, removed: [bag.id, HELICOPTER_ID, 300] };
      expect(decodeSnapshot(encodeSnapshot(removed))).toEqual(removed);
      for (const id of [crimeTarget.id, camera.id, DOOR_ID_BASE, CONTAINER_ID_BASE, 0xfc01]) {
        expect(() => encodeSnapshot({ ...base, removed: [id] })).toThrow(/Ungültiges Handle/);
        rejects(
          { ...base, removed: [300] },
          (v) => v.setUint16(FIRST_AT, id, true),
          /Ungültiges Handle/,
        );
      }
    });

    it('Objekte: ID aus dem falschen Bereich, unbekannter Zustand und unbekannte Art', () => {
      const one = (record: ObjectRecord): SnapshotMessage => ({ ...base, objects: [record] });
      const E = FIRST_AT;
      for (const id of [CONTAINER_ID_BASE, CAMERA_ID_BASE, 0xfc01]) {
        rejects(one(crimeTarget), (v) => v.setUint16(E, id, true), /Delikt-Ziel mit ungültiger ID/);
      }
      for (const id of [CRIME_TARGET_ID_BASE, BAG_ID_BASE]) {
        rejects(one(camera), (v) => v.setUint16(E, id, true), /Kamera mit ungültiger ID/);
      }
      for (const id of [CAMERA_ID_BASE, HELICOPTER_ID, 0xfc01, 0xffff]) {
        rejects(one(bag), (v) => v.setUint16(E, id, true), /Tasche mit ungültiger ID/);
      }
      for (const id of [BAG_ID_BASE, 0xfc01, 0xffff]) {
        rejects(one(helicopter), (v) => v.setUint16(E, id, true), /Hubschrauber mit ungültiger ID/);
      }
      for (const state of [8, 0xff]) {
        rejects(one(crimeTarget), (v) => v.setUint8(E + 3, state), /Zustand eines Ziels/);
      }
      for (const type of [0, 4, 255]) {
        rejects(one(crimeTarget), (v) => v.setUint8(E + 4, type), /Art eines Delikt-Ziels/);
      }
      // Gehackte Kameras kommen erst mit M6.
      for (const state of [1, 255]) {
        rejects(one(camera), (v) => v.setUint8(E + 3, state), /Zustand einer Kamera/);
        rejects(one(helicopter), (v) => v.setUint8(E + 3, state), /Zustand des Hubschraubers/);
      }
      for (const state of [2, 255]) {
        rejects(one(bag), (v) => v.setUint8(E + 3, state), /Zustand einer Tasche/);
      }
      for (const tier of [0, 3, 255]) {
        rejects(one(bag), (v) => v.setUint8(E + 4, tier), /Stufe einer Tasche/);
      }
    });

    it('kodiert Self.Carry, Self.Extract und Self.Gear mit allen Grenzwerten', () => {
      expect(decodeSnapshot(encodeSnapshot(withSelf))).toEqual(withSelf);
      const noPoints: SelfState = { ...self, extract: emptyExtract(), carry: emptyCarry() };
      const message: SnapshotMessage = { ...base, selfMask: FOOT_MASK, self: noPoints };
      expect(decodeSnapshot(encodeSnapshot(message))).toEqual(message);
      const four: SelfState = {
        ...self,
        extract: {
          point: 0,
          phase: ExtractPhase.None,
          left: 0,
          points: [1, 2, 3, 4].map((id) => ({ id, x: id, z: -id, radius: 1, flags: 3 })),
        },
      };
      const withFour: SnapshotMessage = { ...base, selfMask: SelfField.Extract, self: four };
      expect(decodeSnapshot(encodeSnapshot(withFour)).self.extract).toEqual(four.extract);
    });

    it('lehnt ungültige Beute ab: über 12 Stücke, unbekannte Flags, Last ohne Stücke', () => {
      for (const items of [13, 255]) {
        rejects(withSelf, (v) => v.setUint8(CARRY_AT, items), /getragene Stücke/);
      }
      for (const flags of [4, 0x80, 0xff]) {
        rejects(withSelf, (v) => v.setUint8(CARRY_AT + 9, flags), /Flags der Beute/);
      }
      rejects(withSelf, (v) => v.setUint8(CARRY_AT, 0), /Last ohne Beute/);
    });

    it('lehnt ungültige Extraction ab: Phase, Punkt, mehr als 4, doppelt, Radius 0, Flags', () => {
      for (const phase of [3, 255]) {
        rejects(withSelf, (v) => v.setUint8(EXTRACT_AT + 1, phase), /Phase der Extraction/);
      }
      for (const point of [7, 255]) {
        rejects(withSelf, (v) => v.setUint8(EXTRACT_AT, point), /Extraction-Punkt/);
      }
      rejects(withSelf, (v) => v.setUint8(EXTRACT_AT, 0), /Punkt und Phase/);
      rejects(withSelf, (v) => v.setUint8(EXTRACT_AT + 1, ExtractPhase.None), /Punkt und Phase/);
      rejects(withSelf, (v) => v.setUint8(EXTRACT_AT + 4, 5), /Zu viele Extraction-Punkte/);
      for (const id of [0, 7, 255]) {
        rejects(withSelf, (v) => v.setUint8(POINT_AT, id), /Unbekannter Punkt/);
      }
      rejects(withSelf, (v) => v.setUint8(POINT_AT + 7, 6), /doppelt/);
      rejects(withSelf, (v) => v.setUint8(POINT_AT + 5, 0), /Radius/);
      for (const flags of [4, 0xff]) {
        rejects(withSelf, (v) => v.setUint8(POINT_AT + 6, flags), /Flags eines Extraction-Punkts/);
      }
      const idle: SnapshotMessage = {
        ...base,
        selfMask: SelfField.Extract,
        self: { ...self, extract: emptyExtract() },
      };
      rejects(idle, (v) => v.setUint16(SNAPSHOT_HEADER_BYTES - 1 + 2, 30, true), /Restzeit ohne/);
    });

    it('findet Änderungen an Beute, Extraction und Ladungen im Delta des eigenen Zustands', () => {
      const start = emptySelfState();
      expect(diffSelf(start, { ...start, carry: { ...emptyCarry() } })).toBe(0);
      expect(diffSelf(start, { ...start, carry: self.carry })).toBe(SelfField.Carry);
      expect(diffSelf(start, { ...start, extract: self.extract })).toBe(SelfField.Extract);
      expect(diffSelf(start, { ...start, charges: 1 })).toBe(SelfField.Gear);
      const moved = { ...self.extract, points: [{ ...self.extract.points[0]!, x: 0 }] };
      expect(diffSelf(self, { ...self, extract: moved })).toBe(SelfField.Extract);
      expect(
        diffSelf(self, { ...self, extract: { ...self.extract, points: [...self.extract.points] } }),
      ).toBe(0);
    });
  });
});

describe('Delta-Stand einer Entität', () => {
  it('liefert für eine neue Entität und nach einem zu weiten Sprung einen vollen Datensatz', () => {
    expect(diffEntityState(300, undefined, entityState)).toEqual(
      fullEntityRecord(300, entityState),
    );
    const far = { ...entityState, x: entityState.x + 40000 };
    expect(diffEntityState(300, entityState, far)?.mask).toBe(EntityField.Full);
  });

  it('liefert nichts, wenn sich nichts geändert hat', () => {
    expect(diffEntityState(300, entityState, { ...entityState })).toBeNull();
  });

  it('wählt Pos8 bis 127 Schritte (rund 2 m) und darüber Pos16', () => {
    const near = { ...entityState, x: entityState.x + 127, z: entityState.z - 128 };
    expect(diffEntityState(300, entityState, near)?.mask).toBe(EntityField.Pos8);
    const further = { ...entityState, x: entityState.x + 128 };
    expect(diffEntityState(300, entityState, further)?.mask).toBe(EntityField.Pos16);
  });

  it('ergibt nach jedem Schritt wieder den vollen Zustand (2.000 zufällige Änderungen)', () => {
    let seed = 0x1234567;
    const next = (): number => {
      seed ^= seed << 13;
      seed ^= seed >>> 17;
      seed ^= seed << 5;
      return (seed >>> 0) / 0x100000000;
    };
    const pick = (count: number): number => Math.floor(next() * count);
    let server: EntityState = { ...entityState, y: 0 };
    let sent: EntityState | undefined;
    let client: EntityState | undefined;
    const masks = new Set<number>();
    for (let step = 0; step < 2000; step++) {
      const change: EntityState = { ...server };
      if (next() < 0.7) change.x += pick(41) - 20;
      if (next() < 0.2) change.y += pick(5) - 2;
      if (next() < 0.7) change.z += pick(801) - 400;
      if (next() < 0.01) change.x += 100000;
      if (next() < 0.5) change.yaw = pick(256);
      if (next() < 0.2) change.pose = pick(256);
      if (next() < 0.05) change.status = pick(6) as PlayerStatus;
      if (next() < 0.05)
        change.look = packLook({ weapon: pick(6), outfit: pick(64), loot: 0, hot: false, heat: 0 });
      if (next() < 0.1) {
        change.activity = pick(5) as Activity;
        change.left = pick(256);
      }
      server = change;
      // Nicht jeder Tick wird gesendet (Stufen, Budget): Das Delta gilt gegen den gesendeten Stand.
      if (next() < 0.3) continue;
      const record = diffEntityState(300, sent, server);
      if (record) {
        masks.add(record.mask);
        const wire = decodeSnapshot(encodeSnapshot({ ...base, entities: [record] })).entities[0]!;
        client = applyEntityRecord(client, wire);
      }
      sent = { ...server };
      expect(client).toEqual(server);
    }
    expect(masks.size).toBeGreaterThan(20);
    expect(masks.has(EntityField.Full)).toBe(true);
  });

  it('lehnt ein Delta für eine unbekannte Entität ab', () => {
    expect(() => applyEntityRecord(undefined, delta(300, EntityField.Yaw, { yaw: 3 }))).toThrow(
      /unbekannte Entität/,
    );
  });
});

describe('Delta des eigenen Zustands', () => {
  it('findet genau die geänderten Feldgruppen', () => {
    expect(diffSelf(self, { ...self })).toBe(0);
    expect(diffSelf(self, { ...self, state: { ...state, vy: 0 } })).toBe(SelfField.State);
    expect(diffSelf(self, { ...self, health: 5 })).toBe(SelfField.Health);
    expect(diffSelf(self, { ...self, status: PlayerStatus.Dead })).toBe(SelfField.Status);
    expect(diffSelf(self, { ...self, heat: 0 })).toBe(SelfField.Heat);
    expect(diffSelf(self, { ...self, ammo: 1 })).toBe(SelfField.Weapon);
    expect(diffSelf(self, { ...self, reserve: 1 })).toBe(SelfField.Weapon);
    expect(diffSelf(self, { ...self, burst: 1 })).toBe(SelfField.Burst);
    expect(diffSelf(self, { ...self, flags: 0 })).toBe(SelfField.Flags);
    expect(diffSelf(self, { ...self, activityLeft: 1 })).toBe(SelfField.Activity);
    expect(diffSelf(self, { ...self, hidePhase: HidePhase.Hidden })).toBe(SelfField.Hide);
    // Der Sitz ist leer wie im Startzustand, alles andere weicht ab.
    expect(diffSelf(emptySelfState(), self)).toBe(
      SELF_FIELD_MASK & ~SelfField.Seat & ~SelfField.Drive,
    );
    // Insassen haben kein State (selfFieldsFor): Ihre Lage ist der Sitz.
    expect(diffSelf(emptySelfState(), driver)).toBe(SELF_FIELD_MASK & ~SelfField.State);
    expect(selfFieldsFor(driver)).toBe(SELF_FIELD_MASK & ~SelfField.State);
    expect(selfFieldsFor(self)).toBe(SELF_FIELD_MASK & ~SelfField.Drive);
    const passenger: SelfState = { ...driver, seat: { ...driver.seat, seat: 2 } };
    expect(selfFieldsFor(passenger)).toBe(SELF_FIELD_MASK & ~SelfField.State & ~SelfField.Drive);
    // Der erste Snapshot lässt leere Sitz- und Polizei-Felder weg: Der Client beginnt mit ihnen.
    const foot: SelfState = { ...self, police: emptyPolice() };
    expect(fullSelfMask(foot)).toBe(
      SELF_FIELD_MASK & ~SelfField.Seat & ~SelfField.Drive & ~SelfField.Police,
    );
    expect(fullSelfMask(self)).toBe(SELF_FIELD_MASK & ~SelfField.Seat & ~SelfField.Drive);
    expect(fullSelfMask(driver)).toBe(selfFieldsFor(driver));
    expect(fullSelfMask({ ...passenger, police: emptyPolice() })).toBe(
      SELF_FIELD_MASK & ~SelfField.State & ~SelfField.Drive & ~SelfField.Police,
    );
    // Ein geänderter Zustand der Figur im Fahrzeug geht nicht hinaus.
    expect(diffSelf(driver, { ...driver, state: { ...driver.state, x: driver.state.x + 1 } })).toBe(
      0,
    );
    expect(diffSelf(self, { ...self, seat: driver.seat })).toBe(SelfField.Seat);
    expect(diffSelf(driver, { ...driver, drive: { ...driveState, tires: 0 } })).toBe(
      SelfField.Drive,
    );
    const sagged: SelfState['drive'] = {
      ...driveState,
      state: { ...driveState.state, susp: [0, 0, 0, 0] },
    };
    expect(diffSelf(driver, { ...driver, drive: sagged })).toBe(SelfField.Drive);
    const fewer = { ...self.police, sites: self.police.sites.slice(1) };
    expect(diffSelf(self, { ...self, police: fewer })).toBe(SelfField.Police);
    expect(
      diffSelf(self, { ...self, police: { ...self.police, sites: [...self.police.sites] } }),
    ).toBe(0);
  });

  it('sendet die Restzeit des Status nur, wenn sie vom eigenen Herunterzählen abweicht', () => {
    const before = { ...self, statusTicks: 100 };
    expect(diffSelf(before, { ...before, statusTicks: 97 }, 3)).toBe(0);
    expect(diffSelf(before, { ...before, statusTicks: 150 }, 3)).toBe(SelfField.Status);
    expect(diffSelf({ ...before, statusTicks: 2 }, { ...before, statusTicks: 0 }, 5)).toBe(0);
  });

  it('übernimmt beim Zusammenführen nur die Felder der Maske', () => {
    const merged = mergeSelf(emptySelfState(), SelfField.Weapon | SelfField.Hide, self);
    expect(merged).toMatchObject({
      slot: self.slot,
      ammo: 255,
      reserve: 65535,
      hideSpot: self.hideSpot,
      hidePhase: HidePhase.Leaving,
      health: 0,
      heat: 0,
    });
    expect(mergeSelf(emptySelfState(), SELF_FIELD_MASK, self)).toEqual(self);
    expect(mergeSelf(self, 0, emptySelfState())).toEqual(self);
  });
});

describe('Protokoll 5: Fahrzeuge, Passanten, Nagelgurte und Garagen', () => {
  const E = FIRST_AT;

  it('kodiert den Fahrer mit Sitz, Fahrzeugzustand und Polizei-Werkzeug verlustfrei', () => {
    const message: SnapshotMessage = { ...base, selfMask: DRIVER_MASK, self: driver };
    const bytes = encodeSnapshot(message);
    // Ohne State: Die Lage der Figur bleibt auf dem neutralen Wert.
    const expected = { ...message, self: mergeSelf(emptySelfState(), DRIVER_MASK, driver) };
    expect(decodeSnapshot(bytes)).toEqual(expected);
    expect(expected.self.drive).toEqual(driveState);
    expect(bytes.byteLength).toBe(SNAPSHOT_HEADER_BYTES + selfFieldsSize(DRIVER_MASK, driver));
    expect(VEHICLE_STATE_BYTES).toBe(73);
    expect(DRIVE_BYTES).toBe(75);
    expect(selfFieldsSize(SelfField.Seat)).toBe(5);
    expect(selfFieldsSize(SelfField.Drive)).toBe(75);
    expect(selfFieldsSize(SelfField.Police, self)).toBe(7 + 2 * 7);
    // Ohne Fahrzeug: leerer Sitz, leerer Zustand, kein Werkzeug.
    const empty = emptySelfState();
    expect(empty.seat).toEqual(emptySeat());
    expect(empty.drive).toEqual(emptyDrive());
    expect(empty.police).toEqual(emptyPolice());
    const plain: SnapshotMessage = {
      ...base,
      selfMask: SelfField.Seat | SelfField.Drive | SelfField.Police,
      self: { ...empty, seat: { vehicle: 300, seat: 0, model: 1, flags: 0 } },
    };
    expect(decodeSnapshot(encodeSnapshot(plain))).toEqual(plain);
  });

  it('sendet einer Figur im Fahrzeug keinen eigenen State und Drive nur dem Fahrer', () => {
    // Sonst gäbe es zwei Wahrheiten über die Lage: die der Figur und die des Fahrzeugs.
    expect(() =>
      encodeSnapshot({ ...base, selfMask: SelfField.State | SelfField.Seat, self: driver }),
    ).toThrow(/State für eine Figur im Fahrzeug/);
    const seatAt = SNAPSHOT_HEADER_BYTES - 1;
    const onFoot: SnapshotMessage = {
      ...base,
      selfMask: SelfField.State | SelfField.Seat,
      self,
    };
    rejects(
      onFoot,
      (v) => {
        v.setUint16(seatAt + 25, 300, true);
        v.setUint8(seatAt + 28, 1);
      },
      /State für eine Figur im Fahrzeug/,
    );
    const passengerSelf: SelfState = { ...driver, seat: { ...driver.seat, seat: 2 } };
    expect(() =>
      encodeSnapshot({
        ...base,
        selfMask: SelfField.Seat | SelfField.Drive,
        self: passengerSelf,
      }),
    ).toThrow(/ohne Fahrersitz/);
    const both: SnapshotMessage = {
      ...base,
      selfMask: SelfField.Seat | SelfField.Drive,
      self: driver,
    };
    rejects(both, (v) => v.setUint8(seatAt + 2, 1), /ohne Fahrersitz/);
  });

  it('lehnt ungültige Sitze ab: Sitz 4, Modell 0 und 8, unbekannte Flags, Team-Platz als Fahrzeug', () => {
    const seat: SnapshotMessage = { ...base, selfMask: SelfField.Seat, self: driver };
    const at = SNAPSHOT_HEADER_BYTES - 1;
    for (const index of [4, 255]) rejects(seat, (v) => v.setUint8(at + 2, index), /Sitz/);
    for (const model of [0, 8, 255]) rejects(seat, (v) => v.setUint8(at + 3, model), /Modell/);
    for (const flags of [8, 0x80]) rejects(seat, (v) => v.setUint8(at + 4, flags), /Sitz-Flags/);
    // Das eigene Fahrzeug kennt der Client nur als Handle, nie als Shard-ID oder Team-Platz.
    for (const vehicle of [1, 15, 255, HANDLE_MAX + 1, 0xffff]) {
      rejects(seat, (v) => v.setUint16(at, vehicle, true), /Handle/);
    }
    const none: SnapshotMessage = {
      ...base,
      selfMask: SelfField.Seat,
      self: { ...self, seat: emptySeat() },
    };
    rejects(none, (v) => v.setUint8(at + 2, 1), /Sitz ohne Fahrzeug/);
  });

  it('lehnt einen unmöglichen Fahrzeugzustand ab: NaN, über 45 m/s, schiefe Quaternion, Lenkung, Flags', () => {
    const drive: SnapshotMessage = { ...base, selfMask: SelfField.Drive, self: driver };
    const at = SNAPSHOT_HEADER_BYTES - 1;
    rejects(drive, (v) => v.setFloat32(at, Number.NaN, true), /Fließkommazahl/);
    rejects(drive, (v) => v.setFloat32(at + 28, 46, true), /Tempo/);
    rejects(drive, (v) => v.setFloat32(at + 24, 0.9, true), /Quaternion/);
    rejects(drive, (v) => v.setFloat32(at + 52, 1.5, true), /Lenkung/);
    rejects(drive, (v) => v.setFloat32(at + 56, -0.1, true), /Einfederung/);
    rejects(drive, (v) => v.setUint8(at + 72, 0x20), /Fahrzeug-Flags/);
    rejects(drive, (v) => v.setUint8(at + 73, VEHICLE_HEALTH_MAX + 1), /Zustand des Fahrzeugs/);
    rejects(drive, (v) => v.setUint8(at + 74, 0x10), /Reifen/);
    const tooFast: VehicleState = { ...driver.drive.state, vx: 40, vz: 40 };
    expect(() =>
      encodeSnapshot({
        ...drive,
        self: { ...driver, drive: { ...driver.drive, state: tooFast } },
      }),
    ).toThrow(/Tempo/);
  });

  it('lehnt ungültiges Polizei-Werkzeug ab: zu viele Gurte, Sperre 2, fünf Stellen, Stelle 0, doppelt', () => {
    const police: SnapshotMessage = { ...base, selfMask: SelfField.Police, self };
    const at = SNAPSHOT_HEADER_BYTES - 1;
    rejects(police, (v) => v.setUint8(at, MAX_OWN_SPIKES + 1), /Nagelgurte/);
    rejects(police, (v) => v.setUint8(at + 1, 2), /Sperre/);
    rejects(police, (v) => v.setUint8(at + 6, MAX_POLICE_SITES + 1), /Stellen/);
    rejects(police, (v) => v.setUint16(at + 7, 0, true), /Stelle/);
    rejects(police, (v) => v.setUint16(at + 7, SITE_ID_MAX + 1, true), /Stelle/);
    rejects(police, (v) => v.setUint16(at + 14, SITE_ID_MAX, true), /doppelt/);
  });

  it('kodiert Fahrzeuge im eigenen Abschnitt nach dem Team: voll 28 Byte, jedes Feld einzeln', () => {
    const message: SnapshotMessage = { ...snapshot, vehicles: [fullVehicle, vehicleDelta] };
    const bytes = encodeSnapshot(message);
    expect(decodeSnapshot(bytes)).toEqual(message);
    expect(vehicleRecordSize(VehicleField.Full)).toBe(28);
    const fields: [number, number][] = [
      [VehicleField.Pos8, 3],
      [VehicleField.Pos16, 6],
      [VehicleField.Rot, 4],
      [VehicleField.Drive, 2],
      [VehicleField.Look, 2],
      [VehicleField.Seats, 8],
    ];
    for (const [mask, extra] of fields) {
      expect(vehicleRecordSize(mask)).toBe(3 + extra);
      const one: VehicleRecord = { ...fullVehicle, mask, dx: 1, dy: -1, dz: 0 };
      const single: SnapshotMessage = { ...base, vehicles: [one] };
      const encoded = encodeSnapshot(single);
      expect(encoded.byteLength, String(mask)).toBe(SNAPSHOT_HEADER_BYTES + 1 + 3 + extra);
      expect(applyVehicleRecord(vehicleState, decodeSnapshot(encoded).vehicles[0]!)).toEqual(
        applyVehicleRecord(vehicleState, one),
      );
    }
    // Ein Fahrzeug nennt nie Besitzer, Inhalt, Zustand in Prozent, Fahrer-ID oder Shard-ID.
    expect(Object.keys(fullVehicle).sort()).toEqual(
      [
        'handle',
        'mask',
        'model',
        'x',
        'y',
        'z',
        'dx',
        'dy',
        'dz',
        'yaw',
        'pitch',
        'roll',
        'speed',
        'steer',
        'look',
        'seats',
      ].sort(),
    );
    const leaky = { ...fullVehicle, owner: 7, health: 33, loot: [1], vehicleId: 9 };
    const leakyBytes = encodeSnapshot({ ...base, vehicles: [leaky] });
    expect(leakyBytes.byteLength).toBe(SNAPSHOT_HEADER_BYTES + 1 + 28);
    expect(decodeSnapshot(leakyBytes).vehicles[0]).toEqual(fullVehicle);
  });

  it('ergibt nach jedem Delta eines Fahrzeugs wieder den vollen Stand (1.000 zufällige Änderungen)', () => {
    let seed = 0x1234567;
    const next = (): number => {
      seed ^= seed << 13;
      seed ^= seed >>> 17;
      seed ^= seed << 5;
      return (seed >>> 0) / 0x100000000;
    };
    const pick = (lo: number, hi: number): number => lo + Math.floor(next() * (hi - lo + 1));
    let server: VehicleRecordState = { ...vehicleState, seats: [0, 0, 0, 0] };
    let client: VehicleRecordState | undefined;
    for (let i = 0; i < 1000; i++) {
      const after: VehicleRecordState = {
        ...server,
        seats: [...server.seats] as typeof server.seats,
      };
      const what = pick(0, 6);
      if (what === 0) after.x += pick(-127, 127);
      if (what === 1) after.z += pick(-20000, 20000);
      if (what === 2) after.yaw = pick(0, 65535);
      if (what === 3) after.speed = pick(-90, 90);
      if (what === 4) after.look = pick(0, 0xffff);
      if (what === 5) after.seats = [pick(0, 1) * 300, 0, 0, pick(0, 1) * 5];
      if (what === 6) after.x += 9_000_000 > Math.abs(after.x) ? 0 : 0;
      const record = diffVehicleState(500, client ? server : undefined, after);
      if (record) {
        const decoded = decodeSnapshot(encodeSnapshot({ ...base, vehicles: [record] }));
        client = applyVehicleRecord(client, decoded.vehicles[0]!);
      }
      server = after;
      expect(client).toEqual(server);
    }
    expect(diffVehicleState(500, server, { ...server })).toBeNull();
    expect(diffVehicleState(500, server, { ...server, model: 1 })?.mask).toBe(VehicleField.Full);
    expect(diffVehicleState(500, server, { ...server, x: server.x + 40000 })?.mask).toBe(
      VehicleField.Full,
    );
    expect(() =>
      applyVehicleRecord(undefined, { ...fullVehicle, mask: VehicleField.Look }),
    ).toThrow(/unbekanntes Fahrzeug/);
  });

  it('Fahrzeug: ungültiges Handle, Maske, Modell, Neigung, Tempo, Insassen und doppelte Handles', () => {
    const one: SnapshotMessage = { ...base, vehicles: [fullVehicle] };
    for (const handle of [0, 15, 255, HANDLE_MAX + 1, 0xffff]) {
      rejects(one, (v) => v.setUint16(E, handle, true), /Handle/);
    }
    rejects(one, (v) => v.setUint8(E + 2, 0), /ohne Felder/);
    rejects(one, (v) => v.setUint8(E + 2, 0x80), /Unbekanntes Feld/);
    rejects(one, (v) => v.setUint8(E + 2, VehicleField.Full | VehicleField.Look), /Full/);
    const moving: SnapshotMessage = {
      ...base,
      vehicles: [{ ...fullVehicle, mask: VehicleField.Pos8 }],
    };
    rejects(moving, (v) => v.setUint8(E + 2, VehicleField.Pos8 | VehicleField.Pos16), /schließen/);
    for (const model of [0, 8, 255]) rejects(one, (v) => v.setUint8(E + 3, model), /Modell/);
    rejects(one, (v) => v.setInt8(E + 3 + 1 + 8 + 2, -128), /Neigung/);
    rejects(one, (v) => v.setInt8(E + 3 + 1 + 8 + 3, -128), /Neigung/);
    rejects(one, (v) => v.setInt8(E + 3 + 1 + 8 + 4, 91), /Tempo/);
    rejects(one, (v) => v.setInt8(E + 3 + 1 + 8 + 5, -128), /Lenkung/);
    const seatsAt = E + 3 + 1 + 8 + 8;
    for (const occupant of [16, 255, HANDLE_MAX + 1, 0xffff]) {
      rejects(one, (v) => v.setUint16(seatsAt + 2, occupant, true), /Insasse/);
    }
    rejects(one, (v) => v.setUint16(seatsAt + 2, HANDLE_MIN, true), /zwei Sitzen/);
    // Ein Handle ist entweder eine Entität oder ein Fahrzeug, nie beides.
    const clash: SnapshotMessage = {
      ...base,
      entities: [full],
      vehicles: [{ ...fullVehicle, handle: full.handle }],
    };
    expect(() => encodeSnapshot(clash)).toThrow(/zugleich/);
    const two: SnapshotMessage = {
      ...base,
      entities: [full],
      vehicles: [{ ...fullVehicle, handle: 400 }],
    };
    const at = SNAPSHOT_HEADER_BYTES + 1 + 19 + 1;
    rejects(two, (v) => v.setUint16(at, full.handle, true), /zugleich/);
    const pair: SnapshotMessage = {
      ...base,
      vehicles: [fullVehicle, { ...fullVehicle, handle: 400 }],
    };
    rejects(pair, (v) => v.setUint16(E + 28, fullVehicle.handle, true), /doppelt/);
    for (const value of [-129, 128]) {
      expect(() =>
        encodeSnapshot({
          ...base,
          vehicles: [{ ...fullVehicle, mask: VehicleField.Pos8, dx: value }],
        }),
      ).toThrow(/Pos8/);
    }
  });

  it('packt das Aussehen eines Fahrzeugs in 16 Bit und wieder zurück', () => {
    const look = {
      paint: 15,
      siren: true,
      light: false,
      flat: 0b1010,
      damage: VehicleDamageLevel.Wreck,
      tier: 2,
      mine: true,
      seizable: false,
    };
    expect(unpackVehicleLook(packVehicleLook(look))).toEqual(look);
    for (const value of [0, 1, 0x7fff, 0x8000, 0xffff]) {
      expect(packVehicleLook(unpackVehicleLook(value))).toBe(value);
    }
    expect(() => packVehicleLook({ ...look, paint: 16 })).toThrow(RangeError);
    expect(() => packVehicleLook({ ...look, flat: 16 })).toThrow(RangeError);
    expect(() => packVehicleLook({ ...look, tier: 4 })).toThrow(RangeError);
  });

  it('überträgt Passanten mit Outfit, ohne Status, Waffe, Beute oder Heat und nie in Stufe 0 oder 1', () => {
    const message: SnapshotMessage = { ...base, entities: [npcRecord, passenger] };
    expect(decodeSnapshot(encodeSnapshot(message))).toEqual(message);
    const one: SnapshotMessage = { ...base, entities: [npcRecord] };
    rejects(one, (v) => v.setUint8(E + 3 + 11, PlayerStatus.Dead), /Passant mit Status/);
    const withWeapon = packLook({ weapon: 1, outfit: 17, loot: 0, hot: false, heat: 0 });
    rejects(one, (v) => v.setUint16(E + 3 + 12, withWeapon, true), /Passant/);
    const hot = packLook({ weapon: 0, outfit: 17, loot: 0, hot: false, heat: 2 });
    rejects(one, (v) => v.setUint16(E + 3 + 12, hot, true), /Passant/);
    rejects(one, (v) => v.setUint8(E + 3 + 10, packPose(0, 0, 1)), /Stufe 0 oder 1/);
    rejects(one, (v) => v.setUint8(E + 3 + 14, Activity.Reload), /Passant mit Aktivität/);
    // Nur Passanten fliehen; eine Figur mit Flucht wäre ein Etikett für den Gegner.
    const runner = fullEntityRecord(300, { ...entityState, activity: Activity.Flee, left: 0 });
    expect(() => encodeSnapshot({ ...base, entities: [runner] })).toThrow(/Nur Passanten/);
    // Ein Delta prüft die Regeln am Stand danach.
    expect(() =>
      applyEntityRecord(npcState, delta(300, EntityField.Status, { status: PlayerStatus.Dead })),
    ).toThrow(/Passant/);
  });

  it('kennt Insassen nur als Sitz: kein Pos-Delta im Fahrzeug, Sitz 0 bis 3', () => {
    const one: SnapshotMessage = { ...base, entities: [passenger] };
    rejects(one, (v) => v.setUint8(E + 3 + 15, 4), /Sitz/);
    expect(() =>
      encodeSnapshot({
        ...base,
        entities: [
          delta(300, EntityField.Pos8 | EntityField.Activity, {
            dx: 1,
            activity: Activity.InVehicle,
            left: 1,
          }),
        ],
      }),
    ).toThrow(/Pos-Delta/);
    const seated: EntityState = { ...entityState, activity: Activity.InVehicle, left: 0 };
    expect(() => applyEntityRecord(seated, delta(300, EntityField.Pos8, { dx: 3 }))).toThrow(
      /Pos-Delta/,
    );
    // Einsteigen mit Ortswechsel geht immer als voller Datensatz hinaus.
    const moved = { ...seated, x: seated.x + 5 };
    expect(diffEntityState(300, entityState, moved)?.mask).toBe(EntityField.Full);
    expect(diffEntityState(300, seated, { ...seated, x: seated.x + 1 })?.mask).toBe(
      EntityField.Full,
    );
    expect(diffEntityState(300, seated, { ...seated, left: 2 })?.mask).toBe(EntityField.Activity);
  });

  it('kodiert Nagelgurt und Garage; nur Nagelgurte verschwinden über Removed', () => {
    const message: SnapshotMessage = { ...base, objects: [spike, garage] };
    const bytes = encodeSnapshot(message);
    expect(decodeSnapshot(bytes)).toEqual(message);
    expect([spike, garage].map(objectRecordSize)).toEqual([13, 14]);
    expect(bytes.byteLength).toBe(SNAPSHOT_HEADER_BYTES + 1 + 13 + 14);
    for (const state of [0, SpikeState.Armed, SpikeState.Triggered]) {
      const one: SnapshotMessage = { ...base, objects: [{ ...spike, state }] };
      expect(decodeSnapshot(encodeSnapshot(one))).toEqual(one);
    }
    const gone: SnapshotMessage = { ...base, removed: [spike.id] };
    expect(decodeSnapshot(encodeSnapshot(gone))).toEqual(gone);
    expect(() => encodeSnapshot({ ...base, removed: [garage.id] })).toThrow(/Ungültiges Handle/);
    // Ein Nagelgurt nennt nie, wer ihn gelegt hat.
    expect(Object.keys(spike).sort()).toEqual(['id', 'kind', 'state', 'x', 'y', 'yaw', 'z']);
  });

  it('Nagelgurt und Garage: ID aus dem falschen Bereich, unbekannter Zustand und Art', () => {
    const withSpike: SnapshotMessage = { ...base, objects: [spike] };
    const withGarage: SnapshotMessage = { ...base, objects: [garage] };
    for (const id of [GARAGE_ID_BASE, BAG_ID_BASE, SPIKE_ID_BASE + 256, 0xffff]) {
      rejects(withSpike, (v) => v.setUint16(E, id, true), /Nagelgurt mit ungültiger ID/);
    }
    for (const id of [SPIKE_ID_BASE, HELICOPTER_ID, 0xfc01, GARAGE_ID_BASE + 0x70]) {
      rejects(withGarage, (v) => v.setUint16(E, id, true), /Garage mit ungültiger ID/);
    }
    for (const state of [4, 0xff]) {
      rejects(withSpike, (v) => v.setUint8(E + 3, state), /Nagelgurts/);
    }
    for (const state of [1, 0xff]) {
      rejects(withGarage, (v) => v.setUint8(E + 3, state), /Zustand einer Garage/);
    }
    for (const type of [0, 3, 255]) {
      rejects(withGarage, (v) => v.setUint8(E + 4, type), /Art einer Garage/);
    }
  });
});
