import { defaultOutfit } from '@heatrush/content';
import {
  ACTION_OK,
  ActionError,
  ActionKind,
  Activity,
  CrimeKind,
  Faction,
  MAX_HEAT,
  PlayerStatus,
  TICK_RATE,
  type ActionCode,
  type ActionMessage,
  type SelfState,
} from '@heatrush/protocol';
import type { Player } from '../world/player';
import type { World } from '../world/world';
import type {
  DispatchApi,
  EntityView,
  HeatApi,
  HeatCause,
  HeatFloorSource,
  InteractSystem,
  InterestSystem,
  LootApi,
  Vehicle,
  VehiclesApi,
} from './api';
import { roundRunning } from './round';
import type { LeaveReason, System } from './system';

/** "In den letzten 30 Sekunden geschossen" (Prompt Kapitel 6). */
export const SHOT_MEMORY_TICKS = 30 * TICK_RATE;
/** Ein Räuber, der eine tödliche Waffe abfeuert, hat mindestens diese Stufe. */
export const LETHAL_SHOT_HEAT = 3;
/** Wer einen Polizisten trifft, hat mindestens diese Stufe. */
export const POLICE_HIT_HEAT = 3;
/** Wer einen Polizisten K. o. setzt, hat mindestens diese Stufe, war er schon dort: MAX_HEAT. */
export const POLICE_KO_HEAT = 4;
/** Gemeldetes Delikt: Kiosk und Geldautomat mindestens 1, Tankstelle mindestens 2, danach +1 bis 4. */
export const CRIME_HEAT_CAP = 4;
/** Rammen eines Polizisten (Kapitel 6): sofort mindestens diese Stufe. */
export const RAM_HEAT = 1;
/** Mitfahrer eines Gesuchten haben diese Untergrenze, bis sie aussteigen (Kapitel 6). */
export const PASSENGER_FLOOR = 1;
/** Eine Prüfung senkt höchstens um so viele Stufen (Kleidungs- und Fahrzeugwechsel zusammen). */
export const MAX_DROP_PER_CHECK = 2;

/** Noch nie geschossen. */
const NEVER = Number.NEGATIVE_INFINITY;
/** seenVehicle: noch nie beobachtet. */
const NOT_SEEN = -1;
/** seenVehicle: zuletzt zu Fuß beobachtet. */
const ON_FOOT = 0;

/** Ursache einer Änderung für die Telemetrie (nur Server, nie an Clients). */
type ChangeCause = HeatCause | 'decay' | 'clear' | 'outfit' | 'floor' | 'vehicleSwap';

export interface HeatState {
  /** Fahndungsstufe 0 bis MAX_HEAT. Polizisten haben immer 0. */
  level: number;
  /** Untergrenzen nach Quelle (z. B. getragene gemeldete Beute). */
  floors: Record<HeatFloorSource, number>;
  /** Tick der nächsten Prüfung zum Absinken (600 ± 150 Ticks nach der letzten). */
  nextCheckTick: number;
  /** Seit der letzten Prüfung beobachtet (Polizei mit Sichtkontakt, Kamera, Hubschrauber). */
  observed: boolean;
  /** Seit der letzten Prüfung gestiegen oder durch einen eigenen Schuss gehalten. */
  raised: boolean;
  /** Tick des letzten eigenen Schusses (jede Waffe). env liest ihn für das Mündungsfeuer. */
  lastShotTick: number;
  /** Kleidungswechsel ohne Beobachtung: Die nächste Prüfung senkt um eine Stufe mehr. */
  disguise: boolean;
  /** Ab diesem Tick ist der nächste Kleidungswechsel erlaubt. */
  outfitReadyTick: number;
  /** Outfit nach einem Kleidungswechsel, -1 = das Standard-Outfit der Seite. */
  outfit: number;
  /** Ein Kleidungswechsel läuft. */
  changing: boolean;
  /** Während des laufenden Kleidungswechsels beobachtet. */
  changeSeen: boolean;
  /** Die Regel nach einem Verbindungsabbruch (Kapitel 9) hat für diese Trennung gegriffen. */
  disconnectHandled: boolean;
  /**
   * Seit M5: Fahrzeug (Vehicle.id) bei der letzten Beobachtung, 0 zu Fuß, -1 noch nie beobachtet.
   * Grundlage des Fahrzeugwechsels.
   */
  seenVehicle: number;
  /** Tick des letzten Einsteigens, -1 zu Fuß. */
  seatTick: number;
  /** Ab diesem Tick darf ein Fahrzeugwechsel wieder eine Stufe mehr senken. */
  swapReadyTick: number;
  /** Ab diesem Tick darf ein Zeuge die Stufe wieder heben (Kapitel 6, 7). */
  witnessReadyTick: number;
}

