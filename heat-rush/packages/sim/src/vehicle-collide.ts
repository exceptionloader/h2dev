import type { VehicleState } from '@heatrush/protocol';
import {
  bodyClearance,
  isValidVehicleState,
  vehicleObb,
  vehicleObbInto,
  type VehicleQueries,
} from './vehicle';
import { VEHICLE_LIMITS, type Obb, type VehicleDef } from './vehicle-types';

/*
 * Stöße zwischen Fahrzeugen (Prompt 8.4, docs/design/M5.md 4.3). Nur der Server ruft
 * collideVehicles, nach dem step() aller Beteiligten. Der Client sagt nur das eigene Fahrzeug
 * gegen statische Geometrie voraus und schiebt es aus interpolierten fremden Fahrzeugen heraus
 * (pushOut), ohne Impuls und ohne Schaden.
 *
 * Gerechnet wird in der Ebene: Jedes Fahrzeug ist ein gedrehtes Rechteck (Grundriss des Quaders
 * half), dazu muss sich der Höhenbereich überschneiden. Ein Fahrzeug auf dem Dach eines anderen
 * stößt also nicht seitlich mit ihm zusammen. Drehimpuls nur um die Hochachse: Ein Stoß lässt ein
 * Fahrzeug schleudern, aber nie überschlagen.
 */

const f = Math.fround;

/** Startwerte aus docs/design/M5.md 4.3 und 10.3. */
export const VEHICLE_COLLISION = Object.freeze({
  /** Stoßzahl längs der Normale. */
  restitution: 0.2,
  /** Reibung entlang der Berührfläche als Anteil des Normal-Impulses. */
  friction: 0.3,
  /** Höchste Tempo-Änderung eines Fahrzeugs durch einen Stoß in m/s. */
  maxDeltaV: 12,
  /** Höchste Änderung der Drehgeschwindigkeit durch einen Stoß in rad/s. */
  maxDeltaW: 3,
  /** Überschneidungen bis hierhin bleiben stehen (keine Zitterbewegung beim Anlehnen). */
  slop: 0.005,
  /** Rammer ist, wer mindestens diesen Anteil der Annäherung beiträgt. */
  rammerShare: 0.6,
});

/** Ergebnis eines Stoßes. n zeigt von a nach b. */
export interface VehicleCollision {
  a: VehicleState;
  b: VehicleState;
  /** Betrag des übertragenen Impulses in N·s (gleich für beide). Schaden: impulse / Masse. */
  impulse: number;
  nx: number;
  nz: number;
  /** Anteil von a an der Annäherung, 0..1. */
  shareA: number;
}

export interface CollideOptions {
  /**
   * Unbewegliche Hindernisse (NPC-Fahrzeug ohne freien Platz, Entwurf 4.4). Modell 7 ist es
   * immer.
   */
  fixedA?: boolean;
  fixedB?: boolean;
  /**
   * Statische Geometrie (die SimWorld): Das Trennen schiebt dann kein Fahrzeug näher als den
   * Hautabstand an eine Wand oder hindurch. Was ein Fahrzeug nicht weichen kann, übernimmt das
   * andere, soweit es kann. Der Server gibt sie immer an.
   */
  world?: VehicleQueries;
}

/** Grundriss eines Quaders: Mitte, Achsen (Einheitsvektoren in x, z), halbe Maße, Höhenbereich. */
interface Footprint {
  cx: number;
  cz: number;
  /** Rechts-Achse */
  ax: number;
  az: number;
  /** Vorn-Achse */
  bx: number;
  bz: number;
  hx: number;
  hz: number;
  yMin: number;
  yMax: number;
}

function emptyFootprint(): Footprint {
  return { cx: 0, cz: 0, ax: 0, az: 0, bx: 0, bz: 1, hx: 0, hz: 0, yMin: 0, yMax: 0 };
}

/**
 * Arbeitsflächen für collideVehicles, pushOut und obbsOverlap: Sie laufen nie ineinander, und im
 * Haufen rechnet collisions 256 Paare pro Tick (4.11). Ohne neue Objekte pro Paar.
 */
const footA = emptyFootprint();
const footB = emptyFootprint();
const obbScratchA: Obb = { x: 0, y: 0, z: 0, hx: 0, hy: 0, hz: 0, qx: 0, qy: 0, qz: 0, qw: 1 };
const obbScratchB: Obb = { x: 0, y: 0, z: 0, hx: 0, hy: 0, hz: 0, qx: 0, qy: 0, qz: 0, qw: 1 };

