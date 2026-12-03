import {
  ExtractPhase,
  PlayerStatus,
  RoundPhase,
  TICK_DT,
  type CharacterState,
} from '@heatrush/protocol';
import {
  CONTROLLER,
  FULL_SPEED_SCALE,
  MAX_INPUT_REPEATS,
  MOVE,
  loadSpeedScale,
  substituteInput,
  type SimInput,
  type StepMods,
  type Vec3,
} from '@heatrush/sim';
import { neutralInput, type Player, type PlayerComponents } from '../world/player';
import type { World } from '../world/world';
import type { LootApi, MovementApi, RoundApi } from './api';
import type { System } from './system';

/** Was movement von lifecycle liest. */
interface StatusSource extends System {
  statusOf(player: Player): PlayerStatus;
}

/** Kantenlänge einer Zelle des Rasters für Umkreis-Abfragen in Metern (Prompt Kapitel 10). */
export const GRID_CELL_SIZE = 32;

/**
 * Eingabe pro Tick und Bewegung (M1). Pro Tick und Figur genau ein Schritt, mit der Eingabe für
 * genau diesen Tick. Fehlt sie, wiederholt der Server kurz die letzte und rechnet danach ohne
 * Tasten weiter. Ohne Verbindung steht die Figur sofort still. Ist sie eingefroren (Status nicht
 * Alive), rechnet die Bewegung mit neutraler Eingabe, die Schwerkraft läuft weiter.
 *
 * Seit M3 versetzt nur dieses System Figuren und nimmt sie aus der Welt (detach, attach,
 * resetTo). Eine Figur mit detached wird nicht simuliert. Dazu führt es ein 32-m-Raster für
 * Umkreis-Abfragen (near).
 *
 * Seit M4 (docs/design/M4.md 4.11) bremst getragene Beute über StepMods (loadSpeedScale aus dem
 * Gewicht, wie die Vorhersage in client-core). In der Buchung der Extraction, extrahiert und
 * nach dem Ende der Runde steht die Figur ganz still, ohne Schwerkraft, wie dort vorhergesagt.
 */
export class MovementSystem implements MovementApi {
  readonly name = 'movement';
  private world!: World;
  /** Zelle des Rasters -> Figuren darin. Wird in jedem Tick neu gefüllt. */
  private readonly grid = new Map<number, Player[]>();
  /** Leere Felder zum Wiederverwenden, damit das Raster im Tick nichts anlegt. */
  private readonly spare: Player[][] = [];
  private readonly nearResult: Player[] = [];
  /** Wiederverwendet: step liest die Werte nur während des Aufrufs. */
  private readonly mods: StepMods = { speedScale: FULL_SPEED_SCALE };
  private life: StatusSource | undefined;
  private loot: LootApi | undefined;
  private round: RoundApi | undefined;

  init(world: World): void {
    this.world = world;
    this.life = world.findSystem<StatusSource>('lifecycle');
    this.loot = world.findSystem<LootApi>('loot');
    this.round = world.findSystem<RoundApi>('round');
  }

  tick(tick: number): void {
    const phase = this.round?.phase();
    const roundStopped = phase === RoundPhase.Ended || phase === RoundPhase.Aborted;
    for (const player of this.world.players.values()) {
      this.selectInput(player, tick);
      // Wer nicht Teil der Welt ist, steht an seinem Platz: keine Bewegung, keine Schwerkraft.
      if (!player.detached && !roundStopped && !this.standsStill(player)) this.simulate(player);
    }
    this.rebuildGrid();
  }

  /**
   * Buchung der Extraction ausstehend oder extrahiert: Die Figur bewegt sich nicht, auch nicht
   * durch Schwerkraft (gleiche Regel wie client-core, sonst korrigierte der Server in jedem Tick).
   */
  private standsStill(player: Player): boolean {
    const comp: Partial<PlayerComponents> = player.comp;
    if (comp.extract?.phase === ExtractPhase.Booking) return true;
    return this.life?.statusOf(player) === PlayerStatus.Extracted;
  }

  /** Die Figur verlässt die Welt endgültig: Sie steht ab sofort in keiner Umkreis-Abfrage mehr. */
  onLeave(player: Player): void {
    this.remove(player);
  }

