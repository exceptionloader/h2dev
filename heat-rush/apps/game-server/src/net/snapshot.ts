import { defaultOutfit } from '@heatrush/content';
import {
  Activity,
  EntityField,
  EntityFlag,
  HELICOPTER_ID,
  HidePhase,
  LEAD_MAX,
  LEAD_MIN,
  LEAD_UNKNOWN,
  MAX_EVENTS_BYTES,
  MAX_SNAPSHOT_BYTES,
  MAX_SNAPSHOT_ENTITIES,
  ObjectKind,
  POS_UNIT,
  PlayerStatus,
  SELF_FIELD_MASK,
  SNAPSHOT_HEADER_BYTES,
  SelfField,
  StateFlag,
  TEAM_MARKER_BYTES,
  TEAM_SLOT_MAX,
  diffSelf,
  emptyCarry,
  emptyExtract,
  emptySelfState,
  encodeServerMessage,
  isTeamSlot,
  objectRecordSize,
  packYaw8,
  quantizeMarker,
  quantizePos,
  selfFieldsSize,
  type EntityRecord,
  type EntityState,
  type ObjectRecord,
  type ObjectState,
  type SelfState,
  type TeamMarker,
} from '@heatrush/protocol';
import type {
  BagObject,
  EntityView,
  InterestSystem,
  ObjectsSystem,
  WorldObject,
} from '../systems/api';
import { isLoopContent, type CameraDef } from '../content/loop.server';
import type { HelicopterView } from '../systems/dispatch';
import type { System } from '../systems/system';
import { sameTeam, type Player } from '../world/player';
import type { World } from '../world/world';
import type { Connection } from './connection';
import {
  FULL_RECORD_BYTES,
  applySent,
  applySentSelf,
  blankEntityRecord,
  blankEntityState,
  copyEntityState,
  diffEntity,
  fullRecord,
  quantizeView,
} from './delta';
import { reserveEventBytes, selectEvents, type OutgoingEvent } from './events';
import { DueQueue, tierInterval } from './priority';

// Mitschnitt und Delta-Kodierung gehören zur Netzschicht: von hier aus erreichbar für Werkzeuge
// und Tests, die den Server über src/index.ts einbinden.
export * from './capture';
export * from './delta';
export * from './priority';

/**
 * Leere Beute und keine Extraction, für jeden Snapshot geteilt: Systeme ersetzen die Objekte in
 * writeSelf und ändern sie nie (diffSelf vergleicht Felder, mergeSelf übernimmt Verweise).
 */
const EMPTY_CARRY = Object.freeze(emptyCarry());
const EMPTY_EXTRACT = Object.freeze(emptyExtract());
/** Eine Figur, die der Client unter einem Handle hält. */
interface HeldEntity {
  handle: number;
  /** Shard-ID der Figur. */
  target: number;
  /** Player.visSlot der Figur: unter diesem Platz steht der Eintrag in ViewerNet.bySlot. */
  slot: number;
  /** Letzter Tick, in dem der Betrachter sie unter diesem Handle bekommen sollte. */
  seen: number;
  /**
   * Letzter Tick, in dem der Stand des Clients stimmte: gesendet oder geprüft und unverändert.
   * Die Ticks seitdem sind der Wert im Prioritäts-Akkumulator.
   */
  synced: number;
  /**
   * Der nächste Datensatz muss voll sein: Die Figur ist neu eingestiegen, wurde versetzt oder
   * kam aus einem Versteck (Prompt 8.4 Regel 3), und der volle Datensatz hat noch nicht gepasst.
   */
  full: boolean;
  /** Was der Client hält, in Leitungs-Einheiten. */
  state: EntityState;
}

/** Ein Team-Marker, wie der Client ihn hält. */
interface SentMarker {
  /** Shard-ID des Teammitglieds. */
  target: number;
  x: number;
  y: number;
  z: number;
  status: PlayerStatus;
  /** Letzter Tick, in dem das Mitglied als Marker in der Liste des Betrachters stand. */
  seen: number;
}

/** Was der Client eines Betrachters gerade hält. Gehört zu genau einer Verbindung. */
interface ViewerNet {
  /** Player.connectionEpoch der Verbindung, für die dieser Stand gilt. */
  epoch: number;
  /** false, bis der erste Snapshot dieser Verbindung raus ist: Er trägt alle eigenen Felder. */
  selfSent: boolean;
  /** Zuletzt gesendeter eigener Zustand, Feld für Feld. */
  self: SelfState;
  /** Tick, in dem das Feld Status zuletzt gesendet wurde: Der Client zählt ab dort selbst herunter. */
  statusTick: number;
  /** Handle oder Team-Platz -> Figur, die der Client darunter hält. */
  entities: Map<number, HeldEntity>;
  /**
   * Dieselben Einträge nach Player.visSlot der Figur: der schnelle Weg im Tick. Ein Platz wird
   * neu vergeben, wenn eine Figur die Welt verlässt, deshalb zählt nur ein Eintrag, dessen
   * Shard-ID und Handle passen.
   */
  bySlot: (HeldEntity | undefined)[];
  /** Shard-ID -> Handle oder Team-Platz, unter dem der Client die Figur kennt. */
  handles: Map<number, number>;
  /** Objekt-ID -> zuletzt gesendeter Zustand. Bleibt für die ganze Verbindung. */
  objects: Map<number, ObjectState>;
  /** Es gibt Objekte in Sicht, deren Datensatz noch nicht gepasst hat. */
  objectsPending: boolean;
  /** Welt-Ziel (Tasche, Hubschrauber), das der Client hält -> zuletzt gesendeter Stand. */
  world: Map<number, number>;
  /** Zahl der Kameras, die der Client schon kennt. */
  cameras: number;
  /** Team-Platz -> Marker, den der Client hält. */
  markers: Map<number, SentMarker>;
  /** Team-Platz -> Shard-ID des Mitglieds, dessen Namen der Client für diesen Platz kennt. */
  named: Map<number, number>;
}

