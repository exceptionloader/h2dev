import { describe, expect, it } from 'vitest';
import { GRAYBOX_LEVEL, SIDES, getLevel, isSide, levelHashOf, type LevelDef } from '../src/index';

describe('Seiten', () => {
  it('kennt genau Crew und Polizei', () => {
    expect([...SIDES]).toEqual(['crew', 'police']);
    expect(isSide('crew')).toBe(true);
    expect(isSide('police')).toBe(true);
  });

  it('lehnt alles andere ab', () => {
    for (const value of [
      'Crew',
      'POLICE',
      'cop',
      '',
      'crew ',
      0,
      1,
      null,
      undefined,
      {},
      ['crew'],
    ]) {
      expect(isSide(value), String(value)).toBe(false);
    }
  });
});

describe('Graybox-Testgelände', () => {
  const level = GRAYBOX_LEVEL;

  it('ist über seine Nummer zu finden', () => {
    expect(getLevel(level.id)).toBe(level);
    expect(getLevel(9999)).toBeUndefined();
  });

  it('hat 8 Spawns für die Crew und 4 für die Polizei, die Crew zuerst', () => {
    expect(level.spawns.map((spawn) => spawn.side)).toEqual([
      ...Array.from({ length: 8 }, () => 'crew'),
      ...Array.from({ length: 4 }, () => 'police'),
    ]);
  });

  it('lässt die Crew-Spawns aus M1 an ihrem Platz und in ihrer Reihenfolge', () => {
    // Der Determinismus-Test und die Bewegungstests zählen die Spawns über den Index durch.
    const expected = [
      [0, 4],
      [2.828, 2.828],
      [4, 0],
      [2.828, -2.828],
      [0, -4],
      [-2.828, -2.828],
      [-4, 0],
      [-2.828, 2.828],
    ];
    expected.forEach(([x, z], index) => {
      const spawn = level.spawns[index]!;
      expect(spawn.position).toEqual([x, 0.05, z]);
      expect(spawn.yaw).toBe(index * 8192);
    });
  });

  it('stellt die Polizei als Gruppe weit weg von der Crew auf', () => {
    const crew = level.spawns.filter((spawn) => spawn.side === 'crew');
    const police = level.spawns.filter((spawn) => spawn.side === 'police');
    for (const cop of police) {
      for (const robber of crew) {
        const distance = Math.hypot(
          cop.position[0] - robber.position[0],
          cop.position[2] - robber.position[2],
        );
        expect(distance).toBeGreaterThan(30);
      }
      // Die Gruppe steht eng beisammen, aber nie zwei Figuren am selben Fleck.
      for (const other of police) {
        if (other === cop) continue;
        const distance = Math.hypot(
          cop.position[0] - other.position[0],
          cop.position[2] - other.position[2],
        );
        expect(distance).toBeGreaterThan(1);
        expect(distance).toBeLessThan(6);
      }
    }
  });

  it('hat nur gültige Spawn-Werte', () => {
    for (const spawn of level.spawns) {
      expect(isSide(spawn.side)).toBe(true);
      expect(Number.isInteger(spawn.yaw)).toBe(true);
      expect(spawn.yaw).toBeGreaterThanOrEqual(0);
      expect(spawn.yaw).toBeLessThanOrEqual(0xffff);
      for (const value of spawn.position) expect(Number.isFinite(value)).toBe(true);
      expect(spawn.position[1]).toBeGreaterThan(level.killY);
    }
  });

  it('gibt jeder Kiste eine eigene Kennung und eine echte Größe', () => {
    const ids = level.boxes.map((box) => box.id);
    expect(new Set(ids).size).toBe(ids.length);
    for (const box of level.boxes) {
      for (const half of box.halfExtents) expect(half).toBeGreaterThan(0);
    }
  });
});

describe('levelHashOf (seit M5)', () => {
  const tiled = (manifestHash: string): LevelDef => ({
    ...GRAYBOX_LEVEL,
    boxes: [],
    tiled: { tilesX: 16, tilesZ: 16, originX: -1024, originZ: -1024, manifestHash, tiles: [] },
  });

  it('ist 0 für Levels ohne Kacheln', () => {
    expect(levelHashOf(GRAYBOX_LEVEL)).toBe(0);
  });

  it('nimmt die ersten 4 Byte des Manifest-Hashs als u32', () => {
    expect(levelHashOf(tiled('deadbeef' + '0'.repeat(56)))).toBe(0xdeadbeef);
    expect(levelHashOf(tiled('00000001' + 'f'.repeat(56)))).toBe(1);
  });

  it('lehnt einen Hash ab, der nicht mit 8 Hex-Zeichen beginnt', () => {
    expect(() => levelHashOf(tiled('XYZ'))).toThrow();
    expect(() => levelHashOf(tiled(''))).toThrow();
  });
});
