/**
 * Unabhängige Referenz für "mögliche Sicht" (docs/design/M3.md 8.3 Punkt 1b).
 *
 * Der Server entscheidet mit sieben Blickpunkten und fünf Zielpunkten pro Paar. Die Referenz
 * rechnet dieselbe Frage mit eigenem Code und großzügiger: Sie tastet den ganzen Bereich ab, in
 * dem die Kamera eines Betrachters innerhalb des Vorhalts sein kann (eine Kugel um den Kopf,
 * soweit sie von dort ohne Wand erreichbar ist), gegen die ganze verbreiterte Hülle des Ziels,
 * auf einem Gitter von 0,25 m. Findet auch sie keine freie Linie, hat der Server eine Figur
 * übertragen, die niemand sehen konnte.
 *
 * Die Referenz benutzt vom Server nur die Geometrie (SimWorld.raycast), keine Zeile aus
 * apps/game-server/src/visibility. Sie ist langsam und läuft nie im Server.
 */
import type { HideSpotDef, LevelDef } from '@heatrush/content';
import { CHASE, inSlit, type SimWorld } from '@heatrush/sim';

/** Eine Figur, wie der Mitschnitt sie pro Tick festhält. */
export interface ReferenceFigure {
  x: number;
  y: number;
  z: number;
  yaw: number;
  pitch: number;
  rttMs: number;
  detached: boolean;
  /**
   * Seit M5: sitzt in einem Fahrzeug. Die Lage ist der Sitzpunkt, die Kamera folgt dem Fahrzeug
   * (Verfolgerkamera), und der Vorhalt reicht so weit, wie das Fahrzeug fahren kann.
   */
  seated?: boolean;
}

export interface ReferenceParams {
  /** Vorhalt: Umlaufzeit plus Basis, begrenzt, mal Geschwindigkeit (Entwurf 4.2 Punkt 2). */
  leadBaseMs: number;
  leadMinMs: number;
  leadMaxMs: number;
  leadSpeed: number;
  /** Größter Abstand der Kamera vom Kopf: Abstand plus Schulterversatz. */
  cameraReach: number;
  /** Verbreiterung des Ziels zur Seite. */
  widen: number;
  /** Gitterweite der Abtastung. */
  grid: number;
  /** Wie viele Paare aus den beiden Gittern die dichte Stufe höchstens prüft. */
  densePairs: number;
  /**
   * Seit M5, Betrachter im Fahrzeug (Entwurf M5 4.9): So weit kann das Fahrzeug im Vorhalt
   * fahren, und so weit reicht die Sicht um den vorgehaltenen Punkt herum.
   */
  seatLead: number;
  seatAround: number;
}

export const DEFAULT_REFERENCE_PARAMS: ReferenceParams = Object.freeze({
  leadBaseMs: 200,
  leadMinMs: 250,
  leadMaxMs: 400,
  leadSpeed: 7,
  cameraReach: 2.7,
  widen: 1.3,
  grid: 0.25,
  densePairs: 20_000,
  // Großzügig über dem Entwurf (16 m und 6 m).
  seatLead: 17,
  seatAround: 6.5,
});

/** Die acht Richtungen im Grundriss (Einheitsvektoren). */
const COMPASS8: readonly (readonly [number, number])[] = [
  [0, 1],
  [Math.SQRT1_2, Math.SQRT1_2],
  [1, 0],
  [Math.SQRT1_2, -Math.SQRT1_2],
  [0, -1],
  [-Math.SQRT1_2, -Math.SQRT1_2],
  [-1, 0],
  [-Math.SQRT1_2, Math.SQRT1_2],
];

/** Auf welcher Stufe die Referenz eine freie Linie fand. */
export type ReferenceLevel = 'direct' | 'canonical' | 'dense';

const PIVOT = 1.6;
const CHEST = 1.3;
const FEET = 0.1;
const BODY_TOP = 1.8;
const ANGLE = Math.PI / 32768;
/** Abstand, den ein begrenzter Punkt von der Wand hält. */
const MARGIN = 0.05;

function mulberry(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 0x100000000;
  };
}

export class ReferenceVisibility {
  /** Strahlen seit dem Anlegen. */
  rays = 0;
  private readonly params: ReferenceParams;
  private readonly spots: readonly HideSpotDef[];
  private readonly doorIds: readonly number[];
  private doorKey = '';