// Konstanten und Tabellen für die Schleifen pro Betrachter und Figur (im Tick tausendfach).
const POS16 = EntityField.Pos16;
const GROUNDED_STATE = StateFlag.Grounded;
const GROUNDED_ENTITY = EntityFlag.Grounded;
const ALIVE = PlayerStatus.Alive;
const NO_ACTIVITY = Activity.None;
// Eigene Bindungen für Funktionen, die pro Paar laufen (Begründung in delta.ts).
const quantize = quantizeView;
const diff = diffEntity;
const full = fullRecord;
const apply = applySent;
const copyState = copyEntityState;
const outfitOf = defaultOutfit;
const FULL_BYTES = FULL_RECORD_BYTES;
const MAX_RECORDS = MAX_SNAPSHOT_ENTITIES;
const LAST_TEAM_SLOT = TEAM_SLOT_MAX;
/** Sende-Intervall pro Stufe (siehe tierInterval). */
const INTERVALS: readonly number[] = [0, 1, 2, 3].map(tierInterval);

/** Platzhalter in HeldEntity.target: Der Client hält unter dem Handle etwas, das weg muss. */
const STALE = -1;
/**
 * Bewegt sich eine Figur zwischen zwei Datensätzen um mehr als so viele Leitungs-Einheiten pro
 * Tick (4 m), wurde sie versetzt. Dann kommt ein voller Datensatz: Der Client zeigt sie sofort
 * am neuen Ort, statt sie durch die Welt gleiten zu lassen.
 */
const JUMP_UNITS_PER_TICK = 4 * POS_UNIT;
/**
 * Höchstens so viele Bytes pro Tick gehen an Objekte, die der Client noch nicht kennt. Wer in
 * ein neues Viertel kommt, sieht auf einen Schlag Dutzende Türen und Container. Ihre Datensätze
 * verteilen sich so auf ein paar Ticks, statt die Figuren aus dem Paket zu drängen.
 */
const NEW_OBJECT_BYTES_PER_TICK = 240;
const OBJECT_UNKNOWN = -1;

/**
 * Baut pro Betrachter und Tick genau ein Snapshot-Paket und höchstens ein Events-Paket
 * (docs/design/M3.md 4.5). Reihenfolge auf der Leitung: Namen neuer Teammitglieder
 * (PlayerInfo), Snapshot, Events. So kennt der Client jedes Handle, das ein Ereignis nennt,
 * bevor das Ereignis ankommt.
 *
 * Jeder Snapshot ist ein Delta gegen das, was dieser Verbindung zuletzt gesendet wurde. Ein
 * Paket entsteht in dieser Reihenfolge, zusammen mit den Ereignissen höchstens 1.000 Byte:
 * 1. Kopf, eigener Zustand (nur geänderte Felder) und alles, was der Client entfernen muss.
 * 2. Neue und wieder übertragene Figuren als volle Datensätze: erzwungene zuerst (Prompt 8.4
 *    Regel 1: Ein Angreifer steht auch im vollsten Paket), dann die übrigen, nahe vor fernen.
 * 3. Türen und Container (Änderungen sofort, Neues in kleinen Portionen) und Team-Marker.
 * 4. Fällige Figuren nach Priorität (net/priority.ts), jeweils nur der Unterschied zum
 *    gesendeten Stand.
 * Was nicht passt, wartet auf den nächsten Tick und wird gezählt (snapshot_deferred_total).
 *
 * Der gesendete Stand hängt nur an dem, was gesendet wurde. Bestätigungen des Clients ändern
 * den Inhalt nie, und es gibt keine Nachricht, die volle Zustände anfordert: Wer seinen Stand
 * verliert, verbindet sich neu.
 */
