import {
  CrimeKind,
  EventType,
  ExtractPhase,
  Faction,
  HELICOPTER_ID,
  IncidentState,
  PlayerStatus,
  SEEN_AGE_NONE,
  SoundKind,
  TICK_RATE,
  VEHICLE_MODEL_MAX,
  VEHICLE_PAINT_COUNT,
  quantizeMarker,
  type IncidentEvent,
} from '@heatrush/protocol';
import { HEAD_HEIGHT, dispatchSize, type Vec3 } from '@heatrush/sim';
import { isLoopContent, type ExtractionPointDef } from '../content/loop.server';
import type { IncidentEnd } from '../telemetry';
import { sameTeam, type Player } from '../world/player';
import type { World } from '../world/world';
import type {
  DispatchApi,
  HeatApi,
  InterestSystem,
  LootApi,
  SightingSource,
  SoundSystem,
  VehiclesApi,
} from './api';
import { roundRunning } from './round';
import type { LeaveReason, System } from './system';

export interface DispatchState {
  /** Einsatz, dem die Figur angehört (Täter oder Zugeteilter), 0 = keiner. */
  incident: number;
  /** Zugeteilte: Seit dem letzten Incident an sie hat sich das Lagebild geändert. */
  dirty: boolean;
  /** Zugeteilte: Tick des letzten Incident an sie. */
  lastEventTick: number;
  /** Freie Polizisten: Ticks Sichtkontakt zu einem Täter des Einsatzes sightIncident. */
  sightTicks: number;
  sightIncident: number;
  /** Täter: letzter Einsatz (Art und Ort), für den neuen Träger gemeldeter Beute. 0 = keiner. */
  lastCrime: number;
  lastX: number;
  lastZ: number;
}

declare module '../world/player' {
  interface PlayerComponents {
    dispatch: DispatchState;
  }
}

/** Ein Einsatz (docs/design/M4.md 4.5). */
interface Incident {
  readonly id: number;
  crime: CrimeKind;
  /** Ort des Alarms (nie die Position eines Täters). */
  x: number;
  y: number;
  z: number;
  readonly suspects: Set<Player>;
  /** Höchstes Heat der Täter. */
  heat: number;
  readonly assigned: Set<Player>;
  /** Letzte Sichtung aus einer erlaubten Quelle. */
  seen: boolean;
  seenX: number;
  seenY: number;
  seenZ: number;
  seenTick: number;
  /**
   * Seit M5 (docs/design/M5.md 4.10): Modell und Lack des Fahrzeugs bei der letzten Sichtung,
   * 0 und 0 zu Fuß. Gehen mit der Sichtung ins Lagebild (IncidentEvent seenModel, seenPaint).
   */
  seenModel: number;
  seenPaint: number;
  /** Gemeldeter Extraction-Punkt (1..6), 0 = keiner. */
  extract: number;
  exX: number;
  exZ: number;
  /** Tick der letzten Meldung oder Sichtung. Nach quietTicks ruht der Einsatz. */
  quietSince: number;
  resting: boolean;
  readonly startTick: number;
  /** Für die Telemetrie: alle Täter und Zugeteilten, die es je gab, und der beste Ausgang. */
  readonly everSuspects: Set<string>;
  readonly everAssigned: Set<string>;
  outcome: IncidentEnd | null;
}

/** Der NPC-Hubschrauber ab Heat 5 (Kapitel 6, Prompt 8.2 Punkt 7). */
interface Helicopter {
  x: number;
  y: number;
  z: number;
  /** Blickrichtung in Protokoll-Einheiten (Flugrichtung). */
  yaw: number;
  /** Winkel auf der Kreisbahn um centerX/centerZ (Radiant). */
  angle: number;
  centerX: number;
  centerY: number;
  centerZ: number;
  /** Einsatz, über dem er kreist. */
  incident: number;
  lastHeat5Tick: number;
  lastSoundTick: number;
}

/** Was der Hubschrauber für die Darstellung preisgibt (ObjectRecord Art 6, net). */
export interface HelicopterView {
  readonly id: number;
  readonly x: number;
  readonly y: number;
  readonly z: number;
  readonly yaw: number;
}

/** Art und Ort eines Einsatzes, für den neuen Träger gemeldeter Beute. */
interface CrimeMemory {
  crime: CrimeKind;
  x: number;
  z: number;
}

/** Was dispatch von lifecycle braucht. */
interface StatusSource {
  statusOf(player: Player): PlayerStatus;
}

/** Sichtkontakt der Polizei wird alle so viele Ticks gezählt (wie heat). */
const SIGHT_STEP_TICKS = 6;
/** Rang eines Ausgangs: Der höchste gilt für den ganzen Einsatz. */
const OUTCOME_RANK: Readonly<Record<IncidentEnd, number>> = {
  lost: 0,
  extracted: 1,
  knockout: 2,
  arrest: 3,
  roundOver: 4,
};
/** Protokoll-Einheiten pro Radiant (65536 = 360°). */
const UNITS_PER_RADIAN = 32768 / Math.PI;

