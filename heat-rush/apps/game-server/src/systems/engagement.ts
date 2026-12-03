import { ExtractPhase, Faction, PlayerStatus, RoundPhase } from '@heatrush/protocol';
import { inZone } from '@heatrush/sim';
import { sameTeam, type Player, type PlayerComponents } from '../world/player';
import type { World } from '../world/world';
import type {
  DamageRule,
  EngagementApi,
  EngagementWeapon,
  ExtractionApi,
  HeatApi,
  LootApi,
  RoundApi,
  Vehicle,
} from './api';
import type { LifecycleSystem } from './lifecycle';
import type { LeaveReason } from './system';

export interface EngageState {
  /**
   * Vergeltung unter Räubern: Bis vor diesen Tick darf das Team mit diesem Schlüssel die Figur
   * angreifen, weil sie einen Träger heißer Ware aus diesem Team beschossen hat (Prompt
   * Kapitel 3: "ab dem ersten Schuss 60 Sekunden"). Jeder weitere Beschuss verlängert.
   */
  retaliationUntil: Map<string, number>;
  /** Team-Schlüssel: die Party, wer allein spielt, ist sein eigenes Team. */
  teamKey: string;
  /**
   * Stand zu Beginn des Kampf-Ticks. Ob ein Schuss wirkt, hängt für alle Schützen eines Ticks
   * an demselben Stand. Sonst entschiede die Reihenfolge der Spieler, sobald das Opfer im selben
   * Tick selbst schießt (Heat, "hat geschossen", Spawn-Schutz).
   */
  heat: number;
  shotRecently: boolean;
  protected: boolean;
  hot: boolean;
}

declare module '../world/player' {
  interface PlayerComponents {
    engage: EngageState;
  }
}

/** Vergeltung, die ein Rauswurf nicht wegwischen darf. */
interface CarriedRetaliation {
  entries: Map<string, number>;
  untilTick: number;
}

/** Ein Beschuss, der ab dem nächsten Tick zählt. */
interface PendingShot {
  shooter: Player;
  key: string;
  untilTick: number;
}

export function teamKeyOf(player: Player): string {
  return player.party !== 0 ? `p${player.faction}:${player.party}` : `u${player.uid}`;
}

/**
 * Einsatzregeln und Schutzzonen (docs/design/M4.md 4.9). combat fragt nur noch hier, ob ein
 * Treffer wirkt. Die erste zutreffende Zeile gilt:
 *
 * 1. Runde beendet oder abgebrochen, Opfer extrahiert, in der Buchung der Extraction, ergeben,
 *    gefesselt, K. o. oder in der Zelle: none.
 * 2. Angreifer steht in einer Schutzzone: none.
 * 3. Opfer hat Spawn-Schutz (lifecycle.isProtected): none.
 * 4. Gleiches Team, Polizei gegen Polizei: none (Polizei zählt combat als friendly_fire).
 * 5. Polizei gegen Crew: Heat ≥ 1 nonlethal, ab Heat 3 oder nach eigenem Schuss full.
 * 6. Crew gegen Crew: im Umkreis der 6 Extraction-Punkte none, sonst full gegen heiße Ware und
 *    zur Vergeltung, sonst none.
 * 7. Crew gegen Polizei: full.
 *
 * Heat, "hat geschossen", Spawn-Schutz und heiße Ware gelten mit dem Stand zu Beginn des Ticks
 * (engagement läuft direkt vor combat), ein Beschuss für die Vergeltung ab dem nächsten Tick.
 */
export class EngagementSystem implements EngagementApi {
  readonly name = 'engagement';
  private world!: World;
  private life: LifecycleSystem | undefined;
  private heat: HeatApi | undefined;
  private loot: LootApi | undefined;
  private extraction: ExtractionApi | undefined;
  private round: RoundApi | undefined;
  private readonly pending: PendingShot[] = [];
  /** Räuber, die zu Beginn dieses Ticks heiße Ware trugen (meist keiner). */
  private readonly hot: Player[] = [];
  private readonly carried = new Map<string, CarriedRetaliation>();

