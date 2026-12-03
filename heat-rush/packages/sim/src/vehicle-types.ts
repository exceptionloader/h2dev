import type { TextKey } from '@heatrush/content';
import type { VehicleState } from '@heatrush/protocol';
import type { Vec3 } from './vec';

/*
 * Typen und Grenzen des Fahrzeugmodells (docs/design/M5.md 3.1). Sie stehen getrennt von
 * vehicle.ts, damit Server, Client und Werkzeuge sie benutzen können, ohne das Modell selbst
 * zu laden. Den Zustand definiert das Protokoll (Self.Drive überträgt ihn vollständig).
 */

export type { VehicleState };

/** Modelle 1..7: Kompakt, Limousine, Lieferwagen, Sport, Streife, Lkw (nur NPC), Sperre. */
export type VehicleModelId = 1 | 2 | 3 | 4 | 5 | 6 | 7;

/** Wer ein Modell benutzen darf (4.2 Einsteigen). */
export type VehicleClass = 'civil' | 'police' | 'npc' | 'barrier';

/** Ein Teil der Karosserie als Quader im Fahrzeug (lokal: +X rechts, +Y oben, +Z vorn). */
export interface BoxPart {
  readonly center: Vec3;
  readonly half: Vec3;
}

/** Quaternion als Objekt (Rapier-Form). */
export interface Quat4 {
  readonly x: number;
  readonly y: number;
  readonly z: number;
  readonly w: number;
}

/** Gedrehter Quader in Weltkoordinaten: Mitte, halbe Kanten, Lage als Quaternion. */
export interface Obb {
  x: number;
  y: number;
  z: number;
  hx: number;
  hy: number;
  hz: number;
  qx: number;
  qy: number;
  qz: number;
  qw: number;
}

/** Ein Modell. Die Werte sind nicht geheim (die Werte als Diebesgut stehen nur im Server). */
export interface VehicleDef {
  readonly id: VehicleModelId;
  readonly nameKey: TextKey;
  readonly cls: VehicleClass;
  readonly seats: number;
  /** Halbe Kanten des ganzen Fahrzeugs (Kollision mit anderen Fahrzeugen, Sichtbarkeit). */
  readonly half: Vec3;
  /** kg */
  readonly mass: number;
  /** m/s vorwärts und rückwärts */
  readonly maxSpeed: number;
  readonly reverseSpeed: number;
  /** m/s² */
  readonly accel: number;
  readonly brake: number;
  /** Luftwiderstand (Anteil von v² in m/s² pro m²/s²) */
  readonly drag: number;
  /** Aufhängungspunkte vorn links, vorn rechts, hinten links, hinten rechts (lokal). */
  readonly wheels: readonly [Vec3, Vec3, Vec3, Vec3];
  readonly wheelRadius: number;
  readonly suspRest: number;
  readonly suspTravel: number;
  readonly suspStiff: number;
  readonly suspDamp: number;
  /** Größter Lenkwinkel (rad) bei Stillstand und bei Höchsttempo, Lenkgeschwindigkeit (rad/s). */
  readonly steerLow: number;
  readonly steerHigh: number;
  readonly steerRate: number;
  /** Seitenführung in m/s² bis zur Haftgrenze, Anteil an der Hinterachse mit Handbremse. */
  readonly grip: number;
  readonly handbrakeGrip: number;
  /** Karosserie (hält Schüsse auf) und Kabine (lässt Schüsse durch, Insassen sind treffbar). */
  readonly hull: BoxPart;
  readonly cabin: BoxPart;
  /** Sitzpunkte und Türpunkte je Sitz (lokal). */
  readonly seatPos: readonly Vec3[];
  readonly doorPos: readonly Vec3[];
  /** Volle Gesundheit (Self.Drive.health 0..100). */
  readonly health: number;
}

/** Eingabe des Fahrers, aus moveZ (Gas, Bremse), moveX (Lenkung) und der Taste Handbrake. */
export interface VehicleInput {
  /** -1..1 */
  throttle: number;
  /** -1..1, positiv = rechts */
  steer: number;
  handbrake: boolean;
}

/**
 * Abschläge in Q8 (256 = 100 %): Haftung (Regen, Untergrund kommt vom Strahl), Leistung und
 * Höchsttempo (Schaden, platte Reifen). flat ist die Bitmaske der platten Reifen.
 */
export interface VehicleMods {
  grip: number;
  power: number;
  speed: number;
  flat: number;
}

/**
 * Harte Grenzen (Prompt Kapitel 10): Tempo in m/s, Drehung in rad/s, Teilschritte pro Tick und
 * Haftung eines platten Reifens in Q8 (40 %). hardSpeed ist dieselbe Zahl wie VEHICLE_WIRE im
 * Protokoll: Mehr kann Self.Drive nicht tragen.
 */
export const VEHICLE_LIMITS = Object.freeze({
  hardSpeed: 45,
  maxAngular: 6,
  substeps: 2,
  flatGrip: 102,
});

/** Untergrund eines Treffers (RayHit.surface). */
export const Surface = Object.freeze({
  Hard: 0,
  Road: 1,
  Soft: 2,
  Water: 3,
} as const);
export type Surface = (typeof Surface)[keyof typeof Surface];