declare module '../world/player' {
  interface PlayerComponents {
    heat: HeatState;
  }
}

/** Was heat von lifecycle braucht. */
interface StatusSource {
  statusOf(player: Player): PlayerStatus;
}

/** Was heat von arrest braucht: die Verhaftung durch den Server nach Kapitel 9 (M4-F). */
interface AutoArrester {
  autoArrest?(player: Player): void;
}

/**
 * Heat (docs/design/M4.md 4.3), ersetzt wanted aus M2 mit derselben Schnittstelle. Besitzt
 * player.comp.heat.
 *
 * - Absinken nur bei einer Prüfung mit geheimem Zeitpunkt (600 ± 150 Ticks, Prompt 8.2): Die
 *   Stufe sinkt um 1, wenn seit der letzten Prüfung niemand die Figur beobachtet hat und sie
 *   nicht gestiegen ist, nie unter die höchste Untergrenze. Der Client bekommt nur die Stufe,
 *   zwischen zwei Prüfungen ist sein Datenstrom mit und ohne Beobachter gleich.
 * - Beobachtet: Kameras und der Hubschrauber rufen markObserved, dazu prüft heat alle 6 Ticks
 *   den Sichtkontakt (interest.hasLos) jedes lebenden Polizisten. Kein eigener Raycast.
 * - Kleidungswechsel (Aktion ChangeOutfit, nur Crew): 120 Ticks über interact.startAction. Blieb
 *   der Spieler dabei unbeobachtet, sinkt die Stufe bei der nächsten Prüfung um eine Stufe mehr.
 *   Die Wirkung kommt nie sofort, sonst wäre der Wechsel ein Orakel für "werde ich gesehen?".
 * - Die Stufe sehen der Spieler selbst und Polizisten mit Sichtkontakt oder Zuteilung zu seinem
 *   Einsatz (Prompt 8.2), sonst niemand.
 */
export class HeatSystem implements HeatApi {
  readonly name = 'heat';
  readonly actions = [ActionKind.ChangeOutfit] as const;
  private world!: World;
  private interest: InterestSystem | undefined;
  private life: StatusSource | undefined;
  private interact: InteractSystem | undefined;
  private dispatch: DispatchApi | undefined;
  private loot: LootApi | undefined;
  private arrest: AutoArrester | undefined;
  private round: System | undefined;
  private vehicles: VehiclesApi | undefined;
  /** Lebende Polizisten in der Welt, pro Tick einmal gesammelt (Arbeitsfeld, legt nichts an). */
  private readonly cops: Player[] = [];

  init(world: World): void {
    this.world = world;
    this.interest = world.findSystem<InterestSystem>('interest');
    this.life = world.findSystem<StatusSource & System>('lifecycle');
    this.interact = world.findSystem<InteractSystem>('interact');
    this.dispatch = world.findSystem<DispatchApi>('dispatch');
    this.loot = world.findSystem<LootApi>('loot');
    this.arrest = world.findSystem<AutoArrester & System>('arrest');
    this.round = world.findSystem('round');
    this.vehicles = world.findSystem<VehiclesApi & System>('vehicles');
  }

