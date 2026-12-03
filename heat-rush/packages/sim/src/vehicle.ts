import {
  Button,
  MOVE_AXIS_MAX,
  TICK_DT,
  VEHICLE_STATE_FLAG_MASK,
  VehicleStateFlag,
  type VehicleState,
} from '@heatrush/protocol';
import { WEATHER } from './env';
import { cosQ16 } from './trig';
import type { Vec3 } from './vec';
import type { SimInput } from './world';
import {
  VEHICLE_LIMITS,
  type BoxPart,
  type Obb,
  type VehicleDef,
  type VehicleInput,
  type VehicleModelId,
  type VehicleMods,
} from './vehicle-types';

/*
 * Arcade-Fahrzeugmodell (Prompt 8.4, docs/design/M5.md 3.1). Server und Client-Vorhersage rechnen
 * exakt diesen Code: nur + - * /, Math.sqrt und Math.fround, Winkel aus trig.ts. Rapier dient nur
 * für Strahlen und geschobene Quader gegen die statische Geometrie. Andere Fahrzeuge und Figuren
 * kennt die Funktion nicht: Kollisionen zwischen beweglichen Dingen rechnet nur der Server
 * (vehicle-collide.ts).
 *
 * Koordinaten wie bei den Figuren: +Y oben, Yaw 0 blickt nach +Z, +X ist rechts. Im Fahrzeug
 * gilt dasselbe lokal: +X rechts, +Y oben, +Z vorn. Die Lage (x, y, z) ist der Bodenpunkt, die
 * Mitte der Unterseite des Fahrzeug-Quaders (half). So braucht vehicleSpawn kein Modell, und ein
 * stehendes Fahrzeug hat y = Höhe des Bodens.
 */

const f = Math.fround;

/** Länge eines Teilschritts (Prompt Kapitel 10: 2 Teilschritte pro Tick, effektiv 60 Hz). */
const DT = TICK_DT / VEHICLE_LIMITS.substeps;
/** Q8: 256 = 100 %. */
const Q8 = 256;

/**
 * Schwerkraft für Fahrzeuge in m/s². Höher als die echte, damit Fahrzeuge nach Kuppen schnell
 * wieder greifen (Arcade). Figuren haben ihre eigene (MOVE.gravity).
 */
export const VEHICLE_GRAVITY = 14;

/** Abstand, den die Karosserie zu jeder Fläche hält (wie CONTROLLER.skin bei Figuren). */
const SKIN = 0.02;
/** Flachere Annäherungen als dieser Kosinus halten den Abstand nur näherungsweise. */
const MIN_APPROACH = 0.1;
const CAST_MARGIN = SKIN / MIN_APPROACH;
/** Höchstens so viele Abgleit-Schritte der Karosserie pro Teilschritt (Entwurf 3.1 Punkt 5). */
const MAX_SLIDES = 3;
/** Kürzere Restwege bleiben liegen. */
const MIN_TRAVEL = 1e-6;
/**
 * Mindestabstand, den Drehung und Endlage zu jeder Fläche halten. Aus einer Lage dichter an einer
 * Wand liefert das Schieben des Quaders ungenaue Normalen (die Geometrie rechnet in float32) und
 * verfehlt die Wand womöglich: Dann steckte die Karosserie im nächsten Teilschritt darin.
 */
const GAP = SKIN / 4;
/** Endlagen dichter als dies gelten als in Geometrie (Rundung auf float32 eingerechnet). */
const MOVE_GAP = 1e-4;
/** Hautabstand des um GAP vergrößerten Quaders: zusammen wieder SKIN. */
const SLIDE_SKIN = SKIN - GAP;

/**
 * Anteil des seitlichen Rutschens, den ein Reifen pro Teilschritt aufhebt (vor der Haftgrenze).
 * Unter 1, weil die vier Räder auch die Drehung bremsen: Mit vollem Ausgleich schwänge ein langes
 * Fahrzeug um die Hochachse über.
 */
const LAT_RESPONSE = 0.8;
/** Rollwiderstand und Motorbremse ohne Gas in m/s². */
const ROLL_DECEL = 1.2;
/** Darunter hält ein Fahrzeug ohne Gas fest (Feststellen am Hang). */
const HOLD_SPEED = 1;
/** Darunter wird aus Bremsen der Rückwärtsgang. */
const REVERSE_FROM = 0.5;
/** Rückwärts beschleunigt ein Fahrzeug mit diesem Anteil von accel. */
const REVERSE_ACCEL = 0.6;
/** Über die letzten Meter pro Sekunde vor dem Höchsttempo lässt der Antrieb nach. */
const TOP_FADE = 1;
/** Dämpfung der Drehung pro Sekunde (Luft, Reibung der Achsen). */
const ANGULAR_DAMPING = 0.8;
/** Steifigkeit des Anschlags am Ende des Federwegs, als Vielfaches der Feder. */
const BUMP_STIFFNESS = 6;
/** Beim Streifen an einer Wand geht dieser Anteil der Aufprall-Geschwindigkeit längs verloren. */
const WALL_FRICTION = 0.2;
/** Haftung je Untergrund aus RayHit.surface: hart, Straße, weich, Wasser. */
const SURFACE_GRIP = [1, 1, 0.7, 0.4] as const;
/** Höhe des Schwerpunkts als Anteil der Höhe der Karosserie (hull). */
const COM_IN_HULL = 0.5;

/** Treffer eines Strahls nach unten (Federung). surface: 0 hart, 1 Straße, 2 weich, 3 Wasser. */
export interface VehicleRayHit {
  distance: number;
  nx: number;
  ny: number;
  nz: number;
  surface: number;
}

/** Treffer eines geschobenen Quaders: Distanz bis zur Berührung und Normale der Fläche. */
export interface VehicleBoxHit {
  distance: number;
  nx: number;
  ny: number;
  nz: number;
}

/**
 * Was das Fahrzeugmodell von der Welt braucht: Strahlen und geschobene Quader gegen die statische
 * Geometrie (SimWorld erfüllt das). Ein Quader, der schon in Geometrie beginnt, meldet Distanz 0
 * mit der Normale genau gegen die Richtung (wie SimWorld.castBox).
 */
export interface VehicleQueries {
  raycast(
    ox: number,
    oy: number,
    oz: number,
    dx: number,
    dy: number,
    dz: number,
    maxDistance: number,
  ): VehicleRayHit | null;
  castBox(
    center: Vec3,
    half: Vec3,
    rot: { readonly x: number; readonly y: number; readonly z: number; readonly w: number },
    dx: number,
    dy: number,
    dz: number,
    maxDistance: number,
  ): VehicleBoxHit | null;
}

/** Zähler für Fehlerfälle. Sollten 0 bleiben (Telemetrie im Server, Determinismus-Test). */
export const vehicleCounters = {
  /** Teilschritte, in denen schon die Ausgangslage der Karosserie in Geometrie lag. */
  stuck: 0,
  /** Teilschritte, in denen eine Drehung in Geometrie geführt hätte und verworfen wurde. */
  rotationReverts: 0,
  /** Teilschritte, deren Endlage zu dicht an Geometrie lag und verworfen wurde. */
  moveReverts: 0,
};

// --- Modelle -------------------------------------------------------------------------------

interface ModelSpec {
  id: VehicleModelId;
  nameKey: VehicleDef['nameKey'];
  cls: VehicleDef['cls'];
  seats: number;
  length: number;
  width: number;
  height: number;
  mass: number;
  maxSpeed: number;
  reverseSpeed: number;
  accel: number;
  brake: number;
  drag: number;
  wheelRadius: number;
  /** Halbe Reifenbreite. */
  tire: number;
  /** Bodenfreiheit: Unterkante der Karosserie über dem Bodenpunkt. */
  clearance: number;
  /** Oberkante der Karosserie (Fensterlinie) als Anteil der Höhe. */
  beltline: number;
  /** Einfederung im Stand in Metern. */
  sag: number;
  suspRest: number;
  suspTravel: number;
  steerLow: number;
  steerHigh: number;
  steerRate: number;
  grip: number;
  handbrakeGrip: number;
  /** Höhe der Sitzfläche über dem Bodenpunkt. */
  seatHeight: number;
  /** Nur die vordere Sitzreihe (Lieferwagen vorn, Lkw, Sportwagen). */
  frontRowOnly?: boolean;
  /** Kabine nur über dem vorderen Teil (Lkw): Länge der Kabine in Metern. */
  cabLength?: number;
}

