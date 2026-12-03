import type { HideSpotDef } from '@heatrush/content';
import {
  HANDLE_MAX,
  HANDLE_MIN,
  HELICOPTER_ID,
  PlayerStatus,
  StateFlag,
  TEAM_SLOT_MAX,
  TEAM_SLOT_MIN,
  isBagId,
  isEntityId,
  isHideSpotId,
  isObjectId,
  isSpikeId,
  isTeamSlot,
  type CharacterState,
} from '@heatrush/protocol';
import {
  CHEST_HEIGHT,
  VEHICLES,
  VIEW_RANGE,
  inSlit,
  inZone,
  weatherRange,
  type Vec3,
  type VehicleModelId,
} from '@heatrush/sim';
import { isLoopContent } from '../content/loop.server';
import type { EntityRef, Vehicle } from '../world/vehicle';
import {
  EMPTY_INTEREST_VIEW,
  type InterestEntry,
  type InterestNpcEntry,
  type InterestReason,
  type InterestTeamEntry,
  type InterestVehicleEntry,
  type InterestView,
} from '../net/interest';
import {
  GUARD_SLOT_BASE,
  NPC_SHADOW_PAIRS,
  NPC_SLOT_BASE,
  PLAYER_VIS_SLOTS,
  VIS_SLOTS,
  VEHICLE_SLOTS,
  VEHICLE_SLOT_BASE,
  VisBit,
  VisFlag,
  WORLD_TARGET_SLOTS,
  WORLD_TARGET_SLOT_BASE,
  type VisFrame,
} from '../visibility/types';
import { NPC_CAPACITY, NpcKind, NpcState } from '../world/npcs';
import { NPC_GONE_Y } from './traffic';
import {
  WorldTargetFlag,
  supportsWorldTargets,
  type WorldTargetWriter,
} from '../visibility/world-targets';
import { sameTeam, type Player } from '../world/player';
import type { World } from '../world/world';
import type {
  BagObject,
  ContainerObject,
  NpcTarget,
  VehicleTarget,
  CrimeTargetObject,
  DoorObject,
  EnvSystem,
  GarageObject,
  HideSystem,
  InteractTarget,
  InterestSystem as InterestApi,
  MovementApi,
  WorldObject,
} from './api';
import type { LeaveReason } from './system';

// Eigene Bindungen für Importe, die pro Paar oder pro NPC gelesen werden: Unter dem Test-Runner
// kostet jeder Zugriff auf einen Import ein Nachschlagen im Modulobjekt (wie in net/delta.ts),
// und der Lasttest mit Fahrzeugen misst sonst das (docs/OFFEN.md, M5-I).
const BIT_POTENTIAL = VisBit.Potential;
const BIT_LOS = VisBit.Los;
const BIT_FALLBACK = VisBit.Fallback;
const PAIRS = NPC_SHADOW_PAIRS;
const PAIR_BASE = NPC_SLOT_BASE;
const VEHICLE_FIRST = VEHICLE_SLOT_BASE;
const VEHICLE_END = VEHICLE_SLOT_BASE + VEHICLE_SLOTS;
const GONE_Y = NPC_GONE_Y;
const CAPACITY = NPC_CAPACITY;
const NPC_PLAN = NpcState.Plan;
const NPC_FREE = NpcKind.Free;
const NPC_PEDESTRIAN = NpcKind.Pedestrian;
const STATUS_ALIVE = PlayerStatus.Alive;
const STATUS_DEAD = PlayerStatus.Dead;
const STATUS_JAILED = PlayerStatus.Jailed;
const teamOf = sameTeam;
const slitHas = inSlit;
const isTeam = isTeamSlot;

/** Was interest von loot braucht, um die ID einer Tasche aufzulösen. */
interface BagSource {
  bagOf?(id: number): BagObject | undefined;
}

/** Ein Welt-Ziel (Tasche, Hubschrauber) mit seinem Zielpunkt. */
interface WorldTarget {
  x: number;
  y: number;
  z: number;
  /** Platz ab WORLD_TARGET_SLOT_BASE in der Sichtbarkeitsberechnung, -1: keiner frei. */
  slot: number;
  /** Am Himmel (Hubschrauber): PVS gilt nicht, gesehen wird vom Kopf und über Deckung. */
  sky: boolean;
  /** Steht in einer beleuchteten Zone: nachts so weit zu sehen wie am Tag. */
  lit: boolean;
  /** Tick, ab dem eine Zeile der Berechnung dieses Ziel kennt (Anmeldung). */
  since: number;
}

/**
 * Ein Nagelgurt liegt flach am Boden, ptools meldet seinen Bodenpunkt. Sein Zielpunkt für die
 * Sichtprüfung liegt so weit darüber (wie die Sichtprüfung beim Legen in ptools): Ein Strahl, der
 * genau auf der Oberfläche des Bodens endet, träfe je nach Rundung den Boden selbst, und der Gurt
 * wäre aus manchen Richtungen nie zu sehen.
 */
const SPIKE_TARGET_LIFT = 0.1;

/**
 * Ein freigegebener Platz wird erst nach so vielen Ticks neu vergeben: Dazwischen steht er in
 * einem Frame leer, und die Berechnung vergisst alles über das alte Ziel (wie VIS_SLOT_REUSE_TICKS
 * für Figuren).
 */
const WORLD_SLOT_REUSE_TICKS = 2;

/**
 * Messschalter „Passanten wie Figuren“ (docs/ENTSCHEIDUNGEN.md M5-2, Entwurf M5 10.2 Frage 2):
 * Ungestörte Passanten bis range Meter vor einem Betrachter bekommen einen Platz in der
 * Sichtbarkeitsberechnung wie eine Figur (alle Zielpunkte, Strahlen), werden nur bei Sichtkontakt
 * übertragen und mit 30 Hz (Stufe 0). Nur für die Messung in fog-load.test.ts: In Produktion ist
 * InterestSystem.pedestrianProbe immer null, und dann ändert sich nichts.
 *
 * Plätze: die freien Slots der Wachleute (M6), danach freie Welt-Ziel-Slots. Ein freigegebener
 * Platz bleibt einen Frame leer (wie WORLD_SLOT_REUSE_TICKS). Übernimmt ein Welt-Ziel einen
 * Platz, fehlt dieser leere Frame: Deshalb nie in Produktion.
 */
export interface PedestrianProbe {
  /** Passanten bis zu dieser Entfernung vom Fußpunkt eines Betrachters, in Metern. */
  readonly range: number;
  /** Gemessene Frames. */
  frames: number;
  /** Belegte Plätze, über alle Frames summiert. */
  slotted: number;
  /** Höchstzahl belegter Plätze in einem Frame. */
  peak: number;
  /** Passanten in Reichweite ohne freien Platz, über alle Frames summiert (dann: Plan-Regel). */
  overflow: number;
  /** Entscheidungen pro Betrachter und Tick bis range: gesehen, nicht gesehen, Plan-Regel. */
  seen: number;
  hidden: number;
  planned: number;
}

/** Neue Messung mit allen Zählern bei null. */
export function createPedestrianProbe(range: number): PedestrianProbe {
  return { range, frames: 0, slotted: 0, peak: 0, overflow: 0, seen: 0, hidden: 0, planned: 0 };
}

/** Reihenfolge der Plätze für die Messung: Wachleute, dann Welt-Ziele. */
const PROBE_ORDER: readonly number[] = [
  ...Array.from({ length: VIS_SLOTS - GUARD_SLOT_BASE }, (_, k) => GUARD_SLOT_BASE + k),
  ...Array.from({ length: WORLD_TARGET_SLOTS }, (_, k) => WORLD_TARGET_SLOT_BASE + k),
];

interface PooledEntry extends InterestEntry {
  /** Letzter Tick, in dem das Ziel diesem Betrachter übertragen wurde (-1 = nie). */
  tick: number;
  /**
   * Letzter Tick, in dem es aus einem eigenen Grund übertragen wurde, also nicht nur im
   * Nachlauf. Ab hier zählt die Frist des Handles: Im Nachlauf ist der Sichtkontakt schon weg.
   */
  seen: number;
  /** Nachlauf: Bis einschließlich dieses Ticks bleibt das Ziel ohne eigenen Grund übertragen. */
  until: number;
  /** Die letzte Übertragung beruhte auf der Rückfallregel (zählt nur beim Eintritt). */
  fallback: boolean;
}

/** Ein Fahrzeug im Vorrat eines Betrachters (seit M5), wie PooledEntry für Figuren. */
/** Lage eines Ziels, die resolve in jedem Tick an Ort und Stelle nachführt. */
interface MutablePoint {
  x: number;
  y: number;
  z: number;
}

interface PooledVehicle extends InterestVehicleEntry {
  tick: number;
  seen: number;
  until: number;
  /** Ziel für resolve: dasselbe Objekt, solange das Handle gilt (interact vergleicht es). */
  target: { readonly kind: 'vehicle'; id: number; vehicle: Vehicle; position: MutablePoint } | null;
}

// Wie ein NPC bei einem Betrachter steht (PooledNpc.mode, Schattenregel 4.4).
/** Auf dem Fahrplan: echte Lage gleich Plan-Lage, nach Entfernung und PVS. */
const MODE_PLAN = 0;
/** Gestört, echte Lage (mit Sichtlinie gesehen). */
const MODE_REAL = 1;
/** Gestört, Plan-Lage für den, der ihn schon hatte und den Plan nicht sieht. */
const MODE_SHADOW = 2;

/** Ein NPC im Vorrat eines Betrachters (seit M5). */
interface PooledNpc extends InterestNpcEntry {
  tick: number;
  seen: number;
  until: number;
  mode: number;
  target: {
    readonly kind: 'npc';
    id: number;
    index: number;
    generation: number;
    position: MutablePoint;
  } | null;
}

/** Zustand einer Figur als Betrachter und als Ziel. Gehört dem System interest. */
export interface InterestState {
  /**
   * Shard-ID des Ziels -> Eintrag mit Handle und dem Tick, in dem er zuletzt galt. Die Einträge
   * werden wiederverwendet: Im Tick entsteht pro Paar kein neues Objekt.
   */
  pool: Map<number, PooledEntry>;
  /** Dieselben Einträge nach Player.visSlot des Ziels: der schnelle Weg im Tick. */
  slots: (PooledEntry | undefined)[];
  /** Handles, die gerade einem Ziel gehören. */
  active: Set<number>;
  /** Abgelegte Handles -> letzter Tick, in dem sie gesendet wurden. Vorerst gesperrt. */
  retired: Map<number, number>;
  /** Shard-ID eines Teammitglieds -> fester Team-Platz. */
  teamSlots: Map<number, number>;
  /** Shard-ID des Ziels -> erzwungen übertragen bis einschließlich dieses Ticks. */
  forced: Map<number, number>;
  /**
   * Objekt-ID -> letzter Tick, in dem das Objekt für den Betrachter auflösbar war. Ein Eintrag
   * heißt zugleich: Diese ID wurde der Figur je gemeldet (siehe wasKnown). Gilt auch für Taschen
   * und den Hubschrauber.
   */
  objectTicks: Map<number, number>;
  /** IDs der Welt-Ziele (Taschen, Hubschrauber), die der Betrachter in diesem Tick bekommt. */
  worldTargets: number[];
  /** Seit M5: IDs der Kameras, die er in diesem Tick neu bekommen darf (InterestView.cameras). */
  cameras: number[];
  /** Welt-Ziel -> letzter Tick mit eigenem Grund (Sichtprüfung). Danach gilt der Nachlauf. */
  worldSeen: Map<number, number>;
  entities: InterestEntry[];
  team: InterestTeamEntry[];
  objects: WorldObject[];
  /** Zahl der Marker dieses Ticks. Die Einträge in team werden wiederverwendet. */
  markerCount: number;
  /** Seit M5: Vehicle.id -> Eintrag, und die Fahrzeuge dieses Ticks (4.9). */
  vehiclePool: Map<number, PooledVehicle>;
  vehicles: InterestVehicleEntry[];
  /** Seit M5: NPC-Index -> Eintrag, und die NPCs dieses Ticks (4.4, 4.9). */
  npcPool: Map<number, PooledNpc>;
  /**
   * Dieselben Einträge nach NPC-Index: Die Schleife pro Betrachter fragt jeden lebenden NPC, ein
   * Feld kostet dort weniger als die Map (Lasttest mit Fahrzeugen, docs/OFFEN.md M5-I).
   */
  npcByIndex: (PooledNpc | undefined)[];
  npcs: InterestNpcEntry[];
  /** Eine neue Verbindung hat die Figur übernommen: Ihr Client hält noch nichts. */
  restart: boolean;
  /** Erster Tick, seit dem die Figur ohne Unterbrechung als Betrachter Entitäten bekommt. */
  seeingSince: number;

