import {
  ANGLE_UNITS_PER_TURN,
  EventType,
  HidePhase,
  PlayerStatus,
  SOUND_SECTORS,
  SOUND_VOLUME_MAX,
  SoundKind,
  SoundRange,
  StateFlag,
  TICK_RATE,
  type SoundEvent,
} from '@heatrush/protocol';
import { MOVE, SNEAK_SPEED, type Vec3 } from '@heatrush/sim';
import type { SoundLimits } from '../limits';
import type { EventRecipients } from '../net/events';
import { VIS_SLOTS } from '../visibility/types';
import type { Player } from '../world/player';
import type { World } from '../world/world';
import type { HideSystem, InterestSystem, SoundSystem as SoundApi, Vehicle } from './api';
import type { LeaveReason } from './system';

/**
 * Abweichung, mit der ein Hörer eine Quelle hört. Sie bleibt pro Paar eine Zeit lang fest
 * (Limits.sound.offsetTicks) und wird nicht bei jedem Geräusch neu gewürfelt: Sonst ließe sie
 * sich aus vielen Schritten herausmitteln (Prompt 8.2).
 */
export interface SoundPair {
  /** Abweichung der Richtung in Protokoll-Einheiten (65536 = 360°). */
  angleOffset: number;
  /** Faktor auf die Entfernung. Er gilt für Hörbarkeit, Entfernungsstufe und Lautstärke zugleich. */
  rangeFactor: number;
  /** Ab diesem Tick wird neu gewürfelt. */
  untilTick: number;
  /** Tick des letzten Geräuschs dieser Quelle, das an den Hörer ging. -1: noch keins. */
  heardTick: number;
}

/** Zustand einer Figur als Quelle und als Hörer. Gehört dem System sound. */
export interface SoundState {
  // --- als Quelle ---
  /**
   * Schritt-Phase: wächst in jedem Tick, in dem die Figur schneller als SNEAK_SPEED ist. Ist sie
   * voll, fällt beim nächsten Bodenkontakt ein Schritt. Sie bleibt beim Stehen erhalten: Wer in
   * kurzen Stößen läuft, macht genauso viele Schritte.
   */
  stepPhase: number;
  /** Seit dem letzten Schritt war ein Tick im Sprinttempo dabei: Der nächste Schritt ist laut. */
  stepSprint: boolean;

  // --- als Hörer ---
  /** Shard-ID der Quelle -> Abweichung für dieses Paar. Die Einträge werden wiederverwendet. */
  pairs: Map<number, SoundPair>;
  /** Empfänger-Angabe für world.emit: einmal angelegt, damit pro Geräusch nichts Neues entsteht. */
  to: EventRecipients;
}

declare module '../world/player' {
  interface PlayerComponents {
    sound: SoundState;
  }
}

/** Was sound über den Status einer Figur wissen muss. lifecycle liefert es. */
interface StatusSource {
  statusOf(player: Player): PlayerStatus;
}

/** Ein Geräusch, das auf die Verteilung wartet. Die Einträge werden wiederverwendet. */
interface Noise {
  /** Die Figur, null für ein Geräusch an einem Ort (Alarm, Hubschrauber) oder ein Fahrzeug. */
  source: Player | null;
  /** Seit M5: das Fahrzeug. Wer es im Snapshot hat, bekommt das Geräusch nicht. */
  vehicle: Vehicle | null;
  /** Shard-ID der Figur oder Objekt-ID des Orts (beide Bereiche überschneiden sich nicht). */
  sourceId: number;
  kind: SoundKind;
  /** Hörweite in Metern, ohne Dämpfung. */
  range: number;
  /** Ort der Quelle in dem Moment, in dem das Geräusch entstand. */
  x: number;
  y: number;
  z: number;
  /** Tick, in dem es entstand. Verteilt wird es im Tick danach. */
  tick: number;
  /** PVS-Zelle des Orts, CELL_UNKNOWN: noch nicht bestimmt. */
  cell: number;
}

/**
 * Mehr Geräusche warten nie auf die Verteilung. Jede Figur macht pro Tick höchstens eine
 * Handvoll (Schritt, Schuss, Tür). Die Grenze schützt nur vor einem fehlerhaften System.
 */
export const MAX_QUEUED_NOISES = 1024;