/** Grundriss aus einem Quader in Weltkoordinaten, in out geschrieben. */
function footprint(obb: Obb, out: Footprint): Footprint {
  const { qx, qy, qz, qw } = obb;
  // Spalten der Drehmatrix: rechts, oben, vorn.
  const rX = 1 - 2 * (qy * qy + qz * qz);
  const rY = 2 * (qx * qy + qw * qz);
  const rZ = 2 * (qx * qz - qw * qy);
  const uY = 1 - 2 * (qx * qx + qz * qz);
  const fX = 2 * (qx * qz + qw * qy);
  const fY = 2 * (qy * qz - qw * qx);
  const fZ = 1 - 2 * (qx * qx + qy * qy);
  // Die Vorn-Achse in der Ebene bestimmt die Richtung. Steht das Fahrzeug fast senkrecht, nimmt
  // die Rechts-Achse ihren Platz ein.
  let bx = fX;
  let bz = fZ;
  let length = Math.sqrt(bx * bx + bz * bz);
  if (length < 0.1) {
    bx = -rZ;
    bz = rX;
    length = Math.sqrt(bx * bx + bz * bz);
  }
  if (!(length > 1e-6)) {
    bx = 0;
    bz = 1;
    length = 1;
  }
  bx /= length;
  bz /= length;
  // Höhe: genaue Ausdehnung des gedrehten Quaders entlang y.
  const extentY = Math.abs(rY) * obb.hx + Math.abs(uY) * obb.hy + Math.abs(fY) * obb.hz;
  out.cx = obb.x;
  out.cz = obb.z;
  out.ax = bz;
  out.az = -bx;
  out.bx = bx;
  out.bz = bz;
  out.hx = obb.hx;
  out.hz = obb.hz;
  out.yMin = obb.y - extentY;
  out.yMax = obb.y + extentY;
  return out;
}

/** Ergebnis von separation(): Normale von p nach q, Tiefe, Berührpunkt. */
const contact = { nx: 0, nz: 0, depth: 0, px: 0, pz: 0 };

function radius(fp: Footprint, lx: number, lz: number): number {
  return fp.hx * Math.abs(fp.ax * lx + fp.az * lz) + fp.hz * Math.abs(fp.bx * lx + fp.bz * lz);
}

/** Ecke k (0..3) eines Grundrisses. */
function corner(fp: Footprint, k: number, out: Float64Array): void {
  const sx = k & 1 ? 1 : -1;
  const sz = k & 2 ? 1 : -1;
  out[0] = fp.cx + fp.ax * fp.hx * sx + fp.bx * fp.hz * sz;
  out[1] = fp.cz + fp.az * fp.hx * sx + fp.bz * fp.hz * sz;
}

const cornerOut = new Float64Array(2);

/**
 * Trennende Achsen in der Ebene. Liefert false ohne Überschneidung. Sonst steht in contact die
 * Normale (von p nach q), die Tiefe und als Berührpunkt die tiefste Ecke (oder die Mitte zweier
 * gleich tiefer Ecken) des Grundrisses, der die Fläche nicht stellt.
 */
