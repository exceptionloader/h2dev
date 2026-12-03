/**
 * Fahrspuren und Gehwege von Port Solano als Rundkurse (docs/design/M5.md 4.4, 4.5). NUR
 * SERVERSEITIG: Spuren und Kurse sind Teil des Fahrplans und gehören nie in den Client (8.2).
 *
 * Das Straßennetz ist ein ebener Graph aus Kreuzungen und Straßenstücken. Jede Fläche des Graphen
 * (ein Block, ein zusammengelegter Block, das Meer außen herum) bekommt einen Kurs: Man fährt
 * rechts und biegt ab, sobald es nach rechts geht. So umrundet jeder Kurs genau seine Fläche, und
 * jede Spur (Seite eines Straßenstücks) gehört genau einem Kurs. Ein Kurs bleibt an jeder Kreuzung
 * im Viertel seiner Fläche, 2,75 m neben der Mittellinie. Zwei Kurse kommen sich darum nie näher
 * als die Breite einer Spur und kreuzen sich nie: Konflikte an Kreuzungen gibt es nicht, zu keiner
 * Zeit. Gehwege folgen denselben Flächen auf dem Gehweg (6,75 m neben der Mittellinie).
 */
import { TICK_RATE } from '@heatrush/protocol';
import {
  COLUMNS,
  LANE_OFFSET,
  ROAD_HALF,
  ROWS,
  STREET_HALF,
  STREET_X,
  STREET_Z,
  cellHash,
  districtAt,
  hasNode,
  hasStreetX,
  hasStreetZ,
  type DistrictId,
} from './map';

/** Richtungen 0 Nord (+z), 1 Ost (+x), 2 Süd, 3 West. Rechts von d ist (d + 1) % 4. */
const DIR_X: readonly number[] = [0, 1, 0, -1];
const DIR_Z: readonly number[] = [1, 0, -1, 0];

/** Abstand der Gehweg-Mitte zur Mittellinie der Straße (Gehweg von 5,5 bis 8 m). */
export const SIDEWALK_OFFSET = (ROAD_HALF + STREET_HALF) / 2;
/** Radius der Bögen beim Abbiegen. Damit bleibt auch ein Lkw im Viertel seiner Fläche. */
export const TURN_RADIUS = 8;
/** Kleiner Radius an Gehweg-Ecken. */
export const WALK_TURN_RADIUS = 1.5;
/** Tempo im Bogen und Grenzen auf geraden Abschnitten (m/s, 4.4: 8 bis 20 m/s). */
export const TURN_SPEED = 8;
export const MIN_LANE_SPEED = 8;
export const MAX_LANE_SPEED = 20;
/** Halt vor jedem Abbiegen (Ticks): die Halte an Kreuzungen aus 4.4. */
export const TURN_HALT_TICKS = 24;
/** Schrittgeschwindigkeit der Passanten (m/s). */
export const MIN_WALK_SPEED = 1.2;
export const MAX_WALK_SPEED = 1.6;

/** Art eines Abschnitts. */
export const SectionKind = { Line: 0, Arc: 1, Halt: 2 } as const;

/**
 * Zahlen je Abschnitt in Circuit.sections:
 * 0 Art, 1 Beginn (Ticks ab Rundenbeginn des Kurses), 2 Dauer (Ticks), 3 Länge (m), 4 Tempo (m/s),
 * Linie: 5 x0, 6 z0, 7 ux, 8 uz (Einheitsvektor), 11 Richtung (rad).
 * Bogen: 5 ox, 6 oz (Mitte), 7 ax, 8 az (Mitte zum Anfang), 9 bx, 10 bz (Mitte zum Ende).
 * Halt: 5 x, 6 z, 11 Richtung (rad).
 */
export const SECTION_STRIDE = 12;

