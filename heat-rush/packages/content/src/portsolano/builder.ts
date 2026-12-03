import type { TextKey } from '../i18n';
import {
  DOOR_ID_BASE,
  HIDE_SPOT_ID_BASE,
  type BoxDef,
  type BoxKind,
  type DoorDef,
  type HideSpotDef,
  type Quat,
  type SafeZoneDef,
  type Side,
  type SpawnPoint,
  type Vec3,
  type ZoneDef,
} from '../level';
import { TILE_ORIGIN, TILE_SIZE } from './layout';

/**
 * Werkzeug, mit dem die Module der Bezirke Port Solano bauen. Alle Zahlen laufen durch
 * Math.fround: Die Kacheln speichern float32, so liefert decodeTile genau die Quader zurück, die
 * hier entstehen, und die Tabelle der Sichtbarkeit sieht dieselbe Welt wie Server und Client.
 *
 * Winkel gibt es nur als Vielfache von 7,5° aus einer Tabelle fester Zahlen. Math.sin und
 * Math.cos liefern je nach Engine andere letzte Bits (Kapitel 8.4), die Kacheln müssen auf jeder
 * Maschine dieselben Bytes haben.
 */

/**
 * Ab welcher Darstellungs-Stufe ein Quader fehlt: 0 nur in der vollen Stufe (bis 256 m),
 * 1 auch in den Gebäudehüllen (bis 700 m), 2 auch in der Silhouette des Bezirks.
 */
export type Detail = 0 | 1 | 2;

/** Ein Quader der Quelle: Kollision (außer deco) und Darstellung mit Material. */
export interface MapBox extends BoxDef {
  mat: number;
  detail: Detail;
}

/** sin(k · 7,5°) für k = 0..12. */
const SIN_STEPS: readonly number[] = [
  0, 0.13052619222005157, 0.25881904510252074, 0.3826834323650898, 0.49999999999999994,
  0.6087614290087207, 0.7071067811865475, 0.7933533402912352, 0.8660254037844386,
  0.9238795325112867, 0.9659258262890683, 0.9914448613738104, 1,
];

/** Sinus eines Vielfachen von 7,5° (48 Schritte = 360°). */
export function sinSteps(steps: number): number {
  const k = ((steps % 48) + 48) % 48;
  const quadrant = Math.floor(k / 12);
  const rest = k - quadrant * 12;
  const folded = (quadrant & 1) === 1 ? 12 - rest : rest;
  const value = SIN_STEPS[folded]!;
  return quadrant >= 2 ? -value : value;
}

export function cosSteps(steps: number): number {
  return sinSteps(steps + 12);
}

/**
 * Drehung um die senkrechte Achse, Blickrichtung in Schritten zu 15° im Uhrzeigersinn von
 * Norden: Die lokale z-Achse des Quaders zeigt danach in diese Richtung.
 */
export function yawQuat(steps15: number): Quat | undefined {
  const half = ((steps15 % 24) + 24) % 24;
  if (half === 0) return undefined;
  return [0, sinSteps(half), 0, cosSteps(half)];
}

/** Richtung (x, z) einer Blickrichtung in Schritten zu 15°. */
export function yawDir(steps15: number): { dx: number; dz: number } {
  return { dx: sinSteps(2 * steps15), dz: cosSteps(2 * steps15) };
}

/** Rampe mit 5° Neigung, steigt in +z an (Drehung um x um -5°). */
export const RAMP_5_UP_Z: Quat = [-0.043619387365336, 0, 0, 0.9990482215818578];
/** Rampe mit 5° Neigung, steigt in -z an. */
export const RAMP_5_DOWN_Z: Quat = [0.043619387365336, 0, 0, 0.9990482215818578];
export const SIN_5 = 0.08715574274765817;
export const COS_5 = 0.9961946980917455;