function separation(p: Footprint, q: Footprint): boolean {
  if (p.yMax <= q.yMin || q.yMax <= p.yMin) return false;
  const dx = q.cx - p.cx;
  const dz = q.cz - p.cz;
  let best = Infinity;
  let bestX = 0;
  let bestZ = 0;
  let fromP = true;
  for (let axis = 0; axis < 4; axis++) {
    const owner = axis < 2 ? p : q;
    const lx = axis % 2 === 0 ? owner.ax : owner.bx;
    const lz = axis % 2 === 0 ? owner.az : owner.bz;
    const distance = dx * lx + dz * lz;
    const overlap = radius(p, lx, lz) + radius(q, lx, lz) - Math.abs(distance);
    if (overlap <= 0) return false;
    // Kleine Bevorzugung der früheren Achse: Bei Gleichstand bleibt die Wahl stabil.
    if (overlap < best - 1e-9) {
      best = overlap;
      const s = distance >= 0 ? 1 : -1;
      bestX = lx * s;
      bestZ = lz * s;
      fromP = axis < 2;
    }
  }
  contact.nx = bestX;
  contact.nz = bestZ;
  contact.depth = best;
  // Berührpunkt: Ecken des anderen Grundrisses, die am tiefsten in der Fläche liegen.
  const incident = fromP ? q : p;
  const sign = fromP ? 1 : -1; // Bei q liegen die tiefen Ecken entgegen n, bei p in Richtung n.
  let deepest = Infinity;
  for (let k = 0; k < 4; k++) {
    corner(incident, k, cornerOut);
    const value = sign * (cornerOut[0]! * bestX + cornerOut[1]! * bestZ);
    if (value < deepest) deepest = value;
  }
  let sumX = 0;
  let sumZ = 0;
  let count = 0;
  for (let k = 0; k < 4; k++) {
    corner(incident, k, cornerOut);
    const value = sign * (cornerOut[0]! * bestX + cornerOut[1]! * bestZ);
    if (value <= deepest + 0.01) {
      sumX += cornerOut[0]!;
      sumZ += cornerOut[1]!;
      count++;
    }
  }
  contact.px = sumX / count;
  contact.pz = sumZ / count;
  return true;
}

/** Trägheit um die Hochachse eines Quaders mit voller Breite und Länge. */
function yawInertia(def: VehicleDef): number {
  const w = 2 * def.half.x;
  const l = 2 * def.half.z;
  return (def.mass / 12) * (w * w + l * l);
}

function copyState(state: VehicleState): VehicleState {
  return {
    x: state.x,
    y: state.y,
    z: state.z,
    qx: state.qx,
    qy: state.qy,
    qz: state.qz,
    qw: state.qw,
    vx: state.vx,
    vy: state.vy,
    vz: state.vz,
    wx: state.wx,
    wy: state.wy,
    wz: state.wz,
    steer: state.steer,
    susp: [state.susp[0], state.susp[1], state.susp[2], state.susp[3]],
    flags: state.flags,
  };
}

/**
 * Stoß zwischen zwei Fahrzeugen. Ohne Überschneidung null. Sonst: trennen nach Massenanteil,
 * Impuls längs der Normale (Stoßzahl 0,2) mit Reibung und Gier-Impuls aus dem Hebelarm, für
 * beide Fahrzeuge betragsgleich (der Gesamtimpuls bleibt erhalten). Begrenzt so, dass kein
 * Fahrzeug mehr als 12 m/s Tempo oder 3 rad/s Drehung ändert. Danach liegt kein Tempo über
 * VEHICLE_LIMITS.hardSpeed, wenn keines davor darüber lag.
 *
 * Modell 7 (Sperre) und Fahrzeuge mit fixedA/fixedB sind unbeweglich. Sind beide unbeweglich,
 * gibt es nichts zu rechnen (null). Ungültige Zustände (isValidVehicleState) stoßen nie: Der
 * Server ersetzt sie vorher.
 */
