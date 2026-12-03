/**
 * Bots für Abnahme und Lasttest von M3 (docs/design/M3.md 8.3): Sie laufen durch ein Level,
 * öffnen Türen und Container, verstecken sich, schießen auf sichtbare Gegner, sterben und
 * steigen wieder ein. Ein Bot weiß nur, was ein Client weiß: die öffentlichen Level-Daten
 * (packages/content) und den Stand aus den Nachrichten des Servers (FogClient). Er liest nie
 * den Server.
 *
 * Die Bots sind ehrlich, was das Protokoll angeht (eine Eingabe pro Tick, nur übertragene
 * Ziele), aber nicht klug: Sie bleiben am Boden und auf festen Wegen in die oberen Etagen des
 * Blockviertels. Für die Messung zählt, dass viele Figuren ständig laufen und handeln.
 */
import type { HideSpotDef, LevelDef, Quat } from '@heatrush/content';
import {
  ActionKind,
  Button,
  HidePhase,
  ObjectKind,
  ObjectState,
  PITCH_LIMIT,
  PlayerStatus,
  dequantizePos,
  isPoliceOutfit,
  unpackLook,
  type ContainerRecord,
} from '@heatrush/protocol';
import type { Point } from './combat';
import type { FogClient, InputFields } from './fog';
import { seededRandom } from './fog-attacks';

/** Ein Rechteck am Boden (Meter). */
export interface Rect {
  minX: number;
  maxX: number;
  minZ: number;
  maxZ: number;
}

/** Abstand, den die Wegsuche zu Wänden hält: halbe Körperbreite plus Luft. */
const CLEARANCE = 0.45;
/** Höhenband, in dem ein Quader den Weg am Boden versperrt. */
const BAND_MIN = 0.4;
const BAND_MAX = 1.75;
const UNITS_PER_RADIAN = 32768 / Math.PI;
const SQRT2 = Math.SQRT2;

/** Halbe Ausdehnung eines gedrehten Quaders entlang der Welt-Achsen. */
function rotatedExtents(
  half: readonly [number, number, number],
  q: Quat,
): [number, number, number] {
  const [x, y, z, w] = q;
  const m = [
    1 - 2 * (y * y + z * z),
    2 * (x * y - z * w),
    2 * (x * z + y * w),
    2 * (x * y + z * w),
    1 - 2 * (x * x + z * z),
    2 * (y * z - x * w),
    2 * (x * z - y * w),
    2 * (y * z + x * w),
    1 - 2 * (x * x + y * y),
  ];
  const out: [number, number, number] = [0, 0, 0];
  for (let row = 0; row < 3; row++) {
    out[row] =
      Math.abs(m[row * 3]!) * half[0] +
      Math.abs(m[row * 3 + 1]!) * half[1] +
      Math.abs(m[row * 3 + 2]!) * half[2];
  }
  return out;
}

/**
 * Wegenetz am Boden: ein Knoten pro Meter. Gesperrt ist, was ein Quader des Levels auf
 * Körperhöhe belegt. Türen sind keine Quader, ihre Knoten bleiben frei und merken sich die Tür.
 * Gilt für Level, deren Lauffläche bei y = 0 liegt (Blockviertel, Graybox ohne Podeste).
 */
export class NavGrid {
  readonly minX: number;
  readonly minZ: number;
  readonly width: number;
  readonly depth: number;
  private readonly blocked: Uint8Array;
  /** Zusammenhängende Fläche pro Knoten (0 = gesperrt). */
  private readonly area: Int32Array;
  private readonly door: Uint16Array;
  // Arbeitsfelder der Wegsuche, pro Suche über stamp für ungültig erklärt statt geleert.
  private readonly cost: Float64Array;
  private readonly parent: Int32Array;
  private readonly stamp: Uint32Array;
  private readonly done: Uint32Array;
  private search = 0;

