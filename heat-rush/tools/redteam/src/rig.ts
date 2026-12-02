/**
 * Transport für die Fog-Clients: echte WebSockets und ein Gleichschritt mit dem Server.
 *
 * Gleichschritt heißt: Alle Clients senden ihre Eingabe für den nächsten Tick, der Server
 * simuliert genau einen Tick, alle Clients empfangen ihren Snapshot, und erst dann geht es
 * weiter. Die Bytes laufen dabei über echte Sockets, nur die Uhr fehlt: Ein Lauf über 3.600
 * Ticks dauert so lange, wie Server und Clients rechnen, nicht zwei Minuten. Das Ergebnis hängt
 * nicht davon ab, wie schnell die Maschine ist.
 */
import WebSocket from 'ws';
import type { FogClient } from './fog';

export interface WsLink {
  send(bytes: Uint8Array): void;
  close(): void;
  readonly open: boolean;
}

/** Verbindet client über einen echten WebSocket mit url. Wirft, wenn der Handshake scheitert. */
export function connectWs(url: string, client: FogClient, origin?: string): Promise<WsLink> {
  return new Promise((resolve, reject) => {
    const socket = new WebSocket(url, origin === undefined ? {} : { origin });
    socket.binaryType = 'arraybuffer';
    let open = false;
    const link: WsLink = {
      send: (bytes) => {
        if (socket.readyState === WebSocket.OPEN) socket.send(bytes, { binary: true });
      },
      close: () => socket.terminate(),
      get open() {
        return open;
      },
    };
    socket.on('message', (data: ArrayBuffer, isBinary: boolean) => {
      if (isBinary) client.receive(new Uint8Array(data));
    });
    socket.on('close', () => {
      open = false;
      client.closed = true;
    });
    socket.on('error', () => {
      open = false;
      client.closed = true;
    });
    socket.once('open', () => {
      open = true;
      client.attach(link.send);
      resolve(link);
    });
    socket.once('error', reject);
    socket.once('unexpected-response', (_request, response) => {
      reject(new Error(`Handshake abgelehnt: HTTP ${response.statusCode}`));
    });
  });
}

/** Eine Runde der Ereignisschleife abwarten: Danach sind wartende Sockets gelesen. */
export function yieldIo(): Promise<void> {
  return new Promise((resolve) => setImmediate(resolve));
}

/** Wartet, bis condition gilt, höchstens timeoutMs. Liefert, ob sie gilt. */
export async function waitUntil(condition: () => boolean, timeoutMs = 2000): Promise<boolean> {
  if (condition()) return true;
  const deadline = Date.now() + timeoutMs;
  for (let round = 0; ; round++) {
    await yieldIo();
    if (condition()) return true;
    // Nicht in jeder Runde auf die Uhr sehen.
    if ((round & 15) === 15 && Date.now() > deadline) return condition();
  }
}

/** Verbindet, meldet an und wartet auf Welcome. */
export async function joinWs(url: string, client: FogClient, ticket: string): Promise<WsLink> {
  const link = await connectWs(url, client);
  client.hello(ticket);
  if (!(await waitUntil(() => client.welcome !== null || client.closed))) {
    link.close();
    throw new Error('Kein Welcome vom Server');
  }
  if (!client.welcome) throw new Error('Der Server hat die Anmeldung abgelehnt');
  return link;
}

export interface LockstepHost {
  /** Der Server-Tick jetzt. */
  currentTick(): number;
  /** Simuliert genau einen Tick. Darf warten (z. B. auf den Worker der Sichtbarkeit). */
  tick(): void | Promise<void>;
  /** Hat der Server alles gelesen, was dieser Client bisher gesendet hat? */
  received(client: FogClient): boolean;
}

export interface LockstepStats {
  ticks: number;
  /** Ticks, in denen ein Client seinen Snapshot nicht rechtzeitig hatte. */
  late: number;
}

/**
 * Lässt ticks Ticks im Gleichschritt laufen. before wird vor jedem Tick aufgerufen und sendet
 * die Eingaben (tick ist der Tick, den der Server gleich simuliert). after läuft, wenn alle
 * Clients den Snapshot dieses Ticks haben. Liefert before false, endet der Lauf vorzeitig.
 */
export async function lockstep(
  host: LockstepHost,
  clients: readonly FogClient[],
  ticks: number,
  before: (tick: number) => void | boolean,
  after?: (tick: number) => void,
): Promise<LockstepStats> {
  const stats: LockstepStats = { ticks: 0, late: 0 };
  for (let index = 0; index < ticks; index++) {
    const tick = host.currentTick() + 1;
    if (before(tick) === false) break;
    await waitUntil(() => clients.every((client) => client.closed || host.received(client)));
    await host.tick();
    // Wer in diesem Tick keinen Snapshot bekommt (Pause ohne Bestätigungen, Rauswurf), hält
    // den Lauf nicht auf.
    const arrived = await waitUntil(
      () => clients.every((client) => client.closed || client.tick >= tick || client.kicked),
      200,
    );
    if (!arrived) stats.late++;
    // Das Events-Paket desselben Ticks folgt dem Snapshot auf der Leitung: eine Runde mehr.
    await yieldIo();
    stats.ticks++;
    after?.(tick);
  }
  return stats;
}

/** Eine Verbindung, wie der Shard sie sieht (apps/game-server/src/net/connection.ts). */
export interface DirectConnection {
  send(bytes: Uint8Array): void;
  close(): void;
  bufferedAmount(): number;
}

/** Der Teil eines Shards, den eine direkte Verbindung braucht. */
export interface DirectHost {
  onConnect(connection: DirectConnection): unknown;
  onMessage(connection: DirectConnection, bytes: Uint8Array, isBinary: boolean): void;
  onDisconnect(connection: DirectConnection): void;
}

export interface DirectLink {
  readonly connection: DirectConnection;
  /** Bytes, die der Server gesendet und der Client noch nicht gelesen hat (nur mit deferred). */
  readonly pending: number;
  /** Gibt dem Client alles, was seit dem letzten Aufruf ankam (nur mit deferred nötig). */
  flush(): void;
  /** Die Verbindung bricht ab, ohne Rauswurf. */
  drop(): void;
}

/**
 * Verbindet client ohne Socket mit einem Shard im selben Prozess. Mit deferred liest der Client
 * erst bei flush(): So steckt sein Dekodieren nicht in der gemessenen Zeit eines Server-Ticks.
 */
export function connectDirect(
  host: DirectHost,
  client: FogClient,
  options: { deferred?: boolean } = {},
): DirectLink {
  const queue: Uint8Array[] = [];
  const connection: DirectConnection = {
    send: (bytes) => {
      if (options.deferred) queue.push(bytes.slice());
      else client.receive(bytes);
    },
    close: () => {
      client.closed = true;
    },
    bufferedAmount: () => 0,
  };
  host.onConnect(connection);
  client.attach((bytes) => host.onMessage(connection, bytes, true));
  return {
    connection,
    get pending() {
      return queue.length;
    },
    flush: () => {
      for (const bytes of queue.splice(0)) client.receive(bytes);
    },
    drop: () => {
      host.onDisconnect(connection);
      client.closed = true;
    },
  };
}
