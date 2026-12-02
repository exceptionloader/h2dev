import { SIDES, sideNameKey, type Side } from '@heatrush/content';
import { MAX_NAME_CHARS } from '@heatrush/protocol';
import { bindText, byId, el } from './dom';
import { msg, type Message } from './i18n';
import { sideIcon } from './icons';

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
