import {
  CAMERA,
  CHASE,
  cameraPosition,
  chaseCameraPosition,
  type SimWorld,
  type Vec3,
} from '@heatrush/sim';

/** Ist die Kamera näher am Drehpunkt, wird die eigene Figur ausgeblendet (sie füllte das Bild). */
export const HIDE_SELF_DISTANCE = 0.6;
/** So lange dauert der Übergang zwischen normalem Abstand und Zielabstand. */
export const AIM_BLEND_MS = 120;

export interface CameraPose {
  x: number;
  y: number;
  z: number;
  /** Abstand der Kamera zum Drehpunkt (Kopfhöhe der eigenen Figur) in Metern. */
  pivotDistance: number;
}

/**
 * Kameraposition für einen Frame. Die Geometrie (Abstand, Schulter, Kollision mit Wänden) kommt
 * aus `packages/sim`, dieselbe Rechnung macht der Server für den Zielpunkt eines Schusses.
 *
 * @param feet Fußposition der eigenen Figur (geglättete Vorhersage)
 * @param yaw Blickrichtung in Protokoll-Einheiten, wie sie im Eingabe-Frame steht
 * @param pitch Blick vertikal in Protokoll-Einheiten
 * @param aimBlend 0 = normaler Abstand, 1 = Zielabstand, dazwischen der Übergang
 */
export function cameraPose(
  world: SimWorld,
  feet: Vec3,
  yaw: number,
  pitch: number,
  aimBlend: number,
): CameraPose {
  const pivotX = feet.x;
  const pivotY = feet.y + CAMERA.pivotHeight;
  const pivotZ = feet.z;
  const blend = Math.max(0, Math.min(1, aimBlend));

  let position: Vec3;
  if (blend <= 0) {
    position = cameraPosition(world, feet, yaw, pitch, false);
  } else if (blend >= 1) {
    position = cameraPosition(world, feet, yaw, pitch, true);
  } else {
    const far = cameraPosition(world, feet, yaw, pitch, false);
    const near = cameraPosition(world, feet, yaw, pitch, true);
    const wantedX = far.x + (near.x - far.x) * blend - pivotX;
    const wantedY = far.y + (near.y - far.y) * blend - pivotY;
    const wantedZ = far.z + (near.z - far.z) * blend - pivotZ;
    const length = Math.hypot(wantedX, wantedY, wantedZ);
    if (length < 1e-6) {
      position = { x: pivotX, y: pivotY, z: pivotZ };
    } else {
      // Beide Endpunkte sind frei, die Strecke dazwischen muss es nicht sein (Kante, Ecke).
      // Deshalb den Zwischenpunkt noch einmal vom Drehpunkt aus prüfen wie jede Kameraposition.
      const ux = wantedX / length;
      const uy = wantedY / length;
      const uz = wantedZ / length;
      const hit = world.castSphere(pivotX, pivotY, pivotZ, ux, uy, uz, CAMERA.radius, length);
      const travel = hit ? Math.min(hit.distance, length) : length;
      position = { x: pivotX + ux * travel, y: pivotY + uy * travel, z: pivotZ + uz * travel };
    }
  }
  return {
    x: position.x,
    y: position.y,
    z: position.z,
    pivotDistance: Math.hypot(position.x - pivotX, position.y - pivotY, position.z - pivotZ),
  };
}

/** Verfolgerkamera: Lage und Neigung des Blicks (Bogenmaß, negativ nach unten). */
export interface ChasePose extends CameraPose {
  pitch: number;
}

/**
 * Verfolgerkamera im Fahrzeug (docs/design/M5.md 6): 6 m hinter und 2,5 m über dem Fahrzeug in
 * Blickrichtung der Eingabe, Wände schieben sie nach vorn (chaseCameraPosition, dieselbe Rechnung
 * wie die Blickpunkte des Servers). Die Kamera blickt auf den Drehpunkt über dem Fahrzeug.
 *
 * @param vehicle Bodenpunkt des Fahrzeugs (dargestellt, nicht geraten)
 * @param yaw Blickrichtung aus der Eingabe in Protokoll-Einheiten
 */
export function chaseCameraPose(world: SimWorld, vehicle: Vec3, yaw: number): ChasePose {
  const position = chaseCameraPosition(world, vehicle, yaw);
  const pivotY = vehicle.y + CHASE.pivotUp;
  const horizontal = Math.hypot(position.x - vehicle.x, position.z - vehicle.z);
  const pivotDistance = Math.hypot(horizontal, position.y - pivotY);
  // Neigung zum Drehpunkt. Steht die Kamera (nach einer Wand) direkt darüber, nicht senkrecht
  // nach unten blicken: höchstens 60°.
  const pitch = -Math.min(Math.PI / 3, Math.atan2(position.y - pivotY, Math.max(0.5, horizontal)));
  return { x: position.x, y: position.y, z: position.z, pivotDistance, pitch };
}

/**
 * Hält den Übergang zwischen normalem Abstand und Zielabstand. Der Übergang ist nur fürs Auge:
 * Beide Positionen liegen auf derselben Geraden entlang der Blickrichtung, das Fadenkreuz zeigt
 * also währenddessen auf denselben Punkt wie die Kamera des Servers.
 */
export class CameraRig {
  private blend = 0;

  update(
    world: SimWorld,
    feet: Vec3,
    yaw: number,
    pitch: number,
    aiming: boolean,
    elapsedMs: number,
  ): CameraPose {
    const step = elapsedMs > 0 ? elapsedMs / AIM_BLEND_MS : 0;
    this.blend = aiming ? Math.min(1, this.blend + step) : Math.max(0, this.blend - step);
    return cameraPose(world, feet, yaw, pitch, this.blend);
  }

  /** Neue Verbindung oder Respawn: ohne Übergang beginnen. */
  reset(): void {
    this.blend = 0;
  }
}
