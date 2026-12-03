import { TICK_MS } from '@heatrush/protocol';
import { describe, expect, it } from 'vitest';
import { startTickLoop, type TickLoopScheduler } from '../src/index';

/**
 * Nachbau der Ereignisschleife von Node mit einer Uhr, die der Test stellt. Eine Runde läuft in
 * derselben Reihenfolge wie in Node: fällige Zeitgeber, dann Netzwerkdaten lesen, dann
 * setImmediate.
 */
class FakeEventLoop implements TickLoopScheduler {
  time = 0;
  /** Was in welcher Reihenfolge passiert ist ("io" = hier würde Node wartende Sockets lesen). */
  readonly log: string[] = [];
  private timers: { at: number; run: () => void }[] = [];
  private immediates: (() => void)[] = [];

  now = (): number => this.time;

  later = (callback: () => void, delayMs: number): (() => void) => {
    const timer = { at: this.time + Math.max(0, delayMs), run: callback };
    this.timers.push(timer);
    return () => {
      this.timers = this.timers.filter((entry) => entry !== timer);
    };
  };

  afterIo = (callback: () => void): (() => void) => {
    this.immediates.push(callback);
    return () => {
      this.immediates = this.immediates.filter((entry) => entry !== callback);
    };
  };

  get pending(): number {
    return this.timers.length + this.immediates.length;
  }

  /** Eine Runde der Ereignisschleife zum aktuellen Zeitpunkt. */
  turn(): void {
    const due = this.timers.filter((timer) => timer.at <= this.time);
    this.timers = this.timers.filter((timer) => timer.at > this.time);
    for (const timer of due) timer.run();
    this.log.push('io');
    for (const immediate of this.immediates.splice(0)) immediate();
  }

  /** Lässt die Zeit um durationMs laufen und springt dabei von Zeitgeber zu Zeitgeber. */
  advance(durationMs: number): void {
    const end = this.time + durationMs;
    for (;;) {
      this.turn();
      if (this.immediates.length > 0) continue;
      const next = Math.min(...this.timers.map((timer) => timer.at));
      if (next > end) break;
      this.time = Math.max(this.time, next);
    }
    this.time = end;
  }

  /** Der Prozess steht: Die Zeit vergeht, aber nichts läuft. */
  stall(durationMs: number): void {
    this.time += durationMs;
  }
}

function setup(options: { tickCostMs?: () => number } = {}) {
  const loop = new FakeEventLoop();
  const slow: number[] = [];
  const skipped: number[] = [];
  let ticks = 0;
  const tickLoop = startTickLoop({
    tick: () => {
      ticks++;
      loop.log.push('tick');
      loop.time += options.tickCostMs?.() ?? 0;
    },
    onSlowTick: (durationMs) => slow.push(durationMs),
    onSkip: (behindMs) => skipped.push(behindMs),
    scheduler: loop,
  });
  return { loop, tickLoop, slow, skipped, ticks: () => ticks };
}

