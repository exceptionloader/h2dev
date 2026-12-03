/**
 * Positions-Historie aller Figuren für die Lag Compensation (Prompt 8.3, M2.md 3.4): 15 Ticks
 * (500 ms). Der Server spult die Trefferzonen auf den Sicht-Tick des Schützen zurück und
 * interpoliert zwischen zwei Ticks, genau wie der Client andere Figuren darstellt.
 */

/** So viele Ticks hält die Historie (500 ms bei 30 Ticks pro Sekunde). */
export const HISTORY_TICKS = 15;

/**
 * Weiter bewegt sich eine Figur zwischen zwei Ticks nie (Sprint 0,23 m, Fall höchstens 1,33 m).
 * Ein größerer Sprung ist ein Teleport (Respawn, Sturz in den Abgrund): Dazwischen wird nicht
 * interpoliert, sonst stünde eine Hitbox kurz irgendwo auf der Strecke, wo nie jemand war.
 */
export const TELEPORT_DISTANCE = 2;

/** Zurückgespulte Pose einer Figur: Füße und Blickrichtung (ganzzahlige Protokoll-Einheiten). */
export interface Pose {
  x: number;
  y: number;
  z: number;
  yaw: number;
}

/** Pro Figur ein Ring über HISTORY_TICKS Ticks, ohne Speicherbedarf pro Tick. */
class Track {
  /** Tick, der in diesem Platz steht (-1 = leer). */
  readonly ticks = new Float64Array(HISTORY_TICKS).fill(-1);
  /** x, y, z, yaw je Platz. */
  readonly poses = new Float64Array(HISTORY_TICKS * 4);
  /** 1, wenn die Figur in diesem Tick einen Körper hatte (nicht tot, nicht in der Zelle). */
  readonly present = new Uint8Array(HISTORY_TICKS);
}

/**
 * Speichert pro Tick die Pose jeder Figur, so wie sie im Snapshot desselben Ticks steht. Nur
 * der Server benutzt sie. Ein Client kann keinen Sicht-Tick erzwingen, der älter ist als die
 * Historie: Die Grenze legt combat fest (höchstens 12 Ticks).
 */
export class PoseHistory {
  private readonly tracks = new Map<number, Track>();

  /** Hält die Pose einer Figur für diesen Tick fest. present = false: ohne Körper (tot, Zelle). */
  record(
    tick: number,
    id: number,
    feet: { x: number; y: number; z: number },
    yaw: number,
    present: boolean,
  ): void {
    let track = this.tracks.get(id);
    if (!track) {
      track = new Track();
      this.tracks.set(id, track);
    }
    const slot = tick % HISTORY_TICKS;
    track.ticks[slot] = tick;
    const base = slot * 4;
    track.poses[base] = feet.x;
    track.poses[base + 1] = feet.y;
    track.poses[base + 2] = feet.z;
    track.poses[base + 3] = yaw;
    track.present[slot] = present ? 1 : 0;
  }

  /** Die Figur hat die Welt verlassen. Ihre ID kann später neu vergeben werden. */
  forget(id: number): void {
    this.tracks.delete(id);
  }

  /**
   * Pose einer Figur zum Sicht-Tick viewTick (darf zwischen zwei Ticks liegen). Liefert false,
   * wenn die Figur zu diesem Zeitpunkt keinen Körper hatte oder nichts aufgezeichnet ist.
   */
  sample(id: number, viewTick: number, out: Pose): boolean {
    const track = this.tracks.get(id);
    if (!track || !Number.isFinite(viewTick) || viewTick < 0) return false;
    const t0 = Math.floor(viewTick);
    const frac = viewTick - t0;
    const a = this.slotOf(track, t0);
    if (frac === 0) return a >= 0 && this.copy(track, a, out);
    const b = this.slotOf(track, t0 + 1);
    // Fehlt einer der beiden Ticks (gerade eingestiegen, gerade gestorben), gilt der zeitlich
    // nähere, wenn die Figur dort einen Körper hatte.
    if (a < 0 || b < 0) {
      const nearest = frac < 0.5 ? a : b;
      return nearest >= 0 && this.copy(track, nearest, out);
    }
    const pa = a * 4;
    const pb = b * 4;
    const dx = track.poses[pb]! - track.poses[pa]!;
    const dy = track.poses[pb + 1]! - track.poses[pa + 1]!;
    const dz = track.poses[pb + 2]! - track.poses[pa + 2]!;
    if (dx * dx + dy * dy + dz * dz > TELEPORT_DISTANCE * TELEPORT_DISTANCE) {
      return this.copy(track, frac < 0.5 ? a : b, out);
    }
    out.x = track.poses[pa]! + dx * frac;
    out.y = track.poses[pa + 1]! + dy * frac;
    out.z = track.poses[pa + 2]! + dz * frac;
    // Blickrichtung über den kürzeren Bogen, gerundet: Die Trefferzonen drehen in ganzen Einheiten.
    const yawA = track.poses[pa + 3]!;
    const turn = ((((track.poses[pb + 3]! - yawA) % 65536) + 98304) % 65536) - 32768;
    out.yaw = Math.round(yawA + turn * frac) & 0xffff;
    return true;
  }

  /** Platz eines Ticks mit Körper oder -1. */
  private slotOf(track: Track, tick: number): number {
    const slot = tick % HISTORY_TICKS;
    return track.ticks[slot] === tick && track.present[slot] === 1 ? slot : -1;
  }

  private copy(track: Track, slot: number, out: Pose): true {
    const base = slot * 4;
    out.x = track.poses[base]!;
    out.y = track.poses[base + 1]!;
    out.z = track.poses[base + 2]!;
    out.yaw = track.poses[base + 3]!;
    return true;
  }
}
