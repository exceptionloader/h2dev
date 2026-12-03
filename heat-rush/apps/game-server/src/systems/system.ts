import type { ActionCode, ActionKind, ActionMessage, SelfState } from '@heatrush/protocol';
import type { LedgerOutcome } from '../ledger/types';
import type { Player } from '../world/player';
import type { World } from '../world/world';
import type { EntityView } from './api';

/**
 * Warum eine Figur die Welt verlässt.
 * - kicked: Rauswurf wegen Verstoß oder Protokollfehler (die Figur geht sofort)
 * - expired: Die Verbindung kam nicht innerhalb der Reconnect-Frist zurück
 * - shutdown: Der Shard fährt herunter
 */
export type LeaveReason = 'kicked' | 'expired' | 'shutdown';

/**
 * Ein System ist eine Spielmechanik (Bewegung, Leben, Heat, Kampf, Verhaftung, ...). Es hält
 * seinen Zustand in einer Komponente am Player (siehe world/player.ts) und sendet nie selbst:
 * Ereignisse gehen über world.emit, der Snapshot entsteht über writeSelf und writeEntity.
 *
 * Spielzeit nur in Ticks. Kein Math.random (world.random), keine Uhr außer world.now() für
 * Telemetrie, kein Datenbank- oder Netzwerkzugriff innerhalb eines Ticks.
 */
export interface System {
  /** Eindeutiger Name, unter dem world.system(name) dieses System liefert. */
  readonly name: string;
  /** Aktionsarten, die dieses System beantwortet. Jede Art gehört genau einem System. */
  readonly actions?: readonly ActionKind[];
  /** Einmal, nachdem alle Systeme erzeugt sind. */
  init?(world: World): void;
  /**
   * Eine Verbindung übernimmt eine Figur. resumed = false: neue Figur, Komponente anlegen.
   * resumed = true: Reconnect, die Komponente existiert schon und bleibt, wie sie ist.
   */
  onJoin?(player: Player, resumed: boolean): void;
  /** Die Figur verlässt die Welt endgültig. Danach gibt es sie nicht mehr. */
  onLeave?(player: Player, reason: LeaveReason): void;
  /**
   * Die Figur ist neu eingestiegen (nach Tod oder Zelle, ausgelöst von lifecycle). Systeme
   * setzen hier ihren Zustand zurück (Heat, Munition, Feuerstoß).
   */
  onRespawn?(player: Player): void;
  /**
   * Eine Aktion aus actions. Liefert ACTION_OK oder einen Fehlercode aus ActionError, nie
   * eine Ausnahme für einen ungültigen Wunsch. undefined gilt als ActionError.Unsupported.
   */
  onAction?(player: Player, action: ActionMessage): ActionCode | undefined;
  /**
   * Schritt 0 eines Ticks (seit M4): Ergebnis einer Buchung, die dieses System mit
   * world.ledger.submit eingereiht hat, nach opSeq sortiert. Erst hier ändert sich der
   * Spielzustand durch eine Buchung (Prompt 8.6, Kapitel 10).
   */
  onLedger?(outcome: LedgerOutcome): void;
  /** Einmal pro Tick, in der festen Reihenfolge aus shard.ts. movement läuft immer zuerst. */
  tick?(tick: number): void;
  /** Eigener Zustand für den Snapshot des Spielers. */
  writeSelf?(player: Player, out: SelfState): void;
  /**
   * Was viewer von target sieht. Nie Leben oder Munition anderer übertragen, Heat nur an
   * Polizisten. net ruft das nur für Ziele, die viewer laut interest bekommt.
   */
  writeEntity?(viewer: Player, target: Player, out: EntityView): void;
}