  constructor(readonly level: LevelDef) {
    const bounds = level.bounds;
    let minX = -64;
    let maxX = 64;
    let minZ = -64;
    let maxZ = 64;
    if (bounds) {
      minX = bounds.center[0] - bounds.halfExtents[0];
      maxX = bounds.center[0] + bounds.halfExtents[0];
      minZ = bounds.center[2] - bounds.halfExtents[2];
      maxZ = bounds.center[2] + bounds.halfExtents[2];
    } else {
      for (const box of level.boxes) {
        minX = Math.min(minX, box.center[0] - box.halfExtents[0]);
        maxX = Math.max(maxX, box.center[0] + box.halfExtents[0]);
        minZ = Math.min(minZ, box.center[2] - box.halfExtents[2]);
        maxZ = Math.max(maxZ, box.center[2] + box.halfExtents[2]);
      }
    }
    this.minX = Math.ceil(minX) + 1;
    this.minZ = Math.ceil(minZ) + 1;
    this.width = Math.max(1, Math.floor(maxX) - 1 - this.minX + 1);
    this.depth = Math.max(1, Math.floor(maxZ) - 1 - this.minZ + 1);
    const count = this.width * this.depth;
    this.blocked = new Uint8Array(count);
    this.area = new Int32Array(count);
    this.door = new Uint16Array(count);
    this.cost = new Float64Array(count);
    this.parent = new Int32Array(count);
    this.stamp = new Uint32Array(count);
    this.done = new Uint32Array(count);

    for (const box of level.boxes) {
      const half = box.rotation ? rotatedExtents(box.halfExtents, box.rotation) : box.halfExtents;
      if (box.center[1] + half[1] <= BAND_MIN || box.center[1] - half[1] >= BAND_MAX) continue;
      this.mark(box.center[0], box.center[2], half[0] + CLEARANCE, half[2] + CLEARANCE, (index) => {
        this.blocked[index] = 1;
      });
    }
    for (const def of level.doors ?? []) {
      this.mark(def.center[0], def.center[2], def.halfExtents[0], def.halfExtents[2] + 0.6, (i) => {
        if (this.blocked[i] === 0) this.door[i] = def.id;
      });
    }
    // Zusammenhängende Flächen: Ein Ziel in einer anderen Fläche ist nicht erreichbar.
    let next = 0;
    const queue: number[] = [];
    for (let start = 0; start < count; start++) {
      if (this.blocked[start] !== 0 || this.area[start] !== 0) continue;
      next++;
      this.area[start] = next;
      queue.push(start);
      while (queue.length > 0) {
        const index = queue.pop()!;
        const x = index % this.width;
        const z = (index - x) / this.width;
        for (const [dx, dz] of ORTHOGONAL) {
          const nx = x + dx;
          const nz = z + dz;
          if (nx < 0 || nz < 0 || nx >= this.width || nz >= this.depth) continue;
          const neighbour = nz * this.width + nx;
          if (this.blocked[neighbour] !== 0 || this.area[neighbour] !== 0) continue;
          this.area[neighbour] = next;
          queue.push(neighbour);
        }
      }
    }
  }

  private mark(
    cx: number,
    cz: number,
    halfX: number,
    halfZ: number,
    apply: (index: number) => void,
  ): void {
    const x0 = Math.max(0, Math.ceil(cx - halfX) - this.minX);
    const x1 = Math.min(this.width - 1, Math.floor(cx + halfX) - this.minX);
    const z0 = Math.max(0, Math.ceil(cz - halfZ) - this.minZ);
    const z1 = Math.min(this.depth - 1, Math.floor(cz + halfZ) - this.minZ);
    for (let z = z0; z <= z1; z++) {
      for (let x = x0; x <= x1; x++) apply(z * this.width + x);
    }
  }

  nodeX(index: number): number {
    return (index % this.width) + this.minX;
  }

  nodeZ(index: number): number {
    return Math.floor(index / this.width) + this.minZ;
  }

  /** Knoten an dieser Stelle (gerundet), -1 außerhalb. */
  nodeAt(x: number, z: number): number {
    const gx = Math.round(x) - this.minX;
    const gz = Math.round(z) - this.minZ;
    if (gx < 0 || gz < 0 || gx >= this.width || gz >= this.depth) return -1;
    return gz * this.width + gx;
  }

  isFree(index: number): boolean {
    return index >= 0 && this.blocked[index] === 0;
  }

  /** Tür, in deren Durchgang der Knoten liegt (0 = keine). */
  doorOf(index: number): number {
    return index >= 0 ? this.door[index]! : 0;
  }

  /** Nächster freier Knoten im Umkreis, -1 wenn es keinen gibt. */
  nearestFree(x: number, z: number, radius = 3): number {
    let best = -1;
    let bestDistance = Infinity;
    for (let dz = -radius; dz <= radius; dz++) {
      for (let dx = -radius; dx <= radius; dx++) {
        const index = this.nodeAt(x + dx, z + dz);
        if (!this.isFree(index)) continue;
        const ex = this.nodeX(index) - x;
        const ez = this.nodeZ(index) - z;
        const distance = ex * ex + ez * ez;
        if (distance < bestDistance) {
          bestDistance = distance;
          best = index;
        }
      }
    }
    return best;
  }

  reachable(from: number, to: number): boolean {
    return from >= 0 && to >= 0 && this.area[from] !== 0 && this.area[from] === this.area[to];
  }

