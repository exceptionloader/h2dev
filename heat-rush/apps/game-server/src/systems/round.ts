import type { Side } from '@heatrush/content';
import {
  BookingCode,
  BookingOp,
  EventType,
  Faction,
  PayoutReason,
  PlayerStatus,
  RoundPhase,
  TICK_MS,
} from '@heatrush/protocol';
import { ROUND } from '@heatrush/sim';
import type { LedgerOutcome } from '../ledger/types';
import type { Player } from '../world/player';
import type { World } from '../world/world';
import type { HideSystem, JoinCheck, LootApi, RoundApi, VehiclesApi } from './api';
import type { BountySystem } from './bounty';
import type { CrimeSystem } from './crime';
import type { LifecycleSystem } from './lifecycle';
import type { LeaveReason, System } from './system';
import type { VehiclesSystem } from './vehicles';

/** Ablauf einer Runde in Ticks. ShardOptions.round kürzt ihn für Tests. */
export interface RoundTiming {
  ticks: number;
  joinUntilTick: number;
  finalFromTick: number;
  reentryTicks: number;
}

export interface RoundState {
  /** Konto im Ledger. Eine Figur entsteht erst nach dem Commit von enter, also immer > 0. */
  accountId: number;
  side: Side;
  enteredTick: number;
  /** opSeq einer ausstehenden Buchung enter für den Wiedereinstieg, 0 = keine. */
  reentry: number;
}

declare module '../world/player' {
  interface PlayerComponents {
    round: RoundState;
  }
}

/** Punktetafel: Zahl der Figuren je Seite, träge erneuert (docs/design/M4.md 2.3). */
export interface RoundScore {
  crew: number;
  police: number;
}

/**
 * Wie der Shard endet (docs/design/M4.md 4.2): Code 0 nach regulärem Ende mit Commit von
 * closeRound, Code 1 nach Abbruch (round_aborted, Lebenszeichen) oder wenn closeRound nicht
 * rechtzeitig durchkommt. Dann greift die Absturz-Regel der Datenbank (5.5).
 */
export interface ShardEnd {
  code: 0 | 1;
  reason: 'over' | 'aborted' | 'failed';
}

/** Prüft und vervollständigt einen gekürzten Ablauf. Unsinnige Werte sind ein Fehler im Aufrufer. */
export function resolveRoundTiming(overrides: Partial<RoundTiming> = {}): RoundTiming {
  const timing: RoundTiming = { ...ROUND, ...overrides };
  const valid =
    Number.isInteger(timing.ticks) &&
    Number.isInteger(timing.joinUntilTick) &&
    Number.isInteger(timing.finalFromTick) &&
    Number.isInteger(timing.reentryTicks) &&
    timing.ticks > 0 &&
    timing.joinUntilTick >= 0 &&
    timing.joinUntilTick <= timing.ticks &&
    timing.finalFromTick >= 0 &&
    timing.finalFromTick <= timing.ticks &&
    timing.reentryTicks >= 0;
  if (!valid) throw new Error('Ungültiger Ablauf der Runde (ShardOptions.round)');
  return timing;
}

/** Teilnehmer der Runde: erste Seite und Konto, für die ganze Runde (Kapitel 4). */
interface Participant {
  side: Side;
  accountId: number;
}

/**
 * Runde (docs/design/M4.md 4.2): Phasen nach Tick, Teilnehmerliste mit fester Seite, Beitritt bis
 * joinUntilTick, Wiedereinstieg nach einer Extraction, Ende mit forfeitAll und closeRound, Abbruch.
 *
 * Den Beitritt selbst bucht der Shard (enter vor Welcome, shard.ts). Er trägt das Konto nach dem
 * Commit mit admit() ein. Ende und Abbruch meldet result(): Der Shard trennt dann alle und der
 * Prozess endet (main.ts).
 */
