import { describe, expect, it } from 'vitest';
import {
  CONTAINER_KINDS,
  DOOR_ID_BASE,
  FOGTEST_LEVEL,
  FOGTEST_MARKS,
  GRAYBOX_LEVEL,
  HIDE_SPOT_ID_BASE,
  ITEMS,
  MAX_OCCLUDERS,
  OBJECTS_PER_KIND,
  OUTFITS,
  POLICE_OUTFIT_MIN,
  defaultOutfit,
  getLevel,
  isTextKey,
  type BoxDef,
  type Vec3,
} from '../src/index';

const level = FOGTEST_LEVEL;
const doors = level.doors ?? [];
const hideSpots = level.hideSpots ?? [];

/** Halbe Maße der Figur (BODY in packages/sim) plus Sicherheitsabstand. */
const BODY_HALF_WIDTH = 0.37;
const BODY_HEIGHT = 1.8;

interface Aabb {
  min: Vec3;
  max: Vec3;
}

/**
 * Achsenparallele Hülle eines Quaders. Gedreht sind im Blockviertel nur die Rampen, und zwar um
 * die X-Achse. Für sie ist die Hülle größer als der Quader, die Prüfungen sind damit strenger.
 */
function hull(box: Pick<BoxDef, 'center' | 'halfExtents' | 'rotation'>): Aabb {
  const hx = box.halfExtents[0];
  let [, hy, hz] = box.halfExtents;
  if (box.rotation) {
    const [qx, qy, qz, qw] = box.rotation;
    expect(qy).toBe(0);
    expect(qz).toBe(0);
    const sin = Math.abs(2 * qx * qw);
    const cos = Math.abs(qw * qw - qx * qx);
    [hy, hz] = [hy * cos + hz * sin, hz * cos + hy * sin];
  }
  const [cx, cy, cz] = box.center;
  return { min: [cx - hx, cy - hy, cz - hz], max: [cx + hx, cy + hy, cz + hz] };
}

const hulls = level.boxes.map((box) => ({ id: box.id, ...hull(box) }));

function overlaps(a: Aabb, b: Aabb): boolean {
  return [0, 1, 2].every((axis) => a.min[axis]! < b.max[axis]! && a.max[axis]! > b.min[axis]!);
}

function bodyAt(feet: Vec3): Aabb {
  return {
    min: [feet[0] - BODY_HALF_WIDTH, feet[1], feet[2] - BODY_HALF_WIDTH],
    max: [feet[0] + BODY_HALF_WIDTH, feet[1] + BODY_HEIGHT, feet[2] + BODY_HALF_WIDTH],
  };
}

/** Erster Treffer einer Strecke mit einer der Hüllen: Abstand in Metern oder null. */
function segmentHit(from: Vec3, to: Vec3, skip: (id: string) => boolean = () => false): number {
  const dir = [to[0] - from[0], to[1] - from[1], to[2] - from[2]];
  const length = Math.hypot(dir[0]!, dir[1]!, dir[2]!);
  let best = Number.POSITIVE_INFINITY;
  for (const box of hulls) {
    if (skip(box.id)) continue;
    let near = 0;
    let far = 1;
    for (let axis = 0; axis < 3 && near <= far; axis++) {
      const d = dir[axis]!;
      const o = from[axis]!;
      if (Math.abs(d) < 1e-12) {
        if (o < box.min[axis]! || o > box.max[axis]!) near = 2;
        continue;
      }
      const t0 = (box.min[axis]! - o) / d;
      const t1 = (box.max[axis]! - o) / d;
      near = Math.max(near, Math.min(t0, t1));
      far = Math.min(far, Math.max(t0, t1));
    }
    if (near <= far) best = Math.min(best, near * length);
  }
  return best;
}

