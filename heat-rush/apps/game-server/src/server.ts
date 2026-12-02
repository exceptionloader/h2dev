import { createServer, type IncomingMessage, type Server as HttpServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import type { ShotSink } from '@heatrush/anticheat';
import { getLevel } from '@heatrush/content';
import { MAX_CLIENT_MESSAGE_BYTES, TICK_MS } from '@heatrush/protocol';
import { SimWorld } from '@heatrush/sim';
import { WebSocketServer, type RawData, type WebSocket } from 'ws';
import type { GameServerConfig } from './config';
import type { Limits } from './limits';
import type { Connection } from './net/connection';
import type { InterestPolicy } from './net/interest';
import { Shard } from './shard';
import type { CombatSystem } from './systems/combat';
import { ConsoleTelemetry, type TelemetrySink } from './telemetry';
import type { RandomSource } from './world/random';

/** Senke für Schuss-Datensätze. flush() schreibt Gesammeltes, aufgerufen nach jedem Tick. */
export type ServerShotSink = ShotSink & { flush?(): void };

export interface GameServerOptions extends GameServerConfig {
  telemetry?: TelemetrySink;
  limits?: Partial<Limits>;
  interest?: InterestPolicy;
  /**
   * Schuss-Datensätze (packages/anticheat). Ohne Angabe verwirft der Server sie. flush() läuft
   * nach jedem Tick und beim Beenden, nie innerhalb eines Ticks (kein Datenträger im Tick).
   */
  shots?: ServerShotSink;
  /** Zufallsquelle der Welt. Standard: kryptografisch. Nur Tests setzen eine eigene. */
  random?: RandomSource;
  /** false: Der Aufrufer ruft shard.tick() selbst auf (Tests). Standard: true. */
  autoTick?: boolean;
}

export interface GameServer {
  readonly port: number;
  readonly shard: Shard;
  close(): Promise<void>;
}

/** Mehr Rückstand als diesen holt die Tick-Schleife nicht nach, sondern lässt ihn aus. */
const MAX_CATCH_UP_MS = 1000;

/** Uhr und Zeitgeber der Tick-Schleife. In Tests ersetzbar. */
export interface TickLoopScheduler {
  /** Monotone Uhr in Millisekunden. */
  now(): number;
  /** Ruft callback nach frühestens delayMs auf. Liefert eine Funktion zum Abbrechen. */
  later(callback: () => void, delayMs: number): () => void;
  /**
   * Ruft callback in derselben Runde der Ereignisschleife auf, aber erst nachdem wartende
   * Netzwerkdaten gelesen wurden (in Node: setImmediate). Liefert eine Funktion zum Abbrechen.
   */
  afterIo(callback: () => void): () => void;
}

const NODE_SCHEDULER: TickLoopScheduler = {
  now: () => performance.now(),
  later: (callback, delayMs) => {
    const timer = setTimeout(callback, delayMs);
    return () => clearTimeout(timer);
  },
  afterIo: (callback) => {
    const immediate = setImmediate(callback);
    return () => clearImmediate(immediate);
  },
};

export interface TickLoopOptions {
  /** Simuliert genau einen Tick. */
  tick: () => void;
  /** Ein Tick hat länger gedauert als sein Zeitfenster. */
  onSlowTick?: (durationMs: number) => void;
  /** Der Rückstand war zu groß und wurde ausgelassen statt nachgeholt. */
  onSkip?: (behindMs: number) => void;
  scheduler?: TickLoopScheduler;
}

export interface TickLoop {
  /** Zahl der Ticks, die nach der Uhr fällig, aber noch nicht simuliert sind. */
  ticksBehind(): number;
  stop(): void;
}

/**
 * Ruft tick() im festen Takt von TICK_MS auf.
 *
 * Nach einem Stillstand (Garbage Collection, überlasteter Host, langsamer Tick) holt die
 * Schleife die fälligen Ticks nach, aber nur einen pro Runde der Ereignisschleife. Dazwischen
 * liest Node die wartenden Sockets. Die Eingaben, die ehrliche Clients während des Stillstands
 * pünktlich abgeschickt haben, liegen damit vor, bevor ihr Tick simuliert wird. Würden die Ticks
 * am Stück nachgeholt, verfielen diese Eingaben als "zu spät".
 */
export function startTickLoop(options: TickLoopOptions): TickLoop {
  const scheduler = options.scheduler ?? NODE_SCHEDULER;
  let running = true;
  let cancel: (() => void) | null = null;
  let nextTickAt = scheduler.now() + TICK_MS;

  const run = (): void => {
    cancel = null;
    if (!running) return;
    let now = scheduler.now();
    if (now - nextTickAt > MAX_CATCH_UP_MS) {
      // Zu weit zurück: Den Rückstand auslassen, statt Sekunden im Zeitraffer nachzuspielen.
      // Tick-Nummern werden dabei nicht übersprungen, nur die Uhr wird neu angesetzt.
      options.onSkip?.(now - nextTickAt);
      nextTickAt = now;
    }
    if (now >= nextTickAt) {
      options.tick();
      const finishedAt = scheduler.now();
      if (finishedAt - now > TICK_MS) options.onSlowTick?.(finishedAt - now);
      nextTickAt += TICK_MS;
      now = finishedAt;
    }
    if (!running) return;
    cancel = now >= nextTickAt ? scheduler.afterIo(run) : scheduler.later(run, nextTickAt - now);
  };
  cancel = scheduler.later(run, TICK_MS);

  return {
    ticksBehind() {
      if (!running) return 0;
      const late = scheduler.now() - nextTickAt;
      return late < 0 ? 0 : Math.floor(late / TICK_MS) + 1;
    },
    stop() {
      running = false;
      cancel?.();
      cancel = null;
    },
  };
}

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

  let tickLoop: TickLoop | null = null;
  const shard = new Shard({
    sim: world,
    sessionSecret: options.sessionSecret,
    maxPlayers: options.maxPlayers,
    telemetry,
    ticksBehind: () => tickLoop?.ticksBehind() ?? 0,
    requireDiscordTickets: options.requireDiscordTickets,
    ...(options.limits ? { limits: options.limits } : {}),
    ...(options.interest ? { interest: options.interest } : {}),
    ...(options.random ? { random: options.random } : {}),
  });
  const shots = options.shots;
  if (shots) shard.world.system<CombatSystem>('combat').setShotSink(shots);

  const http: HttpServer = createServer((request, response) => {
    if (request.method === 'GET' && request.url === '/healthz') {
      response.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'no-store' });
      // players: verbundene Spieler. figures: Figuren in der Welt, auch die, die nach einem
      // Abbruch noch für die Reconnect-Frist stehen (sie belegen einen Platz).
      response.end(
        JSON.stringify({
          ok: true,
          players: shard.connectedCount,
          figures: shard.playerCount,
          tick: shard.currentTick,
        }),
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
    // Zuerst und für JEDE Verbindung, auch für eine, die der Shard gleich ablehnt: Ein Fehler
    // (kaputter Frame, zu große Nachricht) beendet die Verbindung, "close" folgt danach. Ohne
    // diesen Listener wirft Node den Fehler als unbehandelte Ausnahme, und der ganze Prozess
    // endet. Eine abgelehnte Verbindung ist noch offen und kann genau das auslösen.
    socket.on('error', () => socket.terminate());
    const connection = new WsConnection(socket);
    if (!shard.onConnect(connection)) return;
    socket.on('message', (data, isBinary) => {
      shard.onMessage(connection, toBytes(data), isBinary);
    });
    socket.on('close', () => shard.onDisconnect(connection));
  });

  await new Promise<void>((resolve, reject) => {
    http.once('error', reject);
    http.listen(options.port, options.host, () => {
      http.off('error', reject);
      resolve();
    });
  });

  if (options.autoTick !== false) {
    tickLoop = startTickLoop({
      tick: () => {
        shard.tick();
        // Nach dem Tick, nicht darin: Schreiben darf die Simulation nie aufhalten.
        shots?.flush?.();
      },
      onSlowTick: (durationMs) =>
        telemetry.emit({ type: 'tick_slow', tick: shard.currentTick, durationMs }),
      onSkip: (behindMs) =>
        telemetry.emit({ type: 'tick_skip', tick: shard.currentTick, behindMs }),
    });
  }

  return {
    port: (http.address() as AddressInfo).port,
    shard,
    async close(): Promise<void> {
      tickLoop?.stop();
      shard.shutdown();
      shots?.flush?.();
      for (const client of wss.clients) client.terminate();
      await new Promise<void>((resolve) => wss.close(() => resolve()));
      await new Promise<void>((resolve) => http.close(() => resolve()));
      world.dispose();
    },
  };
}
