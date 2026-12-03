import type { TextKey } from '@heatrush/content';
import {
  ANGLE_UNITS_PER_TURN,
  PlayerStatus,
  SOUND_SECTORS,
  SOUND_VOLUME_MAX,
  SoundKind,
  SoundRange,
  isSoundKind,
  isSoundRange,
  unpackEnv,
  type SoundEvent,
} from '@heatrush/protocol';
import {
  HAZE_END,
  HAZE_START,
  MOVE,
  SNEAK_SPEED,
  VIEW_RANGE,
  weatherRange,
  type Vec3,
} from '@heatrush/sim';
import type { IconName } from './icons';

/*
 * Was der Spieler hört und von seinem Team weiß, als Daten für die Anzeige. Alles stammt vom
 * Server: Ein Geräusch nennt nur Art, Sektor und grobe Entfernung, nie einen Ort. Die Anzeige
 * macht daraus nichts Genaueres.
 */

const TWO_PI = Math.PI * 2;

// ---------------------------------------------------------------------------
// Geräusche
// ---------------------------------------------------------------------------

/** So lange bleibt ein Geräusch auf dem Ring stehen. */
export const SOUND_MARK_MS = 1500;
/** Mehr Marken zeigt der Ring nicht gleichzeitig (der Server schickt höchstens 6 pro Tick). */
export const SOUND_MARKS_MAX = 6;
/** Breite eines Sektors in Bogenmaß (22,5°). Genauer nennt der Server keine Richtung. */
export const SECTOR_WIDTH = TWO_PI / SOUND_SECTORS;

export const SOUND_KIND_KEYS: Readonly<Record<SoundKind, TextKey>> = Object.freeze({
  [SoundKind.Step]: 'sound.step',
  [SoundKind.Shot]: 'sound.shot',
  [SoundKind.Taser]: 'sound.taser',
  [SoundKind.Door]: 'sound.door',
  [SoundKind.Hide]: 'sound.hide',
  [SoundKind.Alarm]: 'sound.alarm',
  [SoundKind.Helicopter]: 'sound.helicopter',
  [SoundKind.Engine]: 'sound.engine',
  [SoundKind.Siren]: 'sound.siren',
  [SoundKind.Crash]: 'sound.crash',
  [SoundKind.Tires]: 'sound.tires',
});

export const SOUND_RANGE_KEYS: Readonly<Record<SoundRange, TextKey>> = Object.freeze({
  [SoundRange.Near]: 'sound.near',
  [SoundRange.Mid]: 'sound.mid',
  [SoundRange.Far]: 'sound.far',
});

/** Jede Art hat ein eigenes Symbol: Geräusche sind nie nur an der Farbe zu unterscheiden. */
export const SOUND_ICONS: Readonly<Record<SoundKind, IconName>> = Object.freeze({
  [SoundKind.Step]: 'step',
  [SoundKind.Shot]: 'shot',
  [SoundKind.Taser]: 'taser',
  [SoundKind.Door]: 'door',
  [SoundKind.Hide]: 'hideSpot',
  [SoundKind.Alarm]: 'alarm',
  [SoundKind.Helicopter]: 'helicopter',
  [SoundKind.Engine]: 'engine',
  [SoundKind.Siren]: 'siren',
  [SoundKind.Crash]: 'crash',
  [SoundKind.Tires]: 'tires',
});

export interface SoundMark {
  readonly kind: SoundKind;
  /** Sektor in der Welt, 0 = +Z, im Uhrzeigersinn. */
  readonly sector: number;
  readonly range: SoundRange;
  readonly volume: number;
  readonly startMs: number;
}

/** Ist das ein Geräusch, das die Anzeige zeigen kann? Werte kommen vom Server, trotzdem prüfen. */
export function isShowableSound(event: SoundEvent): boolean {
  return (
    isSoundKind(event.kind) &&
    isSoundRange(event.range) &&
    Number.isInteger(event.sector) &&
    event.sector >= 0 &&
    event.sector < SOUND_SECTORS
  );
}

/**
 * Geräusche der letzten Sekunden für den Ring um die Bildmitte. Dasselbe Geräusch aus demselben
 * Sektor (Schritte einer laufenden Figur) frischt seine Marke auf, statt neue zu stapeln.
 */
