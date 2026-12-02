import {
  ClientOp,
  MAX_CLIENT_MESSAGE_BYTES,
  ProtocolError,
  decodeClientMessage,
} from '@heatrush/protocol';
import { describe, expect, it } from 'vitest';
import { brokenFrames, malformedSamples } from '../src/index';

describe('Kaputte Nachrichten', () => {
  const samples = malformedSamples();

  it('werden alle vom Decoder des Servers abgelehnt', () => {
    for (const sample of samples) {
      expect(() => decodeClientMessage(sample.bytes), sample.name).toThrow(ProtocolError);
    }
  });

  it('haben eindeutige Namen und passen durch den Transport', () => {
    // Der Transport lehnt zu große Nachrichten selbst ab. Die Beispiele sollen den Decoder treffen.
    expect(new Set(samples.map((sample) => sample.name)).size).toBe(samples.length);
    for (const sample of samples) {
      expect(sample.bytes.byteLength, sample.name).toBeLessThanOrEqual(MAX_CLIENT_MESSAGE_BYTES);
    }
  });

  it('decken jeden Nachrichtentyp und jedes neue Feld der Version 2 ab', () => {
    const byOp = (op: number): number => samples.filter((sample) => sample.bytes[0] === op).length;
    expect(byOp(ClientOp.Hello)).toBeGreaterThanOrEqual(3);
    expect(byOp(ClientOp.Input)).toBeGreaterThanOrEqual(10);
    expect(byOp(ClientOp.Action)).toBeGreaterThanOrEqual(5);
    const names = samples.map((sample) => sample.name).join('\n');
    for (const topic of ['Tasten-Bit', 'Waffen-Slot', 'Eingabegerät', 'Action mit', 'Version 1']) {
      expect(names).toContain(topic);
    }
  });

  it('liefert bei jedem Aufruf frische Kopien', () => {
    const first = malformedSamples();
    first[1]!.bytes.fill(0xff);
    expect(malformedSamples()[1]!.bytes).not.toEqual(first[1]!.bytes);
  });
});

describe('Kaputte WebSocket-Frames', () => {
  it('haben eindeutige Namen, sind winzig und bei jedem Aufruf frische Kopien', () => {
    const frames = brokenFrames();
    expect(frames.length).toBeGreaterThanOrEqual(5);
    expect(new Set(frames.map((frame) => frame.name)).size).toBe(frames.length);
    // Der Angriff kostet nichts: Jeder dieser Frames hat höchstens ein paar Bytes.
    for (const frame of frames) expect(frame.bytes.byteLength, frame.name).toBeLessThanOrEqual(8);
    frames[0]!.bytes.fill(0);
    expect(brokenFrames()[0]!.bytes[0]).toBe(0x83);
  });

  it('sind auf der Ebene von WebSocket kaputt, nicht erst im Spielprotokoll', () => {
    for (const frame of brokenFrames()) {
      const [first, second] = frame.bytes as unknown as [number, number];
      const opcode = first & 0x0f;
      const rsv = first & 0x70;
      const masked = (second & 0x80) !== 0;
      const length = second & 0x7f;
      const announced = length === 126 ? (frame.bytes[2]! << 8) | frame.bytes[3]! : length;
      const reservedOpcode = (opcode >= 3 && opcode <= 7) || opcode >= 0x0b;
      const controlTooLong = opcode >= 0x08 && announced > 125;
      const tooBig = announced > MAX_CLIENT_MESSAGE_BYTES;
      expect(reservedOpcode || rsv !== 0 || !masked || controlTooLong || tooBig, frame.name).toBe(
        true,
      );
    }
  });
});
