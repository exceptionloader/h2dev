/**
 * Schnittstellen der Sichtbarkeitsberechnung (docs/design/M3.md 4.2 und 4.3) und ihre zwei
 * einfachsten Fassungen: "alles sichtbar" und eine Tabelle "alles möglich". Die echte
 * Berechnung (pass.ts, inline.ts, worker.ts) und das gebackene PVS (pvs.ts) liegen daneben.
 *
 * NUR SERVERSEITIG. Nichts aus diesem Ordner darf in den Client gelangen (ESLint-Regel,
 * Vite-Plugin, check:bundle).
 */
import type { LevelDef, ZoneDef } from '@heatrush/content';
import type { VisStatsRow } from '../telemetry';

/**
 * Slots des Sichtbarkeits-Frames. Seit M5 (docs/design/M5.md 4.9) 384, in festen Bereichen:
 *   0..79     Figuren (nur sie sind Betrachter und haben eine Zeile)
 *   80..127   Welt-Ziele (Taschen, Hubschrauber, seit M5 auch Nagelgurte)
 *   128..247  Spielerfahrzeuge
 *   248..343  gestörte NPCs, 48 Paare aus echter Lage und Plan-Lage (Schattenregel)
 *   344..383  frei für Wachleute (M6)
 * Die Bereiche liegen fest, damit ein Slot allein sagt, was er ist: Der Worker kennt die Welt nicht.
 */
export const VIS_SLOTS = 384;
/** Figuren belegen nur die Slots 0 bis PLAYER_VIS_SLOTS - 1 (seit M4). */
export const PLAYER_VIS_SLOTS = 80;
/** Erster Slot eines Welt-Ziels. */
export const WORLD_TARGET_SLOT_BASE = PLAYER_VIS_SLOTS;
/** Zahl der Welt-Ziel-Slots. Ohne freien Slot gilt für eine Tasche PVS bis 30 m. */
export const WORLD_TARGET_SLOTS = 48;
/** Spielerfahrzeuge (seit M5): höchstens 120 gleichzeitig (4.2). */
export const VEHICLE_SLOT_BASE = WORLD_TARGET_SLOT_BASE + WORLD_TARGET_SLOTS;
export const VEHICLE_SLOTS = 120;
/**
 * Gestörte NPCs (seit M5): Slot NPC_SLOT_BASE + 2 × Paar ist die echte Lage, der folgende die
 * Plan-Lage. Ohne freies Paar beginnt keine Störung (4.4 Schattenregel).
 */
export const NPC_SLOT_BASE = VEHICLE_SLOT_BASE + VEHICLE_SLOTS;
export const NPC_SHADOW_PAIRS = 48;
/** Reserviert für Wachleute (M6). Bis dahin bleiben die Slots leer. */
export const GUARD_SLOT_BASE = NPC_SLOT_BASE + 2 * NPC_SHADOW_PAIRS;
export const GUARD_SLOTS = VIS_SLOTS - GUARD_SLOT_BASE;
/** Bytes des Verdecker-Bitsets: Platz für 512 Verdecker. */
export const VIS_OCCLUDER_BYTES = 64;

/** Ergebnis pro Paar aus Betrachter und Ziel (VisRow.state). */
export const VisBit = {
  /** Das Ziel kann für den Betrachter sichtbar sein oder werden (mit Vorhalt): übertragen. */
  Potential: 1,
  /** Echter Sichtkontakt: ein freier Strahl vom Kopf zu einem unverschobenen Punkt des Ziels. */
  Los: 2,
  /** Das Paar wurde nicht geprüft, es gilt die Rückfallregel (bis 60 m sichtbar). */
  Fallback: 4,
} as const;

