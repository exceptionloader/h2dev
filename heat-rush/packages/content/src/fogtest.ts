import {
  DOOR_ID_BASE,
  HIDE_SPOT_ID_BASE,
  type BoxDef,
  type DoorDef,
  type HideSpotDef,
  type LevelDef,
  type Quat,
  type SpawnPoint,
  type Vec3,
  type ZoneDef,
} from './level';

/**
 * Testlevel "Blockviertel" (M3): Ersatz für den dichtesten Bezirk von Port Solano, bis die
 * Stadt in M5 kommt. 384 × 384 m, 6 × 6 Häuserblöcke zu 48 m, Straßen 16 m. Jedes Haus hat
 * zwei Etagen, ein begehbares Dach, Rampen dazwischen und Fensterbänder im Obergeschoss.
 *
 * Für die Abnahme von M3 wichtig:
 * - genau eine freie Achse über die ganze Länge (die Straße bei x = 0). In allen anderen
 *   Straßen stehen versetzte Sichtblenden.
 * - 40 Türen, 24 Verstecke (16 Schränke, 8 Kisten)
 * - ein Raum ohne Öffnung (FOGTEST_MARKS.sealedRoom) für den Wand-Test
 *
 * Aus Code erzeugt, aber nur aus festen Zahlen-Literalen und den vier Grundrechenarten: Die
 * Geometrie ist damit auf jeder JavaScript-Engine bitgleich.
 */
// Testlevel: fog-load und capture messen seit M5 auf Port Solano (Neonmeile bei Nacht). Das
// Blockviertel bleibt für Tests des Fog-of-War aus M3, die eine kleine, feste Karte brauchen.

/** 20° um X: Rampe steigt in +Z-Richtung an. */
const ROT_X_NEG_20: Quat = [-0.17364817766693033, 0, 0, 0.984807753012208];
/** 20° um X in die andere Richtung: Rampe steigt in -Z-Richtung an. */
const ROT_X_POS_20: Quat = [0.17364817766693033, 0, 0, 0.984807753012208];

/** Halbe Kantenlänge der Karte. */
const HALF = 192;
const BLOCKS = 6;
/** Abstand zweier Blockmitten: 48 m Block plus 16 m Straße. */
const PITCH = 64;
const FIRST_CENTER = -160;
/** Halbe Kantenlänge eines Hauses. Zwischen Haus und Straßenmitte bleiben 12 m. */
const HOUSE = 20;
/** Halbe Wandstärke. */
const WALL = 0.2;
/** Innenmaß: halbe Kantenlänge zwischen den Innenseiten der Außenwände. */
const INNER = 19.6;
/** Halbe Breite einer Türöffnung und ihre Höhe. */
const DOOR_HALF = 0.7;
const DOOR_HEIGHT = 2.2;
/** Oberkante der Decke über dem Erdgeschoss und des Dachs. */
const FLOOR_1 = 3.5;
const ROOF = 7;
const SLAB = 0.15;

/** Mitte des Blocks mit dieser Nummer (0 bis 5) auf einer Achse. */
function blockCenter(index: number): number {
  return FIRST_CENTER + PITCH * index;
}

const boxes: BoxDef[] = [];
const doors: DoorDef[] = [];
const hideSpots: HideSpotDef[] = [];

function box(
  id: string,
  kind: BoxDef['kind'],
  center: Vec3,
  halfExtents: Vec3,
  rotation?: Quat,
): void {
  boxes.push(
    rotation ? { id, kind, center, halfExtents, rotation } : { id, kind, center, halfExtents },
  );
}

function door(center: Vec3, halfExtents: Vec3, closed: boolean): void {
  doors.push({ id: DOOR_ID_BASE + doors.length, center, halfExtents, closed });
}

/** Blickrichtungen in Protokoll-Einheiten. */
const YAW_NORTH = 0;
const YAW_EAST = 16384;
const YAW_SOUTH = 32768;
const YAW_WEST = 49152;
/** Sehschlitz: 30° nach links und rechts, 15° nach oben und unten. */
const SLIT_HALF_ANGLE = 5461;
const SLIT_HALF_PITCH = 2731;

// --- Boden und Rand ---------------------------------------------------------------------------
box('ground', 'ground', [0, -0.5, 0], [HALF, 0.5, HALF]);
box('edge-n', 'wall', [0, 2, 191.75], [HALF, 2, 0.25]);
box('edge-s', 'wall', [0, 2, -191.75], [HALF, 2, 0.25]);
box('edge-e', 'wall', [191.75, 2, 0], [0.25, 2, 191.5]);
box('edge-w', 'wall', [-191.75, 2, 0], [0.25, 2, 191.5]);

