/*
 * Fahrzeuge als Platzhalter (Kapitel 14: Quader mit vier Rädern): Karosserie im Lack, Kabine,
 * Räder, Scheinwerfer und Rücklichter, Blaulicht. Alle Fahrzeuge teilen sich wenige Meshes als
 * Instanzen, ein Draw Call pro Teil für alle Fahrzeuge (Budget aus Kapitel 10). Gezeigt wird nur,
 * was der Server schickt: Ein Fahrzeug ohne Datensatz verschwindet im selben Frame.
 */
import { StandardMaterial } from '@babylonjs/core/Materials/standardMaterial';
import { Color3, Color4 } from '@babylonjs/core/Maths/math.color';
import { Quaternion, Vector3 } from '@babylonjs/core/Maths/math.vector';
import { CreateBox } from '@babylonjs/core/Meshes/Builders/boxBuilder';
import { CreateCylinder } from '@babylonjs/core/Meshes/Builders/cylinderBuilder';
import type { InstancedMesh } from '@babylonjs/core/Meshes/instancedMesh';
// Babylon 9 hängt Instanzen und Instanz-Puffer nur mit diesem Import an Mesh an. Ohne ihn sind
// die Methoden stille Platzhalter, und der Aufbau der Fahrzeuge bricht ab.
import '@babylonjs/core/Meshes/instancedMesh';
import type { Mesh } from '@babylonjs/core/Meshes/mesh';
import { TransformNode } from '@babylonjs/core/Meshes/transformNode';
import type { Scene } from '@babylonjs/core/scene';
import { VEHICLE_PAINTS } from '@heatrush/content';
import { unpackVehicleLook } from '@heatrush/protocol';
import { VEHICLES, isVehicleModelId, tireHalfWidth, type VehicleDef } from '@heatrush/sim';

/** Ein Fahrzeug in einem Frame: fremd (interpoliert) oder das eigene (vorhergesagt). */
export interface VehicleFrame {
  id: number;
  model: number;
  /** Bodenpunkt unter der Mitte in Metern. */
  x: number;
  y: number;
  z: number;
  qx: number;
  qy: number;
  qz: number;
  qw: number;
  steer: number;
  look: number;
  seats: readonly number[];
}

interface Parts {
  body: InstancedMesh;
  cabin: InstancedMesh;
  wheels: InstancedMesh[];
  lights: InstancedMesh[];
  tails: InstancedMesh[];
  sirenRed: InstancedMesh;
  sirenBlue: InstancedMesh;
}

interface VehicleView {
  root: TransformNode;
  model: number;
  parts: Parts;
  paint: number;
}

const PAINT_FALLBACK = '#808080';

function glow(scene: Scene, name: string, color: Color3): StandardMaterial {
  const material = new StandardMaterial(name, scene);
  material.diffuseColor = Color3.Black();
  material.specularColor = Color3.Black();
  material.emissiveColor = color;
  material.disableLighting = true;
  return material;
}

/** Welt-Lage eines Punkts im Fahrzeug (lokal: +X rechts, +Y oben, +Z vorn). */
export function vehicleLocalToWorld(
  frame: Pick<VehicleFrame, 'x' | 'y' | 'z' | 'qx' | 'qy' | 'qz' | 'qw'>,
  local: { x: number; y: number; z: number },
): Vector3 {
  const rotated = new Vector3(local.x, local.y, local.z).applyRotationQuaternion(
    new Quaternion(frame.qx, frame.qy, frame.qz, frame.qw),
  );
  return rotated.addInPlaceFromFloats(frame.x, frame.y, frame.z);
}

/** Blickrichtung eines Fahrzeugs in Bogenmaß (Yaw 0 nach +Z) aus seiner Lage. */
export function vehicleYaw(frame: Pick<VehicleFrame, 'qx' | 'qy' | 'qz' | 'qw'>): number {
  const forward = new Vector3(0, 0, 1).applyRotationQuaternion(
    new Quaternion(frame.qx, frame.qy, frame.qz, frame.qw),
  );
  return Math.atan2(forward.x, forward.z);
}

export class VehicleViews {
  private readonly views = new Map<number, VehicleView>();
  private readonly seen = new Set<number>();
  private readonly sources: {
    body: Mesh;
    cabin: Mesh;
    wheel: Mesh;
    light: Mesh;
    tail: Mesh;
    sirenRed: Mesh;
    sirenBlue: Mesh;
  };
  private readonly lightOn: StandardMaterial;
  private readonly lightOff: StandardMaterial;
  readonly counts = { vehicles: 0, sirens: 0 };

