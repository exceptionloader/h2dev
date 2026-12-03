import type { BountyKind, ShardOp } from '@heatrush/ledger';
import { EventType, Faction, LootLostReason, PayoutReason, TICK_RATE } from '@heatrush/protocol';
import type { LedgerOutcome } from '../ledger/types';
import type { Player } from '../world/player';
import type { World } from '../world/world';
import type {
  BagObject,
  BountyApi,
  BountyArrestKind,
  DispatchApi,
  ExtractionApi,
  HeatApi,
  InterestSystem,
  LootApi,
  RoundApi,
  Vehicle,
} from './api';
import { roundRunning } from './round';
import type { StreetSystem } from './streetcrime';
import type { LeaveReason, System } from './system';

export interface BountyState {
  /** Ticks, die ein Polizist ohne Einsatz nahe einem Extraction-Punkt steht (Belagerung). */
  siegeTicks: number;
  /** Abgeschlossene aktive Minuten für das Gehalt (höchstens salaryMaxMinutes). */
  activeMinutes: number;
  /** Rasterzelle -> Minute des letzten Aufenthalts (nur die letzten cellMemoryMinutes). */
  cells: Map<number, number>;
  /** Zelle, in der die Figur zuletzt stand, -1 = keine. */
  cell: number;
  /** Laufende Minute (Tick / 1.800). */
  minute: number;
  /** Neue Zellen in der laufenden Minute. */
  newCells: number;
  /** In der laufenden Minute einem Einsatz zugeteilt. */
  assigned: boolean;
  /**
   * Minute, die schon mit leave bezahlt ist (die laufende beim letzten Verlassen, wenn sie aktiv
   * war), -1 = keine. Sie zählt nach einem Neubeitritt nicht noch einmal.
   */
  paidMinute: number;
}

/** Was vom Gehalt einer Figur ihr Verlassen überdauert: das Gedächtnis der Streife. */
interface SalaryActivity {
  cells: Map<number, number>;
  minute: number;
  newCells: number;
  assigned: boolean;
  paidMinute: number;
}

declare module '../world/player' {
  interface PlayerComponents {
    bounty: BountyState;
  }
}

/**
 * Was bounty für die Sicherstellung einer Tasche von loot braucht. Nicht in LootApi (api.ts),
 * darum hier als Erweiterung: loot (M4-E) bietet beide Methoden an. Ohne sie bucht bounty für
 * Taschen nichts und meldet das einmal in der Telemetrie.
 */
export interface BagSeizeInfo {
  /** Item-IDs der gesperrten Tasche. */
  itemIds: readonly string[];
  /** Wert der Items (wie gebucht), nur für die Telemetrie. */
  value: number;
  /** Discord-ID und Konto des früheren Trägers. */
  ownerUid: string;
  ownerAccount: number;
  /** Heat des Trägers, als die Tasche entstand. */
  heat: number;
  /** Die Tasche entstand durch einen K. o. der Polizei (10 % statt 20 %). */
  afterPoliceKo: boolean;
}

export interface LootBagSeizure {
  /** Inhalt einer gesperrten Tasche für die Buchung seize. undefined: unbekannt. */
  bagSeizeInfo(bagId: number): BagSeizeInfo | undefined;
  /**
   * Ausgang der Buchung. removed = true: Die Items sind nicht mehr im Umlauf (Commit oder
   * Konflikt), die Tasche verschwindet. false: abgelehnt, die Tasche wird wieder frei.
   */
  finishBagSeize(bagId: number, removed: boolean): void;
}

function hasBagSeizure(loot: LootApi | undefined): loot is LootApi & LootBagSeizure {
  const candidate = loot as Partial<LootBagSeizure> | undefined;
  return (
    typeof candidate?.bagSeizeInfo === 'function' && typeof candidate.finishBagSeize === 'function'
  );
}

/** Was eine Buchung seize auslöste. Ergebnis und Meldungen hängen daran. */
type Claim = 'arrest' | 'surrender' | 'knockout' | 'seize';

interface PendingSeize {
  claim: Claim;
  /** Shard-IDs und Discord-IDs: Wer bis zum Commit geht, bekommt keine Meldung mehr. */
  copId: number;
  copUid: string;
  suspectId: number;
  suspectUid: string;
  bagId: number;
  /** Seit M5: Diebesgut auf Rädern in dieser Buchung (Vehicle.id), 0 = keins. */
  vehicleId: number;
  heat: number;
  eligible: boolean;
}