const v3 = (x: number, y: number, z: number): Vec3 => Object.freeze({ x, y, z });
const part = (center: Vec3, half: Vec3): BoxPart => Object.freeze({ center, half });

/**
 * Baut ein Modell aus wenigen Maßen. Alle abgeleiteten Zahlen entstehen mit + - * / und sqrt,
 * also auf jeder Engine gleich.
 */
function makeVehicle(spec: ModelSpec): VehicleDef {
  const hx = spec.width / 2;
  const hy = spec.height / 2;
  const hz = spec.length / 2;
  const r = spec.wheelRadius;
  // Achsen sitzen 18 % der Länge vor dem Bug und hinter dem Heck.
  const axle = hz - 0.18 * spec.length;
  // Aufhängung: Im Stand trägt jedes Rad ein Viertel, die Feder ist um sag zusammengedrückt.
  // Die Dämpfung liegt bei der Hälfte der kritischen.
  const suspStiff = (spec.mass * VEHICLE_GRAVITY) / (4 * spec.sag);
  const suspDamp = Math.sqrt(suspStiff * (spec.mass / 4));
  const mountY = r + spec.suspRest - spec.sag;
  const wheelX = hx - spec.tire;
  const wheels = Object.freeze([
    v3(-wheelX, mountY, axle),
    v3(wheelX, mountY, axle),
    v3(-wheelX, mountY, -axle),
    v3(wheelX, mountY, -axle),
  ] as const);

  const belt = spec.height * spec.beltline;
  // Die Karosserie ist etwas schmaler als die Räder: Von der Seite trifft man den Reifen.
  const hull = part(
    v3(0, (spec.clearance + belt) / 2, 0),
    v3(hx - 0.03, (belt - spec.clearance) / 2, hz),
  );
  const cabLength = spec.cabLength ?? spec.length * 0.5;
  const cabCenterZ = spec.cabLength === undefined ? -0.02 * spec.length : hz - cabLength / 2;
  const cabin = part(
    v3(0, (belt + spec.height) / 2, cabCenterZ),
    v3(hx * 0.86, (spec.height - belt) / 2, cabLength / 2),
  );

  const seatX = hx * 0.45;
  const frontZ = spec.cabLength === undefined ? 0.02 * spec.length : hz - cabLength * 0.55;
  const rearZ = -0.2 * spec.length;
  const seatPos: Vec3[] = [];
  const doorPos: Vec3[] = [];
  // Türpunkt: außen an der Seite neben dem Sitz, auf Hüfthöhe einer stehenden Figur, aber nie
  // über dem Dach.
  const doorY = Math.min(1.0, spec.height * 0.7);
  for (let seat = 0; seat < spec.seats; seat++) {
    const left = seat % 2 === 0;
    const z = seat < 2 || spec.frontRowOnly ? frontZ : rearZ;
    seatPos.push(v3(left ? -seatX : seatX, spec.seatHeight, z));
    doorPos.push(v3(left ? -(hx + 0.05) : hx + 0.05, doorY, z));
  }

  return Object.freeze({
    id: spec.id,
    nameKey: spec.nameKey,
    cls: spec.cls,
    seats: spec.seats,
    half: v3(hx, hy, hz),
    mass: spec.mass,
    maxSpeed: spec.maxSpeed,
    reverseSpeed: spec.reverseSpeed,
    accel: spec.accel,
    brake: spec.brake,
    drag: spec.drag,
    wheels,
    wheelRadius: r,
    suspRest: spec.suspRest,
    suspTravel: spec.suspTravel,
    suspStiff,
    suspDamp,
    steerLow: spec.steerLow,
    steerHigh: spec.steerHigh,
    steerRate: spec.steerRate,
    grip: spec.grip,
    handbrakeGrip: spec.handbrakeGrip,
    hull,
    cabin,
    seatPos: Object.freeze(seatPos),
    doorPos: Object.freeze(doorPos),
    health: 100,
  });
}

/** Gemeinsame Werte der Pkw. Jedes Modell überschreibt, was es unterscheidet. */
const CAR = {
  brake: 12,
  reverseSpeed: 8,
  drag: 0.0015,
  tire: 0.12,
  beltline: 0.62,
  sag: 0.08,
  suspRest: 0.3,
  suspTravel: 0.2,
  steerLow: 0.6,
  steerHigh: 0.12,
  steerRate: 2.5,
  handbrakeGrip: 0.35,
  seatHeight: 0.5,
} as const;

/**
 * Die Modelle aus docs/design/M5.md 3.1. Kein Modell fährt über 40 m/s (Vorhalt von 16 m in
 * 8.2), der Dienstwagen ist nicht schneller als die Limousine (Kapitel 6). Die Werte sind nicht
 * geheim: Ein veränderter Client verfälscht nur seine eigene Vorhersage.
 */
export const VEHICLES: Readonly<Record<VehicleModelId, VehicleDef>> = Object.freeze({
  1: makeVehicle({
    ...CAR,
    id: 1,
    nameKey: 'vehicle.compact',
    cls: 'civil',
    seats: 4,
    length: 3.9,
    width: 1.7,
    height: 1.5,
    mass: 1100,
    maxSpeed: 30,
    accel: 6,
    wheelRadius: 0.31,
    clearance: 0.28,
    grip: 11,
  }),
  2: makeVehicle({
    ...CAR,
    id: 2,
    nameKey: 'vehicle.sedan',
    cls: 'civil',
    seats: 4,
    length: 4.6,
    width: 1.8,
    height: 1.5,
    mass: 1400,
    maxSpeed: 34,
    accel: 7,
    wheelRadius: 0.33,
    clearance: 0.28,
    grip: 12,
  }),
  3: makeVehicle({
    ...CAR,
    id: 3,
    nameKey: 'vehicle.van',
    cls: 'civil',
    seats: 4,
    length: 5.2,
    width: 2.0,
    height: 2.2,
    mass: 2000,
    maxSpeed: 27,
    accel: 4.5,
    brake: 10,
    drag: 0.002,
    wheelRadius: 0.36,
    clearance: 0.32,
    beltline: 0.55,
    sag: 0.1,
    suspTravel: 0.22,
    steerLow: 0.55,
    steerHigh: 0.1,
    grip: 9.5,
    seatHeight: 0.85,
  }),
  4: makeVehicle({
    ...CAR,
    id: 4,
    nameKey: 'vehicle.sport',
    cls: 'civil',
    seats: 2,
    length: 4.3,
    width: 1.9,
    height: 1.2,
    mass: 1300,
    maxSpeed: 38,
    accel: 9,
    brake: 14,
    wheelRadius: 0.33,
    clearance: 0.24,
    beltline: 0.65,
    sag: 0.06,
    suspTravel: 0.16,
    steerHigh: 0.14,
    grip: 14,
    seatHeight: 0.4,
  }),
  5: makeVehicle({
    ...CAR,
    id: 5,
    nameKey: 'vehicle.patrol',
    cls: 'police',
    seats: 4,
    length: 4.8,
    width: 1.9,
    height: 1.5,
    mass: 1600,
    maxSpeed: 34,
    accel: 7,
    wheelRadius: 0.34,
    clearance: 0.28,
    grip: 12.5,
  }),
  6: makeVehicle({
    ...CAR,
    id: 6,
    nameKey: 'vehicle.truck',
    cls: 'npc',
    seats: 2,
    length: 7.5,
    width: 2.4,
    height: 3.0,
    mass: 6000,
    maxSpeed: 22,
    reverseSpeed: 5,
    accel: 3,
    brake: 7,
    drag: 0.0025,
    wheelRadius: 0.5,
    tire: 0.18,
    clearance: 0.45,
    beltline: 0.5,
    sag: 0.12,
    suspRest: 0.4,
    suspTravel: 0.3,
    steerLow: 0.5,
    steerHigh: 0.1,
    steerRate: 2,
    grip: 7,
    seatHeight: 1.3,
    frontRowOnly: true,
    cabLength: 2.0,
  }),
  7: makeVehicle({
    ...CAR,
    id: 7,
    nameKey: 'vehicle.barrier',
    cls: 'barrier',
    seats: 0,
    length: 4.8,
    width: 1.9,
    height: 1.5,
    mass: 6400,
    maxSpeed: 0,
    reverseSpeed: 0,
    accel: 0,
    wheelRadius: 0.34,
    clearance: 0.28,
    steerLow: 0,
    steerHigh: 0,
    steerRate: 0,
    grip: 12,
  }),
});

