/*
 * Himmel, Licht, Dunst und Regen (docs/design/M5.md 6). Alles folgt aus der Nachricht Env und
 * dem Tick, mit denselben Funktionen wie im Server (dayPhaseAt, nightQ8, rainQ8, viewRangeAt).
 * Der Server entscheidet die Sichtweite: Was er jenseits davon nicht schickt, kann kein
 * „Fullbright“ zeigen. Der Dunst hier verhindert nur, dass Figuren an der Grenze aufspringen.
 */
import type { DirectionalLight } from '@babylonjs/core/Lights/directionalLight';
import type { HemisphericLight } from '@babylonjs/core/Lights/hemisphericLight';
import { StandardMaterial } from '@babylonjs/core/Materials/standardMaterial';
import { Color3, Color4 } from '@babylonjs/core/Maths/math.color';
import { Vector3 } from '@babylonjs/core/Maths/math.vector';
import { CreateBox } from '@babylonjs/core/Meshes/Builders/boxBuilder';
import type { Mesh } from '@babylonjs/core/Meshes/mesh';
import { Scene } from '@babylonjs/core/scene';
// Babylon 9 hängt Thin Instances nur mit diesem Import an Mesh an. Ohne ihn sind die Methoden
// stille Platzhalter, und es erscheint nichts.
import '@babylonjs/core/Meshes/thinInstanceMesh';
import type { TextKey } from '@heatrush/content';
import { DAY_PHASE_UNITS, Weather } from '@heatrush/protocol';
import {
  DAY,
  HAZE_END,
  HAZE_START,
  dayPhaseAt,
  fogQ8,
  nightQ8,
  rainQ8,
  steadyEnv,
  viewRangeAt,
  type EnvState,
} from '@heatrush/sim';

/** Ohne Nachricht Env (alte Level, vor dem Welcome): klarer Mittag. */
export const DEFAULT_ENV: EnvState = steadyEnv(Weather.Clear, Math.floor(DAY.duskFrom / 2));

type Rgb = readonly [number, number, number];

const SKY_DAY: Rgb = [0.56, 0.69, 0.82];
const SKY_RAIN: Rgb = [0.42, 0.47, 0.52];
const SKY_FOG: Rgb = [0.7, 0.72, 0.74];
const SKY_DUSK: Rgb = [0.78, 0.5, 0.36];
const SKY_NIGHT: Rgb = [0.05, 0.06, 0.1];

/**
 * Wie weit die Stadt hinter der Übertragungsdistanz noch durch den Dunst scheint (Faktor auf
 * viewRangeAt). Gebäude verraten niemanden, sie sollen bei klarem Wetter bis zur Silhouette
 * sichtbar sein. Figuren und Fahrzeuge blenden dagegen bei HAZE_END aus (hazeAlpha).
 */
const GEOMETRY_HAZE = { clear: 4, rain: 2.5, fog: 1.4 } as const;

export interface SkyState {
  /** Tageszeit 0..65535 ab dem Morgen. */
  dayPhase: number;
  /** 0 Tag bis 1 Nacht, linear über Dämmerung und Morgen. */
  night: number;
  /** Anteile von Regen und Nebel 0..1 (über den Übergang gemischt). */
  rain: number;
  fog: number;
  /** Richtung des Sonnenlichts (von der Sonne zum Boden), Länge 1. */
  sun: { x: number; y: number; z: number };
  sunIntensity: number;
  ambientIntensity: number;
  /** Farbe von Himmel und Dunst. */
  color: Rgb;
  /** Übertragungsdistanz für beleuchtete Ziele (viewRangeAt) in Metern. */
  range: number;
  fogStart: number;
  fogEnd: number;
  /** Scheinwerfer und beleuchtete Zonen sind an (Dämmerung und Nacht). */
  lights: boolean;
}

function mix(a: Rgb, b: Rgb, t: number): Rgb {
  const u = Math.max(0, Math.min(1, t));
  return [a[0] + (b[0] - a[0]) * u, a[1] + (b[1] - a[1]) * u, a[2] + (b[2] - a[2]) * u];
}

