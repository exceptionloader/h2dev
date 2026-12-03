import { spawn, type ChildProcess } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { KickReason } from '@heatrush/protocol';
import { RawClient } from '@heatrush/redteam';
import { issueTicket } from '@heatrush/session';
import { afterEach, describe, expect, it } from 'vitest';
import { createFatalHandler, installFatalHandlers } from '../src/index';
import { SECRET } from './helpers';

describe('Unbehandelte Fehler', () => {
  function setup(options: { shutdown?: () => void } = {}) {
    const calls: string[] = [];
    const lines: string[] = [];
    const handler = createFatalHandler({
      shutdown: () => {
        calls.push('shutdown');
        options.shutdown?.();
      },
      write: (line) => {
        calls.push('write');
        lines.push(line);
      },
      exit: (code) => {
        calls.push(`exit ${code}`);
      },
      now: () => 1234,
      tick: () => 77,
    });
    return { calls, lines, handler };
  }

  it('schreibt genau eine JSON-Zeile, trennt alle Spieler und beendet den Prozess mit Code 1', () => {
    const { calls, lines, handler } = setup();
    handler('uncaughtException', new RangeError('Invalid WebSocket frame: invalid opcode 3'));
    // Reihenfolge: erst die Zeile (falls danach etwas schiefgeht), dann trennen, dann beenden.
    expect(calls).toEqual(['write', 'shutdown', 'exit 1']);
    expect(lines).toHaveLength(1);
    expect(lines[0]!.endsWith('\n')).toBe(true);
    expect(lines[0]!.trim()).not.toContain('\n');
    const entry = JSON.parse(lines[0]!) as Record<string, unknown>;
    expect(entry).toMatchObject({
      ts: 1234,
      type: 'fatal',
      kind: 'uncaughtException',
      tick: 77,
      name: 'RangeError',
      message: 'Invalid WebSocket frame: invalid opcode 3',
    });
    expect(String(entry.stack)).toContain('RangeError');
  });

  it('kommt mit allem zurecht, was geworfen oder abgelehnt werden kann', () => {
    const circular: Record<string, unknown> = {};
    circular.self = circular;
    for (const reason of [undefined, null, 'nur ein Text', 42, { code: 'E_X' }, circular]) {
      const { calls, lines, handler } = setup();
      handler('unhandledRejection', reason);
      expect(calls).toEqual(['write', 'shutdown', 'exit 1']);
      const entry = JSON.parse(lines[0]!) as Record<string, unknown>;
      expect(entry).toMatchObject({ type: 'fatal', kind: 'unhandledRejection' });
      expect(typeof entry.message).toBe('string');
    }
  });

  it('beendet den Prozess auch dann, wenn das Trennen selbst scheitert', () => {
    const { calls, handler } = setup({
      shutdown: () => {
        throw new Error('Shard ist kaputt');
      },
    });
    handler('uncaughtException', new Error('erster Fehler'));
    expect(calls).toEqual(['write', 'shutdown', 'exit 1']);
  });

  it('läuft nie ein zweites Mal: Ein weiterer Fehler beendet sofort', () => {
    const { calls, lines, handler } = setup();
    handler('uncaughtException', new Error('erster Fehler'));
    handler('unhandledRejection', new Error('zweiter Fehler'));
    expect(calls).toEqual(['write', 'shutdown', 'exit 1', 'exit 1']);
    expect(lines).toHaveLength(1);
  });

  it('hängt sich an beide Ereignisse des Prozesses', () => {
    const fakeProcess = new EventEmitter();
    const exits: number[] = [];
    const lines: string[] = [];
    installFatalHandlers(
      {
        shutdown: () => undefined,
        write: (line) => lines.push(line),
        exit: (code) => exits.push(code),
      },
      fakeProcess,
    );
    expect(fakeProcess.listenerCount('uncaughtException')).toBe(1);
    expect(fakeProcess.listenerCount('unhandledRejection')).toBe(1);
    fakeProcess.emit('unhandledRejection', new Error('abgelehnt'), Promise.resolve());
    expect(exits).toEqual([1]);
    expect(JSON.parse(lines[0]!)).toMatchObject({
      kind: 'unhandledRejection',
      message: 'abgelehnt',
    });
  });
});

