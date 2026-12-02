import { MAX_EVENTS_PER_MESSAGE, type Faction, type ServerEvent } from '@heatrush/protocol';
import type { Player } from '../world/player';

/** Wer ein Ereignis bekommt. Die Netzschicht entscheidet, nie das System selbst. */
export type EventRecipients =
  /** Genau ein Spieler. */
  | { kind: 'player'; id: number }
  /**
   * Alle, denen mindestens eine dieser Figuren in diesem Tick übertragen wird (gleiche
   * InterestPolicy wie die Snapshots). Eine Figur ist nie Zeuge ihrer selbst: Wer selbst etwas
   * erfahren soll, bekommt ein eigenes Ereignis an 'player'.
   */
  | { kind: 'witnesses'; of: readonly number[] }
  /** Alle verbundenen Spieler einer Seite. */
  | { kind: 'faction'; faction: Faction }
  /** Alle verbundenen Spieler. */
  | { kind: 'all' };

export interface OutgoingEvent {
  event: ServerEvent;
  to: EventRecipients;
}

/** Höchstens so viele Ereignisse pro Client und Tick, ältere zuerst. Der Rest verfällt. */
export const MAX_EVENTS_PER_CLIENT_TICK = MAX_EVENTS_PER_MESSAGE;

/** Ob ein Ereignis an diesen Betrachter geht. transmitted: IDs seiner Snapshot-Entitäten. */
export function isRecipient(
  viewer: Player,
  transmitted: ReadonlySet<number>,
  to: EventRecipients,
): boolean {
  switch (to.kind) {
    case 'player':
      return to.id === viewer.id;
    case 'witnesses':
      return to.of.some((id) => id !== viewer.id && transmitted.has(id));
    case 'faction':
      return to.faction === viewer.faction;
    case 'all':
      return true;
  }
}

/**
 * Wählt die Ereignisse eines Betrachters für diesen Tick, in der Reihenfolge von world.emit.
 * Mehr als MAX_EVENTS_PER_CLIENT_TICK werden nicht gesendet, sondern gezählt (dropped).
 */
export function selectEvents(
  viewer: Player,
  transmitted: ReadonlySet<number>,
  events: readonly OutgoingEvent[],
): { events: ServerEvent[]; dropped: number } {
  const selected: ServerEvent[] = [];
  let dropped = 0;
  for (const outgoing of events) {
    if (!isRecipient(viewer, transmitted, outgoing.to)) continue;
    if (selected.length < MAX_EVENTS_PER_CLIENT_TICK) selected.push(outgoing.event);
    else dropped++;
  }
  return { events: selected, dropped };
}
