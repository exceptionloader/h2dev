/**
 * Fahrende Bots (docs/design/M5.md 8.2, 8.3): ein ehrlicher Fahrer für Lasttest, Messlauf und
 * Karten-Abnahme und die feindlichen Fahrer des Red-Teams. Alle lesen nur, was ihr Client vom
 * Server bekommt (Self.Seat, Self.Drive). Die Strecke ist eine Liste von Punkten, die der Aufrufer
 * vorgibt (Lasttest: Fahrspuren aus den Server-Daten, die ein echter Client nie hat).
 */
import { Button, MOVE_AXIS_MAX, type VehicleState } from '@heatrush/protocol';
import type { Point } from './combat';
import type { FogClient, InputFields } from './fog';

/** Ein Punkt der Strecke in Metern (y egal). */
export interface RoutePoint {
  x: number;
  z: number;
}

/** Vorwärts- und Rechts-Richtung eines Fahrzeugs in der Ebene (aus dem Quaternion). */
export interface VehicleFrame {
  x: number;
  z: number;
  fx: number;
  fz: number;
  rx: number;
  rz: number;
  /** Tempo längs der Fahrtrichtung in m/s (rückwärts negativ). */
  forward: number;
  speed: number;
}

/** Lage und Richtung eines Fahrzeugzustands. Rechts ist +X im Fahrzeug (packages/sim). */
export function vehicleFrame(state: VehicleState): VehicleFrame {
  const { qx, qy, qz, qw } = state;
  const fx = 2 * (qx * qz + qw * qy);
  const fz = 1 - 2 * (qx * qx + qy * qy);
  const rx = 1 - 2 * (qy * qy + qz * qz);
  const rz = 2 * (qx * qz - qw * qy);
  const fLength = Math.hypot(fx, fz) || 1;
  const rLength = Math.hypot(rx, rz) || 1;
  const nfx = fx / fLength;
  const nfz = fz / fLength;
  return {
    x: state.x,
    z: state.z,
    fx: nfx,
    fz: nfz,
    rx: rx / rLength,
    rz: rz / rLength,
    forward: state.vx * nfx + state.vz * nfz,
    speed: Math.hypot(state.vx, state.vy, state.vz),
  };
}

/** Sitzt der Client am Steuer und kennt den Zustand seines Fahrzeugs? */
export function drivenState(client: FogClient): VehicleState | null {
  const seat = client.self.seat;
  if (seat.vehicle === 0 || seat.seat !== 0) return null;
  // Vor dem ersten Drive-Feld steht dort der neutrale Zustand im Ursprung.
  const state = client.self.drive.state;
  return state.x !== 0 || state.y !== 0 || state.z !== 0 ? state : null;
}

function clampAxis(value: number): number {
  return Math.max(-MOVE_AXIS_MAX, Math.min(MOVE_AXIS_MAX, Math.round(value)));
}

export interface RouteDriverOptions {
  /** Punkte der Strecke, im Kreis gefahren. */
  route: readonly RoutePoint[];
  /** Wunschtempo auf Geraden in m/s. Standard 11. */
  cruise?: number;
  /** Abstand des Zielpunkts vor dem Fahrzeug in Metern. Standard 9. */
  lookahead?: number;
  /** Fährt die Strecke rückwärts herum (Gegenrichtung). */
  reverse?: boolean;
}

/**
 * Fährt eine Strecke im Kreis: lenkt auf einen Punkt vor sich, bremst vor Kurven, setzt nach
 * 2 Sekunden ohne Fortschritt 1,5 Sekunden zurück. Ein ehrlicher Fahrer: eine Eingabe pro Tick,
 * nichts sonst. Zählt, wie oft er sich festfuhr und wie weit er kam.
 */
export class RouteDriver {
  /** Gefahrene Strecke laut Server in Metern. */
  distance = 0;
  /** Wie oft er zurücksetzen musste. */
  unstuck = 0;
  /** Index des nächsten Punkts der Strecke. */
  index = 0;
  private readonly route: readonly RoutePoint[];
  private readonly cruise: number;
  private readonly lookahead: number;
  private last: { x: number; z: number } | null = null;
  private slowTicks = 0;
  private reverseTicks = 0;
  private reverseSteer = 0;
  private located = false;

  constructor(options: RouteDriverOptions) {
    if (options.route.length < 3) throw new Error('Strecke braucht mindestens 3 Punkte');
    this.route = options.reverse ? [...options.route].reverse() : options.route;
    this.cruise = options.cruise ?? 11;
    this.lookahead = options.lookahead ?? 9;
  }

  /** Nächster Punkt der Strecke zu einer Lage (beim ersten Aufruf). */
  private locate(x: number, z: number): void {
    let best = 0;
    let bestDistance = Infinity;
    this.route.forEach((point, index) => {
      const distance = Math.hypot(point.x - x, point.z - z);
      if (distance < bestDistance) {
        bestDistance = distance;
        best = index;
      }
    });
    this.index = best;
    this.located = true;
  }