/**
 * Einsatzzuteilung (docs/design/M4.md 4.5, Prompt Kapitel 6). Besitzt die Einsätze (höchstens
 * maxIncidents), player.comp.dispatch und den Hubschrauber.
 *
 * - Ein Alarm geht nicht an alle: Zugeteilt werden die nächsten freien, lebenden Polizisten,
 *   Soll = dispatchSize(Täter, höchstes Heat), ein Team nur gemeinsam. Ein Polizist hat höchstens
 *   einen Einsatz. Neu gerechnet wird bei Meldung, Heat-Wechsel und alle reassignTicks. Ein freier
 *   Polizist mit joinSightTicks Sichtkontakt zu einem Täter rückt nach, solange das Soll fehlt.
 * - Lagebild: Incident geht nur an Zugeteilte (to: player), nennt den Ort des Alarms und die
 *   letzte Sichtung aus erlaubter Quelle (Zugeteilter mit Sichtkontakt, Kamera, Hubschrauber),
 *   nie Zahl oder Position der Täter. Höchstens ein Changed pro lastSeenTicks und Empfänger.
 * - Ende, wenn kein Täter mehr übrig ist (verhaftet, K. o., extrahiert, ausgeschieden oder
 *   Heat 0 ohne gemeldete Beute). Nach quietTicks ohne Sichtung ruht der Einsatz und gibt die
 *   Einheiten frei, eine neue Sichtung oder Meldung weckt ihn.
 * - Extraction ab Heat 1 ist eine Meldung. Hat der Räuber keinen Einsatz (etwa weil ein neuer
 *   seinen ruhenden verdrängt hat), wird er Täter: im laufenden Einsatz seines Teams, sonst in
 *   einem neuen mit Art und Ort seines letzten Einsatzes oder des letzten seines Teams.
 * - Hubschrauber: solange ein Täter Heat 5 hat, ein NPC-Spotter über der letzten Sichtung. Er
 *   meldet nur Täter im Kegel unter sich mit freiem Strahl zum Kopf, unter Dächern niemanden.
 */
export class DispatchSystem implements DispatchApi {
  readonly name = 'dispatch';
  private world!: World;
  private readonly incidents = new Map<number, Incident>();
  private nextId = 1;
  private heat: HeatApi | undefined;
  private interest: InterestSystem | undefined;
  private life: StatusSource | undefined;
  private loot: LootApi | undefined;
  private sound: SoundSystem | undefined;
  private round: System | undefined;
  private vehicles: VehiclesApi | undefined;
  private points: readonly ExtractionPointDef[] = [];
  private heli: Helicopter | null = null;
  private heliView: HelicopterView | null = null;
  private roundOver = false;
  /**
   * Letzter Einsatz pro Team für die ganze Runde (Schlüssel wie loot.mayPickUp: Party oder
   * Konto). Die Erinnerung an der Figur geht mit ihr, die Tasche bleibt liegen: Ohne diese
   * Erinnerung wäre gemeldete Beute nach Rauswurf oder Abbruch ihres Täters frei von jedem
   * Einsatz (Red-Team M4-RT2).
   */
  private readonly teamMemory = new Map<string, CrimeMemory>();
  /** Arbeitsfelder, damit der Tick nichts anlegt. */
  private readonly free: Player[] = [];
  private readonly ended: Incident[] = [];

  init(world: World): void {
    this.world = world;
    this.heat = world.findSystem<HeatApi>('heat');
    this.interest = world.findSystem<InterestSystem>('interest');
    this.life = world.findSystem<StatusSource & System>('lifecycle');
    this.loot = world.findSystem<LootApi>('loot');
    this.sound = world.findSystem<SoundSystem>('sound');
    this.round = world.findSystem('round');
    this.vehicles = world.findSystem<VehiclesApi & System>('vehicles');
    this.points = isLoopContent(world.content) ? world.content.extractionPoints : [];
  }

  onJoin(player: Player, resumed: boolean): void {
    if (resumed) return;
    player.comp.dispatch = {
      incident: 0,
      dirty: false,
      lastEventTick: Number.NEGATIVE_INFINITY,
      sightTicks: 0,
      sightIncident: 0,
      lastCrime: 0,
      lastX: 0,
      lastZ: 0,
    };
  }

  onLeave(player: Player, reason: LeaveReason): void {
    const incident = this.incidentById(player.comp.dispatch.incident);
    if (!incident) return;
    if (incident.assigned.has(player)) {
      this.release(incident, player, false);
    } else if (incident.suspects.has(player)) {
      // Kapitel 9: Wer mit Heat wegtrennt, gilt nach der Frist als verhaftet.
      const outcome =
        this.outcomeOf(player) ??
        (reason === 'expired' && (this.heat?.heatOf(player) ?? 0) >= 1 ? 'arrest' : 'lost');
      this.dropSuspect(incident, player, outcome);
    }
    if (incident.suspects.size === 0) this.end(incident);
  }

