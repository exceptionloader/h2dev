/**
 * Server-Daten von Port Solano (Level 4, docs/design/M5.md 3.2): Fahrspuren, Gehwege, Parkplätze,
 * Dichten je Bezirk und Tageszeit, Stellen für Sperren, Garagen-Stellplätze, Kameras, Delikt-Ziele,
 * die Lage der 6 Extraction-Punkte und Container. Die Fahrpläne selbst baut plan/schedule.ts aus
 * dem geheimen Startwert der Runde.
 *
 * NUR SERVERSEITIG. Nichts aus diesem Ordner darf in den Client gelangen (ESLint-Regel,
 * Vite-Plugin, check:bundle sucht nach portsolano.server, laneGraph, planSeed, roadblockSites).
 * Abgeleitet wird alles aus öffentlichen Marken und festen Maßen der Karte: Was hier steht, lässt
 * sich nicht aus dem Client-Paket zurückrechnen, nur aus der sichtbaren Geometrie.
 */
import {
  CAMERA_ID_BASE,
  CONTAINER_ID_BASE,
  CRIME_TARGET_ID_BASE,
  CrimeTargetType,
  GARAGE_ID_BASE,
  GARAGE_ID_COUNT,
  type CrimeTargetType as CrimeTargetTypeValue,
} from '@heatrush/protocol';
import type { Vec3 } from '@heatrush/content';
import type { GarageDef } from '../systems/api';
import {
  LOOP_SERVER,
  LOOT_TYPES,
  type CameraDef,
  type CrimeTargetDef,
  type CrimeTypeDef,
  type ExtractionPointDef,
  type LoopServerLevelDef,
  type LootTypeDef,
} from './loop.server';
import { buildLaneGraph, buildSidewalks, type Circuit, type LaneGraph } from './plan/lanes';
import {
  BRIDGE_END_Z,
  CLIFF_X,
  FREIGHT_TRACK_Z,
  FREIGHT_TRAIN_X,
  HELIPAD_CENTER,
  LOT_CELLS,
  NORTH_SHORE_Z,
  PLATEAU_Y,
  PORT_SOLANO,
  PORT_SOLANO_KILL_Y,
  PORT_SOLANO_MARKS,
  SEWER_YARD,
  SMUGGLER_JETTY,
  STREET_X,
  STREET_Z,
  TUNNEL_END_X,
  boxHull,
  buildPortSolano,
  districtAt,
  hasNode,
  lotSpots,
  type DistrictId,
  type Fixture,
  type HallMark,
} from './plan/map';
import { buildRoadblockSites, type RoadblockSite } from './plan/sites';
import type { ContainerDef, ServerLevelDef } from './types';

/** Ein Stellplatz für ein geparktes NPC-Fahrzeug (4.4). */
export interface ParkingSpot {
  index: number;
  /** Mitte am Boden. */
  position: Vec3;
  /** Richtung des Fahrzeugs in rad (0 Nord, π/2 Ost). */
  yaw: number;
  district: DistrictId;
}

/** Höchstzahl instanziierter NPCs je Rasterzelle (Kontingent, 4.4 Aktivierung). */
export interface NpcDensity {
  cars: number;
  pedestrians: number;
}

export interface NpcDensities {
  /** Kantenlänge der Rasterzelle in Metern. */
  cellSize: number;
  day: Readonly<Record<DistrictId, NpcDensity>>;
  night: Readonly<Record<DistrictId, NpcDensity>>;
}

export interface PortSolanoServerDef extends LoopServerLevelDef {
  garages: readonly GarageDef[];
  /** Fahrspur-Kurse und Spurstücke. */
  laneGraph: LaneGraph;
  /** Gehweg-Kurse der Passanten. */
  sidewalks: readonly Circuit[];
  parking: readonly ParkingSpot[];
  npcDensity: NpcDensities;
  roadblockSites: readonly RoadblockSite[];
  /**
   * Zellen im Zellentrakt des PSPD-Hauptquartiers (arrest.moveToJail). Hier ausdrücklich, damit
   * Werkzeuge ohne systems/arrest.ts (mapgen, pvs-bake) dieselbe Form sehen.
   */
  jailCells: readonly { position: Vec3; yaw: number }[];
}

/** Hat das Level die Daten von Port Solano (Fahrplan, Stellen, Garagen)? */
export function isPortSolanoContent(content: ServerLevelDef): content is PortSolanoServerDef {
  return 'laneGraph' in content;
}

const TAU = 2 * Math.PI;
/** Protokoll-Einheiten (65536 = 360°) in rad. */
function radOf(yaw: number): number {
  return ((yaw & 0xffff) / 65536) * TAU;
}

