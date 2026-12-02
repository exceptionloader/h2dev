import {
  ClientOp,
  MAX_CLIENT_MESSAGE_BYTES,
  ProtocolError,
  decodeClientMessage,
} from '@heatrush/protocol';
import { describe, expect, it } from 'vitest';
import { malformedSamples } from '../src/index';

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
