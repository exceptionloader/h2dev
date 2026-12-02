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
import { pitchToRadians, yawToRadians, type RemoteEntity } from '@heatrush/client-core';
import type { BoxDef, BoxKind, LevelDef } from '@heatrush/content';
import { Faction, PlayerStatus, unpackLook } from '@heatrush/protocol';
import { BODY, HITBOXES, HitZone, MUZZLE, WeaponId, weaponInSlot } from '@heatrush/sim';
import { CombatEffects } from './effects';
import { sideOf } from './hud-model';

const KIND_COLORS: Record<BoxKind, Color3> = {
  ground: new Color3(0.4, 0.42, 0.45),
  wall: new Color3(0.27, 0.31, 0.4),
  block: new Color3(0.83, 0.5, 0.22),
  ramp: new Color3(0.3, 0.62, 0.4),
  stairs: new Color3(0.8, 0.7, 0.3),
  platform: new Color3(0.32, 0.55, 0.72),
};

/** Kantenlänge einer Rasterzelle auf dem Boden in Metern (Maßstab fürs Auge). */
const GRID_CELL = 2;
const BODY_HEIGHT = BODY.halfHeight * 2;
/** Vertikaler Öffnungswinkel der Kamera in Bogenmaß. Fester Wert, keine Einstellung. */
const CAMERA_FOV = 0.9;
const LABEL_WIDTH = 512;
const LABEL_HEIGHT = 96;

function hitbox(zone: HitZone): (typeof HITBOXES)[number] {
  const box = HITBOXES.find((candidate) => candidate.zone === zone);
  if (!box) throw new Error(`Trefferzone ${zone} fehlt`);
  return box;
}
// Die Figur wird aus den Trefferquadern gebaut: Was man sieht, ist das, was getroffen wird.
const LEGS = hitbox(HitZone.Legs);
const TORSO = hitbox(HitZone.Torso);
const HEAD = hitbox(HitZone.Head);
/** Die Arme liegen innerhalb der Rumpfzone, der sichtbare Rumpf ist entsprechend schmaler. */
const ARM_WIDTH = 0.09;
const ARM_LENGTH = 0.6;
const SHOULDER_Y = TORSO.maxY - 0.05;
/** So weit nickt der Kopf höchstens mit dem Blick mit (Bogenmaß). */
const MAX_HEAD_PITCH = 1;

/** Länge, Höhe und Breite der Waffe als einfacher Quader, damit man den Slot erkennt. */
const WEAPON_BOXES: Readonly<Record<WeaponId, readonly [number, number, number]>> = {
  [WeaponId.Pistol]: [0.22, 0.12, 0.05],
  [WeaponId.Smg]: [0.42, 0.14, 0.06],
  [WeaponId.Shotgun]: [0.74, 0.1, 0.08],
  [WeaponId.Rifle]: [0.9, 0.09, 0.05],
  [WeaponId.Taser]: [0.18, 0.13, 0.07],
};

interface Avatar {
  faction: Faction;
  /** Füße der Figur. Das Namensschild hängt hier, damit es bei jeder Haltung aufrecht bleibt. */
  root: TransformNode;
  /** Dreht mit dem Yaw. */
  turn: TransformNode;
  /** Haltung des ganzen Körpers (stehend, gebeugt, liegend). */
  pose: TransformNode;
  head: TransformNode;
  armLeft: TransformNode;
  armRight: TransformNode;
  weaponMount: TransformNode;
  weapon: Mesh;
  shownWeapon: WeaponId | 0;
  label: Mesh | null;
  labelText: string;
}

/** Was die Darstellung von einer Figur wissen muss. Winkel in Bogenmaß. */
export interface FigureState {
  x: number;
  y: number;
  z: number;
  yaw: number;
  pitch: number;
  status: PlayerStatus;
  faction: Faction;
  slot: number;
}

export interface LocalFigure extends FigureState {
  /** false: Die Kamera sitzt zu nah, die eigene Figur würde das Bild füllen. */
  visible: boolean;
}

export interface CameraView {
  x: number;
  y: number;
  z: number;
  yaw: number;
  pitch: number;
  /** Kippen um die Blickachse (Bildschirmwackeln). Ändert nicht, wohin das Fadenkreuz zeigt. */
  roll?: number;
}

/** Wer liefert Namen und die eigene ID? In der Praxis der GameClient. */
export interface PlayerDirectory {
  readonly playerId: number | null;
  getName(id: number): string | undefined;
}

interface FactionLook {
  jacket: StandardMaterial;
  trousers: StandardMaterial;
}

function flatMaterial(scene: Scene, name: string, color: Color3): StandardMaterial {
  const material = new StandardMaterial(name, scene);
  material.diffuseColor = color;
  material.specularColor = Color3.Black();
  return material;
}

