import {
  ANGLE_UNITS_PER_TURN,
  TICK_MS,
  unpackEntityPitch,
  type PlayerEntity,
  type PlayerStatus,
} from '@heatrush/protocol';

export interface RemoteEntity {
  id: number;
  x: number;
  y: number;
  z: number;
  /** Protokoll-Yaw (uint16), bereits interpoliert. */
  yaw: number;
  /** Blick vertikal in Protokoll-Einheiten (int16, ±PITCH_LIMIT), bereits interpoliert. */
  pitch: number;
  /** Bitmaske aus EntityFlag. */
  flags: number;
  status: PlayerStatus;
  /** Sichtbarer Waffen-Slot und Seite (siehe unpackLook). */
  look: number;
}

interface BufferedSnapshot {
  tick: number;
  entities: Map<number, PlayerEntity>;
}

/**
 * Andere Spieler werden um diese Zeit verzögert dargestellt (3 Ticks). Der Server sendet in
 * jedem Tick einen Snapshot: Der Puffer überbrückt damit zwei verspätete Snapshots in Folge
 * (rund 67 ms Schwankung), bevor die Darstellung auf den neuesten Stand warten muss.
 */
export const INTERPOLATION_DELAY_MS = 100;
/** Gepufferte Snapshots: gut eine Sekunde bei einem Snapshot pro Tick. */
const MAX_BUFFERED = 40;
/** Snapshots, über die der schnellste Paketweg für den Uhrenabgleich gesucht wird. */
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

  push(tick: number, entities: readonly PlayerEntity[], receivedAtMs: number): void {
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

  /**
   * Server-Tick (mit Nachkommastellen), zu dem sample(nowMs) die anderen Spieler zeigt.
   * Liegt der gewünschte Zeitpunkt außerhalb der gepufferten Snapshots, wird der älteste oder
   * neueste gezeigt. Dann ist dessen Tick die Antwort. null, solange kein Snapshot vorliegt.
   *
   * Der Client meldet diesen Wert dem Server (viewDelay), damit Treffer dort geprüft werden, wo
   * der Spieler sein Ziel gesehen hat.
   */
  renderTick(nowMs: number): number | null {
    const oldest = this.snapshots[0];
    const newest = this.snapshots[this.snapshots.length - 1];
    if (!oldest || !newest || this.clockOffsetMs === null) return null;
    const wanted = (nowMs - this.clockOffsetMs - INTERPOLATION_DELAY_MS) / TICK_MS;
    return Math.max(oldest.tick, Math.min(newest.tick, wanted));
  }

  sample(nowMs: number): RemoteEntity[] {
    const newest = this.snapshots[this.snapshots.length - 1];
    const renderTick = this.renderTick(nowMs);
    if (!newest || renderTick === null) return [];

    // Jüngsten Snapshot suchen, der nicht nach dem Darstellungszeitpunkt liegt
    let fromIndex = 0;
    for (let i = this.snapshots.length - 1; i >= 0; i--) {
      if (this.snapshots[i]!.tick <= renderTick) {
        fromIndex = i;
        break;
      }
    }
    const from = this.snapshots[fromIndex]!;
    const to = this.snapshots[fromIndex + 1] ?? from;
    const span = to.tick - from.tick;
    const alpha = span > 0 ? Math.max(0, Math.min(1, (renderTick - from.tick) / span)) : 0;

    const result: RemoteEntity[] = [];
    for (const [id, target] of to.entities) {
      // Wer im neuesten Snapshot fehlt, wird nicht mehr dargestellt.
      if (!newest.entities.has(id)) continue;
      const source = from.entities.get(id);
      const targetPitch = unpackEntityPitch(target.pitch);
      if (!source) {
        result.push({
          id,
          x: target.x,
          y: target.y,
          z: target.z,
          yaw: target.yaw,
          pitch: targetPitch,
          flags: target.flags,
          status: target.status,
          look: target.look,
        });
        continue;
      }
      const sourcePitch = unpackEntityPitch(source.pitch);
      result.push({
        id,
        x: source.x + (target.x - source.x) * alpha,
        y: source.y + (target.y - source.y) * alpha,
        z: source.z + (target.z - source.z) * alpha,
        yaw: lerpYaw(source.yaw, target.yaw, alpha),
        // "+ 0" macht aus -0 eine 0.
        pitch: Math.round(sourcePitch + (targetPitch - sourcePitch) * alpha) + 0,
        flags: target.flags,
        status: target.status,
        look: target.look,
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