  /** Ein zufälliger freier Knoten im Rechteck, der von from aus erreichbar ist (-1: keiner). */
  randomNode(random: () => number, rect?: Rect, from = -1): number {
    const minX = Math.max(this.minX, Math.ceil(rect?.minX ?? -Infinity));
    const maxX = Math.min(this.minX + this.width - 1, Math.floor(rect?.maxX ?? Infinity));
    const minZ = Math.max(this.minZ, Math.ceil(rect?.minZ ?? -Infinity));
    const maxZ = Math.min(this.minZ + this.depth - 1, Math.floor(rect?.maxZ ?? Infinity));
    for (let attempt = 0; attempt < 200; attempt++) {
      const x = minX + Math.floor(random() * (maxX - minX + 1));
      const z = minZ + Math.floor(random() * (maxZ - minZ + 1));
      const index = this.nodeAt(x, z);
      if (!this.isFree(index)) continue;
      if (from >= 0 && !this.reachable(from, index)) continue;
      return index;
    }
    return -1;
  }

  /** Kürzester Weg als Liste von Knoten (ohne from, mit to). null: nicht erreichbar. */
  path(from: number, to: number): number[] | null {
    if (!this.reachable(from, to)) return null;
    if (from === to) return [];
    const search = ++this.search;
    const width = this.width;
    const tx = to % width;
    const tz = (to - tx) / width;
    const heap: number[] = [];
    const priority: number[] = [];
    const push = (index: number, value: number): void => {
      let at = heap.length;
      heap.push(index);
      priority.push(value);
      while (at > 0) {
        const up = (at - 1) >> 1;
        if (priority[up]! <= value) break;
        heap[at] = heap[up]!;
        priority[at] = priority[up]!;
        at = up;
      }
      heap[at] = index;
      priority[at] = value;
    };
    const pop = (): number => {
      const top = heap[0]!;
      const last = heap.pop()!;
      const value = priority.pop()!;
      const size = heap.length;
      if (size > 0) {
        let at = 0;
        for (;;) {
          let child = at * 2 + 1;
          if (child >= size) break;
          if (child + 1 < size && priority[child + 1]! < priority[child]!) child++;
          if (priority[child]! >= value) break;
          heap[at] = heap[child]!;
          priority[at] = priority[child]!;
          at = child;
        }
        heap[at] = last;
        priority[at] = value;
      }
      return top;
    };
    this.stamp[from] = search;
    this.cost[from] = 0;
    this.parent[from] = -1;
    push(from, 0);
    while (heap.length > 0) {
      const index = pop();
      if (index === to) break;
      // Ein Knoten kann mehrfach in der Warteschlange stehen: Nur der erste Besuch zählt.
      if (this.done[index] === search) continue;
      this.done[index] = search;
      const x = index % width;
      const z = (index - x) / width;
      const base = this.cost[index]!;
      for (const [dx, dz] of NEIGHBOURS) {
        const nx = x + dx;
        const nz = z + dz;
        if (nx < 0 || nz < 0 || nx >= width || nz >= this.depth) continue;
        const neighbour = nz * width + nx;
        if (this.blocked[neighbour] !== 0 || this.done[neighbour] === search) continue;
        // Nicht schräg an einer Ecke vorbei.
        if (dx !== 0 && dz !== 0) {
          if (this.blocked[z * width + nx] !== 0 || this.blocked[nz * width + x] !== 0) continue;
        }
        const cost = base + (dx !== 0 && dz !== 0 ? SQRT2 : 1);
        if (this.stamp[neighbour] === search && this.cost[neighbour]! <= cost) continue;
        this.stamp[neighbour] = search;
        this.cost[neighbour] = cost;
        this.parent[neighbour] = index;
        const hx = Math.abs(nx - tx);
        const hz = Math.abs(nz - tz);
        push(neighbour, cost + Math.max(hx, hz) + (SQRT2 - 1) * Math.min(hx, hz));
      }
    }
    if (this.stamp[to] !== search) return null;
    const out: number[] = [];
    for (let at = to; at !== from && at >= 0; at = this.parent[at]!) out.push(at);
    return out.reverse();
  }
}

const ORTHOGONAL: readonly (readonly [number, number])[] = [
  [1, 0],
  [-1, 0],
  [0, 1],
  [0, -1],
];
const NEIGHBOURS: readonly (readonly [number, number])[] = [
  ...ORTHOGONAL,
  [1, 1],
  [1, -1],
  [-1, 1],
  [-1, -1],
];

