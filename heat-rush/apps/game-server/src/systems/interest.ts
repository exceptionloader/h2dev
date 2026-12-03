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
  isTeamSlot,
  type CharacterState,
} from '@heatrush/protocol';
import { VIEW_RANGE, inSlit, inZone, weatherRange, type Vec3 } from '@heatrush/sim';
import {
  EMPTY_INTEREST_VIEW,
  type InterestEntry,
  type InterestReason,
  type InterestTeamEntry,
  type InterestView,
} from '../net/interest';
import {
  VisBit,
  VisFlag,
  WORLD_TARGET_SLOTS,
  WORLD_TARGET_SLOT_BASE,
  type VisFrame,
} from '../visibility/types';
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
  CrimeTargetObject,
  DoorObject,
  EnvSystem,
  HideSystem,
  InteractTarget,
  InterestSystem as InterestApi,
  MovementApi,
  WorldObject,
} from './api';
import type { LeaveReason } from './system';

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
 * Ein freigegebener Platz wird erst nach so vielen Ticks neu vergeben: Dazwischen steht er in
 * einem Frame leer, und die Berechnung vergisst alles über das alte Ziel (wie VIS_SLOT_REUSE_TICKS
 * für Figuren).
 */
const WORLD_SLOT_REUSE_TICKS = 2;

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
  /** Welt-Ziel -> letzter Tick mit eigenem Grund (Sichtprüfung). Danach gilt der Nachlauf. */
  worldSeen: Map<number, number>;
  entities: InterestEntry[];
  team: InterestTeamEntry[];
  objects: WorldObject[];
  /** Zahl der Marker dieses Ticks. Die Einträge in team werden wiederverwendet. */
  markerCount: number;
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
  object: DoorObject | ContainerObject | CrimeTargetObject;
  /** Steht in einer beleuchteten Zone: nachts so weit zu sehen wie am Tag. */
  lit: boolean;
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
        worldSeen: new Map(),
        entities: [],
        team: [],
        objects: [],
        markerCount: 0,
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
      if (!isTeamSlot(entry.handle)) this.retire(state, entry);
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
    const seen = VisBit.Potential | VisBit.Los;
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
      const life = this.life ? this.life.statusOf(target) : PlayerStatus.Alive;
      const index = count++;
      targets[index] = target;
      status[index] = life;
      state.viewRange = this.env ? this.env.viewRange(target) : Number.POSITIVE_INFINITY;
      // Wer in der Zelle sitzt, wird nie übertragen: Sein Status wäre auf der Leitung ungültig.
      // lifecycle nimmt ihn dafür aus der Welt (detached), dies hier ist das Netz darunter.
      if (target.detached || life === PlayerStatus.Jailed) {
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
        status[v] !== PlayerStatus.Dead &&
        status[v] !== PlayerStatus.Jailed &&
        (!viewer.detached || spot !== undefined);
      if (!sees) {
        state.seeingSince = -1;
        if (!alone) {
          for (let t = 0; t < count; t++) {
            const target = targets[t]!;
            if (t === v || !sameTeam(viewer, target)) continue;
            const slot = this.teamSlot(state, target);
            if (slot !== 0) this.pushMarker(state, target, slot);
          }
        }
        if (forcing) this.expireForced(state, tick);
        this.finish(state, 0, 0);
        state.worldTargets.length = 0;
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
        const team = !alone && sameTeam(viewer, target) ? this.teamSlot(state, target) : 0;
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
              cause = (pair & VisBit.Fallback) !== 0 ? 'fallback' : 'potential';
              los = (pair & VisBit.Los) !== 0;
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
            if (entry.handle !== 0 && !isTeamSlot(entry.handle)) this.retire(state, entry);
            entry.handle = team;
            renamed = true;
          }
        } else if (
          entry.handle === 0 ||
          (!continued && tick - entry.seen > fog.handleTtlTicks) ||
          isTeamSlot(entry.handle)
        ) {
          // Neu, oder das alte Handle ist verfallen: Über einen längeren Sichtabriss hinweg
          // lässt sich eine Figur nicht wiedererkennen.
          if (entry.handle !== 0 && !isTeamSlot(entry.handle)) this.retire(state, entry);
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

      const objects = this.collectObjects(viewer, state, spot, tick);
      this.collectWorldTargets(
        viewer,
        state,
        spot,
        rowState === ROW_OK ? row.tick : -1,
        bits,
        tick,
      );
      if (forcing) this.expireForced(state, tick);
      this.finish(state, sent, objects);
    }
    this.refreshed.clear();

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
  private finish(state: InterestState, entities: number, objects: number): void {
    if (state.entities.length !== entities) state.entities.length = entities;
    if (state.objects.length !== objects) state.objects.length = objects;
    if (state.team.length !== state.markerCount) state.team.length = state.markerCount;
  }

  addWorldTarget(id: number, position: Vec3): void {
    if (this.worldTargets.has(id)) throw new Error(`Welt-Ziel ${id} ist schon angemeldet`);
    const slot = this.worldSlots ? this.takeSlot() : -1;
    // Ohne freien Platz gilt für eine Tasche PVS bis 30 m (4.11). Das soll selten sein.
    if (this.worldSlots && slot < 0) this.world.stats.add('world_target_overflow_total');
    this.worldTargets.set(id, {
      x: position.x,
      y: position.y,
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
    target.y = position.y;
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

  /** WorldTargetWriter: die Welt-Ziele in die Slots ab 80, direkt vor der Berechnung. */
  writeWorldTargets(frame: VisFrame): void {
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
    if (this.life && this.life.statusOf(target) === PlayerStatus.Jailed) return false;
    const row = this.world.visibility.row(viewer.visSlot);
    // Eine zu alte Zeile sagt nichts mehr über echten Sichtkontakt. Übertragen wird dann nach
    // der Rückfallregel, aber als Messwert (Zeugen, Pop-in) taugt sie nicht.
    if (this.world.tick - row.tick > this.world.limits.fog.staleTicks) return false;
    return (row.state[target.visSlot]! & VisBit.Los) !== 0;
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
      if (spot !== undefined && !inSlit(spot, at)) continue;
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
    this.unlitRange = env?.night === true ? Math.min(lit, VIEW_RANGE.nightUnlit) : lit;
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
   * Zeile (VisBit.Potential), danach gilt der Nachlauf wie bei Figuren. Ohne Platz oder ohne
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
          seen = (bits[WORLD_TARGET_SLOT_BASE + target.slot]! & VisBit.Potential) !== 0;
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
          if (seen && spot !== undefined && !inSlit(spot, target)) seen = false;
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
  private retire(state: InterestState, entry: PooledEntry): void {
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
