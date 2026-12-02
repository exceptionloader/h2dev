import { Button, MOVE_AXIS_MAX } from '@heatrush/protocol';
import { MOVE, SNEAK_SPEED } from '@heatrush/sim';
import { describe, expect, it } from 'vitest';
import { InputState } from '../src/input-state';
import { STICK_SNEAK_ZONE, STICK_SPRINT_ZONE, TouchState } from '../src/touch-state';

const WIDTH = 800;
const RADIUS = 50;
const LEFT = 150;
const RIGHT = 600;

function create(): TouchState {
  return new TouchState(WIDTH, RADIUS);
}

describe('virtueller Stick', () => {
  it('entsteht links dort, wo der Finger aufsetzt, und bewegt die Figur', () => {
    const touch = create();
    touch.pointerDown(1, LEFT, 300, null);
    expect(touch.source).toMatchObject({ moveX: 0, moveZ: 0 });
    // Nach oben ziehen heißt vorwärts.
    touch.pointerMove(1, LEFT, 300 - RADIUS * 0.8);
    expect(touch.source.moveX).toBeCloseTo(0);
    expect(touch.source.moveZ).toBeGreaterThan(0.7);
    touch.pointerMove(1, LEFT + RADIUS * 0.8, 300);
    expect(touch.source.moveX).toBeGreaterThan(0.7);
    expect(touch.source.moveZ).toBeCloseTo(0);
    expect(touch.stick).toMatchObject({ originX: LEFT, originY: 300 });
  });

  it('begrenzt die Auslenkung auf 1, auch weit außerhalb des Rings', () => {
    const touch = create();
    touch.pointerDown(1, LEFT, 300, null);
    touch.pointerMove(1, LEFT + 500, 300 - 500);
    const { moveX, moveZ } = touch.source;
    expect(Math.hypot(moveX, moveZ)).toBeCloseTo(1);
    const stick = touch.stick!;
    expect(Math.hypot(stick.knobX - LEFT, stick.knobY - 300)).toBeCloseTo(RADIUS);
  });

  it('hat eine Totzone und erlaubt langsames Gehen', () => {
    const touch = create();
    touch.pointerDown(1, LEFT, 300, null);
    touch.pointerMove(1, LEFT + RADIUS * 0.05, 300);
    expect(touch.source.moveX).toBe(0);
    touch.pointerMove(1, LEFT + RADIUS * 0.3, 300);
    expect(touch.source.moveX).toBeGreaterThan(0.1);
    expect(touch.source.moveX).toBeLessThan(0.3);
  });

  it('sprintet nur im äußeren Ring', () => {
    const touch = create();
    touch.pointerDown(1, LEFT, 300, null);
    touch.pointerMove(1, LEFT, 300 - RADIUS * (STICK_SPRINT_ZONE - 0.1));
    expect(touch.source.buttons & Button.Sprint).toBe(0);
    touch.pointerMove(1, LEFT, 300 - RADIUS * (STICK_SPRINT_ZONE + 0.05));
    expect(touch.source.buttons & Button.Sprint).toBe(Button.Sprint);
    touch.pointerMove(1, LEFT, 300);
    expect(touch.source.buttons & Button.Sprint).toBe(0);
  });

  it('bleibt stehen, sobald der Finger loslässt', () => {
    const touch = create();
    touch.pointerDown(1, LEFT, 300, null);
    touch.pointerMove(1, LEFT, 300 - RADIUS);
    touch.pointerUp(1);
    expect(touch.source).toEqual({ moveX: 0, moveZ: 0, buttons: 0 });
    expect(touch.stick).toBeNull();
  });

  it('gibt einem zweiten Finger links keine Wirkung', () => {
    const touch = create();
    touch.pointerDown(1, LEFT, 300, null);
    touch.pointerMove(1, LEFT, 300 - RADIUS);
    touch.pointerDown(2, LEFT + 40, 200, null);
    touch.pointerMove(2, LEFT + 200, 100);
    expect(touch.source.moveZ).toBeCloseTo(1);
    expect(touch.takeLook()).toEqual({ dx: 0, dy: 0 });
    touch.pointerUp(2);
    expect(touch.source.moveZ).toBeCloseTo(1);
  });
});