/** Blickwinkel (Protokoll-Einheiten) von der Schulterkamera auf point, ohne Wände zu kennen. */
export function aimFromCamera(feet: Point, point: Point): { yaw: number; pitch: number } {
  // Werte der Kamera aus packages/sim (öffentlich): Drehpunkt 1,6 m, 2,2 m dahinter, 0,5 m rechts.
  const pivotY = feet.y + 1.6;
  let yaw = Math.atan2(point.x - feet.x, point.z - feet.z);
  let pitch = 0;
  for (let round = 0; round < 4; round++) {
    const cosPitch = Math.cos(pitch);
    const dirX = Math.sin(yaw) * cosPitch;
    const dirY = Math.sin(pitch);
    const dirZ = Math.cos(yaw) * cosPitch;
    const camX = feet.x + Math.cos(yaw) * 0.5 - dirX * 2.2;
    const camY = pivotY - dirY * 2.2;
    const camZ = feet.z - Math.sin(yaw) * 0.5 - dirZ * 2.2;
    const dx = point.x - camX;
    const dy = point.y - camY;
    const dz = point.z - camZ;
    yaw = Math.atan2(dx, dz);
    pitch = Math.atan2(dy, Math.sqrt(dx * dx + dz * dz));
  }
  const limit = PITCH_LIMIT;
  return {
    yaw: Math.round(yaw * UNITS_PER_RADIAN) & 0xffff,
    pitch: Math.max(-limit, Math.min(limit, Math.round(pitch * UNITS_PER_RADIAN))) + 0,
  };
}

function yawTo(dx: number, dz: number): number {
  return Math.round(Math.atan2(dx, dz) * UNITS_PER_RADIAN) & 0xffff;
}

export type GoalKind = 'walk' | 'door' | 'hide' | 'container';

export interface LevelBotOptions {
  seed: number;
  /** Bereich, in dem der Bot seine Ziele wählt. Ohne Angabe das ganze Level. */
  area?: Rect;
  /** Auf sichtbare Gegner schießen. Standard: an. */
  fight?: boolean;
  /** Gewichte der Vorhaben. Standard: walk 0.4, door 0.15, hide 0.2, container 0.25. */
  weights?: Partial<Record<GoalKind, number>>;
  /** So weit entfernt sucht der Bot sein nächstes Ziel höchstens (Meter). Standard 56. */
  roam?: number;
  /**
   * Wohin der Bot nach jedem Einstieg zuerst läuft, egal wie weit. So treffen sich Figuren, die
   * an entfernten Spawns beginnen.
   */
  first?: Rect;
}

interface Step {
  x: number;
  z: number;
  /** Knoten im Wegenetz, -1 für einen frei gesetzten Punkt (Rampe, Ausgang eines Verstecks). */
  node: number;
}

type Phase = 'move' | 'release' | 'hold' | 'hidden';

interface Goal {
  kind: GoalKind;
  steps: Step[];
  at: number;
  /** Objekt-ID (Tür, Versteck, Container) oder 0. */
  target: number;
  /** Wohin der Bot bei der Interaktion blickt. */
  face: Point | null;
  phase: Phase;
  timer: number;
  /** Rückweg über frei gesetzte Punkte (aus dem Obergeschoss). */
  back: Step[];
  /** Zustand des Ziels beim Beginn der Interaktion (Tür). */
  before: number;
}

const DEFAULT_WEIGHTS: Record<GoalKind, number> = {
  walk: 0.4,
  door: 0.15,
  hide: 0.2,
  container: 0.25,
};

/** Ab dieser Höhe liegt ein Container im Obergeschoss des Blockviertels. */
const UPPER_FLOOR = 2.5;
// TODO(HR) M6: Der Weg ins Obergeschoss ist fest für die Häuser des Blockviertels (Rampe an der
// Westwand). Das Wegenetz braucht Etagen erst mit den Heist-Innenräumen: Port Solano hat vorher
// keine erreichbaren Obergeschosse.
const BLOCKVIERTEL_ID = 2;

/**
 * Ein Bot für Level mit Türen, Verstecken und Containern. think() liefert die Eingabe für den
 * nächsten Tick und schickt bei Bedarf selbst die Aktion "wieder einsteigen".
 */
export class LevelBot {
  /** Wie oft der Bot was begonnen hat (für die Auswertung eines Laufs). */
  readonly started: Record<GoalKind | 'fight' | 'respawn', number> = {
    walk: 0,
    door: 0,
    hide: 0,
    container: 0,
    fight: 0,
    respawn: 0,
  };
  private readonly random: () => number;
  private readonly area: Rect | undefined;
  private readonly fight: boolean;
  private readonly weights: Record<GoalKind, number>;
  private readonly roam: number;
  private readonly first: Rect | undefined;
  private arrived = false;
  private goal: Goal | null = null;
  private frames = 0;
  private lastX = 0;
  private lastZ = 0;
  private checkX = 0;
  private checkZ = 0;
  private doorUse: { id: number; timer: number; tries: number } | null = null;
  private engaged = 0;
  private engagedUntil = 0;
  private ignored = 0;
  private idle = 0;
  private hereX = 0;
  private hereZ = 0;

