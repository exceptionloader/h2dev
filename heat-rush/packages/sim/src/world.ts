import RAPIER from '@dimforge/rapier3d-deterministic-compat';
import {
  MAX_OCCLUDERS,
  SIDES,
  type BoxDef,
  type BoxKind,
  type LevelDef,
  type Side,
  type SpawnPoint,
} from '@heatrush/content';
import {
  Button,
  MOVE_AXIS_MAX,
  StateFlag,
  TICK_DT,
  type CharacterState,
  type VehicleState,
} from '@heatrush/protocol';
import { BODY, CONTROLLER, MOVE } from './params';
import { FULL_SPEED_SCALE } from './round';
import { StaticBounds } from './static-bounds';
import { isTileInGrid, tileKey, tileOf } from './tiles';
import { cosQ16, sinQ16 } from './trig';
import type { Vec3 } from './vec';
import { simulateVehicle } from './vehicle';
import {
  Surface,
  type Quat4,
  type VehicleDef,
  type VehicleInput,
  type VehicleMods,
} from './vehicle-types';

/** Der Teil eines Eingabe-Frames, der die Bewegung beeinflusst. */
export interface SimInput {
  moveX: number;
  moveZ: number;
  yaw: number;
  buttons: number;
}

export const NEUTRAL_INPUT: SimInput = Object.freeze({ moveX: 0, moveZ: 0, yaw: 0, buttons: 0 });

/**
 * Änderungen an der Bewegung für einen Tick (M4). speedScale ist Q8 (256 = 100 %) und kommt
 * aus loadSpeedScale: Der Server setzt ihn aus der getragenen Beute, der Client sagt ihn aus
 * Self.Carry.weight vorher.
 */
export interface StepMods {
  speedScale: number;
}

/**
 * Nur ganze Zahlen von 0 bis 256. Alles andere (NaN, zu groß) wäre ein Fehler im Aufrufer: Es
 * zählt als volle Geschwindigkeit, damit nie jemand schneller wird als ohne Beute.
 */
function speedScaleOf(mods: StepMods): number {
  const scale = mods.speedScale;
  if (!Number.isInteger(scale) || scale > FULL_SPEED_SCALE) return FULL_SPEED_SCALE;
  return scale < 0 ? 0 : scale;
}

/**
 * So viele Ticks hintereinander wiederholt der Server die letzte Eingabe, wenn eine fehlt
 * (100 ms). Danach rechnet er ohne Tasten: Eine Figur, deren Verbindung hängt, läuft und schießt
 * nicht weiter.
 */
export const MAX_INPUT_REPEATS = 3;

/**
 * Eingabe für einen Tick, zu dem keine Eingabe des Spielers vorliegt (z. B. weil die Verbindung
 * kurz hängt). Der Server wiederholt erst die letzte Eingabe, danach rechnet er ohne Tasten
 * weiter. Schwerkraft läuft dabei normal: Niemand bleibt in der Luft stehen.
 *
 * Der Client benutzt dieselbe Regel in seiner Vorhersage für Ticks, die er überspringt.
 *
 * @param missedTicks wie viele Ticks in Folge inklusive diesem keine Eingabe hatten (ab 1)
 */
export function substituteInput(last: SimInput, missedTicks: number): SimInput {
  if (missedTicks <= MAX_INPUT_REPEATS) return last;
  return { moveX: 0, moveZ: 0, yaw: last.yaw, buttons: 0 };
}

let rapierReady: Promise<void> | undefined;

function initRapier(): Promise<void> {
  rapierReady ??= RAPIER.init();
  return rapierReady;
}

const f = Math.fround;
const IDENTITY = { x: 0, y: 0, z: 0, w: 1 };
const SKIN = CONTROLLER.skin;
const STEP = CONTROLLER.stepHeight;
const WALKABLE = CONTROLLER.walkableNormalY;
/**
 * Kleinster Annäherungswinkel (als Kosinus zur Flächennormale), für den der Abstand SKIN exakt
 * senkrecht zur Fläche eingehalten wird. Flachere Annäherungen korrigiert restoreSkin().
 */
const MIN_APPROACH = 0.1;
/** So weit voraus wird getastet, damit auch schräg getroffene Flächen rechtzeitig auffallen. */
const CAST_MARGIN = SKIN / MIN_APPROACH;
/** Toleranz, ab der ein zu kleiner Abstand als Fehler gilt. */
const SKIN_TOLERANCE = 1e-4;
/**
 * Kleinere Korrekturen der Höhe am Boden werden ausgelassen. Die Abfrage nach unten liefert
 * von Tick zu Tick Werte, die sich im Rauschen der float32-Rechnung unterscheiden. Ohne diese
 * Schwelle änderte eine stehende Figur in jedem Tick ihr y um einige Zehnmillionstel Meter:
 * Jeder Snapshot unterschiede sich vom vorigen, und eine Delta-Kompression sparte nichts.
 */
const GROUND_SNAP_EPSILON = 1e-5;

/** Kürzere Richtungsvektoren gelten als "ohne Richtung" und machen eine Abfrage ungültig. */
const MIN_DIRECTION = 1e-9;

/**
 * Wogegen eine Abfrage prüft:
 * - solid: alles, was Bewegung und Schüsse aufhält (Level-Geometrie und geschlossene Türen)
 * - sight: solid und dazu reine Sicht-Verdecker (Rauch, noch ohne Inhalt)
 *
 * Figuren, Fahrzeuge und NPCs verdecken nie: Sie stehen gar nicht in dieser Welt.
 */
export type RayLayer = 'solid' | 'sight';

// Kollisionsgruppen von Rapier: obere 16 Bit Mitgliedschaft, untere 16 Bit Filter. Ein Verdecker
// wird geschaltet, indem er seine Mitgliedschaft verliert. Abfragen lesen sie bei jedem Aufruf
// neu, die Beschleunigungsstruktur muss dafür nicht neu gebaut werden.
const GROUP_SOLID = 0x0001;
const GROUP_SIGHT = 0x0002;
const MEMBER_SOLID = ((GROUP_SOLID << 16) | 0xffff) >>> 0;
const MEMBER_NONE = 0x0000ffff;
const QUERY_SOLID = ((0xffff << 16) | GROUP_SOLID) >>> 0;
const QUERY_SIGHT = ((0xffff << 16) | GROUP_SOLID | GROUP_SIGHT) >>> 0;

function queryGroups(layer: RayLayer): number {
  return layer === 'sight' ? QUERY_SIGHT : QUERY_SOLID;
}

/**
 * Kein Filter für die rohe Strahl-Abfrage. Rapiers Hülle übergibt immer eine Funktion, die ohne
 * eigenen Filter nichts zurückgibt, und Rapier zählt das als "behalten": Ohne Funktion behält es
 * ebenso alles, spart aber den Rückruf nach JavaScript für jeden Kandidaten.
 */
