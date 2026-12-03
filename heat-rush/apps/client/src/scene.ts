// Gezielte Modulpfade statt des Paket-Index: Nur so bleibt der Rest von Babylon.js draußen.
import { TargetCamera } from '@babylonjs/core/Cameras/targetCamera';
import { Engine } from '@babylonjs/core/Engines/engine';
import { SceneInstrumentation } from '@babylonjs/core/Instrumentation/sceneInstrumentation';
import { DirectionalLight } from '@babylonjs/core/Lights/directionalLight';
import { HemisphericLight } from '@babylonjs/core/Lights/hemisphericLight';
import { StandardMaterial } from '@babylonjs/core/Materials/standardMaterial';
import { DynamicTexture } from '@babylonjs/core/Materials/Textures/dynamicTexture';
import { Texture } from '@babylonjs/core/Materials/Textures/texture';
import { Color3, Color4 } from '@babylonjs/core/Maths/math.color';
import { Quaternion, Vector3, Vector4 } from '@babylonjs/core/Maths/math.vector';
import { CreateBox } from '@babylonjs/core/Meshes/Builders/boxBuilder';
import { CreateCylinder } from '@babylonjs/core/Meshes/Builders/cylinderBuilder';
import { CreatePlane } from '@babylonjs/core/Meshes/Builders/planeBuilder';
// Instanzen (Türen) hängt Babylon 9 nur mit diesem Import an Mesh an.
import '@babylonjs/core/Meshes/instancedMesh';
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
  type SafeZoneDef,
  type BoxKind,
  type DoorDef,
  type HideSpotDef,
  type LevelDef,
} from '@heatrush/content';
import {
  Activity,
  CrimeTargetPhase,
  CrimeTargetType,
  EntityFlag,
  Faction,
  ObjectKind,
  ObjectState,
  PlayerStatus,
  GarageType,
  SpikeState,
  dequantizePos,
  unpackCrimeTargetState,
  isPoliceOutfit,
  unpackLook,
  unpackYaw8,
  type BagRecord,
  type CameraRecord,
  type ContainerRecord,
  type CrimeTargetRecord,
  type GarageRecord,
  type HelicopterRecord,
  type ObjectRecord,
  type SpikeStripRecord,
} from '@heatrush/protocol';
import {
  BODY,
  HITBOXES,
  HitZone,
  MUZZLE,
  SEATED,
  VEHICLES,
  WeaponId,
  inZone,
  isVehicleModelId,
  isWeaponId,
  viewRangeAt,
  type EnvState,
} from '@heatrush/sim';
import { CombatEffects } from './effects';
import { pickFullFigures } from './npc-model';
import { Crowd, type CrowdFigure } from './npcs';
import { readCounters, type RenderCounters } from './perf';
import { QUALITY_PROFILES, type QualityProfile } from './quality';
import { hazeAlpha } from './sense-model';
import { VehicleViews, vehicleLocalToWorld, vehicleYaw, type VehicleFrame } from './vehicles';
import { CityChunks } from './world/chunks';
import { PORT_SOLANO, PORT_SOLANO_CHUNKS } from './world/portsolano';
import { DEFAULT_ENV, SkyView, type SkyState } from './world/sky';

