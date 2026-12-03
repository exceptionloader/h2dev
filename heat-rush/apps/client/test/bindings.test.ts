import { describe, expect, it } from 'vitest';
import {
  ACTIONS,
  ACTION_LABELS,
  BINDINGS_PER_ACTION,
  DEFAULT_BINDINGS,
  buildLookup,
  codeLabel,
  isBindableCode,
  isEdgeAction,
  mouseCode,
  parseBindings,
  rebind,
  wheelCode,
} from '../src/bindings';
import { tm } from '../src/i18n';

describe('Standardbelegung', () => {
  it('legt Feuern, Zielen, Nachladen, Interagieren und Ergeben auf die Tasten aus dem Konzept', () => {
    const lookup = buildLookup(DEFAULT_BINDINGS);
    expect(lookup.get('Mouse0')).toBe('fire');
    expect(lookup.get('Mouse2')).toBe('aim');
    expect(lookup.get('KeyR')).toBe('reload');
    expect(lookup.get('KeyE')).toBe('interact');
    expect(lookup.get('KeyF')).toBe('surrender');
    expect(lookup.get('Space')).toBe('jump');
    expect(lookup.get('ShiftLeft')).toBe('sprint');
    expect(lookup.get('KeyW')).toBe('moveForward');
  });

  it('legt die Waffen auf 1 bis 4 und das Mausrad', () => {
    const lookup = buildLookup(DEFAULT_BINDINGS);
    expect(['Digit1', 'Digit2', 'Digit3', 'Digit4'].map((code) => lookup.get(code))).toEqual([
      'slot1',
      'slot2',
      'slot3',
      'slot4',
    ]);
    expect(lookup.get('WheelDown')).toBe('slotNext');
    expect(lookup.get('WheelUp')).toBe('slotPrev');
  });

  it('legt Schleichen auf Strg links und C: eine gehaltene Aktion mit eigener Zeile in den Einstellungen', () => {
    const lookup = buildLookup(DEFAULT_BINDINGS);
    expect(lookup.get('ControlLeft')).toBe('sneak');
    expect(lookup.get('KeyC')).toBe('sneak');
    expect(isEdgeAction('sneak')).toBe(false);
    expect(tm(ACTION_LABELS.sneak)).toBe('Sneak (hold)');
    // Umbelegbar wie jede andere Aktion.
    expect(buildLookup(rebind(DEFAULT_BINDINGS, 'sneak', 0, 'KeyX')).get('KeyX')).toBe('sneak');
  });

  it('gibt Schleichen aus einer älteren gespeicherten Belegung nur freie Standardtasten', () => {
    // Gespeichert vor M3 (ohne Schleichen), und C liegt beim Spieler schon auf Nachladen.
    const stored: Record<string, readonly string[]> = { ...DEFAULT_BINDINGS, reload: ['KeyC'] };
    delete stored.sneak;
    const bindings = parseBindings(stored);
    expect(bindings.reload).toEqual(['KeyC']);
    expect(bindings.sneak).toEqual(['ControlLeft']);
  });

  it('vergibt keine Taste doppelt und nur belegbare Codes', () => {
    const codes = ACTIONS.flatMap((action) => DEFAULT_BINDINGS[action]);
    expect(new Set(codes).size).toBe(codes.length);
    for (const code of codes) expect(isBindableCode(code), code).toBe(true);
    for (const action of ACTIONS) {
      expect(DEFAULT_BINDINGS[action].length).toBeLessThanOrEqual(BINDINGS_PER_ACTION);
    }
  });

  it('kennt für jede Aktion einen Namen', () => {
    for (const action of ACTIONS) {
      expect(tm(ACTION_LABELS[action]).length, action).toBeGreaterThan(0);
    }
    expect(tm(ACTION_LABELS.slot3)).toBe('Weapon 3');
  });

  it('unterscheidet gehaltene und einmalige Aktionen', () => {
    expect(isEdgeAction('slot2')).toBe(true);
    expect(isEdgeAction('slotNext')).toBe(true);
    expect(isEdgeAction('fire')).toBe(false);
    expect(isEdgeAction('surrender')).toBe(false);
  });
});