describe('Tick-Schleife', () => {
  it('simuliert 30 Ticks pro Sekunde und ist dabei nie im Rückstand', () => {
    const { loop, tickLoop, slow, skipped, ticks } = setup();
    expect(tickLoop.ticksBehind()).toBe(0);
    // Eine Millisekunde Luft, damit Rundungsfehler der Uhr den letzten Tick nicht verschieben.
    loop.advance(1001);
    expect(ticks()).toBe(30);
    loop.advance(9000);
    expect(ticks()).toBe(300);
    expect(tickLoop.ticksBehind()).toBe(0);
    expect(slow).toEqual([]);
    expect(skipped).toEqual([]);
  });

  it('meldet, wie viele Ticks nach der Uhr fällig, aber noch nicht simuliert sind', () => {
    const { loop, tickLoop } = setup();
    loop.advance(10 * TICK_MS + 1);
    expect(tickLoop.ticksBehind()).toBe(0);
    // Der nächste Tick ist in gut 32 ms fällig.
    loop.stall(TICK_MS - 2);
    expect(tickLoop.ticksBehind()).toBe(0);
    loop.stall(2);
    expect(tickLoop.ticksBehind()).toBe(1);
    loop.stall(TICK_MS);
    expect(tickLoop.ticksBehind()).toBe(2);
    loop.stall(12 * TICK_MS);
    expect(tickLoop.ticksBehind()).toBe(14);
  });

  it('holt nach einem Stillstand einen Tick pro Runde nach und lässt dazwischen das Netzwerk lesen', () => {
    const { loop, tickLoop, skipped, ticks } = setup();
    loop.advance(10 * TICK_MS + 1);
    expect(ticks()).toBe(10);
    loop.log.length = 0;

    loop.stall(450);
    const due = tickLoop.ticksBehind();
    expect(due).toBe(13);
    const backlog: number[] = [];
    while (tickLoop.ticksBehind() > 0) {
      loop.turn();
      backlog.push(tickLoop.ticksBehind());
    }
    expect(ticks()).toBe(10 + due);
    // Nie zwei Ticks hintereinander: Dazwischen kommt immer das Netzwerk an die Reihe. Sonst
    // verfielen Eingaben, die während des Stillstands pünktlich abgeschickt wurden.
    expect(loop.log.join(' ')).not.toContain('tick tick');
    expect(loop.log.filter((entry) => entry === 'tick')).toHaveLength(due);
    // Die erste Runde schafft zwei Ticks (einen vom Zeitgeber, einen nach dem Lesen des
    // Netzwerks), jede weitere einen.
    expect(backlog).toEqual(Array.from({ length: due - 1 }, (_, i) => due - 2 - i));
    expect(skipped).toEqual([]);

    // Danach läuft die Schleife wieder im Takt weiter.
    loop.advance(1000);
    expect(ticks()).toBe(10 + due + 30);
  });

  it('lässt nach mehr als einer Sekunde Stillstand Ticks aus und meldet das', () => {
    const { loop, tickLoop, skipped, ticks } = setup();
    loop.advance(10 * TICK_MS + 1);
    loop.stall(5000);
    expect(tickLoop.ticksBehind()).toBeGreaterThan(140);
    loop.turn();
    // Genau ein Tick, der Rest wird nicht nachgeholt: Fünf Sekunden im Zeitraffer wären für
    // die Spieler schlimmer als der Stillstand.
    expect(ticks()).toBe(11);
    expect(skipped).toHaveLength(1);
    expect(skipped[0]).toBeGreaterThan(4900);
    expect(tickLoop.ticksBehind()).toBe(0);
    loop.advance(1000);
    expect(ticks()).toBe(11 + 30);
    expect(skipped).toHaveLength(1);
  });

  it('holt genau eine Sekunde Rückstand noch vollständig nach', () => {
    const { loop, skipped, ticks } = setup();
    loop.advance(10 * TICK_MS + 1);
    loop.stall(990);
    loop.advance(100);
    expect(skipped).toEqual([]);
    // 10 vorher, rund 30 nachgeholt, 3 im Takt danach
    expect(ticks()).toBe(Math.floor((10 * TICK_MS + 1 + 990 + 100) / TICK_MS));
  });

  it('meldet Ticks, die länger als ihr Zeitfenster dauern, und holt danach auf', () => {
    let cost = 0;
    const { loop, tickLoop, slow, ticks } = setup({
      // Nur der nächste Tick ist langsam.
      tickCostMs: () => {
        const once = cost;
        cost = 0;
        return once;
      },
    });
    loop.advance(10 * TICK_MS + 1);
    loop.log.length = 0;
    loop.stall(TICK_MS - 1);
    cost = 210;
    loop.turn();
    expect(slow).toHaveLength(1);
    expect(slow[0]).toBeCloseTo(210, 6);
    // Während des langsamen Ticks sind sechs weitere fällig geworden. Den ersten davon hat
    // dieselbe Runde schon nachgeholt, nachdem das Netzwerk gelesen war.
    expect(ticks()).toBe(12);
    expect(loop.log).toEqual(['tick', 'io', 'tick']);
    expect(tickLoop.ticksBehind()).toBe(5);
    while (tickLoop.ticksBehind() > 0) loop.turn();
    expect(ticks()).toBe(17);
    expect(loop.log.join(' ')).not.toContain('tick tick');
    expect(slow).toHaveLength(1);
  });

  it('hört nach stop() auf, auch mitten im Aufholen', () => {
    const { loop, tickLoop, ticks } = setup();
    loop.advance(10 * TICK_MS + 1);
    loop.stall(300);
    loop.turn();
    loop.turn();
    const before = ticks();
    tickLoop.stop();
    expect(loop.pending).toBe(0);
    loop.advance(1000);
    expect(ticks()).toBe(before);
    expect(tickLoop.ticksBehind()).toBe(0);
  });
});
