import { describe, expect, it } from 'vitest';
import {
  ACTION_MESSAGE_BYTES,
  ACTION_OK,
  ActionError,
  ActionKind,
  ArrestKind,
  BUTTON_MASK,
  Button,
  ClientOp,
  ENTITY_PITCH_MAX,
  EntityFlag,
  EventType,
  Faction,
  HitZone,
  INPUT_MESSAGE_BYTES,
  InputDevice,
  KickReason,
  LEAD_UNKNOWN,
  MAX_CLIENT_MESSAGE_BYTES,
  MAX_EVENTS_PER_MESSAGE,
  MAX_HEAT,
  MAX_NAME_CHARS,
  MAX_SNAPSHOT_ENTITIES,
  MAX_TICKET_BYTES,
  PITCH_LIMIT,
  PROTOCOL_VERSION,
  PlayerStatus,
  ProtocolError,
  SNAPSHOT_RATE,
  SelfFlag,
  ServerOp,
  ShotImpact,
  StateFlag,
  TICK_MS,
  TICK_RATE,
  WEAPON_SLOTS,
  decodeClientMessage,
  decodeServerMessage,
  encodeClientMessage,
  encodeServerMessage,
  isValidLook,
  packEntityPitch,
  packLook,
  peekHelloVersion,
  unpackEntityPitch,
  unpackLook,
  type ActionCode,
  type ActionMessage,
  type ClientMessage,
  type EventsMessage,
  type HelloMessage,
  type InputMessage,
  type PlayerEntity,
  type SelfState,
  type ServerEvent,
  type ServerMessage,
  type SnapshotMessage,
  type WelcomeMessage,
} from '../src/index';

const hello: HelloMessage = {
  type: 'hello',
  protocolVersion: PROTOCOL_VERSION,
  device: InputDevice.MouseKeyboard,
  ticket: 'abc.äöü',
};

const input: InputMessage = {
  type: 'input',
  tick: 42,
  ackTick: 1234,
  viewDelay: 48,
  moveX: -127,
  moveZ: 127,
  yaw: 65535,
  pitch: -PITCH_LIMIT,
  buttons: BUTTON_MASK,
  slot: WEAPON_SLOTS - 1,
  target: 65535,
};

const action: ActionMessage = {
  type: 'action',
  requestId: 65535,
  kind: ActionKind.Respawn,
  a: 0xffffffff,
  b: 7,
};

/** Kodiert eine Nachricht und verändert danach gezielt einzelne Bytes. */
const tamperClient = (message: ClientMessage, mutate: (view: DataView) => void): Uint8Array => {
  const bytes = encodeClientMessage(message);
  mutate(new DataView(bytes.buffer));
  return bytes;
};
const tamperServer = (message: ServerMessage, mutate: (view: DataView) => void): Uint8Array => {
  const bytes = encodeServerMessage(message);
  mutate(new DataView(bytes.buffer));
  return bytes;
};

function xorshift(seedInit: number): () => number {
  let seed = seedInit;
  return () => {
    // xorshift32: deterministisch, damit der Test reproduzierbar bleibt
    seed ^= seed << 13;
    seed ^= seed >>> 17;
    seed ^= seed << 5;
    return (seed >>> 0) / 0x100000000;
  };
}

/**
 * Fuzzing für einen Decoder. Zwei Quellen: reine Zufallsbytes (die Hälfte mit gültigem Opcode)
 * und gültige Nachrichten mit zufällig veränderten, abgeschnittenen oder angehängten Bytes.
 * Erlaubt sind genau zwei Ausgänge: ProtocolError, oder die Nachricht ist gültig. Gültig heißt
 * auch: Kodiert man das Ergebnis wieder, kommen exakt dieselben Bytes heraus. Der Decoder nimmt
 * also nie etwas an, das er anders versteht, als es gesendet wurde.
 */
function fuzz<T>(
  seedInit: number,
  opcodes: readonly number[],
  samples: readonly Uint8Array[],
  decode: (bytes: Uint8Array) => T,
  encode: (message: T) => Uint8Array,
): { accepted: number; rejected: number } {
  const next = xorshift(seedInit);
  const pick = (count: number): number => Math.floor(next() * count);
  let accepted = 0;
  let rejected = 0;
  const run = (bytes: Uint8Array): void => {
    let message: T;
    try {
      message = decode(bytes);
    } catch (error) {
      expect(error).toBeInstanceOf(ProtocolError);
      rejected++;
      return;
    }
    expect(Array.from(encode(message))).toEqual(Array.from(bytes));
    accepted++;
  };

  for (let i = 0; i < 6000; i++) {
    const length = pick(64);
    const bytes = new Uint8Array(length);
    for (let j = 0; j < length; j++) bytes[j] = pick(256);
    // Die Hälfte der Fälle beginnt mit einem gültigen Opcode, um tiefer in den Decoder zu kommen.
    if (length > 0 && next() < 0.5) bytes[0] = opcodes[pick(opcodes.length)]!;
    run(bytes);
  }
  for (let i = 0; i < 12000; i++) {
    const sample = samples[pick(samples.length)]!;
    const mode = next();
    let bytes: Uint8Array;
    if (mode < 0.1) {
      bytes = sample.slice(0, pick(sample.length));
    } else if (mode < 0.2) {
      bytes = new Uint8Array(sample.length + 1 + pick(4));
      bytes.set(sample);
      for (let j = sample.length; j < bytes.length; j++) bytes[j] = pick(256);
    } else {
      bytes = sample.slice();
      const flips = 1 + pick(3);
      for (let j = 0; j < flips; j++) bytes[pick(bytes.length)] = pick(256);
    }
    run(bytes);
  }
  return { accepted, rejected };
}