describe('Codes', () => {
  it('lässt Esc und F3 nicht belegen', () => {
    expect(isBindableCode('Escape')).toBe(false);
    expect(isBindableCode('F3')).toBe(false);
    expect(isBindableCode('F4')).toBe(true);
  });

  it('lehnt alles ab, was kein Tasten-Code ist', () => {
    for (const value of ['', 'keyw', '__proto__', 'Key W', 'A'.repeat(40), '<b>', 7, null, {}]) {
      expect(isBindableCode(value), String(value)).toBe(false);
    }
  });

  it('macht aus Maustasten und Mausrad Codes', () => {
    expect(mouseCode(0)).toBe('Mouse0');
    expect(mouseCode(2)).toBe('Mouse2');
    expect(mouseCode(5)).toBeNull();
    expect(mouseCode(-1)).toBeNull();
    expect(mouseCode(1.5)).toBeNull();
    expect(wheelCode(-120)).toBe('WheelUp');
    expect(wheelCode(3)).toBe('WheelDown');
    expect(wheelCode(0)).toBeNull();
    expect(wheelCode(Number.NaN)).toBeNull();
  });

  it('zeigt Buchstaben und Ziffern als Zeichen und besondere Tasten mit Namen', () => {
    expect(codeLabel('KeyW')).toBe('W');
    expect(codeLabel('Digit3')).toBe('3');
    expect(codeLabel('F5')).toBe('F5');
    const space = codeLabel('Space');
    expect(typeof space === 'string' ? space : tm(space)).toBe('Space');
    const wheel = codeLabel('WheelUp');
    expect(typeof wheel === 'string' ? wheel : tm(wheel)).toBe('Wheel up');
    const numpad = codeLabel('Numpad7');
    expect(typeof numpad === 'string' ? numpad : tm(numpad)).toBe('Numpad 7');
    // Geerbte Eigenschaften sind keine Tastennamen.
    expect(codeLabel('constructor')).toBe('constructor');
  });
});

describe('Umbelegen', () => {
  it('ersetzt die Taste an der gewählten Stelle', () => {
    const next = rebind(DEFAULT_BINDINGS, 'reload', 0, 'KeyT');
    expect(next.reload).toEqual(['KeyT']);
    expect(buildLookup(next).get('KeyR')).toBeUndefined();
    // Die Vorlage bleibt unverändert.
    expect(DEFAULT_BINDINGS.reload).toEqual(['KeyR']);
  });

  it('fügt eine Zweitbelegung hinzu', () => {
    const next = rebind(DEFAULT_BINDINGS, 'jump', 1, 'KeyC');
    expect(next.jump).toEqual(['Space', 'KeyC']);
  });

  it('nimmt die Taste jeder anderen Aktion weg (eine Taste, eine Aktion)', () => {
    const next = rebind(DEFAULT_BINDINGS, 'interact', 0, 'KeyF');
    expect(next.interact).toEqual(['KeyF']);
    expect(next.surrender).toEqual([]);
    const lookup = buildLookup(next);
    expect(lookup.get('KeyF')).toBe('interact');
    expect(lookup.get('KeyE')).toBeUndefined();
  });

  it('verschiebt eine Taste innerhalb derselben Aktion, ohne sie zu verdoppeln', () => {
    const next = rebind(DEFAULT_BINDINGS, 'moveForward', 1, 'KeyW');
    expect(next.moveForward).toEqual(['ArrowUp', 'KeyW']);
  });

  it('erlaubt Maustasten und Mausrad für jede Aktion', () => {
    let next = rebind(DEFAULT_BINDINGS, 'jump', 0, 'WheelDown');
    expect(next.jump).toEqual(['WheelDown']);
    expect(next.slotNext).toEqual([]);
    next = rebind(next, 'slot1', 0, 'Mouse3');
    expect(buildLookup(next).get('Mouse3')).toBe('slot1');
  });

  it('räumt einen Platz mit null', () => {
    expect(rebind(DEFAULT_BINDINGS, 'sprint', 0, null).sprint).toEqual(['ShiftRight']);
    expect(rebind(DEFAULT_BINDINGS, 'jump', 1, null).jump).toEqual(['Space']);
  });

  it('ändert bei ungültigen Angaben nichts', () => {
    expect(rebind(DEFAULT_BINDINGS, 'jump', 0, 'Escape')).toBe(DEFAULT_BINDINGS);
    expect(rebind(DEFAULT_BINDINGS, 'jump', 2, 'KeyC')).toBe(DEFAULT_BINDINGS);
    expect(rebind(DEFAULT_BINDINGS, 'jump', -1, 'KeyC')).toBe(DEFAULT_BINDINGS);
    expect(rebind(DEFAULT_BINDINGS, 'fliegen' as never, 0, 'KeyC')).toBe(DEFAULT_BINDINGS);
    expect(rebind(DEFAULT_BINDINGS, 'jump', 0, '<script>')).toBe(DEFAULT_BINDINGS);
  });
});