export class SnapshotWriter {
  /** Clients, die in diesem Tick Ereignisse verloren haben, und wie viele es zusammen waren. */
  private droppedClients = 0;
  private droppedCount = 0;
  private readonly viewers = new WeakMap<Player, ViewerNet>();
  private readonly interest: InterestSystem;
  private readonly objects: ObjectsSystem | undefined;
  private readonly crime: CrimeStates | undefined;
  private readonly loot: BagSource | undefined;
  private readonly dispatch: HelicopterSource | undefined;
  /** Delikt-Ziele: Ihren Zustand führt crime, nicht objects. */
  private readonly crimeIds = new Set<number>();
  /** Kameras des Levels (fest, wie Container) mit ihrer Zelle im PVS. */
  private readonly cameras: { def: CameraDef; cell: number }[] = [];
  /** Systeme, die etwas zum eigenen Zustand und zum Bild einer Figur beitragen (in Tick-Reihenfolge). */
  private readonly selfWriters: System[];
  private readonly entityWriters: System[];
  /** Zustand aller Türen und Container nach dem letzten Abgleich (einmal pro Tick). */
  private readonly objectStates = new Map<number, number>();
  private objectsScannedTick = -1;
  /** Letzter Tick, in dem eine Tür oder ein Container den Zustand gewechselt hat. */
  private objectsChangedTick = -1;
  // Arbeitsfelder, pro Betrachter neu gefüllt: Im Tick wird dafür nichts angelegt.
  private readonly inView = new Set<number>();
  private readonly scratch: EntityView = blankView();
  private readonly state: EntityState = blankEntityState();
  private readonly helds: (HeldEntity | undefined)[] = [];
  private readonly freeHelds: HeldEntity[] = [];
  private readonly records: EntityRecord[] = [];
  private readonly entities: EntityRecord[] = [];
  private readonly removed: number[] = [];
  private readonly fresh = new DueQueue();
  private readonly freshEntry: number[] = [];
  private readonly due = new DueQueue();
  private readonly dueHeld: HeldEntity[] = [];

  constructor(private readonly world: World) {
    this.interest = world.system<InterestSystem>('interest');
    this.objects = world.findSystem<ObjectsSystem>('objects');
    this.crime = world.findSystem<CrimeStates>('crime');
    this.loot = world.findSystem<BagSource>('loot');
    this.dispatch = world.findSystem<HelicopterSource>('dispatch');
    if (isLoopContent(world.content)) {
      for (const def of world.content.cameras) {
        const at = def.position;
        this.cameras.push({ def, cell: world.pvs.cellOf(at[0], at[1], at[2]) });
      }
    }
    this.selfWriters = world.systems.filter((system) => system.writeSelf !== undefined);
    this.entityWriters = world.systems.filter((system) => system.writeEntity !== undefined);
    if (this.objects) {
      for (const object of world.objects.values()) {
        if (object.kind !== 'hideSpot') this.objectStates.set(object.id, OBJECT_UNKNOWN);
        if (object.kind === 'crimeTarget') this.crimeIds.add(object.id);
      }
    }
  }