/** Ist der Wert eine gültige Modell-ID (1..7)? */
export function isVehicleModelId(value: unknown): value is VehicleModelId {
  return typeof value === 'number' && Number.isInteger(value) && value >= 1 && value <= 7;
}

// --- Eingabe und Abzüge ----------------------------------------------------------------------

function axis(value: number): number {
  if (!Number.isFinite(value)) return 0;
  const clamped =
    value > MOVE_AXIS_MAX ? MOVE_AXIS_MAX : value < -MOVE_AXIS_MAX ? -MOVE_AXIS_MAX : value;
  return clamped / MOVE_AXIS_MAX;
}

/**
 * Deutet einen Eingabe-Frame als Fahrer (Entwurf 2.2): moveZ ist Gas (positiv) oder Bremse und
 * Rückwärtsgang (negativ), moveX die Lenkung (positiv = rechts), Handbrake die Handbremse.
 * Ungültige Werte zählen als 0.
 */
export function vehicleInput(input: SimInput): VehicleInput {
  return {
    throttle: axis(input.moveZ),
    steer: axis(input.moveX),
    handbrake: (input.buttons & Button.Handbrake) !== 0,
  };
}

/** Eingabe ohne Fahrer, bei Wrack oder Verbindungsabbruch: Das Fahrzeug rollt aus. */
export const NEUTRAL_VEHICLE_INPUT: VehicleInput = Object.freeze({
  throttle: 0,
  steer: 0,
  handbrake: false,
});

/** Schaden in 4 Stufen (Entwurf 4.2): 0 heil (ab 60), 1 beschädigt (ab 30), 2 schwer, 3 Wrack. */
export function vehicleDamageStage(def: VehicleDef, health: number): 0 | 1 | 2 | 3 {
  if (!(health > 0)) return 3;
  const percent = (health * 100) / def.health;
  if (percent >= 60) return 0;
  if (percent >= 30) return 1;
  return 2;
}

/** Leistung (Q8) je Schadensstufe: beschädigt −15 %, schwer −35 %, Wrack ohne Antrieb. */
const DAMAGE_POWER = [256, 218, 166, 0] as const;
/** Höchsttempo (Q8) je Schadensstufe: schwer −25 %. */
const DAMAGE_SPEED = [256, 256, 192, 192] as const;
/** Höchsttempo (Q8) nach Zahl der platten Reifen: 85 %, 70 %, ab 3 50 %. */
const FLAT_SPEED = [256, 218, 179, 128, 128] as const;
function popcount4(bits: number): number {
  return (bits & 1) + ((bits >> 1) & 1) + ((bits >> 2) & 1) + ((bits >> 3) & 1);
}

/**
 * Abzüge für einen Tick (Entwurf 4.2): Schaden, platte Reifen, Regen. Alles Q8 (256 = 100 %).
 * Der Server rechnet sie aus seinem Zustand, der Client aus Self.Drive und Env.
 *
 * @param tires Bitmaske der platten Reifen (Bits 0..3)
 * @param rainQ8 Stärke des Regens 0..256 (rainQ8 aus env.ts, in Übergängen dazwischen)
 */
export function vehicleMods(
  def: VehicleDef,
  health: number,
  tires: number,
  rainQ8: number,
): VehicleMods {
  const stage = vehicleDamageStage(def, health);
  const flat = Number.isInteger(tires) ? tires & 0x0f : 0x0f;
  const tireSpeed = FLAT_SPEED[popcount4(flat)] ?? 128;
  const rain = Number.isFinite(rainQ8) ? Math.min(Q8, Math.max(0, Math.round(rainQ8))) : Q8;
  return {
    grip: Q8 - Math.floor((WEATHER.rainGripLoss * rain) / Q8),
    power: DAMAGE_POWER[stage],
    speed: Math.floor((DAMAGE_SPEED[stage] * tireSpeed) / Q8),
    flat,
  };
}

/** Ohne Schaden, Regen und platte Reifen. */
export const FULL_VEHICLE_MODS: VehicleMods = Object.freeze({
  grip: Q8,
  power: Q8,
  speed: Q8,
  flat: 0,
});

/** Q8-Wert aus mods: nur ganze Zahlen 0..256. Ein Fehler im Aufrufer macht nie schneller. */
function q8(value: number, invalid: number): number {
  if (!Number.isInteger(value)) return invalid;
  return value < 0 ? 0 : value > Q8 ? Q8 : value;
}

// --- Quaternionen und Hilfen (ohne Allokation) ---------------------------------------------

/** Ergebnis von rotate() und anderen Hilfen. Nur innerhalb einer Funktion gültig. */
const out3 = new Float64Array(3);

/** Dreht v mit der Einheits-Quaternion q: v + 2 q.xyz × (q.xyz × v + q.w v). */
function rotate(
  qx: number,
  qy: number,
  qz: number,
  qw: number,
  vx: number,
  vy: number,
  vz: number,
): void {
  const cx = qy * vz - qz * vy + qw * vx;
  const cy = qz * vx - qx * vz + qw * vy;
  const cz = qx * vy - qy * vx + qw * vz;
  out3[0] = vx + 2 * (qy * cz - qz * cy);
  out3[1] = vy + 2 * (qz * cx - qx * cz);
  out3[2] = vz + 2 * (qx * cy - qy * cx);
}

/** Lokaler Punkt eines Fahrzeugs in Weltkoordinaten. */
function toWorld(state: VehicleState, local: Vec3): Vec3 {
  rotate(state.qx, state.qy, state.qz, state.qw, local.x, local.y, local.z);
  return { x: state.x + out3[0]!, y: state.y + out3[1]!, z: state.z + out3[2]! };
}

/**
 * Quaternion für eine Drehung um +Y in Protokoll-Einheiten (65536 = 360°). Aus dem Kosinus des
 * ganzen Winkels mit sqrt, damit auch ungerade Winkel exakt bleiben. w ist nie negativ.
 */
export function yawQuaternion(yaw: number): { qx: number; qy: number; qz: number; qw: number } {
  const angle = (Number.isFinite(yaw) ? Math.round(yaw) : 0) & 0xffff;
  const cos = cosQ16(angle);
  const qw = Math.sqrt(Math.max(0, (1 + cos) / 2));
  const s = Math.sqrt(Math.max(0, (1 - cos) / 2));
  // Bis 180° ist der halbe Winkel im ersten Quadranten, darüber spiegelt das Vorzeichen.
  const qy = angle <= 32768 ? s : -s;
  return { qx: 0, qy, qz: 0, qw };
}

/**
 * Startzustand: Bodenpunkt pos, Blickrichtung yaw (Protokoll-Einheiten), steht, Räder frei.
 * Die Aufhängung findet ihre Ruhelage im ersten Teilschritt (die Federn sind so ausgelegt, dass
 * ein Fahrzeug auf ebenem Boden genau in der Ruhelage steht).
 */
export function vehicleSpawn(pos: Vec3, yaw: number): VehicleState {
  const q = yawQuaternion(yaw);
  return {
    x: f(pos.x),
    y: f(pos.y),
    z: f(pos.z),
    qx: 0,
    qy: f(q.qy),
    qz: 0,
    qw: f(q.qw),
    vx: 0,
    vy: 0,
    vz: 0,
    wx: 0,
    wy: 0,
    wz: 0,
    steer: 0,
    susp: [0, 0, 0, 0],
    flags: 0,
  };
}