describe('Schleichen mit dem Stick', () => {
  /** Tempo, das der Server aus dem Eingabe-Frame macht (m/s). */
  function speedAt(touch: TouchState): number {
    const state = new InputState();
    state.touch = touch.source;
    const sample = state.sample(0);
    return (Math.hypot(sample.moveX, sample.moveZ) / MOVE_AXIS_MAX) * MOVE.walkSpeed;
  }

  it('schleicht im inneren Bereich bis 45 % Auslenkung, in jede Richtung lautlos', () => {
    expect(STICK_SNEAK_ZONE).toBe(0.45);
    const touch = create();
    touch.pointerDown(1, LEFT, 300, null);
    expect(touch.sneaking).toBe(false);
    for (let angle = 0; angle < 360; angle += 15) {
      for (const amount of [0.2, 0.35, 0.44]) {
        const radians = (angle / 180) * Math.PI;
        touch.pointerMove(
          1,
          LEFT + Math.cos(radians) * RADIUS * amount,
          300 + Math.sin(radians) * RADIUS * amount,
        );
        expect(touch.sneaking, `${angle}° ${amount}`).toBe(true);
        // Unter dieser Grenze macht der Server kein Schritt-Geräusch.
        expect(speedAt(touch), `${angle}° ${amount}`).toBeLessThanOrEqual(SNEAK_SPEED);
        expect(touch.source.buttons & Button.Sprint).toBe(0);
      }
    }
  });

  it('schleicht nicht in der Totzone und nicht außerhalb des inneren Bereichs', () => {
    const touch = create();
    touch.pointerDown(1, LEFT, 300, null);
    touch.pointerMove(1, LEFT + RADIUS * 0.05, 300);
    expect(touch.sneaking).toBe(false);
    touch.pointerMove(1, LEFT + RADIUS * 0.3, 300);
    expect(touch.sneaking).toBe(true);
    touch.pointerMove(1, LEFT + RADIUS * 0.8, 300);
    expect(touch.sneaking).toBe(false);
    expect(speedAt(touch)).toBeGreaterThan(SNEAK_SPEED);
  });

  it('endet mit dem Loslassen des Sticks', () => {
    const touch = create();
    touch.pointerDown(1, LEFT, 300, null);
    touch.pointerMove(1, LEFT + RADIUS * 0.3, 300);
    expect(touch.sneaking).toBe(true);
    touch.pointerUp(1);
    expect(touch.sneaking).toBe(false);
    touch.pointerDown(2, LEFT, 300, null);
    touch.pointerMove(2, LEFT, 300 + RADIUS * 0.3);
    expect(touch.sneaking).toBe(true);
    touch.reset();
    expect(touch.sneaking).toBe(false);
  });
});

describe('Zielen durch Ziehen', () => {
  it('dreht mit der rechten Bildschirmhälfte genau um die gezogene Strecke', () => {
    const touch = create();
    touch.pointerDown(1, RIGHT, 200, null);
    touch.pointerMove(1, RIGHT + 30, 190);
    touch.pointerMove(1, RIGHT + 50, 180);
    expect(touch.takeLook()).toEqual({ dx: 50, dy: -20 });
    // Abgeholt ist abgeholt.
    expect(touch.takeLook()).toEqual({ dx: 0, dy: 0 });
  });

  it('bremst und beschleunigt nicht: gleiche Strecke, gleiche Drehung, egal wie schnell', () => {
    const fast = create();
    fast.pointerDown(1, RIGHT, 200, null);
    fast.pointerMove(1, RIGHT + 120, 200);
    const slow = create();
    slow.pointerDown(1, RIGHT, 200, null);
    for (let i = 1; i <= 120; i++) slow.pointerMove(1, RIGHT + i, 200);
    expect(slow.takeLook()).toEqual(fast.takeLook());
  });

  it('dreht nicht, wenn nur der Stick bewegt wird', () => {
    const touch = create();
    touch.pointerDown(1, LEFT, 300, null);
    touch.pointerMove(1, LEFT + 40, 260);
    expect(touch.takeLook()).toEqual({ dx: 0, dy: 0 });
  });

  it('läuft und zielt gleichzeitig mit zwei Fingern', () => {
    const touch = create();
    touch.pointerDown(1, LEFT, 300, null);
    touch.pointerDown(2, RIGHT, 200, null);
    touch.pointerMove(1, LEFT, 300 - RADIUS);
    touch.pointerMove(2, RIGHT - 25, 215);
    expect(touch.source.moveZ).toBeCloseTo(1);
    expect(touch.takeLook()).toEqual({ dx: -25, dy: 15 });
    // Der Zielfinger lässt los, die Figur läuft weiter.
    touch.pointerUp(2);
    expect(touch.source.moveZ).toBeCloseTo(1);
  });
});