type RawRayPredicate = Parameters<RAPIER.BroadPhase['raw']['castRayAndGetNormal']>[11];
const NO_RAY_PREDICATE = undefined as unknown as RawRayPredicate;

interface Occluder {
  collider: RAPIER.Collider;
  active: boolean;
}

/**
 * Überschneidet der Kollisionsquader einer Figur (Fußpunkt feet) einen achsenparallelen Quader?
 * Mit dem Sicherheitsabstand der Bewegung gerechnet: Eine Tür, die hiernach frei ist, klemmt
 * beim Schließen niemanden ein.
 */
export function bodyOverlapsBox(feet: Vec3, center: Vec3, halfExtents: Vec3): boolean {
  const half = BODY.halfWidth + SKIN;
  return (
    Math.abs(feet.x - center.x) < half + halfExtents.x &&
    Math.abs(feet.z - center.z) < half + halfExtents.z &&
    feet.y - SKIN < center.y + halfExtents.y &&
    feet.y + 2 * BODY.halfHeight + SKIN > center.y - halfExtents.y
  );
}

interface CastHit {
  toi: number;
  nx: number;
  ny: number;
  nz: number;
}

/**
 * Treffer eines Strahls: Distanz in Metern und Normale der getroffenen Fläche. Die Normale
 * zeigt aus der Fläche heraus, also zu der Seite, von der der Strahl kommt.
 */
export interface RayHit {
  distance: number;
  nx: number;
  ny: number;
  nz: number;
  /**
   * Seit M5: Untergrund der getroffenen Fläche (Surface): 0 hart, 1 Straße, 2 weich (Wiese,
   * Sand), 3 Wasser. Türen und ungültige Abfragen sind hart.
   */
  surface: number;
}

/** Treffer eines geschobenen Quaders (seit M5): Distanz bis zur Berührung und Normale. */
export interface BoxHit {
  distance: number;
  nx: number;
  ny: number;
  nz: number;
}

/** Untergrund einer Quader-Art. deco erzeugt keinen Collider und taucht hier nie auf. */
function surfaceOf(kind: BoxKind): Surface {
  switch (kind) {
    case 'road':
      return Surface.Road;
    case 'soft':
      return Surface.Soft;
    case 'water':
      return Surface.Water;
    default:
      return Surface.Hard;
  }
}

/** Treffer einer geschobenen Kugel: so weit kommt ihr Mittelpunkt, bis sie Geometrie berührt. */
export interface SphereHit {
  distance: number;
}

function wrapIndex(index: number, length: number): number {
  if (!Number.isFinite(index)) return 0;
  const wrapped = Math.floor(index) % length;
  return wrapped < 0 ? wrapped + length : wrapped;
}

/**
 * Bewegungssimulation für Spielfiguren gegen die statische Level-Geometrie und die Türen.
 *
 * Die Simulation ist eine reine Funktion: step(zustand, eingabe) -> neuer zustand.
 * In der Rapier-Welt liegt nur die statische Geometrie. Die Figur selbst ist kein Körper in
 * der Welt, sondern wird pro Berechnung als Form durch die Welt "geschoben" (Shape Cast).
 * Dadurch hängt das Ergebnis ausschließlich von Zustand, Eingabe, Level und dem Zustand der
 * Türen ab. Das ist die Voraussetzung dafür, dass Client-Prediction und Server bitgleich rechnen.
 *
 * Die Kollisionslogik (Abgleiten, Stufen, Bodenkontakt) ist bewusst selbst geschrieben.
 * Rapiers fertiger KinematicCharacterController lässt Figuren in Ecken aus zwei Wänden und
 * Boden durch den Boden sinken. Für einen autoritativen Server ist das nicht akzeptabel.
 */
export class SimWorld {
  private readonly world: RAPIER.World;
  private readonly shape: RAPIER.Cuboid;
  private readonly shrunkShape: RAPIER.Cuboid;
  private readonly inflatedShape: RAPIER.Cuboid;
  private readonly nearby: RAPIER.Collider[] = [];
  private readonly ray = new RAPIER.Ray({ x: 0, y: 0, z: 0 }, { x: 0, y: 0, z: 1 });
  /**
   * Seit M5: Arbeitsvektoren und Normalen-Puffer für raycast über die rohe Schnittstelle. Die Hülle
   * legt pro Strahl zwei Vektoren in WASM an und gibt sie wieder frei; Räder und Sichtprüfung
   * schießen Tausende Strahlen pro Tick (docs/design/M5.md 4.11).
   */
  private readonly rawOrigin = RAPIER.VectorOps.intoRaw({ x: 0, y: 0, z: 0 });
  private readonly rawDirection = RAPIER.VectorOps.intoRaw({ x: 0, y: 0, z: 1 });
  private readonly rawNormal = new Float32Array(3);
  /**
   * raycast über die rohe Schnittstelle (Standard). Dieselbe Rapier-Funktion mit denselben Werten,
   * also dasselbe Ergebnis. Nur Tests schalten auf die Hülle zurück, um das zu zeigen
   * (test/static-bounds.test.ts).
   */
  rawRays = true;
  private readonly ball = new RAPIER.Ball(0);
  private readonly spawnsBySide = new Map<Side, SpawnPoint[]>();
  private readonly occluders = new Map<number, Occluder>();
  private readonly occluderIdList: number[] = [];
  private occluderChanges = 0;
  private disposed = false;
  /** Untergrund je Collider (Handle), nur für Flächen, die nicht hart sind. */
  private readonly surfaces = new Map<number, number>();
  /** Seit M5: geladene Kacheln (tileKey) mit ihren Collidern. */
  private readonly tiles = new Map<number, RAPIER.Collider[]>();
  /** Seit M5: Quader für castBox. Seine halben Kanten werden pro Abfrage gesetzt. */
  private readonly box = new RAPIER.Cuboid(0.5, 0.5, 0.5);
  /** Seit M5: Grobraster aller festen Collider (static-bounds.ts), Vorprüfung für castBox. */
  private readonly statics = new StaticBounds();
  /**
   * Vorprüfung in castBox an (Standard). Nur Tests schalten sie aus, um zu zeigen, dass sie das
   * Ergebnis nie ändert (test/static-bounds.test.ts).
   */
  castPrefilter = true;
  /** Abfragen, die castBox ohne Rapier beantwortet hat (Vorprüfung frei). Für Tests und Messung. */
  castSkipped = 0;

  // Arbeitsposition (Mittelpunkt des Körpers) während eines step()-Aufrufs
  private px = 0;
  private py = 0;
  private pz = 0;
  private hitWall = false;
  private hitCeiling = false;
  private hitGround = false;
  private moveGrounded = false;