describe('Client-Nachrichten', () => {
  it('kodiert und dekodiert Hello verlustfrei, für jedes Eingabegerät', () => {
    for (const device of Object.values(InputDevice)) {
      const message: HelloMessage = { ...hello, device };
      expect(decodeClientMessage(encodeClientMessage(message))).toEqual(message);
    }
    // Opcode, Version, Gerät, Längenfeld, dann das Ticket
    const bytes = encodeClientMessage({ ...hello, device: InputDevice.Gamepad, ticket: 'ab' });
    expect(Array.from(bytes)).toEqual([ClientOp.Hello, PROTOCOL_VERSION, 0, 3, 2, 0, 97, 98]);
  });

  it('kodiert und dekodiert Input verlustfrei in genau 21 Byte', () => {
    const bytes = encodeClientMessage(input);
    expect(INPUT_MESSAGE_BYTES).toBe(21);
    expect(bytes.byteLength).toBe(INPUT_MESSAGE_BYTES);
    expect(decodeClientMessage(bytes)).toEqual(input);
    const other: InputMessage = {
      type: 'input',
      tick: 0xffffffff,
      ackTick: 0,
      viewDelay: 0,
      moveX: 127,
      moveZ: -127,
      yaw: 0,
      pitch: PITCH_LIMIT,
      buttons: 0,
      slot: 0,
      target: 0,
    };
    expect(decodeClientMessage(encodeClientMessage(other))).toEqual(other);
  });

  it('nimmt jede der acht Tasten einzeln und jeden Wert für viewDelay an', () => {
    const bits = Object.values(Button);
    expect(bits).toEqual([1, 2, 4, 8, 16, 32, 64, 128]);
    for (const bit of bits) {
      const message: InputMessage = { ...input, buttons: bit };
      expect(decodeClientMessage(encodeClientMessage(message))).toEqual(message);
    }
    for (let viewDelay = 0; viewDelay <= 255; viewDelay++) {
      const message: InputMessage = { ...input, viewDelay };
      expect(decodeClientMessage(encodeClientMessage(message))).toEqual(message);
    }
    for (let slot = 0; slot < WEAPON_SLOTS; slot++) {
      const message: InputMessage = { ...input, slot };
      expect(decodeClientMessage(encodeClientMessage(message))).toEqual(message);
    }
  });

  it('kodiert und dekodiert Action verlustfrei in genau 12 Byte', () => {
    const bytes = encodeClientMessage(action);
    expect(ACTION_MESSAGE_BYTES).toBe(12);
    expect(bytes.byteLength).toBe(ACTION_MESSAGE_BYTES);
    expect(decodeClientMessage(bytes)).toEqual(action);
    const plain: ActionMessage = { ...action, requestId: 0, a: 0, b: 0 };
    expect(decodeClientMessage(encodeClientMessage(plain))).toEqual(plain);
  });

  it('lehnt leere und zu große Nachrichten ab', () => {
    expect(() => decodeClientMessage(new Uint8Array(0))).toThrow(ProtocolError);
    // Die Größengrenze selbst greift, nicht erst ein späterer Formatfehler.
    expect(() => decodeClientMessage(new Uint8Array(MAX_CLIENT_MESSAGE_BYTES + 1))).toThrow(
      /zu groß/,
    );
    // Das größte erlaubte Hello passt genau in die Grenze.
    const largest = encodeClientMessage({ ...hello, ticket: 'x'.repeat(MAX_TICKET_BYTES) });
    expect(largest.byteLength).toBe(MAX_CLIENT_MESSAGE_BYTES);
    expect(decodeClientMessage(largest).type).toBe('hello');
    // Vorgabe: Die größte Client-Nachricht hat höchstens 1.000 Bytes (1 kB). Eingaben und
    // Aktionen sind ohnehin viel kleiner.
    expect(MAX_TICKET_BYTES).toBe(960);
    expect(MAX_CLIENT_MESSAGE_BYTES).toBe(966);
    expect(MAX_CLIENT_MESSAGE_BYTES).toBeLessThanOrEqual(1000);
    expect(INPUT_MESSAGE_BYTES).toBeLessThan(MAX_CLIENT_MESSAGE_BYTES);
    expect(ACTION_MESSAGE_BYTES).toBeLessThan(MAX_CLIENT_MESSAGE_BYTES);
  });

  it('lehnt unbekannte Nachrichtentypen ab (z. B. eine erfundene "SetPosition"-Nachricht)', () => {
    const fake = new Uint8Array(13);
    fake[0] = 0x10;
    expect(() => decodeClientMessage(fake)).toThrow(/Unbekannter Nachrichtentyp/);
    expect(() => decodeClientMessage(new Uint8Array([0x04]))).toThrow(/Unbekannter Nachrichtentyp/);
    // Server-Opcodes sind vom Client aus ebenfalls ungültig.
    for (const message of [
      { type: 'kick', reason: KickReason.Shutdown },
      { type: 'actionResult', requestId: 1, code: ACTION_OK },
      { type: 'events', tick: 1, events: [{ type: EventType.Died, victim: 1 }] },
    ] satisfies ServerMessage[]) {
      expect(() => decodeClientMessage(encodeServerMessage(message))).toThrow(ProtocolError);
    }
  });

  it('lehnt abgeschnittene Nachrichten und angehängte Bytes ab', () => {
    for (const message of [hello, input, action]) {
      const bytes = encodeClientMessage(message);
      for (let length = 1; length < bytes.length; length++) {
        expect(() => decodeClientMessage(bytes.subarray(0, length)), message.type).toThrow(
          ProtocolError,
        );
      }
      const extended = new Uint8Array(bytes.length + 1);
      extended.set(bytes);
      expect(() => decodeClientMessage(extended), message.type).toThrow(ProtocolError);
    }
    const helloExtended = new Uint8Array(encodeClientMessage(hello).length + 3);
    helloExtended.set(encodeClientMessage(hello));
    expect(() => decodeClientMessage(helloExtended)).toThrow(/Unerwartete Bytes/);
  });

  it('lehnt ein Input im alten Format der Version 1 (16 Byte) ab', () => {
    const old = new Uint8Array(16);
    old[0] = ClientOp.Input;
    old[1] = 1;
    expect(() => decodeClientMessage(old)).toThrow(/Falsche Länge/);
  });

  describe('ungültige Feldwerte im Input', () => {
    const rejects = (mutate: (view: DataView) => void, pattern: RegExp): void => {
      expect(() => decodeClientMessage(tamperClient(input, mutate))).toThrow(ProtocolError);
      expect(() => decodeClientMessage(tamperClient(input, mutate))).toThrow(pattern);
    };

    it('tick = 0', () => {
      rejects((v) => v.setUint32(1, 0, true), /tick/);
    });

    it('moveX = -128', () => {
      rejects((v) => v.setInt8(10, -128), /Bewegungsachse/);
    });

    it('moveZ = -128', () => {
      rejects((v) => v.setInt8(11, -128), /Bewegungsachse/);
    });

    it('Pitch über und unter der Grenze', () => {
      rejects((v) => v.setInt16(14, PITCH_LIMIT + 1, true), /Pitch/);
      rejects((v) => v.setInt16(14, -PITCH_LIMIT - 1, true), /Pitch/);
      rejects((v) => v.setInt16(14, -32768, true), /Pitch/);
    });

    it('jedes unbekannte Tasten-Bit (z. B. ein erfundenes "Fly")', () => {
      for (let bit = 8; bit < 16; bit++) {
        rejects((v) => v.setUint16(16, 1 << bit, true), /Tasten/);
        rejects((v) => v.setUint16(16, BUTTON_MASK | (1 << bit), true), /Tasten/);
      }
      rejects((v) => v.setUint16(16, 0xffff, true), /Tasten/);
    });

    it('Waffen-Slot außerhalb von 0 bis 3', () => {
      for (const slot of [WEAPON_SLOTS, WEAPON_SLOTS + 1, 128, 255]) {
        rejects((v) => v.setUint8(18, slot), /Waffen-Slot/);
      }
    });
  });

  it('lehnt ein Hello mit unbekanntem Eingabegerät ab', () => {
    for (const device of [0, 4, 5, 128, 255]) {
      const bytes = tamperClient(hello, (v) => v.setUint8(3, device));
      expect(() => decodeClientMessage(bytes), String(device)).toThrow(/Eingabegerät/);
    }
  });

  it('lehnt ein Hello mit zu langem Ticket oder kaputtem UTF-8 ab', () => {
    const tooLong = new Uint8Array(1 + 2 + 1 + 2 + 10);
    const view = new DataView(tooLong.buffer);
    view.setUint8(0, ClientOp.Hello);
    view.setUint16(1, PROTOCOL_VERSION, true);
    view.setUint8(3, InputDevice.MouseKeyboard);
    view.setUint16(4, MAX_TICKET_BYTES + 1, true);
    expect(() => decodeClientMessage(tooLong)).toThrow(/String zu lang/);
    expect(() =>
      encodeClientMessage({ ...hello, ticket: 'x'.repeat(MAX_TICKET_BYTES + 1) }),
    ).toThrow(ProtocolError);

    const badUtf8 = new Uint8Array([ClientOp.Hello, PROTOCOL_VERSION, 0, 1, 2, 0, 0xff, 0xfe]);
    expect(() => decodeClientMessage(badUtf8)).toThrow(/UTF-8/);
    // Überlange Kodierung von "/" (0xC0 0xAF): klassischer Trick, um Filter zu umgehen
    const overlong = new Uint8Array([ClientOp.Hello, PROTOCOL_VERSION, 0, 1, 2, 0, 0xc0, 0xaf]);
    expect(() => decodeClientMessage(overlong)).toThrow(/UTF-8/);
  });

  it('lehnt ein Hello im alten Format der Version 1 ab und liest trotzdem dessen Version', () => {
    // Version 1 hatte kein Geräte-Byte: Opcode, Version, Längenfeld, Ticket.
    const ticket = new TextEncoder().encode('t'.repeat(200));
    const old = new Uint8Array(5 + ticket.length);
    const view = new DataView(old.buffer);
    view.setUint8(0, ClientOp.Hello);
    view.setUint16(1, 1, true);
    view.setUint16(3, ticket.length, true);
    old.set(ticket, 5);
    expect(() => decodeClientMessage(old)).toThrow(ProtocolError);
    expect(peekHelloVersion(old)).toBe(1);

    expect(peekHelloVersion(encodeClientMessage(hello))).toBe(PROTOCOL_VERSION);
    expect(peekHelloVersion(encodeClientMessage({ ...hello, protocolVersion: 0xabcd }))).toBe(
      0xabcd,
    );
    // Kein Hello oder zu kurz für eine Version
    expect(peekHelloVersion(encodeClientMessage(input))).toBeNull();
    expect(peekHelloVersion(new Uint8Array([ClientOp.Hello, 1]))).toBeNull();
    expect(peekHelloVersion(new Uint8Array(0))).toBeNull();
  });

  it('lehnt eine Action mit unbekannter Art ab', () => {
    for (const kind of [0, 2, 3, 127, 255]) {
      const bytes = tamperClient(action, (v) => v.setUint8(3, kind));
      expect(() => decodeClientMessage(bytes), String(kind)).toThrow(/Unbekannte Aktion/);
    }
  });

  it('lehnt eine Action mit falscher Länge ab', () => {
    const bytes = encodeClientMessage(action);
    expect(() => decodeClientMessage(bytes.subarray(0, 11))).toThrow(/Falsche Länge/);
    expect(() => decodeClientMessage(new Uint8Array([...bytes, 0]))).toThrow(/Falsche Länge/);
  });

  it('wirft bei zufälligen und bei verfälschten Bytes ausschließlich ProtocolError (Fuzzing)', () => {
    const samples = [
      encodeClientMessage(hello),
      encodeClientMessage({ ...hello, device: InputDevice.Touch, ticket: 'x'.repeat(40) }),
      encodeClientMessage(input),
      encodeClientMessage({ ...input, buttons: Button.Fire | Button.Aim, slot: 1, pitch: 100 }),
      encodeClientMessage(action),
    ];
    const result = fuzz(
      0x12345678,
      Object.values(ClientOp),
      samples,
      decodeClientMessage,
      encodeClientMessage,
    );
    // Gegenprobe: Der Lauf hat beide Ausgänge wirklich erreicht.
    expect(result.rejected).toBeGreaterThan(5000);
    expect(result.accepted).toBeGreaterThan(500);
  });
});