/** Ein Rundkurs (Fahrspur oder Gehweg). */
export interface Circuit {
  readonly index: number;
  readonly kind: 'lane' | 'sidewalk';
  /** Der Kurs um die ganze Stadt (äußere Fläche, am Wasser). */
  readonly outer: boolean;
  /** Bezirk der Fläche (beim äußeren Kurs der Bezirk seiner ersten Seite). */
  readonly district: DistrictId;
  /** Länge in Metern und Dauer einer Runde in Ticks. */
  readonly length: number;
  readonly lapTicks: number;
  readonly sectionCount: number;
  readonly sections: Float64Array;
  /** Langsamstes Tempo außerhalb der Halte (m/s): Grundlage des Mindestabstands. */
  readonly minSpeed: number;
}

/** Eine Fahrspur zwischen zwei Kreuzungen (für den Nagelgurt, 4.7). */
export interface LaneSegment {
  x0: number;
  z0: number;
  x1: number;
  z1: number;
  /** Fahrtrichtung in rad (0 Nord, π/2 Ost). */
  yaw: number;
  circuit: number;
}

/** Fahrspuren: Rundkurse und die einzelnen Spurstücke. */
export interface LaneGraph {
  readonly circuits: readonly Circuit[];
  readonly segments: readonly LaneSegment[];
}

/** Ein Straßenstück als gerichtete Kante: Kreuzung (i, j) und Richtung. */
interface HalfEdge {
  i: number;
  j: number;
  dir: number;
}

function nodeX(i: number): number {
  return STREET_X[i]!;
}

function nodeZ(j: number): number {
  return STREET_Z[j]!;
}

/** Gibt es von Kreuzung (i, j) aus ein Straßenstück in Richtung dir? */
function hasEdge(i: number, j: number, dir: number): boolean {
  switch (dir) {
    case 0:
      return hasStreetX(i, j);
    case 1:
      return hasStreetZ(i, j);
    case 2:
      return hasStreetX(i, j - 1);
    default:
      return hasStreetZ(i - 1, j);
  }
}

function edgeKey(edge: HalfEdge): number {
  return ((edge.j * (COLUMNS + 1) + edge.i) << 2) | edge.dir;
}

/**
 * Alle Flächen des Straßennetzes als Folge gerichteter Kanten, rechts herum. Jede gerichtete
 * Kante kommt genau einmal vor. Eine Sackgasse (Wenden über die Mittellinie) ist ein Fehler.
 */
export function traceFaces(): HalfEdge[][] {
  const seen = new Set<number>();
  const faces: HalfEdge[][] = [];
  for (let j = 0; j <= ROWS; j++) {
    for (let i = 0; i <= COLUMNS; i++) {
      if (!hasNode(i, j)) continue;
      for (let dir = 0; dir < 4; dir++) {
        if (!hasEdge(i, j, dir) || seen.has(edgeKey({ i, j, dir }))) continue;
        const face: HalfEdge[] = [];
        let edge: HalfEdge = { i, j, dir };
        while (!seen.has(edgeKey(edge))) {
          seen.add(edgeKey(edge));
          face.push(edge);
          const ni = edge.i + DIR_X[edge.dir]!;
          const nj = edge.j + DIR_Z[edge.dir]!;
          // Rechts vor geradeaus vor links: die Fläche bleibt rechts.
          const options = [(edge.dir + 1) % 4, edge.dir, (edge.dir + 3) % 4];
          const next = options.find((d) => hasEdge(ni, nj, d));
          if (next === undefined) {
            throw new Error(`Sackgasse an der Kreuzung ${ni}/${nj}: Ein Kurs müsste wenden`);
          }
          edge = { i: ni, j: nj, dir: next };
        }
        if (edgeKey(edge) !== edgeKey(face[0]!)) {
          throw new Error('Ein Kurs schließt sich nicht');
        }
        faces.push(face);
      }
    }
  }
  return faces;
}

/** Vorzeichenbehaftete Fläche des Kreuzungs-Polygons (rechts herum negativ). */
function signedArea(face: readonly HalfEdge[]): number {
  let area = 0;
  for (let k = 0; k < face.length; k++) {
    const a = face[k]!;
    const b = face[(k + 1) % face.length]!;
    area += nodeX(a.i) * nodeZ(b.j) - nodeX(b.i) * nodeZ(a.j);
  }
  return area / 2;
}

