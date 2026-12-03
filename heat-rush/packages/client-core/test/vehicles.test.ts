import {
  LEAD_UNKNOWN,
  SELF_FIELD_MASK,
  SelfField,
  VehicleField,
  emptySelfState,
  fullVehicleRecord,
  type SnapshotMessage,
  type VehicleRecordState,
} from '@heatrush/protocol';
import { describe, expect, it } from 'vitest';
import { SnapshotState } from '../src/snapshot';

/** Seit M5: Fahrzeuge im Stand des Clients (docs/design/M5.md 2.3, 6). */

const CAR: VehicleRecordState = {
  model: 1,
  x: 640,
  y: 32,
  z: -128,
  yaw: 1000,
  pitch: 0,
  roll: 0,
  speed: 10,
  steer: 0,
  look: 0,
  seats: [0, 0, 0, 0],
};

/** Erster Snapshot zu Fuß: ohne Drive, ohne leeren Sitz und ohne leere Polizei-Werkzeuge. */
const FOOT_SELF_MASK = SELF_FIELD_MASK & ~SelfField.Drive & ~SelfField.Seat & ~SelfField.Police;

function snapshot(tick: number, extras: Partial<SnapshotMessage>): SnapshotMessage {
  return {
    type: 'snapshot',
    tick,
    lead: LEAD_UNKNOWN,
    selfMask: tick === 1 ? FOOT_SELF_MASK : 0,
    self: emptySelfState(),
    removed: [],
    entities: [],
    vehicles: [],
    objects: [],
    team: [],
    ...extras,
  };
}

describe('Fahrzeuge im SnapshotState', () => {
  it('übernimmt volle Datensätze, wendet Deltas an und entfernt über Removed', () => {
    const state = new SnapshotState();
    const first = state.apply(snapshot(1, { vehicles: [fullVehicleRecord(300, CAR)] }));
    expect(first.vehicles).toEqual([{ handle: 300, state: CAR, full: true }]);
    const delta = { ...fullVehicleRecord(300, CAR), mask: VehicleField.Pos8, dx: 4, dy: 0, dz: -2 };
    const next = state.apply(snapshot(2, { vehicles: [delta] }));
    expect(next.vehicles[0]!.state).toMatchObject({ x: 644, z: -130 });
    expect(next.vehicles[0]!.full).toBe(false);
    state.apply(snapshot(3, { removed: [300] }));
    expect(state.vehicles.size).toBe(0);
  });

  it('lehnt ein Delta für ein unbekanntes Fahrzeug ab und lässt den Stand unberührt', () => {
    const state = new SnapshotState();
    state.apply(snapshot(1, { vehicles: [fullVehicleRecord(300, CAR)] }));
    const delta = { ...fullVehicleRecord(301, CAR), mask: VehicleField.Pos8, dx: 1, dy: 0, dz: 0 };
    expect(() => state.apply(snapshot(2, { vehicles: [delta] }))).toThrow(/unbekanntes Fahrzeug/);
    // Ein Delta für ein Fahrzeug, das derselbe Snapshot entfernt, ebenso.
    const own = { ...delta, handle: 300 };
    expect(() => state.apply(snapshot(2, { removed: [300], vehicles: [own] }))).toThrow();
    expect(state.tick).toBe(1);
    expect(state.vehicles.get(300)).toEqual(CAR);
  });

  it('verlangt im ersten Snapshot den ganzen eigenen Zustand nach dem Sitz (ohne Drive zu Fuß)', () => {
    const state = new SnapshotState();
    // Mit Drive, aber zu Fuß: Das ist nicht "ganz", sondern falsch.
    expect(() => state.apply({ ...snapshot(1, {}), selfMask: SELF_FIELD_MASK })).toThrow();
    // Ein leerer Sitz gehört nicht in den ersten Snapshot (fullSelfMask), ebenso wenig wie Drive.
    const withSeat = { ...snapshot(1, {}), selfMask: FOOT_SELF_MASK | SelfField.Seat };
    expect(() => state.apply(withSeat)).toThrow();
    // Im Fahrzeug fehlt State, dafür steht der Sitz darin.
    const seated = emptySelfState();
    seated.seat = { vehicle: 300, seat: 1, model: 1, flags: 0 };
    const passenger = {
      ...snapshot(1, {}),
      self: seated,
      selfMask: FOOT_SELF_MASK & ~SelfField.State,
    };
    expect(() => state.apply(passenger)).toThrow();
    expect(() => state.apply(snapshot(1, {}))).not.toThrow();
  });
});
