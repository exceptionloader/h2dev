// Gezielte Modulpfade statt des Paket-Index: Nur so bleibt der Rest von Babylon.js draußen.
import { TargetCamera } from '@babylonjs/core/Cameras/targetCamera';
import { Engine } from '@babylonjs/core/Engines/engine';
import { DirectionalLight } from '@babylonjs/core/Lights/directionalLight';
import { HemisphericLight } from '@babylonjs/core/Lights/hemisphericLight';
import { StandardMaterial } from '@babylonjs/core/Materials/standardMaterial';
import { DynamicTexture } from '@babylonjs/core/Materials/Textures/dynamicTexture';
import { Texture } from '@babylonjs/core/Materials/Textures/texture';
import { Color3, Color4 } from '@babylonjs/core/Maths/math.color';
import { Quaternion, Vector3, Vector4 } from '@babylonjs/core/Maths/math.vector';
import { CreateBox } from '@babylonjs/core/Meshes/Builders/boxBuilder';
import { CreateCapsule } from '@babylonjs/core/Meshes/Builders/capsuleBuilder';
import { CreatePlane } from '@babylonjs/core/Meshes/Builders/planeBuilder';
import { Mesh } from '@babylonjs/core/Meshes/mesh';
import { TransformNode } from '@babylonjs/core/Meshes/transformNode';
import { Scene } from '@babylonjs/core/scene';
// Die Standard-Shader fest einbinden. Babylon lädt sie sonst erst per import() nach. Im
// Dev-Server von Vite landen sie dabei in einer zweiten Kopie des Shader-Speichers (Brocken
// ohne Versions-Query, vom Browser dauerhaft gecacht), und die Szene bleibt nach einem
// Neustart des Servers leer. Im Produktions-Build entfällt so außerdem das Nachladen.
import '@babylonjs/core/Shaders/default.fragment';
import '@babylonjs/core/Shaders/default.vertex';
import { yawToRadians, type LocalRenderState, type RemoteEntity } from '@heatrush/client-core';
import type { BoxDef, BoxKind, LevelDef } from '@heatrush/content';
import { BODY } from '@heatrush/sim';

const KIND_COLORS: Record<BoxKind, Color3> = {
  ground: new Color3(0.4, 0.42, 0.45),
  wall: new Color3(0.27, 0.31, 0.4),
  block: new Color3(0.83, 0.5, 0.22),
  ramp: new Color3(0.3, 0.62, 0.4),
  stairs: new Color3(0.8, 0.7, 0.3),
  platform: new Color3(0.32, 0.55, 0.72),
};
const LOCAL_COLOR = new Color3(0.15, 0.62, 0.95);
const REMOTE_COLOR = new Color3(0.93, 0.3, 0.22);

/** Kantenlänge einer Rasterzelle auf dem Boden in Metern (Maßstab fürs Auge). */
const GRID_CELL = 2;
const BODY_HEIGHT = BODY.halfHeight * 2;
const CAMERA_DISTANCE = 5.5;
/** Drehpunkt der Kamera, knapp über dem Kopf: So bleibt der Blick nach vorn frei. */
const CAMERA_PIVOT = 1.9;
/** Tiefer als so weit über den Füßen sinkt die Kamera nicht (grober Ersatz für Kollision). */
const CAMERA_MIN_HEIGHT = 0.3;
const LABEL_WIDTH = 512;
const LABEL_HEIGHT = 96;

interface Avatar {
  root: TransformNode;
  body: Mesh;
  label: Mesh | null;
  labelText: string;
}

/** Wer liefert Namen und die eigene ID? In der Praxis der GameClient. */
export interface PlayerDirectory {
  readonly playerId: number | null;
  getName(id: number): string | undefined;
}

function flatMaterial(scene: Scene, name: string, color: Color3): StandardMaterial {
  const material = new StandardMaterial(name, scene);
  material.diffuseColor = color;
  material.specularColor = Color3.Black();
  return material;
}

/** Darstellung: Graybox-Level, Spielfiguren und Verfolgerkamera. Kennt kein Netzwerk. */
export class GameView {
  readonly engine: Engine;
  private readonly scene: Scene;
  private readonly camera: TargetCamera;
  private readonly remoteMaterial: StandardMaterial;
  private readonly visorMaterial: StandardMaterial;
  private readonly localAvatar: Avatar;
  private readonly remotes = new Map<number, Avatar>();
  private readonly seen = new Set<number>();