interface SectionDraft {
  kind: number;
  length: number;
  speed: number;
  ticks: number;
  values: readonly number[];
  yaw: number;
}

function yawOf(ux: number, uz: number): number {
  const yaw = Math.atan2(ux, uz);
  return yaw < 0 ? yaw + 2 * Math.PI : yaw;
}

interface CircuitOptions {
  kind: 'lane' | 'sidewalk';
  offset: number;
  radius: number;
  turnSpeed: (straightSpeed: number) => number;
  haltTicks: number;
  /** Tempo eines geraden Abschnitts, fest aus der Lage (kein Zufall). */
  speedOf: (edge: HalfEdge, salt: number) => number;
}

/**
 * Baut den Kurs einer Fläche: gerade Abschnitte auf der versetzten Linie, an jeder Abbiegung ein
 * Viertelkreis, der beide Linien berührt, davor ein Halt.
 */
function buildCircuit(
  face: readonly HalfEdge[],
  index: number,
  outer: boolean,
  options: CircuitOptions,
): Circuit {
  const o = options.offset;
  const r = options.radius;
  // Abbiegungen: Kreuzungen, an denen die Richtung wechselt.
  const turns: { at: number; from: number; to: number }[] = [];
  for (let k = 0; k < face.length; k++) {
    const next = face[(k + 1) % face.length]!;
    if (next.dir !== face[k]!.dir)
      turns.push({ at: (k + 1) % face.length, from: face[k]!.dir, to: next.dir });
  }
  if (turns.length === 0) throw new Error('Ein Kurs ohne Abbiegung');
  const drafts: SectionDraft[] = [];
  // Ecke einer Abbiegung: Schnitt der beiden versetzten Linien, Berührpunkte des Bogens.
  const corner = (
    turn: (typeof turns)[number],
  ): { t1: [number, number]; t2: [number, number]; c: [number, number] } => {
    const node = face[turn.at]!;
    const vx = nodeX(node.i);
    const vz = nodeZ(node.j);
    const r1 = (turn.from + 1) % 4;
    const r2 = (turn.to + 1) % 4;
    const cx = vx + (DIR_X[r1]! + DIR_X[r2]!) * o;
    const cz = vz + (DIR_Z[r1]! + DIR_Z[r2]!) * o;
    return {
      c: [cx, cz],
      t1: [cx - DIR_X[turn.from]! * r, cz - DIR_Z[turn.from]! * r],
      t2: [cx + DIR_X[turn.to]! * r, cz + DIR_Z[turn.to]! * r],
    };
  };
  for (let t = 0; t < turns.length; t++) {
    const turn = turns[t]!;
    const nextTurn = turns[(t + 1) % turns.length]!;
    const here = corner(turn);
    const there = corner(nextTurn);
    // Gerade von hier bis zur nächsten Abbiegung.
    const ux = DIR_X[turn.to]!;
    const uz = DIR_Z[turn.to]!;
    const length = (there.t1[0] - here.t2[0]) * ux + (there.t1[1] - here.t2[1]) * uz;
    if (!(length > 0)) throw new Error(`Kurs ${index}: zu kurzes Stück für den Bogen`);
    const speed = options.speedOf(face[turn.at]!, t);
    const yaw = yawOf(ux, uz);
    drafts.push({
      kind: SectionKind.Line,
      length,
      speed,
      ticks: (length / speed) * TICK_RATE,
      values: [here.t2[0], here.t2[1], ux, uz],
      yaw,
    });
    if (options.haltTicks > 0) {
      drafts.push({
        kind: SectionKind.Halt,
        length: 0,
        speed: 0,
        ticks: options.haltTicks,
        values: [there.t1[0], there.t1[1]],
        yaw,
      });
    }
    // Viertelkreis in die neue Richtung.
    const toward = nextTurn.to === (nextTurn.from + 1) % 4 ? 1 : -1;
    const n1 = (nextTurn.from + 1) % 4;
    const ox = there.t1[0] + DIR_X[n1]! * r * toward;
    const oz = there.t1[1] + DIR_Z[n1]! * r * toward;
    const arc = (Math.PI / 2) * r;
    const arcSpeed = options.turnSpeed(speed);
    drafts.push({
      kind: SectionKind.Arc,
      length: arc,
      speed: arcSpeed,
      ticks: (arc / arcSpeed) * TICK_RATE,
      values: [ox, oz, there.t1[0] - ox, there.t1[1] - oz, there.t2[0] - ox, there.t2[1] - oz],
      yaw: 0,
    });
  }
  const sections = new Float64Array(drafts.length * SECTION_STRIDE);
  let start = 0;
  let length = 0;
  let minSpeed = Infinity;
  drafts.forEach((draft, k) => {
    const base = k * SECTION_STRIDE;
    sections[base] = draft.kind;
    sections[base + 1] = start;
    sections[base + 2] = draft.ticks;
    sections[base + 3] = draft.length;
    sections[base + 4] = draft.speed;
    draft.values.forEach((value, v) => {
      sections[base + 5 + v] = value;
    });
    sections[base + 11] = draft.yaw;
    start += draft.ticks;
    length += draft.length;
    if (draft.kind !== SectionKind.Halt) minSpeed = Math.min(minSpeed, draft.speed);
  });
  const first = face[0]!;
  const district = districtAt(
    (nodeX(first.i) + nodeX(first.i + DIR_X[first.dir]!)) / 2 +
      DIR_X[(first.dir + 1) % 4]! * (STREET_HALF + 4),
    (nodeZ(first.j) + nodeZ(first.j + DIR_Z[first.dir]!)) / 2 +
      DIR_Z[(first.dir + 1) % 4]! * (STREET_HALF + 4),
  );
  return {
    index,
    kind: options.kind,
    outer,
    district,
    length,
    lapTicks: start,
    sectionCount: drafts.length,
    sections,
    minSpeed,
  };
}

