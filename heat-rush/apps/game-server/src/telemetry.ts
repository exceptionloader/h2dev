/**
 * Telemetrie-Ereignisse des Shards. In M1 gehen sie als JSON-Zeilen nach stdout.
 * Ab M7 schreibt eine weitere Senke dieselben Ereignisse nach ClickHouse.
 */
import type { ShardOpKind } from '@heatrush/ledger';
import type { HeatCause } from './systems/api';

export type ViolationKind =
  | 'malformed'
  | 'text_frame'
  | 'input_before_hello'
  | 'action_before_hello'
  | 'duplicate_hello'
  | 'rate_limit'
  | 'input_early'
  | 'seq_replay'
  | 'ack_invalid'
  /** Ziel einer Interaktion, das diesem Client nie übertragen wurde (geratene ID). */
  | 'target_unknown';

/**
 * Zähler des Shards, die im Tick nur hochgezählt werden (kein Schreiben, keine Allokation) und
 * alle paar Sekunden zwischen zwei Ticks als eine Zeile "stats" in die Telemetrie gehen.
 * Reihenfolge und Namen sind fest: Neue Zähler kommen ans Ende.
 */
export const STAT_NAMES = [
  /** Paare, die wegen des Budgets ungeprüft blieben und in die Rückfallregel fielen. */
  'vis_budget_exceeded_total',
  /** Der Worker für die Sichtbarkeit ist ausgefallen und wurde neu gestartet. */
  'vis_worker_down',
  /** Schaden, obwohl der Angreifer dem Opfer nicht übertragen wurde (Prompt 8.4). Soll 0 sein. */
  'invisible_damage_total',
  /** Dasselbe, wenn die Ursache die Sichtweite war (Nacht, Nebel). Ohne Alarm. */
  'invisible_damage_env_total',
  /** Figuren ohne gültige Position (unter der Karte, in einer Wand). */
  'position_invalid',
  /** Eine Figur wurde erst übertragen, als schon echter Sichtkontakt bestand (Pop-in). */
  'late_reveal',
  /** Gesendete Snapshots und ihre Bytes. */
  'snapshot_count',
  'snapshot_bytes',
  /** Einträge, die nicht ins Paket passten und auf den nächsten Tick warten. */
  'snapshot_deferred_total',
  /** Ereignisse und ihre Bytes, dazu die über der Grenze verworfenen. */
  'events_count',
  'events_bytes',
  'events_dropped_total',
  /** Abgelehnte Interaktionen nach Grund. */
  'interact_denied_range',
  'interact_denied_sight',
  'interact_denied_state',
  'interact_denied_target',
  'interact_denied_busy',
  'interact_denied_handler',
  /** Ziel, das dem Client nie übertragen wurde, und Ziel, das gerade erst entfernt wurde. */
  'target_unknown',
  'target_stale',
  /** Seit M4: Wiederholungen und Konflikte im Ledger (docs/design/M4.md 4.1). Konflikt soll 0 sein. */
  'ledger_retry_total',
  'ledger_conflict_total',
  /** Längste Wartezeit einer offenen Buchung seit der letzten Zeile (Höchstwert, nicht Summe). */
  'ledger_pending_max_ms',
  /** Welt-Ziele ohne freien Platz im Sichtbarkeits-Frame: Für eine Tasche gilt dann PVS bis 30 m. */
  'world_target_overflow_total',
  /** Treffer unter Polizisten (ohne Schaden, docs/design/M4.md 4.9). */
  'friendly_fire',
  /** Seit M5 (docs/design/M5.md 4.2 bis 4.9). Ungültiger Fahrzeugzustand nach dem Schritt. Soll 0 sein. */
  'vehicle_state_invalid',
  /** Kollisionspaare über dem Budget von 256 pro Tick (Rest im nächsten Tick). */
  'collision_overflow_total',
  /** Ein Polizist rammt ein Fahrzeug, dessen Insassen alle Heat 0 haben (ohne Schaden). */
  'police_ram_innocent',
  /** Störung eines NPCs ohne freien Schatten-Platz: Sie beginnt nicht (Schattenregel 4.4). */
  'npc_shadow_full',
  /** NPC-Fahrzeug ohne freien Platz für volle Simulation: unbewegliches Hindernis. */
  'npc_sim_full',
  /** Zeugen-Strahlen über dem Budget von 100 pro Sekunde (der Rest im nächsten Durchgang). */
  'witness_ray_overflow_total',
  /** Gestörte NPCs, die den Plan nicht rechtzeitig erreichten und entfernt wurden. */
  'npc_return_timeout',
] as const;
export type StatName = (typeof STAT_NAMES)[number];

