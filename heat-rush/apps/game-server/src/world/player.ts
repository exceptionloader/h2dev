import type { Side } from '@heatrush/content';
import {
  VIEW_DELAY_UNITS_PER_TICK,
  type CharacterState,
  type Faction,
  type InputDevice,
  type InputMessage,
} from '@heatrush/protocol';
import type { SimInput } from '@heatrush/sim';
import type { PlayerMount } from './vehicle';

/**
 * Komponenten der Systeme. Jedes System erweitert diese Schnittstelle in seiner eigenen Datei
 * (declare module '../world/player') und legt seine Komponente in onJoin an. So können mehrere
 * Arbeitspakete Zustand hinzufügen, ohne dieselbe Datei zu ändern.
 */
// eslint-disable-next-line @typescript-eslint/no-empty-object-type -- wird per Typ-Erweiterung gefüllt
export interface PlayerComponents {}

/** Die Eingabe, die im laufenden Tick gilt: echt vom Client oder Ersatz des Servers. */
export interface TickInput {
  moveX: number;
  moveZ: number;
  /** Blickrichtung aus der Eingabe (die Figur folgt ihr nur, solange sie nicht eingefroren ist). */
  yaw: number;
  pitch: number;
  /** Tasten (Bitmaske aus Button). Flanken erkennt jedes System selbst. */
  buttons: number;
  slot: number;
  target: number;
  /** Vom Client gemeldete Darstellungsverzögerung in 1/16 Tick (nur eine Behauptung). */
  viewDelay: number;
  /**
   * Snapshot-Tick, den der Client bis zu dieser Eingabe bestätigt hat: die höchste Bestätigung
   * seiner Verbindung, nicht die rohe Angabe des Frames. Sie läuft nie zurück.
   */
  ackTick: number;
  /** true: echte Eingabe für genau diesen Tick. false: Wiederholung oder neutraler Ersatz. */
  fresh: boolean;
}

/** Lesbare Sicht auf einen Spieler (für Tests, Interest-Regeln und Systeme). */
export interface PlayerView {
  readonly id: number;
  readonly uid: string;
  readonly name: string;
  /** Geprüfte Discord-Activity-Instanz (Grundlage für Partys ab M6), sonst null. */
  readonly instanceId: string | null;
  /** Seite des Spielers. Stammt nur aus dem Ticket, nie aus einer Nachricht des Clients. */
  readonly faction: Faction;
  /** Party aus dem Ticket (0 = allein). Team: gleiche Seite und gleiche Party ungleich 0. */
  readonly party: number;
  /** Platz in der Sichtbarkeitsberechnung (0 bis VIS_SLOTS - 1), fest, solange es die Figur gibt. */
  readonly visSlot: number;
  /**
   * Eingabegerät, das der Client beim Anmelden genannt hat. Ungeprüfte Angabe: Sie dient nur
   * der Auswertung (Anti-Cheat) und gibt keine Rechte.
   */
  readonly device: InputDevice;
  readonly state: Readonly<CharacterState>;
  readonly yaw: number;
  readonly pitch: number;
  /** Tasten, die im zuletzt simulierten Tick galten (input.buttons). */
  readonly buttons: number;
  /** Gewählter Waffen-Slot aus der letzten simulierten Eingabe. */
  readonly slot: number;
  /** Ziel-Entität für "interagieren" aus der letzten simulierten Eingabe (0 = keine). */
  readonly target: number;
  /** Darstellungsverzögerung aus der letzten simulierten Eingabe (1/16 Tick, ungeprüft). */
  readonly viewDelay: number;
  /** true, solange eine Verbindung die Figur steuert. Ohne Verbindung steht sie still. */
  readonly connected: boolean;
  /** Eingefroren: Die Bewegung rechnet mit neutraler Eingabe (Status nicht Alive). */
  readonly frozen: boolean;
  /**
   * Die Figur ist absichtlich nicht Teil der Welt (Versteck, Zelle, tot): keine Bewegung, kein
   * Treffer, keine Übertragung an Fremde.
   */
  readonly detached: boolean;
  /**
   * Seit M5: Die Figur sitzt in einem Fahrzeug. Dann wird sie nicht als Figur simuliert, ihre
   * Lage ist der Sitz (docs/design/M5.md 4.1).
   */
  readonly mount: PlayerMount | null;
  /** Letzter Tick, in dem eine echte Eingabe des Clients simuliert wurde. */
  readonly lastAppliedTick: number;
  readonly rttMs: number;
  /** Eingaben, die zu spät kamen (ihr Tick war schon simuliert) und verfielen. */
  readonly lateInputs: number;
  /** Eingaben, die zu weit in der Zukunft lagen und verfielen. */
  readonly earlyInputs: number;
  /** Aktionen, die der Server mit einem Fehlercode beantwortet hat. */
  readonly rejectedActions: number;
  /** Aktionen über dem eigenen Zeitbudget, verworfen ohne Antwort. */
  readonly droppedActions: number;
  /** Ereignisse über der Grenze pro Tick, verworfen. */
  readonly droppedEvents: number;
  /** Eingabe-Frames, die einen älteren Snapshot bestätigten als ein früherer derselben Verbindung. */
  readonly ackRegressions: number;
}