/** Ticks pro Minute für das Gehalt. */
const MINUTE_TICKS = 60 * TICK_RATE;

/** Schlüssel einer 32-m-Rasterzelle. Gegen Überlauf auf ±32.768 Zellen begrenzt. */
function cellKey(x: number, z: number, size: number): number {
  const cx = Math.max(-32_768, Math.min(32_767, Math.floor(x / size)));
  const cz = Math.max(-32_768, Math.min(32_767, Math.floor(z / size)));
  return (cx + 32_768) * 65_536 + (cz + 32_768);
}

/** Schlüssel eines Paars aus Polizist und Räuber (Shard-IDs, beide < 65.536). */
function pairKey(cop: Player, robber: Player): number {
  return cop.id * 65_536 + robber.id;
}

/**
 * Prämien und Gehalt (docs/design/M4.md 4.10, Prompt Kapitel 6 und 8.10a). Jede Prämie ist eine
 * Buchung seize: Die Datenbank rechnet Betrag, Paar-Grenze und verknüpfte Konten, der Shard
 * entscheidet nur den Anspruch. Ohne Anspruch läuft die Buchung trotzdem (die Beute wird
 * ausgebucht), mit Betrag 0. Meldungen gehen erst nach dem Commit und nur an die Betroffenen.
 */
export class BountySystem implements BountyApi {
  readonly name = 'bounty';
  private world!: World;
  /** Sichtkontakt pro Paar aus Polizist und Räuber in Ticks (für Prämien nach Ergeben). */
  private readonly sight = new Map<number, number>();
  private readonly pending = new Map<number, PendingSeize>();
  /**
   * Streifen-Gedächtnis pro Konto für die ganze Runde (Red-Team M4-RT5). Ein Rauswurf ist für
   * eine gesunde Figur außerhalb des Kampfs straffrei, und leave bucht die aktiven Minuten. Käme
   * der Neubeitritt mit leerem Gedächtnis zurück, wäre jede Minute im selben Kreis "neu".
   */
  private readonly activity = new Map<string, SalaryActivity>();
  private round: System | undefined;
  private warnedNoBagSeizure = false;

  init(world: World): void {
    this.world = world;
    this.round = world.findSystem('round');
  }

  onJoin(player: Player, resumed: boolean): void {
    if (resumed) return;
    const minute = Math.floor(this.world.tick / MINUTE_TICKS);
    const cell = this.cellOf(player.state);
    // Neubeitritt in derselben Runde: Gedächtnis zurück. Die Minuten davor bezahlte leave.
    const saved = this.activity.get(player.uid);
    this.activity.delete(player.uid);
    const cells = saved?.cells ?? new Map<number, number>();
    // Der Sprung an den Spawn ist kein Streifengang: Die Zelle zählt nicht als betreten.
    cells.set(cell, minute);
    player.comp.bounty = {
      siegeTicks: 0,
      activeMinutes: 0,
      cells,
      cell,
      minute: saved?.minute ?? minute,
      newCells: saved?.newCells ?? 0,
      assigned: saved?.assigned ?? false,
      paidMinute: saved?.paidMinute ?? -1,
    };
  }

  onRespawn(player: Player): void {
    // Der Sprung an den Spawn ist kein Streifengang: Die neue Zelle zählt nicht als betreten.
    const state = player.comp.bounty;
    state.cell = this.cellOf(player.state);
    state.cells.set(state.cell, state.minute);
    state.siegeTicks = 0;
  }

  onLeave(player: Player, _reason: LeaveReason): void {
    if (player.faction === Faction.Police && roundRunning(this.round)) {
      const state = player.comp.bounty;
      // round bucht leave mit activeMinutes(): Zählte die laufende Minute dort mit, ist sie bezahlt.
      this.activity.set(player.uid, {
        cells: state.cells,
        minute: state.minute,
        newCells: state.newCells,
        assigned: state.assigned,
        paidMinute: this.countsAsActive(state) ? state.minute : state.paidMinute,
      });
    }
    for (const key of [...this.sight.keys()]) {
      if (Math.floor(key / 65_536) === player.id || key % 65_536 === player.id) {
        this.sight.delete(key);
      }
    }
  }