export class RoundSystem implements RoundApi {
  readonly name = 'round';
  private world!: World;
  private readonly timing: RoundTiming;
  private readonly id: string;
  private current: RoundPhase = RoundPhase.Running;
  /** Phase, die Clients kennen: Ended erst nach dem Commit von closeRound. */
  private announced: RoundPhase = RoundPhase.Running;
  /** Teilnehmer der Runde nach Discord-ID, auch alle Ausgeschiedenen. */
  private readonly participants = new Map<string, Participant>();
  private score: RoundScore = { crew: 0, police: 0 };
  private scoreTick = Number.NEGATIVE_INFINITY;
  /** Tick des Endes, -1 solange die Runde läuft. */
  private endedAt = -1;
  /** opSeq von closeRound, 0 solange nicht eingereiht. */
  private closeSeq = 0;
  /** Tick des Commits von closeRound, -1 bis dahin. */
  private closedAt = -1;
  private end: ShardEnd | null = null;

  constructor(options: { timing?: Partial<RoundTiming>; roundId?: string } = {}) {
    this.timing = resolveRoundTiming(options.timing);
    this.id = options.roundId ?? '00000000-0000-4000-8000-000000000000';
  }

  init(world: World): void {
    this.world = world;
  }

  /**
   * Der Shard trägt nach dem Commit von enter ein, wer mit welcher Seite und welchem Konto
   * dabei ist. Die erste Seite gilt für die ganze Runde.
   */
  admit(uid: string, side: Side, accountId: number): void {
    const known = this.participants.get(uid);
    this.participants.set(uid, { side: known?.side ?? side, accountId });
  }

  /** Seite eines Teilnehmers, undefined für jemanden, der noch nie in der Runde war. */
  sideOf(uid: string): Side | undefined {
    return this.participants.get(uid)?.side;
  }

  onJoin(player: Player, resumed: boolean): void {
    if (resumed) return;
    player.comp.round = {
      accountId: this.participants.get(player.uid)?.accountId ?? 0,
      side: player.side,
      enteredTick: this.world.tick,
      reentry: 0,
    };
  }

  /**
   * Die Figur geht endgültig: city_round leeren und das Gehalt buchen. Nach dem Ende erledigt
   * das closeRound, nach einem Abbruch die Datenbank (5.5).
   */
  onLeave(player: Player, _reason: LeaveReason): void {
    if (!this.running()) return;
    const accountId = this.accountOf(player);
    if (accountId === undefined) return;
    const bounty = this.world.findSystem<BountySystem>('bounty');
    const activeMinutes =
      player.faction === Faction.Police && bounty ? bounty.activeMinutes(player) : 0;
    this.world.ledger.submit(
      this.name,
      { kind: 'leave', roundId: this.id, accountId, activeMinutes },
      player.id,
    );
  }

  onLedger(outcome: LedgerOutcome): void {
    const op = outcome.op;
    if (op.kind === 'enter') this.onReentry(outcome);
    else if (op.kind === 'closeRound') this.onClosed(outcome);
    else if (!outcome.result.ok && outcome.result.error === 'round_aborted') this.abort();
  }

  tick(tick: number): void {
    switch (this.current) {
      case RoundPhase.Running:
      case RoundPhase.Final:
        if (tick >= this.timing.ticks) this.finish(tick);
        else if (tick >= this.timing.finalFromTick) this.setPhase(RoundPhase.Final);
        return;
      case RoundPhase.Ended:
        this.closing(tick);
        return;
      case RoundPhase.Aborted:
        return;
    }
  }

  phase(): RoundPhase {
    return this.current;
  }

  /** Phase für die Nachricht Round: Ended erst nach dem Commit von closeRound (4.2 Punkt 5). */
  announcedPhase(): RoundPhase {
    return this.announced;
  }

  roundId(): string {
    return this.id;
  }

  endTick(): number {
    return this.timing.ticks;
  }

  joinOpen(): boolean {
    return this.world.tick <= this.timing.joinUntilTick && this.running();
  }

  canJoin(uid: string, side: Side): JoinCheck {
    // Nach dem Ende oder Abbruch kommt niemand mehr herein, auch kein Teilnehmer.
    if (!this.running()) return 'closed';
    const known = this.participants.get(uid);
    if (known !== undefined) return known.side === side ? 'ok' : 'sideLocked';
    return this.joinOpen() ? 'ok' : 'closed';
  }

  accountOf(player: Player): number | undefined {
    const account = player.comp.round?.accountId;
    return account !== undefined && account > 0 ? account : undefined;
  }