  // --- als Ziel ---
  /** Erster Tick, seit dem die Figur ohne Unterbrechung Teil der Welt ist. */
  presentSince: number;
  /** Ticks in Folge ohne gültige Position (0 = gültig). */
  invalidTicks: number;
  /** Tick der letzten Meldung position_invalid: Eine Figur am Rand meldet nicht jeden Tick neu. */
  invalidLogTick: number;
  /** Ergebnis der letzten Prüfung "steckt in Geometrie" (nur alle paar Ticks neu). */
  inGeometry: boolean;
  /** Letzter Ort mit gültiger Zelle und Boden unter den Füßen. */
  lastValid: { known: boolean; x: number; y: number; z: number };
  /** Sichtweite der Figur im letzten update() (für den Wächter: lag es an Nacht oder Nebel?). */
  viewRange: number;
}

declare module '../world/player' {
  interface PlayerComponents {
    interest: InterestState;
  }
}

/** Was interest über den Status einer Figur wissen muss. lifecycle liefert es. */
interface StatusSource {
  statusOf(player: Player): PlayerStatus;
}

/** Eine Tür oder ein Container mit dem, was sich an ihm nie ändert. */
interface ObjectInfo {
  object: DoorObject | ContainerObject | CrimeTargetObject | GarageObject;
  /** Steht in einer beleuchteten Zone: nachts so weit zu sehen wie am Tag. */
  lit: boolean;
}

/** Seit M5: Punkt eines Passanten im Schatten-Paar (Brust) und Mitte eines unbekannten Modells. */
const NPC_PED_CHEST = 1.2;
const NPC_CAR_CENTER = 0.75;

function isVehicleSlot(slot: number): boolean {
  return slot >= VEHICLE_FIRST && slot < VEHICLE_END;
}

/** Ab so vielen abgelegten Handles räumt ein Betrachter die längst freien weg. */
const RETIRED_SWEEP = 256;
/** "Steckt in Geometrie" kostet eine Abfrage der Physik: pro Figur nur jeden sechsten Tick. */
const GEOMETRY_CHECK_TICKS = 6;

// Zustand der Zeile eines Betrachters.
const ROW_OK = 0;
/** Älter als staleTicks: Es gilt die Rückfallregel (bis nearRange sichtbar). */
const ROW_STALE = 1;
/** Älter als workerDownTicks: Die Berechnung ist ausgefallen. */
const ROW_DOWN = 2;

// Wie eine Figur als Ziel in diesem Tick steht (Arbeitsfeld place).
const PLACE_OK = 0;
/** Nicht Teil der Welt (Versteck, Zelle, tot): nie an Fremde. */
const PLACE_AWAY = 1;
/** Ohne gültige Position: an alle im Umkreis. */
const PLACE_INVALID = 2;

/**
 * Wer bekommt wen (docs/design/M3.md 4.4, Prompt 8.2 und 8.4). Besitzt player.comp.interest:
 * Handles pro Betrachter, Team-Plätze, Nachlauf, erzwungene Einträge, die letzte gültige
 * Position und das Ergebnis des Ticks.
 *
 * update() entscheidet pro Betrachter und Ziel in fester Reihenfolge:
 * 1. Betrachter tot, in der Zelle oder sonst nicht Teil der Welt: nur Team-Marker.
 * 2. Ziel nicht Teil der Welt (detached, Zelle): nie. Das Team bekommt weiter den Marker.
 * 3. Team: immer. Als Entität auf festem Platz, wenn eine der Regeln 4 bis 7 greift, sonst als
 *    Marker.
 * 4. Erzwungen (force): übertragen.
 * 5. Ziel ohne gültige Position: an alle im Umkreis von invalidRange.
 * 6. Laut Zeile des Betrachters möglich (Potential): übertragen. Ist die Zeile zu alt, gilt die
 *    Rückfallregel, ist die Berechnung ausgefallen, gilt "sichtbar" bis workerDownRange.
 * 7. Sonst noch lingerTicks lang (Nachlauf), solange die Übertragung nicht unterbrochen war.
 *
 * Hier wird kein Strahl gerechnet: Sichtlinien kommen fertig aus world.visibility. Fehler heißen
 * immer "sichtbar", nie "unsichtbar" (Prompt 8.4 Regel 2).
 *
 * Seit M5 (docs/design/M5.md 4.4, 4.9) dazu Fahrzeuge und NPCs, mit Handles aus demselben Vorrat:
 * - Das eigene Fahrzeug immer. Ein Fahrzeug, dessen Insasse übertragen wird, wird erzwungen,
 *   das eines Teammitglieds immer. Sonst wie eine Figur: Zeile, Nachlauf, Stufe 0 bis 150 m.
 * - NPC auf dem Plan: Entfernung bis min(Sichtweite, 200 m) und PVS, ohne Strahl.
 * - Gestörter NPC (Schattenregel): Wer die echte Lage sieht, bekommt sie. Wer ihn schon hatte
 *   und die Plan-Lage nicht sieht, bekommt weiter die Plan-Lage. Wer die Plan-Lage sieht und die
 *   echte nicht, bekommt Removed. Wer neu dazukommt, bekommt nur die echte Lage mit Sichtlinie.
 */
export class InterestSystem implements InterestApi, WorldTargetWriter {
  readonly name = 'interest';
  private world!: World;
  private life: StatusSource | undefined;
  private env: EnvSystem | undefined;
  private hide: HideSystem | undefined;
  private movement: MovementApi | undefined;
  /** Türen und Container nach Objekt-ID. Verstecke haben keinen Datensatz. */
  private readonly records = new Map<number, ObjectInfo>();
  /** Welt-Ziele (M4) nach Objekt-ID. */
  private readonly worldTargets = new Map<number, WorldTarget>();
  /** Kameras des Levels (fest, M4 4.4) mit ihrer Zelle im PVS. */
  private readonly cameraList: { id: number; x: number; y: number; z: number; cell: number }[] = [];
  /** Die Sichtbarkeitsberechnung prüft Welt-Ziele per Strahl (sonst PVS bis 30 m). */
  private worldSlots = false;
  private readonly slotUsed = new Uint8Array(WORLD_TARGET_SLOTS);
  /** Ab diesem Tick ist ein freigegebener Platz wieder zu haben. */
  private readonly slotFreeAt = new Int32Array(WORLD_TARGET_SLOTS);
  /** Sichtweite von Objekten in diesem Tick (computeRanges). */
  private litRange = 0;
  private unlitRange = 0;
  private bags: BagSource | undefined;
  /** Ziele, die alle Beobachter im nächsten update() neu als vollen Datensatz bekommen. */
  private readonly refreshed = new Set<number>();
  /** Tick des letzten update(): Nur Einträge mit diesem Tick gelten als übertragen. */
  private updatedTick = -1;
  /** Bis zu diesem Tick gilt ein gemeldeter Ausfall der Berechnung als derselbe Ausfall. */
  private downUntil = -1;
  /** Seit M5: Fahrzeuge, die alle Beobachter im nächsten update() neu als vollen Datensatz bekommen. */
  private readonly refreshedVehicles = new Set<number>();
  /** Vehicle.id -> Slot und Tick, ab dem die Zeilen ihn für dieses Fahrzeug kennen. */
  private readonly vehicleSlots = new Map<number, { slot: number; since: number }>();
  /** Spielerfahrzeuge dieses Ticks (ohne voll simulierte NPC-Fahrzeuge, die sind NPCs). */
  private readonly vehicleList: Vehicle[] = [];
  /**
   * Pro Fahrzeug dieses Ticks (Index wie vehicleList): ab welchem Tick die Zeilen seinen Slot
   * kennen, und seine Insassen als Figuren (4 Plätze pro Fahrzeug, undefined: leer). Einmal pro
   * Tick statt einmal pro Betrachter nachgeschlagen.
   */
  private vehicleSince = new Int32Array(64);
  private readonly vehicleRiders: (Player | undefined)[] = [];
  /** Schatten-Paare im Frame: NPC, Generation und der Tick, ab dem die Zeilen das Paar kennen. */
  private readonly pairNpc = new Int32Array(PAIRS).fill(-1);
  private readonly pairGen = new Uint16Array(PAIRS);
  private readonly pairSince = new Int32Array(PAIRS);
  private readonly pairUsed = new Uint8Array(PAIRS);
  /** Messschalter „Passanten wie Figuren“ (PedestrianProbe). null: aus, wie in Produktion. */
  pedestrianProbe: PedestrianProbe | null = null;
  // Zustand der Messung: Platz pro NPC, NPC und Generation pro Platz, ab welchem Tick die
  // Zeilen den Platz kennen und ab wann ein freigegebener Platz wieder zu haben ist.
  private probeSlotOf: Int16Array | null = null;
  private readonly probeNpc = new Int32Array(VIS_SLOTS).fill(-1);
  private readonly probeGen = new Uint16Array(VIS_SLOTS);
  private readonly probeSince = new Int32Array(VIS_SLOTS);
  private readonly probeFreeAt = new Int32Array(VIS_SLOTS);
  /** Lebende NPCs dieses Ticks mit Sichtweite und PVS-Zelle von echter Lage und Plan-Lage. */
  private readonly npcList = new Int32Array(CAPACITY);
  private npcLive = 0;
  private readonly npcRange = new Float32Array(CAPACITY);
  private readonly npcCell = new Int32Array(CAPACITY);
  private readonly planCell = new Int32Array(CAPACITY);
  // Dieselben NPCs dicht hintereinander (Index k wie npcList): Lage, Quadrat der Sichtweite und
  // ob er ungestört ist. Die Schleife pro Betrachter verwirft damit ferne NPCs ohne Eintrag.
  private readonly liveX = new Float64Array(CAPACITY);
  private readonly liveY = new Float64Array(CAPACITY);
  private readonly liveZ = new Float64Array(CAPACITY);
  private readonly liveRangeSq = new Float64Array(CAPACITY);
  private readonly liveQuiet = new Uint8Array(CAPACITY);
  /** Wiederverwendet: env.viewRange liest den Verweis nur während des Aufrufs. */
  private readonly ref: { kind: 'vehicle' | 'npc'; id: number } = { kind: 'npc', id: 0 };
  /** Veränderlicher Punkt für inSlit. */
  private readonly point = { x: 0, y: 0, z: 0 };
  // Blickpunkt des Betrachters in collectNpcs, gelesen von npcReachable.
  private fromX = 0;
  private fromY = 0;
  private fromZ = 0;
  private fromCell = -1;
  private fromSpot: HideSpotDef | undefined = undefined;
  // Arbeitsfelder für update(): alle Figuren mit Status und Lage. Im Tick wird nichts angelegt.
  private readonly targets: Player[] = [];
  private readonly status: PlayerStatus[] = [];
  private readonly place: number[] = [];
  private readonly px: number[] = [];
  private readonly py: number[] = [];
  private readonly pz: number[] = [];

