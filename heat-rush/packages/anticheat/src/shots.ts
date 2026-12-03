/**
 * Schuss-Aufzeichnung für die spätere Auswertung (M7, Prompt 8.7): Rückstoß-Ausgleich,
 * Zielwinkel-Sprünge, Sicht-Tick-Abweichungen, Alter der Bestätigung. Nur Server. Dieses Paket hat bewusst keine
 * Abhängigkeiten: Zahlenwerte wie Waffe, Trefferzone und Eingabegerät stehen hier als Zahlen
 * mit denselben Werten wie in @heatrush/protocol und @heatrush/sim.
 */

/** Kennung jeder JSON-Zeile. Steht nur in Server-Code (pnpm check:bundle sucht danach). */
export const SHOT_RECORD_TYPE = 'heatrush-shot-v1';
/** So viele Blickwinkel vor dem Schuss werden mitgeschrieben. */
export const SHOT_ANGLE_HISTORY = 8;

/** Blickwinkel in Protokoll-Einheiten (65536 = 360°, pitch ±PITCH_LIMIT). */
export interface ViewAngles {
  yaw: number;
  pitch: number;
}

/** Ein Schuss, wie der Server ihn berechnet hat (M2.md Abschnitt 4). */
export interface ShotRecord {
  /** Server-Tick des Schusses. */
  tick: number;
  /** Konto-ID des Schützen (über Shards hinweg auswertbar). */
  shooter: string;
  /** WeaponId aus @heatrush/sim (1 bis 5). */
  weapon: number;
  /** Feuerstoß-Zähler vor diesem Schuss (bestimmt den Rückstoß). */
  burst: number;
  /** Blickwinkel aus der Eingabe des Schuss-Ticks. */
  yaw: number;
  pitch: number;
  /** Blickwinkel der Ticks davor, ältester zuerst, höchstens SHOT_ANGLE_HISTORY. */
  previousAngles: readonly ViewAngles[];
  /** Sicht-Tick, auf den der Server zurückgespult hat (kann zwischen zwei Ticks liegen). */
  viewTick: number;
  /** Vom Client gemeldeter Sicht-Tick (ackTick - viewDelay / 16), nur eine Behauptung. */
  reportedViewTick: number;
  /**
   * Bestätigter Snapshot-Tick, mit dem der Server für diesen Schuss gerechnet hat: die höchste
   * Bestätigung der Verbindung bis zum Eingabe-Frame des Schusses. tick - ackTick ist das Alter
   * der Bestätigung beim Schuss.
   */
  ackTick: number;
  /** Vom Server gemessene, geglättete Umlaufzeit beim Schuss in Millisekunden (0 = keine Messung). */
  rttMs: number;
  /**
   * So oft hat der Schütze bis zu diesem Schuss einen älteren Snapshot bestätigt als zuvor auf
   * derselben Verbindung (Zähler der Figur). Ein ehrlicher Client tut das nie.
   */
  ackRegressions: number;
  /** Getroffene Zone (HitZone 1 Kopf, 2 Rumpf, 3 Beine) oder 0 ohne Treffer an einer Figur. */
  zone: number;
  /** Abstand von der Mündung bis zum Einschlag in Metern, 0 ohne Einschlag. */
  distance: number;
  /** Eingabegerät aus dem Hello (InputDevice 1 bis 3), ungeprüfte Angabe des Clients. */
  device: number;
}

/** Nimmt Schuss-Datensätze an. Darf nie werfen und nie im Tick auf Datenträger oder Netz warten. */
export interface ShotSink {
  record(shot: ShotRecord): void;
}

const isInt = (value: unknown, min: number, max: number): boolean =>
  typeof value === 'number' && Number.isInteger(value) && value >= min && value <= max;
const isNum = (value: unknown): boolean => typeof value === 'number' && Number.isFinite(value);

function isAngles(value: unknown): value is ViewAngles {
  if (typeof value !== 'object' || value === null) return false;
  const angles = value as Record<string, unknown>;
  return isInt(angles.yaw, 0, 0xffff) && isInt(angles.pitch, -0x8000, 0x7fff);
}

/** Prüft einen Datensatz auf Form und Wertebereiche. */
export function isValidShotRecord(value: unknown): value is ShotRecord {
  if (typeof value !== 'object' || value === null) return false;
  const shot = value as Record<string, unknown>;
  return (
    isInt(shot.tick, 0, 0xffffffff) &&
    typeof shot.shooter === 'string' &&
    shot.shooter.length > 0 &&
    shot.shooter.length <= 128 &&
    isInt(shot.weapon, 1, 255) &&
    isInt(shot.burst, 0, 255) &&
    isAngles({ yaw: shot.yaw, pitch: shot.pitch }) &&
    Array.isArray(shot.previousAngles) &&
    shot.previousAngles.length <= SHOT_ANGLE_HISTORY &&
    shot.previousAngles.every(isAngles) &&
    isNum(shot.viewTick) &&
    isNum(shot.reportedViewTick) &&
    isInt(shot.ackTick, 0, 0xffffffff) &&
    isInt(shot.rttMs, 0, 0xffff) &&
    isInt(shot.ackRegressions, 0, Number.MAX_SAFE_INTEGER) &&
    isInt(shot.zone, 0, 3) &&
    isNum(shot.distance) &&
    (shot.distance as number) >= 0 &&
    isInt(shot.device, 1, 3)
  );
}