export class SoundMarks {
  private marks: SoundMark[] = [];

  add(event: SoundEvent, nowMs: number): void {
    if (!isShowableSound(event)) return;
    const volume = Math.max(1, Math.min(SOUND_VOLUME_MAX, Math.round(event.volume) || 1));
    const mark: SoundMark = {
      kind: event.kind,
      sector: event.sector,
      range: event.range,
      volume,
      startMs: nowMs,
    };
    const index = this.marks.findIndex(
      (other) => other.kind === mark.kind && other.sector === mark.sector,
    );
    if (index >= 0) this.marks.splice(index, 1);
    this.marks.push(mark);
    if (this.marks.length > SOUND_MARKS_MAX) this.marks.shift();
  }

  /** Sichtbare Marken mit ihrer Deckkraft (1 frisch, 0 abgelaufen). */
  visible(nowMs: number): { mark: SoundMark; alpha: number }[] {
    this.marks = this.marks.filter((mark) => nowMs - mark.startMs < SOUND_MARK_MS);
    return this.marks.map((mark) => ({
      mark,
      alpha: Math.max(0, Math.min(1, 1 - (nowMs - mark.startMs) / SOUND_MARK_MS)),
    }));
  }

  clear(): void {
    this.marks = [];
  }
}

/**
 * Mitte eines Sektors relativ zur Blickrichtung in Bogenmaß von −π bis π: 0 = vorn, positiv =
 * rechts. Der Sektor ist eine Richtung in der Welt, die Blickrichtung rechnet der Client selbst
 * ab. Genauer als die Sektorbreite wird die Angabe dadurch nicht.
 *
 * @param cameraYaw Blickrichtung in Protokoll-Einheiten
 */
export function sectorBearing(sector: number, cameraYaw: number): number {
  if (!Number.isFinite(sector) || !Number.isFinite(cameraYaw)) return 0;
  const world = sector * SECTOR_WIDTH;
  const view = (cameraYaw / ANGLE_UNITS_PER_TURN) * TWO_PI;
  let diff = (world - view) % TWO_PI;
  if (diff > Math.PI) diff -= TWO_PI;
  if (diff <= -Math.PI) diff += TWO_PI;
  return diff;
}

/** Links-rechts-Lage eines Tons aus seiner Richtung: −1 ganz links, 1 ganz rechts. */
export function panOf(bearing: number): number {
  if (!Number.isFinite(bearing)) return 0;
  return Math.max(-1, Math.min(1, Math.sin(bearing)));
}

/** Lautstärke eines gemeldeten Geräuschs, 0 bis 1 (Stufe 1 bis 3 des Servers). */
export function gainOf(volume: number): number {
  if (!(volume > 0)) return 0;
  return Math.min(1, volume / SOUND_VOLUME_MAX);
}

// ---------------------------------------------------------------------------
// Schritte sichtbarer Figuren
// ---------------------------------------------------------------------------

/** Schritt-Takt wie im Server: Sprint alle 10 Ticks, Gehen alle 15 (öffentliche Spielregel). */
const STEP_MS_SPRINT = 1000 / 3;
const STEP_MS_WALK = 500;
/** Ab diesem Tempo klingt ein Schritt nach Sprint. */
const SPRINT_SPEED = (MOVE.walkSpeed + MOVE.sprintSpeed) / 2;
/** Springt eine Figur weiter (Respawn, Sprung der Darstellung), zählt das nicht als Lauf. */
const MAX_STEP_TRAVEL = 2;

export interface MovingFigure {
  readonly id: number;
  readonly x: number;
  readonly y: number;
  readonly z: number;
  readonly grounded: boolean;
}

export interface StepSound {
  readonly id: number;
  readonly x: number;
  readonly y: number;
  readonly z: number;
  readonly sprint: boolean;
}

/**
 * Macht aus der Bewegung der Figuren, die dieser Client sieht, ihre Schritte. Für sie schickt
 * der Server kein Geräusch: Der Ton entsteht hier aus der Entität (Entwurf M3, 4.9). Wer
 * langsamer als SNEAK_SPEED geht, macht auch hier keinen Schritt.
 */