  /** Zählt Ticks, in denen die volle Bewegung ungültig war und eine Teilbewegung benutzt wurde. */
  fallbackMoves = 0;
  /** Zählt Ticks, in denen gar keine gültige Bewegung möglich war. Sollte 0 bleiben (Telemetrie). */
  rejectedMoves = 0;
  /**
   * Zählt raycast- und castSphere-Abfragen mit ungültigen Werten (NaN, unendlich, Richtung ohne
   * Länge). Sie gelten als sofort blockiert. Sollte 0 bleiben (Telemetrie): Jeder Zähler hier
   * ist ein Fehler im aufrufenden Code.
   */
  invalidQueries = 0;

  private constructor(readonly level: LevelDef) {
    // Fehlt einer Seite der Spawn, soll das beim Start auffallen und nicht erst, wenn mitten in
    // der Runde der erste Spieler dieser Seite einsteigt.
    for (const side of SIDES) {
      const spawns = level.spawns.filter((spawn) => spawn.side === side);
      if (spawns.length === 0) {
        throw new Error(`Level hat keine Spawn-Punkte für die Seite ${side}`);
      }
      this.spawnsBySide.set(side, spawns);
    }

    this.world = new RAPIER.World({ x: 0, y: 0, z: 0 });

    for (const box of level.boxes) this.addBox(box);

    // Türen: schaltbare Verdecker mit dem Startzustand aus den Level-Daten.
    const doors = level.doors ?? [];
    if (doors.length > MAX_OCCLUDERS) {
      throw new Error(`Level hat mehr als ${MAX_OCCLUDERS} schaltbare Verdecker`);
    }
    for (const door of doors) {
      if (this.occluders.has(door.id)) throw new Error(`Verdecker ${door.id} ist doppelt`);
      const desc = RAPIER.ColliderDesc.cuboid(
        door.halfExtents[0],
        door.halfExtents[1],
        door.halfExtents[2],
      ).setTranslation(door.center[0], door.center[1], door.center[2]);
      if (door.rotation) {
        desc.setRotation({
          x: door.rotation[0],
          y: door.rotation[1],
          z: door.rotation[2],
          w: door.rotation[3],
        });
      }
      desc.setCollisionGroups(door.closed ? MEMBER_SOLID : MEMBER_NONE);
      const collider = this.world.createCollider(desc);
      // Auch offen im Raster: Eine Abfrage zu viel ändert nichts, eine zu wenig schon.
      this.statics.add(collider.handle, door.center, door.halfExtents, door.rotation);
      this.occluders.set(door.id, { collider, active: door.closed });
      this.occluderIdList.push(door.id);
    }

    this.shape = new RAPIER.Cuboid(BODY.halfWidth, BODY.halfHeight, BODY.halfWidth);
    const shrink = SKIN / 2;
    this.shrunkShape = new RAPIER.Cuboid(
      BODY.halfWidth - shrink,
      BODY.halfHeight - shrink,
      BODY.halfWidth - shrink,
    );
    this.inflatedShape = new RAPIER.Cuboid(
      BODY.halfWidth + SKIN,
      BODY.halfHeight + SKIN,
      BODY.halfWidth + SKIN,
    );

    // Ein Schritt baut die Beschleunigungsstruktur für Abfragen gegen die statische Geometrie.
    this.world.step();
  }

  static async create(level: LevelDef): Promise<SimWorld> {
    // Ein Level in Kacheln hätte hier keine Wand: Sichtprüfung und Bewegung sähen eine leere Stadt.
    // Lieber ein Fehler beim Start als eine Sichtbarkeit, die durch alle Häuser schaut.
    if (level.tiled) {
      throw new Error(`Level ${level.id} ist in Kacheln: SimWorld.createTiled benutzen`);
    }
    await initRapier();
    return new SimWorld(level);
  }

  /**
   * Seit M5: Welt für ein Level in Kacheln (level.tiled). Sie beginnt ohne statische Geometrie
   * außer den Türen; loadTile lädt die Kacheln nach. Abfragen in einer Gegend ohne geladene
   * Kachel treffen dort nichts: Wer simuliert, prüft vorher tilesReady.
   */
  static async createTiled(level: LevelDef): Promise<SimWorld> {
    if (!level.tiled) throw new Error(`Level ${level.id} hat keine Kacheln`);
    if (level.boxes.length > 0) throw new Error('Ein Level in Kacheln hat keine eigenen Quader');
    await initRapier();
    return new SimWorld(level);
  }

  /** Legt einen statischen Quader an. deco hat keine Kollision und bekommt keinen Collider. */
  private addBox(box: BoxDef): RAPIER.Collider | null {
    if (box.kind === 'deco') return null;
    const desc = RAPIER.ColliderDesc.cuboid(
      box.halfExtents[0],
      box.halfExtents[1],
      box.halfExtents[2],
    ).setTranslation(box.center[0], box.center[1], box.center[2]);
    if (box.rotation) {
      desc.setRotation({
        x: box.rotation[0],
        y: box.rotation[1],
        z: box.rotation[2],
        w: box.rotation[3],
      });
    }
    desc.setCollisionGroups(MEMBER_SOLID);
    const collider = this.world.createCollider(desc);
    this.statics.add(collider.handle, box.center, box.halfExtents, box.rotation);
    const surface = surfaceOf(box.kind);
    if (surface !== Surface.Hard) this.surfaces.set(collider.handle, surface);
    return collider;
  }

  /** Ist diese Welt aus Kacheln gebaut (createTiled)? */
  get isTiled(): boolean {
    return this.level.tiled !== undefined;
  }

  /**
   * Seit M5: lädt eine Kachel. Die Quader kommen aus decodeTile (packages/content). Eine schon
   * geladene Kachel wird ersetzt. Kacheln außerhalb des Rasters sind ein Fehler im Aufrufer.
   */
  loadTile(tx: number, tz: number, boxes: readonly BoxDef[]): void {
    if (this.disposed) throw new Error('SimWorld wurde bereits freigegeben');
    if (!this.isTiled) throw new Error('Diese Welt hat keine Kacheln');
    if (!isTileInGrid(tx, tz)) throw new Error(`Kachel ${tx}/${tz} liegt außerhalb des Rasters`);
    this.removeTile(tileKey(tx, tz));
    const colliders: RAPIER.Collider[] = [];
    for (const box of boxes) {
      const collider = this.addBox(box);
      if (collider) colliders.push(collider);
    }
    this.tiles.set(tileKey(tx, tz), colliders);
    // Wie im Konstruktor: Der Schritt bringt die Abfrage-Struktur auf den neuen Stand.
    this.world.step();
  }

  /** Seit M5: entfernt eine Kachel. Eine nicht geladene Kachel ist kein Fehler. */
  unloadTile(tx: number, tz: number): void {
    if (this.disposed) throw new Error('SimWorld wurde bereits freigegeben');
    if (!isTileInGrid(tx, tz)) return;
    if (this.removeTile(tileKey(tx, tz))) this.world.step();
  }

