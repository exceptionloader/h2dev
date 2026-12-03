/**
 * Ein Durchlauf der Sichtbarkeitsberechnung (docs/design/M3.md 4.2, Prompt 8.2): Aus einem
 * VisFrame entsteht pro Betrachter eine Zeile "wen könnte ich sehen". Geprüft wird Volumen gegen
 * Volumen: mehrere Blickpunkte um den Betrachter (Kopf, Kamera, Vorhalt in alle Richtungen)
 * gegen mehrere Punkte des Ziels (Kopf, Brust, Füße, zwei Seitenpunkte). Jeder Punkt wird von
 * Wänden begrenzt, deshalb reicht keiner durch eine Wand.
 *
 * Dieselbe Klasse rechnet im Haupt-Thread (InlineVisibility, Tests) und im Worker
 * (WorkerVisibility, Produktion). Sie liest nur den Frame und ihre SimWorld, nie die World.
 *
 * Heißer Pfad: Der Durchlauf legt selbst keine Objekte an, alle Zustände liegen in TypedArrays.
 *
 * NUR SERVERSEITIG.
 */
import type { BoxDef, HideSpotDef } from '@heatrush/content';
import { VEHICLE_WIRE } from '@heatrush/protocol';
import {
  CAMERA,
  CHASE,
  CHEST_HEIGHT,
  SEATED,
  VEHICLES,
  cosQ16,
  inSlit,
  sinQ16,
  type SimWorld,
  type Vec3,
  type VehicleModelId,
} from '@heatrush/sim';
import type { FogLimits } from '../limits';
import { BoxOccluders } from './occluders';
import { VIS_MASK_ROW_BYTES, isCoordinate } from './pvs-mask';
import {
  PLAYER_VIS_SLOTS,
  VEHICLE_SLOTS,
  VEHICLE_SLOT_BASE,
  VIS_OCCLUDER_BYTES,
  VIS_SLOTS,
  VisBit,
  VisFlag,
  type VisFrame,
} from './types';
import { WorldTargetFlag } from './world-targets';

/** Blickpunkte eines Betrachters (4.2, Tabelle). Die ersten drei gelten auch für ferne Ziele. */
export const Viewpoint = {
  /** a: Drehpunkt der Kamera in Kopfhöhe, unverschoben. Im Versteck: der Sehschlitz. */
  Head: 0,
  /** b: die Kamera, wie der Server sie rechnet, um den Vorhalt verlängert. */
  Camera: 1,
  /** d: ein Meter über dem Kopf. */
  Above: 2,
  /** c: Kamera-Abstand plus Vorhalt in die vier Himmelsrichtungen der Karte. */
  North: 3,
  East: 4,
  South: 5,
  West: 6,
} as const;
export const VIEWPOINTS = 7;
/** Für Ziele jenseits der Nahgrenze zählen nur die Blickpunkte a, b und d. */
const FAR_VIEWPOINTS = 3;

/**
 * Punkte eines Ziels. Links und rechts sind die Seitenpunkte quer zur Sichtlinie. Seit M5 (4.9)
 * hat ein Fahrzeug eigene Punkte auf denselben Plätzen: Kopf = Dachmitte, Brust = Mitte, Füße =
 * Front in Fahrtrichtung, links und rechts die äußeren Ecken oben, LeftLow und RightLow die
 * äußeren Ecken unten. Ein Insasse hat Kopf, Brust und beide Schultern.
 */
export const TargetPoint = {
  Head: 0,
  Chest: 1,
  Feet: 2,
  Left: 3,
  Right: 4,
  LeftLow: 5,
  RightLow: 6,
} as const;
export const TARGET_POINTS = 7;

// Paar = Betrachter × VIS_SLOTS + Ziel. Seit M5 hat der Frame 384 Slots, keine Zweierpotenz: Paare
// entstehen durch Multiplikation, ihre Nummern brauchen 32 Bit (über 65.535).
const PAIRS = VIS_SLOTS * VIS_SLOTS;

/** Höhe des Fußpunkts eines Ziels: knapp über dem Boden, damit kein Strahl am Boden schleift. */
const FEET_HEIGHT = 0.1;
/** Punkt d liegt so weit über dem Kopf. */
const ABOVE_HEIGHT = 1;

// --- Fahrzeuge (seit M5, docs/design/M5.md 4.9) ---
/** Blickpunkte c im Fahrzeug: so weit vom Drehpunkt, auf Kamerahöhe. */
const VEHICLE_AROUND = 6;
/** Vorhalt im Fahrzeug: clamp(Tempo × T + 1, 1, 16) m, in Stufen von 0,5 m aufgerundet. */
const VEHICLE_LEAD_MIN = 1;
const VEHICLE_LEAD_MAX = 16;
const VEHICLE_LEAD_STEP = 0.5;
/** Unter diesem Tempo (m/s) gilt der Vorhalt vor und zurück, also rundum. */
const VEHICLE_SLOW = 1;
/** Fahrtrichtung des Vorhalts in Stufen von etwa 2° (65536 Einheiten = 360°). */
const HEADING_STEP = 364;
/** Die Front eines Fahrzeug-Ziels wird um die Strecke für 150 ms verlängert, in 25-cm-Stufen. */
const VEHICLE_EXTEND_SECONDS = 0.15;
const EXTEND_STEP = 0.25;
/** Abstand der Zielpunkte von Dach und Boden, damit kein Strahl an der Außenhaut endet. */
const SKIN = 0.05;
/** Schultern eines Insassen: so weit quer zur Sichtlinie und über der Brust. */
const SHOULDER_ACROSS = 0.25;
const SHOULDER_UP = 0.15;
/** Ab etwa 1° Drehung gelten die Punkte eines Fahrzeug-Ziels als bewegt (Kosinus des halben Winkels). */
const TURN_EPSILON = 0.99996;
/** Größter Abstand eines Blickpunkts im Fahrzeug vom Sitz: Vorhalt, Punkte c, Sitz zur Mitte. */
const VEHICLE_REACH = VEHICLE_LEAD_MAX + VEHICLE_AROUND + 3;
/**
 * Größte halbe Kanten aller Modelle. Ein Fahrzeug-Ziel mit unbekanntem Modell bekommt diesen
 * Quader: Fehler heißen "sichtbar", ein zu großes Ziel ist eher sichtbar als ein zu kleines.
 */
const MAX_HALF: Vec3 = Object.values(VEHICLES).reduce(
  (most, def) => ({
    x: Math.max(most.x, def.half.x),
    y: Math.max(most.y, def.half.y),
    z: Math.max(most.z, def.half.z),
  }),
  { x: 0, y: 0, z: 0 },
);

function isVehicleSlot(slot: number): boolean {
  return slot >= VEHICLE_SLOT_BASE && slot < VEHICLE_SLOT_BASE + VEHICLE_SLOTS;
}

function halfOf(model: number): Vec3 {
  return VEHICLES[model as VehicleModelId]?.half ?? MAX_HALF;
}
/** Unveränderte Paare (4.2 Punkt 6): Bewegung ab 5 cm, Blick ab 2°, Vorhalt in Stufen von 25 cm. */
const MOVE_EPSILON = 0.05;
const LOOK_EPSILON = 364;
const REACH_STEP = 0.25;
/**
 * Mehr als so viele Meter pro Tick schafft keine Bewegung (Fallen: 40 m/s sind 1,33 m). Ein
 * größerer Sprung ist ein Teleport oder ein neuer Spieler auf demselben Platz: Was andere über
 * diesen Platz wussten, gilt dann nicht mehr.
 */
// Der VisFrame nennt pro Platz keine Generation. Der Shard vergibt einen freien Platz deshalb
// erst nach einer Sekunde neu (VIS_SLOT_REUSE_TICKS in shard.ts), dann war er in einem Frame
// leer. Der Sprung bleibt die Rückversicherung, falls fast alle Plätze belegt sind.
const JUMP_PER_TICK = 2;
/** Ein Blick- oder Seitenpunkt, der näher an seinem Ursprung liegt, bringt keinen neuen Strahl. */
const DEDUPE = 0.01;
/** Sicherheitsabstand um den Bereich, den eine geschobene Kugel überstreicht (BoxOccluders.clear). */
const CLEAR_MARGIN = 0.05;
/** Kürzere Strecken werden nicht geprüft: Liegen zwei Punkte aufeinander, ist die Sicht frei. */
const MIN_RAY = 1e-4;
/**
 * So weit um die Strecke zwischen zwei Fußpunkten liegen alle Strahlen eines Paars: größter
 * Vorhalt (2,7 m plus 2,8 m) waagerecht und 2,6 m in der Höhe, aufgerundet. Eine Tür, die weiter
 * weg ist, kann am Ergebnis des Paars nichts ändern.
 */
const PAIR_HULL = 6.5;
/**
 * Dasselbe für Paare mit einem Fahrzeug: Blickpunkte im Fahrzeug reichen bis VEHICLE_REACH vom
 * Sitz, die Ecken eines Fahrzeug-Ziels bis zu 3 m plus 6,75 m Verlängerung von seiner Mitte.
 */
const VEHICLE_PAIR_HULL = PAIR_HULL + VEHICLE_REACH + 10;
const NEVER = -(2 ** 30);
/** Raster der Kandidatensuche (Prompt Kapitel 10: 32-m-Zellen). */
const GRID_CELL = 32;
const GRID_BUCKETS = 1024;
/** Stufen von 1 m für die Reihenfolge "nahe Paare zuerst". */
const DISTANCE_BUCKETS = 256;
/** Zwei Klassen von Kandidaten (schon einmal offen geblieben, neu) mit je allen Stufen. */
const ORDER_BUCKETS = 2 * DISTANCE_BUCKETS;

const KNOWN_FLAGS =
  VisFlag.Target |
  VisFlag.Viewer |
  VisFlag.Aiming |
  VisFlag.Hidden |
  WorldTargetFlag.World |
  WorldTargetFlag.Sky |
  VisFlag.Vehicle |
  VisFlag.Npc;

// Reihenfolge der Strahlen eines Paars. Ein Strahl hat die Nummer Blickpunkt × 5 + Zielpunkt.
// Zuerst die drei vom Kopf zu unverschobenen Punkten (sie entscheiden über VisBit.Los und
// brauchen keinen Sphere-Cast), dann der zuletzt freie, dann die übrigen: erst die zu
// unverschobenen Punkten (brauchen nur die Blickpunkte), dann die zu den Seitenpunkten.
const LOS_RAYS = 3;
const REST_RAYS = new Uint8Array(46);
{
  const others = [
    Viewpoint.Camera,
    Viewpoint.Above,
    Viewpoint.North,
    Viewpoint.East,
    Viewpoint.South,
    Viewpoint.West,
  ];
  let index = 0;
  for (const viewpoint of others) {
    for (let point = 0; point < 3; point++) REST_RAYS[index++] = viewpoint * TARGET_POINTS + point;
  }
  for (const viewpoint of [Viewpoint.Head, ...others]) {
    REST_RAYS[index++] = viewpoint * TARGET_POINTS + TargetPoint.Left;
    REST_RAYS[index++] = viewpoint * TARGET_POINTS + TargetPoint.Right;
  }
  // Seit M5: die unteren Ecken eines Fahrzeugs. Für alle anderen Ziele fallen sie ohne Kosten weg.
  for (const viewpoint of [Viewpoint.Head, ...others]) {
    REST_RAYS[index++] = viewpoint * TARGET_POINTS + TargetPoint.LeftLow;
    REST_RAYS[index++] = viewpoint * TARGET_POINTS + TargetPoint.RightLow;
  }
}
/** Positionen der Folge: 0 bis 2 Kopf-Strahlen, 3 der zuletzt freie, ab 4 der Rest. */
const SEQUENCE_REST = 4;
const SEQUENCE_END = SEQUENCE_REST + REST_RAYS.length;

/** Bit in pairHard für das ganze Paar. */
const HARD_PAIR = 0x80;
/** Nach so vielen regulären Durchläufen eines Betrachters wird wieder nach Beweisen gesucht. */
const HARD_RETRY = 8;

/** Ergebnisse von sealedBy(), wenn es keinen Quader liefert. */
const SEAL_NONE = -1;
const SEAL_OPEN = -2;

/** Kandidat wird ganz geprüft oder nur von der Kamera aus (nur der Blick hat sich geändert). */
const MODE_FULL = 0;
const MODE_LOOK = 1;

export interface PassOptions {
  sim: SimWorld;
  fog: FogLimits;
  /**
   * true: Die SimWorld gehört dem Durchlauf allein (Worker). Er schaltet ihre Verdecker nach
   * dem Frame. false: Es ist die Welt des Haupt-Threads, ihr Zustand ist schon der des Frames.
   */
  ownsWorld: boolean;
  /**
   * Uhr in Millisekunden für den Abbruch nach FogLimits.passAbortMs. Ohne Uhr bricht kein
   * Durchlauf ab: So bleiben Tests im Haupt-Thread unabhängig von der Geschwindigkeit der
   * Maschine.
   */
  clock?: () => number;
  /**
   * false: Jede Strecke geht als Strahl an die SimWorld, ohne die Beweise aus BoxOccluders.
   * Nur für Tests: Das Ergebnis muss mit und ohne Beweise dasselbe sein. Standard: true.
   */
  proofs?: boolean;
  /**
   * Seit M5: alle Quader der Kacheln, wenn die SimWorld aus Kacheln gebaut ist (loadLevelWorld
   * in world/tiles.ts). Dort ist level.boxes leer: Ohne diese Quader gibt es keine Beweise, und
   * jede Strecke geht als Strahl an die SimWorld. Mit leeren Quadern hielte BoxOccluders.free()
   * jede Strecke für frei, und der Server sähe durch jede Wand der Stadt.
   */
  tileBoxes?: readonly BoxDef[];
}