// --- Häuser -----------------------------------------------------------------------------------
/** Eine Außenwand im Erdgeschoss mit Türöffnung in der Mitte: links, rechts, Sturz. */
function wallWithDoorway(id: string, cx: number, z: number): void {
  const half = (HOUSE - DOOR_HALF) / 2;
  const offset = DOOR_HALF + half;
  box(`${id}-l`, 'wall', [cx - offset, 1.75, z], [half, 1.75, WALL]);
  box(`${id}-r`, 'wall', [cx + offset, 1.75, z], [half, 1.75, WALL]);
  const lintel = (FLOOR_1 - DOOR_HEIGHT) / 2;
  box(`${id}-t`, 'wall', [cx, DOOR_HEIGHT + lintel, z], [DOOR_HALF, lintel, WALL]);
}

function house(i: number, j: number): void {
  const cx = blockCenter(i);
  const cz = blockCenter(j);
  const id = `h${i}${j}`;
  const south = cz - HOUSE + WALL;
  const north = cz + HOUSE - WALL;
  const east = cx + HOUSE - WALL;
  const west = cx - HOUSE + WALL;

  // Erdgeschoss: Süd und Nord mit Türöffnung, Ost und West geschlossen bis zur Fensterbank oben.
  wallWithDoorway(`${id}-s`, cx, south);
  wallWithDoorway(`${id}-n`, cx, north);
  box(`${id}-e`, 'wall', [east, 2.25, cz], [WALL, 2.25, INNER]);
  box(`${id}-w`, 'wall', [west, 2.25, cz], [WALL, 2.25, INNER]);
  // Obergeschoss mit Brüstung auf dem Dach: Süd und Nord geschlossen, Ost und West mit einem
  // Fensterband zwischen 4,5 und 5,9 m.
  box(`${id}-s2`, 'wall', [cx, 5.75, south], [HOUSE, 2.25, WALL]);
  box(`${id}-n2`, 'wall', [cx, 5.75, north], [HOUSE, 2.25, WALL]);
  box(`${id}-e2`, 'wall', [east, 6.95, cz], [WALL, 1.05, INNER]);
  box(`${id}-w2`, 'wall', [west, 6.95, cz], [WALL, 1.05, INNER]);

  // Decke über dem Erdgeschoss mit Loch für die Rampe an der Westwand.
  const y1 = FLOOR_1 - SLAB;
  box(`${id}-f1`, 'platform', [cx + 1, y1, cz], [18.6, SLAB, INNER]);
  box(`${id}-f1a`, 'platform', [cx - 18.6, y1, cz - 13.3], [1, SLAB, 6.3]);
  box(`${id}-f1b`, 'platform', [cx - 18.6, y1, cz + 11.6], [1, SLAB, 8]);
  // Dach mit Loch für die Rampe an der Ostwand.
  const y2 = ROOF - SLAB;
  box(`${id}-f2`, 'platform', [cx - 1, y2, cz], [18.6, SLAB, INNER]);
  box(`${id}-f2a`, 'platform', [cx + 18.6, y2, cz + 13.3], [1, SLAB, 6.3]);
  box(`${id}-f2b`, 'platform', [cx + 18.6, y2, cz - 11.6], [1, SLAB, 8]);

  // Rampen mit 20°: 3,5 m Höhe auf 9,6 m Länge. Die Oberseite beginnt 2 cm über dem Boden und
  // endet 2 cm über der Decke (Stufen dieser Höhe steigt die Figur von selbst).
  box(`${id}-r1`, 'ramp', [cx - 18.6, 1.67603, cz - 1.1578], [1, 0.1, 5.1166], ROT_X_NEG_20);
  box(`${id}-r2`, 'ramp', [cx + 18.6, 5.17603, cz + 1.1578], [1, 0.1, 5.1166], ROT_X_POS_20);

  // Zwischenwände: unten längs mit Durchgang in der Mitte, oben quer mit zwei Durchgängen.
  box(`${id}-p1a`, 'wall', [cx + 6, 1.6, cz - 10.3], [WALL, 1.6, 9.3]);
  box(`${id}-p1b`, 'wall', [cx + 6, 1.6, cz + 10.3], [WALL, 1.6, 9.3]);
  box(`${id}-p2a`, 'wall', [cx - 9.3, 5.1, cz - 8], [8.3, 1.6, WALL]);
  box(`${id}-p2b`, 'wall', [cx + 10.3, 5.1, cz - 8], [9.3, 1.6, WALL]);
}

for (let j = 0; j < BLOCKS; j++) {
  for (let i = 0; i < BLOCKS; i++) house(i, j);
}

