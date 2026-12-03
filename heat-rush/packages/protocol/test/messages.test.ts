import { describe, expect, it } from 'vitest';
import {
  ACTION_MESSAGE_BYTES,
  ACTION_OK,
  ActionError,
  ActionKind,
  ArrestKind,
  BUTTON_MASK,
  Button,
  BAG_ID_BASE,
  BookingCode,
  BookingOp,
  CALLABLE_MODEL_MAX,
  CAMERA_ID_BASE,
  CONTAINER_ID_BASE,
  CRASH_FORCE_MAX,
  CRIME_TARGET_ID_BASE,
  ClientOp,
  CrimeKind,
  DOOR_ID_BASE,
  ENV_MESSAGE_BYTES,
  EVENTS_HEADER_BYTES,
  EXTRACTION_POINTS,
  HELICOPTER_ID,
  EntityFlag,
  EventType,
  Faction,
  FeedKind,
  GARAGE_ID_BASE,
  GARAGE_ID_COUNT,
  HANDLE_MAX,
  HANDLE_MIN,
  HIDE_SPOT_ID_BASE,
  HitZone,
  ID_SELF,
  INPUT_MESSAGE_BYTES,
  IncidentState,
  InputDevice,
  KickReason,
  LootLostReason,
  LootTier,
  MAX_CLIENT_MESSAGE_BYTES,
  MAX_CONTENTS_ITEMS,
  MAX_EVENTS_BYTES,
  MAX_EVENTS_PER_MESSAGE,
  MAX_HEAT,
  MAX_NAME_CHARS,
  MAX_TICKET_BYTES,
  PITCH_LIMIT,
  POS_UNIT,
  PROTOCOL_VERSION,
  PayoutFlag,
  PayoutReason,
  ProtocolError,
  ROUND_MESSAGE_BYTES,
  RoundPhase,
  SEEN_AGE_NONE,
  SITE_ID_MAX,
  SNAPSHOT_RATE,
  SOUND_SECTORS,
  SPIKE_ID_BASE,
  SPIKE_ID_COUNT,
  ServerOp,
  ShotImpact,
  SoundKind,
  SoundRange,
  TICK_MS,
  TICK_RATE,
  TIER_COUNT,
  VEHICLE_MODEL_MAX,
  VehicleDamageCause,
  WEAPON_SLOTS,
  WEATHER_RAMP_TICKS,
  Weather,
  decodeClientMessage,
  decodeServerMessage,
  dequantizePos,
  encodeClientMessage,
  encodeServerMessage,
  eventSize,
  isBagId,
  isCameraId,
  isContainerId,
  isCrimeTargetId,
  isDoorId,
  isEntityId,
  isGarageId,
  isHandle,
  isHelicopterId,
  isHideSpotId,
  isObjectId,
  isRemovableId,
  isPoliceOutfit,
  isSpikeId,
  isTargetId,
  isTeamSlot,
  isValidActionParams,
  isValidEnv,
  isValidLook,
  packActivityLeft,
  packEnv,
  packLook,
  packPose,
  packYaw8,
  peekHelloVersion,
  quantizeMarker,
  quantizePos,
  unpackEnv,
  unpackLook,
  unpackPose,
  unpackYaw8,
  type ActionCode,
  type ActionMessage,
  type ClientMessage,
  type EnvMessage,
  type EventsMessage,
  type HelloMessage,
  type InputMessage,
  type RoundMessage,
  type ServerEvent,
  type ServerMessage,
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
  // Größtes gültiges Ziel seit Protokoll 4: die letzte Tasche.
  target: BAG_ID_BASE + 1023,
};