export function collideVehicles(
  a: VehicleState,
  defA: VehicleDef,
  b: VehicleState,
  defB: VehicleDef,
  options: CollideOptions = {},
): VehicleCollision | null {
  const fixedA = options.fixedA === true || defA.cls === 'barrier';
  const fixedB = options.fixedB === true || defB.cls === 'barrier';
  if (fixedA && fixedB) return null;
  if (!isValidVehicleState(a) || !isValidVehicleState(b)) return null;
  const obbA = vehicleObbInto(a, defA, obbScratchA);
  const obbB = vehicleObbInto(b, defB, obbScratchB);
  if (!isFiniteObb(obbA) || !isFiniteObb(obbB)) return null;
  const pa = footprint(obbA, footA);
  const pb = footprint(obbB, footB);
  if (!separation(pa, pb)) return null;
  const nx = contact.nx;
  const nz = contact.nz;

  const invA = fixedA ? 0 : 1 / defA.mass;
  const invB = fixedB ? 0 : 1 / defB.mass;
  const invIA = fixedA ? 0 : 1 / yawInertia(defA);
  const invIB = fixedB ? 0 : 1 / yawInertia(defB);
  const invSum = invA + invB;

  const outA = copyState(a);
  const outB = copyState(b);

  // Anteil an der Annäherung aus den Geschwindigkeiten vor dem Stoß.
  const approachA = Math.max(0, a.vx * nx + a.vz * nz);
  const approachB = Math.max(0, -(b.vx * nx + b.vz * nz));
  const approachSum = approachA + approachB;
  const shareA = approachSum > 1e-6 ? approachA / approachSum : 0.5;

  // Trennen nach Massenanteil (der Leichtere weicht mehr).
  const push = Math.max(0, contact.depth - VEHICLE_COLLISION.slop);
  if (push > 0) {
    const world = options.world;
    let moveA = (push * invA) / invSum;
    let moveB = (push * invB) / invSum;
    if (world) {
      // Erst weicht a, soweit die Wände es lassen, dann b um den Rest, soweit es kann.
      moveA *= moveA > 0 ? bodyClearance(world, a, defA, -nx * moveA, 0, -nz * moveA) : 0;
      moveB = invB > 0 ? push - moveA : 0;
      moveB *= moveB > 0 ? bodyClearance(world, b, defB, nx * moveB, 0, nz * moveB) : 0;
      if (invA > 0 && moveA + moveB < push) {
        // b konnte nicht alles übernehmen: a versucht noch den Rest.
        const rest = push - moveB;
        moveA = rest * bodyClearance(world, a, defA, -nx * rest, 0, -nz * rest);
      }
    }
    outA.x = a.x - nx * moveA;
    outA.z = a.z - nz * moveA;
    outB.x = b.x + nx * moveB;
    outB.z = b.z + nz * moveB;
  }

  // Geschwindigkeit der Berührpunkte (v + w × r, nur Drehung um y).
  const rAx = contact.px - pa.cx;
  const rAz = contact.pz - pa.cz;
  const rBx = contact.px - pb.cx;
  const rBz = contact.pz - pb.cz;
  const vAx = a.vx + a.wy * rAz;
  const vAz = a.vz - a.wy * rAx;
  const vBx = b.vx + b.wy * rBz;
  const vBz = b.vz - b.wy * rBx;
  const relX = vBx - vAx;
  const relZ = vBz - vAz;
  const closing = relX * nx + relZ * nz;

  let impulse = 0;
  if (closing < 0) {
    // (r × n).y für beide Hebel
    const crossA = rAz * nx - rAx * nz;
    const crossB = rBz * nx - rBx * nz;
    const normalMass = invSum + crossA * crossA * invIA + crossB * crossB * invIB;
    const jn = (-(1 + VEHICLE_COLLISION.restitution) * closing) / normalMass;
    // Reibung entlang der Berührfläche, höchstens friction × jn.
    const tx = -nz;
    const tz = nx;
    const slide = relX * tx + relZ * tz;
    const crossAt = rAz * tx - rAx * tz;
    const crossBt = rBz * tx - rBx * tz;
    const tangentMass = invSum + crossAt * crossAt * invIA + crossBt * crossBt * invIB;
    let jt = -slide / tangentMass;
    const maxFriction = VEHICLE_COLLISION.friction * jn;
    if (jt > maxFriction) jt = maxFriction;
    else if (jt < -maxFriction) jt = -maxFriction;

    let jx = nx * jn + tx * jt;
    let jz = nz * jn + tz * jt;
    // Grenzen: Tempo-Änderung |J| / m und Dreh-Änderung |r × J| / I je beweglichem Fahrzeug.
    const jLength = Math.sqrt(jx * jx + jz * jz);
    let scale = 1;
    if (jLength > 0) {
      const torqueA = Math.abs(rAz * jx - rAx * jz);
      const torqueB = Math.abs(rBz * jx - rBx * jz);
      // Kleinste der vier Grenzen, ohne Hilfsfeld (in derselben Reihenfolge wie zuvor).
      const limitA = invA > 0 ? VEHICLE_COLLISION.maxDeltaV / (jLength * invA) : Infinity;
      if (limitA < scale) scale = limitA;
      const limitB = invB > 0 ? VEHICLE_COLLISION.maxDeltaV / (jLength * invB) : Infinity;
      if (limitB < scale) scale = limitB;
      const limitIA =
        invIA > 0 && torqueA > 0 ? VEHICLE_COLLISION.maxDeltaW / (torqueA * invIA) : Infinity;
      if (limitIA < scale) scale = limitIA;
      const limitIB =
        invIB > 0 && torqueB > 0 ? VEHICLE_COLLISION.maxDeltaW / (torqueB * invIB) : Infinity;
      if (limitIB < scale) scale = limitIB;
    }
    jx *= scale;
    jz *= scale;
    impulse = jLength * scale;

    outA.vx = a.vx - jx * invA;
    outA.vz = a.vz - jz * invA;
    outB.vx = b.vx + jx * invB;
    outB.vz = b.vz + jz * invB;
    outA.wy = a.wy - (rAz * jx - rAx * jz) * invIA;
    outB.wy = b.wy + (rBz * jx - rBx * jz) * invIB;
  }

  return {
    a: roundState(outA),
    b: roundState(outB),
    impulse: f(impulse),
    nx: f(nx),
    nz: f(nz),
    shareA: f(shareA),
  };
}