const CELL_UNKNOWN = -2;
/** Platz eines Geräuschs ohne Figur: Kein Hörer bekommt seine Quelle als Entität. */
const NO_SLOT = -1;
/** Ein Ort macht höchstens ein Geräusch pro Sekunde (docs/design/M4.md 2.3). */
const PLACE_NOISE_TICKS = TICK_RATE;
/** Kein Eintrag in der Tabelle "wer wird wem übertragen". Shard-IDs sind nie negativ. */
const NOT_SEEN = -1;
/**
 * Bis zu so vielen Geräuschen in Reichweite fragt ein Hörer interest einzeln. Darüber lohnt die
 * Tabelle über alle Figuren, die ihm übertragen werden (höchstens 127 Einträge).
 */
const DIRECT_LOOKUPS = 8;
const SNEAK_SPEED_SQ = SNEAK_SPEED * SNEAK_SPEED;
/**
 * Schneller als das Gehtempo ist eine Figur nur mit der Sprint-Taste. Ab hier klingt ein Schritt
 * wie ein Sprint. Der kleine Zuschlag fängt die Rundung der Geschwindigkeit auf float32 ab.
 */
const SPRINT_STEP_SPEED = MOVE.walkSpeed + 0.1;
const SPRINT_STEP_SPEED_SQ = SPRINT_STEP_SPEED * SPRINT_STEP_SPEED;
/** Breite eines Sektors in Protokoll-Einheiten (22,5°). */
const SECTOR_UNITS = ANGLE_UNITS_PER_TURN / SOUND_SECTORS;
const UNITS_PER_RADIAN = ANGLE_UNITS_PER_TURN / (2 * Math.PI);
/** Der Faktor auf die Entfernung bleibt immer deutlich über 0, egal was in den Limits steht. */
const MAX_RANGE_SPREAD = 0.9;

/**
 * Seit M5 (4.9): Hörweiten der Fahrzeug-Geräusche in Metern. Die Limits kennen sie noch nicht
 * (docs/OFFEN.md), darum stehen sie hier.
 */
export const VEHICLE_SOUND_RANGE = Object.freeze({
  engine: 60,
  siren: 150,
  crash: 80,
  tires: 40,
});
/**
 * Ein Dauergeräusch (Motor, Sirene) geht alle so viele Ticks hinaus, also höchstens 2 pro Sekunde
 * und Paar aus Hörer und Fahrzeug. Jedes Fahrzeug hat seine eigene Phase (Vehicle.id).
 */
export const LOOP_INTERVAL_TICKS = TICK_RATE / 2;
/**
 * Quellen-ID eines Fahrzeugs: über allen Shard-IDs und Objekt-IDs, damit seine Abweichung pro
 * Hörer eine eigene bleibt. Motor und Sirene teilen sie (eine Richtung pro Fahrzeug).
 */
export const VEHICLE_SOURCE_BASE = 0x2000_0000;

/**
 * Geräusche (docs/design/M3.md 4.9, Prompt 8.2): Schritte, Schüsse, Türen und Verstecke als
 * grobe Richtung für Hörer, denen die Quelle nicht übertragen wird. Besitzt player.comp.sound:
 * die Schritt-Phase pro Quelle und die Abweichung pro Paar aus Hörer und Quelle.
 *
 * Regeln:
 * - Ein Geräusch überträgt nie die Quelle und nennt nie eine Koordinate: nur einen von 16
 *   Sektoren, eine von drei Entfernungsstufen und eine Lautstärke. Hörweite allein löst nie
 *   die Übertragung einer Figur aus. Das Ereignis geht an genau einen Hörer.
 * - Wem die Quelle übertragen wird, der bekommt kein Sound: Sein Client macht den Ton aus der
 *   Entität. Darum wird ein Geräusch erst im Tick nach seinem Entstehen verteilt: Dann steht
 *   fest, wer die Quelle im Snapshot des Ticks bekam, in dem es entstand (z. B. das Opfer, dem
 *   der Schütze genau wegen dieses Schusses erzwungen übertragen wird). 33 ms später zu hören ist
 *   kein Verlust.
 * - Ob ein Geräusch hörbar ist, entscheidet nur der Server: Hörweite je Art, halbiert, wenn das
 *   PVS das Zellpaar ausschließt (Dämpfung durch Wände, ohne Strahl).
 * - Richtung und Entfernung weichen pro Paar ab, und die Abweichung bleibt 3 Sekunden fest. Die
 *   Richtung ist die in der Welt, nicht die relativ zum Blick: Drehen bringt nichts.
 * - Schritte: schneller als SNEAK_SPEED, im Takt der Limits. Schleichen macht keinen Schritt.
 * - Tote und Häftlinge hören nichts (sie sehen auch nichts, Prompt 8.2 "Globale Kanäle"). Wer
 *   im Versteck sitzt, hört, macht selbst aber kein Geräusch.
 * - Pro Hörer und Tick höchstens Limits.sound.maxPerTick Geräusche, die nächsten zuerst.
 * - Seit M5: Fahrzeuge (4.9). Motor (wer am Steuer sitzt) und Sirene laufen als Dauergeräusch,
 *   das alle LOOP_INTERVAL_TICKS Ticks hinausgeht. Aufprall und Reifen einzeln. Wer das
 *   Fahrzeug im Snapshot hat, bekommt nichts. NPC-Verkehr macht keine Geräusch-Ereignisse.
 */