  report(crime: CrimeKind, pos: Vec3, suspects: readonly Player[]): void {
    if (this.roundOver || !roundRunning(this.round)) return;
    const tick = this.world.tick;
    const candidates = suspects.filter(
      (suspect) =>
        suspect.faction === Faction.Crew && this.world.players.get(suspect.id) === suspect,
    );
    if (candidates.length === 0) return;
    let incident: Incident | undefined;
    for (const suspect of candidates) {
      incident = this.incidentById(suspect.comp.dispatch.incident);
      if (incident) break;
    }
    // Bei Schüssen nie die Position des Schützen, nur die Mitte seiner Rasterzelle.
    const place =
      crime === CrimeKind.Shots || crime === CrimeKind.AssaultOnPolice ? this.cellCenter(pos) : pos;
    if (!incident) {
      incident = this.open(crime, place);
      if (!incident) return;
    } else {
      // Ein neuer Vorfall hängt sich an den Einsatz: Das Lagebild zeigt den jüngsten Alarm.
      incident.crime = crime;
      incident.x = place.x;
      incident.y = place.y;
      incident.z = place.z;
    }
    for (const suspect of candidates) {
      if (suspect.comp.dispatch.incident === 0) this.addSuspect(incident, suspect);
    }
    incident.quietSince = tick;
    incident.resting = false;
    this.updateHeat(incident);
    this.touch(incident);
    this.assign(incident);
  }

  /**
   * Sichtung aus einer erlaubten Quelle. Polizei, Kamera und Hubschrauber sehen den Täter jetzt:
   * Ort, Modell und Lack seines Fahrzeugs gehen ins Lagebild (seit M5, 4.10). Ein Zeuge (M5,
   * pedestrians) meldet 150 Ticks nach der Tat und nennt nur den Täter: Er weckt den Einsatz,
   * gibt aber keinen Ort. Wo der Täter jetzt ist, hat der Zeuge nicht gesehen, die Position zum
   * Zeitpunkt der Meldung wäre ein Ortungsgerät.
   */
  sighting(suspect: Player, source: SightingSource): void {
    const incident = this.incidentById(suspect.comp.dispatch.incident);
    if (!incident || !incident.suspects.has(suspect)) return;
    const tick = this.world.tick;
    incident.quietSince = tick;
    // Die Lage wird höchstens alle lastSeenTicks erneuert: Ein Lagebild ist kein Ortungsgerät.
    if (
      source !== 'witness' &&
      (!incident.seen || tick - incident.seenTick >= this.world.limits.dispatch.lastSeenTicks)
    ) {
      incident.seen = true;
      incident.seenX = suspect.state.x;
      incident.seenY = suspect.state.y;
      incident.seenZ = suspect.state.z;
      incident.seenTick = tick;
      this.seenVehicle(incident, suspect);
      this.touch(incident);
    }
    if (incident.resting) {
      incident.resting = false;
      this.assign(incident);
    }
  }

  reportExtraction(suspect: Player, point: number): void {
    // Bei Heat 0 erfährt die Polizei nie von einer Extraction (Kapitel 5).
    if ((this.heat?.heatOf(suspect) ?? 0) < 1) return;
    const def = this.points.find((candidate) => candidate.id === point);
    if (!def) return;
    let incident = this.incidentById(suspect.comp.dispatch.incident);
    let joined = false;
    if (!incident) {
      // Heat ≥ 1 ohne Einsatz, etwa weil open() den ruhenden für einen neuen verdrängt hat: Der
      // Start macht ihn wieder zum Täter. Sonst extrahiert unbemerkt, wer ungesehen bleibt, bis
      // sein Einsatz ruht und verdrängt ist (Red-Team M4-RT4, Nachprüfung).
      incident = this.rejoin(suspect);
      if (!incident) return;
      joined = true;
    }
    if (!incident.suspects.has(suspect)) return;
    const changed = incident.extract !== point;
    // Erst den Punkt setzen, dann wecken: Die neu Zugeteilten bekommen ihn mit New.
    incident.extract = point;
    incident.exX = def.center[0];
    incident.exZ = def.center[2];
    // Der Start ist eine Meldung und weckt einen ruhenden Einsatz (Entwurf 4.5), auch am selben
    // Punkt wie vor der Ruhe. Sonst extrahiert, wer lange genug ungesehen bleibt, unbemerkt. Die
    // Ruhezeit beginnt in jedem Fall neu: extraction meldet denselben Punkt höchstens alle 60 s,
    // ein Einsatz ruht also nie zwischen zwei Starts, von denen der zweite ungemeldet bliebe.
    incident.quietSince = this.world.tick;
    // Erst das Lagebild markieren, dann zuteilen: Schon Zugeteilte bekommen Changed, neu
    // Zugeteilte nur New (attach löscht die Markierung), kein zweites Ereignis mit demselben Stand.
    if (changed || joined) this.touch(incident);
    if (incident.resting || joined) {
      incident.resting = false;
      this.assign(incident);
    }
  }

  onHeat(player: Player, level: number): void {
    if (player.faction !== Faction.Crew) return;
    let incident = this.incidentById(player.comp.dispatch.incident);
    if (!incident && level >= 1) incident = this.adopt(player);
    // Bekommt ein Täter während seiner Extraction Heat, erfährt der Einsatz den Punkt. Ohne
    // Einsatz macht die Meldung ihn wieder zum Täter (reportExtraction), auch wenn beim Start
    // kein Platz frei war.
    if (level >= 1) {
      const extract = player.comp.extract as { point: number; phase: ExtractPhase } | undefined;
      if (extract && extract.phase !== ExtractPhase.None && extract.point > 0) {
        this.reportExtraction(player, extract.point);
        incident ??= this.incidentById(player.comp.dispatch.incident);
      }
    }
    if (!incident) return;
    const before = incident.heat;
    this.updateHeat(incident);
    if (incident.heat !== before) {
      this.touch(incident);
      if (!incident.resting) this.assign(incident);
    }
  }