  constructor(private readonly scene: Scene) {
    const body = CreateBox('vehicle-body', { size: 1 }, scene);
    const bodyMaterial = new StandardMaterial('vehicle-paint', scene);
    bodyMaterial.diffuseColor = Color3.White();
    bodyMaterial.specularColor = new Color3(0.25, 0.25, 0.25);
    body.material = bodyMaterial;
    // Lack pro Instanz: ein Draw Call für alle Karosserien, jede in ihrer Farbe.
    body.registerInstancedBuffer('color', 4);
    body.instancedBuffers['color'] = new Color4(1, 1, 1, 1);

    const cabin = CreateBox('vehicle-cabin', { size: 1 }, scene);
    const glass = new StandardMaterial('vehicle-glass', scene);
    glass.diffuseColor = new Color3(0.14, 0.18, 0.22);
    glass.specularColor = new Color3(0.5, 0.5, 0.5);
    cabin.material = glass;

    const wheel = CreateCylinder(
      'vehicle-wheel',
      { height: 1, diameter: 1, tessellation: 10 },
      scene,
    );
    const rubber = new StandardMaterial('vehicle-rubber', scene);
    rubber.diffuseColor = new Color3(0.06, 0.06, 0.07);
    rubber.specularColor = Color3.Black();
    wheel.material = rubber;
    // Zylinder steht senkrecht: die Achse auf X legen.
    wheel.rotation.z = Math.PI / 2;
    wheel.bakeCurrentTransformIntoVertices();

    this.lightOn = glow(scene, 'vehicle-headlight', new Color3(1, 0.95, 0.75));
    this.lightOff = glow(scene, 'vehicle-headlight-off', new Color3(0.55, 0.55, 0.5));
    const light = CreateBox('vehicle-light', { size: 1 }, scene);
    light.material = this.lightOff;
    const tail = CreateBox('vehicle-tail', { size: 1 }, scene);
    tail.material = glow(scene, 'vehicle-tail', new Color3(0.85, 0.08, 0.06));
    const sirenRed = CreateBox('vehicle-siren-red', { size: 1 }, scene);
    sirenRed.material = glow(scene, 'vehicle-siren-red', new Color3(1, 0.1, 0.1));
    const sirenBlue = CreateBox('vehicle-siren-blue', { size: 1 }, scene);
    sirenBlue.material = glow(scene, 'vehicle-siren-blue', new Color3(0.15, 0.35, 1));
    this.sources = { body, cabin, wheel, light, tail, sirenRed, sirenBlue };
    for (const mesh of Object.values(this.sources)) {
      mesh.isPickable = false;
      // Die Vorlagen selbst bleiben unsichtbar, nur ihre Instanzen werden gezeichnet.
      mesh.isVisible = false;
    }
  }

  /**
   * Stellt die Fahrzeuge eines Frames dar. fade(frame) liefert 0..1 aus dem Dunst (hazeAlpha):
   * Ein Fahrzeug an der Sichtgrenze schrumpft ins Leere statt aufzuspringen. lights: Dämmerung
   * oder Nacht (Scheinwerfer ohne Schalter, Entwurf 10.1).
   */
  update(
    frames: readonly VehicleFrame[],
    fade: (frame: VehicleFrame) => number,
    lights: boolean,
    nowMs: number,
  ): void {
    this.seen.clear();
    this.sources.light.material = lights ? this.lightOn : this.lightOff;
    let sirens = 0;
    const blink = Math.floor(nowMs / 250) % 2 === 0;
    for (const frame of frames) {
      if (!isVehicleModelId(frame.model)) continue;
      const def = VEHICLES[frame.model];
      let view = this.views.get(frame.id);
      if (view && view.model !== frame.model) {
        this.disposeView(view);
        view = undefined;
      }
      if (!view) {
        view = this.createView(frame.id, def);
        this.views.set(frame.id, view);
      }
      this.seen.add(frame.id);
      const alpha = Math.max(0, Math.min(1, fade(frame)));
      view.root.setEnabled(alpha > 0.02);
      if (alpha <= 0.02) continue;
      view.root.position.set(frame.x, frame.y, frame.z);
      view.root.rotationQuaternion ??= new Quaternion();
      view.root.rotationQuaternion.set(frame.qx, frame.qy, frame.qz, frame.qw);
      view.root.scaling.setAll(alpha);
      const look = unpackVehicleLook(frame.look);
      if (look.paint !== view.paint) {
        view.paint = look.paint;
        const color = Color3.FromHexString(VEHICLE_PAINTS[look.paint] ?? PAINT_FALLBACK);
        // Schaden macht den Lack stumpf: zweites Merkmal neben Rauch und Form (M6).
        const dull = 1 - 0.18 * look.damage;
        view.parts.body.instancedBuffers['color'] = new Color4(
          color.r * dull,
          color.g * dull,
          color.b * dull,
          1,
        );
      }
      // Vorderräder schlagen ein. Platte Reifen sitzen tiefer: am Bild erkennbar, nicht an Farbe.
      const steer = Math.max(-1, Math.min(1, frame.steer)) * def.steerLow;
      for (let wheel = 0; wheel < 4; wheel++) {
        const mesh = view.parts.wheels[wheel]!;
        mesh.rotation.y = wheel < 2 ? steer : 0;
        const flat = (look.flat & (1 << wheel)) !== 0;
        const mount = def.wheels[wheel as 0 | 1 | 2 | 3];
        mesh.position.y = mount.y - def.suspRest + (flat ? def.wheelRadius * 0.35 : 0);
        mesh.scaling.y = flat ? 0.7 : 1;
        mesh.scaling.z = flat ? 0.7 : 1;
      }
      const siren = look.siren;
      if (siren) sirens++;
      view.parts.sirenRed.setEnabled(siren && blink);
      view.parts.sirenBlue.setEnabled(siren && !blink);
    }
    for (const [id, view] of this.views) {
      if (this.seen.has(id)) continue;
      this.disposeView(view);
      this.views.delete(id);
    }
    this.counts.vehicles = this.seen.size;
    this.counts.sirens = sirens;
  }

