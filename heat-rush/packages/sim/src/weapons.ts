import type { Side, TextKey } from '@heatrush/content';
import { HitZone } from './hitbox';

/**
 * Waffenwerte. Client und Server nutzen dieselben Zahlen. Sie sind nicht geheim: Der Client
 * braucht sie für Fadenkreuz und Rückstoß-Anzeige. Geheim ist nur der Zufallswert der Streuung,
 * und den kennt allein der Server. Feuerrate, Munition und Schaden erzwingt der Server.
 *
 * Alle Winkel in Protokoll-Einheiten (65536 = 360°, 1° sind rund 182 Einheiten).
 * Alle Zeiten in Ticks (30 pro Sekunde).
 */

export const WeaponId = {
  Pistol: 1,
  Smg: 2,
  Shotgun: 3,
  Rifle: 4,
  Taser: 5,
} as const;
export type WeaponId = (typeof WeaponId)[keyof typeof WeaponId];

export function isWeaponId(value: unknown): value is WeaponId {
  return typeof value === 'number' && Number.isInteger(value) && value >= 1 && value <= 5;
}

export interface WeaponDef {
  id: WeaponId;
  /** Schlüssel des Namens in den Sprachdateien. */
  nameKey: TextKey;
  /** Tödliche Waffen darf die Polizei erst ab Heat 3 einsetzen. */
  lethal: boolean;
  /** true: Dauerfeuer bei gehaltener Taste. false: jeder Schuss braucht einen neuen Tastendruck. */
  automatic: boolean;
  /** Kleinster Abstand zwischen zwei Schüssen. */
  fireIntervalTicks: number;
  magazine: number;
  /** Munition außerhalb des Magazins beim Einstieg. */
  reserve: number;
  reloadTicks: number;
  /** Strahlen pro Schuss (Schrot). Schaden gilt pro Strahl. */
  pellets: number;
  damage: { head: number; torso: number; legs: number };
  /** Bis hier voller Schaden, dann linear abnehmend bis falloffEnd. */
  falloffStart: number;
  falloffEnd: number;
  /** Anteil des Schadens ab falloffEnd. */
  minDamageFactor: number;
  /** Größte Reichweite in Metern. Dahinter trifft der Schuss nichts. */
  range: number;
  /**
   * Auslenkung der Blickrichtung pro Schuss: [nach rechts, nach oben]. Der erste Wert gilt
   * nach dem ersten Schuss eines Feuerstoßes. Der letzte Wert wiederholt sich.
   */
  recoilPattern: readonly (readonly [yaw: number, pitch: number])[];
  /** Nach so vielen Ticks ohne Schuss beginnt der Feuerstoß neu. */
  recoilRecoveryTicks: number;
  /** Halber Öffnungswinkel des Streukegels: Grundwert, Zuwachs pro Schuss im Feuerstoß, Grenze. */
  spreadBase: number;
  spreadPerShot: number;
  spreadMax: number;
  /** Nur Taser: so lange ist ein getroffenes Ziel betäubt. Sonst 0. */
  stunTicks: number;
}

/** Keine Waffe reicht weiter, als Figuren übertragen werden (Prompt 8.2 und 8.4, Vanish). */
export const MAX_WEAPON_RANGE = 250;
/** Der Feuerstoß-Zähler ist im Protokoll ein Byte (SelfState.burst). */
export const MAX_BURST = 255;

function freezeWeapon(def: WeaponDef): WeaponDef {
  Object.freeze(def.damage);
  for (const step of def.recoilPattern) Object.freeze(step);
  Object.freeze(def.recoilPattern);
  return Object.freeze(def);
}

/**
 * Pistole und Maschinenpistole können einen Feuerstoß aufbauen (nächster Schuss vor Ablauf der
 * Erholzeit). Bei ihnen wächst die Streuung pro Schuss um rund 20 % der Rückstoß-Auslenkung
 * (Prompt 8.3). So trifft auch ein Skript, das das Muster perfekt ausgleicht, im Dauerfeuer
 * nicht jeden Schuss. Schrotflinte, Gewehr und Taser haben sich bis zum nächsten möglichen
 * Schuss erholt: Jeder Schuss geht dorthin, wohin gezielt wird, der Kick ist nur zu sehen.
 */
