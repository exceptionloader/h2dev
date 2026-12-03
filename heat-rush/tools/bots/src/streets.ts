/**
 * Wege über das Straßennetz von Port Solano für Bots über WebSocket (bots:drive --url). Nur
 * öffentliche Daten: das Raster der Straßen aus '@heatrush/content', das jeder Client als
 * sichtbare Geometrie kennt. Ein Bot über die Leitung kann nicht wie im Prozess an einen Kurs
 * gesetzt werden, er fährt oder geht vom Spawn aus dorthin.
 *
 * Kreuzungen (i, j) liegen bei (STREET_X[i], STREET_Z[j]). Eine Kante ist ein Straßenstück:
 * hasStreetX(i, j) verbindet (i, j) mit (i, j + 1), hasStreetZ(i, j) verbindet (i, j) mit (i + 1, j).
 * Gefahren wird rechts der Mittellinie (LANE_OFFSET), gegangen auf dem Gehweg rechts davon.
 */
import {
  LANE_OFFSET,
  ROAD_HALF,
  STREET_HALF,
  STREET_X,
  STREET_Z,
  hasNode,
  hasStreetX,
  hasStreetZ,
} from '@heatrush/content';
import type { RoutePoint } from '@heatrush/redteam';

/** Abstand der Spurmitte zur Mittellinie (Fahrzeuge). */
export const DRIVE_OFFSET = LANE_OFFSET;
/** Abstand der Gehweg-Mitte zur Mittellinie (wie die Gehwege des Servers). */
export const WALK_OFFSET = (ROAD_HALF + STREET_HALF) / 2;

const NX = STREET_X.length;
const NZ = STREET_Z.length;

function nodeId(i: number, j: number): number {
  return j * NX + i;
}

function nodePoint(id: number): RoutePoint {
  return { x: STREET_X[id % NX]!, z: STREET_Z[Math.floor(id / NX)]! };
}

/** Nachbarn einer Kreuzung über ein Straßenstück. */
function neighbours(id: number): number[] {
  const i = id % NX;
  const j = Math.floor(id / NX);
  const out: number[] = [];
  if (hasStreetX(i, j)) out.push(nodeId(i, j + 1));
  if (hasStreetX(i, j - 1)) out.push(nodeId(i, j - 1));
  if (hasStreetZ(i, j)) out.push(nodeId(i + 1, j));
  if (hasStreetZ(i - 1, j)) out.push(nodeId(i - 1, j));
  return out;
}

function distance(a: RoutePoint, b: RoutePoint): number {
  return Math.hypot(a.x - b.x, a.z - b.z);
}

/** Alle Straßenstücke als Paare von Kreuzungen (jedes einmal). */
function edges(): [number, number][] {
  const out: [number, number][] = [];
  for (let j = 0; j < NZ; j++) {
    for (let i = 0; i < NX; i++) {
      if (hasStreetX(i, j)) out.push([nodeId(i, j), nodeId(i, j + 1)]);
      if (hasStreetZ(i, j)) out.push([nodeId(i, j), nodeId(i + 1, j)]);
    }
  }
  return out;
}

const EDGES = edges();

/** Nächste Kreuzung zu einem Punkt. */
export function nearestNode(point: RoutePoint): number {
  let best = -1;
  let bestDistance = Infinity;
  for (let j = 0; j < NZ; j++) {
    for (let i = 0; i < NX; i++) {
      if (!hasNode(i, j)) continue;
      const d = distance(point, { x: STREET_X[i]!, z: STREET_Z[j]! });
      if (d < bestDistance) {
        bestDistance = d;
        best = nodeId(i, j);
      }
    }
  }
  return best;
}

/** Kürzeste Wege zu target: Entfernung und nächster Schritt jeder Kreuzung (Dijkstra). */
function towards(target: number): { cost: Float64Array; next: Int32Array } {
  const cost = new Float64Array(NX * NZ).fill(Infinity);
  const next = new Int32Array(NX * NZ).fill(-1);
  const done = new Uint8Array(NX * NZ);
  cost[target] = 0;
  for (;;) {
    let current = -1;
    for (let id = 0; id < cost.length; id++) {
      if (done[id] === 0 && cost[id]! < Infinity && (current < 0 || cost[id]! < cost[current]!)) {
        current = id;
      }
    }
    if (current < 0) break;
    done[current] = 1;
    const here = nodePoint(current);
    for (const other of neighbours(current)) {
      const candidate = cost[current]! + distance(here, nodePoint(other));
      if (candidate < cost[other]!) {
        cost[other] = candidate;
        next[other] = current;
      }
    }
  }
  return { cost, next };
}

/** Lotpunkt von p auf die Strecke a-b. */
function project(p: RoutePoint, a: RoutePoint, b: RoutePoint): RoutePoint {
  const dx = b.x - a.x;
  const dz = b.z - a.z;
  const length2 = dx * dx + dz * dz;
  const t =
    length2 > 0 ? Math.max(0, Math.min(1, ((p.x - a.x) * dx + (p.z - a.z) * dz) / length2)) : 0;
  return { x: a.x + t * dx, z: a.z + t * dz };
}

/**
 * Weg von from zur Kreuzung nahe to: erst auf das nächste Straßenstück, dann den kürzesten Weg
 * über die Kreuzungen. Die Punkte liegen offset Meter rechts der Mittellinie in Fahrtrichtung,
 * etwa alle spacing Meter. Vor einer Kreuzung endet jedes Stück inset Meter früher (mindestens
 * 2 m mehr als offset), damit Abbiegen einen Bogen statt einer Ecke fährt.
 */
export function streetRoute(
  from: RoutePoint,
  to: RoutePoint,
  offset: number,
  spacing = 12,
  inset = Math.max(6, offset + 2),
): RoutePoint[] {
  const target = nearestNode(to);
  if (target < 0) return [];
  const { cost, next } = towards(target);
  // Auf welches Straßenstück, und in welche Richtung darauf?
  let entry: RoutePoint | null = null;
  let first = -1;
  let best = Infinity;
  for (const [a, b] of EDGES) {
    const pa = nodePoint(a);
    const pb = nodePoint(b);
    const q = project(from, pa, pb);
    const reach = distance(from, q);
    for (const [end, pend] of [
      [a, pa],
      [b, pb],
    ] as const) {
      const total = reach * 4 + distance(q, pend) + cost[end]!;
      if (total < best) {
        best = total;
        entry = q;
        first = end;
      }
    }
  }
  if (entry === null || first < 0) return [];
  const corners: RoutePoint[] = [entry];
  for (let id = first; id >= 0; id = next[id]!) corners.push(nodePoint(id));
  const points: RoutePoint[] = [];
  for (let k = 0; k + 1 < corners.length; k++) {
    const a = corners[k]!;
    const b = corners[k + 1]!;
    const length = distance(a, b);
    if (length < 0.5) continue;
    const fx = (b.x - a.x) / length;
    const fz = (b.z - a.z) / length;
    // Rechts von der Fahrtrichtung (0 = +z, rechts von +z ist +x).
    const rx = fz;
    const rz = -fx;
    const start = k === 0 ? 0 : Math.min(inset, length / 2);
    const end = length - Math.min(inset, length / 2);
    const steps = Math.max(1, Math.ceil((end - start) / spacing));
    for (let s = 0; s <= steps; s++) {
      const along = start + ((end - start) * s) / steps;
      points.push({ x: a.x + fx * along + rx * offset, z: a.z + fz * along + rz * offset });
    }
  }
  return points;
}
