/**
 * Server-Daten des Kioskviertels (Level 3, docs/design/M4.md 3.1): Delikt-Ziele, Kameras, die 6
 * Extraction-Punkte, die Beute-Arten mit Wert, Gewicht und Volumen und die Regeln je Ziel-Art.
 * Nichts davon steht im Client-Paket (Prompt 8.2): Die Lage der Punkte erfährt ein Räuber erst
 * über Self.Extract, wenn er Beute trägt, ein Polizist nur über Incident.
 *
 * NUR SERVERSEITIG. Nichts aus diesem Ordner darf in den Client gelangen (ESLint-Regel,
 * Vite-Plugin, check:bundle).
 */
// Testlevel: Ziele, Kameras und Punkte von Port Solano stehen in portsolano.server.ts (erzeugt).
import {
  CAMERA_ID_BASE,
  CRIME_TARGET_ID_BASE,
  CrimeTargetType,
  TICK_RATE,
  type CrimeTargetType as CrimeTargetTypeValue,
} from '@heatrush/protocol';
import { LOOP_LEVEL, LOOP_MARKS, type ExtractionPointId, type Vec3 } from '@heatrush/content';
import { FOGTEST_SERVER } from './fogtest.server';
import { serverLevelFor } from './index';
import type { ServerLevelDef } from './types';

/** Ein Delikt-Ziel: Kiosk-Kasse, Tankstellen-Kasse oder Geldautomat. */
export interface CrimeTargetDef {
  /** Objekt-ID auf der Leitung: CRIME_TARGET_ID_BASE + laufende Nummer. */
  id: number;
  type: CrimeTargetTypeValue;
  /** Zielpunkt für Reichweite und Sicht: knapp vor der Fläche, an der man steht. */
  position: Vec3;
  /** Ausrichtung in Protokoll-Einheiten (65536 = 360°). */
  yaw: number;
  /** Fester Schlüssel im Ledger (crime_events.target_key) für die sinkenden Erträge (8.5). */
  key: string;
}

/** Eine Kamera (docs/design/M4.md 4.4). In M4 immer aktiv. */
export interface CameraDef {
  /** Objekt-ID auf der Leitung: CAMERA_ID_BASE + laufende Nummer. */
  id: number;
  position: Vec3;
  /** Blickrichtung in Protokoll-Einheiten. */
  yaw: number;
  /** Halber Öffnungswinkel in Protokoll-Einheiten. */
  halfAngle: number;
  /** Reichweite in Metern. */
  range: number;
}

/** Ein Extraction-Punkt (Prompt Kapitel 5). Die Zone ist ein senkrechter Zylinder. */
export interface ExtractionPointDef {
  id: ExtractionPointId;
  /** Mitte der Zone am Boden. */
  center: Vec3;
  /** Waagerechter Radius der Zone in Metern. */
  radius: number;
  /** Nur zu Fuß (ab M5 von Belang). */
  footOnly: boolean;
  /** Nur kleine Beute: höchstens EXTRACT_SMALL_* (docs/design/M4.md 4.8). */
  smallOnly: boolean;
}

/** Eine Beute-Art. Werte in Cash, Gewicht in 0,1 kg, Volumen in 0,1 l (wie Self.Carry). */
export interface LootTypeDef {
  /** Gegenstand aus ITEMS (packages/content). */
  item: number;
  /** Kategorie im Ledger (items.category), für Hehler-Preise. */
  category: number;
  minValue: number;
  maxValue: number;
  weight: number;
  volume: number;
}

/** Regeln einer Ziel-Art (Tabelle in docs/design/M4.md 4.6). */
export interface CrimeTypeDef {
  /** Dauer des Aufbrechens in Ticks. */
  breakTicks: number;
  /** Braucht Brecheisen und eine Ladung. */
  needsPrybar: boolean;
  /**
   * Wann der Alarm kommt: nach alarmDelayTicks ab Beginn ('delayed'), sofort ('start') oder
   * still mit silentAlarmPct Prozent Wahrscheinlichkeit beim Abschluss ('silent').
   */
  alarm: 'delayed' | 'start' | 'silent';
  alarmDelayTicks: number;
  silentAlarmPct: number;
  /** Zahl der Stücke: gleich verteilt zwischen min und max. */
  minItems: number;
  maxItems: number;
  /** Beute-Arten, aus denen jedes Stück gleich verteilt gezogen wird. */
  loot: readonly number[];
  /** Nach so vielen Ticks ist ein leeres Ziel wieder bereit. */
  restockTicks: number;
}

