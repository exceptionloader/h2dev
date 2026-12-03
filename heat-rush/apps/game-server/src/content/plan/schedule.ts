/**
 * Fahrpläne von Port Solano (docs/design/M5.md 4.4, 4.5): 480 Plan-Fahrzeuge, 900 Plan-Passanten
 * und die Belegung der 300 Parkplätze. NUR SERVERSEITIG.
 *
 * Die Lage eines Plan-NPCs ist eine reine Funktion aus Rundenzeit (Tick) und dem geheimen
 * Startwert planSeed (world.random beim Rundenstart). Sie hängt nie davon ab, wo Spieler sind: Das
 * ist die Grundlage der Schattenregel. Die Verteilung auf die Kurse steht fest (nur aus der Karte),
 * der Startwert verschiebt die Kurse in der Zeit und wählt Modell, Lack und Outfit.
 *
 * Abstand auf einem Kurs: Die Fahrzeuge eines Kurses folgen derselben Zeittabelle im festen
 * Zeitabstand headway. Der Vordermann ist also genau headway Ticks voraus. In headway Ticks liegt
 * höchstens ein Halt (Halte liegen weiter auseinander), der Abstand ist darum mindestens
 * minSpeed × (headway − Halt). Kurse untereinander kreuzen sich nie (lanes.ts).
 */
import { NPC_OUTFITS } from '@heatrush/content';
import { TICK_RATE } from '@heatrush/protocol';
import type { PlanPose } from '../../systems/api';
import { TURN_HALT_TICKS, circuitPose, type Circuit, type LaneGraph } from './lanes';
import type { DistrictId } from './map';

/** Zeitabstand zweier Plan-Fahrzeuge auf demselben Kurs (Ticks). */
export const VEHICLE_HEADWAY_TICKS = 90;
/** Zeitabstand zweier Plan-Passanten auf demselben Gehweg (Ticks). */
export const PEDESTRIAN_HEADWAY_TICKS = 60;
/** Mindestabstand der Mitten zweier Fahrzeuge auf demselben Kurs (Meter): Lkw 7,5 m plus Luft. */
export const VEHICLE_MIN_GAP = 12;

/** Gewicht eines Bezirks bei der Verteilung (je Meter Kurs). Index: DistrictId. */
const VEHICLE_WEIGHT: Readonly<Record<DistrictId, number>> = {
  1: 1.3,
  2: 1,
  3: 1.4,
  4: 0.9,
  5: 0.6,
  6: 1,
  7: 1,
};
const PEDESTRIAN_WEIGHT: Readonly<Record<DistrictId, number>> = {
  1: 1.5,
  2: 0.8,
  3: 2,
  4: 0.4,
  5: 0.6,
  6: 1,
  7: 1,
};
/** Der Kurs außen herum (Küstenstraße, Kais) zählt weniger: Dort ist wenig los. */
const OUTER_WEIGHT = 0.5;

/** Modelle des NPC-Verkehrs (1 Kleinwagen, 2 Limousine, 3 Transporter, 4 Sport, 6 Lkw). */
const TRAFFIC_MODELS: readonly number[] = [1, 2, 3, 4, 6];
/** Gewichte der Modelle je Bezirk, in der Reihenfolge von TRAFFIC_MODELS. Lkw vor allem am Hafen und im Eisenwerk. */
const MODEL_WEIGHTS: Readonly<Record<DistrictId, readonly number[]>> = {
  1: [25, 45, 10, 18, 2],
  2: [30, 25, 25, 5, 15],
  3: [30, 35, 10, 22, 3],
  4: [25, 20, 25, 5, 25],
  5: [15, 45, 10, 28, 2],
  6: [40, 30, 20, 7, 3],
  7: [30, 40, 20, 7, 3],
};
/** Geparkte Fahrzeuge: nur Modelle, die auch Spieler fahren können (1 bis 4). */
const PARKED_MODELS: readonly number[] = [1, 2, 3, 4];
const PARKED_WEIGHTS: readonly number[] = [35, 40, 15, 10];
export const PAINT_COUNT = 16;

