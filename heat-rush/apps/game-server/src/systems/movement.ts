import { TICK_DT } from '@heatrush/protocol';
import { CONTROLLER, MAX_INPUT_REPEATS, MOVE, substituteInput, type SimInput } from '@heatrush/sim';
import { neutralInput, type Player } from '../world/player';
import type { World } from '../world/world';
import type { System } from './system';

/**
 * Eingabe pro Tick und Bewegung (M1). Pro Tick und Figur genau ein Schritt, mit der Eingabe für
 * genau diesen Tick. Fehlt sie, wiederholt der Server kurz die letzte und rechnet danach ohne
 * Tasten weiter. Ohne Verbindung steht die Figur sofort still. Ist sie eingefroren (Status nicht
 * Alive), rechnet die Bewegung mit neutraler Eingabe, die Schwerkraft läuft weiter.
 */
export class MovementSystem implements System {
  readonly name = 'movement';
  private world!: World;

  init(world: World): void {
    this.world = world;
  }

  tick(tick: number): void {
    for (const player of this.world.players.values()) {
      this.selectInput(player, tick);
      this.simulate(player);
    }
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
    let after = world.sim.step(before, input);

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
