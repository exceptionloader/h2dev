import { InputDevice } from '@heatrush/protocol';
import { describe, expect, it } from 'vitest';
import { DeviceTracker } from '../src/device';

describe('Eingabegerät für die Anmeldung', () => {
  it('meldet Touch, wenn die erste Eingabe der Sitzung eine Berührung war', () => {
    const tracker = new DeviceTracker(false);
    tracker.note(InputDevice.Touch);
    tracker.note(InputDevice.MouseKeyboard);
    expect(tracker.decide()).toBe(InputDevice.Touch);
  });

  it('meldet Maus und Tastatur, wenn die erste Eingabe von dort kam, auch auf einem Touch-Gerät', () => {
    const tracker = new DeviceTracker(true);
    tracker.note(InputDevice.MouseKeyboard);
    tracker.note(InputDevice.Touch);
    expect(tracker.decide()).toBe(InputDevice.MouseKeyboard);
  });

  it('meldet das Gamepad, wenn es zuerst benutzt wurde', () => {
    const tracker = new DeviceTracker(false);
    tracker.note(InputDevice.Gamepad);
    expect(tracker.decide()).toBe(InputDevice.Gamepad);
  });

  it('entscheidet ohne jede Eingabe nach dem Hauptzeiger', () => {
    expect(new DeviceTracker(true).decide()).toBe(InputDevice.Touch);
    expect(new DeviceTracker(false).decide()).toBe(InputDevice.MouseKeyboard);
  });

  it('bleibt nach der Entscheidung für die ganze Sitzung dabei', () => {
    const tracker = new DeviceTracker(false);
    expect(tracker.device).toBe(InputDevice.MouseKeyboard);
    expect(tracker.decide()).toBe(InputDevice.MouseKeyboard);
    tracker.note(InputDevice.Touch);
    expect(tracker.decide()).toBe(InputDevice.MouseKeyboard);
    expect(tracker.device).toBe(InputDevice.MouseKeyboard);
  });

  it('zeigt die Touch-Bedienung bei grobem Zeiger sofort, sonst ab der ersten Berührung', () => {
    expect(new DeviceTracker(true).touchLayout).toBe(true);
    const tracker = new DeviceTracker(false);
    expect(tracker.touchLayout).toBe(false);
    tracker.note(InputDevice.MouseKeyboard);
    expect(tracker.touchLayout).toBe(false);
    tracker.note(InputDevice.Touch);
    expect(tracker.touchLayout).toBe(true);
  });
});
