/*
 * NPCs der Welt (docs/design/M5.md 4.1, 4.4, 4.5): instanziierte NPC-Fahrzeuge und Passanten als
 * TypedArrays, ohne Objekt pro NPC und ohne Allokation im Tick. Besitzer sind traffic (Fahrzeuge)
 * und pedestrians (Passanten). Alle anderen lesen nur.
 *
 * Ein NPC ist ein Index. Wird er frei und neu vergeben, zählt generation hoch: Wer sich einen
 * Index merkt (interest, Zeugen), vergleicht die Generation und erkennt so einen neuen NPC.
 *
 * Feste Plätze (Schattenregel 4.4, Abschnitt 7 "NPC als Sonar"): Jedes Plan-Fahrzeug, jeder
 * Parkplatz und jeder Plan-Passant hat genau einen Platz (Basis seines Bereichs plus Plan-Index).
 * interest kennt NPCs nach Platz; welcher Platz ein NPC bekommt, hängt so nur vom Plan ab, nie
 * davon, in welcher Reihenfolge Störungen andere Plätze frei machten. Ein Gestörter, dessen
 * Plan-Platz der Plan neu belegen will, zieht in den Ausweich-Bereich (ein Platz je Schatten-Paar).
 */
import { NPC_SHADOW_PAIRS } from '../visibility/types';

/** Art eines Platzes im NpcStore. */
export const NpcKind = {
  Free: 0,
  Car: 1,
  Pedestrian: 2,
} as const;
export type NpcKind = (typeof NpcKind)[keyof typeof NpcKind];

/**
 * Zustand eines NPCs. Plan: folgt dem Fahrplan (reine Funktion aus Zeit und Startwert). Alle
 * anderen sind Störungen nach der Schattenregel (4.4): Sie haben immer einen Spieler als Ursache.
 */
export const NpcState = {
  Plan: 0,
  /** NPC-Fahrzeug, gestört (bremst, wird voll simuliert oder kehrt zum Plan zurück). */
  Disturbed: 1,
  /** Passant flieht (Zeuge). */
  Flee: 2,
  /** Passant weicht einem Fahrzeug aus. */
  Dodge: 3,
  /** Kehrt auf den Plan zurück. */
  Return: 4,
} as const;
export type NpcState = (typeof NpcState)[keyof typeof NpcState];

/** Obergrenzen (Kapitel 10, 4.4, 4.5): 120 fahrende, 80 geparkte NPC-Fahrzeuge, 200 Passanten. */
export const NPC_LIMITS = Object.freeze({
  drivingCars: 120,
  parkedCars: 80,
  pedestrians: 200,
});

/**
 * Bereiche im NpcStore: Plan-Fahrzeuge (traffic.planVehicles), Parkplätze (traffic.parkingSpots),
 * Plan-Passanten (ped.planPedestrians) und Ausweich-Plätze für verdrängte Gestörte (je Paar).
 * Die Größen sind die Obergrenzen der Pläne; mehr Plan-Einträge nimmt der Store nicht.
 */
export const NPC_REGIONS = Object.freeze({
  driving: Object.freeze({ base: 0, size: 480 }),
  parked: Object.freeze({ base: 480, size: 300 }),
  pedestrians: Object.freeze({ base: 780, size: 900 }),
  displaced: Object.freeze({ base: 1680, size: NPC_SHADOW_PAIRS }),
});
export const NPC_CAPACITY = NPC_REGIONS.displaced.base + NPC_REGIONS.displaced.size;

/** Bits in NpcStore.flags. */
export const NpcFlag = {
  /** Geparktes Fahrzeug (kostet keine Simulation). */
  Parked: 1,
  /** Passant wurde in dieser Runde bestohlen (4.6). */
  Picked: 2,
  /** Voll simuliert (Platz unter den 20 in vehicles). */
  Simulated: 4,
} as const;

export class NpcStore {
  readonly capacity = NPC_CAPACITY;
  readonly kind = new Uint8Array(NPC_CAPACITY);
  readonly generation = new Uint16Array(NPC_CAPACITY);
  readonly state = new Uint8Array(NPC_CAPACITY);
  readonly flags = new Uint8Array(NPC_CAPACITY);
  /** Lage in Metern und Richtung in rad (Fahrzeuge: Fahrtrichtung, Passanten: Blick). */
  readonly x = new Float32Array(NPC_CAPACITY);
  readonly y = new Float32Array(NPC_CAPACITY);
  readonly z = new Float32Array(NPC_CAPACITY);
  readonly yaw = new Float32Array(NPC_CAPACITY);
  /** Tempo in m/s längs der Richtung. */
  readonly speed = new Float32Array(NPC_CAPACITY);
  /** Lage laut Fahrplan (für gestörte NPCs: das Ziel der Schattenregel). */
  readonly planX = new Float32Array(NPC_CAPACITY);
  readonly planY = new Float32Array(NPC_CAPACITY);
  readonly planZ = new Float32Array(NPC_CAPACITY);
  readonly planYaw = new Float32Array(NPC_CAPACITY);
  /** Fahrzeuge: Modell 1..7. Passanten: Outfit 1..20. */
  readonly model = new Uint8Array(NPC_CAPACITY);
  /** Fahrzeuge: Lack 0..15. */
  readonly paint = new Uint8Array(NPC_CAPACITY);
  /** Index im Fahrplan des Besitzers (Kurs, Parkplatz), -1: keiner. */
  readonly plan = new Int32Array(NPC_CAPACITY).fill(-1);
  /** Tick, seit dem der Zustand gilt. */
  readonly since = new Int32Array(NPC_CAPACITY);
  /** Paar im Sichtbarkeits-Frame (0..NPC_SHADOW_PAIRS - 1) eines gestörten NPCs, -1: keins. */
  readonly shadowPair = new Int16Array(NPC_CAPACITY).fill(-1);
  /** Vehicle.id eines voll simulierten NPC-Fahrzeugs, 0: keins. */
  readonly vehicle = new Int32Array(NPC_CAPACITY);

