import {
  EventType,
  PlayerStatus,
  SOUND_SECTORS,
  SoundKind,
  SoundRange,
  Weather,
  packEnv,
  type SoundEvent,
} from '@heatrush/protocol';
import { VIEW_RANGE, displayRange } from '@heatrush/sim';
import { describe, expect, it } from 'vitest';
import {
  MARKER_EDGE,
  SECTOR_WIDTH,
  SOUND_ICONS,
  SOUND_KIND_KEYS,
  SOUND_MARKS_MAX,
  SOUND_MARK_MS,
  SOUND_RANGE_KEYS,
  SoundMarks,
  StepCadence,
  figureRange,
  gainOf,
  hazeAlpha,
  panOf,
  placeMarker,
  positionalSound,
  sectorBearing,
  teamStatusKey,
  type MovingFigure,
  type ViewCamera,
} from '../src/sense-model';
import { readTable } from './text-scan';

function sound(overrides: Partial<SoundEvent> = {}): SoundEvent {
  return {
    type: EventType.Sound,
    kind: SoundKind.Step,
    sector: 4,
    range: SoundRange.Near,
    volume: 2,
    ...overrides,
  };
}

describe('Geräusch-Ring', () => {
  it('zeigt genau das, was der Server nennt: Art, Sektor, Stufe, Lautstärke', () => {
    const marks = new SoundMarks();
    marks.add(sound({ kind: SoundKind.Shot, sector: 9, range: SoundRange.Far, volume: 1 }), 100);
    const [entry] = marks.visible(100);
    expect(entry!.alpha).toBe(1);
    // Kein Feld für einen Ort und nichts, das genauer wäre als der Sektor.
    expect(Object.keys(entry!.mark).sort()).toEqual([
      'kind',
      'range',
      'sector',
      'startMs',
      'volume',
    ]);
    expect(entry!.mark).toMatchObject({ kind: SoundKind.Shot, sector: 9, range: SoundRange.Far });
  });

  it('frischt dieselbe Art aus demselben Sektor auf, statt Marken zu stapeln', () => {
    const marks = new SoundMarks();
    for (let i = 0; i < 20; i++) marks.add(sound(), i * 300);
    expect(marks.visible(5700)).toHaveLength(1);
    // Eine andere Art oder ein anderer Sektor ist eine eigene Marke.
    marks.add(sound({ kind: SoundKind.Door }), 5700);
    marks.add(sound({ sector: 5 }), 5700);
    expect(marks.visible(5700)).toHaveLength(3);
  });

  it('blendet aus und hält höchstens sechs Marken', () => {
    const marks = new SoundMarks();
    marks.add(sound(), 0);
    expect(marks.visible(SOUND_MARK_MS / 2)[0]!.alpha).toBeCloseTo(0.5, 5);
    expect(marks.visible(SOUND_MARK_MS)).toEqual([]);
    for (let sector = 0; sector < 10; sector++) marks.add(sound({ sector }), 5000);
    const visible = marks.visible(5000);
    expect(visible).toHaveLength(SOUND_MARKS_MAX);
    expect(visible.map((entry) => entry.mark.sector)).toEqual([4, 5, 6, 7, 8, 9]);
    marks.clear();
    expect(marks.visible(5000)).toEqual([]);
  });

  it('verwirft Werte, die es nicht geben darf', () => {
    const marks = new SoundMarks();
    marks.add(sound({ sector: SOUND_SECTORS }), 0);
    marks.add(sound({ sector: -1 }), 0);
    marks.add(sound({ sector: 2.5 }), 0);
    marks.add(sound({ kind: 99 as SoundKind }), 0);
    marks.add(sound({ range: 0 as SoundRange }), 0);
    expect(marks.visible(0)).toEqual([]);
    // Eine unsinnige Lautstärke wird auf 1 bis 3 gebracht.
    marks.add(sound({ volume: 77 }), 0);
    marks.add(sound({ volume: Number.NaN, sector: 1 }), 0);
    expect(marks.visible(0).map((entry) => entry.mark.volume)).toEqual([3, 1]);
  });

  it('hat für jede Art ein eigenes Symbol und einen Namen, für jede Stufe ein Wort', () => {
    const kinds = Object.values(SoundKind);
    // Geräusche aus dem Versteck und von der Tür teilen kein Symbol mit Schritt oder Schuss.
    expect(new Set(kinds.map((kind) => SOUND_ICONS[kind])).size).toBe(kinds.length);
    const de = readTable('de');
    for (const kind of kinds) expect(de[SOUND_KIND_KEYS[kind]], String(kind)).toBeTruthy();
    for (const range of Object.values(SoundRange)) {
      expect(de[SOUND_RANGE_KEYS[range]], String(range)).toBeTruthy();
    }
  });
});