  /**
   * Höchstes Heat der Täter eines Einsatzes, -1 wenn es ihn nicht (mehr) gibt. Für ptools:
   * Stellen für Straßensperren ab Heat 3, Ende der Sperre nach dem Einsatz (docs/design/M5.md 4.7).
   */
  incidentHeat(id: number): number {
    const incident = this.incidentById(id);
    return incident === undefined ? -1 : incident.heat;
  }

  isAssigned(cop: Player, suspect: Player): boolean {
    const id = cop.comp.dispatch.incident;
    if (id === 0 || cop.faction !== Faction.Police || suspect.faction !== Faction.Crew)
      return false;
    return suspect.comp.dispatch.incident === id;
  }

  incidentOf(player: Player): number {
    return player.comp.dispatch.incident;
  }

  /** Der Hubschrauber, solange er fliegt (für net: ObjectRecord Art 6). Sonst null. */
  helicopter(): HelicopterView | null {
    return this.heliView;
  }

  /** Zahl der laufenden Einsätze (Tests, Messungen). */
  get incidentCount(): number {
    return this.incidents.size;
  }

  tick(tick: number): void {
    if (!this.roundOver && !roundRunning(this.round)) {
      // Rundenende: Alle Einsätze enden, ohne Wertung.
      this.roundOver = true;
      for (const incident of [...this.incidents.values()]) {
        incident.outcome = 'roundOver';
        this.end(incident);
      }
      this.teamMemory.clear();
      // Nach dem Ende sucht niemand mehr: Der Hubschrauber dreht sofort ab.
      this.removeHelicopter();
    }
    const limits = this.world.limits.dispatch;
    const ended = this.ended;
    ended.length = 0;
    for (const incident of this.incidents.values()) {
      this.prune(incident);
      if (incident.suspects.size === 0) {
        ended.push(incident);
        continue;
      }
      if (!incident.resting && tick - incident.quietSince >= limits.quietTicks) {
        this.rest(incident);
      }
      if ((tick + incident.id) % SIGHT_STEP_TICKS === 0) this.watch(incident);
      if (!incident.resting && (tick + incident.id) % Math.max(1, limits.reassignTicks) === 0) {
        this.assign(incident);
      }
      this.flush(incident, tick);
    }
    for (const incident of ended) this.end(incident);
    this.flyHelicopter(tick);
  }

  // -------------------------------------------------------------------------
  // Einsätze
  // -------------------------------------------------------------------------

  private incidentById(id: number): Incident | undefined {
    return id === 0 ? undefined : this.incidents.get(id);
  }

  private open(crime: CrimeKind, pos: Vec3): Incident | undefined {
    if (this.incidents.size >= this.world.limits.dispatch.maxIncidents) {
      // Voll: Ein ruhender Einsatz macht Platz, sonst bleibt die Meldung ohne Einsatz.
      let oldest: Incident | undefined;
      for (const candidate of this.incidents.values()) {
        if (candidate.resting && (!oldest || candidate.quietSince < oldest.quietSince)) {
          oldest = candidate;
        }
      }
      if (!oldest) return undefined;
      oldest.outcome ??= 'lost';
      this.end(oldest);
    }
    const tick = this.world.tick;
    const incident: Incident = {
      id: this.nextId++,
      crime,
      x: pos.x,
      y: pos.y,
      z: pos.z,
      suspects: new Set(),
      heat: 0,
      assigned: new Set(),
      seen: false,
      seenX: 0,
      seenY: 0,
      seenZ: 0,
      seenTick: 0,
      seenModel: 0,
      seenPaint: 0,
      extract: 0,
      exX: 0,
      exZ: 0,
      quietSince: tick,
      resting: false,
      startTick: tick,
      everSuspects: new Set(),
      everAssigned: new Set(),
      outcome: null,
    };
    this.incidents.set(incident.id, incident);
    return incident;
  }

  private addSuspect(incident: Incident, suspect: Player): void {
    incident.suspects.add(suspect);
    incident.everSuspects.add(suspect.uid);
    suspect.comp.dispatch.incident = incident.id;
  }

  /**
   * Wer gemeldete Beute übernimmt, wird Täter (Kapitel 6): Läuft ein Einsatz gegen sein Team,
   * gehört er dazu. Sonst bekommt er einen neuen Einsatz mit Art und Ort des letzten Einsatzes,
   * aus dem die Beute stammen kann (eigener oder eines Teammitglieds).
   */
  private adopt(player: Player): Incident | undefined {
    if (this.roundOver || this.loot?.carried(player).reported !== true) return undefined;
    const team = this.teamIncident(player);
    if (team) {
      this.addSuspect(team, player);
      return team;
    }
    const incident = this.openFromMemory(player);
    if (incident) this.assign(incident);
    return incident;
  }