/** Feste Zahl aus [min, max] für ein Straßenstück (Abwechslung ohne Zufall). */
function spread(edge: HalfEdge, salt: number, min: number, max: number, steps: number): number {
  const h = cellHash(edge.i * 4 + edge.dir, edge.j, 31 + salt);
  return min + ((max - min) * (h % (steps + 1))) / steps;
}

/** Flächen samt Kennzeichen für den äußeren Kurs (links herum, also positive Fläche). */
function faces(): { face: HalfEdge[]; outer: boolean }[] {
  return traceFaces().map((face) => ({ face, outer: signedArea(face) > 0 }));
}

/** Fahrspuren: ein Kurs je Fläche, rechts neben der Mittellinie. */
export function buildLaneGraph(): LaneGraph {
  const circuits: Circuit[] = [];
  const segments: LaneSegment[] = [];
  for (const { face, outer } of faces()) {
    const circuit = buildCircuit(face, circuits.length, outer, {
      kind: 'lane',
      offset: LANE_OFFSET,
      radius: TURN_RADIUS,
      turnSpeed: () => TURN_SPEED,
      haltTicks: TURN_HALT_TICKS,
      speedOf: (edge) => spread(edge, 0, MIN_LANE_SPEED, MAX_LANE_SPEED, 12),
    });
    circuits.push(circuit);
    for (const edge of face) {
      const right = (edge.dir + 1) % 4;
      const dx = DIR_X[right]! * LANE_OFFSET;
      const dz = DIR_Z[right]! * LANE_OFFSET;
      segments.push({
        x0: nodeX(edge.i) + dx,
        z0: nodeZ(edge.j) + dz,
        x1: nodeX(edge.i + DIR_X[edge.dir]!) + dx,
        z1: nodeZ(edge.j + DIR_Z[edge.dir]!) + dz,
        yaw: yawOf(DIR_X[edge.dir]!, DIR_Z[edge.dir]!),
        circuit: circuit.index,
      });
    }
  }
  return { circuits, segments };
}

