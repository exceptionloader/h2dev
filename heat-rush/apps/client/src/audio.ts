import { SoundKind } from '@heatrush/protocol';
import {
  DEFAULT_VOLUMES,
  LoopMixer,
  isLoopKind,
  sanitizeVolumes,
  type LoopVoice,
  type Volumes,
} from './audio-model';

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
  // Seit M5: Motor und Sirene kommen höchstens zweimal pro Sekunde und Quelle, deshalb lang
  // genug, um die Lücke zu füllen. Aufprall dumpf und kurz, Reifen hoch und kratzig.
  [SoundKind.Engine]: { wave: 'sawtooth', from: 48, to: 44, ms: 480, level: 0.3 },
  [SoundKind.Siren]: { wave: 'triangle', from: 660, to: 980, ms: 480, level: 0.4 },
  [SoundKind.Crash]: { wave: 'square', from: 140, to: 32, ms: 260, level: 0.7 },
  [SoundKind.Tires]: { wave: 'sawtooth', from: 1800, to: 1500, ms: 300, level: 0.25 },
});

/** Klang einer Schleife (Dauergeräusch). Die Sirene heult zwischen from und to. */
interface LoopTone {
  readonly wave: OscillatorType;
  readonly from: number;
  readonly to: number;
  /** Heulen pro Sekunde (0: gleichbleibender Ton). */
  readonly wobble: number;
  readonly level: number;
}

// Schleifen für Motor, Sirene, Hubschrauber und Alarm: Platzhalter aus dem Oszillator wie die
// Töne oben, mit demselben offenen Punkt (echte Töne vom Auftraggeber).
const LOOP_TONES: Readonly<Partial<Record<SoundKind, LoopTone>>> = Object.freeze({
  [SoundKind.Engine]: { wave: 'sawtooth', from: 52, to: 52, wobble: 0, level: 0.22 },
  [SoundKind.Siren]: { wave: 'triangle', from: 660, to: 980, wobble: 0.5, level: 0.3 },
  [SoundKind.Helicopter]: { wave: 'sawtooth', from: 64, to: 70, wobble: 11, level: 0.35 },
  [SoundKind.Alarm]: { wave: 'square', from: 940, to: 760, wobble: 2, level: 0.25 },
});

/** Klick des Abzugs bei leerem Magazin: kurz, hoch, trocken. */
const CLICK: Tone = { wave: 'square', from: 2400, to: 1800, ms: 25, level: 0.35 };

/** Mehr Töne klingen nicht gleichzeitig: Ein Feuergefecht soll den Browser nicht überlasten. */
const MAX_VOICES = 12;
const MASTER_LEVEL = 0.5;
const ATTACK_S = 0.004;
/** Zeitkonstante, mit der eine Schleife Lautstärke und Richtung nachführt (Sekunden). */
const LOOP_GLIDE_S = 0.12;
/** Ausblenden einer verstummten Schleife (Sekunden). */
const LOOP_FADE_S = 0.35;