  constructor(
    private readonly nav: NavGrid,
    options: LevelBotOptions,
  ) {
    this.random = seededRandom(options.seed);
    this.area = options.area;
    this.fight = options.fight ?? true;
    this.weights = { ...DEFAULT_WEIGHTS, ...options.weights };
    this.roam = options.roam ?? 56;
    this.first = options.first;
  }

  think(client: FogClient): InputFields {
    if (!client.welcome || client.tick === 0) return {};
    const frame = this.frames++;
    const self = client.self;
    const position = self.state;
    // Versetzt (Respawn, Zurücksetzen): Der alte Weg gilt nicht mehr.
    const jumped = Math.abs(position.x - this.lastX) > 3 || Math.abs(position.z - this.lastZ) > 3;
    this.lastX = position.x;
    this.lastZ = position.z;
    if (jumped) {
      this.drop();
      this.arrived = false;
    }

    if (self.status === PlayerStatus.Dead) {
      this.drop();
      if (self.statusTicks === 0 && frame % 30 === 0) {
        client.action({ kind: ActionKind.Respawn });
        this.started.respawn++;
      }
      return {};
    }
    if (self.status !== PlayerStatus.Alive) {
      this.drop();
      return {};
    }
    if (self.hidePhase === HidePhase.Leaving) return {};
    if (self.hidePhase === HidePhase.Hidden) return this.whileHidden(frame);
    // Wer nicht mehr versteckt ist, obwohl er es glaubt, wurde hinausgesetzt.
    if (this.goal?.phase === 'hidden') this.drop();

    const shot = this.fight ? this.engage(client, frame) : null;
    if (shot) return shot;

    if (this.idle > 0) {
      this.idle--;
      return {};
    }
    if (!this.goal) {
      this.goal = this.choose(client);
      if (!this.goal) {
        this.idle = 15;
        return {};
      }
      this.started[this.goal.kind]++;
      this.checkX = position.x;
      this.checkZ = position.z;
    }
    const goal = this.goal;
    if (goal.phase === 'move') return this.move(client, goal, frame);
    return this.interact(client, goal);
  }

  private drop(): void {
    this.goal = null;
    this.doorUse = null;
  }

  private whileHidden(frame: number): InputFields {
    const goal = this.goal;
    if (goal?.kind === 'hide' && goal.phase === 'hold') {
      // Eben eingestiegen: eine Weile bleiben. Die Taste muss dazwischen los sein.
      goal.phase = 'hidden';
      goal.timer = 60 + Math.floor(this.random() * 180);
      return {};
    }
    if (!goal || goal.phase !== 'hidden') {
      // Versteckt ohne Plan (nach einem Abbruch): mit einer neuen Tastenflanke hinaus.
      this.goal = null;
      return { buttons: frame % 2 === 0 ? Button.Interact : 0 };
    }
    if (--goal.timer > 0) return {};
    // Die Taste war seit dem Einsteigen los: Jetzt heißt sie "verlassen". Das Vorhaben bleibt,
    // bis der Server das Verlassen meldet (think() räumt es dann ab).
    return { buttons: goal.timer % 2 === 0 ? Button.Interact : 0 };
  }

  // --- Kampf -----------------------------------------------------------------------------------

  private engage(client: FogClient, frame: number): InputFields | null {
    const police = client.welcome!.faction === 1;
    const feet = client.position();
    let best = 0;
    let bestDistance = 45 * 45;
    let target: Point | undefined;
    for (const [handle, state] of client.entities) {
      if (state.status !== PlayerStatus.Alive) continue;
      if (isPoliceOutfit(unpackLook(state.look).outfit) === police) continue;
      if (handle === this.ignored) continue;
      const x = dequantizePos(state.x);
      const y = dequantizePos(state.y);
      const z = dequantizePos(state.z);
      const distance = (x - feet.x) ** 2 + (z - feet.z) ** 2;
      if (distance >= bestDistance) continue;
      bestDistance = distance;
      best = handle;
      target = { x, y: y + 1.2, z };
    }
    if (best === 0 || !target) {
      this.engaged = 0;
      return null;
    }
    if (best !== this.engaged) {
      // Pro Begegnung einmal entscheiden: kämpfen oder weitergehen.
      if (this.random() < 0.6) {
        this.engaged = best;
        this.engagedUntil = frame + 120 + Math.floor(this.random() * 120);
        this.started.fight++;
        this.drop();
      } else {
        this.ignored = best;
        return null;
      }
    }
    if (frame > this.engagedUntil) {
      this.ignored = best;
      this.engaged = 0;
      return null;
    }
    const aim = aimFromCamera(feet, target);
    let buttons = frame % 6 < 3 ? Button.Fire : 0;
    if (client.self.ammo === 0 && frame % 6 === 3) buttons = Button.Reload;
    return { yaw: aim.yaw, pitch: aim.pitch, buttons };
  }