export class SoundSystem implements SoundApi {
  readonly name = 'sound';
  /** Geräusche, die wegen MAX_QUEUED_NOISES verworfen wurden. Soll 0 sein. */
  overflow = 0;

  private world!: World;
  private interest: InterestSystem | undefined;
  private hide: HideSystem | undefined;
  private life: StatusSource | undefined;
  /** Wartende Geräusche in der Reihenfolge ihres Entstehens. Nur die ersten queued gelten. */
  private readonly queue: Noise[] = [];
  private queued = 0;
  /** Objekt-ID -> Tick des letzten Geräuschs an diesem Ort. */
  private readonly placeTicks = new Map<number, number>();
  /** Seit M5: Vehicle.id -> letzter Tick, in dem loop(vehicle, Siren) gemeldet wurde. */
  private readonly sirenTicks = new Map<number, number>();
  /** Seit M5: Vehicle.id -> letzter Tick, in dem loop(vehicle, Engine) gemeldet wurde. */
  private readonly engineTicks = new Map<number, number>();
  /** Arbeitsfeld für den Ort eines Fahrzeugs. */
  private readonly vehicleAt = { x: 0, y: 0, z: 0 };

  // Arbeitsfelder der Verteilung. Die inneren Schleifen rechnen nur mit Zahlen aus flachen
  // Feldern. Im Tick entsteht pro gesendetem Geräusch nur der Umschlag für world.emit.
  /** Die fälligen Geräusche: Ort, Quadrat der größten Entfernung, Platz und ID der Quelle. */
  private readonly noiseX = new Float64Array(MAX_QUEUED_NOISES);
  private readonly noiseY = new Float64Array(MAX_QUEUED_NOISES);
  private readonly noiseZ = new Float64Array(MAX_QUEUED_NOISES);
  private readonly noiseReachSq = new Float64Array(MAX_QUEUED_NOISES);
  private readonly noiseSlot = new Int32Array(MAX_QUEUED_NOISES);
  private readonly noiseId = new Int32Array(MAX_QUEUED_NOISES);
  /**
   * Wer wird dem Hörer übertragen, den hear() gerade bearbeitet: Index = Player.visSlot der
   * Quelle, Wert = deren Shard-ID oder NOT_SEEN. Nur bei vielen Geräuschen aus interest gefüllt.
   */
  private readonly seen = new Int32Array(VIS_SLOTS);
  /** Kandidaten des Hörers: Nummer des Geräuschs und Quadrat der echten Entfernung. */
  private readonly candOrder = new Int32Array(MAX_QUEUED_NOISES);
  private readonly candDistSq = new Float64Array(MAX_QUEUED_NOISES);
  /** Auswahl des Hörers: Nummer des Geräuschs, gehörte Entfernung, Hörweite, Abweichung. */
  private readonly keptOrder: number[] = [];
  private readonly keptDistance: number[] = [];
  private readonly keptRange: number[] = [];
  private readonly keptPair: SoundPair[] = [];
  /**
   * Jedes mögliche Sound-Ereignis genau einmal (5 Arten × 16 Sektoren × 3 Stufen × 3
   * Lautstärken), unveränderlich: In einem Gefecht entsteht so pro Geräusch kein neues Objekt.
   */
  private readonly events: (SoundEvent | undefined)[] = [];

  init(world: World): void {
    this.world = world;
    this.interest = world.findSystem<InterestSystem>('interest');
    this.hide = world.findSystem<HideSystem>('hide');
    this.life = world.findSystem<StatusSource & { name: string }>('lifecycle');
  }

  onJoin(player: Player, resumed: boolean): void {
    // Reconnect: Die Abweichungen bleiben. Wer neu verbindet, würfelt nicht neu.
    if (resumed) return;
    player.comp.sound = {
      stepPhase: 0,
      stepSprint: false,
      pairs: new Map(),
      to: Object.freeze({ kind: 'player', id: player.id }),
    };
  }

  /** Die Figur gibt es nicht mehr: Kein Hörer hält weiter eine Abweichung für sie. */
  onLeave(player: Player, _reason: LeaveReason): void {
    for (const other of this.world.players.values()) {
      (other.comp.sound as SoundState | undefined)?.pairs.delete(player.id);
    }
  }