export interface LoopServerLevelDef extends ServerLevelDef {
  crimeTargets: readonly CrimeTargetDef[];
  cameras: readonly CameraDef[];
  extractionPoints: readonly ExtractionPointDef[];
  crimeTypes: Readonly<Record<CrimeTargetTypeValue, CrimeTypeDef>>;
  /** Beute-Arten nach Gegenstand. */
  lootTypes: Readonly<Record<number, LootTypeDef>>;
}

/** Hat das Level Daten für den Crime-Loop? */
export function isLoopContent(content: ServerLevelDef): content is LoopServerLevelDef {
  return 'crimeTargets' in content;
}

const YAW_NORTH = 0;
const YAW_EAST = 16384;
const YAW_SOUTH = 32768;
const YAW_WEST = 49152;
/** 35° in Protokoll-Einheiten. */
const CAMERA_HALF_ANGLE = Math.round((35 / 360) * 65536);

/** Beute-Kategorien im Ledger (items.category): Der Hehler würfelt pro Kategorie einen Preis. */
const CATEGORY_CASH = 1;
const CATEGORY_GOODS = 2;
const CATEGORY_VALUABLES = 3;
const CATEGORY_ELECTRONICS = 4;
const CATEGORY_ART = 5;

/**
 * Werte, Gewichte und Volumen aller Beute-Arten, nach Gegenstand (ITEMS in packages/content). Sie
 * gelten in jedem Level: Auch Container (M3) geben ihre Stücke mit diesen Werten heraus. Startwerte
 * aus docs/design/M4.md 4.6, die Container-Beute ist geschätzt und wird im Playtest nachgestellt.
 */
export const LOOT_TYPES: Readonly<Record<number, LootTypeDef>> = Object.freeze({
  // Container (M3): Kasse, Spind, Kiste, Tresor.
  1: { item: 1, category: CATEGORY_CASH, minValue: 250, maxValue: 600, weight: 10, volume: 10 },
  2: { item: 2, category: CATEGORY_VALUABLES, minValue: 300, maxValue: 900, weight: 3, volume: 5 },
  3: { item: 3, category: CATEGORY_VALUABLES, minValue: 200, maxValue: 600, weight: 2, volume: 3 },
  4: {
    item: 4,
    category: CATEGORY_ELECTRONICS,
    minValue: 100,
    maxValue: 300,
    weight: 3,
    volume: 4,
  },
  5: {
    item: 5,
    category: CATEGORY_ELECTRONICS,
    minValue: 300,
    maxValue: 800,
    weight: 25,
    volume: 40,
  },
  6: {
    item: 6,
    category: CATEGORY_VALUABLES,
    minValue: 1500,
    maxValue: 3000,
    weight: 10,
    volume: 6,
  },
  7: { item: 7, category: CATEGORY_GOODS, minValue: 100, maxValue: 400, weight: 5, volume: 10 },
  8: { item: 8, category: CATEGORY_ART, minValue: 1000, maxValue: 4000, weight: 40, volume: 200 },
  // Kiosk: 2 bis 4 Stück zu 150 bis 400 Cash, je 0,5 kg.
  9: { item: 9, category: CATEGORY_CASH, minValue: 150, maxValue: 400, weight: 5, volume: 5 },
  10: { item: 10, category: CATEGORY_GOODS, minValue: 150, maxValue: 400, weight: 5, volume: 10 },
  11: { item: 11, category: CATEGORY_GOODS, minValue: 150, maxValue: 400, weight: 5, volume: 5 },
  // Tankstelle: 3 bis 6 Stück zu 250 bis 600 Cash, je 1 kg (Gegenstand 1, siehe oben).
  // Geldautomat: 4 bis 8 Kassetten zu 400 bis 900 Cash, je 2 kg.
  12: { item: 12, category: CATEGORY_CASH, minValue: 400, maxValue: 900, weight: 20, volume: 20 },
});

const CRIME_TYPES: Readonly<Record<CrimeTargetTypeValue, CrimeTypeDef>> = Object.freeze({
  [CrimeTargetType.Kiosk]: {
    breakTicks: 240,
    needsPrybar: false,
    alarm: 'delayed',
    alarmDelayTicks: 90,
    silentAlarmPct: 0,
    minItems: 2,
    maxItems: 4,
    loot: [9, 10, 11],
    restockTicks: 600 * TICK_RATE,
  },
  [CrimeTargetType.GasStation]: {
    breakTicks: 360,
    needsPrybar: false,
    alarm: 'start',
    alarmDelayTicks: 0,
    silentAlarmPct: 0,
    minItems: 3,
    maxItems: 6,
    loot: [1],
    restockTicks: 600 * TICK_RATE,
  },
  [CrimeTargetType.Atm]: {
    breakTicks: 600,
    needsPrybar: true,
    alarm: 'silent',
    alarmDelayTicks: 0,
    silentAlarmPct: 50,
    minItems: 4,
    maxItems: 8,
    loot: [12],
    restockTicks: 900 * TICK_RATE,
  },
});

