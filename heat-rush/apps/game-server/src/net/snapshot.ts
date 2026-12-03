import { defaultOutfit } from '@heatrush/content';
import {
  Activity,
  EntityField,
  EntityFlag,
  EntityKind,
  HELICOPTER_ID,
  HidePhase,
  LEAD_MAX,
  LEAD_MIN,
  LEAD_UNKNOWN,
  MAX_EVENTS_BYTES,
  MAX_SNAPSHOT_BYTES,
  MAX_SNAPSHOT_ENTITIES,
  NPC_MIN_TIER,
  OUTFIT_COUNT,
  ObjectKind,
  POS_UNIT,
  PlayerStatus,
  SNAPSHOT_HEADER_BYTES,
  SelfField,
  SpikeState,
  StateFlag,
  TEAM_MARKER_BYTES,
  TEAM_SLOT_MAX,
  VEHICLE_SPEED_UNIT,
  VEHICLE_WIRE,
  VehicleField,
  diffSelf,
  emptyCarry,
  emptyDrive,
  emptyExtract,
  emptyPolice,
  emptySeat,
  emptySelfState,
  encodeServerMessage,
  fullSelfMask,
  isSpikeId,
  isTeamSlot,
  isVehicleModel,
  objectRecordSize,
  packLook,
  packPose,
  packVehicleLook,
  packYaw8,
  quantizeMarker,
  quantizePos,
  selfFieldsSize,
  type EntityRecord,
  type EntityState,
  type ObjectRecord,
  type ObjectState,
  type SelfState,
  type Look,
  type TeamMarker,
  type VehicleLook,
  type VehicleRecord,
  type VehicleRecordState,
} from '@heatrush/protocol';
import { dayPhaseAt, forwardSpeedOf, nightQ8 } from '@heatrush/sim';
import type {
  BagObject,
  EntityRef,
  EntityView,
  EnvSystem,
  InterestSystem,
  ObjectsSystem,
  PlanPose,
  PtoolsApi,
  SpikeObject,
  TrafficApi,
  Vehicle,
  VehicleEntity,
  WorldObject,
} from '../systems/api';
import { isLoopContent, type CameraDef } from '../content/loop.server';
import type { HelicopterView } from '../systems/dispatch';
import type { System } from '../systems/system';
import { NPC_CAPACITY, NpcFlag, NpcKind, NpcState } from '../world/npcs';
import { sameTeam, type Player } from '../world/player';
import type { World } from '../world/world';
import type { Connection } from './connection';
import {
  FULL_RECORD_BYTES,
  FULL_VEHICLE_BYTES,
  applySent,
  applySentSelf,
  applySentVehicle,
  blankEntityRecord,
  blankEntityState,
  blankVehicleEntity,
  blankVehicleRecord,
  blankVehicleState,
  copyEntityState,
  copyVehicleState,
  diffEntity,
  diffVehicle,
  fullRecord,
  fullVehicle,
  quantizeVehicle,
  quantizeView,
  yawUnits,
} from './delta';
import { reserveEventBytes, selectEvents, type OutgoingEvent } from './events';
import type { InterestNpcEntry, InterestVehicleEntry } from './interest';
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
// Seit M5: Sitz, Fahrzeugzustand und Polizei-Werkzeuge. Systeme ersetzen die Objekte.
const EMPTY_SEAT = Object.freeze(emptySeat());
const EMPTY_DRIVE = Object.freeze(emptyDrive());
const EMPTY_POLICE = Object.freeze(emptyPolice());
const NO_VEHICLE_ENTRIES: readonly InterestVehicleEntry[] = Object.freeze([]);
const NO_NPC_ENTRIES: readonly InterestNpcEntry[] = Object.freeze([]);

/**
 * Seit M5: ein Fahrzeug oder NPC, den der Client unter einem Handle hält. Ein Passant geht als
 * EntityRecord (kind 3) hinaus, Spielerfahrzeuge und NPC-Fahrzeuge als VehicleRecord.
 */
interface HeldOther {
  handle: number;
  /** OTHER_VEHICLE (id = Vehicle.id) oder OTHER_NPC (id = Index im NpcStore). */
  kind: number;
  id: number;
  /** NpcStore.generation eines NPCs, sonst 0. */
  generation: number;
  /** Passant: Stand in entity, sonst in vehicle. */
  figure: boolean;
  seen: number;
  synced: number;
  full: boolean;
  entity: EntityState;
  vehicle: VehicleRecordState;
}
const OTHER_VEHICLE = 1;
const OTHER_NPC = 2;
// Arten in den Warteschlangen für neue und fällige Datensätze.
const KIND_FIGURE = 0;
const KIND_VEHICLE = 1;
const KIND_NPC = 2;
/** Wie vehicles.ts (4.2: nightQ8 > 64): ab dieser Dunkelheit fahren NPC-Fahrzeuge mit Licht. */
const HEADLIGHT_Q8 = 64;
const NPC_SPEED_MAX = VEHICLE_WIRE.hardSpeed * VEHICLE_SPEED_UNIT;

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
  /** Seit M5: Handle -> Fahrzeug oder NPC, den der Client darunter hält. */
  others: Map<number, HeldOther>;
  /** Vehicle.id eines Spielerfahrzeugs -> Handle beim Client (Sitze, Ereignisse wie Crash). */
  vehicleHandles: Map<number, number>;
  /** Index eines NPCs -> Handle beim Client. */
  npcHandles: Map<number, number>;
}