  onRespawn(player: Player): void {
    const state = player.comp.sound as SoundState | undefined;
    if (!state) return;
    state.stepPhase = 0;
    state.stepSprint = false;
  }

  /**
   * Die Figur macht ein Geräusch an dem Ort, an dem sie jetzt steht. Hörer bekommen es im
   * nächsten Tick, und nur, wenn ihnen die Figur nicht übertragen wird.
   */
  noise(source: Player, kind: SoundKind): void {
    // Wer nicht Teil der Welt ist (Versteck, Zelle, tot), macht kein Geräusch. Wer ein Versteck
    // betritt, meldet sein Geräusch vorher, wer es verlässt, danach (siehe hide).
    if (source.detached) return;
    const range =
      kind === SoundKind.Step
        ? this.stepRange(speedSq(source) > SPRINT_STEP_SPEED_SQ)
        : this.rangeOf(kind);
    this.push(source, source.id, source.state, kind, range);
  }

  /**
   * Ein Geräusch an einem Ort ohne Figur (seit M4): Alarm eines Delikt-Ziels, Hubschrauber.
   * sourceId ist die Objekt-ID. Höchstens eins pro Sekunde und Ort, häufigere Aufrufe verfallen.
   * Hörer bekommen es wie jedes andere Geräusch: Sektor, Stufe, Lautstärke, nie den Ort.
   */
  /**
   * Seit M5: Das Dauergeräusch läuft in diesem Tick (ein Aufruf pro Tick und Fahrzeug, solange
   * es läuft). Hinaus geht es in loops(), höchstens alle LOOP_INTERVAL_TICKS Ticks.
   */
  loop(vehicle: Vehicle, kind: SoundKind): void {
    if (vehicle.origin === 'npc') return;
    if (kind === SoundKind.Siren) this.sirenTicks.set(vehicle.id, this.world.tick);
    else if (kind === SoundKind.Engine) this.engineTicks.set(vehicle.id, this.world.tick);
  }

  /** Seit M5: Aufprall oder Reifen am Ort des Fahrzeugs. NPC-Verkehr bleibt still. */
  vehicleNoise(vehicle: Vehicle, kind: SoundKind): void {
    if (vehicle.origin === 'npc') return;
    const range =
      kind === SoundKind.Crash
        ? VEHICLE_SOUND_RANGE.crash
        : kind === SoundKind.Tires
          ? VEHICLE_SOUND_RANGE.tires
          : 0;
    this.pushVehicle(vehicle, kind, range);
  }

  noiseAt(sourceId: number, position: Vec3, kind: SoundKind): void {
    if (kind !== SoundKind.Alarm && kind !== SoundKind.Helicopter) return;
    const tick = this.world.tick;
    const last = this.placeTicks.get(sourceId);
    if (last !== undefined && tick - last < PLACE_NOISE_TICKS) return;
    this.placeTicks.set(sourceId, tick);
    this.push(null, sourceId, position, kind, this.rangeOf(kind));
  }

  /**
   * Tick des letzten Geräuschs von source, das listener bekam, -1 für "noch keins". Ein Geräusch
   * ist erlaubte Information über einen Gegner (Prompt 8.9, Pre-Aim): M7 wertet das aus.
   */
  lastHeardTick(listener: Player, source: Player): number {
    const state = listener.comp.sound as SoundState | undefined;
    return state?.pairs.get(source.id)?.heardTick ?? -1;
  }

  tick(tick: number): void {
    // Erst verteilen, was bis zum letzten Tick entstand: Dafür hat interest inzwischen
    // entschieden. Danach die Schritte dieses Ticks, sie warten wie alles andere einen Tick.
    this.deliver(tick);
    this.steps();
    this.loops(tick);
  }