  tick(tick: number): void {
    // Nach dem Ende tritt niemand mehr bei: Das Gedächtnis der Runde ist erledigt.
    if (this.activity.size > 0 && !roundRunning(this.round)) this.activity.clear();
    const dispatch = this.world.findSystem<DispatchApi>('dispatch');
    const extraction = this.world.findSystem<ExtractionApi>('extraction');
    const limits = this.world.limits.bounty;
    for (const player of this.world.players.values()) {
      if (player.faction !== Faction.Police) continue;
      const state = player.comp.bounty;
      const onDuty = (dispatch?.incidentOf(player) ?? 0) !== 0;
      // Belagerung (Kapitel 5): Nur ohne Einsatz zählt die Zeit. Außerhalb fällt sie auf 0.
      if (!extraction?.near(player.state.x, player.state.z, limits.siegeRange)) {
        state.siegeTicks = 0;
      } else if (!onDuty) {
        state.siegeTicks++;
      }
      this.trackActivity(player, tick, onDuty);
    }
    this.trackSight(tick);
  }

  /**
   * Aktive Minuten für das Gehalt bis jetzt, die laufende Minute eingeschlossen, wenn sie schon
   * aktiv ist. round bucht damit leave und closeRound.
   */
  activeMinutes(player: Player): number {
    const state = player.comp.bounty;
    const limits = this.world.limits.bounty;
    const current = this.countsAsActive(state) ? 1 : 0;
    return Math.min(limits.salaryMaxMinutes, state.activeMinutes + current);
  }

  /** Sichtkontakt des Paars in Ticks (gezählt nur, solange der Räuber Heat ≥ 1 hatte). */
  sightTicks(cop: Player, robber: Player): number {
    return this.sight.get(pairKey(cop, robber)) ?? 0;
  }

  /** Steht der Polizist zu lange ohne Einsatz an einem Punkt, und liegt where in dessen Umkreis? */
  besieged(cop: Player, where: { x: number; z: number }): boolean {
    const limits = this.world.limits.bounty;
    if (cop.comp.bounty.siegeTicks <= limits.siegeTicks) return false;
    const extraction = this.world.findSystem<ExtractionApi>('extraction');
    return extraction?.near(where.x, where.z, limits.siegeRange) === true;
  }

  onArrest(cop: Player | undefined, suspect: Player, kind: BountyArrestKind): void {
    const heat = this.heatOf(suspect);
    // Kapitel 9: Wer getrennt bleibt und gesucht ist, gilt als verhaftet, ohne Prämie.
    let claimant = kind === 'auto' ? undefined : cop;
    // Verhaftet der Server selbst (15 s nach dem Ergeben), bekommt sie der nächste zugeteilte
    // Polizist mit Sichtkontakt (Kapitel 6).
    if (claimant === undefined && kind === 'surrender') claimant = this.nearestAssigned(suspect);
    let eligible = claimant !== undefined && this.mayClaim(claimant, suspect, heat, suspect.state);
    // Nach Ergeben nur mit genug Sichtkontakt oder Heat ≥ 2: Eine abgesprochene Verhaftung
    // (Schuss in die Luft, sofort ergeben) bringt sonst schnelles Cash (Abschnitt 7).
    if (eligible && claimant && kind === 'surrender') {
      eligible =
        heat >= 2 ||
        this.sightTicks(claimant, suspect) >= this.world.limits.bounty.surrenderSightTicks;
    }
    const itemIds = this.carriedIds(suspect);
    // Seit M5 (4.6): Diebesgut auf Rädern, in dem er sitzt oder das er eben verließ, geht in
    // dieselbe Buchung (Kapitel 6: sofort sichergestellt).
    const street = this.street();
    const vehicle = street?.claimForArrest(suspect);
    if (vehicle) itemIds.push(vehicle.itemId);
    if (itemIds.length === 0 && !eligible) {
      // arrest hat die Beute gesperrt. Ohne Buchung gibt es nichts zu schützen: Bliebe die
      // Sperre, antworteten Take und Extract nach der Zelle für immer Busy.
      this.world.findSystem<LootApi>('loot')?.unlock(suspect);
      return;
    }
    const booked = this.book(
      {
        claim: kind === 'surrender' ? 'surrender' : 'arrest',
        cop: claimant,
        suspect,
        bagId: 0,
        vehicleId: vehicle?.vehicle.id ?? 0,
        heat,
        eligible,
      },
      'arrest',
      itemIds,
      false,
    );
    if (!booked) {
      // Auch ohne getragene Items (nur Diebesgut auf Rädern) lösen: arrest sperrt immer.
      this.world.findSystem<LootApi>('loot')?.unlock(suspect);
      if (vehicle) street?.finishSeize(vehicle.vehicle.id, false);
    }
  }