/** Flags pro Slot im VisFrame. */
export const VisFlag = {
  /** Der Slot ist belegt und die Figur steht in der Welt: Sie kann gesehen werden. */
  Target: 1,
  /** Die Figur hat einen Betrachter, der Entitäten bekommt: Für sie wird eine Zeile gerechnet. */
  Viewer: 2,
  /** Die Figur zielt (kürzerer Kamera-Abstand). */
  Aiming: 4,
  /** Der Betrachter sitzt in einem Versteck: Er sieht nur durch den Schlitz (hideSpot). */
  Hidden: 8,
  /**
   * Seit M4 (docs/design/M4.md 4.11): Der Slot ist ein Welt-Ziel, ein Zielpunkt genau an der
   * Position, keine Wand-Beweise.
   */
  World: 16,
  /** Ziel am Himmel (Hubschrauber): nur Blickpunkte Kopf und Über-Kopf, PVS gilt nicht. */
  Sky: 32,
  /**
   * Seit M5 (4.9): Als Ziel ein Fahrzeug, als Betrachter eine Figur im Fahrzeug. Ziel: Dachmitte
   * und die 8 Ecken des Quaders (vehicle). Betrachter: Blickpunkte am Sitz und um das Fahrzeug.
   */
  Vehicle: 64,
  /**
   * Seit M5 (4.4, 4.9): Der Slot ist ein gestörter NPC. Ziel ohne Wand-Beweise, NPCs und
   * Fahrzeuge verdecken nie (8.2 Punkt 6).
   */
  Npc: 128,
} as const;

/**
 * Eingangsdaten eines Durchlaufs: alles, was die Berechnung über die Welt wissen darf. Der
 * Haupt-Thread füllt den Frame nach der Simulation des Ticks. Der Worker liest nie die World,
 * und im Frame steht nichts, das direkt von einem Client stammt: nur geprüfte Zahlen.
 *
 * Alle Felder sind nach Slot indiziert (Player.visSlot).
 */
export interface VisFrame {
  /** Tick, zu dem die Daten gehören. */
  tick: number;
  /**
   * Wetter und Tageszeit (packEnv: Wetter und Nacht). Die Sichtweite selbst steht pro Slot in
   * viewRange, mit Übergängen (seit M5 aus viewRangeAt).
   */
  env: number;
  /** Höchster belegter Slot plus 1. */
  count: number;
  /** Bitmaske aus VisFlag. 0: Slot ist frei oder die Figur ist nicht Teil der Welt. */
  flags: Uint8Array;
  /** Fußpunkt in Metern. */
  x: Float32Array;
  y: Float32Array;
  z: Float32Array;
  /** Blickrichtung des Betrachters in Protokoll-Einheiten (wie die Server-Kamera sie benutzt). */
  yaw: Uint16Array;
  pitch: Int16Array;
  /** Vorhalt des Betrachters in Metern (aus der gemessenen Umlaufzeit, begrenzt). */
  reach: Float32Array;
  /** So weit ist diese Figur als Ziel zu sehen (Wetter, Nacht, Mündungsfeuer), in Metern. */
  viewRange: Float32Array;
  /** Versteck des Betrachters (Objekt-ID), 0 = keins. Nur mit VisFlag.Hidden von Belang. */
  hideSpot: Uint16Array;
  /**
   * Seit M5: Lage eines Fahrzeugs als Quaternion (Ziel mit VisFlag.Vehicle) und Modell 1..7.
   * Für eine Figur im Fahrzeug (Betrachter mit VisFlag.Vehicle) das Fahrzeug, in dem sie sitzt:
   * sein Slot. Sonst 0. Tempo in m/s längs der Fahrtrichtung (Vorhalt, 4.9).
   */
  qx: Float32Array;
  qy: Float32Array;
  qz: Float32Array;
  qw: Float32Array;
  model: Uint8Array;
  vehicleSlot: Uint16Array;
  speed: Float32Array;
  /** Zählt jede Zustandsänderung eines Verdeckers (SimWorld.occluderRevision). */
  occluderRevision: number;
  /** Zustand der Verdecker als Bitset in der Reihenfolge von SimWorld.occluderIds(): 1 = aktiv. */
  occluders: Uint8Array;
}

