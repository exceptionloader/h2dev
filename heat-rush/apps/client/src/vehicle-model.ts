/*
 * Anzeigen rund ums Fahrzeug (docs/design/M5.md 6), ohne Browser getestet: Tempo, Zustand in
 * vier Stufen mit Symbol, platte Reifen, Hinweise am Fahrzeug und das Ziel der Polizei-Knöpfe.
 * Alles kommt aus Self.Seat, Self.Drive, Self.Police und dem Aussehen fremder Fahrzeuge. Nichts
 * hier entscheidet etwas: Ob Einsteigen, Kurzschließen oder eine Sperre klappt, sagt der Server.
 */
import type { RemoteVehicle, VehicleRenderState } from '@heatrush/client-core';
import {
  VEHICLE_NAMES,
  VEHICLE_PAINTS,
  VEHICLE_PAINT_NAMES,
  type TextKey,
} from '@heatrush/content';
import {
  SeatFlag,
  TICK_RATE,
  VehicleDamageLevel,
  unpackVehicleLook,
  type DriveState,
  type PoliceSite,
  type SeatState,
  type VehicleRecordState,
} from '@heatrush/protocol';
import { VEHICLES, VEHICLE_ACT, isVehicleModelId, type Vec3 } from '@heatrush/sim';
import type { VehicleFrame } from './vehicles';

/** Tempo für die Anzeige: km/h, ganzzahlig, ohne Vorzeichen (rückwärts zählt auch). */
export function kmh(speedMs: number): number {
  return Number.isFinite(speedMs) ? Math.round(Math.abs(speedMs) * 3.6) : 0;
}

/** Zustand 0..3 aus Self.Drive.health (0..100 % des Modells), gleiche Stufen wie der Server. */
export function damageStage(healthPercent: number): 0 | 1 | 2 | 3 {
  if (!(healthPercent > 0)) return VehicleDamageLevel.Wreck;
  if (healthPercent >= 60) return VehicleDamageLevel.Intact;
  if (healthPercent >= 30) return VehicleDamageLevel.Damaged;
  return VehicleDamageLevel.Heavy;
}

/** Zustand mit Text und Symbol: nie nur an der Farbe erkennbar (Kapitel 6a). */
export const DAMAGE_STAGES: readonly { readonly key: TextKey; readonly icon: string }[] =
  Object.freeze([
    { key: 'vehicle.intact', icon: 'car' },
    { key: 'vehicle.damaged', icon: 'wrench' },
    { key: 'vehicle.heavy', icon: 'crash' },
    { key: 'vehicle.wreck', icon: 'crash' },
  ]);

/** Platte Reifen aus der Bitmaske (vorn links, vorn rechts, hinten links, hinten rechts). */
export function flatTires(mask: number): [boolean, boolean, boolean, boolean] {
  const bits = Number.isInteger(mask) ? mask & 0x0f : 0;
  return [(bits & 1) !== 0, (bits & 2) !== 0, (bits & 4) !== 0, (bits & 8) !== 0];
}

export function flatCount(mask: number): number {
  return flatTires(mask).filter(Boolean).length;
}

/** Name eines Modells, null bei unbekannten Nummern (kaputte Daten zeigen nichts Falsches). */
export function modelName(model: number): TextKey | null {
  if (!Object.hasOwn(VEHICLE_NAMES, model)) return null;
  return VEHICLE_NAMES[model as keyof typeof VEHICLE_NAMES];
}

/** Lack als Farbe (CSS) und Name. Unbekannte Nummern fallen auf den ersten Lack zurück. */
export function paintOf(paint: number): { color: string; key: TextKey } {
  const index = Number.isInteger(paint) && paint >= 0 && paint < VEHICLE_PAINTS.length ? paint : 0;
  return {
    color: VEHICLE_PAINTS[index] ?? '#808080',
    key: VEHICLE_PAINT_NAMES[index] ?? 'vehicle.paintGray',
  };
}

/** Was die Fahranzeige zeigt. null zu Fuß. */
export interface DriveHud {
  seatKey: TextKey;
  seat: number;
  model: TextKey | null;
  /** km/h, nur für den Fahrer (Mitfahrer kennen den Zustand nicht, Self.Drive fehlt). */
  speed: number | null;
  stage: 0 | 1 | 2 | 3 | null;
  flat: [boolean, boolean, boolean, boolean];
  siren: boolean;
  loot: boolean;
}

export function driveHud(
  seat: SeatState,
  drive: DriveState | null,
  speedMs: number,
): DriveHud | null {
  if (seat.vehicle === 0) return null;
  const driver = seat.seat === 0;
  const withDrive = driver && drive !== null && drive.health >= 0;
  return {
    seatKey: driver ? 'drive.driver' : 'drive.passenger',
    seat: seat.seat + 1,
    model: modelName(seat.model),
    speed: withDrive ? kmh(speedMs) : null,
    stage: withDrive ? damageStage(drive.health) : null,
    flat: withDrive ? flatTires(drive.tires) : [false, false, false, false],
    siren: (seat.flags & SeatFlag.Siren) !== 0,
    loot: (seat.flags & SeatFlag.Loot) !== 0,
  };
}