/** Blickrichtungen in Protokoll-Einheiten (65536 = 360°). */
export const YAW_NORTH = 0;
export const YAW_EAST = 16384;
export const YAW_SOUTH = 32768;
export const YAW_WEST = 49152;

/** Achsenrichtung einer Seite eines Rechtecks: Normale nach außen. */
export type Side4 = 'n' | 's' | 'e' | 'w';

export function sideNormal(side: Side4): { dx: number; dz: number; yaw: number } {
  switch (side) {
    case 'n':
      return { dx: 0, dz: 1, yaw: YAW_NORTH };
    case 's':
      return { dx: 0, dz: -1, yaw: YAW_SOUTH };
    case 'e':
      return { dx: 1, dz: 0, yaw: YAW_EAST };
    case 'w':
      return { dx: -1, dz: 0, yaw: YAW_WEST };
  }
}

/** Sichtbares Ausstattungsstück mit Standpunkt davor (Theke, Automat, Garage). */
export interface Fixture {
  /** Fußpunkt der Figur, die es benutzt, auf dem Boden davor. */
  stand: Vec3;
  /** Mitte der Fläche, an der man es benutzt (Kasse, Bildschirm). */
  face: Vec3;
  /** Blickrichtung der Fläche nach außen (zur Figur) in Protokoll-Einheiten. */
  yaw: number;
  district: number;
}

/** Ein Gebäude mit Innenraum (Lagerhalle, Club, Wache): für Container und Verstecke. */
export interface HallMark {
  center: Vec3;
  halfExtents: Vec3;
  district: number;
  /** Seiten mit Tür. */
  doors: readonly Side4[];
}

/** Garage als Gebäude: Bedienpunkt vorn und der Stellplatz davor. */
export interface GarageMark {
  type: 1 | 2;
  /** Bedienpunkt (Säule an der Einfahrt), 1 m über dem Boden. */
  terminal: Vec3;
  /** Mitte des Stellplatzes am Boden und Ausrichtung des Fahrzeugs. */
  bay: Vec3;
  bayYaw: number;
  district: number;
}

/** Geschlossene Gebäudehülle eines Heist-Orts (Kapitel 5, Innenräume in M6). */
export interface LandmarkMark {
  nameKey: TextKey;
  center: Vec3;
  halfExtents: Vec3;
}

export interface StationMark {
  nameKey: TextKey;
  /** Mitte der Wache am Boden. */
  center: Vec3;
}

export interface GasStationMark {
  counter: Fixture;
  pumps: readonly Vec3[];
}

/** Öffentliche Punkte der Karte: sichtbare Geometrie, nichts Geheimes. */
export interface MapMarks {
  kiosks: Fixture[];
  gasStations: GasStationMark[];
  atms: Fixture[];
  halls: HallMark[];
  garages: GarageMark[];
  landmarks: LandmarkMark[];
  stations: StationMark[];
  /** Mitten der Spawn-Plätze der Crew (Südstadt, Alter Hafen, Eisenwerk). */
  crewSpawns: Vec3[];
  /** Zellen im Zellentrakt des Hauptquartiers: Fußpunkt in der Zelle, Blick zur Tür. */
  jailCells: { position: Vec3; yaw: number }[];
}

const f = Math.fround;

function vec(x: number, y: number, z: number): Vec3 {
  return [f(x), f(y), f(z)];
}

/** Halbe Maße einer Tür in einer Wand längs x (Öffnung 1,4 × 2,2 m). */
export const DOOR_HALF_WIDTH = 0.7;
export const DOOR_HEIGHT = 2.2;
export const WALL_HALF = 0.2;
/**
 * Abstand der Schrankfront von der Grenze einer Halle (hall x0..x1): Wand 0,4 m plus Schrank
 * 0,8 m tief. So steht der Schrank an der Innenseite der Wand, nicht in ihr.
 */
export const CLOSET_INSET = 2 * WALL_HALF + 0.8;