function isFiniteObb(obb: Obb): boolean {
  return Number.isFinite(obb.x + obb.y + obb.z + obb.qx + obb.qy + obb.qz + obb.qw);
}

/** Knapp unter den harten Grenzen, damit nach fround nichts darüber liegt. */
const SPEED_CAP = VEHICLE_LIMITS.hardSpeed - 1e-3;
const SPIN_CAP = VEHICLE_LIMITS.maxAngular - 1e-3;

/**
 * Rundet die geänderten Werte auf float32 und hält die harten Grenzen ein. Die Kappung greift
 * nur, wenn ein Fahrzeug schon nahe der Grenze war, und bricht dann die Impulserhaltung bewusst:
 * Kein Stoß macht ein Fahrzeug schneller als VEHICLE_LIMITS.hardSpeed.
 */
function roundState(state: VehicleState): VehicleState {
  const speed = Math.sqrt(state.vx * state.vx + state.vy * state.vy + state.vz * state.vz);
  if (speed > SPEED_CAP) {
    const scale = SPEED_CAP / speed;
    state.vx *= scale;
    state.vy = f(state.vy * scale);
    state.vz *= scale;
  }
  const spin = Math.sqrt(state.wx * state.wx + state.wy * state.wy + state.wz * state.wz);
  if (spin > SPIN_CAP) {
    const scale = SPIN_CAP / spin;
    state.wx = f(state.wx * scale);
    state.wy *= scale;
    state.wz = f(state.wz * scale);
  }
  state.x = f(state.x);
  state.z = f(state.z);
  state.vx = f(state.vx);
  state.vz = f(state.vz);
  state.wy = f(state.wy);
  return state;
}

/** pushOut schiebt so viel weiter als nötig, damit nach dem Runden keine Berührung bleibt. */
const PUSH_MARGIN = 0.001;

/**
 * Nur für die Vorhersage im Client: schiebt das eigene Fahrzeug aus fremden Fahrzeugen heraus,
 * die als unbewegliche Hindernisse gelten (interpolierte Quader), und nimmt ihm das Tempo in sie
 * hinein. Kein Impuls, kein Schaden: Die Wirkung eines Stoßes rechnet nur der Server.
 */
export function pushOut(
  state: VehicleState,
  def: VehicleDef,
  obstacles: readonly Obb[],
  world?: VehicleQueries,
): VehicleState {
  if (obstacles.length === 0) return state;
  const out = copyState(state);
  let moved = false;
  for (const obstacle of obstacles) {
    if (!isFiniteObb(obstacle)) continue;
    const own = vehicleObb(out, def);
    if (!isFiniteObb(own)) return state;
    if (!separation(footprint(own, footA), footprint(obstacle, footB))) continue;
    // n zeigt vom eigenen Fahrzeug zum Hindernis.
    const nx = contact.nx;
    const nz = contact.nz;
    let push = contact.depth + PUSH_MARGIN;
    if (world) push *= bodyClearance(world, out, def, -nx * push, 0, -nz * push);
    out.x -= nx * push;
    out.z -= nz * push;
    const into = out.vx * nx + out.vz * nz;
    if (into > 0) {
      out.vx -= nx * into;
      out.vz -= nz * into;
    }
    moved = true;
  }
  return moved ? roundState(out) : state;
}

/** Überschneiden sich zwei Quader im Grundriss und in der Höhe? (Für Abräumen und Stellplätze.) */
export function obbsOverlap(a: Obb, b: Obb): boolean {
  if (!isFiniteObb(a) || !isFiniteObb(b)) return false;
  return separation(footprint(a, footA), footprint(b, footB));
}