  /**
   * Sendet Snapshot und Ereignisse dieses Ticks an einen Client. Pausiert die Verbindung
   * (keine Bestätigungen, voller Sendepuffer), gehen auch die Ereignisse nicht raus, und der
   * gesendete Stand bleibt, wie er ist: Der nächste Snapshot holt alles nach.
   */
  send(conn: Connection, viewer: Player, nowMs: number, events: readonly OutgoingEvent[]): void {
    const world = this.world;
    const tick = world.tick;
    const limits = world.limits;
    // Ohne Bestätigungen gibt es keine neuen Snapshots (siehe ackKickTicks für die Trennung).
    // Pausiert wird, wenn etwas unbestätigt ist UND die Bestätigungen stehen geblieben sind.
    // Der bloße Abstand zum bestätigten Tick taugt dafür nicht: Bei hoher, gleichmäßiger Latenz
    // ist er immer groß, und jede Bestätigung gäbe dann nur einen einzigen Snapshot frei. Erst
    // ein sehr großer Abstand pausiert auch bei fortschreitenden Bestätigungen: Die Leitung
    // fließt dann langsamer ab, als der Server sendet, und der Stau wüchse ohne Ende.
    // Die Bestätigungen entscheiden nur, OB gesendet wird, nie, WAS im Paket steht.
    const unackedTicks = viewer.lastSentSnapshotTick - viewer.lastAckedTick;
    if (
      unackedTicks > 0 &&
      (tick - viewer.lastAckProgressTick > limits.ackPauseTicks ||
        unackedTicks > limits.ackMaxLagTicks)
    ) {
      return;
    }
    if (conn.bufferedAmount() > limits.maxSendBufferBytes) return;

    const lead =
      viewer.lastReceivedTick === 0
        ? LEAD_UNKNOWN
        : Math.max(LEAD_MIN, Math.min(LEAD_MAX, viewer.lastReceivedTick - tick));
    // Der Client erfährt jetzt, dass seine Eingaben zu spät kommen, und stellt seine Uhr vor.
    // Sind dabei noch ältere Eingaben unterwegs, landet er kurz zu weit vorn (Schonfrist).
    if (lead !== LEAD_UNKNOWN && lead <= 0) {
      viewer.earlyGraceUntilTick = tick + limits.earlyGraceTicks;
    }

    if (this.objectsScannedTick !== tick) this.scanObjects(tick);
    const net = this.netOf(viewer);
    const view = this.interest.view(viewer);
    const visible = view.entities;
    const count = visible.length;

    // Platz für die Ereignisse zuerst: Snapshot und Events-Paket teilen sich 1.000 Byte.
    let reserved = 0;
    if (events.length > 0) {
      const inView = this.inView;
      inView.clear();
      for (let index = 0; index < count; index++) inView.add(visible[index]!.target.id);
      reserved = reserveEventBytes(viewer, inView, events);
    }

    // 1. Eigener Zustand: nur, was sich gegen den gesendeten Stand geändert hat. Pflicht.
    const self = this.selfOf(viewer);
    const selfMask = net.selfSent
      ? diffSelf(net.self, self, tick - net.statusTick)
      : SELF_FIELD_MASK;
    let room =
      MAX_SNAPSHOT_BYTES - reserved - SNAPSHOT_HEADER_BYTES - selfFieldsSize(selfMask, self);
    let deferred = 0;

    // Was hält der Client schon? Ein Durchgang über die Liste. Danach steht für jeden Eintrag
    // fest, ob er einen vollen Datensatz braucht, und für jedes gehaltene Handle, ob es noch gilt.
    const helds = this.helds;
    const fresh = this.fresh;
    const freshEntry = this.freshEntry;
    fresh.clear();
    let matched = 0;
    let teamEntities = 0;
    const vx = viewer.state.x;
    const vy = viewer.state.y;
    const vz = viewer.state.z;
    for (let index = 0; index < count; index++) {
      const entry = visible[index]!;
      const target = entry.target;
      if (entry.handle <= LAST_TEAM_SLOT) teamEntities |= 1 << entry.handle;
      let held = net.bySlot[target.visSlot];
      if (held !== undefined && held.target === target.id && held.handle === entry.handle) {
        held.seen = tick;
        matched++;
        if (entry.fresh) held.full = true;
      } else {
        held = undefined;
      }
      helds[index] = held;
      if (held !== undefined && !held.full) continue;
      const dx = target.state.x - vx;
      const dy = target.state.y - vy;
      const dz = target.state.z - vz;
      freshEntry[
        fresh.add(entry.reason === 'forced' ? 1 : 0, dx * dx + dy * dy + dz * dz, FULL_BYTES)
      ] = index;
    }

    // Entfernt: alles, was der Client hält und nicht mehr bekommt. Pflicht, sofort, ohne Nachbild.
    const removed = this.removed;
    removed.length = 0;
    if (net.entities.size > matched) {
      for (const held of net.entities.values()) {
        if (held.seen === tick) continue;
        if (removed.length >= MAX_SNAPSHOT_ENTITIES) break;
        removed.push(held.handle);
      }
      for (let index = 0; index < removed.length; index++) {
        const handle = removed[index]!;
        const held = net.entities.get(handle)!;
        net.entities.delete(handle);
        if (net.bySlot[held.slot] === held) net.bySlot[held.slot] = undefined;
        if (net.handles.get(held.target) === handle) net.handles.delete(held.target);
        this.freeHelds.push(held);
      }
    }
    // Dasselbe für Marker: Ein Mitglied, das die Welt verlassen hat, verschwindet auch vom Rand.
    const team = view.team;
    if (net.markers.size > 0) {
      for (let index = 0; index < team.length; index++) {
        const member = team[index]!;
        const marker = net.markers.get(member.slot);
        if (marker !== undefined && marker.target === member.target.id) marker.seen = tick;
      }
      for (const [slot, marker] of net.markers) {
        if (marker.seen === tick) continue;
        // Kommt das Mitglied jetzt als Figur, ersetzt ihr voller Datensatz den Marker im Client.
        if ((teamEntities & (1 << slot)) !== 0) continue;
        net.markers.delete(slot);
        if (removed.length < MAX_SNAPSHOT_ENTITIES && !removed.includes(slot)) removed.push(slot);
      }
    }
    // Taschen und Hubschrauber, die der Betrachter nicht mehr bekommt (aufgehoben, außer Sicht).
    const worldIds = view.worldTargets;
    if (net.world.size > 0) {
      for (const id of net.world.keys()) {
        if (worldIds.includes(id)) continue;
        if (removed.length >= MAX_SNAPSHOT_ENTITIES) break;
        removed.push(id);
        net.world.delete(id);
      }
    }
    if (removed.length > 0) room -= 1 + removed.length * 2;

    // 2. Neue und wieder übertragene Figuren als volle Datensätze, erzwungene vorn, dann nahe
    // vor fernen. Was nicht passt, bleibt "neu" und steht im nächsten Tick wieder hier.
    const entities = this.entities;
    entities.length = 0;
    if (fresh.count > 0) {
      const order = fresh.sorted();
      for (let position = 0; position < fresh.count; position++) {
        const index = freshEntry[order[position]!]!;
        const size = FULL_BYTES + (entities.length === 0 ? 1 : 0);
        if (size > room || entities.length >= MAX_RECORDS) {
          deferred++;
          continue;
        }
        const entry = visible[index]!;
        const target = entry.target;
        let held = helds[index];
        if (!quantize(this.entityOf(viewer, target, this.scratch), entry.tier, this.state)) {
          // Was der Decoder des Clients ablehnen würde (ein Status, den eine Entität nicht haben
          // kann), wird nicht gesendet. Hält er die Figur noch, entfernt sie der nächste Tick.
          if (held !== undefined) this.markStale(net, held);
          continue;
        }
        if (held === undefined) {
          held = this.freeHelds.pop() ?? newHeld();
          held.handle = entry.handle;
          held.target = target.id;
          held.slot = target.visSlot;
          held.seen = tick;
          net.entities.set(entry.handle, held);
          net.bySlot[target.visSlot] = held;
        }
        copyState(this.state, held.state);
        held.synced = tick;
        held.full = false;
        net.handles.set(target.id, entry.handle);
        const record = this.recordAt(entities.length);
        full(entry.handle, held.state, record);
        entities.push(record);
        room -= size;
        if (isTeamSlot(entry.handle)) {
          net.markers.delete(entry.handle);
          this.sendName(conn, viewer, net, entry.handle, target);
        }
      }
    }

    // 3a. Türen und Container: Was sich an einem bekannten Objekt ändert, geht sofort raus (der
    // Client sagt seine Bewegung mit dem Türzustand vorher). Neues kommt, wenn es in Sicht
    // gerät, geprüft alle paar Ticks.
    const slow = limits.fog.slowIntervalTicks;
    const slowTick = tick % slow === viewer.visSlot % slow;
    let objects: ObjectRecord[] = NO_OBJECTS;
    if (
      this.objects !== undefined &&
      view.objects.length > 0 &&
      (net.objectsPending || slowTick || this.objectsChangedTick === tick)
    ) {
      objects = [];
      net.objectsPending = false;
      let newBytes = 0;
      for (let index = 0; index < view.objects.length; index++) {
        const object = view.objects[index]!;
        const state = this.objectStates.get(object.id);
        if (state === undefined || state === OBJECT_UNKNOWN) continue;
        const known = net.objects.get(object.id);
        if (known === state) continue;
        const record = objectRecord(object, state as ObjectState);
        if (record === null) continue;
        const bytes = objectRecordSize(record);
        const size = bytes + (objects.length === 0 ? 1 : 0);
        const fits = size <= room && objects.length < MAX_SNAPSHOT_ENTITIES;
        if (!fits || (known === undefined && newBytes + bytes > NEW_OBJECT_BYTES_PER_TICK)) {
          // Gezählt wird nur, was am Budget scheitert. Die Portionen für Neues sind gewollt.
          if (!fits) deferred++;
          net.objectsPending = true;
          continue;
        }
        if (known === undefined) newBytes += bytes;
        room -= size;
        objects.push(record);
        net.objects.set(object.id, state as ObjectState);
      }
    }

    // 3a'. Kameras: fest im Level und nie entfernt, wie Container. Neue kommen alle paar Ticks,
    // wenn sie laut PVS in Sicht und näher als die Rückfallregel (fog.nearRange) sind.
    if (slowTick && net.cameras < this.cameras.length && !viewer.detached) {
      const pvs = world.pvs;
      const cell = pvs.cellOf(viewer.state.x, viewer.state.y, viewer.state.z);
      const near = limits.fog.nearRange;
      let newBytes = 0;
      for (let index = 0; cell >= 0 && index < this.cameras.length; index++) {
        const camera = this.cameras[index]!;
        const def = camera.def;
        if (camera.cell < 0 || net.objects.has(def.id)) continue;
        const dx = def.position[0] - viewer.state.x;
        const dy = def.position[1] - viewer.state.y;
        const dz = def.position[2] - viewer.state.z;
        if (dx * dx + dy * dy + dz * dz > near * near) continue;
        if (!pvs.canSee(cell, camera.cell)) continue;
        const record = cameraRecord(def);
        const bytes = objectRecordSize(record);
        const size = bytes + (objects.length === 0 ? 1 : 0);
        if (size > room || objects.length >= MAX_SNAPSHOT_ENTITIES) break;
        if (newBytes + bytes > NEW_OBJECT_BYTES_PER_TICK) break;
        if (objects === NO_OBJECTS) objects = [];
        newBytes += bytes;
        room -= size;
        objects.push(record);
        net.objects.set(def.id, 0 as ObjectState);
        net.cameras++;
      }
    }

    // 3c. Taschen und der Hubschrauber (Welt-Ziele): neu sofort, eine Änderung der Tasche (wer sie
    // aufheben darf) sofort, die Bewegung des Hubschraubers alle paar Ticks.
    for (let index = 0; index < worldIds.length; index++) {
      const id = worldIds[index]!;
      const heli = id === HELICOPTER_ID ? (this.dispatch?.helicopter() ?? null) : null;
      const bag = heli === null ? this.loot?.bagOf(id) : undefined;
      if (heli === null && bag === undefined) continue;
      const known = net.world.get(id);
      const signature = heli !== null ? heliSignature(heli) : this.loot!.bagState(viewer, id);
      if (known === signature || (known !== undefined && heli !== null && !slowTick)) continue;
      const record = heli !== null ? heliRecord(heli) : bagRecord(bag!, signature);
      const bytes = objectRecordSize(record);
      const size = bytes + (objects.length === 0 ? 1 : 0);
      if (size > room || objects.length >= MAX_SNAPSHOT_ENTITIES) {
        deferred++;
        continue;
      }
      if (objects === NO_OBJECTS) objects = [];
      room -= size;
      objects.push(record);
      net.world.set(id, signature);
    }

    // 3b. Team-Marker für Mitglieder ohne Sichtkontakt: ein neuer sofort, danach alle paar
    // Ticks und nur, wenn er sich geändert hat.
    let markers: TeamMarker[] = NO_MARKERS;
    for (let index = 0; index < team.length; index++) {
      const member = team[index]!;
      const target = member.target;
      let marker = net.markers.get(member.slot);
      if (marker !== undefined && !slowTick) continue;
      const x = quantizeMarker(target.state.x);
      const y = quantizeMarker(target.state.y);
      const z = quantizeMarker(target.state.z);
      const status = this.selfOf(target).status;
      if (
        marker !== undefined &&
        marker.x === x &&
        marker.y === y &&
        marker.z === z &&
        marker.status === status
      ) {
        continue;
      }
      const size = TEAM_MARKER_BYTES + (markers.length === 0 ? 1 : 0);
      if (size > room) {
        deferred++;
        continue;
      }
      room -= size;
      if (marker === undefined) {
        marker = { target: target.id, x, y, z, status, seen: tick };
        net.markers.set(member.slot, marker);
      } else {
        marker.x = x;
        marker.y = y;
        marker.z = z;
        marker.status = status;
      }
      if (markers === NO_MARKERS) markers = [];
      markers.push({ slot: member.slot, x, y, z, status });
      // Namen gibt es nur für Teammitglieder, einmal pro Verbindung.
      this.sendName(conn, viewer, net, member.slot, target);
    }

    // 4. Figuren, die der Client schon hält: fällig nach Stufe, gesendet wird nur der
    // Unterschied zum gesendeten Stand.
    const due = this.due;
    const dueHeld = this.dueHeld;
    due.clear();
    const base = entities.length;
    for (let index = 0; index < count; index++) {
      const held = helds[index];
      if (held === undefined || held.full) continue;
      const entry = visible[index]!;
      const waited = tick - held.synced;
      const interval = INTERVALS[entry.tier] ?? tierInterval(entry.tier);
      if (waited < interval) continue;
      const target = entry.target;
      if (!quantize(this.entityOf(viewer, target, this.scratch), entry.tier, this.state)) {
        this.markStale(net, held);
        continue;
      }
      const record = this.recordAt(base + due.count);
      let size = diff(held.handle, held.state, this.state, record);
      if (size === 0) {
        // Unverändert: Der Client hat den richtigen Stand, die Wartezeit beginnt neu.
        held.synced = tick;
        continue;
      }
      if ((record.mask & POS16) !== 0) {
        const limit = JUMP_UNITS_PER_TICK * waited;
        if (record.dx * record.dx + record.dy * record.dy + record.dz * record.dz > limit * limit) {
          size = full(held.handle, this.state, record);
        }
      }
      const dx = target.state.x - vx;
      const dy = target.state.y - vy;
      const dz = target.state.z - vz;
      // Priorität wie priorityOf(): gewartete Ticks mal Gewicht der Stufe.
      dueHeld[due.add(waited / interval, dx * dx + dy * dy + dz * dz, size)] = held;
    }
    if (due.count > 0) {
      if (due.totalBytes + (base === 0 ? 1 : 0) <= room && base + due.count <= MAX_RECORDS) {
        // Der Normalfall: Alles Fällige passt.
        for (let position = 0; position < due.count; position++) {
          const record = this.records[base + position]!;
          const held = dueHeld[position]!;
          apply(record, held.state);
          held.synced = tick;
          entities.push(record);
        }
        room -= due.totalBytes + (base === 0 ? 1 : 0);
      } else {
        // Zu viel für ein Paket: das am längsten Überfällige zuerst, bei Gleichstand das
        // Nähere. Der Rest behält seine Wartezeit und steht im nächsten Tick weiter vorn.
        const order = due.sorted();
        for (let position = 0; position < due.count; position++) {
          const slot = order[position]!;
          const size = due.bytesOf(slot) + (entities.length === 0 ? 1 : 0);
          if (size > room || entities.length >= MAX_RECORDS) {
            deferred++;
            continue;
          }
          const record = this.records[base + slot]!;
          const held = dueHeld[slot]!;
          apply(record, held.state);
          held.synced = tick;
          entities.push(record);
          room -= size;
        }
      }
    }

    const snapshot = encodeServerMessage({
      type: 'snapshot',
      tick,
      lead,
      selfMask,
      self,
      removed,
      entities,
      objects,
      team: markers,
    });
    // Erst nach dem Kodieren gilt der eigene Zustand als gesendet.
    applySentSelf(net.self, selfMask, self);
    if (!net.selfSent || (selfMask & SelfField.Status) !== 0) net.statusTick = tick;
    net.selfSent = true;
    conn.send(snapshot);
    world.capture?.sent(tick, viewer, snapshot);
    viewer.recordSnapshotSent(tick, nowMs);
    world.stats.add('snapshot_count');
    world.stats.add('snapshot_bytes', snapshot.byteLength);
    if (deferred > 0) world.stats.add('snapshot_deferred_total', deferred);

    if (events.length === 0) return;
    // Ein Ereignis nennt nur Figuren, die der Client nach diesem Snapshot wirklich hält.
    const selected = selectEvents(
      viewer,
      (id) => net.handles.get(id) ?? 0,
      events,
      Math.min(MAX_EVENTS_BYTES, MAX_SNAPSHOT_BYTES - snapshot.byteLength),
    );
    if (selected.dropped > 0) {
      viewer.droppedEvents += selected.dropped;
      this.droppedClients++;
      this.droppedCount += selected.dropped;
      world.stats.add('events_dropped_total', selected.dropped);
    }
    if (selected.events.length > 0) {
      const packet = encodeServerMessage({ type: 'events', tick, events: selected.events });
      conn.send(packet);
      world.capture?.sent(tick, viewer, packet);
      world.stats.add('events_count', selected.events.length);
      world.stats.add('events_bytes', selected.bytes);
    }
  }

