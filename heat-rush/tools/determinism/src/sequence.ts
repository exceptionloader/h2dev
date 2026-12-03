/**
 * Feste Eingabefolge für den Determinismus-Test. Dieselbe Funktion läuft in Node und in jedem
 * Browser. Verglichen wird alle 100 Ticks ein Hash des Zustands. Ein Vergleich nur der
 * Endzustände "innerhalb einer Toleranz" taugt nicht: Kleine Abweichungen schaukeln sich über
 * viele Ticks auf, und zufällig gleiche Endwerte beweisen nichts.
 *
 * Seit M3 läuft die Folge zweimal: auf dem Graybox-Gelände und im Blockviertel, wo dabei Türen
 * auf- und zugehen. Türen sind schaltbare Verdecker der Simulation, und der Client sagt seine
 * Bewegung mit ihrem Zustand voraus: Auch das muss auf jeder Engine bitgleich sein.
 *
 * Seit M5 folgt eine dritte Szene mit Fahrzeugen (stepVehicle, Stöße untereinander mit
 * collideVehicles). Der Client sagt sein Fahrzeug mit demselben Code voraus.
 */
import { FOGTEST_LEVEL, GRAYBOX_LEVEL, type DoorDef, type LevelDef } from '@heatrush/content';
import type { CharacterState, VehicleState } from '@heatrush/protocol';
import {
  FULL_VEHICLE_MODS,
  SimWorld,
  VEHICLES,
  VEHICLE_LIMITS,
  bodyOverlapsBox,
  collideVehicles,
  hashVehicleState,
  isValidVehicleState,
  vehicleCounters,
  vehicleInput,
  vehicleMods,
  vehicleSpawn,
  type SimInput,
  type VehicleInput,
  type VehicleModelId,
  type VehicleMods,
} from '@heatrush/sim';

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
 * Fahrzeuge auf dem Graybox-Gelände: je ein Modell 1..6 auf freier Fläche, dazu eine Sperre
 * (Modell 7) mitten im Weg. Einige mit Regen, Schaden und platten Reifen, damit jeder Zweig des
 * Modells vorkommt. Hinter der Lücke in der Westwand liegt der Abgrund (Respawn unter killY).
 */
const VEHICLE_STARTS: readonly {
  model: VehicleModelId;
  x: number;
  z: number;
  yaw: number;
  mods: VehicleMods;
}[] = [
  { model: 1, x: 30, z: -20, yaw: 0, mods: FULL_VEHICLE_MODS },
  { model: 2, x: 40, z: -42, yaw: 16384, mods: vehicleMods(VEHICLES[2], 100, 0, 256) },
  { model: 3, x: -35, z: -35, yaw: 49152, mods: vehicleMods(VEHICLES[3], 45, 0b0001, 128) },
  { model: 4, x: -35, z: 0, yaw: 49152, mods: FULL_VEHICLE_MODS },
  { model: 5, x: 35, z: 35, yaw: 32768, mods: vehicleMods(VEHICLES[5], 20, 0b1001, 0) },
  { model: 6, x: -35, z: 40, yaw: 8192, mods: FULL_VEHICLE_MODS },
  { model: 7, x: 30, z: 0, yaw: 16384, mods: FULL_VEHICLE_MODS },
];

const startVehicle = (index: number): VehicleState => {
  const start = VEHICLE_STARTS[index]!;
  return vehicleSpawn({ x: start.x, y: 0, z: start.z }, start.yaw);
};

/** Neue Fahrer-Eingabe wie aus einem Eingabe-Frame (Achsen -127..127, Handbremse). */
function randomVehicleInput(next: () => number): VehicleInput {
  return vehicleInput({
    moveX: (next() % 255) - 127,
    // Meist Gas, damit die Fahrzeuge Strecke machen und sich treffen.
    moveZ: next() % 4 === 0 ? -(next() % 128) : next() % 128,
    yaw: 0,
    buttons: next() % 6 === 0 ? 128 : 0,
  });
}

/**
 * Simuliert die Fahrzeug-Szene. Pro Tick: jedes Fahrzeug (außer der Sperre) mit stepVehicle,
 * danach alle Paare mit collideVehicles wie im Server. Liefert den laufenden Hash und die
 * Teilschritte, in denen eine Karosserie schon in Geometrie steckte (vehicleCounters.stuck).
 */