export class StepCadence {
  private readonly states = new Map<
    number,
    { x: number; z: number; phase: number; seen: number }
  >();
  private frame = 0;

  update(figures: readonly MovingFigure[], elapsedMs: number): StepSound[] {
    this.frame++;
    const steps: StepSound[] = [];
    for (const figure of figures) {
      const state = this.states.get(figure.id);
      if (!state) {
        this.states.set(figure.id, { x: figure.x, z: figure.z, phase: 0, seen: this.frame });
        continue;
      }
      const travel = Math.hypot(figure.x - state.x, figure.z - state.z);
      state.x = figure.x;
      state.z = figure.z;
      state.seen = this.frame;
      if (!(elapsedMs > 0) || travel > MAX_STEP_TRAVEL) continue;
      const speed = travel / (elapsedMs / 1000);
      if (!(speed > SNEAK_SPEED)) continue;
      const sprint = speed > SPRINT_SPEED;
      state.phase += elapsedMs / (sprint ? STEP_MS_SPRINT : STEP_MS_WALK);
      // Wie im Server läuft der Takt in der Luft weiter, der Schritt fällt erst am Boden.
      if (state.phase < 1 || !figure.grounded) continue;
      state.phase = 0;
      steps.push({ id: figure.id, x: figure.x, y: figure.y, z: figure.z, sprint });
    }
    // Figuren, die nicht mehr übertragen werden, vergessen.
    for (const [id, state] of this.states) {
      if (state.seen !== this.frame) this.states.delete(id);
    }
    return steps;
  }

  clear(): void {
    this.states.clear();
  }
}

/**
 * Richtung und Lautstärke eines Tons, dessen Ort der Client kennt (eine Figur, die er sieht).
 *
 * @param audible bis zu dieser Entfernung ist der Ton zu hören (Meter)
 */
export function positionalSound(
  listener: Vec3,
  cameraYawRad: number,
  source: Vec3,
  audible: number,
): { pan: number; gain: number } {
  const dx = source.x - listener.x;
  const dz = source.z - listener.z;
  const distance = Math.hypot(dx, source.y - listener.y, dz);
  if (!(distance < audible)) return { pan: 0, gain: 0 };
  const gain = 1 - distance / audible;
  // Direkt am Ohr hat ein Ton keine Seite.
  if (Math.hypot(dx, dz) < 0.5) return { pan: 0, gain };
  return { pan: panOf(Math.atan2(dx, dz) - cameraYawRad), gain };
}

// ---------------------------------------------------------------------------
// Dunst an der Sichtgrenze
// ---------------------------------------------------------------------------

/**
 * Übertragungsdistanz einer Figur, wie der Client sie ansetzt (Meter): die Sichtweite des
 * Wetters, nachts für unbeleuchtete Figuren höchstens 60 m. Der Server entscheidet selbst, was
 * er überträgt. Hier geht es nur darum, Figuren kurz vor der Grenze weich auszublenden.
 *
 * @param env Welcome.env
 * @param lit Figur steht in einer beleuchteten Zone oder hat gerade geschossen
 */
export function figureRange(env: number, lit: boolean): number {
  const { weather, night } = unpackEnv(env);
  const range = weatherRange(weather);
  return night && !lit ? Math.min(range, VIEW_RANGE.nightUnlit) : range;
}

/**
 * Deckkraft einer Figur nach Entfernung: voll bis 0,8 × Übertragungsdistanz, weg ab 0,9
 * (displayRange). Die letzten 10 % bleiben Reserve, damit nichts an der Grenze aufspringt.
 */
export function hazeAlpha(distance: number, range: number): number {
  if (!(range > 0) || !Number.isFinite(distance)) return 0;
  const start = HAZE_START * range;
  const end = HAZE_END * range;
  if (distance <= start) return 1;
  if (distance >= end) return 0;
  return (end - distance) / (end - start);
}

// ---------------------------------------------------------------------------
// Team-Marker
// ---------------------------------------------------------------------------

/** Kamera eines Frames. Winkel in Bogenmaß, Yaw 0 blickt nach +Z, positiver Pitch nach oben. */
export interface ViewCamera {
  readonly x: number;
  readonly y: number;
  readonly z: number;
  readonly yaw: number;
  readonly pitch: number;
}