/** Betrag der Geschwindigkeit in m/s. */
export function speedOf(state: VehicleState): number {
  return Math.sqrt(state.vx * state.vx + state.vy * state.vy + state.vz * state.vz);
}

/** Geschwindigkeit entlang der Fahrzeug-Längsachse (vorwärts positiv) in m/s. */
export function forwardSpeedOf(state: VehicleState): number {
  rotate(state.qx, state.qy, state.qz, state.qw, 0, 0, 1);
  return state.vx * out3[0]! + state.vy * out3[1]! + state.vz * out3[2]!;
}

/**
 * Prüft einen Zustand gegen die harten Grenzen (wie vehicleStateProblem im Protokoll, dazu die
 * Drehgeschwindigkeit). Der Server ersetzt ein ungültiges Ergebnis durch den letzten gültigen
 * Zustand (Entwurf 4.2).
 */
export function isValidVehicleState(state: VehicleState): boolean {
  // Ohne Hilfsfeld: Die Prüfung läuft pro Fahrzeug und Stoß mehrmals im Tick (4.11).
  // Number.isFinite ist für alles außer endlichen Zahlen false, auch für Strings und undefined.
  if (
    !Number.isFinite(state.x) ||
    !Number.isFinite(state.y) ||
    !Number.isFinite(state.z) ||
    !Number.isFinite(state.qx) ||
    !Number.isFinite(state.qy) ||
    !Number.isFinite(state.qz) ||
    !Number.isFinite(state.qw) ||
    !Number.isFinite(state.vx) ||
    !Number.isFinite(state.vy) ||
    !Number.isFinite(state.vz) ||
    !Number.isFinite(state.wx) ||
    !Number.isFinite(state.wy) ||
    !Number.isFinite(state.wz) ||
    !Number.isFinite(state.steer)
  ) {
    return false;
  }
  const susp = state.susp;
  if (!Array.isArray(susp) || susp.length !== 4) return false;
  for (let i = 0; i < 4; i++) {
    const value: unknown = susp[i];
    if (typeof value !== 'number' || !(value >= 0 && value <= 1)) return false;
  }
  const q = state.qx * state.qx + state.qy * state.qy + state.qz * state.qz + state.qw * state.qw;
  if (!(q >= 0.99 * 0.99 && q <= 1.01 * 1.01)) return false;
  const speedSq = state.vx * state.vx + state.vy * state.vy + state.vz * state.vz;
  if (speedSq > HARD_SPEED_SQ) return false;
  const spinSq = state.wx * state.wx + state.wy * state.wy + state.wz * state.wz;
  if (spinSq > MAX_ANGULAR_SQ) return false;
  if (!(state.steer >= -1 && state.steer <= 1)) return false;
  return Number.isInteger(state.flags) && (state.flags & FLAGS_OUTSIDE_MASK) === 0;
}

/** Einmal beim Laden statt bei jeder Prüfung: dieselben Werte, gleich gerechnet. */
const HARD_SPEED_SQ = VEHICLE_LIMITS.hardSpeed * VEHICLE_LIMITS.hardSpeed;
const MAX_ANGULAR_SQ = VEHICLE_LIMITS.maxAngular * VEHICLE_LIMITS.maxAngular;
const FLAGS_OUTSIDE_MASK = ~VEHICLE_STATE_FLAG_MASK;

const hashFloats = new Float32Array(18);
const hashBytes = new Uint8Array(hashFloats.buffer);

/** FNV-1a über die exakten float32-Bits aller 18 Werte und die Flags (Determinismus-Test). */
export function hashVehicleState(hash: number, state: VehicleState): number {
  hashFloats[0] = state.x;
  hashFloats[1] = state.y;
  hashFloats[2] = state.z;
  hashFloats[3] = state.qx;
  hashFloats[4] = state.qy;
  hashFloats[5] = state.qz;
  hashFloats[6] = state.qw;
  hashFloats[7] = state.vx;
  hashFloats[8] = state.vy;
  hashFloats[9] = state.vz;
  hashFloats[10] = state.wx;
  hashFloats[11] = state.wy;
  hashFloats[12] = state.wz;
  hashFloats[13] = state.steer;
  hashFloats[14] = state.susp[0];
  hashFloats[15] = state.susp[1];
  hashFloats[16] = state.susp[2];
  hashFloats[17] = state.susp[3];
  let result = hash;
  for (let i = 0; i < hashBytes.length; i++) {
    result ^= hashBytes[i]!;
    result = Math.imul(result, 0x01000193);
  }
  result ^= state.flags;
  return Math.imul(result, 0x01000193) >>> 0;
}

// --- Lage von Teilen ---------------------------------------------------------------------------

/** Quader des ganzen Fahrzeugs (half) in Weltkoordinaten. Für Kollisionen und Sichtbarkeit. */
export function vehicleObb(state: VehicleState, def: VehicleDef): Obb {
  return vehicleObbInto(state, def, {
    x: 0,
    y: 0,
    z: 0,
    hx: 0,
    hy: 0,
    hz: 0,
    qx: 0,
    qy: 0,
    qz: 0,
    qw: 1,
  });
}

/**
 * Wie vehicleObb, schreibt aber in out (gleiche Rechnung, also bitgleich). Für den Stoß im
 * Haufen: 256 Paare pro Tick ohne neue Objekte (docs/design/M5.md 4.11).
 */
export function vehicleObbInto(state: VehicleState, def: VehicleDef, out: Obb): Obb {
  rotate(state.qx, state.qy, state.qz, state.qw, 0, def.half.y, 0);
  out.x = state.x + out3[0]!;
  out.y = state.y + out3[1]!;
  out.z = state.z + out3[2]!;
  out.hx = def.half.x;
  out.hy = def.half.y;
  out.hz = def.half.z;
  out.qx = state.qx;
  out.qy = state.qy;
  out.qz = state.qz;
  out.qw = state.qw;
  return out;
}

function seatIndex(def: VehicleDef, list: readonly Vec3[], seat: number): Vec3 {
  const local = Number.isInteger(seat) ? list[seat] : undefined;
  if (!local) throw new Error(`Modell ${def.id} hat keinen Sitz ${seat}`);
  return local;
}

/**
 * Sitzpunkt (Hüfte auf der Sitzfläche) in Weltkoordinaten. Kopf und Brust eines Insassen liegen
 * SEATED.head und SEATED.chest darüber. Ein ungültiger Sitz ist ein Fehler im Aufrufer.
 */
export function seatPosition(state: VehicleState, def: VehicleDef, seat: number): Vec3 {
  return toWorld(state, seatIndex(def, def.seatPos, seat));
}

/** Höhen über dem Sitzpunkt (senkrecht in der Welt): Kopfmitte und Brust eines Insassen. */
export const SEATED = Object.freeze({ head: 0.62, chest: 0.35 });

/**
 * Türpunkt eines Sitzes außen an der Seite, auf Hüfthöhe einer stehenden Figur. Einsteigen
 * verlangt höchstens VEHICLE_ACT.doorRange bis hierher und freie Sicht vom Kopf (Entwurf 4.2).
 */
export function doorPosition(state: VehicleState, def: VehicleDef, seat: number): Vec3 {
  return toWorld(state, seatIndex(def, def.doorPos, seat));
}

/** Radmitte in Weltkoordinaten, mit der Einfederung aus dem Zustand. */
export function wheelPosition(state: VehicleState, def: VehicleDef, wheel: number): Vec3 {
  const mount = Number.isInteger(wheel) ? def.wheels[wheel as 0 | 1 | 2 | 3] : undefined;
  if (!mount) throw new Error(`Rad ${wheel} gibt es nicht`);
  const compression = (state.susp[wheel as 0 | 1 | 2 | 3] ?? 0) * def.suspTravel;
  return toWorld(state, { x: mount.x, y: mount.y - (def.suspRest - compression), z: mount.z });
}