/** Nach außen zeigende Richtung einer Marke (Vielfache von 90°). */
function normalOf(yaw: number): { dx: number; dz: number } {
  return { dx: Math.round(Math.sin(radOf(yaw))), dz: Math.round(Math.cos(radOf(yaw))) };
}

const source = buildPortSolano(true);
const marks = PORT_SOLANO_MARKS;

// --- Delikt-Ziele (M4 4.6): Kioske, Tankstellen-Kassen, Geldautomaten -------------------------

const crimeTargets: CrimeTargetDef[] = [];

function target(type: CrimeTargetTypeValue, fixture: Fixture, key: string): void {
  crimeTargets.push({
    id: CRIME_TARGET_ID_BASE + crimeTargets.length,
    type,
    // Zielpunkt: die Fläche, an der man steht (Theke knapp über der Oberkante, Bildschirm).
    position: [fixture.face[0], fixture.face[1], fixture.face[2]],
    yaw: fixture.yaw,
    key,
  });
}

marks.kiosks.forEach((fixture, n) => target(CrimeTargetType.Kiosk, fixture, `ps:kiosk:${n}`));
marks.gasStations.forEach((station, n) =>
  target(CrimeTargetType.GasStation, station.counter, `ps:gas:${n}`),
);
marks.atms.forEach((fixture, n) => target(CrimeTargetType.Atm, fixture, `ps:atm:${n}`));

// --- Kameras (M4 4.4) ---------------------------------------------------------------------------

/** 35° in Protokoll-Einheiten. */
const CAMERA_HALF_ANGLE = Math.round((35 / 360) * 65536);
const cameras: CameraDef[] = [];

function camera(position: Vec3, yaw: number, range = 25): void {
  cameras.push({
    id: CAMERA_ID_BASE + cameras.length,
    position,
    yaw: yaw & 0xffff,
    halfAngle: CAMERA_HALF_ANGLE,
    range,
  });
}

// Über jeder Theke unter dem Vordach (vor der Rückwand der Bude) und über jedem Geldautomaten,
// jeweils nach außen auf den Platz davor.
for (const fixture of [...marks.kiosks, ...marks.gasStations.map((s) => s.counter)]) {
  const n = normalOf(fixture.yaw);
  camera([fixture.face[0] - n.dx * 0.2, 2.6, fixture.face[2] - n.dz * 0.2], fixture.yaw);
}
for (const fixture of marks.atms) {
  const n = normalOf(fixture.yaw);
  camera([fixture.face[0] - n.dx * 0.35, 2.8, fixture.face[2] - n.dz * 0.35], fixture.yaw);
}
// Kronenviertel (Kapitel 5: viele Kameras): an jeder Kreuzung eine am Laternenmast, Blick über
// die Kreuzung.
for (let j = 0; j < STREET_Z.length; j++) {
  for (let i = 0; i < STREET_X.length; i++) {
    if (!hasNode(i, j)) continue;
    const x = STREET_X[i]! + 7.2;
    const z = STREET_Z[j]! + 7.2;
    if (districtAt(x, z) !== 1) continue;
    // Blick nach Südwesten über die Kreuzung (225°).
    camera([x, 5, z], 40960, 30);
  }
}

// --- Extraction-Punkte (Kapitel 5) --------------------------------------------------------------

/**
 * Die 6 Punkte aus Kapitel 5 an ihren Orten. Sie stehen nur hier: Ein Räuber erfährt die Lage
 * erst über Self.Extract (M4). Der Kanal (6) nur zu Fuß und nur für kleine Beute: Die Poller
 * davor lassen kein Fahrzeug durch.
 */
