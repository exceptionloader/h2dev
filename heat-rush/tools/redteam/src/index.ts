/**
 * Red-Team-Werkzeuge: feindliche Clients für die TEST-Umgebung.
 *
 * Diese Clients sprechen das Protokoll direkt und halten sich absichtlich nicht an die Regeln
 * (zu viele Eingaben, kaputte Nachrichten, erfundene Nachrichtentypen). Die Tests prüfen damit,
 * dass jeder Angriff entweder wirkungslos bleibt oder erkannt wird.
 *
 * Dieses Paket wird nie ausgeliefert und verbindet sich nur mit Servern, die der Test selbst
 * startet.
 */
import {
  ClientOp,
  PROTOCOL_VERSION,
  decodeServerMessage,
  encodeClientMessage,
  type InputMessage,
  type KickMessage,
  type ServerMessage,
  type SnapshotMessage,
  type WelcomeMessage,
} from '@heatrush/protocol';
import WebSocket from 'ws';

export interface RawClientOptions {
  url: string;
  origin?: string;
}

/** Roher Protokoll-Client ohne jede Regelprüfung. */
export class RawClient {
  readonly messages: ServerMessage[] = [];
  closed = false;
  closeCode: number | null = null;
  private readonly socket: WebSocket;
  private readonly waiters: (() => void)[] = [];
  private lastTick = 0;

  private constructor(socket: WebSocket) {
    this.socket = socket;
    socket.binaryType = 'arraybuffer';
    socket.on('message', (data: ArrayBuffer, isBinary: boolean) => {
      if (!isBinary) return;
      try {
        this.messages.push(decodeServerMessage(new Uint8Array(data)));
      } catch {
        // Für einen feindlichen Client uninteressant
      }
      this.notify();
    });
    socket.on('close', (code) => {
      this.closed = true;
      this.closeCode = code;
      this.notify();
    });
    socket.on('error', () => {
      this.closed = true;
      this.notify();
    });
  }

  /** Verbindet sich. Wirft, wenn der Server den Handshake ablehnt. */
  static connect(options: RawClientOptions): Promise<RawClient> {
    return new Promise((resolve, reject) => {
      const socket = new WebSocket(
        options.url,
        options.origin === undefined ? {} : { origin: options.origin },
      );
      const client = new RawClient(socket);
      socket.once('open', () => resolve(client));
      socket.once('error', (error) => reject(error));
      socket.once('unexpected-response', (_request, response) => {
        reject(new Error(`Handshake abgelehnt: HTTP ${response.statusCode}`));
      });
    });
  }

  private notify(): void {
    for (const waiter of this.waiters.splice(0)) waiter();
  }

  /** Wartet, bis die Bedingung erfüllt ist, die Verbindung endet oder die Zeit abläuft. */
  async waitFor(condition: () => boolean, timeoutMs = 3000): Promise<boolean> {
    const deadline = Date.now() + timeoutMs;
    while (!condition()) {
      if (this.closed && !condition()) return condition();
      const remaining = deadline - Date.now();
      if (remaining <= 0) return false;
      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, Math.min(remaining, 50));
        this.waiters.push(() => {
          clearTimeout(timer);
          resolve();
        });
      });
    }
    return true;
  }

  waitForClose(timeoutMs = 3000): Promise<boolean> {
    return this.waitFor(() => this.closed, timeoutMs);
  }

  sendRaw(bytes: Uint8Array): void {
    if (this.socket.readyState === WebSocket.OPEN) this.socket.send(bytes, { binary: true });
  }

  sendText(text: string): void {
    if (this.socket.readyState === WebSocket.OPEN) this.socket.send(text);
  }

  sendHello(ticket: string, protocolVersion = PROTOCOL_VERSION): void {
    this.sendRaw(encodeClientMessage({ type: 'hello', protocolVersion, ticket }));
  }

  /**
   * Sendet einen Eingabe-Frame. Ohne tick wird die nächste sinnvolle Tick-Nummer benutzt:
   * knapp vor dem zuletzt gesehenen Server-Tick und immer höher als die vorige.
   */
  sendInput(fields: Partial<Omit<InputMessage, 'type'>> = {}): void {
    const serverTick = this.latestSnapshot()?.tick ?? this.welcome()?.serverTick ?? 0;
    const tick = fields.tick ?? Math.max(this.lastTick + 1, serverTick + 3);
    this.lastTick = Math.max(this.lastTick, tick);
    this.sendRaw(
      encodeClientMessage({
        type: 'input',
        tick,
        ackTick: fields.ackTick ?? this.latestSnapshot()?.tick ?? 0,
        moveX: fields.moveX ?? 0,
        moveZ: fields.moveZ ?? 0,
        yaw: fields.yaw ?? 0,
        pitch: fields.pitch ?? 0,
        buttons: fields.buttons ?? 0,
      }),
    );
  }

  welcome(): WelcomeMessage | undefined {
    return this.messages.find((message): message is WelcomeMessage => message.type === 'welcome');
  }

  kick(): KickMessage | undefined {
    return this.messages.find((message): message is KickMessage => message.type === 'kick');
  }

  latestSnapshot(): SnapshotMessage | undefined {
    for (let i = this.messages.length - 1; i >= 0; i--) {
      const message = this.messages[i]!;
      if (message.type === 'snapshot') return message;
    }
    return undefined;
  }

  close(): void {
    this.socket.terminate();
  }
}

export interface MalformedSample {
  name: string;
  bytes: Uint8Array;
}

/** Kaputte und erfundene Nachrichten, die ein Cheat-Menü typischerweise ausprobieren würde. */
export function malformedSamples(): MalformedSample[] {
  const validInput = encodeClientMessage({
    type: 'input',
    tick: 1,
    ackTick: 0,
    moveX: 0,
    moveZ: 127,
    yaw: 0,
    pitch: 0,
    buttons: 0,
  });
  const withByte = (offset: number, value: number): Uint8Array => {
    const copy = validInput.slice();
    copy[offset] = value;
    return copy;
  };
  const fakeSetPosition = new Uint8Array(13);
  const view = new DataView(fakeSetPosition.buffer);
  view.setUint8(0, 0x10);
  view.setFloat32(1, 1000, true);
  view.setFloat32(5, 50, true);
  view.setFloat32(9, 1000, true);

  return [
    { name: 'leere Nachricht', bytes: new Uint8Array(0) },
    { name: 'erfundene SetPosition-Nachricht', bytes: fakeSetPosition },
    {
      name: 'erfundene GiveMoney-Nachricht',
      bytes: new Uint8Array([0x20, 0xff, 0xff, 0xff, 0x7f]),
    },
    { name: 'Server-Opcode vom Client', bytes: new Uint8Array([0x82, 0, 0, 0, 0]) },
    { name: 'abgeschnittener Input', bytes: validInput.slice(0, 9) },
    { name: 'Input mit angehängten Bytes', bytes: new Uint8Array([...validInput, 1, 2, 3]) },
    { name: 'unbekannte Tasten-Bits (z. B. "Fly")', bytes: withByte(15, 0xff) },
    { name: 'Bewegungsachse -128', bytes: withByte(9, 0x80) },
    {
      name: 'Hello mit Längenfeld über der Grenze',
      bytes: new Uint8Array([ClientOp.Hello, 1, 0, 0xff, 0xff, 65]),
    },
    { name: 'nur ein Opcode', bytes: new Uint8Array([ClientOp.Input]) },
  ];
}