/** Gehwege: ein Kurs je Fläche auf dem Gehweg an ihrer Seite, ohne Halte. */
export function buildSidewalks(): readonly Circuit[] {
  const circuits: Circuit[] = [];
  for (const { face, outer } of faces()) {
    let walk = 0;
    circuits.push(
      buildCircuit(face, circuits.length, outer, {
        kind: 'sidewalk',
        offset: SIDEWALK_OFFSET,
        radius: WALK_TURN_RADIUS,
        turnSpeed: (speed) => speed,
        haltTicks: 0,
        // Ein Tempo pro Kurs: Passanten eines Gehwegs holen einander nie ein.
        speedOf: (edge, salt) => {
          if (salt === 0) walk = spread(edge, 1, MIN_WALK_SPEED, MAX_WALK_SPEED, 8);
          return walk;
        },
      }),
    );
  }
  return circuits;
}

/** Lage, Richtung (rad) und Tempo auf einem Kurs, tau Ticks nach dem Rundenbeginn des Kurses. */
export interface CircuitPose {
  x: number;
  y: number;
  z: number;
  yaw: number;
  speed: number;
}

/** Schreibt die Lage auf dem Kurs zur Zeit tau (wird auf eine Runde zurückgeführt) nach out. */
export function circuitPose(circuit: Circuit, tau: number, out: CircuitPose): void {
  const lap = circuit.lapTicks;
  let time = tau % lap;
  if (time < 0) time += lap;
  const s = circuit.sections;
  // Binäre Suche über die Anfänge der Abschnitte.
  let lo = 0;
  let hi = circuit.sectionCount - 1;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (s[mid * SECTION_STRIDE + 1]! <= time) lo = mid;
    else hi = mid - 1;
  }
  const base = lo * SECTION_STRIDE;
  const local = time - s[base + 1]!;
  const kind = s[base]!;
  out.y = 0;
  if (kind === SectionKind.Line) {
    const speed = s[base + 4]!;
    const along = Math.min(s[base + 3]!, (local * speed) / TICK_RATE);
    out.x = s[base + 5]! + s[base + 7]! * along;
    out.z = s[base + 6]! + s[base + 8]! * along;
    out.yaw = s[base + 11]!;
    out.speed = speed;
  } else if (kind === SectionKind.Halt) {
    out.x = s[base + 5]!;
    out.z = s[base + 6]!;
    out.yaw = s[base + 11]!;
    out.speed = 0;
  } else {
    const f = Math.min(1, local / s[base + 2]!);
    const phi = f * (Math.PI / 2);
    const c = Math.cos(phi);
    const sn = Math.sin(phi);
    const ax = s[base + 7]!;
    const az = s[base + 8]!;
    const bx = s[base + 9]!;
    const bz = s[base + 10]!;
    out.x = s[base + 5]! + ax * c + bx * sn;
    out.z = s[base + 6]! + az * c + bz * sn;
    out.yaw = yawOf(bx * c - ax * sn, bz * c - az * sn);
    out.speed = s[base + 4]!;
  }
}

/**
 * Nächste Fahrspur zu (x, z): Abstand zur Spurmitte und Fahrtrichtung (rad). Für den Nagelgurt
 * (4.7: höchstens 4 m von der Spurmitte). Selten aufgerufen, darum ohne Raster.
 */
export function nearestLane(
  graph: LaneGraph,
  x: number,
  z: number,
): { distance: number; yaw: number; segment: number } {
  let best = { distance: Infinity, yaw: 0, segment: -1 };
  graph.segments.forEach((seg, index) => {
    const dx = seg.x1 - seg.x0;
    const dz = seg.z1 - seg.z0;
    const len2 = dx * dx + dz * dz;
    const t =
      len2 > 0 ? Math.max(0, Math.min(1, ((x - seg.x0) * dx + (z - seg.z0) * dz) / len2)) : 0;
    const px = seg.x0 + dx * t - x;
    const pz = seg.z0 + dz * t - z;
    const distance = Math.sqrt(px * px + pz * pz);
    if (distance < best.distance) best = { distance, yaw: seg.yaw, segment: index };
  });
  return best;
}
