/**
 * Auswertung eines Mitschnitts (docs/design/M3.md 8.3 Punkt 1, Prompt Kapitel 12 M3: "Ein
 * Mitschnitt des Netzwerkverkehrs enthält keine Entität, die laut Server unsichtbar war").
 *
 * Der Mitschnitt enthält pro Tick die Lage aller Figuren, das Interest-Protokoll des Servers
 * (wer bekam wen, und warum) und jedes Byte, das an einen Client ging. Geprüft wird:
 *
 * (a) Jeder Datensatz, jedes Removed, jeder Marker, jedes Objekt und jedes Handle in einem
 *     Ereignis gehört zu einem Eintrag im Interest-Protokoll desselben Ticks. Die Bytes werden
 *     dafür mit dem strengen Decoder des Clients gelesen und wie im Client angewendet.
 * (b) Für einen festen Anteil der Einträge mit Grund "potential" bestätigt die unabhängige
 *     Referenz (reference.ts) mögliche Sicht in diesem oder einem der vier Ticks davor.
 * (c) Die Rohbytes eines Clients enthalten keine Position einer Figur, die ihm in diesem Tick
 *     nicht übertragen wurde. Gesucht wird an jeder Byte-Stelle und in jeder Kodierung des
 *     Protokolls. Ein Treffer zählt, wenn er genau auf einem Feld liegt, das eine Position
 *     trägt (eigener Zustand, voller Datensatz, Container, seit M4 Delikt-Ziel, Kamera, Tasche
 *     und Hubschrauber, Mündung eines Schusses). Ein Treffer quer über Feldgrenzen ist Zufall:
 *     Bytes anderer Felder sehen so aus, vor allem bei Figuren nahe der Koordinate 0, und er
 *     wird nur gezählt. Der Decoder ist streng, jedes Byte gehört zu einem bekannten Feld, und
 *     die Feldgrenzen werden gegen die Länge des Pakets geprüft.
 *
 * Ein Eintrag mit Grund "fallback" oder "workerDown" macht den Lauf ungültig: Dann hat der
 * Server unter Überlast oder ohne Berechnung übertragen, und der Lauf beweist nichts.
 */
import type { LevelDef } from '@heatrush/content';
import {
  CAPTURE_REASONS,
  CaptureKind,
  readCapture,
  type CaptureFigure,
  type CaptureFrame,
  type CaptureInterest,
  type CaptureRecord,
  type CaptureSent,
  type InterestReason,
} from '@heatrush/game-server';
import {
  EVENTS_HEADER_BYTES,
  EntityField,
  EventType,
  ID_SELF,
  ObjectKind,
  ProtocolError,
  SELF_FIELD_MASK,
  SelfField,
  TEAM_MARKER_BYTES,
  applyEntityRecord,
  decodeServerMessage,
  entityRecordSize,
  eventSize,
  isObjectId,
  isTeamSlot,
  objectRecordSize,
  selfFieldsSize,
  type EntityState,
  type EventsMessage,
  type ObjectRecord,
  type ServerMessage,
  type SnapshotMessage,
} from '@heatrush/protocol';
import { PositionScanner, type PositionHit, type PositionTarget } from '@heatrush/redteam';
import { SimWorld } from '@heatrush/sim';
import { ReferenceVisibility, type ReferenceLevel, type ReferenceParams } from './reference';

export type FindingKind = 'a' | 'b' | 'c' | 'invalid' | 'format';

export interface Finding {
  check: FindingKind;
  tick: number;
  /** Shard-ID des Betrachters. */
  viewer: number;
  detail: string;
}

export interface CheckOptions {
  level: LevelDef;
  /** Anteil der Einträge mit Grund "potential" für die Referenz. Standard 0.01 (1 %). */
  sampleRate?: number;
  /** Startwert der Stichprobe. */
  seed?: number;
  /** false: Prüfung (b) auslassen. */
  reference?: boolean;
  /**
   * Größte Sichtweite des Laufs in Metern (klar: 250).
   * TODO(HR) M5: Wetter und Tageszeit stehen nicht im Mitschnitt. Sobald sie sich im Lauf
   * ändern, gehören sie in jeden Frame, und die Referenz rechnet die Sichtweite pro Ziel
   * (Nacht, Lichtzonen, Mündungsfeuer) selbst.
   */
  viewRange?: number;
  referenceParams?: Partial<ReferenceParams>;
  /** So viele Befunde werden im Wortlaut behalten. Gezählt werden alle. */
  maxFindings?: number;
  /** Nach jedem Tick (für Fortschrittsanzeigen). */
  onTick?: (tick: number) => void;
}