describe('Blockviertel', () => {
  it('ist über seine Nummer zu finden und lässt das Graybox-Gelände in Ruhe', () => {
    expect(level.id).toBe(2);
    expect(getLevel(2)).toBe(level);
    expect(getLevel(1)).toBe(GRAYBOX_LEVEL);
    expect(GRAYBOX_LEVEL.doors ?? []).toEqual([]);
    expect(GRAYBOX_LEVEL.hideSpots ?? []).toEqual([]);
  });

  it('ist 384 × 384 m groß und liegt ganz in seinen Grenzen', () => {
    const bounds = level.bounds!;
    expect(bounds.halfExtents[0] * 2).toBe(384);
    expect(bounds.halfExtents[2] * 2).toBe(384);
    for (const box of hulls) {
      for (const axis of [0, 2]) {
        expect(box.min[axis]!, box.id).toBeGreaterThanOrEqual(
          bounds.center[axis]! - bounds.halfExtents[axis]!,
        );
        expect(box.max[axis]!, box.id).toBeLessThanOrEqual(
          bounds.center[axis]! + bounds.halfExtents[axis]!,
        );
      }
      // Über dem Boden bleibt alles in der Höhe der Grenzen.
      expect(box.max[1], box.id).toBeLessThanOrEqual(bounds.center[1] + bounds.halfExtents[1]);
    }
  });

  it('hat 36 Häuser mit zwei Etagen, Dach und zwei Rampen', () => {
    const ramps = level.boxes.filter((box) => box.kind === 'ramp');
    expect(ramps).toHaveLength(72);
    for (const ramp of ramps) expect(ramp.rotation).toBeDefined();
    expect(level.boxes.filter((box) => /^h\d\d-f2$/.test(box.id))).toHaveLength(36);
    expect(FOGTEST_MARKS.floorHeights).toEqual([0, 3.5, 7]);
  });

  it('gibt jedem Quader, jeder Tür und jedem Versteck eine eigene Kennung', () => {
    const boxIds = level.boxes.map((box) => box.id);
    expect(new Set(boxIds).size).toBe(boxIds.length);
    for (const box of level.boxes) {
      for (const half of box.halfExtents) expect(half, box.id).toBeGreaterThan(0);
      for (const value of box.center) expect(Number.isFinite(value), box.id).toBe(true);
    }
    const doorIds = doors.map((door) => door.id);
    expect(new Set(doorIds).size).toBe(doorIds.length);
    const spotIds = hideSpots.map((spot) => spot.id);
    expect(new Set(spotIds).size).toBe(spotIds.length);
    // Über alle Arten hinweg eindeutig: Eine ID auf der Leitung meint genau ein Objekt.
    expect(new Set([...doorIds, ...spotIds]).size).toBe(doorIds.length + spotIds.length);
  });

  it('hat 40 Türen mit IDs ab 0xC000, geschlossene und offene', () => {
    expect(doors).toHaveLength(40);
    expect(doors.length).toBeLessThanOrEqual(MAX_OCCLUDERS);
    doors.forEach((door, index) => {
      expect(door.id).toBe(DOOR_ID_BASE + index);
      expect(door.id).toBeLessThan(DOOR_ID_BASE + OBJECTS_PER_KIND);
      for (const half of door.halfExtents) expect(half).toBeGreaterThan(0);
      expect(door.rotation).toBeUndefined();
    });
    expect(doors.some((door) => door.closed)).toBe(true);
    expect(doors.some((door) => !door.closed)).toBe(true);
  });

  it('setzt jede Tür genau in eine Öffnung: Sie füllt sie aus und steckt in keiner Wand', () => {
    for (const door of doors) {
      const shape = hull(door);
      // Etwas kleiner als die Tür: Berühren der Laibung ist erlaubt, Überlappen nicht.
      const inner: Aabb = {
        min: [shape.min[0] + 0.01, shape.min[1] + 0.01, shape.min[2] + 0.01],
        max: [shape.max[0] - 0.01, shape.max[1] - 0.01, shape.max[2] - 0.01],
      };
      const hit = hulls.filter((box) => box.id !== 'ground' && overlaps(inner, box));
      expect(
        hit.map((box) => box.id),
        String(door.id),
      ).toEqual([]);
      // Links, rechts und oben schließt Wand an: Ein Strahl knapp neben der Tür trifft sie.
      const [cx, cy, cz] = door.center;
      const [hx, hy] = door.halfExtents;
      for (const [x, y] of [
        [cx - hx - 0.05, cy],
        [cx + hx + 0.05, cy],
        [cx, cy + hy + 0.05],
      ] as const) {
        expect(segmentHit([x, y, cz - 2], [x, y, cz + 2]), String(door.id)).toBeLessThan(2.5);
      }
      // Durch die Öffnung selbst geht der Strahl ohne die Tür hindurch.
      expect(segmentHit([cx, cy, cz - 2], [cx, cy, cz + 2])).toBe(Number.POSITIVE_INFINITY);
    }
  });

  it('hat 24 Verstecke mit IDs ab 0xD000: 16 Schränke und 8 Kisten', () => {
    expect(hideSpots).toHaveLength(24);
    hideSpots.forEach((spot, index) => {
      expect(spot.id).toBe(HIDE_SPOT_ID_BASE + index);
    });
    expect(hideSpots.filter((spot) => spot.kind === 'closet')).toHaveLength(16);
    expect(hideSpots.filter((spot) => spot.kind === 'crate')).toHaveLength(8);
  });

  it('lässt den Ausgang jedes Verstecks frei und in Reichweite', () => {
    for (const spot of hideSpots) {
      const body = bodyAt(spot.exit);
      const blocked = hulls.filter((box) => box.id !== 'ground' && overlaps(body, box));
      expect(
        blocked.map((box) => box.id),
        String(spot.id),
      ).toEqual([]);
      // Der Ausgang liegt über dem Boden und höchstens 2 m vom Versteck entfernt.
      expect(spot.exit[1]).toBeGreaterThan(0);
      const distance = Math.hypot(spot.exit[0] - spot.anchor[0], spot.exit[2] - spot.anchor[2]);
      expect(distance, String(spot.id)).toBeLessThanOrEqual(2);
      expect(distance, String(spot.id)).toBeGreaterThan(0.9);
      expect(Number.isInteger(spot.exitYaw) && spot.exitYaw >= 0 && spot.exitYaw <= 0xffff).toBe(
        true,
      );
    }
  });

  it('legt den Anker jedes Verstecks in dessen Quader und den Sehschlitz davor ins Freie', () => {
    for (const spot of hideSpots) {
      const anchor: Aabb = {
        min: [spot.anchor[0] - 0.01, spot.anchor[1], spot.anchor[2] - 0.01],
        max: [spot.anchor[0] + 0.01, spot.anchor[1] + 0.5, spot.anchor[2] + 0.01],
      };
      const around = hulls.filter((box) => box.id !== 'ground' && overlaps(anchor, box));
      expect(around, String(spot.id)).toHaveLength(1);
      expect(around[0]!.id).toMatch(/^(closet|crate)-/);
      const [ox, oy, oz] = spot.slit.origin;
      const eye: Aabb = {
        min: [ox - 0.01, oy - 0.01, oz - 0.01],
        max: [ox + 0.01, oy + 0.01, oz + 0.01],
      };
      expect(
        hulls.filter((box) => overlaps(eye, box)),
        String(spot.id),
      ).toEqual([]);
      // Der Schlitz schaut vom Versteck weg zum Ausgang hin.
      const toExit = [spot.exit[0] - spot.anchor[0], spot.exit[2] - spot.anchor[2]];
      const toSlit = [ox - spot.anchor[0], oz - spot.anchor[2]];
      expect(toExit[0]! * toSlit[0]! + toExit[1]! * toSlit[1]!).toBeGreaterThan(0);
      expect(spot.slit.yaw).toBe(spot.exitYaw);
      expect(spot.slit.halfAngle).toBeGreaterThan(0);
      expect(spot.slit.halfAngle).toBeLessThan(16384);
      expect(spot.slit.halfPitch).toBeGreaterThan(0);
      expect(spot.slit.halfPitch).toBeLessThan(16384);
    }
  });

  it('hat einen Raum ohne Öffnung: Aus seinem Inneren trifft jede Richtung nach wenigen Metern eine Wand', () => {
    const { inside, outside, center, halfExtents } = FOGTEST_MARKS.sealedRoom;
    const eye: Vec3 = [inside[0], inside[1] + 1.6, inside[2]];
    // Die Figur passt hinein und steckt in nichts.
    expect(hulls.filter((box) => box.id !== 'ground' && overlaps(bodyAt(inside), box))).toEqual([]);
    expect(hulls.filter((box) => box.id !== 'ground' && overlaps(bodyAt(outside), box))).toEqual(
      [],
    );
    let seed = 0x5eed1234;
    const next = (): number => {
      seed ^= seed << 13;
      seed ^= seed >>> 17;
      seed ^= seed << 5;
      return (seed >>> 0) / 0x100000000;
    };
    for (let i = 0; i < 5000; i++) {
      // Gleichmäßig verteilte Richtungen, dazu genau die Achsen und Raumecken.
      const z = 2 * next() - 1;
      const angle = 2 * Math.PI * next();
      const r = Math.sqrt(1 - z * z);
      const dir = [r * Math.cos(angle), z, r * Math.sin(angle)];
      const to: Vec3 = [eye[0] + dir[0]! * 50, eye[1] + dir[1]! * 50, eye[2] + dir[2]! * 50];
      expect(segmentHit(eye, to)).toBeLessThan(5);
    }
    for (const dx of [-1, 0, 1]) {
      for (const dy of [-1, 0, 1]) {
        for (const dz of [-1, 0, 1]) {
          if (dx === 0 && dy === 0 && dz === 0) continue;
          const to: Vec3 = [
            center[0] + dx * (halfExtents[0] + 20),
            center[1] + dy * (halfExtents[1] + 20),
            center[2] + dz * (halfExtents[2] + 20),
          ];
          expect(segmentHit(eye, to), `${dx},${dy},${dz}`).toBeLessThan(5);
        }
      }
    }
    // 5 m daneben steht der Beobachter im selben Haus und sieht nur die Wand.
    expect(Math.hypot(outside[0] - inside[0], outside[2] - inside[2])).toBe(5);
    expect(segmentHit([outside[0], 1.6, outside[2]], eye)).toBeLessThan(5);
  });

  it('hat genau eine freie Achse über 300 m: die Straße bei x = 0', () => {
    const { from, to } = FOGTEST_MARKS.axis;
    expect(Math.hypot(to[0] - from[0], to[2] - from[2])).toBeGreaterThanOrEqual(300);
    for (const x of [-4, -2, 0, 2, 4]) {
      for (const y of [0.1, 1, 1.8]) {
        expect(segmentHit([x, y, from[2]], [x, y, to[2]]), `${x}/${y}`).toBe(
          Number.POSITIVE_INFINITY,
        );
      }
    }
    // Jede andere Straße und jeder Randstreifen ist auf jeder Spur nach höchstens 200 m versperrt.
    for (const street of [-128, -64, 0, 64, 128]) {
      for (let lane = -11.5; lane <= 11.5; lane += 0.5) {
        expect(
          segmentHit([-190, 1, street + lane], [190, 1, street + lane]),
          `z=${street}+${lane}`,
        ).toBeLessThan(200);
        if (street !== 0) {
          expect(
            segmentHit([street + lane, 1, -190], [street + lane, 1, 190]),
            `x=${street}+${lane}`,
          ).toBeLessThan(200);
        }
      }
    }
    for (let lane = 180.5; lane <= 191; lane += 0.5) {
      for (const sign of [-1, 1]) {
        expect(segmentHit([-190, 1, sign * lane], [190, 1, sign * lane])).toBeLessThan(200);
        expect(segmentHit([sign * lane, 1, -190], [sign * lane, 1, 190])).toBeLessThan(200);
      }
    }
  });

  it('stellt Crew und Polizei getrennt auf, ohne Sicht aufeinander und nicht in Geometrie', () => {
    const crew = level.spawns.filter((spawn) => spawn.side === 'crew');
    const police = level.spawns.filter((spawn) => spawn.side === 'police');
    expect(crew).toHaveLength(8);
    expect(police).toHaveLength(8);
    // Reihenfolge: erst Crew, dann Polizei.
    expect(level.spawns.slice(0, 8).every((spawn) => spawn.side === 'crew')).toBe(true);
    for (const spawn of level.spawns) {
      expect(
        hulls.filter((box) => box.id !== 'ground' && overlaps(bodyAt(spawn.position), box)),
      ).toEqual([]);
      expect(spawn.position[1]).toBeGreaterThan(level.killY);
    }
    for (const robber of crew) {
      for (const cop of police) {
        const a: Vec3 = [robber.position[0], 1.6, robber.position[2]];
        const b: Vec3 = [cop.position[0], 1.6, cop.position[2]];
        expect(Math.hypot(a[0] - b[0], a[2] - b[2])).toBeGreaterThan(150);
        expect(segmentHit(a, b)).toBeLessThan(150);
      }
    }
  });

  it('hat beleuchtete Zonen innerhalb der Grenzen', () => {
    const zones = level.lightZones ?? [];
    expect(zones.length).toBeGreaterThan(0);
    for (const zone of zones) {
      for (const axis of [0, 2]) {
        expect(Math.abs(zone.center[axis]!) + zone.halfExtents[axis]!).toBeLessThanOrEqual(192);
      }
    }
  });

  it('besteht nur aus Zahlen, die jede Engine gleich rechnet (kein NaN, keine Winkel zur Laufzeit)', () => {
    const rotations = new Set(
      level.boxes.flatMap((box) => (box.rotation ? [box.rotation.join()] : [])),
    );
    // Genau die zwei festen Quaternionen der Rampen.
    expect(rotations.size).toBe(2);
    for (const box of level.boxes) {
      for (const value of [...box.center, ...box.halfExtents]) {
        expect(Number.isFinite(value), box.id).toBe(true);
      }
    }
  });
});