  private removeTile(key: number): boolean {
    const colliders = this.tiles.get(key);
    if (!colliders) return false;
    for (const collider of colliders) {
      this.surfaces.delete(collider.handle);
      this.statics.remove(collider.handle);
      this.world.removeCollider(collider, false);
    }
    this.tiles.delete(key);
    return true;
  }

  /** Ist die Kachel geladen? Eine Welt ohne Kacheln hat ihre ganze Geometrie immer. */
  hasTile(tx: number, tz: number): boolean {
    if (!this.isTiled) return true;
    return this.tiles.has(tileKey(tx, tz));
  }

  /** Zahl der geladenen Kacheln (Telemetrie, Tests). */
  get loadedTiles(): number {
    return this.tiles.size;
  }

  /**
   * Sind alle Kacheln im Raster geladen, die das Quadrat x ± margin, z ± margin berühren?
   * Außerhalb des Rasters gibt es nichts zu laden. Ohne Kacheln immer true.
   */
  tilesReady(x: number, z: number, margin: number): boolean {
    if (!this.isTiled) return true;
    if (!Number.isFinite(x) || !Number.isFinite(z) || !(margin >= 0)) return false;
    const low = tileOf(x - margin, z - margin);
    const high = tileOf(x + margin, z + margin);
    for (let tz = low.tz; tz <= high.tz; tz++) {
      for (let tx = low.tx; tx <= high.tx; tx++) {
        if (isTileInGrid(tx, tz) && !this.tiles.has(tileKey(tx, tz))) return false;
      }
    }
    return true;
  }

  /**
   * Seit M5: schiebt einen gedrehten Quader durch die statische Geometrie (Karosserie eines
   * Fahrzeugs, Ausstiegspunkte). Liefert, wie weit seine Mitte in Richtung (dx, dy, dz) kommt,
   * und die Normale der berührten Fläche.
   *
   * Ein Quader, der schon am Start in Geometrie steckt, meldet Distanz 0 mit der Normale gegen
   * die Richtung (wie raycast). maxDistance <= 0 trifft nichts. Ungültige Werte gelten als sofort
   * blockiert und werden gezählt (invalidQueries).
   */
  castBox(
    center: Vec3,
    half: Vec3,
    rot: Quat4,
    dx: number,
    dy: number,
    dz: number,
    maxDistance: number,
  ): BoxHit | null {
    if (this.disposed) throw new Error('SimWorld wurde bereits freigegeben');
    if (maxDistance <= 0) return null;
    const length = Math.sqrt(dx * dx + dy * dy + dz * dz);
    const validShape =
      half.x > 0 &&
      half.y > 0 &&
      half.z > 0 &&
      Number.isFinite(half.x + half.y + half.z) &&
      Number.isFinite(rot.x + rot.y + rot.z + rot.w) &&
      rot.x * rot.x + rot.y * rot.y + rot.z * rot.z + rot.w * rot.w > 0.5;
    if (!this.isValidQuery(center.x, center.y, center.z, length, maxDistance, validShape)) {
      return { distance: 0, nx: 0, ny: 1, nz: 0 };
    }
    const ux = dx / length;
    const uy = dy / length;
    const uz = dz / length;
    if (this.castPrefilter && !this.mayTouchStatic(center, half, rot, ux, uy, uz, maxDistance)) {
      this.castSkipped++;
      return null;
    }
    const shape = this.box;
    shape.halfExtents.x = half.x;
    shape.halfExtents.y = half.y;
    shape.halfExtents.z = half.z;
    if (this.world.intersectionWithShape(center, rot, shape, undefined, QUERY_SOLID) !== null) {
      return { distance: 0, nx: -ux, ny: -uy, nz: -uz };
    }
    const hit = this.world.castShape(
      center,
      rot,
      { x: ux, y: uy, z: uz },
      shape,
      0,
      maxDistance,
      false,
      undefined,
      QUERY_SOLID,
    );
    if (!hit) return null;
    const normal = hit.normal1;
    return {
      distance: Math.max(0, hit.time_of_impact),
      nx: normal.x,
      ny: normal.y,
      nz: normal.z,
    };
  }

  /**
   * Vorprüfung für castBox: Kann der auf dem Weg überstrichene Bereich überhaupt einen festen
   * Collider berühren? Achsenparalleler Quader um Start- und Endlage. false heißt sicher frei,
   * dann wären Überschneidung am Start und Treffer auf dem Weg beide null.
   */
  private mayTouchStatic(
    center: Vec3,
    half: Vec3,
    rot: Quat4,
    ux: number,
    uy: number,
    uz: number,
    maxDistance: number,
  ): boolean {
    if (!Number.isFinite(maxDistance)) return true;
    const { x, y, z, w } = rot;
    const n = x * x + y * y + z * z + w * w;
    // Rapier dreht ohne Normieren: Eine Drehung mit Norm über 1 vergrößert den Quader um n.
    const s = 2 / n;
    const grow = n > 1 ? n : 1;
    const m00 = Math.abs(1 - s * (y * y + z * z));
    const m01 = Math.abs(s * (x * y - z * w));
    const m02 = Math.abs(s * (x * z + y * w));
    const m10 = Math.abs(s * (x * y + z * w));
    const m11 = Math.abs(1 - s * (x * x + z * z));
    const m12 = Math.abs(s * (y * z - x * w));
    const m20 = Math.abs(s * (x * z - y * w));
    const m21 = Math.abs(s * (y * z + x * w));
    const m22 = Math.abs(1 - s * (x * x + y * y));
    const ex = grow * (m00 * half.x + m01 * half.y + m02 * half.z);
    const ey = grow * (m10 * half.x + m11 * half.y + m12 * half.z);
    const ez = grow * (m20 * half.x + m21 * half.y + m22 * half.z);
    const tx = ux * maxDistance;
    const ty = uy * maxDistance;
    const tz = uz * maxDistance;
    const query = this.statics.query;
    query[0] = center.x + Math.min(0, tx) - ex;
    query[1] = center.y + Math.min(0, ty) - ey;
    query[2] = center.z + Math.min(0, tz) - ez;
    query[3] = center.x + Math.max(0, tx) + ex;
    query[4] = center.y + Math.max(0, ty) + ey;
    query[5] = center.z + Math.max(0, tz) + ez;
    return this.statics.overlapsQuery();
  }

  /**
   * Seit M5: simuliert ein Fahrzeug genau einen Tick gegen die statische Geometrie dieser Welt
   * (docs/design/M5.md 3.1, Modell in vehicle.ts). Der übergebene Zustand bleibt unverändert.
   * Andere Fahrzeuge und Figuren kennt die Funktion nicht (vehicle-collide.ts im Server).
   */
  stepVehicle(
    state: VehicleState,
    input: VehicleInput,
    def: VehicleDef,
    mods: VehicleMods,
  ): VehicleState {
    if (this.disposed) throw new Error('SimWorld wurde bereits freigegeben');
    return simulateVehicle(this, state, input, def, mods);
  }