  constructor(canvas: HTMLCanvasElement, level: LevelDef) {
    this.engine = new Engine(canvas, true, { stencil: false, limitDeviceRatio: 2 }, true);
    if (this.engine.webGLVersion < 2) throw new Error('WebGL2 fehlt');

    const scene = new Scene(this.engine);
    this.scene = scene;
    scene.clearColor = new Color4(0.56, 0.69, 0.82, 1);
    // Eingaben verarbeitet input.ts. Babylon soll weder Zeiger abfangen noch Meshes picken.
    scene.detachControl();

    const sky = new HemisphericLight('sky', new Vector3(0, 1, 0), scene);
    sky.intensity = 0.75;
    sky.groundColor = new Color3(0.32, 0.33, 0.38);
    const sun = new DirectionalLight('sun', new Vector3(-0.45, -1, 0.6), scene);
    sun.intensity = 0.55;

    // Übersicht über das Gelände, solange noch keine eigene Figur da ist.
    this.camera = new TargetCamera('camera', new Vector3(0, 16, -30), scene);
    this.camera.rotation.set(0.45, 0, 0);
    this.camera.fov = 0.9;
    this.camera.minZ = 0.1;
    this.camera.maxZ = 500;

    this.buildLevel(level);
    this.remoteMaterial = flatMaterial(scene, 'remote', REMOTE_COLOR);
    this.visorMaterial = flatMaterial(scene, 'visor', new Color3(0.08, 0.09, 0.11));
    this.localAvatar = this.createAvatar(flatMaterial(scene, 'local', LOCAL_COLOR), false);
    this.localAvatar.root.setEnabled(false);

    new ResizeObserver(() => this.engine.resize()).observe(canvas);
  }

  /** Stellt den Zustand eines Frames dar. Ohne eigene Figur (local = null) bleibt nur das Level. */
  update(
    local: LocalRenderState | null,
    yaw: number,
    pitch: number,
    remotes: readonly RemoteEntity[],
    directory: PlayerDirectory | null,
  ): void {
    this.localAvatar.root.setEnabled(local !== null);
    if (local) {
      this.localAvatar.root.position.set(local.x, local.y, local.z);
      this.localAvatar.body.rotation.y = yaw;
      this.placeCamera(local, yaw, pitch);
    }

    this.seen.clear();
    for (const entity of remotes) {
      if (entity.id === directory?.playerId) continue;
      let avatar = this.remotes.get(entity.id);
      if (!avatar) {
        avatar = this.createAvatar(this.remoteMaterial, true);
        this.remotes.set(entity.id, avatar);
      }
      avatar.root.position.set(entity.x, entity.y, entity.z);
      avatar.body.rotation.y = yawToRadians(entity.yaw);
      // Der Name kommt getrennt vom Snapshot und kann deshalb erst später da sein.
      this.setLabel(avatar, directory?.getName(entity.id) ?? '');
      this.seen.add(entity.id);
    }
    for (const [id, avatar] of this.remotes) {
      if (this.seen.has(id)) continue;
      // Material und Textur des Namensschilds gehören nur dieser Figur, der Rest ist geteilt.
      avatar.label?.dispose(false, true);
      avatar.root.dispose();
      this.remotes.delete(id);
    }
  }

  render(): void {
    this.scene.render();
  }

  private buildLevel(level: LevelDef): void {
    const materials = new Map<BoxKind, StandardMaterial>();
    for (const box of level.boxes) {
      let material = materials.get(box.kind);
      if (!material) {
        material = flatMaterial(this.scene, box.kind, KIND_COLORS[box.kind]);
        if (box.kind === 'ground') {
          material.diffuseColor = Color3.White();
          material.diffuseTexture = this.createGridTexture(KIND_COLORS.ground);
        }
        materials.set(box.kind, material);
      }
      this.createBox(box).material = material;
    }
  }

  private createBox(box: BoxDef): Mesh {
    const [hx, hy, hz] = box.halfExtents;
    // Nur die Oberseite (Fläche 4) kachelt das Raster im Maßstab der Welt. Dort läuft U
    // entlang Z und V entlang X.
    const faceUV: Vector4[] = [];
    faceUV[4] = new Vector4(0, 0, (hz * 2) / GRID_CELL, (hx * 2) / GRID_CELL);
    const mesh = CreateBox(
      box.id,
      { width: hx * 2, height: hy * 2, depth: hz * 2, faceUV },
      this.scene,
    );
    mesh.position.set(box.center[0], box.center[1], box.center[2]);
    if (box.rotation) mesh.rotationQuaternion = new Quaternion(...box.rotation);
    // Statische Geometrie: Die Weltmatrix muss nie neu berechnet werden.
    mesh.freezeWorldMatrix();
    mesh.isPickable = false;
    return mesh;
  }

