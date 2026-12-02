import { TIER_COUNT, TIER_INTERVAL_TICKS } from '@heatrush/protocol';

/**
 * Prioritäts-Akkumulator der Snapshots (Prompt Kapitel 9, docs/design/M3.md 4.5). Jede Entität
 * sammelt Ticks, seit der Client ihren Stand zuletzt richtig hatte. Fällig ist sie, sobald das
 * Sende-Intervall ihrer Stufe erreicht ist: Stufe 0 jeden Tick, Stufe 1 jeden zweiten, Stufe 2
 * jeden dritten, Stufe 3 jeden sechsten. Passt nicht alles Fällige in die 1.000 Byte eines
 * Ticks, geht das am längsten Überfällige zuerst, bei Gleichstand das Nähere. Der Rest wartet
 * weiter und steigt dabei in der Reihenfolge: Niemand verhungert.
 */

/** Sende-Intervall einer Stufe in Ticks. Unbekannte Stufen zählen wie die langsamste. */
export function tierInterval(tier: number): number {
  return TIER_INTERVAL_TICKS[tier] ?? TIER_INTERVAL_TICKS[TIER_COUNT - 1]!;
}

/** Ob eine Entität fällig ist: so viele Ticks gewartet wie das Intervall ihrer Stufe. */
export function isDue(waitedTicks: number, tier: number): boolean {
  return waitedTicks >= tierInterval(tier);
}

/**
 * Priorität: gewartete Ticks mal Gewicht der Stufe (Kehrwert des Intervalls), also "wie viele
 * eigene Intervalle überfällig". Eine Figur der Stufe 0, die 2 Ticks wartet, steht damit vor
 * einer der Stufe 1, die 2 Ticks wartet, und gleichauf mit einer der Stufe 1 nach 4 Ticks.
 */
export function priorityOf(waitedTicks: number, tier: number): number {
  return waitedTicks / tierInterval(tier);
}

/**
 * Wählt aus den fälligen Einträgen eines Betrachters die aus, die ins Paket passen. Die Felder
 * werden wiederverwendet: Im Tick entsteht nichts Neues, solange die Zahl der Einträge nicht
 * über den bisherigen Höchststand steigt.
 */
export class DueQueue {
  private capacity = 128;
  private priority = new Float64Array(this.capacity);
  private distance = new Float64Array(this.capacity);
  private bytes = new Uint16Array(this.capacity);
  private order = new Int32Array(this.capacity);
  /** Zahl der Einträge seit dem letzten clear(). */
  count = 0;
  /** Bytes aller Einträge zusammen. */
  totalBytes = 0;

  // Als Feld, damit beim Sortieren keine neue Funktion entsteht.
  private readonly compare = (a: number, b: number): number => {
    const byPriority = this.priority[b]! - this.priority[a]!;
    if (byPriority !== 0) return byPriority;
    const byDistance = this.distance[a]! - this.distance[b]!;
    // Zuletzt die Reihenfolge des Eintragens: So fällt die Wahl in jedem Lauf gleich aus.
    return byDistance !== 0 ? byDistance : a - b;
  };

  clear(): void {
    this.count = 0;
    this.totalBytes = 0;
  }

  /**
   * Trägt einen fälligen Eintrag ein und liefert seine Nummer (0, 1, 2, ...).
   *
   * @param priority siehe priorityOf
   * @param distanceSq Quadrat der Entfernung zum Betrachter (nur zum Vergleichen)
   * @param bytes Größe des Datensatzes
   */
  add(priority: number, distanceSq: number, bytes: number): number {
    const index = this.count++;
    if (index >= this.capacity) this.grow();
    this.priority[index] = priority;
    this.distance[index] = distanceSq;
    this.bytes[index] = bytes;
    this.totalBytes += bytes;
    return index;
  }

  /**
   * Die Nummern der Einträge in Sende-Reihenfolge: höchste Priorität zuerst, bei Gleichstand
   * das Nähere. Das Feld gehört der Warteschlange und gilt bis zum nächsten clear(), gültig
   * sind die ersten count Stellen.
   */
  sorted(): Int32Array {
    const order = this.order;
    const count = this.count;
    for (let index = 0; index < count; index++) order[index] = index;
    order.subarray(0, count).sort(this.compare);
    return order;
  }

  bytesOf(index: number): number {
    return this.bytes[index]!;
  }

  private grow(): void {
    this.capacity *= 2;
    const priority = new Float64Array(this.capacity);
    priority.set(this.priority);
    this.priority = priority;
    const distance = new Float64Array(this.capacity);
    distance.set(this.distance);
    this.distance = distance;
    const bytes = new Uint16Array(this.capacity);
    bytes.set(this.bytes);
    this.bytes = bytes;
    this.order = new Int32Array(this.capacity);
  }
}