/** Zähler seit dem Bau des Durchlaufs. Wer sie auswertet, bildet Differenzen. */
export interface PassCounters {
  passes: number;
  /** Strahlen und Sphere-Casts. */
  rays: number;
  /**
   * Verschobene Paare: Paare, die ein Durchlauf offen ließ, weil das Strahlen-Budget
   * (raysPerPass) oder die Abbruchzeit (passAbortMs) nicht reichte. Gezählt wird pro Paar und
   * Durchlauf: Ein Paar, das drei Durchläufe wartet, zählt dreimal, und ein einziger
   * abgebrochener Durchlauf kann Hunderte zählen. Ein Durchlauf, der im Budget bleibt, zählt
   * hier nichts. Nach außen heißt der Zähler VisStats.budgetExceeded (siehe types.ts).
   */
  deferredPairs: number;
  /** Durchläufe, die mindestens ein Paar offen ließen: die echten Überschreitungen. */
  overBudget: number;
  /** Davon an der Abbruchzeit (passAbortMs) beendet, die übrigen am Strahlen-Budget. */
  aborted: number;
  /** Verschobene Paare, die länger als staleTicks ungeprüft sind: Für sie gilt die Rückfallregel. */
  fallbacks: number;
  /** Paare mit ungültigen Werten oder ungültigen Abfragen: Sie gelten als sichtbar. */
  invalidPairs: number;
}

export class VisibilityPass {
  /** Ergebnis: rows[betrachter * VIS_SLOTS + ziel] ist eine Bitmaske aus VisBit. */
  readonly rows = new Uint8Array(PAIRS);
  /** Tick des Frames, aus dem die Zeile eines Betrachters zuletzt gerechnet wurde. -1: nie. */
  readonly rowTick = new Int32Array(VIS_SLOTS).fill(-1);
  readonly counters: PassCounters = {
    passes: 0,
    rays: 0,
    deferredPairs: 0,
    overBudget: 0,
    aborted: 0,
    fallbacks: 0,
    invalidPairs: 0,
  };
  /** Strahlen und Sphere-Casts des letzten Durchlaufs. */
  lastRays = 0;
  /**
   * Strecken des letzten Durchlaufs, die ohne Strahl als blockiert oder als frei bewiesen
   * wurden (siehe BoxOccluders). Sie zählen nicht zum Budget: Dafür wird die SimWorld nicht
   * gefragt.
   */
  lastProven = 0;
  /** Paare des letzten Durchlaufs, die eine einzige Wand als Ganzes verdeckt hat. */
  lastSealed = 0;
  /** true: Der letzte Durchlauf endete an der Abbruchzeit. */
  lastAborted = false;

  /** Blickpunkte pro Slot (VIEWPOINTS Einträge je Slot). Für Tests lesbar. */
  readonly viewX = new Float32Array(VIS_SLOTS * VIEWPOINTS);
  readonly viewY = new Float32Array(VIS_SLOTS * VIEWPOINTS);
  readonly viewZ = new Float32Array(VIS_SLOTS * VIEWPOINTS);
  /** Bit i: Blickpunkt i ist berechnet und liegt nicht auf dem Kopf. Bit 0 ist immer gesetzt. */
  readonly viewMask = new Uint8Array(VIS_SLOTS);
  /** So weit lässt sich die Brust eines Ziels nach Nord, Ost, Süd, West schieben (4 je Slot). */
  readonly sideTravel = new Float32Array(VIS_SLOTS * 4);

  private readonly sim: SimWorld;
  private readonly boxes: BoxOccluders;
  private readonly fog: FogLimits;
  private readonly ownsWorld: boolean;
  private readonly proofs: boolean;
  private readonly clock: (() => number) | null;
  private readonly maxReach: number;
  private readonly widen: number;
  private readonly phases: number;
  private readonly spots: HideSpotDef[] = [];
  private readonly spotIndex = new Map<number, number>();

  // --- Verdecker ---
  private readonly occluderIds: readonly number[];
  private readonly occluderActive: Uint8Array;
  private readonly occluderX: Float64Array;
  private readonly occluderY: Float64Array;
  private readonly occluderZ: Float64Array;
  private readonly occluderRadius: Float64Array;
  private readonly changed: Uint16Array;
  private changedCount = 0;

  // --- pro Slot ---
  private readonly flags = new Uint8Array(VIS_SLOTS);
  private readonly valid = new Uint8Array(VIS_SLOTS);
  /** 1: Der Betrachter ist in diesem Durchlauf neu und wird sofort ganz gerechnet. */
  private readonly fresh = new Uint8Array(VIS_SLOTS);
  /** Versteck des Betrachters als Index in spots plus 1, 0 = nicht versteckt. */
  private readonly spot = new Uint16Array(VIS_SLOTS);
  /** Position im letzten Frame und die Position, für die die Punkte gerechnet sind. */
  private readonly lastX = new Float32Array(VIS_SLOTS);
  private readonly lastY = new Float32Array(VIS_SLOTS);
  private readonly lastZ = new Float32Array(VIS_SLOTS);
  private readonly refX = new Float32Array(VIS_SLOTS);
  private readonly refY = new Float32Array(VIS_SLOTS);
  private readonly refZ = new Float32Array(VIS_SLOTS);
  private readonly refYaw = new Uint16Array(VIS_SLOTS);
  private readonly refPitch = new Int16Array(VIS_SLOTS);
  private readonly refReach = new Float32Array(VIS_SLOTS);
  private readonly refAim = new Uint8Array(VIS_SLOTS);
  /** Zählen jede Änderung: Position und Vorhalt (view), Position (target), Blick (look). */
  private readonly viewRev = new Uint32Array(VIS_SLOTS).fill(1);
  private readonly targetRev = new Uint32Array(VIS_SLOTS).fill(1);
  private readonly lookRev = new Uint32Array(VIS_SLOTS).fill(1);
  /** Stand, für den Blickpunkte, Kamera und Seitenpunkte gerechnet sind. 0: noch nie. */
  private readonly viewDone = new Uint32Array(VIS_SLOTS);
  private readonly cameraDone = new Uint32Array(VIS_SLOTS);
  private readonly sideDone = new Uint32Array(VIS_SLOTS);
  private readonly regularTick = new Int32Array(VIS_SLOTS).fill(NEVER);
  /** 1: Der Betrachter hat ungeprüfte Paare und kommt im nächsten Durchlauf noch einmal dran. */
  private readonly incomplete = new Uint8Array(VIS_SLOTS);
  private readonly used = new Uint16Array(VIS_SLOTS);
  private readonly remaining = new Uint16Array(VIS_SLOTS);
  private readonly visited = new Uint8Array(VIS_SLOTS);
  private readonly invalidTargets = new Uint16Array(VIS_SLOTS);
  private invalidTargetCount = 0;

  // --- Fahrzeuge (seit M5) ---
  /** Lage eines Fahrzeug-Ziels als Quaternion, für die seine Punkte gerechnet sind. */
  private readonly refQx = new Float32Array(VIS_SLOTS);
  private readonly refQy = new Float32Array(VIS_SLOTS);
  private readonly refQz = new Float32Array(VIS_SLOTS);
  private readonly refQw = new Float32Array(VIS_SLOTS).fill(1);
  /** Modell eines Fahrzeug-Ziels (1..7). */
  private readonly refModel = new Uint8Array(VIS_SLOTS);
  /** Gewünschte Verlängerung der Front (m, vorwärts positiv) aus dem Tempo. */
  private readonly refExtend = new Float32Array(VIS_SLOTS);
  /** Betrachter im Fahrzeug: Slot des Fahrzeugs, -1 = zu Fuß. */
  private readonly seatSlot = new Int16Array(VIS_SLOTS).fill(-1);
  /** Betrachter im Fahrzeug: Bodenpunkt des Fahrzeugs (Drehpunkt der Verfolgerkamera). */
  private readonly pivotX = new Float32Array(VIS_SLOTS);
  private readonly pivotY = new Float32Array(VIS_SLOTS);
  private readonly pivotZ = new Float32Array(VIS_SLOTS);
  /** Betrachter im Fahrzeug: Vorhalt (m), Fahrtrichtung (Einheiten), 1 = langsam (rundum). */
  private readonly refLead = new Float32Array(VIS_SLOTS);
  private readonly refHeading = new Uint16Array(VIS_SLOTS);
  private readonly refSlow = new Uint8Array(VIS_SLOTS);
  /** Punkte des Fahrzeug-Ziels für das Paar in Arbeit, nach TargetPoint (je x, y, z). */
  private readonly vehiclePoints = new Float64Array(TARGET_POINTS * 3);
  /** Ergebnis von rotate(). */
  private readonly turned = new Float64Array(3);

  // --- pro Paar ---
  private readonly checkedTick = new Int32Array(PAIRS).fill(NEVER);
  private readonly pairViewRev = new Uint32Array(PAIRS);
  private readonly pairTargetRev = new Uint32Array(PAIRS);
  private readonly pairLookRev = new Uint32Array(PAIRS);
  /** Nummer des zuletzt freien Strahls plus 1, 0 = keiner. */
  private readonly lastFree = new Uint8Array(PAIRS);
  /**
   * Feste Quader, die dieses Paar zuletzt verdeckt haben (der letzte und der davor), plus 1.
   * 0 = keiner. Nur Hinweise, wo die Suche nach einem Beweis beginnt.
   */
  private readonly pairBlocker = new Uint16Array(PAIRS);
  private readonly pairBlocker2 = new Uint16Array(PAIRS);
  /**
   * Hier hat die Suche nach einem verdeckenden Quader zuletzt nichts gefunden: Bit 7 für das
   * ganze Paar, Bit 0 bis 6 pro Blickpunkt. Solange wird nicht neu gesucht (HARD_RETRY).
   */
  private readonly pairHard = new Uint8Array(PAIRS);
  private readonly pending = new Uint8Array(PAIRS);
  /** Tick, in dem die Gegenrichtung dieses Paar zuletzt mit einem freien Kopf-Strahl gesetzt hat. */
  private readonly mirrorTick = new Int32Array(PAIRS).fill(NEVER);

  // --- Kandidaten eines Durchlaufs ---
  private readonly candPair = new Uint32Array(PAIRS);
  private readonly candDistance = new Float32Array(PAIRS);
  private readonly candPosition = new Uint8Array(PAIRS);
  private readonly candMode = new Uint8Array(PAIRS);
  private readonly candDone = new Uint8Array(PAIRS);
  private readonly order = new Uint32Array(PAIRS);
  private readonly candKey = new Uint16Array(PAIRS);
  private readonly bucketStart = new Uint32Array(ORDER_BUCKETS + 1);
  private candCount = 0;

  // --- Raster ---
  private readonly gridHead = new Int16Array(GRID_BUCKETS);
  private readonly gridUsed = new Uint8Array(GRID_BUCKETS);
  private readonly gridCells = new Uint16Array(VIS_SLOTS);
  private readonly gridCellX = new Int32Array(GRID_BUCKETS);
  private readonly gridCellZ = new Int32Array(GRID_BUCKETS);
  private readonly gridRange = new Float32Array(GRID_BUCKETS);
  private readonly gridNext = new Int16Array(VIS_SLOTS);
  private gridCount = 0;

  // --- Arbeitswerte eines Durchlaufs ---
  private frame: VisFrame | null = null;
  private mask: Uint8Array = new Uint8Array(0);
  private tick = 0;
  private lastTick = NEVER;
  private passRays = 0;
  /** Zählt die Sphere-Casts, die placeViewpoints() und placeSides() wirklich gebraucht haben. */
  private casts = 0;
  private reserved = 0;
  private reserving = false;
  private sidesReady = false;
  private leftIndex = -1;
  private rightIndex = -1;
  /** Quer zur Sichtlinie (Einheitsvektor im Grundriss), für die Schultern eines Insassen. */
  private acrossX = 1;
  private acrossZ = 0;
  /** Veränderlicher Punkt für inSlit, damit die Prüfung nichts anlegt. */
  private readonly point = { x: 0, y: 0, z: 0 };
  /** true: Bereich B in BoxOccluders gehört zum Ziel, das gerade geprüft wird. */
  private hullReady = false;
  /** Richtung (Einheitsvektor) und Länge des Kamera-Versatzes, von cameraOffset() gefüllt. */
  private cameraX = 0;
  private cameraY = 0;
  private cameraZ = 0;
  private cameraLength = 0;
  /** Alte Punkte einer Figur für den Vergleich nach einem Türwechsel. */
  private readonly scratch = new Float32Array(VIEWPOINTS * 3);