  /**
   * Dauergeräusche der Fahrzeuge (seit M5). Der Motor läuft, solange jemand am Steuer eines
   * heilen Fahrzeugs sitzt, die Sirene, solange sie an ist oder ptools sie meldet. Jedes
   * Fahrzeug ist alle LOOP_INTERVAL_TICKS Ticks dran, zu seiner eigenen Phase.
   */
  private loops(tick: number): void {
    const vehicles = this.world.vehicles;
    if (vehicles.size === 0) {
      if (this.sirenTicks.size > 0) this.sirenTicks.clear();
      if (this.engineTicks.size > 0) this.engineTicks.clear();
      return;
    }
    for (const vehicle of vehicles.values()) {
      if (vehicle.origin === 'npc') continue;
      if ((tick + vehicle.id) % LOOP_INTERVAL_TICKS !== 0) continue;
      const engine =
        (vehicle.health > 0 && (vehicle.seats[0] ?? 0) !== 0) ||
        tick - (this.engineTicks.get(vehicle.id) ?? -LOOP_INTERVAL_TICKS) <= 1;
      if (engine) this.pushVehicle(vehicle, SoundKind.Engine, VEHICLE_SOUND_RANGE.engine);
      const siren =
        vehicle.siren || tick - (this.sirenTicks.get(vehicle.id) ?? -LOOP_INTERVAL_TICKS) <= 1;
      if (siren) this.pushVehicle(vehicle, SoundKind.Siren, VEHICLE_SOUND_RANGE.siren);
    }
    // Abgeräumte Fahrzeuge fallen aus den Tabellen.
    for (const id of this.sirenTicks.keys()) if (!vehicles.has(id)) this.sirenTicks.delete(id);
    for (const id of this.engineTicks.keys()) if (!vehicles.has(id)) this.engineTicks.delete(id);
  }

  /** Ein Geräusch in der Mitte eines Fahrzeugs (Bodenpunkt plus halbe Höhe). */
  private pushVehicle(vehicle: Vehicle, kind: SoundKind, range: number): void {
    const state = vehicle.state;
    const at = this.vehicleAt;
    at.x = state.x;
    at.y = state.y + vehicle.def.half.y;
    at.z = state.z;
    const noise = this.push(null, VEHICLE_SOURCE_BASE + vehicle.id, at, kind, range);
    if (noise !== null) noise.vehicle = vehicle;
  }

  // -------------------------------------------------------------------------
  // Quellen
  // -------------------------------------------------------------------------

  /**
   * Schritte. Die Phase läuft mit jedem Tick, in dem die Figur schneller als SNEAK_SPEED ist,
   * auch in der Luft. Der Schritt selbst fällt am Boden. Damit macht es keinen Unterschied, ob
   * jemand gleichmäßig läuft, in kurzen Stößen oder hüpfend:
   * - Die Phase bleibt beim Stehen erhalten. Fünf Ticks rennen, ein paar stehen, wieder rennen
   *   ist nicht leiser als durchrennen.
   * - Wer seit dem letzten Schritt auch nur einen Tick gerannt ist, macht einen lauten Schritt.
   *   Den Schritt selbst im Gehtempo abzupassen bringt nichts.
   * - Wer springt, macht den fälligen Schritt bei der Landung.
   */
  private steps(): void {
    const limits = this.world.limits.sound;
    // Gemeinsamer Nenner: Ein Sprint-Tick zählt stepTicksWalk, ein Geh-Tick stepTicksSprint.
    const sprintTicks = Math.max(1, Math.floor(limits.stepTicksSprint) || 1);
    const walkTicks = Math.max(1, Math.floor(limits.stepTicksWalk) || 1);
    const full = sprintTicks * walkTicks;
    for (const player of this.world.players.values()) {
      if (player.detached) continue;
      const state = player.comp.sound as SoundState | undefined;
      if (!state) continue;
      const speed = speedSq(player);
      if (speed > SNEAK_SPEED_SQ) {
        if (speed > SPRINT_STEP_SPEED_SQ) {
          state.stepPhase += walkTicks;
          state.stepSprint = true;
        } else {
          state.stepPhase += sprintTicks;
        }
      }
      if (state.stepPhase < full) continue;
      if ((player.state.flags & StateFlag.Grounded) === 0) {
        // In der Luft: Der Schritt wartet auf die Landung.
        state.stepPhase = full;
        continue;
      }
      this.push(player, player.id, player.state, SoundKind.Step, this.stepRange(state.stepSprint));
      state.stepPhase = 0;
      state.stepSprint = false;
    }
  }

  private stepRange(sprint: boolean): number {
    const limits = this.world.limits.sound;
    return sprint ? limits.rangeSprint : limits.rangeWalk;
  }

  /** Hörweite einer Art in Metern. 0 für eine unbekannte Art: Sie ist dann nicht zu hören. */
  private rangeOf(kind: SoundKind): number {
    const limits = this.world.limits.sound;
    switch (kind) {
      case SoundKind.Shot:
        return limits.rangeShot;
      case SoundKind.Taser:
        return limits.rangeTaser;
      case SoundKind.Door:
        return limits.rangeDoor;
      case SoundKind.Hide:
        return limits.rangeHide;
      case SoundKind.Alarm:
        return limits.alarmRange;
      case SoundKind.Helicopter:
        return limits.helicopterRange;
      default:
        return 0;
    }
  }