describe('Game-Server als Prozess', () => {
  const serverDir = join(dirname(fileURLToPath(import.meta.url)), '..');
  let child: ChildProcess | null = null;

  afterEach(() => {
    child?.kill('SIGKILL');
    child = null;
  });

  /** Startet den echten Einstiegspunkt (src/main.ts) auf einem freien Port. */
  function startMain(extraArgs: string[] = []): {
    process: ChildProcess;
    exited: Promise<number | null>;
    entries(): Record<string, unknown>[];
    stderr(): string;
    port(): Promise<number>;
  } {
    const started = spawn(process.execPath, ['--import', 'tsx', ...extraArgs, 'src/main.ts'], {
      cwd: serverDir,
      env: {
        ...process.env,
        NODE_ENV: 'development',
        SESSION_SECRET: SECRET,
        GAME_HOST: '127.0.0.1',
        GAME_PORT: '0',
        ALLOWED_ORIGINS: '',
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    child = started;
    let stdout = '';
    let stderr = '';
    started.stdout!.on('data', (chunk: Buffer) => (stdout += chunk.toString('utf8')));
    started.stderr!.on('data', (chunk: Buffer) => (stderr += chunk.toString('utf8')));
    const exited = new Promise<number | null>((resolve) => started.once('exit', resolve));
    // Nur vollständige Zeilen: Das letzte Stück hinter dem letzten Zeilenende kann noch wachsen.
    const entries = (): Record<string, unknown>[] =>
      stdout
        .split('\n')
        .slice(0, -1)
        .filter((line) => line.startsWith('{'))
        .map((line) => JSON.parse(line) as Record<string, unknown>);
    return {
      process: started,
      exited,
      entries,
      stderr: () => stderr,
      async port() {
        const deadline = Date.now() + 15_000;
        for (;;) {
          const listening = entries().find((entry) => entry.type === 'listening');
          if (listening) return listening.port as number;
          if (Date.now() > deadline || started.exitCode !== null) {
            throw new Error(`Server startet nicht: ${stderr || stdout}`);
          }
          await new Promise((resolve) => setTimeout(resolve, 10));
        }
      },
    };
  }

  it('fährt auf SIGTERM geordnet herunter: Spieler erfahren den Grund, der Prozess endet mit Code 0', async () => {
    const main = startMain();
    const port = await main.port();
    const player = await RawClient.connect({ url: `ws://127.0.0.1:${port}/ws` });
    player.sendHello(issueTicket({ uid: 'zeuge', name: 'Zeuge', secret: SECRET }));
    expect(await player.waitFor(() => player.welcome() !== undefined)).toBe(true);
    main.process.kill('SIGTERM');
    expect(await main.exited).toBe(0);
    expect(await player.waitForClose()).toBe(true);
    expect(player.kick()?.reason).toBe(KickReason.Shutdown);
    expect(main.entries().some((entry) => entry.type === 'fatal')).toBe(false);
  }, 30_000);

  it('trennt bei einer unbehandelten Ausnahme alle Spieler, schreibt eine Zeile und endet mit Code 1', async () => {
    // Der echte Einstiegspunkt, mit einem Modul davor, das auf Signal eine Ausnahme wirft.
    const main = startMain(['--import', './test/fixtures/fail-on-signal.mjs']);
    const port = await main.port();
    const { exited, entries } = main;

    const player = await RawClient.connect({ url: `ws://127.0.0.1:${port}/ws` });
    player.sendHello(issueTicket({ uid: 'zeuge', name: 'Zeuge', secret: SECRET }));
    expect(await player.waitFor(() => player.welcome() !== undefined)).toBe(true);

    main.process.kill('SIGUSR2');
    expect(await exited).toBe(1);
    // Der Spieler erfährt den Grund, statt nur eine abgerissene Verbindung zu sehen.
    expect(await player.waitForClose()).toBe(true);
    expect(player.kick()?.reason).toBe(KickReason.Shutdown);

    const fatal = entries().filter((entry) => entry.type === 'fatal');
    expect(fatal).toHaveLength(1);
    expect(fatal[0]).toMatchObject({
      kind: 'uncaughtException',
      message: 'Testfehler aus fail-on-signal',
    });
    expect(typeof fatal[0]!.tick).toBe('number');
    // Die Spieler wurden vor dem Ende getrennt (Telemetrie des Shards).
    expect(entries().some((entry) => entry.type === 'kick' && entry.detail === 'shutdown')).toBe(
      true,
    );
    // Node hat den Fehler nicht selbst ausgegeben: Alles steht in der einen Zeile.
    expect(main.stderr()).not.toContain('Testfehler');
  }, 30_000);
});