describe('Server-Nachrichten', () => {
  const state = { x: 1.5, y: 0.25, z: -3.75, vx: 0.5, vy: -1.5, vz: 2, flags: 1 };

  const welcome: WelcomeMessage = {
    type: 'welcome',
    protocolVersion: PROTOCOL_VERSION,
    playerId: 7,
    tickRate: 30,
    serverTick: 99,
    levelId: 1,
    yaw: 8192,
    faction: Faction.Police,
    resumed: true,
    state,
  };

  const self: SelfState = {
    state,
    health: 100,
    status: PlayerStatus.Stunned,
    statusTicks: 65535,
    heat: MAX_HEAT,
    slot: WEAPON_SLOTS - 1,
    ammo: 255,
    reserve: 65535,
    burst: 255,
    flags: SelfFlag.Protected | SelfFlag.Reloading,
  };

  const entity: PlayerEntity = {
    id: 1,
    x: 1,
    y: 2,
    z: 3,
    yaw: 100,
    pitch: -ENTITY_PITCH_MAX,
    flags: EntityFlag.Grounded | EntityFlag.Aiming,
    status: PlayerStatus.Jailed,
    look: packLook(3, Faction.Police),
  };

  const snapshot: SnapshotMessage = {
    type: 'snapshot',
    tick: 1000,
    lead: -3,
    self,
    entities: [
      entity,
      {
        id: 65535,
        x: -1000.5,
        y: 0,
        z: 1000.5,
        yaw: 65535,
        pitch: ENTITY_PITCH_MAX,
        flags: 0,
        status: PlayerStatus.Alive,
        look: packLook(0, Faction.Crew),
      },
    ],
  };

  const allEvents: ServerEvent[] = [
    {
      type: EventType.Shot,
      shooter: 65535,
      weapon: 5,
      ox: 1.5,
      oy: 1.25,
      oz: -3.5,
      ex: 100.25,
      ey: -0.5,
      ez: 42,
      impact: ShotImpact.Character,
    },
    { type: EventType.HitConfirm, zone: HitZone.Head, lethal: true },
    { type: EventType.Damage, amount: 255, fromYaw: 65535 },
    { type: EventType.Died, victim: 12 },
    { type: EventType.Arrested, suspect: 13, kind: ArrestKind.Taser },
    { type: EventType.Stunned, victim: 14 },
  ];
  const events: EventsMessage = { type: 'events', tick: 4242, events: allEvents };

  /** Ein Events-Paket mit genau einem Ereignis. Das Ereignis beginnt bei Byte 6. */
  const single = (event: ServerEvent): EventsMessage => ({
    type: 'events',
    tick: 1,
    events: [event],
  });
  const EVENT_AT = 6;
  /** Im Snapshot beginnt die erste Entität bei Byte 43. */
  const ENTITY_AT = 43;

  it('kodiert und dekodiert Welcome für beide Seiten, neu und nach einem Reconnect', () => {
    for (const faction of Object.values(Faction)) {
      for (const resumed of [false, true]) {
        const message: WelcomeMessage = { ...welcome, faction, resumed };
        expect(decodeServerMessage(encodeServerMessage(message))).toEqual(message);
      }
    }
    expect(encodeServerMessage(welcome).byteLength).toBe(41);
  });

  it('kodiert und dekodiert Snapshots mit eigenem Zustand und Entitäten', () => {
    const bytes = encodeServerMessage(snapshot);
    // Kopf 6, eigener Zustand 36, Anzahl 1, je Entität 20 Byte
    expect(bytes.byteLength).toBe(6 + 36 + 1 + 2 * 20);
    expect(decodeServerMessage(bytes)).toEqual(snapshot);

    const empty: SnapshotMessage = {
      type: 'snapshot',
      tick: 1,
      lead: LEAD_UNKNOWN,
      self: {
        state: { ...state, flags: StateFlag.Grounded | StateFlag.JumpHeld },
        health: 0,
        status: PlayerStatus.Alive,
        statusTicks: 0,
        heat: 0,
        slot: 0,
        ammo: 0,
        reserve: 0,
        burst: 0,
        flags: 0,
      },
      entities: [],
    };
    expect(decodeServerMessage(encodeServerMessage(empty))).toEqual(empty);
  });

  it('kodiert und dekodiert jeden Status, im eigenen Zustand und in Entitäten', () => {
    const statuses = Object.values(PlayerStatus);
    expect(statuses).toEqual([0, 1, 2, 3, 4, 5, 6]);
    for (const status of statuses) {
      const message: SnapshotMessage = {
        ...snapshot,
        self: { ...self, status },
        entities: [{ ...entity, status }],
      };
      expect(decodeServerMessage(encodeServerMessage(message))).toEqual(message);
    }
  });

  it('kodiert und dekodiert einen vollen Snapshot mit 255 Entitäten', () => {
    const entities = Array.from({ length: MAX_SNAPSHOT_ENTITIES }, (_, i) => ({
      ...entity,
      id: i + 1,
    }));
    const message: SnapshotMessage = { ...snapshot, entities };
    expect(decodeServerMessage(encodeServerMessage(message))).toEqual(message);
    expect(() => encodeServerMessage({ ...snapshot, entities: [...entities, entity] })).toThrow(
      ProtocolError,
    );
  });

  it('kodiert und dekodiert PlayerInfo und Kick', () => {
    const info = { type: 'playerInfo' as const, id: 3, name: 'Jörg 🚓' };
    expect(decodeServerMessage(encodeServerMessage(info))).toEqual(info);
    for (const reason of Object.values(KickReason)) {
      const kick = { type: 'kick' as const, reason };
      expect(decodeServerMessage(encodeServerMessage(kick))).toEqual(kick);
    }
  });

  it('überträgt in PlayerInfo nur ID und Namen, nie die Seite als Datenfeld', () => {
    // Aufbau: Opcode, id u16, Länge u16, Name. Kein Byte für die Seite.
    const bytes = encodeServerMessage({ type: 'playerInfo', id: 0x0102, name: 'Ben' });
    expect([...bytes]).toEqual([ServerOp.PlayerInfo, 0x02, 0x01, 3, 0, 0x42, 0x65, 0x6e]);
    expect(Object.keys(decodeServerMessage(bytes)).sort()).toEqual(['id', 'name', 'type']);
    // Der Encoder schreibt auch dann keine Seite, wenn ein Aufrufer sie mitgibt.
    const withFaction = { type: 'playerInfo' as const, id: 0x0102, name: 'Ben', faction: 1 };
    expect(encodeServerMessage(withFaction)).toEqual(bytes);
    // Das alte Format mit einem Byte für die Seite liest der Decoder nicht mehr.
    const old = new Uint8Array([ServerOp.PlayerInfo, 0x02, 0x01, 1, 3, 0, 0x42, 0x65, 0x6e]);
    expect(() => decodeServerMessage(old)).toThrow(ProtocolError);
  });

  it('kodiert und dekodiert jeden der sechs Ereignistypen', () => {
    expect(Object.values(EventType)).toEqual([1, 2, 3, 4, 5, 6]);
    expect(allEvents.map((event) => event.type)).toEqual(Object.values(EventType));
    for (const event of allEvents) {
      const message = single(event);
      expect(decodeServerMessage(encodeServerMessage(message)), String(event.type)).toEqual(
        message,
      );
    }
    // Alle zusammen in einem Paket, Reihenfolge bleibt erhalten.
    expect(decodeServerMessage(encodeServerMessage(events))).toEqual(events);
    // Shot ist das größte Ereignis: Typ-Byte plus 28 Byte.
    expect(encodeServerMessage(single(allEvents[0]!)).byteLength).toBe(EVENT_AT + 29);
  });

  it('kodiert und dekodiert die übrigen Werte der Ereignisfelder', () => {
    const variants: ServerEvent[] = [
      {
        type: EventType.Shot,
        shooter: 0,
        weapon: 1,
        ox: 0,
        oy: 0,
        oz: 0,
        ex: 0,
        ey: 0,
        ez: 0,
        impact: 0,
      },
      {
        type: EventType.Shot,
        shooter: 1,
        weapon: 2,
        ox: 0,
        oy: 0,
        oz: 0,
        ex: 1,
        ey: 1,
        ez: 1,
        impact: 1,
      },
      { type: EventType.HitConfirm, zone: HitZone.Torso, lethal: false },
      { type: EventType.HitConfirm, zone: HitZone.Legs, lethal: false },
      { type: EventType.Damage, amount: 0, fromYaw: 0 },
      { type: EventType.Arrested, suspect: 0, kind: ArrestKind.Surrender },
    ];
    const message: EventsMessage = { type: 'events', tick: 0xffffffff, events: variants };
    expect(decodeServerMessage(encodeServerMessage(message))).toEqual(message);
  });

  it('erlaubt höchstens 32 Ereignisse pro Paket', () => {
    expect(MAX_EVENTS_PER_MESSAGE).toBe(32);
    const died: ServerEvent = { type: EventType.Died, victim: 1 };
    const full: EventsMessage = {
      type: 'events',
      tick: 5,
      events: Array.from({ length: MAX_EVENTS_PER_MESSAGE }, () => died),
    };
    expect(decodeServerMessage(encodeServerMessage(full))).toEqual(full);
    expect(() => encodeServerMessage({ ...full, events: [...full.events, died] })).toThrow(
      ProtocolError,
    );
    // Von Hand gebaut: Zähler 33 mit 33 gültigen Ereignissen
    const bytes = new Uint8Array(6 + 33 * 3);
    bytes.set(encodeServerMessage(full));
    bytes[5] = 33;
    bytes.set([EventType.Died, 1, 0], 6 + 32 * 3);
    expect(() => decodeServerMessage(bytes)).toThrow(/Zu viele Ereignisse/);
    // Ein leeres Paket ist erlaubt.
    const none: EventsMessage = { type: 'events', tick: 5, events: [] };
    expect(decodeServerMessage(encodeServerMessage(none))).toEqual(none);
  });

  it('kodiert und dekodiert ActionResult für Erfolg und jeden Fehlercode', () => {
    const codes: ActionCode[] = [ACTION_OK, ...Object.values(ActionError)];
    expect(codes).toEqual([0, 1, 2, 3]);
    for (const code of codes) {
      const message = { type: 'actionResult' as const, requestId: 65535, code };
      expect(decodeServerMessage(encodeServerMessage(message))).toEqual(message);
    }
    expect(encodeServerMessage({ type: 'actionResult', requestId: 1, code: ACTION_OK })).toEqual(
      new Uint8Array([ServerOp.ActionResult, 1, 0, 0]),
    );
  });

  it('lehnt abgeschnittene Nachrichten und angehängte Bytes bei jedem Typ ab', () => {
    const messages: ServerMessage[] = [
      welcome,
      snapshot,
      { type: 'playerInfo', id: 3, name: 'Ben' },
      { type: 'kick', reason: KickReason.Timeout },
      events,
      { type: 'actionResult', requestId: 9, code: ActionError.Unsupported },
    ];
    for (const message of messages) {
      const bytes = encodeServerMessage(message);
      for (let length = 0; length < bytes.length; length++) {
        expect(() => decodeServerMessage(bytes.subarray(0, length)), message.type).toThrow(
          ProtocolError,
        );
      }
      const extended = new Uint8Array(bytes.length + 1);
      extended.set(bytes);
      expect(() => decodeServerMessage(extended), message.type).toThrow(ProtocolError);
    }
  });

  it('lehnt unbekannte Nachrichtentypen ab', () => {
    expect(() => decodeServerMessage(new Uint8Array([0x87, 0, 0, 0]))).toThrow(
      /Unbekannter Nachrichtentyp/,
    );
    // Client-Opcodes sind vom Server aus ebenfalls ungültig.
    expect(() => decodeServerMessage(encodeClientMessage(input))).toThrow(ProtocolError);
  });

  describe('ungültige Feldwerte', () => {
    const rejects = (message: ServerMessage, mutate: (view: DataView) => void, pattern: RegExp) => {
      expect(() => decodeServerMessage(tamperServer(message, mutate))).toThrow(ProtocolError);
      expect(() => decodeServerMessage(tamperServer(message, mutate))).toThrow(pattern);
    };

    it('Welcome: unbekannte Seite', () => {
      for (const faction of [2, 3, 255]) rejects(welcome, (v) => v.setUint8(14, faction), /Seite/);
    });

    it('Welcome: resumed ist weder 0 noch 1', () => {
      for (const value of [2, 255]) rejects(welcome, (v) => v.setUint8(15, value), /resumed/);
    });

    it('Welcome: unbekannte Zustands-Flags und nicht endliche Zahlen', () => {
      rejects(welcome, (v) => v.setUint8(40, 4), /Zustands-Flags/);
      rejects(welcome, (v) => v.setFloat32(16, Number.NaN, true), /Fließkommazahl/);
      rejects(welcome, (v) => v.setFloat32(36, Number.POSITIVE_INFINITY, true), /Fließkommazahl/);
    });

    it('Snapshot: NaN und Unendlich im eigenen Zustand', () => {
      for (const offset of [6, 10, 14, 18, 22, 26]) {
        rejects(snapshot, (v) => v.setFloat32(offset, Number.NaN, true), /Fließkommazahl/);
        rejects(
          snapshot,
          (v) => v.setFloat32(offset, Number.NEGATIVE_INFINITY, true),
          /Fließkommazahl/,
        );
      }
      const bytes = encodeServerMessage({
        ...snapshot,
        self: { ...self, state: { ...state, x: Number.NaN } },
      });
      expect(() => decodeServerMessage(bytes)).toThrow(ProtocolError);
    });

    it('Snapshot: unbekannte Zustands-Flags der eigenen Figur', () => {
      rejects(snapshot, (v) => v.setUint8(30, 0x80), /Zustands-Flags/);
    });

    it('Snapshot: unbekannter eigener Status', () => {
      for (const status of [7, 8, 255]) {
        rejects(snapshot, (v) => v.setUint8(32, status), /Status/);
      }
    });

    it('Snapshot: Heat über 5', () => {
      for (const heat of [MAX_HEAT + 1, 255])
        rejects(snapshot, (v) => v.setUint8(35, heat), /Heat/);
    });

    it('Snapshot: eigener Waffen-Slot außerhalb von 0 bis 3', () => {
      for (const slot of [WEAPON_SLOTS, 255]) {
        rejects(snapshot, (v) => v.setUint8(36, slot), /Waffen-Slot/);
      }
    });

    it('Snapshot: unbekannte Flags im eigenen Zustand', () => {
      for (const flags of [4, 8, 0x80, 0xff]) {
        rejects(snapshot, (v) => v.setUint8(41, flags), /Flags im eigenen Zustand/);
      }
    });

    it('Entität: NaN und Unendlich in der Position', () => {
      for (const offset of [2, 6, 10]) {
        rejects(
          snapshot,
          (v) => v.setFloat32(ENTITY_AT + offset, Number.NaN, true),
          /Fließkommazahl/,
        );
        rejects(
          snapshot,
          (v) => v.setFloat32(ENTITY_AT + offset, Number.POSITIVE_INFINITY, true),
          /Fließkommazahl/,
        );
      }
    });

    it('Entität: Pitch -128', () => {
      rejects(snapshot, (v) => v.setInt8(ENTITY_AT + 16, -128), /Pitch/);
    });

    it('Entität: unbekannte Flags', () => {
      for (const flags of [4, 0x40, 0xff]) {
        rejects(snapshot, (v) => v.setUint8(ENTITY_AT + 17, flags), /Entitäts-Flags/);
      }
    });

    it('Entität: unbekannter Status', () => {
      for (const status of [7, 255]) {
        rejects(snapshot, (v) => v.setUint8(ENTITY_AT + 18, status), /Status/);
      }
    });

    it('Entität: reservierte Bits oder ungültiger Slot im Aussehen', () => {
      for (const look of [0x08, 0x10, 0x20, 0x40, 0x04, 0x07, 0x84, 0xff]) {
        rejects(snapshot, (v) => v.setUint8(ENTITY_AT + 19, look), /Aussehen/);
      }
    });

    it('Entität: Fehler in der zweiten Entität fällt ebenfalls auf', () => {
      rejects(snapshot, (v) => v.setUint8(ENTITY_AT + 20 + 18, 7), /Status/);
    });

    it('PlayerInfo: kaputtes UTF-8, zu langer Name', () => {
      const info: ServerMessage = { type: 'playerInfo', id: 3, name: 'Ben' };
      rejects(info, (v) => v.setUint8(5, 0xff), /UTF-8/);
      rejects(info, (v) => v.setUint16(3, MAX_NAME_CHARS * 4 + 1, true), /String zu lang/);
      expect(() => encodeServerMessage({ ...info, name: '🚓'.repeat(MAX_NAME_CHARS + 1) })).toThrow(
        ProtocolError,
      );
    });

    it('Kick: unbekannter Grund', () => {
      const kick: ServerMessage = { type: 'kick', reason: KickReason.Timeout };
      for (const reason of [0, 9, 255]) rejects(kick, (v) => v.setUint8(1, reason), /Kick-Grund/);
    });

    it('Events: unbekannter Ereignistyp', () => {
      for (const type of [0, 7, 255]) {
        rejects(single(allEvents[3]!), (v) => v.setUint8(EVENT_AT, type), /Ereignistyp/);
      }
    });

    it('Shot: unbekannte Einschlag-Art', () => {
      for (const impact of [3, 255]) {
        rejects(single(allEvents[0]!), (v) => v.setUint8(EVENT_AT + 28, impact), /Einschlag/);
      }
    });

    it('Shot: NaN und Unendlich in Mündung und Einschlag', () => {
      for (const offset of [4, 8, 12, 16, 20, 24]) {
        rejects(
          single(allEvents[0]!),
          (v) => v.setFloat32(EVENT_AT + offset, Number.NaN, true),
          /Fließkommazahl/,
        );
        rejects(
          single(allEvents[0]!),
          (v) => v.setFloat32(EVENT_AT + offset, Number.NEGATIVE_INFINITY, true),
          /Fließkommazahl/,
        );
      }
    });

    it('HitConfirm: unbekannte Trefferzone', () => {
      for (const zone of [0, 4, 255]) {
        rejects(single(allEvents[1]!), (v) => v.setUint8(EVENT_AT + 1, zone), /Trefferzone/);
      }
    });

    it('HitConfirm: lethal ist weder 0 noch 1', () => {
      for (const value of [2, 255]) {
        rejects(single(allEvents[1]!), (v) => v.setUint8(EVENT_AT + 2, value), /lethal/);
      }
    });

    it('Arrested: unbekannte Art', () => {
      for (const kind of [0, 3, 255]) {
        rejects(single(allEvents[4]!), (v) => v.setUint8(EVENT_AT + 3, kind), /Verhaftung/);
      }
    });

    it('Events: Zähler passt nicht zum Inhalt', () => {
      // Ein Ereignis mehr angekündigt, als vorhanden ist
      rejects(events, (v) => v.setUint8(5, allEvents.length + 1), /zu kurz/);
      // Eins weniger: Der Rest wäre ein angehängtes Ereignis
      rejects(events, (v) => v.setUint8(5, allEvents.length - 1), /Unerwartete Bytes/);
    });

    it('ActionResult: unbekannter Code', () => {
      const result: ServerMessage = { type: 'actionResult', requestId: 1, code: ACTION_OK };
      const known = new Set<number>([ACTION_OK, ...Object.values(ActionError)]);
      for (let code = 0; code <= 255; code++) {
        if (known.has(code)) continue;
        rejects(result, (v) => v.setUint8(3, code), /Ergebniscode/);
      }
    });
  });

  it('wirft bei zufälligen und bei verfälschten Bytes ausschließlich ProtocolError (Fuzzing)', () => {
    const samples = [
      encodeServerMessage(welcome),
      encodeServerMessage(snapshot),
      encodeServerMessage({ ...snapshot, entities: [] }),
      encodeServerMessage({ type: 'playerInfo', id: 3, name: 'Jörg 🚓' }),
      encodeServerMessage({ type: 'kick', reason: KickReason.Violation }),
      encodeServerMessage(events),
      ...allEvents.map((event) => encodeServerMessage(single(event))),
      encodeServerMessage({ type: 'actionResult', requestId: 9, code: ActionError.TooEarly }),
    ];
    const result = fuzz(
      0x9e3779b9,
      Object.values(ServerOp),
      samples,
      decodeServerMessage,
      encodeServerMessage,
    );
    expect(result.rejected).toBeGreaterThan(5000);
    expect(result.accepted).toBeGreaterThan(500);
  });
});

