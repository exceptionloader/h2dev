import { createServer, type IncomingMessage, type Server as HttpServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import type { ShotSink } from '@heatrush/anticheat';
import { getLevel } from '@heatrush/content';
import { MAX_CLIENT_MESSAGE_BYTES, TICK_MS } from '@heatrush/protocol';
import { WebSocketServer, type RawData, type WebSocket } from 'ws';
import type { GameServerConfig } from './config';
import { serverContentFor } from './content/loop.server';
import type { ShardLedgerQueue } from './ledger/types';
import { resolveLimits, type LimitOverrides } from './limits';
import type { Connection } from './net/connection';
import type { CaptureSink } from './net/interest';
import { Shard } from './shard';
import type { CombatSystem } from './systems/combat';
import type { ShardEnd } from './systems/round';
import { ConsoleTelemetry, type TelemetrySink } from './telemetry';
import { WorkerVisibility, createVisibility } from './visibility/backend';
import { loadPvs } from './visibility/pvs';
import type { Pvs, VisibilityBackend } from './visibility/types';
import type { RandomSource } from './world/random';
import { createLevelWorld } from './world/tiles';

/** Senke für Schuss-Datensätze. flush() schreibt Gesammeltes, aufgerufen nach jedem Tick. */
export type ServerShotSink = ShotSink & { flush?(): void };

/**
 * ledger und databaseUrl liest nur main.ts: Es baut daraus die Warteschlange (ledgerQueue). So
 * brauchen Tests, die den Server direkt starten, keine Angaben zum Ledger.
 */
export interface GameServerOptions extends Omit<GameServerConfig, 'ledger' | 'databaseUrl'> {
  telemetry?: TelemetrySink;
  limits?: LimitOverrides;
  /**
   * Sichtbarkeitsberechnung. Ohne Angabe baut der Server sie nach visibilityWorker. Tests
   * übergeben hier eine eigene Fassung (z. B. ScriptedVisibility).
   */
  visibility?: VisibilityBackend;
  /**
   * So lange wartet der Start höchstens darauf, dass der Sichtbarkeits-Worker rechnen kann
   * (Millisekunden). Danach startet der Server nicht. Standard: 30 Sekunden.
   */
  visibilityReadyTimeoutMs?: number;
  /** Mitschnitt von Interest-Protokoll und gesendeten Bytes (pnpm fog:capture). */
  capture?: CaptureSink;
  /**
   * Schuss-Datensätze (packages/anticheat). Ohne Angabe verwirft der Server sie. flush() läuft
   * nach jedem Tick und beim Beenden, nie innerhalb eines Ticks (kein Datenträger im Tick).
   */
  shots?: ServerShotSink;
  /** Zufallsquelle der Welt. Standard: kryptografisch. Nur Tests setzen eine eigene. */
  random?: RandomSource;
  /** false: Der Aufrufer ruft shard.tick() selbst auf (Tests). Standard: true. */
  autoTick?: boolean;
  /**
   * Warteschlange zum Ledger (ShardOptions.ledger). main.ts baut sie nach LEDGER. Ohne Angabe
   * bucht der Shard in einem eigenen MemoryLedger (src/ledger/memory.ts).
   */
  ledgerQueue?: ShardLedgerQueue;
  /**
   * Lebenszeichen der Runde an die Datenbank (heartbeat aus packages/ledger), alle
   * limits.round.heartbeatMs, außerhalb der Ticks und nie zwei gleichzeitig. "aborted" bricht die
   * Runde ab (docs/design/M4.md 4.2). Ein Fehler zählt nicht: Die Datenbank bricht die Runde
   * selbst ab, wenn das Lebenszeichen zu lange ausbleibt (5.5).
   */
  heartbeat?: () => Promise<'ok' | 'aborted'>;
}

export interface GameServer {
  readonly port: number;
  readonly shard: Shard;
  /**
   * Erfüllt, sobald der Shard alle getrennt hat, weil die Runde endete oder abbrach. main.ts
   * beendet den Prozess dann mit end.code. Nur mit autoTick: Sonst prüft der Aufrufer
   * shard.finished() selbst.
   */
  readonly finished: Promise<ShardEnd>;
  close(): Promise<void>;
}

/** Mehr Rückstand als diesen holt die Tick-Schleife nicht nach, sondern lässt ihn aus. */
const MAX_CATCH_UP_MS = 1000;

/**
 * Frist für den Start des Sichtbarkeits-Workers. Er lädt WebAssembly und baut das Level auf,
 * das dauert unter einer Sekunde, mit dem TypeScript-Lader der Entwicklung einige Sekunden.
 */
const WORKER_READY_TIMEOUT_MS = 30_000;

/**
 * Wartet, bis der Worker rechnen kann. Wirft, wenn er vorher ausfällt oder die Frist abläuft:
 * Ein Worker, der hängt, soll den Start nicht ohne Meldung für immer aufhalten.
 */
async function waitForWorker(visibility: WorkerVisibility, timeoutMs: number): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(
      () => reject(new Error(`nicht rechtzeitig bereit (${timeoutMs} ms)`)),
      timeoutMs,
    );
  });
  try {
    await Promise.race([visibility.ready(), timeout]);
  } finally {
    clearTimeout(timer);
  }
}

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
 * bei höchstens 128 Verbindungen pro Shard-Prozess bringt es keinen messbaren Vorteil. Wenn
 * Lasttests (M8) etwas anderes zeigen, wird nur diese Datei ausgetauscht.
 */
