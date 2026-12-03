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

export type BoxKind = 'ground' | 'wall' | 'block' | 'ramp' | 'stairs' | 'platform';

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
}

export const IDENTITY_QUAT: Quat = [0, 0, 0, 1];
