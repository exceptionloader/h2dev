import { BUTTON_MASK, Button, MOVE_AXIS_MAX, PITCH_LIMIT } from '@heatrush/protocol';
import { MOVE, SNEAK_SPEED } from '@heatrush/sim';
import { describe, expect, it } from 'vitest';
import { InputState, SNEAK_AXIS_MAX, START_PITCH, limitAxes } from '../src/input-state';

describe('Eingabe-Frame', () => {
  it('ist ohne Eingabe neutral', () => {
    const sample = new InputState().sample(0);
    expect(sample).toMatchObject({ moveX: 0, moveZ: 0, buttons: 0, slot: 0, target: 0 });
  });

  it('setzt für jede gehaltene Aktion ihr Bit', () => {
    const cases = [
      ['jump', Button.Jump],
      ['sprint', Button.Sprint],
      ['fire', Button.Fire],
      ['aim', Button.Aim],
      ['reload', Button.Reload],
      ['interact', Button.Interact],
      ['surrender', Button.Surrender],
    ] as const;
    for (const [action, bit] of cases) {
      const state = new InputState();
      state.setHeld(action, true);
      // Mit einem Ziel im Blick: "interagieren" zählt seit M3 erst dann als gedrückt.
      expect(state.sample(300).buttons, action).toBe(bit);
      state.setHeld(action, false);
      expect(state.sample(300).buttons, action).toBe(0);
    }
  });

  it('kombiniert Tasten und bleibt innerhalb der gültigen Bitmaske', () => {
    const state = new InputState();
    state.setHeld('fire', true);
    state.setHeld('aim', true);
    state.pad = { moveX: 0, moveZ: 0, buttons: Button.Jump };
    // Ein analoges Gerät, das unbekannte Bits liefert, darf keinen Protokollfehler auslösen.
    state.touch = { moveX: 0, moveZ: 0, buttons: 0xff00 | Button.Reload };
    const buttons = state.sample(0).buttons;
    expect(buttons).toBe(Button.Fire | Button.Aim | Button.Jump | Button.Reload);
    expect(buttons & ~BUTTON_MASK).toBe(0);
  });

  it('rechnet Tasten, Gamepad und Touch zu einer Achse zusammen und begrenzt sie', () => {
    const state = new InputState();
    state.setHeld('moveForward', true);
    state.setHeld('moveRight', true);
    expect(state.sample(0)).toMatchObject({ moveX: 127, moveZ: 127 });
    state.setHeld('moveBack', true);
    expect(state.sample(0).moveZ).toBe(0);
    state.pad = { moveX: 1, moveZ: -0.25, buttons: 0 };
    state.touch = { moveX: 1, moveZ: 0, buttons: 0 };
    const sample = state.sample(0);
    expect(sample.moveX).toBe(127);
    expect(sample.moveZ).toBe(-32);
  });

  it('meldet Zielen, solange die Taste gehalten wird', () => {
    const state = new InputState();
    expect(state.aiming).toBe(false);
    state.setHeld('aim', true);
    expect(state.aiming).toBe(true);
    state.setHeld('aim', false);
    state.touch = { moveX: 0, moveZ: 0, buttons: Button.Aim };
    expect(state.aiming).toBe(true);
  });

  it('nennt ein Ziel nur zusammen mit der Taste "interagieren" und verwirft ungültige Werte', () => {
    const state = new InputState();
    // Ohne die Taste steht kein Ziel im Frame: Der Client nennt dem Server nur, was er anwählt.
    expect(state.sample(7).target).toBe(0);
    state.setHeld('interact', true);
    expect(state.sample(7)).toMatchObject({ target: 7, buttons: Button.Interact });
    state.setHeld('interact', false);
    state.sample(0);
    state.setHeld('interact', true);
    expect(state.sample(65535).target).toBe(65535);
    for (const bad of [-1, 65536, 1.5, Number.NaN, Infinity]) {
      const fresh = new InputState();
      fresh.setHeld('interact', true);
      const sample = fresh.sample(bad);
      expect(sample.target, String(bad)).toBe(0);
      // Ohne gültiges Ziel gilt die Taste noch nicht als gedrückt.
      expect(sample.buttons & Button.Interact, String(bad)).toBe(0);
    }
  });
});

