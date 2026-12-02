import type { ServerEvent } from '@heatrush/protocol';

/** Ein Ereignis des Servers mit dem Server-Tick, in dem es passiert ist. */
export interface QueuedEvent {
  readonly event: ServerEvent;
  readonly tick: number;
}

/** Standardgröße: acht volle Ereignis-Pakete. Mehr zeigt kein Frame sinnvoll an. */
export const EVENT_QUEUE_CAPACITY = 256;

/**
 * Sammelt Ereignisse zwischen zwei Frames. Der Server schickt sie, wann immer ein Paket ankommt.
 * Die Darstellung holt sie einmal pro Frame ab und zeigt sie in der Reihenfolge des Servers.
 *
 * Die Größe ist begrenzt: Läuft keine Darstellung (Tab im Hintergrund), verfallen die ältesten.
 * Dort sieht sie ohnehin niemand, und der Speicher wächst nicht ohne Ende.
 */
export class EventQueue {
  private items: QueuedEvent[] = [];
  private droppedCount = 0;

  constructor(private readonly capacity = EVENT_QUEUE_CAPACITY) {
    if (!Number.isInteger(capacity) || capacity < 1) {
      throw new RangeError('Die Warteschlange braucht mindestens einen Platz');
    }
  }

  /** Passt direkt als `onEvent` in die GameClientOptions. */
  readonly push = (event: ServerEvent, tick: number): void => {
    this.items.push({ event, tick });
    if (this.items.length > this.capacity) {
      const excess = this.items.length - this.capacity;
      this.items.splice(0, excess);
      this.droppedCount += excess;
    }
  };

  /** Alle gesammelten Ereignisse, älteste zuerst. Danach ist die Warteschlange leer. */
  drain(): QueuedEvent[] {
    const items = this.items;
    this.items = [];
    return items;
  }

  /** Verwirft alles (neue Verbindung: alte Ereignisse gehören zu einer anderen Figur). */
  clear(): void {
    this.items = [];
  }

  get size(): number {
    return this.items.length;
  }

  /** Wie viele Ereignisse seit dem Start verfallen sind, weil niemand sie abgeholt hat. */
  get dropped(): number {
    return this.droppedCount;
  }
}
