import RAPIER from '@dimforge/rapier3d-deterministic-compat';
import type { LevelDef } from '@heatrush/content';
import { Button, MOVE_AXIS_MAX, StateFlag, TICK_DT, type CharacterState } from '@heatrush/protocol';
import { BODY, CONTROLLER, MOVE } from './params';
import { cosQ16, sinQ16 } from './trig';

/** Der Teil eines Eingabe-Frames, der die Bewegung beeinflusst. */
export interface SimInput {
  moveX: number;
  moveZ: number;
  yaw: number;
  buttons: number;
}

export const NEUTRAL_INPUT: SimInput = Object.freeze({ moveX: 0, moveZ: 0, yaw: 0, buttons: 0 });

/** So viele Ticks hintereinander wiederholt der Server die letzte Eingabe, wenn eine fehlt. */
export const MAX_INPUT_REPEATS = 6;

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

interface CastHit {
  toi: number;
  nx: number;
  ny: number;
  nz: number;
}

/**
 * Bewegungssimulation für Spielfiguren gegen die statische Level-Geometrie.
 *
 * Die Simulation ist eine reine Funktion: step(zustand, eingabe) -> neuer zustand.
 * In der Rapier-Welt liegt nur die statische Geometrie. Die Figur selbst ist kein Körper in
 * der Welt, sondern wird pro Berechnung als Form durch die Welt "geschoben" (Shape Cast).
 * Dadurch hängt das Ergebnis ausschließlich von Zustand, Eingabe und Level ab. Das ist die
 * Voraussetzung dafür, dass Client-Prediction und Server bitgleich rechnen.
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
  private disposed = false;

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

  private constructor(readonly level: LevelDef) {
    this.world = new RAPIER.World({ x: 0, y: 0, z: 0 });

    for (const box of level.boxes) {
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
      this.world.createCollider(desc);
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
    await initRapier();
    return new SimWorld(level);
  }

  /** Startzustand an einem Spawn-Punkt (Index wird auf die vorhandenen Spawns abgebildet). */
  spawnState(spawnIndex: number): CharacterState {
    const spawn = this.level.spawns[spawnIndex % this.level.spawns.length];
    if (!spawn) throw new Error('Level hat keine Spawn-Punkte');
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

  spawnYaw(spawnIndex: number): number {
    const spawn = this.level.spawns[spawnIndex % this.level.spawns.length];
    return spawn ? spawn.yaw : 0;
  }

  /** Prüft, ob eine Figur an dieser Fußposition in Geometrie steckt. */
  isInsideGeometry(x: number, y: number, z: number): boolean {
    return (
      this.world.intersectionWithShape(
        { x, y: y + BODY.halfHeight, z },
        IDENTITY,
        this.shrunkShape,
      ) !== null
    );
  }

  /**
   * Simuliert genau einen Tick (TICK_DT) und liefert den neuen Zustand.
   * Der übergebene Zustand wird nicht verändert.
   */
  step(state: CharacterState, input: SimInput): CharacterState {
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

    const speed = sprintDown && input.moveZ > 0 ? MOVE.sprintSpeed : MOVE.walkSpeed;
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
          this.py -= drop;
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
      this.world.intersectionsWithShape(position, IDENTITY, this.inflatedShape, (collider) => {
        this.nearby.push(collider);
        return true;
      });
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
    this.world.free();
  }
}
