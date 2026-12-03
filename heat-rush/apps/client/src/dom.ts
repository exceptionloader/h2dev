import { onLocaleChange, tm, type Message } from './i18n';

export function byId<T extends HTMLElement = HTMLElement>(id: string): T {
  const element = document.getElementById(id);
  if (!element) throw new Error(`Element #${id} fehlt in index.html`);
  return element as T;
}

/** Erzeugt ein Element mit Klassen. Inhalte kommen danach über textContent oder bindText. */
export function el<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  className?: string,
): HTMLElementTagNameMap[K] {
  const element = document.createElement(tag);
  if (className) element.className = className;
  return element;
}

/** Wo ein übersetzter Text an einem Element sitzt: als Inhalt oder in einem Attribut. */
export type TextSlot = 'text' | 'aria-label' | 'placeholder';

const bindings = new WeakMap<Element, Map<TextSlot, Message>>();
// Schwache Verweise: Entfernte Dialoge sollen nicht wegen ihrer Texte im Speicher bleiben.
let bound: WeakRef<Element>[] = [];

function apply(element: Element, slot: TextSlot, text: string): void {
  // Immer als Text, nie als HTML: Meldungen können Werte von außen enthalten.
  if (slot === 'text') element.textContent = text;
  else element.setAttribute(slot, text);
}

/**
 * Setzt einen übersetzten Text und merkt sich die Meldung: Bei einem Sprachwechsel bekommt das
 * Element den neuen Text von selbst. Eine neue Meldung für denselben Platz ersetzt die alte.
 */
export function bindText(element: Element, message: Message, slot: TextSlot = 'text'): void {
  let slots = bindings.get(element);
  if (!slots) {
    slots = new Map();
    bindings.set(element, slots);
    bound.push(new WeakRef(element));
  }
  slots.set(slot, message);
  apply(element, slot, tm(message));
}

onLocaleChange(() => {
  const alive: WeakRef<Element>[] = [];
  for (const ref of bound) {
    const element = ref.deref();
    const slots = element ? bindings.get(element) : undefined;
    if (!element || !slots) continue;
    for (const [slot, message] of slots) apply(element, slot, tm(message));
    alive.push(ref);
  }
  bound = alive;
});
