import {
  ANGLE_UNITS_PER_TURN,
  TICK_MS,
  TIER_INTERVAL_TICKS,
  dequantizePos,
  unpackPose,
  unpackYaw8,
  type Activity,
  type EntityState,
  type PlayerStatus,
} from '@heatrush/protocol';
import type { EntityUpdate } from './snapshot';

export interface RemoteEntity {
  /**
   * Handle oder Team-Platz dieser Entität. Gilt nur für diesen Client und nur, solange sie
   * übertragen wird: Dieselbe Figur kann später unter einem anderen Handle wiederkommen.
   */
  id: number;
  /** Fußpunkt in Metern (auf 1,6 cm genau). */
  x: number;
  y: number;
  z: number;
  /** Protokoll-Yaw (uint16, gesendet in 256 Schritten), bereits interpoliert. */
  yaw: number;
  /** Blick vertikal in Protokoll-Einheiten (int16, gesendet in 16 Stufen), bereits interpoliert. */
  pitch: number;
  /** Bitmaske aus EntityFlag. */
  flags: number;
  status: PlayerStatus;
  /** Waffe in der Hand, Outfit, Beute und Heat (siehe unpackLook). */
  look: number;
  /** Was die Figur sichtbar tut, mit Restzeit in 0,1 s. */
  activity: Activity;
  left: number;
  /** Übertragungsstufe 0 bis 3 (30, 15, 10 oder 5 Aktualisierungen pro Sekunde). */
  tier: number;
}

/** Ein Stand einer Entität mit dem Tick des Snapshots, der ihn gebracht hat. */
interface Sample {
  tick: number;
  state: EntityState;
}

/**
 * Figuren (Stufen 0 und 1) werden um diese Zeit verzögert dargestellt (3 Ticks). Der Server
 * sendet in jedem Tick einen Snapshot: Der Puffer überbrückt damit zwei verspätete Snapshots in
 * Folge (rund 67 ms Schwankung), bevor die Darstellung auf den neuesten Stand warten muss.
 */
export const INTERPOLATION_DELAY_MS = 100;
/**
 * Verzögerung der Darstellung nach Übertragungsstufe in Ticks (Prompt Kapitel 9): Figuren fest
 * 100 ms, die Stufen mit 10 und 5 Aktualisierungen pro Sekunde zwei eigene Sende-Intervalle
 * (200 und 400 ms), damit sie nicht ruckeln.
 */
export const TIER_DELAY_TICKS: readonly number[] = Object.freeze([3, 3, 6, 12]);
/**
 * Fehlen Daten (TCP-Aussetzer), läuft eine bewegte Entität höchstens so lange geradeaus weiter.
 * Danach bleibt sie stehen, bis wieder Snapshots kommen.
 */
export const MAX_EXTRAPOLATION_MS = 100;
const MAX_EXTRAPOLATION_TICKS = MAX_EXTRAPOLATION_MS / TICK_MS;
const VIEW_DELAY_TICKS = INTERPOLATION_DELAY_MS / TICK_MS;
/** So viele Ticks reicht die Darstellung höchstens zurück: gut eine Sekunde. */
const HISTORY_TICKS = 40;
/** Snapshots, über die der schnellste Paketweg für den Uhrenabgleich gesucht wird. */
const CLOCK_SAMPLES = 40;

function lerpYaw(from: number, to: number, alpha: number): number {
  let delta = (to - from) & 0xffff;
  if (delta > ANGLE_UNITS_PER_TURN / 2) delta -= ANGLE_UNITS_PER_TURN;
  return Math.round(from + delta * alpha) & 0xffff;
}

function intervalOf(state: EntityState): number {
  return TIER_INTERVAL_TICKS[unpackPose(state.pose).tier] ?? 1;
}

/**
 * Liefert für andere Spieler eine geglättete Position aus den Delta-Snapshots des Servers.
 *
 * Jede Entität hat ihre eigene Folge von Ständen: Ein Snapshot bringt nur für die Entitäten
 * einen neuen Stand, die sich geändert haben und an der Reihe waren. Dazwischen wird
 * interpoliert. Liegen zwei Stände weiter auseinander als zwei Sende-Intervalle, stand die
 * Entität so lange still: Sie bleibt dann am alten Ort und läuft erst im letzten Intervall los.
 *
 * Eine neue oder wieder übertragene Entität (voller Datensatz) erscheint sofort an ihrem Ort,
 * ohne die Verzögerung abzuwarten (Prompt 8.2). Wer entfernt wurde, verschwindet ohne Nachbild.
 */
export class SnapshotInterpolator {
  private readonly tracks = new Map<number, Sample[]>();
  private readonly clockSamples: number[] = [];
  private clockOffsetMs: number | null = null;
  private oldestTick: number | null = null;
  private newestTick = 0;