  constructor(options: PassOptions) {
    this.sim = options.sim;
    const level = options.sim.level;
    // Die Beweise müssen jede Wand der SimWorld kennen. Bei Kacheln stehen sie nicht im Level.
    const tiled = level.tiled !== undefined;
    const known = !tiled || options.tileBoxes !== undefined;
    this.boxes = new BoxOccluders(tiled ? { ...level, boxes: options.tileBoxes ?? [] } : level);
    this.fog = options.fog;
    this.ownsWorld = options.ownsWorld;
    this.proofs = (options.proofs ?? true) && known;
    this.clock = options.clock ?? null;
    this.phases = Math.max(1, options.fog.viewerPhases | 0);
    this.maxReach = (options.fog.leadSpeed * options.fog.leadMaxMs) / 1000;
    this.widen = options.fog.widenShoulder + (options.fog.leadSpeed * options.fog.widenMs) / 1000;

    for (const spot of level.hideSpots ?? []) {
      this.spotIndex.set(spot.id, this.spots.length);
      this.spots.push(spot);
    }

    const ids = options.sim.occluderIds();
    const count = Math.min(ids.length, VIS_OCCLUDER_BYTES * 8);
    this.occluderIds = ids;
    this.occluderActive = new Uint8Array(count);
    this.occluderX = new Float64Array(count);
    this.occluderY = new Float64Array(count);
    this.occluderZ = new Float64Array(count);
    this.occluderRadius = new Float64Array(count);
    this.changed = new Uint16Array(count);
    const doors = new Map((level.doors ?? []).map((door) => [door.id, door]));
    for (let index = 0; index < count; index++) {
      const id = ids[index]!;
      this.occluderActive[index] = options.sim.isOccluderActive(id) ? 1 : 0;
      const door = doors.get(id);
      if (door) {
        this.occluderX[index] = door.center[0];
        this.occluderY[index] = door.center[1];
        this.occluderZ[index] = door.center[2];
        this.occluderRadius[index] = Math.hypot(
          door.halfExtents[0],
          door.halfExtents[1],
          door.halfExtents[2],
        );
      } else {
        // Unbekannte Form: Ein Wechsel macht vorsichtshalber jedes Ergebnis ungültig.
        this.occluderRadius[index] = Infinity;
      }
    }
  }

  /** Bits eines Paars (VisBit). */
  state(viewerSlot: number, targetSlot: number): number {
    return this.rows[viewerSlot * VIS_SLOTS + targetSlot] ?? 0;
  }

  /**
   * Rechnet einen Durchlauf.
   *
   * @param frame Eingangsdaten. Wird nur gelesen und nach der Rückkehr nicht mehr gebraucht.
   * @param mask Vorauswahl durch das PVS (PvsMask.bits) zum selben Frame
   */
  run(frame: VisFrame, mask: Uint8Array): void {
    const clock = this.clock;
    const started = clock ? clock() : 0;
    const tick = frame.tick | 0;
    const count = Math.max(0, Math.min(VIS_SLOTS, frame.count | 0));
    this.frame = frame;
    this.mask = mask;
    this.tick = tick;
    this.passRays = 0;
    this.lastProven = 0;
    this.lastSealed = 0;
    this.lastAborted = false;

    this.syncOccluders(frame);
    this.scanSlots(frame, count, tick);
    if (this.changedCount > 0) this.invalidateNearOccluders();
    this.buildGrid(frame);
    this.collect(frame, tick);
    this.sortCandidates();
    this.sweep(started);
    this.finish(tick);

    this.lastTick = tick;
    this.lastRays = this.passRays;
    this.counters.passes++;
    this.counters.rays += this.passRays;
    this.frame = null;
  }

  // ---------------------------------------------------------------------------------------------
  // Schritt 1: Verdecker
  // ---------------------------------------------------------------------------------------------

  /** Schaltet die eigene Welt nach dem Frame und merkt sich, welche Verdecker gewechselt haben. */
  private syncOccluders(frame: VisFrame): void {
    const active = this.occluderActive;
    this.changedCount = 0;
    for (let index = 0; index < active.length; index++) {
      const now = (frame.occluders[index >> 3]! >> (index & 7)) & 1;
      if (now === active[index]) continue;
      active[index] = now;
      this.changed[this.changedCount++] = index;
      if (this.ownsWorld) this.sim.setOccluder(this.occluderIds[index]!, now === 1);
    }
  }

  /**
   * Eine Tür hat gewechselt: Ergebnisse von Paaren, deren Strahlen an ihr vorbeiführen können,
   * gelten nicht mehr. Die Punkte der Figuren in ihrer Nähe werden neu gerechnet. Alle anderen
   * Paare behalten ihr Ergebnis. Sonst machte jede Tür die ganze Karte neu prüfpflichtig, und
   * ein Tür-Spammer könnte das Budget aller anderen aufbrauchen.
   */
  private invalidateNearOccluders(): void {
    const { lastX, lastY, lastZ, flags, valid } = this;
    for (let entry = 0; entry < this.changedCount; entry++) {
      const index = this.changed[entry]!;
      const ox = this.occluderX[index]!;
      const oy = this.occluderY[index]!;
      const oz = this.occluderZ[index]!;
      const reach = this.occluderRadius[index]! + PAIR_HULL;
      const reach2 = reach * reach;
      const wide = this.occluderRadius[index]! + VEHICLE_PAIR_HULL;
      const wide2 = wide * wide;
      for (let slot = 0; slot < VIS_SLOTS; slot++) {
        if (flags[slot] === 0 || valid[slot] === 0) continue;
        const dx = lastX[slot]! - ox;
        const dy = lastY[slot]! - oy;
        const dz = lastZ[slot]! - oz;
        const limit = this.seatSlot[slot]! >= 0 || isVehicleSlot(slot) ? wide2 : reach2;
        if (!(dx * dx + dy * dy + dz * dz > limit)) this.repoint(slot);
      }
      for (let viewer = 0; viewer < VIS_SLOTS; viewer++) {
        if ((flags[viewer]! & VisFlag.Viewer) === 0 || valid[viewer] === 0) continue;
        const ax = lastX[viewer]!;
        const ay = lastY[viewer]!;
        const az = lastZ[viewer]!;
        const base = viewer * VIS_SLOTS;
        const seated = this.seatSlot[viewer]! >= 0;
        for (let target = 0; target < VIS_SLOTS; target++) {
          const pair = base + target;
          if (this.pairViewRev[pair] === 0) continue;
          // Abstand der Tür von der Strecke zwischen den beiden Fußpunkten.
          const bx = lastX[target]! - ax;
          const by = lastY[target]! - ay;
          const bz = lastZ[target]! - az;
          const length2 = bx * bx + by * by + bz * bz;
          let along = 0;
          if (length2 > 0) {
            along = ((ox - ax) * bx + (oy - ay) * by + (oz - az) * bz) / length2;
            along = along < 0 ? 0 : along > 1 ? 1 : along;
          }
          const dx = ax + bx * along - ox;
          const dy = ay + by * along - oy;
          const dz = az + bz * along - oz;
          const limit = seated || isVehicleSlot(target) ? wide2 : reach2;
          if (!(dx * dx + dy * dy + dz * dz > limit)) this.pairViewRev[pair] = 0;
        }
      }
    }
  }

  // ---------------------------------------------------------------------------------------------
  // Schritt 2: Slots lesen, Änderungen erkennen
  // ---------------------------------------------------------------------------------------------

  private scanSlots(frame: VisFrame, count: number, tick: number): void {
    const elapsed = this.lastTick === NEVER ? 1 : Math.max(1, tick - this.lastTick);
    const jump = JUMP_PER_TICK * elapsed;
    const jump2 = jump * jump;
    const move2 = MOVE_EPSILON * MOVE_EPSILON;
    this.invalidTargetCount = 0;

    for (let slot = 0; slot < VIS_SLOTS; slot++) {
      const flags = slot < count ? frame.flags[slot]! & KNOWN_FLAGS : 0;
      const before = this.flags[slot]!;
      this.fresh[slot] = 0;
      if ((flags & (VisFlag.Target | VisFlag.Viewer)) === 0) {
        if ((before & VisFlag.Target) !== 0) this.clearColumn(slot);
        if ((before & VisFlag.Viewer) !== 0) this.clearRow(slot);
        this.flags[slot] = 0;
        this.valid[slot] = 0;
        this.spot[slot] = 0;
        // Eine leere Zeile ist immer aktuell: Wer nichts sieht, wartet auf niemanden.
        this.rowTick[slot] = tick;
        continue;
      }

      const x = frame.x[slot]!;
      const y = frame.y[slot]!;
      const z = frame.z[slot]!;
      const ok = isCoordinate(x) && isCoordinate(y) && isCoordinate(z);
      const present = before !== 0 && this.valid[slot] === 1;
      let jumped = false;
      if (ok) {
        if (!present) {
          this.moveReference(slot, x, y, z);
        } else {
          let dx = x - this.lastX[slot]!;
          let dy = y - this.lastY[slot]!;
          let dz = z - this.lastZ[slot]!;
          jumped = dx * dx + dy * dy + dz * dz > jump2;
          dx = x - this.refX[slot]!;
          dy = y - this.refY[slot]!;
          dz = z - this.refZ[slot]!;
          if (dx * dx + dy * dy + dz * dz > move2) this.moveReference(slot, x, y, z);
        }
        this.lastX[slot] = x;
        this.lastY[slot] = y;
        this.lastZ[slot] = z;
      } else if (present) {
        this.touch(slot);
      }
      this.valid[slot] = ok ? 1 : 0;
      if (ok && isVehicleSlot(slot)) this.trackVehicle(frame, slot);

      const isTarget = (flags & VisFlag.Target) !== 0;
      const wasTarget = (before & VisFlag.Target) !== 0;
      if (isTarget) {
        // Neu in der Welt oder versetzt: Niemand weiß mehr etwas über diesen Platz, und jeder
        // Betrachter prüft ihn noch in diesem Durchlauf (Prompt 8.2: "wird sichtbar" gilt sofort).
        if (!wasTarget || jumped) this.resetTarget(slot, tick);
        if (!ok) this.invalidTargets[this.invalidTargetCount++] = slot;
      } else if (wasTarget) {
        this.clearColumn(slot);
      }

      const isViewer = (flags & VisFlag.Viewer) !== 0;
      const wasViewer = (before & VisFlag.Viewer) !== 0;
      if (isViewer) {
        // Im Versteck zählt nur der Sehschlitz. Ein unbekanntes Versteck ist ein Fehler im
        // aufrufenden Code: Dann gelten die Blickpunkte einer Figur an dieser Stelle.
        const found =
          (flags & VisFlag.Hidden) !== 0 ? this.spotIndex.get(frame.hideSpot[slot]!) : undefined;
        const spot = found === undefined ? 0 : found + 1;
        // Neu, versetzt oder in ein Versteck gewechselt: Die alte Zeile gilt für einen anderen Ort.
        if (!wasViewer || jumped || spot !== this.spot[slot]) {
          this.resetViewer(slot, tick);
          this.fresh[slot] = 1;
        }
        this.spot[slot] = spot;
        this.trackLook(frame, slot, flags);
        this.placeHead(slot, spot);
      } else {
        if (wasViewer) this.clearRow(slot);
        this.spot[slot] = 0;
        this.seatSlot[slot] = -1;
        this.rowTick[slot] = tick;
      }
      this.flags[slot] = flags;
    }
  }

  /** Blick, Zielen und Vorhalt eines Betrachters: Ändern sie sich, gelten alte Ergebnisse nicht. */
  private trackLook(frame: VisFrame, slot: number, flags: number): void {
    const yaw = frame.yaw[slot]!;
    const pitch = frame.pitch[slot]!;
    let turn = (yaw - this.refYaw[slot]!) & 0xffff;
    if (turn > 32768) turn = 65536 - turn;
    const aim = (flags & VisFlag.Aiming) !== 0 ? 1 : 0;
    if (
      turn > LOOK_EPSILON ||
      Math.abs(pitch - this.refPitch[slot]!) > LOOK_EPSILON ||
      aim !== this.refAim[slot]
    ) {
      this.refYaw[slot] = yaw;
      this.refPitch[slot] = pitch;
      this.refAim[slot] = aim;
      this.lookRev[slot] = nextRev(this.lookRev[slot]!);
    }
    // Vorhalt in Stufen, immer aufgerundet und nie über der Obergrenze: Wer Latenz vortäuscht
    // oder wessen Messwert kaputt ist, bekommt höchstens den größten erlaubten Vorhalt.
    const raw = frame.reach[slot]!;
    const reach =
      raw >= 0 ? Math.min(this.maxReach, Math.ceil(raw / REACH_STEP) * REACH_STEP) : this.maxReach;
    if (reach !== this.refReach[slot]) {
      this.refReach[slot] = reach;
      this.viewRev[slot] = nextRev(this.viewRev[slot]!);
      this.lookRev[slot] = nextRev(this.lookRev[slot]!);
    }
    this.trackSeat(frame, slot, flags);
  }

  /**
   * Seit M5 (4.9): Sitzt der Betrachter in einem Fahrzeug, liegen seine Blickpunkte am Fahrzeug.
   * Der Vorhalt folgt dem Tempo des Fahrzeugs, nicht der Laufgeschwindigkeit: clamp(Tempo × T +
   * 1, 1, 16) m entlang der Fahrtrichtung, unter 1 m/s rundum. T ist die Vorhaltezeit aus der
   * Umlaufzeit (frame.reach durch das Lauftempo), also mit derselben Obergrenze wie zu Fuß.
   */
  private trackSeat(frame: VisFrame, slot: number, flags: number): void {
    let seat = -1;
    if ((flags & VisFlag.Vehicle) !== 0 && slot < PLAYER_VIS_SLOTS) {
      const vehicle = frame.vehicleSlot[slot]!;
      const x = frame.x[vehicle];
      const y = frame.y[vehicle];
      const z = frame.z[vehicle];
      if (
        isVehicleSlot(vehicle) &&
        vehicle < frame.count &&
        (frame.flags[vehicle]! & VisFlag.Vehicle) !== 0 &&
        isCoordinate(x!) &&
        isCoordinate(y!) &&
        isCoordinate(z!)
      ) {
        seat = vehicle;
      }
    }
    let changed = seat !== this.seatSlot[slot];
    this.seatSlot[slot] = seat;
    if (seat >= 0) {
      this.pivotX[slot] = frame.x[seat]!;
      this.pivotY[slot] = frame.y[seat]!;
      this.pivotZ[slot] = frame.z[seat]!;
      const raw = frame.speed[seat]!;
      const speed = Number.isFinite(raw)
        ? Math.max(-VEHICLE_WIRE.hardSpeed, Math.min(VEHICLE_WIRE.hardSpeed, raw))
        : VEHICLE_WIRE.hardSpeed;
      const seconds = this.fog.leadSpeed > 0 ? this.refReach[slot]! / this.fog.leadSpeed : 0;
      const wanted = Math.abs(speed) * seconds + VEHICLE_LEAD_MIN;
      const lead = Math.min(
        VEHICLE_LEAD_MAX,
        Math.max(VEHICLE_LEAD_MIN, Math.ceil(wanted / VEHICLE_LEAD_STEP) * VEHICLE_LEAD_STEP),
      );
      const slow = Math.abs(speed) < VEHICLE_SLOW ? 1 : 0;
      let heading = 0;
      if (slow === 0) {
        heading = headingUnits(frame.qx[seat]!, frame.qy[seat]!, frame.qz[seat]!, frame.qw[seat]!);
        // Rückwärts liegt der Vorhalt hinter dem Fahrzeug.
        if (speed < 0) heading = (heading + 32768) & 0xffff;
        heading = (Math.round(heading / HEADING_STEP) * HEADING_STEP) & 0xffff;
      }
      if (
        lead !== this.refLead[slot] ||
        slow !== this.refSlow[slot] ||
        heading !== this.refHeading[slot]
      ) {
        this.refLead[slot] = lead;
        this.refSlow[slot] = slow;
        this.refHeading[slot] = heading;
        changed = true;
      }
    }
    if (changed) {
      this.viewRev[slot] = nextRev(this.viewRev[slot]!);
      this.lookRev[slot] = nextRev(this.lookRev[slot]!);
    }
  }

