import type { LevelDef } from '@heatrush/content';
import { EventType, type ServerEvent } from '@heatrush/protocol';
import type { SimWorld } from '@heatrush/sim';
import { isLoopContent } from '../content/loop.server';
import type { ServerLevelDef } from '../content/types';
import { ImmediateLedgerQueue } from '../ledger/queue';
import type { LedgerQueue, ShardLedgerQueue } from '../ledger/types';
import type { Limits } from '../limits';
import type { OutgoingEvent } from '../net/events';
import type { CaptureSink } from '../net/interest';
import type { GarageDef, WorldObject } from '../systems/api';
import type { System } from '../systems/system';
import { StatCounters, type TelemetrySink, type ViolationKind } from '../telemetry';
import type { Pvs, VisibilityBackend } from '../visibility/types';
import { NpcStore } from './npcs';
import type { Player } from './player';
import type { RandomSource } from './random';
import type { Vehicle } from './vehicle';

export interface WorldOptions {
  sim: SimWorld;
  random: RandomSource;
  telemetry: TelemetrySink;
  limits: Limits;
  /** Uhr in Millisekunden, nur für Telemetrie und Latenzmessung. */
  now: () => number;
  /** Server-Daten des Levels (Container, Höhenlagen). */
  content: ServerLevelDef;
  /** Tabelle "welche Zelle kann welche sehen". */
  pvs: Pvs;
  /** Sichtbarkeitsberechnung (im Haupt-Thread oder im Worker). */
  visibility: VisibilityBackend;
  /** Mitschnitt von Interest-Protokoll und gesendeten Bytes (Abnahme, Replays). Ohne Angabe keiner. */
  capture?: CaptureSink;
  /** Meldet einen Verstoß eines Spielers an den Shard (Punktestand, Rauswurf). */
  onViolation?: (player: Player, kind: ViolationKind, weight: number, detail?: string) => void;
  /** Ledger-Warteschlange (seit M4). Standard: das Gerüst, das jede Buchung bestätigt. */
  ledger?: ShardLedgerQueue;
}

declare module '../content/types' {
  interface ServerLevelDef {
    /**
     * Seit M5: Garagen mit Stellplatz (docs/design/M5.md 4.2). Nur im Server: Der Client erfährt
     * eine Garage erst aus Zellen mit Sicht. Ohne Angabe: keine.
     */
    garages?: readonly GarageDef[];
  }
}

/** Baut die Liste aller Welt-Objekte aus den öffentlichen und den Server-Daten des Levels. */
function collectObjects(level: LevelDef, content: ServerLevelDef): Map<number, WorldObject> {
  const objects = new Map<number, WorldObject>();
  const add = (object: WorldObject): void => {
    if (objects.has(object.id)) throw new Error(`Objekt-ID ${object.id} ist doppelt vergeben`);
    objects.set(object.id, object);
  };
  for (const def of level.doors ?? []) {
    const [x, y, z] = def.center;
    add({ kind: 'door', id: def.id, position: { x, y, z }, def });
  }
  for (const def of level.hideSpots ?? []) {
    // Zielpunkt ist die Front des Verstecks auf Griffhöhe: Der Anker selbst liegt im Quader.
    const [x, y, z] = def.slit.origin;
    add({ kind: 'hideSpot', id: def.id, position: { x, y, z }, def });
  }
  for (const def of content.containers) {
    const [x, y, z] = def.position;
    add({ kind: 'container', id: def.id, position: { x, y, z }, def });
  }
  // Seit M4: Delikt-Ziele (nur in Leveln mit Daten für den Crime-Loop).
  if (isLoopContent(content)) {
    for (const def of content.crimeTargets) {
      const [x, y, z] = def.position;
      add({ kind: 'crimeTarget', id: def.id, position: { x, y, z }, def });
    }
  }
  // Seit M5: Garagen. Der Zielpunkt ist der Schalter, nicht der Stellplatz.
  for (const def of content.garages ?? []) {
    add({ kind: 'garage', id: def.id, position: { ...def.position }, def });
  }
  return objects;
}

/**
 * Ereignisse, die eine Entität oder einen Ort nennen. Sie dürfen nie an alle oder an eine ganze
 * Seite gehen: Das wäre ein Radar an Fog-of-War vorbei (docs/design/M3.md 4.5).
 */
