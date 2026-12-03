import {
  BAG_ID_BASE,
  BAG_STATE_REACHABLE,
  CAMERA_ID_BASE,
  CRIME_TARGET_ID_BASE,
  CrimeKind,
  CrimeTargetPhase,
  CrimeTargetType,
  EntityKind,
  EventType,
  ExtractPhase,
  ExtractPointFlag,
  HANDLE_MIN,
  HELICOPTER_ID,
  HitZone,
  IncidentState,
  LootTier,
  ObjectKind,
  POS_UNIT,
  SelfField,
  decodeServerMessage,
  emptySelfState,
  encodeServerMessage,
  fullEntityRecord,
  packCrimeTargetState,
  quantizePos,
  selfFieldsSize,
  type BagRecord,
  type CameraRecord,
  type CrimeTargetRecord,
  type HelicopterRecord,
  type SnapshotMessage,
} from '@heatrush/protocol';
import { findPosition } from '@heatrush/redteam';
import { describe, expect, it } from 'vitest';
import { positionFields } from '../src/check';

/** Stelle der Lage (i24/i16/i24) eines Datensatzes, gefunden in den Bytes selbst. */
function placeOffset(bytes: Uint8Array, place: { x: number; y: number; z: number }): number {
  const hits = findPosition(
    bytes,
    { x: place.x / POS_UNIT, y: place.y / POS_UNIT, z: place.z / POS_UNIT },
    0,
  ).filter((hit) => hit.encoding === 'i24');
  expect(hits).toHaveLength(1);
  return hits[0]!.offset;
}

const crimeTarget: CrimeTargetRecord = {
  id: CRIME_TARGET_ID_BASE + 3,
  kind: ObjectKind.CrimeTarget,
  state: packCrimeTargetState(CrimeTargetPhase.Open, true),
  targetType: CrimeTargetType.Atm,
  x: quantizePos(-41.35),
  y: quantizePos(1.3),
  z: quantizePos(87.5),
  yaw: 192,
};
const bag: BagRecord = {
  id: BAG_ID_BASE + 17,
  kind: ObjectKind.Bag,
  state: BAG_STATE_REACHABLE,
  tier: LootTier.Bag,
  x: quantizePos(12.75),
  y: quantizePos(0.3),
  z: quantizePos(-63.5),
};
const camera: CameraRecord = {
  id: CAMERA_ID_BASE + 2,
  kind: ObjectKind.Camera,
  state: 0,
  x: quantizePos(118),
  y: quantizePos(4),
  z: quantizePos(-168),
  yaw: 64,
};
const helicopter: HelicopterRecord = {
  id: HELICOPTER_ID,
  kind: ObjectKind.Helicopter,
  state: 0,
  x: quantizePos(-70.25),
  y: quantizePos(60),
  z: quantizePos(140.5),
  yaw: 10,
};