  init(world: World): void {
    this.world = world;
    this.life = world.findSystem<StatusSource & { name: string }>('lifecycle');
    this.env = world.findSystem<EnvSystem>('env');
    this.hide = world.findSystem<HideSystem>('hide');
    this.movement = world.findSystem<MovementApi>('movement');
    this.bags = world.findSystem<BagSource & { name: string }>('loot');
    if (supportsWorldTargets(world.visibility)) {
      world.visibility.setWorldTargetWriter(this);
      this.worldSlots = true;
    }
    if (isLoopContent(world.content)) {
      for (const def of world.content.cameras) {
        const [x, y, z] = def.position;
        this.cameraList.push({ id: def.id, x, y, z, cell: world.pvs.cellOf(x, y, z) });
      }
    }
    const zones = world.level.lightZones ?? [];
    for (const object of world.objects.values()) {
      if (object.kind === 'hideSpot') continue;
      this.records.set(object.id, {
        object,
        lit: zones.some((zone) => inZone(zone, object.position)),
      });
    }
  }

  onJoin(player: Player, resumed: boolean): void {
    if (!resumed) {
      player.comp.interest = {
        pool: new Map(),
        slots: [],
        active: new Set(),
        retired: new Map(),
        teamSlots: new Map(),
        forced: new Map(),
        objectTicks: new Map(),
        worldTargets: [],
        cameras: [],
        worldSeen: new Map(),
        entities: [],
        team: [],
        objects: [],
        markerCount: 0,
        vehiclePool: new Map(),
        vehicles: [],
        npcPool: new Map(),
        npcByIndex: [],
        npcs: [],
        restart: true,
        seeingSince: -1,
        presentSince: -1,
        invalidTicks: 0,
        invalidLogTick: Number.NEGATIVE_INFINITY,
        inGeometry: false,
        lastValid: { known: false, x: 0, y: 0, z: 0 },
        viewRange: Number.NaN,
      };
    }
    // Reconnect: Die neue Verbindung hält noch nichts, sie bekommt alles als vollen Datensatz.
    // Die anderen sehen die Figur weiter, bekommen sie aber ebenfalls neu (Prompt 8.4 Regel 3).
    player.comp.interest.restart = true;
    this.refreshed.add(player.id);
  }

  onLeave(player: Player, _reason: LeaveReason): void {
    this.refreshed.delete(player.id);
    for (const other of this.world.players.values()) {
      const state = other.comp.interest;
      state.forced.delete(player.id);
      // Der Team-Platz wird frei: Wer die Welt verlassen hat, kommt als neue Figur wieder.
      state.teamSlots.delete(player.id);
      const entry = state.pool.get(player.id);
      if (!entry) continue;
      state.pool.delete(player.id);
      // Der Platz in der Sichtbarkeitsberechnung wird neu vergeben: nichts Altes stehen lassen.
      if (state.slots[player.visSlot] === entry) state.slots[player.visSlot] = undefined;
      // Das Handle bleibt gesperrt, zeigt aber auf niemanden mehr.
      if (!isTeam(entry.handle)) this.retire(state, entry);
    }
  }

  /** Neu eingestiegen: Jeder Beobachter bekommt die Figur komplett neu (Prompt 8.4 Regel 3). */
  onRespawn(player: Player): void {
    this.refreshed.add(player.id);
    const state = player.comp.interest;
    state.invalidTicks = 0;
    state.inGeometry = false;
    // Die alte Stelle ist nicht mehr "die letzte gültige": Dorthin setzt niemand mehr zurück.
    state.lastValid.known = false;
  }

  update(tick: number): void {
    const world = this.world;
    const fog = world.limits.fog;
    const stats = world.stats;
    const tier0Sq = fog.tier0Range * fog.tier0Range;
    const nearSq = fog.nearRange * fog.nearRange;
    const invalidSq = fog.invalidRange * fog.invalidRange;
    const seen = BIT_POTENTIAL | BIT_LOS;
    this.updatedTick = tick;

    // Durchgang 1: jede Figur als Ziel. Status, Lage, Sichtweite, gültige Position.
    const targets = this.targets;
    const status = this.status;
    const place = this.place;
    const px = this.px;
    const py = this.py;
    const pz = this.pz;
    let count = 0;
    for (const target of world.players.values()) {
      const state = target.comp.interest;
      const life = this.life ? this.life.statusOf(target) : STATUS_ALIVE;
      const index = count++;
      targets[index] = target;
      status[index] = life;
      state.viewRange = this.env ? this.env.viewRange(target) : Number.POSITIVE_INFINITY;
      // Wer in der Zelle sitzt, wird nie übertragen: Sein Status wäre auf der Leitung ungültig.
      // lifecycle nimmt ihn dafür aus der Welt (detached), dies hier ist das Netz darunter.
      if (target.detached || life === STATUS_JAILED) {
        place[index] = PLACE_AWAY;
        state.presentSince = -1;
        state.invalidTicks = 0;
        state.inGeometry = false;
      } else {
        if (state.presentSince < 0) state.presentSince = tick;
        place[index] = this.checkPosition(target, state, tick) ? PLACE_INVALID : PLACE_OK;
      }
      // Erst jetzt lesen: Ein Zurücksetzen oben hat die Figur schon versetzt.
      px[index] = target.state.x;
      py[index] = target.state.y;
      pz[index] = target.state.z;
    }
    // Die Felder behalten ihre Größe, solange die Spielerzahl nicht sinkt: Im Tick wächst nichts.
    if (targets.length !== count) {
      targets.length = count;
      status.length = count;
      place.length = count;
      px.length = count;
      py.length = count;
      pz.length = count;
    }
    // Erst nach dem ersten Durchgang: Ein Zurücksetzen dort meldet die Figur noch für diesen Tick.
    const refreshing = this.refreshed.size > 0;
    // Seit M5: Fahrzeuge und NPCs dieses Ticks, einmal für alle Betrachter.
    this.prepareVehicles(tick);
    this.prepareNpcs();

    // Durchgang 2: jede Figur als Betrachter.
    let down = false;
    let downSlot = -1;
    let downAge = 0;
    for (let v = 0; v < count; v++) {
      const viewer = targets[v]!;
      const state = viewer.comp.interest;
      state.markerCount = 0;
      // Ohne Verbindung bekommt niemand etwas.
      if (!viewer.connected) {
        state.seeingSince = -1;
        this.finish(state, 0, 0);
        continue;
      }
      const alone = viewer.party === 0;
      const forcing = state.forced.size > 0;
      const spot = viewer.detached ? this.spotOf(viewer) : undefined;
      // Regel 1: Tote und Häftlinge bekommen nur, was ihr Team ohnehin sieht (Prompt 8.2
      // "Globale Kanäle"). Dasselbe gilt für jede Figur, die nicht Teil der Welt ist und in
      // keinem Versteck mit Sehschlitz sitzt.
      const sees =
        status[v] !== STATUS_DEAD &&
        status[v] !== STATUS_JAILED &&
        (!viewer.detached || spot !== undefined);
      if (!sees) {
        state.seeingSince = -1;
        if (!alone) {
          for (let t = 0; t < count; t++) {
            const target = targets[t]!;
            if (t === v || !teamOf(viewer, target)) continue;
            const slot = this.teamSlot(state, target);
            if (slot !== 0) this.pushMarker(state, target, slot);
          }
        }
        if (forcing) this.expireForced(state, tick);
        this.finish(state, 0, 0);
        state.worldTargets.length = 0;
        state.cameras.length = 0;
        continue;
      }
      if (state.seeingSince < 0) state.seeingSince = tick;
      const restart = state.restart;
      state.restart = false;

      const row = world.visibility.row(viewer.visSlot);
      const bits = row.state;
      const age = tick - row.tick;
      const rowState =
        age > fog.workerDownTicks ? ROW_DOWN : age > fog.staleTicks ? ROW_STALE : ROW_OK;
      if (rowState === ROW_DOWN && !down) {
        down = true;
        downSlot = viewer.visSlot;
        downAge = age;
      }
      // Pop-in zählt nur, wenn beide schon eine Weile da sind: Ein Einstieg ist kein Pop-in.
      const settled = tick - state.seeingSince > fog.staleTicks;
      const slots = state.slots;
      const entities = state.entities;
      const vx = px[v]!;
      const vy = py[v]!;
      const vz = pz[v]!;
      let sent = 0;

      for (let t = 0; t < count; t++) {
        if (t === v) continue;
        const target = targets[t]!;
        const targetSlot = target.visSlot;
        const team = !alone && teamOf(viewer, target) ? this.teamSlot(state, target) : 0;
        let entry = slots[targetSlot];
        if (entry !== undefined && entry.target !== target) entry = state.pool.get(target.id);
        const dx = px[t]! - vx;
        const dy = py[t]! - vy;
        const dz = pz[t]! - vz;
        const distSq = dx * dx + dy * dy + dz * dz;

        // Regeln 2 und 4 bis 7: Gibt es einen Grund, das Ziel als Entität zu übertragen?
        let cause: InterestReason | null = null;
        let los = false;
        const where = place[t]!;
        if (where !== PLACE_AWAY) {
          if (forcing && (state.forced.get(target.id) ?? -1) >= tick) {
            cause = 'forced';
          } else if (where === PLACE_INVALID && dx * dx + dz * dz <= invalidSq) {
            // Waagerecht gemessen: Wer unter die Karte fällt, entkommt dem Umkreis nicht.
            cause = 'invalid';
          } else if (rowState === ROW_OK) {
            const pair = bits[targetSlot]!;
            if ((pair & seen) !== 0) {
              cause = (pair & BIT_FALLBACK) !== 0 ? 'fallback' : 'potential';
              los = (pair & BIT_LOS) !== 0;
            }
          } else if (rowState === ROW_STALE) {
            if (distSq <= nearSq) cause = 'fallback';
          } else {
            // Ausfall: alles im Umkreis, aber nie weiter, als die Figur überhaupt zu sehen ist.
            const range = Math.min(fog.workerDownRange, target.comp.interest.viewRange);
            if (distSq <= range * range) cause = 'workerDown';
          }
          if (
            cause === null &&
            entry !== undefined &&
            entry.tick === tick - 1 &&
            tick <= entry.until
          ) {
            cause = 'linger';
          }
        }
        if (cause === null) {
          if (team !== 0) this.pushMarker(state, target, team);
          continue;
        }

        if (entry === undefined) {
          entry = {
            target,
            handle: 0,
            tier: 0,
            fresh: true,
            reason: cause,
            tick: -1,
            seen: -1,
            until: -1,
            fallback: false,
          };
          state.pool.set(target.id, entry);
        }
        slots[targetSlot] = entry;
        const continued = entry.tick === tick - 1;
        let renamed = false;
        if (team !== 0) {
          if (entry.handle !== team) {
            if (entry.handle !== 0 && !isTeam(entry.handle)) this.retire(state, entry);
            entry.handle = team;
            renamed = true;
          }
        } else if (
          entry.handle === 0 ||
          (!continued && tick - entry.seen > fog.handleTtlTicks) ||
          isTeam(entry.handle)
        ) {
          // Neu, oder das alte Handle ist verfallen: Über einen längeren Sichtabriss hinweg
          // lässt sich eine Figur nicht wiedererkennen.
          if (entry.handle !== 0 && !isTeam(entry.handle)) this.retire(state, entry);
          entry.handle = this.newHandle(state, tick);
          renamed = true;
        }

        if (cause !== 'linger') {
          const fallback = cause === 'fallback';
          // Gezählt wird der Eintritt in die Rückfallregel, nicht jeder Tick darin.
          if (fallback && !(continued && entry.fallback)) stats.add('vis_budget_exceeded_total');
          entry.fallback = fallback;
          if (
            los &&
            !continued &&
            settled &&
            cause === 'potential' &&
            tick - target.comp.interest.presentSince > fog.staleTicks &&
            !(refreshing && this.refreshed.has(target.id))
          ) {
            // Die Figur kommt erst an, als schon echter Sichtkontakt bestand: Der Vorhalt hat
            // für dieses Paar nicht gereicht.
            // TODO(HR) M7: Aufschlüsselung pro PVS-Zelle und Anteil verborgener Zeit pro Zelle
            // (Prompt 8.2). Bisher gibt es nur die Summe pro Shard.
            stats.add('late_reveal');
          }
          entry.seen = tick;
          // "Nicht mehr sichtbar" gilt erst nach dem Nachlauf (Prompt 8.2 Punkt 4). Nach einer
          // erzwungenen Übertragung gibt es keinen: Sie endet mit ihrer Frist.
          if (cause !== 'forced') entry.until = tick + fog.lingerTicks;
        }
        entry.tier = distSq <= tier0Sq ? 0 : 1;
        // Neu oder wieder übertragen: im vorigen Tick nicht dabei, oder refresh() lief.
        entry.fresh =
          !continued || renamed || restart || (refreshing && this.refreshed.has(target.id));
        entry.reason = team !== 0 ? 'team' : cause;
        entry.tick = tick;
        entities[sent++] = entry;
      }

      const vehicles = this.collectVehicles(viewer, state, rowState, row.tick, bits, restart, tick);
      const npcs = this.collectNpcs(viewer, state, spot, rowState, row.tick, bits, restart, tick);
      const objects = this.collectObjects(viewer, state, spot, tick);
      this.collectWorldTargets(
        viewer,
        state,
        spot,
        rowState === ROW_OK ? row.tick : -1,
        bits,
        tick,
      );
      this.collectCameras(viewer, state, tick);
      if (forcing) this.expireForced(state, tick);
      this.finish(state, sent, objects, vehicles, npcs);
    }
    this.refreshed.clear();
    this.refreshedVehicles.clear();

    if (down) {
      // Ein Ausfall, eine Meldung: Solange Zeilen fehlen, wird nicht jeden Tick neu gemeldet.
      if (tick > this.downUntil) {
        stats.add('vis_worker_down');
        world.telemetry.emit({
          type: 'vis_worker_down',
          tick,
          detail: `slot=${downSlot} row_age=${downAge}`,
        });
      }
      this.downUntil = tick + fog.workerDownTicks;
    }
  }