describe('Richtung eines Geräuschs', () => {
  it('rechnet die Blickrichtung ab: 0 vorn, positiv rechts', () => {
    expect(SECTOR_WIDTH).toBeCloseTo(Math.PI / 8, 9);
    // Sektor 0 ist Norden (+Z), Sektor 4 Osten (+X).
    expect(sectorBearing(0, 0)).toBeCloseTo(0, 9);
    expect(sectorBearing(4, 0)).toBeCloseTo(Math.PI / 2, 9);
    expect(sectorBearing(12, 0)).toBeCloseTo(-Math.PI / 2, 9);
    // Blick nach Osten: Ein Geräusch im Osten liegt vorn, eines im Norden links.
    expect(sectorBearing(4, 16384)).toBeCloseTo(0, 9);
    expect(sectorBearing(0, 16384)).toBeCloseTo(-Math.PI / 2, 9);
    expect(Math.abs(sectorBearing(8, 0))).toBeCloseTo(Math.PI, 9);
  });

  it('bleibt für jeden Sektor und jede Blickrichtung zwischen −π und π', () => {
    for (let sector = 0; sector < SOUND_SECTORS; sector++) {
      for (let yaw = 0; yaw < 65536; yaw += 1021) {
        const bearing = sectorBearing(sector, yaw);
        expect(bearing).toBeGreaterThan(-Math.PI - 1e-9);
        expect(bearing).toBeLessThanOrEqual(Math.PI + 1e-9);
      }
    }
    expect(sectorBearing(Number.NaN, 0)).toBe(0);
    expect(sectorBearing(3, Number.NaN)).toBe(0);
  });

  it('wird durch die Anzeige nicht genauer: Aus einem Sektor entsteht genau eine Richtung', () => {
    // Die Anzeige kennt nur die Mitte des Sektors. Zwei Quellen im selben Sektor sind für sie
    // dasselbe, egal wo sie darin liegen.
    const bearings = new Set<string>();
    for (let sector = 0; sector < SOUND_SECTORS; sector++) {
      bearings.add(sectorBearing(sector, 0).toFixed(6));
    }
    expect(bearings.size).toBe(SOUND_SECTORS);
    // Benachbarte Sektoren liegen genau eine Sektorbreite auseinander.
    expect(sectorBearing(3, 0) - sectorBearing(2, 0)).toBeCloseTo(SECTOR_WIDTH, 9);
  });

  it('legt den Ton nach links oder rechts und macht ihn nach der Stufe laut', () => {
    expect(panOf(0)).toBeCloseTo(0, 9);
    expect(panOf(Math.PI / 2)).toBeCloseTo(1, 9);
    expect(panOf(-Math.PI / 2)).toBeCloseTo(-1, 9);
    // Direkt hinter dem Hörer hat ein Ton keine Seite.
    expect(panOf(Math.PI)).toBeCloseTo(0, 9);
    expect(panOf(Number.NaN)).toBe(0);
    expect(gainOf(1)).toBeCloseTo(1 / 3, 9);
    expect(gainOf(3)).toBe(1);
    expect(gainOf(9)).toBe(1);
    expect(gainOf(0)).toBe(0);
    expect(gainOf(Number.NaN)).toBe(0);
  });
});