  /**
   * Schließt den Tick ab, nachdem alle Clients bedient sind: höchstens eine Telemetrie-Zeile
   * für alle verworfenen Ereignisse des Ticks. Eine Zeile pro Client wären in einem großen
   * Gefecht 80 pro Tick, und wer ein Gefecht anzettelt, könnte damit das Protokoll fluten. Pro
   * Spieler zählt weiter Player.droppedEvents.
   */
  endTick(): void {
    if (this.droppedClients === 0) return;
    this.world.telemetry.emit({
      type: 'events_dropped',
      tick: this.world.tick,
      clients: this.droppedClients,
      count: this.droppedCount,
    });
    this.droppedClients = 0;
    this.droppedCount = 0;
  }

  /** Eigener Zustand: Grundwerte, dann trägt jedes System seinen Teil ein. */
  selfOf(player: Player): SelfState {
    const out: SelfState = {
      state: player.state,
      health: 0,
      status: PlayerStatus.Alive,
      statusTicks: 0,
      heat: 0,
      slot: player.input.slot,
      ammo: 0,
      reserve: 0,
      burst: 0,
      flags: 0,
      activity: Activity.None,
      activityLeft: 0,
      activityTarget: 0,
      hideSpot: 0,
      hidePhase: HidePhase.None,
      // Seit Protokoll 4: Beute, Extraction und Ladungen. Systeme ersetzen die Objekte.
      carry: EMPTY_CARRY,
      extract: EMPTY_EXTRACT,
      charges: 0,
    };
    for (const system of this.selfWriters) system.writeSelf!(player, out);
    return out;
  }