  init(world: World): void {
    this.world = world;
    this.life = world.findSystem<LifecycleSystem>('lifecycle');
    this.heat = world.findSystem<HeatApi>('heat');
    this.loot = world.findSystem<LootApi>('loot');
    this.extraction = world.findSystem<ExtractionApi>('extraction');
    this.round = world.findSystem<RoundApi>('round');
  }

  onJoin(player: Player, resumed: boolean): void {
    if (resumed) return;
    const state: EngageState = {
      retaliationUntil: new Map(),
      teamKey: teamKeyOf(player),
      heat: 0,
      shotRecently: false,
      protected: false,
      hot: false,
    };
    player.comp.engage = state;
    // Wer einen Träger beschossen hat, wird durch einen provozierten Rauswurf nicht unangreifbar.
    const carried = this.carried.get(player.uid);
    if (carried) {
      this.carried.delete(player.uid);
      if (carried.untilTick > this.world.tick) state.retaliationUntil = carried.entries;
    }
    // Den Stand füllt tick() vor dem ersten Kampf-Tick der Figur. Hier gibt es die Komponenten
    // der Systeme nach engagement (loot) noch nicht.
  }

  onLeave(player: Player, reason: LeaveReason): void {
    if (reason === 'shutdown') return;
    const entries = player.comp.engage.retaliationUntil;
    let untilTick = 0;
    for (const until of entries.values()) untilTick = Math.max(untilTick, until);
    if (untilTick > this.world.tick) this.carried.set(player.uid, { entries, untilTick });
  }

  /** Neuer Einstieg nach K. o. oder Zelle: Die alte Rechnung ist beglichen. */
  onRespawn(player: Player): void {
    player.comp.engage.retaliationUntil.clear();
  }

  tick(tick: number): void {
    // Beschuss aus dem letzten Tick gilt ab jetzt.
    for (const shot of this.pending) {
      const map = shot.shooter.comp.engage.retaliationUntil;
      map.set(shot.key, Math.max(map.get(shot.key) ?? 0, shot.untilTick));
    }
    this.pending.length = 0;
    this.hot.length = 0;
    for (const player of this.world.players.values()) {
      const map = player.comp.engage.retaliationUntil;
      if (map.size > 0) {
        for (const [key, until] of map) if (until <= tick) map.delete(key);
      }
      this.snapshot(player);
      if (player.comp.engage.hot && player.faction === Faction.Crew) this.hot.push(player);
    }
    if (this.carried.size > 0 && tick % 30 === 0) {
      for (const [uid, entry] of this.carried) {
        if (entry.untilTick <= tick) this.carried.delete(uid);
      }
    }
  }

  /**
   * Seit M5 (docs/design/M5.md 4.10): Leere Fahrzeuge, Sperren (Modell 7), NPC-Fahrzeuge und
   * Fahrzeuge nach dem Ende der Runde nehmen keinen Schaden. Sonst gilt die stärkste Regel über
   * die Insassen: Wer einen Insassen treffen dürfte, darf das Fahrzeug beschädigen. Rammen und
   * Nagelgurt sind nicht tödlich, ob tödlich nötig ist, prüft der Aufrufer am Ergebnis.
   */
  mayDamageVehicle(attacker: Player, vehicle: Vehicle, weapon: EngagementWeapon): DamageRule {
    if (vehicle.def.id === 7 || vehicle.origin === 'npc' || vehicle.origin === 'block') {
      return 'none';
    }
    const phase = this.round?.phase();
    if (phase === RoundPhase.Ended || phase === RoundPhase.Aborted) return 'none';
    const asWeapon = typeof weapon === 'number' ? weapon : 0;
    let best: DamageRule = 'none';
    for (const id of vehicle.seats) {
      if (id === 0) continue;
      const occupant = this.world.players.get(id);
      if (occupant === undefined) continue;
      const rule = this.mayDamage(attacker, occupant, asWeapon);
      if (rule === 'full') return 'full';
      if (rule === 'nonlethal') best = 'nonlethal';
    }
    return best;
  }

