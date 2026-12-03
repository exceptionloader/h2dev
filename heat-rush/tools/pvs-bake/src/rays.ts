import type { SimWorld } from '@heatrush/sim';
import { BLOCKER_SHRINK, segmentHitsBox, type Geometry, type SolidBox } from './geometry';

/** So viele zuletzt blockierende Quader werden vor jeder Abfrage geprüft. */
const CACHE_SIZE = 8;

/**
 * Sichtlinien für den Bake. Jede Antwort "frei" kommt aus SimWorld.raycast, also aus derselben
 * Physik, mit der der Server später prüft.
 *
 * Die meisten Strahlen zwischen zwei Zellen enden am selben Hindernis. Deshalb merkt sich der
 * Prüfer die letzten blockierenden Quader und testet sie zuerst selbst. Das spart die Abfrage,
 * ändert aber kein Ergebnis: Der eigene Test meldet nur Strecken als blockiert, die tief genug
 * durch den Quader gehen (BLOCKER_SHRINK), dass auch die Physik sie blockiert. Das Ergebnis des
 * Bakes hängt damit nicht von der Reihenfolge der Strahlen oder der Zahl der Worker ab.
 */
export class RayCaster {
  /** Abfragen an die SimWorld. */
  rays = 0;
  /** Strahlen, die ohne Abfrage als blockiert feststanden. */
  shortcuts = 0;
  private readonly cache: SolidBox[] = [];

  constructor(
    private readonly sim: SimWorld,
    private readonly geometry: Geometry,
  ) {}

  /** Ist die Strecke von o nach t frei von Geometrie? */
  free(ox: number, oy: number, oz: number, tx: number, ty: number, tz: number): boolean {
    const cache = this.cache;
    for (let index = 0; index < cache.length; index++) {
      const box = cache[index]!;
      if (segmentHitsBox(box, BLOCKER_SHRINK, ox, oy, oz, tx, ty, tz)) {
        // Der Treffer wandert nach vorn: Der nächste Strahl endet meist am selben Quader.
        for (let move = index; move > 0; move--) cache[move] = cache[move - 1]!;
        cache[0] = box;
        this.shortcuts++;
        return false;
      }
    }
    const dx = tx - ox;
    const dy = ty - oy;
    const dz = tz - oz;
    const distance = Math.sqrt(dx * dx + dy * dy + dz * dz);
    if (!(distance > 1e-6)) return true;
    this.rays++;
    const hit = this.sim.raycast(ox, oy, oz, dx, dy, dz, distance);
    if (hit === null) return true;
    const scale = hit.distance / distance;
    const blocker = this.geometry.blockerAt(
      ox + dx * scale,
      oy + dy * scale,
      oz + dz * scale,
      ox,
      oy,
      oz,
      tx,
      ty,
      tz,
    );
    if (blocker !== null) {
      if (cache.length < CACHE_SIZE) cache.push(blocker);
      for (let move = cache.length - 1; move > 0; move--) cache[move] = cache[move - 1]!;
      cache[0] = blocker;
    }
    return false;
  }

  /** Steckt dieser Punkt in Geometrie (oder liegt genau auf einer Fläche)? */
  inside(x: number, y: number, z: number): boolean {
    const hit = this.sim.raycast(x, y, z, 0, 1, 0, 0.001);
    return hit !== null && hit.distance === 0;
  }
}