export async function startGameServer(options: GameServerOptions): Promise<GameServer> {
  const level = getLevel(options.levelId);
  if (!level) throw new Error(`Unbekanntes Level ${options.levelId}`);
  // Seit M5: Levels mit Kacheln laden alle Kacheln und prüfen den Manifest-Hash (4.1).
  const world = await createLevelWorld(level, options.tilesDir);
  const telemetry = options.telemetry ?? new ConsoleTelemetry();
  const limits = resolveLimits(options.limits);
  const content = serverContentFor(level.id, level.killY);
  // Wirft, wenn die Datei fehlt oder nicht zum Level passt: Der Server startet dann nicht.
  let pvs: Pvs;
  try {
    pvs = loadPvs({ level, content, file: options.pvsFile ?? null });
  } catch (error) {
    world.dispose();
    throw error;
  }
  const visibility =
    options.visibility ??
    createVisibility({
      mode: options.visibilityWorker === true ? 'worker' : 'inline',
      sim: world,
      // Der Worker baut seine eigene Welt: Ohne Verzeichnis sähe er auf einem Level mit Kacheln
      // keine Wände und startete nicht (fail-closed, docs/design/M5.md 4.9).
      tilesDir: options.tilesDir ?? null,
      pvs,
      limits,
    });
  // Ohne rechnenden Worker startet der Server nicht (docs/design/M3.md 11). Bis der Worker
  // bereit ist, haben alle Zeilen den Tick -1: Wer vorher Spieler einließe, übertrüge ihnen
  // nach der Regel für einen ausgefallenen Worker alle Figuren im Umkreis von 150 m. Deshalb
  // hier warten, bevor der Port offen ist und der erste Tick läuft.
  if (visibility instanceof WorkerVisibility) {
    try {
      await waitForWorker(visibility, options.visibilityReadyTimeoutMs ?? WORKER_READY_TIMEOUT_MS);
    } catch (error) {
      visibility.dispose();
      world.dispose();
      const reason = error instanceof Error ? error.message : String(error);
      throw new Error(`Der Sichtbarkeits-Worker ist nicht gestartet: ${reason}`, { cause: error });
    }
  }

  let tickLoop: TickLoop | null = null;
  const shard = new Shard({
    sim: world,
    sessionSecret: options.sessionSecret,
    maxPlayers: options.maxPlayers,
    telemetry,
    ticksBehind: () => tickLoop?.ticksBehind() ?? 0,
    requireDiscordTickets: options.requireDiscordTickets,
    limits,
    content,
    pvs,
    visibility,
    ...(options.capture ? { capture: options.capture } : {}),
    ...(options.env ? { env: options.env } : {}),
    ...(options.random ? { random: options.random } : {}),
    ...(options.ledgerQueue ? { ledger: options.ledgerQueue } : {}),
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

  let resolveFinished: (end: ShardEnd) => void = () => {};
  const finished = new Promise<ShardEnd>((resolve) => {
    resolveFinished = resolve;
  });
  let finishedReported = false;

  if (options.autoTick !== false) {
    tickLoop = startTickLoop({
      tick: () => {
        shard.tick();
        // Nach dem Tick, nicht darin: Buchungen und Schreiben dürfen die Simulation nie
        // aufhalten. Die Antworten des Ledgers kommen im nächsten Tick in Schritt 0 an.
        shard.pumpLedger();
        shots?.flush?.();
        // Zähler des Shards (Sichtbarkeit, Snapshots, Wächter) als eine verdichtete Zeile.
        if (shard.currentTick % limits.statsIntervalTicks === 0) {
          telemetry.emit({ type: 'stats', ...shard.drainStats() });
        }
        const end = shard.finished();
        if (end && !finishedReported) {
          finishedReported = true;
          resolveFinished(end);
        }
      },
      onSlowTick: (durationMs) =>
        telemetry.emit({ type: 'tick_slow', tick: shard.currentTick, durationMs }),
      onSkip: (behindMs) =>
        telemetry.emit({ type: 'tick_skip', tick: shard.currentTick, behindMs }),
    });
  }

  // Lebenszeichen außerhalb der Ticks. Die Antwort setzt nur ein Merkmal, die Runde bricht im
  // nächsten Tick ab (Shard.abortRound).
  const heartbeat = options.heartbeat;
  let heartbeatBusy = false;
  const heartbeatTimer = heartbeat
    ? setInterval(() => {
        if (heartbeatBusy) return;
        heartbeatBusy = true;
        heartbeat().then(
          (state) => {
            heartbeatBusy = false;
            if (state === 'aborted') shard.abortRound();
          },
          () => {
            // Protokolliert der Aufrufer (main.ts). Beim nächsten Intervall neu versuchen.
            heartbeatBusy = false;
          },
        );
      }, limits.round.heartbeatMs)
    : undefined;
  heartbeatTimer?.unref();

  return {
    port: (http.address() as AddressInfo).port,
    shard,
    finished,
    async close(): Promise<void> {
      if (heartbeatTimer) clearInterval(heartbeatTimer);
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