  private createGridTexture(color: Color3): DynamicTexture {
    const size = 128;
    const texture = new DynamicTexture('grid', size, this.scene, true);
    const context = texture.getContext();
    context.fillStyle = color.toHexString();
    context.fillRect(0, 0, size, size);
    context.strokeStyle = color.scale(1.35).toHexString();
    context.lineWidth = 4;
    context.strokeRect(0, 0, size, size);
    texture.update();
    texture.wrapU = Texture.WRAP_ADDRESSMODE;
    texture.wrapV = Texture.WRAP_ADDRESSMODE;
    texture.anisotropicFilteringLevel = 8;
    return texture;
  }

  private createAvatar(material: StandardMaterial, withLabel: boolean): Avatar {
    const root = new TransformNode('player', this.scene);
    // Die Kapsel passt bei jeder Drehung in den Kollisionsquader (0,7 x 1,8 x 0,7 m).
    const body = CreateCapsule(
      'body',
      { radius: BODY.halfWidth, height: BODY_HEIGHT, tessellation: 12 },
      this.scene,
    );
    body.parent = root;
    body.position.y = BODY.halfHeight;
    body.material = material;
    // Ein dunkles "Visier" zeigt, wohin die Figur blickt.
    const visor = CreateBox('visor', { width: 0.42, height: 0.16, depth: 0.16 }, this.scene);
    visor.parent = body;
    visor.position.set(0, 0.5, BODY.halfWidth - 0.03);
    visor.material = this.visorMaterial;

    let label: Mesh | null = null;
    if (withLabel) {
      label = CreatePlane('label', { width: 2, height: 0.375 }, this.scene);
      label.parent = root;
      label.position.y = BODY_HEIGHT + 0.4;
      label.billboardMode = Mesh.BILLBOARDMODE_ALL;
      const texture = new DynamicTexture(
        'label',
        { width: LABEL_WIDTH, height: LABEL_HEIGHT },
        this.scene,
        true,
      );
      texture.hasAlpha = true;
      const labelMaterial = new StandardMaterial('label', this.scene);
      labelMaterial.diffuseTexture = texture;
      labelMaterial.emissiveColor = Color3.White();
      labelMaterial.disableLighting = true;
      label.material = labelMaterial;
      label.setEnabled(false);
    }
    return { root, body, label, labelText: '' };
  }

  private setLabel(avatar: Avatar, text: string): void {
    const label = avatar.label;
    if (!label || avatar.labelText === text) return;
    avatar.labelText = text;
    label.setEnabled(text.length > 0);
    const texture = (label.material as StandardMaterial).diffuseTexture as DynamicTexture;
    // Auf eine Canvas gezeichnet, nie als HTML eingesetzt: Namen kommen von anderen Spielern.
    const context = texture.getContext() as CanvasRenderingContext2D;
    context.clearRect(0, 0, LABEL_WIDTH, LABEL_HEIGHT);
    context.font = 'bold 54px sans-serif';
    context.textAlign = 'center';
    context.textBaseline = 'middle';
    const maxWidth = LABEL_WIDTH - 32;
    const width = Math.min(maxWidth, context.measureText(text).width);
    context.fillStyle = '#12151a';
    context.fillRect((LABEL_WIDTH - width) / 2 - 16, 6, width + 32, LABEL_HEIGHT - 12);
    context.fillStyle = '#ffffff';
    context.fillText(text, LABEL_WIDTH / 2, LABEL_HEIGHT / 2 + 3, maxWidth);
    texture.update();
  }

  private placeCamera(local: LocalRenderState, yaw: number, pitch: number): void {
    const horizontal = Math.cos(pitch) * CAMERA_DISTANCE;
    const height = local.y + CAMERA_PIVOT - Math.sin(pitch) * CAMERA_DISTANCE;
    this.camera.position.set(
      local.x - Math.sin(yaw) * horizontal,
      // Keine Kamerakollision in M1. Die Kamera taucht nur nicht unter die Füße der Figur.
      Math.max(height, local.y + CAMERA_MIN_HEIGHT),
      local.z - Math.cos(yaw) * horizontal,
    );
    // Babylon: positive Drehung um X blickt nach unten, Yaw 0 blickt nach +Z.
    this.camera.rotation.set(-pitch, yaw, 0);
  }
}
