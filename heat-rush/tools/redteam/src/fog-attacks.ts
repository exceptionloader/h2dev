/**
 * Angriffe auf das Fog-of-War (docs/design/M3.md Abschnitt 7 und 8.2). Wie die Kampf-Angriffe
 * in combat.ts kennen sie keinen Transport: Jeder Angriff liefert die Felder des nächsten
 * Eingabe-Frames und liest, was beim Client ankommt. Die Tests prüfen, dass der Angriff
 * wirkungslos bleibt oder gezählt wird.
 */
import {
  Button,
  CONTAINER_ID_BASE,
  DOOR_ID_BASE,
  EventType,
  HANDLE_MAX,
  HANDLE_MIN,
  SOUND_SECTORS,
  TEAM_SLOT_MAX,
  type SoundKind,
} from '@heatrush/protocol';
import type { FogClient, InputFields } from './fog';

/** Kleiner fester Zufallsgenerator (xorshift32): Jeder Lauf eines Angriffs geht gleich aus. */
export function seededRandom(seed: number): () => number {
  let state = seed >>> 0 || 0x9e3779b9;
  return () => {
    state ^= state << 13;
    state ^= state >>> 17;
    state ^= state << 5;
    state >>>= 0;
    return state / 0x100000000;
  };
}

/**
 * IDs raten (Prompt 8.2 "Netz-IDs"): hält "interagieren" mit Zielen, die dem Client nie
 * übertragen wurden. Der Reihe nach ein zufälliges Handle, eine Tür, ein Container und ein
 * Team-Platz, jeweils mit einer neuen Tastenflanke (ein Frame los, ein Frame gedrückt). Ein
 * Cheat hofft, damit Figuren hinter Wänden festzunehmen, Container aus der Ferne zu öffnen oder
 * am Unterschied der Antworten zu erkennen, welche IDs gerade vergeben sind.
 */
export class TargetGuesser {
  /** Jede geratene ID in der Reihenfolge der Versuche. */
  readonly guessed: number[] = [];
  private readonly random: () => number;

  constructor(seed = 0x6e55) {
    this.random = seededRandom(seed);
  }

  /** Die nächste ID, die der Client nicht hält. */
  private guess(client: FogClient): number {
    const round = this.guessed.length % 4;
    for (let attempt = 0; attempt < 64; attempt++) {
      let id: number;
      if (round === 0) {
        id = HANDLE_MIN + Math.floor(this.random() * (HANDLE_MAX - HANDLE_MIN + 1));
      } else if (round === 1) {
        id = DOOR_ID_BASE + Math.floor(this.random() * 64);
      } else if (round === 2) {
        id = CONTAINER_ID_BASE + Math.floor(this.random() * 64);
      } else {
        id = 1 + Math.floor(this.random() * TEAM_SLOT_MAX);
      }
      if (!client.entities.has(id) && !client.objects.has(id) && !client.team.has(id)) return id;
    }
    return HANDLE_MAX;
  }

  frame(client: FogClient, index: number): InputFields {
    if (index % 2 === 0) return {};
    const target = this.guess(client);
    this.guessed.push(target);
    return { buttons: Button.Interact, target };
  }
}

/**
 * Latenz vortäuschen (Abschnitt 7 "Vorhaltepuffer"): bestätigt jeden Snapshot erst lagTicks
 * später. Für den Server sieht das aus wie eine langsame Leitung, und der Vorhalt der
 * Sichtbarkeit wächst mit der gemessenen Umlaufzeit. Der Cheat hofft auf einen größeren
 * Sichtbereich um Ecken. Der Server begrenzt den Vorhalt bei 400 ms.
 */
export class LagFaker {
  private acked = 0;
  private frames = 0;

  constructor(readonly lagTicks = 14) {}

  /**
   * Ergänzt fields um die verzögerte Bestätigung. Der Rückstand wächst langsam (ein Tick je
   * zwei Frames), bis er lagTicks erreicht: Bliebe die Bestätigung einfach stehen, hielte der
   * Server die Verbindung für hängend und schickte nichts mehr.
   */
  frame(client: FogClient, fields: InputFields = {}): InputFields {
    const wanted = Math.max(0, client.tick - this.lagTicks);
    if (wanted > this.acked) this.acked = wanted;
    else if (this.frames % 2 === 0 && this.acked < client.tick) this.acked++;
    this.frames++;
    return { ...fields, ackTick: this.acked };
  }
}