  /**
   * Schließt die Listen eines Betrachters ab. Sie werden von vorn überschrieben und erst hier
   * gekürzt: Ein Feld, das jeden Tick geleert und neu gefüllt wird, legt jedes Mal Speicher an.
   */
  private finish(
    state: InterestState,
    entities: number,
    objects: number,
    vehicles = 0,
    npcs = 0,
  ): void {
    if (state.entities.length !== entities) state.entities.length = entities;
    if (state.objects.length !== objects) state.objects.length = objects;
    if (state.team.length !== state.markerCount) state.team.length = state.markerCount;
    if (state.vehicles.length !== vehicles) state.vehicles.length = vehicles;
    if (state.npcs.length !== npcs) state.npcs.length = npcs;
  }

  addWorldTarget(id: number, position: Vec3): void {
    if (this.worldTargets.has(id)) throw new Error(`Welt-Ziel ${id} ist schon angemeldet`);
    const slot = this.worldSlots ? this.takeSlot() : -1;
    // Ohne freien Platz gilt für eine Tasche PVS bis 30 m (4.11). Das soll selten sein.
    if (this.worldSlots && slot < 0) this.world.stats.add('world_target_overflow_total');
    this.worldTargets.set(id, {
      x: position.x,
      y: position.y + (isSpikeId(id) ? SPIKE_TARGET_LIFT : 0),
      z: position.z,
      slot,
      sky: id === HELICOPTER_ID,
      lit: this.isLit(position),
      since: this.world.tick,
    });
  }

  moveWorldTarget(id: number, position: Vec3): void {
    const target = this.worldTargets.get(id);
    if (target === undefined) return;
    target.x = position.x;
    target.y = position.y + (isSpikeId(id) ? SPIKE_TARGET_LIFT : 0);
    target.z = position.z;
    if (!target.sky) target.lit = this.isLit(position);
  }

  removeWorldTarget(id: number): void {
    const target = this.worldTargets.get(id);
    if (target === undefined) return;
    this.worldTargets.delete(id);
    if (target.slot >= 0) {
      this.slotUsed[target.slot] = 0;
      this.slotFreeAt[target.slot] = this.world.tick + WORLD_SLOT_REUSE_TICKS;
    }
    for (const player of this.world.players.values()) {
      player.comp.interest.worldSeen.delete(id);
    }
  }

  /**
   * Bekam der Betrachter das Welt-Ziel im letzten update()? Taschen und der Hubschrauber werden
   * per Strahl geprüft wie Figuren (Slots ab 80), mit demselben Nachlauf. Ohne Platz in der
   * Berechnung gilt für eine Tasche PVS bis 30 m.
   */
  seesObject(viewer: Player, id: number): boolean {
    if (!this.worldTargets.has(id)) return false;
    const state = viewer.comp.interest as InterestState | undefined;
    return state !== undefined && state.objectTicks.get(id) === this.updatedTick;
  }

  /**
   * WorldTargetWriter: die Welt-Ziele in die Slots ab 80 und seit M5 die Schatten-Paare gestörter
   * NPCs in die Slots ab 248, direkt vor der Berechnung.
   */
  writeWorldTargets(frame: VisFrame): void {
    this.writeNpcPairs(frame);
    if (this.pedestrianProbe !== null) this.writeProbe(frame, this.pedestrianProbe);
    if (this.worldTargets.size === 0) return;
    this.computeRanges();
    const lit = this.litRange;
    const unlit = this.unlitRange;
    for (const target of this.worldTargets.values()) {
      if (target.slot < 0) continue;
      const slot = WORLD_TARGET_SLOT_BASE + target.slot;
      frame.flags[slot] =
        VisFlag.Target | WorldTargetFlag.World | (target.sky ? WorldTargetFlag.Sky : 0);
      frame.x[slot] = target.x;
      frame.y[slot] = target.y;
      frame.z[slot] = target.z;
      frame.yaw[slot] = 0;
      frame.pitch[slot] = 0;
      frame.reach[slot] = 0;
      frame.hideSpot[slot] = 0;
      // Eine Tasche ist so weit zu sehen wie ein Objekt am selben Ort, der Hubschrauber mit
      // seinem Scheinwerfer immer so weit wie bei Tag.
      frame.viewRange[slot] = target.sky || target.lit ? lit : unlit;
      if (slot >= frame.count) frame.count = slot + 1;
    }
  }

  view(viewer: Player): InterestView {
    const state = viewer.comp.interest as InterestState | undefined;
    return state ?? EMPTY_INTEREST_VIEW;
  }

  handleOf(viewer: Player, target: Player): number {
    const entry = viewer.comp.interest.pool.get(target.id);
    return entry !== undefined && entry.tick === this.updatedTick ? entry.handle : 0;
  }

  /**
   * Bekam viewer das Fahrzeug im letzten update()? Ein voll simuliertes NPC-Fahrzeug zählt, wenn
   * viewer den NPC mit echter Lage bekommt (ein Schatten zeigt nicht dieses Fahrzeug).
   */
  seesVehicle(viewer: Player, vehicle: Vehicle): boolean {
    const state = viewer.comp.interest as InterestState | undefined;
    if (state === undefined) return false;
    if (vehicle.origin === 'npc') {
      if (vehicle.npc < 0) return false;
      const entry = state.npcPool.get(vehicle.npc);
      return (
        entry !== undefined &&
        entry.tick === this.updatedTick &&
        entry.mode !== MODE_SHADOW &&
        this.world.npcs.vehicle[vehicle.npc] === vehicle.id
      );
    }
    const entry = state.vehiclePool.get(vehicle.id);
    return entry !== undefined && entry.vehicle === vehicle && entry.tick === this.updatedTick;
  }

  handleOfRef(viewer: Player, ref: EntityRef): number {
    const state = viewer.comp.interest as InterestState | undefined;
    if (state === undefined) return 0;
    if (ref.kind === 'player') {
      const target = this.world.players.get(ref.id);
      return target === undefined ? 0 : this.handleOf(viewer, target);
    }
    if (ref.kind === 'vehicle') {
      const vehicle = this.world.vehicles.get(ref.id);
      if (vehicle === undefined) return 0;
      if (vehicle.origin === 'npc') {
        return vehicle.npc >= 0 && this.seesVehicle(viewer, vehicle)
          ? (state.npcPool.get(vehicle.npc)?.handle ?? 0)
          : 0;
      }
      const entry = state.vehiclePool.get(ref.id);
      return entry !== undefined && entry.vehicle === vehicle && entry.tick === this.updatedTick
        ? entry.handle
        : 0;
    }
    const entry = state.npcPool.get(ref.id);
    return entry !== undefined && entry.tick === this.updatedTick ? entry.handle : 0;
  }

  refreshVehicle(vehicle: Vehicle): void {
    this.refreshedVehicles.add(vehicle.id);
  }

  resolve(viewer: Player, id: number): InteractTarget | undefined {
    const state = viewer.comp.interest;
    if (isEntityId(id)) {
      for (const entry of state.entities) {
        if (entry.handle !== id) continue;
        const target = entry.target;
        // Seit dem letzten update() kann das Ziel die Welt verlassen oder sich versteckt haben.
        if (target.detached || this.world.players.get(target.id) !== target) return undefined;
        return target;
      }
      // Seit M5: Fahrzeuge und NPCs unter demselben Vorrat an Handles.
      for (const entry of state.vehicles) {
        if (entry.handle !== id) continue;
        return this.vehicleTarget(entry as PooledVehicle);
      }
      for (const entry of state.npcs) {
        if (entry.handle !== id) continue;
        return this.npcTarget(entry as PooledNpc);
      }
      return undefined;
    }
    if (!isObjectId(id)) return undefined;
    if (isBagId(id)) {
      // Taschen führt loot. Wer sie anwählen darf (Team, Polizei), entscheidet loot selbst.
      const bag = this.bags?.bagOf?.(id);
      return bag !== undefined && this.seesObject(viewer, id) ? bag : undefined;
    }
    const object = this.world.objects.get(id);
    if (!object) return undefined;
    if (isHideSpotId(id)) return this.canReachSpot(viewer, object) ? object : undefined;
    // Türen und Container: nur, was im letzten update() zu den Objekten des Betrachters gehörte.
    return state.objectTicks.get(id) === this.updatedTick ? object : undefined;
  }

  wasKnown(viewer: Player, id: number): boolean {
    const state = viewer.comp.interest;
    const tick = this.world.tick;
    const window = this.world.limits.interact.unknownTargetTicks;
    if (isEntityId(id)) {
      for (const entry of state.pool.values()) {
        if (entry.handle === id && entry.tick >= 0 && tick - entry.tick <= window) return true;
      }
      for (const entry of state.vehiclePool.values()) {
        if (entry.handle === id && entry.tick >= 0 && tick - entry.tick <= window) return true;
      }
      for (const entry of state.npcPool.values()) {
        if (entry.handle === id && entry.tick >= 0 && tick - entry.tick <= window) return true;
      }
      const lastSent = state.retired.get(id);
      return lastSent !== undefined && tick - lastSent <= window;
    }
    // Verstecke stehen in den öffentlichen Level-Daten: Jede echte ID ist dem Client bekannt.
    if (isHideSpotId(id)) return this.world.objects.has(id);
    // Taschen und der Hubschrauber: objectTicks merkt sich jede ID, die der Betrachter bekam.
    // Der Client hält den Datensatz, bis Removed kommt, und nennt ihn danach höchstens noch mit
    // einer Eingabe, die schon unterwegs war.
    if (isBagId(id) || id === HELICOPTER_ID) return state.objectTicks.has(id);
    // Türen und Container: Der Client behält jeden gemeldeten Datensatz für die ganze
    // Verbindung, kein Paket nimmt ihm ein Objekt wieder weg. Eine ID, die er je bekam, nennt
    // er deshalb auch viel später ehrlich, zum Beispiel mit einer Eingabe, die beim
    // Wiedereinstieg noch unterwegs war. Geraten ist nur eine ID, die ihm nie übertragen wurde.
    // Die Frist gilt für Handles: Die verfallen und werden neu vergeben.
    return state.objectTicks.has(id);
  }