/** Sehschlitz der Verstecke wie im Blockviertel: 30° seitlich, 15° nach oben und unten. */
const SLIT_HALF_ANGLE = 5461;
const SLIT_HALF_PITCH = 2731;

export class MapBuilder {
  readonly boxes: MapBox[] = [];
  readonly doors: DoorDef[] = [];
  readonly hideSpots: HideSpotDef[] = [];
  readonly lightZones: ZoneDef[] = [];
  readonly safeZones: SafeZoneDef[] = [];
  readonly crewSpawns: SpawnPoint[] = [];
  readonly policeSpawns: SpawnPoint[] = [];
  readonly marks: MapMarks = {
    kiosks: [],
    gasStations: [],
    atms: [],
    halls: [],
    garages: [],
    landmarks: [],
    stations: [],
    crewSpawns: [],
    jailCells: [],
  };
  private readonly counters = new Map<string, number>();

  /**
   * geometry = false: nur Türen, Verstecke, Zonen, Spawns und Punkte, keine Quader. So bekommt
   * der Client die Level-Daten, ohne die ganze Stadt im Speicher zu bauen (die Quader lädt er
   * als Kacheln).
   */
  constructor(readonly geometry: boolean) {}

  private nextId(prefix: string): string {
    const n = this.counters.get(prefix) ?? 0;
    this.counters.set(prefix, n + 1);
    return `${prefix}${n.toString(36)}`;
  }

  /** Ein Quader um einen Mittelpunkt. */
  box(
    prefix: string,
    kind: BoxKind,
    mat: number,
    detail: Detail,
    center: readonly [number, number, number],
    half: readonly [number, number, number],
    rotation?: Quat,
  ): void {
    if (!this.geometry) return;
    const box: MapBox = {
      id: this.nextId(prefix),
      kind,
      center: vec(center[0], center[1], center[2]),
      halfExtents: vec(half[0], half[1], half[2]),
      mat,
      detail,
    };
    if (rotation) box.rotation = [f(rotation[0]), f(rotation[1]), f(rotation[2]), f(rotation[3])];
    this.boxes.push(box);
  }

  /** Achsenparalleler Quader aus seinen Grenzen. */
  aabb(
    prefix: string,
    kind: BoxKind,
    mat: number,
    detail: Detail,
    x0: number,
    x1: number,
    y0: number,
    y1: number,
    z0: number,
    z1: number,
  ): void {
    if (!(x1 > x0 && y1 > y0 && z1 > z0)) {
      throw new Error(`Quader ${prefix} ohne Ausdehnung: ${x0}..${x1}, ${y0}..${y1}, ${z0}..${z1}`);
    }
    this.box(
      prefix,
      kind,
      mat,
      detail,
      [(x0 + x1) / 2, (y0 + y1) / 2, (z0 + z1) / 2],
      [(x1 - x0) / 2, (y1 - y0) / 2, (z1 - z0) / 2],
    );
  }

  /**
   * Flache Platte (Boden, Straße, Wasser), an den Kachelgrenzen geteilt. So gehört jedes Stück
   * genau einer Kachel, und an einer Grenze stoßen nur Oberseiten in derselben Höhe aneinander.
   */
  slab(
    prefix: string,
    kind: BoxKind,
    mat: number,
    detail: Detail,
    x0: number,
    x1: number,
    z0: number,
    z1: number,
    top: number,
    bottom: number,
  ): void {
    if (!this.geometry) return;
    const xs = splitAtTiles(x0, x1);
    const zs = splitAtTiles(z0, z1);
    for (let a = 0; a + 1 < zs.length; a++) {
      for (let b = 0; b + 1 < xs.length; b++) {
        this.aabb(prefix, kind, mat, detail, xs[b]!, xs[b + 1]!, bottom, top, zs[a]!, zs[a + 1]!);
      }
    }
  }