  /**
   * Ein Räuber mit Heat ≥ 1 ohne Einsatz beginnt eine Extraction: Er wird Täter wie in adopt, nur
   * ohne Bedingung an die Beute (Kapitel 5 meldet jede Extraction ab Heat 1). Zuteilen muss der
   * Aufrufer, nachdem er den Punkt gesetzt hat. Ohne Erinnerung an einen Einsatz von ihm oder
   * seinem Team (Heat nur durch Kameras) gibt es keinen Einsatz und keine Zugeteilten.
   */
  private rejoin(suspect: Player): Incident | undefined {
    if (this.roundOver || !roundRunning(this.round)) return undefined;
    if (suspect.faction !== Faction.Crew || this.world.players.get(suspect.id) !== suspect) {
      return undefined;
    }
    const team = this.teamIncident(suspect);
    if (team) {
      this.addSuspect(team, suspect);
      this.updateHeat(team);
      return team;
    }
    return this.openFromMemory(suspect);
  }

  /** Ein laufender Einsatz, in dem ein Teammitglied Täter ist. */
  private teamIncident(player: Player): Incident | undefined {
    for (const other of this.world.players.values()) {
      if (!sameTeam(player, other)) continue;
      const incident = this.incidentById(other.comp.dispatch.incident);
      if (incident && incident.suspects.has(other)) return incident;
    }
    return undefined;
  }

  /** Art und Ort des letzten Einsatzes: eigener, sonst eines Teammitglieds, sonst des Teams. */
  private memoryOf(player: Player): CrimeMemory | undefined {
    const own = player.comp.dispatch;
    if (own.lastCrime !== 0)
      return { crime: own.lastCrime as CrimeKind, x: own.lastX, z: own.lastZ };
    for (const other of this.world.players.values()) {
      if (!sameTeam(player, other)) continue;
      const state = other.comp.dispatch;
      if (state.lastCrime !== 0) {
        return { crime: state.lastCrime as CrimeKind, x: state.lastX, z: state.lastZ };
      }
    }
    // Der Täter kann die Welt verlassen haben (Rauswurf, Abbruch): Die Erinnerung des Teams
    // bleibt für die ganze Runde.
    return this.teamMemory.get(teamKey(player));
  }

  /** Neuer Einsatz mit Art und Ort aus memoryOf, die Figur als Täter. Noch ohne Zuteilung. */
  private openFromMemory(player: Player): Incident | undefined {
    const memory = this.memoryOf(player);
    if (!memory) return undefined;
    const incident = this.open(memory.crime, { x: memory.x, y: player.state.y, z: memory.z });
    if (!incident) return undefined;
    this.addSuspect(incident, player);
    this.updateHeat(incident);
    return incident;
  }

  /** Wie ein Täter ausgeschieden ist, oder null, solange er Täter bleibt. */
  private outcomeOf(suspect: Player): IncidentEnd | null {
    const status = this.life?.statusOf(suspect) ?? PlayerStatus.Alive;
    switch (status) {
      case PlayerStatus.Cuffed:
      case PlayerStatus.Jailed:
        return 'arrest';
      case PlayerStatus.Dead:
        return 'knockout';
      case PlayerStatus.Extracted:
        return 'extracted';
      default:
        return null;
    }
  }

  /** Nimmt ausgeschiedene Täter und ausgefallene Einheiten aus dem Einsatz. */
  private prune(incident: Incident): void {
    for (const suspect of incident.suspects) {
      let outcome = this.outcomeOf(suspect);
      if (
        outcome === null &&
        (this.heat?.heatOf(suspect) ?? 0) === 0 &&
        this.loot?.carried(suspect).reported !== true
      ) {
        outcome = 'lost';
      }
      if (outcome !== null) this.dropSuspect(incident, suspect, outcome);
    }
    for (const cop of incident.assigned) {
      if (!this.available(cop, true)) this.release(incident, cop, true);
    }
  }

  private dropSuspect(incident: Incident, suspect: Player, outcome: IncidentEnd): void {
    incident.suspects.delete(suspect);
    const state = suspect.comp.dispatch;
    state.incident = 0;
    state.lastCrime = incident.crime;
    state.lastX = incident.x;
    state.lastZ = incident.z;
    if (!this.roundOver) {
      this.teamMemory.set(teamKey(suspect), {
        crime: incident.crime,
        x: incident.x,
        z: incident.z,
      });
    }
    if (incident.outcome === null || OUTCOME_RANK[outcome] > OUTCOME_RANK[incident.outcome]) {
      incident.outcome = outcome;
    }
    if (incident.suspects.size > 0) {
      const before = incident.heat;
      this.updateHeat(incident);
      if (incident.heat !== before) this.touch(incident);
    }
  }

  private updateHeat(incident: Incident): void {
    let heat = 0;
    for (const suspect of incident.suspects) {
      heat = Math.max(heat, this.heat?.heatOf(suspect) ?? 0);
    }
    incident.heat = heat;
  }

  /** Kann dieser Polizist einem Einsatz angehören? assigned: er ist schon zugeteilt. */
  private available(cop: Player, assigned: boolean): boolean {
    if (cop.faction !== Faction.Police || this.world.players.get(cop.id) !== cop) return false;
    if (!assigned && (!cop.connected || cop.detached || cop.comp.dispatch.incident !== 0)) {
      return false;
    }
    return (this.life?.statusOf(cop) ?? PlayerStatus.Alive) === PlayerStatus.Alive;
  }