describe('Schritte sichtbarer Figuren', () => {
  const FRAME_MS = 1000 / 60;
  /** Lässt eine Figur mit festem Tempo laufen und zählt ihre Schritte. */
  function walk(speed: number, seconds: number, grounded = true): number {
    const cadence = new StepCadence();
    let steps = 0;
    for (let frame = 0; frame <= seconds * 60; frame++) {
      const figure: MovingFigure = {
        id: 300,
        x: (speed * frame) / 60,
        y: 0.05,
        z: 0,
        grounded,
      };
      steps += cadence.update([figure], FRAME_MS).length;
    }
    return steps;
  }

  it('macht beim Gehen zwei und beim Sprinten drei Schritte pro Sekunde', () => {
    expect(walk(4.5, 10)).toBeGreaterThanOrEqual(18);
    expect(walk(4.5, 10)).toBeLessThanOrEqual(20);
    expect(walk(7, 10)).toBeGreaterThanOrEqual(27);
    expect(walk(7, 10)).toBeLessThanOrEqual(30);
  });

  it('macht beim Schleichen und Stehen keinen Schritt', () => {
    expect(walk(1.98, 10)).toBe(0);
    expect(walk(0, 10)).toBe(0);
  });

  it('macht in der Luft keinen Schritt', () => {
    expect(walk(7, 5, false)).toBe(0);
  });

  it('zählt einen Sprung der Position nicht als Lauf und vergisst verschwundene Figuren', () => {
    const cadence = new StepCadence();
    const at = (x: number): MovingFigure => ({ id: 300, x, y: 0, z: 0, grounded: true });
    cadence.update([at(0)], FRAME_MS);
    // Respawn oder neue Stelle nach einem Sichtabriss: 40 m in einem Frame.
    expect(cadence.update([at(40)], FRAME_MS)).toEqual([]);
    expect(cadence.update([at(80)], FRAME_MS)).toEqual([]);
    // Die Figur wird nicht mehr übertragen. Kommt dasselbe Handle wieder, beginnt es neu.
    cadence.update([], FRAME_MS);
    expect(cadence.update([at(0)], FRAME_MS)).toEqual([]);
  });

  it('nennt zum Schritt die Stelle der Figur, die der Client ohnehin sieht', () => {
    const cadence = new StepCadence();
    let last = null;
    for (let frame = 0; frame < 120 && !last; frame++) {
      const figure = { id: 7, x: 0, y: 0.05, z: (7 * frame) / 60, grounded: true };
      [last = null] = cadence.update([figure], FRAME_MS);
    }
    expect(last).toMatchObject({ id: 7, sprint: true, x: 0 });
  });
});

describe('Ton einer sichtbaren Figur', () => {
  const listener = { x: 0, y: 1.6, z: 0 };

  it('wird mit der Entfernung leiser und endet an der Hörgrenze', () => {
    expect(positionalSound(listener, 0, { x: 0, y: 1.6, z: 5 }, 20).gain).toBeCloseTo(0.75, 9);
    expect(positionalSound(listener, 0, { x: 0, y: 1.6, z: 20 }, 20).gain).toBe(0);
    expect(positionalSound(listener, 0, { x: 0, y: 1.6, z: 500 }, 20).gain).toBe(0);
  });

  it('liegt rechts, wenn die Quelle rechts der Blickrichtung steht', () => {
    expect(positionalSound(listener, 0, { x: 5, y: 1.6, z: 0 }, 20).pan).toBeCloseTo(1, 9);
    expect(positionalSound(listener, 0, { x: -5, y: 1.6, z: 0 }, 20).pan).toBeCloseTo(-1, 9);
    // Blick nach Osten: Dieselbe Quelle liegt jetzt vorn.
    expect(positionalSound(listener, Math.PI / 2, { x: 5, y: 1.6, z: 0 }, 20).pan).toBeCloseTo(
      0,
      9,
    );
    expect(positionalSound(listener, 0, { x: 0.1, y: 1.6, z: 0.1 }, 20).pan).toBe(0);
  });
});