  /**
   * Seit M5: Lage, Modell und Tempo eines Fahrzeug-Ziels. Dreht es sich um mehr als etwa 1° oder
   * ändert sich die Verlängerung der Front, gelten seine Punkte als bewegt.
   */
  private trackVehicle(frame: VisFrame, slot: number): void {
    let qx = frame.qx[slot]!;
    let qy = frame.qy[slot]!;
    let qz = frame.qz[slot]!;
    let qw = frame.qw[slot]!;
    const length = Math.sqrt(qx * qx + qy * qy + qz * qz + qw * qw);
    if (length > 0.5 && length < 2) {
      qx /= length;
      qy /= length;
      qz /= length;
      qw /= length;
    } else {
      // Kaputte Lage: unverdreht. Die Punkte bleiben am Fahrzeug, die Ecken stimmen nur ungefähr.
      qx = 0;
      qy = 0;
      qz = 0;
      qw = 1;
    }
    const model = frame.model[slot]!;
    const raw = frame.speed[slot]!;
    const speed = Number.isFinite(raw)
      ? Math.max(-VEHICLE_WIRE.hardSpeed, Math.min(VEHICLE_WIRE.hardSpeed, raw))
      : VEHICLE_WIRE.hardSpeed;
    const reach = Math.abs(speed) * VEHICLE_EXTEND_SECONDS;
    let extend = Math.ceil(reach / EXTEND_STEP) * EXTEND_STEP;
    if (speed < 0) extend = -extend;
    const dot = Math.abs(
      qx * this.refQx[slot]! +
        qy * this.refQy[slot]! +
        qz * this.refQz[slot]! +
        qw * this.refQw[slot]!,
    );
    if (model === this.refModel[slot] && extend === this.refExtend[slot] && dot >= TURN_EPSILON) {
      return;
    }
    this.refQx[slot] = qx;
    this.refQy[slot] = qy;
    this.refQz[slot] = qz;
    this.refQw[slot] = qw;
    this.refModel[slot] = model;
    this.refExtend[slot] = extend;
    this.touch(slot);
  }

  /**
   * Neben dieser Figur hat eine Tür gewechselt: Ihre Blick- und Seitenpunkte können jetzt
   * woanders an einer Wand enden. Sie werden sofort neu gerechnet. Nur wenn sich dabei ein
   * Punkt bewegt hat, gelten die Ergebnisse ihrer Paare nicht mehr.
   */
  private repoint(slot: number): void {
    // Die Sphere-Casts dafür zählen zum Budget. Reicht es nicht mehr, gilt vorsichtshalber
    // alles an dieser Figur als geändert.
    if (this.passRays + 10 > this.fog.raysPerPass) {
      this.touch(slot);
      return;
    }
    if (
      (this.flags[slot]! & VisFlag.Viewer) !== 0 &&
      this.spot[slot] === 0 &&
      this.viewDone[slot] === this.viewRev[slot]
    ) {
      const base = slot * VIEWPOINTS;
      const before = this.scratch;
      for (let index = 1; index < VIEWPOINTS; index++) {
        before[index * 3] = this.viewX[base + index]!;
        before[index * 3 + 1] = this.viewY[base + index]!;
        before[index * 3 + 2] = this.viewZ[base + index]!;
      }
      this.casts = 0;
      this.placeViewpoints(slot, true);
      this.passRays += this.casts;
      let moved = false;
      for (let index = 1; index < VIEWPOINTS; index++) {
        if (
          before[index * 3] !== this.viewX[base + index] ||
          before[index * 3 + 1] !== this.viewY[base + index] ||
          before[index * 3 + 2] !== this.viewZ[base + index]
        ) {
          moved = true;
        }
      }
      if (moved) {
        this.viewRev[slot] = nextRev(this.viewRev[slot]!);
        this.lookRev[slot] = nextRev(this.lookRev[slot]!);
        this.viewDone[slot] = this.viewRev[slot]!;
        this.cameraDone[slot] = this.lookRev[slot]!;
      }
    }
    if (
      (this.flags[slot]! & VisFlag.Target) !== 0 &&
      this.sideDone[slot] === this.targetRev[slot]
    ) {
      const base = slot * 4;
      const before = this.scratch;
      for (let side = 0; side < 4; side++) before[side] = this.sideTravel[base + side]!;
      this.casts = 0;
      this.placeSides(slot);
      this.passRays += this.casts;
      let moved = false;
      for (let side = 0; side < 4; side++) {
        if (before[side] !== this.sideTravel[base + side]) moved = true;
      }
      if (moved) {
        this.targetRev[slot] = nextRev(this.targetRev[slot]!);
        this.sideDone[slot] = this.targetRev[slot]!;
      }
    }
  }

  /** Blickpunkt a: der Drehpunkt in Kopfhöhe, im Versteck der Sehschlitz. Kostet keinen Cast. */
  private placeHead(slot: number, spot: number): void {
    const base = slot * VIEWPOINTS;
    if (spot !== 0) {
      const origin = this.spots[spot - 1]!.slit.origin;
      this.viewX[base] = origin[0];
      this.viewY[base] = origin[1];
      this.viewZ[base] = origin[2];
    } else {
      // Im Fahrzeug steht die Figur auf dem Sitzpunkt: Der Kopf liegt tiefer als im Stehen.
      const head = this.seatSlot[slot]! >= 0 ? SEATED.head : CAMERA.pivotHeight;
      this.viewX[base] = this.refX[slot]!;
      this.viewY[base] = this.refY[slot]! + head;
      this.viewZ[base] = this.refZ[slot]!;
    }
  }

  private moveReference(slot: number, x: number, y: number, z: number): void {
    this.refX[slot] = x;
    this.refY[slot] = y;
    this.refZ[slot] = z;
    this.touch(slot);
  }

  /** Alle Punkte dieser Figur müssen neu gerechnet werden, alle ihre Paare neu geprüft. */
  private touch(slot: number): void {
    this.viewRev[slot] = nextRev(this.viewRev[slot]!);
    this.lookRev[slot] = nextRev(this.lookRev[slot]!);
    this.targetRev[slot] = nextRev(this.targetRev[slot]!);
  }

  /** Niemand sieht dieses Ziel mehr, bis es neu geprüft ist. Jeder Betrachter prüft es sofort. */
  private resetTarget(target: number, tick: number): void {
    for (let viewer = 0; viewer < VIS_SLOTS; viewer++) {
      const pair = viewer * VIS_SLOTS + target;
      this.rows[pair] = 0;
      this.pairViewRev[pair] = 0;
      this.lastFree[pair] = 0;
      this.pending[pair] = 1;
      // Die Frist der Rückfallregel beginnt jetzt: Ein neues Paar hat noch kein Ergebnis, das
      // veralten könnte.
      this.checkedTick[pair] = tick;
      this.incomplete[viewer] = 1;
    }
  }

  private clearColumn(target: number): void {
    for (let viewer = 0; viewer < VIS_SLOTS; viewer++) {
      const pair = viewer * VIS_SLOTS + target;
      this.rows[pair] = 0;
      this.pairViewRev[pair] = 0;
      this.lastFree[pair] = 0;
      this.pending[pair] = 0;
    }
  }

  private resetViewer(viewer: number, tick: number): void {
    const from = viewer * VIS_SLOTS;
    const to = from + VIS_SLOTS;
    this.rows.fill(0, from, to);
    this.pairViewRev.fill(0, from, to);
    this.lastFree.fill(0, from, to);
    this.pending.fill(0, from, to);
    this.checkedTick.fill(tick, from, to);
    this.incomplete[viewer] = 0;
    this.regularTick[viewer] = NEVER;
    this.viewDone[viewer] = 0;
    this.cameraDone[viewer] = 0;
    this.viewMask[viewer] = 1;
  }

  private clearRow(viewer: number): void {
    const from = viewer * VIS_SLOTS;
    const to = from + VIS_SLOTS;
    this.rows.fill(0, from, to);
    this.pairViewRev.fill(0, from, to);
    this.lastFree.fill(0, from, to);
    this.pending.fill(0, from, to);
    this.incomplete[viewer] = 0;
  }

  // ---------------------------------------------------------------------------------------------
  // Schritt 3: Raster und Kandidaten
  // ---------------------------------------------------------------------------------------------

  /** Füllt das 32-m-Raster mit allen Zielen an gültigen Positionen. */
  private buildGrid(frame: VisFrame): void {
    this.gridUsed.fill(0);
    this.gridCount = 0;
    for (let slot = 0; slot < VIS_SLOTS; slot++) {
      if ((this.flags[slot]! & VisFlag.Target) === 0 || this.valid[slot] === 0) continue;
      const cellX = Math.floor(this.lastX[slot]! / GRID_CELL);
      const cellZ = Math.floor(this.lastZ[slot]! / GRID_CELL);
      const key = (cellX * 73856093) ^ (cellZ * 19349663);
      let bucket = key & (GRID_BUCKETS - 1);
      // Offene Adressierung: Es gibt höchstens VIS_SLOTS (384) belegte Zellen bei 1024 Plätzen.
      while (
        this.gridUsed[bucket] === 1 &&
        (this.gridCellX[bucket] !== cellX || this.gridCellZ[bucket] !== cellZ)
      ) {
        bucket = (bucket + 1) & (GRID_BUCKETS - 1);
      }
      if (this.gridUsed[bucket] === 0) {
        this.gridUsed[bucket] = 1;
        this.gridCellX[bucket] = cellX;
        this.gridCellZ[bucket] = cellZ;
        this.gridHead[bucket] = -1;
        this.gridRange[bucket] = 0;
        this.gridCells[this.gridCount++] = bucket;
      }
      this.gridNext[slot] = this.gridHead[bucket]!;
      this.gridHead[bucket] = slot;
      // So weit ist das am weitesten sichtbare Ziel dieser Zelle zu sehen.
      const range = frame.viewRange[slot]!;
      if (range > this.gridRange[bucket]!) this.gridRange[bucket] = range;
    }
  }

  /** Wählt die Betrachter dieses Durchlaufs und sammelt ihre Paare, die Strahlen brauchen. */
  private collect(frame: VisFrame, tick: number): void {
    const phases = this.phases;
    const phase = ((tick % phases) + phases) % phases;
    this.candCount = 0;
    this.reserved = 0;

    for (let viewer = 0; viewer < VIS_SLOTS; viewer++) {
      if ((this.flags[viewer]! & VisFlag.Viewer) === 0) continue;
      // Reihum ein Drittel der Betrachter pro Tick. Außer der Reihe: neue Betrachter und solche,
      // deren Durchlauf ausgefallen ist (der Worker hat einen Frame übersprungen).
      const regular =
        this.fresh[viewer] === 1 ||
        viewer % phases === phase ||
        tick - this.regularTick[viewer]! >= phases;
      if (!regular && this.incomplete[viewer] === 0) continue;
      this.rowTick[viewer] = tick;
      this.used[viewer] = 0;
      this.remaining[viewer] = 0;
      this.incomplete[viewer] = 0;
      const base = viewer * VIS_SLOTS;

      if (!regular) {
        // Nachholen: nur die Paare, die beim letzten Mal ungeprüft blieben.
        for (let target = 0; target < VIS_SLOTS; target++) {
          if (this.pending[base + target] === 1) this.consider(frame, viewer, target, tick);
        }
        continue;
      }

      this.regularTick[viewer] = tick;
      this.visited.fill(0);
      this.visited[viewer] = 1;
      if (this.valid[viewer] === 1) {
        const x = this.lastX[viewer]!;
        const z = this.lastZ[viewer]!;
        for (let entry = 0; entry < this.gridCount; entry++) {
          const bucket = this.gridCells[entry]!;
          // Abstand zum nächsten Punkt der Zelle: Liegt schon der außerhalb der Sichtweite,
          // fällt die ganze Zelle weg.
          const minX = this.gridCellX[bucket]! * GRID_CELL;
          const minZ = this.gridCellZ[bucket]! * GRID_CELL;
          const dx = x < minX ? minX - x : x > minX + GRID_CELL ? x - minX - GRID_CELL : 0;
          const dz = z < minZ ? minZ - z : z > minZ + GRID_CELL ? z - minZ - GRID_CELL : 0;
          const range = this.gridRange[bucket]!;
          if (dx * dx + dz * dz > range * range) continue;
          for (let target = this.gridHead[bucket]!; target >= 0; target = this.gridNext[target]!) {
            if (target === viewer) continue;
            this.visited[target] = 1;
            this.consider(frame, viewer, target, tick);
          }
        }
        for (let entry = 0; entry < this.invalidTargetCount; entry++) {
          const target = this.invalidTargets[entry]!;
          if (target === viewer) continue;
          this.visited[target] = 1;
          this.markInvalid(base + target, tick);
        }
      } else {
        // Der Betrachter selbst hat keine brauchbare Position: Fehler heißen "sichtbar".
        for (let target = 0; target < VIS_SLOTS; target++) {
          if (target === viewer || (this.flags[target]! & VisFlag.Target) === 0) continue;
          this.visited[target] = 1;
          this.markInvalid(base + target, tick);
        }
      }
      // Alles, was das Raster nicht geliefert hat, ist außer Sichtweite oder kein Ziel.
      for (let target = 0; target < VIS_SLOTS; target++) {
        if (this.visited[target] === 0) this.cull(base + target, tick);
      }
    }
  }