  hasLos(viewer: Player, target: Player): boolean {
    if (viewer === target || target.detached) return false;
    // Wie in update(): Wer in der Zelle sitzt, ist für niemanden Teil der Welt.
    if (this.life && this.life.statusOf(target) === STATUS_JAILED) return false;
    const row = this.world.visibility.row(viewer.visSlot);
    // Eine zu alte Zeile sagt nichts mehr über echten Sichtkontakt. Übertragen wird dann nach
    // der Rückfallregel, aber als Messwert (Zeugen, Pop-in) taugt sie nicht.
    if (this.world.tick - row.tick > this.world.limits.fog.staleTicks) return false;
    if ((row.state[target.visSlot]! & BIT_LOS) !== 0) return true;
    // Seit M5 (4.9): Wer das Fahrzeug sieht, in dem target sitzt, sieht auch target (Heat, Kameras).
    const mount = target.mount;
    if (mount === null) return false;
    const vehicle = this.world.vehicles.get(mount.vehicle);
    if (vehicle === undefined || !isVehicleSlot(vehicle.visSlot)) return false;
    const known = this.vehicleSlots.get(vehicle.id);
    if (known === undefined || known.slot !== vehicle.visSlot || row.tick < known.since)
      return false;
    return (row.state[vehicle.visSlot]! & BIT_LOS) !== 0;
  }

  force(viewer: Player, target: Player, ticks: number): void {
    if (viewer === target || !Number.isInteger(ticks) || ticks <= 0) return;
    const forced = viewer.comp.interest.forced;
    const until = this.world.tick + ticks;
    if ((forced.get(target.id) ?? -1) < until) forced.set(target.id, until);
  }

  refresh(target: Player): void {
    this.refreshed.add(target.id);
  }

  /**
   * Wächter gegen unsichtbaren Schaden (Prompt 8.4): Wurde der Angreifer dem Opfer in den
   * auditTicks vor dem Schaden nicht übertragen, ist das ein Fehler bei uns und wird gezählt.
   * Lag es an der Sichtweite (Nacht, Nebel), zählt ein eigener Zähler ohne Alarm.
   */
  auditDamage(attacker: Player, victim: Player): void {
    if (attacker === victim) return;
    const state = victim.comp.interest as InterestState | undefined;
    // Ohne Verbindung schaut niemand zu: Einer stehen gelassenen Figur wird nichts übertragen.
    if (!state || !victim.connected) return;
    // Das Team kennt den Ort des Angreifers immer, mindestens über den Marker.
    if (state.teamSlots.has(attacker.id)) return;
    const world = this.world;
    const tick = world.tick;
    const entry = state.pool.get(attacker.id);
    // Der Schaden entsteht vor dem update() dieses Ticks: Es zählen die Ticks davor.
    if (
      entry !== undefined &&
      entry.tick >= 0 &&
      tick - entry.tick <= world.limits.fog.auditTicks
    ) {
      return;
    }
    const dx = attacker.state.x - victim.state.x;
    const dy = attacker.state.y - victim.state.y;
    const dz = attacker.state.z - victim.state.z;
    // Sichtweite vor dem Schuss: Das Mündungsfeuer dieses Ticks hellt erst die nächsten auf.
    let range = attacker.comp.interest.viewRange;
    if (Number.isNaN(range)) {
      range = this.env ? this.env.viewRange(attacker) : Number.POSITIVE_INFINITY;
    }
    const env = dx * dx + dy * dy + dz * dz > range * range;
    world.stats.add(env ? 'invisible_damage_env_total' : 'invisible_damage_total');
    world.telemetry.emit({
      type: 'invisible_damage',
      tick,
      attacker: attacker.uid,
      victim: victim.uid,
      env,
    });
  }

  /**
   * Hat die Figur gerade keine gültige Position (keine Zelle der Sichtbarkeit oder in Geometrie)?
   * Solange darf sie nichts bewirken (Prompt 8.4 Regel 2). Die Zelle wird für den Ort von jetzt
   * geprüft, nicht für den des letzten update(): Wer in diesem Tick aus der Karte gerät, wirkt
   * schon in diesem Tick nicht mehr.
   */
  positionInvalid(player: Player): boolean {
    if (player.detached) return false;
    const state = player.comp.interest as InterestState | undefined;
    if (state !== undefined && state.invalidTicks > 0) return true;
    const at = player.state;
    return this.world.pvs.cellOf(at.x, at.y, at.z) < 0;
  }

  // -------------------------------------------------------------------------
  // Gültige Position (Regel 5)
  // -------------------------------------------------------------------------

  /**
   * Prüft die Position einer Figur, die Teil der Welt ist. Liefert true, wenn sie in diesem Tick
   * als ungültig gilt. Nach invalidResetTicks ungültigen Ticks in Folge setzt movement sie an
   * die letzte gültige Stelle zurück.
   */
  private checkPosition(target: Player, state: InterestState, tick: number): boolean {
    const world = this.world;
    const at = target.state;
    if ((tick + target.visSlot) % GEOMETRY_CHECK_TICKS === 0) {
      state.inGeometry = world.sim.isInsideGeometry(at.x, at.y, at.z);
    }
    if (world.pvs.cellOf(at.x, at.y, at.z) >= 0 && !state.inGeometry) {
      state.invalidTicks = 0;
      if ((at.flags & StateFlag.Grounded) !== 0) {
        const last = state.lastValid;
        last.known = true;
        last.x = at.x;
        last.y = at.y;
        last.z = at.z;
      }
      return false;
    }

    const fog = world.limits.fog;
    state.invalidTicks++;
    if (state.invalidTicks === 1 && tick - state.invalidLogTick > fog.invalidResetTicks) {
      state.invalidLogTick = tick;
      world.stats.add('position_invalid');
      world.telemetry.emit({
        type: 'position_invalid',
        tick,
        uid: target.uid,
        playerId: target.id,
      });
    }
    if (state.invalidTicks < fog.invalidResetTicks || !this.movement) return true;

    // Der Ort steht im Grund des Protokolleintrags: Das Level-Design findet die Stelle damit.
    const reason = `position_invalid ${at.x.toFixed(2)} ${at.y.toFixed(2)} ${at.z.toFixed(2)}`;
    const last = state.lastValid;
    const back: CharacterState = last.known
      ? { x: last.x, y: last.y, z: last.z, vx: 0, vy: 0, vz: 0, flags: 0 }
      : world.sim.spawnStateFor(target.side, target.spawnIndex);
    this.movement.resetTo(target, back, reason);
    state.invalidTicks = 0;
    state.inGeometry = false;
    // Versetzt heißt: voller Datensatz für alle Beobachter, kein Delta über den Sprung hinweg.
    this.refreshed.add(target.id);
    // In diesem Tick gilt sie noch als ungültig: Die Zeilen der Sichtbarkeit kennen nur den
    // alten Ort. Danach hält der Nachlauf sie, bis die Berechnung den neuen kennt.
    return true;
  }

  // -------------------------------------------------------------------------
  // Objekte, Verstecke
  // -------------------------------------------------------------------------

  /** Das Versteck, in dem die Figur sitzt (nur dann sieht sie durch einen Schlitz). */
  private spotOf(viewer: Player): HideSpotDef | undefined {
    const id = this.hide ? this.hide.spotOf(viewer) : 0;
    if (id === 0) return undefined;
    const object = this.world.objects.get(id);
    return object !== undefined && object.kind === 'hideSpot' ? object.def : undefined;
  }

  /**
   * Türen und Container des Betrachters: was das PVS aus seiner Zelle zulässt, innerhalb der
   * Sichtweite. Im Versteck nur, was im Kegel des Sehschlitzes liegt.
   */
  private collectObjects(
    viewer: Player,
    state: InterestState,
    spot: HideSpotDef | undefined,
    tick: number,
  ): number {
    const world = this.world;
    let x = viewer.state.x;
    let y = viewer.state.y;
    let z = viewer.state.z;
    if (spot !== undefined) {
      // Der Anker liegt im Quader des Verstecks. Gesehen wird vom Schlitz aus.
      const origin = spot.slit.origin;
      x = origin[0];
      y = origin[1];
      z = origin[2];
    }
    const ids = world.pvs.objectsFrom(world.pvs.cellOf(x, y, z));
    if (ids.length === 0) return 0;
    this.computeRanges();
    const lit = this.litRange;
    const unlit = this.unlitRange;
    const objects = state.objects;
    let count = 0;
    for (let index = 0; index < ids.length; index++) {
      const id = ids[index]!;
      const info = this.records.get(id);
      if (info === undefined) continue;
      const at = info.object.position;
      const range = info.lit ? lit : unlit;
      const dx = at.x - x;
      const dy = at.y - y;
      const dz = at.z - z;
      if (dx * dx + dy * dy + dz * dz > range * range) continue;
      if (spot !== undefined && !slitHas(spot, at)) continue;
      objects[count++] = info.object;
      state.objectTicks.set(id, tick);
    }
    return count;
  }

  /** Sichtweite von Objekten bei Wetter und Tageszeit: beleuchtet und unbeleuchtet. */
  private computeRanges(): void {
    const env = this.env?.current();
    const lit = env ? weatherRange(env.weather) : VIEW_RANGE.clear;
    this.litRange = lit;
    this.unlitRange = this.env?.isNight() === true ? Math.min(lit, VIEW_RANGE.nightUnlit) : lit;
  }

  private isLit(position: Vec3): boolean {
    return (this.world.level.lightZones ?? []).some((zone) => inZone(zone, position));
  }

  /** Freier Platz für ein Welt-Ziel (0 bis WORLD_TARGET_SLOTS - 1), -1: keiner. */
  private takeSlot(): number {
    const tick = this.world.tick;
    for (let slot = 0; slot < WORLD_TARGET_SLOTS; slot++) {
      if (this.slotUsed[slot] === 0 && this.slotFreeAt[slot]! <= tick) {
        this.slotUsed[slot] = 1;
        return slot;
      }
    }
    return -1;
  }

  /**
   * Welt-Ziele des Betrachters in diesem Tick (4.11). Mit Platz in der Berechnung entscheidet die
   * Zeile (BIT_POTENTIAL), danach gilt der Nachlauf wie bei Figuren. Ohne Platz oder ohne
   * frische Zeile gilt für eine Tasche PVS bis 30 m und für den Hubschrauber seine Sichtweite.
   *
   * @param rowTick Tick der Zeile des Betrachters, -1: zu alt
   */
  private collectWorldTargets(
    viewer: Player,
    state: InterestState,
    spot: HideSpotDef | undefined,
    rowTick: number,
    bits: Uint8Array,
    tick: number,
  ): void {
    const list = state.worldTargets;
    let count = 0;
    if (this.worldTargets.size > 0) {
      const world = this.world;
      const pvs = world.pvs;
      const linger = world.limits.fog.lingerTicks;
      const bagRange = world.limits.loot.bagPvsRange;
      const x = spot !== undefined ? spot.slit.origin[0] : viewer.state.x;
      const y = spot !== undefined ? spot.slit.origin[1] : viewer.state.y;
      const z = spot !== undefined ? spot.slit.origin[2] : viewer.state.z;
      let cell = -2;
      this.computeRanges();
      for (const [id, target] of this.worldTargets) {
        let seen: boolean;
        // Eine Zeile, die älter ist als die Anmeldung, gilt noch für das vorige Ziel am Platz.
        if (target.slot >= 0 && rowTick >= target.since) {
          seen = (bits[WORLD_TARGET_SLOT_BASE + target.slot]! & BIT_POTENTIAL) !== 0;
        } else {
          const dx = target.x - x;
          const dy = target.y - y;
          const dz = target.z - z;
          const distSq = dx * dx + dy * dy + dz * dz;
          if (target.sky) {
            // Laut und groß: im Zweifel sichtbar, so weit wie bei Tag.
            seen = distSq <= this.litRange * this.litRange;
          } else if (target.slot >= 0 && rowTick >= 0) {
            // Die Zeile ist frisch, kennt das Ziel aber noch nicht: im nächsten Tick.
            seen = false;
          } else {
            if (cell === -2) cell = pvs.cellOf(x, y, z);
            seen = false;
            if (distSq <= bagRange * bagRange && cell >= 0) {
              const at = pvs.cellOf(target.x, target.y, target.z);
              seen = at >= 0 && pvs.canSee(cell, at);
            }
          }
          if (seen && spot !== undefined && !slitHas(spot, target)) seen = false;
        }
        if (seen) {
          state.worldSeen.set(id, tick);
        } else {
          const last = state.worldSeen.get(id);
          if (last === undefined || tick - last > linger) continue;
        }
        list[count++] = id;
        state.objectTicks.set(id, tick);
      }
    }
    if (list.length !== count) list.length = count;
  }