  /**
   * Startzustand an einem Spawn-Punkt, gezählt über alle Spawns des Levels (erst Crew, dann
   * Polizei). Der Index wird auf die vorhandenen Spawns abgebildet. Für den Einstieg eines
   * Spielers ist spawnStateFor gedacht.
   */
  spawnState(spawnIndex: number): CharacterState {
    return this.stateAt(this.spawnAt(this.level.spawns, spawnIndex));
  }

  spawnYaw(spawnIndex: number): number {
    return this.spawnAt(this.level.spawns, spawnIndex).yaw;
  }

  /** Startzustand am n-ten Spawn einer Seite (n wird auf die Spawns dieser Seite abgebildet). */
  spawnStateFor(side: Side, n: number): CharacterState {
    return this.stateAt(this.spawnAt(this.spawnsOf(side), n));
  }

  spawnYawFor(side: Side, n: number): number {
    return this.spawnAt(this.spawnsOf(side), n).yaw;
  }

  private spawnsOf(side: Side): readonly SpawnPoint[] {
    const spawns = this.spawnsBySide.get(side);
    // Die Seite kommt aus dem Ticket. Ein unbekannter Wert darf nie still bei der Crew landen.
    if (!spawns) throw new Error(`Unbekannte Seite: ${String(side)}`);
    return spawns;
  }

  private spawnAt(spawns: readonly SpawnPoint[], index: number): SpawnPoint {
    const spawn = spawns[wrapIndex(index, spawns.length)];
    if (!spawn) throw new Error('Level hat keine Spawn-Punkte');
    return spawn;
  }

  private stateAt(spawn: SpawnPoint): CharacterState {
    return {
      x: f(spawn.position[0]),
      y: f(spawn.position[1]),
      z: f(spawn.position[2]),
      vx: 0,
      vy: 0,
      vz: 0,
      flags: 0,
    };
  }

  /**
   * Schaltet einen Verdecker (eine Tür aus level.doors, nach ihrer ID). Aktiv blockiert er
   * Bewegung, Schüsse und Sicht, sonst gar nichts. Der Server schaltet nach seinen Regeln, der
   * Client stellt für seine Vorhersage den Zustand aus dem letzten ObjectRecord ein.
   * Eine unbekannte ID ist ein Fehler im aufrufenden Code.
   */
  setOccluder(id: number, active: boolean): void {
    if (this.disposed) throw new Error('SimWorld wurde bereits freigegeben');
    const occluder = this.occluders.get(id);
    if (!occluder) throw new Error(`Unbekannter Verdecker ${id}`);
    if (occluder.active === active) return;
    occluder.active = active;
    occluder.collider.setCollisionGroups(active ? MEMBER_SOLID : MEMBER_NONE);
    this.occluderChanges++;
  }

  /** Ob dieser Verdecker gerade blockiert. false auch für eine unbekannte ID. */
  isOccluderActive(id: number): boolean {
    return this.occluders.get(id)?.active ?? false;
  }

  /** IDs aller schaltbaren Verdecker in der Reihenfolge der Level-Daten. Immer dasselbe Feld. */
  occluderIds(): readonly number[] {
    return this.occluderIdList;
  }

  /**
   * Zählt jede Zustandsänderung eines Verdeckers. Wer Ergebnisse von Sicht-Abfragen aufhebt,
   * verwirft sie, sobald sich dieser Wert ändert.
   */
  get occluderRevision(): number {
    return this.occluderChanges;
  }

  /** Prüft, ob eine Figur an dieser Fußposition in Geometrie steckt (auch in einer geschlossenen Tür). */
  isInsideGeometry(x: number, y: number, z: number): boolean {
    return (
      this.world.intersectionWithShape(
        { x, y: y + BODY.halfHeight, z },
        IDENTITY,
        this.shrunkShape,
        undefined,
        QUERY_SOLID,
      ) !== null
    );
  }

  /**
   * Strahl gegen die statische Geometrie und die aktiven Verdecker (Schüsse, Sichtlinien).
   *
   * Die Abfrage liest nur. Sie verändert weder die Welt noch den Arbeitszustand von step().
   *
   * - Ein Ursprung in oder genau auf Geometrie trifft sofort (Distanz 0, Normale gegen die
   *   Strahlrichtung). So kann niemand aus einer Wand heraus schießen oder sehen.
   * - Eine Strecke ohne Länge (maxDistance <= 0) trifft nichts.
   * - Ungültige Werte gelten als sofort blockiert und werden gezählt (invalidQueries). Die
   *   sichere Antwort auf eine kaputte Abfrage ist "keine freie Bahn". Eine Ausnahme würde den
   *   Tick für alle Spieler abbrechen.
   *
   * @param dx Richtung, wird normiert (erwartet ist ein Einheitsvektor)
   * @param maxDistance Länge des Strahls in Metern, Infinity ist erlaubt
   * @param layer wogegen geprüft wird, Standard 'solid'
   */
  raycast(
    ox: number,
    oy: number,
    oz: number,
    dx: number,
    dy: number,
    dz: number,
    maxDistance: number,
    layer: RayLayer = 'solid',
  ): RayHit | null {
    if (this.disposed) throw new Error('SimWorld wurde bereits freigegeben');
    if (maxDistance <= 0) return null;
    const length = Math.sqrt(dx * dx + dy * dy + dz * dz);
    if (!this.isValidQuery(ox, oy, oz, length, maxDistance)) {
      return { distance: 0, nx: 0, ny: 1, nz: 0, surface: Surface.Hard };
    }
    const ux = dx / length;
    const uy = dy / length;
    const uz = dz / length;

    let handle: number;
    let timeOfImpact: number;
    let nx: number;
    let ny: number;
    let nz: number;
    if (this.rawRays) {
      const origin = this.rawOrigin;
      origin.x = ox;
      origin.y = oy;
      origin.z = oz;
      const direction = this.rawDirection;
      direction.x = ux;
      direction.y = uy;
      direction.z = uz;
      const world = this.world;
      // solid = true: Geometrie ist massiv, nicht hohl (siehe oben, Ursprung in Geometrie).
      const raw = world.broadPhase.raw.castRayAndGetNormal(
        world.narrowPhase.raw,
        world.bodies.raw,
        world.colliders.raw,
        origin,
        direction,
        maxDistance,
        true,
        0,
        queryGroups(layer),
        undefined,
        undefined,
        NO_RAY_PREDICATE,
      );
      if (!raw) return null;
      handle = raw.colliderHandle();
      timeOfImpact = raw.time_of_impact();
      const normal = this.rawNormal;
      raw.normal(normal);
      raw.free();
      nx = normal[0]!;
      ny = normal[1]!;
      nz = normal[2]!;
    } else {
      const ray = this.ray;
      ray.origin.x = ox;
      ray.origin.y = oy;
      ray.origin.z = oz;
      ray.dir.x = ux;
      ray.dir.y = uy;
      ray.dir.z = uz;
      const hit = this.world.castRayAndGetNormal(
        ray,
        maxDistance,
        true,
        undefined,
        queryGroups(layer),
      );
      if (!hit) return null;
      handle = hit.collider.handle;
      timeOfImpact = hit.timeOfImpact;
      nx = hit.normal.x;
      ny = hit.normal.y;
      nz = hit.normal.z;
    }
    const surface = this.surfaces.get(handle) ?? Surface.Hard;
    // Liegt der Ursprung in Geometrie, liefert Rapier keine Normale (Nullvektor).
    if (nx * nx + ny * ny + nz * nz < 0.5) {
      return { distance: 0, nx: -ux, ny: -uy, nz: -uz, surface };
    }
    return { distance: Math.max(0, timeOfImpact), nx, ny, nz, surface };
  }

