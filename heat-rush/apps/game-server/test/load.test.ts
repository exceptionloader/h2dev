import { Button, TICK_MS } from '@heatrush/protocol';
import { ChaosRunner, type ChaosMemberDef } from '@heatrush/redteam';
import { describe, expect, it } from 'vitest';
import { copSpots, createChaosShard } from '../../../tools/redteam/src/chaos-server';
import { OpenVisibility } from '../src/index';
import { createMemoryLedgerQueue } from '../src/ledger/memory';
import type { Shard } from '../src/shard';
import { createHarness, SECRET } from './helpers';

/**
 * Systeme, die M4 dazubringt, mit dem Budget aus docs/design/M4.md 3.5: zusammen mit Schritt 0
 * (Ergebnisse des Ledgers) höchstens 0,5 ms im 99. Perzentil.
 */
const M4_SYSTEMS = [
  'round',
  'crime',
  'cameras',
  'heat',
  'dispatch',
  'loot',
  'extraction',
  'engagement',
  'bounty',
] as const;

/**
 * Misst pro Tick die Zeit der M4-Systeme und von Schritt 0. Die Messung umschließt die Methoden
 * der Instanzen: Der Shard ruft sie über world.systems und this.deliverLedger auf.
 */
function measureM4Systems(shard: Shard): { perTick: number[]; next(): void } {
  const perTick: number[] = [0];
  const timed = <A extends unknown[]>(run: (...args: A) => void) => {
    return (...args: A): void => {
      const startedAt = performance.now();
      run(...args);
      perTick[perTick.length - 1]! += performance.now() - startedAt;
    };
  };
  for (const name of M4_SYSTEMS) {
    const system = shard.world.system(name);
    const tick = system.tick?.bind(system);
    if (tick) system.tick = timed(tick);
  }
  // Schritt 0 ist eine private Methode des Shards: nur für diese Messung umschlossen.
  const step0 = shard as unknown as { deliverLedger: () => void };
  step0.deliverLedger = timed(step0.deliverLedger.bind(shard));
  return { perTick, next: () => perTick.push(0) };
}

function percentile(sorted: readonly number[], share: number): number {
  return sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * share))]!;
}

describe('Last', () => {
  it('simuliert 80 aktive Spieler mit allen Systemen deutlich schneller als das Tick-Budget', async () => {
    // Gemessen wird der Tick des Haupt-Threads. Die Sichtbarkeit rechnet in Produktion ein
    // eigener Worker (docs/design/M3.md 4.2), der Haupt-Thread wartet nie auf ihn. Deshalb
    // hier "jeder sieht jeden": Das ist zugleich der teuerste Fall für interest und Snapshots
    // (79 Figuren pro Betrachter). Die Rechenzeit des Durchlaufs selbst misst fog-load.test.ts.
    const h = await createHarness({ maxPlayers: 80, visibility: new OpenVisibility() });
    const conns = Array.from({ length: 80 }, (_, i) => h.join(`load-${i}`));
    // Ab hier zählt nur noch der Server: Die Verbindungen dekodieren nichts mehr (das wäre die
    // Arbeit von 80 Clients), und jede Eingabe bestätigt den Snapshot des Ticks davor.
    let sentBytes = 0;
    for (const conn of conns) {
      conn.send = (bytes) => {
        sentBytes += bytes.byteLength;
      };
    }
    let seed = 0x1234567;
    const next = (): number => {
      seed ^= seed << 13;
      seed ^= seed >>> 17;
      seed ^= seed << 5;
      return (seed >>> 0) / 0x100000000;
    };
    const yaws = conns.map(() => Math.floor(next() * 65536));

    const durations: number[] = [];
    for (let tick = 0; tick < 300; tick++) {
      conns.forEach((conn, i) => {
        // Alle zwei Sekunden die Richtung wechseln, damit die Figuren Hindernisse treffen
        if (tick % 60 === 0) yaws[i] = Math.floor(next() * 65536);
        h.input(conn, {
          ackTick: h.shard.currentTick,
          moveZ: 127,
          yaw: yaws[i]!,
          buttons: Button.Sprint | (tick % 45 === i % 45 ? Button.Jump : 0),
        });
      });
      h.clock.now += TICK_MS;
      const startedAt = performance.now();
      h.shard.tick();
      durations.push(performance.now() - startedAt);
    }
    durations.sort((a, b) => a - b);
    const average = durations.reduce((sum, value) => sum + value, 0) / durations.length;
    const p50 = durations[Math.floor(durations.length * 0.5)]!;
    const p99 = durations[Math.floor(durations.length * 0.99)]!;
    console.log(
      `80 Spieler: Tick im Mittel ${average.toFixed(2)} ms, Median ${p50.toFixed(2)} ms, 99. Perzentil ${p99.toFixed(2)} ms (Budget ${TICK_MS.toFixed(1)} ms)`,
    );

    expect(h.shard.playerCount).toBe(80);
    // Die Snapshots gingen wirklich raus: im Mittel mehr als der Kopf pro Client und Tick.
    expect(sentBytes / (300 * 80)).toBeGreaterThan(100);
    expect(h.telemetry.violations()).toHaveLength(0);
    expect(h.telemetry.count('audit_fail')).toBe(0);
    expect(h.sim.rejectedMoves).toBe(0);
    // Großzügige Grenze, damit der Test auch auf langsamen CI-Maschinen stabil bleibt.
    expect(average).toBeLessThan(TICK_MS / 2);
    h.dispose();
  });

  it('80 Bots mit Delikten, Beute und Extraction: p99 ≤ 20 ms, M4-Systeme zusammen ≤ 0,5 ms', async () => {
    // Erst ein Durchgang zum Aufwärmen: Ohne ihn misst das 99. Perzentil der M4-Systeme vor allem
    // den JIT (erste Aufrufe seltener Pfade, Neuübersetzungen; gemessen 0,5 bis 0,8 ms statt
    // 0,15 bis 0,2 ms im zweiten Durchgang). Ein Shard läuft stundenlang, zählen soll der
    // eingeschwungene Zustand. Der Tick als Ganzes wird auch im ersten Durchgang geprüft.
    const warm = await chaosLoad(0x5eed, 1200);
    expect(warm.tickP99).toBeLessThanOrEqual(20);
    const run = await chaosLoad(0x10ad_4d34, 1800);
    console.log(
      `80 Bots mit Delikten: Tick Median ${run.tickP50.toFixed(2)} ms, 99. Perzentil ${run.tickP99.toFixed(2)} ms (Aufwärmen ${warm.tickP99.toFixed(2)} ms); M4-Systeme und Schritt 0 Median ${run.m4P50.toFixed(3)} ms, 99. Perzentil ${run.m4P99.toFixed(3)} ms (Aufwärmen ${warm.m4P99.toFixed(3)} ms); ${JSON.stringify(run.crimes)} ${JSON.stringify(run.cops)}`,
    );
    // Es ist wirklich etwas passiert: aufgebrochen, genommen, extrahiert, abgelegt, gebucht.
    expect(run.connected).toBeGreaterThanOrEqual(70);
    expect(run.crimes.opened).toBeGreaterThan(20);
    expect(run.crimes.takes).toBeGreaterThan(100);
    expect(run.crimes.extracted).toBeGreaterThan(2);
    expect(run.crimes.drops).toBeGreaterThan(3);
    expect(run.cops.seizes).toBeGreaterThan(10);
    expect(run.inPlay).toBeGreaterThan(0);
    expect(run.tickP99).toBeLessThanOrEqual(20);
    expect(run.m4P99).toBeLessThanOrEqual(0.5);
  }, 180_000);
});

