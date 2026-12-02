/**
 * Feste Eingabefolge für den Determinismus-Test. Dieselbe Funktion läuft in Node und in jedem
 * Browser. Verglichen wird alle 100 Ticks ein Hash des Zustands. Ein Vergleich nur der
 * Endzustände "innerhalb einer Toleranz" taugt nicht: Kleine Abweichungen schaukeln sich über
 * viele Ticks auf, und zufällig gleiche Endwerte beweisen nichts.
 *
 * Seit M3 läuft die Folge zweimal: auf dem Graybox-Gelände und im Blockviertel, wo dabei Türen
 * auf- und zugehen. Türen sind schaltbare Verdecker der Simulation, und der Client sagt seine
 * Bewegung mit ihrem Zustand voraus: Auch das muss auf jeder Engine bitgleich sein.
 */
import { FOGTEST_LEVEL, GRAYBOX_LEVEL, type DoorDef, type LevelDef } from '@heatrush/content';
import type { CharacterState } from '@heatrush/protocol';
import { SimWorld, bodyOverlapsBox, type SimInput } from '@heatrush/sim';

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

/** Straße vor der Südtür des Hauses am Crew-Spawn im Blockviertel (packages/content, fogtest.ts). */
const DOOR_STREET = { x: -32, z: -55 };
/** So viele Türen in der Nähe des Startpunkts schalten während der Folge. */
const TOGGLED_DOORS = 6;
const TOGGLE_INTERVAL = 30;

interface Scene {
  level: LevelDef;
  /** Startzustand der Figur i. Ohne Angabe: der Spawn des Levels. */
  start?: (world: SimWorld, index: number) => CharacterState;
  /** Türen, die während der Folge schalten. */
  doors: readonly DoorDef[];
}

const vec = (tuple: readonly [number, number, number]): { x: number; y: number; z: number } => ({
  x: tuple[0],
  y: tuple[1],
  z: tuple[2],
});

/** Simuliert eine Szene und hängt ihre Hashes an. Liefert den laufenden Hash und die verworfenen Züge. */
async function runScene(
  scene: Scene,
  ticks: number,
  figures: number,
  next: () => number,
  hashStart: number,
  hashes: string[],
): Promise<{ hash: number; rejected: number }> {
  const world = await SimWorld.create(scene.level);
  const start = scene.start ?? ((sim: SimWorld, index: number) => sim.spawnState(index));
  const states: CharacterState[] = Array.from({ length: figures }, (_, i) => start(world, i));
  const inputs: SimInput[] = states.map(() => ({ moveX: 0, moveZ: 0, yaw: 0, buttons: 0 }));
  let hash = hashStart;

  for (let tick = 1; tick <= ticks; tick++) {
    if (scene.doors.length > 0 && tick % TOGGLE_INTERVAL === 0) {
      const door = scene.doors[next() % scene.doors.length]!;
      const close = !world.isOccluderActive(door.id);
      // Wie im Server (System objects): Eine Tür schließt nie auf eine Figur.
      const blocked =
        close &&
        states.some((state) => bodyOverlapsBox(state, vec(door.center), vec(door.halfExtents)));
      if (!blocked) world.setOccluder(door.id, close);
      // Der Zustand der Türen gehört zur Kette: Eine Abweichung fällt sofort auf.
      hash = Math.imul(hash ^ (world.isOccluderActive(door.id) ? door.id : 0), 0x01000193) >>> 0;
    }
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
      if (state.y < scene.level.killY) state = start(world, i);
      states[i] = state;
      hash = hashState(hash, state);
    }
    if (tick % HASH_INTERVAL === 0) hashes.push(hash.toString(16).padStart(8, '0'));
  }
  const rejected = world.rejectedMoves;
  world.dispose();
  return { hash, rejected };
}

/** Die Türen des Blockviertels, die dem Startpunkt am nächsten liegen. */
function nearestDoors(level: LevelDef): DoorDef[] {
  const distance = (door: DoorDef): number =>
    (door.center[0] - DOOR_STREET.x) * (door.center[0] - DOOR_STREET.x) +
    (door.center[2] - DOOR_STREET.z) * (door.center[2] - DOOR_STREET.z);
  return [...(level.doors ?? [])]
    .sort((a, b) => distance(a) - distance(b) || a.id - b.id)
    .slice(0, TOGGLED_DOORS);
}

/**
 * Simuliert mehrere Figuren mit fester Eingabefolge und liefert die Hash-Kette: erst das
 * Graybox-Gelände, dann das Blockviertel mit schaltenden Türen. Jede Szene läuft ticks lang.
 */
export async function runSequence(ticks: number, figures = 8): Promise<string[]> {
  const next = xorshift(0x9e3779b9);
  const hashes: string[] = [];
  const graybox = await runScene(
    { level: GRAYBOX_LEVEL, doors: [] },
    ticks,
    figures,
    next,
    0x811c9dc5,
    hashes,
  );
  const blocks = await runScene(
    {
      level: FOGTEST_LEVEL,
      // Alle Figuren stehen nebeneinander auf der Straße vor einer Tür: So treffen sie Türen.
      start: (_world, index) => ({
        x: DOOR_STREET.x - 3.15 + index * 0.9,
        y: 0.05,
        z: DOOR_STREET.z,
        vx: 0,
        vy: 0,
        vz: 0,
        flags: 0,
      }),
      doors: nearestDoors(FOGTEST_LEVEL),
    },
    ticks,
    figures,
    next,
    graybox.hash,
    hashes,
  );
  hashes.push(`rejected:${graybox.rejected + blocks.rejected}`);
  return hashes;
}
