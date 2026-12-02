import { BUTTON_MASK, Button, PITCH_LIMIT } from '@heatrush/protocol';
import { describe, expect, it } from 'vitest';
import { InputState, START_PITCH } from '../src/input-state';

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
      expect(state.sample(0).buttons, action).toBe(bit);
      state.setHeld(action, false);
      expect(state.sample(0).buttons, action).toBe(0);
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

  it('gibt das Ziel für "interagieren" weiter und verwirft ungültige Werte', () => {
    const state = new InputState();
    expect(state.sample(7).target).toBe(7);
    expect(state.sample(65535).target).toBe(65535);
    for (const bad of [-1, 65536, 1.5, Number.NaN, Infinity]) {
      expect(state.sample(bad).target, String(bad)).toBe(0);
    }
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