  detach(player: Player, at: Vec3): void {
    player.detached = true;
    player.state = stillAt(at);
    player.lastInput = { ...player.lastInput, moveX: 0, moveZ: 0, buttons: 0 };
    // Sofort aus dem Raster: Wer später im selben Tick den Umkreis abfragt (Tür schließen,
    // Geräusch), findet nur Figuren, die Teil der Welt sind.
    this.remove(player);
  }

  attach(player: Player, at: Vec3, yaw: number): void {
    player.detached = false;
    player.state = stillAt(at);
    player.yaw = yaw & 0xffff;
    player.pitch = 0;
    player.lastInput = { ...player.lastInput, moveX: 0, moveZ: 0, buttons: 0 };
    this.relocate(player);
  }

  resetTo(player: Player, state: CharacterState, reason: string): void {
    player.state = { ...state, vx: 0, vy: 0, vz: 0 };
    player.lastInput = { ...player.lastInput, moveX: 0, moveZ: 0, buttons: 0 };
    if (!player.detached) this.relocate(player);
    this.world.telemetry.emit({
      type: 'teleport',
      tick: this.world.tick,
      uid: player.uid,
      playerId: player.id,
      reason,
    });
  }

  near(x: number, z: number, radius: number): readonly Player[] {
    const result = this.nearResult;
    result.length = 0;
    // Der Vergleich schließt NaN und negative Werte aus.
    if (!(radius >= 0) || !Number.isFinite(x) || !Number.isFinite(z)) return result;
    const minX = Math.floor((x - radius) / GRID_CELL_SIZE);
    const maxX = Math.floor((x + radius) / GRID_CELL_SIZE);
    const minZ = Math.floor((z - radius) / GRID_CELL_SIZE);
    const maxZ = Math.floor((z + radius) / GRID_CELL_SIZE);
    const radiusSq = radius * radius;
    for (let cz = minZ; cz <= maxZ; cz++) {
      for (let cx = minX; cx <= maxX; cx++) {
        const cell = this.grid.get(cellKey(cx, cz));
        if (!cell) continue;
        for (const player of cell) {
          const dx = player.state.x - x;
          const dz = player.state.z - z;
          if (dx * dx + dz * dz <= radiusSq) result.push(player);
        }
      }
    }
    return result;
  }

  /** Füllt das Raster neu: nur Figuren, die Teil der Welt sind. */
  private rebuildGrid(): void {
    for (const cell of this.grid.values()) {
      cell.length = 0;
      this.spare.push(cell);
    }
    this.grid.clear();
    for (const player of this.world.players.values()) {
      if (!player.detached) this.insert(player);
    }
  }

  /** Nach einem Versetzen mitten im Tick: aus der alten Zelle nehmen, in die neue eintragen. */
  private relocate(player: Player): void {
    this.remove(player);
    this.insert(player);
  }

  private remove(player: Player): void {
    for (const cell of this.grid.values()) {
      const index = cell.indexOf(player);
      if (index >= 0) cell.splice(index, 1);
    }
  }

  private insert(player: Player): void {
    const key = cellKey(
      Math.floor(player.state.x / GRID_CELL_SIZE),
      Math.floor(player.state.z / GRID_CELL_SIZE),
    );
    let cell = this.grid.get(key);
    if (!cell) {
      cell = this.spare.pop() ?? [];
      this.grid.set(key, cell);
    }
    cell.push(player);
  }