export const WEAPONS: Readonly<Record<WeaponId, WeaponDef>> = Object.freeze({
  // Halbautomatisch, für beide Seiten. Solide auf kurze und mittlere Distanz.
  [WeaponId.Pistol]: freezeWeapon({
    id: WeaponId.Pistol,
    nameKey: 'weapon.pistol',
    lethal: true,
    automatic: false,
    fireIntervalTicks: 5,
    magazine: 12,
    reserve: 48,
    reloadTicks: 45,
    pellets: 1,
    damage: { head: 50, torso: 25, legs: 18 },
    falloffStart: 20,
    falloffEnd: 50,
    minDamageFactor: 0.5,
    range: 80,
    recoilPattern: [
      [0, 140],
      [24, 128],
      [-28, 120],
      [18, 112],
      [-14, 104],
      [0, 96],
    ],
    recoilRecoveryTicks: 12,
    spreadBase: 40,
    spreadPerShot: 24,
    spreadMax: 220,
    stunTicks: 0,
  }),
  // Dauerfeuer mit 15 Schuss pro Sekunde. Der Lauf steigt deutlich: nach 11 Schüssen fast 8°.
  [WeaponId.Smg]: freezeWeapon({
    id: WeaponId.Smg,
    nameKey: 'weapon.smg',
    lethal: true,
    automatic: true,
    fireIntervalTicks: 2,
    magazine: 30,
    reserve: 120,
    reloadTicks: 66,
    pellets: 1,
    damage: { head: 30, torso: 15, legs: 11 },
    falloffStart: 10,
    falloffEnd: 30,
    minDamageFactor: 0.4,
    range: 60,
    recoilPattern: [
      [0, 170],
      [14, 165],
      [26, 160],
      [34, 150],
      [30, 140],
      [10, 130],
      [-22, 120],
      [-40, 112],
      [-44, 104],
      [-24, 96],
      [12, 90],
      [0, 60],
    ],
    recoilRecoveryTicks: 9,
    spreadBase: 90,
    spreadPerShot: 24,
    spreadMax: 520,
    stunTicks: 0,
  }),
  // 8 Kugeln in einem weiten Kegel. Auf wenige Meter verheerend, ab 16 m fast wirkungslos.
  [WeaponId.Shotgun]: freezeWeapon({
    id: WeaponId.Shotgun,
    nameKey: 'weapon.shotgun',
    lethal: true,
    automatic: false,
    fireIntervalTicks: 27,
    magazine: 6,
    reserve: 24,
    reloadTicks: 84,
    pellets: 8,
    damage: { head: 18, torso: 13, legs: 9 },
    falloffStart: 4,
    falloffEnd: 16,
    minDamageFactor: 0.15,
    range: 28,
    recoilPattern: [[0, 640]],
    recoilRecoveryTicks: 24,
    spreadBase: 640,
    spreadPerShot: 0,
    spreadMax: 640,
    stunTicks: 0,
  }),
  // Langsam und genau: ein Schuss alle 1,2 Sekunden, kaum Streuung, trägt über das ganze Gelände.
  [WeaponId.Rifle]: freezeWeapon({
    id: WeaponId.Rifle,
    nameKey: 'weapon.rifle',
    lethal: true,
    automatic: false,
    fireIntervalTicks: 36,
    magazine: 5,
    reserve: 20,
    reloadTicks: 90,
    pellets: 1,
    damage: { head: 100, torso: 55, legs: 35 },
    falloffStart: 60,
    falloffEnd: 140,
    minDamageFactor: 0.7,
    range: 150,
    recoilPattern: [[0, 560]],
    recoilRecoveryTicks: 30,
    spreadBase: 8,
    spreadPerShot: 0,
    spreadMax: 8,
    stunTicks: 0,
  }),
  // Ein Schuss, 10 m, kein Schaden: betäubt das Ziel für 5 Sekunden (Verhaftung nach Taser).
  [WeaponId.Taser]: freezeWeapon({
    id: WeaponId.Taser,
    nameKey: 'weapon.taser',
    lethal: false,
    automatic: false,
    fireIntervalTicks: 30,
    magazine: 1,
    reserve: 11,
    reloadTicks: 75,
    pellets: 1,
    damage: { head: 0, torso: 0, legs: 0 },
    falloffStart: 10,
    falloffEnd: 10,
    minDamageFactor: 1,
    range: 10,
    recoilPattern: [[0, 0]],
    recoilRecoveryTicks: 1,
    spreadBase: 70,
    spreadPerShot: 0,
    spreadMax: 70,
    stunTicks: 150,
  }),
});

/** Höchstens so viele Waffen trägt eine Figur (Slots 0..3 im Eingabe-Frame). */
export const MAX_WEAPON_SLOTS = 4;

/** Slot-Belegung pro Seite. Der Index ist der Slot aus dem Eingabe-Frame. */
export const LOADOUTS: Readonly<Record<Side, readonly WeaponId[]>> = Object.freeze({
  crew: Object.freeze([WeaponId.Pistol, WeaponId.Smg, WeaponId.Shotgun]),
  police: Object.freeze([WeaponId.Pistol, WeaponId.Taser, WeaponId.Rifle]),
});

