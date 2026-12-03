import type { BoxDef, LevelDef, Quat, SpawnPoint } from './level';

/**
 * Graybox-Testgelände (seit M1, ab M2 mit getrennten Spawns für Crew und Polizei).
 * Enthält alles, was die Bewegungs-Validierung abdecken muss: flachen Boden, niedrige Stufen
 * (automatisches Hochsteigen), Sprung-Hindernisse, hohe Wände, eine Treppe, eine begehbare
 * und eine zu steile Rampe, eine Plattform mit niedriger Decke und einen Abgrund.
 */

// Drehung um die X-Achse. Werte sind sin(θ/2) und cos(θ/2) als feste Literale.
/** 20° um X: Rampe steigt in +Z-Richtung an. */
const ROT_X_NEG_20: Quat = [-0.17364817766693033, 0, 0, 0.984807753012208];
/** 55° um X: zu steil zum Hochlaufen. */
const ROT_X_NEG_55: Quat = [-0.46174861323503386, 0, 0, 0.8870108331782217];

const HALF = 60;
const WALL_H = 4;

const boxes: BoxDef[] = [
  { id: 'ground', kind: 'ground', center: [0, -0.5, 0], halfExtents: [HALF, 0.5, HALF] },

  // Außenwände
  {
    id: 'wall-n',
    kind: 'wall',
    center: [0, WALL_H / 2, HALF],
    halfExtents: [HALF, WALL_H / 2, 0.5],
  },
  {
    id: 'wall-s',
    kind: 'wall',
    center: [0, WALL_H / 2, -HALF],
    halfExtents: [HALF, WALL_H / 2, 0.5],
  },
  {
    id: 'wall-e',
    kind: 'wall',
    center: [HALF, WALL_H / 2, 0],
    halfExtents: [0.5, WALL_H / 2, HALF],
  },
  // Die Westwand hat eine Lücke: Dahinter liegt ein Abgrund (Test für killY und Respawn).
  {
    id: 'wall-w-1',
    kind: 'wall',
    center: [-HALF, WALL_H / 2, -35],
    halfExtents: [0.5, WALL_H / 2, 25],
  },
  {
    id: 'wall-w-2',
    kind: 'wall',
    center: [-HALF, WALL_H / 2, 35],
    halfExtents: [0.5, WALL_H / 2, 25],
  },

  // Hindernisse östlich der Mitte
  { id: 'step-low', kind: 'block', center: [10, 0.15, 0], halfExtents: [2, 0.15, 2] }, // 0,30 m: Auto-Step
  { id: 'crate', kind: 'block', center: [16, 0.45, 0], halfExtents: [1, 0.45, 1] }, // 0,90 m: Sprung
  { id: 'pillar', kind: 'block', center: [22, 1.5, 0], halfExtents: [1, 1.5, 1] }, // 3,00 m: unüberwindbar
  { id: 'long-wall', kind: 'wall', center: [16, 1.5, 8], halfExtents: [8, 1.5, 0.25] },

  // Begehbare Rampe (20°) auf eine Plattform im Norden
  {
    id: 'ramp-walkable',
    kind: 'ramp',
    center: [0, 1.0261, 22.819],
    halfExtents: [2, 0.1, 3.2],
    rotation: ROT_X_NEG_20,
  },
  { id: 'platform', kind: 'platform', center: [0, 2, 30], halfExtents: [6, 0.15, 4.2] },
  // Zu steile Rampe (55°) neben der begehbaren
  {
    id: 'ramp-steep',
    kind: 'ramp',
    center: [10, 1.4, 22],
    halfExtents: [2, 0.1, 2],
    rotation: ROT_X_NEG_55,
  },

  // Niedriger Durchgang unter der Plattform (Test für Kopfkollision): lichte Höhe 1,85 m
  { id: 'tunnel-l', kind: 'wall', center: [-3, 0.925, 30], halfExtents: [0.25, 0.925, 4.2] },
  { id: 'tunnel-r', kind: 'wall', center: [3, 0.925, 30], halfExtents: [0.25, 0.925, 4.2] },

  // Enger Gang im Süden (0,9 m breit)
  { id: 'corridor-l', kind: 'wall', center: [-0.7, 1.25, -20], halfExtents: [0.25, 1.25, 6] },
  { id: 'corridor-r', kind: 'wall', center: [0.7, 1.25, -20], halfExtents: [0.25, 1.25, 6] },
];

// Treppe westlich der Mitte: 8 Stufen mit 0,25 m Höhe und 0,5 m Tiefe, steigt in -X-Richtung an.
const STEP_RISE = 0.25;
const STEP_RUN = 0.5;
for (let i = 0; i < 8; i++) {
  const height = STEP_RISE * (i + 1);
  boxes.push({
    id: `stair-${i}`,
    kind: 'stairs',
    center: [-10 - STEP_RUN * i - STEP_RUN / 2, height / 2, 0],
    halfExtents: [STEP_RUN / 2, height / 2, 2],
  });
}
boxes.push({ id: 'stair-top', kind: 'platform', center: [-17, 1, 0], halfExtents: [3, 1, 3] });

// Crew: acht Spawns im Kreis um die Mitte, Blick nach außen. Positionen als feste Literale.
const CREW_SPAWN_OFFSETS: readonly (readonly [number, number])[] = [
  [0, 4],
  [2.828, 2.828],
  [4, 0],
  [2.828, -2.828],
  [0, -4],
  [-2.828, -2.828],
  [-4, 0],
  [-2.828, 2.828],
];
const crewSpawns: SpawnPoint[] = CREW_SPAWN_OFFSETS.map(([x, z], index) => ({
  position: [x, 0.05, z],
  yaw: (index * 8192) & 0xffff,
  side: 'crew',
}));

// Polizei: vier Spawns auf der freien Fläche im Südosten, gut 40 m von der Crew entfernt.
// Von dort ist die Mitte ohne Hindernis zu sehen und in wenigen Sekunden zu erreichen.
// Blick zur Mitte (Nordwesten, 315°).
const POLICE_SPAWN_YAW = 57344;
const POLICE_SPAWN_POSITIONS: readonly (readonly [number, number])[] = [
  [28.5, -28.5],
  [31.5, -28.5],
  [28.5, -31.5],
  [31.5, -31.5],
];
const policeSpawns: SpawnPoint[] = POLICE_SPAWN_POSITIONS.map(([x, z]) => ({
  position: [x, 0.05, z],
  yaw: POLICE_SPAWN_YAW,
  side: 'police',
}));

export const GRAYBOX_LEVEL: LevelDef = {
  id: 1,
  name: 'Graybox-Testgelände',
  killY: -25,
  // Reihenfolge ist fest: erst Crew, dann Polizei (siehe LevelDef.spawns).
  spawns: [...crewSpawns, ...policeSpawns],
  boxes,
  // Seit M4: Schutzzonen um die Spawns beider Seiten (Prompt Kapitel 6).
  safeZones: [
    { side: 'crew', center: [0, 2, 0], halfExtents: [6, 3, 6] },
    { side: 'police', center: [30, 2, -30], halfExtents: [4, 3, 4] },
  ],
};
