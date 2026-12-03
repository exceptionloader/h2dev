import { writeSync } from 'node:fs';

export type FatalKind = 'uncaughtException' | 'unhandledRejection';

export interface FatalHandlerOptions {
  /** Trennt alle Spieler (Shard.shutdown). Darf werfen: Der Prozess endet trotzdem. */
  shutdown: () => void;
  /** Aktueller Server-Tick für die Logzeile. */
  tick?: () => number;
  /** Schreibt die Logzeile. Standard: synchron nach stdout. */
  write?: (line: string) => void;
  /** Beendet den Prozess. Standard: process.exit. */
  exit?: (code: number) => void;
  now?: () => number;
}

/** Der Teil von process, an den sich die Behandlung hängt (in Tests ersetzbar). */
export interface FatalEventSource {
  on(event: FatalKind, listener: (reason: unknown) => void): unknown;
}

function writeToStdout(line: string): void {
  try {
    // Synchron: Die Zeile muss draußen sein, bevor der Prozess endet.
    writeSync(process.stdout.fd, line);
  } catch {
    // stdout ist zu oder gerade voll. Der Prozess endet trotzdem.
  }
}

function describe(reason: unknown): { name?: string; message: string; stack?: string } {
  if (reason instanceof Error) {
    return {
      name: reason.name,
      message: reason.message,
      ...(reason.stack === undefined ? {} : { stack: reason.stack }),
    };
  }
  if (typeof reason === 'string') return { message: reason };
  try {
    return { message: JSON.stringify(reason) ?? String(reason) };
  } catch {
    return { message: String(reason) };
  }
}

/**
 * Behandlung für Fehler, die niemand gefangen hat. Nach einem solchen Fehler ist unklar, in
 * welchem Zustand die Spielwelt ist. Der Shard läuft deshalb nie weiter: Er schreibt eine
 * JSON-Zeile, trennt alle Spieler mit dem Grund "Shutdown" und endet mit Code 1. Den Neustart
 * übernimmt der Supervisor (systemd, Kubernetes, Agones).
 */
export function createFatalHandler(
  options: FatalHandlerOptions,
): (kind: FatalKind, reason: unknown) => void {
  const write = options.write ?? writeToStdout;
  const exit = options.exit ?? ((code: number) => process.exit(code));
  const now = options.now ?? Date.now;
  let handling = false;

  return (kind, reason) => {
    // Ein zweiter Fehler, womöglich aus dem Aufräumen selbst: nichts mehr versuchen.
    if (handling) {
      exit(1);
      return;
    }
    handling = true;
    try {
      let tick: number | undefined;
      try {
        tick = options.tick?.();
      } catch {
        tick = undefined;
      }
      write(
        `${JSON.stringify({
          ts: now(),
          type: 'fatal',
          kind,
          ...(tick === undefined ? {} : { tick }),
          ...describe(reason),
        })}\n`,
      );
    } catch {
      // Auch ohne Logzeile gilt: trennen und beenden.
    }
    try {
      options.shutdown();
    } catch {
      // Der Shard ist selbst kaputt. Beim Beenden schließt das Betriebssystem die Sockets.
    }
    exit(1);
  };
}

/** Hängt die Behandlung an "uncaughtException" und "unhandledRejection". */
export function installFatalHandlers(
  options: FatalHandlerOptions,
  source: FatalEventSource = process,
): void {
  const handle = createFatalHandler(options);
  source.on('uncaughtException', (error) => handle('uncaughtException', error));
  source.on('unhandledRejection', (reason) => handle('unhandledRejection', reason));
}