  onJoin(player: Player, resumed: boolean): void {
    if (resumed) {
      // Eine neue Verbindung beginnt eine neue Frist nach Kapitel 9.
      const heat = player.comp.heat;
      heat.disconnectHandled = false;
      // Offline ausgefallene Prüfung: neu würfeln statt sofort prüfen. Beobachtet und gestiegen
      // bleiben stehen, ein Reconnect wäscht nichts weg.
      if (heat.nextCheckTick <= this.world.tick) heat.nextCheckTick = this.nextCheck();
      return;
    }
    player.comp.heat = {
      level: 0,
      floors: { reportedLoot: 0, reportedVehicle: 0, passenger: 0 },
      nextCheckTick: this.nextCheck(),
      observed: false,
      raised: false,
      lastShotTick: NEVER,
      disguise: false,
      outfitReadyTick: 0,
      outfit: -1,
      changing: false,
      changeSeen: false,
      disconnectHandled: false,
      seenVehicle: NOT_SEEN,
      seatTick: -1,
      swapReadyTick: 0,
      witnessReadyTick: 0,
    };
  }

  /**
   * Endet die Reconnect-Frist, bevor heat die Regel aus Kapitel 9 angewandt hat (Standard: beide
   * 1.800 Ticks, der Shard räumt vor den Systemen), greift sie hier.
   *
   * Ein provozierter Rauswurf (ein kaputtes Byte kurz vor den Handschellen) nimmt die Figur sofort
   * aus der Welt. Mit Heat ≥ 1 bleibt die Beute wie nach einem Abbruch als Tasche liegen, statt
   * zu verfallen: Sonst entzöge das Byte sie der Sicherstellung. Keine Verhaftung durch den
   * Server (die Figur ist weg, lifecycle setzt sie beim Wiederkommen in die Zelle) und keine
   * Prämie. heat steht vor loot: loot.onLeave findet danach nichts mehr zum Ausbuchen.
   */
  onLeave(player: Player, reason: LeaveReason): void {
    const heat = player.comp.heat;
    if (heat.disconnectHandled) return;
    if (reason === 'expired') {
      this.disconnectRule(player);
    } else if (reason === 'kicked') {
      heat.disconnectHandled = true;
      if (heat.level >= 1) this.loot?.dropAll(player, 'disconnect');
    }
  }

  /** Nach Tod und Zelle gilt immer Heat 0 (Prompt Kapitel 6). */
  onRespawn(player: Player): void {
    this.clear(player);
    player.comp.heat.lastShotTick = NEVER;
  }

  tick(tick: number): void {
    const limits = this.world.limits.heat;
    const observeTicks = Math.max(1, limits.observeTicks);
    this.collectCops();
    for (const player of this.world.players.values()) {
      const heat = player.comp.heat;
      if (
        !player.connected &&
        !heat.disconnectHandled &&
        tick - player.disconnectedAtTick >= limits.disconnectArrestTicks
      ) {
        this.disconnectRule(player);
      }
      // Sichtkontakt zählt nur, wo er etwas bewirkt: mit Heat oder während des Umziehens.
      // Versetzt pro Spieler, damit nicht alle Prüfungen in denselben Tick fallen.
      if (
        (heat.level > 0 || heat.changing) &&
        player.faction === Faction.Crew &&
        (tick + player.id) % observeTicks === 0 &&
        this.seenByPolice(player)
      ) {
        this.markObserved(player);
      }
      // Offline sinkt nichts: Sonst wartete ein Abbruch mit Heat 1 die Prüfung ab und entginge
      // der Verhaftung nach Kapitel 9.
      if (player.connected && tick >= heat.nextCheckTick) this.check(player, heat);
    }
  }

  writeSelf(player: Player, out: SelfState): void {
    out.heat = player.comp.heat.level;
  }

  /**
   * Was andere sehen: das Outfit nach einem Kleidungswechsel. Die Fahndungsstufe nur Polizisten
   * mit echtem Sichtkontakt oder Zuteilung zum Einsatz der Figur (Prompt 8.2, docs/design/M4.md
   * 2.4). Alle anderen bekommen 0, auch Polizisten, die die Figur nur im Vorhaltepuffer haben.
   */
  writeEntity(viewer: Player, target: Player, out: EntityView): void {
    const heat = target.comp.heat;
    if (heat.outfit >= 0) out.outfit = heat.outfit;
    if (heat.level === 0 || viewer.faction !== Faction.Police) return;
    if (
      this.interest?.hasLos(viewer, target) === true ||
      this.dispatch?.isAssigned(viewer, target) === true
    ) {
      out.heat = heat.level;
    }
  }