/** Klingende Knoten einer Schleife. */
interface LoopNodes {
  oscillator: OscillatorNode;
  lfo: OscillatorNode | null;
  envelope: GainNode;
  panner: StereoPannerNode | null;
}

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
  /** Kanäle nach Prompt 6a. Musik und Stimmen haben noch keine Quelle (Auftraggeber). */
  private channels: Record<keyof Volumes, GainNode> | null = null;
  private volumes: Volumes = DEFAULT_VOLUMES;
  private voices = 0;
  private failed = false;
  private readonly mixer = new LoopMixer();
  private readonly loopNodes = new Map<number, LoopNodes>();
  /** Klicks bei leerem Magazin (Entwickler-Schnittstelle). */
  dryClicks = 0;

  /** Zähler für die Entwickler-Schnittstelle (Browser-Test): angeforderte Töne nach Art. */
  readonly counts: Record<SoundKind, number> = {
    [SoundKind.Step]: 0,
    [SoundKind.Shot]: 0,
    [SoundKind.Taser]: 0,
    [SoundKind.Door]: 0,
    [SoundKind.Hide]: 0,
    [SoundKind.Alarm]: 0,
    [SoundKind.Helicopter]: 0,
    [SoundKind.Engine]: 0,
    [SoundKind.Siren]: 0,
    [SoundKind.Crash]: 0,
    [SoundKind.Tires]: 0,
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
        const channel = (level: number): GainNode => {
          const node = this.context!.createGain();
          node.gain.value = level;
          node.connect(this.master!);
          return node;
        };
        this.channels = {
          music: channel(this.volumes.music),
          effects: channel(this.volumes.effects),
          voices: channel(this.volumes.voices),
        };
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
    this.tone(TONES[kind], pan, gain);
  }

  /** Abzug bei leerem Magazin (eigene Eingabe, vorhergesagt wie der eigene Schuss). */
  click(): void {
    this.dryClicks++;
    this.tone(CLICK, 0, 1);
  }

  /** Lautstärken der Kanäle Musik, Effekte und Stimmen (Einstellungen). */
  setVolumes(volumes: Volumes): void {
    this.volumes = sanitizeVolumes(volumes);
    const channels = this.channels;
    if (!channels) return;
    for (const name of ['music', 'effects', 'voices'] as const) {
      channels[name].gain.value = this.volumes[name];
    }
  }

  /**
   * Sound-Ereignis des Servers. Dauergeräusche (Motor, Sirene, Hubschrauber, Alarm) halten eine
   * Schleife am Leben, alle anderen klingen einmal.
   */
  heard(kind: SoundKind, sector: number, pan: number, gain: number, nowMs: number): void {
    if (!isLoopKind(kind)) {
      this.play(kind, pan, gain);
      return;
    }
    if (Object.hasOwn(this.counts, kind)) this.counts[kind]++;
    const voice = this.mixer.heard(kind, sector, pan, gain, nowMs);
    if (voice) this.syncLoop(voice);
  }

  /** Dauergeräusch einer Quelle, die der Snapshot zeigt (Fahrzeug unter seinem Handle). */
  seen(key: string, kind: SoundKind, pan: number, gain: number, nowMs: number): void {
    const voice = this.mixer.seen(key, kind, pan, gain, nowMs);
    if (voice) this.syncLoop(voice);
  }

  /** Einmal pro Bild: Schleifen ohne Meldung seit einer Sekunde blenden aus. */
  update(nowMs: number): void {
    for (const voice of this.mixer.expire(nowMs)) this.stopLoop(voice.id);
  }

  /** Alles verstummt (neue Verbindung). */
  silence(): void {
    for (const voice of this.mixer.clear()) this.stopLoop(voice.id);
  }

  /** Klingende Schleifen (Entwickler-Schnittstelle). */
  get loops(): number {
    return this.mixer.size;
  }

  private syncLoop(voice: LoopVoice): void {
    // Verdrängte Schleifen (mehr als MAX_LOOPS) haben keine Buchführung mehr: Knoten aufräumen.
    const alive = new Set(this.mixer.list().map((entry) => entry.id));
    for (const id of this.loopNodes.keys()) if (!alive.has(id)) this.stopLoop(id);
    const context = this.context;
    const effects = this.channels?.effects;
    const tone = LOOP_TONES[voice.kind];
    if (!context || !effects || !tone || context.state !== 'running') return;
    try {
      const now = context.currentTime;
      let nodes = this.loopNodes.get(voice.id);
      if (!nodes) {
        const oscillator = context.createOscillator();
        oscillator.type = tone.wave;
        oscillator.frequency.value = (tone.from + tone.to) / 2;
        let lfo: OscillatorNode | null = null;
        if (tone.wobble > 0) {
          // Heulen: ein langsamer Oszillator verschiebt die Tonhöhe um die Mitte.
          lfo = context.createOscillator();
          lfo.frequency.value = tone.wobble;
          const depth = context.createGain();
          depth.gain.value = (tone.to - tone.from) / 2;
          lfo.connect(depth);
          depth.connect(oscillator.frequency);
          lfo.start(now);
        }
        const envelope = context.createGain();
        envelope.gain.setValueAtTime(0, now);
        oscillator.connect(envelope);
        let panner: StereoPannerNode | null = null;
        if (typeof context.createStereoPanner === 'function') {
          panner = context.createStereoPanner();
          envelope.connect(panner);
          panner.connect(effects);
        } else {
          envelope.connect(effects);
        }
        oscillator.start(now);
        nodes = { oscillator, lfo, envelope, panner };
        this.loopNodes.set(voice.id, nodes);
      }
      nodes.envelope.gain.setTargetAtTime(voice.gain * tone.level, now, LOOP_GLIDE_S);
      nodes.panner?.pan.setTargetAtTime(voice.pan, now, LOOP_GLIDE_S);
    } catch {
      // Eine Schleife, die nicht klingt, hält das Spiel nicht an.
    }
  }

  private stopLoop(id: number): void {
    const nodes = this.loopNodes.get(id);
    if (!nodes) return;
    this.loopNodes.delete(id);
    const context = this.context;
    try {
      const now = context?.currentTime ?? 0;
      nodes.envelope.gain.cancelScheduledValues(now);
      nodes.envelope.gain.setTargetAtTime(0, now, LOOP_FADE_S / 3);
      nodes.oscillator.stop(now + LOOP_FADE_S);
      nodes.lfo?.stop(now + LOOP_FADE_S);
      nodes.oscillator.onended = () => {
        nodes.envelope.disconnect();
        nodes.panner?.disconnect();
      };
    } catch {
      // Schon gestoppt.
    }
  }

  private tone(tone: Tone, pan: number, gain: number): void {
    const context = this.context;
    const master = this.channels?.effects;
    if (!context || !master || context.state !== 'running') return;
    if (!(gain > 0.01) || this.voices >= MAX_VOICES) return;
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