/**
 * Halbe Breite eines Reifens: Die Räder schließen außen mit dem Fahrzeug-Quader ab (makeVehicle).
 */
export function tireHalfWidth(def: VehicleDef): number {
  return def.half.x - Math.abs(def.wheels[0].x);
}

// --- Simulation ------------------------------------------------------------------------------

/** Arbeitszustand eines Teilschritts. Liegt einmal im Modul: keine Allokation pro Schritt. */
const W = {
  // Bodenpunkt
  x: 0,
  y: 0,
  z: 0,
  qx: 0,
  qy: 0,
  qz: 0,
  qw: 1,
  vx: 0,
  vy: 0,
  vz: 0,
  wx: 0,
  wy: 0,
  wz: 0,
  steer: 0,
  susp: new Float64Array(4),
  flags: 0,
};

/** Wiederverwendete Argumente für castBox: Die Abfrage liest sie nur. */
const castCenter = { x: 0, y: 0, z: 0 };
const castHalf = { x: 0, y: 0, z: 0 };
const castRot = { x: 0, y: 0, z: 0, w: 1 };
/** castHalf vergrößert: für die Prüfung, ob eine Lage genug Abstand hält. */
const gapHalf = { x: 0, y: 0, z: 0 };
/** castHalf um GAP vergrößert: der Quader, der beim Abgleiten geschoben wird. */
const slideHalf = { x: 0, y: 0, z: 0 };

/** Berührdaten der Räder zwischen den beiden Durchgängen: Hebel, Punkt-Tempo, Normale, Haftung. */
const CONTACT_STRIDE = 10;
const contacts = new Float64Array(4 * CONTACT_STRIDE);

/** Basis des Fahrzeugs in Weltkoordinaten: rechts, oben, vorn. */
const basis = new Float64Array(9);

function updateBasis(): void {
  rotate(W.qx, W.qy, W.qz, W.qw, 1, 0, 0);
  basis[0] = out3[0]!;
  basis[1] = out3[1]!;
  basis[2] = out3[2]!;
  rotate(W.qx, W.qy, W.qz, W.qw, 0, 1, 0);
  basis[3] = out3[0]!;
  basis[4] = out3[1]!;
  basis[5] = out3[2]!;
  rotate(W.qx, W.qy, W.qz, W.qw, 0, 0, 1);
  basis[6] = out3[0]!;
  basis[7] = out3[1]!;
  basis[8] = out3[2]!;
}

/**
 * Simuliert genau einen Tick (2 Teilschritte zu 1/60 s, Prompt Kapitel 10) und liefert den neuen
 * Zustand. Der übergebene Zustand bleibt unverändert. Ablauf pro Teilschritt (Entwurf 3.1):
 * Lenkung, Federung aus vier Strahlen, Reifenkräfte bis zur Haftgrenze, Schwerkraft und
 * Luftwiderstand, Integration, Karosserie per castBox gegen die statische Geometrie, harte
 * Grenzen. Alle Zustandswerte laufen nach jedem Teilschritt durch Math.fround.
 *
 * Sichert zu: Tempo höchstens maxSpeed × mods.speed, solange ein Rad den Boden berührt, überall
 * höchstens VEHICLE_LIMITS.hardSpeed; Drehung höchstens maxAngular; die Karosserie gerät nie in
 * Geometrie (eine Drehung, die dorthin führte, wird verworfen). Steckt sie schon darin (Fehler des
 * Aufrufers), bleibt das Fahrzeug stehen und vehicleCounters.stuck zählt mit.
 *
 * SimWorld.stepVehicle ruft diese Funktion mit sich selbst als world auf.
 */
export function simulateVehicle(
  world: VehicleQueries,
  state: VehicleState,
  input: VehicleInput,
  def: VehicleDef,
  mods: VehicleMods,
): VehicleState {
  W.x = state.x;
  W.y = state.y;
  W.z = state.z;
  W.qx = state.qx;
  W.qy = state.qy;
  W.qz = state.qz;
  W.qw = state.qw;
  W.vx = state.vx;
  W.vy = state.vy;
  W.vz = state.vz;
  W.wx = state.wx;
  W.wy = state.wy;
  W.wz = state.wz;
  W.steer = state.steer;
  W.flags = state.flags;
  for (let i = 0; i < 4; i++) W.susp[i] = state.susp[i as 0 | 1 | 2 | 3];

  const throttle = clampUnit(input.throttle);
  const steerInput = clampUnit(input.steer);
  const handbrake = input.handbrake === true;
  const grip = q8(mods.grip, Q8) / Q8;
  const power = q8(mods.power, 0) / Q8;
  const speedScale = q8(mods.speed, Q8) / Q8;
  const flat = Number.isInteger(mods.flat) ? mods.flat & 0x0f : 0;

  for (let sub = 0; sub < VEHICLE_LIMITS.substeps; sub++) {
    substep(world, def, throttle, steerInput, handbrake, grip, power, speedScale, flat);
  }

  return {
    x: W.x,
    y: W.y,
    z: W.z,
    qx: W.qx,
    qy: W.qy,
    qz: W.qz,
    qw: W.qw,
    vx: W.vx,
    vy: W.vy,
    vz: W.vz,
    wx: W.wx,
    wy: W.wy,
    wz: W.wz,
    steer: W.steer,
    susp: [W.susp[0]!, W.susp[1]!, W.susp[2]!, W.susp[3]!],
    flags: W.flags,
  };
}

function clampUnit(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return value > 1 ? 1 : value < -1 ? -1 : value;
}

function sign(value: number): number {
  return value > 0 ? 1 : value < 0 ? -1 : 0;
}

/** Sinus und Kosinus kleiner Winkel (Lenkung, höchstens 0,6 rad) als Taylor-Reihe. */
function sinSmall(x: number): number {
  const x2 = x * x;
  return x * (1 - (x2 / 6) * (1 - (x2 / 20) * (1 - (x2 / 42) * (1 - x2 / 72))));
}

function cosSmall(x: number): number {
  const x2 = x * x;
  return 1 - (x2 / 2) * (1 - (x2 / 12) * (1 - (x2 / 30) * (1 - (x2 / 56) * (1 - x2 / 90))));
}

