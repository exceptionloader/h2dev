import type { Message } from './i18n';
import { msg } from './i18n';

/**
 * Alles, was sich auf Tastatur und Maus legen lässt. Die Reihenfolge ist die der Liste in den
 * Einstellungen. Bei doppelt vergebenen Tasten gewinnt die frühere Aktion.
 */
export const ACTIONS = [
  'moveForward',
  'moveBack',
  'moveLeft',
  'moveRight',
  'jump',
  'sprint',
  'sneak',
  'fire',
  'aim',
  'reload',
  'interact',
  'surrender',
  'slot1',
  'slot2',
  'slot3',
  'slot4',
  'slotNext',
  'slotPrev',
  // Seit M4: Beute nehmen und ablegen, Kleidung wechseln.
  'take',
  'dropLoot',
  'outfit',
  // Seit M5: Punktetafel und Karte der Stadt, solange die Taste unten ist.
  'scoreboard',
] as const;
export type Action = (typeof ACTIONS)[number];

/** Pro Aktion höchstens so viele Tasten (Haupt- und Zweitbelegung). */
export const BINDINGS_PER_ACTION = 2;

/**
 * Belegung: pro Aktion eine Liste von Codes. Ein Code ist `KeyboardEvent.code` (hängt an der
 * Stelle auf der Tastatur, nicht am Layout), `Mouse0` bis `Mouse4` oder `WheelUp`/`WheelDown`.
 */
export type Bindings = Readonly<Record<Action, readonly string[]>>;

export const DEFAULT_BINDINGS: Bindings = Object.freeze({
  moveForward: ['KeyW', 'ArrowUp'],
  moveBack: ['KeyS', 'ArrowDown'],
  moveLeft: ['KeyA', 'ArrowLeft'],
  moveRight: ['KeyD', 'ArrowRight'],
  jump: ['Space'],
  sprint: ['ShiftLeft', 'ShiftRight'],
  // Schleichen (Entwurf M3, Abschnitt 6): Solange die Taste unten ist, begrenzt der Client die
  // Bewegungsachsen (input-state.ts). Der Server kennt dafür weder Taste noch Feld, er hört nur
  // am Tempo, ob jemand schleicht. Strg ist der Standard aus dem Entwurf, C die Ausweichtaste:
  // Strg+W schließt im Browser den Tab, das lässt sich nicht abfangen.
  sneak: ['ControlLeft', 'KeyC'],
  fire: ['Mouse0'],
  aim: ['Mouse2'],
  reload: ['KeyR'],
  interact: ['KeyE'],
  surrender: ['KeyF'],
  slot1: ['Digit1'],
  slot2: ['Digit2'],
  slot3: ['Digit3'],
  slot4: ['Digit4'],
  slotNext: ['WheelDown'],
  slotPrev: ['WheelUp'],
  // Q nimmt das nächste Stück aus der offenen Liste, G legt die ganze Beute ab (Entwurf M4,
  // Abschnitt 6), T wechselt die Kleidung. Alle drei sind nur Wünsche an den Server.
  take: ['KeyQ'],
  dropLoot: ['KeyG'],
  outfit: ['KeyT'],
  // Tab halten wie in den meisten Spielen. Nur im Spiel, nie bei offenem Menü oder Einstellungen
  // (InputController nimmt dann keine Taste an).
  scoreboard: ['Tab'],
});

/** Aktionen, die beim Drücken einmal wirken. Alle anderen gelten, solange die Taste unten ist. */
const EDGE_ACTIONS: ReadonlySet<Action> = new Set([
  'slot1',
  'slot2',
  'slot3',
  'slot4',
  'slotNext',
  'slotPrev',
  'take',
  'dropLoot',
  'outfit',
]);

export function isEdgeAction(action: Action): boolean {
  return EDGE_ACTIONS.has(action);
}

/** Esc öffnet die Einstellungen, F3 die Debug-Anzeige. Beide lassen sich nicht belegen. */
const RESERVED_CODES: ReadonlySet<string> = new Set(['Escape', 'F3']);
const CODE_PATTERN = /^[A-Z][A-Za-z0-9]{0,31}$/;

export function isBindableCode(code: unknown): code is string {
  return typeof code === 'string' && CODE_PATTERN.test(code) && !RESERVED_CODES.has(code);
}

export function mouseCode(button: number): string | null {
  return Number.isInteger(button) && button >= 0 && button <= 4 ? `Mouse${button}` : null;
}

export function wheelCode(deltaY: number): string | null {
  if (!(deltaY < 0) && !(deltaY > 0)) return null; // auch NaN
  return deltaY < 0 ? 'WheelUp' : 'WheelDown';
}

export function isWheelCode(code: string): boolean {
  return code === 'WheelUp' || code === 'WheelDown';
}

export function isPointerCode(code: string): boolean {
  return isWheelCode(code) || /^Mouse[0-4]$/.test(code);
}

function isAction(value: string): value is Action {
  return (ACTIONS as readonly string[]).includes(value);
}

/**
 * Liest eine gespeicherte Belegung. Der Speicher gehört dem Browser und kann beliebigen Inhalt
 * haben: Jede Aktion mit ungültigem Eintrag bekommt ihre Standardtasten, unbekannte Aktionen
 * verfallen, und jeder Code gehört am Ende zu höchstens einer Aktion.
 */