async function runVehicleScene(
  ticks: number,
  next: () => number,
  hashStart: number,
  hashes: string[],
): Promise<{ hash: number; stuck: number }> {
  const world = await SimWorld.create(GRAYBOX_LEVEL);
  const stuckBefore = vehicleCounters.stuck;
  const states = VEHICLE_STARTS.map((_, index) => startVehicle(index));
  const inputs = states.map(() => randomVehicleInput(next));
  let hash = hashStart;
  for (let tick = 1; tick <= ticks; tick++) {
    for (let i = 0; i < states.length; i++) {
      const start = VEHICLE_STARTS[i]!;
      const def = VEHICLES[start.model];
      if (def.cls === 'barrier') continue;
      if (next() % 25 === 0) inputs[i] = randomVehicleInput(next);
      let state = world.stepVehicle(states[i]!, inputs[i]!, def, start.mods);
      if (!isValidVehicleState(state) || state.y < GRAYBOX_LEVEL.killY) state = startVehicle(i);
      states[i] = state;
    }
    for (let i = 0; i < states.length; i++) {
      for (let j = i + 1; j < states.length; j++) {
        const defA = VEHICLES[VEHICLE_STARTS[i]!.model];
        const defB = VEHICLES[VEHICLE_STARTS[j]!.model];
        const hit = collideVehicles(states[i]!, defA, states[j]!, defB, { world });
        if (!hit) continue;
        states[i] = hit.a;
        states[j] = hit.b;
        hash = Math.imul(hash ^ Math.round(hit.impulse), 0x01000193) >>> 0;
      }
    }
    for (const state of states) hash = hashVehicleState(hash, state);
    if (tick % HASH_INTERVAL === 0) hashes.push(hash.toString(16).padStart(8, '0'));
  }
  world.dispose();
  return { hash, stuck: vehicleCounters.stuck - stuckBefore };
}

/** Zeitmessung eines Fahrzeug-Teilschritts (Bericht, kein Teil der Hash-Kette). */
export interface VehicleTiming {
  /**
   * Zeit eines Teilschritts in Mikrosekunden (mit Strahlen und geschobenen Quadern): Median aus
   * drei Durchgängen, damit eine Speicherbereinigung oder ein Nachbar auf der Maschine die Zahl
   * nicht verfälscht.
   */
  microsPerSubstep: number;
  /** Schnellster der drei Durchgänge. */
  bestMicrosPerSubstep: number;
  substeps: number;
}

/**
 * Misst stepVehicle auf dem Graybox-Gelände: sechs fahrende Modelle mit wechselnden Eingaben,
 * ohne Stöße und ohne Hashes. Vorher 300 Ticks zum Aufwärmen des JIT, dann drei Durchgänge mit
 * je ticks / 3 Ticks.
 */
export async function measureVehicleSubstep(ticks: number): Promise<VehicleTiming> {
  const world = await SimWorld.create(GRAYBOX_LEVEL);
  const next = xorshift(0x2545f491);
  const driving = VEHICLE_STARTS.map((start, index) => ({ start, index })).filter(
    ({ start }) => VEHICLES[start.model].cls !== 'barrier',
  );
  const states = driving.map(({ index }) => startVehicle(index));
  const inputs = driving.map(() => randomVehicleInput(next));
  const run = (count: number): void => {
    for (let tick = 0; tick < count; tick++) {
      for (let i = 0; i < driving.length; i++) {
        const { start, index } = driving[i]!;
        if (next() % 25 === 0) inputs[i] = randomVehicleInput(next);
        let state = world.stepVehicle(states[i]!, inputs[i]!, VEHICLES[start.model], start.mods);
        if (!isValidVehicleState(state) || state.y < GRAYBOX_LEVEL.killY) {
          state = startVehicle(index);
        }
        states[i] = state;
      }
    }
  };
  run(300);
  const roundTicks = Math.max(1, Math.floor(ticks / 3));
  const perRound = roundTicks * driving.length * VEHICLE_LIMITS.substeps;
  const rounds: number[] = [];
  for (let round = 0; round < 3; round++) {
    const begin = performance.now();
    run(roundTicks);
    rounds.push(((performance.now() - begin) * 1000) / perRound);
  }
  world.dispose();
  rounds.sort((a, b) => a - b);
  return {
    microsPerSubstep: rounds[1]!,
    bestMicrosPerSubstep: rounds[0]!,
    substeps: perRound * 3,
  };
}

/**
 * Simuliert mehrere Figuren mit fester Eingabefolge und liefert die Hash-Kette: erst das
 * Graybox-Gelände, dann das Blockviertel mit schaltenden Türen, dann die Fahrzeuge. Jede Szene
 * läuft ticks lang. Der letzte Eintrag zählt verworfene Züge der Figuren und Teilschritte, in
 * denen eine Karosserie in Geometrie steckte: Beides sollte nie vorkommen.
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
  const vehicles = await runVehicleScene(ticks, next, blocks.hash, hashes);
  hashes.push(`rejected:${graybox.rejected + blocks.rejected + vehicles.stuck}`);
  return hashes;
}
