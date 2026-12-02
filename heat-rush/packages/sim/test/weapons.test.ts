import { isTextKey, translate } from '@heatrush/content';
import * as protocol from '@heatrush/protocol';
import { describe, expect, it } from 'vitest';
import {
  HitZone,
  LOADOUTS,
  MAX_BURST,
  MAX_DEVIATION_ANGLE,
  MAX_WEAPON_RANGE,
  MAX_WEAPON_SLOTS,
  WEAPONS,
  WeaponId,
  damageAt,
  isWeaponId,
  nextBurst,
  recoilOffset,
  spreadAngle,
  weaponInSlot,
  type WeaponDef,
} from '../src/index';
import { rng } from './helpers';

const ALL: readonly WeaponDef[] = Object.values(WEAPONS);
const PISTOL = WEAPONS[WeaponId.Pistol];
const SMG = WEAPONS[WeaponId.Smg];
const SHOTGUN = WEAPONS[WeaponId.Shotgun];
const RIFLE = WEAPONS[WeaponId.Rifle];
const TASER = WEAPONS[WeaponId.Taser];
const ZONES = [HitZone.Head, HitZone.Torso, HitZone.Legs] as const;
/** 1° in Protokoll-Einheiten. */
const DEGREE = 65536 / 360;

const isCount = (value: number): boolean => Number.isInteger(value) && value >= 0;

