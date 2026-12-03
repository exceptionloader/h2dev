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

/**
 * Testlevel "Schacht": 128 × 128 m Boden mit einer Öffnung, über der ein Dach liegt (docs/OFFEN.md,
 * Abgrund unter einem Dach). Eine Senkrechte durch die Öffnung trifft das Dach, aber keinen Boden
 * darunter: Wer hineinläuft, fällt bis killY. Die Bodenplatte besteht aus vier Platten um die
 * Öffnung herum, 4 m hohe Randmauern halten laufende Figuren auf der Karte.
 *
 * @param hole Öffnung als [x0, x1, z0, z1]; das Dach steht 1 m über jeden Rand hinaus, 4 m hoch
 */
export function shaftLevel(hole: readonly [number, number, number, number]): LevelDef {
  const [x0, x1, z0, z1] = hole;
  const half = 64;
  const slab = (id: string, ax: number, bx: number, az: number, bz: number): BoxDef => ({
    id,
    kind: 'ground',
    center: [(ax + bx) / 2, -0.5, (az + bz) / 2],
    halfExtents: [(bx - ax) / 2, 0.5, (bz - az) / 2],
  });
  const boxes: BoxDef[] = [
    slab('ground-w', -half, x0, -half, half),
    slab('ground-e', x1, half, -half, half),
    slab('ground-s', x0, x1, -half, z0),
    slab('ground-n', x0, x1, z1, half),
    {
      id: 'roof',
      kind: 'platform',
      center: [(x0 + x1) / 2, 4.15, (z0 + z1) / 2],
      halfExtents: [(x1 - x0) / 2 + 1, 0.15, (z1 - z0) / 2 + 1],
    },
    { id: 'edge-n', kind: 'wall', center: [0, 2, half - 0.25], halfExtents: [half, 2, 0.25] },
    { id: 'edge-s', kind: 'wall', center: [0, 2, -half + 0.25], halfExtents: [half, 2, 0.25] },
    { id: 'edge-e', kind: 'wall', center: [half - 0.25, 2, 0], halfExtents: [0.25, 2, half - 0.5] },
    {
      id: 'edge-w',
      kind: 'wall',
      center: [-half + 0.25, 2, 0],
      halfExtents: [0.25, 2, half - 0.5],
    },
  ];
  return {
    id: 902,
    name: 'Schacht',
    killY: -10,
    spawns: [
      { position: [-40, 0.05, -40], yaw: 0, side: 'crew' },
      { position: [40, 0.05, 40], yaw: 0, side: 'police' },
    ],
    boxes,
    bounds: { center: [0, 5, 0], halfExtents: [half, 15, half] },
  };
}

export const SHAFT_CONTENT: ServerLevelDef = {
  levelId: 902,
  containers: [],
  pvsLayers: [{ name: 'ground', yMin: -10 }],
};