  /**
   * Was viewer von target sieht: nur, was man der Figur ansieht. Ohne out entsteht ein neues
   * Objekt, sonst wird out gefüllt und zurückgegeben.
   */
  entityOf(viewer: Player, target: Player, out: EntityView = blankView()): EntityView {
    out.x = target.state.x;
    out.y = target.state.y;
    out.z = target.state.z;
    out.yaw = target.yaw;
    out.pitch = target.pitch;
    // StateFlag.JumpHeld wird bewusst nicht durchgereicht: Es hat denselben Wert wie Aiming.
    out.flags = (target.state.flags & GROUNDED_STATE) !== 0 ? GROUNDED_ENTITY : 0;
    out.status = ALIVE;
    out.weapon = 0;
    // Die Seite ist kein Datenfeld: Polizei erkennt man an der Uniform.
    out.outfit = outfitOf(target.side);
    out.loot = 0;
    out.hot = false;
    out.heat = 0;
    out.activity = NO_ACTIVITY;
    out.activityTicks = 0;
    const writers = this.entityWriters;
    for (let index = 0; index < writers.length; index++) {
      writers[index]!.writeEntity!(viewer, target, out);
    }
    // Wer gerade extrahiert, verrät das nur seinem Team (4.11): Fremde sähen sonst, welcher der
    // 6 Punkte aktiv ist.
    if (
      (out.activity as number) === Activity.Extract &&
      viewer !== target &&
      !sameTeam(viewer, target)
    ) {
      out.activity = NO_ACTIVITY;
      out.activityTicks = 0;
    }
    return out;
  }

