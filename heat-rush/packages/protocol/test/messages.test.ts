import { describe, expect, it } from 'vitest';
import {
  Button,
  ClientOp,
  INPUT_MESSAGE_BYTES,
  KickReason,
  MAX_CLIENT_MESSAGE_BYTES,
  MAX_TICKET_BYTES,
  PITCH_LIMIT,
  PROTOCOL_VERSION,
  ProtocolError,
  decodeClientMessage,
  decodeServerMessage,
  encodeClientMessage,
  encodeServerMessage,
  type InputMessage,
  type SnapshotMessage,
} from '../src/index';

const input: InputMessage = {
  type: 'input',
  seq: 42,
  ackTick: 1234,
  moveX: -127,
  moveZ: 127,
  yaw: 65535,
  pitch: -PITCH_LIMIT,
  buttons: Button.Jump | Button.Sprint,
};

describe('Client-Nachrichten', () => {
  it('kodiert und dekodiert Hello verlustfrei', () => {
    const bytes = encodeClientMessage({
      type: 'hello',
      protocolVersion: PROTOCOL_VERSION,
      ticket: 'abc.äöü',
    });
    expect(decodeClientMessage(bytes)).toEqual({
      type: 'hello',
      protocolVersion: PROTOCOL_VERSION,
      ticket: 'abc.äöü',
    });
  });

  it('kodiert und dekodiert Input verlustfrei', () => {
    const bytes = encodeClientMessage(input);
    expect(bytes.byteLength).toBe(INPUT_MESSAGE_BYTES);
    expect(decodeClientMessage(bytes)).toEqual(input);
  });

  it('lehnt leere und zu große Nachrichten ab', () => {
    expect(() => decodeClientMessage(new Uint8Array(0))).toThrow(ProtocolError);
    expect(() => decodeClientMessage(new Uint8Array(MAX_CLIENT_MESSAGE_BYTES + 1))).toThrow(
      ProtocolError,
    );
  });

  it('lehnt unbekannte Nachrichtentypen ab (z. B. eine erfundene "SetPosition"-Nachricht)', () => {
    const fake = new Uint8Array(13);
    fake[0] = 0x10;
    expect(() => decodeClientMessage(fake)).toThrow(/Unbekannter Nachrichtentyp/);
    // Server-Opcodes sind vom Client aus ebenfalls ungültig.
    const serverOp = encodeServerMessage({ type: 'kick', reason: KickReason.Shutdown });
    expect(() => decodeClientMessage(serverOp)).toThrow(ProtocolError);
  });

  it('lehnt abgeschnittene Nachrichten und angehängte Bytes ab', () => {
    const bytes = encodeClientMessage(input);
    expect(() => decodeClientMessage(bytes.subarray(0, bytes.length - 1))).toThrow(ProtocolError);
    const extended = new Uint8Array(bytes.length + 1);
    extended.set(bytes);
    expect(() => decodeClientMessage(extended)).toThrow(ProtocolError);

    const hello = encodeClientMessage({ type: 'hello', protocolVersion: 1, ticket: 'ticket' });
    const helloExtended = new Uint8Array(hello.length + 3);
    helloExtended.set(hello);
    expect(() => decodeClientMessage(helloExtended)).toThrow(/Unerwartete Bytes/);
  });

  it('lehnt ungültige Feldwerte ab', () => {
    const tamper = (mutate: (view: DataView) => void): Uint8Array => {
      const bytes = encodeClientMessage(input);
      mutate(new DataView(bytes.buffer));
      return bytes;
    };
    // seq = 0
    expect(() => decodeClientMessage(tamper((v) => v.setUint32(1, 0, true)))).toThrow(/seq/);
    // moveX = -128
    expect(() => decodeClientMessage(tamper((v) => v.setInt8(9, -128)))).toThrow(/Bewegungsachse/);
    // moveZ = -128
    expect(() => decodeClientMessage(tamper((v) => v.setInt8(10, -128)))).toThrow(/Bewegungsachse/);
    // Pitch über der Grenze
    expect(() => decodeClientMessage(tamper((v) => v.setInt16(13, PITCH_LIMIT + 1, true)))).toThrow(
      /Pitch/,
    );
    expect(() =>
      decodeClientMessage(tamper((v) => v.setInt16(13, -PITCH_LIMIT - 1, true))),
    ).toThrow(/Pitch/);
    // Unbekanntes Tasten-Bit
    expect(() => decodeClientMessage(tamper((v) => v.setUint8(15, 0x80)))).toThrow(/Tasten/);
  });

  it('lehnt ein Hello mit zu langem Ticket oder kaputtem UTF-8 ab', () => {
    const tooLong = new Uint8Array(1 + 2 + 2 + 10);
    const view = new DataView(tooLong.buffer);
    view.setUint8(0, ClientOp.Hello);
    view.setUint16(1, PROTOCOL_VERSION, true);
    view.setUint16(3, MAX_TICKET_BYTES + 1, true);
    expect(() => decodeClientMessage(tooLong)).toThrow(ProtocolError);

    const badUtf8 = new Uint8Array([ClientOp.Hello, 1, 0, 2, 0, 0xff, 0xfe]);
    expect(() => decodeClientMessage(badUtf8)).toThrow(/UTF-8/);
  });

  it('wirft bei zufälligen Bytes ausschließlich ProtocolError (Fuzzing)', () => {
    let seed = 0x12345678;
    const next = (): number => {
      // xorshift32: deterministisch, damit der Test reproduzierbar bleibt
      seed ^= seed << 13;
      seed ^= seed >>> 17;
      seed ^= seed << 5;
      return (seed >>> 0) / 0x100000000;
    };
    for (let i = 0; i < 5000; i++) {
      const length = Math.floor(next() * 40);
      const bytes = new Uint8Array(length);
      for (let j = 0; j < length; j++) bytes[j] = Math.floor(next() * 256);
      // Die Hälfte der Fälle beginnt mit einem gültigen Opcode, um tiefer in den Decoder zu kommen.
      if (length > 0 && next() < 0.5) bytes[0] = next() < 0.5 ? ClientOp.Hello : ClientOp.Input;
      try {
        decodeClientMessage(bytes);
      } catch (error) {
        expect(error).toBeInstanceOf(ProtocolError);
      }
    }
  });
});