const extractionPoints: ExtractionPointDef[] = [
  // Tunnel der Küstenstraße im Osten, vor der Absperrung.
  {
    id: 1,
    center: [(CLIFF_X + TUNNEL_END_X) / 2, 0, STREET_Z[0]!],
    radius: 6,
    footOnly: false,
    smallOnly: false,
  },
  // Grenzbrücke Nord, auf der Brücke vor dem Schlagbaum.
  {
    id: 2,
    center: [0, 0, (NORTH_SHORE_Z + BRIDGE_END_Z) / 2 + 14],
    radius: 6,
    footOnly: false,
    smallOnly: false,
  },
  // Schmuggler-Boot am Steg im Alten Hafen (Kopf des Stegs). Der Radius ist die halbe Breite des
  // Stegs: Die Zone endet nicht über dem Wasser.
  {
    id: 3,
    center: [(SMUGGLER_JETTY.x0 + SMUGGLER_JETTY.x1) / 2, 0, SMUGGLER_JETTY.z0 + 8],
    radius: (SMUGGLER_JETTY.x1 - SMUGGLER_JETTY.x0) / 2,
    footOnly: false,
    smallOnly: false,
  },
  // Güterzug im Rangierhof: Ladestraße südlich des Zugs.
  {
    id: 4,
    center: [(FREIGHT_TRAIN_X[0] + FREIGHT_TRAIN_X[1]) / 2, 0, FREIGHT_TRACK_Z - 9],
    radius: 6,
    footOnly: false,
    smallOnly: false,
  },
  // Privat-Helipad auf dem Plateau der Palm Hills, auf der Landefläche (5 cm über dem Plateau).
  {
    id: 5,
    center: [HELIPAD_CENTER[0], PLATEAU_Y + 0.05, HELIPAD_CENTER[1]],
    radius: 6,
    footOnly: false,
    smallOnly: false,
  },
  // Abwasserkanal an der Küste der Südstadt: Hof hinter den Pollern.
  {
    id: 6,
    center: [(SEWER_YARD.x0 + SEWER_YARD.x1) / 2, 0, (SEWER_YARD.z0 + SEWER_YARD.z1) / 2],
    radius: 3,
    footOnly: true,
    smallOnly: true,
  },
];

// --- Garagen (4.2) ------------------------------------------------------------------------------

if (marks.garages.length > GARAGE_ID_COUNT) throw new Error('Mehr Garagen als Garagen-IDs');
const garages: GarageDef[] = marks.garages.map((mark, index) => ({
  id: GARAGE_ID_BASE + index,
  type: mark.type,
  position: { x: mark.terminal[0], y: mark.terminal[1], z: mark.terminal[2] },
  yaw: mark.bayYaw & 0xffff,
  pad: { position: { x: mark.bay[0], y: mark.bay[1], z: mark.bay[2] }, yaw: radOf(mark.bayYaw) },
}));

// --- Parkplätze (4.4) ---------------------------------------------------------------------------

const parking: ParkingSpot[] = [];
for (const { i, j } of LOT_CELLS) {
  for (const spot of lotSpots(i, j)) {
    parking.push({
      index: parking.length,
      position: [spot.x, 0, spot.z],
      yaw: radOf(spot.yaw),
      district: spot.district,
    });
  }
}

// --- Container in den Hallen (M3) ---------------------------------------------------------------

/** Waagerechte Hüllen aller Quader mit Kollision, für die Suche nach freien Plätzen. */
const solids = source.boxes
  .filter((box) => box.kind !== 'deco')
  .map((box) => boxHull(box))
  // Böden zählen nicht: Ein Container steht auf ihnen.
  .filter((hull) => hull.max[1] > 0.05);

function isFree(x: number, z: number, half: number, near: readonly (readonly number[])[]): boolean {
  for (const hull of near) {
    if (
      hull[0]! < x + half &&
      hull[1]! > x - half &&
      hull[2]! < z + half &&
      hull[3]! > z - half &&
      hull[4]! < 1.2
    ) {
      return false;
    }
  }
  return true;
}

/** Abstand eines Containers zu Türen und Verstecken: Er versperrt nie einen Durchgang. */
const KEEP_CLEAR: readonly Vec3[] = [
  ...source.doors.map((door) => door.center),
  ...source.hideSpots.map((spot) => spot.exit),
];

function clearOfPassages(x: number, z: number): boolean {
  for (const point of KEEP_CLEAR) {
    const dx = point[0] - x;
    const dz = point[2] - z;
    if (dx * dx + dz * dz < 3 * 3) return false;
  }
  return true;
}

/** Container-Arten je Bezirk: [klein, groß] als [Art, Beute-Tabelle]. */
function containerKinds(district: number): readonly (readonly [number, number])[] {
  // Lager am Hafen und Industriehallen: Spind und Kiste. Sonst Kasse und Tresor.
  return district === 2 || district === 4
    ? [
        [2, 1],
        [3, 2],
      ]
    : [
        [1, 1],
        [4, 2],
      ];
}

const YAW_NORTH = 0;
const YAW_SOUTH = 32768;
const containers: ContainerDef[] = [];

function stationNear(hall: HallMark): boolean {
  return marks.stations.some((station) => {
    const dx = station.center[0] - hall.center[0];
    const dz = station.center[2] - hall.center[2];
    return dx * dx + dz * dz < 40 * 40;
  });
}