function substep(
  world: VehicleQueries,
  def: VehicleDef,
  throttle: number,
  steerInput: number,
  handbrake: boolean,
  gripScale: number,
  power: number,
  speedScale: number,
  flat: number,
): void {
  const mass = def.mass;
  const share = mass / 4;
  updateBasis();
  const rx = basis[0]!;
  const ry = basis[1]!;
  const rz = basis[2]!;
  const ux = basis[3]!;
  const uy = basis[4]!;
  const uz = basis[5]!;
  const fx = basis[6]!;
  const fy = basis[7]!;
  const fz = basis[8]!;

  // Schwerpunkt: über dem Bodenpunkt auf halber Höhe der Karosserie.
  const comY = def.hull.center.y + (COM_IN_HULL - 0.5) * 2 * def.hull.half.y;
  const cx = W.x + ux * comY;
  const cy = W.y + uy * comY;
  const cz = W.z + uz * comY;
  let vx = W.vx;
  let vy = W.vy;
  let vz = W.vz;
  let wx = W.wx;
  let wy = W.wy;
  let wz = W.wz;

  // (1) Lenkung: Zielwinkel sinkt mit dem Tempo von steerLow auf steerHigh. W.steer ist der
  // Anteil am größten Einschlag (steerLow), -1..1.
  const forwardSpeed = vx * fx + vy * fy + vz * fz;
  if (def.steerLow > 0) {
    const frac = def.maxSpeed > 0 ? Math.min(1, Math.abs(forwardSpeed) / def.maxSpeed) : 0;
    const limit = (def.steerLow + (def.steerHigh - def.steerLow) * frac) / def.steerLow;
    const target = steerInput * limit;
    const maxDelta = (def.steerRate / def.steerLow) * DT;
    const delta = target - W.steer;
    W.steer += delta > maxDelta ? maxDelta : delta < -maxDelta ? -maxDelta : delta;
    if (W.steer > 1) W.steer = 1;
    else if (W.steer < -1) W.steer = -1;
  } else {
    W.steer = 0;
  }
  const angle = W.steer * def.steerLow;
  const steerSin = sinSmall(angle);
  const steerCos = cosSmall(angle);

  // Kräfte und Drehmomente um den Schwerpunkt in Weltkoordinaten.
  let forceX = 0;
  let forceY = -VEHICLE_GRAVITY * mass;
  let forceZ = 0;
  let torqueX = 0;
  let torqueY = 0;
  let torqueZ = 0;
  let grounded = 0;
  let flags = handbrake ? VehicleStateFlag.Handbrake : 0;

  const vmaxForward = def.maxSpeed * speedScale;
  const vmaxReverse = def.reverseSpeed * speedScale;
  const rayLength = def.suspRest + def.wheelRadius;

  for (let i = 0; i < 4; i++) {
    const mount = def.wheels[i as 0 | 1 | 2 | 3];
    // (2) Federung: Strahl vom Aufhängungspunkt entlang der Fahrzeug-Unterseite nach unten.
    const mx = W.x + rx * mount.x + ux * mount.y + fx * mount.z;
    const my = W.y + ry * mount.x + uy * mount.y + fy * mount.z;
    const mz = W.z + rz * mount.x + uz * mount.y + fz * mount.z;
    const hit = world.raycast(mx, my, mz, -ux, -uy, -uz, rayLength);
    if (!hit) {
      W.susp[i] = 0;
      continue;
    }
    grounded++;
    flags |= 1 << i;
    let compression = def.suspRest - (hit.distance - def.wheelRadius);
    let bump = 0;
    if (compression > def.suspTravel) {
      bump = compression - def.suspTravel;
      compression = def.suspTravel;
    } else if (compression < 0) {
      compression = 0;
    }
    W.susp[i] = compression / def.suspTravel;

    // Berührpunkt, Hebel zum Schwerpunkt, Geschwindigkeit des Punktes (v + w × r)
    const lx = mx - ux * hit.distance - cx;
    const ly = my - uy * hit.distance - cy;
    const lz = mz - uz * hit.distance - cz;
    const pvx = vx + wy * lz - wz * ly;
    const pvy = vy + wz * lx - wx * lz;
    const pvz = vz + wx * ly - wy * lx;

    const closing = -(pvx * ux + pvy * uy + pvz * uz);
    let spring = def.suspStiff * (compression + BUMP_STIFFNESS * bump) + def.suspDamp * closing;
    if (spring < 0) spring = 0; // Eine Feder zieht nie.
    const sx = ux * spring;
    const sy = uy * spring;
    const sz = uz * spring;
    forceX += sx;
    forceY += sy;
    forceZ += sz;
    torqueX += ly * sz - lz * sy;
    torqueY += lz * sx - lx * sz;
    torqueZ += lx * sy - ly * sx;

    const c = i * CONTACT_STRIDE;
    contacts[c] = lx;
    contacts[c + 1] = ly;
    contacts[c + 2] = lz;
    contacts[c + 3] = pvx;
    contacts[c + 4] = pvy;
    contacts[c + 5] = pvz;
    contacts[c + 6] = hit.nx;
    contacts[c + 7] = hit.ny;
    contacts[c + 8] = hit.nz;
    contacts[c + 9] = SURFACE_GRIP[hit.surface] ?? 1;
  }

  // Beschleunigung aus Schwerkraft und Federn. Die Reifen halten ihr in der Berührebene stand,
  // soweit die Haftung reicht: Sonst rutschte ein stehendes Fahrzeug am Hang langsam weg.
  const extX = forceX / mass;
  const extY = forceY / mass;
  const extZ = forceZ / mass;

  for (let i = 0; i < 4; i++) {
    if ((flags & (1 << i)) === 0) continue;
    const c = i * CONTACT_STRIDE;
    const lx = contacts[c]!;
    const ly = contacts[c + 1]!;
    const lz = contacts[c + 2]!;
    const pvx = contacts[c + 3]!;
    const pvy = contacts[c + 4]!;
    const pvz = contacts[c + 5]!;
    const nx = contacts[c + 6]!;
    const ny = contacts[c + 7]!;
    const nz = contacts[c + 8]!;
    const surface = contacts[c + 9]!;

    // (3) Reifen: Richtung des Rades in der Berührebene, längs Antrieb und Bremse, quer
    // Seitenführung, zusammen höchstens bis zur Haftgrenze.
    let dx = fx;
    let dy = fy;
    let dz = fz;
    if (i < 2) {
      dx = rx * steerSin + fx * steerCos;
      dy = ry * steerSin + fy * steerCos;
      dz = rz * steerSin + fz * steerCos;
    }
    const along = dx * nx + dy * ny + dz * nz;
    dx -= nx * along;
    dy -= ny * along;
    dz -= nz * along;
    const dLength = Math.sqrt(dx * dx + dy * dy + dz * dz);
    if (dLength < 1e-6) continue;
    dx /= dLength;
    dy /= dLength;
    dz /= dLength;
    // Querrichtung: n × d, ein Einheitsvektor, weil n und d senkrecht stehen.
    const qx = ny * dz - nz * dy;
    const qy = nz * dx - nx * dz;
    const qz = nx * dy - ny * dx;

    const vLong = pvx * dx + pvy * dy + pvz * dz;
    const vLat = pvx * qx + pvy * qy + pvz * qz;
    const extLong = extX * dx + extY * dy + extZ * dz;
    const extLat = extX * qx + extY * qy + extZ * qz;

    const tireFlat = (flat & (1 << i)) !== 0 ? VEHICLE_LIMITS.flatGrip / Q8 : 1;
    const locked = handbrake && i >= 2;
    const limit =
      def.grip * gripScale * surface * tireFlat * (locked ? def.handbrakeGrip : 1) * share;

    const stopping = Math.abs(vLong) * (share / DT);
    // Feststellen: Längsbewegung und Hangabtrieb dieses Rades ganz aufheben, höchstens mit der
    // Bremskraft. Gilt für blockierte Hinterräder immer und sonst unter HOLD_SPEED ohne Eingabe.
    const hold = -share * (vLong / DT + extLong);
    const most = def.brake * share;
    let longForce: number;
    if (locked) {
      longForce = hold > most ? most : hold < -most ? -most : hold;
    } else if (throttle > 0) {
      if (forwardSpeed < -REVERSE_FROM) {
        longForce = -sign(vLong) * Math.min(def.brake * share * throttle, stopping);
      } else {
        const fade = Math.min(1, Math.max(0, (vmaxForward - forwardSpeed) / TOP_FADE));
        longForce = def.accel * power * share * throttle * fade;
      }
    } else if (throttle < 0) {
      if (forwardSpeed > REVERSE_FROM) {
        longForce = -sign(vLong) * Math.min(def.brake * share * -throttle, stopping);
      } else {
        const fade = Math.min(1, Math.max(0, (vmaxReverse + forwardSpeed) / TOP_FADE));
        longForce = def.accel * REVERSE_ACCEL * power * share * throttle * fade;
      }
    } else if (Math.abs(vLong) < HOLD_SPEED) {
      longForce = hold > most ? most : hold < -most ? -most : hold;
    } else {
      longForce = -sign(vLong) * Math.min(ROLL_DECEL * share, stopping);
    }
    let latForce = -share * ((vLat / DT) * LAT_RESPONSE + extLat);
    const total = Math.sqrt(longForce * longForce + latForce * latForce);
    if (total > limit) {
      const scale = limit / total;
      longForce *= scale;
      latForce *= scale;
    }
    const tx = dx * longForce + qx * latForce;
    const ty = dy * longForce + qy * latForce;
    const tz = dz * longForce + qz * latForce;
    forceX += tx;
    forceY += ty;
    forceZ += tz;
    // Reifenkräfte greifen auf Höhe des Schwerpunkts an (Hebel ohne Anteil entlang oben):
    // Kurven und Bremsen kippen das Fahrzeug nicht um (Arcade).
    const lUp = lx * ux + ly * uy + lz * uz;
    const ax = lx - ux * lUp;
    const ay = ly - uy * lUp;
    const az = lz - uz * lUp;
    torqueX += ay * tz - az * ty;
    torqueY += az * tx - ax * tz;
    torqueZ += ax * ty - ay * tx;
  }

  // (4) Integration: Tempo, Luftwiderstand, Drehung über den Trägheitstensor eines Quaders.
  vx += (forceX / mass) * DT;
  vy += (forceY / mass) * DT;
  vz += (forceZ / mass) * DT;
  const speed = Math.sqrt(vx * vx + vy * vy + vz * vz);
  const dragLoss = def.drag * speed * DT;
  if (dragLoss > 0) {
    const keep = dragLoss < 1 ? 1 - dragLoss : 0;
    vx *= keep;
    vy *= keep;
    vz *= keep;
  }

  // Drehmoment ins Fahrzeug: lokales Moment = (rechts, oben, vorn) · Moment.
  const tLocalX = torqueX * rx + torqueY * ry + torqueZ * rz;
  const tLocalY = torqueX * ux + torqueY * uy + torqueZ * uz;
  const tLocalZ = torqueX * fx + torqueY * fy + torqueZ * fz;
  const w2 = 4 * def.half.x * def.half.x;
  const h2 = 4 * def.half.y * def.half.y;
  const l2 = 4 * def.half.z * def.half.z;
  const ix = (mass / 12) * (h2 + l2);
  const iy = (mass / 12) * (w2 + l2);
  const iz = (mass / 12) * (w2 + h2);
  const alX = (tLocalX / ix) * DT;
  const alY = (tLocalY / iy) * DT;
  const alZ = (tLocalZ / iz) * DT;
  wx += rx * alX + ux * alY + fx * alZ;
  wy += ry * alX + uy * alY + fy * alZ;
  wz += rz * alX + uz * alY + fz * alZ;
  const damping = 1 - ANGULAR_DAMPING * DT;
  wx *= damping;
  wy *= damping;
  wz *= damping;
  const spin = Math.sqrt(wx * wx + wy * wy + wz * wz);
  if (spin > VEHICLE_LIMITS.maxAngular) {
    const scale = VEHICLE_LIMITS.maxAngular / spin;
    wx *= scale;
    wy *= scale;
    wz *= scale;
  }

  // (6, vorgezogen) Harte Grenzen für das Tempo. Danach kann die Kollision es nur senken.
  const cap = grounded > 0 ? Math.min(vmaxForward, HARD_SPEED_CAP) : HARD_SPEED_CAP;
  const current = Math.sqrt(vx * vx + vy * vy + vz * vz);
  if (current > cap) {
    const scale = cap / current;
    vx *= scale;
    vy *= scale;
    vz *= scale;
  }

  // Neue Lage: q' = q + dt/2 · (w, 0) ⊗ q, normiert.
  const hdt = DT / 2;
  let nqx = W.qx + hdt * (wx * W.qw + wy * W.qz - wz * W.qy);
  let nqy = W.qy + hdt * (wy * W.qw + wz * W.qx - wx * W.qz);
  let nqz = W.qz + hdt * (wz * W.qw + wx * W.qy - wy * W.qx);
  let nqw = W.qw + hdt * (-wx * W.qx - wy * W.qy - wz * W.qz);
  const qLength = Math.sqrt(nqx * nqx + nqy * nqy + nqz * nqz + nqw * nqw);
  nqx /= qLength;
  nqy /= qLength;
  nqz /= qLength;
  nqw /= qLength;

  // (5) Karosserie gegen die statische Geometrie. Der Quader reicht von der Bodenfreiheit bis
  // zum Dach. Die Drehung geschieht um den Schwerpunkt, danach wird verschoben. Geschoben wird
  // der um GAP vergrößerte Quader: Steckt er schon am Start in Geometrie, liegt die neue Lage zu
  // dicht an einer Fläche. So prüft dieselbe Abfrage die Drehung und liefert den ersten
  // Abgleit-Schritt (eine Abfrage weniger pro Teilschritt).
  const bottom = def.hull.center.y - def.hull.half.y;
  const boxCenterY = (bottom + 2 * def.half.y) / 2;
  castHalf.x = def.half.x;
  castHalf.y = def.half.y - bottom / 2;
  castHalf.z = def.half.z;
  slideHalf.x = castHalf.x + GAP;
  slideHalf.y = castHalf.y + GAP;
  slideHalf.z = castHalf.z + GAP;
  const offset = boxCenterY - comY;

  // Mitte des Quaders mit der neuen Drehung am alten Schwerpunkt.
  rotate(nqx, nqy, nqz, nqw, 0, offset, 0);
  let bx = cx + out3[0]!;
  let by = cy + out3[1]!;
  let bz = cz + out3[2]!;
  castRot.x = nqx;
  castRot.y = nqy;
  castRot.z = nqz;
  castRot.w = nqw;
  let remX = vx * DT;
  let remY = vy * DT;
  let remZ = vz * DT;
  const firstLength = Math.sqrt(remX * remX + remY * remY + remZ * remZ);
  // undefined: noch nicht abgefragt (dann fragt der erste Abgleit-Schritt selbst).
  let firstHit: VehicleBoxHit | null | undefined;
  let tooNear: boolean;
  if (firstLength >= MIN_TRAVEL) {
    const dirX = remX / firstLength;
    const dirY = remY / firstLength;
    const dirZ = remZ / firstLength;
    firstHit = slideCast(world, bx, by, bz, dirX, dirY, dirZ, firstLength + CAST_MARGIN);
    tooNear = firstHit !== null && startsInside(firstHit, dirX, dirY, dirZ);
  } else {
    tooNear = tooClose(world, bx, by, bz, GAP);
  }
  let inside = false;
  if (tooNear) {
    // Die Drehung führte in Geometrie oder zu dicht heran: alte Lage behalten, Drehung anhalten.
    vehicleCounters.rotationReverts++;
    nqx = W.qx;
    nqy = W.qy;
    nqz = W.qz;
    nqw = W.qw;
    wx = 0;
    wy = 0;
    wz = 0;
    rotate(nqx, nqy, nqz, nqw, 0, offset, 0);
    bx = cx + out3[0]!;
    by = cy + out3[1]!;
    bz = cz + out3[2]!;
    castRot.x = nqx;
    castRot.y = nqy;
    castRot.z = nqz;
    castRot.w = nqw;
    firstHit = undefined;
    // Steckt auch die alte Lage in Geometrie (Spawn in einer Wand, Fehler des Aufrufers), bleibt
    // das Fahrzeug stehen: Jede Richtung wäre ungeprüft und könnte durch die Wand führen.
    if (tooClose(world, bx, by, bz, MOVE_GAP)) inside = true;
  }

  const startX = bx;
  const startY = by;
  const startZ = bz;
  let blocked = false;
  if (inside) {
    vehicleCounters.stuck++;
    vx = 0;
    vy = 0;
    vz = 0;
    remX = 0;
    remY = 0;
    remZ = 0;
  }
  for (let slide = 0; slide < MAX_SLIDES; slide++) {
    const length = Math.sqrt(remX * remX + remY * remY + remZ * remZ);
    if (length < MIN_TRAVEL) break;
    const dirX = remX / length;
    const dirY = remY / length;
    const dirZ = remZ / length;
    const hit =
      slide === 0 && firstHit !== undefined
        ? firstHit
        : slideCast(world, bx, by, bz, dirX, dirY, dirZ, length + CAST_MARGIN);
    if (
      hit &&
      (!(hit.nx * hit.nx + hit.ny * hit.ny + hit.nz * hit.nz > 0.5) ||
        startsInside(hit, dirX, dirY, dirZ))
    ) {
      // Schon zu dicht am Start dieses Abgleit-Schritts (nach dem ersten nur durch Rundung) oder
      // ohne brauchbare Normale: hier anhalten, nichts mehr in diese Richtung.
      blocked = true;
      const forward = vx * dirX + vy * dirY + vz * dirZ;
      if (forward > 0) {
        vx -= dirX * forward;
        vy -= dirY * forward;
        vz -= dirZ * forward;
      }
      break;
    }
    const approach = hit ? -(dirX * hit.nx + dirY * hit.ny + dirZ * hit.nz) : 0;
    const allowed = hit ? hit.distance - SLIDE_SKIN / Math.max(approach, MIN_APPROACH) : Infinity;
    if (!hit || allowed >= length) {
      bx += remX;
      by += remY;
      bz += remZ;
      break;
    }
    blocked = true;
    const travel = Math.max(0, allowed);
    bx += dirX * travel;
    by += dirY * travel;
    bz += dirZ * travel;
    const left = length - travel;
    remX = dirX * left;
    remY = dirY * left;
    remZ = dirZ * left;
    // Kein Tempo mehr in die Fläche hinein, etwas Reibung entlang der Fläche.
    const into = vx * hit.nx + vy * hit.ny + vz * hit.nz;
    if (into < 0) {
      vx -= hit.nx * into;
      vy -= hit.ny * into;
      vz -= hit.nz * into;
      const tangent = Math.sqrt(vx * vx + vy * vy + vz * vz);
      if (tangent > 0) {
        const keep = Math.max(0, tangent + WALL_FRICTION * into) / tangent;
        vx *= keep;
        vy *= keep;
        vz *= keep;
      }
    }
    const remInto = remX * hit.nx + remY * hit.ny + remZ * hit.nz;
    if (remInto < 0) {
      remX -= hit.nx * remInto;
      remY -= hit.ny * remInto;
      remZ -= hit.nz * remInto;
    }
    // Abstand zur Fläche wiederherstellen: Flaches Entlangschrammen und Drehen zehren ihn auf.
    // Der Rückweg wird im nächsten Durchgang wie jede Bewegung geprüft.
    const gapAfter = (hit.distance - travel) * approach;
    if (gapAfter < SLIDE_SKIN) {
      const push = SLIDE_SKIN - Math.max(0, gapAfter);
      remX += hit.nx * push;
      remY += hit.ny * push;
      remZ += hit.nz * push;
    }
  }
  if (blocked && tooClose(world, bx, by, bz, MOVE_GAP)) {
    // Die Endlage hält den Abstand nicht (ungenaue Normale beim Abgleiten): Diesen Teilschritt
    // nicht verschieben. Die Ausgangslage hat die Drehprüfung bestanden.
    vehicleCounters.moveReverts++;
    bx = startX;
    by = startY;
    bz = startZ;
    vx = 0;
    vy = 0;
    vz = 0;
  }
  if (blocked) {
    // Ein Aufprall nimmt auch der Drehung Schwung.
    wx *= 0.7;
    wy *= 0.7;
    wz *= 0.7;
  }

  // Bodenpunkt aus der Mitte des Quaders.
  rotate(nqx, nqy, nqz, nqw, 0, boxCenterY, 0);
  W.x = f(bx - out3[0]!);
  W.y = f(by - out3[1]!);
  W.z = f(bz - out3[2]!);
  const finalLength = Math.sqrt(nqx * nqx + nqy * nqy + nqz * nqz + nqw * nqw);
  W.qx = f(nqx / finalLength);
  W.qy = f(nqy / finalLength);
  W.qz = f(nqz / finalLength);
  W.qw = f(nqw / finalLength);
  W.vx = f(vx);
  W.vy = f(vy);
  W.vz = f(vz);
  W.wx = f(wx);
  W.wy = f(wy);
  W.wz = f(wz);
  W.steer = f(W.steer);
  for (let i = 0; i < 4; i++) W.susp[i] = f(W.susp[i]!);
  W.flags = flags;
}