describe('Waffenwerte', () => {
  it('kennt genau fünf Waffen mit den Nummern 1 bis 5', () => {
    expect(Object.keys(WEAPONS).map(Number).sort()).toEqual([1, 2, 3, 4, 5]);
    expect(WeaponId).toEqual({ Pistol: 1, Smg: 2, Shotgun: 3, Rifle: 4, Taser: 5 });
    for (const [key, weapon] of Object.entries(WEAPONS)) {
      expect(weapon.id).toBe(Number(key));
    }
  });

  it('erkennt gültige Waffen-Nummern und lehnt alles andere ab', () => {
    for (const id of [1, 2, 3, 4, 5]) expect(isWeaponId(id)).toBe(true);
    for (const value of [0, 6, -1, 1.5, 255, NaN, Infinity, '1', null, undefined, {}]) {
      expect(isWeaponId(value), String(value)).toBe(false);
    }
  });

  it('hat für jede Waffe einen eigenen Namen in beiden Sprachen', () => {
    const keys = ALL.map((weapon) => weapon.nameKey);
    expect(new Set(keys).size).toBe(keys.length);
    for (const weapon of ALL) {
      expect(isTextKey(weapon.nameKey), weapon.nameKey).toBe(true);
      expect(translate('de', weapon.nameKey)).not.toBe(weapon.nameKey);
      expect(translate('en', weapon.nameKey)).not.toBe(weapon.nameKey);
    }
    expect(translate('de', SMG.nameKey)).toBe('Maschinenpistole');
  });

  it('hat nur Werte, die Regeln und Protokoll zulassen', () => {
    for (const weapon of ALL) {
      const name = weapon.nameKey;
      expect(
        Number.isInteger(weapon.fireIntervalTicks) && weapon.fireIntervalTicks >= 1,
        name,
      ).toBe(true);
      // Munition ist im Snapshot ein Byte, die Reserve ein u16.
      expect(Number.isInteger(weapon.magazine), name).toBe(true);
      expect(weapon.magazine, name).toBeGreaterThanOrEqual(1);
      expect(weapon.magazine, name).toBeLessThanOrEqual(255);
      expect(isCount(weapon.reserve) && weapon.reserve <= 65535, name).toBe(true);
      expect(Number.isInteger(weapon.reloadTicks) && weapon.reloadTicks >= 1, name).toBe(true);
      expect(Number.isInteger(weapon.pellets) && weapon.pellets >= 1, name).toBe(true);
      for (const value of Object.values(weapon.damage)) {
        // Das Ereignis Damage überträgt den Schaden als Byte.
        expect(isCount(value) && value <= 255, name).toBe(true);
      }
      expect(weapon.falloffStart, name).toBeGreaterThanOrEqual(0);
      expect(weapon.falloffEnd, name).toBeGreaterThanOrEqual(weapon.falloffStart);
      expect(weapon.range, name).toBeGreaterThanOrEqual(weapon.falloffEnd);
      expect(weapon.range, name).toBeLessThanOrEqual(MAX_WEAPON_RANGE);
      expect(weapon.minDamageFactor, name).toBeGreaterThanOrEqual(0);
      expect(weapon.minDamageFactor, name).toBeLessThanOrEqual(1);
      expect(weapon.recoilPattern.length, name).toBeGreaterThanOrEqual(1);
      for (const step of weapon.recoilPattern) {
        expect(step).toHaveLength(2);
        expect(Number.isInteger(step[0]) && Number.isInteger(step[1]), name).toBe(true);
        // Der Lauf steigt, er sinkt nie.
        expect(step[1], name).toBeGreaterThanOrEqual(0);
      }
      expect(Number.isInteger(weapon.recoilRecoveryTicks), name).toBe(true);
      expect(weapon.recoilRecoveryTicks, name).toBeGreaterThanOrEqual(1);
      for (const value of [weapon.spreadBase, weapon.spreadPerShot, weapon.spreadMax]) {
        expect(isCount(value), name).toBe(true);
      }
      expect(weapon.spreadMax, name).toBeGreaterThanOrEqual(weapon.spreadBase);
      expect(weapon.spreadMax, name).toBeLessThanOrEqual(MAX_DEVIATION_ANGLE);
      expect(isCount(weapon.stunTicks), name).toBe(true);
    }
  });

  it('setzt die Kennzeichen tödlich und betäubend passend zum Schaden', () => {
    for (const weapon of ALL) {
      const doesDamage = Object.values(weapon.damage).some((value) => value > 0);
      expect(weapon.lethal, weapon.nameKey).toBe(doesDamage);
      // Tödliche Waffen betäuben nicht, nicht tödliche müssen betäuben (sonst wären sie wirkungslos).
      expect(weapon.stunTicks > 0, weapon.nameKey).toBe(!weapon.lethal);
    }
    expect(ALL.filter((weapon) => !weapon.lethal).map((weapon) => weapon.id)).toEqual([
      WeaponId.Taser,
    ]);
  });

  it('ordnet den Schaden nach Zone: Kopf mindestens Rumpf, Rumpf mindestens Beine', () => {
    for (const weapon of ALL) {
      expect(weapon.damage.head, weapon.nameKey).toBeGreaterThanOrEqual(weapon.damage.torso);
      expect(weapon.damage.torso, weapon.nameKey).toBeGreaterThanOrEqual(weapon.damage.legs);
    }
  });

  it('macht die Pistole halbautomatisch und nur die Maschinenpistole automatisch', () => {
    expect(PISTOL.automatic).toBe(false);
    expect(PISTOL.lethal).toBe(true);
    expect(PISTOL.pellets).toBe(1);
    expect(ALL.filter((weapon) => weapon.automatic).map((weapon) => weapon.id)).toEqual([
      WeaponId.Smg,
    ]);
  });

  it('lässt die Maschinenpistole schnell schießen und deutlich steigen', () => {
    expect(SMG.automatic).toBe(true);
    for (const weapon of ALL) {
      expect(SMG.fireIntervalTicks).toBeLessThanOrEqual(weapon.fireIntervalTicks);
    }
    // Nach 10 Schüssen Dauerfeuer zeigt der Lauf mehr als 5° höher, viel mehr als bei der Pistole.
    expect(recoilOffset(SMG, 10).pitch).toBeGreaterThan(5 * DEGREE);
    expect(recoilOffset(SMG, 10).pitch).toBeGreaterThan(recoilOffset(PISTOL, 10).pitch);
    // Das Muster wandert auch seitlich, erst nach rechts, dann zurück.
    const sideways = Array.from({ length: 12 }, (_, burst) => recoilOffset(SMG, burst).yaw);
    expect(Math.max(...sideways)).toBeGreaterThan(0.4 * DEGREE);
    expect(sideways[11]!).toBeLessThan(Math.max(...sideways));
  });

  it('gibt der Schrotflinte 8 Kugeln, einen weiten Kegel und steilen Abfall', () => {
    expect(SHOTGUN.pellets).toBe(8);
    for (const weapon of ALL) {
      if (weapon !== SHOTGUN) expect(weapon.pellets).toBe(1);
      expect(SHOTGUN.spreadBase).toBeGreaterThanOrEqual(weapon.spreadBase);
      if (weapon.lethal) {
        expect(SHOTGUN.minDamageFactor).toBeLessThanOrEqual(weapon.minDamageFactor);
        expect(SHOTGUN.falloffEnd).toBeLessThanOrEqual(weapon.falloffEnd);
        expect(SHOTGUN.range).toBeLessThanOrEqual(weapon.range);
      }
    }
    expect(SHOTGUN.spreadBase).toBeGreaterThan(3 * DEGREE);
    // Aus nächster Nähe schaltet eine volle Ladung in den Rumpf eine Figur mit 100 Punkten aus.
    expect(damageAt(SHOTGUN, HitZone.Torso, 2) * SHOTGUN.pellets).toBeGreaterThanOrEqual(100);
    // Ab dem Ende des Abfalls bleibt weniger als ein Fünftel.
    expect(damageAt(SHOTGUN, HitZone.Torso, SHOTGUN.falloffEnd) * SHOTGUN.pellets).toBeLessThan(20);
  });

  it('macht das Gewehr langsam, genau und weitreichend', () => {
    expect(RIFLE.automatic).toBe(false);
    for (const weapon of ALL) {
      expect(RIFLE.range).toBeGreaterThanOrEqual(weapon.range);
      expect(RIFLE.spreadBase).toBeLessThanOrEqual(weapon.spreadBase);
      if (weapon.lethal) {
        expect(RIFLE.fireIntervalTicks).toBeGreaterThanOrEqual(weapon.fireIntervalTicks);
        expect(RIFLE.damage.head).toBeGreaterThanOrEqual(weapon.damage.head);
      }
    }
    // Höchstens ein Schuss pro Sekunde, Streuung beim ersten Schuss unter 0,1°.
    expect(RIFLE.fireIntervalTicks).toBeGreaterThanOrEqual(30);
    expect(spreadAngle(RIFLE, 0)).toBeLessThan(0.1 * DEGREE);
  });

  it('gibt dem Taser einen Schuss, 8 m Reichweite, keinen Schaden und 150 Ticks Betäubung', () => {
    expect(TASER.magazine).toBe(1);
    expect(TASER.range).toBe(8);
    // Kürzer als jede andere Waffe: Tasern geht nur aus der Nähe.
    for (const weapon of Object.values(WEAPONS)) {
      if (weapon.id !== WeaponId.Taser) expect(weapon.range).toBeGreaterThan(TASER.range);
    }
    expect(TASER.stunTicks).toBe(150);
    expect(TASER.lethal).toBe(false);
    expect(TASER.automatic).toBe(false);
    expect(TASER.damage).toEqual({ head: 0, torso: 0, legs: 0 });
    for (const zone of ZONES) {
      for (const distance of [0, 1, 5, 10, 11, 100]) {
        expect(damageAt(TASER, zone, distance)).toBe(0);
      }
    }
  });

  it('lässt nur Pistole und Maschinenpistole einen Feuerstoß aufbauen', () => {
    // Ein Feuerstoß entsteht, wenn der nächste Schuss vor Ablauf der Erholzeit fallen kann.
    const chaining = ALL.filter((weapon) => weapon.fireIntervalTicks < weapon.recoilRecoveryTicks);
    expect(chaining.map((weapon) => weapon.id)).toEqual([WeaponId.Pistol, WeaponId.Smg]);
    for (const weapon of ALL) {
      let burst = 0;
      const atShot: number[] = [];
      // 6 Schüsse so schnell, wie die Waffe es zulässt
      for (let shot = 0; shot < 6; shot++) {
        atShot.push(burst);
        burst = nextBurst(weapon, burst, shot === 0 ? 1000 : weapon.fireIntervalTicks, true);
        for (let tick = 1; tick < weapon.fireIntervalTicks; tick++) {
          burst = nextBurst(weapon, burst, tick, false);
        }
      }
      if (chaining.includes(weapon)) {
        expect(atShot, weapon.nameKey).toEqual([0, 1, 2, 3, 4, 5]);
      } else {
        // Schrotflinte, Gewehr, Taser: Jeder Schuss beginnt ohne Rückstoß und ohne Zuwachs.
        expect(atShot, weapon.nameKey).toEqual([0, 0, 0, 0, 0, 0]);
        expect(weapon.spreadPerShot, weapon.nameKey).toBe(0);
        expect(weapon.spreadMax, weapon.nameKey).toBe(weapon.spreadBase);
      }
    }
  });

  it('lässt die Streuung im Feuerstoß pro Schuss um 15 bis 25 % der Rückstoß-Auslenkung wachsen', () => {
    // Prompt 8.3: Auch wer das Muster perfekt ausgleicht, trifft im Dauerfeuer nicht jeden Schuss.
    for (const weapon of [PISTOL, SMG]) {
      const mean =
        weapon.recoilPattern.reduce((sum, step) => sum + Math.hypot(step[0], step[1]), 0) /
        weapon.recoilPattern.length;
      expect(mean, weapon.nameKey).toBeGreaterThan(0);
      expect(weapon.spreadPerShot / mean, weapon.nameKey).toBeGreaterThanOrEqual(0.15);
      expect(weapon.spreadPerShot / mean, weapon.nameKey).toBeLessThanOrEqual(0.25);
      expect(weapon.spreadMax, weapon.nameKey).toBeGreaterThan(weapon.spreadBase);
    }
  });

  it('zeigt bei Schrotflinte und Gewehr einen kräftigen Kick, der vor dem nächsten Schuss abklingt', () => {
    for (const weapon of [SHOTGUN, RIFLE]) {
      // Nach dem Schuss zeigt die Kamera deutlich höher (mehr als 2,5°) ...
      const afterShot = nextBurst(weapon, 0, 1000, true);
      expect(recoilOffset(weapon, afterShot).pitch).toBeGreaterThan(2.5 * DEGREE);
      // ... und ist zurück, bevor die Waffe wieder schießen kann.
      const ready = nextBurst(weapon, afterShot, weapon.fireIntervalTicks, false);
      expect(recoilOffset(weapon, ready)).toEqual({ yaw: 0, pitch: 0 });
    }
  });

  it('lässt sich zur Laufzeit nicht verändern', () => {
    expect(() => {
      PISTOL.magazine = 99;
    }).toThrow(TypeError);
    expect(() => {
      SMG.damage.head = 255;
    }).toThrow(TypeError);
    expect(() => {
      (SMG.recoilPattern as [number, number][]).push([0, 0]);
    }).toThrow(TypeError);
    expect(() => {
      (SMG.recoilPattern[0] as [number, number])[1] = 0;
    }).toThrow(TypeError);
    expect(() => {
      (WEAPONS as Record<number, WeaponDef>)[1] = TASER;
    }).toThrow(TypeError);
    expect(() => {
      (LOADOUTS.police as WeaponId[]).push(WeaponId.Smg);
    }).toThrow(TypeError);
    expect(PISTOL.magazine).toBe(12);
    expect(WEAPONS[1]).toBe(PISTOL);
  });
});

