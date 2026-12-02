import type { LevelDef } from '@heatrush/content';
import type { SimWorld } from '@heatrush/sim';
import type { Limits } from '../limits';
import type { OutgoingEvent } from '../net/events';
import type { System } from '../systems/system';
import type { TelemetrySink } from '../telemetry';
import type { Player } from './player';
import type { RandomSource } from './random';

export interface WorldOptions {
  sim: SimWorld;
  random: RandomSource;
  telemetry: TelemetrySink;
  limits: Limits;
  /** Uhr in Millisekunden, nur für Telemetrie und Latenzmessung. */
  now: () => number;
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
  /** Ereignisse, die wegen MAX_PENDING_EVENTS verworfen wurden. */
  droppedEvents = 0;

  private currentTick = 0;
  private readonly clock: () => number;
  private readonly playerMap = new Map<number, Player>();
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
  }

  /** Zuletzt begonnener Tick. */
  get tick(): number {
    return this.currentTick;
  }

  /** Alle Figuren in der Welt nach Shard-ID, auch solche ohne Verbindung (Reconnect-Frist). */
  get players(): ReadonlyMap<number, Player> {
    return this.playerMap;
  }

  /** Alle Systeme in Tick-Reihenfolge. */
  get systems(): readonly System[] {
    return this.systemList;
  }

  /** Millisekunden, nur für Telemetrie und Latenzmessung. Spielzeit läuft in Ticks. */
  now(): number {
    return this.clock();
  }

  /** Ereignis an Clients. Verteilt wird am Ende des Ticks (net), nie sofort. */
  emit(event: OutgoingEvent): void {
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

  /** Alle wartenden Ereignisse, in der Reihenfolge von emit. Danach ist der Ausgang leer. */
  drainEvents(): OutgoingEvent[] {
    const events = this.outbox;
    this.outbox = [];
    return events;
  }
}