/** Sonnenhöhe 0..π über den hellen Teil des Tages, darunter unter dem Horizont. */
function sunAngle(dayPhase: number): number {
  const phase = ((dayPhase % DAY_PHASE_UNITS) + DAY_PHASE_UNITS) % DAY_PHASE_UNITS;
  // Aufgang mitten im Morgen (vor Mitternacht der Phase), Untergang mit Beginn der Nacht.
  const rise = DAY.dawnFrom - DAY_PHASE_UNITS;
  const shifted = phase >= DAY.dawnFrom ? phase - DAY_PHASE_UNITS : phase;
  return (Math.PI * (shifted - rise)) / (DAY.nightFrom - rise);
}

/** Zustand des Himmels beim Tick tick. Rein, ohne Babylon: getestet in test/sky.test.ts. */
export function skyState(env: EnvState, tick: number): SkyState {
  const dayPhase = dayPhaseAt(env, tick);
  const night = nightQ8(dayPhase) / 256;
  const rain = rainQ8(env, tick) / 256;
  const fog = fogQ8(env, tick) / 256;
  const angle = sunAngle(dayPhase);
  const elevation = Math.sin(Math.max(0, Math.min(Math.PI, angle)));
  // Von Osten (+x) über Süden (-z) nach Westen.
  const dx = -Math.cos(angle);
  const dy = -Math.max(0.15, elevation);
  const dz = 0.45;
  const length = Math.hypot(dx, dy, dz);
  const weatherColor = mix(mix(SKY_DAY, SKY_RAIN, rain), SKY_FOG, fog);
  // Dämmerung färbt den Himmel, dann wird es dunkel.
  const duskGlow = night > 0 && night < 1 ? Math.sin(night * Math.PI) * 0.6 : 0;
  const color = mix(mix(weatherColor, SKY_DUSK, duskGlow * (1 - fog)), SKY_NIGHT, night);
  const range = viewRangeAt(env, tick, true);
  const haze =
    GEOMETRY_HAZE.clear * (1 - rain - fog) + GEOMETRY_HAZE.rain * rain + GEOMETRY_HAZE.fog * fog;
  const overcast = Math.max(rain, fog);
  return {
    dayPhase,
    night,
    rain,
    fog,
    sun: { x: dx / length, y: dy / length, z: dz / length },
    sunIntensity: (1 - night) * (0.6 - 0.32 * overcast) * Math.max(0.2, elevation) + 0.04,
    ambientIntensity: 0.28 + (1 - night) * (0.5 - 0.1 * overcast),
    color,
    range,
    fogStart: HAZE_START * range,
    fogEnd: Math.max(HAZE_END * range, range * haze),
    lights: night >= 0.25,
  };
}

/** Name der Tageszeit für die Anzeige (daytime.*). */
export function daytimeKey(dayPhase: number): TextKey {
  const phase = ((dayPhase % DAY_PHASE_UNITS) + DAY_PHASE_UNITS) % DAY_PHASE_UNITS;
  if (phase >= DAY.dawnFrom) return 'daytime.dawn';
  if (phase >= DAY.nightFrom) return 'daytime.night';
  if (phase >= DAY.duskFrom) return 'daytime.dusk';
  return 'daytime.day';
}

/** Uhrzeit der Spielwelt: Der Tag beginnt um 6 Uhr (Phase 0 ist der Morgen). */
export function clockOf(dayPhase: number): { hours: string; minutes: string } {
  const phase = ((dayPhase % DAY_PHASE_UNITS) + DAY_PHASE_UNITS) % DAY_PHASE_UNITS;
  const total = Math.floor((phase * 24 * 60) / DAY_PHASE_UNITS) + 6 * 60;
  const hours = Math.floor(total / 60) % 24;
  const minutes = total % 60;
  return { hours: String(hours).padStart(2, '0'), minutes: String(minutes).padStart(2, '0') };
}

/** Name des Wetters (weather.*). */
export function weatherKey(weather: number): TextKey {
  if (weather === Weather.Rain) return 'weather.rain';
  if (weather === Weather.Fog) return 'weather.fog';
  return 'weather.clear';
}

/** Würfel des Regens um die Kamera: halbe Kante waagerecht und Höhe in Metern. */
const RAIN_BOX = { half: 18, height: 24, speed: 14 } as const;

/**
 * Wendet den Himmel auf die Szene an: Farbe, Dunst, Sonne und Umgebungslicht, Regen als
 * Thin Instances um die Kamera (ein Draw Call, höchstens maxDrops).
 */
