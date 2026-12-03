/**
 * Minimaler binärer Codec (Little Endian) mit strikten Grenzprüfungen.
 * Jeder Lesefehler wirft einen ProtocolError. Der Server trennt dann die Verbindung.
 */

export class ProtocolError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ProtocolError';
  }
}

const I24_MIN = -0x800000;
const I24_MAX = 0x7fffff;

const textEncoder = new TextEncoder();
// ignoreBOM: Ein führendes BOM bleibt als Zeichen erhalten, statt still zu verschwinden. So
// gehört zu jeder gültigen Bytefolge genau ein String und umgekehrt.
const strictUtf8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });

export class ByteWriter {
  private buffer: Uint8Array;
  private view: DataView;
  private offset = 0;

  constructor(initialCapacity = 64) {
    this.buffer = new Uint8Array(initialCapacity);
    this.view = new DataView(this.buffer.buffer);
  }

  private ensure(bytes: number): void {
    const needed = this.offset + bytes;
    if (needed <= this.buffer.length) return;
    let capacity = this.buffer.length * 2;
    while (capacity < needed) capacity *= 2;
    const next = new Uint8Array(capacity);
    next.set(this.buffer.subarray(0, this.offset));
    this.buffer = next;
    this.view = new DataView(next.buffer);
  }

  u8(value: number): this {
    this.ensure(1);
    this.view.setUint8(this.offset, value);
    this.offset += 1;
    return this;
  }

  i8(value: number): this {
    this.ensure(1);
    this.view.setInt8(this.offset, value);
    this.offset += 1;
    return this;
  }

  u16(value: number): this {
    this.ensure(2);
    this.view.setUint16(this.offset, value, true);
    this.offset += 2;
    return this;
  }

  i16(value: number): this {
    this.ensure(2);
    this.view.setInt16(this.offset, value, true);
    this.offset += 2;
    return this;
  }

  /**
   * Ganze Zahl mit Vorzeichen in 3 Bytes. Anders als die übrigen Schreiber prüft dieser den
   * Bereich: Ein DataView kennt kein i24, und ein stiller Überlauf ergäbe eine falsche Position.
   */
  i24(value: number): this {
    if (!Number.isInteger(value) || value < I24_MIN || value > I24_MAX) {
      throw new ProtocolError(`Wert passt nicht in 3 Bytes: ${value}`);
    }
    this.ensure(3);
    this.view.setUint8(this.offset, value & 0xff);
    this.view.setUint8(this.offset + 1, (value >> 8) & 0xff);
    this.view.setUint8(this.offset + 2, (value >> 16) & 0xff);
    this.offset += 3;
    return this;
  }

  u32(value: number): this {
    this.ensure(4);
    this.view.setUint32(this.offset, value, true);
    this.offset += 4;
    return this;
  }

  f32(value: number): this {
    this.ensure(4);
    this.view.setFloat32(this.offset, value, true);
    this.offset += 4;
    return this;
  }

  /** UTF-8-String mit uint16-Längenpräfix (Länge in Bytes). */
  string(value: string, maxBytes: number): this {
    const bytes = textEncoder.encode(value);
    if (bytes.length > maxBytes || bytes.length > 0xffff) {
      throw new ProtocolError(`String zu lang: ${bytes.length} > ${maxBytes} Bytes`);
    }
    this.u16(bytes.length);
    this.ensure(bytes.length);
    this.buffer.set(bytes, this.offset);
    this.offset += bytes.length;
    return this;
  }

  /** Bisher geschriebene Bytes. */
  get length(): number {
    return this.offset;
  }

  /** Liefert eine Kopie in exakt passender Größe. */
  finish(): Uint8Array {
    return this.buffer.slice(0, this.offset);
  }
}

export class ByteReader {
  private readonly view: DataView;
  private offset = 0;

  constructor(private readonly bytes: Uint8Array) {
    this.view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  }

  private need(bytes: number): void {
    if (this.offset + bytes > this.bytes.byteLength) {
      throw new ProtocolError('Nachricht zu kurz');
    }
  }

  get remaining(): number {
    return this.bytes.byteLength - this.offset;
  }

  u8(): number {
    this.need(1);
    const value = this.view.getUint8(this.offset);
    this.offset += 1;
    return value;
  }

  i8(): number {
    this.need(1);
    const value = this.view.getInt8(this.offset);
    this.offset += 1;
    return value;
  }

  u16(): number {
    this.need(2);
    const value = this.view.getUint16(this.offset, true);
    this.offset += 2;
    return value;
  }

  i16(): number {
    this.need(2);
    const value = this.view.getInt16(this.offset, true);
    this.offset += 2;
    return value;
  }

  /** Ganze Zahl mit Vorzeichen aus 3 Bytes. */
  i24(): number {
    this.need(3);
    const value =
      this.view.getUint8(this.offset) |
      (this.view.getUint8(this.offset + 1) << 8) |
      (this.view.getInt8(this.offset + 2) << 16);
    this.offset += 3;
    return value;
  }

  u32(): number {
    this.need(4);
    const value = this.view.getUint32(this.offset, true);
    this.offset += 4;
    return value;
  }

  /** Liest einen float32 und lehnt NaN und Unendlich ab. */
  f32(): number {
    this.need(4);
    const value = this.view.getFloat32(this.offset, true);
    this.offset += 4;
    if (!Number.isFinite(value)) throw new ProtocolError('Ungültige Fließkommazahl');
    return value;
  }

  string(maxBytes: number): string {
    const length = this.u16();
    if (length > maxBytes) throw new ProtocolError('String zu lang');
    this.need(length);
    const slice = this.bytes.subarray(this.offset, this.offset + length);
    this.offset += length;
    try {
      return strictUtf8.decode(slice);
    } catch {
      throw new ProtocolError('Ungültiges UTF-8');
    }
  }

  /** Nachrichten müssen vollständig gelesen werden. Angehängte Bytes sind ein Fehler. */
  expectEnd(): void {
    if (this.remaining !== 0) throw new ProtocolError('Unerwartete Bytes am Nachrichtenende');
  }
}