for (const hall of marks.halls) {
  // Keine Container im Hauptquartier und in den Revieren.
  if (hall.district === 7 || stationNear(hall)) continue;
  const x0 = hall.center[0] - hall.halfExtents[0];
  const x1 = hall.center[0] + hall.halfExtents[0];
  const z0 = hall.center[2] - hall.halfExtents[2];
  const z1 = hall.center[2] + hall.halfExtents[2];
  const near = solids
    .filter((h) => h.min[0] < x1 && h.max[0] > x0 && h.min[2] < z1 && h.max[2] > z0)
    .map((h) => [h.min[0], h.max[0], h.min[2], h.max[2], h.min[1]] as const);
  // Plätze an der Nord- und Südwand, 1,2 m vor der Innenseite, mit Blick in den Raum.
  const candidates: { x: number; z: number; yaw: number }[] = [];
  for (let x = x0 + 3; x <= x1 - 3; x += 1.5) {
    candidates.push({ x, z: z1 - 1.2, yaw: YAW_SOUTH });
    candidates.push({ x, z: z0 + 1.2, yaw: YAW_NORTH });
  }
  const placed: { x: number; z: number }[] = [];
  for (const [kind, table] of containerKinds(hall.district)) {
    const spot = candidates.find(
      (c) =>
        isFree(c.x, c.z, 0.8, near) &&
        clearOfPassages(c.x, c.z) &&
        placed.every((p) => Math.hypot(p.x - c.x, p.z - c.z) >= 6),
    );
    if (!spot) continue;
    placed.push(spot);
    containers.push({
      id: CONTAINER_ID_BASE + containers.length,
      kind,
      position: [spot.x, kind === 3 || kind === 4 ? 0.35 : 0.25, spot.z],
      yaw: spot.yaw,
      table,
    });
  }
}

// --- Stellen für Sperren (4.7) ------------------------------------------------------------------

const roadblockSites = buildRoadblockSites([
  ...PORT_SOLANO.spawns.map((spawn) => spawn.position),
  ...marks.stations.map((station) => station.center),
  ...extractionPoints.map((point) => point.center),
]);

// --- Dichten (4.4, 4.5) ------------------------------------------------------------------------

/**
 * Kontingent je Rasterzelle (64 m) und Bezirk. Startwerte, im Playtest nachzustellen (10.3).
 * Nachts hat die Neonmeile die doppelte Dichte an Passanten (Kapitel 5), sonst wird es ruhiger.
 */
const npcDensity: NpcDensities = {
  cellSize: 64,
  day: {
    1: { cars: 4, pedestrians: 6 },
    2: { cars: 3, pedestrians: 4 },
    3: { cars: 4, pedestrians: 6 },
    4: { cars: 3, pedestrians: 2 },
    5: { cars: 2, pedestrians: 3 },
    6: { cars: 3, pedestrians: 5 },
    7: { cars: 3, pedestrians: 4 },
  },
  night: {
    1: { cars: 2, pedestrians: 3 },
    2: { cars: 2, pedestrians: 2 },
    3: { cars: 4, pedestrians: 12 },
    4: { cars: 2, pedestrians: 1 },
    5: { cars: 1, pedestrians: 1 },
    6: { cars: 2, pedestrians: 3 },
    7: { cars: 2, pedestrians: 2 },
  },
};

export const PORTSOLANO_SERVER: PortSolanoServerDef = {
  levelId: PORT_SOLANO.id,
  containers,
  // Boden und Straßen, darüber Plateau, Dächer und Brücken ab 4 m. Die Lagen beginnen unter der
  // Lauffläche (Grund unter Wasser bei -3 m).
  pvsLayers: [
    { name: 'ground', yMin: PORT_SOLANO_KILL_Y },
    { name: 'raised', yMin: PLATEAU_Y },
  ],
  crimeTargets,
  cameras,
  extractionPoints,
  // Als Getter: loop.server.ts und src/content/index.ts importieren sich gegenseitig. Lädt ein
  // Einstieg loop.server.ts zuerst, stünde LOOP_SERVER beim Auswerten dieser Datei noch nicht.
  get crimeTypes(): Readonly<Record<CrimeTargetTypeValue, CrimeTypeDef>> {
    return LOOP_SERVER.crimeTypes;
  },
  get lootTypes(): Readonly<Record<number, LootTypeDef>> {
    return LOOT_TYPES;
  },
  garages,
  laneGraph: buildLaneGraph(),
  sidewalks: buildSidewalks(),
  parking,
  npcDensity,
  roadblockSites,
  // Öffentliche Marken: Die Zellen sind sichtbare Geometrie und verraten nichts.
  jailCells: PORT_SOLANO_MARKS.jailCells,
};