  mayDamage(attacker: Player, victim: Player, _weapon: number): DamageRule {
    if (attacker === victim) return 'none';
    // 1. Runde vorbei, Opfer außer Reichweite jeder Wirkung.
    const phase = this.round?.phase();
    if (phase === RoundPhase.Ended || phase === RoundPhase.Aborted) return 'none';
    if (!VULNERABLE.has(victim.comp.life.status)) return 'none';
    const victimComp: Partial<PlayerComponents> = victim.comp;
    if (victimComp.extract?.phase === ExtractPhase.Booking) return 'none';
    // 2. Aus einer Schutzzone heraus macht niemand Schaden (Prompt Kapitel 6).
    if (this.inSafeZone(attacker)) return 'none';
    const engage = victim.comp.engage;
    // 3. Spawn-Schutz, nur in der Zone, mit Heat 0 und ohne Beute (lifecycle.isProtected).
    if (engage.protected) return 'none';
    // 4. Eigenes Team, Polizei untereinander.
    if (sameTeam(attacker, victim)) return 'none';
    if (attacker.faction === Faction.Police) {
      if (victim.faction === Faction.Police) return 'none';
      // 5. Regeln aus M2: Polizei wirkt nur auf Gesuchte, tödlich ab Heat 3 oder gegen
      // jemanden, der selbst kürzlich geschossen hat.
      if (engage.heat < 1) return 'none';
      return engage.heat >= 3 || engage.shotRecently ? 'full' : 'nonlethal';
    }
    // 7. Crew gegen Polizei.
    if (victim.faction === Faction.Police) return 'full';
    // 6. Crew gegen Crew. Die Regel gilt an allen 6 Punkten, sie verrät die aktiven nicht.
    if (this.nearExtraction(attacker) || this.nearExtraction(victim)) return 'none';
    if (engage.hot) return 'full';
    const until = engage.retaliationUntil.get(attacker.comp.engage.teamKey);
    return until !== undefined && until > this.world.tick ? 'full' : 'none';
  }

  inSafeZone(player: Player): boolean {
    for (const zone of this.world.level.safeZones ?? []) {
      if (inZone(zone, player.state)) return true;
    }
    return false;
  }

  /** Räuber mit heißer Ware zu Beginn dieses Ticks (combat prüft daran den Beschuss). */
  hotCarriers(): readonly Player[] {
    return this.hot;
  }

  /**
   * Ein Schuss von shooter ging näher als nearMissRange an carrier vorbei oder traf ihn (combat).
   * Zählt nur unter Räubern verschiedener Teams und nur, wenn carrier zu Beginn des Ticks heiße
   * Ware trug. Ab dem nächsten Tick darf das Team des Trägers den Schützen angreifen.
   */
  recordShotAt(shooter: Player, carrier: Player): void {
    if (shooter === carrier || shooter.faction !== Faction.Crew) return;
    if (carrier.faction !== Faction.Crew || sameTeam(shooter, carrier)) return;
    if (!carrier.comp.engage.hot) return;
    const ticks = this.world.limits.bounty.retaliationTicks;
    // Zählt ab dem nächsten Tick: + 1, damit die volle Dauer gilt.
    this.pending.push({
      shooter,
      key: carrier.comp.engage.teamKey,
      untilTick: this.world.tick + 1 + ticks,
    });
  }

  private nearExtraction(player: Player): boolean {
    if (!this.extraction) return false;
    const range = this.world.limits.bounty.extractSafeRange;
    return this.extraction.near(player.state.x, player.state.z, range);
  }

  private snapshot(player: Player): void {
    const engage = player.comp.engage;
    engage.heat = this.heat?.heatOf(player) ?? 0;
    engage.shotRecently = this.heat?.shotRecently(player) ?? false;
    engage.protected = this.life?.isProtected(player) ?? false;
    engage.hot = this.loot?.isHot(player) ?? false;
  }
}

/** Wer in diesem Status überhaupt getroffen werden kann (Betäubte und sich Ergebende ja). */
const VULNERABLE: ReadonlySet<PlayerStatus> = new Set([
  PlayerStatus.Alive,
  PlayerStatus.Stunned,
  PlayerStatus.Surrendering,
]);