  /** Entfernung, PVS und Zwischenspeicher: Nur was danach offen ist, wird Kandidat. */
  private consider(frame: VisFrame, viewer: number, target: number, tick: number): void {
    const pair = viewer * VIS_SLOTS + target;
    if (this.valid[viewer] === 0 || this.valid[target] === 0) {
      if ((this.flags[target]! & VisFlag.Target) !== 0) this.markInvalid(pair, tick);
      else this.cull(pair, tick);
      return;
    }
    const dx = this.lastX[target]! - this.lastX[viewer]!;
    const dy = this.lastY[target]! - this.lastY[viewer]!;
    const dz = this.lastZ[target]! - this.lastZ[viewer]!;
    const distance2 = dx * dx + dy * dy + dz * dz;
    const range = frame.viewRange[target]!;
    // Die Vergleiche schließen NaN und negative Sichtweiten aus.
    if (!(range > 0 && distance2 <= range * range)) {
      this.cull(pair, tick);
      return;
    }
    if ((this.mask[viewer * VIS_MASK_ROW_BYTES + (target >> 3)]! & (1 << (target & 7))) === 0) {
      this.cull(pair, tick);
      return;
    }

    // Die Gegenrichtung hat in den letzten Ticks einen freien Strahl von Kopf zu Kopf gefunden:
    // Derselbe Strahl gilt für dieses Paar und ersetzt seine eigene Prüfung in diesem Umlauf.
    // Laufen zwei, die sich sehen, kostet das Paar so einen Strahl pro Umlauf statt zwei. "Nicht
    // mehr sichtbar" erfährt dieser Betrachter dadurch höchstens zwei Ticks später, weit
    // innerhalb des Nachlaufs von 300 ms.
    if (
      tick - this.mirrorTick[pair]! < this.phases &&
      tick >= this.mirrorTick[pair]! &&
      (this.rows[pair]! & VisBit.Potential) !== 0
    ) {
      this.pending[pair] = 0;
      return;
    }

    let mode = MODE_FULL;
    if (
      this.pairViewRev[pair] === this.viewRev[viewer] &&
      this.pairTargetRev[pair] === this.targetRev[target]
    ) {
      // Niemand hat sich bewegt, keine Tür hat geschaltet (4.2 Punkt 6).
      if (this.pairLookRev[pair] === this.lookRev[viewer]) {
        this.checkedTick[pair] = tick;
        this.pending[pair] = 0;
        return;
      }
      // Nur der Blick hat sich geändert, und der bewegt allein die Kamera (Blickpunkt b).
      const state = this.rows[pair]!;
      const free = this.lastFree[pair]! - 1;
      if ((state & VisBit.Potential) !== 0) {
        if (free >= 0 && ((free / TARGET_POINTS) | 0) !== Viewpoint.Camera) {
          // Der freie Strahl kam nicht von der Kamera: Er ist noch derselbe.
          this.pairLookRev[pair] = this.lookRev[viewer]!;
          this.checkedTick[pair] = tick;
          this.pending[pair] = 0;
          return;
        }
      } else {
        // Alle Strahlen waren blockiert: Neu sind nur die von der Kamera.
        mode = MODE_LOOK;
      }
    }

    const index = this.candCount++;
    const distance = Math.sqrt(distance2);
    this.candPair[index] = pair;
    this.candDistance[index] = distance;
    this.candKey[index] =
      distanceBucket(distance) + (this.pending[pair] === 1 ? 0 : DISTANCE_BUCKETS);
    this.candPosition[index] = 0;
    this.candMode[index] = mode;
    this.candDone[index] = 0;
    if (this.remaining[viewer] === 0) this.reserved += this.fog.raysGuaranteed;
    this.remaining[viewer]!++;
  }

  /** Das Paar ist sicher nicht sichtbar (Entfernung, PVS, kein Ziel). Das ist ein Ergebnis. */
  private cull(pair: number, tick: number): void {
    this.rows[pair] = 0;
    this.pairViewRev[pair] = 0;
    this.lastFree[pair] = 0;
    this.pending[pair] = 0;
    this.checkedTick[pair] = tick;
  }

  /**
   * Prompt 8.4 Regel 2: Fehler im Sichtbarkeitssystem bedeuten "sichtbar", nie "unsichtbar".
   * Das Paar wird gezählt und beim nächsten Mal wieder geprüft.
   */
  private markInvalid(pair: number, tick: number): void {
    this.rows[pair] = VisBit.Potential;
    this.pairViewRev[pair] = 0;
    this.lastFree[pair] = 0;
    this.pending[pair] = 0;
    this.checkedTick[pair] = tick;
    this.counters.invalidPairs++;
  }

  /**
   * Ordnet die Kandidaten (Zählsortierung, stabil): zuerst die Paare, die schon beim letzten Mal
   * offen blieben, dann die übrigen, jeweils nach Entfernung in Stufen von 1 m. So wartet kein
   * Paar zweimal hintereinander, nur weil nähere vor ihm stehen: Sonst zöge ein einziger
   * abgebrochener Durchlauf immer neue nach sich, bis für die fernen Paare die Rückfallregel
   * gilt.
   */
  private sortCandidates(): void {
    const starts = this.bucketStart;
    const keys = this.candKey;
    const count = this.candCount;
    starts.fill(0);
    for (let index = 0; index < count; index++) starts[keys[index]! + 1]!++;
    for (let bucket = 1; bucket <= ORDER_BUCKETS; bucket++) {
      starts[bucket]! += starts[bucket - 1]!;
    }
    for (let index = 0; index < count; index++) this.order[starts[keys[index]!]!++] = index;
  }

  // ---------------------------------------------------------------------------------------------
  // Schritt 4: Strahlen
  // ---------------------------------------------------------------------------------------------

  /**
   * Prüft die Kandidaten, nahe zuerst. Im ersten Gang ist für jeden Betrachter raysGuaranteed
   * zurückgelegt: Ein Paar bekommt darüber hinaus nur Strahlen, solange die Rücklagen der
   * anderen unberührt bleiben. Im zweiten Gang geht der Rest nach Entfernung.
   */
  private sweep(started: number): void {
    const clock = this.clock;
    const abortMs = this.fog.passAbortMs;
    const count = this.candCount;
    this.reserving = true;
    for (let round = 0; round < 2; round++) {
      let open = 0;
      for (let entry = 0; entry < count; entry++) {
        const index = this.order[entry]!;
        if (this.candDone[index] === 1) continue;
        if (clock && clock() - started > abortMs) {
          this.lastAborted = true;
          return;
        }
        if (!this.checkPair(index)) open++;
      }
      if (open === 0) return;
      // Nach dem ersten Gang hat jeder Betrachter mit offenen Paaren seine Rücklage verbraucht.
      this.reserving = false;
      this.reserved = 0;
    }
  }

  /**
   * Nimmt n Strahlen aus dem Budget, ganz oder gar nicht.
   *
   * @returns false: Das Budget reicht nicht, das Paar bleibt für diesen Gang offen.
   */
  private take(viewer: number, n: number): boolean {
    const limit = this.fog.raysPerPass;
    if (this.passRays + n > limit) return false;
    let fromReserve = 0;
    if (this.reserving) {
      const left = this.fog.raysGuaranteed - this.used[viewer]!;
      fromReserve = left <= 0 ? 0 : left < n ? left : n;
      if (fromReserve < n && this.passRays + n + this.reserved - fromReserve > limit) return false;
      this.reserved -= fromReserve;
    }
    this.used[viewer] = Math.min(0xffff, this.used[viewer]! + n);
    this.passRays += n;
    return true;
  }

  /** Gibt n mit take() genommene, aber nicht gebrauchte Strahlen zurück. */
  private refund(viewer: number, n: number): void {
    if (n <= 0) return;
    const guaranteed = this.fog.raysGuaranteed;
    const before = this.used[viewer]!;
    const after = before > n ? before - n : 0;
    this.used[viewer] = after;
    this.passRays -= n;
    if (this.reserving) {
      // Die Rücklage dieses Betrachters wächst um das, was wieder unter der Garantie liegt.
      const shareBefore = before < guaranteed ? guaranteed - before : 0;
      const shareAfter = after < guaranteed ? guaranteed - after : 0;
      this.reserved += shareAfter - shareBefore;
    }
  }

  /** Markiert einen Kandidaten als erledigt und gibt die ungenutzte Rücklage zurück. */
  private settle(index: number, viewer: number): void {
    this.candDone[index] = 1;
    this.remaining[viewer]!--;
    if (this.reserving && this.remaining[viewer] === 0) {
      const left = this.fog.raysGuaranteed - this.used[viewer]!;
      if (left > 0) this.reserved -= left;
    }
  }