export interface CheckReport {
  /** true: kein Befund, und der Lauf enthielt überhaupt etwas zu prüfen. */
  ok: boolean;
  ticks: number;
  firstTick: number;
  lastTick: number;
  viewers: number;
  packets: number;
  bytes: number;
  /** Größte Summe der Bytes an einen Client in einem Tick (Snapshot und Ereignisse). */
  maxTickBytes: number;
  interestEntries: number;
  reasons: Record<InterestReason, number>;
  /** (a) Geprüfte Datensätze von Figuren, Removed, Objekten, Markern und Handles in Ereignissen. */
  records: number;
  removed: number;
  objects: number;
  markers: number;
  eventHandles: number;
  /** Figuren, die ein Client nach einem Snapshot noch hielt, obwohl er sie nicht mehr bekam. */
  ghosts: number;
  /** (b) Geprüfte Einträge und auf welcher Stufe die Referenz sie bestätigte. */
  referenceSampled: number;
  referenceConfirmed: Record<ReferenceLevel, number>;
  /** Davon erst mit der Lage eines früheren Ticks bestätigt. */
  referenceEarlier: number;
  referenceRays: number;
  /** (c) Durchsuchte Bytes und verborgene Figuren mal Pakete. */
  scannedBytes: number;
  hiddenPairs: number;
  /** Treffer auf einem Positionsfeld, an dessen Stelle auch eine übertragene Figur steht. */
  explainedHits: number;
  /** Treffer quer über Feldgrenzen: zufällige Byte-Folgen, keine Position. */
  coincidences: number;
  findingCount: Record<FindingKind, number>;
  findings: Finding[];
}

interface ViewerState {
  entities: Map<number, EntityState>;
  team: Set<number>;
  objects: Set<number>;
  /** Handle oder Team-Platz -> letzter Tick mit einem Eintrag im Interest-Protokoll. */
  logged: Map<number, number>;
}

const ALL_REASONS = (): Record<InterestReason, number> => ({
  team: 0,
  forced: 0,
  invalid: 0,
  potential: 0,
  linger: 0,
  fallback: 0,
  workerDown: 0,
});

/** Wie viele frühere Ticks die Referenz ansieht (Alter einer Zeile der Sichtbarkeit). */
const REFERENCE_WINDOW = 4;
/** Kennung der Lage des vorigen Ticks in der Positionssuche. */
const PREVIOUS = 0x10000;

function hash(a: number, b: number, c: number, seed: number): number {
  let h = (seed ^ 0x9e3779b9) >>> 0;
  for (const value of [a, b, c]) {
    h = Math.imul(h ^ value, 0x85ebca6b) >>> 0;
    h = (h ^ (h >>> 13)) >>> 0;
    h = Math.imul(h, 0xc2b2ae35) >>> 0;
    h = (h ^ (h >>> 16)) >>> 0;
  }
  return h;
}

/** Abstand der Lage (i24/i16/i24) vom Anfang eines Objekt-Datensatzes, -1: ohne Lage. */
function objectPlaceOffset(record: ObjectRecord): number {
  switch (record.kind) {
    case ObjectKind.Door:
      return -1;
    // ID, Art, Zustand, dann ein Byte für die Unterart (Container, Ziel, Stufe der Tasche)
    case ObjectKind.Container:
    case ObjectKind.CrimeTarget:
    case ObjectKind.Bag:
      return 5;
    // ID, Art, Zustand, dann gleich die Lage
    case ObjectKind.Camera:
    case ObjectKind.Helicopter:
      return 4;
  }
}

/**
 * Stellen in einem Paket, an denen laut Protokoll eine Position steht: Byte-Stelle mal 2, plus
 * 1 für drei f32 (sonst i24/i16/i24). null: Die Feldgrenzen passen nicht zur Länge des Pakets.
 *
 * Orte ohne Höhe (Punkte in Self.Extract, Orte im Incident, i16 in 0,5 m) stehen nicht in der
 * Menge: Die Suche in (c) findet nur drei Achsen in 1/64 m oder als f32, ein Treffer dort ist
 * immer Zufall. Ihre Längen zählen trotzdem genau mit.
 */