/** Mischt zwei 32-Bit-Zahlen (fmix32 aus MurmurHash3). Kein Zufall: gleiche Eingabe, gleiche Zahl. */
export function mix32(a: number, b: number): number {
  let h = (a ^ Math.imul(b ^ 0x9e3779b9, 0x85ebca6b)) >>> 0;
  h ^= h >>> 16;
  h = Math.imul(h, 0x85ebca6b);
  h ^= h >>> 13;
  h = Math.imul(h, 0xc2b2ae35);
  h ^= h >>> 16;
  return h >>> 0;
}

function pickWeighted(values: readonly number[], weights: readonly number[], roll: number): number {
  let total = 0;
  for (const weight of weights) total += weight;
  let at = roll % total;
  for (let k = 0; k < values.length; k++) {
    at -= weights[k]!;
    if (at < 0) return values[k]!;
  }
  return values[values.length - 1]!;
}

/**
 * Verteilt total Plätze auf die Kurse nach Länge mal Gewicht, höchstens so viele, wie der
 * Mindestabstand auf einem Kurs zulässt. Größte Reste zuerst, bei Gleichstand der kleinere Index.
 */
export function allocate(
  circuits: readonly Circuit[],
  total: number,
  headway: number,
  weight: (circuit: Circuit) => number,
): Int32Array {
  const counts = new Int32Array(circuits.length);
  const capacity = circuits.map((c) => Math.floor(c.lapTicks / headway));
  let remaining = total;
  // Mehrere Durchgänge: Was ein voller Kurs nicht nimmt, geht an die anderen.
  for (let round = 0; round < 8 && remaining > 0; round++) {
    const open = circuits.filter((c) => counts[c.index]! < capacity[c.index]!);
    if (open.length === 0) break;
    const sum = open.reduce((acc, c) => acc + c.length * weight(c), 0);
    const shares = open.map((c) => ({
      c,
      exact: (remaining * c.length * weight(c)) / sum,
    }));
    let given = 0;
    for (const share of shares) {
      const room = capacity[share.c.index]! - counts[share.c.index]!;
      const add = Math.min(room, Math.floor(share.exact));
      counts[share.c.index]! += add;
      given += add;
    }
    remaining -= given;
    shares.sort(
      (a, b) =>
        b.exact - Math.floor(b.exact) - (a.exact - Math.floor(a.exact)) || a.c.index - b.c.index,
    );
    for (const share of shares) {
      if (remaining === 0) break;
      if (counts[share.c.index]! < capacity[share.c.index]!) {
        counts[share.c.index]!++;
        remaining--;
      }
    }
  }
  if (remaining > 0) throw new Error(`Die Kurse fassen ${remaining} Plätze zu wenig`);
  return counts;
}

/** Gemeinsamer Teil der Fahrpläne: Kurs und Zeitversatz je Plan-NPC. */
class CircuitSchedule {
  readonly count: number;
  /** Kurs je Plan-NPC. */
  readonly circuitOf: Int32Array;
  /** Zeitversatz je Plan-NPC (Ticks) auf seinem Kurs. */
  readonly offset: Float64Array;
  /** Plan-NPCs je Kurs. */
  readonly perCircuit: Int32Array;

  constructor(
    readonly circuits: readonly Circuit[],
    planSeed: number,
    total: number,
    headway: number,
    weight: (circuit: Circuit) => number,
    salt: number,
  ) {
    this.perCircuit = allocate(circuits, total, headway, weight);
    this.count = total;
    this.circuitOf = new Int32Array(total);
    this.offset = new Float64Array(total);
    let next = 0;
    for (const circuit of circuits) {
      const n = this.perCircuit[circuit.index]!;
      if (n === 0) continue;
      // Versatz des ganzen Kurses aus dem Startwert, die Fahrzeuge gleichmäßig dahinter.
      const phase = (mix32(planSeed ^ salt, circuit.index) / 0x1_0000_0000) * circuit.lapTicks;
      const spacing = circuit.lapTicks / n;
      for (let k = 0; k < n; k++) {
        this.circuitOf[next] = circuit.index;
        this.offset[next] = phase + k * spacing;
        next++;
      }
    }
  }