  onPoliceKo(cop: Player, victim: Player): void {
    if (cop.faction !== Faction.Police || victim.faction === Faction.Police) return;
    // Seit M5 (4.6): K. o. durch die Polizei meldet das Diebesgut auf Rädern des Opfers.
    this.street()?.reportByKnockout(victim);
    const heat = this.heatOf(victim);
    // Die Beute fällt als Tasche (lifecycle). Hier zählt nur die halbe Grundprämie.
    if (!this.mayClaim(cop, victim, heat, victim.state)) return;
    this.book(
      { claim: 'knockout', cop, suspect: victim, bagId: 0, vehicleId: 0, heat, eligible: true },
      'kill',
      [],
      false,
    );
  }

  /**
   * Seit M5 (4.6, 4.10): Sicherstellung von Diebesgut auf Rädern mit den Regeln der Tasche:
   * Anspruch nur für den Zugeteilten (mayClaim), Paar-Grenze und verknüpfte Konten rechnet die
   * Datenbank. street sperrt das Fahrzeug bis zum Ausgang der Buchung.
   */
  onVehicleSeized(cop: Player, vehicle: Vehicle): void {
    const street = this.street();
    const info = street?.claimForSeize(cop, vehicle);
    if (!street || !info) return;
    if (info.ownerAccount <= 0 || info.itemId === '') {
      street.finishSeize(vehicle.id, false);
      return;
    }
    const owner = [...this.world.players.values()].find((player) => player.uid === info.ownerUid);
    // Ein Fahrzeug ohne Einsatz bringt 0 (Abschnitt 7 "Räuber füttert Polizisten mit Beute").
    const eligible = owner !== undefined && this.mayClaim(cop, owner, info.heat, info.position);
    const copId = this.accountOf(cop) ?? null;
    if (copId === info.ownerAccount) {
      street.finishSeize(vehicle.id, false);
      return;
    }
    const op: ShardOp = {
      kind: 'seize',
      roundId: this.roundId(),
      copId,
      suspectId: info.ownerAccount,
      itemIds: [info.itemId],
      bounty: 'bag',
      heat: Math.max(0, Math.min(5, info.heat)),
      eligible: eligible && copId !== null,
      afterPoliceKo: info.afterPoliceKo,
    };
    const opSeq = this.world.ledger.submit(this.name, op, vehicle.id);
    this.pending.set(opSeq, {
      claim: 'seize',
      copId: cop.id,
      copUid: cop.uid,
      suspectId: owner?.id ?? 0,
      suspectUid: info.ownerUid,
      bagId: 0,
      vehicleId: vehicle.id,
      heat: op.heat,
      eligible: op.eligible,
    });
  }