const action: ActionMessage = {
  type: 'action',
  requestId: 65535,
  kind: ActionKind.Take,
  a: CRIME_TARGET_ID_BASE + 1023,
  b: 11,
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
    const plain: ActionMessage = { ...action, requestId: 0, kind: ActionKind.Respawn, a: 0, b: 0 };
    expect(decodeClientMessage(encodeClientMessage(plain))).toEqual(plain);
  });

  it('kodiert jede Aktion aus Protokoll 4 mit den äußersten gültigen Parametern', () => {
    const valid: [number, number, number][] = [
      [ActionKind.Respawn, 0, 0],
      [ActionKind.Take, CONTAINER_ID_BASE, 0],
      [ActionKind.Take, CONTAINER_ID_BASE + 4095, MAX_CONTENTS_ITEMS - 1],
      [ActionKind.Take, CRIME_TARGET_ID_BASE, 11],
      [ActionKind.DropLoot, 0, 0],
      [ActionKind.Extract, 1, 0],
      [ActionKind.Extract, EXTRACTION_POINTS, 0],
      [ActionKind.ChangeOutfit, 0, 0],
      [ActionKind.ChangeOutfit, 31, 0],
      // Seit Protokoll 5.
      [ActionKind.CallVehicle, GARAGE_ID_BASE, 1],
      [ActionKind.CallVehicle, GARAGE_ID_BASE + GARAGE_ID_COUNT - 1, CALLABLE_MODEL_MAX],
      [ActionKind.Siren, 0, 0],
      [ActionKind.Siren, 1, 0],
      [ActionKind.Roadblock, 1, 0],
      [ActionKind.Roadblock, SITE_ID_MAX, 0],
      [ActionKind.SpikeStrip, 0, 0],
      [ActionKind.SpikeStrip, 1, 0],
    ];
    for (const [kind, a, b] of valid) {
      const message = { ...action, kind, a, b } as ActionMessage;
      expect(decodeClientMessage(encodeClientMessage(message)), `${kind} ${a} ${b}`).toEqual(
        message,
      );
    }
  });

  it('lehnt jeden Parameter außerhalb des Bereichs seiner Aktion ab (kein Feld schmuggelt Werte)', () => {
    // Keine Aktion nennt Betrag, Ergebnis, Position oder Spieler: unbenutzte Felder sind 0.
    const invalid: [number, number, number][] = [
      [ActionKind.Respawn, 1, 0],
      [ActionKind.Respawn, 0, 1],
      [ActionKind.Respawn, 0xffffffff, 7],
      [ActionKind.Take, 0, 0],
      [ActionKind.Take, DOOR_ID_BASE, 0],
      [ActionKind.Take, HIDE_SPOT_ID_BASE, 0],
      [ActionKind.Take, BAG_ID_BASE, 0],
      [ActionKind.Take, CAMERA_ID_BASE, 0],
      [ActionKind.Take, HANDLE_MIN, 0],
      [ActionKind.Take, CONTAINER_ID_BASE, MAX_CONTENTS_ITEMS],
      [ActionKind.Take, CRIME_TARGET_ID_BASE, 0xffffffff],
      [ActionKind.Take, 0x1f000, 0],
      [ActionKind.DropLoot, 0, 1],
      [ActionKind.DropLoot, 5000, 0],
      [ActionKind.Extract, 0, 0],
      [ActionKind.Extract, EXTRACTION_POINTS + 1, 0],
      [ActionKind.Extract, 1, 1],
      [ActionKind.ChangeOutfit, 32, 0],
      [ActionKind.ChangeOutfit, 63, 0],
      [ActionKind.ChangeOutfit, 0, 1],
      // Seit Protokoll 5: keine Garage, Streifenwagen (6) oder Transporter (7) rufen, fremde
      // Stellen, Position statt Stelle, Werte in b.
      [ActionKind.CallVehicle, 0, 1],
      [ActionKind.CallVehicle, CONTAINER_ID_BASE, 1],
      [ActionKind.CallVehicle, GARAGE_ID_BASE + GARAGE_ID_COUNT, 1],
      [ActionKind.CallVehicle, SPIKE_ID_BASE, 1],
      [ActionKind.CallVehicle, GARAGE_ID_BASE, 0],
      [ActionKind.CallVehicle, GARAGE_ID_BASE, CALLABLE_MODEL_MAX + 1],
      [ActionKind.CallVehicle, GARAGE_ID_BASE, VEHICLE_MODEL_MAX],
      [ActionKind.Siren, 2, 0],
      [ActionKind.Siren, 1, 1],
      [ActionKind.Roadblock, 0, 0],
      [ActionKind.Roadblock, SITE_ID_MAX + 1, 0],
      [ActionKind.Roadblock, 1, 1],
      [ActionKind.Roadblock, 0xffffffff, 0],
      [ActionKind.SpikeStrip, 2, 0],
      [ActionKind.SpikeStrip, 0, 5],
    ];
    for (const [kind, a, b] of invalid) {
      const bytes = tamperClient(action, (v) => {
        v.setUint8(3, kind);
        v.setUint32(4, a, true);
        v.setUint32(8, b, true);
      });
      expect(() => decodeClientMessage(bytes), `${kind} ${a} ${b}`).toThrow(/Parameter/);
    }
    // Ein Ergebnis zu behaupten, geht schon im Encoder nicht durch den Decoder.
    expect(isValidActionParams(ActionKind.Extract, 3, 0)).toBe(true);
    expect(isValidActionParams(ActionKind.Extract, 3.5, 0)).toBe(false);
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

    it('Ziel im reservierten Bereich 16 bis 255 (kein Team-Platz, kein Handle, kein Objekt)', () => {
      for (const target of [16, 17, 100, 255]) {
        rejects((v) => v.setUint16(19, target, true), /Ziel im reservierten Bereich/);
      }
      // Nichts, Team-Plätze, Handles und Objekt-IDs sind der Form nach gültig, seit Protokoll 4
      // auch Delikt-Ziele und Taschen.
      for (const target of [
        0,
        1,
        15,
        HANDLE_MIN,
        HANDLE_MAX,
        DOOR_ID_BASE,
        CRIME_TARGET_ID_BASE,
        BAG_ID_BASE + 1023,
        GARAGE_ID_BASE,
        GARAGE_ID_BASE + GARAGE_ID_COUNT - 1,
        SPIKE_ID_BASE,
        SPIKE_ID_BASE + SPIKE_ID_COUNT - 1,
      ]) {
        const message = { ...input, target };
        expect(decodeClientMessage(encodeClientMessage(message))).toEqual(message);
      }
    });

    it('Ziel ist eine Kamera, der Hubschrauber oder liegt im reservierten Bereich ab 0xFC01', () => {
      for (const target of [
        CAMERA_ID_BASE,
        CAMERA_ID_BASE + 1023,
        HELICOPTER_ID,
        0xfc01,
        0xfc0f,
        GARAGE_ID_BASE + GARAGE_ID_COUNT,
        SPIKE_ID_BASE + SPIKE_ID_COUNT,
        0xffff,
      ]) {
        rejects((v) => v.setUint16(19, target, true), /Ziel im reservierten Bereich/);
      }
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
    for (const kind of [0, 10, 11, 127, 255]) {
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
      encodeClientMessage({ ...action, kind: ActionKind.Extract, a: 4, b: 0 }),
      encodeClientMessage({ ...action, kind: ActionKind.ChangeOutfit, a: 17, b: 0 }),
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
    levelHash: 0xa1b2c3d4,
    state,
  };

  const env: EnvMessage = {
    type: 'env',
    tick: 0xfffffff0,
    dayPhase: 40960,
    weather: Weather.Rain,
    from: Weather.Fog,
    rampLeft: WEATHER_RAMP_TICKS,
  };

  const allEvents: ServerEvent[] = [
    {
      type: EventType.Shot,
      shooter: HANDLE_MAX,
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
    { type: EventType.Stunned, victim: HANDLE_MIN },
    {
      type: EventType.Sound,
      kind: SoundKind.Hide,
      sector: SOUND_SECTORS - 1,
      range: SoundRange.Far,
      volume: 3,
    },
    { type: EventType.Contents, object: CONTAINER_ID_BASE + 7, items: [1, 2, 65535] },
    { type: EventType.Feed, kind: FeedKind.Arrested, actor: 'Jörg 🚓', subject: 'Anna' },
    {
      type: EventType.Incident,
      state: IncidentState.Changed,
      crime: CrimeKind.Atm,
      heat: MAX_HEAT,
      x: -32768,
      z: 32767,
      seenX: 120,
      seenZ: -44,
      seenAge: 12,
      extract: EXTRACTION_POINTS,
      exX: 300,
      exZ: -300,
      seenModel: VEHICLE_MODEL_MAX,
      seenPaint: 15,
    },
    {
      type: EventType.Payout,
      reason: PayoutReason.Seizure,
      cash: 0xffffffff,
      rep: 65535,
      rank: 65535,
      flags: PayoutFlag.Reduced | PayoutFlag.NoBounty,
    },
    { type: EventType.LootLost, reason: LootLostReason.BagExpired, items: 12, value: 0xffffffff },
    { type: EventType.Booking, op: BookingOp.Enter, code: BookingCode.Pending },
    // Seit M5: Aufprall eines sichtbaren Fahrzeugs und Schaden am eigenen Fahrzeug.
    { type: EventType.Crash, vehicle: HANDLE_MAX, force: CRASH_FORCE_MAX },
    {
      type: EventType.VehicleDamage,
      amount: 255,
      fromYaw: 65535,
      cause: VehicleDamageCause.Water,
    },
  ];
  const events: EventsMessage = { type: 'events', tick: 4242, events: allEvents };
  const round: RoundMessage = {
    type: 'round',
    phase: RoundPhase.Final,
    endTick: 72_000,
    joinOpen: false,
    crew: 31,
    police: 17,
  };

  /** Ein Events-Paket mit genau einem Ereignis. Das Ereignis beginnt bei Byte 6. */
  const single = (event: ServerEvent): EventsMessage => ({
    type: 'events',
    tick: 1,
    events: [event],
  });
  const EVENT_AT = EVENTS_HEADER_BYTES;

  it('kodiert und dekodiert Welcome für beide Seiten, neu und nach einem Reconnect', () => {
    for (const faction of Object.values(Faction)) {
      for (const resumed of [false, true]) {
        const message: WelcomeMessage = { ...welcome, faction, resumed };
        expect(decodeServerMessage(encodeServerMessage(message))).toEqual(message);
      }
    }
    // Seit Version 5 steht levelHash (4 Byte) statt env (1 Byte) vor dem Zustand.
    expect(encodeServerMessage(welcome).byteLength).toBe(45);
    for (const levelHash of [0, 1, 0xffffffff]) {
      const message: WelcomeMessage = { ...welcome, levelHash };
      expect(decodeServerMessage(encodeServerMessage(message))).toEqual(message);
    }
    expect(() => encodeServerMessage({ ...welcome, levelHash: -1 })).toThrow(/Kennung/);
    expect(() => encodeServerMessage({ ...welcome, levelHash: 2 ** 32 })).toThrow(/Kennung/);
  });

  it('kodiert und dekodiert Env für jedes Wetter und jeden Übergang in genau 11 Byte', () => {
    expect(ServerOp.Env).toBe(0x88);
    expect(ENV_MESSAGE_BYTES).toBe(11);
    expect(encodeServerMessage(env).byteLength).toBe(ENV_MESSAGE_BYTES);
    expect(decodeServerMessage(encodeServerMessage(env))).toEqual(env);
    for (const weather of Object.values(Weather)) {
      for (const from of Object.values(Weather)) {
        for (const rampLeft of [0, 1, WEATHER_RAMP_TICKS]) {
          // Ohne laufenden Übergang ist from gleich weather: kein zweiter Kanal.
          if (rampLeft === 0 && from !== weather) continue;
          const message: EnvMessage = { ...env, weather, from, rampLeft, dayPhase: 65535 };
          expect(decodeServerMessage(encodeServerMessage(message))).toEqual(message);
        }
      }
    }
  });

  it('kodiert und dekodiert Round für jede Phase in genau 9 Byte', () => {
    expect(ServerOp.Round).toBe(0x87);
    for (const phase of Object.values(RoundPhase)) {
      for (const joinOpen of [false, true]) {
        const message: RoundMessage = { ...round, phase, joinOpen, endTick: 0xffffffff };
        expect(decodeServerMessage(encodeServerMessage(message))).toEqual(message);
      }
    }
    expect(encodeServerMessage(round).byteLength).toBe(ROUND_MESSAGE_BYTES);
    expect(ROUND_MESSAGE_BYTES).toBe(9);
    // Von der Gegenseite nur die Anzahl: kein Name, kein Status, keine Position.
    expect(Object.keys(round).sort()).toEqual([
      'crew',
      'endTick',
      'joinOpen',
      'phase',
      'police',
      'type',
    ]);
  });

  it('kodiert und dekodiert PlayerInfo und Kick', () => {
    const info = { type: 'playerInfo' as const, id: 3, name: 'Jörg 🚓' };
    expect(decodeServerMessage(encodeServerMessage(info))).toEqual(info);
    for (const reason of Object.values(KickReason)) {
      const kick = { type: 'kick' as const, reason };
      expect(decodeServerMessage(encodeServerMessage(kick))).toEqual(kick);
    }
  });

  it('überträgt in PlayerInfo nur Team-Platz und Namen, nie die Seite als Datenfeld', () => {
    // Aufbau: Opcode, id u16, Länge u16, Name. Kein Byte für die Seite.
    const bytes = encodeServerMessage({ type: 'playerInfo', id: 12, name: 'Ben' });
    expect([...bytes]).toEqual([ServerOp.PlayerInfo, 12, 0, 3, 0, 0x42, 0x65, 0x6e]);
    expect(Object.keys(decodeServerMessage(bytes)).sort()).toEqual(['id', 'name', 'type']);
    // Der Encoder schreibt auch dann keine Seite, wenn ein Aufrufer sie mitgibt.
    const withFaction = { type: 'playerInfo' as const, id: 12, name: 'Ben', faction: 1 };
    expect(encodeServerMessage(withFaction)).toEqual(bytes);
    // Das alte Format mit einem Byte für die Seite liest der Decoder nicht mehr.
    const old = new Uint8Array([ServerOp.PlayerInfo, 12, 0, 1, 3, 0, 0x42, 0x65, 0x6e]);
    expect(() => decodeServerMessage(old)).toThrow(ProtocolError);
  });

  it('gibt Namen nur für Team-Plätze heraus: kein Name für ein Handle oder eine Shard-ID', () => {
    for (const id of [0, 16, 255, HANDLE_MIN, HANDLE_MAX, DOOR_ID_BASE, 0xffff]) {
      expect(
        () => encodeServerMessage({ type: 'playerInfo', id, name: 'Ben' }),
        String(id),
      ).toThrow(/Team-Platz/);
      const bytes = encodeServerMessage({ type: 'playerInfo', id: 1, name: 'Ben' });
      new DataView(bytes.buffer).setUint16(1, id, true);
      expect(() => decodeServerMessage(bytes), String(id)).toThrow(/Team-Platz/);
    }
    for (let id = 1; id <= 15; id++) {
      const info = { type: 'playerInfo' as const, id, name: 'Ben' };
      expect(decodeServerMessage(encodeServerMessage(info))).toEqual(info);
    }
  });

  it('kodiert und dekodiert jeden der fünfzehn Ereignistypen', () => {
    expect(Object.values(EventType)).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15]);
    expect(allEvents.map((event) => event.type)).toEqual(Object.values(EventType));
    for (const event of allEvents) {
      const message = single(event);
      const bytes = encodeServerMessage(message);
      expect(decodeServerMessage(bytes), String(event.type)).toEqual(message);
      // eventSize nennt genau die Bytes, die der Encoder schreibt.
      expect(bytes.byteLength, String(event.type)).toBe(EVENT_AT + eventSize(event));
    }
    // Alle zusammen in einem Paket, Reihenfolge bleibt erhalten.
    expect(decodeServerMessage(encodeServerMessage(events))).toEqual(events);
    // Shot: Typ-Byte plus 28 Byte.
    expect(encodeServerMessage(single(allEvents[0]!)).byteLength).toBe(EVENT_AT + 29);
  });

  it('kodiert und dekodiert die übrigen Werte der Ereignisfelder', () => {
    const variants: ServerEvent[] = [
      {
        type: EventType.Shot,
        // Die eigene Figur des Empfängers
        shooter: ID_SELF,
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
      { type: EventType.Arrested, suspect: ID_SELF, kind: ArrestKind.Surrender },
      { type: EventType.Sound, kind: SoundKind.Step, sector: 0, range: SoundRange.Near, volume: 1 },
      { type: EventType.Sound, kind: SoundKind.Shot, sector: 8, range: SoundRange.Mid, volume: 2 },
      {
        type: EventType.Sound,
        kind: SoundKind.Taser,
        sector: 3,
        range: SoundRange.Near,
        volume: 3,
      },
      { type: EventType.Sound, kind: SoundKind.Door, sector: 15, range: SoundRange.Far, volume: 1 },
      { type: EventType.Contents, object: CONTAINER_ID_BASE, items: [] },
      { type: EventType.Feed, kind: FeedKind.Knockout, actor: '', subject: '' },
      { type: EventType.Sound, kind: SoundKind.Alarm, sector: 2, range: SoundRange.Far, volume: 3 },
      {
        type: EventType.Sound,
        kind: SoundKind.Helicopter,
        sector: 9,
        range: SoundRange.Mid,
        volume: 2,
      },
      // Seit M4: Inhalt eines Delikt-Ziels, ein genommener Platz ist 0.
      { type: EventType.Contents, object: CRIME_TARGET_ID_BASE + 1023, items: [0, 5, 0] },
      {
        type: EventType.Incident,
        state: IncidentState.New,
        crime: CrimeKind.Kiosk,
        heat: 0,
        x: 0,
        z: 0,
        seenX: 0,
        seenZ: 0,
        seenAge: SEEN_AGE_NONE,
        extract: 0,
        exX: 0,
        exZ: 0,
        seenModel: 0,
        seenPaint: 0,
      },
      {
        type: EventType.Incident,
        state: IncidentState.Changed,
        crime: CrimeKind.CarTheft,
        heat: 2,
        x: 10,
        z: 10,
        seenX: 4,
        seenZ: 4,
        seenAge: 0,
        extract: 0,
        exX: 0,
        exZ: 0,
        seenModel: 1,
        seenPaint: 0,
      },
      { type: EventType.Crash, vehicle: HANDLE_MIN, force: 1 },
      { type: EventType.VehicleDamage, amount: 1, fromYaw: 0, cause: VehicleDamageCause.Shot },
      { type: EventType.VehicleDamage, amount: 9, fromYaw: 1, cause: VehicleDamageCause.Impact },
      { type: EventType.VehicleDamage, amount: 9, fromYaw: 1, cause: VehicleDamageCause.Spike },
      { type: EventType.HitConfirm, zone: HitZone.Body, lethal: false },
      { type: EventType.HitConfirm, zone: HitZone.Tire, lethal: false },
      { type: EventType.Payout, reason: PayoutReason.Salary, cash: 0, rep: 0, rank: 0, flags: 0 },
      { type: EventType.LootLost, reason: LootLostReason.Knockout, items: 0, value: 0 },
      { type: EventType.Booking, op: BookingOp.Take, code: BookingCode.Booked },
    ];
    const message: EventsMessage = { type: 'events', tick: 0xffffffff, events: variants };
    expect(decodeServerMessage(encodeServerMessage(message))).toEqual(message);
  });

  it('zeigt einen vollen Container mit 12 Einträgen und nicht mehr', () => {
    const items = Array.from({ length: MAX_CONTENTS_ITEMS }, (_, i) => i + 1);
    const full = single({ type: EventType.Contents, object: CONTAINER_ID_BASE + 4095, items });
    expect(decodeServerMessage(encodeServerMessage(full))).toEqual(full);
    expect(() =>
      encodeServerMessage(
        single({ type: EventType.Contents, object: CONTAINER_ID_BASE, items: [...items, 13] }),
      ),
    ).toThrow(/Zu viele Einträge/);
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

  it('erlaubt höchstens 320 Byte pro Events-Paket', () => {
    expect(MAX_EVENTS_BYTES).toBe(320);
    const shot = allEvents[0]!;
    // 10 Schüsse: 6 + 290 = 296 Byte passen, der elfte nicht mehr.
    const ten: EventsMessage = { type: 'events', tick: 5, events: Array(10).fill(shot) };
    const bytes = encodeServerMessage(ten);
    expect(bytes.byteLength).toBe(296);
    expect(decodeServerMessage(bytes)).toEqual(ten);
    expect(() => encodeServerMessage({ ...ten, events: Array(11).fill(shot) })).toThrow(
      /Events-Paket zu groß/,
    );
    // Von Hand gebaut: Auch der Decoder nimmt kein größeres Paket an.
    const big = new Uint8Array(6 + 11 * 29);
    big.set(bytes);
    big[5] = 11;
    big.set(bytes.subarray(6, 6 + 29), 6 + 10 * 29);
    expect(() => decodeServerMessage(big)).toThrow(/Events-Paket zu groß/);
  });

  it('kodiert und dekodiert ActionResult für Erfolg und jeden Fehlercode', () => {
    const codes: ActionCode[] = [ACTION_OK, ...Object.values(ActionError)];
    expect(codes).toEqual([0, 1, 2, 3, 4, 5, 6, 7, 8]);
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
      { type: 'playerInfo', id: 3, name: 'Ben' },
      { type: 'kick', reason: KickReason.Timeout },
      events,
      { type: 'actionResult', requestId: 9, code: ActionError.Unsupported },
      round,
      env,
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
    expect(() => decodeServerMessage(new Uint8Array([0x89, 0, 0, 0]))).toThrow(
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
      rejects(welcome, (v) => v.setUint8(44, 4), /Zustands-Flags/);
      rejects(welcome, (v) => v.setFloat32(20, Number.NaN, true), /Fließkommazahl/);
      rejects(welcome, (v) => v.setFloat32(40, Number.POSITIVE_INFINITY, true), /Fließkommazahl/);
    });

    it('Env: unbekanntes Wetter, Übergang über 900 Ticks, Übergang ohne Ziel', () => {
      for (const weather of [3, 4, 255]) {
        rejects(env, (v) => v.setUint8(7, weather), /Wetter/);
        rejects(env, (v) => v.setUint8(8, weather), /Wetter/);
      }
      for (const rampLeft of [WEATHER_RAMP_TICKS + 1, 0xffff]) {
        rejects(env, (v) => v.setUint16(9, rampLeft, true), /Übergang/);
        expect(() => encodeServerMessage({ ...env, rampLeft })).toThrow(/Übergang/);
      }
      // Fertiger Übergang, aber from weicht ab: Der Client würde zwei Wetter mischen.
      rejects(env, (v) => v.setUint16(9, 0, true), /Übergang/);
      expect(() => encodeServerMessage({ ...env, dayPhase: 65536 })).toThrow(ProtocolError);
      expect(() => encodeServerMessage({ ...env, tick: -1 })).toThrow(ProtocolError);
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
      for (const reason of [0, 13, 255]) rejects(kick, (v) => v.setUint8(1, reason), /Kick-Grund/);
    });

    it('Events: unbekannter Ereignistyp', () => {
      for (const type of [0, 16, 255]) {
        rejects(single(allEvents[3]!), (v) => v.setUint8(EVENT_AT, type), /Ereignistyp/);
      }
    });

    it('Ereignisse nennen nie eine Shard-ID: Entitäten im reservierten Bereich oder im Bereich der Objekte', () => {
      for (const id of [16, 100, 255, HANDLE_MAX + 1, DOOR_ID_BASE, 0xffff]) {
        rejects(single(allEvents[0]!), (v) => v.setUint16(EVENT_AT + 1, id, true), /Schütze/);
        rejects(single(allEvents[3]!), (v) => v.setUint16(EVENT_AT + 1, id, true), /Entität/);
        rejects(single(allEvents[4]!), (v) => v.setUint16(EVENT_AT + 1, id, true), /Verdächtiger/);
        rejects(single(allEvents[5]!), (v) => v.setUint16(EVENT_AT + 1, id, true), /Entität/);
        expect(() => encodeServerMessage(single({ type: EventType.Died, victim: id }))).toThrow(
          ProtocolError,
        );
      }
    });

    it('Shot: unbekannte Einschlag-Art', () => {
      for (const impact of [4, 255]) {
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
      for (const zone of [0, 6, 255]) {
        rejects(single(allEvents[1]!), (v) => v.setUint8(EVENT_AT + 1, zone), /Trefferzone/);
      }
    });

    it('HitConfirm: ein Treffer an Karosserie oder Reifen ist nie tödlich', () => {
      // Sonst verriete die Bestätigung, ob ein Insasse fiel, obwohl nur das Blech getroffen wurde.
      for (const zone of [HitZone.Body, HitZone.Tire]) {
        const hit = single({ type: EventType.HitConfirm, zone, lethal: false });
        rejects(hit, (v) => v.setUint8(EVENT_AT + 2, 1), /Tödlicher Treffer/);
        expect(() =>
          encodeServerMessage(single({ type: EventType.HitConfirm, zone, lethal: true })),
        ).toThrow(/Tödlicher Treffer/);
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

    it('Sound: unbekannte Art, Sektor ab 16, Entfernung und Lautstärke außerhalb von 1 bis 3', () => {
      const sound = single(allEvents[6]!);
      for (const kind of [0, 12, 255]) rejects(sound, (v) => v.setUint8(EVENT_AT + 1, kind), /Art/);
      for (const sector of [16, 17, 255]) {
        rejects(sound, (v) => v.setUint8(EVENT_AT + 2, sector), /Sektor/);
      }
      for (const range of [0, 4, 255]) {
        rejects(sound, (v) => v.setUint8(EVENT_AT + 3, range), /Entfernungsstufe/);
      }
      for (const volume of [0, 4, 255]) {
        rejects(sound, (v) => v.setUint8(EVENT_AT + 4, volume), /Lautstärke/);
      }
    });

    it('Sound hat kein Feld für eine Koordinate oder die Quelle: genau 4 Byte nach dem Typ', () => {
      const bytes = encodeServerMessage(single(allEvents[6]!));
      expect(bytes.byteLength).toBe(EVENT_AT + 5);
      expect(Object.keys(allEvents[6]!).sort()).toEqual([
        'kind',
        'range',
        'sector',
        'type',
        'volume',
      ]);
    });

    it('Contents: kein Behälter, zu viele Einträge', () => {
      const contents = single(allEvents[7]!);
      for (const object of [
        0,
        1,
        HANDLE_MIN,
        DOOR_ID_BASE,
        HIDE_SPOT_ID_BASE,
        CAMERA_ID_BASE,
        BAG_ID_BASE,
        HELICOPTER_ID,
        0xffff,
      ]) {
        rejects(contents, (v) => v.setUint16(EVENT_AT + 1, object, true), /Behälter/);
      }
      rejects(contents, (v) => v.setUint8(EVENT_AT + 3, MAX_CONTENTS_ITEMS + 1), /Zu viele/);
      // Seit M4 ist 0 ein genommener Platz und gültig.
      const taken = decodeServerMessage(
        tamperServer(contents, (v) => v.setUint16(EVENT_AT + 4, 0, true)),
      );
      expect(taken.type === 'events' && taken.events[0]).toMatchObject({ items: [0, 2, 65535] });
    });

    it('Incident: unbekannter Zustand, Delikt, Heat über 5, Punkt über 6, Orte ohne Sichtung', () => {
      const incident = single(allEvents[9]!);
      for (const state of [0, 4, 255]) {
        rejects(incident, (v) => v.setUint8(EVENT_AT + 1, state), /Zustand eines Einsatzes/);
      }
      for (const crime of [0, 6, 255]) {
        rejects(incident, (v) => v.setUint8(EVENT_AT + 2, crime), /Art eines Delikts/);
      }
      for (const heat of [6, 255]) rejects(incident, (v) => v.setUint8(EVENT_AT + 3, heat), /Heat/);
      for (const point of [7, 255]) {
        rejects(incident, (v) => v.setUint8(EVENT_AT + 13, point), /Extraction-Punkt/);
      }
      rejects(incident, (v) => v.setUint8(EVENT_AT + 12, SEEN_AGE_NONE), /ohne Sichtung/);
      rejects(incident, (v) => v.setUint8(EVENT_AT + 13, 0), /ohne Punkt/);
    });

    it('Incident: Fahrzeug-Modell über 7, Lack über 15, Fahrzeug ohne Sichtung, Lack ohne Fahrzeug', () => {
      const incident = single(allEvents[9]!);
      for (const model of [VEHICLE_MODEL_MAX + 1, 255]) {
        rejects(incident, (v) => v.setUint8(EVENT_AT + 18, model), /Fahrzeug-Modell/);
      }
      for (const paint of [16, 255]) {
        rejects(incident, (v) => v.setUint8(EVENT_AT + 19, paint), /Lack/);
      }
      // Ohne Sichtung gibt es kein Fahrzeug: sonst wüsste die Polizei mehr, als sie sah.
      rejects(
        incident,
        (v) => {
          v.setUint8(EVENT_AT + 12, SEEN_AGE_NONE);
          v.setInt16(EVENT_AT + 8, 0, true);
          v.setInt16(EVENT_AT + 10, 0, true);
        },
        /ohne Sichtung/,
      );
      rejects(incident, (v) => v.setUint8(EVENT_AT + 18, 0), /Lack ohne Fahrzeug/);
    });

    it('Incident nennt nie Zahl oder Position der Täter: genau 19 Byte nach dem Typ', () => {
      expect(encodeServerMessage(single(allEvents[9]!)).byteLength).toBe(EVENT_AT + 20);
      expect(Object.keys(allEvents[9]!).sort()).toEqual([
        'crime',
        'exX',
        'exZ',
        'extract',
        'heat',
        'seenAge',
        'seenModel',
        'seenPaint',
        'seenX',
        'seenZ',
        'state',
        'type',
        'x',
        'z',
      ]);
    });

    it('Payout, LootLost, Booking: unbekannte Gründe, Flags und Arten', () => {
      const payout = single(allEvents[10]!);
      for (const reason of [0, 6, 255]) {
        rejects(payout, (v) => v.setUint8(EVENT_AT + 1, reason), /Grund einer Zahlung/);
      }
      for (const flags of [4, 0x80, 0xff]) {
        rejects(payout, (v) => v.setUint8(EVENT_AT + 10, flags), /Flags einer Zahlung/);
      }
      const lost = single(allEvents[11]!);
      for (const reason of [0, 8, 255]) {
        rejects(lost, (v) => v.setUint8(EVENT_AT + 1, reason), /Grund/);
      }
      for (const items of [13, 255])
        rejects(lost, (v) => v.setUint8(EVENT_AT + 2, items), /Stücke/);
      const booking = single(allEvents[12]!);
      for (const op of [0, 6, 255])
        rejects(booking, (v) => v.setUint8(EVENT_AT + 1, op), /Buchung/);
      for (const code of [3, 255]) {
        rejects(booking, (v) => v.setUint8(EVENT_AT + 2, code), /Stand einer Buchung/);
      }
    });

    it('Crash und VehicleDamage: Fahrzeug kein Handle, Wucht außerhalb, Betrag 0, unbekannte Ursache', () => {
      const crash = single(allEvents[13]!);
      for (const id of [0, 1, 15, 255, HANDLE_MAX + 1, 0xffff]) {
        rejects(crash, (v) => v.setUint16(EVENT_AT + 1, id, true), /Fahrzeug/);
      }
      for (const force of [0, CRASH_FORCE_MAX + 1, 255]) {
        rejects(crash, (v) => v.setUint8(EVENT_AT + 3, force), /Aufpralls/);
      }
      const damage = single(allEvents[14]!);
      rejects(damage, (v) => v.setUint8(EVENT_AT + 1, 0), /Schaden/);
      for (const cause of [0, 5, 255]) {
        rejects(damage, (v) => v.setUint8(EVENT_AT + 4, cause), /Schadensursache/);
      }
      expect(eventSize(allEvents[13]!)).toBe(4);
      expect(eventSize(allEvents[14]!)).toBe(5);
    });

    it('Round: unbekannte Phase, joinOpen weder 0 noch 1', () => {
      for (const phase of [0, 5, 255]) rejects(round, (v) => v.setUint8(1, phase), /Phase/);
      for (const value of [2, 255]) rejects(round, (v) => v.setUint8(6, value), /joinOpen/);
      expect(() => encodeServerMessage({ ...round, crew: 256 })).toThrow(/Zahl der Spieler/);
    });

    it('Feed: unbekannte Art, kaputtes UTF-8, zu lange Namen', () => {
      const feed = single(allEvents[8]!);
      for (const kind of [0, 3, 255]) rejects(feed, (v) => v.setUint8(EVENT_AT + 1, kind), /Art/);
      rejects(feed, (v) => v.setUint8(EVENT_AT + 4, 0xff), /UTF-8/);
      rejects(feed, (v) => v.setUint16(EVENT_AT + 2, MAX_NAME_CHARS * 4 + 1, true), /String/);
      expect(() =>
        encodeServerMessage(
          single({
            type: EventType.Feed,
            kind: FeedKind.Knockout,
            actor: '🚓'.repeat(MAX_NAME_CHARS + 1),
            subject: 'x',
          }),
        ),
      ).toThrow(ProtocolError);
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
      encodeServerMessage({ type: 'playerInfo', id: 3, name: 'Jörg 🚓' }),
      encodeServerMessage({ type: 'kick', reason: KickReason.Violation }),
      encodeServerMessage(events),
      ...allEvents.map((event) => encodeServerMessage(single(event))),
      encodeServerMessage({ type: 'actionResult', requestId: 9, code: ActionError.TooEarly }),
      encodeServerMessage(round),
      encodeServerMessage(env),
    ];
    // Ohne den Snapshot: Der hat sein eigenes Fuzzing in snapshot.test.ts.
    const opcodes = Object.values(ServerOp).filter((op) => op !== ServerOp.Snapshot);
    const result = fuzz(0x9e3779b9, opcodes, samples, decodeServerMessage, encodeServerMessage);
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

  it('teilt die IDs in feste Bereiche: Team 1 bis 15, Handles 256 bis 49151, Objekte ab 0xC000', () => {
    expect([1, 15].every(isTeamSlot)).toBe(true);
    expect([0, 16, 255, 256].some(isTeamSlot)).toBe(false);
    expect([HANDLE_MIN, 1000, HANDLE_MAX].every(isHandle)).toBe(true);
    expect([0, 15, 255, HANDLE_MAX + 1, 0xffff, 300.5].some(isHandle)).toBe(false);
    expect([1, 15, 256, 49151].every(isEntityId)).toBe(true);
    expect([0, 16, 255, 49152].some(isEntityId)).toBe(false);
    expect(HANDLE_MAX + 1).toBe(DOOR_ID_BASE);
    expect([DOOR_ID_BASE, DOOR_ID_BASE + 4095].every(isDoorId)).toBe(true);
    expect([HIDE_SPOT_ID_BASE, HIDE_SPOT_ID_BASE + 4095].every(isHideSpotId)).toBe(true);
    expect([CONTAINER_ID_BASE, CONTAINER_ID_BASE + 4095].every(isContainerId)).toBe(true);
    expect(isDoorId(HIDE_SPOT_ID_BASE) || isHideSpotId(CONTAINER_ID_BASE)).toBe(false);
    expect(isContainerId(0xf000)).toBe(false);
    expect([DOOR_ID_BASE, HIDE_SPOT_ID_BASE, CONTAINER_ID_BASE].every(isObjectId)).toBe(true);
    expect([0, 1, 256, 0xfc01, 0xffff].some(isObjectId)).toBe(false);
    // Seit Protokoll 4: Delikt-Ziele, Kameras, Taschen je 1.024, dazu der Hubschrauber.
    expect(CRIME_TARGET_ID_BASE).toBe(CONTAINER_ID_BASE + 4096);
    expect([0xf000, 0xf3ff].every(isCrimeTargetId)).toBe(true);
    expect([0xf400, 0xf7ff].every(isCameraId)).toBe(true);
    expect([0xf800, 0xfbff].every(isBagId)).toBe(true);
    expect(isHelicopterId(0xfc00) && !isHelicopterId(0xfc01)).toBe(true);
    expect(isCrimeTargetId(0xf400) || isCameraId(0xf800) || isBagId(0xfc00)).toBe(false);
    expect([0xf000, 0xf400, 0xf800, 0xfc00].every(isObjectId)).toBe(true);
    // Form eines Ziels: nichts, Entitäten und Objekte, mit denen man etwas tun kann. Kameras,
    // der Hubschrauber und alles Reservierte sind ein Fehler.
    // Seit Protokoll 5: Garagen ab 0xFC10 und Nagelgurte ab 0xFD00.
    expect(GARAGE_ID_BASE).toBe(0xfc10);
    expect(SPIKE_ID_BASE).toBe(0xfd00);
    expect(isGarageId(0xfc10) && isGarageId(0xfc7f) && !isGarageId(0xfc80)).toBe(true);
    expect(isSpikeId(0xfd00) && isSpikeId(0xfdff) && !isSpikeId(0xfe00)).toBe(true);
    expect([0xfc10, 0xfd00].every(isObjectId)).toBe(true);
    for (let id = 0; id <= 0xffff; id++) {
      const expected =
        ((id <= 15 || id >= 256) && id < CAMERA_ID_BASE) ||
        isBagId(id) ||
        isGarageId(id) ||
        isSpikeId(id);
      expect(isTargetId(id), String(id)).toBe(expected);
    }
    expect(isTargetId(-1) || isTargetId(0x10000) || isTargetId(1.5)).toBe(false);
    // Verschwinden können nur Entitäten, Taschen, der Hubschrauber und seit M5 Nagelgurte.
    expect([1, HANDLE_MIN, BAG_ID_BASE, HELICOPTER_ID, SPIKE_ID_BASE].every(isRemovableId)).toBe(
      true,
    );
    expect(
      [0, DOOR_ID_BASE, CONTAINER_ID_BASE, 0xf000, 0xf400, 0xfc01, GARAGE_ID_BASE].some(
        isRemovableId,
      ),
    ).toBe(false);
  });

  it('rechnet Positionen in 1/64 m um und begrenzt sie auf 3 Byte', () => {
    expect(POS_UNIT).toBe(64);
    expect(quantizePos(1)).toBe(64);
    expect(quantizePos(-0.5)).toBe(-32);
    expect(dequantizePos(quantizePos(123.456))).toBeCloseTo(123.456, 1);
    // Der Fehler bleibt unter einem halben Schritt (0,8 cm).
    for (let meters = -300; meters <= 300; meters += 0.137) {
      expect(Math.abs(dequantizePos(quantizePos(meters)) - meters)).toBeLessThanOrEqual(1 / 128);
    }
    expect(Object.is(quantizePos(-0.001), 0)).toBe(true);
    expect(quantizePos(1e9)).toBe(0x7fffff);
    expect(quantizePos(-1e9)).toBe(-0x800000);
    expect(quantizePos(Number.NaN)).toBe(0);
    expect(quantizeMarker(10.25)).toBe(21);
    expect(quantizeMarker(1e9)).toBe(0x7fff);
    expect(quantizeMarker(Number.POSITIVE_INFINITY)).toBe(0);
  });

  it('rundet den Blick horizontal auf 256 Schritte', () => {
    expect(packYaw8(0)).toBe(0);
    expect(packYaw8(127)).toBe(0);
    expect(packYaw8(128)).toBe(1);
    // Knapp unter einer vollen Drehung ist wieder Schritt 0.
    expect(packYaw8(65535)).toBe(0);
    for (let step = 0; step < 256; step++) expect(packYaw8(unpackYaw8(step))).toBe(step);
    for (let yaw = 0; yaw < 65536; yaw += 97) {
      const back = unpackYaw8(packYaw8(yaw));
      const error = Math.min((yaw - back) & 0xffff, (back - yaw) & 0xffff);
      expect(error).toBeLessThanOrEqual(128);
    }
  });

  it('packt den Blick vertikal in 16 Stufen mit genauer Mitte, dazu Flags und Stufe', () => {
    expect(unpackPose(packPose(0, 0, 0))).toEqual({ pitch: 0, flags: 0, tier: 0 });
    expect(Object.is(unpackPose(packPose(-1, 0, 0)).pitch, 0)).toBe(true);
    expect(unpackPose(packPose(PITCH_LIMIT, 0, 0)).pitch).toBe(PITCH_LIMIT);
    expect(unpackPose(packPose(-PITCH_LIMIT, 0, 0)).pitch).toBe(-PITCH_LIMIT);
    // Werte außerhalb werden begrenzt, statt überzulaufen.
    expect(unpackPose(packPose(30000, 0, 0)).pitch).toBe(PITCH_LIMIT);
    expect(unpackPose(packPose(-32768, 0, 0)).pitch).toBe(-PITCH_LIMIT);
    const seen = new Set<number>();
    for (let pitch = -PITCH_LIMIT; pitch <= PITCH_LIMIT; pitch += 13) {
      const pose = packPose(pitch, 0, 0);
      seen.add(pose);
      // Höchstens eine halbe Stufe daneben (unter 7°).
      expect(Math.abs(unpackPose(pose).pitch - pitch)).toBeLessThanOrEqual(PITCH_LIMIT / 14 + 1);
      // Einmal gerundet bleibt der Wert stehen.
      expect(packPose(unpackPose(pose).pitch, 0, 0)).toBe(pose);
    }
    expect(seen.size).toBe(16);
    for (let tier = 0; tier < TIER_COUNT; tier++) {
      for (const flags of [0, EntityFlag.Grounded, EntityFlag.Aiming, 3]) {
        const pose = packPose(1234, flags, tier);
        expect(pose).toBeGreaterThanOrEqual(0);
        expect(pose).toBeLessThanOrEqual(255);
        expect(unpackPose(pose)).toMatchObject({ flags, tier });
      }
    }
    for (const tier of [-1, 4, 1.5, Number.NaN]) {
      expect(() => packPose(0, 0, tier), String(tier)).toThrow(RangeError);
    }
  });

  it('packt Waffe, Outfit, Beute, heiße Ware und Heat in 15 Bit und wieder zurück', () => {
    for (let weapon = 0; weapon <= 5; weapon++) {
      for (const outfit of [0, 1, 31, 32, 63]) {
        for (const loot of Object.values(LootTier)) {
          for (const hot of [false, true]) {
            for (let heat = 0; heat <= MAX_HEAT; heat++) {
              const look = packLook({ weapon, outfit, loot, hot, heat });
              expect(isValidLook(look)).toBe(true);
              expect(look & 0x8000).toBe(0);
              expect(unpackLook(look)).toEqual({ weapon, outfit, loot, hot, heat });
            }
          }
        }
      }
    }
    expect(packLook({ weapon: 0, outfit: 0, loot: 0, hot: false, heat: 0 })).toBe(0);
    expect(packLook({ weapon: 2, outfit: 32, loot: 0, hot: false, heat: 0 })).toBe(0x102);
  });

  it('kennt die Seite nur als Uniform: Outfits ab 32 gehören der Polizei', () => {
    expect([0, 1, 31].some(isPoliceOutfit)).toBe(false);
    expect([32, 33, 63].every(isPoliceOutfit)).toBe(true);
    expect(isPoliceOutfit(64)).toBe(false);
    // Im Aussehen gibt es kein Feld für die Seite.
    expect(Object.keys(unpackLook(0)).sort()).toEqual(['heat', 'hot', 'loot', 'outfit', 'weapon']);
  });

  it('lehnt beim Packen ungültige Werte ab', () => {
    const base = { weapon: 0, outfit: 0, loot: LootTier.None, hot: false, heat: 0 };
    for (const weapon of [-1, 6, 7, 1.5, Number.NaN]) {
      expect(() => packLook({ ...base, weapon }), String(weapon)).toThrow(RangeError);
    }
    for (const outfit of [-1, 64, 0.5]) {
      expect(() => packLook({ ...base, outfit }), String(outfit)).toThrow(RangeError);
    }
    expect(() => packLook({ ...base, loot: 3 as LootTier })).toThrow(RangeError);
    for (const heat of [-1, 6, 7]) {
      expect(() => packLook({ ...base, heat }), String(heat)).toThrow(RangeError);
    }
  });

  it('erkennt ungültiges Aussehen: Waffe über 5, Beute-Stufe 3, Heat über 5, Bit 15', () => {
    expect(isValidLook(6)).toBe(false);
    expect(isValidLook(7)).toBe(false);
    expect(isValidLook(3 << 9)).toBe(false);
    expect(isValidLook(6 << 12)).toBe(false);
    expect(isValidLook(7 << 12)).toBe(false);
    expect(isValidLook(0x8000)).toBe(false);
    expect(isValidLook(-1)).toBe(false);
    let valid = 0;
    for (let look = 0; look <= 0xffff; look++) if (isValidLook(look)) valid++;
    // 6 Waffen × 64 Outfits × 3 Beute-Stufen × 2 × 6 Heat-Stufen
    expect(valid).toBe(6 * 64 * 3 * 2 * 6);
  });

  it('packt Wetter und Nacht in ein Byte', () => {
    expect(packEnv({ weather: Weather.Clear, night: false })).toBe(0);
    expect(packEnv({ weather: Weather.Rain, night: false })).toBe(1);
    expect(packEnv({ weather: Weather.Fog, night: true })).toBe(6);
    for (let value = 0; value <= 255; value++) {
      expect(isValidEnv(value), String(value)).toBe([0, 1, 2, 4, 5, 6].includes(value));
    }
    expect(() => packEnv({ weather: 3 as Weather, night: false })).toThrow(RangeError);
    // Seit Protokoll 5 steht das Byte nicht mehr im Welcome, aber im VisFrame und im Client
    // (client.env): Hin und zurück bleibt es gleich.
    for (const weather of [Weather.Clear, Weather.Rain, Weather.Fog]) {
      for (const night of [false, true]) {
        expect(unpackEnv(packEnv({ weather, night }))).toEqual({ weather, night });
      }
    }
  });

  it('rechnet die Restzeit einer Aktivität in Zehntelsekunden um, aufgerundet', () => {
    expect(packActivityLeft(0)).toBe(0);
    expect(packActivityLeft(-5)).toBe(0);
    expect(packActivityLeft(Number.NaN)).toBe(0);
    expect(packActivityLeft(1)).toBe(1);
    expect(packActivityLeft(3)).toBe(1);
    expect(packActivityLeft(30)).toBe(10);
    expect(packActivityLeft(90)).toBe(30);
    expect(packActivityLeft(100000)).toBe(255);
  });
});
