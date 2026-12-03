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
  emptyCarry,
  emptyExtract,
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
};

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
};

const snapshot: SnapshotMessage = {
  ...base,
  selfMask: SELF_FIELD_MASK,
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
      selfFieldsSize(SELF_FIELD_MASK, self) +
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
    expect(selfFieldsSize(SELF_FIELD_MASK)).toBe(43 + 10 + 1 + 5);
    expect(selfFieldsSize(SELF_FIELD_MASK, self)).toBe(43 + 10 + 1 + 5 + 2 * 7);
    const full = {
      ...self,
      extract: { ...self.extract, points: [...self.extract.points, ...self.extract.points] },
    };
    expect(selfFieldsSize(SELF_FIELD_MASK, full)).toBe(43 + 10 + 1 + 5 + 4 * 7);
    expect(objectRecordSize(door)).toBe(4);
    expect(objectRecordSize(container)).toBe(14);
    // 79 bewegte Figuren passen mit dem eigenen Zustand in ein Paket.
    const entities = Array.from({ length: 79 }, (_, i) =>
      delta(HANDLE_MIN + i, EntityField.Pos8 | EntityField.Yaw, { dx: 1, yaw: i }),
    );
    const bytes = encodeSnapshot({ ...snapshot, removed: [], objects: [], team: [], entities });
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
    const withSelf: SnapshotMessage = { ...base, selfMask: SELF_FIELD_MASK, self };
    const oneFull: SnapshotMessage = { ...base, entities: [full] };
    /** Im Datensatz ab FIRST_AT: handle 0..1, mask 2, dann die Felder. */
    const E = FIRST_AT;

    it('selfMask: jedes der Bits 12 bis 15', () => {
      for (let bit = 12; bit <= 15; bit++) {
        rejects(base, (v) => v.setUint16(6, 1 << bit, true), /Unbekannte Self-Felder/);
        expect(() => encodeSnapshot({ ...base, selfMask: 1 << bit })).toThrow(ProtocolError);
      }
    });

    it('sections: jedes unbekannte Bit', () => {
      for (const bit of [0x10, 0x20, 0x40, 0x80]) {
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

    it('Entität: unbekannte Art (Fahrzeug und NPC kommen erst mit M5)', () => {
      for (const kind of [0, EntityKind.Vehicle, EntityKind.Npc, 4, 255]) {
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
      for (const activity of [10, 11, 255]) {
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
      for (const kind of [0, 7, 255]) {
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
      for (const activity of [10, 255]) {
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
      encodeSnapshot({ ...base, selfMask: SELF_FIELD_MASK, self }),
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
    const withSelf: SnapshotMessage = { ...base, selfMask: SELF_FIELD_MASK, self };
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
      const message: SnapshotMessage = { ...base, selfMask: SELF_FIELD_MASK, self: noPoints };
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
    expect(diffSelf(emptySelfState(), self)).toBe(SELF_FIELD_MASK);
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