export interface MarkerPlace {
  /** Lage im Bild von −1 (links, unten) bis 1 (rechts, oben). */
  readonly x: number;
  readonly y: number;
  /** false: Der Punkt liegt außerhalb des Bildes, der Marker klebt am Rand. */
  readonly inside: boolean;
  /** Richtung zum Punkt im Bild, Bogenmaß, 0 = nach oben, positiv im Uhrzeigersinn. */
  readonly angle: number;
}

/** Weiter als bis zu diesem Anteil des Bildes rückt ein Marker nicht an den Rand. */
export const MARKER_EDGE = 0.88;

/**
 * Wo ein Punkt der Welt im Bild liegt. Liegt er außerhalb oder hinter der Kamera, landet der
 * Marker am Bildrand in der Richtung, in die man sich drehen müsste.
 *
 * @param fovY vertikaler Öffnungswinkel in Bogenmaß
 * @param aspect Breite durch Höhe des Bildes
 */
export function placeMarker(
  camera: ViewCamera,
  fovY: number,
  aspect: number,
  point: Vec3,
  edge = MARKER_EDGE,
): MarkerPlace {
  const dx = point.x - camera.x;
  const dy = point.y - camera.y;
  const dz = point.z - camera.z;
  const sinYaw = Math.sin(camera.yaw);
  const cosYaw = Math.cos(camera.yaw);
  const sinPitch = Math.sin(camera.pitch);
  const cosPitch = Math.cos(camera.pitch);
  // Kamerakoordinaten: rechts, oben, vorn.
  const right = dx * cosYaw - dz * sinYaw;
  const up = -dx * sinYaw * sinPitch + dy * cosPitch - dz * cosYaw * sinPitch;
  const forward = dx * sinYaw * cosPitch + dy * sinPitch + dz * cosYaw * cosPitch;
  const tan = Math.tan(fovY / 2);
  const valid = tan > 0 && aspect > 0 && Number.isFinite(right + up + forward);
  if (!valid) return { x: 0, y: 0, inside: false, angle: 0 };

  if (forward > 1e-3) {
    const x = right / (forward * tan * aspect);
    const y = up / (forward * tan);
    if (Math.abs(x) <= edge && Math.abs(y) <= edge) {
      return { x, y, inside: true, angle: Math.atan2(x, y) };
    }
  }
  // Außerhalb: Richtung im Bild beibehalten und bis an den Rand schieben. Hinter der Kamera
  // zeigt der Marker dorthin, wohin man sich drehen muss (links oder rechts, oben oder unten).
  let sx = right / aspect;
  // Hinter der Kamera zählt vor allem die Seite. Ein Marker am oberen Rand hieße "schau nach
  // oben", obwohl man sich umdrehen muss.
  let sy = forward > 0 ? up : Math.min(0, up);
  const length = Math.hypot(sx, sy);
  if (length < 1e-6) {
    sx = 0;
    sy = -1;
  } else {
    sx /= length;
    sy /= length;
  }
  const scale = edge / Math.max(Math.abs(sx), Math.abs(sy));
  return { x: sx * scale, y: sy * scale, inside: false, angle: Math.atan2(sx, sy) };
}

/** Text zum Status eines Teammitglieds, null bei "aktiv" (dann steht nur die Entfernung da). */
export function teamStatusKey(status: PlayerStatus): TextKey | null {
  switch (status) {
    case PlayerStatus.Dead:
      return 'team.down';
    case PlayerStatus.Jailed:
      return 'team.jailed';
    case PlayerStatus.Alive:
      return null;
    default:
      // Betäubt, ergeben, gefesselt: der Statustext aus der eigenen Anzeige.
      return STATUS_KEYS_FOR_TEAM[status] ?? null;
  }
}

const STATUS_KEYS_FOR_TEAM: Readonly<Partial<Record<PlayerStatus, TextKey>>> = Object.freeze({
  [PlayerStatus.Stunned]: 'status.stunned',
  [PlayerStatus.Surrendering]: 'status.surrendering',
  [PlayerStatus.Surrendered]: 'status.surrendered',
  [PlayerStatus.Cuffed]: 'status.cuffed',
});