  private readonly counts = new Int32Array(3);
  /** Kein freier Platz liegt unter diesem Index (alloc sucht erst ab hier). */
  private lowestFree = 0;

  /** Zahl der belegten Plätze dieser Art. */
  count(kind: NpcKind): number {
    return this.counts[kind]!;
  }

  /** Ist der Index ein lebender NPC (und nicht frei)? Falsch für Werte außerhalb. */
  isLive(index: number): boolean {
    return Number.isInteger(index) && index >= 0 && index < NPC_CAPACITY && this.kind[index] !== 0;
  }

  /**
   * Belegt den kleinsten freien Platz (Hilfen und Tests ohne Plan). Die Systeme mit Plan nehmen
   * allocAt mit ihrem festen Platz. Liefert -1, wenn kein Platz frei ist.
   */
  alloc(kind: typeof NpcKind.Car | typeof NpcKind.Pedestrian): number {
    for (let index = this.lowestFree; index < NPC_CAPACITY; index++) {
      if (this.kind[index] === NpcKind.Free) return this.allocAt(index, kind);
    }
    this.lowestFree = NPC_CAPACITY;
    return -1;
  }

  /**
   * Belegt genau diesen Platz. Liefert den Index oder -1, wenn er belegt oder ungültig ist. Alle
   * Felder stehen danach auf Grundwerten, die Generation ist neu.
   */
  allocAt(index: number, kind: typeof NpcKind.Car | typeof NpcKind.Pedestrian): number {
    if (!Number.isInteger(index) || index < 0 || index >= NPC_CAPACITY) return -1;
    if (this.kind[index] !== NpcKind.Free) return -1;
    if (index === this.lowestFree) this.lowestFree++;
    this.kind[index] = kind;
    this.generation[index] = (this.generation[index]! + 1) & 0xffff;
    this.state[index] = NpcState.Plan;
    this.flags[index] = 0;
    this.x[index] = 0;
    this.y[index] = 0;
    this.z[index] = 0;
    this.yaw[index] = 0;
    this.speed[index] = 0;
    this.planX[index] = 0;
    this.planY[index] = 0;
    this.planZ[index] = 0;
    this.planYaw[index] = 0;
    this.model[index] = 0;
    this.paint[index] = 0;
    this.plan[index] = -1;
    this.since[index] = 0;
    this.shadowPair[index] = -1;
    this.vehicle[index] = 0;
    this.counts[kind]!++;
    return index;
  }

  /**
   * Zieht einen lebenden NPC auf den freien Platz to (alle Felder, neue Generation dort) und gibt
   * from frei. Für interest ist das ein neuer NPC: Wer den alten hatte, bekommt Removed, den neuen
   * nur nach seinen eigenen Regeln. false, wenn from nicht lebt oder to belegt ist.
   */
  move(from: number, to: number): boolean {
    if (!this.isLive(from) || from === to) return false;
    const kind = this.kind[from] as typeof NpcKind.Car | typeof NpcKind.Pedestrian;
    if (this.allocAt(to, kind) < 0) return false;
    this.state[to] = this.state[from]!;
    this.flags[to] = this.flags[from]!;
    this.x[to] = this.x[from]!;
    this.y[to] = this.y[from]!;
    this.z[to] = this.z[from]!;
    this.yaw[to] = this.yaw[from]!;
    this.speed[to] = this.speed[from]!;
    this.planX[to] = this.planX[from]!;
    this.planY[to] = this.planY[from]!;
    this.planZ[to] = this.planZ[from]!;
    this.planYaw[to] = this.planYaw[from]!;
    this.model[to] = this.model[from]!;
    this.paint[to] = this.paint[from]!;
    this.plan[to] = this.plan[from]!;
    this.since[to] = this.since[from]!;
    this.shadowPair[to] = this.shadowPair[from]!;
    this.vehicle[to] = this.vehicle[from]!;
    this.shadowPair[from] = -1;
    this.vehicle[from] = 0;
    this.free(from);
    return true;
  }

  /** Gibt einen Platz frei. Ein freier Index wird ignoriert. */
  free(index: number): void {
    if (!this.isLive(index)) return;
    this.counts[this.kind[index]!]!--;
    this.kind[index] = NpcKind.Free;
    if (index < this.lowestFree) this.lowestFree = index;
  }
}