  /**
   * Schiebt eine Kugel durch die statische Geometrie (Kamera-Kollision) und liefert, wie weit
   * ihr Mittelpunkt kommt.
   *
   * Genauigkeit: Rapiers Shape Cast trifft die Berührung nur auf 1 bis 2 cm genau. Die Kugel
   * kann am Ende also etwa 1 cm in einer Fläche stecken oder 2 cm davor anhalten. Das Ergebnis
   * ist trotzdem auf jeder Plattform bitgleich.
   *
   * Steckt die Kugel schon am Start in Geometrie, ist die Distanz 0, egal in welche Richtung.
   * Das prüft eine eigene Überschneidungs-Abfrage: Rapiers Shape Cast ist bei einem Start in
   * Geometrie nicht verlässlich und meldet je nach Richtung gar keinen Treffer. Eine Kamera,
   * die in einer Wand startet, dürfte sonst durch die Wand nach hinten wandern.
   *
   * Für maxDistance <= 0 und ungültige Werte gilt dasselbe wie bei raycast.
   */
  castSphere(
    ox: number,
    oy: number,
    oz: number,
    dx: number,
    dy: number,
    dz: number,
    radius: number,
    maxDistance: number,
    layer: RayLayer = 'solid',
  ): SphereHit | null {
    if (this.disposed) throw new Error('SimWorld wurde bereits freigegeben');
    if (maxDistance <= 0) return null;
    const length = Math.sqrt(dx * dx + dy * dy + dz * dz);
    const validRadius = radius >= 0 && Number.isFinite(radius);
    if (!this.isValidQuery(ox, oy, oz, length, maxDistance, validRadius)) return { distance: 0 };

    const origin = { x: ox, y: oy, z: oz };
    const groups = queryGroups(layer);
    this.ball.radius = radius;
    if (this.world.intersectionWithShape(origin, IDENTITY, this.ball, undefined, groups) !== null) {
      return { distance: 0 };
    }
    // Ab hier dieselben Regeln wie bei den Abfragen der Bewegung (siehe cast()).
    const hit = this.world.castShape(
      origin,
      IDENTITY,
      { x: dx / length, y: dy / length, z: dz / length },
      this.ball,
      0,
      maxDistance,
      false,
      undefined,
      groups,
    );
    return hit ? { distance: Math.max(0, hit.time_of_impact) } : null;
  }

  /** Prüft die Werte einer Abfrage, bevor sie an Rapier gehen, und zählt ungültige. */
  private isValidQuery(
    ox: number,
    oy: number,
    oz: number,
    directionLength: number,
    maxDistance: number,
    extra = true,
  ): boolean {
    const valid =
      extra &&
      Number.isFinite(ox) &&
      Number.isFinite(oy) &&
      Number.isFinite(oz) &&
      Number.isFinite(directionLength) &&
      directionLength > MIN_DIRECTION &&
      maxDistance > 0; // schließt NaN aus, lässt Infinity zu
    if (!valid) this.invalidQueries++;
    return valid;
  }

