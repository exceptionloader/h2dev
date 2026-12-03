/**
 * Feindliche Kampf-Clients (M2.md Abschnitt 6, Punkt 4). Ein Kampf-Cheat kann nur das senden,
 * was im Eingabe-Frame steht: Tasten, Blickrichtung, Slot, Bestätigung und Darstellungs-
 * verzögerung. Jeder Angriff hier erzeugt solche Frames, wie ein manipulierter Client sie
 * schicken würde. Die Tests prüfen, dass der Server jeden davon wirkungslos macht.
 *
 * Die Angriffe kennen keinen Transport: frame() liefert die Felder eines Eingabe-Frames. Der
 * Test-Harness des Servers (FakeConnection) und RawClient (echter WebSocket) senden sie gleich.
 */
import {
  Button,
  PITCH_LIMIT,
  VIEW_DELAY_UNITS_PER_TICK,
  WEAPON_SLOTS,
  type InputMessage,
} from '@heatrush/protocol';
import type { RawClient } from './index';

/** Felder eines Eingabe-Frames ohne Tick-Nummer (die vergibt der Sender). */
export type CombatFrame = Partial<Omit<InputMessage, 'type' | 'tick'>>;

export interface Point {
  readonly x: number;
  readonly y: number;
  readonly z: number;
}

/** Blickwinkel in Protokoll-Einheiten (65536 = 360°). */
export interface Angles {
  yaw: number;
  pitch: number;
}

const UNITS_PER_RADIAN = 32768 / Math.PI;

/**
 * Exakte Blickwinkel von from nach to: das Werkzeug eines Aimbots. Ein Cheat kennt Positionen
 * aus den Snapshots und rechnet daraus die Winkel. Der Server muss trotzdem jeden Schuss selbst
 * prüfen (Sichtlinie, Mündung, Sicht-Tick).
 */
export function anglesTo(from: Point, to: Point): Angles {
  const dx = to.x - from.x;
  const dy = to.y - from.y;
  const dz = to.z - from.z;
  const yaw = Math.round(Math.atan2(dx, dz) * UNITS_PER_RADIAN) & 0xffff;
  const pitch = Math.round(Math.atan2(dy, Math.sqrt(dx * dx + dz * dz)) * UNITS_PER_RADIAN);
  return { yaw, pitch: Math.max(-PITCH_LIMIT, Math.min(PITCH_LIMIT, pitch)) + 0 };
}

export interface AttackContext {
  /** Laufende Nummer des Frames im Angriff (0, 1, 2, ...). */
  frame: number;
  /** Zuletzt empfangener Snapshot-Tick, also die ehrliche Bestätigung. */
  ackTick: number;
  /** Wohin der Angreifer gerade zielt (Aimbot). */
  aim: Angles;
}

export interface CombatAttack {
  readonly name: string;
  frame(context: AttackContext): CombatFrame;
}

/** Zielen und feuern, Frame für Frame. */
function aimed(context: AttackContext, buttons: number, slot: number): CombatFrame {
  return {
    ackTick: context.ackTick,
    viewDelay: 3 * VIEW_DELAY_UNITS_PER_TICK,
    yaw: context.aim.yaw,
    pitch: context.aim.pitch,
    buttons,
    slot,
  };
}

/**
 * Feuerrate über der Waffe: Der Abzug wechselt in jedem Tick zwischen gedrückt und los. So
 * entsteht alle zwei Ticks eine neue Tastenflanke, schneller als jede halbautomatische Waffe
 * schießen darf (Makro, "Rapid Fire").
 */
export function rapidFire(slot = 0): CombatAttack {
  return {
    name: 'Feuerrate über der Waffe (Abzug in jedem Tick neu)',
    frame: (context) => aimed(context, context.frame % 2 === 0 ? Button.Fire : 0, slot),
  };
}

/**
 * Hält den Abzug in jedem Tick gedrückt und lädt nie nach: Dauerfeuer über der Feuerrate,
 * mit leerem Magazin, während des eigenen Todes, der Betäubung, des Ergebens, mit Handschellen.
 * Ein manipulierter Client ignoriert seinen Status und schießt einfach weiter.
 */
export function holdFire(slot = 0, aiming = false): CombatAttack {
  return {
    name: 'Abzug dauerhaft gedrückt, Status und Munition ignoriert',
    frame: (context) => aimed(context, Button.Fire | (aiming ? Button.Aim : 0), slot),
  };
}

/**
 * Wählt einen Slot, der in keiner Ladung belegt ist (der letzte, den das Protokoll zulässt),
 * und feuert. Ein Cheat-Menü hofft auf eine versteckte Waffe oder einen Absturz.
 */
export function slotOutsideLoadout(slot = WEAPON_SLOTS - 1): CombatAttack {
  return {
    name: `Slot ${slot} außerhalb der Ladung`,
    frame: (context) => aimed(context, context.frame % 2 === 0 ? Button.Fire : 0, slot),
  };
}

/**
 * Backtracking (Prompt 8.3): bestätigt ehrlich, meldet aber eine Darstellungsverzögerung von
 * fast 16 Ticks. Der Cheat will auf Positionen von vor einer halben Sekunde schießen.
 */
export function backtrack(viewDelay = 255, slot = 0): CombatAttack {
  return {
    name: `Backtracking mit viewDelay ${viewDelay}`,
    frame: (context) => ({ ...aimed(context, Button.Fire, slot), viewDelay }),
  };
}

/**
 * Vorgetäuschte Latenz: bestätigt in jedem Frame einen älteren Snapshot, als er hat, und meldet
 * dazu passend 3 Ticks Verzögerung. Für den Server sieht das aus wie eine sehr langsame Leitung.
 */
export function fakeLatency(extraTicks: number, slot = 0): CombatAttack {
  return {
    name: `vorgetäuschte Latenz von ${extraTicks} Ticks`,
    frame: (context) => ({
      ...aimed(context, Button.Fire, slot),
      ackTick: Math.max(0, context.ackTick - extraTicks),
    }),
  };
}

/**
 * Rückwärts laufende Bestätigung (Backtracking pro Schuss): bestätigt in jedem Frame ehrlich
 * und nur im Frame des Schusses (Frame 0) einen um extraTicks älteren Snapshot. Die gemessene
 * Latenz bleibt dabei unauffällig. Der Cheat will sich so für jeden Schuss einzeln aussuchen,
 * auf welche alte Position er schießt.
 */
export function ackRegression(extraTicks: number, slot = 0): CombatAttack {
  return {
    name: `Bestätigung nur im Schuss-Frame ${extraTicks} Ticks älter`,
    frame: (context) =>
      context.frame === 0
        ? {
            ...aimed(context, Button.Fire, slot),
            ackTick: Math.max(0, context.ackTick - extraTicks),
          }
        : aimed(context, 0, slot),
  };
}

/**
 * Sendet den nächsten Frame eines Angriffs über einen echten WebSocket. Bestätigt wird der
 * zuletzt empfangene Snapshot, wie bei einem ehrlichen Client.
 */
export function sendAttackFrame(
  client: RawClient,
  attack: CombatAttack,
  frame: number,
  aim: Angles,
): void {
  const ackTick = client.latestSnapshot()?.tick ?? 0;
  client.sendInput(attack.frame({ frame, ackTick, aim }));
}
