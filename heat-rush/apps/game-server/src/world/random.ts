import { randomFillSync } from 'node:crypto';

/**
 * Einzige erlaubte Zufallsquelle im Game-Server (world.random). Math.random ist verboten: Aus
 * beobachteten Werten lässt sich sein Zustand zurückrechnen, ein Cheat wüsste dann die nächste
 * Streuung im Voraus (Prompt 8.3).
 */
export interface RandomSource {
  /** Gleichverteilt in [0, 1), 53 Bit Auflösung. */
  next(): number;
  /** Ganze Zahl in [0, max). max muss eine positive ganze Zahl sein. */
  int(max: number): number;
}

const TWO_POW_21 = 0x200000;
const TWO_POW_53 = 2 ** 53;

function checkMax(max: number): void {
  if (!Number.isInteger(max) || max <= 0) throw new RangeError(`Ungültige Obergrenze ${max}`);
}

/** Zwei 32-Bit-Werte zu einer Zahl in [0, 1) mit 53 Bit. */
function toUnit(high: number, low: number): number {
  return ((high >>> 0) * TWO_POW_21 + ((low >>> 0) >>> 11)) / TWO_POW_53;
}

/**
 * Kryptografischer Zufall aus node:crypto. Für den Betrieb: Kein Client kann den nächsten Wert
 * aus früheren Schüssen erraten. Liest blockweise, damit ein Tick keinen Systemaufruf pro Wert
 * braucht.
 */
export class CryptoRandom implements RandomSource {
  private readonly buffer = new Uint32Array(1024);
  private index = this.buffer.length;

  next(): number {
    const high = this.word();
    return toUnit(high, this.word());
  }

  int(max: number): number {
    checkMax(max);
    return Math.floor(this.next() * max);
  }

  private word(): number {
    if (this.index >= this.buffer.length) {
      randomFillSync(this.buffer);
      this.index = 0;
    }
    return this.buffer[this.index++]!;
  }
}

/**
 * Deterministischer Zufall (sfc32) nur für Tests: Gleicher Startwert, gleiche Folge. Nie im
 * Betrieb benutzen, der Zustand ist aus wenigen Werten rekonstruierbar.
 */
export class SeededRandom implements RandomSource {
  private a: number;
  private b: number;
  private c: number;
  private d: number;

  constructor(seed: number) {
    this.a = 0x9e3779b9;
    this.b = 0x243f6a88;
    this.c = 0xb7e15162;
    this.d = seed >>> 0;
    // Anlaufen lassen, damit ähnliche Startwerte nicht ähnlich beginnen.
    for (let i = 0; i < 16; i++) this.word();
  }

  next(): number {
    const high = this.word();
    return toUnit(high, this.word());
  }

  int(max: number): number {
    checkMax(max);
    return Math.floor(this.next() * max);
  }

  private word(): number {
    const t = (((this.a + this.b) | 0) + this.d) | 0;
    this.d = (this.d + 1) | 0;
    this.a = this.b ^ (this.b >>> 9);
    this.b = (this.c + (this.c << 3)) | 0;
    this.c = (this.c << 21) | (this.c >>> 11);
    this.c = (this.c + t) | 0;
    return t >>> 0;
  }
}