  /**
   * Kleidungswechsel (docs/design/M4.md 4.3, ENTSCHEIDUNGEN M4-2): nur Crew, 4 s stehen, alle
   * 2 Minuten. Die Antwort sagt nie etwas über Beobachtung: Ob der Wechsel unbemerkt blieb,
   * zeigt erst die nächste reguläre Prüfung.
   */
  onAction(player: Player, action: ActionMessage): ActionCode {
    if (action.kind !== ActionKind.ChangeOutfit) return ActionError.Unsupported;
    const heat = player.comp.heat;
    if (player.faction !== Faction.Crew || !roundRunning(this.round)) {
      return ActionError.InvalidState;
    }
    if (this.life !== undefined && this.life.statusOf(player) !== PlayerStatus.Alive) {
      return ActionError.InvalidState;
    }
    const outfit = action.a;
    const current = heat.outfit >= 0 ? heat.outfit : defaultOutfit(player.side);
    if (outfit === current) return ActionError.InvalidState;
    if (heat.changing || this.interact?.busy(player) === true) return ActionError.Busy;
    if (this.world.tick < heat.outfitReadyTick) return ActionError.TooEarly;
    const interact = this.interact;
    if (!interact) return ActionError.Unsupported;
    const limits = this.world.limits.heat;
    const denied = interact.startAction(
      player,
      null,
      { ticks: limits.outfitTicks, activity: Activity.Outfit, range: 0 },
      () => {
        heat.changing = false;
        heat.outfit = outfit;
        heat.outfitReadyTick = this.world.tick + limits.outfitCooldownTicks;
        // Wirkt erst bei der nächsten Prüfung. Ein späterer Anstieg hebt sie wieder auf.
        heat.disguise = !heat.changeSeen;
      },
      () => {
        heat.changing = false;
      },
    );
    if (denied === 'busy') return ActionError.Busy;
    if (denied !== null) return ActionError.InvalidState;
    heat.changing = true;
    heat.changeSeen = false;
    return ACTION_OK;
  }

  heatOf(player: Player): number {
    return player.comp.heat.level;
  }

  shotRecently(player: Player): boolean {
    return this.world.tick - player.comp.heat.lastShotTick <= SHOT_MEMORY_TICKS;
  }

  /** Tabelle aus docs/design/M4.md 4.3. Die Obergrenze 3 durch Kameras gilt hier mit. */
  raise(player: Player, cause: HeatCause): void {
    const level = player.comp.heat.level;
    switch (cause) {
      case 'kiosk':
      case 'atm':
        this.lift(player, level >= 1 ? Math.min(CRIME_HEAT_CAP, level + 1) : 1, cause);
        return;
      case 'gasStation':
        this.lift(player, level >= 2 ? Math.min(CRIME_HEAT_CAP, level + 1) : 2, cause);
        return;
      case 'camera':
        if (level < this.world.limits.heat.cameraMaxHeat) this.lift(player, level + 1, cause);
        return;
      case 'lethalShot':
        this.lift(player, LETHAL_SHOT_HEAT, cause);
        return;
      case 'policeHit':
        this.lift(player, POLICE_HIT_HEAT, cause);
        return;
      case 'policeKo':
        this.lift(player, level >= POLICE_KO_HEAT ? MAX_HEAT : POLICE_KO_HEAT, cause);
        return;
      case 'witness': {
        // Kapitel 6, 7: +1, durch Zeugen höchstens bis 2, pro Täter einmal in 900 Ticks.
        // pedestrians drosselt schon selbst, heat hält die Regel trotzdem allein ein.
        const ped = this.world.limits.ped;
        const heat = player.comp.heat;
        if (level >= ped.witnessMaxHeat || this.world.tick < heat.witnessReadyTick) return;
        heat.witnessReadyTick = this.world.tick + ped.witnessCooldownTicks;
        this.lift(player, level + 1, cause);
        return;
      }
      case 'passenger':
        this.lift(player, PASSENGER_FLOOR, cause);
        return;
      case 'ram':
        // Kapitel 6: Wer einen Polizisten rammt, hat sofort mindestens Heat 1.
        this.lift(player, RAM_HEAT, cause);
        return;
    }
  }

