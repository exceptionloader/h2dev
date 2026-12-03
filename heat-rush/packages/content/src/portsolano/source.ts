import type { BoxKind, DoorDef, HideSpotDef, SafeZoneDef, SpawnPoint, ZoneDef } from '../level';
import { pad } from './blocks';
import { MapBuilder, type MapBox, type MapMarks } from './builder';
import { buildCoast } from './coast';
import { buildCrown } from './crown';
import { buildHarbor } from './harbor';
import { buildHeadquarters } from './headquarters';
import { buildIronworks } from './ironworks';
import {
  COLUMNS,
  ROWS,
  SUPERBLOCKS,
  cellDistrict,
  cellPad,
  isWaterCell,
  padOf,
  superblockOf,
  type DistrictId,
  type SuperblockName,
} from './layout';
import { buildLots, LOT_CELLS } from './lots';
import { Mat } from './materials';
import { buildNeon } from './neon';
import { buildPalms } from './palms';
import { buildSouth } from './south';
import { buildStreets } from './streets';

/**
 * Die Quelle von Port Solano: ruft die Module in fester Reihenfolge. Gleiche Quelle ergibt auf
 * jeder Maschine dieselben Quader in derselben Reihenfolge (keine Zufallsquelle, keine Uhr).
 */

export interface PortSolanoSource {
  /** Alle Quader samt Darstellung (leer ohne geometry). */
  boxes: readonly MapBox[];
  doors: readonly DoorDef[];
  hideSpots: readonly HideSpotDef[];
  lightZones: readonly ZoneDef[];
  safeZones: readonly SafeZoneDef[];
  /** Crew zuerst, dann Polizei (wie LevelDef.spawns). */
  spawns: readonly SpawnPoint[];
  marks: MapMarks;
}

/** Bodenplatte der Blöcke je Bezirk: Art (Haftung) und Farbe. */
const DISTRICT_PADS: Readonly<Record<DistrictId, { kind: BoxKind; mat: number }>> = Object.freeze({
  1: { kind: 'sidewalk', mat: Mat.Sidewalk },
  2: { kind: 'ground', mat: Mat.Concrete },
  3: { kind: 'sidewalk', mat: Mat.Dark },
  4: { kind: 'ground', mat: Mat.Concrete },
  5: { kind: 'soft', mat: Mat.Grass },
  6: { kind: 'sidewalk', mat: Mat.Sidewalk },
  7: { kind: 'sidewalk', mat: Mat.Sidewalk },
});

const SUPERBLOCK_PADS: Readonly<Record<SuperblockName, { kind: BoxKind; mat: number }>> =
  Object.freeze({
    terminal: { kind: 'ground', mat: Mat.Concrete },
    railyard: { kind: 'ground', mat: Mat.Rock },
    refinery: { kind: 'ground', mat: Mat.Concrete },
    scrapyard: { kind: 'soft', mat: Mat.Sand },
    goldenTide: { kind: 'sidewalk', mat: Mat.Marking },
    crownTower: { kind: 'sidewalk', mat: Mat.White },
    villaLacroix: { kind: 'soft', mat: Mat.Grass },
    helipad: { kind: 'soft', mat: Mat.Grass },
    park: { kind: 'soft', mat: Mat.Grass },
  });

function buildPads(b: MapBuilder): void {
  const done = new Set<SuperblockName>();
  for (let j = 0; j < ROWS; j++) {
    for (let i = 0; i < COLUMNS; i++) {
      if (isWaterCell(i, j)) continue;
      const name = superblockOf(i, j);
      if (name !== null) {
        if (done.has(name)) continue;
        done.add(name);
        const style = SUPERBLOCK_PADS[name];
        pad(b, padOf(SUPERBLOCKS[name]), style.kind, style.mat);
        continue;
      }
      if (LOT_CELLS.some((c) => c.i === i && c.j === j)) {
        pad(b, cellPad(i, j), 'road', Mat.Asphalt);
        continue;
      }
      const style = DISTRICT_PADS[cellDistrict(i, j)];
      pad(b, cellPad(i, j), style.kind, style.mat);
    }
  }
}

/**
 * Baut Port Solano. geometry = false liefert nur Türen, Verstecke, Zonen, Spawns und Punkte (für
 * LevelDef und Server-Inhalt), true dazu alle Quader (Kacheln, Tests, Bake).
 */
export function buildPortSolano(geometry: boolean): PortSolanoSource {
  const b = new MapBuilder(geometry);
  buildCoast(b);
  buildStreets(b);
  buildPads(b);
  buildHeadquarters(b);
  buildCrown(b);
  buildHarbor(b);
  buildNeon(b);
  buildIronworks(b);
  buildPalms(b);
  buildSouth(b);
  buildLots(b);
  return {
    boxes: b.boxes,
    doors: b.doors,
    hideSpots: b.hideSpots,
    lightZones: b.lightZones,
    safeZones: b.safeZones,
    spawns: [...b.crewSpawns, ...b.policeSpawns],
    marks: b.marks,
  };
}
