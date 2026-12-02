import { ITEMS, SIDES, sideNameKey, type Side } from '@heatrush/content';
import { MAX_CONTENTS_ITEMS, MAX_NAME_CHARS } from '@heatrush/protocol';
import { bindText, byId, el } from './dom';
import { msg, tm, type Message } from './i18n';
import { icon, sideIcon } from './icons';

const overlay = byId('overlay');
const text = byId('overlay-text');
const extra = byId('overlay-extra');
const retry = byId<HTMLButtonElement>('overlay-retry');

bindText(retry, msg('ui.reconnect'));
bindText(byId('hint'), msg('ui.pointerHint'));
bindText(byId('rotate'), msg('ui.rotateDevice'));

const SIDE_HINTS: Readonly<Record<Side, Message>> = Object.freeze({
  crew: msg('side.crewHint'),
  police: msg('side.policeHint'),
});

function show(message: Message, onRetry: (() => void) | null): void {
  bindText(text, message);
  extra.replaceChildren();
  retry.hidden = onRetry === null;
  retry.onclick = onRetry;
  overlay.hidden = false;
}

export function showStatus(message: Message): void {
  show(message, null);
}

/** Fehlerzustand. Ohne onRetry gibt es keinen Knopf "Neu verbinden". */
export function showError(message: Message, onRetry?: () => void): void {
  show(message, onRetry ?? null);
  if (onRetry) retry.focus();
}

export function hideOverlay(): void {
  overlay.hidden = true;
}

export function overlayVisible(): boolean {
  return !overlay.hidden;
}

/**
 * Seitenwahl vor dem Verbinden: zwei große Knöpfe. Jede Seite hat ein eigenes Symbol und ihren
 * Namen als Text, die Farbe kommt nur dazu (Prompt 6a: nie allein über Farbe erkennbar).
 *
 * Die Wahl ist ein Wunsch: Sie geht an den API-Server, der sie ins Ticket schreibt. Der
 * Game-Server liest die Seite nur von dort.
 */
export function askSide(): Promise<Side> {
  return new Promise((resolve) => {
    const group = el('div', 'side-choice');
    group.setAttribute('role', 'group');
    bindText(group, msg('side.choose'), 'aria-label');
    let first: HTMLButtonElement | null = null;
    for (const side of SIDES) {
      const button = el('button', `side-button side-${side}`);
      button.type = 'button';
      button.dataset.side = side;
      const name = el('span', 'side-name');
      bindText(name, msg(sideNameKey(side)));
      const hint = el('span', 'side-hint');
      bindText(hint, SIDE_HINTS[side]);
      button.append(sideIcon(side), name, hint);
      button.addEventListener('click', () => resolve(side));
      group.append(button);
      first ??= button;
    }
    show(msg('side.choose'), null);
    extra.append(group);
    first?.focus();
  });
}

/**
 * Fragt den Spielernamen für die Anmeldung ohne Discord ab. Wird nur aus Entwicklungs-Zweigen
 * aufgerufen und fällt deshalb aus dem Produktions-Bundle heraus.
 */
export function askName(): Promise<string> {
  return new Promise((resolve) => {
    const form = el('form');
    const input = el('input');
    input.maxLength = MAX_NAME_CHARS;
    bindText(input, msg('ui.devNamePlaceholder'), 'placeholder');
    input.required = true;
    const button = el('button');
    bindText(button, msg('ui.start'));
    form.append(input, button);
    form.addEventListener('submit', (event) => {
      event.preventDefault();
      const name = input.value.trim();
      if (name.length > 0) resolve(name);
    });
    show(msg('ui.devName'), null);
    extra.append(form);
    input.focus();
  });
}

/**
 * Liste des Inhalts eines Containers, den dieser Spieler gerade selbst geöffnet hat. Den Inhalt
 * schickt der Server erst nach dem Öffnen und nur dem Öffnenden (Ereignis Contents): Vorher
 * kennt ihn der Client nicht, auch nicht verdeckt. Nehmen kommt mit M4, die Liste ist deshalb
 * reine Anzeige und fängt keine Eingaben ab.
 */
export class ContainerList {
  private readonly root = el('div', 'container-list');
  private readonly title = el('h2', 'container-title');
  private readonly titleText = el('span');
  private readonly items = el('ul', 'container-items');
  private readonly empty = el('p', 'container-empty');
  private shownObject = 0;
  private shownItems: readonly number[] | null = null;

  constructor() {
    this.root.setAttribute('role', 'status');
    this.title.append(icon('container'), this.titleText);
    bindText(this.empty, msg('container.empty'));
    this.root.append(this.title, this.items, this.empty);
    this.root.hidden = true;
    byId('hud').append(this.root);
  }

  /** Objekt-ID des gezeigten Containers, 0 wenn die Liste zu ist. */
  get objectId(): number {
    return this.root.hidden ? 0 : this.shownObject;
  }

  /**
   * Zeigt den Inhalt.
   *
   * @param name Art des Containers (zum Beispiel "Kasse")
   * @param items Nummern aus ITEMS, wie der Server sie geschickt hat
   */
  show(objectId: number, name: Message, items: readonly number[]): void {
    if (!this.root.hidden && objectId === this.shownObject && items === this.shownItems) return;
    this.shownObject = objectId;
    this.shownItems = items;
    bindText(this.titleText, msg('container.title', { name: nameText(name) }));
    const lines: HTMLElement[] = [];
    for (const item of items.slice(0, MAX_CONTENTS_ITEMS)) {
      // Eine Nummer, die dieser Client nicht kennt (neuerer Server), bleibt ohne Zeile.
      const def = Object.hasOwn(ITEMS, item) ? ITEMS[item] : undefined;
      if (!def) continue;
      const line = el('li');
      bindText(line, msg(def.nameKey));
      lines.push(line);
    }
    this.items.replaceChildren(...lines);
    this.items.hidden = lines.length === 0;
    this.empty.hidden = lines.length > 0;
    this.root.hidden = false;
  }

  hide(): void {
    if (!this.root.hidden) this.root.hidden = true;
  }

  /** Für den Browser-Test: die Zeilen, wie sie dastehen. null: Liste zu. */
  get lines(): string[] | null {
    if (this.root.hidden) return null;
    return Array.from(this.items.children, (line) => line.textContent ?? '');
  }
}

function nameText(name: Message): string {
  // Der Name der Art steht im Titel in der Sprache des Augenblicks. Die Liste lebt nur Sekunden.
  return tm(name);
}
