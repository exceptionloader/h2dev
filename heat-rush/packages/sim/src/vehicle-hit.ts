import type { VehicleState } from '@heatrush/protocol';
import { tireHalfWidth } from './vehicle';
import type { VehicleDef } from './vehicle-types';
import type { Vec3 } from './vec';

/**
 * Teile eines Fahrzeugs für Schüsse (docs/design/M5.md 4.10): Die Karosserie hält auf, ein Rad
 * macht den Reifen platt, die Kabine (Scheiben) lässt durch. Insassen trifft der Server nur durch
 * die Kabine. Die Zahlen sind keine Protokoll-Werte (dort HitConfirm.zone 4 und 5).
 */
export const VehiclePart = {
  Body: 1,
  Cabin: 2,
  Wheel: 3,
} as const;
export type VehiclePart = (typeof VehiclePart)[keyof typeof VehiclePart];

export interface VehicleHit {
  part: VehiclePart;
  /** Rad 0..3 (vorn links, vorn rechts, hinten links, hinten rechts), sonst -1. */
  wheel: number;
  /** Distanz in Längen von dir. */
  distance: number;
}

/** Unterhalb dieses Betrags gilt eine Richtungskomponente als parallel zur Quaderfläche. */
const PARALLEL = 1e-12;

/** Nahe Grenze des Strahls in einem achsenparallelen Quader oder null (wie rayVsCharacter). */
function slab(
  ox: number,
  oy: number,
  oz: number,
  dx: number,
  dy: number,
  dz: number,
  cx: number,
  cy: number,
  cz: number,
  hx: number,
  hy: number,
  hz: number,
  maxDistance: number,
): number | null {
  let near = 0;
  let far = maxDistance;
  const axes = [
    [ox, dx, cx - hx, cx + hx],
    [oy, dy, cy - hy, cy + hy],
    [oz, dz, cz - hz, cz + hz],
  ] as const;
  for (const [origin, direction, min, max] of axes) {
    if (Math.abs(direction) < PARALLEL) {
      if (origin < min || origin > max) return null;
      continue;
    }
    let t0 = (min - origin) / direction;
    let t1 = (max - origin) / direction;
    if (t0 > t1) {
      const swap = t0;
      t0 = t1;
      t1 = swap;
    }
    if (t0 > near) near = t0;
    if (t1 < far) far = t1;
    if (near > far) return null;
  }
  return near;
}

/**
 * Strahl gegen ein Fahrzeug: Karosserie (hull), Kabine (cabin) und vier Räder (Quader um die
 * Radmitte aus der Einfederung des Zustands). Gerechnet wird im Fahrzeug-Koordinatensystem.
 * Getroffen ist das nächste Teil. Bei gleicher Distanz gewinnt die Karosserie vor dem Rad vor der
 * Kabine: Ein Gleichstand geht nie zugunsten des Schützen aus. Beginnt der Strahl in einem Teil,
 * ist die Distanz 0.
 *
 * Für Schüsse auf zurückgespulte Fahrzeuge (vehicles.rewind im Server). Ungültige Werte
 * (NaN, unendlich) treffen nie.
 */
export function rayVsVehicle(
  origin: Vec3,
  dir: Vec3,
  state: VehicleState,
  def: VehicleDef,
  maxDistance: number,
): VehicleHit | null {
  if (!(maxDistance >= 0)) return null;
  const relX = origin.x - state.x;
  const relY = origin.y - state.y;
  const relZ = origin.z - state.z;
  const { qx, qy, qz, qw } = state;
  if (
    !Number.isFinite(relX + relY + relZ) ||
    !Number.isFinite(dir.x + dir.y + dir.z) ||
    !Number.isFinite(qx + qy + qz + qw)
  ) {
    return null;
  }
  const qLength = Math.sqrt(qx * qx + qy * qy + qz * qz + qw * qw);
  if (!(qLength > 0.5)) return null;
  // Rückwärts drehen mit der konjugierten Quaternion.
  const ix = -qx / qLength;
  const iy = -qy / qLength;
  const iz = -qz / qLength;
  const iw = qw / qLength;
  const local = (vx: number, vy: number, vz: number): [number, number, number] => {
    const cx = iy * vz - iz * vy + iw * vx;
    const cy = iz * vx - ix * vz + iw * vy;
    const cz = ix * vy - iy * vx + iw * vz;
    return [
      vx + 2 * (iy * cz - iz * cy),
      vy + 2 * (iz * cx - ix * cz),
      vz + 2 * (ix * cy - iy * cx),
    ];
  };
  const [ox, oy, oz] = local(relX, relY, relZ);
  const [dx, dy, dz] = local(dir.x, dir.y, dir.z);

  let best: VehicleHit | null = null;
  const consider = (part: VehiclePart, wheel: number, distance: number | null): void => {
    if (distance === null) return;
    // Teile in Reihenfolge des Vorrangs: Nur ein echt näheres Teil ersetzt ein früheres.
    if (best === null || distance < best.distance) best = { part, wheel, distance };
  };

  const hull = def.hull;
  consider(
    VehiclePart.Body,
    -1,
    slab(
      ox,
      oy,
      oz,
      dx,
      dy,
      dz,
      hull.center.x,
      hull.center.y,
      hull.center.z,
      hull.half.x,
      hull.half.y,
      hull.half.z,
      maxDistance,
    ),
  );
  const tire = tireHalfWidth(def);
  for (let wheel = 0; wheel < 4; wheel++) {
    const mount = def.wheels[wheel as 0 | 1 | 2 | 3];
    const compression = (state.susp[wheel as 0 | 1 | 2 | 3] ?? 0) * def.suspTravel;
    const centerY = mount.y - (def.suspRest - compression);
    consider(
      VehiclePart.Wheel,
      wheel,
      slab(
        ox,
        oy,
        oz,
        dx,
        dy,
        dz,
        mount.x,
        centerY,
        mount.z,
        tire,
        def.wheelRadius,
        def.wheelRadius,
        maxDistance,
      ),
    );
  }
  const cabin = def.cabin;
  consider(
    VehiclePart.Cabin,
    -1,
    slab(
      ox,
      oy,
      oz,
      dx,
      dy,
      dz,
      cabin.center.x,
      cabin.center.y,
      cabin.center.z,
      cabin.half.x,
      cabin.half.y,
      cabin.half.z,
      maxDistance,
    ),
  );
  return best;
}