describe('feste Knöpfe', () => {
  it('feuert genau so lange, wie ein Finger auf dem Knopf liegt (kein Auto-Feuer)', () => {
    const touch = create();
    expect(touch.source.buttons).toBe(0);
    touch.pointerDown(3, RIGHT, 300, 'fire');
    expect(touch.source.buttons).toBe(Button.Fire);
    expect(touch.isHeld('fire')).toBe(true);
    touch.pointerUp(3);
    expect(touch.source.buttons).toBe(0);
    expect(touch.isHeld('fire')).toBe(false);
  });

  it('feuert nie durch bloßes Zielen oder Laufen', () => {
    const touch = create();
    touch.pointerDown(1, LEFT, 300, null);
    touch.pointerDown(2, RIGHT, 200, null);
    for (let i = 0; i < 50; i++) {
      touch.pointerMove(1, LEFT + i, 300 - i);
      touch.pointerMove(2, RIGHT + i * 3, 200 + i);
      expect(touch.source.buttons & Button.Fire).toBe(0);
    }
  });

  it('hält Springen, Interagieren, Ergeben und Nachladen, solange gedrückt', () => {
    const cases = [
      ['jump', Button.Jump],
      ['interact', Button.Interact],
      ['surrender', Button.Surrender],
      ['reload', Button.Reload],
    ] as const;
    for (const [button, bit] of cases) {
      const touch = create();
      touch.pointerDown(1, RIGHT, 300, button);
      expect(touch.source.buttons, button).toBe(bit);
      touch.pointerUp(1);
      expect(touch.source.buttons, button).toBe(0);
    }
  });

  it('dreht beim Ziehen auf dem Feuer-Knopf weiter die Blickrichtung', () => {
    const touch = create();
    touch.pointerDown(1, RIGHT, 300, 'fire');
    touch.pointerMove(1, RIGHT + 12, 294);
    expect(touch.takeLook()).toEqual({ dx: 12, dy: -6 });
    expect(touch.source.buttons).toBe(Button.Fire);
  });

  it('schaltet Zielen mit jedem Tipp um', () => {
    const touch = create();
    touch.pointerDown(1, RIGHT, 300, 'aim');
    touch.pointerUp(1);
    expect(touch.source.buttons).toBe(Button.Aim);
    expect(touch.isHeld('aim')).toBe(true);
    touch.pointerDown(2, RIGHT, 300, 'aim');
    touch.pointerUp(2);
    expect(touch.source.buttons).toBe(0);
  });

  it('beendet das Zielen beim K. o., damit der Wiedereinstieg ohne Zoom beginnt', () => {
    const touch = create();
    touch.pointerDown(1, RIGHT, 300, 'aim');
    touch.pointerUp(1);
    touch.reset();
    // Loslassen allein behält den Schalter (Menü, Fokus), erst das Ende des Lebens nicht.
    expect(touch.source.buttons).toBe(Button.Aim);
    touch.releaseAim();
    expect(touch.source.buttons).toBe(0);
    expect(touch.isHeld('aim')).toBe(false);
  });

  it('hält Feuer über viele Ticks (Dauerfeuer), bis der Finger loslässt', () => {
    // Ob daraus ein Schuss oder Dauerfeuer wird, entscheidet der Server nach der Waffe.
    const touch = create();
    touch.pointerDown(1, RIGHT, 300, 'fire');
    for (let tick = 0; tick < 60; tick++) expect(touch.source.buttons & Button.Fire).not.toBe(0);
    touch.pointerUp(1);
    expect(touch.source.buttons & Button.Fire).toBe(0);
  });

  it('zählt jeden Tipp auf "Waffe wechseln" einmal', () => {
    const touch = create();
    touch.pointerDown(1, RIGHT, 100, 'switchWeapon');
    touch.pointerMove(1, RIGHT + 5, 100);
    touch.pointerUp(1);
    touch.pointerDown(2, RIGHT, 100, 'switchWeapon');
    expect(touch.takeSlotSteps()).toBe(2);
    expect(touch.takeSlotSteps()).toBe(0);
  });

  it('bedient Stick, Blick und zwei Knöpfe gleichzeitig', () => {
    const touch = create();
    touch.pointerDown(1, LEFT, 300, null);
    touch.pointerMove(1, LEFT, 300 - RADIUS * 0.5);
    touch.pointerDown(2, RIGHT, 200, null);
    touch.pointerDown(3, 700, 320, 'fire');
    touch.pointerDown(4, 760, 350, 'jump');
    touch.pointerMove(2, RIGHT + 10, 200);
    expect(touch.source.buttons).toBe(Button.Fire | Button.Jump);
    expect(touch.source.moveZ).toBeGreaterThan(0.3);
    expect(touch.takeLook().dx).toBe(10);
    touch.pointerUp(3);
    expect(touch.source.buttons).toBe(Button.Jump);
  });
});

