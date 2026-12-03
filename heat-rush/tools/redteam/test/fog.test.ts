import { FOGTEST_LEVEL, FOGTEST_MARKS } from '@heatrush/content';
import {
  EntityKind,
  EventType,
  ID_SELF,
  ShotImpact,
  emptySelfState,
  encodeServerMessage,
  fullEntityRecord,
  fullSelfMask,
  packLook,
  quantizePos,
} from '@heatrush/protocol';
import { describe, expect, it } from 'vitest';
import {
  EspClient,
  FogClient,
  LagFaker,
  NavGrid,
  PositionScanner,
  SoundLocator,
  TargetGuesser,
  aimFromCamera,
  findPosition,
  seededRandom,
} from '../src/index';

const SPOT = { x: -20.03, y: 0.05, z: -46.5 };

function snapshotWith(x: number, y: number, z: number): Uint8Array {
  const self = {
    ...emptySelfState(),
    state: { x: 1, y: 2, z: 3, vx: 0, vy: 0, vz: 0, flags: 1 },
  };
  return encodeServerMessage({
    type: 'snapshot',
    tick: 7,
    lead: 1,
    // Seit Protokoll 5: ganzer eigener Zustand zu Fuß (ohne Drive).
    selfMask: fullSelfMask(self),
    self,
    removed: [],
    entities: [
      fullEntityRecord(300, {
        kind: EntityKind.Character,
        x: quantizePos(x),
        y: quantizePos(y),
        z: quantizePos(z),
        yaw: 0,
        pose: 0,
        status: 0,
        look: packLook({ weapon: 0, outfit: 32, loot: 0, hot: false, heat: 0 }),
        activity: 0,
        left: 0,
      }),
    ],
    vehicles: [],
    objects: [],
    team: [],
  });
}

describe('Suche nach Positionen in Rohbytes', () => {
  it('findet eine Position als i24/i16/i24 im Datensatz einer Figur', () => {
    const hits = findPosition(snapshotWith(SPOT.x, SPOT.y, SPOT.z), SPOT);
    expect(hits).toHaveLength(1);
    expect(hits[0]!.encoding).toBe('i24');
    expect(hits[0]!.x).toBeCloseTo(SPOT.x, 1);
  });

  it('findet eine Position als drei f32 (eigener Zustand, Schuss-Spur)', () => {
    const self = findPosition(snapshotWith(50, 0, 50), { x: 1, y: 2, z: 3 });
    expect(self.map((hit) => hit.encoding)).toEqual(['f32']);
    const shot = encodeServerMessage({
      type: 'events',
      tick: 9,
      events: [
        {
          type: EventType.Shot,
          shooter: ID_SELF,
          weapon: 1,
          ox: SPOT.x,
          oy: SPOT.y,
          oz: SPOT.z,
          ex: 4,
          ey: 1,
          ez: 9,
          impact: ShotImpact.World,
        },
      ],
    });
    expect(findPosition(shot, SPOT).map((hit) => hit.encoding)).toEqual(['f32']);
    expect(findPosition(shot, { x: 4, y: 1, z: 9 })).toHaveLength(1);
  });

  it('findet nichts, wenn die Figur 10 cm daneben steht, und nichts in zufälligen Bytes', () => {
    expect(findPosition(snapshotWith(SPOT.x + 0.1, SPOT.y, SPOT.z), SPOT)).toEqual([]);
    expect(findPosition(snapshotWith(SPOT.x, SPOT.y + 0.1, SPOT.z), SPOT)).toEqual([]);
    expect(findPosition(snapshotWith(SPOT.x, SPOT.y, SPOT.z - 0.1), SPOT)).toEqual([]);
    const random = seededRandom(42);
    const noise = Uint8Array.from({ length: 200_000 }, () => Math.floor(random() * 256));
    expect(findPosition(noise, SPOT)).toEqual([]);
  });

  it('sucht viele Ziele in einem Durchgang und nennt, welches getroffen wurde', () => {
    const scanner = new PositionScanner();
    scanner.setTargets([
      { id: 5, x: 100, y: 0, z: 100 },
      { id: 9, ...SPOT },
      { id: 11, x: Number.NaN, y: 0, z: 0 },
    ]);
    const hits = scanner.scan(snapshotWith(SPOT.x, SPOT.y, SPOT.z));
    expect(hits.map((hit) => hit.id)).toEqual([9]);
    scanner.setTargets([]);
    expect(scanner.scan(snapshotWith(SPOT.x, SPOT.y, SPOT.z))).toEqual([]);
  });
});