  private push(
    source: Player | null,
    sourceId: number,
    at: Vec3,
    kind: SoundKind,
    range: number,
  ): Noise | null {
    // Die Vergleiche schließen NaN aus.
    if (!(range > 0) || !Number.isFinite(at.x + at.y + at.z)) return null;
    if (this.queued >= MAX_QUEUED_NOISES) {
      this.overflow++;
      return null;
    }
    let noise = this.queue[this.queued];
    if (noise === undefined) {
      noise = {
        source,
        vehicle: null,
        sourceId,
        kind,
        range,
        x: 0,
        y: 0,
        z: 0,
        tick: 0,
        cell: CELL_UNKNOWN,
      };
      this.queue[this.queued] = noise;
    }
    this.queued++;
    noise.source = source;
    noise.vehicle = null;
    noise.sourceId = sourceId;
    noise.kind = kind;
    noise.range = range;
    // Der Ort wird jetzt festgehalten: Wer danach im selben Tick im Versteck verschwindet, hat
    // das Geräusch trotzdem davor gemacht.
    noise.x = at.x;
    noise.y = at.y;
    noise.z = at.z;
    noise.tick = this.world.tick;
    noise.cell = CELL_UNKNOWN;
    return noise;
  }

  // -------------------------------------------------------------------------
  // Hörer
  // -------------------------------------------------------------------------

  /**
   * Verteilt alle Geräusche, die vor diesem Tick entstanden sind. Gesucht wird Hörer für Hörer
   * über alle fälligen Geräusche, nicht über das Raster von movement: Ein Shard hat höchstens
   * 128 Figuren, ein Schuss ist aber 200 m weit zu hören, das wären pro Schuss fast 300
   * Rasterzellen. Wer im Versteck sitzt, steht ohnehin nicht im Raster, hört aber.
   */
  private deliver(tick: number): void {
    const queue = this.queue;
    let due = 0;
    while (due < this.queued && queue[due]!.tick < tick) due++;
    if (due === 0) return;

    const limits = this.world.limits.sound;
    const spread = Math.max(0, Math.min(MAX_RANGE_SPREAD, limits.rangeFactorSpread || 0));
    const size = Math.max(0, Math.floor(limits.maxPerTick) || 0);
    // Mit dem kleinsten Faktor ist eine Quelle noch aus dieser Entfernung zu hören.
    const reachFactor = 1 / (1 - spread);
    const nx = this.noiseX;
    const ny = this.noiseY;
    const nz = this.noiseZ;
    const reachSq = this.noiseReachSq;
    const slots = this.noiseSlot;
    const ids = this.noiseId;
    for (let order = 0; order < due; order++) {
      const noise = queue[order]!;
      const reach = noise.range * reachFactor;
      nx[order] = noise.x;
      ny[order] = noise.y;
      nz[order] = noise.z;
      reachSq[order] = reach * reach;
      slots[order] = noise.source ? noise.source.visSlot & (VIS_SLOTS - 1) : NO_SLOT;
      ids[order] = noise.sourceId;
    }

    if (size > 0) {
      for (const listener of this.world.players.values()) {
        const state = listener.comp.sound as SoundState | undefined;
        if (state && this.canHear(listener)) this.hear(listener, state, due, size, tick, spread);
      }
    }

    // Was in diesem Tick schon entstanden ist, rückt nach vorn und wartet auf den nächsten. Die
    // Einträge tauschen nur die Plätze, damit keiner neu angelegt werden muss.
    const rest = this.queued - due;
    for (let index = 0; index < rest; index++) {
      const moved = queue[due + index]!;
      queue[due + index] = queue[index]!;
      queue[index] = moved;
    }
    this.queued = rest;
  }

  /**
   * Bekommt die Figur Geräusche? Nur mit Verbindung, und nur, wer auch Entitäten bekäme: Tote
   * und Häftlinge nicht (sonst wäre der eigene Tod ein Horchposten), wer sonst nicht Teil der
   * Welt ist, nur im Versteck.
   */
  private canHear(listener: Player): boolean {
    if (!listener.connected) return false;
    const status = this.life ? this.life.statusOf(listener) : PlayerStatus.Alive;
    if (status === PlayerStatus.Dead || status === PlayerStatus.Jailed) return false;
    if (!listener.detached) return true;
    return this.hide !== undefined && this.hide.phaseOf(listener) === HidePhase.Hidden;
  }

