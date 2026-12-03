import { SoundKind } from '@heatrush/protocol';

/** Form eines Platzhalter-Tons: ein Oszillator, dessen Tonhöhe und Lautstärke abfallen. */
interface Tone {
  readonly wave: OscillatorType;
  /** Tonhöhe am Anfang und am Ende in Hertz. */
  readonly from: number;
  readonly to: number;
  readonly ms: number;
  /** Lautstärke bei voller Stärke, 0 bis 1. */
  readonly level: number;
}

// TODO(HR): Platzhalter-Töne aus dem Oszillator. Echte Geräusche (Schritte, Schüsse, Türen)
// liefert der Auftraggeber, siehe docs/OFFEN.md. Jede Art klingt deutlich anders, damit man sie
// auch ohne den Ring unterscheidet.
const TONES: Readonly<Record<SoundKind, Tone>> = Object.freeze({
  [SoundKind.Step]: { wave: 'sine', from: 95, to: 55, ms: 70, level: 0.5 },
  [SoundKind.Shot]: { wave: 'square', from: 220, to: 50, ms: 140, level: 0.6 },
  [SoundKind.Taser]: { wave: 'sawtooth', from: 1250, to: 900, ms: 240, level: 0.35 },
  [SoundKind.Door]: { wave: 'triangle', from: 260, to: 170, ms: 110, level: 0.5 },
  [SoundKind.Hide]: { wave: 'sine', from: 340, to: 210, ms: 170, level: 0.4 },
  // Seit M4: Alarm hoch und hart, der Hubschrauber tief und schnarrend. Der Server schickt
  // beide höchstens einmal pro Sekunde, der Ton ist deshalb länger.
  [SoundKind.Alarm]: { wave: 'square', from: 940, to: 700, ms: 380, level: 0.4 },
  [SoundKind.Helicopter]: { wave: 'sawtooth', from: 72, to: 58, ms: 420, level: 0.45 },
});

/** Mehr Töne klingen nicht gleichzeitig: Ein Feuergefecht soll den Browser nicht überlasten. */
const MAX_VOICES = 12;
const MASTER_LEVEL = 0.5;
const ATTACK_S = 0.004;

type AudioContextClass = typeof AudioContext;

function contextClass(target: Window): AudioContextClass | undefined {
  const scope = target as unknown as {
    AudioContext?: AudioContextClass;
    webkitAudioContext?: AudioContextClass;
  };
  return scope.AudioContext ?? scope.webkitAudioContext;
}

/**
 * Tonausgabe über WebAudio, ohne Dateien (im Discord-iframe wird nichts nachgeladen). Sie spielt
 * nur ab, was der Rest des Clients ihr nennt: ein Geräusch des Servers aus seinem Sektor oder
 * den Ton einer Figur, die dieser Client ohnehin sieht. Eine Richtung, die genauer wäre als der
 * gemeldete Sektor, entsteht hier nicht (links-rechts aus der Sektormitte).
 */
export class AudioOut {
  private context: AudioContext | null = null;
  private master: GainNode | null = null;
  private voices = 0;
  private failed = false;

  /** Zähler für die Entwickler-Schnittstelle (Browser-Test): angeforderte Töne nach Art. */
  readonly counts: Record<SoundKind, number> = {
    [SoundKind.Step]: 0,
    [SoundKind.Shot]: 0,
    [SoundKind.Taser]: 0,
    [SoundKind.Door]: 0,
    [SoundKind.Hide]: 0,
    [SoundKind.Alarm]: 0,
    [SoundKind.Helicopter]: 0,
  };

  constructor(private readonly target: Window) {
    // Browser lassen Ton erst nach einer Eingabe des Nutzers zu.
    const unlock = (): void => this.unlock();
    target.addEventListener('pointerdown', unlock, { passive: true });
    target.addEventListener('keydown', unlock, { passive: true });
  }

  private unlock(): void {
    if (this.failed) return;
    try {
      if (!this.context) {
        const Context = contextClass(this.target);
        if (!Context) {
          this.failed = true;
          return;
        }
        this.context = new Context();
        this.master = this.context.createGain();
        this.master.gain.value = MASTER_LEVEL;
        this.master.connect(this.context.destination);
      }
      if (this.context.state === 'suspended') void this.context.resume().catch(() => undefined);
    } catch {
      // Ohne Tonausgabe (gesperrt, kein Gerät) läuft das Spiel stumm weiter.
      this.failed = true;
    }
  }

  /**
   * Spielt einen Ton.
   *
   * @param pan −1 ganz links bis 1 ganz rechts
   * @param gain 0 bis 1
   */
  play(kind: SoundKind, pan: number, gain: number): void {
    if (!Object.hasOwn(TONES, kind)) return;
    this.counts[kind]++;
    const context = this.context;
    const master = this.master;
    if (!context || !master || context.state !== 'running') return;
    if (!(gain > 0.01) || this.voices >= MAX_VOICES) return;
    const tone = TONES[kind];
    try {
      const now = context.currentTime;
      const end = now + tone.ms / 1000;
      const oscillator = context.createOscillator();
      oscillator.type = tone.wave;
      oscillator.frequency.setValueAtTime(tone.from, now);
      oscillator.frequency.exponentialRampToValueAtTime(tone.to, end);
      const envelope = context.createGain();
      const peak = Math.min(1, gain) * tone.level;
      envelope.gain.setValueAtTime(0, now);
      envelope.gain.linearRampToValueAtTime(peak, now + ATTACK_S);
      envelope.gain.exponentialRampToValueAtTime(0.001, end);
      oscillator.connect(envelope);
      let output: AudioNode = envelope;
      // Ältere Browser kennen den Stereo-Knoten nicht. Dann klingt der Ton aus der Mitte.
      if (typeof context.createStereoPanner === 'function') {
        const panner = context.createStereoPanner();
        panner.pan.value = Math.max(-1, Math.min(1, Number.isFinite(pan) ? pan : 0));
        envelope.connect(panner);
        output = panner;
      }
      output.connect(master);
      this.voices++;
      oscillator.onended = () => {
        this.voices--;
        output.disconnect();
      };
      oscillator.start(now);
      oscillator.stop(end + 0.02);
    } catch {
      // Ein misslungener Ton ist kein Grund, das Spiel anzuhalten.
    }
  }
}