/** Feste Feldreihenfolge, eigene Kopie: Spätere Änderungen am Original ändern nichts mehr. */
function copyShot(shot: ShotRecord): ShotRecord {
  return {
    tick: shot.tick,
    shooter: shot.shooter,
    weapon: shot.weapon,
    burst: shot.burst,
    yaw: shot.yaw,
    pitch: shot.pitch,
    previousAngles: shot.previousAngles.map((angles) => ({
      yaw: angles.yaw,
      pitch: angles.pitch,
    })),
    viewTick: shot.viewTick,
    reportedViewTick: shot.reportedViewTick,
    ackTick: shot.ackTick,
    rttMs: shot.rttMs,
    ackRegressions: shot.ackRegressions,
    zone: shot.zone,
    distance: shot.distance,
    device: shot.device,
  };
}

/** Eine JSON-Zeile (mit Zeilenumbruch) für einen gültigen Datensatz. */
export function toJsonLine(shot: ShotRecord): string {
  return `${JSON.stringify({ type: SHOT_RECORD_TYPE, ...copyShot(shot) })}\n`;
}

/** Liest eine Zeile aus toJsonLine. Liefert null bei allem, was kein gültiger Datensatz ist. */
export function parseJsonLine(line: string): ShotRecord | null {
  let value: unknown;
  try {
    value = JSON.parse(line);
  } catch {
    return null;
  }
  if (typeof value !== 'object' || value === null) return null;
  const { type, ...rest } = value as Record<string, unknown>;
  if (type !== SHOT_RECORD_TYPE || !isValidShotRecord(rest)) return null;
  return copyShot(rest);
}

/** Hält Datensätze im Speicher (Tests, kurze Auswertungen). Die ältesten fallen zuerst heraus. */
export class MemoryShotSink implements ShotSink {
  private readonly buffer: ShotRecord[] = [];
  /** Wegen der Kapazität verdrängte Datensätze. */
  evicted = 0;
  /** Ungültige Datensätze, die nicht angenommen wurden (Fehler im Aufrufer). */
  invalid = 0;

  constructor(private readonly capacity = 100_000) {
    if (!Number.isInteger(capacity) || capacity <= 0) {
      throw new RangeError(`Ungültige Kapazität ${capacity}`);
    }
  }

  record(shot: ShotRecord): void {
    if (!isValidShotRecord(shot)) {
      this.invalid++;
      return;
    }
    if (this.buffer.length >= this.capacity) {
      this.buffer.shift();
      this.evicted++;
    }
    this.buffer.push(copyShot(shot));
  }

  get shots(): readonly ShotRecord[] {
    return this.buffer;
  }

  clear(): void {
    this.buffer.length = 0;
  }
}

/**
 * Schreibt Datensätze als JSON-Zeilen. record() sammelt nur im Speicher. Geschrieben wird erst
 * mit flush(), das der Server außerhalb des Ticks aufruft: Im Tick wartet nichts auf einen
 * Datenträger. Läuft der Puffer voll (flush bleibt aus), verfallen neue Zeilen und werden gezählt.
 */
export class JsonLinesShotSink implements ShotSink {
  private pending: string[] = [];
  /** Wegen eines vollen Puffers verworfene Datensätze. */
  dropped = 0;
  invalid = 0;

  constructor(
    private readonly write: (chunk: string) => void,
    private readonly maxPending = 10_000,
  ) {
    if (!Number.isInteger(maxPending) || maxPending <= 0) {
      throw new RangeError(`Ungültige Puffergröße ${maxPending}`);
    }
  }

  record(shot: ShotRecord): void {
    if (!isValidShotRecord(shot)) {
      this.invalid++;
      return;
    }
    if (this.pending.length >= this.maxPending) {
      this.dropped++;
      return;
    }
    this.pending.push(toJsonLine(shot));
  }

  /** Zahl der Zeilen, die auf flush() warten. */
  get pendingCount(): number {
    return this.pending.length;
  }

  /** Gibt alle gesammelten Zeilen in einem Aufruf an write weiter. */
  flush(): void {
    if (this.pending.length === 0) return;
    const chunk = this.pending.join('');
    this.pending = [];
    this.write(chunk);
  }
}