  /** Wählt und sendet die Geräusche eines Hörers aus den ersten due der Warteschlange. */
  private hear(
    listener: Player,
    state: SoundState,
    due: number,
    size: number,
    tick: number,
    spread: number,
  ): void {
    const interest = this.interest;
    const at = listener.state;
    const x = at.x;
    const y = at.y;
    const z = at.z;
    const listenerId = listener.id;
    const nx = this.noiseX;
    const ny = this.noiseY;
    const nz = this.noiseZ;
    const reachSq = this.noiseReachSq;
    const slots = this.noiseSlot;
    const ids = this.noiseId;
    const queue = this.queue;

    // 1. In Reichweite (ohne das eigene Geräusch).
    const candOrder = this.candOrder;
    const candDistSq = this.candDistSq;
    let inReach = 0;
    for (let order = 0; order < due; order++) {
      const dx = nx[order]! - x;
      const dy = ny[order]! - y;
      const dz = nz[order]! - z;
      const distSq = dx * dx + dy * dy + dz * dz;
      // Der Vergleich schließt NaN aus.
      if (!(distSq <= reachSq[order]!) || ids[order] === listenerId) continue;
      candOrder[inReach] = order;
      candDistSq[inReach] = distSq;
      inReach++;
    }
    if (inReach === 0) return;

    // 2. Wem die Quelle übertragen wird, der bekommt kein Sound: Sein Client macht den Ton aus
    // der Entität. Gefragt wird der Stand des letzten interest.update(), also des Ticks, in dem
    // die Geräusche entstanden sind. Bei wenigen Geräuschen einzeln, bei vielen über eine
    // Tabelle nach dem Platz der Quelle (Player.visSlot, im Shard eindeutig).
    let candidates = 0;
    if (!interest) {
      candidates = inReach;
    } else if (inReach <= DIRECT_LOOKUPS) {
      for (let index = 0; index < inReach; index++) {
        const order = candOrder[index]!;
        const noise = queue[order]!;
        const source = noise.source;
        if (source !== null && interest.handleOf(listener, source) !== 0) continue;
        if (noise.vehicle !== null && interest.seesVehicle(listener, noise.vehicle)) continue;
        candOrder[candidates] = order;
        candDistSq[candidates] = candDistSq[index]!;
        candidates++;
      }
    } else {
      const seen = this.seen;
      seen.fill(NOT_SEEN);
      const entities = interest.view(listener).entities;
      for (let index = 0; index < entities.length; index++) {
        const target = entities[index]!.target;
        seen[target.visSlot & (VIS_SLOTS - 1)] = target.id;
      }
      for (let index = 0; index < inReach; index++) {
        const order = candOrder[index]!;
        const slot = slots[order]!;
        if (slot !== NO_SLOT && seen[slot] === ids[order]) continue;
        const vehicle = queue[order]!.vehicle;
        if (vehicle !== null && interest.seesVehicle(listener, vehicle)) continue;
        candOrder[candidates] = order;
        candDistSq[candidates] = candDistSq[index]!;
        candidates++;
      }
    }
    if (candidates === 0) return;

    // 3. Auswahl: höchstens size pro Tick, die nächsten zuerst. Geprüft wird in der Reihenfolge
    // der echten Entfernung, bis die Auswahl voll ist. So kostet ein großes Gefecht pro Hörer
    // nur wenige volle Prüfungen (Dämpfung, Abweichung), egal wie viele Quellen feuern.
    const pvs = this.world.pvs;
    let cell = CELL_UNKNOWN;
    const keptOrder = this.keptOrder;
    const keptDistance = this.keptDistance;
    const keptRange = this.keptRange;
    const keptPair = this.keptPair;
    let kept = 0;
    while (kept < size && candidates > 0) {
      let best = 0;
      for (let index = 1; index < candidates; index++) {
        const d = candDistSq[index]!;
        const b = candDistSq[best]!;
        // Bei gleicher Entfernung gewinnt das ältere Geräusch.
        if (d < b || (d === b && candOrder[index]! < candOrder[best]!)) best = index;
      }
      const order = candOrder[best]!;
      const distSq = candDistSq[best]!;
      candidates--;
      candOrder[best] = candOrder[candidates]!;
      candDistSq[best] = candDistSq[candidates]!;

      const noise = queue[order]!;
      if (noise.cell === CELL_UNKNOWN) noise.cell = pvs.cellOf(noise.x, noise.y, noise.z);
      if (cell === CELL_UNKNOWN) cell = pvs.cellOf(x, y, z);
      // Schließt das PVS das Zellpaar aus, liegt eine Wand dazwischen: halbe Hörweite. Ohne
      // gültige Zelle gibt es keine Aussage und keine Dämpfung.
      const muffled = noise.cell >= 0 && cell >= 0 && !pvs.canSee(noise.cell, cell);
      const range = muffled ? noise.range * 0.5 : noise.range;
      const pair = this.pairOf(state, noise.sourceId, tick, spread);
      // Eine einzige gehörte Entfernung pro Paar: Sie entscheidet über Hörbarkeit, Stufe und
      // Lautstärke. Sonst verriete die Grenze der Hörweite die echte Entfernung auf den Meter.
      const distance = Math.sqrt(distSq) * pair.rangeFactor;
      if (!(distance <= range)) continue;

      // Einsortiert nach dem Entstehen, nicht nach der Entfernung: Sonst verriete schon die
      // Reihenfolge im Paket, welche Quelle näher ist.
      let position = kept;
      while (position > 0 && keptOrder[position - 1]! > order) {
        keptOrder[position] = keptOrder[position - 1]!;
        keptDistance[position] = keptDistance[position - 1]!;
        keptRange[position] = keptRange[position - 1]!;
        keptPair[position] = keptPair[position - 1]!;
        position--;
      }
      keptOrder[position] = order;
      keptDistance[position] = distance;
      keptRange[position] = range;
      keptPair[position] = pair;
      kept++;
    }

    // 4. Senden. Richtung, Stufe und Lautstärke werden nur für das gerechnet, was rausgeht.
    const limits = this.world.limits.sound;
    for (let index = 0; index < kept; index++) {
      const noise = queue[keptOrder[index]!]!;
      const pair = keptPair[index]!;
      const distance = keptDistance[index]!;
      this.world.emit({
        event: this.eventFor(
          noise.kind,
          sectorOf(noise.x - x, noise.z - z, pair.angleOffset),
          levelOf(distance, limits),
          volumeOf(distance, keptRange[index]!),
        ),
        to: state.to,
      });
      pair.heardTick = tick;
    }
  }