// --- Türen: 36 Südtüren, dazu die Nordtüren der vier mittleren Häuser -------------------------
const DOOR_SIZE: Vec3 = [DOOR_HALF, DOOR_HEIGHT / 2, 0.1];
for (let j = 0; j < BLOCKS; j++) {
  for (let i = 0; i < BLOCKS; i++) {
    // Jede dritte Tür steht zu Beginn offen, damit beide Startzustände vorkommen.
    const closed = (i + j) % 3 !== 0;
    door([blockCenter(i), DOOR_HEIGHT / 2, blockCenter(j) - HOUSE + WALL], DOOR_SIZE, closed);
  }
}
for (let j = 2; j <= 3; j++) {
  for (let i = 2; i <= 3; i++) {
    door([blockCenter(i), DOOR_HEIGHT / 2, blockCenter(j) + HOUSE - WALL], DOOR_SIZE, true);
  }
}

// --- Sichtblenden: In jeder Straße außer der bei x = 0 steht neben jedem Block eine Wand von
// der Straßenmitte bis zur Hauswand, abwechselnd links und rechts. Keine gerade Linie kommt an
// mehr als zweien vorbei. Sie stehen 10 m neben der Blockmitte, damit keine vor einer Tür steht.
for (let k = 0; k < BLOCKS; k++) {
  const side = k % 2 === 0 ? 6 : -6;
  const mid = blockCenter(k) + 10;
  for (const street of [-128, -64, 0, 64, 128]) {
    box(`blind-x${street}-${k}`, 'wall', [mid, 1.75, street + side], [WALL, 1.75, 6]);
  }
  for (const street of [-128, -64, 64, 128]) {
    box(`blind-z${street}-${k}`, 'wall', [street + side, 1.75, mid], [6, 1.75, WALL]);
  }
  // Randstreifen (12 m zwischen den äußeren Häusern und dem Kartenrand)
  const strip = k % 2 === 0 ? 183 : 189;
  box(`blind-n-${k}`, 'wall', [mid, 1.75, strip], [WALL, 1.75, 3]);
  box(`blind-s-${k}`, 'wall', [mid, 1.75, -strip], [WALL, 1.75, 3]);
  box(`blind-e-${k}`, 'wall', [strip, 1.75, mid], [3, 1.75, WALL]);
  box(`blind-w-${k}`, 'wall', [-strip, 1.75, mid], [3, 1.75, WALL]);
}

// --- Raum ohne Öffnung im Erdgeschoss von Haus 2/2 (Wand-Test) --------------------------------
const SEALED_X = blockCenter(2) + 12;
const SEALED_Z = blockCenter(2) - 14;
box('sealed-w', 'wall', [SEALED_X - 2.2, 1.6, SEALED_Z], [WALL, 1.6, 2.4]);
box('sealed-e', 'wall', [SEALED_X + 2.2, 1.6, SEALED_Z], [WALL, 1.6, 2.4]);
box('sealed-s', 'wall', [SEALED_X, 1.6, SEALED_Z - 2.2], [2, 1.6, WALL]);
box('sealed-n', 'wall', [SEALED_X, 1.6, SEALED_Z + 2.2], [2, 1.6, WALL]);

// --- Verstecke --------------------------------------------------------------------------------
/** Ein Schrank an der Nordwand im Erdgeschoss, Front nach Süden. */
function closet(i: number, j: number): void {
  const x = blockCenter(i) + 12;
  const z = blockCenter(j) + INNER - 0.4;
  const id = HIDE_SPOT_ID_BASE + hideSpots.length;
  box(`closet-${i}${j}`, 'block', [x, 1, z], [0.5, 1, 0.4]);
  hideSpots.push({
    id,
    kind: 'closet',
    anchor: [x, 0.05, z],
    exit: [x, 0.05, z - 1.3],
    exitYaw: YAW_SOUTH,
    slit: {
      origin: [x, 1.5, z - 0.5],
      yaw: YAW_SOUTH,
      halfAngle: SLIT_HALF_ANGLE,
      halfPitch: SLIT_HALF_PITCH,
    },
  });
}
for (let j = 1; j <= 4; j++) {
  for (let i = 1; i <= 4; i++) closet(i, j);
}