  raiseTo(player: Player, level: number): void {
    this.lift(player, level, 'floor');
  }

  /**
   * Setzt eine Untergrenze. Getragene gemeldete Beute hält mindestens Heat 1, auch beim neuen
   * Träger sofort (Kapitel 6: Heat 0 ist kein Schutzschild). Ablegen löscht nur die Grenze und
   * senkt die Stufe nicht.
   */
  setFloor(player: Player, source: HeatFloorSource, level: number): void {
    if (player.faction === Faction.Police) return;
    const heat = player.comp.heat;
    heat.floors[source] = clampHeat(level);
    if (heat.level < heat.floors[source]) {
      this.lift(player, heat.floors[source], 'floor');
    } else if (heat.floors[source] > 0) {
      // Die Stufe stand schon darüber: Der neue Träger gehört trotzdem zum Einsatz der Beute
      // (Kapitel 6). dispatch prüft selbst, ob er schon Täter ist.
      this.dispatch?.onHeat(player, heat.level);
    }
  }

  /**
   * Seit M5 (docs/design/M5.md 4.10): Wer mit einem Insassen ab Heat 1 im selben Fahrzeug sitzt,
   * hat die Untergrenze 1, bis er aussteigt (Kapitel 6). Mitfahrer bekommen sie sofort, auch der
   * Fahrer eines Gesuchten (Abschnitt 7 „Heat im Fahrzeug“: Heat 0 ist im Auto kein Schutz).
   *
   * Die Grenze hält bis zum eigenen Aussteigen: Steigt der Gesuchte aus, behalten die anderen sie.
   * So wäscht kurzes Aussteigen und Wiedereinsteigen des Gesuchten niemanden rein. Steigt die
   * Stufe eines Insassen während der Fahrt über 0, gilt die Regel sofort für alle (changed).
   */
  onSeat(player: Player, vehicle: Vehicle | null): void {
    const heat = player.comp.heat;
    if (vehicle === null) {
      heat.seatTick = -1;
      if (heat.floors.passenger !== 0) this.setFloor(player, 'passenger', 0);
      return;
    }
    heat.seatTick = this.world.tick;
    this.spreadPassengerFloor(vehicle, player);
  }

  markObserved(player: Player): void {
    const heat = player.comp.heat;
    heat.observed = true;
    // Fahrzeug bei der Beobachtung: Ein späterer Wechsel zählt nur gegen dieses (4.10).
    heat.seenVehicle = player.mount?.vehicle ?? ON_FOOT;
    if (heat.changing) heat.changeSeen = true;
  }

  clear(player: Player): void {
    const heat = player.comp.heat;
    const from = heat.level;
    heat.level = 0;
    heat.floors.reportedLoot = 0;
    heat.floors.reportedVehicle = 0;
    heat.floors.passenger = 0;
    heat.observed = false;
    heat.raised = false;
    heat.disguise = false;
    heat.seenVehicle = NOT_SEEN;
    if (from !== 0) this.changed(player, from, 'clear');
  }

  setHeat(player: Player, level: number): void {
    const heat = player.comp.heat;
    const from = heat.level;
    heat.level = player.faction === Faction.Police ? 0 : clampHeat(level);
    if (heat.level > from) {
      heat.raised = true;
      heat.disguise = false;
    }
    if (heat.level !== from) this.changed(player, from, 'floor');
  }

  /**
   * Der Spieler hat geschossen (combat ruft das bei jedem Schuss). Merkt den Schuss für
   * shotRecently und hält die Stufe bis zur nächsten Prüfung (wie in M2: Wer schießt, sinkt
   * nicht). Ein Räuber mit tödlicher Waffe hat danach mindestens 3.
   */
  onShot(shooter: Player, lethal: boolean): void {
    const heat = shooter.comp.heat;
    heat.lastShotTick = this.world.tick;
    heat.raised = true;
    if (!lethal || shooter.faction !== Faction.Crew) return;
    this.raise(shooter, 'lethalShot');
    // Schüsse eines Räubers mit tödlicher Waffe sind ein Vorfall für die Einsatzzuteilung
    // (docs/design/M4.md 4.5). Den Ort rundet dispatch auf die Mitte der Rasterzelle.
    this.dispatch?.report(CrimeKind.Shots, shooter.state, [shooter]);
  }