  /**
   * Wiedereinstieg nach einer Extraction (lifecycle ruft das bei Respawn im Status Extracted,
   * sobald die Wartezeit um ist): Buchung enter, nach dem Commit Spawn mit Heat 0. false, wenn
   * die Runde nicht läuft, schon eine Buchung aussteht oder das Ledger im Rückstau ist.
   */
  reenter(player: Player): boolean {
    if (!this.running()) return false;
    const state = player.comp.round;
    if (state.accountId <= 0 || state.reentry !== 0) return false;
    const lifecycle = this.world.findSystem<LifecycleSystem>('lifecycle');
    if (lifecycle?.statusOf(player) !== PlayerStatus.Extracted) return false;
    // Die Wartezeit prüft lifecycle schon (TooEarly). Hier noch einmal, nur lesend: Ein früher
    // Wiedereinstieg wäre eine Flucht aus der Extraction ohne Wartezeit (Abschnitt 7 "Runde").
    if (player.comp.life.statusTicks > 0) return false;
    const ledger = this.world.ledger;
    if (!ledger.healthy() || ledger.busy(player)) return false;
    state.reentry = ledger.submit(
      this.name,
      { kind: 'enter', roundId: this.id, uid: player.uid, side: state.side },
      player.id,
    );
    this.booking(player, BookingCode.Pending);
    return true;
  }

  /** Bricht die Runde als Server-Fehler ab (Phase 4, ohne Wertung). Danach trennt der Shard alle. */
  abort(): void {
    if (this.end?.reason === 'over') return;
    this.current = RoundPhase.Aborted;
    this.announced = RoundPhase.Aborted;
    this.end ??= { code: 1, reason: 'aborted' };
  }

  /** Wie der Shard endet, null solange er weiterläuft. */
  result(): ShardEnd | null {
    return this.end;
  }

  /** Zahl der Figuren je Seite, höchstens alle scoreTicks Ticks neu gezählt. */
  scoreboard(scoreTicks: number): RoundScore {
    const tick = this.world.tick;
    if (tick - this.scoreTick >= scoreTicks) {
      let crew = 0;
      let police = 0;
      for (const player of this.world.players.values()) {
        if (player.side === 'police') police++;
        else crew++;
      }
      this.score = { crew, police };
      this.scoreTick = tick;
    }
    return this.score;
  }

  // -------------------------------------------------------------------------

  private running(): boolean {
    return this.current === RoundPhase.Running || this.current === RoundPhase.Final;
  }

  private setPhase(phase: RoundPhase): void {
    this.current = phase;
    this.announced = phase;
  }

  /**
   * Ende (4.2): Ab jetzt gilt Phase 3 für alle Systeme (kein Schaden, kein Handeln, Stillstand).
   * Getragene Beute und Taschen verfallen. Clients erfahren das Ende erst mit dem Commit von
   * closeRound: Bis dahin zeigen sie die Schlussphase mit abgelaufener Uhr.
   */
  private finish(tick: number): void {
    this.current = RoundPhase.Ended;
    this.endedAt = tick;
    const hide = this.world.findSystem<HideSystem>('hide');
    if (hide) {
      for (const player of this.world.players.values()) hide.forceLeave(player, 'roundEnd');
    }
    this.world.findSystem<LootApi>('loot')?.forfeitAll();
    // Seit M5: Alle steigen aus, Fahrzeuge halten an (vehicles prüft die Phase, 4.10).
    const vehicles = this.world.findSystem<VehiclesApi>('vehicles');
    if (vehicles) {
      for (const player of this.world.players.values()) {
        if (player.mount !== null) vehicles.eject(player, 'roundEnd');
      }
    }
    this.closing(tick);
  }

  /**
   * Offene Buchungen laufen aus (eine Extraction, deren Zeit vor dem Ende ablief, wird noch
   * gutgeschrieben), erst dann closeRound. Kommt der Commit nicht in closeTimeoutMs: Code 1.
   */
  private closing(tick: number): void {
    const limits = this.world.limits.round;
    if (this.closeSeq === 0 && this.world.ledgerQueue.pending() === 0) {
      this.closeSeq = this.world.ledger.submit(
        this.name,
        { kind: 'closeRound', roundId: this.id, salaries: this.salaries() },
        0,
      );
    }
    if (this.closedAt < 0) {
      if (tick - this.endedAt >= Math.ceil(limits.closeTimeoutMs / TICK_MS)) {
        this.end ??= { code: 1, reason: 'failed' };
      }
      return;
    }
    if (tick - this.closedAt >= limits.endKickTicks) this.end ??= { code: 0, reason: 'over' };
  }