/** Darstellung: Graybox-Level, Spielfiguren und Schulterkamera. Kennt kein Netzwerk. */
export class GameView {
  readonly engine: Engine;
  /** Schuss-Spuren, Mündungsfeuer und Einschläge (Platzhalter). */
  readonly effects: CombatEffects;
  private readonly scene: Scene;
  private readonly camera: TargetCamera;
  private readonly looks: Record<Faction, FactionLook>;
  private readonly skinMaterial: StandardMaterial;
  private readonly darkMaterial: StandardMaterial;
  private readonly badgeMaterial: StandardMaterial;
  private readonly packMaterial: StandardMaterial;
  private readonly weaponMaterial: StandardMaterial;
  private readonly taserMaterial: StandardMaterial;
  private localAvatar: Avatar | null = null;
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
    this.camera.fov = CAMERA_FOV;
    // Die Kamera hält 0,2 m Abstand zu jeder Wand (CAMERA.radius). Die vordere Schnittebene
    // muss deutlich näher liegen, sonst schneidet sie an den Bildecken in die Wand.
    this.camera.minZ = 0.05;
    this.camera.maxZ = 500;

    this.buildLevel(level);
    this.effects = new CombatEffects(scene);
    this.looks = {
      // Farbe ist nur das zweite Merkmal. Das erste ist die Form: Mütze und Abzeichen bei der
      // Polizei, Rucksack und Halstuch bei der Crew (siehe createAvatar).
      [Faction.Crew]: {
        jacket: flatMaterial(scene, 'crew-jacket', new Color3(0.86, 0.36, 0.18)),
        trousers: flatMaterial(scene, 'crew-trousers', new Color3(0.3, 0.31, 0.34)),
      },
      [Faction.Police]: {
        jacket: flatMaterial(scene, 'police-jacket', new Color3(0.13, 0.24, 0.52)),
        trousers: flatMaterial(scene, 'police-trousers', new Color3(0.09, 0.12, 0.22)),
      },
    };
    this.skinMaterial = flatMaterial(scene, 'skin', new Color3(0.86, 0.7, 0.56));
    this.darkMaterial = flatMaterial(scene, 'dark', new Color3(0.08, 0.09, 0.11));
    this.badgeMaterial = flatMaterial(scene, 'badge', new Color3(0.95, 0.8, 0.25));
    this.packMaterial = flatMaterial(scene, 'pack', new Color3(0.42, 0.3, 0.2));
    this.weaponMaterial = flatMaterial(scene, 'weapon', new Color3(0.14, 0.15, 0.17));
    this.taserMaterial = flatMaterial(scene, 'taser', new Color3(0.95, 0.85, 0.2));