  /**
   * Nimmt die Änderungen eines Snapshots auf.
   *
   * @param removed Handles, die der Server entfernt hat
   * @param updated Entitäten mit neuem Stand in diesem Snapshot (die Stände ändert niemand mehr)
   */
  push(
    tick: number,
    removed: readonly number[],
    updated: readonly EntityUpdate[],
    receivedAtMs: number,
  ): void {
    if (this.oldestTick !== null && tick <= this.newestTick) return;
    this.newestTick = tick;
    if (this.oldestTick === null || tick - this.oldestTick > HISTORY_TICKS) {
      this.oldestTick = this.oldestTick === null ? tick : tick - HISTORY_TICKS;
    }

    for (const handle of removed) this.tracks.delete(handle);
    for (const update of updated) {
      const sample: Sample = { tick, state: update.state };
      const samples = this.tracks.get(update.handle);
      if (!samples || update.full) {
        // Neu, wieder übertragen oder versetzt: kein Übergang vom alten Ort.
        this.tracks.set(update.handle, [sample]);
        continue;
      }
      samples.push(sample);
      // Ein Stand vor dem Zeithorizont bleibt als Ausgangspunkt, ältere braucht niemand mehr.
      while (samples.length > 2 && samples[1]!.tick <= tick - HISTORY_TICKS) samples.shift();
    }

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
   * Server-Tick (mit Nachkommastellen), zu dem sample(nowMs) Figuren zeigt: 3 Ticks hinter der
   * geschätzten Server-Zeit, nie vor dem ältesten gepufferten Snapshot und höchstens
   * MAX_EXTRAPOLATION_MS nach dem neuesten. null, solange kein Snapshot vorliegt.
   *
   * Der Client meldet diesen Wert dem Server (viewDelay), damit Treffer dort geprüft werden, wo
   * der Spieler sein Ziel gesehen hat. Entitäten der langsamen Stufen 2 und 3 zeigt sample()
   * entsprechend älter (TIER_DELAY_TICKS).
   */
  renderTick(nowMs: number): number | null {
    if (this.oldestTick === null || this.clockOffsetMs === null) return null;
    const wanted = (nowMs - this.clockOffsetMs) / TICK_MS - VIEW_DELAY_TICKS;
    return Math.max(this.oldestTick, Math.min(this.newestTick + MAX_EXTRAPOLATION_TICKS, wanted));
  }

  sample(nowMs: number): RemoteEntity[] {
    const serverTick = this.estimateServerTick(nowMs);
    if (this.oldestTick === null || serverTick === null) return [];
    const latest = this.newestTick + MAX_EXTRAPOLATION_TICKS;
    const result: RemoteEntity[] = [];
    for (const [id, samples] of this.tracks) {
      const newest = samples[samples.length - 1]!;
      const delay = TIER_DELAY_TICKS[unpackPose(newest.state.pose).tier] ?? VIEW_DELAY_TICKS;
      result.push(this.sampleTrack(id, samples, Math.min(latest, serverTick - delay)));
    }
    return result;
  }

  /** Stand einer Entität zum Server-Tick `at` (mit Nachkommastellen). */
  private sampleTrack(id: number, samples: readonly Sample[], at: number): RemoteEntity {
    // Jüngster Stand, der nicht nach dem Darstellungszeitpunkt liegt. Gibt es keinen, ist die
    // Entität gerade erst aufgetaucht: Sie steht sofort an ihrem ersten Ort.
    let index = samples.length - 1;
    while (index > 0 && samples[index]!.tick > at) index--;
    const from = samples[index]!;
    const to = samples[index + 1];
    if (from.tick >= at) return remoteEntity(id, from.state, from.state, 0);

    if (to !== undefined) {
      const interval = intervalOf(to.state);
      // Lücke größer als zwei Sende-Intervalle: Solange hat sich nichts geändert. Die Bewegung
      // gehört ins letzte Intervall vor dem neuen Stand, nicht gleichmäßig über die ganze Lücke.
      const start = to.tick - from.tick <= 2 * interval ? from.tick : to.tick - interval;
      const alpha = at <= start ? 0 : (at - start) / (to.tick - start);
      return remoteEntity(id, from.state, to.state, alpha);
    }

    // Kein neuerer Stand. Solange Snapshots bis zum Darstellungszeitpunkt da sind, heißt das:
    // Die Entität steht. Erst wenn die Snapshots selbst ausbleiben, läuft sie kurz weiter.
    const ahead = at - this.newestTick;
    const before = samples[index - 1];
    if (ahead > 0 && before !== undefined) {
      const interval = intervalOf(from.state);
      const span = from.tick - before.tick;
      if (this.newestTick - from.tick < interval && span <= 2 * interval) {
        return remoteEntity(id, before.state, from.state, 1 + ahead / span);
      }
    }
    return remoteEntity(id, from.state, from.state, 0);
  }

  clear(): void {
    this.tracks.clear();
    this.clockSamples.length = 0;
    this.clockOffsetMs = null;
    this.oldestTick = null;
    this.newestTick = 0;
  }
}

/**
 * Mischt zwei Stände. alpha 0 ist from, 1 ist to, darüber läuft die Position geradeaus weiter
 * (Extrapolation). Blickwinkel werden nie über to hinaus gedreht. Was man nicht mischen kann
 * (Status, Aussehen, Tätigkeit), kommt vom jüngeren Stand, sobald der Übergang begonnen hat.
 */
function remoteEntity(id: number, from: EntityState, to: EntityState, alpha: number): RemoteEntity {
  const discrete = alpha > 0 ? to : from;
  const pose = unpackPose(discrete.pose);
  const turn = Math.min(1, alpha);
  const fromPitch = unpackPose(from.pose).pitch;
  const toPitch = unpackPose(to.pose).pitch;
  return {
    id,
    x: dequantizePos(from.x + (to.x - from.x) * alpha),
    y: dequantizePos(from.y + (to.y - from.y) * alpha),
    z: dequantizePos(from.z + (to.z - from.z) * alpha),
    yaw: lerpYaw(unpackYaw8(from.yaw), unpackYaw8(to.yaw), turn),
    // "+ 0" macht aus -0 eine 0.
    pitch: Math.round(fromPitch + (toPitch - fromPitch) * turn) + 0,
    flags: pose.flags,
    status: discrete.status,
    look: discrete.look,
    activity: discrete.activity,
    left: discrete.left,
    tier: pose.tier,
  };
}