const STAT_INDEX: ReadonlyMap<string, number> = new Map(
  STAT_NAMES.map((name, index) => [name, index]),
);

/** Die Zähler selbst: ein festes Feld, das add() nur beschreibt. */
export class StatCounters {
  private readonly values = new Float64Array(STAT_NAMES.length);

  add(name: StatName, amount = 1): void {
    const index = STAT_INDEX.get(name);
    if (index !== undefined) this.values[index]! += amount;
  }

  /** Für Höchstwerte (z. B. ledger_pending_max_ms): behält den größeren Wert bis zum Abholen. */
  max(name: StatName, value: number): void {
    const index = STAT_INDEX.get(name);
    if (index !== undefined && value > this.values[index]!) this.values[index] = value;
  }

  get(name: StatName): number {
    return this.values[STAT_INDEX.get(name) ?? 0] ?? 0;
  }

  /** Alle Zähler ungleich 0 als Tabelle. Danach stehen alle wieder auf 0. */
  drain(): Partial<Record<StatName, number>> {
    const out: Partial<Record<StatName, number>> = {};
    STAT_NAMES.forEach((name, index) => {
      const value = this.values[index]!;
      if (value !== 0) out[name] = value;
    });
    this.values.fill(0);
    return out;
  }
}

/** Ende eines Beute-Laufs (loot_run): Was mit der getragenen Beute geschah. */
export type LootRunEnd =
  'extracted' | 'seized' | 'knockout' | 'dropped' | 'disconnect' | 'roundOver' | 'voided';

/** Ausgang eines Einsatzes (incident) für die Paar-Statistik (8.10a). */
export type IncidentEnd = 'arrest' | 'knockout' | 'extracted' | 'lost' | 'roundOver';

/** Kennzahlen der Sichtbarkeitsberechnung seit dem letzten Abholen (siehe visibility/types.ts). */
export interface VisStatsRow {
  passes: number;
  rays: number;
  durationP50Ms: number;
  durationP99Ms: number;
  budgetExceeded: number;
  fallbacks: number;
  invalidPairs: number;
  workerRestarts: number;
}

/** Schattenregel (4.4) einer NPC-Art seit dem letzten Abholen (4.11, npc_shadow). */
export interface NpcShadowKindRow {
  /** Begonnene Störungen (Schatten-Platz vergeben). */
  count: number;
  /** Beim Abholen gestört. */
  active: number;
  /** Beendete Störungen und ihre Dauer in Ticks (Summe und längste). */
  ended: number;
  ticksSum: number;
  ticksMax: number;
  /** Abgelehnte Störungen: kein Schatten-Platz frei (wie der Zähler npc_shadow_full). */
  rejected: number;
}

export interface NpcShadowRow {
  vehicle: NpcShadowKindRow;
  pedestrian: NpcShadowKindRow;
}

/** Leere Zeile npc_shadow, z. B. ohne Verkehr (Testlevel ohne Port Solano). */
export function emptyNpcShadow(): NpcShadowRow {
  const row = (): NpcShadowKindRow => ({
    count: 0,
    active: 0,
    ended: 0,
    ticksSum: 0,
    ticksMax: 0,
    rejected: 0,
  });
  return { vehicle: row(), pedestrian: row() };
}

/**
 * Zeitanteile am Tick (4.11, tick_share) seit dem letzten Abholen: je System die Summe und der
 * längste einzelne Tick in ms, gemessen im Shard um system.tick. net: Sichtbarkeits-Frame,
 * interest, Snapshots und Ereignisse. Systeme ohne messbare Zeit fehlen.
 */
export interface TickShareRow {
  ticks: number;
  systems: Record<string, { sumMs: number; maxMs: number }>;
}

