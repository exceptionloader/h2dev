import { EventType, HitZone, type ServerEvent } from '@heatrush/protocol';
import { describe, expect, it } from 'vitest';
import { EventQueue } from '../src/index';

const hit: ServerEvent = { type: EventType.HitConfirm, zone: HitZone.Head, lethal: false };
const died: ServerEvent = { type: EventType.Died, victim: 4 };

describe('EventQueue', () => {
  it('liefert die Ereignisse mit Tick in der Reihenfolge des Servers und ist danach leer', () => {
    const queue = new EventQueue();
    queue.push(hit, 10);
    queue.push(died, 11);
    expect(queue.size).toBe(2);
    expect(queue.drain()).toEqual([
      { event: hit, tick: 10 },
      { event: died, tick: 11 },
    ]);
    expect(queue.size).toBe(0);
    expect(queue.drain()).toEqual([]);
  });

  it('passt als onEvent-Callback, auch ohne gebundenes this', () => {
    const queue = new EventQueue();
    const onEvent: (event: ServerEvent, tick: number) => void = queue.push;
    onEvent(hit, 3);
    expect(queue.drain()).toEqual([{ event: hit, tick: 3 }]);
  });

  it('verwirft bei voller Warteschlange die ältesten und zählt sie (kein Speicher ohne Ende)', () => {
    const queue = new EventQueue(3);
    for (let tick = 1; tick <= 1000; tick++) queue.push(died, tick);
    expect(queue.size).toBe(3);
    expect(queue.dropped).toBe(997);
    expect(queue.drain().map((entry) => entry.tick)).toEqual([998, 999, 1000]);
  });

  it('vergisst bei clear() alles, was zu einer alten Verbindung gehört', () => {
    const queue = new EventQueue();
    queue.push(hit, 1);
    queue.clear();
    expect(queue.drain()).toEqual([]);
  });

  it('lehnt eine unsinnige Größe ab', () => {
    expect(() => new EventQueue(0)).toThrow(RangeError);
    expect(() => new EventQueue(1.5)).toThrow(RangeError);
  });
});