  /** Setzt player.input für diesen Tick: echt, wiederholt oder neutral. */
  private selectInput(player: Player, tick: number): void {
    const previous = player.input;
    if (!player.connected) {
      // Die Verbindung ist weg: nichts wiederholen, die Figur steht still und bleibt angreifbar.
      player.missedTicks++;
      player.lastInput = { moveX: 0, moveZ: 0, yaw: previous.yaw, buttons: 0 };
      player.input = neutralInput(
        previous.yaw,
        previous.pitch,
        previous.slot,
        previous.viewDelay,
        previous.ackTick,
      );
      return;
    }
    const message = player.inputs.get(tick);
    if (message) {
      player.inputs.delete(tick);
      player.lastInput = {
        moveX: message.moveX,
        moveZ: message.moveZ,
        yaw: message.yaw,
        buttons: message.buttons,
      };
      player.missedTicks = 0;
      player.lastAppliedTick = tick;
      player.input = {
        moveX: message.moveX,
        moveZ: message.moveZ,
        yaw: message.yaw,
        pitch: message.pitch,
        buttons: message.buttons,
        slot: message.slot,
        target: message.target,
        viewDelay: message.viewDelay,
        ackTick: message.ackTick,
        fresh: true,
      };
      return;
    }
    // Keine Eingabe für diesen Tick: erst die letzte wiederholen, dann ohne Tasten weiterrechnen.
    // Die Figur wird nie eingefroren. Wer Pakete zurückhält, fällt trotzdem und bleibt angreifbar.
    player.missedTicks++;
    const substitute = substituteInput(player.lastInput, player.missedTicks);
    player.input = {
      ...previous,
      moveX: substitute.moveX,
      moveZ: substitute.moveZ,
      yaw: substitute.yaw,
      // Für die Tasten gilt dieselbe Regel wie für die Bewegung: Niemand feuert oder
      // interagiert weiter, nur weil seine Verbindung hängt.
      buttons: substitute.buttons,
      target: player.missedTicks > MAX_INPUT_REPEATS ? 0 : previous.target,
      fresh: false,
    };
  }

  private simulate(player: Player): void {
    const input = player.input;
    let step: SimInput;
    if (player.frozen) {
      // Gleiche Regel wie in der Vorhersage des Clients (client-core): ohne Bewegung und Tasten.
      // Die Blickrichtung der Figur bleibt stehen.
      step = { moveX: 0, moveZ: 0, yaw: input.yaw, buttons: 0 };
    } else {
      step = { moveX: input.moveX, moveZ: input.moveZ, yaw: input.yaw, buttons: input.buttons };
      player.yaw = input.yaw;
      player.pitch = input.pitch;
    }
    this.applyStep(player, step);
  }

  private applyStep(player: Player, input: SimInput): void {
    const world = this.world;
    const before = player.state;
    // Beute bremst: dasselbe Gewicht, das der Client in Self.Carry bekommt, dieselbe Rechnung.
    const scale = this.loot ? loadSpeedScale(this.loot.weightOf(player)) : FULL_SPEED_SCALE;
    let after: CharacterState;
    if (scale === FULL_SPEED_SCALE) {
      after = world.sim.step(before, input);
    } else {
      this.mods.speedScale = scale;
      after = world.sim.step(before, input, this.mods);
    }

    // Prüfung als Stolperdraht: Die Simulation darf physikalische Grenzen nie verletzen.
    // Passiert es doch, liegt ein Server-Fehler vor. Die Figur bleibt dann stehen.
    const dx = after.x - before.x;
    const dy = after.y - before.y;
    const dz = after.z - before.z;
    const fallSpeed = Math.max(Math.abs(before.vy), Math.abs(after.vy)) + MOVE.gravity * TICK_DT;
    // Die Kollisionslogik darf eine Figur zusätzlich um höchstens den Sicherheitsabstand von
    // einer Fläche wegschieben.
    const slack = CONTROLLER.skin + 1e-3;
    const maxHorizontal = Math.sqrt(MOVE.sprintSpeed ** 2 + fallSpeed ** 2) * TICK_DT + slack;
    const maxVertical = MOVE.terminalSpeed * TICK_DT + CONTROLLER.stepHeight + slack;
    if (Math.hypot(dx, dz) > maxHorizontal || Math.abs(dy) > maxVertical) {
      world.telemetry.emit({
        type: 'audit_fail',
        tick: world.tick,
        uid: player.uid,
        detail: `dx=${dx.toFixed(3)} dy=${dy.toFixed(3)} dz=${dz.toFixed(3)}`,
      });
      after = { ...before, vx: 0, vy: 0, vz: 0 };
    }

    if (after.y < world.level.killY) {
      after = world.sim.spawnStateFor(player.side, player.spawnIndex);
    }
    player.state = after;
  }
}

/** Schlüssel einer Rasterzelle. Zellen liegen weit innerhalb von ±32768. */
function cellKey(cx: number, cz: number): number {
  return (cx + 0x8000) * 0x10000 + (cz + 0x8000);
}

/** Bewegungszustand einer stehenden Figur an einem Ort. */
function stillAt(at: Vec3): CharacterState {
  const f = Math.fround;
  return { x: f(at.x), y: f(at.y), z: f(at.z), vx: 0, vy: 0, vz: 0, flags: 0 };
}