const KIND_COLORS: Record<BoxKind, Color3> = {
  ground: new Color3(0.4, 0.42, 0.45),
  wall: new Color3(0.27, 0.31, 0.4),
  block: new Color3(0.83, 0.5, 0.22),
  ramp: new Color3(0.3, 0.62, 0.4),
  stairs: new Color3(0.8, 0.7, 0.3),
  platform: new Color3(0.32, 0.55, 0.72),
  // Seit M5 (Port Solano): Untergründe und Deko. Deko hat keine Kollision, nur Darstellung.
  road: new Color3(0.23, 0.24, 0.26),
  sidewalk: new Color3(0.64, 0.63, 0.6),
  soft: new Color3(0.31, 0.54, 0.24),
  water: new Color3(0.17, 0.44, 0.62),
  deco: new Color3(0.55, 0.5, 0.46),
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
/** Sichtweite der Kamera in einer Stadt aus Kacheln: bis zur Silhouette am anderen Ende. */
const CITY_MAX_Z = 3000;

/** Maße eines Containers nach Größe: Breite, Höhe, Tiefe in Metern. */
/** Blinktakt des Alarms an einem Delikt-Ziel (ms je Phase). */
const ALARM_BLINK_MS = 280;
/** Zeitkonstante, mit der der Hubschrauber seiner gemeldeten Lage folgt (ms). */
const HELICOPTER_SMOOTH_MS = 350;
/** Ab so weit springt der Hubschrauber, statt zu gleiten (Meter): neue Meldung nach langer Pause. */
const HELICOPTER_JUMP = 60;
/** Radius des Lichtkegels am Boden (Meter). Rein zur Anzeige: Wen er sucht, steht nur in Incident. */
const HELICOPTER_CONE_RADIUS = 9;
/** Höhe der Säule über einem Extraction-Punkt (Meter). Die Höhe des Punkts nennt der Server nicht. */
const ZONE_COLUMN_HEIGHT = 40;
/** Der Zielpunkt einer Tasche liegt so weit über dem Boden (wie im Server). */
const BAG_POINT_HEIGHT = 0.25;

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
/**
 * Eine sitzende Figur: Ihr Kopf liegt SEATED.head über dem Sitzpunkt (wie im Server). Die Füße
 * der stehenden Figur liegen dann so weit darunter. Die Beine stecken im Fahrzeug.
 */
const SEATED_FEET = SEATED.head - (HEAD.minY + HEAD.maxY) / 2;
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

/** Kasse oder Geldautomat (M4). Die Lade fährt aus, wenn das Ziel offen oder leer ist. */
interface CrimeTargetView {
  readonly root: TransformNode;
  readonly drawer: TransformNode;
  readonly cash: Mesh;
  readonly beacon: Mesh;
  /** Wie weit die Lade offen ausfährt (Meter, lokal nach vorn). */
  readonly travel: number;
  phase: CrimeTargetPhase | null;
  alarm: boolean;
}

interface HelicopterView {
  readonly root: TransformNode;
  readonly rotor: Mesh;
  readonly cone: Mesh;
  x: number;
  y: number;
  z: number;
  yaw: number;
  lastMs: number;
}

/** Marke eines Extraction-Punkts in der Welt (aus Self.Extract, Meter). */
export interface ZoneMarkView {
  readonly id: number;
  readonly x: number;
  readonly z: number;
  readonly radius: number;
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

/** Seit M5: was ein Frame außer Figuren und Objekten zeigt. */
export interface SceneExtras {
  /** Fremde Fahrzeuge (interpoliert) und das eigene als Fahrer (vorhergesagt). */
  vehicles: readonly VehicleFrame[];
  /** Sitz der eigenen Figur, null zu Fuß. */
  localSeat: { vehicle: number; seat: number } | null;
  nowMs: number;
}

/** Zählwerk eines Frames für Einstellungen, Messlauf und Messszene. */
export interface SceneCounts extends RenderCounters {
  fullFigures: number;
  crowd: number;
  vehicles: number;
  rainDrops: number;
  cityTriangles: number;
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
  /** Zeit des Frames in Millisekunden (Blinken des Alarms, Glättung des Hubschraubers). */
  readonly nowMs: number;
  /** Extraction-Punkte, die der Server diesem Spieler gerade nennt. Ohne Beute leer. */
  readonly zones: readonly ZoneMarkView[];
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

/** Leuchtendes Material ohne Licht, für Alarm, Lichtkegel und Marken. */
function glowMaterial(scene: Scene, name: string, color: Color3, alpha: number): StandardMaterial {
  const material = new StandardMaterial(name, scene);
  material.diffuseColor = Color3.Black();
  material.specularColor = Color3.Black();
  material.emissiveColor = color;
  material.disableLighting = true;
  if (alpha < 1) {
    material.alpha = alpha;
    // Auch von innen zu sehen: Wer in der Zone oder im Kegel steht, sieht die Wand um sich.
    material.backFaceCulling = false;
  }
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
  private readonly level: LevelDef;
  private readonly doors: DoorView[] = [];
  private readonly containers = new Map<number, ContainerView>();
  private readonly lightMarks: Mesh[] = [];
  private readonly crimeTargets = new Map<number, CrimeTargetView>();
  private readonly cameraProps = new Map<number, TransformNode>();
  private readonly bags = new Map<number, TransformNode>();
  private readonly zoneMarks = new Map<number, Mesh>();
  private helicopter: HelicopterView | null = null;
  private readonly props: {
    register: StandardMaterial;
    atm: StandardMaterial;
    cash: StandardMaterial;
    alarm: StandardMaterial;
    led: StandardMaterial;
    bag: StandardMaterial;
    crate: StandardMaterial;
    heli: StandardMaterial;
    cone: StandardMaterial;
    zone: StandardMaterial;
  };
  private envState: EnvState = DEFAULT_ENV;
  private envTick = 0;
  private readonly skyView: SkyView;
  private readonly instrumentation: SceneInstrumentation;
  private readonly city: CityChunks | null;
  private readonly vehicleViews: VehicleViews;
  private readonly crowd: Crowd;
  private readonly crowdFrame: CrowdFigure[] = [];
  private readonly seatOf = new Map<number, { frame: VehicleFrame; seat: number }>();
  private readonly spikes = new Map<number, { root: TransformNode; teeth: Mesh; state: number }>();
  private readonly garages = new Map<number, TransformNode>();
  private profile: QualityProfile = QUALITY_PROFILES.medium;
  private readonly baseScaling: number;
  private fullShown = 0;
  private localAvatar: Avatar | null = null;
  private readonly remotes = new Map<number, Avatar>();
  private readonly seen = new Set<number>();

  /** Zähler für die Entwickler-Schnittstelle (Browser-Test). */
  readonly counts = {
    doorsOpen: 0,
    containers: 0,
    figures: 0,
    crimeTargets: 0,
    alarms: 0,
    cameras: 0,
    bags: 0,
    helicopter: false,
    zones: 0,
    vehicles: 0,
    sirens: 0,
    spikes: 0,
    garages: 0,
    crowd: 0,
  };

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
    const sun = new DirectionalLight('sun', new Vector3(-0.45, -1, 0.6), scene);
    this.skyView = new SkyView(scene, sky, sun);
    // Zählwerk für Draw Calls (perf.ts): dieselbe Quelle wie die Messszene in der CI.
    this.instrumentation = new SceneInstrumentation(scene);
    this.baseScaling = this.engine.getHardwareScalingLevel();

    // Übersicht über das Gelände, solange noch keine eigene Figur da ist.
    this.camera = new TargetCamera('camera', new Vector3(0, 16, -30), scene);
    this.camera.rotation.set(0.45, 0, 0);
    this.camera.fov = CAMERA_FOV;
    // Die Kamera hält 0,2 m Abstand zu jeder Wand (CAMERA.radius). Die vordere Schnittebene
    // muss deutlich näher liegen, sonst schneidet sie an den Bildecken in die Wand.
    this.camera.minZ = 0.05;
    this.camera.maxZ = level.tiled ? CITY_MAX_Z : 500;

    this.doorMaterial = flatMaterial(scene, 'door', new Color3(0.45, 0.3, 0.18));
    this.darkMaterial = flatMaterial(scene, 'dark', new Color3(0.08, 0.09, 0.11));
    this.badgeMaterial = flatMaterial(scene, 'badge', new Color3(0.95, 0.8, 0.25));
    this.buildLevel(level);
    this.buildDoors(level);
    this.buildHideSpots(level);
    this.buildLightMarks(level);
    this.buildSafeZones(level.safeZones ?? []);
    this.props = {
      register: flatMaterial(scene, 'register', new Color3(0.32, 0.34, 0.38)),
      atm: flatMaterial(scene, 'atm', new Color3(0.55, 0.58, 0.62)),
      cash: flatMaterial(scene, 'cash', new Color3(0.36, 0.62, 0.32)),
      alarm: glowMaterial(scene, 'alarm', new Color3(1, 0.12, 0.08), 1),
      led: glowMaterial(scene, 'camera-led', new Color3(0.95, 0.15, 0.1), 1),
      bag: flatMaterial(scene, 'bag', new Color3(0.2, 0.2, 0.22)),
      crate: flatMaterial(scene, 'crate', new Color3(0.58, 0.44, 0.24)),
      heli: flatMaterial(scene, 'helicopter', new Color3(0.12, 0.14, 0.18)),
      cone: glowMaterial(scene, 'helicopter-light', new Color3(1, 0.96, 0.8), 0.14),
      zone: glowMaterial(scene, 'extract-zone', new Color3(0.3, 0.95, 0.55), 0.18),
    };
    // Stadt in Bezirken (M5): Die Darstellungs-Kacheln kommen vom eigenen Ursprung.
    this.city =
      level.tiled && level.id === PORT_SOLANO.id
        ? new CityChunks(scene, level.id, level.districts ?? [], PORT_SOLANO_CHUNKS)
        : null;
    this.vehicleViews = new VehicleViews(scene);
    this.crowd = new Crowd(scene);
    this.applySky(Vector3.Zero(), 0);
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
   * Seit M5: Umgebung aus der Nachricht Env und der Tick, zu dem sie gilt (Server-Tick des Frames).
   * Himmel, Licht, Dunst und Regen rechnet die Szene daraus in jedem Frame (world/sky.ts). Der
   * Dunst versteckt nichts: Jenseits der Übertragungsdistanz schickt der Server keine Figur. Er
   * verhindert nur, dass Figuren an der Grenze sichtbar aufspringen.
   */
  setEnv(env: Readonly<EnvState> | null, tick: number): void {
    this.envState = env ?? DEFAULT_ENV;
    this.envTick = Number.isFinite(tick) ? tick : 0;
  }

  /** Seit M5: Qualitätsprofil (Auflösung, Deko-Sichtweite, Regen, Zahl voller Figuren). */
  setQuality(profile: QualityProfile): void {
    // TODO(HR): Schatten (profile.shadows im Profil "high") fehlen noch. Ein ShadowGenerator für
    // die Sonne kostet pro Licht einen Durchgang mehr, das Budget misst M5-I zuerst ohne.
    if (profile === this.profile) return;
    this.profile = profile;
    this.engine.setHardwareScalingLevel(this.baseScaling / Math.max(0.25, profile.renderScale));
  }

  /** Aktueller Himmel (Tageszeit, Wetter, Sichtweite) für Anzeigen. */
  get skyNow(): Readonly<SkyState> {
    return this.skyView.state;
  }

  /** Zählwerk des letzten Frames. */
  counters(): SceneCounts {
    return {
      ...readCounters(this.scene, this.instrumentation),
      fullFigures: this.fullShown,
      crowd: this.crowd.count,
      vehicles: this.vehicleViews.counts.vehicles,
      rainDrops: this.skyView.rainDrops,
      cityTriangles: this.city?.stats.triangles ?? 0,
    };
  }

  /** Ist die Darstellung der Stadt unter diesem Punkt geladen? Ohne Kacheln immer. */
  cityReady(x: number, z: number): boolean {
    return this.city?.readyAt(x, z) ?? true;
  }

  private applySky(eye: Vector3, nowMs: number): SkyState {
    const state = this.skyView.update(
      this.envState,
      this.envTick,
      eye,
      this.profile.rainDrops,
      nowMs,
    );
    // Beleuchtete Zonen sieht man nur nachts: Dort ist eine Figur so weit zu sehen wie am Tag.
    for (const mark of this.lightMarks) mark.setEnabled(state.lights);
    return state;
  }

  /** Übertragungsdistanz für eine Figur, beleuchtet oder nicht (viewRangeAt wie im Server). */
  private figureRange(lit: boolean): number {
    return lit ? this.skyView.state.range : viewRangeAt(this.envState, this.envTick, false);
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
    extras: SceneExtras | null = null,
  ): void {
    const nowMs = extras?.nowMs ?? objects?.nowMs ?? 0;
    const vehicles = extras?.vehicles ?? [];
    // Wer sitzt wo? Der Client hängt Insassen an den Sitz aus VehicleRecord.Seats (M5.md 2.3).
    this.seatOf.clear();
    for (const frame of vehicles) {
      frame.seats.forEach((handle, seat) => {
        if (handle !== 0) this.seatOf.set(handle, { frame, seat });
      });
    }

    if (camera) {
      this.camera.position.set(camera.x, camera.y, camera.z);
      // Babylon: positive Drehung um X blickt nach unten, Yaw 0 blickt nach +Z.
      this.camera.rotation.set(-camera.pitch, camera.yaw, camera.roll ?? 0);
    }
    const eye = this.camera.position;
    const sky = this.applySky(eye, nowMs);
    this.city?.update(eye.x, eye.z, this.profile.lodScale, nowMs);

    if (local) {
      this.localAvatar = this.ensureAvatar(this.localAvatar, local.faction, false);
      const seat = extras?.localSeat ?? null;
      const frame = seat ? vehicles.find((entry) => entry.id === seat.vehicle) : undefined;
      const seated = seat && frame ? this.seatedFigure(local, frame, seat.seat) : null;
      // Die eigene Figur blendet nie im Dunst aus. Ein- und ausgeblendet wird sie nur hier. Im
      // Fahrzeug ohne dessen Datensatz bleibt sie aus, statt am letzten Fußpunkt zu stehen.
      const visible = local.visible && (seat === null || seated !== null);
      this.localAvatar.root.setEnabled(visible);
      if (visible) this.pose(this.localAvatar, seated ?? local);
    } else {
      this.localAvatar?.root.setEnabled(false);
    }

    this.updateObjects(objects);
    // Fahrzeuge mit Licht sind nachts so weit zu sehen wie am Tag (env.viewRange im Server).
    const vehicleRange = this.figureRange(true);
    this.vehicleViews.update(
      vehicles,
      (frame) =>
        extras?.localSeat?.vehicle === frame.id
          ? 1
          : hazeAlpha(Math.hypot(frame.x - eye.x, frame.y - eye.y, frame.z - eye.z), vehicleRange),
      sky.lights,
      nowMs,
    );
    this.counts.vehicles = this.vehicleViews.counts.vehicles;
    this.counts.sirens = this.vehicleViews.counts.sirens;

    // Höchstens 24 volle Figuren, die eigene zählt mit. Spieler zuerst, dann nach Abstand.
    const fullLimit = this.profile.fullFigures - (local ? 1 : 0);
    const full = pickFullFigures(remotes, eye, fullLimit);
    this.seen.clear();
    this.crowdFrame.length = 0;
    for (const entity of remotes) {
      const look = unpackLook(entity.look);
      // Die Seite ist kein Datenfeld: Polizei erkennt man an der Uniform (Outfit ab 32).
      const faction = isPoliceOutfit(look.outfit) ? Faction.Police : Faction.Crew;
      const mount =
        entity.activity === Activity.InVehicle ? (this.seatOf.get(entity.id) ?? null) : null;
      // Ein Insasse ohne übertragenes Fahrzeug hat keinen Ort: nicht zeichnen.
      if (entity.activity === Activity.InVehicle && mount === null) continue;
      // Dunst: Kurz vor der Sichtgrenze blendet die Figur aus. Nachts gilt für unbeleuchtete
      // Figuren die kurze Sichtweite, außer sie stehen im Licht, sitzen im Fahrzeug mit Licht
      // oder haben gerade geschossen.
      const lit =
        mount !== null ||
        (objects?.recentlyFired(entity.id) ?? false) ||
        (this.level.lightZones ?? []).some((zone) => inZone(zone, entity));
      const distance = Math.hypot(entity.x - eye.x, entity.y - eye.y, entity.z - eye.z);
      const alpha = hazeAlpha(distance, this.figureRange(lit));
      const figure: FigureState = {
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
      };
      const posed = (mount && this.seatedFigure(figure, mount.frame, mount.seat)) ?? figure;
      if (!full.has(entity.id)) {
        // Vereinfachte Figur: Die volle Figur gibt ihren Platz frei.
        const existing = this.remotes.get(entity.id);
        if (existing) {
          this.disposeAvatar(existing);
          this.remotes.delete(entity.id);
        }
        if (alpha > 0) {
          this.crowdFrame.push({
            x: posed.x,
            y: posed.y,
            z: posed.z,
            yaw: posed.yaw,
            look: entity.look,
            scale: alpha,
          });
        }
        continue;
      }
      const avatar = this.ensureAvatar(this.remotes.get(entity.id) ?? null, faction, true);
      this.remotes.set(entity.id, avatar);
      this.seen.add(entity.id);
      if (!this.setAlpha(avatar, alpha)) continue;
      this.pose(avatar, posed);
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
    this.crowd.update(this.crowdFrame, this.profile.crowd);
    this.fullShown = this.remotes.size + (local ? 1 : 0);
    this.counts.figures = this.remotes.size;
    this.counts.crowd = this.crowd.count;
  }

  /**
   * Eine Figur auf ihrem Sitz: Kopf SEATED.head über dem Sitzpunkt, Blick in Fahrtrichtung. Die
   * Haltung der Arme bleibt (Waffe aus dem Fenster gibt es nicht, der Server lehnt Schüsse ab).
   */
  private seatedFigure(figure: FigureState, frame: VehicleFrame, seat: number): FigureState | null {
    if (!isVehicleModelId(frame.model)) return null;
    const local = VEHICLES[frame.model].seatPos[seat];
    if (!local) return null;
    const point = vehicleLocalToWorld(frame, local);
    return {
      ...figure,
      x: point.x,
      y: point.y + SEATED_FEET,
      z: point.z,
      yaw: vehicleYaw(frame),
      pitch: 0,
      grounded: true,
    };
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
    this.updateLoopObjects(objects);
  }

  /**
   * Welt-Objekte des Crime-Loops (M4): Delikt-Ziele, Kameras, Taschen, Hubschrauber und die
   * Marken der Extraction-Punkte. Gezeigt wird nur, was der Server diesem Client gemeldet hat.
   */
  private updateLoopObjects(objects: WorldObjectsView | null): void {
    const records = objects?.records;
    const nowMs = objects?.nowMs ?? 0;
    const blinkOn = Math.floor(nowMs / ALARM_BLINK_MS) % 2 === 0;
    for (const [id, view] of this.crimeTargets) {
      if (records?.get(id)?.kind === ObjectKind.CrimeTarget) continue;
      view.root.dispose();
      this.crimeTargets.delete(id);
    }
    for (const [id, root] of this.cameraProps) {
      if (records?.get(id)?.kind === ObjectKind.Camera) continue;
      root.dispose();
      this.cameraProps.delete(id);
    }
    for (const [id, root] of this.bags) {
      if (records?.get(id)?.kind === ObjectKind.Bag) continue;
      root.dispose();
      this.bags.delete(id);
    }
    for (const [id, view] of this.spikes) {
      if (records?.get(id)?.kind === ObjectKind.SpikeStrip) continue;
      view.root.dispose();
      this.spikes.delete(id);
    }
    for (const [id, root] of this.garages) {
      if (records?.get(id)?.kind === ObjectKind.Garage) continue;
      root.dispose();
      this.garages.delete(id);
    }
    let helicopter: HelicopterRecord | null = null;
    let alarms = 0;
    if (records) {
      for (const record of records.values()) {
        switch (record.kind) {
          case ObjectKind.CrimeTarget:
            if (this.showCrimeTarget(record, blinkOn)) alarms++;
            break;
          case ObjectKind.Camera:
            if (!this.cameraProps.has(record.id)) {
              this.cameraProps.set(record.id, this.createCamera(record));
            }
            break;
          case ObjectKind.Bag:
            if (!this.bags.has(record.id)) this.bags.set(record.id, this.createBag(record));
            break;
          case ObjectKind.Helicopter:
            helicopter = record;
            break;
          case ObjectKind.SpikeStrip:
            this.showSpikeStrip(record);
            break;
          case ObjectKind.Garage:
            if (!this.garages.has(record.id)) {
              this.garages.set(record.id, this.createGarage(record));
            }
            break;
          default:
            break;
        }
      }
    }
    this.showHelicopter(helicopter, nowMs);
    this.showZones(objects?.zones ?? []);
    this.counts.crimeTargets = this.crimeTargets.size;
    this.counts.alarms = alarms;
    this.counts.cameras = this.cameraProps.size;
    this.counts.bags = this.bags.size;
    this.counts.helicopter = this.helicopter !== null;
    this.counts.zones = this.zoneMarks.size;
    this.counts.spikes = this.spikes.size;
    this.counts.garages = this.garages.size;
  }

  /**
   * Nagelgurt quer zur Spur (6 × 0,4 m, M5.md 4.7). Scharf glänzen die Zacken, ausgelöst liegen
   * sie flach und dunkel: Der Zustand steckt in der Form, nicht nur in der Farbe. Wer ihn gelegt
   * hat, steht nicht im Datensatz.
   */
  private showSpikeStrip(record: SpikeStripRecord): void {
    let view = this.spikes.get(record.id);
    if (!view) {
      const root = new TransformNode('spike-strip', this.scene);
      root.position.set(dequantizePos(record.x), dequantizePos(record.y), dequantizePos(record.z));
      root.rotation.y = yawToRadians(unpackYaw8(record.yaw));
      this.part('spike-base', root, this.darkMaterial, [6, 0.04, 0.4], [0, 0.02, 0]);
      const teeth = this.part('spike-teeth', root, this.props.atm, [5.8, 0.08, 0.16], [0, 0.08, 0]);
      view = { root, teeth, state: -1 };
      this.spikes.set(record.id, view);
    }
    if (view.state === record.state) return;
    view.state = record.state;
    const armed = (record.state & SpikeState.Armed) !== 0;
    const triggered = (record.state & SpikeState.Triggered) !== 0;
    view.teeth.scaling.y = armed && !triggered ? 1 : 0.35;
    view.teeth.material = armed && !triggered ? this.props.atm : this.darkMaterial;
  }

  /**
   * Garage: Tor mit Rahmen. Die Polizei-Garage trägt ein Blaulicht-Schild auf dem Dach, die der
   * Crew ein Schild in der Jackenfarbe. Gerufen wird über Interact, der Server prüft alles.
   */
  private createGarage(record: GarageRecord): TransformNode {
    const root = new TransformNode('garage', this.scene);
    root.position.set(dequantizePos(record.x), dequantizePos(record.y), dequantizePos(record.z));
    root.rotation.y = yawToRadians(unpackYaw8(record.yaw));
    const police = record.garageType === GarageType.Police;
    const sign = police ? this.looks[Faction.Police].jacket : this.looks[Faction.Crew].jacket;
    this.part('garage-left', root, this.darkMaterial, [0.3, 3.4, 0.5], [-3.15, 1.7, 0]);
    this.part('garage-right', root, this.darkMaterial, [0.3, 3.4, 0.5], [3.15, 1.7, 0]);
    this.part('garage-lintel', root, this.darkMaterial, [6.6, 0.4, 0.5], [0, 3.6, 0]);
    this.part('garage-door', root, this.props.atm, [6, 3.2, 0.1], [0, 1.6, -0.15]);
    this.part('garage-sign', root, sign, [2.4, 0.5, 0.12], [0, 4.1, 0.1]);
    if (police) this.part('garage-light', root, this.props.alarm, [0.5, 0.2, 0.2], [0, 4.5, 0.1]);
    for (const mesh of root.getChildMeshes()) mesh.freezeWorldMatrix();
    return root;
  }

  /** Stellt ein Delikt-Ziel dar. true: Sein Alarm läuft. */
  private showCrimeTarget(record: CrimeTargetRecord, blinkOn: boolean): boolean {
    let view = this.crimeTargets.get(record.id);
    if (!view) {
      view = this.createCrimeTarget(record);
      this.crimeTargets.set(record.id, view);
    }
    const { phase, alarm } = unpackCrimeTargetState(record.state);
    if (phase !== view.phase) {
      view.phase = phase;
      // Offen oder leer: Die Lade steht vor. Geld liegt nur in der offenen Lade.
      const out = phase === CrimeTargetPhase.Open || phase === CrimeTargetPhase.Empty;
      view.drawer.position.z = out ? view.travel : 0;
      view.cash.setEnabled(phase === CrimeTargetPhase.Open);
    }
    view.alarm = alarm;
    // Alarm als Symbol am Objekt: ein blinkendes Licht. Den Ton schickt der Server (Sound).
    view.beacon.setEnabled(alarm && blinkOn);
    return alarm;
  }

  // TODO(HR): Kassen, Geldautomaten, Kameras, Taschen und der Hubschrauber sind Quader als
  // Platzhalter. Modelle liefert der Auftraggeber (docs/OFFEN.md).
  private createCrimeTarget(record: CrimeTargetRecord): CrimeTargetView {
    const root = new TransformNode('crime-target', this.scene);
    root.position.set(dequantizePos(record.x), dequantizePos(record.y), dequantizePos(record.z));
    root.rotation.y = yawToRadians(unpackYaw8(record.yaw));
    const drawer = new TransformNode('crime-drawer', this.scene);
    drawer.parent = root;
    let cash: Mesh;
    let beacon: Mesh;
    let travel: number;
    if (record.targetType === CrimeTargetType.Atm) {
      // Front des Automaten mit Bildschirm. Der Korpus steht schon als Teil des Levels da.
      this.part('atm-front', root, this.props.atm, [0.56, 0.8, 0.06], [0, -0.12, -0.04]);
      this.part('atm-screen', root, this.darkMaterial, [0.34, 0.22, 0.02], [0, 0.08, 0]);
      this.part('atm-drawer', drawer, this.darkMaterial, [0.3, 0.06, 0.14], [0, -0.28, 0]);
      cash = this.part('atm-cash', drawer, this.props.cash, [0.24, 0.03, 0.1], [0, -0.24, 0.01]);
      beacon = this.part('atm-alarm', root, this.props.alarm, [0.14, 0.1, 0.1], [0, 0.36, -0.02]);
      travel = 0.12;
    } else {
      // Kasse auf der Theke. Der Zielpunkt liegt knapp über der Oberkante.
      this.part('register-body', root, this.props.register, [0.42, 0.22, 0.34], [0, 0.07, -0.02]);
      this.part('register-display', root, this.darkMaterial, [0.3, 0.12, 0.03], [0, 0.24, -0.1]);
      this.part('register-drawer', drawer, this.darkMaterial, [0.38, 0.07, 0.3], [0, -0.02, 0]);
      cash = this.part('register-cash', drawer, this.props.cash, [0.3, 0.02, 0.2], [0, 0.02, 0]);
      beacon = this.part(
        'register-alarm',
        root,
        this.props.alarm,
        [0.12, 0.12, 0.12],
        [0, 0.4, -0.1],
      );
      travel = 0.24;
    }
    cash.setEnabled(false);
    beacon.setEnabled(false);
    return { root, drawer, cash, beacon, travel, phase: null, alarm: false };
  }

  /** Kamera an der Wand: Gehäuse, Linse und rote Leuchte, Blick in Richtung yaw. */
  private createCamera(record: CameraRecord): TransformNode {
    const root = new TransformNode('camera', this.scene);
    root.position.set(dequantizePos(record.x), dequantizePos(record.y), dequantizePos(record.z));
    root.rotation.y = yawToRadians(unpackYaw8(record.yaw));
    this.part('camera-mount', root, this.darkMaterial, [0.05, 0.22, 0.05], [0, 0.16, -0.12]);
    this.part('camera-body', root, this.props.atm, [0.16, 0.14, 0.32], [0, 0, 0]);
    this.part('camera-lens', root, this.darkMaterial, [0.1, 0.1, 0.04], [0, 0, 0.17]);
    this.part('camera-led', root, this.props.led, [0.03, 0.03, 0.02], [0.05, 0.05, 0.17]);
    return root;
  }

  /** Tasche (klein) oder Kiste (groß) am Boden. Inhalt und Besitzer kennt der Client nicht. */
  private createBag(record: BagRecord): TransformNode {
    const root = new TransformNode('bag', this.scene);
    root.position.set(
      dequantizePos(record.x),
      dequantizePos(record.y) - BAG_POINT_HEIGHT,
      dequantizePos(record.z),
    );
    if (record.tier === 2) {
      this.part('crate', root, this.props.crate, [0.7, 0.5, 0.5], [0, 0.25, 0]);
      this.part('crate-band', root, this.darkMaterial, [0.72, 0.06, 0.52], [0, 0.4, 0]);
    } else {
      this.part('bag-body', root, this.props.bag, [0.55, 0.3, 0.3], [0, 0.15, 0]);
      this.part('bag-handle', root, this.darkMaterial, [0.3, 0.06, 0.04], [0, 0.33, 0]);
    }
    return root;
  }

  /**
   * Hubschrauber als Quader mit Lichtkegel. Die Lage meldet der Server nur grob und selten,
   * die Darstellung gleitet dorthin. Der Kegel zeigt nur, wo er ist, nicht wen er sucht.
   */
  private showHelicopter(record: HelicopterRecord | null, nowMs: number): void {
    if (!record) {
      if (this.helicopter) {
        this.helicopter.root.dispose();
        this.helicopter = null;
      }
      return;
    }
    const x = dequantizePos(record.x);
    const y = dequantizePos(record.y);
    const z = dequantizePos(record.z);
    const yaw = yawToRadians(unpackYaw8(record.yaw));
    let view = this.helicopter;
    if (!view) {
      view = this.createHelicopter(x, y, z, yaw, nowMs);
      this.helicopter = view;
    }
    const dt = Math.max(0, Math.min(250, nowMs - view.lastMs));
    view.lastMs = nowMs;
    const far = Math.hypot(x - view.x, y - view.y, z - view.z) > HELICOPTER_JUMP;
    const k = far ? 1 : 1 - Math.exp(-dt / HELICOPTER_SMOOTH_MS);
    view.x += (x - view.x) * k;
    view.y += (y - view.y) * k;
    view.z += (z - view.z) * k;
    let turn = yaw - view.yaw;
    turn = Math.atan2(Math.sin(turn), Math.cos(turn));
    view.yaw += turn * k;
    view.root.position.set(view.x, view.y, view.z);
    view.root.rotation.y = view.yaw;
    view.rotor.rotation.y = (nowMs / 60) % (Math.PI * 2);
    // Kegel bis zum Boden (Höhe 0 des Levels): Länge aus der Flughöhe.
    const height = Math.max(1, view.y);
    view.cone.scaling.y = height;
    view.cone.position.y = view.y - height / 2;
    view.cone.position.x = view.x;
    view.cone.position.z = view.z;
  }

  private createHelicopter(
    x: number,
    y: number,
    z: number,
    yaw: number,
    nowMs: number,
  ): HelicopterView {
    const root = new TransformNode('helicopter', this.scene);
    const material = this.props.heli;
    this.part('heli-body', root, material, [2.4, 1.6, 4.6], [0, 0, 0]);
    this.part('heli-cockpit', root, this.darkMaterial, [2, 0.9, 1.2], [0, 0.2, 2.5]);
    this.part('heli-tail', root, material, [0.35, 0.35, 4.2], [0, 0.35, -4.3]);
    this.part('heli-fin', root, material, [0.1, 1.1, 0.6], [0, 0.9, -6.2]);
    this.part('heli-skid-l', root, this.darkMaterial, [0.1, 0.1, 3.6], [-1, -1.05, 0]);
    this.part('heli-skid-r', root, this.darkMaterial, [0.1, 0.1, 3.6], [1, -1.05, 0]);
    const rotor = this.part('heli-rotor', root, this.darkMaterial, [10, 0.06, 0.32], [0, 1.0, 0]);
    // Der Kegel hängt nicht am Rumpf: Er bleibt senkrecht, auch wenn der Rumpf dreht.
    const cone = CreateCylinder(
      'heli-cone',
      {
        height: 1,
        diameterTop: 0.6,
        diameterBottom: HELICOPTER_CONE_RADIUS * 2,
        tessellation: 20,
        cap: Mesh.NO_CAP,
      },
      this.scene,
    );
    cone.material = this.props.cone;
    cone.isPickable = false;
    return { root, rotor, cone, x, y, z, yaw, lastMs: nowMs };
  }

  /**
   * Säulen über den Extraction-Punkten, die der Server gerade nennt (Self.Extract). Ohne Beute
   * ist die Liste leer, und es gibt keine Säule.
   */
  private showZones(zones: readonly ZoneMarkView[]): void {
    for (const [id, mesh] of this.zoneMarks) {
      if (zones.some((zone) => zone.id === id)) continue;
      mesh.dispose();
      this.zoneMarks.delete(id);
    }
    for (const zone of zones) {
      let mesh = this.zoneMarks.get(zone.id);
      if (!mesh) {
        mesh = CreateCylinder(
          'extract-zone',
          { height: ZONE_COLUMN_HEIGHT, diameter: 2, tessellation: 32, cap: Mesh.NO_CAP },
          this.scene,
        );
        mesh.material = this.props.zone;
        mesh.isPickable = false;
        this.zoneMarks.set(zone.id, mesh);
      }
      const radius = Math.max(0.5, zone.radius);
      mesh.scaling.set(radius, 1, radius);
      mesh.position.set(zone.x, ZONE_COLUMN_HEIGHT / 2 - 2, zone.z);
    }
  }

  /** Schutzzonen am Spawn als helle Fläche am Boden, Tag und Nacht. */
  private buildSafeZones(zones: readonly SafeZoneDef[]): void {
    if (zones.length === 0) return;
    const tones: Record<SafeZoneDef['side'], Color3> = {
      crew: new Color3(0.95, 0.55, 0.3),
      police: new Color3(0.35, 0.55, 0.95),
    };
    for (const zone of zones) {
      const material = glowMaterial(this.scene, `safe-${zone.side}`, tones[zone.side], 0.1);
      material.backFaceCulling = true;
      const mesh = CreateBox(
        'safe-zone',
        { width: zone.halfExtents[0] * 2, height: 0.02, depth: zone.halfExtents[2] * 2 },
        this.scene,
      );
      mesh.position.set(
        zone.center[0],
        zone.center[1] - zone.halfExtents[1] + 0.05,
        zone.center[2],
      );
      mesh.material = material;
      mesh.isPickable = false;
      mesh.freezeWorldMatrix();
    }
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
    const doors = level.doors ?? [];
    if (doors.length === 0) return;
    // Instanzen statt eigener Meshes: Port Solano hat Hunderte Türen, und jede wären sonst zwei
    // Zeichenaufrufe (Budget aus Kapitel 10). So sind es zwei für alle Blätter und Knäufe.
    const leafSource = this.instanceSource('door-leaf', this.doorMaterial);
    const knobSource = this.instanceSource('door-knob', this.badgeMaterial);
    for (const def of doors) {
      const [hx, hy, hz] = def.halfExtents;
      const frame = new TransformNode('door', this.scene);
      frame.position.set(def.center[0], def.center[1], def.center[2]);
      if (def.rotation) frame.rotationQuaternion = new Quaternion(...def.rotation);
      // Die Kante liegt am Ende der längeren waagerechten Seite.
      const alongX = hx >= hz;
      const hinge = new TransformNode('door-hinge', this.scene);
      hinge.parent = frame;
      hinge.position.set(alongX ? -hx : 0, 0, alongX ? 0 : -hz);
      const leaf = leafSource.createInstance('door-leaf');
      leaf.parent = hinge;
      leaf.position.set(alongX ? hx : 0, 0, alongX ? 0 : hz);
      leaf.scaling.set(hx * 2, hy * 2, hz * 2);
      leaf.isPickable = false;
      // Der Knauf hängt am Scharnier, nicht am Blatt: Das Blatt ist skaliert.
      const knob = knobSource.createInstance('door-knob');
      knob.parent = hinge;
      knob.position.set(alongX ? hx * 1.75 : 0, 0, alongX ? 0 : hz * 1.75);
      if (alongX) knob.scaling.set(0.08, 0.08, hz * 2 + 0.12);
      else knob.scaling.set(hx * 2 + 0.12, 0.08, 0.08);
      knob.isPickable = false;
      const view: DoorView = { def, hinge, closed: true };
      this.doors.push(view);
      if (!def.closed) {
        view.closed = false;
        hinge.rotation.y = DOOR_OPEN_ANGLE;
      }
    }
  }

  /** Unsichtbarer Einheitswürfel als Quelle für Instanzen (die Instanzen bleiben sichtbar). */
  private instanceSource(name: string, material: StandardMaterial): Mesh {
    const mesh = CreateBox(name, { size: 1 }, this.scene);
    mesh.material = material;
    mesh.isPickable = false;
    mesh.isVisible = false;
    return mesh;
  }

  /**
   * Verstecke: Der Körper (Schrank, Kiste) steht schon als Quader im Level. Hier kommt nur der
   * Sehschlitz dazu, an dem man ein Versteck erkennt. Ob jemand darin sitzt, weiß der Client
   * nicht: Dafür gibt es kein Datenfeld.
   */
  private buildHideSpots(level: LevelDef): void {
    const slits = (level.hideSpots ?? []).map((spot) => this.createSlit(spot));
    // Ein Mesh für alle Schlitze: Sie bewegen sich nie, und in der Stadt sind es Hunderte.
    const merged = slits.length > 1 ? Mesh.MergeMeshes(slits, true, true) : (slits[0] ?? null);
    if (!merged) return;
    merged.material = this.darkMaterial;
    merged.isPickable = false;
    merged.freezeWorldMatrix();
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
    const marks = zones.map((zone) => {
      const mesh = CreateBox(
        'light-zone',
        { width: zone.halfExtents[0] * 2, height: 0.02, depth: zone.halfExtents[2] * 2 },
        this.scene,
      );
      // In der Stadt beginnen die Zonen 1 m unter der Straße (Figuren stehen sicher darin), die
      // Straße selbst liegt auf 0. Dort gehört die Fläche hin, sonst verdeckt sie der Belag.
      const bottom = zone.center[1] - zone.halfExtents[1];
      const floor = level.tiled ? Math.max(bottom, 0) : bottom;
      mesh.position.set(zone.center[0], floor + 0.06, zone.center[2]);
      return mesh;
    });
    // Ein Mesh für alle Flächen (ein Zeichenaufruf): Die Stadt hat Hunderte beleuchtete Zonen.
    const merged = marks.length > 1 ? Mesh.MergeMeshes(marks, true, true) : (marks[0] ?? null);
    if (!merged) return;
    merged.material = material;
    merged.isPickable = false;
    merged.freezeWorldMatrix();
    this.lightMarks.push(merged);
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