  /**
   * Simuliert genau einen Tick (TICK_DT) und liefert den neuen Zustand.
   * Der übergebene Zustand wird nicht verändert. Ohne mods läuft alles wie vor M4.
   */
  step(state: CharacterState, input: SimInput, mods?: StepMods): CharacterState {
    if (this.disposed) throw new Error('SimWorld wurde bereits freigegeben');
    const dt = TICK_DT;

    const wasGrounded = (state.flags & StateFlag.Grounded) !== 0;
    const jumpWasHeld = (state.flags & StateFlag.JumpHeld) !== 0;
    const jumpDown = (input.buttons & Button.Jump) !== 0;
    const sprintDown = (input.buttons & Button.Sprint) !== 0;

    // --- Wunschrichtung aus den Eingabeachsen (Länge auf 1 begrenzt: diagonal ist nicht schneller)
    let mx = input.moveX / MOVE_AXIS_MAX;
    let mz = input.moveZ / MOVE_AXIS_MAX;
    const lengthSq = mx * mx + mz * mz;
    if (lengthSq > 1) {
      const inv = 1 / Math.sqrt(lengthSq);
      mx *= inv;
      mz *= inv;
    }
    const sin = sinQ16(input.yaw);
    const cos = cosQ16(input.yaw);
    // Linkshändiges System wie in Babylon.js: Yaw 0 blickt nach +Z, +X ist rechts.
    const wishX = cos * mx + sin * mz;
    const wishZ = -sin * mx + cos * mz;

    // Sprint nur, wenn "vorwärts" überwiegt (höchstens 45° neben der Blickrichtung). moveZ > 0
    // allein reicht nicht: Die Richtung ist oben normiert, mit moveX 127 und moveZ 1 liefe die
    // Figur sonst mit vollem Sprinttempo fast quer. Tastatur-Diagonalen (W+A) sprinten weiter.
    const sprinting = sprintDown && input.moveZ > 0 && input.moveZ >= Math.abs(input.moveX);
    // Beute bremst (M4): Der Faktor ist Q8, die Teilung durch 256 ist exakt.
    const scale = mods ? speedScaleOf(mods) : FULL_SPEED_SCALE;
    const baseSpeed = sprinting ? MOVE.sprintSpeed : MOVE.walkSpeed;
    const speed = scale === FULL_SPEED_SCALE ? baseSpeed : (baseSpeed * scale) / FULL_SPEED_SCALE;
    const targetVx = wishX * speed;
    const targetVz = wishZ * speed;

    // --- Horizontale Geschwindigkeit an das Ziel annähern
    let vx = state.vx;
    let vz = state.vz;
    const maxDelta = (wasGrounded ? MOVE.groundAccel : MOVE.airAccel) * dt;
    const dvx = targetVx - vx;
    const dvz = targetVz - vz;
    const deltaLen = Math.sqrt(dvx * dvx + dvz * dvz);
    if (deltaLen <= maxDelta) {
      vx = targetVx;
      vz = targetVz;
    } else {
      const scale = maxDelta / deltaLen;
      vx += dvx * scale;
      vz += dvz * scale;
    }

    // --- Vertikale Geschwindigkeit: Sprung nur vom Boden und nur bei neuem Tastendruck
    let vy = state.vy;
    const jumped = wasGrounded && jumpDown && !jumpWasHeld;
    if (jumped) {
      vy = MOVE.jumpSpeed;
    } else if (wasGrounded) {
      vy = 0;
    } else {
      vy -= MOVE.gravity * dt;
      if (vy < -MOVE.terminalSpeed) vy = -MOVE.terminalSpeed;
    }

    // --- Bewegung mit Kollision
    // Jede Bewegung wird am Ende geprüft: Abstand zu allen Flächen wiederhergestellt und nicht
    // in Geometrie. Ist die volle Bewegung ungültig (z. B. in einem spitzen Winkel zwischen
    // Boden und schräger Decke), wird erst nur vertikal, dann nur horizontal versucht. Geht
    // nichts davon, bleibt die Figur stehen. Sie kann also nie in Geometrie geraten.
    const dx = vx * dt;
    const dy = vy * dt;
    const dz = vz * dt;
    const groundMode = wasGrounded && !jumped;
    let grounded = false;
    let moved = this.attemptMove(state, dx, dy, dz, groundMode);
    if (!moved) {
      this.fallbackMoves++;
      moved = this.attemptMove(state, 0, dy, 0, groundMode);
      if (!moved) moved = this.attemptMove(state, dx, 0, dz, groundMode);
    }

    let nextX = state.x;
    let nextY = state.y;
    let nextZ = state.z;
    if (moved) {
      nextX = f(this.px);
      nextY = f(this.py - BODY.halfHeight);
      nextZ = f(this.pz);
      grounded = this.moveGrounded;
      if (grounded) vy = 0;
      else if (groundMode) vy = 0;
      if (this.hitCeiling && vy > 0) vy = 0;
    } else {
      this.rejectedMoves++;
      vy = 0;
      grounded = wasGrounded;
    }

    // Tatsächliche horizontale Bewegung als Geschwindigkeit übernehmen: Wer gegen eine Wand
    // läuft, baut keine Geschwindigkeit auf. Die mitgeführte Geschwindigkeit ist auf das
    // Sprinttempo begrenzt.
    vx = (nextX - state.x) / dt;
    vz = (nextZ - state.z) / dt;
    const horizontalSq = vx * vx + vz * vz;
    if (horizontalSq > MOVE.sprintSpeed * MOVE.sprintSpeed) {
      const scale = MOVE.sprintSpeed / Math.sqrt(horizontalSq);
      vx *= scale;
      vz *= scale;
    }

    let flags = 0;
    if (grounded) flags |= StateFlag.Grounded;
    if (jumpDown) flags |= StateFlag.JumpHeld;

    // Alle Werte auf float32 runden: So ist der Zustand verlustfrei übertragbar und passt
    // exakt zu dem, was Rapier intern rechnet.
    return { x: nextX, y: nextY, z: nextZ, vx: f(vx), vy: f(vy), vz: f(vz), flags };
  }

  /**
   * Führt eine Bewegung vom gegebenen Zustand aus und prüft das Ergebnis.
   * Liefert false, wenn die Endposition ungültig wäre. Die Arbeitsposition ist dann wertlos.
   */
  private attemptMove(
    state: CharacterState,
    dx: number,
    dy: number,
    dz: number,
    groundMode: boolean,
  ): boolean {
    this.px = state.x;
    this.py = state.y + BODY.halfHeight;
    this.pz = state.z;
    this.hitWall = false;
    this.hitCeiling = false;
    this.hitGround = false;
    this.moveGrounded = false;

    if (groundMode) {
      this.groundMove(dx, dz);
      // Am Boden bleiben: nach unten tasten (Treppen und Gefälle abwärts)
      const below = this.cast(0, -1, 0, STEP + CAST_MARGIN);
      if (below && below.ny >= WALKABLE) {
        const drop = below.toi - SKIN / below.ny;
        if (drop <= STEP) {
          if (Math.abs(drop) >= GROUND_SNAP_EPSILON) this.py -= drop;
          this.moveGrounded = true;
        }
      }
    } else {
      this.slide(dx, dy, dz, false);
      if (dy <= 0) {
        const below = this.cast(0, -1, 0, SKIN + CAST_MARGIN);
        if (below && below.ny >= WALKABLE) {
          const drop = below.toi - SKIN / below.ny;
          if (drop <= SKIN) {
            this.py -= drop;
            this.moveGrounded = true;
          }
        }
      }
    }

    if (!this.restoreSkin()) return false;
    return !this.isInsideGeometry(this.px, this.py - BODY.halfHeight, this.pz);
  }

  /**
   * Stellt den Abstand SKIN zu allen Flächen in der Nähe wieder her.
   *
   * Beim Abgleiten wird der Abstand entlang der Bewegungsrichtung gemessen. Wer in sehr
   * flachem Winkel an einer Wand entlangläuft, kommt ihr deshalb pro Tick ein kleines Stück
   * näher. Ohne diese Korrektur würde die Figur die Wand irgendwann berühren, und Abfragen mit
   * sich berührenden Formen sind unzuverlässig.
   */
  private restoreSkin(): boolean {
    for (let pass = 0; pass < 8; pass++) {
      const position = { x: this.px, y: this.py, z: this.pz };
      this.nearby.length = 0;
      this.world.intersectionsWithShape(
        position,
        IDENTITY,
        this.inflatedShape,
        (collider) => {
          this.nearby.push(collider);
          return true;
        },
        undefined,
        QUERY_SOLID,
      );
      let pushed = false;
      for (const collider of this.nearby) {
        const contact = collider.contactShape(this.shape, position, IDENTITY, SKIN);
        if (!contact) continue;
        const missing = SKIN - contact.distance;
        if (missing <= SKIN_TOLERANCE) continue;
        // normal1 zeigt von der Fläche zur Figur.
        this.px += contact.normal1.x * missing;
        this.py += contact.normal1.y * missing;
        this.pz += contact.normal1.z * missing;
        position.x = this.px;
        position.y = this.py;
        position.z = this.pz;
        pushed = true;
      }
      if (!pushed) return true;
    }
    // Nach mehreren Durchgängen immer noch zu nah an einer Fläche: Die Flächen widersprechen
    // sich (Keil oder zu enger Spalt). Diese Position ist nicht erreichbar.
    return false;
  }