  constructor(
    private readonly sim: SimWorld,
    level: LevelDef,
    params: Partial<ReferenceParams> = {},
  ) {
    this.params = { ...DEFAULT_REFERENCE_PARAMS, ...params };
    this.spots = level.hideSpots ?? [];
    this.doorIds = sim.occluderIds();
  }

  /** Stellt die Türen so, wie der Mitschnitt sie für einen Tick nennt. */
  setClosedDoors(closed: readonly number[]): void {
    const key = closed.join(',');
    if (key === this.doorKey) return;
    this.doorKey = key;
    const set = new Set(closed);
    for (const id of this.doorIds) this.sim.setOccluder(id, set.has(id));
  }

  /** Vorhalt eines Betrachters in Metern, auf 0,25 m aufgerundet wie im Server, plus Luft. */
  reach(rttMs: number): number {
    const p = this.params;
    const ms = Math.max(p.leadMinMs, Math.min(p.leadMaxMs, Math.max(0, rttMs) + p.leadBaseMs));
    return Math.ceil(((p.leadSpeed * ms) / 1000) * 4) / 4;
  }

  /** Das Versteck, in dem eine aus der Welt genommene Figur sitzt (sie steht auf dessen Anker). */
  hideSpotOf(figure: ReferenceFigure): HideSpotDef | null {
    if (!figure.detached) return null;
    for (const spot of this.spots) {
      if (
        Math.abs(spot.anchor[0] - figure.x) < 0.2 &&
        Math.abs(spot.anchor[2] - figure.z) < 0.2 &&
        Math.abs(spot.anchor[1] - figure.y) < 0.6
      ) {
        return spot;
      }
    }
    return null;
  }

  private free(
    ax: number,
    ay: number,
    az: number,
    bx: number,
    by: number,
    bz: number,
    layer: 'solid' | 'sight',
  ): boolean {
    const dx = bx - ax;
    const dy = by - ay;
    const dz = bz - az;
    const length = Math.sqrt(dx * dx + dy * dy + dz * dz);
    if (!(length > 1e-6)) return true;
    this.rays++;
    return this.sim.raycast(ax, ay, az, dx, dy, dz, length, layer) === null;
  }

  /** Wie weit ein Punkt vom Ursprung in eine Richtung kommt, bevor eine Wand ihn aufhält. */
  private travel(
    ox: number,
    oy: number,
    oz: number,
    dx: number,
    dy: number,
    dz: number,
    distance: number,
    layer: 'solid' | 'sight',
  ): number {
    this.rays++;
    const hit = this.sim.raycast(ox, oy, oz, dx, dy, dz, distance, layer);
    return hit ? Math.max(0, hit.distance - MARGIN) : distance;
  }

