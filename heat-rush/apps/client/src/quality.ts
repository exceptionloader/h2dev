/*
 * Qualitätsstufen der Darstellung (docs/design/M5.md 6, Prompt Kapitel 10). Ein Profil ändert nur,
 * was dieser Client zeichnet: Auflösung, Deko-Sichtweite, Schatten, Regen und die Zahl voller
 * Figuren. Was der Server schickt, hängt nie davon ab, und die Sichtweite des Servers ändert nie
 * ein Profil. Ein Spieler mit „niedrig“ sieht also nichts, was ein anderer nicht auch sähe.
 */

export const QUALITY_NAMES = ['low', 'medium', 'high'] as const;
export type QualityName = (typeof QUALITY_NAMES)[number];
/** Wahl in den Einstellungen: automatisch nach Gerät oder fest. */
export type QualityChoice = 'auto' | QualityName;
export const QUALITY_CHOICES: readonly QualityChoice[] = ['auto', ...QUALITY_NAMES];

export interface QualityProfile {
  readonly name: QualityName;
  /** Anteil der Geräteauflösung, in der gezeichnet wird (1 = volle Auflösung). */
  readonly renderScale: number;
  /** Faktor auf die Reichweiten der Darstellungsstufen (Deko-Sichtweite, RENDER_LOD_RANGES). */
  readonly lodScale: number;
  readonly shadows: boolean;
  /** Höchstzahl der Regentropfen (Entwurf 6: höchstens 2.000). */
  readonly rainDrops: number;
  /** Höchstzahl voll animierter Figuren, Spieler zuerst (Kapitel 10: höchstens 24). */
  readonly fullFigures: number;
  /** Höchstzahl gezeichneter vereinfachter Figuren (Passanten und ferne Spieler). */
  readonly crowd: number;
}

export const QUALITY_PROFILES: Readonly<Record<QualityName, QualityProfile>> = Object.freeze({
  low: Object.freeze({
    name: 'low',
    renderScale: 0.7,
    lodScale: 0.6,
    shadows: false,
    rainDrops: 400,
    fullFigures: 12,
    crowd: 120,
  }),
  medium: Object.freeze({
    name: 'medium',
    renderScale: 0.85,
    lodScale: 0.85,
    shadows: false,
    rainDrops: 1000,
    fullFigures: 24,
    crowd: 200,
  }),
  high: Object.freeze({
    name: 'high',
    renderScale: 1,
    lodScale: 1,
    shadows: true,
    rainDrops: 2000,
    fullFigures: 24,
    crowd: 280,
  }),
});

export function isQualityChoice(value: unknown): value is QualityChoice {
  return typeof value === 'string' && (QUALITY_CHOICES as readonly string[]).includes(value);
}

/**
 * Hitze-Stufen aus Discords THERMAL_STATE_UPDATE (0 NOMINAL, 1 FAIR, 2 SERIOUS, 3 CRITICAL).
 * Andere Werte gelten als unbekannt und ändern nichts.
 */
export const ThermalState = { Nominal: 0, Fair: 1, Serious: 2, Critical: 3 } as const;
export type ThermalState = (typeof ThermalState)[keyof typeof ThermalState];

export function isThermalState(value: unknown): value is ThermalState {
  return value === 0 || value === 1 || value === 2 || value === 3;
}

/**
 * So lange muss die Hitze unter SERIOUS bleiben, bevor die gewählte Stufe zurückkommt. Sonst
 * springt das Profil hin und her, sobald das Gerät nach dem Herunterschalten kurz abkühlt.
 */
export const THERMAL_RECOVER_MS = 60_000;
/** Im Bild-in-Bild-Fenster zeichnet der Client höchstens 10 Bilder pro Sekunde (Entwurf 6). */
export const PIP_FRAME_MS = 100;

/** Startstufe ohne eigene Wahl: Handy und Tablet niedrig, sonst mittel (Referenz-Geräte, 10.2). */
export function autoQuality(mobile: boolean): QualityName {
  return mobile ? 'low' : 'medium';
}

function stepDown(name: QualityName, steps: number): QualityName {
  const index = Math.max(0, QUALITY_NAMES.indexOf(name) - Math.max(0, steps));
  return QUALITY_NAMES[index] ?? 'low';
}

/**
 * Wählt das Profil: eigene Wahl oder Automatik, dann der Hitzeschutz. Ab SERIOUS eine Stufe
 * tiefer, bei CRITICAL zwei (nie unter „niedrig“). Die Figur bleibt dabei im Spiel, nur die
 * Darstellung wird sparsamer. Zurück geht es erst nach THERMAL_RECOVER_MS ohne SERIOUS.
 */
export class QualityController {
  private steps = 0;
  private coolSinceMs: number | null = null;
  private pip = false;
  /** Höchste gemeldete Hitze-Stufe seit dem Start (Messlauf, Entwurf 1.3). */
  thermalMax: ThermalState = ThermalState.Nominal;

  constructor(
    private choice: QualityChoice,
    private readonly mobile: boolean,
  ) {}

  /** Neue Wahl aus den Einstellungen. */
  setChoice(choice: QualityChoice): void {
    if (isQualityChoice(choice)) this.choice = choice;
  }

  /** Meldung THERMAL_STATE_UPDATE. Unbekannte Werte werden ignoriert. */
  setThermal(state: unknown, nowMs: number): void {
    if (!isThermalState(state)) return;
    if (state > this.thermalMax) this.thermalMax = state;
    const wanted = Math.max(0, state - ThermalState.Fair);
    if (wanted > 0) {
      // Heiß: nie zurück auf eine höhere Stufe, solange SERIOUS oder mehr gemeldet wird.
      this.steps = Math.max(this.steps, wanted);
      this.coolSinceMs = null;
      return;
    }
    // Abgekühlt: Die Wartezeit läuft ab der ersten Meldung unter SERIOUS.
    if (this.steps > 0) this.coolSinceMs ??= nowMs;
  }

  /** Einmal pro Frame: Hebt das Herunterschalten auf, wenn das Gerät lange genug kühl war. */
  update(nowMs: number): void {
    if (this.coolSinceMs === null || this.steps === 0) return;
    if (nowMs - this.coolSinceMs < THERMAL_RECOVER_MS) return;
    this.steps = 0;
    this.coolSinceMs = null;
  }

  /** ACTIVITY_LAYOUT_MODE_UPDATE: true im Bild-in-Bild-Fenster (PIP). */
  setPictureInPicture(on: boolean): void {
    this.pip = on;
  }

  /** Gewählte Stufe ohne Hitzeschutz. */
  get base(): QualityName {
    return this.choice === 'auto' ? autoQuality(this.mobile) : this.choice;
  }

  get profile(): QualityProfile {
    return QUALITY_PROFILES[stepDown(this.base, this.steps)];
  }

  /** true: Der Hitzeschutz hat die Stufe gesenkt (Hinweis „Grafik reduziert“). */
  get reduced(): boolean {
    return this.profile.name !== this.base;
  }

  /** Kürzester Abstand zweier Bilder in ms. 0: so oft der Browser will. */
  get frameIntervalMs(): number {
    return this.pip ? PIP_FRAME_MS : 0;
  }

  get pictureInPicture(): boolean {
    return this.pip;
  }
}