describe('Hilfsfunktionen', () => {
  it('sendet Snapshots im Takt der Simulation: 30 pro Sekunde, einer pro Tick', () => {
    expect(TICK_RATE).toBe(30);
    expect(SNAPSHOT_RATE).toBe(TICK_RATE);
    expect(TICK_MS * TICK_RATE).toBeCloseTo(1000, 9);
  });

  it('rechnet den Blick vertikal zwischen int16 und int8 um', () => {
    expect(packEntityPitch(0)).toBe(0);
    expect(packEntityPitch(PITCH_LIMIT)).toBe(ENTITY_PITCH_MAX);
    expect(packEntityPitch(-PITCH_LIMIT)).toBe(-ENTITY_PITCH_MAX);
    expect(unpackEntityPitch(ENTITY_PITCH_MAX)).toBe(PITCH_LIMIT);
    expect(unpackEntityPitch(-ENTITY_PITCH_MAX)).toBe(-PITCH_LIMIT);
    // Kleine negative Winkel ergeben 0 und nicht -0.
    expect(Object.is(packEntityPitch(-1), 0)).toBe(true);
    expect(Object.is(unpackEntityPitch(0), 0)).toBe(true);
    // Jeder der 255 Schritte übersteht Hin- und Rückweg.
    for (let step = -ENTITY_PITCH_MAX; step <= ENTITY_PITCH_MAX; step++) {
      expect(packEntityPitch(unpackEntityPitch(step))).toBe(step);
    }
    // Der Rundungsfehler bleibt unter einem halben Schritt (rund 0,35°).
    const halfStep = PITCH_LIMIT / ENTITY_PITCH_MAX / 2;
    for (let pitch = -PITCH_LIMIT; pitch <= PITCH_LIMIT; pitch += 37) {
      const packed = packEntityPitch(pitch);
      expect(Number.isInteger(packed)).toBe(true);
      expect(Math.abs(unpackEntityPitch(packed) - pitch)).toBeLessThanOrEqual(halfStep + 0.5);
    }
  });

  it('begrenzt Werte außerhalb des Bereichs, statt überzulaufen', () => {
    expect(packEntityPitch(PITCH_LIMIT + 5000)).toBe(ENTITY_PITCH_MAX);
    expect(packEntityPitch(-32768)).toBe(-ENTITY_PITCH_MAX);
    expect(unpackEntityPitch(-128)).toBe(-PITCH_LIMIT);
  });

  it('packt Waffen-Slot und Seite in ein Byte und wieder zurück', () => {
    for (const faction of Object.values(Faction)) {
      for (let slot = 0; slot < WEAPON_SLOTS; slot++) {
        const look = packLook(slot, faction);
        expect(isValidLook(look)).toBe(true);
        expect(unpackLook(look)).toEqual({ slot, faction });
      }
    }
    expect(packLook(0, Faction.Crew)).toBe(0);
    expect(packLook(2, Faction.Police)).toBe(0x82);
  });

  it('lehnt beim Packen ungültige Slots ab', () => {
    for (const slot of [-1, WEAPON_SLOTS, 7, 1.5, Number.NaN]) {
      expect(() => packLook(slot, Faction.Crew), String(slot)).toThrow(RangeError);
    }
  });

  it('erkennt ungültiges Aussehen', () => {
    const valid = new Set([0, 1, 2, 3, 0x80, 0x81, 0x82, 0x83]);
    for (let look = 0; look <= 255; look++) {
      expect(isValidLook(look), String(look)).toBe(valid.has(look));
    }
  });
});
