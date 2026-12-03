/**
 * Port Solano für Tests, Lasttest und Messlauf (docs/design/M5.md 8.3): Kacheln, Simulationswelt,
 * Sichtbarkeits-Tabelle und ein Shard mit den echten Server-Daten. Nur Test-Umgebung: Diese Datei
 * bindet den Server über relative Pfade ein (wie tools/redteam/src/chaos-server.ts) und gehört nie
 * in den Client (Sperrlisten in vite.config.ts, eslint.config.js und check:bundle).
 *
 * Gebaute Daten bleiben außerhalb von git (.gitignore):
 * - Kacheln: aus der Quelle gebaut (0,2 s) und unter node_modules/.cache/heatrush/tiles-4-<hash>/
 *   abgelegt, nur wenn das Manifest dort fehlt oder nicht passt. Der Worker der Sichtbarkeit lädt
 *   sie wie in Produktion über createLevelWorld (Prüfung des Manifest-Hashs).
 * - Sichtbarkeits-Tabelle: apps/game-server/data/4.pvs aus `pnpm --filter @heatrush/mapgen
 *   pvs:bake`. Fehlt sie oder passt sie nicht, bäckt ensurePortSolanoPvs sie einmal (etwa 4
 *   Minuten auf 4 Kernen) und danach nie wieder, solange Karte und Server-Daten gleich bleiben.
 */
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Weather, type Env } from '@heatrush/protocol';
import { issueTicket } from '@heatrush/session';
import type { SimWorld, VehicleModelId } from '@heatrush/sim';
import {
  PORTSOLANO_SERVER,
  type PortSolanoServerDef,
} from '../../../apps/game-server/src/content/portsolano.server';
import { circuitPose, type Circuit } from '../../../apps/game-server/src/content/plan/index';
import type { ShardLedgerQueue } from '../../../apps/game-server/src/ledger/types';
import type { LimitOverrides } from '../../../apps/game-server/src/limits';
import type { CaptureSink } from '../../../apps/game-server/src/net/interest';
import { Shard } from '../../../apps/game-server/src/shard';
import { yawUnitsOf } from '../../../apps/game-server/src/systems/traffic';
import type { VehiclesSystem } from '../../../apps/game-server/src/systems/vehicles';
import { MemoryTelemetry, type TelemetrySink } from '../../../apps/game-server/src/telemetry';
import {
  WorkerVisibility,
  createVisibility,
} from '../../../apps/game-server/src/visibility/backend';
import { decodePvs } from '../../../apps/game-server/src/visibility/pvs';
import {
  OpenPvs,
  OpenVisibility,
  type Pvs,
  type VisibilityBackend,
} from '../../../apps/game-server/src/visibility/types';
import { resolveLimits } from '../../../apps/game-server/src/limits';
import type { Player } from '../../../apps/game-server/src/world/player';
import { SeededRandom } from '../../../apps/game-server/src/world/random';
import { TILE_MANIFEST_FILE, createLevelWorld } from '../../../apps/game-server/src/world/tiles';
import type { Vehicle, VehicleOrigin } from '../../../apps/game-server/src/world/vehicle';
import { recordObjectIds } from '../../../apps/game-server/src/visibility/pvs';
import {
  DISTRICT_IDS,
  DISTRICT_RECTS,
  PORT_SOLANO,
  type DistrictId,
  type LevelDef,
} from '@heatrush/content';
import { buildMap } from '../../mapgen/src/build';
import type { RoutePoint } from '../../redteam/src/drive-bots';

export { PORT_SOLANO, PORTSOLANO_SERVER, DISTRICT_IDS, DISTRICT_RECTS };
export type { DistrictId, PortSolanoServerDef };

const here = dirname(fileURLToPath(import.meta.url));
/** Wurzel des Monorepos. */
export const REPO_ROOT = resolve(here, '../../..');
/** Ort der gebackenen Tabelle (wie PVS_DIR des Servers, apps/game-server/data). */
export const PORT_SOLANO_PVS_FILE = resolve(REPO_ROOT, 'apps/game-server/data/4.pvs');

/**
 * Dichtester Bezirk (docs/design/M5.md 1.3): die Neonmeile bei Nacht. portsolano.test.ts und
 * portsolano-content.test.ts rechnen ihn aus (Kollisions-Quader plus NPC-Plätze pro Fläche).
 */
export const DENSEST_DISTRICT: DistrictId = 3;

/** Rechteck eines Bezirks (das erste, die Neonmeile hat nur eines): [x0, x1, z0, z1]. */
export function districtRect(id: DistrictId): { x0: number; x1: number; z0: number; z1: number } {
  const rect = DISTRICT_RECTS[id][0]!;
  return { x0: rect[0]!, x1: rect[1]!, z0: rect[2]!, z1: rect[3]! };
}

let tilesDirCache: string | null = null;

/**
 * Verzeichnis mit Kacheln und manifest.json für Port Solano (TILES_DIR des Servers). Baut sie aus
 * der Quelle, wenn sie dort fehlen. Prüft den Hash gegen das Level im Repo: Weicht die Quelle ab,
 * ist erst `pnpm map:build -- --write` nötig.
 */