describe('gespeicherte Belegung lesen', () => {
  it('übernimmt eine gültige Belegung unverändert', () => {
    const custom = rebind(rebind(DEFAULT_BINDINGS, 'fire', 0, 'KeyJ'), 'aim', 1, 'KeyK');
    expect(parseBindings(JSON.parse(JSON.stringify(custom)))).toEqual(custom);
  });

  it('nimmt für alles Unbrauchbare die Standardbelegung', () => {
    for (const value of [undefined, null, 7, 'text', [], [['KeyW']]]) {
      expect(parseBindings(value)).toEqual(DEFAULT_BINDINGS);
    }
  });

  it('ersetzt nur die kaputten Aktionen', () => {
    const parsed = parseBindings({
      jump: ['KeyC'],
      fire: 'Mouse0',
      aim: ['Escape'],
      reload: ['KeyR', 'KeyT', 'KeyZ'],
      interact: [42],
      fliegen: ['KeyV'],
    });
    expect(parsed.jump).toEqual(['KeyC']);
    expect(parsed.fire).toEqual(DEFAULT_BINDINGS.fire);
    expect(parsed.aim).toEqual(DEFAULT_BINDINGS.aim);
    expect(parsed.reload).toEqual(DEFAULT_BINDINGS.reload);
    expect(parsed.interact).toEqual(DEFAULT_BINDINGS.interact);
    expect(Object.keys(parsed).sort()).toEqual([...ACTIONS].sort());
  });

  it('lässt eine bewusst geräumte Aktion leer', () => {
    expect(parseBindings({ surrender: [] }).surrender).toEqual([]);
  });

  it('vergibt auch aus einem manipulierten Speicher keine Taste doppelt', () => {
    const parsed = parseBindings({ jump: ['KeyW'], sprint: ['KeyW', 'KeyW'], fire: ['KeyE'] });
    const codes = ACTIONS.flatMap((action) => parsed[action]);
    expect(new Set(codes).size).toBe(codes.length);
    // Die gespeicherte Wahl geht vor: Der Standard für "vorwärts" verliert W an "springen".
    expect(parsed.jump).toEqual(['KeyW']);
    expect(parsed.moveForward).toEqual(['ArrowUp']);
    expect(parsed.fire).toEqual(['KeyE']);
    expect(parsed.interact).toEqual([]);
  });

  it('liest keine geerbten Eigenschaften', () => {
    const hostile = JSON.parse('{"__proto__": {"jump": ["KeyX"]}}') as unknown;
    expect(parseBindings(hostile).jump).toEqual(DEFAULT_BINDINGS.jump);
    expect(parseBindings(Object.create({ jump: ['KeyX'] })).jump).toEqual(DEFAULT_BINDINGS.jump);
  });
});

describe('Punktetafel und Karte (seit M5 in der Belegung)', () => {
  it('liegt standardmäßig auf Tab und ist eine gehaltene Aktion', () => {
    expect(DEFAULT_BINDINGS.scoreboard).toEqual(['Tab']);
    expect(isEdgeAction('scoreboard')).toBe(false);
    expect(tm(ACTION_LABELS.scoreboard).length).toBeGreaterThan(0);
  });

  it('stößt mit keiner anderen Standardtaste zusammen', () => {
    const owners = ACTIONS.filter((action) => DEFAULT_BINDINGS[action].includes('Tab'));
    expect(owners).toEqual(['scoreboard']);
    expect(buildLookup(DEFAULT_BINDINGS).get('Tab')).toBe('scoreboard');
  });

  it('lässt sich umlegen und gibt Tab dabei frei', () => {
    const moved = rebind(DEFAULT_BINDINGS, 'scoreboard', 0, 'KeyM');
    expect(moved.scoreboard).toEqual(['KeyM']);
    expect(buildLookup(moved).has('Tab')).toBe(false);
    // Wer Tab einer anderen Aktion gibt, nimmt sie der Punktetafel weg (eine Taste, eine Aktion).
    const taken = rebind(DEFAULT_BINDINGS, 'reload', 1, 'Tab');
    expect(taken.reload).toEqual(['KeyR', 'Tab']);
    expect(taken.scoreboard).toEqual([]);
  });

  it('bekommt Tab aus einer älteren gespeicherten Belegung ohne diesen Eintrag', () => {
    const { scoreboard: _unused, ...older } = DEFAULT_BINDINGS;
    expect(parseBindings(older).scoreboard).toEqual(['Tab']);
    // Hat der Spieler Tab schon anders belegt, bleibt seine Wahl stehen.
    expect(parseBindings({ ...older, interact: ['Tab'] }).scoreboard).toEqual([]);
  });
});
