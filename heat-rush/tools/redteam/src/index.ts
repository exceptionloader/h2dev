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
  ActionKind,
  ClientOp,
  InputDevice,
  PITCH_LIMIT,
  PROTOCOL_VERSION,
  WEAPON_SLOTS,
  decodeServerMessage,
  encodeClientMessage,
  type ActionMessage,
  type ActionResultMessage,
  type EventsMessage,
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
  private lastRequestId = 0;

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

  sendHello(
    ticket: string,
    protocolVersion = PROTOCOL_VERSION,
    device: InputDevice = InputDevice.MouseKeyboard,
  ): void {
    this.sendRaw(encodeClientMessage({ type: 'hello', protocolVersion, device, ticket }));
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
        viewDelay: fields.viewDelay ?? 48,
        moveX: fields.moveX ?? 0,
        moveZ: fields.moveZ ?? 0,
        yaw: fields.yaw ?? 0,
        pitch: fields.pitch ?? 0,
        buttons: fields.buttons ?? 0,
        slot: fields.slot ?? 0,
        target: fields.target ?? 0,
      }),
    );
  }

  /** Sendet eine Aktion und liefert ihre requestId. Ohne Angabe wird fortlaufend gezählt. */
  sendAction(fields: Partial<Omit<ActionMessage, 'type'>> = {}): number {
    const requestId = fields.requestId ?? (this.lastRequestId = (this.lastRequestId + 1) & 0xffff);
    this.sendRaw(
      encodeClientMessage({
        type: 'action',
        requestId,
        kind: fields.kind ?? ActionKind.Respawn,
        a: fields.a ?? 0,
        b: fields.b ?? 0,
      }),
    );
    return requestId;
  }

  welcome(): WelcomeMessage | undefined {
    return this.messages.find((message): message is WelcomeMessage => message.type === 'welcome');
  }

  kick(): KickMessage | undefined {
    return this.messages.find((message): message is KickMessage => message.type === 'kick');
  }

  actionResults(): ActionResultMessage[] {
    return this.messages.filter(
      (message): message is ActionResultMessage => message.type === 'actionResult',
    );
  }

  events(): EventsMessage[] {
    return this.messages.filter((message): message is EventsMessage => message.type === 'events');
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

/**
 * Kaputte und erfundene Nachrichten, die ein Cheat-Menü typischerweise ausprobieren würde.
 * Jede einzelne muss zur Trennung führen. Aufbau der Nachrichten: docs/design/M2.md, Abschnitt 1.
 */
export function malformedSamples(): MalformedSample[] {
  const validInput = encodeClientMessage({
    type: 'input',
    tick: 1,
    ackTick: 0,
    viewDelay: 48,
    moveX: 0,
    moveZ: 127,
    yaw: 0,
    pitch: 0,
    buttons: 0,
    slot: 0,
    target: 0,
  });
  const validAction = encodeClientMessage({
    type: 'action',
    requestId: 1,
    kind: ActionKind.Respawn,
    a: 0,
    b: 0,
  });
  const validHello = encodeClientMessage({
    type: 'hello',
    protocolVersion: PROTOCOL_VERSION,
    device: InputDevice.MouseKeyboard,
    ticket: 'ticket',
  });
  const patched = (source: Uint8Array, mutate: (view: DataView) => void): Uint8Array => {
    const copy = source.slice();
    mutate(new DataView(copy.buffer));
    return copy;
  };
  // Positionen im Input: tick 1, ackTick 5, viewDelay 9, moveX 10, moveZ 11, yaw 12, pitch 14,
  // buttons 16, slot 18, target 19
  const inputWith = (mutate: (view: DataView) => void): Uint8Array => patched(validInput, mutate);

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
    { name: 'erfundener Opcode direkt hinter Action', bytes: new Uint8Array([0x04, 1, 0, 1]) },
    { name: 'Server-Opcode vom Client', bytes: new Uint8Array([0x82, 0, 0, 0, 0]) },
    {
      name: 'Server-Opcode ActionResult vom Client',
      bytes: new Uint8Array([0x86, 1, 0, 0]),
    },
    { name: 'nur ein Opcode', bytes: new Uint8Array([ClientOp.Input]) },
    { name: 'abgeschnittener Input', bytes: validInput.slice(0, 9) },
    { name: 'Input ohne das letzte Byte', bytes: validInput.slice(0, validInput.length - 1) },
    { name: 'Input mit angehängten Bytes', bytes: new Uint8Array([...validInput, 1, 2, 3]) },
    {
      name: 'Input im alten Format der Version 1 (16 Byte)',
      bytes: new Uint8Array([ClientOp.Input, 1, 0, 0, 0, 0, 0, 0, 0, 0, 127, 0, 0, 0, 0, 0]),
    },
    { name: 'Input mit tick 0', bytes: inputWith((v) => v.setUint32(1, 0, true)) },
    { name: 'Bewegungsachse X -128', bytes: inputWith((v) => v.setInt8(10, -128)) },
    { name: 'Bewegungsachse Z -128', bytes: inputWith((v) => v.setInt8(11, -128)) },
    {
      name: 'Pitch über der Grenze',
      bytes: inputWith((v) => v.setInt16(14, PITCH_LIMIT + 1, true)),
    },
    { name: 'Pitch -32768', bytes: inputWith((v) => v.setInt16(14, -32768, true)) },
    {
      name: 'unbekannte Tasten-Bits (z. B. "Fly")',
      bytes: inputWith((v) => v.setUint16(16, 0xffff, true)),
    },
    {
      name: 'ein einzelnes unbekanntes Tasten-Bit (Bit 8)',
      bytes: inputWith((v) => v.setUint16(16, 0x0100, true)),
    },
    {
      name: 'höchstes unbekanntes Tasten-Bit (Bit 15)',
      bytes: inputWith((v) => v.setUint16(16, 0x8000, true)),
    },
    {
      name: 'Waffen-Slot 4 (einer hinter dem letzten)',
      bytes: inputWith((v) => v.setUint8(18, WEAPON_SLOTS)),
    },
    { name: 'Waffen-Slot 255', bytes: inputWith((v) => v.setUint8(18, 255)) },
    {
      name: 'Hello mit Längenfeld über der Grenze',
      bytes: new Uint8Array([ClientOp.Hello, PROTOCOL_VERSION, 0, 1, 0xff, 0xff, 65]),
    },
    {
      name: 'Hello mit Eingabegerät 0',
      bytes: patched(validHello, (v) => v.setUint8(3, 0)),
    },
    {
      name: 'Hello mit erfundenem Eingabegerät 9',
      bytes: patched(validHello, (v) => v.setUint8(3, 9)),
    },
    { name: 'nur der Opcode von Action', bytes: new Uint8Array([ClientOp.Action]) },
    { name: 'abgeschnittene Action', bytes: validAction.slice(0, validAction.length - 1) },
    { name: 'Action mit angehängtem Byte', bytes: new Uint8Array([...validAction, 0]) },
    { name: 'Action mit Art 0', bytes: patched(validAction, (v) => v.setUint8(3, 0)) },
    {
      name: 'Action mit erfundener Art (z. B. "GiveMoney")',
      bytes: patched(validAction, (v) => v.setUint8(3, 99)),
    },
    { name: 'Action mit Art 255', bytes: patched(validAction, (v) => v.setUint8(3, 255)) },
  ];
}