describe('Taste "interagieren" (Regeln des Servers, Entwurf M3 4.6)', () => {
  const interact = (state: InputState, candidate: number) => {
    const sample = state.sample(candidate);
    return { pressed: (sample.buttons & Button.Interact) !== 0, target: sample.target };
  };

  it('hält das Ziel fest, solange die Taste unten bleibt, auch wenn der Blick wandert', () => {
    const state = new InputState();
    state.setHeld('interact', true);
    expect(interact(state, 0xc001)).toEqual({ pressed: true, target: 0xc001 });
    // Ein anderes Ziel im Blick wäre für den Server eine zweite Aktion und bräche die erste ab.
    expect(interact(state, 0xc002)).toEqual({ pressed: true, target: 0xc001 });
    expect(interact(state, 0)).toEqual({ pressed: true, target: 0xc001 });
    expect(state.interactTarget).toBe(0xc001);
  });

  it('drückt erst, wenn es ein Ziel gibt (Taste auf dem Weg zur Tür schon gehalten)', () => {
    const state = new InputState();
    state.setHeld('interact', true);
    expect(interact(state, 0)).toEqual({ pressed: false, target: 0 });
    expect(interact(state, 0)).toEqual({ pressed: false, target: 0 });
    // Jetzt kommt die Tür in Reichweite: Für den Server ist das der neue Tastendruck.
    expect(interact(state, 0xc001)).toEqual({ pressed: true, target: 0xc001 });
  });

  it('braucht für jede weitere Interaktion ein Loslassen und einen neuen Druck', () => {
    const state = new InputState();
    state.setHeld('interact', true);
    interact(state, 0xc001);
    // Der Server hat abgelehnt oder abgebrochen. Weiterhalten ändert am Frame nichts: Es
    // entsteht keine neue Flanke und kein neues Ziel.
    for (let i = 0; i < 10; i++) {
      expect(interact(state, 0xd000)).toEqual({ pressed: true, target: 0xc001 });
    }
    state.setHeld('interact', false);
    expect(interact(state, 0xd000)).toEqual({ pressed: false, target: 0 });
    state.setHeld('interact', true);
    expect(interact(state, 0xd000)).toEqual({ pressed: true, target: 0xd000 });
  });

  it('heißt im Versteck "verlassen": Druck ohne Ziel, aber erst nach neuem Tastendruck', () => {
    const state = new InputState();
    state.setHeld('interact', true);
    interact(state, 0xd000);
    // Die Figur sitzt jetzt im Versteck, die Taste ist vom Öffnen noch unten: kein Verlassen.
    state.hidden = true;
    expect(interact(state, 0)).toEqual({ pressed: true, target: 0xd000 });
    state.setHeld('interact', false);
    expect(interact(state, 0)).toEqual({ pressed: false, target: 0 });
    state.setHeld('interact', true);
    // Im Versteck nennt der Client kein Ziel, auch wenn eines im Blick wäre.
    expect(interact(state, 0xc001)).toEqual({ pressed: true, target: 0 });
  });

  it('gilt auch für Touch und Gamepad', () => {
    const state = new InputState();
    state.touch = { moveX: 0, moveZ: 0, buttons: Button.Interact };
    expect(interact(state, 0)).toEqual({ pressed: false, target: 0 });
    expect(interact(state, 300)).toEqual({ pressed: true, target: 300 });
    state.touch = { moveX: 0, moveZ: 0, buttons: 0 };
    expect(interact(state, 300)).toEqual({ pressed: false, target: 0 });
  });

  it('vergisst Druck und Versteck bei einer neuen Verbindung', () => {
    const state = new InputState();
    state.hidden = true;
    state.setHeld('interact', true);
    interact(state, 0);
    state.reset(0);
    expect(state.hidden).toBe(false);
    expect(state.interactTarget).toBe(0);
    expect(interact(state, 0)).toEqual({ pressed: false, target: 0 });
  });
});