  /**
   * Prüft ein Paar. Der erste freie Strahl genügt.
   *
   * @returns false: Das Budget reichte nicht. Der Kandidat merkt sich, wo er weitermacht.
   */
  private checkPair(index: number): boolean {
    const pair = this.candPair[index]!;
    const viewer = (pair / VIS_SLOTS) | 0;
    const target = pair - viewer * VIS_SLOTS;
    const tick = this.tick;
    // Inzwischen von der Gegenrichtung erledigt? (Kopf zu Kopf gilt für beide.)
    if (
      this.pairViewRev[pair] === this.viewRev[viewer] &&
      this.pairTargetRev[pair] === this.targetRev[target] &&
      this.pairLookRev[pair] === this.lookRev[viewer]
    ) {
      this.checkedTick[pair] = tick;
      this.pending[pair] = 0;
      this.settle(index, viewer);
      return true;
    }

    const sim = this.sim;
    const boxes = this.boxes;
    const invalidBefore = sim.invalidQueries;
    const near = this.candDistance[index]! <= this.fog.nearRange;
    const spot = this.spot[viewer]!;
    const hideSpot = spot !== 0 ? this.spots[spot - 1]! : null;
    const lookOnly = this.candMode[index] === MODE_LOOK;
    const last = lookOnly ? -1 : this.lastFree[pair]! - 1;
    const viewBase = viewer * VIEWPOINTS;
    const tx = this.refX[target]!;
    const ty = this.refY[target]!;
    const tz = this.refZ[target]!;
    // Beweise ohne Strahl (BoxOccluders): hint ist der feste Quader, der dieses Paar zuletzt
    // verdeckt hat. sealed und tried sind Bitmasken über die Blickpunkte.
    const proofs = this.proofs && !hideSpot;
    // Welt-Ziele (4.11) haben einen einzigen Zielpunkt genau an ihrer Position. Die Beweise für
    // ganze Figuren (sealedBy, sealerFrom) rechnen mit dem Bereich einer Figur ab Fußhöhe und
    // gelten dafür nicht. Die Beweise für einzelne Strecken (blocks, free) gelten weiter.
    const targetFlags = this.flags[target]!;
    const world = (targetFlags & WorldTargetFlag.World) !== 0;
    const sky = (targetFlags & WorldTargetFlag.Sky) !== 0;
    // Seit M5: Ein Fahrzeug hat eigene Punkte (Dachmitte, Mitte, Front, äußere Ecken), ein
    // Insasse nur Kopf, Brust und Schultern. Der Bereich einer stehenden Figur, mit dem die
    // Beweise für das ganze Ziel rechnen, gilt für ein Fahrzeug nicht.
    const vehicle = isVehicleSlot(target);
    const seated = !vehicle && target < PLAYER_VIS_SLOTS && (targetFlags & VisFlag.Vehicle) !== 0;
    const seals = proofs && !world && !vehicle;
    let hint = proofs ? this.pairBlocker[pair]! - 1 : -1;
    let hint2 = proofs ? this.pairBlocker2[pair]! - 1 : -1;
    // Wo die Suche zuletzt erfolglos war, wird eine Weile nicht gesucht: Die Wände stehen fest,
    // und ein Paar, das zwei Wände zusammen verdecken, bleibt das meist auch.
    let hard = this.pairHard[pair]!;
    if ((((tick / this.phases) | 0) + pair) % HARD_RETRY === 0) hard = 0;
    let sealed = 0;
    let tried = 0;
    this.sidesReady = false;
    this.hullReady = false;

    let free = -1;
    let open = false;
    let position = this.candPosition[index]!;
    if (position === 0 && hint >= 0 && !lookOnly && seals) {
      // Derselbe Quader wie beim letzten Mal: Trennt er noch immer alle Blickpunkte vom ganzen
      // Ziel, ist das Paar verdeckt, ohne dass ein einziger Strahl gerechnet wird.
      this.pairRegions(viewer, target);
      if (boxes.sealsRegions(hint)) {
        this.lastSealed++;
        position = SEQUENCE_END;
      }
    }
    for (; position < SEQUENCE_END; position++) {
      let ray: number;
      if (position === LOS_RAYS && seals && !lookOnly) {
        // Die Strahlen vom Kopf sind blockiert. Bevor die übrigen 32 einzeln drankommen: Steht
        // eine einzige Wand ganz zwischen allen Blickpunkten und allen Zielpunkten, ist das
        // Paar verdeckt, und zwar bewiesen für jeden der Strahlen auf einmal.
        const result = this.sealedBy(hint, viewer, target, (hard & HARD_PAIR) === 0);
        if (result >= 0) {
          if (result !== hint) hint2 = hint;
          hint = result;
          this.lastSealed++;
          break;
        }
        if (result === SEAL_OPEN) {
          open = true;
          break;
        }
        hard |= HARD_PAIR;
      }
      if (position < LOS_RAYS) {
        if (lookOnly) continue;
        // Der zuletzt freie Kopf-Strahl zuerst, dann die anderen in fester Folge.
        if (last >= 1 && last < LOS_RAYS) {
          ray = position === 0 ? last : position <= last ? position - 1 : position;
        } else {
          ray = position;
        }
      } else if (position === LOS_RAYS) {
        if (last < LOS_RAYS) continue;
        ray = last;
      } else {
        ray = REST_RAYS[position - SEQUENCE_REST]!;
        if (ray === last) continue;
      }
      const viewpoint = (ray / TARGET_POINTS) | 0;
      const bit = 1 << viewpoint;
      // Von diesem Blickpunkt aus ist das ganze Ziel schon als verdeckt bewiesen.
      if ((sealed & bit) !== 0) continue;
      const point = ray - viewpoint * TARGET_POINTS;
      // Die unteren Ecken hat nur ein Fahrzeug, ein Insasse hat keine Füße im Blick.
      if (point >= TargetPoint.LeftLow && !vehicle) continue;
      if (seated && point === TargetPoint.Feet) continue;
      if (world) {
        if (point !== TargetPoint.Feet) continue;
        // Den Hubschrauber sieht man vom Kopf und über die Deckung hinweg (a und d), nicht über
        // die Schulter-Kamera oder von der Seite: Sonst verriete er Wege um jedes Dach herum.
        if (sky && viewpoint !== Viewpoint.Head && viewpoint !== Viewpoint.Above) continue;
      }
      if (lookOnly && viewpoint !== Viewpoint.Camera) continue;
      if (viewpoint >= FAR_VIEWPOINTS && !near) continue;
      if (viewpoint !== Viewpoint.Head) {
        // Im Versteck gibt es nur den Sehschlitz.
        if (hideSpot) continue;
        if (!this.ensureViewpoints(viewer)) {
          open = true;
          break;
        }
        if ((this.viewMask[viewer]! & bit) === 0) continue;
      }
      const from = viewBase + viewpoint;
      const ox = this.viewX[from]!;
      const oy = this.viewY[from]!;
      const oz = this.viewZ[from]!;
      // Verdeckt ein einziger Quader von hier aus das ganze Ziel, sind alle fünf Strahlen dieses
      // Blickpunkts erledigt. Zuerst derselbe wie zuletzt, sonst wird einer gesucht.
      // Nicht für den Blickpunkt des zuletzt freien Strahls: Der ist sehr wahrscheinlich noch frei.
      if (seals && (tried & bit) === 0 && ray !== last) {
        tried |= bit;
        const found = this.sealerFrom(hint, hint2, ox, oy, oz, target, (hard & bit) === 0);
        if (found >= 0) {
          if (found !== hint) {
            hint2 = hint;
            hint = found;
          }
          sealed |= bit;
          this.lastSealed++;
          continue;
        }
        hard |= bit;
      }

      let px = tx;
      let py: number;
      let pz = tz;
      if (vehicle) {
        if (!this.sidesReady) {
          if (!this.ensureSides(target, viewer)) {
            open = true;
            break;
          }
          this.pickCorners(viewer, target);
        }
        const at = point * 3;
        px = this.vehiclePoints[at]!;
        py = this.vehiclePoints[at + 1]!;
        pz = this.vehiclePoints[at + 2]!;
      } else if (seated) {
        if (point === TargetPoint.Head) {
          py = ty + SEATED.head;
        } else if (point === TargetPoint.Chest) {
          py = ty + SEATED.chest;
        } else {
          // Schultern quer zur Sichtlinie: Sie liegen in der Kabine, keine Wand dazwischen.
          if (!this.sidesReady) this.pickAcross(viewer, target);
          const sign = point === TargetPoint.Left ? 1 : -1;
          px += this.acrossX * SHOULDER_ACROSS * sign;
          pz += this.acrossZ * SHOULDER_ACROSS * sign;
          py = ty + SEATED.chest + SHOULDER_UP;
        }
      } else if (point === TargetPoint.Head) {
        py = ty + CAMERA.pivotHeight;
      } else if (point === TargetPoint.Chest) {
        py = ty + CHEST_HEIGHT;
      } else if (point === TargetPoint.Feet) {
        // Ein Welt-Ziel steht genau an seiner Position (Tasche 0,25 m über dem Boden).
        py = world ? ty : ty + FEET_HEIGHT;
      } else {
        if (!this.sidesReady) {
          if (!this.ensureSides(target, viewer)) {
            open = true;
            break;
          }
          this.pickSides(viewer, target);
        }
        const side = point === TargetPoint.Left ? this.leftIndex : this.rightIndex;
        if (side < 0) continue;
        const travel = this.sideTravel[target * 4 + side]!;
        py = ty + CHEST_HEIGHT;
        if (side === 0) pz += travel;
        else if (side === 1) px += travel;
        else if (side === 2) pz -= travel;
        else px -= travel;
      }
      if (hideSpot) {
        const scratch = this.point;
        scratch.x = px;
        scratch.y = py;
        scratch.z = pz;
        if (!inSlit(hideSpot, scratch)) continue;
      }
      const dx = px - ox;
      const dy = py - oy;
      const dz = pz - oz;
      const length = Math.sqrt(dx * dx + dy * dy + dz * dz);
      // Liegen zwei Punkte aufeinander, ist die Sicht frei.
      if (!(length > MIN_RAY)) {
        free = ray;
        break;
      }
      // Die meisten Strahlen eines verdeckten Paars enden an einer festen Wand. Das lässt sich
      // ohne die SimWorld beweisen und kostet kein Budget.
      if (proofs) {
        if (ray !== last && boxes.blocks(ox, oy, oz, px, py, pz, hint)) {
          this.lastProven++;
          if (hint < 0) hint = boxes.last;
          continue;
        }
        // Umgekehrt: Kommt die Strecke an nichts vorbei, ist sie frei.
        if (boxes.free(ox, oy, oz, px, py, pz)) {
          this.lastProven++;
          free = ray;
          break;
        }
      }
      if (!this.take(viewer, 1)) {
        open = true;
        break;
      }
      if (
        sim.raycast(ox, oy, oz, dx / length, dy / length, dz / length, length, 'sight') === null
      ) {
        free = ray;
        break;
      }
    }

    if (proofs) {
      this.pairBlocker[pair] = hint >= 0 && hint < 0xffff ? hint + 1 : 0;
      this.pairBlocker2[pair] = hint2 >= 0 && hint2 < 0xffff ? hint2 + 1 : 0;
      this.pairHard[pair] = hard;
    }
    if (open) {
      this.candPosition[index] = position;
      return false;
    }

    let state = 0;
    if (free >= 0) state = free < LOS_RAYS ? VisBit.Potential | VisBit.Los : VisBit.Potential;
    if (sim.invalidQueries !== invalidBefore) {
      // Eine ungültige Abfrage gilt in der SimWorld als blockiert. Hier darf daraus kein
      // "unsichtbar" werden (4.2): sichtbar, gezählt, beim nächsten Mal neu geprüft.
      this.rows[pair] = state | VisBit.Potential;
      this.pairViewRev[pair] = 0;
      this.lastFree[pair] = 0;
      this.counters.invalidPairs++;
    } else {
      this.rows[pair] = state;
      this.pairViewRev[pair] = this.viewRev[viewer]!;
      this.pairTargetRev[pair] = this.targetRev[target]!;
      this.pairLookRev[pair] = this.lookRev[viewer]!;
      this.lastFree[pair] = free + 1;
      if (free === 0 && !hideSpot) this.mirror(viewer, target, tick);
    }
    this.checkedTick[pair] = tick;
    this.pending[pair] = 0;
    this.settle(index, viewer);
    return true;
  }

  /**
   * Sucht einen festen Quader, der alle Blickpunkte des Betrachters von allen Punkten des Ziels
   * trennt: zuerst hint, dann die Quader entlang der Strecke vom Kopf zur Brust des Ziels.
   * Gerechnet wird mit den Bereichen, in denen die Punkte liegen. Sind die Blickpunkte noch
   * nicht berechnet, gilt zunächst der Bereich, den sie ohne Wände einnähmen (er enthält den
   * echten). Reicht das nicht für den Beweis, werden sie gerechnet.
   *
   * @returns Nummer des Quaders, SEAL_NONE: kein Beweis, SEAL_OPEN: Das Budget reichte nicht
   *   für die Blickpunkte.
   */
  private sealedBy(hint: number, viewer: number, target: number, search: boolean): number {
    const tight =
      this.viewDone[viewer] === this.viewRev[viewer] &&
      this.cameraDone[viewer] === this.lookRev[viewer];
    this.pairRegions(viewer, target);
    const boxes = this.boxes;
    if (hint >= 0 && boxes.sealsRegions(hint)) return hint;
    if (!tight) {
      if (!this.ensureViewpoints(viewer)) return SEAL_OPEN;
      this.pairRegions(viewer, target);
      if (hint >= 0 && boxes.sealsRegions(hint)) return hint;
    }
    if (!search) return SEAL_NONE;
    const base = viewer * VIEWPOINTS;
    return boxes.sealer(
      this.viewX[base]!,
      this.viewY[base]!,
      this.viewZ[base]!,
      this.refX[target]!,
      this.refY[target]! + CHEST_HEIGHT,
      this.refZ[target]!,
    );
  }

  /**
   * Bereich B für BoxOccluders: alle Punkte des Ziels. Im Grundriss die Raute aus den vier
   * Enden der Verbreiterung (Kopf, Brust und Füße liegen in ihrer Mitte), in der Höhe Füße bis
   * Kopf. Sind die Seitenpunkte nicht gerechnet, gelten die Enden ohne Wände (1,3 m): Die Raute
   * ist dann größer als nötig, enthält aber die echte.
   */
  private targetRegion(target: number): void {
    const tx = this.refX[target]!;
    const ty = this.refY[target]!;
    const tz = this.refZ[target]!;
    let north = this.widen;
    let east = this.widen;
    let south = this.widen;
    let west = this.widen;
    if (this.sideDone[target] === this.targetRev[target]) {
      north = this.sideTravel[target * 4]!;
      east = this.sideTravel[target * 4 + 1]!;
      south = this.sideTravel[target * 4 + 2]!;
      west = this.sideTravel[target * 4 + 3]!;
    }
    const boxes = this.boxes;
    boxes.bX[0] = tx;
    boxes.bZ[0] = tz + north;
    boxes.bX[1] = tx + east;
    boxes.bZ[1] = tz;
    boxes.bX[2] = tx;
    boxes.bZ[2] = tz - south;
    boxes.bX[3] = tx - west;
    boxes.bZ[3] = tz;
    boxes.bMinY = ty + FEET_HEIGHT;
    boxes.bMaxY = ty + CAMERA.pivotHeight;
    this.hullReady = true;
  }

  /**
   * Sucht einen festen Quader, der vom Punkt (x, y, z) aus das ganze Ziel verdeckt: zuerst
   * die beiden Hinweise, dann (mit search) die Quader entlang der Strecke zur Brust des Ziels.
   *
   * @returns Nummer des Quaders, oder -1: kein Beweis
   */
  private sealerFrom(
    hint: number,
    hint2: number,
    x: number,
    y: number,
    z: number,
    target: number,
    search: boolean,
  ): number {
    if (!this.hullReady) this.targetRegion(target);
    const boxes = this.boxes;
    boxes.aCount = 1;
    boxes.aX[0] = x;
    boxes.aZ[0] = z;
    boxes.aMinY = y;
    boxes.aMaxY = y;
    if (hint >= 0 && boxes.sealsRegions(hint)) return hint;
    if (hint2 >= 0 && boxes.sealsRegions(hint2)) return hint2;
    if (!search) return -1;
    return boxes.sealer(
      x,
      y,
      z,
      this.refX[target]!,
      this.refY[target]! + CHEST_HEIGHT,
      this.refZ[target]!,
    );
  }