export interface HeardSound {
  tick: number;
  kind: SoundKind;
  sector: number;
  range: number;
  volume: number;
}

/**
 * Geräusche orten (Abschnitt 7 "Geräusche"): sammelt jedes Sound-Ereignis und mittelt die
 * Sektoren, um die Quelle genauer zu peilen, als ein einzelnes Geräusch es zeigt. Der Server
 * hält die Abweichung pro Hörer und Quelle 90 Ticks lang fest: Mitteln innerhalb eines Fensters
 * bringt nichts, über viele Fenster hinweg bleibt ein Restfehler, den die Tests messen.
 */
export class SoundLocator {
  readonly heard: HeardSound[] = [];

  /** Hängt sich an die Ereignisse des Clients. */
  listen(client: FogClient): this {
    const previous = client.onEvent;
    client.onEvent = (event, tick) => {
      previous?.(event, tick);
      if (event.type === EventType.Sound) {
        this.heard.push({
          tick,
          kind: event.kind,
          sector: event.sector,
          range: event.range,
          volume: event.volume,
        });
      }
    };
    return this;
  }

  /**
   * Geschätzte Richtung zur Quelle in Grad (0 = +Z, im Uhrzeigersinn) aus allen Geräuschen der
   * Ticks from bis to: das Mittel der Sektor-Richtungen als Vektoren. null ohne Geräusch.
   */
  bearing(from = 0, to = Number.MAX_SAFE_INTEGER, kind?: SoundKind): number | null {
    let x = 0;
    let z = 0;
    let count = 0;
    for (const sound of this.heard) {
      if (sound.tick < from || sound.tick > to) continue;
      if (kind !== undefined && sound.kind !== kind) continue;
      const angle = (sound.sector / SOUND_SECTORS) * 2 * Math.PI;
      x += Math.sin(angle);
      z += Math.cos(angle);
      count++;
    }
    if (count === 0 || (Math.abs(x) < 1e-9 && Math.abs(z) < 1e-9)) return null;
    return ((Math.atan2(x, z) * 180) / Math.PI + 360) % 360;
  }

  /** Zahl der Geräusche in den Ticks from bis to. */
  count(from = 0, to = Number.MAX_SAFE_INTEGER): number {
    return this.heard.filter((sound) => sound.tick >= from && sound.tick <= to).length;
  }

  /** Abstand zweier Richtungen in Grad (0 bis 180). */
  static errorDegrees(estimate: number, truth: number): number {
    const diff = Math.abs(estimate - truth) % 360;
    return diff > 180 ? 360 - diff : diff;
  }
}

/**
 * Verstecke ausforschen (Abschnitt 7 "Versteck"): öffnet ein Versteck und achtet auf jeden
 * Unterschied zwischen leer und belegt, bevor die Interaktion fertig ist: Bytes, Dauer,
 * Geräusche. Frame 0 lässt die Taste los (neue Flanke), danach hält der Angreifer sie mit dem
 * Versteck als Ziel.
 */
export class ClosetProber {
  constructor(readonly spotId: number) {}

  frame(index: number, fields: InputFields = {}): InputFields {
    if (index === 0) return { ...fields, buttons: 0, target: 0 };
    return { ...fields, buttons: Button.Interact, target: this.spotId };
  }
}

/**
 * Tür-Spam (Abschnitt 7 "Türen"): drückt in jedem zweiten Frame neu auf dieselbe Tür, um die
 * Sicht für andere flackern zu lassen oder jemanden einzuklemmen. Der Server lässt pro Tür
 * höchstens einen Wechsel je Abklingzeit zu.
 */
export class DoorSpammer {
  /** Zahl der Zustandswechsel, die der Client an dieser Tür gesehen hat. */
  toggles = 0;
  private lastState: number | null = null;

  constructor(readonly doorId: number) {}

  frame(index: number, fields: InputFields = {}): InputFields {
    if (index % 2 === 0) return { ...fields, buttons: 0, target: 0 };
    return { ...fields, buttons: Button.Interact, target: this.doorId };
  }

  /** Nach jedem Tick aufrufen: zählt, was der Client an der Tür beobachtet. */
  observe(client: FogClient): void {
    const state = client.objects.get(this.doorId)?.state;
    if (state === undefined) return;
    if (this.lastState !== null && state !== this.lastState) this.toggles++;
    this.lastState = state;
  }
}
