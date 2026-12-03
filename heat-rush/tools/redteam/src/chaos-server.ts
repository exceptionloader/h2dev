/**
 * Server-Seite des Chaos-Laufs (economy-chaos.db.test, crash.db.test, load.test): ein Shard mit
 * Zeitraffer-Inhalt im Kioskviertel und ein Gastgeber für ChaosRunner. Nur Tests und der
 * Kindprozess des Absturz-Tests binden diese Datei ein; sie steht nicht in index.ts, weil sie den
 * Server über relative Pfade einbindet (wie tools/fogcheck).
 *
 * Zeitraffer-Inhalt: Das echte Kioskviertel verteilt Kassen und Punkte über 400 m. Für 10.000
 * Buchungen oder 26 Abstürze in Minuten stehen hier 40 Kiosk-Kassen und alle 6 Punkte an der
 * Kreuzung der Crew-Spawns, Aufbrechen dauert 1 s statt 8 s, Kassen füllen sich nach 4 s wieder.
 * Alle Regeln (Reichweite, Sicht, Zeiten zum Nehmen, Extraction, Buchungen) bleiben die echten.
 */
import { LOOP_LEVEL, type LevelDef } from '@heatrush/content';
import { CRIME_TARGET_ID_BASE, CrimeTargetType } from '@heatrush/protocol';
import {
  LOOP_SERVER,
  type CrimeTargetDef,
  type ExtractionPointDef,
  type LoopServerLevelDef,
} from '../../../apps/game-server/src/content/loop.server';
import type { ShardLedgerQueue } from '../../../apps/game-server/src/ledger/types';
import type { LimitOverrides } from '../../../apps/game-server/src/limits';
import { Shard } from '../../../apps/game-server/src/shard';
import { NullTelemetry, type TelemetrySink } from '../../../apps/game-server/src/telemetry';
import { recordObjectIds } from '../../../apps/game-server/src/visibility/pvs';
import { OpenPvs, OpenVisibility } from '../../../apps/game-server/src/visibility/types';
import type { Player } from '../../../apps/game-server/src/world/player';
import { SeededRandom } from '../../../apps/game-server/src/world/random';
import { issueTicket } from '../../../packages/session/src/index';
import { SimWorld } from '../../../packages/sim/src/index';
import type { ChaosHost, ChaosSide } from './chaos';
import type { Spot } from './m4-bots';
import { yieldIo } from './rig';

const UNITS_PER_RADIAN = 32768 / Math.PI;

/** Mitte der Crew-Schutzzone, um die herum der Zeitraffer-Inhalt steht. */
export function crewCenter(level: LevelDef = LOOP_LEVEL): Spot {
  const zone = level.safeZones?.find((candidate) => candidate.side === 'crew');
  return zone ? { x: zone.center[0], z: zone.center[2] } : { x: -64, z: -64 };
}

/** Plätze für die Polizei: 10 m neben der Mitte, noch auf der Kreuzung. */
export function copSpots(level: LevelDef = LOOP_LEVEL): Spot[] {
  const c = crewCenter(level);
  return [
    { x: c.x + 10, z: c.z },
    { x: c.x - 10, z: c.z },
    { x: c.x, z: c.z + 10 },
    { x: c.x, z: c.z - 10 },
  ];
}

/** Zeitraffer-Inhalt (siehe oben). */
export function chaosContent(level: LevelDef = LOOP_LEVEL): LoopServerLevelDef {
  const c = crewCenter(level);
  const crimeTargets: CrimeTargetDef[] = [];
  // Raster mit 3,5 m Abstand bis 10,5 m um die Mitte (die Kreuzung ist 24 m breit), ohne den
  // inneren Ring: Dort stehen die Spawns und die Punkte. Das gibt 40 Kassen.
  const steps = [-10.5, -7, -3.5, 0, 3.5, 7, 10.5];
  for (const dx of steps) {
    for (const dz of steps) {
      if (Math.max(Math.abs(dx), Math.abs(dz)) < 7) continue;
      const index = crimeTargets.length;
      crimeTargets.push({
        id: CRIME_TARGET_ID_BASE + index,
        type: CrimeTargetType.Kiosk,
        position: [c.x + dx, 1.05, c.z + dz],
        // Front zur Mitte: Der Standplatz liegt 1 m weiter innen.
        yaw: Math.round(Math.atan2(-dx, -dz) * UNITS_PER_RADIAN) & 0xffff,
        key: `chaos:${index}`,
      });
    }
  }
  const extractionPoints: ExtractionPointDef[] = [1, 2, 3, 4, 5, 6].map((id) => ({
    id: id as ExtractionPointDef['id'],
    center: [c.x, 0, c.z],
    radius: 3,
    footOnly: false,
    smallOnly: false,
  }));
  return {
    ...LOOP_SERVER,
    crimeTargets,
    cameras: [],
    extractionPoints,
    crimeTypes: {
      ...LOOP_SERVER.crimeTypes,
      [CrimeTargetType.Kiosk]: {
        breakTicks: 30,
        needsPrybar: false,
        alarm: 'delayed',
        alarmDelayTicks: 30,
        silentAlarmPct: 0,
        minItems: 8,
        maxItems: 12,
        loot: [9, 10, 11],
        restockTicks: 120,
      },
    },
  };
}