  /** Der Stand eines Betrachters. Eine neue Verbindung beginnt leer: Ihr Client hält nichts. */
  private netOf(viewer: Player): ViewerNet {
    let net = this.viewers.get(viewer);
    if (!net || net.epoch !== viewer.connectionEpoch) {
      net = {
        epoch: viewer.connectionEpoch,
        selfSent: false,
        self: emptySelfState(),
        statusTick: 0,
        entities: new Map(),
        bySlot: [],
        handles: new Map(),
        objects: new Map(),
        objectsPending: true,
        world: new Map(),
        cameras: 0,
        markers: new Map(),
        named: new Map(),
      };
      this.viewers.set(viewer, net);
    }
    return net;
  }

  /**
   * Gleicht einmal pro Tick den Zustand aller Türen und Container ab. So kostet eine Tür, die
   * schaltet, nicht jeden Betrachter in jedem Tick einen Blick auf alle Objekte in Sicht.
   */
  private scanObjects(tick: number): void {
    this.objectsScannedTick = tick;
    const objects = this.objects;
    if (!objects) return;
    for (const [id, known] of this.objectStates) {
      const state =
        (this.crimeIds.has(id) ? this.crime?.stateOf(id) : objects.stateOf(id)) ?? OBJECT_UNKNOWN;
      if (state === known) continue;
      this.objectStates.set(id, state);
      this.objectsChangedTick = tick;
    }
  }