describe('Server-Nachrichten', () => {
  const state = { x: 1.5, y: 0.25, z: -3.75, vx: 0.5, vy: -1.5, vz: 2, flags: 1 };

  it('kodiert und dekodiert Welcome', () => {
    const message = {
      type: 'welcome' as const,
      protocolVersion: PROTOCOL_VERSION,
      playerId: 7,
      tickRate: 30,
      serverTick: 99,
      levelId: 1,
      yaw: 8192,
      state,
    };
    expect(decodeServerMessage(encodeServerMessage(message))).toEqual(message);
  });

  it('kodiert und dekodiert Snapshots mit Entitäten', () => {
    const message: SnapshotMessage = {
      type: 'snapshot',
      tick: 1000,
      ackSeq: 998,
      backlog: 1,
      state,
      entities: [
        { id: 1, x: 1, y: 2, z: 3, yaw: 100, flags: 1 },
        { id: 65535, x: -1000.5, y: 0, z: 1000.5, yaw: 65535, flags: 0 },
      ],
    };
    expect(decodeServerMessage(encodeServerMessage(message))).toEqual(message);
  });

  it('kodiert und dekodiert PlayerInfo und Kick', () => {
    const info = { type: 'playerInfo' as const, id: 3, name: 'Jörg 🚓' };
    expect(decodeServerMessage(encodeServerMessage(info))).toEqual(info);
    const kick = { type: 'kick' as const, reason: KickReason.Violation };
    expect(decodeServerMessage(encodeServerMessage(kick))).toEqual(kick);
  });

  it('lehnt NaN in Zuständen ab', () => {
    const bytes = encodeServerMessage({
      type: 'snapshot',
      tick: 1,
      ackSeq: 1,
      backlog: 0,
      state: { ...state, x: Number.NaN },
      entities: [],
    });
    expect(() => decodeServerMessage(bytes)).toThrow(ProtocolError);
  });
});