describe('Schleichen', () => {
  const speed = (moveX: number, moveZ: number): number =>
    (Math.hypot(moveX, moveZ) / MOVE_AXIS_MAX) * MOVE.walkSpeed;

  it('hält das Tempo unter der Grenze, ab der der Server Schritte macht', () => {
    expect(SNEAK_AXIS_MAX).toBe(56);
    // Die Grenze selbst: 56 von 127 ist lautlos, 57 wäre zu hören.
    expect(speed(SNEAK_AXIS_MAX, 0)).toBeLessThanOrEqual(SNEAK_SPEED);
    expect(speed(SNEAK_AXIS_MAX + 1, 0)).toBeGreaterThan(SNEAK_SPEED);
    const state = new InputState();
    state.setHeld('sneak', true);
    const directions = [
      ['moveForward'],
      ['moveBack'],
      ['moveLeft'],
      ['moveRight'],
      ['moveForward', 'moveRight'],
      ['moveBack', 'moveLeft'],
    ] as const;
    for (const held of directions) {
      for (const action of held) state.setHeld(action, true);
      const sample = state.sample(0);
      expect(speed(sample.moveX, sample.moveZ), held.join('+')).toBeLessThanOrEqual(SNEAK_SPEED);
      expect(Math.hypot(sample.moveX, sample.moveZ), held.join('+')).toBeGreaterThan(50);
      for (const action of held) state.setHeld(action, false);
    }
  });

  it('halbiert nicht bloß die Achsen: Das wäre mit 63 von 127 noch zu hören', () => {
    expect(speed(63, 0)).toBeGreaterThan(SNEAK_SPEED);
    // Diagonal zählt die Länge des Vektors, nicht jede Achse für sich.
    expect(speed(SNEAK_AXIS_MAX, SNEAK_AXIS_MAX)).toBeGreaterThan(SNEAK_SPEED);
    const [x, z] = limitAxes(127, 127, SNEAK_AXIS_MAX);
    expect(Math.hypot(x, z)).toBeLessThanOrEqual(SNEAK_AXIS_MAX);
    expect(x).toBe(z);
  });

  it('behält die Richtung und lässt kleine Auslenkungen, wie sie sind', () => {
    expect(limitAxes(30, -20, SNEAK_AXIS_MAX)).toEqual([30, -20]);
    expect(limitAxes(0, 0, SNEAK_AXIS_MAX)).toEqual([0, 0]);
    expect(limitAxes(-127, 0, SNEAK_AXIS_MAX)).toEqual([-56, 0]);
    const [x, z] = limitAxes(100, -50, SNEAK_AXIS_MAX);
    expect(x / z).toBeCloseTo(-2, 0);
    expect(Math.hypot(x, z)).toBeLessThanOrEqual(SNEAK_AXIS_MAX);
  });

  it('sprintet nicht beim Schleichen (Sprint wäre auch mit kleiner Auslenkung zu hören)', () => {
    const state = new InputState();
    state.setHeld('moveForward', true);
    state.setHeld('sprint', true);
    expect(state.sample(0).buttons & Button.Sprint).toBe(Button.Sprint);
    state.setHeld('sneak', true);
    const sample = state.sample(0);
    expect(sample.buttons & Button.Sprint).toBe(0);
    expect(sample.moveZ).toBe(SNEAK_AXIS_MAX);
  });

  it('begrenzt auch den Stick eines Gamepads und endet mit dem Loslassen aller Tasten', () => {
    const state = new InputState();
    state.setHeld('sneak', true);
    state.pad = { moveX: 0.8, moveZ: 0.9, buttons: Button.Sprint };
    const sample = state.sample(0);
    expect(speed(sample.moveX, sample.moveZ)).toBeLessThanOrEqual(SNEAK_SPEED);
    expect(sample.buttons & Button.Sprint).toBe(0);
    state.releaseAll();
    expect(state.sneak).toBe(false);
  });

  it('schleicht genau so lange, wie die Aktion gehalten wird, und setzt dafür kein Bit im Frame', () => {
    const state = new InputState();
    state.setHeld('moveForward', true);
    const before = state.sample(0);
    state.setHeld('sneak', true);
    expect(state.sneak).toBe(true);
    const sneaking = state.sample(0);
    expect(sneaking.moveZ).toBe(SNEAK_AXIS_MAX);
    // Der Server erfährt vom Schleichen nur das Tempo: gleiche Tasten-Bits wie ohne.
    expect(sneaking.buttons).toBe(before.buttons);
    state.setHeld('sneak', false);
    expect(state.sneak).toBe(false);
    expect(state.sample(0).moveZ).toBe(before.moveZ);
  });
});