export function parseBindings(value: unknown): Bindings {
  const source: Record<string, unknown> =
    typeof value === 'object' && value !== null && !Array.isArray(value)
      ? (value as Record<string, unknown>)
      : {};
  const taken = new Set<string>();
  const result = {} as Record<Action, readonly string[]>;
  // Erst die gültig gespeicherten Aktionen, dann die Standardwerte der übrigen: So nimmt ein
  // Standardwert nie eine Taste weg, die der Spieler bewusst anders belegt hat.
  const pending: Action[] = [];
  for (const action of ACTIONS) {
    const entry = Object.hasOwn(source, action) ? source[action] : undefined;
    if (
      !Array.isArray(entry) ||
      entry.length > BINDINGS_PER_ACTION ||
      !entry.every((code) => isBindableCode(code))
    ) {
      pending.push(action);
      continue;
    }
    const codes: string[] = [];
    for (const code of entry as string[]) {
      if (taken.has(code)) continue;
      taken.add(code);
      codes.push(code);
    }
    result[action] = Object.freeze(codes);
  }
  for (const action of pending) {
    const codes = DEFAULT_BINDINGS[action].filter((code) => !taken.has(code));
    for (const code of codes) taken.add(code);
    result[action] = Object.freeze(codes);
  }
  return Object.freeze(result);
}

/**
 * Legt `code` auf den Platz `index` einer Aktion. Der Code verschwindet von jeder anderen Stelle
 * (eine Taste, eine Aktion). `null` räumt den Platz. Ungültige Angaben ändern nichts.
 */
export function rebind(
  bindings: Bindings,
  action: Action,
  index: number,
  code: string | null,
): Bindings {
  if (!isAction(action) || !Number.isInteger(index) || index < 0 || index >= BINDINGS_PER_ACTION) {
    return bindings;
  }
  if (code !== null && !isBindableCode(code)) return bindings;
  const result = {} as Record<Action, readonly string[]>;
  for (const other of ACTIONS) {
    result[other] = bindings[other].filter((existing) => existing !== code);
  }
  let own: string[];
  if (code === null) {
    own = bindings[action].filter((_, position) => position !== index);
  } else {
    own = bindings[action].filter((existing) => existing !== code);
    if (index < own.length) own[index] = code;
    else own.push(code);
  }
  result[action] = own;
  for (const other of ACTIONS) Object.freeze(result[other]);
  return Object.freeze(result);
}

/** Umkehrung der Belegung: welcher Code löst welche Aktion aus. */
export function buildLookup(bindings: Bindings): ReadonlyMap<string, Action> {
  const lookup = new Map<string, Action>();
  for (const action of ACTIONS) {
    for (const code of bindings[action]) {
      if (!lookup.has(code)) lookup.set(code, action);
    }
  }
  return lookup;
}

/** Name jeder Aktion in den Einstellungen. Feste Tabelle, damit kein Schlüssel zusammengesetzt wird. */
export const ACTION_LABELS: Readonly<Record<Action, Message>> = Object.freeze({
  moveForward: msg('action.moveForward'),
  moveBack: msg('action.moveBack'),
  moveLeft: msg('action.moveLeft'),
  moveRight: msg('action.moveRight'),
  jump: msg('action.jump'),
  sprint: msg('action.sprint'),
  sneak: msg('settings.sneak'),
  fire: msg('action.fire'),
  aim: msg('action.aim'),
  reload: msg('action.reload'),
  interact: msg('action.interact'),
  surrender: msg('action.surrender'),
  slot1: msg('action.slot', { number: 1 }),
  slot2: msg('action.slot', { number: 2 }),
  slot3: msg('action.slot', { number: 3 }),
  slot4: msg('action.slot', { number: 4 }),
  slotNext: msg('action.slotNext'),
  slotPrev: msg('action.slotPrev'),
  take: msg('loot.take'),
  dropLoot: msg('loot.drop'),
  outfit: msg('interact.hintOutfit'),
  scoreboard: msg('action.scoreboard'),
});

const NAMED_CODES: Readonly<Record<string, Message>> = Object.freeze({
  Space: msg('key.space'),
  ShiftLeft: msg('key.shiftLeft'),
  ShiftRight: msg('key.shiftRight'),
  ControlLeft: msg('key.ctrlLeft'),
  ControlRight: msg('key.ctrlRight'),
  AltLeft: msg('key.altLeft'),
  AltRight: msg('key.altRight'),
  Enter: msg('key.enter'),
  Tab: msg('key.tab'),
  Backspace: msg('key.backspace'),
  ArrowUp: msg('key.arrowUp'),
  ArrowDown: msg('key.arrowDown'),
  ArrowLeft: msg('key.arrowLeft'),
  ArrowRight: msg('key.arrowRight'),
  Mouse0: msg('key.mouseLeft'),
  Mouse1: msg('key.mouseMiddle'),
  Mouse2: msg('key.mouseRight'),
  Mouse3: msg('key.mouseButton', { number: 4 }),
  Mouse4: msg('key.mouseButton', { number: 5 }),
  WheelUp: msg('key.wheelUp'),
  WheelDown: msg('key.wheelDown'),
});

/**
 * Anzeige eines Codes: entweder ein übersetzbarer Name oder das Zeichen auf der Taste. Für
 * Buchstaben und Ziffern steht das Zeichen der US-Belegung (wie in den meisten Spielen), alle
 * übrigen Tasten zeigen ihren technischen Namen.
 */
export function codeLabel(code: string): Message | string {
  if (Object.hasOwn(NAMED_CODES, code)) return NAMED_CODES[code]!;
  const letter = /^Key([A-Z])$/.exec(code);
  if (letter) return letter[1]!;
  const digit = /^Digit([0-9])$/.exec(code);
  if (digit) return digit[1]!;
  const numpad = /^Numpad([A-Za-z0-9]+)$/.exec(code);
  if (numpad) return msg('key.numpad', { name: numpad[1]! });
  return code;
}
