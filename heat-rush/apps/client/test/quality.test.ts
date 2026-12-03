import { describe, expect, it } from 'vitest';
import {
  PIP_FRAME_MS,
  QUALITY_PROFILES,
  QualityController,
  THERMAL_RECOVER_MS,
  ThermalState,
  autoQuality,
  isQualityChoice,
} from '../src/quality';

describe('Qualitätsprofile', () => {
  it('halten die Obergrenzen aus Kapitel 10 und Entwurf 6 ein', () => {
    for (const profile of Object.values(QUALITY_PROFILES)) {
      expect(profile.fullFigures).toBeLessThanOrEqual(24);
      expect(profile.rainDrops).toBeLessThanOrEqual(2000);
      expect(profile.renderScale).toBeGreaterThan(0);
      expect(profile.renderScale).toBeLessThanOrEqual(1);
    }
    // Jede Stufe darüber zeichnet mindestens so viel wie die darunter.
    expect(QUALITY_PROFILES.low.lodScale).toBeLessThan(QUALITY_PROFILES.medium.lodScale);
    expect(QUALITY_PROFILES.medium.lodScale).toBeLessThanOrEqual(QUALITY_PROFILES.high.lodScale);
    expect(QUALITY_PROFILES.low.shadows).toBe(false);
  });

  it('wählt automatisch nach Gerät und nimmt nur bekannte Werte an', () => {
    expect(autoQuality(true)).toBe('low');
    expect(autoQuality(false)).toBe('medium');
    expect(isQualityChoice('auto')).toBe(true);
    expect(isQualityChoice('ultra')).toBe(false);
    expect(isQualityChoice(2)).toBe(false);
    const quality = new QualityController('high', true);
    quality.setChoice('ultra' as never);
    expect(quality.profile.name).toBe('high');
  });
});

describe('Profilwechsel bei Hitze', () => {
  it('schaltet ab SERIOUS eine Stufe tiefer, bei CRITICAL zwei, nie unter niedrig', () => {
    const quality = new QualityController('high', false);
    quality.setThermal(ThermalState.Fair, 0);
    expect(quality.profile.name).toBe('high');
    expect(quality.reduced).toBe(false);
    quality.setThermal(ThermalState.Serious, 1000);
    expect(quality.profile.name).toBe('medium');
    expect(quality.reduced).toBe(true);
    quality.setThermal(ThermalState.Critical, 2000);
    expect(quality.profile.name).toBe('low');

    const low = new QualityController('low', true);
    low.setThermal(ThermalState.Critical, 0);
    expect(low.profile.name).toBe('low');
    // Schon unten: kein Hinweis, weil nichts gesenkt werden konnte.
    expect(low.reduced).toBe(false);
  });

  it('kehrt erst nach einer Minute unter SERIOUS zurück', () => {
    const quality = new QualityController('medium', false);
    quality.setThermal(ThermalState.Serious, 0);
    expect(quality.profile.name).toBe('low');
    quality.setThermal(ThermalState.Fair, 10_000);
    quality.update(10_000 + THERMAL_RECOVER_MS - 1);
    expect(quality.profile.name).toBe('low');
    quality.update(10_000 + THERMAL_RECOVER_MS);
    expect(quality.profile.name).toBe('medium');
  });

  it('beginnt die Wartezeit neu, wenn das Gerät wieder heiß wird', () => {
    const quality = new QualityController('high', false);
    quality.setThermal(ThermalState.Critical, 0);
    quality.setThermal(ThermalState.Nominal, 1000);
    quality.setThermal(ThermalState.Serious, 30_000);
    // Noch nicht abgekühlt: Die zwei Stufen aus CRITICAL bleiben.
    expect(quality.profile.name).toBe('low');
    quality.setThermal(ThermalState.Nominal, 40_000);
    quality.update(1000 + THERMAL_RECOVER_MS);
    expect(quality.profile.name).toBe('low');
    quality.update(40_000 + THERMAL_RECOVER_MS);
    expect(quality.profile.name).toBe('high');
  });

  it('ignoriert unbekannte Meldungen und merkt sich die höchste Stufe', () => {
    const quality = new QualityController('auto', false);
    quality.setThermal(7, 0);
    quality.setThermal('SERIOUS', 0);
    quality.setThermal(-1, 0);
    expect(quality.profile.name).toBe('medium');
    expect(quality.thermalMax).toBe(ThermalState.Nominal);
    quality.setThermal(ThermalState.Serious, 0);
    quality.setThermal(ThermalState.Fair, 10);
    expect(quality.thermalMax).toBe(ThermalState.Serious);
  });

  it('wechselt bei Bild-in-Bild auf 10 Bilder pro Sekunde, ohne das Profil zu ändern', () => {
    const quality = new QualityController('medium', false);
    expect(quality.frameIntervalMs).toBe(0);
    quality.setPictureInPicture(true);
    expect(quality.frameIntervalMs).toBe(PIP_FRAME_MS);
    expect(1000 / quality.frameIntervalMs).toBe(10);
    expect(quality.profile.name).toBe('medium');
    quality.setPictureInPicture(false);
    expect(quality.frameIntervalMs).toBe(0);
  });
});
