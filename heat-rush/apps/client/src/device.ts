import { InputDevice } from '@heatrush/protocol';

/**
 * Bestimmt das Eingabegerät, das der Client beim Anmelden nennt (Hello.device). Es zählt die
 * erste Eingabe der Sitzung. Gab es vor dem Verbinden noch keine (Entwickler-Login mit allen
 * Angaben in der Adresse), entscheidet der Hauptzeiger des Geräts: grob heißt Touch.
 *
 * Die Angabe gibt dem Client keine Rechte und ist für den Server nur eine Behauptung. Er
 * vergleicht sie mit den Rohdaten der Eingaben (Prompt 6a und 8.7).
 */
export class DeviceTracker {
  private first: InputDevice | null = null;
  private decided: InputDevice | null = null;
  private touchSeen = false;

  constructor(private readonly coarsePointer: boolean) {}

  /** Meldet eine Eingabe. Nur die erste der Sitzung bestimmt das Gerät. */
  note(device: InputDevice): void {
    if (device === InputDevice.Touch) this.touchSeen = true;
    this.first ??= device;
  }

  /**
   * Legt das Gerät für diese Sitzung fest. Spätere Aufrufe (Neuverbinden) liefern denselben
   * Wert: Der Server führt pro Sitzung ein Gerät.
   */
  decide(): InputDevice {
    this.decided ??=
      this.first ?? (this.coarsePointer ? InputDevice.Touch : InputDevice.MouseKeyboard);
    return this.decided;
  }

  /** Wie decide(), legt aber nichts fest (für Anzeigen vor dem Verbinden). */
  get device(): InputDevice {
    return (
      this.decided ??
      this.first ??
      (this.coarsePointer ? InputDevice.Touch : InputDevice.MouseKeyboard)
    );
  }

  /**
   * Ob die Touch-Bedienung gezeigt wird: bei grobem Hauptzeiger von Anfang an, sonst ab der
   * ersten Berührung. Ohne sie könnte ein Gerät mit Maus und Touchscreen per Finger nichts tun.
   */
  get touchLayout(): boolean {
    return this.coarsePointer || this.touchSeen;
  }
}

/**
 * Meldet dem Tracker jede Taste und jeden Zeiger, von Anfang an und vor allen anderen
 * Zuhörern. So zählt auch der Klick oder Fingertipp auf die Seitenwahl als erste Eingabe.
 */
export function watchFirstInput(tracker: DeviceTracker, target: Window): void {
  target.addEventListener(
    'pointerdown',
    (event) => {
      tracker.note(event.pointerType === 'touch' ? InputDevice.Touch : InputDevice.MouseKeyboard);
    },
    { capture: true, passive: true },
  );
  target.addEventListener('keydown', () => tracker.note(InputDevice.MouseKeyboard), {
    capture: true,
    passive: true,
  });
}

/** Ob der Hauptzeiger des Geräts grob ist (Finger statt Maus). */
export function hasCoarsePointer(target: Window): boolean {
  try {
    return target.matchMedia('(pointer: coarse)').matches;
  } catch {
    return false;
  }
}