  // --- Vorhaben wählen -------------------------------------------------------------------------

  private choose(client: FogClient): Goal | null {
    const position = client.self.state;
    const from = this.nav.nearestFree(position.x, position.z);
    if (from < 0) return null;
    if (this.first && !this.arrived) {
      this.arrived = true;
      const to = this.nav.randomNode(this.random, this.first, from);
      const steps = to < 0 ? null : this.stepsTo(from, to);
      if (steps) return this.make('walk', steps);
    }
    const total =
      this.weights.walk + this.weights.door + this.weights.hide + this.weights.container;
    let roll = this.random() * total;
    const order: GoalKind[] = ['door', 'hide', 'container', 'walk'];
    for (const kind of order) {
      roll -= this.weights[kind];
      if (roll > 0 && kind !== 'walk') continue;
      this.hereX = position.x;
      this.hereZ = position.z;
      const goal =
        kind === 'door'
          ? this.doorGoal(client, from)
          : kind === 'hide'
            ? this.hideGoal(from)
            : kind === 'container'
              ? this.containerGoal(client, from)
              : this.walkGoal(from);
      if (goal) return goal;
    }
    return this.walkGoal(from);
  }

  /** Liegt die Stelle im Bereich des Bots und nicht weiter weg, als er für ein Ziel läuft? */
  private inArea(x: number, z: number): boolean {
    const rect = this.area;
    if (rect && (x < rect.minX || x > rect.maxX || z < rect.minZ || z > rect.maxZ)) return false;
    return Math.abs(x - this.hereX) <= this.roam && Math.abs(z - this.hereZ) <= this.roam;
  }

  private stepsTo(from: number, to: number): Step[] | null {
    const path = this.nav.path(from, to);
    if (!path) return null;
    return path.map((node) => ({ x: this.nav.nodeX(node), z: this.nav.nodeZ(node), node }));
  }

  private make(kind: GoalKind, steps: Step[], target = 0, face: Point | null = null): Goal {
    return { kind, steps, at: 0, target, face, phase: 'move', timer: 0, back: [], before: -1 };
  }

  private walkGoal(from: number): Goal | null {
    const area = this.area;
    const rect: Rect = {
      minX: Math.max(area?.minX ?? -Infinity, this.hereX - this.roam),
      maxX: Math.min(area?.maxX ?? Infinity, this.hereX + this.roam),
      minZ: Math.max(area?.minZ ?? -Infinity, this.hereZ - this.roam),
      maxZ: Math.min(area?.maxZ ?? Infinity, this.hereZ + this.roam),
    };
    const to = this.nav.randomNode(this.random, rect, from);
    if (to < 0) return null;
    const steps = this.stepsTo(from, to);
    return steps ? this.make('walk', steps) : null;
  }

  /** Zu einer Tür gehen, die der Client kennt, und sie schalten. */
  private doorGoal(client: FogClient, from: number): Goal | null {
    const doors = (this.nav.level.doors ?? []).filter(
      (door) => client.objects.has(door.id) && this.inArea(door.center[0], door.center[2]),
    );
    if (doors.length === 0) return null;
    const door = doors[Math.floor(this.random() * doors.length)]!;
    // Einen guten Meter vor der Tür stehen, auf der Seite, von der der Bot kommt.
    const position = client.self.state;
    const side = position.z < door.center[2] ? -1.4 : 1.4;
    const to = this.nav.nearestFree(door.center[0], door.center[2] + side, 2);
    const steps = to < 0 ? null : this.stepsTo(from, to);
    if (!steps) return null;
    return this.make('door', steps, door.id, {
      x: door.center[0],
      y: door.center[1],
      z: door.center[2],
    });
  }

  private hideGoal(from: number): Goal | null {
    const spots = (this.nav.level.hideSpots ?? []).filter((spot) =>
      this.inArea(spot.exit[0], spot.exit[2]),
    );
    if (spots.length === 0) return null;
    const spot: HideSpotDef = spots[Math.floor(this.random() * spots.length)]!;
    const to = this.nav.nearestFree(spot.exit[0], spot.exit[2], 3);
    const steps = to < 0 ? null : this.stepsTo(from, to);
    if (!steps) return null;
    // Der letzte Schritt führt genau auf den Ausgang: von dort ist das Versteck in Reichweite.
    steps.push({ x: spot.exit[0], z: spot.exit[2], node: -1 });
    return this.make('hide', steps, spot.id, {
      x: spot.anchor[0],
      y: spot.anchor[1] + 1,
      z: spot.anchor[2],
    });
  }

