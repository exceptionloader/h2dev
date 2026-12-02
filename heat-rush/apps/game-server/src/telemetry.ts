/**
 * Telemetrie-Ereignisse des Shards. In M1 gehen sie als JSON-Zeilen nach stdout.
 * Ab M7 schreibt eine weitere Senke dieselben Ereignisse nach ClickHouse.
 */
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
    }
  | { type: 'tick_slow'; tick: number; durationMs: number }
  | { type: 'tick_skip'; tick: number; behindMs: number };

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