  onBagSeized(cop: Player, bag: BagObject): void {
    const loot = this.world.findSystem<LootApi>('loot');
    if (!hasBagSeizure(loot)) {
      if (!this.warnedNoBagSeizure) {
        this.warnedNoBagSeizure = true;
        this.world.telemetry.emit({
          type: 'ledger_conflict',
          tick: this.world.tick,
          opSeq: 0,
          op: 'seize',
          detail: 'loot_without_bag_seizure',
        });
      }
      return;
    }
    const info = loot.bagSeizeInfo(bag.id);
    if (!info) return;
    if (info.ownerAccount <= 0 || info.itemIds.length === 0) {
      loot.finishBagSeize(bag.id, false);
      return;
    }
    const owner = [...this.world.players.values()].find((player) => player.uid === info.ownerUid);
    // Eine Tasche ohne Einsatz bringt 0 (Abschnitt 7 "Räuber füttert Polizisten mit Beute").
    const eligible = owner !== undefined && this.mayClaim(cop, owner, info.heat, bag.position);
    const op: ShardOp = {
      kind: 'seize',
      roundId: this.roundId(),
      copId: this.accountOf(cop) ?? null,
      suspectId: info.ownerAccount,
      itemIds: [...info.itemIds],
      bounty: 'bag',
      heat: Math.max(0, Math.min(5, info.heat)),
      eligible: eligible && this.accountOf(cop) !== undefined,
      afterPoliceKo: info.afterPoliceKo,
    };
    if (op.copId === op.suspectId) {
      loot.finishBagSeize(bag.id, false);
      return;
    }
    const opSeq = this.world.ledger.submit(this.name, op, bag.id);
    this.pending.set(opSeq, {
      claim: 'seize',
      copId: cop.id,
      copUid: cop.uid,
      suspectId: owner?.id ?? 0,
      suspectUid: info.ownerUid,
      bagId: bag.id,
      vehicleId: 0,
      heat: op.heat,
      eligible: op.eligible,
    });
  }

  onLedger(outcome: LedgerOutcome): void {
    const pending = this.pending.get(outcome.opSeq);
    if (!pending) return;
    this.pending.delete(outcome.opSeq);
    const result = outcome.result;
    const cop = this.present(pending.copId, pending.copUid);
    const suspect = this.present(pending.suspectId, pending.suspectUid);
    const loot = this.world.findSystem<LootApi>('loot');
    if (!result.ok) {
      if (result.error === 'round_aborted') return;
      // Konflikt: Mindestens ein Item ist nicht mehr im Umlauf. Der Shard übernimmt den Stand
      // der Datenbank und gibt die Beute nicht wieder frei (sonst ließe sie sich doppelt buchen).
      const gone = result.error === 'conflict';
      if (pending.vehicleId !== 0) this.street()?.finishSeize(pending.vehicleId, gone);
      if (pending.claim === 'seize') {
        if (pending.bagId !== 0 && hasBagSeizure(loot)) loot.finishBagSeize(pending.bagId, gone);
      } else if (suspect && loot) {
        if (gone) this.loseCarried(loot, suspect);
        else loot.unlock(suspect);
      }
      return;
    }
    if (result.data.kind !== 'seize') return;
    const data = result.data;
    // Das Fahrzeug verschwindet, der Dieb bekommt LootLost 6 (street).
    if (pending.vehicleId !== 0) this.street()?.finishSeize(pending.vehicleId, true);
    const carried = data.items - (pending.vehicleId !== 0 ? 1 : 0);
    if (pending.claim === 'seize') {
      if (pending.bagId !== 0 && hasBagSeizure(loot)) loot.finishBagSeize(pending.bagId, true);
    } else if (suspect && loot && carried <= 0) {
      // Nichts Getragenes in der Buchung (z. B. nur Diebesgut auf Rädern): Die Sperre aus arrest
      // muss trotzdem fallen, sonst antworten Take und Extract nach der Zelle für immer Busy.
      if (pending.claim === 'arrest' || pending.claim === 'surrender') loot.unlock(suspect);
    } else if (suspect && loot) {
      loot.removeAll(suspect);
      this.world.emit({
        event: {
          type: EventType.LootLost,
          reason: pending.claim === 'knockout' ? LootLostReason.Knockout : LootLostReason.Arrested,
          items: Math.min(255, carried),
          value: data.value,
        },
        to: { kind: 'player', id: suspect.id },
      });
    }
    if (cop) {
      this.world.emit({
        event: {
          type: EventType.Payout,
          reason: PAYOUT_REASON[pending.claim],
          cash: data.cash,
          rep: Math.min(0xffff, data.rep),
          rank: Math.min(0xffff, data.rank),
          flags: data.flags,
        },
        to: { kind: 'player', id: cop.id },
      });
    }
    // Eine Zeile pro Prämie: Paar, Heat, Wert, Anspruch und Kürzung (Paar-Statistik, M7).
    this.world.telemetry.emit({
      type: 'payout',
      tick: this.world.tick,
      cop: pending.copUid,
      suspect: pending.suspectUid,
      kind: pending.claim,
      heat: pending.heat,
      value: data.value,
      eligible: pending.eligible,
      flags: data.flags,
    });
  }