describe('Robustheit der Touch-Bedienung', () => {
  it('ignoriert unbekannte Finger, doppelte IDs und ungültige Koordinaten', () => {
    const touch = create();
    touch.pointerMove(9, 10, 10);
    touch.pointerUp(9);
    touch.pointerDown(1, Number.NaN, 5, 'fire');
    expect(touch.source.buttons).toBe(0);
    touch.pointerDown(1, RIGHT, 300, 'fire');
    // Dieselbe ID noch einmal: kein zweiter Knopf, kein Umschalten.
    touch.pointerDown(1, RIGHT, 300, 'aim');
    expect(touch.source.buttons).toBe(Button.Fire);
    touch.pointerMove(1, Infinity, 0);
    expect(touch.takeLook()).toEqual({ dx: 0, dy: 0 });
  });

  it('verfolgt höchstens zehn Finger', () => {
    const touch = create();
    for (let id = 0; id < 10; id++) touch.pointerDown(id, RIGHT, 100, null);
    touch.pointerDown(99, RIGHT, 300, 'fire');
    expect(touch.source.buttons).toBe(0);
  });

  it('lässt beim Zurücksetzen alles los', () => {
    const touch = create();
    touch.pointerDown(1, LEFT, 300, null);
    touch.pointerMove(1, LEFT, 300 - RADIUS);
    touch.pointerDown(2, RIGHT, 300, 'fire');
    touch.pointerMove(2, RIGHT + 9, 300);
    touch.reset();
    expect(touch.source).toEqual({ moveX: 0, moveZ: 0, buttons: 0 });
    expect(touch.takeLook()).toEqual({ dx: 0, dy: 0 });
    // Ein Loslassen nach dem Zurücksetzen stört nicht.
    touch.pointerUp(1);
    touch.pointerUp(2);
    expect(touch.source.buttons).toBe(0);
  });

  it('befreit einen hängenden Stick, ohne schon gezogene Strecke zu verlieren', () => {
    const touch = create();
    touch.pointerDown(1, LEFT, 300, null);
    touch.pointerMove(1, LEFT, 300 - RADIUS);
    touch.pointerDown(2, RIGHT, 200, null);
    touch.pointerMove(2, RIGHT + 15, 200);
    touch.pointerDown(3, RIGHT, 300, 'aim');
    // Das Loslassen von Finger 1 und 2 kam nie an. Vor der nächsten Berührung wird aufgeräumt.
    touch.releasePointers();
    expect(touch.source.moveZ).toBe(0);
    expect(touch.stick).toBeNull();
    expect(touch.takeLook().dx).toBe(15);
    // Der Zielen-Schalter ist kein gehaltener Finger und bleibt.
    expect(touch.source.buttons).toBe(Button.Aim);
    // Derselbe Platz ist wieder frei für einen neuen Stick.
    touch.pointerDown(7, LEFT, 300, null);
    touch.pointerMove(7, LEFT + RADIUS, 300);
    expect(touch.source.moveX).toBeCloseTo(1);
  });

  it('rechnet nach einer Größenänderung mit der neuen Bildschirmmitte', () => {
    const touch = create();
    touch.resize(400, RADIUS);
    // 300 liegt jetzt in der rechten Hälfte: Ziehen dreht, statt den Stick zu bewegen.
    touch.pointerDown(1, 300, 200, null);
    touch.pointerMove(1, 320, 200);
    expect(touch.source.moveX).toBe(0);
    expect(touch.takeLook().dx).toBe(20);
  });
});