export class SkyView {
  private readonly rain: Mesh;
  private readonly matrices: Float32Array;
  private readonly offsets: Float32Array;
  private readonly capacity: number;
  private drops = 0;
  state: SkyState;

  constructor(
    private readonly scene: Scene,
    private readonly sky: HemisphericLight,
    private readonly sun: DirectionalLight,
    maxDrops = 2000,
  ) {
    this.capacity = Math.max(0, Math.min(2000, Math.floor(maxDrops)));
    const drop = CreateBox('rain', { width: 0.015, height: 0.55, depth: 0.015 }, scene);
    const material = new StandardMaterial('rain', scene);
    material.diffuseColor = Color3.Black();
    material.specularColor = Color3.Black();
    material.emissiveColor = new Color3(0.62, 0.7, 0.8);
    material.disableLighting = true;
    material.alpha = 0.35;
    drop.material = material;
    drop.isPickable = false;
    drop.doNotSyncBoundingInfo = true;
    drop.alwaysSelectAsActiveMesh = true;
    this.rain = drop;
    this.matrices = new Float32Array(this.capacity * 16);
    this.offsets = new Float32Array(this.capacity * 3);
    // Feste Streuung ohne Math.random: ein einfaches Gitter mit Versatz reicht fürs Auge.
    for (let i = 0; i < this.capacity; i++) {
      this.offsets[i * 3] = (((i * 7919) % 997) / 997) * 2 - 1;
      this.offsets[i * 3 + 1] = ((i * 104729) % 1009) / 1009;
      this.offsets[i * 3 + 2] = (((i * 15485863) % 991) / 991) * 2 - 1;
      const m = i * 16;
      this.matrices[m] = 1;
      this.matrices[m + 5] = 1;
      this.matrices[m + 10] = 1;
      this.matrices[m + 15] = 1;
    }
    drop.thinInstanceSetBuffer('matrix', this.matrices, 16, false);
    drop.thinInstanceCount = 0;
    drop.setEnabled(false);
    this.state = skyState(DEFAULT_ENV, 0);
  }

  /** Regentropfen, die gerade fallen (Zählwerk der Messszene). */
  get rainDrops(): number {
    return this.drops;
  }

  /**
   * Einmal pro Frame. maxDrops kommt aus dem Qualitätsprofil, eye ist die Kamera. nowMs treibt
   * nur das Fallen der Tropfen an, nicht die Spielzeit.
   */
  update(env: EnvState, tick: number, eye: Vector3, maxDrops: number, nowMs: number): SkyState {
    const state = skyState(env, tick);
    this.state = state;
    const [r, g, b] = state.color;
    this.scene.clearColor = new Color4(r, g, b, 1);
    this.scene.fogMode = Scene.FOGMODE_LINEAR;
    this.scene.fogColor = new Color3(r, g, b);
    this.scene.fogStart = state.fogStart;
    this.scene.fogEnd = state.fogEnd;
    this.sky.intensity = state.ambientIntensity;
    this.sky.diffuse = new Color3(0.9 + 0.1 * (1 - state.night), 0.92, 1);
    this.sun.direction = new Vector3(state.sun.x, state.sun.y, state.sun.z);
    this.sun.intensity = state.sunIntensity;
    this.updateRain(state.rain, eye, maxDrops, nowMs);
    return state;
  }

  private updateRain(share: number, eye: Vector3, maxDrops: number, nowMs: number): void {
    const count = Math.min(this.capacity, Math.max(0, Math.round(maxDrops * share)));
    this.drops = count;
    this.rain.setEnabled(count > 0);
    if (count === 0) return;
    const fall = (nowMs / 1000) * RAIN_BOX.speed;
    for (let i = 0; i < count; i++) {
      const o = i * 3;
      const m = i * 16;
      const y = (this.offsets[o + 1]! * RAIN_BOX.height - fall) % RAIN_BOX.height;
      this.matrices[m + 12] = eye.x + this.offsets[o]! * RAIN_BOX.half;
      this.matrices[m + 13] =
        eye.y + RAIN_BOX.height / 2 + (y < 0 ? y + RAIN_BOX.height : y) - RAIN_BOX.height;
      this.matrices[m + 14] = eye.z + this.offsets[o + 2]! * RAIN_BOX.half;
    }
    this.rain.thinInstanceCount = count;
    this.rain.thinInstanceBufferUpdated('matrix');
  }
}