  /**
   * Der Schütze hat victim getroffen (combat). Wer einen Polizisten trifft, hat mindestens 3
   * und wird als Angriff auf die Polizei gemeldet, auch wenn der Treffer nichts bewirkt.
   */
  onHit(shooter: Player, victim: Player): void {
    if (victim.faction !== Faction.Police || shooter.faction !== Faction.Crew) return;
    this.raise(shooter, 'policeHit');
    this.dispatch?.report(CrimeKind.AssaultOnPolice, shooter.state, [shooter]);
  }

  // -------------------------------------------------------------------------

  /** Hebt auf mindestens level. Senkt nie. Polizisten bekommen keine Heat. */
  private lift(player: Player, level: number, cause: ChangeCause): void {
    if (player.faction === Faction.Police) return;
    const heat = player.comp.heat;
    const target = clampHeat(level);
    if (target <= heat.level) return;
    const from = heat.level;
    heat.level = target;
    heat.raised = true;
    // Wer nach dem Umziehen wieder auffällt, ist erkannt: Der Wechsel bringt nichts mehr.
    heat.disguise = false;
    this.changed(player, from, cause);
  }

  /**
   * Reguläre Prüfung. Die Stufe sinkt um 1, wenn seit der letzten Prüfung niemand beobachtet hat
   * und sie nicht gestiegen ist, dazu um 1 nach einem unbeobachteten Kleidungswechsel (Prompt
   * Kapitel 6: "sinkt nur außerhalb der Sicht ... und durch Kleidungswechsel"). Seit M5 auch um 1
   * mehr nach einem unbeobachteten Fahrzeugwechsel (vehicleSwap). Zusammen höchstens 2, nie unter
   * die höchste Untergrenze. Danach beginnt ein neues Intervall mit neuem, geheimem Zeitpunkt.
   */
  private check(player: Player, heat: HeatState): void {
    const base = !heat.observed && !heat.raised ? 1 : 0;
    let drop = base;
    const disguised = heat.disguise;
    if (disguised) drop++;
    let swapped = false;
    if (base === 1 && drop < MAX_DROP_PER_CHECK && heat.level > floorOf(heat)) {
      swapped = this.vehicleSwapped(player, heat);
      if (swapped) drop++;
    }
    drop = Math.min(MAX_DROP_PER_CHECK, drop);
    const floor = floorOf(heat);
    if (drop > 0 && heat.level > floor) {
      const from = heat.level;
      heat.level = Math.max(floor, heat.level - drop);
      if (swapped) {
        heat.swapReadyTick = this.world.tick + this.world.limits.heat.vehicleSwapCooldownTicks;
      }
      // swapped schließt disguised aus (die Kleidung füllt MAX_DROP_PER_CHECK schon allein), also
      // ist die Ursache eindeutig. Eigene Ursache, damit die Auswertung (4.11) Wechsel zählen kann.
      this.changed(player, from, swapped ? 'vehicleSwap' : disguised ? 'outfit' : 'decay');
    }
    heat.observed = false;
    heat.raised = false;
    heat.disguise = false;
    heat.nextCheckTick = this.nextCheck();
  }

  /**
   * Fahrzeugwechsel (docs/design/M5.md 4.10): Der Spieler sitzt seit mindestens 150 Ticks in einem
   * anderen Fahrzeug als bei der letzten Beobachtung, und seitdem hat ihn niemand gesehen (sonst
   * wäre seenVehicle dieses Fahrzeug). Zuletzt zu Fuß oder nie gesehen zählt nicht: Ein Wechsel
   * braucht ein Fahrzeug, nach dem die Polizei sucht. Einmal in 3.600 Ticks.
   */
  private vehicleSwapped(player: Player, heat: HeatState): boolean {
    const mount = player.mount;
    if (mount === null || heat.seenVehicle <= ON_FOOT || mount.vehicle === heat.seenVehicle) {
      return false;
    }
    const tick = this.world.tick;
    const unseen = this.world.limits.heat.vehicleSwapUnseenTicks;
    if (heat.seatTick < 0 || tick - heat.seatTick < unseen) return false;
    return tick >= heat.swapReadyTick;
  }