  /**
   * Kameras, die der Betrachter neu bekommen darf (M4 4.4): ihre PVS-Zelle ist aus seiner zu
   * sehen, und sie hängt näher als fog.nearRange. Geprüft nur in seinen langsamen Ticks, wie
   * neue Objekte im Snapshot. Wer nicht in der Welt ist (auch im Versteck), bekommt keine neuen.
   * Seit M5 entscheidet das interest statt net: So steht die Entscheidung im Interest-Protokoll
   * des Mitschnitts, und tools/fogcheck prüft jede gesendete Kamera dagegen.
   */
  private collectCameras(viewer: Player, state: InterestState, tick: number): void {
    const list = state.cameras;
    const cameras = this.cameraList;
    const fog = this.world.limits.fog;
    const slow = fog.slowIntervalTicks;
    let count = 0;
    if (cameras.length > 0 && !viewer.detached && tick % slow === viewer.visSlot % slow) {
      const pvs = this.world.pvs;
      const x = viewer.state.x;
      const y = viewer.state.y;
      const z = viewer.state.z;
      const cell = pvs.cellOf(x, y, z);
      const nearSq = fog.nearRange * fog.nearRange;
      for (let index = 0; cell >= 0 && index < cameras.length; index++) {
        const camera = cameras[index]!;
        if (camera.cell < 0) continue;
        const dx = camera.x - x;
        const dy = camera.y - y;
        const dz = camera.z - z;
        if (dx * dx + dy * dy + dz * dz > nearSq) continue;
        if (!pvs.canSee(cell, camera.cell)) continue;
        list[count++] = camera.id;
      }
    }
    if (list.length !== count) list.length = count;
  }

  /**
   * Verstecke haben keinen Datensatz, sie stehen in den öffentlichen Level-Daten. Auflösbar sind
   * sie für jeden, der selbst etwas sieht, innerhalb der Sichtweite, und für den, der darin
   * sitzt. Über die Belegung sagt das nichts: Die steht nur im System hide.
   */
  private canReachSpot(viewer: Player, object: WorldObject): boolean {
    if (!viewer.connected) return false;
    if (this.hide && this.hide.spotOf(viewer) === object.id) return true;
    if (viewer.detached || viewer.comp.interest.seeingSince < 0) return false;
    const env = this.env?.current();
    const range = env ? weatherRange(env.weather) : VIEW_RANGE.clear;
    const dx = object.position.x - viewer.state.x;
    const dy = object.position.y - viewer.state.y;
    const dz = object.position.z - viewer.state.z;
    return dx * dx + dy * dy + dz * dz <= range * range;
  }

  // -------------------------------------------------------------------------
  // Fahrzeuge und NPCs (seit M5, docs/design/M5.md 4.4 und 4.9)
  // -------------------------------------------------------------------------

  /**
   * Spielerfahrzeuge dieses Ticks und für jedes der Tick, ab dem die Zeilen seinen Slot kennen.
   * Eine Zeile, die älter ist, gilt noch für das vorige Fahrzeug auf dem Platz.
   */
  private prepareVehicles(tick: number): void {
    const list = this.vehicleList;
    let count = 0;
    const players = this.world.players;
    const riders = this.vehicleRiders;
    for (const vehicle of this.world.vehicles.values()) {
      // Voll simulierte NPC-Fahrzeuge sind NPCs: Für sie gilt die Schattenregel.
      if (vehicle.origin === 'npc') continue;
      const k = count++;
      list[k] = vehicle;
      let known = this.vehicleSlots.get(vehicle.id);
      if (known === undefined) {
        // Der Frame dieses Ticks trägt das Fahrzeug, die Zeilen kennen es ab dem nächsten.
        known = { slot: vehicle.visSlot, since: tick };
        this.vehicleSlots.set(vehicle.id, known);
      } else if (known.slot !== vehicle.visSlot) {
        known.slot = vehicle.visSlot;
        known.since = tick;
      }
      if (k >= this.vehicleSince.length) {
        const grown = new Int32Array(this.vehicleSince.length * 2);
        grown.set(this.vehicleSince);
        this.vehicleSince = grown;
      }
      this.vehicleSince[k] = known.since;
      for (let seat = 0; seat < 4; seat++) {
        const id = seat < vehicle.seats.length ? vehicle.seats[seat]! : 0;
        riders[k * 4 + seat] = id === 0 ? undefined : players.get(id);
      }
    }
    if (list.length !== count) list.length = count;
    if (riders.length !== count * 4) riders.length = count * 4;
    if (this.vehicleSlots.size > count) {
      for (const id of this.vehicleSlots.keys()) {
        if (this.world.vehicles.get(id)?.origin === 'npc' || !this.world.vehicles.has(id)) {
          this.vehicleSlots.delete(id);
          this.refreshedVehicles.delete(id);
        }
      }
    }
  }

  /** Lebende NPCs dieses Ticks: Sichtweite (höchstens 200 m) und PVS-Zellen beider Lagen. */
  private prepareNpcs(): void {
    const world = this.world;
    const npcs = world.npcs;
    const pvs = world.pvs;
    const env = this.env;
    const ref = this.ref;
    ref.kind = 'npc';
    let live = 0;
    for (let index = 0; index < CAPACITY; index++) {
      const kind = npcs.kind[index]!;
      if (kind === NPC_FREE) continue;
      const k = live++;
      this.npcList[k] = index;
      ref.id = index;
      const cap =
        kind === NPC_PEDESTRIAN
          ? world.limits.ped.transmitRange
          : world.limits.traffic.transmitRange;
      const range = env ? env.viewRange(ref) : VIEW_RANGE.clear;
      this.npcRange[index] = Math.min(range, cap);
      // Aus dem Feld zurückgelesen: dieselbe gerundete Sichtweite wie in npcReachable.
      const stored = this.npcRange[index]!;
      this.liveRangeSq[k] = stored * stored;
      this.liveX[k] = npcs.x[index]!;
      this.liveY[k] = npcs.y[index]!;
      this.liveZ[k] = npcs.z[index]!;
      const pair = npcs.shadowPair[index]!;
      this.liveQuiet[k] = npcs.state[index] !== NPC_PLAN && pair >= 0 && pair < PAIRS ? 0 : 1;
      const gone = npcs.y[index]! <= GONE_Y + 1;
      this.npcCell[index] = gone
        ? -1
        : pvs.cellOf(npcs.x[index]!, npcs.y[index]! + 1, npcs.z[index]!);
      this.planCell[index] =
        npcs.state[index] === NPC_PLAN
          ? this.npcCell[index]!
          : pvs.cellOf(npcs.planX[index]!, npcs.planY[index]! + 1, npcs.planZ[index]!);
    }
    this.npcLive = live;
  }

  /**
   * Spielerfahrzeuge eines Betrachters (4.9): das eigene immer, das eines übertragenen Insassen
   * erzwungen, das eines Teammitglieds immer, sonst wie eine Figur nach der Zeile mit Nachlauf.
   * Ein Fahrzeug ohne Slot in der Berechnung gilt bis zur Nahgrenze als sichtbar (Fehler heißen
   * "sichtbar").
   */
  private collectVehicles(
    viewer: Player,
    state: InterestState,
    rowState: number,
    rowTick: number,
    bits: Uint8Array,
    restart: boolean,
    tick: number,
  ): number {
    const list = state.vehicles;
    const pool = state.vehiclePool;
    if (this.vehicleList.length === 0 && pool.size === 0) return 0;
    const world = this.world;
    const fog = world.limits.fog;
    const seen = BIT_POTENTIAL | BIT_LOS;
    const tier0Sq = fog.tier0Range * fog.tier0Range;
    const nearSq = fog.nearRange * fog.nearRange;
    const alone = viewer.party === 0;
    const own = viewer.mount?.vehicle ?? 0;
    const vx = viewer.state.x;
    const vy = viewer.state.y;
    const vz = viewer.state.z;
    const riders = this.vehicleRiders;
    const slots = state.slots;
    let cell = -2;
    let count = 0;
    for (let index = 0; index < this.vehicleList.length; index++) {
      const vehicle = this.vehicleList[index]!;
      let entry = pool.get(vehicle.id);
      if (entry !== undefined && entry.vehicle !== vehicle) {
        this.retire(state, entry);
        pool.delete(vehicle.id);
        entry = undefined;
      }
      const at = vehicle.state;
      const dx = at.x - vx;
      const dy = at.y - vy;
      const dz = at.z - vz;
      const distSq = dx * dx + dy * dy + dz * dz;
      let cause: InterestReason | null = null;
      if (vehicle.id === own) {
        cause = 'own';
      } else {
        for (let seat = 0; seat < 4; seat++) {
          const occupant = riders[index * 4 + seat];
          if (occupant === undefined) continue;
          if (!alone && teamOf(viewer, occupant)) {
            cause = 'team';
            break;
          }
          // Der Eintrag der Figur unter ihrem Slot ist genau dann von diesem Tick, wenn sie in
          // diesem Tick übertragen wird (update setzt slots für jede übertragene Figur).
          const figure = slots[occupant.visSlot];
          if (figure !== undefined && figure.target === occupant && figure.tick === tick) {
            cause = 'occupant';
          }
        }
        if (cause === null) {
          const slot = vehicle.visSlot;
          // prepareVehicles hat den Slot dieses Ticks schon eingetragen.
          const rowKnows = isVehicleSlot(slot) && rowTick >= this.vehicleSince[index]!;
          if (rowState === ROW_OK && rowKnows) {
            const pair = bits[slot]!;
            if ((pair & seen) !== 0) cause = (pair & BIT_FALLBACK) !== 0 ? 'fallback' : 'potential';
          } else if (rowState === ROW_DOWN) {
            this.ref.kind = 'vehicle';
            this.ref.id = vehicle.id;
            const range = Math.min(
              fog.workerDownRange,
              this.env ? this.env.viewRange(this.ref) : fog.workerDownRange,
            );
            if (distSq <= range * range) cause = 'workerDown';
          } else if (rowState === ROW_STALE || !isVehicleSlot(slot)) {
            // Alte Zeile oder kein Slot: Rückfallregel bis zur Nahgrenze, im PVS.
            if (distSq <= nearSq) {
              if (cell === -2) cell = world.pvs.cellOf(vx, vy, vz);
              const there = world.pvs.cellOf(at.x, at.y + 1, at.z);
              if (cell < 0 || there < 0 || world.pvs.canSee(cell, there)) cause = 'fallback';
            }
          }
          // Sonst kennt die Zeile das Fahrzeug noch nicht: im nächsten Tick.
        }
        if (
          cause === null &&
          entry !== undefined &&
          entry.tick === tick - 1 &&
          tick <= entry.until
        ) {
          cause = 'linger';
        }
      }
      if (cause === null) continue;
      if (entry === undefined) {
        entry = {
          vehicle,
          handle: 0,
          tier: 0,
          fresh: true,
          reason: cause,
          tick: -1,
          seen: -1,
          until: -1,
          target: null,
        };
        pool.set(vehicle.id, entry);
      }
      const continued = entry.tick === tick - 1;
      let renamed = false;
      if (entry.handle === 0 || (!continued && tick - entry.seen > fog.handleTtlTicks)) {
        if (entry.handle !== 0) this.retire(state, entry);
        entry.handle = this.newHandle(state, tick);
        entry.target = null;
        renamed = true;
      }
      if (cause !== 'linger') {
        entry.seen = tick;
        entry.until = tick + fog.lingerTicks;
      }
      entry.tier = cause === 'own' || distSq <= tier0Sq ? 0 : 1;
      entry.fresh = !continued || renamed || restart || this.refreshedVehicles.has(vehicle.id);
      entry.reason = cause;
      entry.tick = tick;
      list[count++] = entry;
    }
    // Aufräumen: Fahrzeuge, die es nicht mehr gibt, und Handles, die verfallen sind.
    if (pool.size > count) {
      // Über die Werte wie bei den NPCs: kein Feld pro Eintrag (der Schlüssel ist Vehicle.id).
      for (const entry of pool.values()) {
        if (entry.tick === tick) continue;
        const id = entry.vehicle.id;
        if (world.vehicles.get(id) === entry.vehicle && tick - entry.seen <= fog.handleTtlTicks) {
          continue;
        }
        this.retire(state, entry);
        pool.delete(id);
      }
    }
    return count;
  }