function namesEntityOrPlace(event: ServerEvent): boolean {
  // Seit M4 auch Incident, Payout, LootLost und Booking: Ort eines Einsatzes und Bilanz einer
  // Figur gehören nie an alle.
  switch (event.type) {
    case EventType.Shot:
    case EventType.Died:
    case EventType.Arrested:
    case EventType.Stunned:
    case EventType.Damage:
    case EventType.Sound:
    case EventType.Contents:
    case EventType.Incident:
    case EventType.Payout:
    case EventType.LootLost:
    case EventType.Booking:
    case EventType.Crash:
    case EventType.VehicleDamage:
      // Seit M5 auch Aufprall und Schaden am Fahrzeug: Sie nennen ein Fahrzeug.
      return true;
    default:
      return false;
  }
}

/**
 * Obergrenze für Ereignisse, die in einem Tick auf die Verteilung warten. Schützt vor einem
 * fehlerhaften System, das in einer Schleife sendet. Pro Client gehen ohnehin höchstens 32 raus.
 */
export const MAX_PENDING_EVENTS = 8192;

/**
 * Der gesamte Zustand einer Runde. Genau eine Instanz pro Shard. Systeme bekommen sie in init
 * und lesen daraus Tick, Level, Spieler und Zufall. Verbindungen kennt die Welt nicht.
 */
export class World {
  readonly level: LevelDef;
  readonly sim: SimWorld;
  /** Einziger erlaubter Zufall im Server. */
  readonly random: RandomSource;
  readonly telemetry: TelemetrySink;
  readonly limits: Limits;
  /** Server-Daten des Levels: Container und Höhenlagen. Nie an Clients. */
  readonly content: ServerLevelDef;
  /** Alle Türen, Verstecke und Container nach ihrer Objekt-ID. */
  readonly objects: ReadonlyMap<number, WorldObject>;
  readonly pvs: Pvs;
  readonly visibility: VisibilityBackend;
  /** Mitschnitt für Abnahme und Auswertung, null im normalen Betrieb. */
  readonly capture: CaptureSink | null;
  /**
   * Ledger-Warteschlange (seit M4, docs/design/M4.md 4.1). Systeme reihen im Tick nur ein. Das
   * Ergebnis kommt in Schritt 0 eines späteren Ticks über System.onLedger.
   */
  readonly ledger: LedgerQueue;
  /** Dieselbe Warteschlange mit pump und drain, nur für shard.ts. */
  readonly ledgerQueue: ShardLedgerQueue;
  /** Zähler, die Systeme im Tick nur hochzählen (siehe Shard.drainStats). */
  readonly stats = new StatCounters();
  /** Ereignisse, die wegen MAX_PENDING_EVENTS verworfen wurden. */
  droppedEvents = 0;
  /**
   * Instanziierte NPCs (seit M5, docs/design/M5.md 4.1). Besitzer: traffic (Fahrzeuge) und
   * pedestrians (Passanten). Alle anderen lesen nur.
   */
  readonly npcs = new NpcStore();

  private currentTick = 0;
  private readonly clock: () => number;
  private readonly onViolation: WorldOptions['onViolation'];
  private readonly playerMap = new Map<number, Player>();
  private readonly vehicleMap = new Map<number, Vehicle>();
  private readonly systemMap = new Map<string, System>();
  private systemList: readonly System[] = [];
  private outbox: OutgoingEvent[] = [];

  constructor(options: WorldOptions) {
    this.sim = options.sim;
    this.level = options.sim.level;
    this.random = options.random;
    this.telemetry = options.telemetry;
    this.limits = options.limits;
    this.clock = options.now;
    this.content = options.content;
    this.objects = collectObjects(this.level, options.content);
    this.pvs = options.pvs;
    this.visibility = options.visibility;
    this.capture = options.capture ?? null;
    this.onViolation = options.onViolation;
    this.ledgerQueue = options.ledger ?? new ImmediateLedgerQueue();
    this.ledger = this.ledgerQueue;
  }

  /** Zuletzt begonnener Tick. */
  get tick(): number {
    return this.currentTick;
  }

  /** Alle Figuren in der Welt nach Shard-ID, auch solche ohne Verbindung (Reconnect-Frist). */
  get players(): ReadonlyMap<number, Player> {
    return this.playerMap;
  }