  // -------------------------------------------------------------------------

  /**
   * Anspruch (Kapitel 6, 8.10a): Der Polizist ist dem Einsatz des Räubers zugeteilt, das Heat bei
   * der Tat war ≥ 1, und der Polizist belagert keinen Extraction-Punkt in der Nähe der Tat.
   */
  private mayClaim(
    cop: Player,
    suspect: Player,
    heat: number,
    where: { x: number; z: number },
  ): boolean {
    if (cop.faction !== Faction.Police || heat < 1) return false;
    const dispatch = this.world.findSystem<DispatchApi>('dispatch');
    if (!dispatch?.isAssigned(cop, suspect)) return false;
    return !this.besieged(cop, where);
  }

  /** Nächster zugeteilter Polizist mit Sichtkontakt zum Räuber, sonst undefined. */
  private nearestAssigned(suspect: Player): Player | undefined {
    const dispatch = this.world.findSystem<DispatchApi>('dispatch');
    const interest = this.world.findSystem<InterestSystem>('interest');
    if (!dispatch || !interest) return undefined;
    let best: Player | undefined;
    let bestDistance = Number.POSITIVE_INFINITY;
    for (const cop of this.world.players.values()) {
      if (cop.faction !== Faction.Police || !dispatch.isAssigned(cop, suspect)) continue;
      if (!interest.hasLos(cop, suspect)) continue;
      const dx = cop.state.x - suspect.state.x;
      const dz = cop.state.z - suspect.state.z;
      const distance = dx * dx + dz * dz;
      if (distance < bestDistance || (distance === bestDistance && best && cop.id < best.id)) {
        best = cop;
        bestDistance = distance;
      }
    }
    return best;
  }

  /** Reiht seize ein. false, wenn die Buchung gar nicht möglich ist (kein Konto). */
  private book(
    claim: {
      claim: Claim;
      cop: Player | undefined;
      suspect: Player;
      bagId: number;
      vehicleId: number;
      heat: number;
      eligible: boolean;
    },
    bounty: BountyKind,
    itemIds: readonly string[],
    afterPoliceKo: boolean,
  ): boolean {
    const suspectId = this.accountOf(claim.suspect);
    if (suspectId === undefined) return false;
    const copId = claim.cop ? (this.accountOf(claim.cop) ?? null) : null;
    if (copId === suspectId) return false;
    const eligible = claim.eligible && copId !== null;
    const heat = Math.max(0, Math.min(5, claim.heat));
    const opSeq = this.world.ledger.submit(
      this.name,
      {
        kind: 'seize',
        roundId: this.roundId(),
        copId,
        suspectId,
        itemIds: [...itemIds],
        bounty,
        heat,
        eligible,
        afterPoliceKo,
      },
      claim.suspect.id,
    );
    this.pending.set(opSeq, {
      claim: claim.claim,
      copId: claim.cop?.id ?? 0,
      copUid: claim.cop?.uid ?? '',
      suspectId: claim.suspect.id,
      suspectUid: claim.suspect.uid,
      bagId: claim.bagId,
      vehicleId: claim.vehicleId,
      heat,
      eligible,
    });
    return true;
  }

  /** Nach einem Konflikt: Die Beute ist weg, der Träger erfährt es wie nach einer Verhaftung. */
  private loseCarried(loot: LootApi, suspect: Player): void {
    const carried = loot.carried(suspect);
    loot.removeAll(suspect);
    if (carried.items === 0) return;
    this.world.emit({
      event: {
        type: EventType.LootLost,
        reason: LootLostReason.Arrested,
        items: Math.min(255, carried.items),
        value: carried.value,
      },
      to: { kind: 'player', id: suspect.id },
    });
  }

  /**
   * Item-IDs der getragenen Beute. Nur lesend aus der Komponente von loot (ARCHITECTURE.md 2.2):
   * LootApi nennt keine IDs, und die Buchung braucht genau die gebuchten Items.
   */
  private carriedIds(player: Player): string[] {
    const items = (player.comp as { loot?: { items?: readonly { itemId?: unknown }[] } }).loot
      ?.items;
    if (!items) return [];
    const ids: string[] = [];
    for (const item of items) if (typeof item.itemId === 'string') ids.push(item.itemId);
    return ids;
  }