describe('Waffen-Slot', () => {
  it('wählt mit den Slot-Aktionen direkt', () => {
    const state = new InputState();
    state.trigger('slot3');
    expect(state.sample(0).slot).toBe(2);
    state.trigger('slot1');
    expect(state.slot).toBe(0);
  });

  it('schaltet mit dem Mausrad im Kreis weiter', () => {
    const state = new InputState();
    state.setSlotCount(3);
    const seen: number[] = [];
    for (let i = 0; i < 4; i++) {
      state.trigger('slotNext');
      seen.push(state.slot);
    }
    expect(seen).toEqual([1, 2, 0, 1]);
    state.trigger('slotPrev');
    state.trigger('slotPrev');
    expect(state.slot).toBe(2);
  });

  it('wählt keinen Slot, den die eigene Seite nicht belegt hat', () => {
    const state = new InputState();
    state.setSlotCount(3);
    state.trigger('slot4');
    expect(state.slot).toBe(0);
    state.selectSlot(-1);
    state.selectSlot(1.5);
    state.selectSlot(99);
    expect(state.slot).toBe(0);
  });

  it('fällt auf Slot 0 zurück, wenn die neue Seite weniger Slots hat', () => {
    const state = new InputState();
    state.trigger('slot4');
    expect(state.slot).toBe(3);
    state.setSlotCount(3);
    expect(state.slot).toBe(0);
    state.setSlotCount(0);
    state.cycleSlot(1);
    expect(state.slot).toBe(0);
  });

  it('behandelt Slot-Aktionen nicht als gehaltene Tasten', () => {
    const state = new InputState();
    state.setHeld('slot2', true);
    expect(state.slot).toBe(0);
    expect(state.sample(0).buttons).toBe(0);
  });
});

describe('Blickrichtung', () => {
  it('hält den Yaw im Kreis und den Pitch in der Grenze des Protokolls', () => {
    const state = new InputState();
    state.look(-0.5, 0);
    expect(state.yaw).toBeCloseTo(Math.PI * 2 - 0.5);
    state.look(1, 0);
    expect(state.yaw).toBeCloseTo(0.5);
    state.look(0, 10);
    expect(state.sample(0).pitch).toBe(PITCH_LIMIT);
    state.look(0, -20);
    expect(state.sample(0).pitch).toBe(-PITCH_LIMIT);
  });

  it('ignoriert ungültige Bewegungen', () => {
    const state = new InputState();
    state.look(Number.NaN, 1);
    state.look(1, Infinity);
    expect(state.yaw).toBe(0);
    expect(state.pitch).toBe(START_PITCH);
  });

  it('übernimmt beim Zurücksetzen die neue Richtung, lässt alles los und behält den Slot', () => {
    const state = new InputState();
    state.setHeld('fire', true);
    state.pad = { moveX: 1, moveZ: 1, buttons: Button.Jump };
    state.trigger('slot2');
    state.look(1, 1);
    state.reset(2);
    const sample = state.sample(0);
    expect(sample).toMatchObject({ moveX: 0, moveZ: 0, buttons: 0, slot: 1 });
    expect(state.yaw).toBe(2);
    expect(state.pitch).toBe(START_PITCH);
  });
});

describe('Im Fahrzeug (M5)', () => {
  it('macht aus der Sprungtaste die Handbremse und lässt Sprung und Sprint weg', () => {
    const state = new InputState();
    state.seated = true;
    state.setHeld('jump', true);
    state.setHeld('sprint', true);
    state.setHeld('moveForward', true);
    state.setHeld('moveRight', true);
    const sample = state.sample(0);
    expect(sample.buttons).toBe(Button.Handbrake);
    // Gas und Lenkung sind dieselben Achsen wie zu Fuß, nur ohne Schleich-Grenze.
    expect(sample.moveZ).toBe(MOVE_AXIS_MAX);
    expect(sample.moveX).toBe(MOVE_AXIS_MAX);
  });

  it('schleicht im Fahrzeug nicht: Gas bleibt voll', () => {
    const state = new InputState();
    state.seated = true;
    state.setHeld('sneak', true);
    state.setHeld('moveForward', true);
    expect(state.sample(0).moveZ).toBe(MOVE_AXIS_MAX);
  });

  it('schickt "interagieren" ohne Ziel zum Aussteigen, aber nur mit neuem Druck', () => {
    const state = new InputState();
    state.seated = true;
    state.setHeld('interact', true);
    expect(state.sample(0)).toMatchObject({ buttons: Button.Interact, target: 0 });
    state.setHeld('interact', false);
    expect(state.sample(0).buttons).toBe(0);
  });

  it('zu Fuß bleibt die Handbremse aus und das Bit nie gesetzt', () => {
    const state = new InputState();
    state.setHeld('jump', true);
    expect(state.sample(0).buttons).toBe(Button.Jump);
    expect(state.sample(0).buttons & Button.Handbrake).toBe(0);
    expect(Button.Handbrake & BUTTON_MASK).toBe(Button.Handbrake);
  });

  it('vergisst den Sitz beim Zurücksetzen (neue Verbindung)', () => {
    const state = new InputState();
    state.seated = true;
    state.reset(0);
    expect(state.seated).toBe(false);
  });
});
