import { createServer, type IncomingMessage, type Server as HttpServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { getLevel } from '@heatrush/content';
import { MAX_CLIENT_MESSAGE_BYTES, TICK_MS } from '@heatrush/protocol';
import { SimWorld } from '@heatrush/sim';
import { WebSocketServer, type RawData, type WebSocket } from 'ws';
import type { GameServerConfig } from './config';
import type { Limits } from './limits';
import { Shard, type Connection, type InterestPolicy } from './shard';
import { ConsoleTelemetry, type TelemetrySink } from './telemetry';

export interface GameServerOptions extends GameServerConfig {
  telemetry?: TelemetrySink;
  limits?: Partial<Limits>;
  interest?: InterestPolicy;
  /** false: Der Aufrufer ruft shard.tick() selbst auf (Tests). Standard: true. */
  autoTick?: boolean;
}

export interface GameServer {
  readonly port: number;
  readonly shard: Shard;
  close(): Promise<void>;
}

/** Maximale Zahl von Ticks, die nach einer Verzögerung am Stück nachgeholt werden. */
const MAX_CATCH_UP_TICKS = 5;

class WsConnection implements Connection {
  constructor(private readonly socket: WebSocket) {}

  send(bytes: Uint8Array): void {
    if (this.socket.readyState === this.socket.OPEN) {
      this.socket.send(bytes, { binary: true });
    }
  }

  close(): void {
    // Kurz warten, damit eine zuvor gesendete Kick-Nachricht noch ankommt. Danach hart trennen.
    if (this.socket.readyState === this.socket.OPEN) this.socket.close(1008);
    const socket = this.socket;
    setTimeout(() => {
      if (socket.readyState !== socket.CLOSED) socket.terminate();
    }, 1000).unref();
  }

  bufferedAmount(): number {
    return this.socket.bufferedAmount;
  }
}

function toBytes(data: RawData): Uint8Array {
  if (Array.isArray(data)) return Buffer.concat(data);
  if (data instanceof ArrayBuffer) return new Uint8Array(data);
  return data;
}

/**
 * Startet einen Shard mit WebSocket-Transport.
 *
 * Transport: Die Bibliothek "ws" hinter der Connection-Schnittstelle. Der Prompt nennt
 * uWebSockets.js. Das gibt es aber nicht im npm-Register (nur als GitHub-Installation), und
 * bei höchstens 80 Verbindungen pro Shard-Prozess bringt es keinen messbaren Vorteil. Wenn
 * Lasttests (M8) etwas anderes zeigen, wird nur diese Datei ausgetauscht.
 */
export async function startGameServer(options: GameServerOptions): Promise<GameServer> {
  const level = getLevel(options.levelId);
  if (!level) throw new Error(`Unbekanntes Level ${options.levelId}`);
  const world = await SimWorld.create(level);
  const telemetry = options.telemetry ?? new ConsoleTelemetry();

  const shard = new Shard({
    world,
    sessionSecret: options.sessionSecret,
    maxPlayers: options.maxPlayers,
    telemetry,
    ...(options.limits ? { limits: options.limits } : {}),
    ...(options.interest ? { interest: options.interest } : {}),
  });

  const http: HttpServer = createServer((request, response) => {
    if (request.method === 'GET' && request.url === '/healthz') {
      response.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'no-store' });
      response.end(
        JSON.stringify({ ok: true, players: shard.playerCount, tick: shard.currentTick }),
      );
      return;
    }
    response.writeHead(404).end();
  });

  const allowedOrigins = options.allowedOrigins;
  const wss = new WebSocketServer({
    server: http,
    path: options.path,
    maxPayload: MAX_CLIENT_MESSAGE_BYTES,
    perMessageDeflate: false,
    verifyClient: (info: { origin: string; req: IncomingMessage }) =>
      allowedOrigins === null || allowedOrigins.includes(info.origin),
  });

  wss.on('connection', (socket) => {
    const connection = new WsConnection(socket);
    if (!shard.onConnect(connection)) return;
    socket.on('message', (data, isBinary) => {
      shard.onMessage(connection, toBytes(data), isBinary);
    });
    socket.on('close', () => shard.onDisconnect(connection));
    // Fehler (z. B. zu große Nachricht) beenden die Verbindung. "close" folgt danach.
    socket.on('error', () => socket.terminate());
  });

  await new Promise<void>((resolve, reject) => {
    http.once('error', reject);
    http.listen(options.port, options.host, () => {
      http.off('error', reject);
      resolve();
    });
  });

  let timer: NodeJS.Timeout | null = null;
  let running = true;
  if (options.autoTick !== false) {
    let nextTickAt = performance.now() + TICK_MS;
    const loop = (): void => {
      if (!running) return;
      let now = performance.now();
      let done = 0;
      while (now >= nextTickAt && done < MAX_CATCH_UP_TICKS) {
        const startedAt = performance.now();
        shard.tick();
        const duration = performance.now() - startedAt;
        if (duration > TICK_MS) {
          telemetry.emit({ type: 'tick_slow', tick: shard.currentTick, durationMs: duration });
        }
        nextTickAt += TICK_MS;
        done++;
        now = performance.now();
      }
      if (now - nextTickAt > 1000) {
        // Mehr als eine Sekunde im Rückstand: Ticks auslassen statt endlos aufzuholen.
        telemetry.emit({ type: 'tick_skip', tick: shard.currentTick, behindMs: now - nextTickAt });
        nextTickAt = now + TICK_MS;
      }
      timer = setTimeout(loop, Math.max(0, nextTickAt - performance.now()));
    };
    timer = setTimeout(loop, TICK_MS);
  }

  return {
    port: (http.address() as AddressInfo).port,
    shard,
    async close(): Promise<void> {
      running = false;
      if (timer) clearTimeout(timer);
      shard.shutdown();
      for (const client of wss.clients) client.terminate();
      await new Promise<void>((resolve) => wss.close(() => resolve()));
      await new Promise<void>((resolve) => http.close(() => resolve()));
      world.dispose();
    },
  };
}