/**
 * Höchstes Tempo nach dem Runden auf float32: knapp unter der harten Grenze, damit ein Zustand
 * nach fround nie über VEHICLE_LIMITS.hardSpeed liegt.
 */
const HARD_SPEED_CAP = VEHICLE_LIMITS.hardSpeed - 1e-3;

/** Schiebt den vergrößerten Karosserie-Quader (slideHalf, castRot) von dieser Mitte aus. */
function slideCast(
  world: VehicleQueries,
  bx: number,
  by: number,
  bz: number,
  dirX: number,
  dirY: number,
  dirZ: number,
  maxDistance: number,
): VehicleBoxHit | null {
  castCenter.x = bx;
  castCenter.y = by;
  castCenter.z = bz;
  return world.castBox(castCenter, slideHalf, castRot, dirX, dirY, dirZ, maxDistance);
}

/**
 * Meldet castBox, dass der Quader schon am Start in Geometrie steckt? Dann ist die Distanz 0 und
 * die Normale zeigt genau gegen die Richtung (Vertrag von castBox in world.ts).
 */
function startsInside(hit: VehicleBoxHit, dirX: number, dirY: number, dirZ: number): boolean {
  return hit.distance <= 0 && hit.nx * dirX + hit.ny * dirY + hit.nz * dirZ < -0.999999;
}