  /** Zu einem Container gehen, den der Client schon gesehen hat, und ihn öffnen. */
  private containerGoal(client: FogClient, from: number): Goal | null {
    const known: ContainerRecord[] = [];
    for (const record of client.objects.values()) {
      if (record.kind !== ObjectKind.Container || client.contents.has(record.id)) continue;
      if (this.inArea(dequantizePos(record.x), dequantizePos(record.z))) known.push(record);
    }
    if (known.length === 0) return null;
    const record = known[Math.floor(this.random() * known.length)]!;
    const x = dequantizePos(record.x);
    const y = dequantizePos(record.y);
    const z = dequantizePos(record.z);
    const face = { x, y, z };
    if (y < UPPER_FLOOR) {
      const to = this.nav.nearestFree(x, z, 2);
      const steps = to < 0 ? null : this.stepsTo(from, to);
      return steps ? this.make('container', steps, record.id, face) : null;
    }
    if (this.nav.level.id !== BLOCKVIERTEL_ID) return null;
    // Obergeschoss im Blockviertel: über die Rampe an der Westwand des Hauses und zurück.
    const cx = Math.round((x + 160) / 64) * 64 - 160;
    const cz = Math.round((z + 160) / 64) * 64 - 160;
    const foot = this.nav.nearestFree(cx - 19, cz - 7, 1);
    const steps = foot < 0 ? null : this.stepsTo(from, foot);
    if (!steps) return null;
    const up: Step[] = [
      { x: cx - 18.6, z: cz - 6.6, node: -1 },
      { x: cx - 18.6, z: cz + 5, node: -1 },
    ];
    steps.push(...up, { x, z: z - 1.4, node: -1 });
    const goal = this.make('container', steps, record.id, face);
    goal.back = [up[1]!, up[0]!, { x: cx - 19, z: cz - 7, node: -1 }];
    return goal;
  }

  // --- Laufen ----------------------------------------------------------------------------------

  private move(client: FogClient, goal: Goal, frame: number): InputFields {
    const position = client.self.state;
    // Kommt der Bot nicht voran, gibt er das Vorhaben auf (Ecke, geschlossene Tür, Gedränge).
    if (frame % 60 === 59) {
      const moved = Math.hypot(position.x - this.checkX, position.z - this.checkZ);
      this.checkX = position.x;
      this.checkZ = position.z;
      if (moved < 0.6 && !this.doorUse) {
        this.drop();
        return { buttons: Button.Jump };
      }
    }
    let step = goal.steps[goal.at];
    while (step && Math.hypot(step.x - position.x, step.z - position.z) < 0.45) {
      step = goal.steps[++goal.at];
    }
    if (!step) {
      if (goal.target === 0) {
        this.goal = null;
        return {};
      }
      goal.phase = 'release';
      goal.timer = 0;
      return this.interact(client, goal);
    }
    const dx = step.x - position.x;
    const dz = step.z - position.z;
    const yaw = yawTo(dx, dz);

    // Eine geschlossene Tür auf dem Weg: stehen bleiben und öffnen.
    const doorId = step.node >= 0 ? this.nav.doorOf(step.node) : 0;
    if (doorId !== 0 && doorId !== goal.target) {
      const record = client.objects.get(doorId);
      const use = this.doorUse;
      if (record?.state === ObjectState.Closed || (use && use.id === doorId && use.timer >= 0)) {
        const opened = this.openDoor(client, doorId, yaw);
        if (opened) return opened;
      } else if (!record) {
        // Der Client kennt die Tür noch nicht: Ein Ziel, das nie übertragen wurde, wäre ein
        // Verstoß. Kurz warten, sonst aufgeben.
        if (++goal.timer > 45) this.drop();
        return { yaw };
      }
    }
    return { yaw, moveZ: 127, buttons: frame % 240 < 80 ? Button.Sprint : 0 };
  }

  /** Öffnet eine Tür auf dem Weg. null: Die Tür ist offen, weiterlaufen. */
  private openDoor(client: FogClient, doorId: number, yaw: number): InputFields | null {
    const record = client.objects.get(doorId);
    let use = this.doorUse;
    if (!use || use.id !== doorId) {
      use = { id: doorId, timer: 0, tries: 0 };
      this.doorUse = use;
    }
    if (record?.state === ObjectState.Open) {
      this.doorUse = null;
      return null;
    }
    use.timer++;
    // Erster Frame ohne Taste (neue Flanke), dann halten. Antwortet der Server nicht (Tür in
    // der Abklingzeit, zu weit weg), nach einer Pause noch einmal.
    if (use.timer === 1) return { yaw };
    if (use.timer <= 6) return { yaw, buttons: Button.Interact, target: doorId };
    if (use.timer < 24) return { yaw, moveZ: use.tries > 0 ? 60 : 0 };
    use.timer = 0;
    if (++use.tries > 3) this.drop();
    return { yaw };
  }

