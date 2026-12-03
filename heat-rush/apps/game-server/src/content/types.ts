/**
 * Level-Daten, die nur der Server kennt: Container mit ihrer Lage und Beute-Tabelle und die
 * Höhenlagen für das Raster der Sichtbarkeit. Was hier steht, erfährt ein Client nie im
 * Voraus: die Lage eines Containers erst, wenn er ihn sehen kann, den Inhalt erst, wenn er ihn
 * geöffnet hat.
 *
 * NUR SERVERSEITIG. Nichts aus diesem Ordner darf in den Client gelangen (ESLint-Regel,
 * Vite-Plugin, check:bundle).
 */
import type { Vec3 } from '@heatrush/content';

export interface ContainerDef {
  /** Objekt-ID auf der Leitung: CONTAINER_ID_BASE + laufende Nummer. */
  id: number;
  /** Art aus CONTAINER_KINDS (packages/content): bestimmt Namen und Dauer des Öffnens. */
  kind: number;
  position: Vec3;
  /** Ausrichtung in Protokoll-Einheiten (65536 = 360°). */
  yaw: number;
  /** Beute-Tabelle, aus der der Inhalt beim ersten Öffnen gewürfelt wird. */
  table: number;
}

/** Ein Eintrag einer Beute-Tabelle: Gegenstand und sein Gewicht beim Würfeln. */
export interface LootEntry {
  item: number;
  weight: number;
}

export interface LootTable {
  /** Zahl der Einträge im Container: gleich verteilt zwischen min und max (höchstens 12). */
  min: number;
  max: number;
  entries: readonly LootEntry[];
}

/** Eine Höhenlage des Sichtbarkeits-Rasters: Sie beginnt bei yMin und reicht bis zur nächsten. */
export interface PvsLayerDef {
  name: string;
  yMin: number;
}

export interface ServerLevelDef {
  levelId: number;
  containers: readonly ContainerDef[];
  /** Höhenlagen von unten nach oben. */
  pvsLayers: readonly PvsLayerDef[];
}