export function portSolanoTilesDir(): string {
  if (tilesDirCache) return tilesDirCache;
  const hash = PORT_SOLANO.tiled?.manifestHash;
  if (!hash) throw new Error('Port Solano hat keine Kacheln');
  const dir = resolve(REPO_ROOT, 'node_modules/.cache/heatrush', `tiles-4-${hash.slice(0, 16)}`);
  if (!existsSync(join(dir, TILE_MANIFEST_FILE))) {
    const { output } = buildMap();
    if (output.manifestHash !== hash) {
      throw new Error(
        'Quelle von Port Solano passt nicht zum Manifest-Hash: pnpm map:build -- --write',
      );
    }
    // Erst vollständig in ein eigenes Verzeichnis schreiben, dann umbenennen: Parallele
    // Testdateien sehen nie ein halbes Verzeichnis.
    const temporary = `${dir}.tmp-${process.pid}`;
    rmSync(temporary, { recursive: true, force: true });
    mkdirSync(temporary, { recursive: true });
    for (const tile of output.tiles) writeFileSync(join(temporary, tile.ref.file), tile.bytes);
    writeFileSync(join(temporary, TILE_MANIFEST_FILE), output.manifest);
    try {
      renameSync(temporary, dir);
    } catch {
      // Ein anderer Prozess war schneller: sein Verzeichnis ist gleichwertig.
      rmSync(temporary, { recursive: true, force: true });
    }
  }
  tilesDirCache = dir;
  return dir;
}

/** Simulationswelt von Port Solano aus den Kacheln (wie der Server beim Start). */
export function createPortSolanoSim(): Promise<SimWorld> {
  return createLevelWorld(PORT_SOLANO, portSolanoTilesDir());
}

/** Liest 4.pvs. null, wenn die Datei fehlt oder nicht zu Karte und Server-Daten passt. */
export function readPortSolanoPvs(content: PortSolanoServerDef = PORTSOLANO_SERVER): Pvs | null {
  try {
    return decodePvs(readFileSync(PORT_SOLANO_PVS_FILE), PORT_SOLANO, content);
  } catch {
    return null;
  }
}

/**
 * Die gebackene Tabelle von Port Solano. Fehlt sie, bäckt diese Funktion sie einmal mit dem
 * Skript von tools/mapgen (eigener Prozess, alle Kerne bis auf einen) und liest sie danach.
 */
export function ensurePortSolanoPvs(): Pvs {
  const ready = readPortSolanoPvs();
  if (ready) return ready;
  const started = performance.now();
  console.log('Port Solano: 4.pvs fehlt oder ist veraltet, backe sie (einmalig, einige Minuten)');
  const result = spawnSync(process.execPath, ['--import', 'tsx', 'tools/mapgen/src/pvs.ts'], {
    cwd: REPO_ROOT,
    stdio: 'inherit',
  });
  if (result.status !== 0)
    throw new Error(`pvs:bake für Port Solano scheiterte (${result.status})`);
  const baked = readPortSolanoPvs();
  if (!baked) throw new Error('4.pvs passt auch nach dem Bake nicht');
  console.log(
    `Port Solano: 4.pvs gebacken in ${((performance.now() - started) / 1000).toFixed(0)} s`,
  );
  return baked;
}

export type VisibilityMode = 'worker' | 'open';

export interface PortSolanoShardOptions {
  secret: string;
  maxPlayers?: number;
  /** worker: echter Worker mit gebackener Tabelle. open: jeder sieht jeden (nur Haupt-Thread). */
  visibility?: VisibilityMode;
  seed?: number;
  /** Fest Nacht (Standard) oder Tag, Wetter fest. Ohne fixed läuft die echte Wetterfolge. */
  env?: Env | 'rounds';
  telemetry?: TelemetrySink;
  ledger?: ShardLedgerQueue;
  limits?: LimitOverrides;
  capture?: CaptureSink;
  now?: () => number;
}

export interface PortSolanoShard {
  shard: Shard;
  sim: SimWorld;
  level: LevelDef;
  content: PortSolanoServerDef;
  visibility: VisibilityBackend;
  /** Der Worker, wenn visibility 'worker' ist. */
  worker: WorkerVisibility | null;
  telemetry: TelemetrySink;
  vehicles: VehiclesSystem;
  ticket(uid: string, side: 'crew' | 'police', party?: number): string;
  dispose(): Promise<void>;
}

/** Nacht mit klarem Himmel: der Zustand, für den die Neonmeile der dichteste Bezirk ist. */
export const NIGHT: Env = { weather: Weather.Clear, night: true };