  // --- Interagieren ----------------------------------------------------------------------------

  private interact(client: FogClient, goal: Goal): InputFields {
    const position = client.self.state;
    const face = goal.face!;
    const yaw = yawTo(face.x - position.x, face.z - position.z);
    const known = goal.kind === 'hide' || client.objects.has(goal.target);
    if (!known) {
      this.finish(goal);
      return { yaw };
    }
    if (goal.phase === 'release') {
      goal.phase = 'hold';
      goal.timer = 0;
      goal.before = client.objects.get(goal.target)?.state ?? -1;
      return { yaw };
    }
    goal.timer++;
    const hold: InputFields = { yaw, buttons: Button.Interact, target: goal.target };
    if (goal.kind === 'door') {
      const state = client.objects.get(goal.target)?.state ?? -1;
      if (state !== goal.before || goal.timer > 8) {
        this.finish(goal);
        return { yaw };
      }
      return hold;
    }
    if (goal.kind === 'hide') {
      // Gelingt das Einsteigen, übernimmt whileHidden(). Sonst war das Versteck belegt oder
      // der Server hat abgelehnt.
      if (goal.timer > 40) {
        this.finish(goal);
        return { yaw };
      }
      return hold;
    }
    // Container: Der Inhalt kommt als Ereignis, sobald die Dauer um ist.
    if (client.contents.has(goal.target) || goal.timer > 100) {
      this.finish(goal);
      return { yaw };
    }
    return hold;
  }

  /** Vorhaben beendet. Aus dem Obergeschoss führt der Rückweg wieder hinunter. */
  private finish(goal: Goal): void {
    if (goal.back.length > 0) {
      this.goal = this.make('walk', goal.back);
      return;
    }
    this.goal = null;
    this.idle = 5 + Math.floor(this.random() * 20);
  }
}

/**
 * Gedränge (Abschnitt 7 "Budget"): Die Bots laufen zu einem Punkt, bleiben dort eng zusammen,
 * laufen durcheinander und drehen den Blick in jedem Tick. So entstehen möglichst viele Paare,
 * die die Sichtbarkeit in jedem Durchlauf neu prüfen muss. Das Ziel des Angriffs: Paare in die
 * Rückfallregel "bis 60 m sichtbar" kippen.
 */
export class CrowdBot {
  private readonly random: () => number;
  private steps: Step[] = [];
  private at = 0;
  private frames = 0;

  constructor(
    private readonly nav: NavGrid,
    private readonly meet: Point,
    seed: number,
    private readonly radius = 4,
  ) {
    this.random = seededRandom(seed);
  }

  think(client: FogClient): InputFields {
    if (!client.welcome || client.tick === 0) return {};
    const frame = this.frames++;
    const position = client.self.state;
    let step = this.steps[this.at];
    while (step && Math.hypot(step.x - position.x, step.z - position.z) < 0.45) {
      step = this.steps[++this.at];
    }
    if (!step || frame % 90 === 89) {
      const from = this.nav.nearestFree(position.x, position.z);
      const rect: Rect = {
        minX: this.meet.x - this.radius,
        maxX: this.meet.x + this.radius,
        minZ: this.meet.z - this.radius,
        maxZ: this.meet.z + this.radius,
      };
      const to = this.nav.randomNode(this.random, rect, from);
      const path = from >= 0 && to >= 0 ? this.nav.path(from, to) : null;
      this.steps = (path ?? []).map((node) => ({
        x: this.nav.nodeX(node),
        z: this.nav.nodeZ(node),
        node,
      }));
      this.at = 0;
      step = this.steps[0];
    }
    // Der Blick springt in jedem Tick (Spinbot): Jede Drehung macht die Kamera-Strahlen neu fällig.
    const spin = Math.floor(this.random() * 65536);
    if (!step) return { yaw: spin, moveX: frame % 2 === 0 ? 127 : -127 };
    // Laufen relativ zum gedrehten Blick: Die Achsen gleichen die Drehung aus.
    const heading = Math.atan2(step.x - position.x, step.z - position.z);
    const relative = heading - (spin / 65536) * 2 * Math.PI;
    return {
      yaw: spin,
      moveX: Math.round(Math.sin(relative) * 127),
      moveZ: Math.round(Math.cos(relative) * 127),
      buttons: Button.Sprint,
    };
  }
}