    new ResizeObserver(() => this.engine.resize()).observe(canvas);
  }

  /** Vertikaler Öffnungswinkel der Kamera (für die Größe des Fadenkreuzes). */
  get fovY(): number {
    return this.camera.fov;
  }

  /**
   * Stellt den Zustand eines Frames dar. Ohne eigene Figur (local = null) bleibt nur das Level
   * mit der Übersichtskamera.
   */
  update(
    local: LocalFigure | null,
    camera: CameraView | null,
    remotes: readonly RemoteEntity[],
    directory: PlayerDirectory | null,
  ): void {
    if (local) {
      this.localAvatar = this.ensureAvatar(this.localAvatar, local.faction, false);
      this.localAvatar.root.setEnabled(local.visible);
      if (local.visible) this.pose(this.localAvatar, local);
    } else {
      this.localAvatar?.root.setEnabled(false);
    }
    if (camera) {
      this.camera.position.set(camera.x, camera.y, camera.z);
      // Babylon: positive Drehung um X blickt nach unten, Yaw 0 blickt nach +Z.
      this.camera.rotation.set(-camera.pitch, camera.yaw, camera.roll ?? 0);
    }

    this.seen.clear();
    for (const entity of remotes) {
      if (entity.id === directory?.playerId) continue;
      const look = unpackLook(entity.look);
      const avatar = this.ensureAvatar(this.remotes.get(entity.id) ?? null, look.faction, true);
      this.remotes.set(entity.id, avatar);
      this.pose(avatar, {
        x: entity.x,
        y: entity.y,
        z: entity.z,
        yaw: yawToRadians(entity.yaw),
        pitch: pitchToRadians(entity.pitch),
        status: entity.status,
        faction: look.faction,
        slot: look.slot,
      });
      // Der Name kommt getrennt vom Snapshot und kann deshalb erst später da sein.
      this.setLabel(avatar, directory?.getName(entity.id) ?? '');
      this.seen.add(entity.id);
    }
    for (const [id, avatar] of this.remotes) {
      if (this.seen.has(id)) continue;
      this.disposeAvatar(avatar);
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

  /** Quader als Teil einer Figur. Position ist der Mittelpunkt relativ zum Elternknoten. */
  private part(
    name: string,
    parent: TransformNode,
    material: StandardMaterial,
    size: readonly [width: number, height: number, depth: number],
    center: readonly [x: number, y: number, z: number],
  ): Mesh {
    const mesh = CreateBox(name, { width: size[0], height: size[1], depth: size[2] }, this.scene);
    mesh.parent = parent;
    mesh.position.set(center[0], center[1], center[2]);
    mesh.material = material;
    mesh.isPickable = false;
    return mesh;
  }

  /** Liefert eine Figur der gewünschten Seite. Passt die vorhandene nicht, wird sie ersetzt. */
  private ensureAvatar(existing: Avatar | null, faction: Faction, withLabel: boolean): Avatar {
    if (existing && existing.faction === faction) return existing;
    // Eine Spieler-ID kann nach einem Wechsel einem Spieler der anderen Seite gehören.
    if (existing) this.disposeAvatar(existing);
    return this.createAvatar(faction, withLabel);
  }

  private disposeAvatar(avatar: Avatar): void {
    // Material und Textur des Namensschilds gehören nur dieser Figur, der Rest ist geteilt.
    avatar.label?.dispose(false, true);
    avatar.root.dispose();
  }

  /**
   * Baut eine Figur aus Quadern. Polizei und Crew unterscheiden sich in der Form, nicht nur in
   * der Farbe: Polizisten tragen eine Schirmmütze und ein Abzeichen auf der Brust, die Crew
   * einen Rucksack und ein Tuch vor dem Gesicht.
   */
  private createAvatar(faction: Faction, withLabel: boolean): Avatar {
    const scene = this.scene;
    const look = this.looks[faction];
    const root = new TransformNode('player', scene);
    const turn = new TransformNode('turn', scene);
    turn.parent = root;
    const pose = new TransformNode('pose', scene);
    pose.parent = turn;

    const legWidth = LEGS.halfWidth - 0.01;
    for (const side of [-1, 1]) {
      this.part(
        'leg',
        pose,
        look.trousers,
        [legWidth, LEGS.maxY - LEGS.minY, LEGS.halfDepth * 2],
        [(side * LEGS.halfWidth) / 2, (LEGS.minY + LEGS.maxY) / 2, 0],
      );
    }
    const torsoHeight = TORSO.maxY - TORSO.minY;
    const torsoCenterY = (TORSO.minY + TORSO.maxY) / 2;
    this.part(
      'torso',
      pose,
      look.jacket,
      [(TORSO.halfWidth - ARM_WIDTH) * 2, torsoHeight, TORSO.halfDepth * 2],
      [0, torsoCenterY, 0],
    );

    const head = new TransformNode('head', scene);
    head.parent = pose;
    head.position.y = HEAD.minY;
    const headHeight = HEAD.maxY - HEAD.minY;
    const headWidth = HEAD.halfWidth * 2;
    const headDepth = HEAD.halfDepth * 2;
    this.part(
      'skull',
      head,
      this.skinMaterial,
      [headWidth, headHeight, headDepth],
      [0, headHeight / 2, 0],
    );
    // Ein dunkles "Visier" zeigt, wohin die Figur blickt.
    this.part('visor', head, this.darkMaterial, [0.2, 0.06, 0.02], [0, 0.17, HEAD.halfDepth]);

    const arm = (side: number): TransformNode => {
      const shoulder = new TransformNode('shoulder', scene);
      shoulder.parent = pose;
      shoulder.position.set(side * (TORSO.halfWidth - ARM_WIDTH / 2), SHOULDER_Y, 0);
      this.part(
        'arm',
        shoulder,
        look.jacket,
        [ARM_WIDTH, ARM_LENGTH, 0.12],
        [0, -ARM_LENGTH / 2 + 0.05, 0],
      );
      return shoulder;
    };
    const armLeft = arm(-1);
    const armRight = arm(1);

    if (faction === Faction.Police) {
      // Schirmmütze: Deckel auf dem Kopf und ein Schirm nach vorn.
      this.part(
        'cap',
        head,
        look.trousers,
        [headWidth + 0.02, 0.07, headDepth + 0.02],
        [0, headHeight - 0.035, 0],
      );
      this.part(
        'brim',
        head,
        look.trousers,
        [headWidth, 0.02, 0.1],
        [0, headHeight - 0.07, HEAD.halfDepth + 0.05],
      );
      this.part(
        'badge',
        pose,
        this.badgeMaterial,
        [0.07, 0.08, 0.02],
        [-0.08, TORSO.maxY - 0.17, TORSO.halfDepth],
      );
    } else {
      this.part(
        'pack',
        pose,
        this.packMaterial,
        [0.28, 0.36, 0.1],
        [0, torsoCenterY + 0.05, -TORSO.halfDepth - 0.05],
      );
      this.part(
        'scarf',
        head,
        this.darkMaterial,
        [headWidth + 0.02, 0.09, headDepth + 0.02],
        [0, 0.055, 0],
      );
    }

    // Die Waffe sitzt dort, wo der Server die Mündung rechnet (MUZZLE), und nickt mit dem Blick.
    const weaponMount = new TransformNode('weapon-mount', scene);
    weaponMount.parent = pose;
    weaponMount.position.set(MUZZLE.right, MUZZLE.height, 0);
    const weapon = CreateBox('weapon', { size: 1 }, scene);
    weapon.parent = weaponMount;
    weapon.material = this.weaponMaterial;
    weapon.isPickable = false;
    weapon.setEnabled(false);

    let label: Mesh | null = null;
    if (withLabel) {
      label = CreatePlane('label', { width: 2, height: 0.375 }, scene);
      label.parent = root;
      label.position.y = BODY_HEIGHT + 0.4;
      label.billboardMode = Mesh.BILLBOARDMODE_ALL;
      label.isPickable = false;
      const texture = new DynamicTexture(
        'label',
        { width: LABEL_WIDTH, height: LABEL_HEIGHT },
        scene,
        true,
      );
      texture.hasAlpha = true;
      const labelMaterial = new StandardMaterial('label', scene);
      labelMaterial.diffuseTexture = texture;
      labelMaterial.emissiveColor = Color3.White();
      labelMaterial.disableLighting = true;
      label.material = labelMaterial;
      label.setEnabled(false);
    }
    return {
      faction,
      root,
      turn,
      pose,
      head,
      armLeft,
      armRight,
      weaponMount,
      weapon,
      shownWeapon: 0,
      label,
      labelText: '',
    };
  }

  /**
   * Stellt eine Figur an ihren Platz und in die Haltung ihres Status. Die Haltungen sind
   * Platzhalter bis zu den Animationen: Arme hoch (ergeben), Hände auf dem Rücken (gefesselt),
   * gebeugt (betäubt), liegend (K. o.). Der Status ist so auch ohne Farbe zu erkennen.
   */
  private pose(avatar: Avatar, figure: FigureState): void {
    avatar.root.position.set(figure.x, figure.y, figure.z);
    avatar.turn.rotation.y = figure.yaw;

    const pitch = Math.max(-MAX_HEAD_PITCH, Math.min(MAX_HEAD_PITCH, figure.pitch));
    let lean = 0;
    let offsetY = 0;
    let offsetZ = 0;
    let headPitch = -pitch;
    let leftArm = 0;
    let rightArm = 0;
    let spread = 0;
    let armed = false;
    switch (figure.status) {
      case PlayerStatus.Alive:
        // Der rechte Arm hält die Waffe nach vorn und folgt dem Blick.
        rightArm = -Math.PI / 2 - pitch;
        armed = true;
        break;
      case PlayerStatus.Surrendering:
        leftArm = rightArm = -2.2;
        break;
      case PlayerStatus.Surrendered:
        leftArm = rightArm = -Math.PI;
        spread = 0.25;
        break;
      case PlayerStatus.Cuffed:
        leftArm = rightArm = 0.5;
        spread = -0.25;
        headPitch = 0.3;
        break;
      case PlayerStatus.Stunned:
        lean = 0.5;
        headPitch = 0.4;
        leftArm = rightArm = -0.3;
        break;
      case PlayerStatus.Dead:
        // Auf dem Rücken, die Mitte des Körpers über der Fußposition.
        lean = -Math.PI / 2;
        offsetY = TORSO.halfDepth;
        offsetZ = BODY.halfHeight;
        headPitch = 0;
        spread = 0.4;
        break;
      case PlayerStatus.Jailed:
        break;
    }
    avatar.pose.rotation.x = lean;
    avatar.pose.position.set(0, offsetY, offsetZ);
    avatar.head.rotation.x = headPitch;
    avatar.armLeft.rotation.set(leftArm, 0, -spread);
    avatar.armRight.rotation.set(rightArm, 0, spread);

    const weapon = armed ? weaponInSlot(sideOf(figure.faction) ?? 'crew', figure.slot) : undefined;
    const weaponId = weapon?.id ?? 0;
    if (avatar.shownWeapon !== weaponId) {
      avatar.shownWeapon = weaponId;
      avatar.weapon.setEnabled(weaponId !== 0);
      if (weaponId !== 0) {
        const [length, height, width] = WEAPON_BOXES[weaponId];
        avatar.weapon.scaling.set(width, height, length);
        // Das vordere Ende liegt an der Mündung.
        avatar.weapon.position.set(0, 0, MUZZLE.forward - length / 2);
        avatar.weapon.material =
          weaponId === WeaponId.Taser ? this.taserMaterial : this.weaponMaterial;
      }
    }
    avatar.weaponMount.rotation.x = -pitch;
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
}