  private heatOf(player: Player): number {
    return this.world.findSystem<HeatApi>('heat')?.heatOf(player) ?? 0;
  }

  /** street mit den Methoden für Diebesgut auf Rädern (fehlt in Tests ohne M5-Systeme). */
  private street(): StreetSystem | undefined {
    const street = this.world.findSystem<StreetSystem>('street');
    return typeof street?.claimForSeize === 'function' ? street : undefined;
  }

  private accountOf(player: Player): number | undefined {
    return this.world.findSystem<RoundApi>('round')?.accountOf(player);
  }

  private roundId(): string {
    return this.world.system<RoundApi>('round').roundId();
  }

  /** Die Figur, wenn sie noch dieselbe ist (IDs werden nach dem Verlassen neu vergeben). */
  private present(id: number, uid: string): Player | undefined {
    const player = this.world.players.get(id);
    return player && player.uid === uid ? player : undefined;
  }

  private cellOf(position: { x: number; z: number }): number {
    return cellKey(position.x, position.z, this.world.limits.dispatch.cellSize);
  }

  private minuteActive(state: BountyState): boolean {
    return state.assigned || state.newCells >= this.world.limits.bounty.activeCells;
  }

  /** Die laufende Minute ist aktiv und noch nicht mit einem früheren leave bezahlt. */
  private countsAsActive(state: BountyState): boolean {
    return state.minute !== state.paidMinute && this.minuteActive(state);
  }

  /**
   * Gehalt (Kapitel 3, 4.10): Eine Minute ist aktiv mit Einsatz oder mit 3 Rasterzellen, in denen
   * der Polizist in den 5 Minuten davor nicht war. Ein Makro im Kreis bleibt in denselben Zellen.
   */
  private trackActivity(player: Player, tick: number, onDuty: boolean): void {
    const state = player.comp.bounty;
    const limits = this.world.limits.bounty;
    const minute = Math.floor(tick / MINUTE_TICKS);
    if (minute !== state.minute) {
      if (this.countsAsActive(state)) {
        state.activeMinutes = Math.min(limits.salaryMaxMinutes, state.activeMinutes + 1);
      }
      state.minute = minute;
      state.newCells = 0;
      state.assigned = false;
      for (const [cell, seen] of state.cells) {
        if (seen < minute - limits.cellMemoryMinutes) state.cells.delete(cell);
      }
      if (state.cell >= 0) state.cells.set(state.cell, minute);
    }
    if (onDuty) state.assigned = true;
    // Wer nicht in der Welt steht (Zelle, extrahiert), läuft keine Streife.
    if (player.detached) return;
    const cell = this.cellOf(player.state);
    if (cell === state.cell) return;
    const seen = state.cells.get(cell);
    if (seen === undefined || seen < minute - limits.cellMemoryMinutes) state.newCells++;
    state.cells.set(cell, minute);
    state.cell = cell;
  }

  /**
   * Sichtkontakt pro Paar, alle observeTicks Ticks und pro Räuber versetzt (wie heat). Gezählt
   * wird nur bei Heat ≥ 1: Nur dann kann es eine Prämie geben.
   */
  private trackSight(tick: number): void {
    const interest = this.world.findSystem<InterestSystem>('interest');
    const heat = this.world.findSystem<HeatApi>('heat');
    if (!interest || !heat) return;
    const step = Math.max(1, this.world.limits.heat.observeTicks);
    for (const robber of this.world.players.values()) {
      if (robber.faction === Faction.Police || robber.id % step !== tick % step) continue;
      if (heat.heatOf(robber) < 1) continue;
      for (const cop of this.world.players.values()) {
        if (cop.faction !== Faction.Police || !interest.hasLos(cop, robber)) continue;
        const key = pairKey(cop, robber);
        this.sight.set(key, (this.sight.get(key) ?? 0) + step);
      }
    }
  }
}

const PAYOUT_REASON: Readonly<Record<Claim, PayoutReason>> = {
  arrest: PayoutReason.Arrest,
  surrender: PayoutReason.Arrest,
  knockout: PayoutReason.Knockout,
  seize: PayoutReason.Seizure,
};
