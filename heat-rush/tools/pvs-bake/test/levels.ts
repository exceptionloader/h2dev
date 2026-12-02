import {
  CONTAINER_ID_BASE,
  DOOR_ID_BASE,
  type BoxDef,
  type LevelDef,
  type Quat,
} from '@heatrush/content';
import type { ServerLevelDef } from '../src/server';

/** 20° um X: Rampe steigt in +Z-Richtung an (wie im Blockviertel). */
const ROT_X_NEG_20: Quat = [-0.17364817766693033, 0, 0, 0.984807753012208];

/**
 * Testlevel "Hof": 96 × 96 m, also 6 × 6 Spalten mit zwei Höhenlagen. Klein genug für einen
 * Bake in jedem Testlauf, und es enthält jeden Fall, den die Tabelle unterscheiden muss:
 *
 * - eine Wand über die ganze Karte und die ganze Höhe bei x = 16 (trennt West und Ost)
 * - einen massiven Klotz, der eine ganze Spalte füllt (Spalte 0/0)
 * - eine Plattform in 3,5 m Höhe mit Rampe (obere Höhenlage, gedrehter Quader)
 * - eine Innenwand mit Türöffnung und Tür, einen Container im Osten
 * - 4 m hohe Randmauern, damit laufende Figuren die Karte nicht verlassen
 */
const yardBoxes: BoxDef[] = [
  { id: 'ground', kind: 'ground', center: [0, -0.5, 0], halfExtents: [48, 0.5, 48] },
  { id: 'edge-n', kind: 'wall', center: [0, 2, 47.75], halfExtents: [48, 2, 0.25] },
  { id: 'edge-s', kind: 'wall', center: [0, 2, -47.75], halfExtents: [48, 2, 0.25] },
  { id: 'edge-e', kind: 'wall', center: [47.75, 2, 0], halfExtents: [0.25, 2, 47.5] },
  { id: 'edge-w', kind: 'wall', center: [-47.75, 2, 0], halfExtents: [0.25, 2, 47.5] },
  { id: 'divider', kind: 'wall', center: [16, 10, 0], halfExtents: [0.5, 20, 48] },
  { id: 'pillar', kind: 'block', center: [-40, 10, -40], halfExtents: [8, 20, 8] },
  { id: 'platform', kind: 'platform', center: [-24, 3.35, 24], halfExtents: [8, 0.15, 8] },
  {
    id: 'ramp',
    kind: 'ramp',
    center: [-24, 1.67603, 11.24],
    halfExtents: [1, 0.1, 5.1166],
    rotation: ROT_X_NEG_20,
  },
  { id: 'inner-w', kind: 'wall', center: [-20.35, 1.75, -16], halfExtents: [11.65, 1.75, 0.2] },
  { id: 'inner-e', kind: 'wall', center: [4.1, 1.75, -16], halfExtents: [11.4, 1.75, 0.2] },
];

export const YARD_LEVEL: LevelDef = {
  id: 900,
  name: 'Hof',
  killY: -10,
  spawns: [
    { position: [-24, 0.05, -30], yaw: 0, side: 'crew' },
    { position: [30, 0.05, 30], yaw: 32768, side: 'police' },
  ],
  boxes: yardBoxes,
  bounds: { center: [0, 10, 0], halfExtents: [48, 20, 48] },
  doors: [{ id: DOOR_ID_BASE, center: [-8, 1.1, -16], halfExtents: [0.7, 1.1, 0.1], closed: true }],
};

export const YARD_DOOR = DOOR_ID_BASE;
export const YARD_CONTAINER = CONTAINER_ID_BASE;

export const YARD_CONTENT: ServerLevelDef = {
  levelId: YARD_LEVEL.id,
  containers: [{ id: YARD_CONTAINER, kind: 1, position: [40, 1, 40], yaw: 0, table: 1 }],
  pvsLayers: [
    { name: 'ground', yMin: -10 },
    { name: 'upper', yMin: 3.3 },
  ],
};

/**
 * Testlevel "Streifen": 640 × 32 m, eine Höhenlage, 5 Kacheln zu 128 m hintereinander. Mit
 * einem Fenster von 2 Zellen berührt das Fenster der meisten Zellen eine geänderte Kachel am
 * Ende nicht: daran zeigt sich der Teil-Bake.
 *
 * @param extra zusätzliche Quader (die Änderung am Level)
 */
export function stripLevel(extra: readonly BoxDef[] = []): LevelDef {
  const boxes: BoxDef[] = [
    { id: 'ground', kind: 'ground', center: [0, -0.5, 0], halfExtents: [320, 0.5, 16] },
  ];
  // Alle 40 m eine Querwand mit einer Lücke, abwechselnd links und rechts.
  for (let index = 0; index < 15; index++) {
    const x = -280 + index * 40;
    const side = index % 2 === 0 ? 1 : -1;
    boxes.push({
      id: `cross-${index}`,
      kind: 'wall',
      center: [x, 1.75, side * 3],
      halfExtents: [0.2, 1.75, 13],
    });
  }
  return {
    id: 901,
    name: 'Streifen',
    killY: -10,
    spawns: [
      { position: [-300, 0.05, 0], yaw: 0, side: 'crew' },
      { position: [300, 0.05, 0], yaw: 0, side: 'police' },
    ],
    boxes: [...boxes, ...extra],
    bounds: { center: [0, 5, 0], halfExtents: [320, 15, 16] },
  };
}

export const STRIP_CONTENT: ServerLevelDef = {
  levelId: 901,
  containers: [],
  pvsLayers: [{ name: 'ground', yMin: -10 }],
};