  /**
   * Bereiche für BoxOccluders: A sind alle Blickpunkte des Betrachters, B ist das ganze Ziel.
   * Im Grundriss liegen Kopf und der Punkt über dem Kopf in der Raute der vier seitlichen
   * Blickpunkte, dazu kommt die Kamera. Sind die Blickpunkte noch nicht gerechnet, gelten die
   * Orte, an denen sie ohne Wände lägen: Jeder echte Punkt liegt auf der Strecke dorthin.
   */
  private pairRegions(viewer: number, target: number): void {
    const boxes = this.boxes;
    const base = viewer * VIEWPOINTS;
    if (this.seatSlot[viewer]! >= 0) {
      this.seatRegion(viewer);
      if (!this.hullReady) this.targetRegion(target);
      return;
    }
    const hx = this.viewX[base]!;
    const hy = this.viewY[base]!;
    const hz = this.viewZ[base]!;
    boxes.aCount = 5;
    if (
      this.viewDone[viewer] === this.viewRev[viewer] &&
      this.cameraDone[viewer] === this.lookRev[viewer]
    ) {
      let minY = hy;
      let maxY = hy;
      for (let index = 1; index < VIEWPOINTS; index++) {
        const y = this.viewY[base + index]!;
        if (y < minY) minY = y;
        if (y > maxY) maxY = y;
      }
      boxes.aMinY = minY;
      boxes.aMaxY = maxY;
      for (let side = 0; side < 4; side++) {
        boxes.aX[side] = this.viewX[base + Viewpoint.North + side]!;
        boxes.aZ[side] = this.viewZ[base + Viewpoint.North + side]!;
      }
      boxes.aX[4] = this.viewX[base + Viewpoint.Camera]!;
      boxes.aZ[4] = this.viewZ[base + Viewpoint.Camera]!;
    } else {
      const reach = this.refReach[viewer]!;
      const around = CAMERA.distance + CAMERA.shoulder + reach;
      boxes.aX[0] = hx;
      boxes.aZ[0] = hz + around;
      boxes.aX[1] = hx + around;
      boxes.aZ[1] = hz;
      boxes.aX[2] = hx;
      boxes.aZ[2] = hz - around;
      boxes.aX[3] = hx - around;
      boxes.aZ[3] = hz;
      this.cameraOffset(viewer);
      const far = this.cameraLength + reach;
      boxes.aX[4] = hx + this.cameraX * far;
      boxes.aZ[4] = hz + this.cameraZ * far;
      const cameraY = hy + this.cameraY * far;
      boxes.aMinY = cameraY < hy ? cameraY : hy;
      boxes.aMaxY = cameraY > hy + ABOVE_HEIGHT ? cameraY : hy + ABOVE_HEIGHT;
    }
    if (!this.hullReady) this.targetRegion(target);
  }

  /**
   * Der Strahl von Kopf zu Kopf ist frei: Dann sieht auch das Ziel den Betrachter, mit echtem
   * Sichtkontakt. Die Gegenrichtung braucht dafür keinen eigenen Strahl.
   */
  private mirror(viewer: number, target: number, tick: number): void {
    if ((this.flags[target]! & VisFlag.Viewer) === 0 || this.spot[target] !== 0) return;
    if ((this.flags[viewer]! & VisFlag.Target) === 0) return;
    // Die Sichtweite hängt am Ziel (Nacht, Mündungsfeuer): In der Gegenrichtung zählt die des
    // Betrachters.
    const dx = this.lastX[target]! - this.lastX[viewer]!;
    const dy = this.lastY[target]! - this.lastY[viewer]!;
    const dz = this.lastZ[target]! - this.lastZ[viewer]!;
    const range = this.frame!.viewRange[viewer]!;
    if (!(range > 0 && dx * dx + dy * dy + dz * dz <= range * range)) return;
    if ((this.mask[target * VIS_MASK_ROW_BYTES + (viewer >> 3)]! & (1 << (viewer & 7))) === 0) {
      return;
    }
    const pair = target * VIS_SLOTS + viewer;
    this.rows[pair] = VisBit.Potential | VisBit.Los;
    this.pairViewRev[pair] = this.viewRev[target]!;
    this.pairTargetRev[pair] = this.targetRev[viewer]!;
    this.pairLookRev[pair] = this.lookRev[target]!;
    this.lastFree[pair] = 1;
    this.checkedTick[pair] = tick;
    this.pending[pair] = 0;
    this.mirrorTick[pair] = tick;
  }

  /**
   * Blickpunkte b, c und d eines Betrachters. Jeder wird wie die Kamera als Kugel vom Drehpunkt
   * aus geschoben und bleibt an der ersten Wand stehen: Kein Punkt liegt hinter einer Wand.
   *
   * @returns false: Das Budget reichte nicht für die Sphere-Casts.
   */
  private ensureViewpoints(viewer: number): boolean {
    const body = this.viewDone[viewer] !== this.viewRev[viewer];
    if (!body && this.cameraDone[viewer] === this.lookRev[viewer]) return true;
    // Im Fahrzeug kommen zwei Casts dazu: Vorhalt entlang der Fahrtrichtung und auf Kamerahöhe.
    const most = body ? (this.seatSlot[viewer]! >= 0 ? 8 : 6) : 1;
    if (!this.take(viewer, most)) return false;
    this.casts = 0;
    this.placeViewpoints(viewer, body);
    this.refund(viewer, most - this.casts);
    return true;
  }

  /**
   * Versatz der Kamera vom Drehpunkt, wie cameraPosition() in packages/sim ihn rechnet: hinter
   * der Blickrichtung und nach rechts. Füllt cameraX, cameraY, cameraZ und cameraLength.
   */
  private cameraOffset(viewer: number): void {
    const yaw = this.refYaw[viewer]!;
    const pitch = this.refPitch[viewer]!;
    const cosPitch = cosQ16(pitch);
    const back = this.refAim[viewer] === 1 ? CAMERA.aimDistance : CAMERA.distance;
    const offsetX = cosQ16(yaw) * CAMERA.shoulder - sinQ16(yaw) * cosPitch * back;
    const offsetY = -sinQ16(pitch) * back;
    const offsetZ = -sinQ16(yaw) * CAMERA.shoulder - cosQ16(yaw) * cosPitch * back;
    const length = Math.sqrt(offsetX * offsetX + offsetY * offsetY + offsetZ * offsetZ);
    this.cameraX = offsetX / length;
    this.cameraY = offsetY / length;
    this.cameraZ = offsetZ / length;
    this.cameraLength = length;
  }

  /** Rechnet die Kamera (ein Sphere-Cast) und mit body auch die Punkte c und d (fünf weitere). */
  private placeViewpoints(viewer: number, body: boolean): void {
    if (this.seatSlot[viewer]! >= 0) {
      this.placeSeatViewpoints(viewer, body);
      return;
    }
    const base = viewer * VIEWPOINTS;
    const px = this.viewX[base]!;
    const py = this.viewY[base]!;
    const pz = this.viewZ[base]!;
    const reach = this.refReach[viewer]!;
    let mask = this.viewMask[viewer]! | 1;

    // b: Richtung und Abstand wie cameraPosition() in packages/sim, um den Vorhalt verlängert.
    this.cameraOffset(viewer);
    const ux = this.cameraX;
    const uy = this.cameraY;
    const uz = this.cameraZ;
    let travel = this.push(px, py, pz, ux, uy, uz, this.cameraLength + reach, 'sight');
    this.viewX[base + Viewpoint.Camera] = px + ux * travel;
    this.viewY[base + Viewpoint.Camera] = py + uy * travel;
    this.viewZ[base + Viewpoint.Camera] = pz + uz * travel;
    mask = travel > DEDUPE ? mask | (1 << Viewpoint.Camera) : mask & ~(1 << Viewpoint.Camera);
    this.cameraDone[viewer] = this.lookRev[viewer]!;

    if (body) {
      // d: über dem Kopf.
      travel = this.push(px, py, pz, 0, 1, 0, ABOVE_HEIGHT, 'sight');
      this.viewX[base + Viewpoint.Above] = px;
      this.viewY[base + Viewpoint.Above] = py + travel;
      this.viewZ[base + Viewpoint.Above] = pz;
      mask = travel > DEDUPE ? mask | (1 << Viewpoint.Above) : mask & ~(1 << Viewpoint.Above);
      // c: Kamera-Abstand plus Schulterversatz plus Vorhalt, unabhängig vom Blick.
      const around = CAMERA.distance + CAMERA.shoulder + reach;
      for (let side = 0; side < 4; side++) {
        const dirX = side === 1 ? 1 : side === 3 ? -1 : 0;
        const dirZ = side === 0 ? 1 : side === 2 ? -1 : 0;
        travel = this.push(px, py, pz, dirX, 0, dirZ, around, 'sight');
        const at = base + Viewpoint.North + side;
        this.viewX[at] = px + dirX * travel;
        this.viewY[at] = py;
        this.viewZ[at] = pz + dirZ * travel;
        const bit = 1 << (Viewpoint.North + side);
        mask = travel > DEDUPE ? mask | bit : mask & ~bit;
      }
      this.viewDone[viewer] = this.viewRev[viewer]!;
    }
    this.viewMask[viewer] = mask;
  }

  /**
   * Verbreiterung eines Ziels (4.2 Punkt 4): Die Brust wird in die vier Himmelsrichtungen
   * geschoben, so weit die Figur in 150 ms kommen kann, begrenzt von Wänden.
   *
   * @returns false: Das Budget reichte nicht für die Sphere-Casts.
   */
  private ensureSides(target: number, viewer: number): boolean {
    if (this.sideDone[target] === this.targetRev[target]) return true;
    if (!this.take(viewer, 4)) return false;
    this.casts = 0;
    this.placeSides(target);
    this.refund(viewer, 4 - this.casts);
    // Der Bereich der Zielpunkte ist jetzt enger.
    this.hullReady = false;
    return true;
  }

  private placeSides(target: number): void {
    if (isVehicleSlot(target)) {
      this.placeFront(target);
      return;
    }
    const x = this.refX[target]!;
    const y = this.refY[target]! + CHEST_HEIGHT;
    const z = this.refZ[target]!;
    const base = target * 4;
    // Begrenzt wird gegen 'solid': Die Seitenpunkte sind Orte, an die die Figur laufen kann,
    // und Rauch hält niemanden auf.
    this.sideTravel[base] = this.push(x, y, z, 0, 0, 1, this.widen, 'solid');
    this.sideTravel[base + 1] = this.push(x, y, z, 1, 0, 0, this.widen, 'solid');
    this.sideTravel[base + 2] = this.push(x, y, z, 0, 0, -1, this.widen, 'solid');
    this.sideTravel[base + 3] = this.push(x, y, z, -1, 0, 0, this.widen, 'solid');
    this.sideDone[target] = this.targetRev[target]!;
  }

  /**
   * Wählt für ein Paar die zwei Seitenpunkte: je Seite der Sichtlinie die Himmelsrichtung, die
   * das Ziel am weitesten quer zur Sichtlinie verschiebt.
   */
  private pickSides(viewer: number, target: number): void {
    const dx = this.refX[target]! - this.viewX[viewer * VIEWPOINTS]!;
    const dz = this.refZ[target]! - this.viewZ[viewer * VIEWPOINTS]!;
    const length = Math.sqrt(dx * dx + dz * dz);
    // Quer zur Sichtlinie. Steht das Ziel genau über oder unter dem Betrachter, ist jede
    // Richtung quer.
    const sideX = length > MIN_RAY ? dz / length : 1;
    const sideZ = length > MIN_RAY ? -dx / length : 0;
    const base = target * 4;
    let left = -1;
    let right = -1;
    let most = DEDUPE;
    let least = -DEDUPE;
    for (let side = 0; side < 4; side++) {
      const travel = this.sideTravel[base + side]!;
      const across =
        side === 0
          ? travel * sideZ
          : side === 1
            ? travel * sideX
            : side === 2
              ? -travel * sideZ
              : -travel * sideX;
      if (across > most) {
        most = across;
        left = side;
      }
      if (across < least) {
        least = across;
        right = side;
      }
    }
    this.leftIndex = left;
    this.rightIndex = right;
    this.sidesReady = true;
  }

  /** Schiebt eine Kugel und liefert, wie weit ihr Mittelpunkt kommt. */
  private push(
    x: number,
    y: number,
    z: number,
    dx: number,
    dy: number,
    dz: number,
    distance: number,
    layer: 'solid' | 'sight',
  ): number {
    if (this.proofs) {
      // Steht im ganzen Bereich, den die Kugel überstreicht, nichts, kommt sie so weit wie
      // verlangt. Das weiß das Verzeichnis der Quader ohne die SimWorld.
      const ex = x + dx * distance;
      const ey = y + dy * distance;
      const ez = z + dz * distance;
      const margin = CAMERA.radius + CLEAR_MARGIN;
      if (
        this.boxes.clear(
          (x < ex ? x : ex) - margin,
          (y < ey ? y : ey) - margin,
          (z < ez ? z : ez) - margin,
          (x > ex ? x : ex) + margin,
          (y > ey ? y : ey) + margin,
          (z > ez ? z : ez) + margin,
        )
      ) {
        return distance;
      }
    }
    this.casts++;
    const hit = this.sim.castSphere(x, y, z, dx, dy, dz, CAMERA.radius, distance, layer);
    return hit ? Math.min(hit.distance, distance) : distance;
  }

  // ---------------------------------------------------------------------------------------------
  // Fahrzeuge (seit M5, docs/design/M5.md 4.9)
  // ---------------------------------------------------------------------------------------------