/** Liegt der Karosserie-Quader (castRot) mit dieser Mitte näher als gap an Geometrie? */
function tooClose(world: VehicleQueries, bx: number, by: number, bz: number, gap: number): boolean {
  castCenter.x = bx;
  castCenter.y = by;
  castCenter.z = bz;
  gapHalf.x = castHalf.x + gap;
  gapHalf.y = castHalf.y + gap;
  gapHalf.z = castHalf.z + gap;
  // Ein geschobener Quader, der in Geometrie beginnt, meldet Distanz 0 (castBox in world.ts).
  const hit = world.castBox(castCenter, gapHalf, castRot, 0, -1, 0, gap);
  return hit !== null && hit.distance <= 0;
}

/**
 * Welcher Anteil (0..1) der geradlinigen Verschiebung (dx, dy, dz) der Karosserie frei ist, ohne
 * näher als den Hautabstand an statische Geometrie zu kommen. Für Verschiebungen außerhalb von
 * simulateVehicle (Trennen nach einem Stoß, pushOut): Auch dort schiebt nichts ein Fahrzeug
 * durch eine Wand. Steckt die Karosserie schon in Geometrie, ist nichts frei.
 */
export function bodyClearance(
  world: VehicleQueries,
  state: VehicleState,
  def: VehicleDef,
  dx: number,
  dy: number,
  dz: number,
): number {
  const length = Math.sqrt(dx * dx + dy * dy + dz * dz);
  if (!(length >= MIN_TRAVEL)) return length === 0 ? 1 : 0;
  const qLength = Math.sqrt(
    state.qx * state.qx + state.qy * state.qy + state.qz * state.qz + state.qw * state.qw,
  );
  if (!(qLength > 0.5)) return 0;
  castRot.x = state.qx / qLength;
  castRot.y = state.qy / qLength;
  castRot.z = state.qz / qLength;
  castRot.w = state.qw / qLength;
  const bottom = def.hull.center.y - def.hull.half.y;
  const boxCenterY = (bottom + 2 * def.half.y) / 2;
  castHalf.x = def.half.x;
  castHalf.y = def.half.y - bottom / 2;
  castHalf.z = def.half.z;
  rotate(castRot.x, castRot.y, castRot.z, castRot.w, 0, boxCenterY, 0);
  castCenter.x = state.x + out3[0]!;
  castCenter.y = state.y + out3[1]!;
  castCenter.z = state.z + out3[2]!;
  if (!Number.isFinite(castCenter.x + castCenter.y + castCenter.z)) return 0;
  const dirX = dx / length;
  const dirY = dy / length;
  const dirZ = dz / length;
  const hit = world.castBox(castCenter, castHalf, castRot, dirX, dirY, dirZ, length + CAST_MARGIN);
  if (!hit) return 1;
  const approach = -(dirX * hit.nx + dirY * hit.ny + dirZ * hit.nz);
  const allowed = hit.distance - SKIN / Math.max(approach, MIN_APPROACH);
  return allowed >= length ? 1 : allowed > 0 ? allowed / length : 0;
}