  /** Der Client hält die Figur noch, sie darf aber so nicht auf die Leitung: weg im nächsten Tick. */
  private markStale(net: ViewerNet, held: HeldEntity): void {
    if (net.handles.get(held.target) === held.handle) net.handles.delete(held.target);
    held.target = STALE;
  }

  /** Datensatz Nummer index aus dem Vorrat. Er wird für jeden Betrachter wiederverwendet. */
  private recordAt(index: number): EntityRecord {
    let record = this.records[index];
    if (record === undefined) {
      record = blankEntityRecord();
      this.records[index] = record;
    }
    return record;
  }

  private sendName(
    conn: Connection,
    viewer: Player,
    net: ViewerNet,
    slot: number,
    target: Player,
  ): void {
    if (net.named.get(slot) === target.id) return;
    net.named.set(slot, target.id);
    const packet = encodeServerMessage({ type: 'playerInfo', id: slot, name: target.name });
    conn.send(packet);
    this.world.capture?.sent(this.world.tick, viewer, packet);
  }
}

const NO_OBJECTS: ObjectRecord[] = [];
const NO_MARKERS: TeamMarker[] = [];
const I16_MIN = -0x8000;
const I16_MAX = 0x7fff;

function newHeld(): HeldEntity {
  return {
    handle: 0,
    target: STALE,
    slot: 0,
    seen: -1,
    synced: -1,
    full: false,
    state: blankEntityState(),
  };
}

function objectRecord(object: WorldObject, state: ObjectState): ObjectRecord | null {
  switch (object.kind) {
    case 'door':
      return { id: object.id, kind: ObjectKind.Door, state };
    case 'container': {
      const y = quantizePos(object.def.position[1]);
      return {
        id: object.id,
        kind: ObjectKind.Container,
        state,
        containerType: object.def.kind,
        x: quantizePos(object.def.position[0]),
        y: Math.max(I16_MIN, Math.min(I16_MAX, y)),
        z: quantizePos(object.def.position[2]),
        yaw: packYaw8(object.def.yaw),
      };
    }
    case 'crimeTarget': {
      const at = object.def.position;
      return {
        id: object.id,
        kind: ObjectKind.CrimeTarget,
        state,
        targetType: object.def.type,
        x: quantizePos(at[0]),
        y: Math.max(I16_MIN, Math.min(I16_MAX, quantizePos(at[1]))),
        z: quantizePos(at[2]),
        yaw: packYaw8(object.def.yaw),
      };
    }
    default:
      // Verstecke haben keinen Datensatz.
      return null;
  }
}

function blankView(): EntityView {
  return {
    x: 0,
    y: 0,
    z: 0,
    yaw: 0,
    pitch: 0,
    flags: 0,
    status: PlayerStatus.Alive,
    weapon: 0,
    outfit: 0,
    loot: 0,
    hot: false,
    heat: 0,
    activity: Activity.None,
    activityTicks: 0,
  };
}

/** Was net von crime braucht: den gepackten Zustand eines Delikt-Ziels (Art 3). */
interface CrimeStates extends System {
  stateOf(id: number): number | undefined;
}

/** Was net von loot braucht, um eine Tasche zu beschreiben (Art 5). */
interface BagSource extends System {
  bagOf(id: number): BagObject | undefined;
  bagState(viewer: Player, id: number): number;
}

/** Was net von dispatch braucht (Art 6). */
interface HelicopterSource extends System {
  helicopter(): HelicopterView | null;
}

/** Ändert sich, sobald der Hubschrauber eine neue Stelle auf der Leitung hat. */
function heliSignature(heli: HelicopterView): number {
  return quantizePos(heli.x) * 0x1000000 + quantizePos(heli.z);
}

function heliRecord(heli: HelicopterView): ObjectRecord {
  return {
    id: heli.id,
    kind: ObjectKind.Helicopter,
    state: 0,
    x: quantizePos(heli.x),
    y: Math.max(I16_MIN, Math.min(I16_MAX, quantizePos(heli.y))),
    z: quantizePos(heli.z),
    yaw: packYaw8(heli.yaw),
  };
}

/** Ohne Inhalt und Wert (4.11): Wer nicht aufheben darf, erfährt nur, dass da etwas liegt. */
function bagRecord(bag: BagObject, state: number): ObjectRecord {
  return {
    id: bag.id,
    kind: ObjectKind.Bag,
    state,
    tier: bag.tier,
    x: quantizePos(bag.position.x),
    y: Math.max(I16_MIN, Math.min(I16_MAX, quantizePos(bag.position.y))),
    z: quantizePos(bag.position.z),
  };
}

function cameraRecord(def: CameraDef): ObjectRecord {
  return {
    id: def.id,
    kind: ObjectKind.Camera,
    state: 0,
    x: quantizePos(def.position[0]),
    y: Math.max(I16_MIN, Math.min(I16_MAX, quantizePos(def.position[1]))),
    z: quantizePos(def.position[2]),
    yaw: packYaw8(def.yaw),
  };
}