describe('Namen für Outfits, Gegenstände und Container', () => {
  it('kennt je zwei Outfits pro Seite, Uniformen ab 32', () => {
    const entries = Object.entries(OUTFITS).map(([id, def]) => [Number(id), def] as const);
    expect(entries.filter(([, def]) => def.side === 'crew')).toHaveLength(2);
    expect(entries.filter(([, def]) => def.side === 'police')).toHaveLength(2);
    for (const [id, def] of entries) {
      expect(id >= POLICE_OUTFIT_MIN).toBe(def.side === 'police');
      expect(id).toBeLessThan(64);
      expect(isTextKey(def.nameKey), def.nameKey).toBe(true);
    }
    expect(OUTFITS[defaultOutfit('crew')]!.side).toBe('crew');
    expect(OUTFITS[defaultOutfit('police')]!.side).toBe('police');
  });

  it('nennt für jeden Gegenstand und jede Container-Art nur einen Namen, keinen Wert', () => {
    for (const [id, def] of Object.entries(ITEMS)) {
      expect(Number(id)).toBeGreaterThan(0);
      expect(Number(id)).toBeLessThanOrEqual(0xffff);
      expect(Object.keys(def)).toEqual(['nameKey']);
      expect(isTextKey(def.nameKey), def.nameKey).toBe(true);
    }
    for (const [id, def] of Object.entries(CONTAINER_KINDS)) {
      expect(Number(id)).toBeGreaterThan(0);
      expect(Number(id)).toBeLessThanOrEqual(255);
      expect(Object.keys(def).sort()).toEqual(['nameKey', 'size']);
      expect(['small', 'large']).toContain(def.size);
      expect(isTextKey(def.nameKey), def.nameKey).toBe(true);
    }
    expect(Object.values(CONTAINER_KINDS).some((def) => def.size === 'small')).toBe(true);
    expect(Object.values(CONTAINER_KINDS).some((def) => def.size === 'large')).toBe(true);
  });
});
