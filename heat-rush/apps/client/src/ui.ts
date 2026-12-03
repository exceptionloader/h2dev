import { ITEMS } from '@heatrush/content';
import { MAX_CONTENTS_ITEMS, MAX_NAME_CHARS } from '@heatrush/protocol';
import { bindText, byId, el } from './dom';
import { msg, tm, type Message } from './i18n';
import { icon } from './icons';

const overlay = byId('overlay');
const text = byId('overlay-text');
const extra = byId('overlay-extra');
const retry = byId<HTMLButtonElement>('overlay-retry');

bindText(retry, msg('ui.reconnect'));
bindText(byId('hint'), msg('ui.pointerHint'));
bindText(byId('rotate'), msg('ui.rotateDevice'));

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

/** Wie die Liste einen Inhalt zeigt. */
export interface ContainerListState {
  /** Nehmen ist möglich (lebend, nicht im Versteck, Crew). Sonst bleibt es eine Anzeige. */
  readonly canTake: boolean;
  /** Platz, für den gerade ein Wunsch "Nehmen" läuft (Ring am Knopf), null ohne. */
  readonly pendingSlot: number | null;
}

/**
 * Liste des Inhalts eines Containers oder Delikt-Ziels, das dieser Spieler gerade selbst geöffnet
 * hat. Den Inhalt schickt der Server erst nach dem Öffnen und nur dem Öffnenden (Ereignis
 * Contents): Vorher kennt ihn der Client nicht, auch nicht verdeckt.
 *
 * Seit M4 hat jede belegte Zeile einen Knopf "Nehmen" (mindestens 44 Pixel hoch, auch per
 * Touch). Er schickt nur den Wunsch Take mit Objekt und Platz. Ob das Stück noch da ist, ob es
 * passt und wie lange es dauert, entscheidet der Server. Genommene Plätze bleiben als Zeile
 * stehen ("Schon genommen"), weil sich die Plätze nicht verschieben.
 */
export class ContainerList {
  private readonly root = el('div', 'container-list');
  private readonly title = el('h2', 'container-title');
  private readonly titleText = el('span');
  private readonly items = el('ul', 'container-items');
  private readonly empty = el('p', 'container-empty');
  private shownObject = 0;
  private shownItems: readonly number[] | null = null;
  private shownState = '';
  private names: HTMLElement[] = [];

  constructor(private readonly onTake: (objectId: number, slot: number) => void) {
    this.root.setAttribute('role', 'group');
    this.title.append(icon('container'), this.titleText);
    bindText(this.empty, msg('container.empty'));
    this.root.append(this.title, this.items, this.empty);
    this.root.hidden = true;
    // Eigene Ebene über den Touch-Knöpfen: Sonst fängt deren Fläche das Tippen ab.
    document.body.append(this.root);
  }

  /** Objekt-ID des gezeigten Inhalts, 0 wenn die Liste zu ist. */
  get objectId(): number {
    return this.root.hidden ? 0 : this.shownObject;
  }

  /**
   * Zeigt den Inhalt.
   *
   * @param name Art des Containers oder Ziels (zum Beispiel "Kasse")
   * @param items Nummern aus ITEMS, wie der Server sie geschickt hat (0 = schon genommen)
   */
  show(
    objectId: number,
    name: Message,
    items: readonly number[],
    state: ContainerListState = { canTake: false, pendingSlot: null },
  ): void {
    const stateKey = `${state.canTake ? 1 : 0}:${state.pendingSlot ?? -1}`;
    if (
      !this.root.hidden &&
      objectId === this.shownObject &&
      items === this.shownItems &&
      stateKey === this.shownState
    ) {
      return;
    }
    this.shownObject = objectId;
    this.shownItems = items;
    this.shownState = stateKey;
    bindText(this.titleText, msg('container.title', { name: nameText(name) }));
    const lines: HTMLElement[] = [];
    const names: HTMLElement[] = [];
    items.slice(0, MAX_CONTENTS_ITEMS).forEach((item, slot) => {
      const line = el('li', 'container-row');
      const label = el('span', 'container-name');
      if (item === 0) {
        line.classList.add('taken');
        bindText(label, msg('loot.slotTaken'));
        line.append(label);
        lines.push(line);
        return;
      }
      // Eine Nummer, die dieser Client nicht kennt (neuerer Server), bleibt ohne Zeile.
      const def = Object.hasOwn(ITEMS, item) ? ITEMS[item] : undefined;
      if (!def) return;
      bindText(label, msg(def.nameKey));
      line.append(label);
      names.push(label);
      if (state.canTake) {
        const take = el('button', 'container-take');
        take.type = 'button';
        take.dataset.slot = String(slot);
        bindText(take, msg('loot.take'));
        if (state.pendingSlot === slot) take.classList.add('pending');
        // pointerdown statt click: Der Finger auf dem Touch-Stick soll nicht erst loslassen müssen.
        take.addEventListener('pointerdown', (event) => {
          event.preventDefault();
          event.stopPropagation();
          this.onTake(this.shownObject, slot);
        });
        take.addEventListener('click', (event) => {
          // Tastatur (Enter, Leertaste): kein pointerdown davor.
          if (event.detail === 0) this.onTake(this.shownObject, slot);
        });
        line.append(take);
      }
      lines.push(line);
    });
    this.names = names;
    this.items.replaceChildren(...lines);
    this.items.hidden = lines.length === 0;
    this.empty.hidden = names.length > 0;
    this.root.hidden = false;
  }

  hide(): void {
    if (!this.root.hidden) this.root.hidden = true;
  }

  /** Für den Browser-Test: die belegten Zeilen, wie sie dastehen. null: Liste zu. */
  get lines(): string[] | null {
    if (this.root.hidden) return null;
    return this.names.map((line) => line.textContent ?? '');
  }
}

function nameText(name: Message): string {
  // Der Name der Art steht im Titel in der Sprache des Augenblicks. Die Liste lebt nur Sekunden.
  return tm(name);
}