  /** Schiebt die Körperform von der Arbeitsposition aus in eine Richtung (Einheitsvektor). */
  private cast(dx: number, dy: number, dz: number, maxDistance: number): CastHit | null {
    const hit = this.world.castShape(
      { x: this.px, y: this.py, z: this.pz },
      IDENTITY,
      { x: dx, y: dy, z: dz },
      this.shape,
      0,
      maxDistance,
      false,
      undefined,
      QUERY_SOLID,
    );
    if (!hit) return null;
    const normal = hit.normal1;
    return { toi: hit.time_of_impact, nx: normal.x, ny: normal.y, nz: normal.z };
  }

  /**
   * Wie weit die Figur in Richtung (ux, uy, uz) laufen darf, damit sie senkrecht zur
   * getroffenen Fläche den Abstand SKIN behält.
   */
  private allowedTravel(hit: CastHit, ux: number, uy: number, uz: number): number {
    const approach = -(ux * hit.nx + uy * hit.ny + uz * hit.nz);
    return hit.toi - SKIN / Math.max(approach, MIN_APPROACH);
  }

  /**
   * Bewegung am Boden: horizontal abgleiten und, wenn eine Kante im Weg ist, eine Stufe
   * hochsteigen. Es gewinnt die Variante, die horizontal weiter kommt.
   */
  private groundMove(dx: number, dz: number): void {
    const startX = this.px;
    const startY = this.py;
    const startZ = this.pz;

    this.slide(dx, 0, dz, true);
    if (!this.hitWall) return;

    const plainX = this.px;
    const plainY = this.py;
    const plainZ = this.pz;
    const plainProgress =
      (plainX - startX) * (plainX - startX) + (plainZ - startZ) * (plainZ - startZ);

    // Variante mit Stufe: hoch, vorwärts, wieder runter
    this.px = startX;
    this.py = startY;
    this.pz = startZ;
    const above = this.cast(0, 1, 0, STEP + CAST_MARGIN);
    const rise = above ? Math.min(STEP, Math.max(0, this.allowedTravel(above, 0, 1, 0))) : STEP;
    let accepted = false;
    if (rise > 0.01) {
      this.py += rise;
      this.slide(dx, 0, dz, true);
      const below = this.cast(0, -1, 0, rise + CAST_MARGIN);
      if (below === null) {
        // Kein Boden in Reichweite: wieder auf die Ausgangshöhe absenken.
        this.py -= rise;
        accepted = true;
      } else if (below.ny >= WALKABLE) {
        this.py -= Math.min(rise, Math.max(0, below.toi - SKIN / below.ny));
        accepted = true;
      }
      if (accepted) {
        const stepProgress =
          (this.px - startX) * (this.px - startX) + (this.pz - startZ) * (this.pz - startZ);
        if (stepProgress <= plainProgress + 1e-8) accepted = false;
      }
    }
    if (!accepted) {
      this.px = plainX;
      this.py = plainY;
      this.pz = plainZ;
    }
  }

  /**
   * Bewegt die Arbeitsposition um (dx, dy, dz) und gleitet an Hindernissen ab.
   * Die Figur hält zu jeder Fläche den Abstand SKIN, damit sich Formen nie berühren.
   *
   * groundMode: Zu steile Flächen wirken wie senkrechte Wände. So kann niemand eine steile
   * Rampe hochlaufen, indem er dagegen drückt.
   */
  private slide(dx: number, dy: number, dz: number, groundMode: boolean): void {
    let rx = dx;
    let ry = dy;
    let rz = dz;
    // Bisher getroffene Flächen als flache Liste [nx, ny, nz, ...]
    const planes: number[] = [];

    for (let iteration = 0; iteration < CONTROLLER.maxSlides; iteration++) {
      const length = Math.sqrt(rx * rx + ry * ry + rz * rz);
      if (length < 1e-6) return;
      const ux = rx / length;
      const uy = ry / length;
      const uz = rz / length;

      const hit = this.cast(ux, uy, uz, length + CAST_MARGIN);
      const allowed = hit ? this.allowedTravel(hit, ux, uy, uz) : Infinity;
      if (!hit || allowed >= length) {
        this.px += rx;
        this.py += ry;
        this.pz += rz;
        return;
      }

      const travel = Math.max(0, allowed);
      this.px += ux * travel;
      this.py += uy * travel;
      this.pz += uz * travel;
      const left = length - travel;
      rx = ux * left;
      ry = uy * left;
      rz = uz * left;

      let nx = hit.nx;
      let ny = hit.ny;
      let nz = hit.nz;
      if (ny >= WALKABLE) this.hitGround = true;
      else if (ny <= -0.5) this.hitCeiling = true;
      else this.hitWall = true;

      if (groundMode && ny < WALKABLE) {
        const horizontal = Math.sqrt(nx * nx + nz * nz);
        if (horizontal < 1e-6) return;
        nx /= horizontal;
        nz /= horizontal;
        ny = 0;
      }
      planes.push(nx, ny, nz);

      // Restbewegung so beschneiden, dass sie in keine der getroffenen Flächen hineinführt.
      const count = planes.length / 3;
      let resolved = false;
      for (let i = 0; i < count && !resolved; i++) {
        const ax = planes[i * 3]!;
        const ay = planes[i * 3 + 1]!;
        const az = planes[i * 3 + 2]!;
        const into = rx * ax + ry * ay + rz * az;
        const cx = rx - ax * into;
        const cy = ry - ay * into;
        const cz = rz - az * into;
        let valid = true;
        for (let j = 0; j < count; j++) {
          if (j === i) continue;
          const dot = cx * planes[j * 3]! + cy * planes[j * 3 + 1]! + cz * planes[j * 3 + 2]!;
          if (dot < -1e-9) {
            valid = false;
            break;
          }
        }
        if (valid) {
          rx = cx;
          ry = cy;
          rz = cz;
          resolved = true;
        }
      }
      if (!resolved) {
        if (count !== 2) return;
        // Zwei Flächen bilden eine Kante: nur noch entlang der Kante bewegen.
        const ax = planes[0]!;
        const ay = planes[1]!;
        const az = planes[2]!;
        const bx = planes[3]!;
        const by = planes[4]!;
        const bz = planes[5]!;
        let kx = ay * bz - az * by;
        let ky = az * bx - ax * bz;
        let kz = ax * by - ay * bx;
        const kLength = Math.sqrt(kx * kx + ky * ky + kz * kz);
        if (kLength < 1e-6) return;
        kx /= kLength;
        ky /= kLength;
        kz /= kLength;
        const along = rx * kx + ry * ky + rz * kz;
        rx = kx * along;
        ry = ky * along;
        rz = kz * along;
      }
    }
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.rawOrigin.free();
    this.rawDirection.free();
    this.world.free();
  }
}