  private createView(id: number, def: VehicleDef): VehicleView {
    const root = new TransformNode(`vehicle-${id}`, this.scene);
    root.rotationQuaternion = new Quaternion();
    const place = (
      source: Mesh,
      name: string,
      center: { x: number; y: number; z: number },
      size: { x: number; y: number; z: number },
    ): InstancedMesh => {
      const instance = source.createInstance(`${name}-${id}`);
      instance.parent = root;
      instance.position.set(center.x, center.y, center.z);
      instance.scaling.set(size.x, size.y, size.z);
      instance.isPickable = false;
      return instance;
    };
    const hull = def.hull;
    const cabin = def.cabin;
    const body = place(this.sources.body, 'body', hull.center, {
      x: hull.half.x * 2,
      y: hull.half.y * 2,
      z: hull.half.z * 2,
    });
    const cabinMesh = place(this.sources.cabin, 'cabin', cabin.center, {
      x: cabin.half.x * 2 * 0.96,
      y: cabin.half.y * 2,
      z: cabin.half.z * 2 * 0.96,
    });
    const tire = tireHalfWidth(def) * 2;
    const wheels = def.wheels.map((mount, index) =>
      place(
        this.sources.wheel,
        `wheel${index}`,
        { x: mount.x, y: mount.y - def.suspRest, z: mount.z },
        { x: tire, y: def.wheelRadius * 2, z: def.wheelRadius * 2 },
      ),
    );
    const front = hull.center.z + hull.half.z + 0.01;
    const back = hull.center.z - hull.half.z - 0.01;
    const lightY = hull.center.y + hull.half.y * 0.3;
    const lights = [-1, 1].map((side) =>
      place(
        this.sources.light,
        'light',
        { x: side * hull.half.x * 0.65, y: lightY, z: front },
        { x: 0.3, y: 0.12, z: 0.04 },
      ),
    );
    const tails = [-1, 1].map((side) =>
      place(
        this.sources.tail,
        'tail',
        { x: side * hull.half.x * 0.7, y: lightY, z: back },
        { x: 0.25, y: 0.1, z: 0.04 },
      ),
    );
    const roof = cabin.center.y + cabin.half.y + 0.06;
    const sirenRed = place(
      this.sources.sirenRed,
      'siren-red',
      { x: -0.25, y: roof, z: cabin.center.z },
      { x: 0.45, y: 0.12, z: 0.25 },
    );
    const sirenBlue = place(
      this.sources.sirenBlue,
      'siren-blue',
      { x: 0.25, y: roof, z: cabin.center.z },
      { x: 0.45, y: 0.12, z: 0.25 },
    );
    sirenRed.setEnabled(false);
    sirenBlue.setEnabled(false);
    return {
      root,
      model: def.id,
      paint: -1,
      parts: { body, cabin: cabinMesh, wheels, lights, tails, sirenRed, sirenBlue },
    };
  }

  private disposeView(view: VehicleView): void {
    view.root.dispose(false, false);
  }

  dispose(): void {
    for (const view of this.views.values()) this.disposeView(view);
    this.views.clear();
    for (const mesh of Object.values(this.sources)) mesh.dispose(false, true);
  }
}