export function positionFields(message: ServerMessage, byteLength: number): Set<number> | null {
  const fields = new Set<number>();
  if (message.type === 'snapshot') {
    // Opcode, Tick, Vorlauf, selfMask
    let at = 8;
    if ((message.selfMask & SelfField.State) !== 0) fields.add(at * 2 + 1);
    // Eigene Felder, dann das Byte mit den Abschnitten. Self.Extract ist seit Protokoll 4 so lang
    // wie die Liste seiner Punkte: Ohne self zählte selfFieldsSize keinen.
    at += selfFieldsSize(message.selfMask, message.self) + 1;
    if (message.removed.length > 0) at += 1 + message.removed.length * 2;
    if (message.entities.length > 0) {
      at += 1;
      for (const record of message.entities) {
        // Handle, Maske, Art, dann die Lage
        if ((record.mask & EntityField.Full) !== 0) fields.add((at + 4) * 2);
        at += entityRecordSize(record.mask);
      }
    }
    if (message.objects.length > 0) {
      at += 1;
      for (const record of message.objects) {
        const place = objectPlaceOffset(record);
        if (place >= 0) fields.add((at + place) * 2);
        at += objectRecordSize(record);
      }
    }
    if (message.team.length > 0) at += 1 + message.team.length * TEAM_MARKER_BYTES;
    return at === byteLength ? fields : null;
  }
  if (message.type === 'events') {
    let at = EVENTS_HEADER_BYTES;
    for (const event of message.events) {
      // Art, Schütze, Waffe, dann die Mündung
      if (event.type === EventType.Shot) fields.add((at + 4) * 2 + 1);
      at += eventSize(event);
    }
    return at === byteLength ? fields : null;
  }
  return fields;
}

/**
 * Länge des Datensatzes an Stelle at, oder -1, wenn er in bytes nicht vollständig ist. So kann
 * eine große Datei stückweise gelesen werden, ohne einen Datensatz zu zerschneiden.
 */
export function captureRecordLength(bytes: Uint8Array, at: number): number {
  const available = bytes.byteLength - at;
  if (available < 9) return -1;
  const view = new DataView(bytes.buffer, bytes.byteOffset + at, available);
  const kind = view.getUint8(0);
  if (kind === CaptureKind.Frame) {
    const doorsAt = 6 + view.getUint8(5) * 24;
    if (available < doorsAt + 2) return -1;
    const length = doorsAt + 2 + view.getUint16(doorsAt, true) * 2;
    return available < length ? -1 : length;
  }
  if (kind === CaptureKind.Interest) {
    const objectsAt = 8 + view.getUint8(7) * 7;
    if (available < objectsAt + 2) return -1;
    const teamAt = objectsAt + 2 + view.getUint16(objectsAt, true) * 2;
    if (available < teamAt + 1) return -1;
    const length = teamAt + 1 + view.getUint8(teamAt) * 3;
    return available < length ? -1 : length;
  }
  if (kind === CaptureKind.Sent) {
    const length = 9 + view.getUint16(7, true);
    return available < length ? -1 : length;
  }
  throw new Error(`Unbekannter Datensatz ${kind} im Mitschnitt`);
}

/**
 * Liest Datensätze aus Stücken beliebiger Länge (ohne den Kopf der Datei). Ein Datensatz, der
 * über das Ende eines Stücks reicht, wird mit dem nächsten zusammengesetzt.
 */
export function* captureRecords(chunks: Iterable<Uint8Array>): Generator<CaptureRecord> {
  let rest: Uint8Array = new Uint8Array(0);
  for (const chunk of chunks) {
    let bytes = chunk;
    if (rest.byteLength > 0) {
      bytes = new Uint8Array(rest.byteLength + chunk.byteLength);
      bytes.set(rest, 0);
      bytes.set(chunk, rest.byteLength);
    }
    let end = 0;
    for (;;) {
      const length = captureRecordLength(bytes, end);
      if (length < 0) break;
      end += length;
    }
    if (end > 0) yield* readCapture(bytes.subarray(0, end));
    rest = bytes.slice(end);
  }
  if (rest.byteLength > 0) throw new Error('Der Mitschnitt endet mitten in einem Datensatz');
}