export function createVisFrame(): VisFrame {
  return {
    tick: 0,
    env: 0,
    count: 0,
    flags: new Uint8Array(VIS_SLOTS),
    x: new Float32Array(VIS_SLOTS),
    y: new Float32Array(VIS_SLOTS),
    z: new Float32Array(VIS_SLOTS),
    yaw: new Uint16Array(VIS_SLOTS),
    pitch: new Int16Array(VIS_SLOTS),
    reach: new Float32Array(VIS_SLOTS),
    viewRange: new Float32Array(VIS_SLOTS),
    hideSpot: new Uint16Array(VIS_SLOTS),
    qx: new Float32Array(VIS_SLOTS),
    qy: new Float32Array(VIS_SLOTS),
    qz: new Float32Array(VIS_SLOTS),
    qw: new Float32Array(VIS_SLOTS).fill(1),
    model: new Uint8Array(VIS_SLOTS),
    vehicleSlot: new Uint16Array(VIS_SLOTS),
    speed: new Float32Array(VIS_SLOTS),
    occluderRevision: 0,
    occluders: new Uint8Array(VIS_OCCLUDER_BYTES),
  };
}

/** Letzte fertige Zeile eines Betrachters. */
export interface VisRow {
  /** Tick der Eingangsdaten, aus denen die Zeile gerechnet wurde. -1: noch keine Zeile. */
  tick: number;
  /** Bitmaske aus VisBit pro Ziel-Slot. */
  state: Uint8Array;
}

/**
 * Kennzahlen seit dem letzten Aufruf von stats().
 *
 * budgetExceeded heißt aus Gründen der Telemetrie so, zählt aber verschobene Paare
 * (PassCounters.deferredPairs): Paare, die ein Durchlauf wegen Strahlen-Budget oder Abbruchzeit
 * offen ließ, einmal pro Paar und Durchlauf. Ein Durchlauf im Budget zählt nichts, ein einziger
 * abgebrochener kann Hunderte zählen. Wie viele Durchläufe das Budget rissen, sagt
 * passCounters().overBudget der Backends. Davon getrennt zählt interest.ts den Zähler
 * vis_budget_exceeded_total: jeden Eintritt eines Paars in die Rückfallregel, einmal pro
 * Eintritt und nicht pro Tick.
 */
export type VisStats = VisStatsRow;

export function emptyVisStats(): VisStats {
  return {
    passes: 0,
    rays: 0,
    durationP50Ms: 0,
    durationP99Ms: 0,
    budgetExceeded: 0,
    fallbacks: 0,
    invalidPairs: 0,
    workerRestarts: 0,
  };
}

/**
 * Die Sichtbarkeitsberechnung hinter einer Schnittstelle. Es gibt sie im Haupt-Thread (Tests,
 * deterministisch) und in einem Worker (Produktion). Der Haupt-Thread wartet nie: row() liefert
 * immer die letzte fertige Zeile, und deren tick sagt, wie alt sie ist.
 */
export interface VisibilityBackend {
  /** Einmal pro Tick, nachdem alle Systeme gelaufen sind. Der Frame gehört weiter dem Aufrufer. */
  submit(frame: VisFrame): void;
  /** Letzte fertige Zeile dieses Betrachters. Gültig bis zum nächsten submit(). */
  row(viewerSlot: number): VisRow;
  /** Kennzahlen seit dem letzten Aufruf. Danach beginnt die Zählung neu. */
  stats(): VisStats;
  /** Gibt Worker und Puffer frei. */
  dispose(): void;
}

/**
 * Gebackene Tabelle "welche Zelle kann welche sehen" (Potentially Visible Set). Sie ist nur eine
 * Vorauswahl: Was sie ausschließt, wird nie übertragen, alles andere prüfen Strahlen.
 */
export interface Pvs {
  readonly levelId: number;
  /** Zelle zu einem Punkt. -1: keine gültige Zelle (außerhalb der Karte, in massiver Geometrie). */
  cellOf(x: number, y: number, z: number): number;
  /** Kann aus Zelle a irgendein Punkt in Zelle b gesehen werden? Symmetrisch. */
  canSee(a: number, b: number): boolean;
  /** IDs der Türen und Container, die aus dieser Zelle sichtbar sein können. */
  objectsFrom(cell: number): readonly number[];
}

/** Kantenlänge einer PVS-Zelle in Metern. */
export const PVS_CELL_SIZE = 16;

