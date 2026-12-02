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
  | 'ack_invalid';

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