  /** Schaltbare Tür (Verdecker) in einer Öffnung. */
  door(center: Vec3, halfExtents: Vec3, closed: boolean): number {
    const id = DOOR_ID_BASE + this.doors.length;
    this.doors.push({
      id,
      center: vec(center[0], center[1], center[2]),
      halfExtents: vec(halfExtents[0], halfExtents[1], halfExtents[2]),
      closed,
    });
    return id;
  }

  /**
   * Wand längs einer Achse von from bis to mit Türöffnungen (Mitten in openings). axis 'x': die
   * Wand liegt bei z = at und läuft in x. Jede Öffnung bekommt eine Tür.
   */
  wall(
    prefix: string,
    mat: number,
    axis: 'x' | 'z',
    at: number,
    from: number,
    to: number,
    height: number,
    openings: readonly { at: number; closed: boolean }[] = [],
  ): void {
    const sorted = [...openings].sort((a, b) => a.at - b.at);
    let cursor = from;
    const piece = (a: number, b: number, y0: number, y1: number): void => {
      if (b - a < 1e-6) return;
      if (axis === 'x') {
        this.aabb(prefix, 'wall', mat, 1, a, b, y0, y1, at - WALL_HALF, at + WALL_HALF);
      } else {
        this.aabb(prefix, 'wall', mat, 1, at - WALL_HALF, at + WALL_HALF, y0, y1, a, b);
      }
    };
    for (const opening of sorted) {
      piece(cursor, opening.at - DOOR_HALF_WIDTH, 0, height);
      piece(opening.at - DOOR_HALF_WIDTH, opening.at + DOOR_HALF_WIDTH, DOOR_HEIGHT, height);
      const half: Vec3 =
        axis === 'x'
          ? [DOOR_HALF_WIDTH, DOOR_HEIGHT / 2, 0.1]
          : [0.1, DOOR_HEIGHT / 2, DOOR_HALF_WIDTH];
      const center: Vec3 =
        axis === 'x' ? [opening.at, DOOR_HEIGHT / 2, at] : [at, DOOR_HEIGHT / 2, opening.at];
      this.door(center, half, opening.closed);
      cursor = opening.at + DOOR_HALF_WIDTH;
    }
    piece(cursor, to, 0, height);
  }

  /**
   * Halle mit Innenraum: vier Wände, Dach, Türen in den Mitten der genannten Seiten. Die Wände
   * stehen innen an den Grenzen [x0, x1] × [z0, z1].
   */
  hall(
    prefix: string,
    district: number,
    x0: number,
    x1: number,
    z0: number,
    z1: number,
    height: number,
    mat: number,
    doors: readonly Side4[],
    closedDoors = true,
  ): HallMark {
    const midX = (x0 + x1) / 2;
    const midZ = (z0 + z1) / 2;
    const opening = (side: Side4, at: number): { at: number; closed: boolean }[] =>
      doors.includes(side) ? [{ at, closed: closedDoors }] : [];
    this.wall(prefix, mat, 'x', z0 + WALL_HALF, x0, x1, height, opening('s', midX));
    this.wall(prefix, mat, 'x', z1 - WALL_HALF, x0, x1, height, opening('n', midX));
    this.wall(
      prefix,
      mat,
      'z',
      x0 + WALL_HALF,
      z0 + 2 * WALL_HALF,
      z1 - 2 * WALL_HALF,
      height,
      opening('w', midZ),
    );
    this.wall(
      prefix,
      mat,
      'z',
      x1 - WALL_HALF,
      z0 + 2 * WALL_HALF,
      z1 - 2 * WALL_HALF,
      height,
      opening('e', midZ),
    );
    this.aabb(prefix, 'platform', 11, 1, x0, x1, height, height + 0.3, z0, z1);
    const mark: HallMark = {
      center: vec(midX, height / 2, midZ),
      halfExtents: vec((x1 - x0) / 2, height / 2, (z1 - z0) / 2),
      district,
      doors: [...doors],
    };
    this.marks.halls.push(mark);
    return mark;
  }