/** Grenzen eines Levels: die angegebenen oder die Hülle aller Quader mit Luft darüber. */
export function levelBounds(level: LevelDef): ZoneDef {
  if (level.bounds) return level.bounds;
  let minX = Infinity;
  let maxX = -Infinity;
  let minZ = Infinity;
  let maxZ = -Infinity;
  let maxY = -Infinity;
  for (const box of level.boxes) {
    // Großzügig: die Kugel um den Quader, damit gedrehte Quader sicher darin liegen.
    const reach = Math.hypot(box.halfExtents[0], box.halfExtents[1], box.halfExtents[2]);
    minX = Math.min(minX, box.center[0] - reach);
    maxX = Math.max(maxX, box.center[0] + reach);
    minZ = Math.min(minZ, box.center[2] - reach);
    maxZ = Math.max(maxZ, box.center[2] + reach);
    maxY = Math.max(maxY, box.center[1] + reach);
  }
  const top = maxY + 50;
  return {
    center: [(minX + maxX) / 2, (level.killY + top) / 2, (minZ + maxZ) / 2],
    halfExtents: [(maxX - minX) / 2, (top - level.killY) / 2, (maxZ - minZ) / 2],
  };
}

/**
 * Tabelle "alles möglich": Jede Zelle innerhalb der Grenzen kann jede sehen, und von überall
 * sind alle Objekte möglich. Für Tests der Sichtbarkeit ohne gebackene Datei und für die
 * Entwicklung mit PVS=off. Sie schließt nichts aus, die Strahlen entscheiden allein.
 */
export class OpenPvs implements Pvs {
  readonly levelId: number;
  private readonly bounds: ZoneDef;
  private readonly columns: number;
  private readonly rows: number;
  private readonly objects: readonly number[];

  constructor(level: LevelDef, objectIds: readonly number[]) {
    this.levelId = level.id;
    this.bounds = levelBounds(level);
    this.columns = Math.max(1, Math.ceil((this.bounds.halfExtents[0] * 2) / PVS_CELL_SIZE));
    this.rows = Math.max(1, Math.ceil((this.bounds.halfExtents[2] * 2) / PVS_CELL_SIZE));
    this.objects = Object.freeze([...objectIds]);
  }

  cellOf(x: number, y: number, z: number): number {
    const { center, halfExtents } = this.bounds;
    const dx = x - (center[0] - halfExtents[0]);
    const dz = z - (center[2] - halfExtents[2]);
    // Die Vergleiche schließen NaN aus.
    if (!(dx >= 0 && dx <= halfExtents[0] * 2 && dz >= 0 && dz <= halfExtents[2] * 2)) return -1;
    if (!(Math.abs(y - center[1]) <= halfExtents[1])) return -1;
    const column = Math.min(this.columns - 1, Math.floor(dx / PVS_CELL_SIZE));
    const row = Math.min(this.rows - 1, Math.floor(dz / PVS_CELL_SIZE));
    return row * this.columns + column;
  }

  canSee(a: number, b: number): boolean {
    return a >= 0 && b >= 0;
  }

  objectsFrom(cell: number): readonly number[] {
    return cell >= 0 ? this.objects : [];
  }
}

/**
 * Fassung "alles sichtbar": Jede Figur in der Welt ist für jeden Betrachter sichtbar, ohne
 * Strahlen und ohne Entfernung. Platzhalter, bis die echte Berechnung eingehängt ist, und
 * Vergleichsgröße für Tests. Nie für Produktion: Sie ist das Gegenteil von Fog-of-War.
 */
export class OpenVisibility implements VisibilityBackend {
  private readonly state = new Uint8Array(VIS_SLOTS);
  private readonly result: VisRow = { tick: -1, state: this.state };
  private passes = 0;

  submit(frame: VisFrame): void {
    this.result.tick = frame.tick;
    for (let slot = 0; slot < VIS_SLOTS; slot++) {
      this.state[slot] =
        (frame.flags[slot]! & VisFlag.Target) !== 0 ? VisBit.Potential | VisBit.Los : 0;
    }
    this.passes++;
  }

  row(viewerSlot: number): VisRow {
    // Niemand sieht sich selbst als Ziel. Die Zeile wird dafür nicht kopiert: Der Aufrufer
    // überspringt den eigenen Slot ohnehin.
    void viewerSlot;
    return this.result;
  }

  stats(): VisStats {
    const stats = emptyVisStats();
    stats.passes = this.passes;
    this.passes = 0;
    return stats;
  }

  dispose(): void {}
}
