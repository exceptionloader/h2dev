/**
 * Schnittstelle zwischen Spielsystemen und Ledger (docs/design/M4.md 4.1). Systeme buchen nie
 * selbst: Sie reihen im Tick nur ein (submit). Die Warteschlange gibt die Buchungen zwischen den
 * Ticks an den LedgerClient (pumpLedger in server.ts), und der nächste Tick beginnt mit Schritt 0
 * "Ledger-Ergebnisse": Jedes Ergebnis geht nach opSeq sortiert an onLedger des Besitzers. Erst
 * dort ändert sich der Spielzustand (Prompt 8.6, Kapitel 10).
 *
 * NUR SERVERSEITIG.
 */
import type { ShardOp, ShardResult } from '@heatrush/ledger';
import type { Player } from '../world/player';

/** Ergebnis einer Buchung, wie es der Besitzer in onLedger sieht. */
export type LedgerResult =
  { ok: true; data: ShardResult } | { ok: false; error: 'rejected' | 'conflict' | 'round_aborted' };

/** Eine beendete Buchung: Commit, endgültige Ablehnung oder Abbruch der Runde. */
export interface LedgerOutcome {
  /** Laufende Nummer aus submit. Der Schlüssel in der Datenbank ist `<roundId>:<opSeq>`. */
  opSeq: number;
  /** Name des Systems, das gebucht hat. Nur dessen onLedger bekommt das Ergebnis. */
  owner: string;
  /** Frei wählbare Marke des Besitzers (z. B. Nummer eines Delikt-Ziels), ungeprüft zurück. */
  tag: number;
  op: ShardOp;
  result: LedgerResult;
}

/** Was Systeme von der Warteschlange sehen (World.ledger). Nichts davon wartet oder liest I/O. */
export interface LedgerQueue {
  /**
   * Reiht eine Buchung ein und liefert ihre opSeq. Keine Ein- oder Ausgabe: Die Buchung läuft
   * frühestens nach diesem Tick. owner ist der Name des Systems, das das Ergebnis bekommt.
   */
  submit(owner: string, op: ShardOp, tag: number): number;
  /** Für diesen Spieler steht schon eine Buchung aus (eine Wirtschafts-Aktion zur selben Zeit). */
  busy(player: Player): boolean;
  /** Falsch bei Rückstau: zu viele offene Buchungen oder die älteste wartet zu lange. */
  healthy(): boolean;
}

/**
 * Was Shard und server.ts zusätzlich brauchen. Systeme sehen nur LedgerQueue: Sie dürfen
 * weder pumpen noch Ergebnisse abholen.
 */
export interface ShardLedgerQueue extends LedgerQueue {
  /**
   * Zwischen zwei Ticks: gibt neue Buchungen an den LedgerClient und sammelt Antworten in den
   * Eingangspuffer. Wartet nie (die Antworten kommen über Promises später).
   */
  pump(): void;
  /** Schritt 0 eines Ticks: alle fertigen Ergebnisse, nach opSeq sortiert. Danach ist der Puffer leer. */
  drain(): LedgerOutcome[];
  /** Zahl der eingereihten oder laufenden Buchungen (Rückstau, Telemetrie, Rundenende). */
  pending(): number;
}