  /** Gehälter aller Polizisten in der Welt. Wer vorher ging, bekam seins mit leave. */
  private salaries(): { accountId: number; activeMinutes: number }[] {
    const bounty = this.world.findSystem<BountySystem>('bounty');
    const rows: { accountId: number; activeMinutes: number }[] = [];
    for (const player of this.world.players.values()) {
      if (player.faction !== Faction.Police) continue;
      const accountId = this.accountOf(player);
      if (accountId === undefined) continue;
      rows.push({ accountId, activeMinutes: bounty ? bounty.activeMinutes(player) : 0 });
    }
    return rows.sort((a, b) => a.accountId - b.accountId);
  }

  private onClosed(outcome: LedgerOutcome): void {
    if (outcome.opSeq !== this.closeSeq) return;
    const result = outcome.result;
    if (!result.ok) {
      if (result.error === 'round_aborted') this.abort();
      else this.end ??= { code: 1, reason: 'failed' };
      return;
    }
    this.closedAt = this.world.tick;
    this.announced = RoundPhase.Ended;
    if (result.data.kind !== 'closeRound') return;
    for (const row of result.data.salaries) {
      if (row.cash <= 0) continue;
      for (const player of this.world.players.values()) {
        if (this.accountOf(player) !== row.accountId) continue;
        this.world.emit({
          event: {
            type: EventType.Payout,
            reason: PayoutReason.Salary,
            cash: row.cash,
            rep: 0,
            rank: 0,
            flags: 0,
          },
          to: { kind: 'player', id: player.id },
        });
      }
    }
  }

  /** Ergebnis eines Wiedereinstiegs: Spawn mit Heat 0 nur nach dem Commit. */
  private onReentry(outcome: LedgerOutcome): void {
    if (!outcome.result.ok && outcome.result.error === 'round_aborted') this.abort();
    const player = this.world.players.get(outcome.tag);
    if (!player || outcome.op.kind !== 'enter' || player.uid !== outcome.op.uid) return;
    const state = player.comp.round;
    if (state.reentry !== outcome.opSeq) return;
    state.reentry = 0;
    const result = outcome.result;
    if (!result.ok || !this.running()) {
      this.booking(player, BookingCode.Rejected);
      return;
    }
    const lifecycle = this.world.findSystem<LifecycleSystem>('lifecycle');
    // Wer in der Zwischenzeit die Welt verließ oder nicht mehr extrahiert ist, steigt nicht ein.
    if (!lifecycle || lifecycle.statusOf(player) !== PlayerStatus.Extracted) return;
    this.booking(player, BookingCode.Booked);
    // Brecheisen und Ladungen wie beim Beitritt aus enter: Der Stand des Ledgers ersetzt die
    // Kopie im Shard und hebt eine Sperre nach no_charge auf.
    if (result.data.kind === 'enter') {
      const { prybar, charges, vehicles } = result.data;
      this.world.findSystem<CrimeSystem>('crime')?.setGear(player, prybar, charges);
      // Gekaufte Fahrzeuge gelten auch in der nächsten Runde (5.2): Stand aus dieser Buchung.
      this.world.findSystem<VehiclesSystem>('vehicles')?.setVehicleSkus(player, vehicles);
    }
    lifecycle.respawn(player);
  }

  private booking(player: Player, code: BookingCode): void {
    this.world.emit({
      event: { type: EventType.Booking, op: BookingOp.Enter, code },
      to: { kind: 'player', id: player.id },
    });
  }
}

/** Für Systeme, die nur prüfen wollen, ob die Runde noch läuft. */
export function roundRunning(system: System | undefined): boolean {
  const round = system as RoundApi | undefined;
  if (!round) return true;
  const phase = round.phase();
  return phase === RoundPhase.Running || phase === RoundPhase.Final;
}