  /**
   * Füllt die Einheiten bis zum Soll auf: die nächsten freien Polizisten (Abstand über das
   * 32-m-Raster), ein Team nur gemeinsam. Das Soll darf durch ein Team überschritten werden.
   */
  private assign(incident: Incident): void {
    if (incident.resting || incident.suspects.size === 0) return;
    const wanted = dispatchSize(incident.suspects.size, incident.heat);
    if (incident.assigned.size >= wanted) return;
    const refX = incident.seen ? incident.seenX : incident.x;
    const refZ = incident.seen ? incident.seenZ : incident.z;
    const cell = this.world.limits.dispatch.cellSize;
    const refCellX = Math.floor(refX / cell);
    const refCellZ = Math.floor(refZ / cell);
    const free = this.free;
    free.length = 0;
    for (const player of this.world.players.values()) {
      if (this.available(player, false)) free.push(player);
    }
    const cellDistance = (cop: Player): number => {
      const dx = Math.floor(cop.state.x / cell) - refCellX;
      const dz = Math.floor(cop.state.z / cell) - refCellZ;
      return dx * dx + dz * dz;
    };
    const exact = (cop: Player): number => (cop.state.x - refX) ** 2 + (cop.state.z - refZ) ** 2;
    free.sort((a, b) => cellDistance(a) - cellDistance(b) || exact(a) - exact(b) || a.id - b.id);
    for (const cop of free) {
      if (incident.assigned.size >= wanted) break;
      if (cop.comp.dispatch.incident !== 0) continue;
      this.assignUnit(incident, cop);
    }
  }

  /** Teilt den Polizisten und sein ganzes freies Team zu. */
  private assignUnit(incident: Incident, cop: Player): void {
    this.attach(incident, cop);
    if (cop.party === 0) return;
    for (const other of this.world.players.values()) {
      if (sameTeam(cop, other) && this.available(other, false)) this.attach(incident, other);
    }
  }

  private attach(incident: Incident, cop: Player): void {
    const state = cop.comp.dispatch;
    state.incident = incident.id;
    state.sightTicks = 0;
    state.sightIncident = 0;
    incident.assigned.add(cop);
    incident.everAssigned.add(cop.uid);
    incident.resting = false;
    this.send(incident, cop, IncidentState.New);
  }

  /** Gibt einen Polizisten frei. notify: Er bekommt Ended (nicht, wenn er die Welt verlässt). */
  private release(incident: Incident, cop: Player, notify: boolean): void {
    incident.assigned.delete(cop);
    const state = cop.comp.dispatch;
    state.incident = 0;
    state.dirty = false;
    state.sightTicks = 0;
    if (notify && this.world.players.get(cop.id) === cop)
      this.send(incident, cop, IncidentState.Ended);
  }

  /** Nach quietTicks ohne Sichtung ruht der Einsatz: Die Einheiten werden frei. */
  private rest(incident: Incident): void {
    incident.resting = true;
    for (const cop of [...incident.assigned]) this.release(incident, cop, true);
  }

  private end(incident: Incident): void {
    if (!this.incidents.delete(incident.id)) return;
    for (const cop of [...incident.assigned]) this.release(incident, cop, true);
    for (const suspect of [...incident.suspects]) {
      this.dropSuspect(incident, suspect, incident.outcome ?? 'lost');
    }
    if (this.heli?.incident === incident.id) this.heli.incident = 0;
    this.world.telemetry.emit({
      type: 'incident',
      tick: this.world.tick,
      incident: incident.id,
      crime: incident.crime,
      suspects: [...incident.everSuspects],
      assigned: [...incident.everAssigned],
      ticks: this.world.tick - incident.startTick,
      end: incident.outcome ?? 'lost',
    });
  }

  /**
   * Sichtkontakt der Polizei, alle SIGHT_STEP_TICKS: Zugeteilte mit Sichtkontakt erneuern die
   * letzte Sichtung. Freie Polizisten mit joinSightTicks Sichtkontakt rücken nach, solange das
   * Soll fehlt (auch bei einem ruhenden Einsatz, den sie damit wecken).
   */
  private watch(incident: Incident): void {
    const interest = this.interest;
    if (!interest) return;
    for (const suspect of incident.suspects) {
      if (suspect.detached) continue;
      for (const cop of incident.assigned) {
        if (interest.hasLos(cop, suspect)) {
          this.sighting(suspect, 'police');
          break;
        }
      }
    }
    const wanted = dispatchSize(incident.suspects.size, incident.heat);
    if (incident.assigned.size >= wanted) return;
    const joinTicks = this.world.limits.dispatch.joinSightTicks;
    for (const cop of this.world.players.values()) {
      if (!this.available(cop, false)) continue;
      let sees = false;
      for (const suspect of incident.suspects) {
        if (!suspect.detached && interest.hasLos(cop, suspect)) {
          sees = true;
          break;
        }
      }
      // Gezählt wird pro Einsatz: Sichtkontakt zu Tätern zweier Einsätze addiert sich nicht.
      const state = cop.comp.dispatch;
      if (!sees) {
        if (state.sightIncident === incident.id) state.sightTicks = 0;
        continue;
      }
      if (state.sightIncident !== incident.id) {
        state.sightIncident = incident.id;
        state.sightTicks = 0;
      }
      state.sightTicks += SIGHT_STEP_TICKS;
      if (state.sightTicks >= joinTicks && incident.assigned.size < wanted) {
        incident.resting = false;
        incident.quietSince = this.world.tick;
        this.assignUnit(incident, cop);
      }
    }
  }