describe('Ausrüstung pro Seite', () => {
  it('gibt der Crew Pistole, Maschinenpistole und Schrotflinte', () => {
    expect([...LOADOUTS.crew]).toEqual([WeaponId.Pistol, WeaponId.Smg, WeaponId.Shotgun]);
  });

  it('gibt der Polizei Pistole, Taser und Gewehr', () => {
    expect([...LOADOUTS.police]).toEqual([WeaponId.Pistol, WeaponId.Taser, WeaponId.Rifle]);
  });

  it('belegt höchstens vier Slots, ohne Lücken und ohne doppelte Waffen', () => {
    expect(Object.keys(LOADOUTS).sort()).toEqual(['crew', 'police']);
    for (const loadout of Object.values(LOADOUTS)) {
      expect(loadout.length).toBeGreaterThanOrEqual(1);
      expect(loadout.length).toBeLessThanOrEqual(MAX_WEAPON_SLOTS);
      expect(new Set(loadout).size).toBe(loadout.length);
      for (const id of loadout) expect(isWeaponId(id)).toBe(true);
    }
    // Nur die Polizei betäubt. Die Crew hat keine Waffe ohne Schaden.
    expect(LOADOUTS.crew.some((id) => !WEAPONS[id].lethal)).toBe(false);
    expect(LOADOUTS.police.some((id) => !WEAPONS[id].lethal)).toBe(true);
  });

  // Nur über den Namen, damit dieses Paket nicht von neuen Teilen des Protokolls abhängt.
  const protocolExports = protocol as unknown as Record<string, unknown>;
  it.skipIf(!('WEAPON_SLOTS' in protocolExports))('kennt so viele Slots wie das Protokoll', () => {
    expect(protocolExports.WEAPON_SLOTS).toBe(MAX_WEAPON_SLOTS);
  });

  it('liefert die Waffe zu Seite und Slot', () => {
    expect(weaponInSlot('crew', 0)).toBe(PISTOL);
    expect(weaponInSlot('crew', 1)).toBe(SMG);
    expect(weaponInSlot('crew', 2)).toBe(SHOTGUN);
    expect(weaponInSlot('police', 0)).toBe(PISTOL);
    expect(weaponInSlot('police', 1)).toBe(TASER);
    expect(weaponInSlot('police', 2)).toBe(RIFLE);
  });

  it('liefert für leere und ungültige Slots nichts', () => {
    // Slot 3 ist im Protokoll gültig, aber bei beiden Seiten leer.
    expect(weaponInSlot('crew', 3)).toBeUndefined();
    expect(weaponInSlot('police', 3)).toBeUndefined();
    for (const slot of [-1, 4, 255, 0.5, NaN, Infinity]) {
      expect(weaponInSlot('crew', slot), String(slot)).toBeUndefined();
    }
    for (const side of ['cop', '', '__proto__', 'constructor', undefined]) {
      expect(weaponInSlot(side as never, 0), String(side)).toBeUndefined();
    }
  });
});

