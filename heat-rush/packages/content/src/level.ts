import type { TextKey } from './i18n';

/**
 * Level-Daten, die Client und Server teilen (statische Geometrie, Spawns, Türen, Verstecke).
 * Hier stehen KEINE geheimen Server-Daten (keine Loot-Tabellen, keine Container, keine
 * Sichtbarkeits-Tabellen, keine Event-Zeitpläne).
 */

export type Vec3 = readonly [x: number, y: number, z: number];
/** Quaternion als [x, y, z, w]. */
export type Quat = readonly [x: number, y: number, z: number, w: number];

/**
 * Seite eines Spielers. Dieselben Wörter stehen im Sitzungs-Ticket (Anspruch `side`).
 * Im Protokoll ist die Seite eine Zahl (`faction`). Die Umrechnung macht, wer beides kennt.
 */
export type Side = 'crew' | 'police';
export const SIDES: readonly Side[] = ['crew', 'police'];

export function isSide(value: unknown): value is Side {
  return value === 'crew' || value === 'police';
}

/**
 * Art eines Quaders. Seit M5 dazu: road (Fahrbahn), sidewalk (Gehweg), soft (Wiese, Sand: weniger
 * Haftung), water (Grund unter Wasser) und deco (nur Darstellung, ohne Kollision). Die Art bestimmt
 * in packages/sim den Untergrund eines Treffers (RayHit.surface), sonst nichts.
 */
export type BoxKind =
  | 'ground'
  | 'wall'
  | 'block'
  | 'ramp'
  | 'stairs'
  | 'platform'
  | 'road'
  | 'sidewalk'
  | 'soft'
  | 'water'
  | 'deco';

/** Alle Arten in fester Reihenfolge. Der Index ist die Nummer der Art in den Kacheln (tile.ts). */
export const BOX_KINDS: readonly BoxKind[] = Object.freeze([
  'ground',
  'wall',
  'block',
  'ramp',
  'stairs',
  'platform',
  'road',
  'sidewalk',
  'soft',
  'water',
  'deco',
]);

export function isBoxKind(value: unknown): value is BoxKind {
  return typeof value === 'string' && (BOX_KINDS as readonly string[]).includes(value);
}

export interface BoxDef {
  id: string;
  kind: BoxKind;
  center: Vec3;
  halfExtents: Vec3;
  /**
   * Drehung als Quaternion mit festen Zahlen-Literalen.
   * Bewusst keine Winkel, die erst zur Laufzeit mit Math.sin/cos umgerechnet werden:
   * Diese Funktionen liefern je nach JavaScript-Engine minimal andere Ergebnisse, und die
   * Kollisionsgeometrie muss auf Client und Server bitgleich sein.
   */
  rotation?: Quat;
}

export interface SpawnPoint {
  position: Vec3;
  /** Blickrichtung in Protokoll-Einheiten (65536 = 360°). */
  yaw: number;
  /** Wer hier einsteigt. Crew und Polizei starten nie am selben Ort. */
  side: Side;
}

/**
 * Feste IDs der Welt-Objekte auf der Leitung. Dieselben Zahlen stehen in packages/protocol
 * (DOOR_ID_BASE, HIDE_SPOT_ID_BASE, CONTAINER_ID_BASE). Sie stehen hier noch einmal, weil die
 * Level-Daten ohne das Protokoll auskommen. Ein Test in packages/sim hält beide Seiten gleich.
 */
export const DOOR_ID_BASE = 0xc000;
export const HIDE_SPOT_ID_BASE = 0xd000;
export const CONTAINER_ID_BASE = 0xe000;
export const OBJECTS_PER_KIND = 4096;
/** Mehr schaltbare Verdecker (Türen) verwaltet ein Level nicht. */
export const MAX_OCCLUDERS = 512;

/**
 * Eine Tür: ein Quader, der geschlossen Bewegung, Schüsse und Sicht blockiert und offen gar
 * nichts. Den Zustand schaltet nur der Server.
 */
export interface DoorDef {
  /** Objekt-ID auf der Leitung: DOOR_ID_BASE + laufende Nummer. */
  id: number;
  center: Vec3;
  halfExtents: Vec3;
  /** Wie bei BoxDef: nur feste Zahlen-Literale. */
  rotation?: Quat;
  /** Zustand zu Beginn der Runde. */
  closed: boolean;
}

export type HideSpotKind = 'closet' | 'crate';

/**
 * Ein Versteck (Schrank, Kiste). Ob jemand darin sitzt, weiß nur der Server: Dafür gibt es
 * kein Datenfeld, weder hier noch auf der Leitung.
 */
export interface HideSpotDef {
  /** Objekt-ID auf der Leitung: HIDE_SPOT_ID_BASE + laufende Nummer. */
  id: number;
  kind: HideSpotKind;
  /** Hier steht die versteckte Figur (Fußpunkt). Sie ist solange nicht Teil der Welt. */
  anchor: Vec3;
  /** Hier steht die Figur nach dem Verlassen (Fußpunkt, muss frei sein) mit dieser Blickrichtung. */
  exit: Vec3;
  exitYaw: number;
  /**
   * Sehschlitz: Aus dem Versteck sieht man nur von origin aus in einen Kegel um yaw. Winkel in
   * Protokoll-Einheiten (65536 = 360°). origin liegt außerhalb der Geometrie des Verstecks.
   */
  slit: { origin: Vec3; yaw: number; halfAngle: number; halfPitch: number };
}

