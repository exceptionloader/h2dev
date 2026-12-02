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
import {
  CONTAINER_KINDS,
  type BoxDef,
  type BoxKind,
  type DoorDef,
  type HideSpotDef,
  type LevelDef,
} from '@heatrush/content';
import {
  Activity,
  EntityFlag,
  Faction,
  ObjectKind,
  ObjectState,
  PlayerStatus,
  Weather,
  dequantizePos,
  isPoliceOutfit,
  unpackEnv,
  unpackLook,
  unpackYaw8,
  type ContainerRecord,
  type ObjectRecord,
} from '@heatrush/protocol';
import {
  BODY,
  HAZE_END,
  HAZE_START,
  HITBOXES,
  HitZone,
  MUZZLE,
  WeaponId,
  inZone,
  isWeaponId,
  weatherRange,
} from '@heatrush/sim';
import { CombatEffects } from './effects';
import { figureRange, hazeAlpha } from './sense-model';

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
/** Eine offene Tür steht so weit auf (Bogenmaß). Nur fürs Auge: Offen blockiert sie gar nichts. */
const DOOR_OPEN_ANGLE = 1.45;
/** Die Deckkraft einer Figur im Dunst ändert sich in so vielen Stufen (spart Arbeit pro Frame). */
const ALPHA_STEPS = 8;
/** Himmel und Licht nach Wetter und Tageszeit. Platzhalter bis zum Ablauf in M5. */
const SKY_CLEAR = new Color3(0.56, 0.69, 0.82);
const SKY_RAIN = new Color3(0.42, 0.47, 0.53);
const SKY_FOG = new Color3(0.66, 0.68, 0.7);
const SKY_NIGHT = new Color3(0.05, 0.07, 0.12);

/** Maße eines Containers nach Größe: Breite, Höhe, Tiefe in Metern. */
const CONTAINER_SIZES = {
  small: [0.5, 0.5, 0.4],
  large: [0.9, 0.7, 0.6],
} as const;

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

interface DoorView {
  readonly def: DoorDef;
  /** Dreht das Türblatt um seine Kante. */
  readonly hinge: TransformNode;
  closed: boolean;
}

interface ContainerView {
  readonly root: TransformNode;
  readonly lid: TransformNode;
  open: boolean;
}

interface Avatar {
  faction: Faction;
  /** Alle sichtbaren Teile, für die Deckkraft im Dunst. */
  meshes: Mesh[];
  /** Zuletzt gesetzte Deckkraft in Stufen (ALPHA_STEPS = voll). */
  alphaStep: number;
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
  /** Waffe in der Hand, 0 = keine. */
  weapon: WeaponId | 0;
  /** Was die Figur sichtbar tut (Activity), für die Haltung. */
  activity: Activity;
  /** Steht die Figur am Boden? In der Luft hängen die Beine nicht anders, nur die Schritte fehlen. */
  grounded: boolean;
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

/**
 * Wer liefert die Namen? In der Praxis der GameClient. Einen Namen haben nur Teammitglieder
 * (Team-Platz 1 bis 15). Fremde haben keinen, also auch kein Namensschild.
 */
export interface PlayerDirectory {
  getName(id: number): string | undefined;
}

/** Zustand der Welt-Objekte für einen Frame. */
export interface WorldObjectsView {
  /**
   * Ob eine Tür gerade zu ist. Maßgeblich ist die Simulation der eigenen Vorhersage: Sie trägt
   * den Zustand aus dem letzten Datensatz des Servers, sonst den aus den Level-Daten.
   */
  doorClosed(id: number): boolean;
  /** Türen und Container, die der Server diesem Client gemeldet hat. */
  readonly records: ReadonlyMap<number, ObjectRecord>;
  /** Figuren (Handle oder Team-Platz), die gerade geschossen haben: Mündungsfeuer beleuchtet sie. */
  recentlyFired(id: number): boolean;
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

/**
 * Darstellung: Level, Türen, Container, Verstecke, Spielfiguren und Kamera. Kennt kein Netzwerk
 * und zeigt nur, was der Client bekommen hat: Eine Figur, die der Server nicht mehr überträgt,
 * verschwindet im selben Frame, ohne Nachbild.
 */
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
  private readonly doorMaterial: StandardMaterial;
  private readonly containerMaterials = new Map<number, StandardMaterial>();
  private readonly sky: HemisphericLight;
  private readonly sun: DirectionalLight;
  private readonly level: LevelDef;
  private readonly doors: DoorView[] = [];
  private readonly containers = new Map<number, ContainerView>();
  private readonly lightMarks: Mesh[] = [];
  private env = 0;
  private localAvatar: Avatar | null = null;
  private readonly remotes = new Map<number, Avatar>();
  private readonly seen = new Set<number>();