/** Waffe in einem Slot oder undefined, wenn der Slot für diese Seite leer ist. */
export function weaponInSlot(side: Side, slot: number): WeaponDef | undefined {
  const loadout = Object.hasOwn(LOADOUTS, side) ? LOADOUTS[side] : undefined;
  if (!loadout || !Number.isInteger(slot) || slot < 0) return undefined;
  const id = loadout[slot];
  return id === undefined ? undefined : WEAPONS[id];
}

/** Macht aus einem beliebigen Zählerwert einen gültigen Feuerstoß-Zähler. */
function sanitizeBurst(burst: number): number {
  if (!(burst > 0)) return 0; // auch NaN und negative Werte
  return Math.min(MAX_BURST, Math.floor(burst));
}

/**
 * Auslenkung der Blickrichtung durch den Rückstoß, nachdem im laufenden Feuerstoß schon `burst`
 * Schüsse gefallen sind: Summe der ersten `burst` Musterwerte. Der erste Schuss (burst = 0) geht
 * genau dorthin, wohin der Spieler zielt.
 *
 * Der Rückstoß ist Teil des Schusses: Der Server addiert ihn auf die Blickrichtung aus der
 * Eingabe. Der Client addiert denselben Wert auf seine Kamera, damit das Fadenkreuz stimmt.
 * Wer den Kick im Client abschaltet, schießt trotzdem genauso.
 */
export function recoilOffset(weapon: WeaponDef, burst: number): { yaw: number; pitch: number } {
  const pattern = weapon.recoilPattern;
  const shots = sanitizeBurst(burst);
  let yaw = 0;
  let pitch = 0;
  if (pattern.length === 0) return { yaw, pitch };
  const last = pattern[pattern.length - 1]!;
  for (let i = 0; i < shots; i++) {
    const step = pattern[i] ?? last;
    yaw += step[0];
    pitch += step[1];
  }
  return { yaw, pitch };
}

/**
 * Feuerstoß-Zähler nach diesem Tick.
 *
 * @param burst Zähler vor diesem Tick
 * @param ticksSinceShot Ticks seit dem letzten Schuss (vor einem Schuss in diesem Tick)
 * @param fired ob in diesem Tick ein Schuss fällt
 * @returns 0 nach `recoilRecoveryTicks` ohne Schuss, bei einem Schuss eins mehr (höchstens 255)
 */
export function nextBurst(
  weapon: WeaponDef,
  burst: number,
  ticksSinceShot: number,
  fired: boolean,
): number {
  // Ein ungültiger Abstand (NaN) gilt als "lange her": Der Feuerstoß beginnt neu.
  const recovered = !(ticksSinceShot < weapon.recoilRecoveryTicks);
  const current = recovered ? 0 : sanitizeBurst(burst);
  return fired ? Math.min(MAX_BURST, current + 1) : current;
}

/**
 * Halber Öffnungswinkel des Streukegels für den nächsten Schuss. Dieser Wert ist öffentlich
 * (das Fadenkreuz zeigt ihn). Wohin im Kegel der Schuss geht, würfelt der Server geheim.
 */
export function spreadAngle(weapon: WeaponDef, burst: number): number {
  const spread = weapon.spreadBase + weapon.spreadPerShot * sanitizeBurst(burst);
  return Math.min(weapon.spreadMax, spread);
}

/**
 * Schaden eines Treffers (pro Strahl) als ganze Zahl. Nie negativ. Außerhalb der Reichweite,
 * bei unbekannter Zone und bei ungültiger Distanz (negativ, NaN) ist der Schaden 0.
 */
export function damageAt(weapon: WeaponDef, zone: HitZone, distance: number): number {
  if (!(distance >= 0) || distance > weapon.range) return 0; // auch NaN
  let base: number;
  switch (zone) {
    case HitZone.Head:
      base = weapon.damage.head;
      break;
    case HitZone.Torso:
      base = weapon.damage.torso;
      break;
    case HitZone.Legs:
      base = weapon.damage.legs;
      break;
    default:
      return 0;
  }
  let factor = 1;
  if (distance >= weapon.falloffEnd) {
    factor = weapon.minDamageFactor;
  } else if (distance > weapon.falloffStart) {
    const progress = (distance - weapon.falloffStart) / (weapon.falloffEnd - weapon.falloffStart);
    factor = 1 - (1 - weapon.minDamageFactor) * progress;
  }
  return Math.max(0, Math.round(base * factor));
}