describe('Dunst an der Sichtgrenze', () => {
  it('blendet zwischen 0,8 und 0,9 der Übertragungsdistanz aus', () => {
    expect(hazeAlpha(0, 250)).toBe(1);
    expect(hazeAlpha(200, 250)).toBe(1);
    expect(hazeAlpha(212.5, 250)).toBeCloseTo(0.5, 9);
    expect(hazeAlpha(225, 250)).toBe(0);
    expect(hazeAlpha(249, 250)).toBe(0);
    // Die Grenze der Darstellung ist dieselbe wie displayRange in packages/sim.
    const clear = packEnv({ weather: Weather.Clear, night: false });
    expect(hazeAlpha(displayRange(clear), figureRange(clear, false))).toBe(0);
    expect(hazeAlpha(displayRange(clear) - 1, figureRange(clear, false))).toBeGreaterThan(0);
  });

  it('übersteht ungültige Werte', () => {
    expect(hazeAlpha(Number.NaN, 250)).toBe(0);
    expect(hazeAlpha(10, 0)).toBe(0);
    expect(hazeAlpha(10, Number.NaN)).toBe(0);
  });

  it('rechnet mit der Sichtweite des Wetters und nachts mit 60 m für unbeleuchtete Figuren', () => {
    const env = (weather: Weather, night: boolean) => packEnv({ weather, night });
    expect(figureRange(env(Weather.Clear, false), false)).toBe(VIEW_RANGE.clear);
    expect(figureRange(env(Weather.Rain, false), false)).toBe(VIEW_RANGE.rain);
    expect(figureRange(env(Weather.Fog, false), true)).toBe(VIEW_RANGE.fog);
    expect(figureRange(env(Weather.Clear, true), false)).toBe(VIEW_RANGE.nightUnlit);
    // Im Licht oder mit Mündungsfeuer gilt nachts die Sichtweite des Wetters.
    expect(figureRange(env(Weather.Clear, true), true)).toBe(VIEW_RANGE.clear);
    expect(figureRange(env(Weather.Fog, true), true)).toBe(VIEW_RANGE.fog);
  });
});