  /** Nächster Prüfzeitpunkt: checkTicks ± checkJitterTicks, gewürfelt mit world.random. */
  private nextCheck(): number {
    const { checkTicks, checkJitterTicks } = this.world.limits.heat;
    const jitter = Math.max(0, Math.floor(checkJitterTicks));
    const offset = jitter === 0 ? 0 : this.world.random.int(2 * jitter + 1) - jitter;
    return this.world.tick + Math.max(1, checkTicks + offset);
  }

  private collectCops(): void {
    const cops = this.cops;
    cops.length = 0;
    for (const player of this.world.players.values()) {
      if (player.faction !== Faction.Police || player.detached) continue;
      if (this.life !== undefined && this.life.statusOf(player) !== PlayerStatus.Alive) continue;
      cops.push(player);
    }
  }

  private seenByPolice(player: Player): boolean {
    const interest = this.interest;
    if (!interest || player.detached) return false;
    for (const cop of this.cops) {
      if (interest.hasLos(cop, player)) return true;
    }
    return false;
  }

  /**
   * Kapitel 9: 1.800 Ticks nach dem Abbruch gilt ein Gesuchter als verhaftet, ohne Prämie, die
   * Beute bleibt als Tasche liegen. Bei Heat 0 verschwindet die Figur einfach, ihre Beute bucht
   * loot beim Verlassen aus (voidItems). Wegtrennen wäscht also niemanden rein.
   */
  private disconnectRule(player: Player): void {
    const heat = player.comp.heat;
    heat.disconnectHandled = true;
    if (heat.level < 1) return;
    this.loot?.dropAll(player, 'disconnect');
    this.arrest?.autoArrest?.(player);
  }

  /** Meldet eine Änderung an dispatch und an die Telemetrie (nie an Clients). */
  private changed(player: Player, from: number, cause: ChangeCause): void {
    const to = player.comp.heat.level;
    this.world.telemetry.emit({
      type: 'heat_change',
      tick: this.world.tick,
      uid: player.uid,
      from,
      to,
      cause,
    });
    this.dispatch?.onHeat(player, to);
    // Mitfahrer-Regel während der Fahrt: Wer gesucht wird, gibt die Untergrenze sofort weiter.
    if (from === 0 && to > 0 && player.mount !== null) {
      const vehicle = this.vehicles?.vehicleOf(player);
      if (vehicle !== undefined) this.spreadPassengerFloor(vehicle, player);
    }
  }

  /**
   * Untergrenze 1 für jeden Insassen, der mit einem anderen Insassen ab Heat 1 sitzt. Senkt nie:
   * Die Grenze fällt erst beim eigenen Aussteigen (onSeat mit null). Endet, weil jede Runde eine
   * Grenze von 0 auf 1 setzt und es höchstens 4 Sitze gibt.
   */
  private spreadPassengerFloor(vehicle: Vehicle, entering: Player): void {
    // Selten (Einsteigen, Stufe über 0): eine kleine Liste pro Aufruf ist hier kein Problem.
    const riders: Player[] = [];
    for (const id of vehicle.seats) {
      const occupant = id === 0 ? undefined : this.world.players.get(id);
      if (occupant !== undefined && !riders.includes(occupant)) riders.push(occupant);
    }
    if (!riders.includes(entering) && entering.mount !== null) riders.push(entering);
    for (const occupant of riders) {
      if (occupant.faction === Faction.Police) continue;
      if (occupant.comp.heat.floors.passenger >= PASSENGER_FLOOR) continue;
      const wanted = riders.some((other) => other !== occupant && other.comp.heat.level >= 1);
      if (wanted) this.setFloor(occupant, 'passenger', PASSENGER_FLOOR);
    }
  }
}

function floorOf(heat: HeatState): number {
  return Math.max(heat.floors.reportedLoot, heat.floors.reportedVehicle, heat.floors.passenger);
}

function clampHeat(level: number): number {
  if (!Number.isFinite(level)) return 0;
  return Math.max(0, Math.min(MAX_HEAT, Math.floor(level)));
}