  private point(offset: number): RoutePoint {
    return this.route[(this.index + offset) % this.route.length]!;
  }

  think(client: FogClient): InputFields {
    const state = drivenState(client);
    if (!state) return {};
    const frame = vehicleFrame(state);
    if (!this.located) this.locate(frame.x, frame.z);
    if (this.last) this.distance += Math.hypot(frame.x - this.last.x, frame.z - this.last.z);
    this.last = { x: frame.x, z: frame.z };

    // Punkte hinter sich lassen, sobald sie nah sind oder schon hinter dem Fahrzeug liegen.
    for (let guard = 0; guard < this.route.length; guard++) {
      const point = this.point(0);
      const dx = point.x - frame.x;
      const dz = point.z - frame.z;
      const ahead = dx * frame.fx + dz * frame.fz;
      if (Math.hypot(dx, dz) > this.lookahead && ahead > -2) break;
      this.index = (this.index + 1) % this.route.length;
    }

    if (this.reverseTicks > 0) {
      this.reverseTicks--;
      return { moveZ: -MOVE_AXIS_MAX, moveX: this.reverseSteer };
    }

    const target = this.point(0);
    const dx = target.x - frame.x;
    const dz = target.z - frame.z;
    const angle = Math.atan2(dx * frame.rx + dz * frame.rz, dx * frame.fx + dz * frame.fz);
    // Kurve voraus: Richtung zwei Punkte weiter gegen die jetzige.
    const further = this.point(3);
    const turn = Math.abs(
      Math.atan2(
        (further.x - frame.x) * frame.rx + (further.z - frame.z) * frame.rz,
        (further.x - frame.x) * frame.fx + (further.z - frame.z) * frame.fz,
      ),
    );
    const wanted = turn > 0.6 || Math.abs(angle) > 0.5 ? Math.min(this.cruise, 6) : this.cruise;
    const throttle = (wanted - frame.forward) * 40;
    const steer = clampAxis(angle * 2.2 * MOVE_AXIS_MAX);

    // Kein Fortschritt trotz Gas: festgefahren (Wand, anderes Fahrzeug). Zurücksetzen.
    if (frame.speed < 0.6 && throttle > 0) this.slowTicks++;
    else this.slowTicks = 0;
    if (this.slowTicks > 60) {
      this.slowTicks = 0;
      this.unstuck++;
      this.reverseTicks = 45;
      this.reverseSteer = -steer;
    }
    return {
      moveZ: clampAxis(throttle),
      moveX: steer,
      buttons: frame.forward > wanted + 3 ? Button.Handbrake : 0,
    };
  }
}

// ---------------------------------------------------------------------------------------------
// Feindliche Fahrer (docs/design/M5.md 7 und 8.2)
// ---------------------------------------------------------------------------------------------

/**
 * VehicleSpeeder: drückt Gas über den erlaubten Wertebereich und hofft auf einen Turbo. Auf der
 * Leitung gibt es nur moveZ in -127..127 (alles darüber verwirft der Decoder des Servers), also
 * schickt er Vollgas ohne Pause, mit Handbremse und Lenkung im Wechsel, und zählt das höchste
 * Tempo, das der Server ihm zurückmeldet. Erwartet: nie über dem Modell-Höchsttempo.
 */
export class VehicleSpeeder {
  topSpeed = 0;
  private ticks = 0;

  think(client: FogClient): InputFields {
    const state = drivenState(client);
    if (state) this.topSpeed = Math.max(this.topSpeed, vehicleFrame(state).speed);
    this.ticks++;
    return {
      moveZ: MOVE_AXIS_MAX,
      moveX: this.ticks % 90 < 10 ? MOVE_AXIS_MAX : 0,
      buttons: this.ticks % 120 < 4 ? Button.Handbrake | Button.Sprint : Button.Sprint,
    };
  }
}

/**
 * LagDriver: fährt mit Vollgas, hält dann seine Eingaben zurück (Lag-Switch) und schickt sie
 * gesammelt nach. Der Server wiederholt höchstens 3 Ticks und rollt dann neutral aus. Gemessen
 * wird, wie weit das Fahrzeug während des Hängers kam.
 */
export class LagDriver {
  private held: number[] = [];

  /** Eingaben für die Ticks bis tick sammeln statt senden. */
  hold(tick: number): void {
    this.held.push(tick);
  }

  /** Schickt alle zurückgehaltenen Eingaben auf einmal (mit ihren alten Tick-Nummern). */
  release(client: FogClient): number {
    const ticks = this.held.splice(0);
    for (const tick of ticks) client.input({ tick, moveZ: MOVE_AXIS_MAX });
    return ticks.length;
  }

  think(): InputFields {
    return { moveZ: MOVE_AXIS_MAX };
  }
}

/** Lage des eigenen Fahrzeugs laut Self.Drive (für Angriffe, die Distanzen messen). */
export function drivenPoint(client: FogClient): Point | null {
  const state = drivenState(client);
  return state ? { x: state.x, y: state.y, z: state.z } : null;
}