  // -------------------------------------------------------------------------
  // Lagebild
  // -------------------------------------------------------------------------

  /** Das Lagebild hat sich geändert: Jeder Zugeteilte bekommt höchstens alle lastSeenTicks ein Changed. */
  private touch(incident: Incident): void {
    for (const cop of incident.assigned) cop.comp.dispatch.dirty = true;
  }

  private flush(incident: Incident, tick: number): void {
    const every = this.world.limits.dispatch.lastSeenTicks;
    for (const cop of incident.assigned) {
      const state = cop.comp.dispatch;
      if (state.dirty && tick - state.lastEventTick >= every) {
        this.send(incident, cop, IncidentState.Changed);
      }
    }
  }

  private send(incident: Incident, cop: Player, state: IncidentState): void {
    const tick = this.world.tick;
    const unit = cop.comp.dispatch;
    unit.dirty = false;
    unit.lastEventTick = tick;
    const seenAge = incident.seen
      ? Math.min(SEEN_AGE_NONE - 1, Math.floor((tick - incident.seenTick) / TICK_RATE))
      : SEEN_AGE_NONE;
    const event: IncidentEvent = {
      type: EventType.Incident,
      state,
      crime: incident.crime,
      heat: incident.heat,
      x: quantizeMarker(incident.x),
      z: quantizeMarker(incident.z),
      seenX: incident.seen ? quantizeMarker(incident.seenX) : 0,
      seenZ: incident.seen ? quantizeMarker(incident.seenZ) : 0,
      seenAge,
      extract: incident.extract,
      exX: incident.extract > 0 ? quantizeMarker(incident.exX) : 0,
      exZ: incident.extract > 0 ? quantizeMarker(incident.exZ) : 0,
      // Seit Protokoll 5: Modell und Lack bei der letzten Sichtung (0: zu Fuß oder unbekannt).
      seenModel: incident.seen ? incident.seenModel : 0,
      seenPaint: incident.seen && incident.seenModel !== 0 ? incident.seenPaint : 0,
    };
    this.world.emit({ event, to: { kind: 'player', id: cop.id } });
  }

  /** Modell und Lack des Fahrzeugs, in dem der Täter gerade sitzt, sonst 0 und 0. */
  private seenVehicle(incident: Incident, suspect: Player): void {
    const vehicle = suspect.mount === null ? undefined : this.vehicles?.vehicleOf(suspect);
    const model = vehicle?.def.id ?? 0;
    if (vehicle === undefined || !(model >= 1 && model <= VEHICLE_MODEL_MAX)) {
      incident.seenModel = 0;
      incident.seenPaint = 0;
      return;
    }
    incident.seenModel = model;
    const paint = vehicle.paint;
    incident.seenPaint =
      Number.isInteger(paint) && paint >= 0 && paint < VEHICLE_PAINT_COUNT ? paint : 0;
  }

  private cellCenter(pos: Vec3): Vec3 {
    const cell = this.world.limits.dispatch.cellSize;
    return {
      x: (Math.floor(pos.x / cell) + 0.5) * cell,
      y: pos.y,
      z: (Math.floor(pos.z / cell) + 0.5) * cell,
    };
  }

  // -------------------------------------------------------------------------
  // Hubschrauber
  // -------------------------------------------------------------------------