  /**
   * Kann viewer das Ziel in dieser Lage sehen, wenn man Vorhalt und Verbreiterung großzügig
   * auslegt? Liefert die Stufe, auf der eine freie Linie gefunden wurde, oder null.
   *
   * @param seed fester Startwert für die Auswahl der Gitterpaare
   */
  possible(viewer: ReferenceFigure, target: ReferenceFigure, seed: number): ReferenceLevel | null {
    const spot = this.hideSpotOf(viewer);
    // Wer aus der Welt genommen ist und in keinem Versteck sitzt (tot, Zelle), sieht nichts.
    if (viewer.detached && !spot) return null;
    // Ein Ziel, das nicht in der Welt ist, kann niemand sehen.
    if (target.detached) return null;
    const tx = target.x;
    const ty = target.y;
    const tz = target.z;

    // Zielpunkte: Kopf, Brust, Füße und die Brust in vier Richtungen verschoben, soweit frei.
    const points: number[] = [tx, ty + PIVOT, tz, tx, ty + CHEST, tz, tx, ty + FEET, tz];
    const side = (dx: number, dz: number): void => {
      const far = this.travel(tx, ty + CHEST, tz, dx, 0, dz, this.params.widen, 'solid');
      if (far > 0.01) points.push(tx + dx * far, ty + CHEST, tz + dz * far);
    };

    if (spot) return this.fromSlit(spot, target, points, side, seed);

    const ox = viewer.x;
    const oy = viewer.y + PIVOT;
    const oz = viewer.z;
    // Stufe 1: vom Kopf auf die drei festen Punkte.
    for (let index = 0; index < 9; index += 3) {
      if (this.free(ox, oy, oz, points[index]!, points[index + 1]!, points[index + 2]!, 'sight')) {
        return 'direct';
      }
    }

    // Stufe 2: die Blickpunkte des Entwurfs (Kopf, oben, vier Himmelsrichtungen, Kamera mit
    // und ohne Zielen), jeder von Wänden begrenzt, gegen alle Zielpunkte.
    const reach = this.reach(viewer.rttMs);
    side(0, 1);
    side(1, 0);
    side(0, -1);
    side(-1, 0);
    const eyes: number[] = [ox, oy, oz];
    const eye = (dx: number, dy: number, dz: number, distance: number): void => {
      const far = this.travel(ox, oy, oz, dx, dy, dz, distance, 'sight');
      if (far > 0.01) eyes.push(ox + dx * far, oy + dy * far, oz + dz * far);
    };
    eye(0, 1, 0, 1);
    const compass = this.params.cameraReach + reach;
    eye(0, 0, 1, compass);
    eye(1, 0, 0, compass);
    eye(0, 0, -1, compass);
    eye(-1, 0, 0, compass);
    const yaw = viewer.yaw * ANGLE;
    const pitch = viewer.pitch * ANGLE;
    const lookX = Math.sin(yaw) * Math.cos(pitch);
    const lookY = Math.sin(pitch);
    const lookZ = Math.cos(yaw) * Math.cos(pitch);
    for (const back of [2.2, 1.2]) {
      const cx = Math.cos(yaw) * 0.5 - lookX * back;
      const cy = -lookY * back;
      const cz = -Math.sin(yaw) * 0.5 - lookZ * back;
      const length = Math.sqrt(cx * cx + cy * cy + cz * cz);
      eye(cx / length, cy / length, cz / length, length + reach);
    }
    if (viewer.seated) this.seatEyes(ox, oy, oz, eyes);
    for (let e = 0; e < eyes.length; e += 3) {
      for (let p = 0; p < points.length; p += 3) {
        if (
          this.free(
            eyes[e]!,
            eyes[e + 1]!,
            eyes[e + 2]!,
            points[p]!,
            points[p + 1]!,
            points[p + 2]!,
            'sight',
          )
        ) {
          return 'canonical';
        }
      }
    }

    // Stufe 3: dichtes Gitter. Ein Blickpunkt zählt, wenn er vom Kopf aus ohne Wand erreichbar
    // ist, ein Zielpunkt, wenn er von der Brust aus erreichbar ist.
    const grid = this.params.grid;
    const radius = (viewer.seated ? Math.max(compass, this.seatRadius()) : compass) + grid;
    const steps = Math.ceil(radius / grid);
    const hull = this.params.widen + grid;
    const hullSteps = Math.ceil(hull / grid);
    const heightSteps = Math.round(BODY_TOP / grid);
    const random = mulberry(seed);
    const eyeOk = new Map<number, boolean>();
    const pointOk = new Map<number, boolean>();
    const span = steps * 2 + 1;
    const hullSpan = hullSteps * 2 + 1;
    for (let pair = 0; pair < this.params.densePairs; pair++) {
      const ix = Math.floor(random() * span) - steps;
      const iy = Math.floor(random() * span) - steps;
      const iz = Math.floor(random() * span) - steps;
      const jx = Math.floor(random() * hullSpan) - hullSteps;
      const jy = Math.floor(random() * (heightSteps + 1));
      const jz = Math.floor(random() * hullSpan) - hullSteps;
      if (ix * ix + iy * iy + iz * iz > steps * steps) continue;
      if (jx * jx + jz * jz > hullSteps * hullSteps) continue;
      const ex = ox + ix * grid;
      const ey = oy + iy * grid;
      const ez = oz + iz * grid;
      const eyeKey = (ix + steps) * span * span + (iy + steps) * span + (iz + steps);
      let ok = eyeOk.get(eyeKey);
      if (ok === undefined) {
        ok = this.free(ox, oy, oz, ex, ey, ez, 'sight');
        eyeOk.set(eyeKey, ok);
      }
      if (!ok) continue;
      const px = tx + jx * grid;
      const py = ty + jy * grid;
      const pz = tz + jz * grid;
      const pointKey = (jx + hullSteps) * hullSpan * 16 + jy * hullSpan + (jz + hullSteps);
      ok = pointOk.get(pointKey);
      if (ok === undefined) {
        ok = this.free(tx, ty + CHEST, tz, px, py, pz, 'solid');
        pointOk.set(pointKey, ok);
      }
      if (!ok) continue;
      if (this.free(ex, ey, ez, px, py, pz, 'sight')) return 'dense';
    }
    return null;
  }

