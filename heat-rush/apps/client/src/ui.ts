import { MAX_NAME_CHARS } from '@heatrush/protocol';

export function byId<T extends HTMLElement = HTMLElement>(id: string): T {
  const element = document.getElementById(id);
  if (!element) throw new Error(`Element #${id} fehlt in index.html`);
  return element as T;
}

const overlay = byId('overlay');
const text = byId('overlay-text');
const extra = byId('overlay-extra');
const retry = byId<HTMLButtonElement>('overlay-retry');

function show(message: string, onRetry: (() => void) | null): void {
  // textContent statt innerHTML: Texte können Daten vom Server enthalten.
  text.textContent = message;
  extra.replaceChildren();
  retry.hidden = onRetry === null;
  retry.onclick = onRetry;
  overlay.hidden = false;
}

export function showStatus(message: string): void {
  show(message, null);
}

/** Fehlerzustand. Ohne onRetry gibt es keinen Knopf "Neu verbinden". */
export function showError(message: string, onRetry?: () => void): void {
  show(message, onRetry ?? null);
  if (onRetry) retry.focus();
}

export function hideOverlay(): void {
  overlay.hidden = true;
}

/**
 * Fragt den Spielernamen für die Anmeldung ohne Discord ab. Wird nur aus Entwicklungs-Zweigen
 * aufgerufen und fällt deshalb aus dem Produktions-Bundle heraus.
 */
export function askName(): Promise<string> {
  return new Promise((resolve) => {
    const form = document.createElement('form');
    const input = document.createElement('input');
    input.maxLength = MAX_NAME_CHARS;
    input.placeholder = 'Dein Name';
    input.required = true;
    const button = document.createElement('button');
    button.textContent = 'Starten';
    form.append(input, button);
    form.addEventListener('submit', (event) => {
      event.preventDefault();
      const name = input.value.trim();
      if (name.length > 0) resolve(name);
    });
    show('Entwicklungsmodus: Wähle einen Namen.', null);
    extra.append(form);
    input.focus();
  });
}
