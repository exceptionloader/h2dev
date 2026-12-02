import { ANGLE_UNITS_PER_TURN, TICK_MS, type SnapshotEntity } from '@heatrush/protocol';

export interface RemoteEntity {
  id: number;
  x: number;
  y: number;
  z: number;
  /** Protokoll-Yaw (uint16), bereits interpoliert. */
  yaw: number;
  flags: number;
}

interface BufferedSnapshot {
  tick: number;
  entities: Map<number, SnapshotEntity>;
}

/** Andere Spieler werden um diese Zeit verzögert dargestellt, damit immer zwei Snapshots vorliegen. */
export const INTERPOLATION_DELAY_MS = 100;
const MAX_BUFFERED = 40;
const CLOCK_SAMPLES = 40;

function lerpYaw(from: number, to: number, alpha: number): number {
  let delta = (to - from) & 0xffff;
  if (delta > ANGLE_UNITS_PER_TURN / 2) delta -= ANGLE_UNITS_PER_TURN;
  return Math.round(from + delta * alpha) & 0xffff;
}

/**
 * Puffert Snapshots und liefert für andere Spieler eine geglättete Position.
 * Es wird nur zwischen empfangenen Zuständen interpoliert, nie in die Zukunft geraten.
 */
export class SnapshotInterpolator {
  private readonly snapshots: BufferedSnapshot[] = [];
  private readonly clockSamples: number[] = [];
  private clockOffsetMs: number | null = null;

  push(tick: number, entities: readonly SnapshotEntity[], receivedAtMs: number): void {
    const last = this.snapshots[this.snapshots.length - 1];
    if (last && tick <= last.tick) return;
    this.snapshots.push({ tick, entities: new Map(entities.map((entity) => [entity.id, entity])) });
    if (this.snapshots.length > MAX_BUFFERED) this.snapshots.shift();

    // Uhrenabgleich: kleinster Abstand zwischen Empfangszeit und Tick-Zeit der letzten Snapshots.
    // Das Minimum entspricht dem schnellsten Paketweg und ist unempfindlich gegen Ausreißer.
    this.clockSamples.push(receivedAtMs - tick * TICK_MS);
    if (this.clockSamples.length > CLOCK_SAMPLES) this.clockSamples.shift();
    this.clockOffsetMs = Math.min(...this.clockSamples);
  }

  /** Geschätzter Server-Tick (mit Nachkommastellen) zum lokalen Zeitpunkt nowMs. */
  estimateServerTick(nowMs: number): number | null {
    if (this.clockOffsetMs === null) return null;
    return (nowMs - this.clockOffsetMs) / TICK_MS;
  }

  sample(nowMs: number): RemoteEntity[] {
    const newest = this.snapshots[this.snapshots.length - 1];
    if (!newest || this.clockOffsetMs === null) return [];
    const renderTick = (nowMs - this.clockOffsetMs - INTERPOLATION_DELAY_MS) / TICK_MS;

    // Jüngsten Snapshot suchen, der nicht nach dem Darstellungszeitpunkt liegt
    let fromIndex = -1;
    for (let i = this.snapshots.length - 1; i >= 0; i--) {
      if (this.snapshots[i]!.tick <= renderTick) {
        fromIndex = i;
        break;
      }
    }
    const from = fromIndex >= 0 ? this.snapshots[fromIndex]! : this.snapshots[0]!;
    const to = this.snapshots[fromIndex + 1] ?? from;
    const span = to.tick - from.tick;
    const alpha = span > 0 ? Math.max(0, Math.min(1, (renderTick - from.tick) / span)) : 0;

    const result: RemoteEntity[] = [];
    for (const [id, target] of to.entities) {
      // Wer im neuesten Snapshot fehlt, wird nicht mehr dargestellt.
      if (!newest.entities.has(id)) continue;
      const source = from.entities.get(id);
      if (!source) {
        result.push({
          id,
          x: target.x,
          y: target.y,
          z: target.z,
          yaw: target.yaw,
          flags: target.flags,
        });
        continue;
      }
      result.push({
        id,
        x: source.x + (target.x - source.x) * alpha,
        y: source.y + (target.y - source.y) * alpha,
        z: source.z + (target.z - source.z) * alpha,
        yaw: lerpYaw(source.yaw, target.yaw, alpha),
        flags: target.flags,
      });
    }
    return result;
  }

  clear(): void {
    this.snapshots.length = 0;
    this.clockSamples.length = 0;
    this.clockOffsetMs = null;
  }
}