  /**
   * NPCs eines Betrachters (4.4 Schattenregel, 4.9). Auf dem Plan nach Entfernung und PVS. Für
   * einen gestörten NPC entscheiden die zwei Slots seines Schatten-Paars in der Zeile.
   */
  private collectNpcs(
    viewer: Player,
    state: InterestState,
    spot: HideSpotDef | undefined,
    rowState: number,
    rowTick: number,
    bits: Uint8Array,
    restart: boolean,
    tick: number,
  ): number {
    const list = state.npcs;
    const pool = state.npcPool;
    if (this.npcLive === 0 && pool.size === 0) return 0;
    const world = this.world;
    const npcs = world.npcs;
    const fog = world.limits.fog;
    const seen = BIT_POTENTIAL | BIT_LOS;
    const tier2 = world.limits.ped.tier2Range;
    const nearSq = fog.nearRange * fog.nearRange;
    const byIndex = state.npcByIndex;
    // Messschalter „Passanten wie Figuren“ (PedestrianProbe), in Produktion aus.
    const probe = this.pedestrianProbe;
    const probeSq = probe === null ? -1 : probe.range * probe.range;
    const x = spot !== undefined ? spot.slit.origin[0] : viewer.state.x;
    const y = spot !== undefined ? spot.slit.origin[1] : viewer.state.y;
    const z = spot !== undefined ? spot.slit.origin[2] : viewer.state.z;
    // Blickpunkt für npcReachable: Felder statt einer Funktion pro NPC, die im Tick tausendfach
    // entstünde (Lasttest mit Fahrzeugen).
    this.fromX = x;
    this.fromY = y;
    this.fromZ = z;
    this.fromCell = world.pvs.cellOf(x, y + 1, z);
    this.fromSpot = spot;
    const liveX = this.liveX;
    const liveY = this.liveY;
    const liveZ = this.liveZ;
    const liveRangeSq = this.liveRangeSq;
    const liveQuiet = this.liveQuiet;
    let count = 0;
    for (let k = 0; k < this.npcLive; k++) {
      const index = this.npcList[k]!;
      let entry = byIndex[index];
      if (entry === undefined && liveQuiet[k] === 1) {
        // Ungestört und ohne Eintrag gilt nur die Plan-Regel, und die verlangt zuerst die
        // Entfernung: Die meisten NPCs scheitern schon hier, ohne weitere Felder zu lesen.
        const ex = liveX[k]! - x;
        const ey = liveY[k]! - y;
        const ez = liveZ[k]! - z;
        if (!(ex * ex + ey * ey + ez * ez <= liveRangeSq[k]!)) continue;
      }
      const generation = npcs.generation[index]!;
      if (entry !== undefined && entry.generation !== generation) {
        this.retire(state, entry);
        pool.delete(index);
        byIndex[index] = undefined;
        entry = undefined;
      }
      const had = entry !== undefined && entry.tick === tick - 1;
      const range = this.npcRange[index]!;
      const pair = npcs.shadowPair[index]!;
      const disturbed = npcs.state[index] !== NPC_PLAN && pair >= 0 && pair < PAIRS;
      let cause: InterestReason | null = null;
      let mode = MODE_PLAN;
      let probed = false;
      if (!disturbed) {
        let sees: boolean | null = null;
        if (probe !== null && npcs.kind[index] === NPC_PEDESTRIAN) {
          const dx = npcs.x[index]! - x;
          const dy = npcs.y[index]! - y;
          const dz = npcs.z[index]! - z;
          if (dx * dx + dy * dy + dz * dz <= probeSq) {
            probed = true;
            sees = this.probeSees(index, bits, rowState === ROW_OK, rowTick);
            if (sees === null) probe.planned++;
            else if (sees) probe.seen++;
            else probe.hidden++;
          }
        }
        if (
          sees !== null
            ? sees
            : this.npcReachable(
                npcs.x[index]!,
                npcs.y[index]!,
                npcs.z[index]!,
                this.npcCell[index]!,
                range,
              )
        ) {
          cause = 'plan';
        }
      } else {
        const real = PAIR_BASE + 2 * pair;
        const rowKnows =
          this.pairNpc[pair] === index &&
          this.pairGen[pair] === generation &&
          rowTick >= this.pairSince[pair]!;
        if (rowState === ROW_OK && rowKnows) {
          const gone = this.npcCell[index]! < 0 && npcs.y[index]! <= GONE_Y + 1;
          const realSeen = !gone && (bits[real]! & seen) !== 0;
          const planSeen = (bits[real + 1]! & seen) !== 0;
          if (realSeen) {
            cause = 'real';
            mode = MODE_REAL;
          } else if (
            had &&
            entry!.mode !== MODE_REAL &&
            !planSeen &&
            this.npcReachable(
              npcs.planX[index]!,
              npcs.planY[index]!,
              npcs.planZ[index]!,
              this.planCell[index]!,
              range,
            )
          ) {
            // Hatte ihn schon und sieht den Plan nicht: Der Schatten läuft weiter auf dem Plan.
            cause = 'shadow';
            mode = MODE_SHADOW;
          }
        } else if (rowState === ROW_OK) {
          // Die Zeile kennt das Paar noch nicht (gerade gestört): Wer ihn hatte, behält, was er
          // hatte. Auf dem Plan hieß das bisher Plan-Lage, also jetzt der Schatten.
          if (had) {
            mode = entry!.mode === MODE_REAL ? MODE_REAL : MODE_SHADOW;
            cause = mode === MODE_REAL ? 'real' : 'shadow';
          }
        } else {
          // Alte Zeile oder Ausfall: Fehler heißen "sichtbar", die echte Lage bis zur Nahgrenze.
          const dx = npcs.x[index]! - x;
          const dy = npcs.y[index]! - y;
          const dz = npcs.z[index]! - z;
          const limit =
            rowState === ROW_DOWN ? Math.min(fog.workerDownRange, range) : fog.nearRange;
          if (dx * dx + dy * dy + dz * dz <= Math.min(limit * limit, nearSq * 4)) {
            cause = rowState === ROW_DOWN ? 'workerDown' : 'fallback';
            mode = MODE_REAL;
          }
        }
      }
      if (cause === null && had && tick <= entry!.until && entry!.mode !== MODE_SHADOW) {
        // Nachlauf wie bei Figuren, in der Lage, die zuletzt galt.
        if (entry!.mode === MODE_PLAN ? !disturbed : true) {
          cause = 'linger';
          mode = entry!.mode;
        }
      }
      if (cause === null) continue;
      if (entry === undefined) {
        entry = {
          index,
          generation,
          handle: 0,
          tier: 2,
          fresh: true,
          reason: cause,
          shadow: false,
          tick: -1,
          seen: -1,
          until: -1,
          mode,
          target: null,
        };
        pool.set(index, entry);
        byIndex[index] = entry;
      }
      let renamed = false;
      if (entry.handle === 0 || (!had && tick - entry.seen > fog.handleTtlTicks)) {
        if (entry.handle !== 0) this.retire(state, entry);
        entry.handle = this.newHandle(state, tick);
        entry.target = null;
        renamed = true;
      }
      if (cause !== 'linger') {
        entry.seen = tick;
        entry.until = tick + fog.lingerTicks;
      }
      // Wechselt die Lage zwischen Plan und echt, springt das Bild: voller Datensatz. Plan und
      // Schatten zeigen dieselbe Plan-Lage: Ein Wechsel dazwischen bleibt ein gewöhnliches Delta,
      // sonst verriete der volle Datensatz die Störung hinter der Wand (npc-shadow.test.ts).
      const jumped = (entry.mode === MODE_REAL) !== (mode === MODE_REAL);
      entry.mode = mode;
      entry.shadow = mode === MODE_SHADOW;
      const sx = entry.shadow ? npcs.planX[index]! : npcs.x[index]!;
      const sy = entry.shadow ? npcs.planY[index]! : npcs.y[index]!;
      const sz = entry.shadow ? npcs.planZ[index]! : npcs.z[index]!;
      const dx = sx - x;
      const dy = sy - y;
      const dz = sz - z;
      entry.tier = probed ? 0 : dx * dx + dy * dy + dz * dz <= tier2 * tier2 ? 2 : 3;
      entry.fresh = !had || renamed || restart || jumped;
      entry.reason = cause;
      entry.tick = tick;
      list[count++] = entry;
    }
    this.fromSpot = undefined;
    if (pool.size > count) {
      // Über die Werte, nicht die Paare: Die Schleife läuft pro Betrachter und Tick und legt so
      // kein Feld pro Eintrag an. Löschen während des Durchlaufs ist bei einer Map erlaubt.
      for (const entry of pool.values()) {
        if (entry.tick === tick) continue;
        const index = entry.index;
        if (
          npcs.isLive(index) &&
          npcs.generation[index] === entry.generation &&
          tick - entry.seen <= fog.handleTtlTicks
        ) {
          continue;
        }
        this.retire(state, entry);
        pool.delete(index);
        byIndex[index] = undefined;
      }
    }
    return count;
  }

  /**
   * Plan-Regel für einen Punkt (4.4): Entfernung, PVS und im Versteck der Kegel des Schlitzes,
   * vom Blickpunkt aus, den collectNpcs in fromX bis fromSpot gesetzt hat.
   */
  private npcReachable(px: number, py: number, pz: number, at: number, range: number): boolean {
    const dx = px - this.fromX;
    const dy = py - this.fromY;
    const dz = pz - this.fromZ;
    if (!(dx * dx + dy * dy + dz * dz <= range * range)) return false;
    const cell = this.fromCell;
    if (cell < 0 || at < 0 || !this.world.pvs.canSee(cell, at)) return false;
    const spot = this.fromSpot;
    if (spot === undefined) return true;
    const point = this.point;
    point.x = px;
    point.y = py + 1;
    point.z = pz;
    return slitHas(spot, point);
  }

