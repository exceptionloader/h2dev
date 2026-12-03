/**
 * Stellen für Straßensperren (docs/design/M5.md 2.1, 4.7). NUR SERVERSEITIG: Die Liste verriete,
 * wo Sperren möglich sind und wo nicht, und damit die Lage der Extraction-Punkte.
 *
 * Eine Stelle liegt in der Mitte eines Straßenstücks zwischen zwei Kreuzungen. Gültig ist sie nur
 * weiter als SITE_CLEARANCE von Spawns, Wachen und allen 6 Extraction-Punkten. Weil die Regel für
 * alle 6 Punkte gilt, verrät eine fehlende Stelle nicht, welche 4 Punkte gerade aktiv sind.
 */
import { SITE_ID_MAX } from '@heatrush/protocol';
import type { Vec3 } from '@heatrush/content';
import {
  COLUMNS,
  ROAD_HALF,
  ROWS,
  STREET_X,
  STREET_Z,
  districtAt,
  hasStreetX,
  hasStreetZ,
  type DistrictId,
} from './map';

/** Mindestabstand einer Stelle (Meter, waagerecht), wie limits.ptools.siteClearance. */
export const SITE_CLEARANCE = 50;

export interface RoadblockSite {
  /** siteId auf der Leitung, 1..SITE_ID_MAX. */
  id: number;
  /** Mitte der Fahrbahn am Boden. */
  position: Vec3;
  /** Richtung der Straße in rad (0 Nord-Süd, π/2 Ost-West). Die Sperre steht quer dazu. */
  yaw: number;
  /** Halbe Breite der Fahrbahn: So breit muss die Sperre sein. */
  halfWidth: number;
  district: DistrictId;
}

function far(x: number, z: number, blocked: readonly Vec3[], clearance: number): boolean {
  for (const point of blocked) {
    const dx = point[0] - x;
    const dz = point[2] - z;
    if (dx * dx + dz * dz <= clearance * clearance) return false;
  }
  return true;
}

/**
 * Alle gültigen Stellen, erst die Nord-Süd-Straßen, dann die Ost-West-Straßen, jeweils von
 * Süden nach Norden und von Westen nach Osten. blocked: Spawns, Wachen und Extraction-Punkte.
 */
export function buildRoadblockSites(
  blocked: readonly Vec3[],
  clearance = SITE_CLEARANCE,
): RoadblockSite[] {
  const sites: RoadblockSite[] = [];
  const add = (x: number, z: number, yaw: number): void => {
    if (!far(x, z, blocked, clearance)) return;
    if (sites.length >= SITE_ID_MAX) throw new Error('Mehr Stellen als siteIds');
    sites.push({
      id: sites.length + 1,
      position: [x, 0, z],
      yaw,
      halfWidth: ROAD_HALF,
      district: districtAt(x, z),
    });
  };
  for (let i = 0; i <= COLUMNS; i++) {
    for (let j = 0; j < ROWS; j++) {
      if (hasStreetX(i, j)) add(STREET_X[i]!, (STREET_Z[j]! + STREET_Z[j + 1]!) / 2, 0);
    }
  }
  for (let j = 0; j <= ROWS; j++) {
    for (let i = 0; i < COLUMNS; i++) {
      if (hasStreetZ(i, j)) add((STREET_X[i]! + STREET_X[i + 1]!) / 2, STREET_Z[j]!, Math.PI / 2);
    }
  }
  return sites;
}
