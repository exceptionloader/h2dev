import { cosQ16, sinQ16 } from './trig';
import type { Vec3 } from './vec';
import type { SimWorld } from './world';

/**
 * Feste Geometrie der Schulterkamera (Prompt Kapitel 6). Abstand, Zoom und Schulterseite sind
 * keine Einstellungen des Clients. Der Server rechnet die Kamera aus Figur und Blickrichtung
 * selbst und übernimmt nie eine Kameraposition vom Client.
 */
export const CAMERA = {
  /** Höhe des Drehpunkts über den Füßen (Kopfhöhe). */
  pivotHeight: 1.6,
  /** Abstand hinter dem Drehpunkt. */
  distance: 2.2,
  /** Abstand beim Zielen. */
  aimDistance: 1.2,
  /** Versatz nach rechts. */
  shoulder: 0.5,
  /** Radius der Kugel, mit der die Kamera gegen Wände geprüft wird. */
  radius: 0.2,
} as const;

/**
 * Blickrichtung als Einheitsvektor. Winkel in Protokoll-Einheiten (65536 = 360°, ganzzahlig).
 * Yaw 0 blickt nach +Z, Yaw 16384 nach +X. Positiver Pitch blickt nach oben.
 */
export function viewDirection(yaw: number, pitch: number): Vec3 {
  const cosPitch = cosQ16(pitch);
  return { x: sinQ16(yaw) * cosPitch, y: sinQ16(pitch), z: cosQ16(yaw) * cosPitch };
}

/**
 * Position der Kamera zu einer Figur. Server und Client rechnen exakt dasselbe.
 *
 * Die Kamera sitzt hinter dem Drehpunkt (entgegen der Blickrichtung) und nach rechts versetzt.
 * Eine Kugel wird vom Drehpunkt zur Wunschposition geschoben. Trifft sie Geometrie, bleibt die
 * Kamera dort stehen: Wände schieben sie nach vorn, sie sieht nie durch eine Wand.
 *
 * @param feet Fußposition der Figur (ein CharacterState passt)
 */
export function cameraPosition(
  world: SimWorld,
  feet: Vec3,
  yaw: number,
  pitch: number,
  aiming: boolean,
): Vec3 {
  const dir = viewDirection(yaw, pitch);
  const back = aiming ? CAMERA.aimDistance : CAMERA.distance;
  const pivotX = feet.x;
  const pivotY = feet.y + CAMERA.pivotHeight;
  const pivotZ = feet.z;

  // Rechts von der Blickrichtung liegt (cos, 0, -sin), unabhängig vom Pitch.
  const offsetX = cosQ16(yaw) * CAMERA.shoulder - dir.x * back;
  const offsetY = -dir.y * back;
  const offsetZ = -sinQ16(yaw) * CAMERA.shoulder - dir.z * back;
  const length = Math.sqrt(offsetX * offsetX + offsetY * offsetY + offsetZ * offsetZ);
  const ux = offsetX / length;
  const uy = offsetY / length;
  const uz = offsetZ / length;

  const hit = world.castSphere(pivotX, pivotY, pivotZ, ux, uy, uz, CAMERA.radius, length);
  const travel = hit ? Math.min(hit.distance, length) : length;
  return { x: pivotX + ux * travel, y: pivotY + uy * travel, z: pivotZ + uz * travel };
}

/**
 * Verfolgerkamera im Fahrzeug (seit M5, Prompt Kapitel 6): back Meter hinter und up Meter über
 * dem Drehpunkt, der pivotUp über der Fahrzeugmitte liegt. Wie die Schulterkamera rechnet der
 * Server sie selbst (Blickpunkt b in 4.9) und übernimmt nie eine Position vom Client.
 */
export const CHASE = Object.freeze({
  back: 6,
  up: 2.5,
  pivotUp: 1.2,
  radius: 0.2,
});

/**
 * Position der Verfolgerkamera zu einem Fahrzeug. viewYaw ist der Blick aus der Eingabe (ein
 * Insasse kann sich umsehen), nicht die Richtung des Fahrzeugs. Eine Kugel wird vom Drehpunkt
 * zur Wunschposition geschoben: Wände schieben die Kamera nach vorn, sie sieht nie durch eine
 * Wand.
 *
 * @param vehiclePos Lage des Fahrzeugs (VehicleState.x, y, z: Bodenpunkt unter der Mitte)
 */
export function chaseCameraPosition(world: SimWorld, vehiclePos: Vec3, viewYaw: number): Vec3 {
  const pivotX = vehiclePos.x;
  const pivotY = vehiclePos.y + CHASE.pivotUp;
  const pivotZ = vehiclePos.z;
  const offsetX = -sinQ16(viewYaw) * CHASE.back;
  const offsetY = CHASE.up - CHASE.pivotUp;
  const offsetZ = -cosQ16(viewYaw) * CHASE.back;
  const length = Math.sqrt(offsetX * offsetX + offsetY * offsetY + offsetZ * offsetZ);
  const ux = offsetX / length;
  const uy = offsetY / length;
  const uz = offsetZ / length;
  const hit = world.castSphere(pivotX, pivotY, pivotZ, ux, uy, uz, CHASE.radius, length);
  const travel = hit ? Math.min(hit.distance, length) : length;
  return { x: pivotX + ux * travel, y: pivotY + uy * travel, z: pivotZ + uz * travel };
}
