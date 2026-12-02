/**
 * Zufall für den Bake: fester Startwert, überall dieselbe Folge. Der Bake muss bei jedem Lauf
 * und mit jeder Zahl von Workern dieselbe Datei liefern, Math.random scheidet deshalb aus.
 */

/** Mischt zwei Zahlen zu einem neuen Startwert (32 Bit). */
export function mixSeed(a: number, b: number): number {
  let h = (a ^ Math.imul(b + 0x9e3779b9, 0x85ebca6b)) >>> 0;
  h = Math.imul(h ^ (h >>> 16), 0x85ebca6b);
  h = Math.imul(h ^ (h >>> 13), 0xc2b2ae35);
  return (h ^ (h >>> 16)) >>> 0;
}

/** Kleiner Generator (mulberry32): schnell, gut genug zum Verteilen von Stichproben. */
export class Rng {
  private state: number;

  constructor(seed: number) {
    this.state = seed >>> 0;
  }

  reseed(seed: number): void {
    this.state = seed >>> 0;
  }

  /** Gleich verteilt in [0, 1). */
  next(): number {
    this.state = (this.state + 0x6d2b79f5) >>> 0;
    let t = this.state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  }

  /** Ganze Zahl in [0, bound). */
  below(bound: number): number {
    return Math.min(bound - 1, Math.floor(this.next() * bound));
  }
}