  /**
   * Blickpunkte eines Betrachters im Fahrzeug: a der Kopf am Sitz (placeHead), b die
   * Verfolgerkamera wie chaseCameraPosition() mit dem yaw der Eingabe, d 1 m über dem Kopf, c vier
   * Punkte 6 m in den Himmelsrichtungen auf Kamerahöhe um den vorgehaltenen Drehpunkt. Jeder
   * Punkt wird als Kugel geschoben und bleibt an der ersten Wand stehen. Nur b hängt am Blick.
   */
  private placeSeatViewpoints(viewer: number, body: boolean): void {
    const base = viewer * VIEWPOINTS;
    const hx = this.viewX[base]!;
    const hy = this.viewY[base]!;
    const hz = this.viewZ[base]!;
    const px = this.pivotX[viewer]!;
    const py = this.pivotY[viewer]! + CHASE.pivotUp;
    const pz = this.pivotZ[viewer]!;
    let mask = this.viewMask[viewer]! | 1;

    // b: wie chaseCameraPosition() in packages/sim.
    const yaw = this.refYaw[viewer]!;
    const offsetX = -sinQ16(yaw) * CHASE.back;
    const offsetY = CHASE.up - CHASE.pivotUp;
    const offsetZ = -cosQ16(yaw) * CHASE.back;
    const length = Math.sqrt(offsetX * offsetX + offsetY * offsetY + offsetZ * offsetZ);
    let travel = this.push(
      px,
      py,
      pz,
      offsetX / length,
      offsetY / length,
      offsetZ / length,
      length,
      'sight',
    );
    mask = this.setViewpoint(
      viewer,
      Viewpoint.Camera,
      px + (offsetX / length) * travel,
      py + (offsetY / length) * travel,
      pz + (offsetZ / length) * travel,
      mask,
    );
    this.cameraDone[viewer] = this.lookRev[viewer]!;

    if (body) {
      // d: über dem Kopf.
      travel = this.push(hx, hy, hz, 0, 1, 0, ABOVE_HEIGHT, 'sight');
      mask = this.setViewpoint(viewer, Viewpoint.Above, hx, hy + travel, hz, mask);
      // Vorhalt: Dorthin kann das Fahrzeug in der Vorhaltezeit fahren, nie durch eine Wand.
      // Langsam (unter 1 m/s) vor und zurück: Dann wachsen die Punkte c rundum um den Vorhalt.
      const lead = this.refLead[viewer]!;
      let cx = px;
      let cz = pz;
      let around = VEHICLE_AROUND;
      if (this.refSlow[viewer] === 1) {
        around += lead;
      } else {
        const heading = this.refHeading[viewer]!;
        const dirX = sinQ16(heading);
        const dirZ = cosQ16(heading);
        travel = this.push(px, py, pz, dirX, 0, dirZ, lead, 'solid');
        cx += dirX * travel;
        cz += dirZ * travel;
      }
      // Auf Kamerahöhe, von unten geschoben: Unter einer Brücke bleibt der Punkt darunter.
      travel = this.push(cx, py, cz, 0, 1, 0, CHASE.up - CHASE.pivotUp, 'sight');
      const cy = py + travel;
      for (let side = 0; side < 4; side++) {
        const dirX = side === 1 ? 1 : side === 3 ? -1 : 0;
        const dirZ = side === 0 ? 1 : side === 2 ? -1 : 0;
        travel = this.push(cx, cy, cz, dirX, 0, dirZ, around, 'sight');
        mask = this.setViewpoint(
          viewer,
          Viewpoint.North + side,
          cx + dirX * travel,
          cy,
          cz + dirZ * travel,
          mask,
        );
      }
      this.viewDone[viewer] = this.viewRev[viewer]!;
    }
    this.viewMask[viewer] = mask;
  }

  /** Setzt einen Blickpunkt. Liegt er auf dem Kopf, bringt er keinen eigenen Strahl. */
  private setViewpoint(
    viewer: number,
    index: number,
    x: number,
    y: number,
    z: number,
    mask: number,
  ): number {
    const base = viewer * VIEWPOINTS;
    const at = base + index;
    this.viewX[at] = x;
    this.viewY[at] = y;
    this.viewZ[at] = z;
    const dx = x - this.viewX[base]!;
    const dy = y - this.viewY[base]!;
    const dz = z - this.viewZ[base]!;
    const bit = 1 << index;
    return dx * dx + dy * dy + dz * dz > DEDUPE * DEDUPE ? mask | bit : mask & ~bit;
  }

  /**
   * Bereich A für BoxOccluders bei einem Betrachter im Fahrzeug: das achsparallele Rechteck um
   * alle Blickpunkte. Sind sie noch nicht gerechnet, das Rechteck um alles, was sie erreichen
   * können (Vorhalt, Punkte c, Kamera). Beides enthält jeden echten Blickpunkt.
   */
  private seatRegion(viewer: number): void {
    const boxes = this.boxes;
    const base = viewer * VIEWPOINTS;
    let minX: number;
    let maxX: number;
    let minY: number;
    let maxY: number;
    let minZ: number;
    let maxZ: number;
    if (
      this.viewDone[viewer] === this.viewRev[viewer] &&
      this.cameraDone[viewer] === this.lookRev[viewer]
    ) {
      minX = maxX = this.viewX[base]!;
      minY = maxY = this.viewY[base]!;
      minZ = maxZ = this.viewZ[base]!;
      for (let index = 1; index < VIEWPOINTS; index++) {
        const x = this.viewX[base + index]!;
        const y = this.viewY[base + index]!;
        const z = this.viewZ[base + index]!;
        if (x < minX) minX = x;
        if (x > maxX) maxX = x;
        if (y < minY) minY = y;
        if (y > maxY) maxY = y;
        if (z < minZ) minZ = z;
        if (z > maxZ) maxZ = z;
      }
    } else {
      const reach = VEHICLE_REACH + CHASE.back;
      const x = this.viewX[base]!;
      const z = this.viewZ[base]!;
      minX = x - reach;
      maxX = x + reach;
      minZ = z - reach;
      maxZ = z + reach;
      const head = this.viewY[base]!;
      const camera = this.pivotY[viewer]! + CHASE.up;
      minY = Math.min(head, this.pivotY[viewer]!);
      maxY = Math.max(head + ABOVE_HEIGHT, camera);
    }
    boxes.aCount = 4;
    boxes.aX[0] = minX;
    boxes.aZ[0] = minZ;
    boxes.aX[1] = maxX;
    boxes.aZ[1] = minZ;
    boxes.aX[2] = maxX;
    boxes.aZ[2] = maxZ;
    boxes.aX[3] = minX;
    boxes.aZ[3] = maxZ;
    boxes.aMinY = minY;
    boxes.aMaxY = maxY;
  }

  /**
   * Verlängerung der Front eines Fahrzeug-Ziels (8.2 Punkt 3): um die Strecke für 150 ms in
   * Fahrtrichtung, begrenzt von der ersten Wand. Ein Cast, Ergebnis in sideTravel[ziel × 4] mit
   * Vorzeichen (rückwärts negativ).
   */
  private placeFront(target: number): void {
    const base = target * 4;
    const extend = this.refExtend[target]!;
    let allowed = 0;
    if (extend !== 0) {
      const half = halfOf(this.refModel[target]!);
      const sign = extend > 0 ? 1 : -1;
      this.rotate(target, 0, half.y, 0);
      const cx = this.refX[target]! + this.turned[0]!;
      const cy = this.refY[target]! + this.turned[1]!;
      const cz = this.refZ[target]! + this.turned[2]!;
      this.rotate(target, 0, 0, sign);
      const reach = half.z + Math.abs(extend);
      const travel = this.push(
        cx,
        cy,
        cz,
        this.turned[0]!,
        this.turned[1]!,
        this.turned[2]!,
        reach,
        'solid',
      );
      allowed = sign * Math.max(0, Math.min(Math.abs(extend), travel - half.z));
    }
    this.sideTravel[base] = allowed;
    this.sideTravel[base + 1] = 0;
    this.sideTravel[base + 2] = 0;
    this.sideTravel[base + 3] = 0;
    this.sideDone[target] = this.targetRev[target]!;
  }

  /**
   * Punkte eines Fahrzeug-Ziels für dieses Paar: Dachmitte, Mitte, Front (verlängert) und von den
   * 8 Ecken des Quaders die äußersten quer zur Sichtlinie, oben und unten. Die vorderen Ecken sind
   * um die erlaubte Verlängerung nach vorn geschoben.
   */
  private pickCorners(viewer: number, target: number): void {
    const half = halfOf(this.refModel[target]!);
    const extend = this.sideTravel[target * 4]!;
    const tx = this.refX[target]!;
    const ty = this.refY[target]!;
    const tz = this.refZ[target]!;
    const dx = tx - this.viewX[viewer * VIEWPOINTS]!;
    const dz = tz - this.viewZ[viewer * VIEWPOINTS]!;
    const length = Math.sqrt(dx * dx + dz * dz);
    const sideX = length > MIN_RAY ? dz / length : 1;
    const sideZ = length > MIN_RAY ? -dx / length : 0;
    const points = this.vehiclePoints;
    const front = half.z + (extend > 0 ? extend : 0);
    const back = half.z + (extend < 0 ? -extend : 0);

    this.rotate(target, 0, 2 * half.y - SKIN, 0);
    this.storePoint(TargetPoint.Head, tx, ty, tz);
    this.rotate(target, 0, half.y, 0);
    this.storePoint(TargetPoint.Chest, tx, ty, tz);
    this.rotate(target, 0, half.y, extend < 0 ? -back : front);
    this.storePoint(TargetPoint.Feet, tx, ty, tz);

    for (let level = 0; level < 2; level++) {
      const y = level === 0 ? 2 * half.y - SKIN : SKIN;
      let most = -Infinity;
      let least = Infinity;
      for (let corner = 0; corner < 4; corner++) {
        const x = (corner & 1) === 0 ? -half.x : half.x;
        const z = (corner & 2) === 0 ? -back : front;
        this.rotate(target, x, y, z);
        const wx = tx + this.turned[0]!;
        const wy = ty + this.turned[1]!;
        const wz = tz + this.turned[2]!;
        const across = (wx - tx) * sideX + (wz - tz) * sideZ;
        const left = level === 0 ? TargetPoint.Left : TargetPoint.LeftLow;
        const right = level === 0 ? TargetPoint.Right : TargetPoint.RightLow;
        if (across > most) {
          most = across;
          points[left * 3] = wx;
          points[left * 3 + 1] = wy;
          points[left * 3 + 2] = wz;
        }
        if (across < least) {
          least = across;
          points[right * 3] = wx;
          points[right * 3 + 1] = wy;
          points[right * 3 + 2] = wz;
        }
      }
    }
    this.sidesReady = true;
  }

  private storePoint(point: number, tx: number, ty: number, tz: number): void {
    const at = point * 3;
    this.vehiclePoints[at] = tx + this.turned[0]!;
    this.vehiclePoints[at + 1] = ty + this.turned[1]!;
    this.vehiclePoints[at + 2] = tz + this.turned[2]!;
  }

  /** Quer zur Sichtlinie für die Schultern eines Insassen. */
  private pickAcross(viewer: number, target: number): void {
    const dx = this.refX[target]! - this.viewX[viewer * VIEWPOINTS]!;
    const dz = this.refZ[target]! - this.viewZ[viewer * VIEWPOINTS]!;
    const length = Math.sqrt(dx * dx + dz * dz);
    this.acrossX = length > MIN_RAY ? dz / length : 1;
    this.acrossZ = length > MIN_RAY ? -dx / length : 0;
    this.sidesReady = true;
  }

  /** Dreht (x, y, z) mit der Lage des Fahrzeug-Ziels in turned (v + 2w(q×v) + 2q×(q×v)). */
  private rotate(slot: number, x: number, y: number, z: number): void {
    const qx = this.refQx[slot]!;
    const qy = this.refQy[slot]!;
    const qz = this.refQz[slot]!;
    const qw = this.refQw[slot]!;
    const cx = qy * z - qz * y;
    const cy = qz * x - qx * z;
    const cz = qx * y - qy * x;
    const out = this.turned;
    out[0] = x + 2 * (qw * cx + qy * cz - qz * cy);
    out[1] = y + 2 * (qw * cy + qz * cx - qx * cz);
    out[2] = z + 2 * (qw * cz + qx * cy - qy * cx);
  }

  // ---------------------------------------------------------------------------------------------
  // Schritt 5: Was offen blieb
  // ---------------------------------------------------------------------------------------------

  /**
   * Ungeprüfte Paare (Prompt 8.2 Punkt 5): Sie behalten ihr Ergebnis höchstens staleTicks.
   * Danach gilt die Rückfallregel: bis zur Nahgrenze sichtbar, darüber nicht. Jeder Fall wird
   * gezählt. Der Betrachter kommt im nächsten Durchlauf mit genau diesen Paaren wieder dran.
   */
  private finish(tick: number): void {
    const fog = this.fog;
    const counters = this.counters;
    const before = counters.deferredPairs;
    for (let index = 0; index < this.candCount; index++) {
      if (this.candDone[index] === 1) continue;
      const pair = this.candPair[index]!;
      counters.deferredPairs++;
      this.pending[pair] = 1;
      this.incomplete[(pair / VIS_SLOTS) | 0] = 1;
      if (tick - this.checkedTick[pair]! > fog.staleTicks) {
        counters.fallbacks++;
        this.rows[pair] =
          this.candDistance[index]! <= fog.nearRange ? VisBit.Potential | VisBit.Fallback : 0;
        this.pairViewRev[pair] = 0;
        this.lastFree[pair] = 0;
      }
    }
    if (counters.deferredPairs !== before) {
      counters.overBudget++;
      if (this.lastAborted) counters.aborted++;
    }
  }
}

/** Nächster Zählerstand. 0 ist ausgespart: Es heißt bei einem Paar "kein gültiges Ergebnis". */
function nextRev(value: number): number {
  return value >= 0xffffffff ? 1 : value + 1;
}

/** Fahrtrichtung einer Lage in Protokoll-Einheiten (65536 = 360°, 0 = +z, wie yaw). */
function headingUnits(qx: number, qy: number, qz: number, qw: number): number {
  const rad = Math.atan2(2 * (qw * qy + qx * qz), 1 - 2 * (qx * qx + qy * qy));
  if (!Number.isFinite(rad)) return 0;
  const turns = rad / (2 * Math.PI);
  return Math.round((turns - Math.floor(turns)) * 65536) & 0xffff;
}

function distanceBucket(distance: number): number {
  return distance < DISTANCE_BUCKETS - 1 ? distance | 0 : DISTANCE_BUCKETS - 1;
}