describe('recoilOffset', () => {
  it('ist beim ersten Schuss null: Der erste Schuss geht dorthin, wohin gezielt wird', () => {
    for (const weapon of ALL) expect(recoilOffset(weapon, 0)).toEqual({ yaw: 0, pitch: 0 });
  });

  it('summiert die ersten Werte des Musters', () => {
    expect(recoilOffset(PISTOL, 1)).toEqual({ yaw: 0, pitch: 140 });
    expect(recoilOffset(PISTOL, 2)).toEqual({ yaw: 24, pitch: 268 });
    expect(recoilOffset(PISTOL, 3)).toEqual({ yaw: -4, pitch: 388 });
    for (const weapon of ALL) {
      let yaw = 0;
      let pitch = 0;
      weapon.recoilPattern.forEach((step, index) => {
        yaw += step[0];
        pitch += step[1];
        expect(recoilOffset(weapon, index + 1)).toEqual({ yaw, pitch });
      });
    }
  });

  it('wiederholt hinter dem Ende des Musters den letzten Wert', () => {
    for (const weapon of ALL) {
      const length = weapon.recoilPattern.length;
      const last = weapon.recoilPattern[length - 1]!;
      const full = recoilOffset(weapon, length);
      for (const extra of [1, 2, 7, 50]) {
        expect(recoilOffset(weapon, length + extra)).toEqual({
          yaw: full.yaw + extra * last[0],
          pitch: full.pitch + extra * last[1],
        });
      }
    }
    // Pistole: Muster mit 6 Werten, danach immer der letzte (0 / 96).
    expect(recoilOffset(PISTOL, 6)).toEqual({ yaw: 0, pitch: 700 });
    expect(recoilOffset(PISTOL, 9)).toEqual({ yaw: 0, pitch: 700 + 3 * 96 });
    // Muster mit nur einem Wert: Er gilt für jeden Schuss.
    expect(recoilOffset(RIFLE, 3)).toEqual({ yaw: 0, pitch: 3 * 560 });
  });

  it('steigt nie ab und liefert ganze Winkel-Einheiten', () => {
    for (const weapon of ALL) {
      let previous = 0;
      for (let burst = 0; burst <= 60; burst++) {
        const offset = recoilOffset(weapon, burst);
        expect(Number.isInteger(offset.yaw) && Number.isInteger(offset.pitch)).toBe(true);
        expect(offset.pitch).toBeGreaterThanOrEqual(previous);
        previous = offset.pitch;
      }
    }
  });

  it('kommt mit ungültigen Zählern zurecht', () => {
    expect(recoilOffset(SMG, -5)).toEqual({ yaw: 0, pitch: 0 });
    expect(recoilOffset(SMG, NaN)).toEqual({ yaw: 0, pitch: 0 });
    expect(recoilOffset(SMG, 2.9)).toEqual(recoilOffset(SMG, 2));
    // Der Zähler ist ein Byte: Mehr als 255 Schüsse gibt es nicht.
    expect(recoilOffset(SMG, 1e9)).toEqual(recoilOffset(SMG, MAX_BURST));
    expect(recoilOffset(SMG, Infinity)).toEqual(recoilOffset(SMG, MAX_BURST));
  });

  it('ist bei einer Waffe ohne Muster immer null', () => {
    const noRecoil: WeaponDef = { ...TASER, recoilPattern: [] };
    expect(recoilOffset(noRecoil, 0)).toEqual({ yaw: 0, pitch: 0 });
    expect(recoilOffset(noRecoil, 9)).toEqual({ yaw: 0, pitch: 0 });
  });
});

