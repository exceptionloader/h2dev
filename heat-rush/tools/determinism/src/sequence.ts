/**
 * Feste Eingabefolge für den Determinismus-Test. Dieselbe Funktion läuft in Node und in jedem
 * Browser. Verglichen wird alle 100 Ticks ein Hash des Zustands. Ein Vergleich nur der
 * Endzustände "innerhalb einer Toleranz" taugt nicht: Kleine Abweichungen schaukeln sich über
 * viele Ticks auf, und zufällig gleiche Endwerte beweisen nichts.
 */
import { GRAYBOX_LEVEL } from '@heatrush/content';
import type { CharacterState } from '@heatrush/protocol';
import { SimWorld, type SimInput } from '@heatrush/sim';

export const HASH_INTERVAL = 100;

function xorshift(seedInit: number): () => number {
  let seed = seedInit;
  return () => {
    seed ^= seed << 13;
    seed ^= seed >>> 17;
    seed ^= seed << 5;
    return seed >>> 0;
  };
}

/** FNV-1a über die exakten float32-Bits des Zustands. */
function hashState(hash: number, state: CharacterState): number {
  const floats = new Float32Array([state.x, state.y, state.z, state.vx, state.vy, state.vz]);
  const bytes = new Uint8Array(floats.buffer);
  let result = hash;
  for (const byte of bytes) {
    result ^= byte;
    result = Math.imul(result, 0x01000193);
  }
  result ^= state.flags;
  return Math.imul(result, 0x01000193) >>> 0;
}

/** Simuliert mehrere Figuren mit fester Eingabefolge und liefert die Hash-Kette. */
export async function runSequence(ticks: number, figures = 8): Promise<string[]> {
  const world = await SimWorld.create(GRAYBOX_LEVEL);
  const next = xorshift(0x9e3779b9);
  const states: CharacterState[] = Array.from({ length: figures }, (_, i) => world.spawnState(i));
  const inputs: SimInput[] = states.map(() => ({ moveX: 0, moveZ: 0, yaw: 0, buttons: 0 }));
  const hashes: string[] = [];
  let hash = 0x811c9dc5;

  for (let tick = 1; tick <= ticks; tick++) {
    for (let i = 0; i < figures; i++) {
      // Im Mittel alle 20 Ticks eine neue Eingabe, damit die Figuren Strecke machen und kollidieren
      if (next() % 20 === 0) {
        inputs[i] = {
          moveX: (next() % 255) - 127,
          moveZ: (next() % 255) - 127,
          yaw: next() % 65536,
          buttons: next() % 4,
        };
      }
      let state = world.step(states[i]!, inputs[i]!);
      if (state.y < GRAYBOX_LEVEL.killY) state = world.spawnState(i);
      states[i] = state;
      hash = hashState(hash, state);
    }
    if (tick % HASH_INTERVAL === 0) hashes.push(hash.toString(16).padStart(8, '0'));
  }
  hashes.push(`rejected:${world.rejectedMoves}`);
  world.dispose();
  return hashes;
}