const crimeTargets: CrimeTargetDef[] = [];

function target(
  type: CrimeTargetTypeValue,
  at: Vec3,
  dx: number,
  dy: number,
  dz: number,
  yaw: number,
): void {
  const index = crimeTargets.length;
  crimeTargets.push({
    id: CRIME_TARGET_ID_BASE + index,
    type,
    position: [at[0] + dx, at[1] + dy, at[2] + dz],
    yaw,
    key: `loop:${index}`,
  });
}

// Kassen: Zielpunkt knapp über der Theke (Oberkante 1 m), damit der Sichtstrahl sie nicht trifft.
for (const kiosk of LOOP_MARKS.kiosks) target(CrimeTargetType.Kiosk, kiosk, 0, 1.05, 0, YAW_NORTH);
target(CrimeTargetType.GasStation, LOOP_MARKS.gasStation, 0, 1.05, 0, YAW_NORTH);
// Geldautomaten: Zielpunkt knapp vor der Front auf Bedienhöhe. Der erste blickt nach Westen,
// der zweite nach Osten (siehe packages/content/src/loop.ts).
const [atmWest, atmEast] = LOOP_MARKS.atms;
if (atmWest) target(CrimeTargetType.Atm, atmWest, -0.35, 1.3, 0, YAW_WEST);
if (atmEast) target(CrimeTargetType.Atm, atmEast, 0.35, 1.3, 0, YAW_EAST);

const cameras: CameraDef[] = [];

function camera(position: Vec3, yaw: number): void {
  cameras.push({
    id: CAMERA_ID_BASE + cameras.length,
    position,
    yaw,
    halfAngle: CAMERA_HALF_ANGLE,
    range: 25,
  });
}

// Je eine Kamera unter der Decke hinter jeder Theke, eine über den Zapfsäulen und eine
// gegenüber jedem Geldautomaten.
for (const kiosk of LOOP_MARKS.kiosks) camera([kiosk[0], 3, kiosk[2] + 6], YAW_SOUTH);
camera([LOOP_MARKS.gasStation[0], 3, LOOP_MARKS.gasStation[2] + 6], YAW_SOUTH);
camera([118, 4, -168], YAW_EAST);
if (atmWest) camera([atmWest[0] - 8, 4, atmWest[2]], YAW_EAST);
if (atmEast) camera([atmEast[0] + 8, 4, atmEast[2]], YAW_WEST);

/**
 * Die 6 Punkte aus Prompt Kapitel 5, in den Straßen und auf einem Dach des Kioskviertels. Die
 * Zonen liegen frei von Sichtblenden. Punkt 6 (Abwasserkanal) nur zu Fuß und für kleine Beute.
 */
const extractionPoints: ExtractionPointDef[] = [
  { id: 1, center: [-184, 0, -100], radius: 6, footOnly: false, smallOnly: false },
  { id: 2, center: [80, 0, 184], radius: 6, footOnly: false, smallOnly: false },
  { id: 3, center: [184, 0, 80], radius: 6, footOnly: false, smallOnly: false },
  { id: 4, center: [-100, 0, -184], radius: 6, footOnly: false, smallOnly: false },
  { id: 5, center: [32, 7, 32], radius: 6, footOnly: false, smallOnly: false },
  { id: 6, center: [-128, 0, 96], radius: 3, footOnly: true, smallOnly: true },
];

export const LOOP_SERVER: LoopServerLevelDef = {
  levelId: LOOP_LEVEL.id,
  // Container und Höhenlagen wie im Blockviertel: Die Häuser sind dieselben.
  containers: FOGTEST_SERVER.containers,
  pvsLayers: FOGTEST_SERVER.pvsLayers,
  crimeTargets,
  cameras,
  extractionPoints,
  crimeTypes: CRIME_TYPES,
  lootTypes: LOOT_TYPES,
};

/**
 * Dasselbe wie serverLevelFor aus src/content/index.ts, das das Kioskviertel selbst kennt. Bleibt
 * für die Aufrufer aus M4-A (Shard, server.ts, Tests). Als Funktion und nicht als Konstante: Der
 * Import aus './index' ist zyklisch und darf erst beim Aufruf gelesen werden.
 */
export function serverContentFor(levelId: number, killY = -1000): ServerLevelDef {
  return serverLevelFor(levelId, killY);
}