/** Achsenparalleler Bereich (Grenzen des Levels, beleuchtete Zonen). */
export interface ZoneDef {
  center: Vec3;
  halfExtents: Vec3;
}

/**
 * Schutzzone an den Spawns einer Seite (seit M4, Prompt Kapitel 6): Wer darin steht, macht
 * keinen Schaden. Den Spawn-Schutz gibt es nur hier, mit Heat 0 und ohne Beute. Die Lage ist
 * nicht geheim: Jeder sieht die Spawns ohnehin beim Einstieg.
 */
export interface SafeZoneDef extends ZoneDef {
  side: Side;
}

/**
 * Seit M5: eine Kollisions-Kachel einer großen Karte. Die Datei liegt beim Client unter
 * `tiles/<level>/<file>` vom eigenen Ursprung, der Name trägt den Hash ihres Inhalts.
 */
export interface TileRef {
  tx: number;
  tz: number;
  /** Dateiname mit Hash, z. B. `3_7.1a2b3c4d.bin`. */
  file: string;
  /** Größe der Datei in Byte. */
  bytes: number;
}

/**
 * Seit M5: Raster der Kacheln. Kachel (tx, tz) deckt [originX + tx × 128, originX + (tx + 1) × 128)
 * mal dasselbe in z ab (TILE in packages/sim).
 */
export interface TiledDef {
  tilesX: 16;
  tilesZ: 16;
  originX: -1024;
  originZ: -1024;
  /** SHA-256 (hex) über das Manifest. Die ersten 4 Byte stehen als levelHash im Welcome. */
  manifestHash: string;
  tiles: readonly TileRef[];
}

/** Seit M5: ein Bezirk (Prompt Kapitel 5). Nicht geheim: Die Karte zeigt die Namen. */
export interface DistrictDef {
  id: 1 | 2 | 3 | 4 | 5 | 6 | 7;
  nameKey: TextKey;
  /** Fläche als Vereinigung achsenparalleler Bereiche. */
  area: readonly ZoneDef[];
  /** Name der Darstellungs-Kachel des Bezirks (ohne Stufe und Hash), z. B. `neon`. */
  chunk: string;
}

export interface LevelDef {
  id: number;
  name: string;
  /** Fällt eine Spielfigur unter diese Höhe, setzt der Server sie an einen Spawn zurück. */
  killY: number;
  /**
   * Alle Spawns, zuerst die der Crew, dann die der Polizei. Die Reihenfolge ist Teil der
   * Daten: Der Determinismus-Test und ältere Tests zählen die Spawns über diesen Index durch.
   * Jede Seite braucht mindestens einen Spawn.
   */
  spawns: readonly SpawnPoint[];
  boxes: readonly BoxDef[];
  /** Bereich, in dem sich Figuren aufhalten können (Raster der Sichtbarkeit). Ohne Angabe: aus boxes. */
  bounds?: ZoneDef;
  /** Türen als schaltbare Verdecker. Ohne Angabe: keine. */
  doors?: readonly DoorDef[];
  /** Verstecke. Ohne Angabe: keine. */
  hideSpots?: readonly HideSpotDef[];
  /** Beleuchtete Bereiche: Wer nachts hier steht, ist so weit zu sehen wie am Tag. */
  lightZones?: readonly ZoneDef[];
  /** Seit M4: Schutzzonen an den Spawns. Ohne Angabe: keine. */
  safeZones?: readonly SafeZoneDef[];
  /**
   * Seit M5: Die Geometrie liegt in Kacheln statt in boxes (dann leer). SimWorld.createTiled
   * baut die Welt, loadTile lädt die Kacheln nach.
   */
  tiled?: TiledDef;
  /** Seit M5: Bezirke. Ohne Angabe: keine. */
  districts?: readonly DistrictDef[];
  /**
   * Seit M5: Wasserspiegel. Darunter gilt die Regel für ungültige Positionen (Figuren) und ein
   * Fahrzeug wird zum Wrack. Ohne Angabe: kein Wasser.
   */
  waterY?: number;
}

export const IDENTITY_QUAT: Quat = [0, 0, 0, 1];

/**
 * Seit M5: Kennung der Level-Geometrie im Welcome (docs/design/M5.md 2.3). Die ersten 4 Byte des
 * Manifest-Hashs als u32 (big-endian, wie sie im Hex-Text stehen). Levels ohne Kacheln haben 0:
 * Ihre Geometrie liegt im Code und ändert sich nur mit dem Protokoll.
 */
export function levelHashOf(level: LevelDef): number {
  const hash = level.tiled?.manifestHash;
  if (hash === undefined) return 0;
  if (!/^[0-9a-f]{8}/.test(hash)) throw new Error(`Ungültiger Manifest-Hash in Level ${level.id}`);
  return Number.parseInt(hash.slice(0, 8), 16) >>> 0;
}
