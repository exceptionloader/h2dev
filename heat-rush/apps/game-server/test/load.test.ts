import { Button, TICK_MS } from '@heatrush/protocol';
import { describe, expect, it } from 'vitest';
import { OpenVisibility } from '../src/index';
import { createHarness } from './helpers';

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
});