  /**
   * Schatten-Paare in den Frame (4.4): Slot PAIR_BASE + 2 × Paar trägt die echte Lage, der
   * nächste die Plan-Lage. Beide sind Ziele mit einem Punkt (Brust eines Passanten, Mitte eines
   * Fahrzeugs) und ohne Beweise für das ganze Ziel. Ein gestohlenes NPC-Fahrzeug hat keine echte
   * Lage mehr in der Welt: nur der Plan-Slot.
   */
  private writeNpcPairs(frame: VisFrame): void {
    const npcs = this.world.npcs;
    const used = this.pairUsed;
    used.fill(0);
    const ref = this.ref;
    ref.kind = 'npc';
    const flags = VisFlag.Target | VisFlag.World | VisFlag.Npc;
    for (let index = 0; index < CAPACITY; index++) {
      const kind = npcs.kind[index]!;
      if (kind === NPC_FREE) continue;
      const pair = npcs.shadowPair[index]!;
      if (pair < 0 || pair >= PAIRS || used[pair] === 1) continue;
      used[pair] = 1;
      const generation = npcs.generation[index]!;
      if (this.pairNpc[pair] !== index || this.pairGen[pair] !== generation) {
        this.pairNpc[pair] = index;
        this.pairGen[pair] = generation;
        this.pairSince[pair] = frame.tick;
      }
      const lift =
        kind === NPC_PEDESTRIAN
          ? NPC_PED_CHEST
          : (VEHICLES[npcs.model[index] as VehicleModelId]?.half.y ?? NPC_CAR_CENTER);
      ref.id = index;
      const cap =
        kind === NPC_PEDESTRIAN
          ? this.world.limits.ped.transmitRange
          : this.world.limits.traffic.transmitRange;
      const range = Math.min(this.env ? this.env.viewRange(ref) : VIEW_RANGE.clear, cap);
      const real = PAIR_BASE + 2 * pair;
      if (npcs.y[index]! > GONE_Y + 1) {
        this.writeNpcSlot(
          frame,
          real,
          flags,
          npcs.x[index]!,
          npcs.y[index]! + lift,
          npcs.z[index]!,
          range,
        );
      }
      this.writeNpcSlot(
        frame,
        real + 1,
        flags,
        npcs.planX[index]!,
        npcs.planY[index]! + lift,
        npcs.planZ[index]!,
        range,
      );
    }
    for (let pair = 0; pair < PAIRS; pair++) {
      if (used[pair] === 0) this.pairNpc[pair] = -1;
    }
  }

  /**
   * Messung „Passanten wie Figuren“: vergibt Plätze an ungestörte Passanten in Reichweite eines
   * Betrachters dieses Frames und schreibt sie wie Figuren (Fußpunkt, Blickrichtung).
   */
  private writeProbe(frame: VisFrame, probe: PedestrianProbe): void {
    const npcs = this.world.npcs;
    const tick = frame.tick;
    let slotOf = this.probeSlotOf;
    if (slotOf === null) {
      slotOf = new Int16Array(CAPACITY).fill(-1);
      this.probeSlotOf = slotOf;
    }
    const rangeSq = probe.range * probe.range;
    const probeNpc = this.probeNpc;
    // Frei für die Messung: Wachleute immer, Welt-Ziel-Slots ohne Welt-Ziel.
    const isFree = (slot: number): boolean =>
      slot >= GUARD_SLOT_BASE || this.slotUsed[slot - WORLD_TARGET_SLOT_BASE] === 0;
    // Wer einen Platz will: ungestört, in der Welt, nah an einem Betrachter.
    const wants = (index: number): boolean => {
      if (npcs.kind[index] !== NPC_PEDESTRIAN) return false;
      const pair = npcs.shadowPair[index]!;
      if (npcs.state[index] !== NPC_PLAN && pair >= 0 && pair < PAIRS) return false;
      const x = npcs.x[index]!;
      const y = npcs.y[index]!;
      const z = npcs.z[index]!;
      if (y <= GONE_Y + 1) return false;
      const count = Math.min(frame.count, PLAYER_VIS_SLOTS);
      for (let slot = 0; slot < count; slot++) {
        if ((frame.flags[slot]! & VisFlag.Viewer) === 0) continue;
        const dx = frame.x[slot]! - x;
        const dy = frame.y[slot]! - y;
        const dz = frame.z[slot]! - z;
        if (dx * dx + dy * dy + dz * dz <= rangeSq) return true;
      }
      return false;
    };
    for (const slot of PROBE_ORDER) {
      const index = probeNpc[slot]!;
      if (index < 0) continue;
      if (isFree(slot) && npcs.generation[index] === this.probeGen[slot] && wants(index)) continue;
      probeNpc[slot] = -1;
      if (slotOf[index] === slot) slotOf[index] = -1;
      this.probeFreeAt[slot] = tick + WORLD_SLOT_REUSE_TICKS;
    }
    let cursor = 0;
    for (let k = 0; k < this.npcLive; k++) {
      const index = this.npcList[k]!;
      if (slotOf[index]! >= 0 || !wants(index)) continue;
      let slot = -1;
      while (cursor < PROBE_ORDER.length) {
        const candidate = PROBE_ORDER[cursor++]!;
        if (probeNpc[candidate]! < 0 && isFree(candidate) && tick >= this.probeFreeAt[candidate]!) {
          slot = candidate;
          break;
        }
      }
      if (slot < 0) {
        probe.overflow++;
        continue;
      }
      probeNpc[slot] = index;
      this.probeGen[slot] = npcs.generation[index]!;
      this.probeSince[slot] = tick;
      slotOf[index] = slot;
    }
    const ref = this.ref;
    ref.kind = 'npc';
    let slotted = 0;
    for (const slot of PROBE_ORDER) {
      const index = probeNpc[slot]!;
      if (index < 0) continue;
      slotted++;
      ref.id = index;
      frame.flags[slot] = VisFlag.Target;
      frame.x[slot] = npcs.x[index]!;
      frame.y[slot] = npcs.y[index]!;
      frame.z[slot] = npcs.z[index]!;
      frame.yaw[slot] = Math.round((npcs.yaw[index]! / (2 * Math.PI)) * 65536) & 0xffff;
      frame.pitch[slot] = 0;
      frame.reach[slot] = 0;
      frame.hideSpot[slot] = 0;
      frame.speed[slot] = 0;
      frame.viewRange[slot] = this.env ? this.env.viewRange(ref) : VIEW_RANGE.clear;
      if (slot >= frame.count) frame.count = slot + 1;
    }
    probe.frames++;
    probe.slotted += slotted;
    if (slotted > probe.peak) probe.peak = slotted;
  }

  /**
   * Messung „Passanten wie Figuren“ für einen ungestörten Passanten: null, wenn er keinen Platz
   * hat oder die Zeile ihn noch nicht kennt (dann gilt die Plan-Regel), sonst ob der Betrachter
   * ihn sieht.
   */
  private probeSees(
    index: number,
    bits: Uint8Array,
    rowOk: boolean,
    rowTick: number,
  ): boolean | null {
    const slotOf = this.probeSlotOf;
    if (slotOf === null || !rowOk) return null;
    const slot = slotOf[index]!;
    if (slot < 0 || rowTick < this.probeSince[slot]!) return null;
    return (bits[slot]! & (BIT_POTENTIAL | BIT_LOS)) !== 0;
  }

  private writeNpcSlot(
    frame: VisFrame,
    slot: number,
    flags: number,
    x: number,
    y: number,
    z: number,
    range: number,
  ): void {
    frame.flags[slot] = flags;
    frame.x[slot] = x;
    frame.y[slot] = y;
    frame.z[slot] = z;
    frame.yaw[slot] = 0;
    frame.pitch[slot] = 0;
    frame.reach[slot] = 0;
    frame.hideSpot[slot] = 0;
    frame.viewRange[slot] = range;
    if (slot >= frame.count) frame.count = slot + 1;
  }

  /** Ziel eines Fahrzeugs für interact: dasselbe Objekt, solange das Handle gilt. */
  private vehicleTarget(entry: PooledVehicle): VehicleTarget | undefined {
    const vehicle = entry.vehicle;
    if (this.world.vehicles.get(vehicle.id) !== vehicle) return undefined;
    let target = entry.target;
    if (target === null || target.id !== entry.handle) {
      target = { kind: 'vehicle', id: entry.handle, vehicle, position: { x: 0, y: 0, z: 0 } };
      entry.target = target;
    }
    // Mitte des Fahrzeugs in diesem Tick: Bodenpunkt plus halbe Höhe, gedreht mit der Lage.
    const at = vehicle.state;
    const half = vehicle.def.half.y;
    target.position.x = at.x + 2 * half * (at.qx * at.qy - at.qw * at.qz);
    target.position.y = at.y + half * (1 - 2 * (at.qx * at.qx + at.qz * at.qz));
    target.position.z = at.z + 2 * half * (at.qy * at.qz + at.qw * at.qx);
    return target;
  }

  /** Ziel eines NPCs für interact (Taschendiebstahl, Kurzschließen eines Parkautos). */
  private npcTarget(entry: PooledNpc): NpcTarget | undefined {
    const npcs = this.world.npcs;
    const index = entry.index;
    // Einen Schatten gibt es für den Server nicht (4.4): Er ist kein Ziel.
    if (entry.shadow || !npcs.isLive(index) || npcs.generation[index] !== entry.generation) {
      return undefined;
    }
    let target = entry.target;
    if (target === null || target.id !== entry.handle) {
      target = {
        kind: 'npc',
        id: entry.handle,
        index,
        generation: entry.generation,
        position: { x: 0, y: 0, z: 0 },
      };
      entry.target = target;
    }
    const lift =
      npcs.kind[index] === NPC_PEDESTRIAN
        ? CHEST_HEIGHT
        : (VEHICLES[npcs.model[index] as VehicleModelId]?.half.y ?? NPC_CAR_CENTER);
    target.position.x = npcs.x[index]!;
    target.position.y = npcs.y[index]! + lift;
    target.position.z = npcs.z[index]!;
    return target;
  }

  // -------------------------------------------------------------------------
  // Team, erzwungene Einträge, Handles
  // -------------------------------------------------------------------------

  /** Trägt ein Teammitglied ohne Sichtkontakt als Marker ein, ohne ein Objekt anzulegen. */
  private pushMarker(state: InterestState, target: Player, slot: number): void {
    const index = state.markerCount++;
    const marker = state.team[index];
    if (marker === undefined) {
      state.team[index] = { target, slot };
    } else {
      marker.target = target;
      marker.slot = slot;
    }
  }

  private expireForced(state: InterestState, tick: number): void {
    for (const [id, until] of state.forced) {
      if (until < tick) state.forced.delete(id);
    }
  }

  /** Fester Team-Platz für ein Teammitglied, 0, wenn alle 15 vergeben sind. */
  private teamSlot(state: InterestState, target: Player): number {
    const known = state.teamSlots.get(target.id);
    if (known !== undefined) return known;
    // Ein 16. Teammitglied bekommt keinen Platz und wird wie ein Fremder behandelt.
    if (state.teamSlots.size > TEAM_SLOT_MAX - TEAM_SLOT_MIN) return 0;
    let slot = TEAM_SLOT_MIN;
    for (let taken = true; taken;) {
      taken = false;
      for (const used of state.teamSlots.values()) {
        if (used === slot) {
          taken = true;
          slot++;
          break;
        }
      }
    }
    state.teamSlots.set(target.id, slot);
    return slot;
  }

  /** Legt das Handle eines Eintrags ab: Es bleibt handleReuseTicks lang gesperrt. */
  private retire(state: InterestState, entry: { handle: number; tick: number }): void {
    state.active.delete(entry.handle);
    state.retired.set(entry.handle, entry.tick);
    entry.handle = 0;
  }

  /**
   * Neues, zufälliges Handle: nie eines, das gerade gilt oder bei diesem Betrachter in den
   * letzten handleReuseTicks vergeben war.
   */
  private newHandle(state: InterestState, tick: number): number {
    const reuse = this.world.limits.fog.handleReuseTicks;
    if (state.retired.size > RETIRED_SWEEP) {
      for (const [handle, lastSent] of state.retired) {
        if (tick - lastSent > reuse) state.retired.delete(handle);
      }
    }
    const blocked = (handle: number): boolean => {
      if (state.active.has(handle)) return true;
      const lastSent = state.retired.get(handle);
      if (lastSent === undefined) return false;
      if (tick - lastSent <= reuse) return true;
      state.retired.delete(handle);
      return false;
    };
    const span = HANDLE_MAX - HANDLE_MIN + 1;
    let handle = HANDLE_MIN + this.world.random.int(span);
    for (let attempts = 0; blocked(handle); attempts++) {
      // Nach vielen Treffern auf belegte Handles der Reihe nach weitersuchen: Das endet sicher,
      // weil es weit mehr Handles gibt als Figuren.
      handle =
        attempts < 32
          ? HANDLE_MIN + this.world.random.int(span)
          : handle >= HANDLE_MAX
            ? HANDLE_MIN
            : handle + 1;
    }
    state.active.add(handle);
    return handle;
  }
}