/** Shard auf Port Solano mit den echten Server-Daten (Fahrpläne, Garagen, Ziele, Punkte). */
export async function createPortSolanoShard(
  options: PortSolanoShardOptions,
): Promise<PortSolanoShard> {
  const sim = await createPortSolanoSim();
  const content = PORTSOLANO_SERVER;
  const limits = resolveLimits(options.limits ?? {});
  const mode = options.visibility ?? 'open';
  let pvs: Pvs;
  let visibility: VisibilityBackend;
  let worker: WorkerVisibility | null = null;
  if (mode === 'worker') {
    pvs = ensurePortSolanoPvs();
    const backend = createVisibility({
      mode: 'worker',
      sim,
      pvs,
      limits,
      tilesDir: portSolanoTilesDir(),
    });
    if (!(backend instanceof WorkerVisibility)) throw new Error('Kein Worker');
    worker = backend;
    visibility = backend;
  } else {
    pvs = new OpenPvs(PORT_SOLANO, recordObjectIds(PORT_SOLANO, content));
    visibility = new OpenVisibility();
  }
  const telemetry = options.telemetry ?? new MemoryTelemetry();
  const env = options.env ?? NIGHT;
  const shard = new Shard({
    sim,
    sessionSecret: options.secret,
    maxPlayers: options.maxPlayers ?? 80,
    telemetry,
    random: new SeededRandom(options.seed ?? 0x5017),
    content,
    pvs,
    visibility,
    ...(env === 'rounds' ? {} : { env }),
    ...(options.ledger ? { ledger: options.ledger } : {}),
    ...(options.limits ? { limits: options.limits } : {}),
    ...(options.capture ? { capture: options.capture } : {}),
    ...(options.now ? { now: options.now } : {}),
  });
  if (worker) await worker.ready();
  return {
    shard,
    sim,
    level: PORT_SOLANO,
    content,
    visibility,
    worker,
    telemetry,
    vehicles: shard.world.system<VehiclesSystem>('vehicles'),
    ticket: (uid, side, party) =>
      issueTicket({
        uid,
        name: uid.slice(0, 16),
        secret: options.secret,
        side,
        ...(party === undefined ? {} : { party }),
      }),
    async dispose() {
      shard.shutdown();
      if (worker) await worker.closed();
      sim.dispose();
    },
  };
}

// ---------------------------------------------------------------------------------------------
// Strecken und Plätze
// ---------------------------------------------------------------------------------------------

/** Fahrspur-Rundkurse eines Bezirks (ohne den Kurs um die ganze Stadt). */
export function districtCircuits(district: DistrictId): Circuit[] {
  return PORTSOLANO_SERVER.laneGraph.circuits.filter(
    (circuit) => circuit.district === district && !circuit.outer && circuit.kind === 'lane',
  );
}

/** Punkte eines Rundkurses etwa alle `spacing` Meter (aus der Zeittabelle des Kurses). */
export function circuitRoute(circuit: Circuit, spacing = 4): RoutePoint[] {
  const pose = { x: 0, y: 0, z: 0, yaw: 0, speed: 0 };
  const points: RoutePoint[] = [];
  let last: RoutePoint | null = null;
  for (let tau = 0; tau < circuit.lapTicks; tau += 2) {
    circuitPose(circuit, tau, pose);
    if (last && Math.hypot(pose.x - last.x, pose.z - last.z) < spacing) continue;
    last = { x: pose.x, z: pose.z };
    points.push(last);
  }
  return points;
}

/** Lage und Richtung (rad, 0 = +z) eines Kurses an einem Anteil 0..1 seiner Runde. */
export function circuitSpot(
  circuit: Circuit,
  share: number,
): { x: number; z: number; yaw: number } {
  const pose = { x: 0, y: 0, z: 0, yaw: 0, speed: 0 };
  // Halte vor den Kurven überspringen: Dort steht die Lage auf der Kreuzung.
  let tau = Math.floor(share * circuit.lapTicks);
  circuitPose(circuit, tau, pose);
  for (let guard = 0; guard < 200 && pose.speed === 0; guard++) {
    tau += 6;
    circuitPose(circuit, tau, pose);
  }
  return { x: pose.x, z: pose.z, yaw: pose.yaw };
}

/** Stellt die Figur neben eine Stelle (für Tests, die das Gehen nicht prüfen). */
export function placePlayer(player: Player, x: number, z: number, y = 0.05): void {
  player.state = { x, y, z, vx: 0, vy: 0, vz: 0, flags: 0 };
}

/**
 * Legt ein Fahrzeug an und setzt die Figur ans Steuer (Abkürzung über vehicles.board, wie nach
 * der Garage). Das Fahrzeug gehört der Figur und ihrem Team.
 */
export function seatInNewVehicle(
  rig: PortSolanoShard,
  player: Player,
  model: VehicleModelId,
  spot: { x: number; z: number; yaw: number },
  origin: VehicleOrigin = 'owned',
): Vehicle {
  placePlayer(player, spot.x + 3, spot.z);
  const vehicle = rig.vehicles.spawn(
    model,
    { x: spot.x, y: 0, z: spot.z },
    yawUnitsOf(spot.yaw),
    origin,
  );
  if (!vehicle) throw new Error(`Kein Fahrzeug für ${player.uid}`);
  vehicle.owner = player.id;
  vehicle.team = { faction: player.faction, party: player.party };
  if (!rig.vehicles.board(player, vehicle, 0))
    throw new Error(`${player.uid} kommt nicht ans Steuer`);
  return vehicle;
}