  private flyHelicopter(tick: number): void {
    const limits = this.world.limits.dispatch;
    // Einsatz mit einem Täter auf Heat 5: der bisherige zuerst, sonst der mit der jüngsten Lage.
    let target: Incident | undefined;
    const current = this.heli ? this.incidentById(this.heli.incident) : undefined;
    if (current && current.heat >= 5) target = current;
    else {
      for (const incident of this.incidents.values()) {
        if (incident.heat < 5) continue;
        if (!target || lastNews(incident) > lastNews(target)) target = incident;
      }
    }
    let heli = this.heli;
    if (target) {
      if (!heli) heli = this.spawnHelicopter(target, tick);
      heli.incident = target.id;
      heli.lastHeat5Tick = tick;
      heli.centerX = target.seen ? target.seenX : target.x;
      heli.centerY = (target.seen ? target.seenY : target.y) + limits.helicopterHeight;
      heli.centerZ = target.seen ? target.seenZ : target.z;
    }
    if (!heli) return;
    if (tick - heli.lastHeat5Tick > limits.helicopterLingerTicks) {
      this.removeHelicopter();
      return;
    }
    // Kreisen: Der Punkt auf der Bahn läuft mit helicopterSpeed, der Hubschrauber folgt ihm
    // höchstens so schnell. Ist die Lage weit weg, fliegt er geradewegs hin.
    const step = limits.helicopterSpeed / TICK_RATE;
    const radius = Math.max(1, limits.helicopterRadius);
    heli.angle = (heli.angle + step / radius) % (2 * Math.PI);
    const goalX = heli.centerX + Math.sin(heli.angle) * radius;
    const goalZ = heli.centerZ + Math.cos(heli.angle) * radius;
    const dx = goalX - heli.x;
    const dy = heli.centerY - heli.y;
    const dz = goalZ - heli.z;
    const distance = Math.sqrt(dx * dx + dy * dy + dz * dz);
    if (distance <= step) {
      heli.x = goalX;
      heli.y = heli.centerY;
      heli.z = goalZ;
    } else {
      heli.x += (dx / distance) * step;
      heli.y += (dy / distance) * step;
      heli.z += (dz / distance) * step;
    }
    if (dx !== 0 || dz !== 0) {
      heli.yaw = Math.round(Math.atan2(dx, dz) * UNITS_PER_RADIAN) & 0xffff;
    }
    this.heliView = { id: HELICOPTER_ID, x: heli.x, y: heli.y, z: heli.z, yaw: heli.yaw };
    this.interest?.moveWorldTarget(HELICOPTER_ID, { x: heli.x, y: heli.y, z: heli.z });
    // Ein Ton pro Sekunde (ENTSCHEIDUNGEN M4-11), als Ortsgeräusch: Hörer bekommen nur Sektor,
    // Stufe und Lautstärke. In Werkzeug-Welten ohne sound bleibt er stumm.
    if (tick - heli.lastSoundTick >= TICK_RATE) {
      heli.lastSoundTick = tick;
      this.sound?.noiseAt(HELICOPTER_ID, { x: heli.x, y: heli.y, z: heli.z }, SoundKind.Helicopter);
    }
    if (tick % Math.max(1, limits.helicopterCheckTicks) === 0) this.spot(heli);
  }

  private removeHelicopter(): void {
    if (!this.heli) return;
    this.interest?.removeWorldTarget(HELICOPTER_ID);
    this.heli = null;
    this.heliView = null;
  }

  private spawnHelicopter(target: Incident, tick: number): Helicopter {
    const limits = this.world.limits.dispatch;
    const centerX = target.seen ? target.seenX : target.x;
    const centerY = (target.seen ? target.seenY : target.y) + limits.helicopterHeight;
    const centerZ = target.seen ? target.seenZ : target.z;
    const heli: Helicopter = {
      x: centerX,
      y: centerY,
      z: centerZ + limits.helicopterRadius,
      yaw: 0,
      angle: 0,
      centerX,
      centerY,
      centerZ,
      incident: target.id,
      lastHeat5Tick: tick,
      lastSoundTick: Number.NEGATIVE_INFINITY,
    };
    this.heli = heli;
    this.heliView = { id: HELICOPTER_ID, x: heli.x, y: heli.y, z: heli.z, yaw: heli.yaw };
    this.interest?.addWorldTarget(HELICOPTER_ID, { x: heli.x, y: heli.y, z: heli.z });
    return heli;
  }

  /**
   * Suchscheinwerfer: jeder Täter des Einsatzes, der waagerecht höchstens helicopterConeRadius
   * vom Hubschrauber entfernt steht, mit einem Strahl zum Kopf (nahe zuerst, höchstens
   * helicopterMaxRays). In Innenräumen und unter Dächern trifft der Strahl Geometrie.
   */
  private spot(heli: Helicopter): void {
    const incident = this.incidentById(heli.incident);
    if (!incident) return;
    const limits = this.world.limits.dispatch;
    const cone = limits.helicopterConeRadius;
    const inCone: { suspect: Player; flat: number }[] = [];
    for (const suspect of incident.suspects) {
      if (suspect.detached) continue;
      const flat = Math.hypot(suspect.state.x - heli.x, suspect.state.z - heli.z);
      if (flat <= cone) inCone.push({ suspect, flat });
    }
    inCone.sort((a, b) => a.flat - b.flat || a.suspect.id - b.suspect.id);
    let rays = 0;
    for (const { suspect } of inCone) {
      if (rays >= limits.helicopterMaxRays) break;
      rays++;
      const dx = suspect.state.x - heli.x;
      const dy = suspect.state.y + HEAD_HEIGHT - heli.y;
      const dz = suspect.state.z - heli.z;
      const length = Math.sqrt(dx * dx + dy * dy + dz * dz);
      const free =
        length <= 0.05 ||
        this.world.sim.raycast(heli.x, heli.y, heli.z, dx, dy, dz, length - 0.05, 'sight') === null;
      if (!free) continue;
      this.heat?.markObserved(suspect);
      this.sighting(suspect, 'helicopter');
    }
  }
}

/** Team einer Figur wie in loot.mayPickUp: dieselbe Party, ohne Party nur das eigene Konto. */
function teamKey(player: Player): string {
  return player.party !== 0 ? `p${player.party}` : `u${player.uid}`;
}

/** Tick der jüngsten Nachricht eines Einsatzes (Meldung oder Sichtung). */
function lastNews(incident: Incident): number {
  return incident.quietSince;
}