  /** Zähler für die Entwickler-Schnittstelle (Browser-Test). */
  readonly counts = { doorsOpen: 0, containers: 0, figures: 0 };

  constructor(canvas: HTMLCanvasElement, level: LevelDef) {
    this.engine = new Engine(canvas, true, { stencil: false, limitDeviceRatio: 2 }, true);
    if (this.engine.webGLVersion < 2) throw new Error('WebGL2 fehlt');

    const scene = new Scene(this.engine);
    this.scene = scene;
    scene.clearColor = new Color4(0.56, 0.69, 0.82, 1);
    // Eingaben verarbeitet input.ts. Babylon soll weder Zeiger abfangen noch Meshes picken.
    scene.detachControl();

    this.level = level;
    const sky = new HemisphericLight('sky', new Vector3(0, 1, 0), scene);
    sky.groundColor = new Color3(0.32, 0.33, 0.38);
    this.sky = sky;
    const sun = new DirectionalLight('sun', new Vector3(-0.45, -1, 0.6), scene);
    this.sun = sun;

    // Übersicht über das Gelände, solange noch keine eigene Figur da ist.
    this.camera = new TargetCamera('camera', new Vector3(0, 16, -30), scene);
    this.camera.rotation.set(0.45, 0, 0);
    this.camera.fov = CAMERA_FOV;
    // Die Kamera hält 0,2 m Abstand zu jeder Wand (CAMERA.radius). Die vordere Schnittebene
    // muss deutlich näher liegen, sonst schneidet sie an den Bildecken in die Wand.
    this.camera.minZ = 0.05;
    this.camera.maxZ = 500;

    this.doorMaterial = flatMaterial(scene, 'door', new Color3(0.45, 0.3, 0.18));
    this.darkMaterial = flatMaterial(scene, 'dark', new Color3(0.08, 0.09, 0.11));
    this.badgeMaterial = flatMaterial(scene, 'badge', new Color3(0.95, 0.8, 0.25));
    this.buildLevel(level);
    this.buildDoors(level);
    this.buildHideSpots(level);
    this.buildLightMarks(level);
    this.setEnv(0);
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
   * Wetter und Tageszeit des Shards (Welcome.env): Himmel, Licht und der Dunst kurz vor der
   * Sichtgrenze. Jenseits der Übertragungsdistanz schickt der Server keine Figur: Der Dunst
   * versteckt nichts, er verhindert nur, dass Figuren an der Grenze sichtbar aufspringen.
   */
  setEnv(env: number): void {
    this.env = env;
    const { weather, night } = unpackEnv(env);
    const base =
      weather === Weather.Rain ? SKY_RAIN : weather === Weather.Fog ? SKY_FOG : SKY_CLEAR;
    const color = night ? SKY_NIGHT : base;
    this.scene.clearColor = new Color4(color.r, color.g, color.b, 1);
    this.scene.fogMode = Scene.FOGMODE_LINEAR;
    this.scene.fogColor = color;
    const range = weatherRange(weather);
    this.scene.fogStart = HAZE_START * range;
    this.scene.fogEnd = HAZE_END * range;
    this.sky.intensity = night ? 0.3 : 0.75;
    this.sun.intensity = night ? 0.08 : weather === Weather.Clear ? 0.55 : 0.3;
    // Beleuchtete Zonen sieht man nur nachts: Dort ist eine Figur so weit zu sehen wie am Tag.
    for (const mark of this.lightMarks) mark.setEnabled(night);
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
    objects: WorldObjectsView | null,
  ): void {
    if (local) {
      this.localAvatar = this.ensureAvatar(this.localAvatar, local.faction, false);
      // Die eigene Figur blendet nie im Dunst aus. Ein- und ausgeblendet wird sie nur hier.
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

    this.updateObjects(objects);

    this.seen.clear();
    const eye = this.camera.position;
    for (const entity of remotes) {
      const look = unpackLook(entity.look);
      // Die Seite ist kein Datenfeld: Polizei erkennt man an der Uniform (Outfit ab 32).
      const faction = isPoliceOutfit(look.outfit) ? Faction.Police : Faction.Crew;
      const avatar = this.ensureAvatar(this.remotes.get(entity.id) ?? null, faction, true);
      this.remotes.set(entity.id, avatar);
      this.seen.add(entity.id);
      // Dunst: Kurz vor der Sichtgrenze blendet die Figur aus. Nachts gilt für unbeleuchtete
      // Figuren die kurze Sichtweite, außer sie stehen im Licht oder haben gerade geschossen.
      const lit =
        (objects?.recentlyFired(entity.id) ?? false) ||
        (this.level.lightZones ?? []).some((zone) => inZone(zone, entity));
      const distance = Math.hypot(entity.x - eye.x, entity.y - eye.y, entity.z - eye.z);
      const alpha = hazeAlpha(distance, figureRange(this.env, lit));
      if (!this.setAlpha(avatar, alpha)) continue;
      this.pose(avatar, {
        x: entity.x,
        y: entity.y,
        z: entity.z,
        yaw: yawToRadians(entity.yaw),
        pitch: pitchToRadians(entity.pitch),
        status: entity.status,
        faction,
        weapon: isWeaponId(look.weapon) ? look.weapon : 0,
        activity: entity.activity,
        grounded: (entity.flags & EntityFlag.Grounded) !== 0,
      });
      // Der Name kommt getrennt vom Snapshot und kann deshalb erst später da sein. Fremde
      // haben keinen: Ihr Schild bleibt aus.
      this.setLabel(avatar, directory?.getName(entity.id) ?? '');
    }
    // Ohne Nachbild: Was der Server nicht mehr überträgt, verschwindet sofort.
    for (const [id, avatar] of this.remotes) {
      if (this.seen.has(id)) continue;
      this.disposeAvatar(avatar);
      this.remotes.delete(id);
    }
    this.counts.figures = this.remotes.size;
  }

  /** Türen und Container auf den Stand bringen, den der Client kennt. */
  private updateObjects(objects: WorldObjectsView | null): void {
    let open = 0;
    for (const door of this.doors) {
      const closed = objects ? objects.doorClosed(door.def.id) : door.def.closed;
      if (!closed) open++;
      if (closed === door.closed) continue;
      door.closed = closed;
      door.hinge.rotation.y = closed ? 0 : DOOR_OPEN_ANGLE;
    }
    this.counts.doorsOpen = open;

    const records = objects?.records;
    for (const [id, view] of this.containers) {
      if (records?.has(id)) continue;
      view.root.dispose();
      this.containers.delete(id);
    }
    if (records) {
      for (const record of records.values()) {
        if (record.kind !== ObjectKind.Container) continue;
        let view = this.containers.get(record.id);
        if (!view) {
          view = this.createContainer(record);
          this.containers.set(record.id, view);
        }
        const isOpen = record.state === ObjectState.Open;
        if (isOpen === view.open) continue;
        view.open = isOpen;
        // Geöffnet steht der Deckel hoch: Den Zustand erkennt man an der Form.
        view.lid.rotation.x = isOpen ? -1.2 : 0;
      }
    }
    this.counts.containers = this.containers.size;
  }

  /**
   * Setzt die Deckkraft einer Figur. false: Sie ist ganz im Dunst und wird nicht gezeichnet.
   */
  private setAlpha(avatar: Avatar, alpha: number): boolean {
    const step = Math.round(Math.max(0, Math.min(1, alpha)) * ALPHA_STEPS);
    if (step !== avatar.alphaStep) {
      avatar.alphaStep = step;
      avatar.root.setEnabled(step > 0);
      const visibility = step / ALPHA_STEPS;
      for (const mesh of avatar.meshes) mesh.visibility = visibility;
    }
    return step > 0;
  }

  render(): void {
    this.scene.render();
  }

  private buildLevel(level: LevelDef): void {
    const groups = new Map<BoxKind, Mesh[]>();
    for (const box of level.boxes) {
      const group = groups.get(box.kind);
      if (group) group.push(this.createBox(box));
      else groups.set(box.kind, [this.createBox(box)]);
    }
    for (const [kind, meshes] of groups) {
      const material = flatMaterial(this.scene, kind, KIND_COLORS[kind]);
      if (kind === 'ground') {
        material.diffuseColor = Color3.White();
        material.diffuseTexture = this.createGridTexture(KIND_COLORS.ground);
      }
      // Ein Mesh pro Art statt eines pro Quader: Das Blockviertel hat fast 1.000 Quader, und
      // jeder einzelne wäre ein eigener Zeichenaufruf.
      const merged = meshes.length > 1 ? Mesh.MergeMeshes(meshes, true, true) : meshes[0];
      if (!merged) continue;
      merged.material = material;
      // Statische Geometrie: Die Weltmatrix muss nie neu berechnet werden.
      merged.freezeWorldMatrix();
      merged.isPickable = false;
    }
  }

  // TODO(HR): Türen, Container und der Sehschlitz der Verstecke sind Quader als Platzhalter.
  // Modelle und Animationen liefert der Auftraggeber (docs/OFFEN.md).
  /**
   * Türen: ein Blatt, das um seine senkrechte Kante dreht. Den Zustand schaltet nur der Server,
   * hier wird er gezeigt. Der Knauf macht die Tür auch ohne Farbe erkennbar.
   */
  private buildDoors(level: LevelDef): void {
    for (const def of level.doors ?? []) {
      const [hx, hy, hz] = def.halfExtents;
      const frame = new TransformNode('door', this.scene);
      frame.position.set(def.center[0], def.center[1], def.center[2]);
      if (def.rotation) frame.rotationQuaternion = new Quaternion(...def.rotation);
      // Die Kante liegt am Ende der längeren waagerechten Seite.
      const alongX = hx >= hz;
      const hinge = new TransformNode('door-hinge', this.scene);
      hinge.parent = frame;
      hinge.position.set(alongX ? -hx : 0, 0, alongX ? 0 : -hz);
      const leaf = this.part(
        'door-leaf',
        hinge,
        this.doorMaterial,
        [hx * 2, hy * 2, hz * 2],
        [alongX ? hx : 0, 0, alongX ? 0 : hz],
      );
      const knob = this.part(
        'door-knob',
        leaf,
        this.badgeMaterial,
        alongX ? [0.08, 0.08, hz * 2 + 0.12] : [hx * 2 + 0.12, 0.08, 0.08],
        [alongX ? hx * 0.75 : 0, 0, alongX ? 0 : hz * 0.75],
      );
      knob.isPickable = false;
      const view: DoorView = { def, hinge, closed: true };
      this.doors.push(view);
      if (!def.closed) {
        view.closed = false;
        hinge.rotation.y = DOOR_OPEN_ANGLE;
      }
    }
  }

  /**
   * Verstecke: Der Körper (Schrank, Kiste) steht schon als Quader im Level. Hier kommt nur der
   * Sehschlitz dazu, an dem man ein Versteck erkennt. Ob jemand darin sitzt, weiß der Client
   * nicht: Dafür gibt es kein Datenfeld.
   */
  private buildHideSpots(level: LevelDef): void {
    for (const spot of level.hideSpots ?? []) {
      const slit = this.createSlit(spot);
      slit.freezeWorldMatrix();
    }
  }

  private createSlit(spot: HideSpotDef): Mesh {
    const mesh = CreateBox('slit', { width: 0.5, height: 0.07, depth: 0.04 }, this.scene);
    const [x, y, z] = spot.slit.origin;
    // Ein Stück zurück zur Front: Der Ursprung des Schlitzes liegt knapp vor dem Versteck.
    const yaw = yawToRadians(spot.slit.yaw);
    mesh.position.set(x - Math.sin(yaw) * 0.08, y, z - Math.cos(yaw) * 0.08);
    mesh.rotation.y = yaw;
    mesh.material = this.darkMaterial;
    mesh.isPickable = false;
    return mesh;
  }

  /** Helle Flächen am Boden für die beleuchteten Zonen. Nur nachts zu sehen (setEnv). */
  private buildLightMarks(level: LevelDef): void {
    const zones = level.lightZones ?? [];
    if (zones.length === 0) return;
    const material = new StandardMaterial('light-zone', this.scene);
    material.diffuseColor = Color3.Black();
    material.specularColor = Color3.Black();
    material.emissiveColor = new Color3(0.95, 0.85, 0.55);
    material.alpha = 0.16;
    for (const zone of zones) {
      const mesh = CreateBox(
        'light-zone',
        { width: zone.halfExtents[0] * 2, height: 0.02, depth: zone.halfExtents[2] * 2 },
        this.scene,
      );
      mesh.position.set(
        zone.center[0],
        zone.center[1] - zone.halfExtents[1] + 0.06,
        zone.center[2],
      );
      mesh.material = material;
      mesh.isPickable = false;
      mesh.freezeWorldMatrix();
      this.lightMarks.push(mesh);
    }
  }

  /**
   * Ein Container als Quader mit Deckel. Lage und Art kennt der Client nur aus dem Datensatz
   * des Servers, den Inhalt gar nicht (erst nach dem eigenen Öffnen, siehe ContainerList).
   */
  private createContainer(record: ContainerRecord): ContainerView {
    const type = record.containerType;
    const kind = Object.hasOwn(CONTAINER_KINDS, type) ? CONTAINER_KINDS[type] : undefined;
    const [width, height, depth] = CONTAINER_SIZES[kind?.size ?? 'small'];
    let material = this.containerMaterials.get(type);
    if (!material) {
      // Vier Farbtöne reihum. Die Art steht zusätzlich im Hinweis am Ziel als Text.
      const tones = [
        new Color3(0.2, 0.55, 0.5),
        new Color3(0.5, 0.52, 0.56),
        new Color3(0.62, 0.48, 0.26),
        new Color3(0.3, 0.32, 0.4),
      ];
      material = flatMaterial(this.scene, `container-${type}`, tones[type % tones.length]!);
      this.containerMaterials.set(type, material);
    }
    const root = new TransformNode('container', this.scene);
    root.position.set(dequantizePos(record.x), dequantizePos(record.y), dequantizePos(record.z));
    root.rotation.y = yawToRadians(unpackYaw8(record.yaw));
    const lidHeight = 0.06;
    this.part(
      'container-body',
      root,
      material,
      [width, height - lidHeight, depth],
      [0, -lidHeight / 2, 0],
    );
    // Der Deckel dreht um seine hintere Kante.
    const lid = new TransformNode('container-lid', this.scene);
    lid.parent = root;
    lid.position.set(0, height / 2 - lidHeight, -depth / 2);
    this.part(
      'container-top',
      lid,
      this.darkMaterial,
      [width, lidHeight, depth],
      [0, lidHeight / 2, depth / 2],
    );
    this.part('container-latch', lid, this.badgeMaterial, [0.1, 0.08, 0.03], [0, 0, depth + 0.015]);
    return { root, lid, open: false };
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
      // Das Namensschild blendet nicht mit aus: Es gehört nur Teammitgliedern, und die sieht
      // man ohnehin über ihren Marker.
      meshes: root.getChildMeshes(false).filter((mesh): mesh is Mesh => mesh !== label),
      alphaStep: ALPHA_STEPS,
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
        if (figure.activity === Activity.Open || figure.activity === Activity.Cuff) {
          // Beide Hände nach vorn am Ziel: Man sieht, dass die Figur gerade etwas öffnet oder
          // Handschellen anlegt, und dass sie dabei nicht schießt.
          leftArm = rightArm = -1.2;
          lean = 0.15;
        } else if (figure.activity === Activity.LeaveHide) {
          // Steigt aus einem Versteck: gebückt und ohne Waffe im Anschlag.
          lean = 0.45;
          leftArm = rightArm = -0.5;
        } else {
          // Der rechte Arm hält die Waffe nach vorn und folgt dem Blick.
          rightArm = -Math.PI / 2 - pitch;
          armed = true;
        }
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

    const weaponId = armed ? figure.weapon : 0;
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