describe('EspClient und FogClient', () => {
  it('hebt jedes Byte auf, führt Buch über Handles und findet die Lage wieder', () => {
    const esp = new EspClient();
    esp.receive(snapshotWith(SPOT.x, SPOT.y, SPOT.z));
    expect(esp.entities.size).toBe(1);
    expect(esp.seen.get(300)).toEqual({ firstTick: 7, lastTick: 7, records: 1 });
    expect(esp.maxEntities).toBe(1);
    expect(esp.findPosition(SPOT)).toHaveLength(1);
    expect(esp.findPosition(SPOT, { from: 8 })).toHaveLength(0);
    expect(esp.entityPosition(300)!.x).toBeCloseTo(SPOT.x, 1);
    expect(esp.bytesBetween(7, 7).byteLength).toBe(esp.raw[0]!.bytes.byteLength);
  });

  it('zählt ungültige Pakete, statt zu werfen, und sendet Eingaben mit steigender Tick-Nummer', () => {
    const client = new FogClient({ inputLead: 3 });
    const sent: Uint8Array[] = [];
    client.attach((bytes) => sent.push(bytes));
    client.receive(new Uint8Array([0x82, 1, 2]));
    expect(client.protocolErrors).toBe(1);
    client.receive(snapshotWith(0, 0, 0));
    expect(client.tick).toBe(7);
    expect(client.input()).toBe(10);
    expect(client.input()).toBe(11);
    expect(client.input({ tick: 40 })).toBe(40);
    expect(sent).toHaveLength(3);
  });
});

describe('Wegenetz und Bots', () => {
  const nav = new NavGrid(FOGTEST_LEVEL);

  it('führt durch die Haustür ins Haus und kennt die Tür auf dem Weg', () => {
    const street = nav.nearestFree(-32, -60);
    const inside = nav.nearestFree(-32, -40);
    const path = nav.path(street, inside)!;
    expect(path.length).toBeGreaterThanOrEqual(20);
    expect(path.length).toBeLessThan(30);
    const doors = new Set(path.map((node) => nav.doorOf(node)).filter((id) => id !== 0));
    expect(doors.size).toBe(1);
    // Kein Knoten des Wegs liegt in einer Wand.
    for (const node of path) expect(nav.isFree(node)).toBe(true);
  });

  it('erreicht den Raum ohne Öffnung nicht', () => {
    const [x, , z] = FOGTEST_MARKS.sealedRoom.inside;
    const inside = nav.nodeAt(x, z);
    expect(nav.isFree(inside)).toBe(true);
    expect(nav.reachable(nav.nearestFree(0, 0), inside)).toBe(false);
    expect(nav.path(nav.nearestFree(0, 0), inside)).toBeNull();
  });

  it('findet einen Weg quer durch das ganze Level und wählt nur erreichbare Ziele', () => {
    const from = nav.nearestFree(-64, -64);
    const path = nav.path(from, nav.nearestFree(150, 185))!;
    expect(path.length).toBeGreaterThan(250);
    const random = seededRandom(3);
    for (let round = 0; round < 50; round++) {
      const node = nav.randomNode(random, { minX: -56, maxX: 56, minZ: -56, maxZ: 56 }, from);
      expect(nav.reachable(from, node)).toBe(true);
      expect(Math.abs(nav.nodeX(node))).toBeLessThanOrEqual(56);
    }
  });

  it('zielt mit der Schulterkamera: geradeaus nach Norden ist der Blick leicht nach links', () => {
    const aim = aimFromCamera({ x: 0, y: 0, z: 0 }, { x: 0, y: 1.6, z: 20 });
    // Die Kamera sitzt 0,5 m rechts: Der Blick muss etwas nach links (Yaw knapp unter 65536).
    expect(aim.yaw).toBeGreaterThan(65536 - 400);
    expect(Math.abs(aim.pitch)).toBeLessThan(50);
  });
});

describe('Angriffe', () => {
  it('TargetGuesser rät nur IDs, die der Client nicht hält, und immer mit neuer Tastenflanke', () => {
    const client = new FogClient();
    client.receive(snapshotWith(0, 0, 0));
    const attack = new TargetGuesser();
    for (let frame = 0; frame < 40; frame++) {
      const fields = attack.frame(client, frame);
      if (frame % 2 === 0) expect(fields.buttons ?? 0).toBe(0);
      else expect(fields.target).not.toBe(300);
    }
    expect(attack.guessed).toHaveLength(20);
    expect(new Set(attack.guessed).size).toBeGreaterThan(15);
  });

  it('LagFaker lässt den Rückstand langsam wachsen und bestätigt nie die Zukunft', () => {
    const client = new FogClient();
    const attack = new LagFaker(10);
    let last = 0;
    for (let tick = 1; tick <= 60; tick++) {
      client.tick = tick;
      const ack = attack.frame(client).ackTick!;
      expect(ack).toBeGreaterThanOrEqual(last);
      expect(ack).toBeLessThanOrEqual(tick);
      last = ack;
    }
    expect(60 - last).toBe(10);
  });

  it('SoundLocator mittelt Sektoren zu einer Richtung', () => {
    const client = new FogClient();
    const locator = new SoundLocator().listen(client);
    const sound = (sector: number) => ({
      type: EventType.Sound,
      kind: 1 as const,
      sector,
      range: 1 as const,
      volume: 2,
    });
    client.receive(
      encodeServerMessage({ type: 'events', tick: 3, events: [sound(0), sound(0), sound(1)] }),
    );
    expect(locator.heard).toHaveLength(3);
    expect(locator.bearing()!).toBeGreaterThan(5);
    expect(locator.bearing()!).toBeLessThan(10);
    expect(locator.bearing(4, 9)).toBeNull();
    expect(SoundLocator.errorDegrees(350, 10)).toBe(20);
  });
});
