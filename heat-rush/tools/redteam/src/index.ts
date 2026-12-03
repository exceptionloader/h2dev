/**
 * Red-Team-Werkzeuge: feindliche Clients für die TEST-Umgebung.
 *
 * Diese Clients sprechen das Protokoll direkt und halten sich absichtlich nicht an die Regeln
 * (zu viele Eingaben, kaputte Nachrichten, erfundene Nachrichtentypen). Die Tests prüfen damit,
 * dass jeder Angriff entweder wirkungslos bleibt oder erkannt wird.
 *
 * Seit M3 dazu: Clients, die alles auslesen, was ankommt (fog.ts), Angriffe auf das
 * Fog-of-War (fog-attacks.ts), Bots für Abnahme und Lasttest (bots.ts) und der Transport für
 * Läufe im Gleichschritt (rig.ts).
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
import { randomBytes } from 'node:crypto';
import { connect as connectTcp, type Socket } from 'node:net';
import WebSocket from 'ws';

// Feindliche Kampf-Clients (Schnellfeuer, Backtracking, vorgetäuschte Latenz, ...)
export * from './combat';
// Clients, Angriffe und Bots für das Fog-of-War (M3)
export * from './fog';
export * from './fog-attacks';
export * from './bots';
export * from './rig';
export * from './m4-bots';
export * from './chaos';
export * from './m4-attacks';
// Fahrende Bots und feindliche Fahrer (M5)
export * from './drive-bots';
export * from './m5-bots';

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

export interface RawUpgradeOptions {
  port: number;
  host?: string;
  path?: string;
  origin?: string;
}

/**
 * Baut eine rohe TCP-Verbindung auf und schickt den WebSocket-Handshake von Hand. Danach kann
 * der Aufrufer beliebige Bytes senden, auch Frames, die keine WebSocket-Bibliothek je erzeugen
 * würde (siehe brokenFrames). Wirft, wenn der Server den Handshake ablehnt.
 *
 * Wer so eine Verbindung offen lässt und nichts sendet, belegt beim Server einen Warteplatz,
 * ohne je ein Ticket zu zeigen.
 */
export function rawUpgrade(options: RawUpgradeOptions): Promise<Socket> {
  return new Promise((resolve, reject) => {
    const socket = connectTcp(options.port, options.host ?? '127.0.0.1');
    // Der Server darf die Verbindung jederzeit abreißen. Das ist für den Angreifer kein Fehler.
    socket.on('error', () => undefined);
    socket.once('error', reject);
    let response = '';
    const onData = (chunk: Buffer): void => {
      response += chunk.toString('latin1');
      if (!response.includes('\r\n\r\n')) return;
      socket.off('data', onData);
      socket.off('error', reject);
      // Was der Server danach schickt, interessiert nicht, muss aber abfließen.
      socket.resume();
      if (response.startsWith('HTTP/1.1 101')) resolve(socket);
      else {
        socket.destroy();
        reject(new Error(`Handshake abgelehnt: ${response.split('\r\n')[0]}`));
      }
    };
    socket.on('data', onData);
    socket.once('connect', () => {
      socket.write(
        `GET ${options.path ?? '/ws'} HTTP/1.1\r\nHost: redteam\r\n` +
          'Upgrade: websocket\r\nConnection: Upgrade\r\n' +
          `Sec-WebSocket-Key: ${randomBytes(16).toString('base64')}\r\n` +
          'Sec-WebSocket-Version: 13\r\n' +
          (options.origin === undefined ? '' : `Origin: ${options.origin}\r\n`) +
          '\r\n',
      );
    });
  });
}

/**
 * WebSocket-Frames, die gegen das Protokoll (RFC 6455) oder die Größengrenze des Servers
 * verstoßen. Die Transport-Bibliothek meldet dafür einen Fehler auf der Verbindung. Der Server
 * muss diesen Fehler bei JEDER Verbindung abfangen, auch bei einer, die er schon abgelehnt
 * hat: Sonst beendet ein einziger solcher Frame den ganzen Prozess.
 */
export function brokenFrames(): MalformedSample[] {
  const mask = [0, 0, 0, 0];
  return [
    { name: 'reservierter Opcode 3', bytes: new Uint8Array([0x83, 0x80, ...mask]) },
    {
      // Nur der Kopf: Die angekündigte Länge reicht für die Ablehnung.
      name: 'Kopf eines Binär-Frames mit 2000 Bytes (über der Grenze des Transports)',
      bytes: new Uint8Array([0x82, 0xfe, 0x07, 0xd0, ...mask]),
    },
    { name: 'Frame ohne Maske (für Clients Pflicht)', bytes: new Uint8Array([0x82, 0x01, 0x00]) },
    {
      name: 'reserviertes Bit RSV1 ohne ausgehandelte Erweiterung',
      bytes: new Uint8Array([0xc2, 0x80, ...mask]),
    },
    {
      name: 'Ping mit 126 Bytes (Kontroll-Frames dürfen höchstens 125 haben)',
      bytes: new Uint8Array([0x89, 0xfe, 0x00, 0x7e, ...mask]),
    },
  ];
}
export * from './processes';