  /**
   * Alle Fahrzeuge nach Vehicle.id (seit M5): Spielerfahrzeuge, Sperren und voll simulierte
   * NPC-Fahrzeuge. Besitzer ist das System vehicles, nur es trägt ein und aus.
   */
  get vehicles(): ReadonlyMap<number, Vehicle> {
    return this.vehicleMap;
  }

  /** Alle Systeme in Tick-Reihenfolge. */
  get systems(): readonly System[] {
    return this.systemList;
  }

  /** Millisekunden, nur für Telemetrie und Latenzmessung. Spielzeit läuft in Ticks. */
  now(): number {
    return this.clock();
  }

  /**
   * Ein Spieler hat gegen eine Regel verstoßen, die nur ein veränderter Client verletzt (z. B.
   * ein Ziel genannt, das ihm nie übertragen wurde). Der Shard zählt Punkte und trennt notfalls.
   */
  violate(player: Player, kind: ViolationKind, weight: number, detail?: string): void {
    this.onViolation?.(player, kind, weight, detail);
  }

  /**
   * Ereignis an Clients. Verteilt wird am Ende des Ticks (net), nie sofort.
   * Ein Ereignis mit Entität oder Ort an alle oder an eine ganze Seite ist ein Fehler im
   * aufrufenden System und wirft: Es ginge am Fog-of-War vorbei.
   */
  emit(event: OutgoingEvent): void {
    if (
      (event.to.kind === 'all' || event.to.kind === 'faction') &&
      (namesEntityOrPlace(event.event) ||
        (event.veiled !== undefined && namesEntityOrPlace(event.veiled)))
    ) {
      throw new Error(
        `Ereignis ${event.event.type} nennt eine Entität oder einen Ort und darf nicht an "${event.to.kind}" gehen`,
      );
    }
    if (this.outbox.length >= MAX_PENDING_EVENTS) {
      this.droppedEvents++;
      return;
    }
    this.outbox.push(event);
  }

  /** Ein anderes System. Wirft, wenn es kein System mit diesem Namen gibt. */
  system<T extends System>(name: string): T {
    const system = this.systemMap.get(name);
    if (!system) throw new Error(`Unbekanntes System "${name}"`);
    return system as T;
  }

  /** Wie system(), aber undefined statt Ausnahme (für Systeme, die es nicht immer gibt). */
  findSystem<T extends System>(name: string): T | undefined {
    return this.systemMap.get(name) as T | undefined;
  }

  // -------------------------------------------------------------------------
  // Nur für shard.ts
  // -------------------------------------------------------------------------

  /** Trägt die Systeme in fester Reihenfolge ein und ruft danach init für jedes auf. */
  installSystems(systems: readonly System[]): void {
    if (this.systemList.length > 0) throw new Error('Systeme sind schon eingetragen');
    for (const system of systems) {
      if (this.systemMap.has(system.name)) {
        throw new Error(`System "${system.name}" ist doppelt eingetragen`);
      }
      this.systemMap.set(system.name, system);
    }
    this.systemList = [...systems];
    for (const system of this.systemList) system.init?.(this);
  }

  /** Beginnt den nächsten Tick und liefert seine Nummer. */
  advanceTick(): number {
    this.currentTick++;
    return this.currentTick;
  }

  addPlayer(player: Player): void {
    if (this.playerMap.has(player.id)) throw new Error(`Spieler-ID ${player.id} ist belegt`);
    this.playerMap.set(player.id, player);
  }

  removePlayer(player: Player): void {
    this.playerMap.delete(player.id);
  }

  // -------------------------------------------------------------------------
  // Nur für das System vehicles
  // -------------------------------------------------------------------------

  addVehicle(vehicle: Vehicle): void {
    if (this.vehicleMap.has(vehicle.id)) throw new Error(`Fahrzeug-ID ${vehicle.id} ist belegt`);
    this.vehicleMap.set(vehicle.id, vehicle);
  }

  removeVehicle(vehicle: Vehicle): void {
    this.vehicleMap.delete(vehicle.id);
  }

  /** Alle wartenden Ereignisse, in der Reihenfolge von emit. Danach ist der Ausgang leer. */
  drainEvents(): OutgoingEvent[] {
    const events = this.outbox;
    this.outbox = [];
    return events;
  }
}