describe('nextBurst', () => {
  it('zählt bei jedem Schuss eins weiter', () => {
    expect(nextBurst(SMG, 0, 100, true)).toBe(1);
    expect(nextBurst(SMG, 1, SMG.fireIntervalTicks, true)).toBe(2);
    expect(nextBurst(SMG, 7, SMG.fireIntervalTicks, true)).toBe(8);
  });

  it('bleibt ohne Schuss stehen, solange die Erholzeit läuft', () => {
    for (let ticks = 0; ticks < SMG.recoilRecoveryTicks; ticks++) {
      expect(nextBurst(SMG, 5, ticks, false)).toBe(5);
    }
  });

  it('fällt nach der Erholzeit ohne Schuss auf 0', () => {
    expect(nextBurst(SMG, 5, SMG.recoilRecoveryTicks, false)).toBe(0);
    expect(nextBurst(SMG, 5, SMG.recoilRecoveryTicks + 100, false)).toBe(0);
    expect(nextBurst(SMG, 0, 1000, false)).toBe(0);
  });

  it('beginnt mit einem Schuss nach der Erholzeit einen neuen Feuerstoß', () => {
    expect(nextBurst(SMG, 12, SMG.recoilRecoveryTicks, true)).toBe(1);
    expect(nextBurst(PISTOL, 4, 500, true)).toBe(1);
    // Kurz vor Ablauf zählt der Schuss noch zum alten Feuerstoß.
    expect(nextBurst(SMG, 12, SMG.recoilRecoveryTicks - 1, true)).toBe(13);
  });

  it('läuft nie über ein Byte hinaus', () => {
    expect(nextBurst(SMG, 255, 2, true)).toBe(255);
    expect(nextBurst(SMG, 254, 2, true)).toBe(255);
    expect(nextBurst(SMG, 9999, 2, true)).toBe(255);
    expect(nextBurst(SMG, 9999, 2, false)).toBe(255);
  });

  it('kommt mit ungültigen Werten zurecht', () => {
    expect(nextBurst(SMG, -3, 2, false)).toBe(0);
    expect(nextBurst(SMG, NaN, 2, true)).toBe(1);
    expect(nextBurst(SMG, 3.7, 2, false)).toBe(3);
    // Unbekannter Abstand zum letzten Schuss gilt als lange her.
    expect(nextBurst(SMG, 9, NaN, false)).toBe(0);
    expect(nextBurst(SMG, 9, NaN, true)).toBe(1);
  });

  it('ergibt über einen ganzen Ablauf die erwartete Zählerfolge', () => {
    // Dauerfeuer mit der Maschinenpistole über 10 Schüsse, dann Pause, dann ein neuer Schuss.
    let burst = 0;
    let ticksSinceShot = 1000;
    let cooldown = 0;
    const atShot: number[] = [];
    const afterPause: number[] = [];
    for (let tick = 0; tick < 60; tick++) {
      const wantsFire = tick < 20 || tick === 45;
      const fired = wantsFire && cooldown === 0;
      if (fired) atShot.push(burst);
      burst = nextBurst(SMG, burst, ticksSinceShot, fired);
      if (fired) {
        ticksSinceShot = 0;
        cooldown = SMG.fireIntervalTicks;
      }
      ticksSinceShot++;
      if (cooldown > 0) cooldown--;
      if (tick >= 20 && tick < 45) afterPause.push(burst);
    }
    // Zähler, mit dem jeder Schuss gerechnet wurde: 0 bis 9, nach der Pause wieder 0.
    expect(atShot).toEqual([0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 0]);
    // Letzter Schuss in Tick 18. Die Erholzeit (9 Ticks) ist in Tick 27 vorbei.
    expect(afterPause.slice(0, 7)).toEqual([10, 10, 10, 10, 10, 10, 10]);
    expect(afterPause.slice(7)).toEqual(Array.from({ length: 18 }, () => 0));
    expect(burst).toBe(0);
  });
});