export interface ChaosShardOptions {
  ledger: ShardLedgerQueue;
  secret: string;
  seed: number;
  level?: LevelDef;
  content?: LoopServerLevelDef;
  telemetry?: TelemetrySink;
  limits?: LimitOverrides;
  /** Länge der Runde in Ticks. Standard: die echte Runde. */
  roundTicks?: number;
  maxPlayers?: number;
  /** Vor jedem Tick (Absturz-Test: hier stirbt der Prozess "zwischen Antwort und onLedger"). */
  beforeTick?: () => void;
  /** Nach jedem Tick (Invarianten). */
  afterTick?: (shard: Shard) => void;
}

export interface ChaosShard {
  shard: Shard;
  sim: SimWorld;
  host: ChaosHost;
  /** Dauer jedes Ticks in Millisekunden (nur shard.tick()). */
  readonly tickMs: number[];
  dispose(): void;
}

/** Shard mit Zeitraffer-Inhalt, jeder sieht jeden, fester Zufall. */
export async function createChaosShard(options: ChaosShardOptions): Promise<ChaosShard> {
  const level = options.level ?? LOOP_LEVEL;
  const content = options.content ?? chaosContent(level);
  const sim = await SimWorld.create(level);
  const shard = new Shard({
    sim,
    sessionSecret: options.secret,
    maxPlayers: options.maxPlayers ?? 80,
    telemetry: options.telemetry ?? new NullTelemetry(),
    random: new SeededRandom(options.seed),
    content,
    pvs: new OpenPvs(level, recordObjectIds(level, content)),
    // Hier geht es um die Wirtschaft, nicht um den Nebel: Jeder sieht jeden (wie load.test).
    visibility: new OpenVisibility(),
    ledger: options.ledger,
    ...(options.limits ? { limits: options.limits } : {}),
    ...(options.roundTicks === undefined
      ? {}
      : {
          round: {
            ticks: options.roundTicks,
            joinUntilTick: options.roundTicks,
            finalFromTick: options.roundTicks,
          },
        }),
  });
  const tickMs: number[] = [];
  const host: ChaosHost = {
    onConnect: (connection) => shard.onConnect(connection),
    onMessage: (connection, bytes, isBinary) => shard.onMessage(connection, bytes, isBinary),
    onDisconnect: (connection) => shard.onDisconnect(connection),
    currentTick: () => shard.currentTick,
    async step() {
      options.beforeTick?.();
      const started = performance.now();
      shard.tick();
      tickMs.push(performance.now() - started);
      options.afterTick?.(shard);
      // Wie server.ts: Buchungen zwischen zwei Ticks weitergeben, dann dem I/O eine Runde lassen.
      shard.pumpLedger();
      await yieldIo();
    },
    ticket: (uid: string, side: ChaosSide) =>
      issueTicket({ uid, name: uid.slice(0, 16), secret: options.secret, side }),
    place(uid, spot) {
      const player: Player | undefined = shard.getPlayerByUid(uid);
      if (!player) return;
      player.state = { x: spot.x, y: 0.05, z: spot.z, vx: 0, vy: 0, vz: 0, flags: 0 };
    },
  };
  return {
    shard,
    sim,
    host,
    tickMs,
    dispose() {
      shard.shutdown();
      sim.dispose();
    },
  };
}