  /** Größter Abstand eines Blickpunkts vom Kopf eines Insassen: Vorhalt, Umkreis, Kamera. */
  private seatRadius(): number {
    const p = this.params;
    return p.seatLead + p.seatAround + Math.hypot(CHASE.back, CHASE.up) + 1;
  }

  /**
   * Blickpunkte eines Betrachters im Fahrzeug, großzügig ohne Fahrtrichtung und Blick: die
   * Verfolgerkamera rundum, der Vorhalt in acht Richtungen und von dort der Umkreis, jeweils auf
   * Kopf- und auf Kamerahöhe. Jeder Punkt bleibt an der ersten Wand stehen, ein Punkt um den
   * vorgehaltenen Punkt an der Wand auf dem Weg dorthin.
   */
  private seatEyes(ox: number, oy: number, oz: number, eyes: number[]): void {
    const p = this.params;
    const lift = CHASE.up - CHASE.pivotUp;
    const up = this.travel(ox, oy, oz, 0, 1, 0, lift, 'sight');
    const heights = [oy, oy + up];
    for (const [dx, dz] of COMPASS8) {
      for (const height of heights) {
        for (const distance of [CHASE.back, p.seatAround, p.seatLead]) {
          const far = this.travel(ox, height, oz, dx, 0, dz, distance, 'sight');
          if (far > 0.01) eyes.push(ox + dx * far, height, oz + dz * far);
        }
      }
      // Vorgehalten in diese Richtung (wie das Fahrzeug fahren kann: an keiner Wand vorbei),
      // von dort auf Kamerahöhe der Umkreis in acht Richtungen.
      const lead = this.travel(ox, oy, oz, dx, 0, dz, p.seatLead, 'solid');
      const cx = ox + dx * lead;
      const cz = oz + dz * lead;
      const cy = oy + this.travel(cx, oy, cz, 0, 1, 0, lift, 'sight');
      for (const [sx, sz] of COMPASS8) {
        const far = this.travel(cx, cy, cz, sx, 0, sz, p.seatAround, 'sight');
        if (far > 0.01) eyes.push(cx + sx * far, cy, cz + sz * far);
      }
    }
  }

  /** Ein versteckter Betrachter sieht nur vom Schlitz aus und nur im Schlitz-Kegel. */
  private fromSlit(
    spot: HideSpotDef,
    target: ReferenceFigure,
    points: number[],
    side: (dx: number, dz: number) => void,
    seed: number,
  ): ReferenceLevel | null {
    const [ox, oy, oz] = spot.slit.origin;
    const sees = (px: number, py: number, pz: number): boolean =>
      inSlit(spot, { x: px, y: py, z: pz }) && this.free(ox, oy, oz, px, py, pz, 'sight');
    for (let index = 0; index < 9; index += 3) {
      if (sees(points[index]!, points[index + 1]!, points[index + 2]!)) return 'direct';
    }
    side(0, 1);
    side(1, 0);
    side(0, -1);
    side(-1, 0);
    for (let index = 9; index < points.length; index += 3) {
      if (sees(points[index]!, points[index + 1]!, points[index + 2]!)) return 'canonical';
    }
    const grid = this.params.grid;
    const hull = this.params.widen + grid;
    const hullSteps = Math.ceil(hull / grid);
    const heightSteps = Math.round(BODY_TOP / grid);
    const random = mulberry(seed);
    const pairs = Math.min(this.params.densePairs, 4000);
    for (let pair = 0; pair < pairs; pair++) {
      const jx = Math.floor(random() * (hullSteps * 2 + 1)) - hullSteps;
      const jy = Math.floor(random() * (heightSteps + 1));
      const jz = Math.floor(random() * (hullSteps * 2 + 1)) - hullSteps;
      if (jx * jx + jz * jz > hullSteps * hullSteps) continue;
      const px = target.x + jx * grid;
      const py = target.y + jy * grid;
      const pz = target.z + jz * grid;
      if (!this.free(target.x, target.y + CHEST, target.z, px, py, pz, 'solid')) continue;
      if (sees(px, py, pz)) return 'dense';
    }
    return null;
  }
}