describe('spreadAngle', () => {
  it('beginnt beim Grundwert und wächst pro Schuss', () => {
    for (const weapon of ALL) {
      expect(spreadAngle(weapon, 0)).toBe(weapon.spreadBase);
      expect(spreadAngle(weapon, 1)).toBe(
        Math.min(weapon.spreadMax, weapon.spreadBase + weapon.spreadPerShot),
      );
    }
    expect(spreadAngle(SMG, 3)).toBe(90 + 3 * 24);
  });

  it('wächst nie über die Grenze der Waffe', () => {
    for (const weapon of ALL) {
      let previous = 0;
      for (let burst = 0; burst <= 300; burst++) {
        const spread = spreadAngle(weapon, burst);
        expect(spread).toBeGreaterThanOrEqual(previous);
        expect(spread).toBeLessThanOrEqual(weapon.spreadMax);
        expect(Number.isInteger(spread)).toBe(true);
        previous = spread;
      }
      expect(spreadAngle(weapon, 255)).toBe(
        Math.min(weapon.spreadMax, weapon.spreadBase + 255 * weapon.spreadPerShot),
      );
    }
    expect(spreadAngle(SMG, 30)).toBe(SMG.spreadMax);
  });

  it('kommt mit ungültigen Zählern zurecht', () => {
    expect(spreadAngle(SMG, -1)).toBe(SMG.spreadBase);
    expect(spreadAngle(SMG, NaN)).toBe(SMG.spreadBase);
    expect(spreadAngle(SMG, 1.9)).toBe(spreadAngle(SMG, 1));
    expect(spreadAngle(SMG, Infinity)).toBe(SMG.spreadMax);
  });

  it('zeigt im Dauerfeuer der Maschinenpistole einen wachsenden Kegel und nach der Pause wieder den kleinen', () => {
    let burst = 0;
    const cones: number[] = [];
    for (let shot = 0; shot < 25; shot++) {
      cones.push(spreadAngle(SMG, burst));
      burst = nextBurst(SMG, burst, SMG.fireIntervalTicks, true);
    }
    expect(cones[0]).toBe(SMG.spreadBase);
    expect(cones[10]!).toBeGreaterThan(cones[0]! * 3);
    expect(cones[24]).toBe(SMG.spreadMax);
    burst = nextBurst(SMG, burst, SMG.recoilRecoveryTicks, false);
    expect(spreadAngle(SMG, burst)).toBe(SMG.spreadBase);
  });
});