  /** Lage des Plan-NPCs index bei tick. false für einen unbekannten Index. */
  poseAt(index: number, tick: number, out: PlanPose): boolean {
    if (!Number.isInteger(index) || index < 0 || index >= this.count) return false;
    const circuit = this.circuits[this.circuitOf[index]!]!;
    circuitPose(circuit, tick + this.offset[index]!, out);
    return true;
  }

  /** Kurs des Plan-NPCs (für Tests und die Auswahl je Rasterzelle). */
  circuit(index: number): Circuit | undefined {
    if (!Number.isInteger(index) || index < 0 || index >= this.count) return undefined;
    return this.circuits[this.circuitOf[index]!];
  }
}

/**
 * Der Fahrplan des NPC-Verkehrs einer Runde: 480 Fahrzeuge auf den Fahrspur-Kursen, dazu Modell
 * und Lack für jedes Plan-Fahrzeug und jeden Parkplatz. Ohne Allokation in poseAt.
 */
export class TrafficPlan extends CircuitSchedule {
  readonly model: Uint8Array;
  readonly paint: Uint8Array;
  readonly parkedModel: Uint8Array;
  readonly parkedPaint: Uint8Array;

  constructor(graph: LaneGraph, planSeed: number, total: number, parkingSpots: number) {
    super(
      graph.circuits,
      planSeed >>> 0,
      total,
      VEHICLE_HEADWAY_TICKS,
      (c) => (c.outer ? OUTER_WEIGHT : VEHICLE_WEIGHT[c.district]),
      0x51a7,
    );
    const seed = planSeed >>> 0;
    this.model = new Uint8Array(total);
    this.paint = new Uint8Array(total);
    for (let index = 0; index < total; index++) {
      const district = graph.circuits[this.circuitOf[index]!]!.district;
      this.model[index] = pickWeighted(
        TRAFFIC_MODELS,
        MODEL_WEIGHTS[district],
        mix32(seed ^ 0x6d0d, index),
      );
      this.paint[index] = mix32(seed ^ 0x9a1e, index) % PAINT_COUNT;
    }
    // Parkplätze: Modell und Lack für die ganze Runde (4.4).
    this.parkedModel = new Uint8Array(parkingSpots);
    this.parkedPaint = new Uint8Array(parkingSpots);
    for (let spot = 0; spot < parkingSpots; spot++) {
      this.parkedModel[spot] = pickWeighted(
        PARKED_MODELS,
        PARKED_WEIGHTS,
        mix32(seed ^ 0x9a2c, spot),
      );
      this.parkedPaint[spot] = mix32(seed ^ 0x9a2d, spot) % PAINT_COUNT;
    }
  }
}

/** Der Fahrplan der Passanten einer Runde: 900 auf den Gehweg-Kursen, Outfit je Passant. */
export class PedestrianPlan extends CircuitSchedule {
  readonly outfit: Uint8Array;

  constructor(sidewalks: readonly Circuit[], planSeed: number, total: number) {
    super(
      sidewalks,
      planSeed >>> 0,
      total,
      PEDESTRIAN_HEADWAY_TICKS,
      (c) => (c.outer ? OUTER_WEIGHT : PEDESTRIAN_WEIGHT[c.district]),
      0x7ed5,
    );
    this.outfit = new Uint8Array(total);
    for (let index = 0; index < total; index++) {
      this.outfit[index] =
        NPC_OUTFITS[mix32((planSeed >>> 0) ^ 0x0f17, index) % NPC_OUTFITS.length]!;
    }
  }
}

/**
 * Kleinster Abstand zweier Fahrzeuge auf demselben Kurs, den der Fahrplan zusichert (Meter): In
 * headway Ticks liegt höchstens ein Halt.
 */
export function guaranteedGap(circuit: Circuit, headway = VEHICLE_HEADWAY_TICKS): number {
  return (circuit.minSpeed * (headway - TURN_HALT_TICKS)) / TICK_RATE;
}