// Konstanten und Tabellen für die Schleifen pro Betrachter und Figur (im Tick tausendfach).
const POS16 = EntityField.Pos16;
const VPOS16 = VehicleField.Pos16;
const IN_VEHICLE = Activity.InVehicle;
const GROUNDED_STATE = StateFlag.Grounded;
const GROUNDED_ENTITY = EntityFlag.Grounded;
const ALIVE = PlayerStatus.Alive;
const NO_ACTIVITY = Activity.None;
const NO_HIDE = HidePhase.None;
// Eigene Bindungen für Funktionen, die pro Paar laufen (Begründung in delta.ts).
const quantize = quantizeView;
const diff = diffEntity;
const full = fullRecord;
const apply = applySent;
const copyState = copyEntityState;
const outfitOf = defaultOutfit;
// Seit M5 dasselbe für die Fahrzeuge und NPCs: Diese Funktionen laufen pro Betrachter und
// Fahrzeug oder NPC (Lasttest mit Fahrzeugen, docs/OFFEN.md M5-I).
const quantizeCar = quantizeVehicle;
const diffCar = diffVehicle;
const fullCar = fullVehicle;
const copyCar = copyVehicleState;
const applyCar = applySentVehicle;
const speedAlong = forwardSpeedOf;
const toPos = quantizePos;
const toYaw8 = packYaw8;
const toYawUnits = yawUnits;
const toPose = packPose;
const toLook = packLook;
const toCarLook = packVehicleLook;
const validModel = isVehicleModel;
const isTeam = isTeamSlot;
const isSpike = isSpikeId;
const objectSize = objectRecordSize;
const FULL_VEHICLE = FULL_VEHICLE_BYTES;
const PEDESTRIAN = NpcKind.Pedestrian;
const NPC_FLEE = NpcState.Flee;
const NPC_PARKED = NpcFlag.Parked;
const FLEE = Activity.Flee;
const KIND_NPC_ENTITY = EntityKind.Npc;
const SPEED_UNIT = VEHICLE_SPEED_UNIT;
const NPC_TIER_MIN = NPC_MIN_TIER;
const OUTFITS = OUTFIT_COUNT;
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
/** Arbeitsfeld für das Aussehen eines Passanten: nur das Outfit (docs/design/M5.md 2.3). */
const NPC_LOOK: Look = { weapon: 0, outfit: 0, loot: 0, hot: false, heat: 0 };
/** Arbeitsfeld für das Aussehen eines NPC-Fahrzeugs auf dem Plan. */
const NPC_CAR_LOOK: VehicleLook = {
  paint: 0,
  siren: false,
  light: false,
  flat: 0,
  damage: 0,
  tier: NPC_TIER_MIN,
  mine: false,
  seizable: false,
};