interface ChaosLoad {
  tickP50: number;
  tickP99: number;
  m4P50: number;
  m4P99: number;
  connected: number;
  inPlay: number;
  crimes: ReturnType<ChaosRunner['crimeStats']>;
  cops: ReturnType<ChaosRunner['copStats']>;
}

/**
 * 64 Räuber und 16 Polizisten auf einer Kreuzung mit 40 Kassen (Zeitraffer-Inhalt aus
 * tools/redteam/src/chaos-server.ts), jeder sieht jeden, gebucht wird im MemoryLedger. Das ist
 * dichter als jede echte Runde: Alle 80 Figuren stehen in Sicht, und Delikte, Heat, Einsätze,
 * Beutesäcke und Extractions laufen gleichzeitig. Gemessen wird nur shard.tick(), nicht die Bots.
 */
async function chaosLoad(seed: number, ticks: number): Promise<ChaosLoad> {
  const { queue, ledger } = createMemoryLedgerQueue();
  const chaos = await createChaosShard({ ledger: queue, secret: SECRET, seed });
  const systems = measureM4Systems(chaos.shard);
  const members: ChaosMemberDef[] = Array.from({ length: 80 }, (_, i) => ({
    uid: `last-${i}`,
    side: i < 64 ? 'crew' : 'police',
  }));
  const runner = new ChaosRunner(chaos.host, {
    seed,
    members,
    extractChance: 0.6,
    surrenderChance: 0.1,
    copSpots: copSpots(),
  });
  runner.start();
  for (let i = 0; i < ticks; i++) {
    await runner.step();
    systems.next();
  }
  const connected = runner.connected();
  runner.close();
  // Die ersten Ticks (Anmeldung aller 80) zählen nicht.
  const skip = 60;
  const tickMs = chaos.tickMs.slice(skip).sort((a, b) => a - b);
  const m4Ms = systems.perTick.slice(skip, ticks).sort((a, b) => a - b);
  const result: ChaosLoad = {
    tickP50: percentile(tickMs, 0.5),
    tickP99: percentile(tickMs, 0.99),
    m4P50: percentile(m4Ms, 0.5),
    m4P99: percentile(m4Ms, 0.99),
    connected,
    inPlay: ledger.inPlayIds(chaos.shard.roundId).length,
    crimes: runner.crimeStats(),
    cops: runner.copStats(),
  };
  chaos.dispose();
  return result;
}