describe('damageAt', () => {
  it('liefert bis zum Beginn des Abfalls den vollen Schaden der Zone', () => {
    for (const weapon of ALL) {
      for (const distance of [0, weapon.falloffStart / 2, weapon.falloffStart]) {
        expect(damageAt(weapon, HitZone.Head, distance)).toBe(weapon.damage.head);
        expect(damageAt(weapon, HitZone.Torso, distance)).toBe(weapon.damage.torso);
        expect(damageAt(weapon, HitZone.Legs, distance)).toBe(weapon.damage.legs);
      }
    }
  });

  it('fällt zwischen den Grenzen linear ab', () => {
    // Pistole: 20 m bis 50 m von 100 % auf 50 %.
    expect(damageAt(PISTOL, HitZone.Head, 20)).toBe(50);
    expect(damageAt(PISTOL, HitZone.Head, 26)).toBe(45);
    expect(damageAt(PISTOL, HitZone.Head, 35)).toBe(38); // 37,5 gerundet
    expect(damageAt(PISTOL, HitZone.Head, 44)).toBe(30);
    expect(damageAt(PISTOL, HitZone.Head, 50)).toBe(25);
    expect(damageAt(PISTOL, HitZone.Torso, 35)).toBe(19); // 18,75 gerundet
    // Schrotflinte: 4 m bis 16 m von 100 % auf 15 %.
    expect(damageAt(SHOTGUN, HitZone.Torso, 4)).toBe(13);
    expect(damageAt(SHOTGUN, HitZone.Torso, 10)).toBe(7); // 13 * 0,575 = 7,475
    expect(damageAt(SHOTGUN, HitZone.Torso, 16)).toBe(2); // 13 * 0,15 = 1,95
  });

  it('bleibt ab dem Ende des Abfalls bis zur Reichweite beim Mindestanteil', () => {
    for (const weapon of ALL) {
      for (const zone of ZONES) {
        const floor = damageAt(weapon, zone, weapon.falloffEnd);
        expect(damageAt(weapon, zone, (weapon.falloffEnd + weapon.range) / 2)).toBe(floor);
        expect(damageAt(weapon, zone, weapon.range)).toBe(floor);
      }
    }
    expect(damageAt(PISTOL, HitZone.Head, 80)).toBe(25);
    expect(damageAt(RIFLE, HitZone.Torso, 150)).toBe(Math.round(55 * 0.7));
  });

  it('ist hinter der Reichweite 0', () => {
    for (const weapon of ALL) {
      for (const zone of ZONES) {
        expect(damageAt(weapon, zone, weapon.range + 0.001)).toBe(0);
        expect(damageAt(weapon, zone, weapon.range * 10)).toBe(0);
        expect(damageAt(weapon, zone, Infinity)).toBe(0);
      }
    }
    expect(damageAt(PISTOL, HitZone.Head, 80.01)).toBe(0);
  });

  it('nimmt mit der Distanz nie zu', () => {
    for (const weapon of ALL) {
      for (const zone of ZONES) {
        let previous = Infinity;
        for (let distance = 0; distance <= weapon.range + 5; distance += 0.25) {
          const damage = damageAt(weapon, zone, distance);
          expect(damage).toBeLessThanOrEqual(previous);
          previous = damage;
        }
      }
    }
  });

  it('ist nie negativ, immer eine ganze Zahl und passt in ein Byte (Fuzzing)', () => {
    const next = rng(0xdadada);
    const weird = [NaN, -1, -0.0001, -Infinity, Infinity, 1e30, -1e30];
    for (let i = 0; i < 20000; i++) {
      const weapon = ALL[Math.floor(next() * ALL.length)]!;
      const zone = ZONES[Math.floor(next() * ZONES.length)]!;
      const distance = i % 10 === 0 ? weird[(i / 10) % weird.length]! : (next() - 0.1) * 300;
      const damage = damageAt(weapon, zone, distance);
      expect(Number.isInteger(damage)).toBe(true);
      expect(damage).toBeGreaterThanOrEqual(0);
      expect(damage).toBeLessThanOrEqual(255);
      expect(damage).toBeLessThanOrEqual(weapon.damage.head);
    }
  });

  it('gibt für ungültige Distanzen keinen Schaden', () => {
    for (const distance of [NaN, -1, -0.0001, -Infinity]) {
      expect(damageAt(RIFLE, HitZone.Head, distance), String(distance)).toBe(0);
    }
  });

  it('gibt für unbekannte Zonen keinen Schaden', () => {
    for (const zone of [0, 4, -1, 1.5, NaN, undefined, null, '1']) {
      expect(damageAt(RIFLE, zone as never, 5), String(zone)).toBe(0);
    }
  });

  it('macht einen Kopftreffer mit dem Gewehr auf jede Distanz gefährlicher als einen Rumpftreffer', () => {
    for (let distance = 0; distance <= RIFLE.range; distance += 10) {
      expect(damageAt(RIFLE, HitZone.Head, distance)).toBeGreaterThan(
        damageAt(RIFLE, HitZone.Torso, distance),
      );
    }
    // Im vollen Schadensbereich schaltet ein Kopftreffer eine Figur mit 100 Punkten aus.
    expect(damageAt(RIFLE, HitZone.Head, RIFLE.falloffStart)).toBeGreaterThanOrEqual(100);
  });

  it('teilt bei gleicher Start- und Endgrenze nicht durch null', () => {
    const flat: WeaponDef = { ...PISTOL, falloffStart: 30, falloffEnd: 30, minDamageFactor: 0.5 };
    expect(damageAt(flat, HitZone.Head, 29.99)).toBe(50);
    expect(damageAt(flat, HitZone.Head, 30)).toBe(25);
    expect(damageAt(flat, HitZone.Head, 31)).toBe(25);
  });
});