/**
 * Hinweis an einem fremden oder eigenen Fahrzeug (Entwurf 6): „Einsteigen“ bei Mine, sonst
 * „Kurzschließen“. Ob es geht (Seite, freier Sitz, Tempo), entscheidet der Server.
 */
export function vehicleHint(look: number): TextKey {
  return unpackVehicleLook(look).mine ? 'vehicle.hintEnter' : 'vehicle.hintHotwire';
}

/** Dauer der Fortschrittsringe in Ticks (Einsteigen, Kurzschließen). */
export function vehicleActionTicks(look: number): number {
  return unpackVehicleLook(look).mine ? VEHICLE_ACT.enterTicks : VEHICLE_ACT.hotwireTicks;
}

/** Abklingzeit in ganzen Sekunden für police.cooldown. */
export function cooldownSeconds(ticks: number): number {
  return ticks > 0 ? Math.ceil(ticks / TICK_RATE) : 0;
}

/** Ort einer Sperr-Stelle in Metern (Self.Police schickt 0,5-m-Schritte). */
export function sitePosition(site: PoliceSite): { x: number; z: number } {
  return { x: site.x / 2, z: site.z / 2 };
}

/**
 * Nächste Sperr-Stelle zum Fahrzeug. Die Liste kommt vom Server und enthält nur Stellen, die er
 * für diesen Polizisten freigibt. Der Client wählt nur aus, die Prüfung macht der Server.
 */
export function nearestSite(
  sites: readonly PoliceSite[],
  x: number,
  z: number,
): { site: PoliceSite; distance: number } | null {
  let best: { site: PoliceSite; distance: number } | null = null;
  for (const site of sites) {
    const position = sitePosition(site);
    const distance = Math.hypot(position.x - x, position.z - z);
    if (best === null || distance < best.distance) best = { site, distance };
  }
  return best;
}

/**
 * Alle Fahrzeuge eines Frames für die Szene: die fremden (interpoliert) und das eigene als
 * Fahrer (vorhergesagt). Aussehen und Mitfahrer des eigenen kommen aus dem letzten Datensatz
 * des Servers, die Lage aus der Vorhersage.
 */
export function vehicleFrames(
  remote: readonly RemoteVehicle[],
  own: VehicleRenderState | null,
  records: ReadonlyMap<number, VehicleRecordState>,
): VehicleFrame[] {
  const frames: VehicleFrame[] = remote.map((vehicle) => ({
    id: vehicle.id,
    model: vehicle.model,
    x: vehicle.x,
    y: vehicle.y,
    z: vehicle.z,
    qx: vehicle.qx,
    qy: vehicle.qy,
    qz: vehicle.qz,
    qw: vehicle.qw,
    steer: vehicle.steer,
    look: vehicle.look,
    seats: vehicle.seats,
  }));
  if (own) {
    // Die eigene Figur steht in keinem Sitz-Feld (sie wird nicht als Entität übertragen).
    const record = records.get(own.handle);
    frames.push({
      id: own.handle,
      model: own.model,
      x: own.x,
      y: own.y,
      z: own.z,
      qx: own.qx,
      qy: own.qy,
      qz: own.qz,
      qw: own.qw,
      steer: own.steer,
      look: record?.look ?? 0,
      seats: record?.seats ?? [0, 0, 0, 0],
    });
  }
  return frames;
}

/** Dreht einen Punkt im Fahrzeug (+X rechts, +Y oben, +Z vorn) in die Welt. */
export function vehiclePoint(
  frame: Pick<VehicleFrame, 'x' | 'y' | 'z' | 'qx' | 'qy' | 'qz' | 'qw'>,
  local: Vec3,
): Vec3 {
  const { qx, qy, qz, qw } = frame;
  // v' = v + 2w(q × v) + 2 q × (q × v)
  const cx = qy * local.z - qz * local.y;
  const cy = qz * local.x - qx * local.z;
  const cz = qx * local.y - qy * local.x;
  const dx = qy * cz - qz * cy;
  const dy = qz * cx - qx * cz;
  const dz = qx * cy - qy * cx;
  return {
    x: frame.x + local.x + 2 * (qw * cx + dx),
    y: frame.y + local.y + 2 * (qw * cy + dy),
    z: frame.z + local.z + 2 * (qw * cz + dz),
  };
}

/**
 * Nächster Türpunkt eines Fahrzeugs zur Figur, null ohne Tür oder weiter als range. Derselbe
 * Punkt, an dem der Server die 2 m zum Einsteigen misst (doorPosition).
 */
export function nearestDoor(frame: VehicleFrame, feet: Vec3, range: number): Vec3 | null {
  if (!isVehicleModelId(frame.model)) return null;
  let best: Vec3 | null = null;
  let bestDistance = range;
  for (const local of VEHICLES[frame.model].doorPos) {
    const point = vehiclePoint(frame, local);
    const distance = Math.hypot(point.x - feet.x, point.z - feet.z);
    if (distance <= bestDistance) {
      best = point;
      bestDistance = distance;
    }
  }
  return best;
}