  /**
   * Schrank als Versteck an einer Innenwand. (x, z): Mitte der Front am Boden, side: wohin die
   * Front zeigt (in den Raum).
   */
  closet(x: number, z: number, side: Side4): void {
    const n = sideNormal(side);
    const cx = x - n.dx * 0.4;
    const cz = z - n.dz * 0.4;
    const half: readonly [number, number, number] = n.dx === 0 ? [0.5, 1, 0.4] : [0.4, 1, 0.5];
    this.box('cl', 'block', 18, 0, [cx, 1, cz], half);
    this.hideSpots.push({
      id: HIDE_SPOT_ID_BASE + this.hideSpots.length,
      kind: 'closet',
      anchor: vec(cx, 0.05, cz),
      exit: vec(x + n.dx * 0.9, 0.05, z + n.dz * 0.9),
      exitYaw: n.yaw,
      slit: {
        origin: vec(x + n.dx * 0.1, 1.5, z + n.dz * 0.1),
        yaw: n.yaw,
        halfAngle: SLIT_HALF_ANGLE,
        halfPitch: SLIT_HALF_PITCH,
      },
    });
  }

  /** Kiste als Versteck im Freien. (x, z): Mitte, side: Richtung der Front. */
  crate(x: number, z: number, side: Side4): void {
    const n = sideNormal(side);
    this.box('cr', 'block', 18, 0, [x, 0.7, z], [0.6, 0.7, 0.6]);
    this.hideSpots.push({
      id: HIDE_SPOT_ID_BASE + this.hideSpots.length,
      kind: 'crate',
      anchor: vec(x, 0.05, z),
      exit: vec(x + n.dx * 1.4, 0.05, z + n.dz * 1.4),
      exitYaw: n.yaw,
      slit: {
        origin: vec(x + n.dx * 0.7, 1, z + n.dz * 0.7),
        yaw: n.yaw,
        halfAngle: SLIT_HALF_ANGLE,
        halfPitch: SLIT_HALF_PITCH,
      },
    });
  }

  /** Beleuchteter Bereich (Kapitel 5, Nacht). */
  light(x0: number, x1: number, z0: number, z1: number, y0 = -1, y1 = 12): void {
    this.lightZones.push({
      center: vec((x0 + x1) / 2, (y0 + y1) / 2, (z0 + z1) / 2),
      halfExtents: vec((x1 - x0) / 2, (y1 - y0) / 2, (z1 - z0) / 2),
    });
  }

  /**
   * Spawn-Platz: acht Punkte im Kreis mit 3 m Radius um (x, z), alle nach außen blickend, und
   * eine Schutzzone von 16 × 16 m darum.
   */
  spawnGroup(side: Side, x: number, z: number): void {
    const ring: readonly (readonly [number, number])[] = [
      [0, 3],
      [2.121, 2.121],
      [3, 0],
      [2.121, -2.121],
      [0, -3],
      [-2.121, -2.121],
      [-3, 0],
      [-2.121, 2.121],
    ];
    const list = side === 'crew' ? this.crewSpawns : this.policeSpawns;
    ring.forEach(([dx, dz], index) => {
      list.push({ position: vec(x + dx, 0.05, z + dz), yaw: (index * 8192) & 0xffff, side });
    });
    this.safeZones.push({ side, center: vec(x, 3, z), halfExtents: vec(8, 4, 8) });
    if (side === 'crew') this.marks.crewSpawns.push(vec(x, 0, z));
  }
}

/** Teilt [a, b] an den Kachelgrenzen (Vielfache von 128 m ab -1024). */
export function splitAtTiles(a: number, b: number): number[] {
  const out = [a];
  const first = Math.floor((a - TILE_ORIGIN) / TILE_SIZE) + 1;
  for (let k = first; ; k++) {
    const border = TILE_ORIGIN + k * TILE_SIZE;
    if (border >= b - 1e-9) break;
    if (border > a + 1e-9) out.push(border);
  }
  out.push(b);
  return out;
}
