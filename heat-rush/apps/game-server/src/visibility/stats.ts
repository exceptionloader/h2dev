import type { PassCounters } from './pass';
import { emptyVisStats, type VisStats } from './types';

/** So viele Durchläufe fasst ein Fenster. stats() wird alle 10 s geholt, das sind 300. */
export const DURATION_WINDOW = 1024;

/**
 * Sammelt die Kennzahlen der Durchläufe bis zum nächsten Abholen: Zähler als Differenz zum
 * letzten Stand, Dauern in einem festen Fenster. Im Tick wird nur in vorhandene Felder
 * geschrieben, sortiert wird erst beim Abholen (zwischen zwei Ticks).
 */
export class StatsWindow {
  private readonly durations = new Float32Array(DURATION_WINDOW);
  private durationCount = 0;
  private pending = emptyVisStats();
  private readonly seen: PassCounters = emptyPassCounters();

  /**
   * Übernimmt den laufenden Stand der Zähler eines Durchlaufs. budgetExceeded bekommt die
   * verschobenen Paare (PassCounters.deferredPairs), nicht die Zahl der Durchläufe.
   */
  absorb(counters: PassCounters): void {
    const { pending, seen } = this;
    pending.passes += counters.passes - seen.passes;
    pending.rays += counters.rays - seen.rays;
    pending.budgetExceeded += counters.deferredPairs - seen.deferredPairs;
    pending.fallbacks += counters.fallbacks - seen.fallbacks;
    pending.invalidPairs += counters.invalidPairs - seen.invalidPairs;
    copyPassCounters(seen, counters);
  }

  /** Die Zähler beginnen wieder bei null (ein neuer Worker zählt von vorn). */
  rebase(): void {
    resetPassCounters(this.seen);
  }

  /** Dauer eines Durchlaufs in Millisekunden. Ist das Fenster voll, fällt die älteste heraus. */
  duration(ms: number): void {
    this.durations[this.durationCount % DURATION_WINDOW] = ms;
    this.durationCount++;
  }

  restart(): void {
    this.pending.workerRestarts++;
  }

  /** Kennzahlen seit dem letzten Aufruf. Danach beginnt die Zählung neu. */
  drain(): VisStats {
    const stats = this.pending;
    const count = Math.min(this.durationCount, DURATION_WINDOW);
    if (count > 0) {
      const sorted = this.durations.slice(0, count).sort();
      stats.durationP50Ms = sorted[percentileIndex(count, 0.5)]!;
      stats.durationP99Ms = sorted[percentileIndex(count, 0.99)]!;
    }
    this.pending = emptyVisStats();
    this.durationCount = 0;
    return stats;
  }
}

function percentileIndex(count: number, share: number): number {
  return Math.max(0, Math.min(count - 1, Math.ceil(count * share) - 1));
}

/** Zähler eines Durchlaufs, alle bei null. */
export function emptyPassCounters(): PassCounters {
  return {
    passes: 0,
    rays: 0,
    deferredPairs: 0,
    overBudget: 0,
    aborted: 0,
    fallbacks: 0,
    invalidPairs: 0,
  };
}

/** Setzt alle Zähler auf null, ohne ein neues Objekt anzulegen. */
export function resetPassCounters(counters: PassCounters): void {
  copyPassCounters(counters, ZERO_COUNTERS);
}

/** Schreibt den Stand von from in to. */
export function copyPassCounters(to: PassCounters, from: Readonly<PassCounters>): void {
  to.passes = from.passes;
  to.rays = from.rays;
  to.deferredPairs = from.deferredPairs;
  to.overBudget = from.overBudget;
  to.aborted = from.aborted;
  to.fallbacks = from.fallbacks;
  to.invalidPairs = from.invalidPairs;
}

const ZERO_COUNTERS: Readonly<PassCounters> = Object.freeze(emptyPassCounters());