/** Wertet einen Mitschnitt aus. chunks: die Datensätze ohne den Kopf der Datei. */
export async function checkCapture(
  chunks: Iterable<Uint8Array>,
  options: CheckOptions,
): Promise<CheckReport> {
  const sampleRate = options.sampleRate ?? 0.01;
  const seed = options.seed ?? 1;
  const maxFindings = options.maxFindings ?? 50;
  const viewRange = options.viewRange ?? 250;
  const useReference = options.reference !== false && sampleRate > 0;
  const sim = useReference ? await SimWorld.create(options.level) : null;
  const reference = sim
    ? new ReferenceVisibility(sim, options.level, options.referenceParams)
    : null;

  const report: CheckReport = {
    ok: false,
    ticks: 0,
    firstTick: 0,
    lastTick: 0,
    viewers: 0,
    packets: 0,
    bytes: 0,
    maxTickBytes: 0,
    interestEntries: 0,
    reasons: ALL_REASONS(),
    records: 0,
    removed: 0,
    objects: 0,
    markers: 0,
    eventHandles: 0,
    ghosts: 0,
    referenceSampled: 0,
    referenceConfirmed: { direct: 0, canonical: 0, dense: 0 },
    referenceEarlier: 0,
    referenceRays: 0,
    scannedBytes: 0,
    hiddenPairs: 0,
    explainedHits: 0,
    coincidences: 0,
    findingCount: { a: 0, b: 0, c: 0, invalid: 0, format: 0 },
    findings: [],
  };
  const find = (check: FindingKind, tick: number, viewer: number, detail: string): void => {
    report.findingCount[check]++;
    if (report.findings.length < maxFindings) report.findings.push({ check, tick, viewer, detail });
  };

  const viewers = new Map<number, ViewerState>();
  const viewerOf = (id: number): ViewerState => {
    let state = viewers.get(id);
    if (!state) {
      state = { entities: new Map(), team: new Set(), objects: new Set(), logged: new Map() };
      viewers.set(id, state);
    }
    return state;
  };
  /** Die letzten Frames, neuester zuerst. */
  const frames: CaptureFrame[] = [];
  const scanner = new PositionScanner();
  const hits: PositionHit[] = [];

  let frame: CaptureFrame | null = null;
  let interests = new Map<number, CaptureInterest>();
  let sents: CaptureSent[] = [];
  let currentTick = -1;

  const finishTick = (): void => {
    if (currentTick < 0) return;
    const tick = currentTick;
    report.ticks++;
    if (report.firstTick === 0) report.firstTick = tick;
    report.lastTick = tick;
    const figures = new Map<number, CaptureFigure>();
    if (frame) {
      for (const figure of frame.figures) figures.set(figure.id, figure);
      frames.unshift(frame);
      if (frames.length > REFERENCE_WINDOW + 1) frames.pop();
    } else if (interests.size > 0 || sents.length > 0) {
      find('format', tick, 0, 'Tick ohne Lage der Figuren (CaptureRecorder.bind fehlt?)');
    }

    // Interest-Protokoll: Gründe zählen, Handles merken, Stichprobe für die Referenz.
    for (const interest of interests.values()) {
      const state = viewerOf(interest.viewer);
      for (const entry of interest.entities) {
        report.interestEntries++;
        report.reasons[entry.reason]++;
        state.logged.set(entry.handle, tick);
        if (entry.reason === 'fallback' || entry.reason === 'workerDown') {
          find(
            'invalid',
            tick,
            interest.viewer,
            `Eintrag mit Grund ${entry.reason} für Figur ${entry.target}: Der Lauf ist ungültig`,
          );
        }
        if (entry.reason !== 'potential' || !reference) continue;
        if (hash(tick, interest.viewer, entry.target, seed) / 0x100000000 >= sampleRate) continue;
        const viewer = figures.get(interest.viewer);
        const target = figures.get(entry.target);
        if (!viewer || !target) {
          find('b', tick, interest.viewer, `Eintrag für Figur ${entry.target} ohne Lage`);
          continue;
        }
        report.referenceSampled++;
        const distance = Math.hypot(viewer.x - target.x, viewer.y - target.y, viewer.z - target.z);
        if (distance > viewRange + 6) {
          find(
            'b',
            tick,
            interest.viewer,
            `Figur ${entry.target} übertragen auf ${distance.toFixed(1)} m, Sichtweite ${viewRange} m`,
          );
          continue;
        }
        let level: ReferenceLevel | null = null;
        let age = 0;
        for (; age < frames.length; age++) {
          const past = frames[age]!;
          const pastViewer = past.figures.find((figure) => figure.id === interest.viewer);
          const pastTarget = past.figures.find((figure) => figure.id === entry.target);
          if (!pastViewer || !pastTarget) continue;
          reference.setClosedDoors(past.closedDoors);
          level = reference.possible(
            pastViewer,
            pastTarget,
            hash(tick, interest.viewer, entry.target, seed + age + 1),
          );
          if (level) break;
        }
        if (level) {
          report.referenceConfirmed[level]++;
          if (age > 0) report.referenceEarlier++;
        } else {
          find(
            'b',
            tick,
            interest.viewer,
            `Figur ${entry.target} übertragen (potential), aber die Referenz findet in ${frames.length} Ticks keine mögliche Sicht ` +
              `(Betrachter ${viewer.x.toFixed(2)}/${viewer.y.toFixed(2)}/${viewer.z.toFixed(2)}, Ziel ${target.x.toFixed(2)}/${target.y.toFixed(2)}/${target.z.toFixed(2)})`,
          );
        }
      }
      for (const member of interest.team) state.logged.set(member.slot, tick);
    }

    // Lage aller Figuren dieses und des vorigen Ticks als Suchziele für (c).
    const targets: PositionTarget[] = [];
    for (const figure of figures.values()) {
      targets.push({ id: figure.id, x: figure.x, y: figure.y, z: figure.z });
    }
    const previous = frames[1];
    if (previous && previous.tick === tick - 1) {
      for (const figure of previous.figures) {
        targets.push({ id: PREVIOUS + figure.id, x: figure.x, y: figure.y, z: figure.z });
      }
    }
    scanner.setTargets(targets);

    const tickBytes = new Map<number, number>();
    for (const sent of sents) {
      report.packets++;
      report.bytes += sent.bytes.byteLength;
      const state = viewerOf(sent.viewer);
      const interest = interests.get(sent.viewer);
      if (!interest) {
        find('a', tick, sent.viewer, 'Paket ohne Interest-Protokoll für diesen Betrachter');
        continue;
      }
      const transmitted = new Set<number>();
      const handles = new Set<number>();
      for (const entry of interest.entities) {
        transmitted.add(entry.target);
        handles.add(entry.handle);
      }
      const slots = new Set<number>();
      for (const member of interest.team) {
        transmitted.add(member.target);
        slots.add(member.slot);
      }

      // (a) mit dem strengen Decoder des Clients
      let message;
      try {
        message = decodeServerMessage(sent.bytes);
      } catch (error) {
        if (!(error instanceof ProtocolError)) throw error;
        find('format', tick, sent.viewer, `Der Decoder lehnt ein Paket ab: ${error.message}`);
        continue;
      }
      if (message.type === 'snapshot') {
        tickBytes.set(sent.viewer, (tickBytes.get(sent.viewer) ?? 0) + sent.bytes.byteLength);
        checkSnapshot(message, tick, sent.viewer, state, interest, handles, slots);
      } else if (message.type === 'events') {
        tickBytes.set(sent.viewer, (tickBytes.get(sent.viewer) ?? 0) + sent.bytes.byteLength);
        checkEvents(message, tick, sent.viewer, state, interest, handles);
      } else if (message.type === 'playerInfo') {
        // Namen gibt es nur für das eigene Team.
        if (!slots.has(message.id) && !(isTeamSlot(message.id) && handles.has(message.id))) {
          find('a', tick, sent.viewer, `Name für Platz ${message.id} ohne Team-Eintrag`);
        }
      }

      // (c) Rohbytes nach der Lage verborgener Figuren durchsuchen
      report.scannedBytes += sent.bytes.byteLength;
      report.hiddenPairs += Math.max(0, figures.size - 1 - transmitted.size);
      hits.length = 0;
      scanner.scan(sent.bytes, hits);
      const fields = hits.length > 0 ? positionFields(message, sent.bytes.byteLength) : null;
      if (hits.length > 0 && !fields) {
        find('format', tick, sent.viewer, 'Die Feldgrenzen passen nicht zur Länge des Pakets');
      }
      const counted = new Set<string>();
      for (const hit of hits) {
        const id = hit.id >= PREVIOUS ? hit.id - PREVIOUS : hit.id;
        if (id === sent.viewer || transmitted.has(id)) continue;
        // Eine stehende Figur trifft mit der Lage dieses und des vorigen Ticks: einmal zählen.
        const key = `${id}:${hit.offset}:${hit.encoding}`;
        if (counted.has(key)) continue;
        counted.add(key);
        if (fields && !fields.has(hit.offset * 2 + (hit.encoding === 'f32' ? 1 : 0))) {
          report.coincidences++;
          continue;
        }
        // Dieselben Bytes stünden auch ohne die verborgene Figur da, wenn der Betrachter selbst
        // oder eine übertragene Figur genau dort steht (z. B. am selben Spawn wie ein Häftling).
        let explained = near(figures.get(sent.viewer), hit);
        if (!explained) {
          for (const other of transmitted) {
            if (near(figures.get(other), hit)) {
              explained = true;
              break;
            }
          }
        }
        if (!explained && previous) {
          for (const figure of previous.figures) {
            if ((figure.id === sent.viewer || transmitted.has(figure.id)) && near(figure, hit)) {
              explained = true;
              break;
            }
          }
        }
        if (explained) {
          report.explainedHits++;
          continue;
        }
        find(
          'c',
          tick,
          sent.viewer,
          `Lage der nicht übertragenen Figur ${id} steht als ${hit.encoding} an Stelle ${hit.offset} ` +
            `(${hit.x.toFixed(2)}/${hit.y.toFixed(2)}/${hit.z.toFixed(2)})`,
        );
      }
    }
    for (const total of tickBytes.values()) {
      if (total > report.maxTickBytes) report.maxTickBytes = total;
    }

    options.onTick?.(tick);
    frame = null;
    interests = new Map();
    sents = [];
  };

  const near = (figure: CaptureFigure | undefined, hit: PositionHit): boolean =>
    figure !== undefined &&
    Math.abs(figure.x - hit.x) <= 0.05 &&
    Math.abs(figure.y - hit.y) <= 0.05 &&
    Math.abs(figure.z - hit.z) <= 0.05;

  const checkSnapshot = (
    message: SnapshotMessage,
    tick: number,
    viewer: number,
    state: ViewerState,
    interest: CaptureInterest,
    handles: Set<number>,
    slots: Set<number>,
  ): void => {
    // Der erste Snapshot einer Verbindung trägt alle eigenen Felder und nur volle Datensätze:
    // Nach einem Reconnect beginnt der Stand des Clients leer.
    if (
      message.selfMask === SELF_FIELD_MASK &&
      message.removed.length === 0 &&
      message.entities.every((record) => (record.mask & EntityField.Full) !== 0)
    ) {
      state.entities.clear();
      state.team.clear();
      state.objects.clear();
    }
    for (const handle of message.removed) {
      report.removed++;
      if (isObjectId(handle)) {
        // Seit M4: Taschen und der Hubschrauber verschwinden über Removed. Der Client muss sie
        // gehalten haben, sonst verriete Removed eine Tasche, die er nie sah.
        if (!state.objects.has(handle)) {
          find('a', tick, viewer, `Removed für Objekt ${handle}, das der Client nicht hält`);
        }
        state.objects.delete(handle);
        continue;
      }
      const held = state.entities.has(handle) || state.team.has(handle);
      if (!held || !state.logged.has(handle)) {
        find('a', tick, viewer, `Removed für ${handle}, das der Client nicht hält`);
      }
      state.entities.delete(handle);
      state.team.delete(handle);
    }
    for (const record of message.entities) {
      report.records++;
      if (!handles.has(record.handle)) {
        find('a', tick, viewer, `Datensatz für Handle ${record.handle} ohne Eintrag`);
      }
      try {
        state.entities.set(
          record.handle,
          applyEntityRecord(state.entities.get(record.handle), record),
        );
      } catch (error) {
        if (!(error instanceof ProtocolError)) throw error;
        find('format', tick, viewer, `Delta ohne Basis für Handle ${record.handle}`);
      }
      state.team.delete(record.handle);
    }
    const objectIds = new Set(interest.objects);
    for (const record of message.objects) {
      report.objects++;
      if (!objectIds.has(record.id)) {
        find('a', tick, viewer, `Objekt ${record.id} gemeldet, ohne in Sicht zu sein`);
      }
      state.objects.add(record.id);
    }
    for (const marker of message.team) {
      report.markers++;
      if (!slots.has(marker.slot)) {
        find('a', tick, viewer, `Team-Marker für Platz ${marker.slot} ohne Eintrag`);
      }
      state.team.add(marker.slot);
    }
    // Nachbilder: Was der Client nach diesem Snapshot hält, obwohl er es nicht mehr bekommt.
    // Das verrät nichts Neues, wird aber gezählt.
    for (const handle of state.entities.keys()) {
      if (!handles.has(handle)) report.ghosts++;
    }
  };

  const checkEvents = (
    message: EventsMessage,
    tick: number,
    viewer: number,
    state: ViewerState,
    interest: CaptureInterest,
    handles: Set<number>,
  ): void => {
    const entity = (id: number, what: string): void => {
      report.eventHandles++;
      if (id === ID_SELF) return;
      if (!handles.has(id)) {
        find('a', tick, viewer, `Ereignis nennt ${what} ${id} ohne Eintrag`);
      } else if (!state.entities.has(id)) {
        find('a', tick, viewer, `Ereignis nennt ${what} ${id}, das der Client nicht hält`);
      }
    };
    for (const event of message.events) {
      switch (event.type) {
        case EventType.Shot:
          entity(event.shooter, 'Schütze');
          break;
        case EventType.Died:
        case EventType.Stunned:
          entity(event.victim, 'Opfer');
          break;
        case EventType.Arrested:
          entity(event.suspect, 'Verdächtiger');
          break;
        case EventType.Contents:
          report.eventHandles++;
          if (!interest.objects.includes(event.object) && !state.objects.has(event.object)) {
            find('a', tick, viewer, `Inhalt für Container ${event.object}, den der Client nie sah`);
          }
          break;
        default:
          break;
      }
    }
  };

  try {
    for (const record of captureRecords(chunks)) {
      if (record.tick !== currentTick) {
        finishTick();
        currentTick = record.tick;
      }
      if (record.kind === CaptureKind.Frame) frame = record;
      else if (record.kind === CaptureKind.Interest) interests.set(record.viewer, record);
      else sents.push(record);
    }
    finishTick();
  } finally {
    if (reference) report.referenceRays = reference.rays;
    sim?.dispose();
  }
  report.viewers = viewers.size;
  const total = Object.values(report.findingCount).reduce((sum, count) => sum + count, 0);
  // Ein leerer Mitschnitt beweist nichts.
  report.ok = total === 0 && report.packets > 0 && report.interestEntries > 0;
  return report;
}