/**
 * Baut pro Betrachter und Tick genau ein Snapshot-Paket und höchstens ein Events-Paket
 * (docs/design/M3.md 4.5). Reihenfolge auf der Leitung: Namen neuer Teammitglieder
 * (PlayerInfo), Snapshot, Events. So kennt der Client jedes Handle, das ein Ereignis nennt,
 * bevor das Ereignis ankommt.
 *
 * Jeder Snapshot ist ein Delta gegen das, was dieser Verbindung zuletzt gesendet wurde. Ein
 * Paket entsteht in dieser Reihenfolge, zusammen mit den Ereignissen höchstens 1.000 Byte:
 * 1. Kopf, eigener Zustand (nur geänderte Felder), Platz für das eigene Fahrzeug (seit M5) und
 *    alles, was der Client entfernen muss.
 * 2. Neue und wieder übertragene Figuren und Fahrzeuge als volle Datensätze: erzwungene zuerst
 *    (Prompt 8.4 Regel 1: Ein Angreifer steht auch im vollsten Paket, das Fahrzeug eines
 *    übertragenen Insassen auch), dann die übrigen, nahe vor fernen, zuletzt neue NPCs. Danach
 *    das eigene Fahrzeug im vorab freigehaltenen Platz.
 * 3. Türen und Container (Änderungen sofort, Neues in kleinen Portionen) und Team-Marker.
 * 4. Fällige Figuren, Fahrzeuge und NPCs nach Priorität (net/priority.ts), jeweils nur der
 *    Unterschied zum gesendeten Stand. NPCs haben Stufe 2 oder 3 (10 oder 5 Hz).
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
  /** Kameras des Levels (fest, wie Container) nach ID. Welche ein Betrachter bekommt, sagt interest. */
  private readonly cameraDefs = new Map<number, CameraDef>();
  /** Seit M5: Nagelgurte (Welt-Ziele aus ptools). */
  private readonly ptools: PtoolsApi | undefined;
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
  // Seit M5: Fahrzeuge und NPCs.
  private readonly env: EnvSystem | undefined;
  private readonly traffic: TrafficApi | undefined;
  private readonly vehicleWriters: System[];
  private readonly freshKind: number[] = [];
  private readonly dueKind: number[] = [];
  private readonly dueOther: HeldOther[] = [];
  private readonly vehicleHelds: (HeldOther | undefined)[] = [];
  private readonly npcHelds: (HeldOther | undefined)[] = [];
  private readonly freeOthers: HeldOther[] = [];
  private readonly vehicleView: VehicleEntity = blankVehicleEntity();
  private readonly vehicleState: VehicleRecordState = blankVehicleState();
  private readonly vehicleRecords: VehicleRecord[] = [];
  private readonly vehicles: VehicleRecord[] = [];
  /** Neue Fahrzeuge dieses Pakets: Ihre Sitze kommen nach allen neuen Figuren (finishSeats). */
  private readonly pendingRecords: VehicleRecord[] = [];
  private readonly pendingHelds: HeldOther[] = [];
  private readonly pendingSeats: number[] = [];
  private lightsTick = -1;
  private lights = false;
  private readonly planPose: PlanPose = { x: 0, y: 0, z: 0, yaw: 0, speed: 0 };
  private readonly planSpeed = new Float32Array(NPC_CAPACITY);
  private readonly planSpeedTick = new Int32Array(NPC_CAPACITY).fill(-1);
  /** Arbeitsfeld für den eigenen Zustand in send(): pro Betrachter und Tick kein neues Objekt. */
  private readonly selfScratch: SelfState = emptySelfState();

  constructor(private readonly world: World) {
    this.interest = world.system<InterestSystem>('interest');
    this.objects = world.findSystem<ObjectsSystem>('objects');
    this.crime = world.findSystem<CrimeStates>('crime');
    this.loot = world.findSystem<BagSource>('loot');
    this.dispatch = world.findSystem<HelicopterSource>('dispatch');
    this.env = world.findSystem<EnvSystem>('env');
    this.traffic = world.findSystem<TrafficApi>('traffic');
    this.ptools = world.findSystem<PtoolsApi>('ptools');
    if (isLoopContent(world.content)) {
      for (const def of world.content.cameras) this.cameraDefs.set(def.id, def);
    }
    this.selfWriters = world.systems.filter((system) => system.writeSelf !== undefined);
    this.entityWriters = world.systems.filter((system) => system.writeEntity !== undefined);
    this.vehicleWriters = world.systems.filter((system) => system.writeVehicle !== undefined);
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
    const vehicleEntries = view.vehicles ?? NO_VEHICLE_ENTRIES;
    const npcEntries = view.npcs ?? NO_NPC_ENTRIES;

    // Platz für die Ereignisse zuerst: Snapshot und Events-Paket teilen sich 1.000 Byte.
    let reserved = 0;
    if (events.length > 0) {
      const inView = this.inView;
      inView.clear();
      for (let index = 0; index < count; index++) inView.add(visible[index]!.target.id);
      reserved = reserveEventBytes(viewer, inView, events, (ref) =>
        refInView(ref, vehicleEntries, npcEntries),
      );
    }

    // 1. Eigener Zustand: nur, was sich gegen den gesendeten Stand geändert hat. Pflicht.
    const self = this.fillSelf(viewer, this.selfScratch);
    const selfMask = net.selfSent
      ? diffSelf(net.self, self, tick - net.statusTick)
      : fullSelfMask(self);
    let room =
      MAX_SNAPSHOT_BYTES - reserved - SNAPSHOT_HEADER_BYTES - selfFieldsSize(selfMask, self);
    let deferred = 0;
    // Seit M5: Platz für das eigene Fahrzeug gleich nach dem eigenen Zustand (4.9). Gefüllt wird
    // er nach den neuen Figuren: Dann kennt der Client die Handles der Insassen.
    let own = -1;
    for (let index = 0; index < vehicleEntries.length; index++) {
      if (vehicleEntries[index]!.reason === 'own') {
        own = index;
        break;
      }
    }
    const ownReserve = own >= 0 ? FULL_VEHICLE + 1 : 0;
    room -= ownReserve;
    const vehicles = this.vehicles;
    vehicles.length = 0;
    this.pendingRecords.length = 0;
    this.pendingHelds.length = 0;
    this.pendingSeats.length = 0;

    // Was hält der Client schon? Ein Durchgang über die Liste. Danach steht für jeden Eintrag
    // fest, ob er einen vollen Datensatz braucht, und für jedes gehaltene Handle, ob es noch gilt.
    const helds = this.helds;
    const fresh = this.fresh;
    const freshEntry = this.freshEntry;
    const freshKind = this.freshKind;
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
      const slot = fresh.add(
        entry.reason === 'forced' ? 2 : 1,
        dx * dx + dy * dy + dz * dz,
        FULL_BYTES,
      );
      freshEntry[slot] = index;
      freshKind[slot] = KIND_FIGURE;
    }
    // Seit M5 dasselbe für Fahrzeuge und NPCs. Das Fahrzeug eines übertragenen Insassen und das
    // eines Teammitglieds zählen wie erzwungene Figuren, NPCs kommen nach allen Spielern.
    let matchedOthers = 0;
    const vehicleHelds = this.vehicleHelds;
    for (let index = 0; index < vehicleEntries.length; index++) {
      const entry = vehicleEntries[index]!;
      let held = net.others.get(entry.handle);
      if (held !== undefined && held.kind === OTHER_VEHICLE && held.id === entry.vehicle.id) {
        held.seen = tick;
        matchedOthers++;
        if (entry.fresh) held.full = true;
      } else {
        held = undefined;
      }
      vehicleHelds[index] = held;
      if (index === own || (held !== undefined && !held.full)) continue;
      const at = entry.vehicle.state;
      const dx = at.x - vx;
      const dy = at.y - vy;
      const dz = at.z - vz;
      const forced = entry.reason === 'occupant' || entry.reason === 'team';
      const slot = fresh.add(forced ? 2 : 1, dx * dx + dy * dy + dz * dz, FULL_VEHICLE);
      freshEntry[slot] = index;
      freshKind[slot] = KIND_VEHICLE;
    }
    const npcs = world.npcs;
    const npcHelds = this.npcHelds;
    for (let index = 0; index < npcEntries.length; index++) {
      const entry = npcEntries[index]!;
      const figure = npcs.kind[entry.index] === PEDESTRIAN;
      let held = net.others.get(entry.handle);
      if (
        held !== undefined &&
        held.kind === OTHER_NPC &&
        held.id === entry.index &&
        held.generation === entry.generation &&
        held.figure === figure
      ) {
        held.seen = tick;
        matchedOthers++;
        if (entry.fresh) held.full = true;
      } else {
        held = undefined;
      }
      npcHelds[index] = held;
      if (held !== undefined && !held.full) continue;
      const slot = fresh.add(
        0,
        npcDistanceSq(npcs, entry, vx, vy, vz),
        figure ? FULL_BYTES : FULL_VEHICLE,
      );
      freshEntry[slot] = index;
      freshKind[slot] = KIND_NPC;
    }

    // Entfernt: alles, was der Client hält und nicht mehr bekommt. Pflicht, sofort, ohne Nachbild.
    const removed = this.removed;
    removed.length = 0;
    if (net.entities.size > matched) {
      for (const held of net.entities.values()) {
        if (held.seen === tick) continue;
        if (removed.length >= MAX_RECORDS) break;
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
        if (removed.length < MAX_RECORDS && !removed.includes(slot)) removed.push(slot);
      }
    }
    // Taschen und Hubschrauber, die der Betrachter nicht mehr bekommt (aufgehoben, außer Sicht).
    const worldIds = view.worldTargets;
    if (net.world.size > 0) {
      for (const id of net.world.keys()) {
        if (worldIds.includes(id)) continue;
        if (removed.length >= MAX_RECORDS) break;
        removed.push(id);
        net.world.delete(id);
      }
    }
    // Seit M5: Fahrzeuge und NPCs, die der Betrachter nicht mehr bekommt.
    if (net.others.size > matchedOthers) {
      const first = removed.length;
      for (const held of net.others.values()) {
        if (held.seen === tick) continue;
        if (removed.length >= MAX_RECORDS) break;
        removed.push(held.handle);
      }
      for (let index = first; index < removed.length; index++) {
        this.releaseOther(net, net.others.get(removed[index]!)!);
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
        const slot = order[position]!;
        const index = freshEntry[slot]!;
        const kind = freshKind[slot]!;
        if (kind !== KIND_FIGURE) {
          const used =
            kind === KIND_VEHICLE
              ? this.freshVehicle(net, viewer, vehicleEntries[index]!, vehicleHelds[index], room)
              : this.freshNpc(net, viewer, npcEntries[index]!, npcHelds[index], room);
          if (used < 0) deferred++;
          else room -= used;
          continue;
        }
        const size = FULL_BYTES + (entities.length === 0 ? 1 : 0);
        if (size > room || entities.length >= MAX_RECORDS) {
          deferred++;
          continue;
        }
        const entry = visible[index]!;
        const target = entry.target;
        let held = helds[index];
        if (!this.quantizeFigure(viewer, target, entry.tier)) {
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
        if (isTeam(entry.handle)) {
          net.markers.delete(entry.handle);
          this.sendName(conn, viewer, net, entry.handle, target);
        }
      }
    }

    // Sitze der neuen Fahrzeuge: jetzt kennt der Client alle Insassen, die er bekommt.
    this.finishSeats(net, viewer);
    // Das eigene Fahrzeug im freigehaltenen Platz (4.9: gleich nach dem eigenen Zustand).
    if (own >= 0) {
      room += ownReserve;
      const used = this.ownVehicle(net, viewer, vehicleEntries[own]!, vehicleHelds[own], room);
      if (used < 0) deferred++;
      else room -= used;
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
        const bytes = objectSize(record);
        const size = bytes + (objects.length === 0 ? 1 : 0);
        const fits = size <= room && objects.length < MAX_RECORDS;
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
    // wenn sie laut PVS in Sicht und näher als die Rückfallregel (fog.nearRange) sind. Die Regel
    // rechnet seit M5 interest (InterestView.cameras): So steht sie im Mitschnitt.
    const cameraIds = view.cameras;
    if (cameraIds !== undefined && cameraIds.length > 0 && net.cameras < this.cameraDefs.size) {
      let newBytes = 0;
      for (let index = 0; index < cameraIds.length; index++) {
        const id = cameraIds[index]!;
        if (net.objects.has(id)) continue;
        const def = this.cameraDefs.get(id);
        if (def === undefined) continue;
        const record = cameraRecord(def);
        const bytes = objectSize(record);
        const size = bytes + (objects.length === 0 ? 1 : 0);
        if (size > room || objects.length >= MAX_RECORDS) break;
        if (newBytes + bytes > NEW_OBJECT_BYTES_PER_TICK) break;
        if (objects === NO_OBJECTS) objects = [];
        newBytes += bytes;
        room -= size;
        objects.push(record);
        net.objects.set(def.id, 0 as ObjectState);
        net.cameras++;
      }
    }

    // 3c. Taschen, der Hubschrauber und seit M5 Nagelgurte (Welt-Ziele): neu sofort, eine
    // Änderung der Tasche (wer sie aufheben darf) oder des Gurts (scharf, ausgelöst) sofort, die
    // Bewegung des Hubschraubers alle paar Ticks. Verschwinden geht über Removed (oben).
    for (let index = 0; index < worldIds.length; index++) {
      const id = worldIds[index]!;
      const known = net.world.get(id);
      let record: ObjectRecord;
      let signature: number;
      if (id === HELICOPTER_ID) {
        const heli = this.dispatch?.helicopter() ?? null;
        if (heli === null) continue;
        signature = heliSignature(heli);
        if (known === signature || (known !== undefined && !slowTick)) continue;
        record = heliRecord(heli);
      } else if (isSpike(id)) {
        const strip = this.stripOf(id);
        if (strip === undefined) continue;
        signature = stripSignature(strip);
        if (known === signature) continue;
        record = stripRecord(strip);
      } else {
        const bag = this.loot?.bagOf(id);
        if (bag === undefined) continue;
        signature = this.loot!.bagState(viewer, id);
        if (known === signature) continue;
        record = bagRecord(bag, signature);
      }
      const bytes = objectSize(record);
      const size = bytes + (objects.length === 0 ? 1 : 0);
      if (size > room || objects.length >= MAX_RECORDS) {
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
    const dueKind = this.dueKind;
    const dueOther = this.dueOther;
    due.clear();
    const base = entities.length;
    const vehicleBase = vehicles.length;
    let dueEntities = 0;
    let dueVehicles = 0;
    for (let index = 0; index < count; index++) {
      const held = helds[index];
      if (held === undefined || held.full) continue;
      const entry = visible[index]!;
      const waited = tick - held.synced;
      const interval = INTERVALS[entry.tier] ?? tierInterval(entry.tier);
      if (waited < interval) continue;
      const target = entry.target;
      if (!this.quantizeFigure(viewer, target, entry.tier)) {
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
      const slot = due.add(waited / interval, dx * dx + dy * dy + dz * dz, size);
      dueHeld[slot] = held;
      dueKind[slot] = KIND_FIGURE;
      dueEntities++;
    }
    // Seit M5: fällige Fahrzeuge (das eigene ist schon versorgt) und NPCs.
    for (let index = 0; index < vehicleEntries.length; index++) {
      const held = vehicleHelds[index];
      if (index === own || held === undefined || held.full || held.kind !== OTHER_VEHICLE) continue;
      const entry = vehicleEntries[index]!;
      const waited = tick - held.synced;
      const interval = INTERVALS[entry.tier] ?? tierInterval(entry.tier);
      if (waited < interval) continue;
      if (!this.quantizePlayerVehicle(net, viewer, entry)) {
        this.markOtherStale(net, held);
        continue;
      }
      const record = this.vehicleRecordAt(vehicleBase + due.count);
      const size = this.diffOther(held, waited, record);
      if (size === 0) {
        held.synced = tick;
        continue;
      }
      const at = entry.vehicle.state;
      const dx = at.x - vx;
      const dy = at.y - vy;
      const dz = at.z - vz;
      const slot = due.add(waited / interval, dx * dx + dy * dy + dz * dz, size);
      dueOther[slot] = held;
      dueKind[slot] = KIND_VEHICLE;
      dueVehicles++;
    }
    for (let index = 0; index < npcEntries.length; index++) {
      const held = npcHelds[index];
      if (held === undefined || held.full || held.kind !== OTHER_NPC) continue;
      const entry = npcEntries[index]!;
      const waited = tick - held.synced;
      const interval = INTERVALS[entry.tier] ?? tierInterval(entry.tier);
      if (waited < interval) continue;
      const ok = held.figure
        ? this.quantizeNpcFigure(entry, this.state)
        : this.quantizeNpcCar(viewer, entry, this.vehicleState);
      if (!ok) {
        this.markOtherStale(net, held);
        continue;
      }
      let size: number;
      if (held.figure) {
        const record = this.recordAt(base + due.count);
        size = diff(held.handle, held.entity, this.state, record);
        if (size !== 0 && (record.mask & POS16) !== 0 && isJump(record, waited)) {
          size = full(held.handle, this.state, record);
        }
      } else {
        size = this.diffOther(held, waited, this.vehicleRecordAt(vehicleBase + due.count));
      }
      if (size === 0) {
        held.synced = tick;
        continue;
      }
      const slot = due.add(waited / interval, npcDistanceSq(npcs, entry, vx, vy, vz), size);
      dueOther[slot] = held;
      dueKind[slot] = KIND_NPC;
      if (held.figure) dueEntities++;
      else dueVehicles++;
    }
    if (due.count > 0) {
      const sections =
        (base === 0 && dueEntities > 0 ? 1 : 0) + (vehicleBase === 0 && dueVehicles > 0 ? 1 : 0);
      if (
        due.totalBytes + sections <= room &&
        base + dueEntities <= MAX_RECORDS &&
        vehicleBase + dueVehicles <= MAX_RECORDS
      ) {
        // Der Normalfall: Alles Fällige passt.
        for (let position = 0; position < due.count; position++) {
          this.takeDue(position, base, vehicleBase, tick);
        }
        room -= due.totalBytes + sections;
      } else {
        // Zu viel für ein Paket: das am längsten Überfällige zuerst, bei Gleichstand das
        // Nähere. Der Rest behält seine Wartezeit und steht im nächsten Tick weiter vorn.
        const order = due.sorted();
        for (let position = 0; position < due.count; position++) {
          const slot = order[position]!;
          const kind = dueKind[slot]!;
          const asEntity = kind === KIND_FIGURE || (kind === KIND_NPC && dueOther[slot]!.figure);
          const list: unknown[] = asEntity ? entities : vehicles;
          const size = due.bytesOf(slot) + (list.length === 0 ? 1 : 0);
          if (size > room || list.length >= MAX_RECORDS) {
            deferred++;
            continue;
          }
          this.takeDue(slot, base, vehicleBase, tick);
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
      vehicles,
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
      (ref) =>
        ref.kind === 'vehicle'
          ? (net.vehicleHandles.get(ref.id) ?? 0)
          : ref.kind === 'npc'
            ? (net.npcHandles.get(ref.id) ?? 0)
            : (net.handles.get(ref.id) ?? 0),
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

  /** Eigener Zustand: Grundwerte, dann trägt jedes System seinen Teil ein. Ein neues Objekt. */
  selfOf(player: Player): SelfState {
    return this.fillSelf(player, emptySelfState());
  }

  /**
   * Wie selfOf, aber in out: send() füllt dafür pro Betrachter dasselbe Arbeitsfeld. Gesendet
   * gilt danach nur, was applySentSelf daraus kopiert (die Unterobjekte ersetzen Systeme, sie
   * werden nie verändert).
   */
  private fillSelf(player: Player, out: SelfState): SelfState {
    out.state = player.state;
    out.health = 0;
    out.status = ALIVE;
    out.statusTicks = 0;
    out.heat = 0;
    out.slot = player.input.slot;
    out.ammo = 0;
    out.reserve = 0;
    out.burst = 0;
    out.flags = 0;
    out.activity = NO_ACTIVITY;
    out.activityLeft = 0;
    out.activityTarget = 0;
    out.hideSpot = 0;
    out.hidePhase = NO_HIDE;
    // Seit Protokoll 4: Beute, Extraction und Ladungen. Systeme ersetzen die Objekte.
    out.carry = EMPTY_CARRY;
    out.extract = EMPTY_EXTRACT;
    out.charges = 0;
    out.seat = EMPTY_SEAT;
    out.drive = EMPTY_DRIVE;
    out.police = EMPTY_POLICE;
    const writers = this.selfWriters;
    for (let index = 0; index < writers.length; index++) writers[index]!.writeSelf!(player, out);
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

  /**
   * Was viewer von einem Spielerfahrzeug sieht (seit M5): Grundwerte aus dem Zustand, dann trägt
   * jedes System über writeVehicle seinen Teil ein. seats trägt Shard-IDs, net übersetzt sie.
   */
  vehicleOf(
    viewer: Player,
    vehicle: Vehicle,
    out: VehicleEntity = blankVehicleEntity(),
  ): VehicleEntity {
    const state = vehicle.state;
    out.model = vehicle.def.id;
    out.x = state.x;
    out.y = state.y;
    out.z = state.z;
    out.qx = state.qx;
    out.qy = state.qy;
    out.qz = state.qz;
    out.qw = state.qw;
    out.speed = speedAlong(state);
    out.steer = state.steer;
    out.paint = vehicle.paint;
    out.flat = vehicle.tires;
    out.damage = 0;
    out.light = false;
    // Die Sirene sieht und hört jeder (2.4).
    out.siren = vehicle.siren;
    out.mine = false;
    out.seizable = false;
    out.seats[0] = vehicle.seats[0] ?? 0;
    out.seats[1] = vehicle.seats[1] ?? 0;
    out.seats[2] = vehicle.seats[2] ?? 0;
    out.seats[3] = vehicle.seats[3] ?? 0;
    const writers = this.vehicleWriters;
    for (let index = 0; index < writers.length; index++) {
      writers[index]!.writeVehicle!(viewer, vehicle, out);
    }
    return out;
  }

  /**
   * Rundet das Bild einer Figur in this.state. Seit M5: Wer sitzt, trägt Aktivität 10 mit dem
   * Sitz in left (2.3). Der Client hängt die Figur an den Sitz, Pos-Deltas gibt es dann keine.
   */
  private quantizeFigure(viewer: Player, target: Player, tier: number): boolean {
    if (!quantize(this.entityOf(viewer, target, this.scratch), tier, this.state)) return false;
    const mount = target.mount;
    if (mount !== null) {
      this.state.activity = IN_VEHICLE;
      this.state.left = mount.seat;
    }
    return true;
  }

  /** Spielerfahrzeug in this.vehicleState, die Sitze schon als Handles dieses Betrachters. */
  private quantizePlayerVehicle(
    net: ViewerNet,
    viewer: Player,
    entry: InterestVehicleEntry,
  ): boolean {
    const view = this.vehicleOf(viewer, entry.vehicle, this.vehicleView);
    if (!quantizeCar(view, entry.tier, this.vehicleState)) return false;
    const seats = this.vehicleState.seats;
    for (let seat = 0; seat < 4; seat++) seats[seat] = seatHandle(net, viewer, view.seats[seat]!);
    return true;
  }

  /**
   * Ein neues oder wieder übertragenes Spielerfahrzeug als voller Datensatz. Die Sitze trägt
   * finishSeats nach (ein voller Datensatz bleibt dabei gleich groß). Liefert die Bytes, -1: Es
   * passt nicht mehr ins Paket.
   */
  private freshVehicle(
    net: ViewerNet,
    viewer: Player,
    entry: InterestVehicleEntry,
    held: HeldOther | undefined,
    room: number,
  ): number {
    const vehicles = this.vehicles;
    const size = FULL_VEHICLE + (vehicles.length === 0 ? 1 : 0);
    if (size > room || vehicles.length >= MAX_RECORDS) return -1;
    const vehicle = entry.vehicle;
    const view = this.vehicleOf(viewer, vehicle, this.vehicleView);
    const state = this.vehicleState;
    if (!quantizeCar(view, entry.tier, state)) {
      if (held !== undefined) this.markOtherStale(net, held);
      return 0;
    }
    const tick = this.world.tick;
    const next = this.holdOther(net, held, entry.handle, OTHER_VEHICLE, vehicle.id, 0, false);
    state.seats[0] = 0;
    state.seats[1] = 0;
    state.seats[2] = 0;
    state.seats[3] = 0;
    copyCar(state, next.vehicle);
    next.synced = tick;
    next.full = false;
    const record = this.vehicleRecordAt(vehicles.length);
    fullCar(entry.handle, next.vehicle, record);
    vehicles.push(record);
    this.pendingRecords.push(record);
    this.pendingHelds.push(next);
    this.pendingSeats.push(view.seats[0], view.seats[1], view.seats[2], view.seats[3]);
    return size;
  }

  /** Der Nagelgurt mit dieser ID, solange er liegt. Es sind wenige: Suchen ist billiger als ein Index. */
  private stripOf(id: number): SpikeObject | undefined {
    const strips = this.ptools?.strips();
    if (strips === undefined) return undefined;
    for (let index = 0; index < strips.length; index++) {
      const strip = strips[index]!;
      if (strip.id === id) return strip;
    }
    return undefined;
  }

  /** Sitze der neuen Fahrzeuge dieses Pakets, nachdem alle neuen Figuren entschieden sind. */
  private finishSeats(net: ViewerNet, viewer: Player): void {
    const records = this.pendingRecords;
    for (let index = 0; index < records.length; index++) {
      const record = records[index]!;
      const seats = this.pendingHelds[index]!.vehicle.seats;
      for (let seat = 0; seat < 4; seat++) {
        const handle = seatHandle(net, viewer, this.pendingSeats[index * 4 + seat]!);
        record.seats[seat] = handle;
        seats[seat] = handle;
      }
    }
  }

  /** Das eigene Fahrzeug: in jedem Tick geprüft, voll oder als Unterschied. Bytes oder -1. */
  private ownVehicle(
    net: ViewerNet,
    viewer: Player,
    entry: InterestVehicleEntry,
    held: HeldOther | undefined,
    room: number,
  ): number {
    if (!this.quantizePlayerVehicle(net, viewer, entry)) {
      if (held !== undefined) this.markOtherStale(net, held);
      return 0;
    }
    const tick = this.world.tick;
    const vehicles = this.vehicles;
    const record = this.vehicleRecordAt(vehicles.length);
    let bytes: number;
    if (held === undefined || held.full) {
      bytes = fullCar(entry.handle, this.vehicleState, record);
    } else {
      bytes = this.diffOther(held, tick - held.synced, record);
      if (bytes === 0) {
        held.synced = tick;
        return 0;
      }
    }
    const size = bytes + (vehicles.length === 0 ? 1 : 0);
    if (size > room || vehicles.length >= MAX_RECORDS) return -1;
    const next = this.holdOther(net, held, entry.handle, OTHER_VEHICLE, entry.vehicle.id, 0, false);
    applyCar(record, next.vehicle);
    next.synced = tick;
    next.full = false;
    vehicles.push(record);
    return size;
  }

  /** Ein neuer oder wieder übertragener NPC als voller Datensatz. Bytes oder -1. */
  private freshNpc(
    net: ViewerNet,
    viewer: Player,
    entry: InterestNpcEntry,
    held: HeldOther | undefined,
    room: number,
  ): number {
    const figure = this.world.npcs.kind[entry.index] === PEDESTRIAN;
    const length = figure ? this.entities.length : this.vehicles.length;
    const size = (figure ? FULL_BYTES : FULL_VEHICLE) + (length === 0 ? 1 : 0);
    if (size > room || length >= MAX_RECORDS) return -1;
    const ok = figure
      ? this.quantizeNpcFigure(entry, this.state)
      : this.quantizeNpcCar(viewer, entry, this.vehicleState);
    if (!ok) {
      if (held !== undefined) this.markOtherStale(net, held);
      return 0;
    }
    const next = this.holdOther(
      net,
      held,
      entry.handle,
      OTHER_NPC,
      entry.index,
      entry.generation,
      figure,
    );
    next.synced = this.world.tick;
    next.full = false;
    if (figure) {
      copyState(this.state, next.entity);
      const record = this.recordAt(this.entities.length);
      full(entry.handle, next.entity, record);
      this.entities.push(record);
    } else {
      copyCar(this.vehicleState, next.vehicle);
      const record = this.vehicleRecordAt(this.vehicles.length);
      fullCar(entry.handle, next.vehicle, record);
      this.vehicles.push(record);
    }
    return size;
  }

  /**
   * Ein Passant in Leitungs-Einheiten (kind 3, 2.3): Status 0, nur das Outfit, Stufe 2 oder 3,
   * als Aktivität höchstens "flieht". Ein Schatten zeigt die Plan-Lage und flieht nie (4.4).
   */
  private quantizeNpcFigure(entry: InterestNpcEntry, out: EntityState): boolean {
    const npcs = this.world.npcs;
    const index = entry.index;
    const outfit = npcs.model[index]!;
    if (outfit >= OUTFITS) return false;
    const shadow = entry.shadow;
    NPC_LOOK.outfit = outfit;
    out.kind = KIND_NPC_ENTITY;
    out.x = toPos(shadow ? npcs.planX[index]! : npcs.x[index]!);
    out.y = clampI16(toPos(shadow ? npcs.planY[index]! : npcs.y[index]!));
    out.z = toPos(shadow ? npcs.planZ[index]! : npcs.z[index]!);
    out.yaw = toYaw8(toYawUnits(shadow ? npcs.planYaw[index]! : npcs.yaw[index]!));
    out.pose = toPose(0, GROUNDED_ENTITY, npcTier(entry.tier));
    out.status = ALIVE;
    out.look = toLook(NPC_LOOK);
    out.activity = !shadow && npcs.state[index] === NPC_FLEE ? FLEE : NO_ACTIVITY;
    out.left = 0;
    return true;
  }

  /**
   * Ein NPC-Fahrzeug in Leitungs-Einheiten. Auf dem Plan und als Schatten aus dem NpcStore (der
   * Schatten mit Plan-Lage und Plan-Tempo, sonst verriete das Tempo die Störung), voll simuliert
   * aus dem Fahrzeug. Licht wie ein Spielerfahrzeug mit Fahrer, geparkt ohne.
   */
  private quantizeNpcCar(
    viewer: Player,
    entry: InterestNpcEntry,
    out: VehicleRecordState,
  ): boolean {
    const world = this.world;
    const npcs = world.npcs;
    const index = entry.index;
    const tier = npcTier(entry.tier);
    const lights = this.lightsOn() && (npcs.flags[index]! & NPC_PARKED) === 0;
    const simulated = entry.shadow ? 0 : npcs.vehicle[index]!;
    if (simulated !== 0) {
      const vehicle = world.vehicles.get(simulated);
      if (vehicle !== undefined && vehicle.npc === index) {
        const view = this.vehicleOf(viewer, vehicle, this.vehicleView);
        view.light = lights;
        view.siren = false;
        view.mine = false;
        view.seizable = false;
        if (!quantizeCar(view, tier, out)) return false;
        out.seats[0] = 0;
        out.seats[1] = 0;
        out.seats[2] = 0;
        out.seats[3] = 0;
        return true;
      }
    }
    const model = npcs.model[index]!;
    if (!validModel(model)) return false;
    const shadow = entry.shadow;
    out.model = model;
    out.x = toPos(shadow ? npcs.planX[index]! : npcs.x[index]!);
    out.y = clampI16(toPos(shadow ? npcs.planY[index]! : npcs.y[index]!));
    out.z = toPos(shadow ? npcs.planZ[index]! : npcs.z[index]!);
    out.yaw = toYawUnits(shadow ? npcs.planYaw[index]! : npcs.yaw[index]!);
    out.pitch = 0;
    out.roll = 0;
    const speed = Math.round((shadow ? this.planSpeedOf(index) : npcs.speed[index]!) * SPEED_UNIT);
    out.speed = speed >= -NPC_SPEED_MAX ? (speed <= NPC_SPEED_MAX ? speed : NPC_SPEED_MAX) : 0;
    out.steer = 0;
    NPC_CAR_LOOK.paint = npcs.paint[index]! & 15;
    NPC_CAR_LOOK.light = lights;
    NPC_CAR_LOOK.tier = tier;
    out.look = toCarLook(NPC_CAR_LOOK);
    out.seats[0] = 0;
    out.seats[1] = 0;
    out.seats[2] = 0;
    out.seats[3] = 0;
    return true;
  }

  /** Scheinwerfer an (einmal pro Tick aus Env berechnet). */
  private lightsOn(): boolean {
    const tick = this.world.tick;
    if (this.lightsTick !== tick) {
      this.lightsTick = tick;
      const env = this.env?.current();
      this.lights = env !== undefined && nightQ8(dayPhaseAt(env, tick)) > HEADLIGHT_Q8;
    }
    return this.lights;
  }

  /** Tempo laut Fahrplan, einmal pro Tick und NPC (traffic.planAt ist eine reine Funktion). */
  private planSpeedOf(index: number): number {
    const tick = this.world.tick;
    if (this.planSpeedTick[index] !== tick) {
      this.planSpeedTick[index] = tick;
      const pose = this.planPose;
      this.planSpeed[index] = this.traffic?.planAt(index, tick, pose) === true ? pose.speed : 0;
    }
    return this.planSpeed[index]!;
  }

  /** Unterschied von this.vehicleState zum gehaltenen Stand eines Fahrzeugs (mit Sprung-Regel). */
  private diffOther(held: HeldOther, waited: number, record: VehicleRecord): number {
    let size = diffCar(held.handle, held.vehicle, this.vehicleState, record);
    if (size !== 0 && (record.mask & VPOS16) !== 0 && isJump(record, waited)) {
      size = fullCar(held.handle, this.vehicleState, record);
    }
    return size;
  }

  /** Übernimmt einen fälligen Datensatz ins Paket (Eintrag slot der Warteschlange due). */
  private takeDue(slot: number, base: number, vehicleBase: number, tick: number): void {
    if (this.dueKind[slot] === KIND_FIGURE) {
      const record = this.records[base + slot]!;
      const held = this.dueHeld[slot]!;
      apply(record, held.state);
      held.synced = tick;
      this.entities.push(record);
      return;
    }
    const held = this.dueOther[slot]!;
    held.synced = tick;
    if (held.figure) {
      const record = this.records[base + slot]!;
      apply(record, held.entity);
      this.entities.push(record);
    } else {
      const record = this.vehicleRecords[vehicleBase + slot]!;
      applyCar(record, held.vehicle);
      this.vehicles.push(record);
    }
  }

  /** Neuer Stand für ein Handle, oder der gehaltene. Pflegt die Verweise für Sitze und Ereignisse. */
  private holdOther(
    net: ViewerNet,
    held: HeldOther | undefined,
    handle: number,
    kind: number,
    id: number,
    generation: number,
    figure: boolean,
  ): HeldOther {
    if (held === undefined) {
      const previous = net.others.get(handle);
      if (previous !== undefined) this.releaseOther(net, previous);
      held = this.freeOthers.pop() ?? newOther();
      held.handle = handle;
      held.kind = kind;
      held.id = id;
      held.generation = generation;
      held.figure = figure;
      held.seen = this.world.tick;
      net.others.set(handle, held);
    }
    if (kind === OTHER_VEHICLE) net.vehicleHandles.set(id, handle);
    else net.npcHandles.set(id, handle);
    return held;
  }

  private releaseOther(net: ViewerNet, held: HeldOther): void {
    if (net.others.get(held.handle) === held) net.others.delete(held.handle);
    this.unlinkOther(net, held);
    this.freeOthers.push(held);
  }

  /** Wie markStale: Der Client hält es noch, so darf es nicht auf die Leitung. */
  private markOtherStale(net: ViewerNet, held: HeldOther): void {
    this.unlinkOther(net, held);
    held.id = STALE;
  }

  private unlinkOther(net: ViewerNet, held: HeldOther): void {
    const map = held.kind === OTHER_VEHICLE ? net.vehicleHandles : net.npcHandles;
    if (map.get(held.id) === held.handle) map.delete(held.id);
  }

  private vehicleRecordAt(index: number): VehicleRecord {
    let record = this.vehicleRecords[index];
    if (record === undefined) {
      record = blankVehicleRecord();
      this.vehicleRecords[index] = record;
    }
    return record;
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
        others: new Map(),
        vehicleHandles: new Map(),
        npcHandles: new Map(),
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

function newOther(): HeldOther {
  return {
    handle: 0,
    kind: OTHER_VEHICLE,
    id: STALE,
    generation: 0,
    figure: false,
    seen: -1,
    synced: 0,
    full: true,
    entity: blankEntityState(),
    vehicle: blankVehicleState(),
  };
}

/** Handle eines Insassen beim Betrachter: nur wen er selbst übertragen bekommt (2.4), sonst 0. */
function seatHandle(net: ViewerNet, viewer: Player, id: number): number {
  if (id === 0 || id === viewer.id) return 0;
  return net.handles.get(id) ?? 0;
}

/** Handle eines Fahrzeugs oder NPCs in der Interest-Liste (für die Reserve der Ereignisse). */
function refInView(
  ref: EntityRef,
  vehicles: readonly InterestVehicleEntry[],
  npcs: readonly InterestNpcEntry[],
): number {
  if (ref.kind === 'vehicle') {
    for (const entry of vehicles) if (entry.vehicle.id === ref.id) return entry.handle;
  } else if (ref.kind === 'npc') {
    for (const entry of npcs) if (entry.index === ref.id) return entry.handle;
  }
  return 0;
}

/** Entfernung² eines NPCs zum Betrachter, in der Lage, die er bekommt. */
function npcDistanceSq(
  npcs: World['npcs'],
  entry: InterestNpcEntry,
  vx: number,
  vy: number,
  vz: number,
): number {
  const index = entry.index;
  const dx = (entry.shadow ? npcs.planX[index]! : npcs.x[index]!) - vx;
  const dy = (entry.shadow ? npcs.planY[index]! : npcs.y[index]!) - vy;
  const dz = (entry.shadow ? npcs.planZ[index]! : npcs.z[index]!) - vz;
  return dx * dx + dy * dy + dz * dz;
}

/** Weiter als 4 m pro gewartetem Tick: versetzt, dann geht ein voller Datensatz hinaus. */
function isJump(delta: { dx: number; dy: number; dz: number }, waited: number): boolean {
  const limit = JUMP_UNITS_PER_TICK * waited;
  return delta.dx * delta.dx + delta.dy * delta.dy + delta.dz * delta.dz > limit * limit;
}

/** NPCs gehen nur mit Stufe 2 oder 3 hinaus (Kapitel 9). */
function npcTier(tier: number): number {
  return tier < NPC_TIER_MIN ? NPC_TIER_MIN : tier > 3 ? 3 : tier;
}

function clampI16(value: number): number {
  return value < I16_MIN ? I16_MIN : value > I16_MAX ? I16_MAX : value;
}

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
      const y = toPos(object.def.position[1]);
      return {
        id: object.id,
        kind: ObjectKind.Container,
        state,
        containerType: object.def.kind,
        x: toPos(object.def.position[0]),
        y: Math.max(I16_MIN, Math.min(I16_MAX, y)),
        z: toPos(object.def.position[2]),
        yaw: toYaw8(object.def.yaw),
      };
    }
    case 'crimeTarget': {
      const at = object.def.position;
      return {
        id: object.id,
        kind: ObjectKind.CrimeTarget,
        state,
        targetType: object.def.type,
        x: toPos(at[0]),
        y: Math.max(I16_MIN, Math.min(I16_MAX, toPos(at[1]))),
        z: toPos(at[2]),
        yaw: toYaw8(object.def.yaw),
      };
    }
    case 'garage': {
      // Seit M5: Garagen liegen sichtbar da, wie eine Tür nur aus Zellen mit Sicht.
      const at = object.def.position;
      return {
        id: object.id,
        kind: ObjectKind.Garage,
        state: 0,
        garageType: object.def.type,
        x: toPos(at.x),
        y: Math.max(I16_MIN, Math.min(I16_MAX, toPos(at.y))),
        z: toPos(at.z),
        yaw: toYaw8(object.def.yaw),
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
  return toPos(heli.x) * 0x1000000 + toPos(heli.z);
}

function heliRecord(heli: HelicopterView): ObjectRecord {
  return {
    id: heli.id,
    kind: ObjectKind.Helicopter,
    state: 0,
    x: toPos(heli.x),
    y: Math.max(I16_MIN, Math.min(I16_MAX, toPos(heli.y))),
    z: toPos(heli.z),
    yaw: toYaw8(heli.yaw),
  };
}

/** Ohne Inhalt und Wert (4.11): Wer nicht aufheben darf, erfährt nur, dass da etwas liegt. */
function bagRecord(bag: BagObject, state: number): ObjectRecord {
  return {
    id: bag.id,
    kind: ObjectKind.Bag,
    state,
    tier: bag.tier,
    x: toPos(bag.position.x),
    y: Math.max(I16_MIN, Math.min(I16_MAX, toPos(bag.position.y))),
    z: toPos(bag.position.z),
  };
}

/**
 * Ändert sich, wenn der Gurt scharf oder ausgelöst wird. Die Lage steht mit drin: Eine ID wird
 * nach SPIKE_ID_REUSE_TICKS für einen neuen Gurt vergeben, und ein Client, der Removed verpasst
 * hätte (Pause), bekäme den neuen sonst nicht.
 */
function stripSignature(strip: SpikeObject): number {
  return (toPos(strip.position.x) * 0x1000000 + toPos(strip.position.z)) * 4 + stripState(strip);
}

function stripState(strip: SpikeObject): number {
  return (strip.armed ? SpikeState.Armed : 0) | (strip.triggered ? SpikeState.Triggered : 0);
}

/** Lage, Richtung und Zustand. Nie, wer ihn gelegt hat (SpikeObject.owner bleibt im Server). */
function stripRecord(strip: SpikeObject): ObjectRecord {
  return {
    id: strip.id,
    kind: ObjectKind.SpikeStrip,
    state: stripState(strip),
    x: toPos(strip.position.x),
    y: Math.max(I16_MIN, Math.min(I16_MAX, toPos(strip.position.y))),
    z: toPos(strip.position.z),
    yaw: toYaw8(toYawUnits(strip.yaw)),
  };
}

function cameraRecord(def: CameraDef): ObjectRecord {
  return {
    id: def.id,
    kind: ObjectKind.Camera,
    state: 0,
    x: toPos(def.position[0]),
    y: Math.max(I16_MIN, Math.min(I16_MAX, toPos(def.position[1]))),
    z: toPos(def.position[2]),
    yaw: toYaw8(def.yaw),
  };
}