export interface PlayerInit {
  id: number;
  uid: string;
  name: string;
  instanceId: string | null;
  faction: Faction;
  /** Seite in der Schreibweise der Level-Daten. */
  side: Side;
  /** Party aus dem Ticket, 0 = allein. Ohne Angabe 0. */
  party?: number;
  /** Platz in der Sichtbarkeitsberechnung. Ohne Angabe 0 (nur für Tests ohne Shard). */
  visSlot?: number;
  device: InputDevice;
  /** Der wievielte Spawn dieser Seite (für den Sturz in den Abgrund). */
  spawnIndex: number;
  state: CharacterState;
  yaw: number;
  tick: number;
}

const RTT_RING = 64;
/** Darstellungsverzögerung, solange der Client noch nichts gemeldet hat: 3 Ticks. */
export const DEFAULT_VIEW_DELAY = 3 * VIEW_DELAY_UNITS_PER_TICK;

/**
 * Eine Spielfigur. Trägt nur, was jedes System braucht: Identität, Bewegungszustand, die Eingabe
 * des laufenden Ticks und die Netz-Buchführung. Alles Weitere liegt in comp (Komponenten).
 *
 * Die Figur lebt unabhängig von der Verbindung: Bricht sie ab, bleibt die Figur eine Zeit lang
 * stehen und eine neue Verbindung desselben Kontos übernimmt sie (Reconnect).
 */
export class Player implements PlayerView {
  readonly id: number;
  readonly uid: string;
  readonly name: string;
  readonly instanceId: string | null;
  readonly faction: Faction;
  readonly side: Side;
  readonly party: number;
  readonly visSlot: number;
  readonly spawnIndex: number;
  device: InputDevice;

  state: CharacterState;
  /** Blickrichtung der Figur, wie andere sie sehen. */
  yaw: number;
  pitch = 0;
  /** Kernfeld: gesetzt, rechnet movement mit neutraler Eingabe (Schwerkraft läuft weiter). */
  frozen = false;
  /**
   * Kernfeld: Die Figur ist absichtlich nicht Teil der Welt. Nur movement setzt es (detach,
   * attach). Solange es gesetzt ist, wird die Figur nicht simuliert, ist nicht treffbar und
   * wird Fremden nicht übertragen.
   */
  detached = false;
  /**
   * Kernfeld seit M5: Fahrzeug und Sitz, null zu Fuß. Nur movement setzt es (mount, unmount).
   * Insassen werden nicht als Figur simuliert, state folgt dem Sitz.
   */
  mount: PlayerMount | null = null;
  input: TickInput;
  /**
   * Komponenten der Systeme. Sie existieren ab onJoin des jeweiligen Systems. Fremde
   * Komponenten nur lesen, ändern nur über Methoden des zuständigen Systems.
   */
  readonly comp = {} as PlayerComponents;

  connected = true;
  /** Tick, in dem die letzte Verbindung abbrach (nur gültig, solange connected false ist). */
  disconnectedAtTick = 0;
  /** Verstoß-Punkte der letzten Verbindung beim Abbruch, für die nächste Verbindung. */
  carriedViolationScore = 0;

  // --- Netz-Buchführung (gehört zur aktuellen Verbindung) ---

  /**
   * Eingaben für kommende Ticks, nach Tick-Nummer. Höchstens maxFutureTicks Einträge, im
   * Rückstand des Servers zusätzlich maxBacklogTicks.
   */
  readonly inputs = new Map<number, InputMessage>();
  /** Höchste Tick-Nummer, die der Client bisher geschickt hat (0 = noch keine). */
  lastReceivedTick = 0;
  lastAppliedTick = 0;
  lateInputs = 0;
  earlyInputs = 0;
  rejectedActions = 0;
  droppedActions = 0;
  droppedEvents = 0;
  /** Letzte echte Eingabe für die Bewegung. Wird wiederholt, wenn für einen Tick keine vorliegt. */
  lastInput: SimInput;
  /** Ticks in Folge ohne Eingabe. */
  missedTicks = 0;
  /** Server-Tick, in dem zuletzt irgendein Eingabe-Frame ankam (für die Zeitüberschreitung). */
  lastInputTick: number;
  /**
   * Bis zu diesem Tick zählen zu frühe Eingaben nicht als Verstoß: Der Client hat sich gerade
   * erst angemeldet, oder der Server hat ihm selbst einen Rückstand gemeldet (siehe
   * Limits.earlyGraceTicks).
   */
  earlyGraceUntilTick = 0;
  lastSentSnapshotTick: number;
  lastAckedTick: number;
  lastAckProgressTick: number;
  /**
   * Höchste Bestätigung, die diese Verbindung selbst geschickt hat (0 = noch keine). Nur zum
   * Zählen rückwärts laufender Bestätigungen: lastAckedTick taugt dafür nicht, weil es bei der
   * Anmeldung auf den laufenden Tick gesetzt wird und die ersten Frames einer ehrlichen
   * Verbindung darunter liegen.
   */
  highestReportedAck = 0;
  /**
   * Frames, deren Bestätigung hinter highestReportedAck zurückfiel. TCP hält die Reihenfolge,
   * ein ehrlicher Client bestätigt nie rückwärts: ein Signal für M7 (Backtracking pro Schuss),
   * kein Verstoß. Gehört zur Figur und bleibt über einen Reconnect erhalten.
   */
  ackRegressions = 0;
  rttMs = 0;
  private readonly sentTicks = new Uint32Array(RTT_RING);
  private readonly sentTimes = new Float64Array(RTT_RING);
  /**
   * Zählt die Verbindungen, die diese Figur gesteuert haben. Was ein Client schon bekommen hat
   * (gesendeter Stand, bekannte Namen), gilt nur für die Verbindung, die es bekam.
   */
  connectionEpoch = 0;