describe('Feldgrenzen des Mitschnitts mit Protokoll 4', () => {
  it('Feldgrenzen stimmen mit Self.Extract und neuen Objekten', () => {
    // Ein Räuber mit Beute: Self.Extract nennt zwei Punkte. Ohne self zählte die Länge keinen,
    // jedes Paket eines Beuteträgers galt dann als Formatfehler.
    const self = emptySelfState();
    self.state = { x: 5.5, y: 0.05, z: -20.25, vx: 0, vy: 0, vz: 0, flags: 0 };
    self.carry = { items: 2, weight: 10, volume: 15, value: 700, flags: 0 };
    self.extract = {
      point: 0,
      phase: ExtractPhase.None,
      left: 0,
      points: [
        { id: 2, x: 160, z: 368, radius: 6, flags: 0 },
        { id: 6, x: -256, z: 192, radius: 3, flags: ExtractPointFlag.SmallOnly },
      ],
    };
    const mask = SelfField.State | SelfField.Carry | SelfField.Extract;
    const figure = fullEntityRecord(HANDLE_MIN + 4, {
      kind: EntityKind.Character,
      x: quantizePos(30.5),
      y: quantizePos(0.05),
      z: quantizePos(-12),
      yaw: 0,
      pose: 0,
      status: 0,
      look: 0,
      activity: 0,
      left: 0,
    });
    const message: SnapshotMessage = {
      type: 'snapshot',
      tick: 1234,
      lead: 2,
      selfMask: mask,
      self,
      removed: [],
      entities: [figure],
      vehicles: [],
      objects: [crimeTarget, bag, camera, helicopter],
      team: [],
    };
    const bytes = encodeServerMessage(message);
    const decoded = decodeServerMessage(bytes);
    expect(decoded.type).toBe('snapshot');
    if (decoded.type !== 'snapshot') return;
    expect(selfFieldsSize(mask, decoded.self)).toBe(selfFieldsSize(mask) + 14);

    const fields = positionFields(decoded, bytes.byteLength);
    expect(fields).not.toBeNull();
    // Eigener Zustand als f32 direkt hinter Opcode, Tick, Vorlauf und Maske.
    expect(fields!.has(8 * 2 + 1)).toBe(true);
    expect(fields!.has(placeOffset(bytes, figure) * 2)).toBe(true);
    expect(fields!.has(placeOffset(bytes, crimeTarget) * 2)).toBe(true);
    expect(fields!.has(placeOffset(bytes, bag) * 2)).toBe(true);
    expect(fields!.has(placeOffset(bytes, camera) * 2)).toBe(true);
    expect(fields!.has(placeOffset(bytes, helicopter) * 2)).toBe(true);
    // Eigener Zustand, Figur und vier Objekte: sonst nichts.
    expect(fields!.size).toBe(6);
  });

  it('ein abgeschnittenes Paket passt nicht zu den Feldgrenzen', () => {
    const self = emptySelfState();
    self.carry = { items: 1, weight: 5, volume: 5, value: 200, flags: 0 };
    self.extract = {
      point: 0,
      phase: ExtractPhase.None,
      left: 0,
      points: [{ id: 1, x: -368, z: -200, radius: 6, flags: 0 }],
    };
    const message: SnapshotMessage = {
      type: 'snapshot',
      tick: 9,
      lead: 0,
      selfMask: SelfField.Extract,
      self,
      removed: [],
      entities: [],
      vehicles: [],
      objects: [bag],
      team: [],
    };
    const bytes = encodeServerMessage(message);
    const decoded = decodeServerMessage(bytes);
    expect(positionFields(decoded, bytes.byteLength)).not.toBeNull();
    // Ein Byte mehr oder weniger als gezählt: Die Grenzen stimmen dann nicht.
    expect(positionFields(decoded, bytes.byteLength - 1)).toBeNull();
    expect(positionFields(decoded, bytes.byteLength + 1)).toBeNull();
  });

  it('ein Lagebild (Incident) hat genaue Grenzen und keine Position mit drei Achsen', () => {
    const bytes = encodeServerMessage({
      type: 'events',
      tick: 77,
      events: [
        {
          type: EventType.Incident,
          state: IncidentState.New,
          crime: CrimeKind.Kiosk,
          heat: 2,
          x: 244,
          z: -96,
          seenX: 250,
          seenZ: -90,
          seenAge: 12,
          // Seit Protokoll 5: Modell und Lack der letzten Sichtung (0 = zu Fuß).
          seenModel: 0,
          seenPaint: 0,
          extract: 0,
          exX: 0,
          exZ: 0,
        },
        { type: EventType.HitConfirm, zone: HitZone.Torso, lethal: false },
      ],
    });
    const decoded = decodeServerMessage(bytes);
    const fields = positionFields(decoded, bytes.byteLength);
    expect(fields).not.toBeNull();
    expect(fields!.size).toBe(0);
  });
});