export type TelemetryEvent =
  /** resumed: Die Verbindung hat eine Figur übernommen, die schon in der Welt stand. */
  | { type: 'join'; tick: number; uid: string; playerId: number; resumed: boolean }
  /** Die Verbindung ist weg, die Figur bleibt für die Reconnect-Frist stehen. */
  | { type: 'disconnect'; tick: number; uid: string; playerId: number; reason: string }
  /** Die Figur hat die Welt verlassen. */
  | { type: 'leave'; tick: number; uid: string; playerId: number; reason: string }
  /** by: Shard-ID dessen, der den tödlichen Schaden gemacht hat, 0 = niemand. */
  | { type: 'death'; tick: number; uid: string; playerId: number; by: number }
  /** Serverseitiger Teleport an einen Spawn. from: Status davor (PlayerStatus). */
  | { type: 'respawn'; tick: number; uid: string; playerId: number; from: number }
  /** Verhaftung. by: Shard-ID des Polizisten, 0 = niemand. kind: ArrestKind. */
  | { type: 'arrest'; tick: number; uid: string; playerId: number; by: number; kind: number }
  /** Serverseitiger Teleport in die Zelle (Prompt 8.4: Teleport nur mit Protokolleintrag). */
  | { type: 'jail'; tick: number; uid: string; playerId: number; kind: number; ticks: number }
  /** Aktion im falschen Zustand: kein Verstoß, aber ein Signal (Prompt 8.5). */
  | { type: 'action_rejected'; tick: number; uid: string; kind: number; code: number }
  /**
   * Mehr Ereignisse in einem Tick, als in ein Paket passen. Höchstens eine Zeile pro Tick für
   * den ganzen Shard. clients: betroffene Clients, count: verworfene Ereignisse zusammen.
   */
  | { type: 'events_dropped'; tick: number; clients: number; count: number }
  | { type: 'kick'; tick: number; uid: string | null; reason: number; detail: string }
  | {
      type: 'violation';
      tick: number;
      uid: string | null;
      kind: ViolationKind;
      weight: number;
      score: number;
      detail?: string;
    }
  | { type: 'auth_failed'; tick: number; error: string }
  | { type: 'audit_fail'; tick: number; uid: string; detail: string }
  /**
   * Serverseitiges Versetzen einer Figur außerhalb von Respawn und Zelle (Prompt 8.4: Teleport
   * nur mit Protokolleintrag), z. B. Zurücksetzen aus einer ungültigen Position.
   */
  | { type: 'teleport'; tick: number; uid: string; playerId: number; reason: string }
  /** Eine Figur stand ohne gültige Position (unter der Karte, in einer Wand). */
  | { type: 'position_invalid'; tick: number; uid: string; playerId: number }
  /** Schaden ohne Übertragung des Angreifers (Prompt 8.4). env: Ursache war die Sichtweite. */
  | { type: 'invisible_damage'; tick: number; attacker: string; victim: string; env: boolean }
  /** Der Worker für die Sichtbarkeit lieferte nichts mehr. Solange gilt "sichtbar" bis 150 m. */
  | { type: 'vis_worker_down'; tick: number; detail: string }
  /** Verdichtete Zähler des Shards, alle paar Sekunden zwischen zwei Ticks. */
  | {
      type: 'stats';
      tick: number;
      players: number;
      counters: Partial<Record<StatName, number>>;
      vis: VisStatsRow;
      npcShadow: NpcShadowRow;
      tickShare: TickShareRow;
    }
  | { type: 'tick_slow'; tick: number; durationMs: number }
  | { type: 'tick_skip'; tick: number; behindMs: number }
  // --- Seit M4 (docs/design/M4.md 4.12). Nur im Server, nie an Clients. ---
  /**
   * Eine Zeile pro Buchung mit Ergebnis: Art, Konto, Wert, Gegenkonto. account ist die Konto-ID
   * im Ledger (0: keins, z. B. closeRound), counter das Gegenkonto (System-Konto oder Konto-ID).
   */
  | {
      type: 'econ';
      tick: number;
      opSeq: number;
      op: ShardOpKind;
      account: number;
      value: number;
      counter: string;
      ok: boolean;
    }
  /**
   * Ein Beute-Lauf vom ersten Stück bis zum Ende (Messgröße aus Kapitel 6). damage: Schaden, den
   * der Träger in den letzten 10 Sekunden vor dem Ende genommen hat (Signal aus 8.6).
   */
  | {
      type: 'loot_run';
      tick: number;
      uid: string;
      startTick: number;
      items: number;
      value: number;
      end: LootRunEnd;
      damage: number;
    }
  /** Ein Einsatz endet: Zugeteilte (Konten), Dauer und Ausgang (Paar-Statistik, 8.10a). */
  | {
      type: 'incident';
      tick: number;
      incident: number;
      crime: number;
      suspects: string[];
      assigned: string[];
      ticks: number;
      end: IncidentEnd;
    }
  /** Heat hat sich geändert, mit Ursache ('decay', 'clear', 'outfit' oder eine HeatCause). */
  | {
      type: 'heat_change';
      tick: number;
      uid: string;
      from: number;
      to: number;
      cause: HeatCause | 'decay' | 'clear' | 'outfit' | 'floor' | 'vehicleSwap';
    }
  /** Eine Tasche entsteht: von wem, mit wie viel, warum. */
  | {
      type: 'bag_drop';
      tick: number;
      uid: string;
      bag: number;
      items: number;
      value: number;
      cause: 'knockout' | 'drop' | 'disconnect' | 'lateCommit';
    }
  /** Eine Tasche wird aufgehoben oder sichergestellt: von wem (Geber) an wen (Nehmer). */
  | {
      type: 'bag_pickup';
      tick: number;
      uid: string;
      from: string;
      bag: number;
      items: number;
      value: number;
      seized: boolean;
    }
  /** Eine Prämie (docs/design/M4.md 4.10): Paar, Heat, Wert, Anspruch und Kürzung. */
  | {
      type: 'payout';
      tick: number;
      cop: string;
      suspect: string;
      kind: 'arrest' | 'surrender' | 'knockout' | 'seize';
      heat: number;
      value: number;
      eligible: boolean;
      flags: number;
    }
  /** Eine Buchung wird mit demselben Schlüssel wiederholt (Zeitüberschreitung, Verbindung weg). */
  | {
      type: 'ledger_retry';
      tick: number;
      opSeq: number;
      op: ShardOpKind;
      attempt: number;
      error: string;
    }
  /** Derselbe Schlüssel mit anderem Inhalt (key_reuse) oder ein unerwarteter Zustand. Alarm. */
  | { type: 'ledger_conflict'; tick: number; opSeq: number; op: ShardOpKind; detail: string }
  /** Seit M5: Einsteigen, abgelehnter Ausstieg (kein freier Punkt), Fahrzeug aus der Garage. */
  | { type: 'vehicle_enter'; tick: number; uid: string; vehicle: number; seat: number }
  | { type: 'vehicle_exit_denied'; tick: number; uid: string; vehicle: number }
  | { type: 'garage_call'; tick: number; uid: string; garage: number; model: number }
  /**
   * Abgeschlossenes Straßendelikt (4.6, 4.11): Art, Bezirk 1..7, Alarm (Autoalarm, beim
   * Taschendiebstahl: bemerkt). Bewusst ohne Spieler und Ort: Gezählt wird, wo es sich lohnt.
   */
  | {
      type: 'street';
      tick: number;
      kind: 'carTheft' | 'pickpocket';
      district: number;
      alarm: boolean;
    }
  /** Rammen für 8.10a und M7: Rammer, Gerammter (Fahrzeug oder Figur), Impuls, Anspruch. */
  | {
      type: 'ram';
      tick: number;
      uid: string;
      victim: string | null;
      vehicle: number;
      impulse: number;
      claim: 'full' | 'nonlethal' | 'none';
    }
  /** Straßensperre (angefordert, gestellt, abgesagt, beendet) und Nagelgurt (gelegt, Treffer). */
  | {
      type: 'roadblock';
      tick: number;
      uid: string;
      site: number;
      state: 'requested' | 'placed' | 'cancelled' | 'ended';
    }
  | {
      type: 'spike';
      tick: number;
      uid: string;
      strip: number;
      x: number;
      z: number;
      hit: string | null;
    };

export interface TelemetrySink {
  emit(event: TelemetryEvent): void;
}

export class ConsoleTelemetry implements TelemetrySink {
  emit(event: TelemetryEvent): void {
    process.stdout.write(`${JSON.stringify({ ts: Date.now(), ...event })}\n`);
  }
}

/** Sammelt Ereignisse im Speicher (für Tests). */
export class MemoryTelemetry implements TelemetrySink {
  readonly events: TelemetryEvent[] = [];

  emit(event: TelemetryEvent): void {
    this.events.push(event);
  }

  count(type: TelemetryEvent['type']): number {
    return this.events.filter((event) => event.type === type).length;
  }

  violations(kind?: ViolationKind): Extract<TelemetryEvent, { type: 'violation' }>[] {
    return this.events.filter(
      (event): event is Extract<TelemetryEvent, { type: 'violation' }> =>
        event.type === 'violation' && (kind === undefined || event.kind === kind),
    );
  }
}

export class NullTelemetry implements TelemetrySink {
  emit(): void {}
}