  /** Abweichung für ein Paar. Neu gewürfelt wird erst, wenn die alte abgelaufen ist. */
  private pairOf(state: SoundState, sourceId: number, tick: number, spread: number): SoundPair {
    let pair = state.pairs.get(sourceId);
    if (pair === undefined) {
      pair = { angleOffset: 0, rangeFactor: 1, untilTick: tick, heardTick: -1 };
      state.pairs.set(sourceId, pair);
    }
    if (tick >= pair.untilTick) {
      const limits = this.world.limits.sound;
      const random = this.world.random;
      const maxAngle = Math.max(0, Math.floor(limits.angleOffsetMax) || 0);
      pair.angleOffset = random.int(2 * maxAngle + 1) - maxAngle;
      pair.rangeFactor = 1 + (random.next() * 2 - 1) * spread;
      pair.untilTick = tick + Math.max(1, Math.floor(limits.offsetTicks) || 1);
    }
    return pair;
  }

  private eventFor(kind: SoundKind, sector: number, range: SoundRange, volume: number): SoundEvent {
    const key = ((kind * SOUND_SECTORS + sector) * 4 + range) * 4 + volume;
    let event = this.events[key];
    if (event === undefined) {
      event = Object.freeze({ type: EventType.Sound, kind, sector, range, volume });
      this.events[key] = event;
    }
    return event;
  }
}

/** Quadrat der waagerechten Geschwindigkeit in (m/s)². */
function speedSq(player: Player): number {
  const state = player.state;
  return state.vx * state.vx + state.vz * state.vz;
}

/**
 * Sektor der Richtung vom Hörer zur Quelle: Richtung in der Welt (0 = +Z, im Uhrzeigersinn)
 * plus Abweichung, auf 22,5° gerundet. dx, dz: Quelle minus Hörer.
 */
function sectorOf(dx: number, dz: number, angleOffset: number): number {
  const bearing = Math.atan2(dx, dz) * UNITS_PER_RADIAN + angleOffset;
  return ((Math.round(bearing / SECTOR_UNITS) % SOUND_SECTORS) + SOUND_SECTORS) % SOUND_SECTORS;
}

function levelOf(distance: number, limits: SoundLimits): SoundRange {
  if (distance < limits.nearRange) return SoundRange.Near;
  return distance < limits.midRange ? SoundRange.Mid : SoundRange.Far;
}

/** Lautstärke aus Entfernung durch Hörweite: im ersten Drittel 3, im letzten 1. */
function volumeOf(distance: number, range: number): number {
  const quiet = Math.floor((distance / range) * SOUND_VOLUME_MAX);
  return Math.max(1, Math.min(SOUND_VOLUME_MAX, SOUND_VOLUME_MAX - quiet));
}