describe('Team-Marker', () => {
  const FOV = 0.9;
  const ASPECT = 16 / 9;
  const camera: ViewCamera = { x: 0, y: 2, z: 0, yaw: 0, pitch: 0 };

  it('sitzt auf dem Punkt, wenn der im Bild liegt', () => {
    const ahead = placeMarker(camera, FOV, ASPECT, { x: 0, y: 2, z: 20 });
    expect(ahead).toMatchObject({ inside: true });
    expect(ahead.x).toBeCloseTo(0, 9);
    expect(ahead.y).toBeCloseTo(0, 9);
    const right = placeMarker(camera, FOV, ASPECT, { x: 3, y: 2, z: 20 });
    expect(right.inside).toBe(true);
    expect(right.x).toBeGreaterThan(0);
    const above = placeMarker(camera, FOV, ASPECT, { x: 0, y: 6, z: 20 });
    expect(above.inside).toBe(true);
    expect(above.y).toBeGreaterThan(0);
  });

  it('klebt am Rand, wenn der Punkt außerhalb oder hinter der Kamera liegt', () => {
    const farRight = placeMarker(camera, FOV, ASPECT, { x: 100, y: 2, z: 20 });
    expect(farRight.inside).toBe(false);
    expect(farRight.x).toBeCloseTo(MARKER_EDGE, 9);
    // Hinter der Kamera rechts: Man muss sich nach rechts drehen.
    const behindRight = placeMarker(camera, FOV, ASPECT, { x: 5, y: 2, z: -20 });
    expect(behindRight.inside).toBe(false);
    expect(behindRight.x).toBeCloseTo(MARKER_EDGE, 9);
    const behindLeft = placeMarker(camera, FOV, ASPECT, { x: -5, y: 2, z: -20 });
    expect(behindLeft.x).toBeCloseTo(-MARKER_EDGE, 9);
    // Hinter der Kamera und etwas höher: Der Marker bleibt an der Seite, nie am oberen Rand.
    const behindAbove = placeMarker(camera, FOV, ASPECT, { x: 0.2, y: 2.4, z: -3 });
    expect(behindAbove.x).toBeCloseTo(MARKER_EDGE, 9);
    expect(behindAbove.y).toBeCloseTo(0, 9);
    // Genau hinter der Kamera gibt es keine Seite: unten in der Mitte.
    const behind = placeMarker(camera, FOV, ASPECT, { x: 0, y: 2, z: -20 });
    expect(behind).toMatchObject({ inside: false, x: 0 });
    expect(behind.y).toBeCloseTo(-MARKER_EDGE, 9);
  });

  it('bleibt in jeder Lage innerhalb des Bildes', () => {
    for (let yaw = 0; yaw < Math.PI * 2; yaw += 0.7) {
      for (const pitch of [-1.2, -0.4, 0, 0.5, 1.2]) {
        for (const point of [
          { x: 30, y: 0, z: 0 },
          { x: -4, y: 60, z: 9 },
          { x: 0, y: -80, z: -3 },
          { x: 0.001, y: 2, z: 0.001 },
        ]) {
          const place = placeMarker({ ...camera, yaw, pitch }, FOV, ASPECT, point);
          expect(Math.abs(place.x)).toBeLessThanOrEqual(MARKER_EDGE + 1e-9);
          expect(Math.abs(place.y)).toBeLessThanOrEqual(MARKER_EDGE + 1e-9);
          expect(Number.isFinite(place.angle)).toBe(true);
        }
      }
    }
  });

  it('dreht mit der Kamera mit', () => {
    // Blick nach Osten: Ein Punkt im Osten liegt in der Bildmitte.
    const east = placeMarker({ ...camera, yaw: Math.PI / 2 }, FOV, ASPECT, { x: 20, y: 2, z: 0 });
    expect(east.inside).toBe(true);
    expect(east.x).toBeCloseTo(0, 6);
    // Blick nach unten: Ein Punkt auf Augenhöhe wandert im Bild nach oben.
    const down = placeMarker({ ...camera, pitch: -0.3 }, FOV, ASPECT, { x: 0, y: 2, z: 20 });
    expect(down.y).toBeGreaterThan(0);
  });

  it('übersteht ungültige Werte', () => {
    const broken = placeMarker(camera, FOV, ASPECT, { x: Number.NaN, y: 0, z: 0 });
    expect(broken).toEqual({ x: 0, y: 0, inside: false, angle: 0 });
    expect(placeMarker(camera, 0, ASPECT, { x: 0, y: 2, z: 20 }).inside).toBe(false);
    expect(placeMarker(camera, FOV, 0, { x: 0, y: 2, z: 20 }).inside).toBe(false);
  });

  it('nennt den Status als Text, nicht nur als Farbe', () => {
    expect(teamStatusKey(PlayerStatus.Alive)).toBeNull();
    expect(teamStatusKey(PlayerStatus.Dead)).toBe('team.down');
    expect(teamStatusKey(PlayerStatus.Jailed)).toBe('team.jailed');
    expect(teamStatusKey(PlayerStatus.Stunned)).toBe('status.stunned');
    expect(teamStatusKey(PlayerStatus.Cuffed)).toBe('status.cuffed');
  });
});