/** Lesbare Zusammenfassung eines Berichts (für die Konsole und docs/M3.md). */
export function formatReport(report: CheckReport): string {
  const reasons = CAPTURE_REASONS.map((reason) => `${reason} ${report.reasons[reason]}`).join(', ');
  const lines = [
    `Ticks ${report.ticks} (${report.firstTick} bis ${report.lastTick}), Betrachter ${report.viewers}, ` +
      `Pakete ${report.packets}, Bytes ${report.bytes}, größter Tick eines Clients ${report.maxTickBytes} Byte`,
    `Interest-Einträge ${report.interestEntries}: ${reasons}`,
    `(a) Datensätze ${report.records}, Removed ${report.removed}, Objekte ${report.objects}, Marker ${report.markers}, ` +
      `IDs in Ereignissen ${report.eventHandles}, Nachbilder ${report.ghosts}: ${report.findingCount.a} Befunde`,
    `(b) Stichprobe ${report.referenceSampled}: direkt ${report.referenceConfirmed.direct}, Blickpunkte ${report.referenceConfirmed.canonical}, ` +
      `Gitter ${report.referenceConfirmed.dense}, davon erst mit früherem Tick ${report.referenceEarlier}, ` +
      `${report.referenceRays} Strahlen: ${report.findingCount.b} Befunde`,
    `(c) ${report.scannedBytes} Bytes durchsucht, ${report.hiddenPairs} Paare aus Paket und verborgener Figur, ` +
      `${report.explainedHits} erklärte Treffer, ${report.coincidences} Zufallsfolgen quer über Feldgrenzen: ` +
      `${report.findingCount.c} Befunde`,
    `Ungültig (fallback, workerDown): ${report.findingCount.invalid}, Formatfehler: ${report.findingCount.format}`,
    report.ok ? 'ERGEBNIS: bestanden' : 'ERGEBNIS: NICHT bestanden',
  ];
  for (const finding of report.findings) {
    lines.push(
      `  [${finding.check}] Tick ${finding.tick}, Betrachter ${finding.viewer}: ${finding.detail}`,
    );
  }
  return lines.join('\n');
}