/** Eine Kiste am Straßenrand. dx, dz: wohin ihre Front zeigt (zur Straßenmitte). */
function crate(x: number, z: number, dx: number, dz: number, yaw: number): void {
  const index = hideSpots.length;
  box(`crate-${index}`, 'block', [x, 0.7, z], [0.6, 0.7, 0.6]);
  hideSpots.push({
    id: HIDE_SPOT_ID_BASE + index,
    kind: 'crate',
    anchor: [x, 0.05, z],
    exit: [x + dx * 1.4, 0.05, z + dz * 1.4],
    exitYaw: yaw,
    slit: {
      origin: [x + dx * 0.7, 1, z + dz * 0.7],
      yaw,
      halfAngle: SLIT_HALF_ANGLE,
      halfPitch: SLIT_HALF_PITCH,
    },
  });
}
crate(6, 20, -1, 0, YAW_WEST);
crate(-6, -20, 1, 0, YAW_EAST);
crate(20, 6, 0, -1, YAW_SOUTH);
crate(-20, -6, 0, 1, YAW_NORTH);
crate(58, 20, 1, 0, YAW_EAST);
crate(-58, -20, -1, 0, YAW_WEST);
crate(20, 58, 0, 1, YAW_NORTH);
crate(-20, -58, 0, -1, YAW_SOUTH);

// --- Spawns: Crew im Südwesten, Polizei im Nordosten, jeweils auf einer Kreuzung. Dazwischen
// liegen die mittleren Häuser, die Gruppen sehen sich beim Einstieg nicht. --------------------
const SPAWN_RING: readonly (readonly [number, number])[] = [
  [0, 3],
  [2.121, 2.121],
  [3, 0],
  [2.121, -2.121],
  [0, -3],
  [-2.121, -2.121],
  [-3, 0],
  [-2.121, 2.121],
];
const crewSpawns: SpawnPoint[] = SPAWN_RING.map(([x, z], index) => ({
  position: [-64 + x, 0.05, -64 + z],
  yaw: (index * 8192) & 0xffff,
  side: 'crew',
}));
const policeSpawns: SpawnPoint[] = SPAWN_RING.map(([x, z], index) => ({
  position: [64 + x, 0.05, 64 + z],
  yaw: (index * 8192) & 0xffff,
  side: 'police',
}));

const lightZones: ZoneDef[] = [
  // Die Hauptachse und die mittlere Querstraße sind beleuchtet, ebenso die vier mittleren Häuser.
  { center: [0, 4, 0], halfExtents: [8, 6, HALF] },
  { center: [0, 4, 0], halfExtents: [76, 6, 8] },
  { center: [-32, 4, -32], halfExtents: [HOUSE, 4, HOUSE] },
  { center: [32, 4, -32], halfExtents: [HOUSE, 4, HOUSE] },
  { center: [-32, 4, 32], halfExtents: [HOUSE, 4, HOUSE] },
  { center: [32, 4, 32], halfExtents: [HOUSE, 4, HOUSE] },
];

export const FOGTEST_LEVEL: LevelDef = {
  id: 2,
  name: 'Blockviertel',
  killY: -25,
  // Reihenfolge ist fest: erst Crew, dann Polizei (siehe LevelDef.spawns).
  spawns: [...crewSpawns, ...policeSpawns],
  boxes,
  bounds: { center: [0, 20, 0], halfExtents: [HALF, 30, HALF] },
  doors,
  hideSpots,
  lightZones,
  // Seit M4: Schutzzonen um die Spawns beider Seiten (Prompt Kapitel 6), je eine Kreuzung.
  safeZones: [
    { side: 'crew', center: [-64, 2, -64], halfExtents: [6, 3, 6] },
    { side: 'police', center: [64, 2, 64], halfExtents: [6, 3, 6] },
  ],
};

/** Feste Punkte im Blockviertel, auf die sich Tests und Werkzeuge beziehen. */
export const FOGTEST_MARKS = Object.freeze({
  /** Raum ohne Öffnung: inside liegt darin, outside 5 m nördlich davon im selben Haus. */
  sealedRoom: Object.freeze({
    inside: [SEALED_X, 0.05, SEALED_Z] as Vec3,
    outside: [SEALED_X, 0.05, SEALED_Z + 5] as Vec3,
    center: [SEALED_X, 1.6, SEALED_Z] as Vec3,
    halfExtents: [2.4, 1.6, 2.4] as Vec3,
  }),
  /** Die freie Achse: 380 m ohne Hindernis entlang der Straße bei x = 0. */
  axis: Object.freeze({
    from: [0, 0.05, -190] as Vec3,
    to: [0, 0.05, 190] as Vec3,
  }),
  /** Die vier mittleren Blöcke: der "dichteste Bezirk" für den Lasttest. */
  denseBlocks: Object.freeze({
    center: [0, 4, 0] as Vec3,
    halfExtents: [56, 6, 56] as Vec3,
  }),
  /** Oberkanten der Laufflächen: Straße und Erdgeschoss, Obergeschoss, Dach. */
  floorHeights: Object.freeze([0, FLOOR_1, ROOF] as const),
});