  constructor(init: PlayerInit) {
    this.id = init.id;
    this.uid = init.uid;
    this.name = init.name;
    this.instanceId = init.instanceId;
    this.faction = init.faction;
    this.side = init.side;
    this.party = init.party ?? 0;
    this.visSlot = init.visSlot ?? 0;
    this.device = init.device;
    this.spawnIndex = init.spawnIndex;
    this.state = init.state;
    this.yaw = init.yaw;
    this.input = neutralInput(init.yaw, 0, 0, DEFAULT_VIEW_DELAY, 0);
    this.lastInput = { moveX: 0, moveZ: 0, yaw: init.yaw, buttons: 0 };
    this.lastInputTick = init.tick;
    this.lastSentSnapshotTick = init.tick;
    this.lastAckedTick = init.tick;
    this.lastAckProgressTick = init.tick;
  }

  get buttons(): number {
    return this.input.buttons;
  }

  get slot(): number {
    return this.input.slot;
  }

  get target(): number {
    return this.input.target;
  }

  get viewDelay(): number {
    return this.input.viewDelay;
  }

  /**
   * Eine neue Verbindung übernimmt die Figur. Alles, was zur alten Verbindung gehörte, beginnt
   * neu: Tick-Nummern, Bestätigungen, bekannte Stammdaten. Die Figur selbst bleibt, wie sie ist.
   */
  attachConnection(tick: number, device: InputDevice): void {
    this.connected = true;
    this.connectionEpoch++;
    this.device = device;
    // Was die alte Verbindung gedrückt hielt, gilt für die neue nicht weiter.
    this.lastInput = { moveX: 0, moveZ: 0, yaw: this.input.yaw, buttons: 0 };
    this.input = neutralInput(
      this.input.yaw,
      this.input.pitch,
      this.input.slot,
      this.input.viewDelay,
      this.input.ackTick,
    );
    this.inputs.clear();
    this.lastReceivedTick = 0;
    this.missedTicks = 0;
    this.lastInputTick = tick;
    this.lastSentSnapshotTick = tick;
    this.lastAckedTick = tick;
    this.lastAckProgressTick = tick;
    this.highestReportedAck = 0;
    this.rttMs = 0;
    this.sentTicks.fill(0);
  }

  /** Die Verbindung ist weg. Die Figur bleibt und steht ab sofort still. */
  detachConnection(tick: number, violationScore: number): void {
    this.connected = false;
    this.disconnectedAtTick = tick;
    this.carriedViolationScore = violationScore;
    this.inputs.clear();
  }

  recordSnapshotSent(tick: number, nowMs: number): void {
    this.lastSentSnapshotTick = tick;
    const slot = tick % RTT_RING;
    this.sentTicks[slot] = tick;
    this.sentTimes[slot] = nowMs;
  }

  recordAck(ackTick: number, serverTick: number, nowMs: number): void {
    this.lastAckedTick = ackTick;
    this.lastAckProgressTick = serverTick;
    const slot = ackTick % RTT_RING;
    if (this.sentTicks[slot] === ackTick) {
      const sample = Math.max(0, nowMs - this.sentTimes[slot]!);
      this.rttMs = this.rttMs === 0 ? sample : this.rttMs * 0.9 + sample * 0.1;
    }
  }
}

/**
 * Gehören zwei Figuren zum selben Team? Gleiche Seite und gleiche Party ungleich 0. Wer allein
 * spielt (Party 0), hat kein Team. Eine Figur ist nicht ihr eigenes Teammitglied.
 */
export function sameTeam(a: PlayerView, b: PlayerView): boolean {
  return a !== b && a.party !== 0 && a.party === b.party && a.faction === b.faction;
}

/** Eingabe ohne Bewegung und ohne Tasten. Blick, Slot und Darstellungsverzögerung bleiben. */
export function neutralInput(
  yaw: number,
  pitch: number,
  slot: number,
  viewDelay: number,
  ackTick: number,
): TickInput {
  return {
    moveX: 0,
    moveZ: 0,
    yaw,
    pitch,
    buttons: 0,
    slot,
    target: 0,
    viewDelay,
    ackTick,
    fresh: false,
  };
}
