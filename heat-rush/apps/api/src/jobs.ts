/**
 * Hintergrund-Aufgaben der API (docs/design/M4.md 5.5, 5.6): alle 15 s abgestürzte Runden nach der
 * Absturz-Regel abbrechen, stündlich das Ledger prüfen. Beide laufen außerhalb jeder Anfrage. Ein
 * Lauf beginnt nie, solange der vorige noch läuft: Eine langsame Datenbank soll sich keine
 * Aufträge stapeln.
 */
import type { LedgerApi } from '@heatrush/ledger';

export const JOB_INTERVALS = {
  /** Abgestürzte Runden suchen. Die Datenbank sperrt mit einem Advisory Lock gegen Doppelläufe. */
  abortStaleRoundsMs: 15_000,
  /** verifyLedger (5.6): stündlich in der API. */
  verifyMs: 3_600_000,
} as const;

/** Nur die Logger-Methoden, die die Aufgaben brauchen (pino aus Fastify passt). */
export interface JobLog {
  info(obj: object, msg: string): void;
  warn(obj: object, msg: string): void;
  error(obj: object, msg: string): void;
}

export interface JobTimers {
  setInterval(fn: () => void, ms: number): unknown;
  clearInterval(handle: unknown): void;
}

const REAL_TIMERS: JobTimers = {
  setInterval: (fn, ms) => setInterval(fn, ms).unref(),
  clearInterval: (handle) => clearInterval(handle as ReturnType<typeof setInterval>),
};

export class LedgerJobs {
  private abortRunning: Promise<number | null> | null = null;
  private verifyRunning: Promise<boolean | null> | null = null;
  private handles: unknown[] = [];

  constructor(
    private readonly ledger: Pick<LedgerApi, 'abortStaleRounds' | 'verify'>,
    private readonly log: JobLog,
    private readonly now: () => number = Date.now,
    private readonly timers: JobTimers = REAL_TIMERS,
  ) {}

  /** Bricht Runden ohne Lebenszeichen ab. Liefert die Zahl oder null bei Fehler oder Doppellauf. */
  abortStaleRounds(): Promise<number | null> {
    if (this.abortRunning !== null) return Promise.resolve(null);
    // finally läuft immer erst nach dieser Zuweisung, auch wenn der Lauf sofort scheitert.
    const run = this.runAbort().finally(() => {
      this.abortRunning = null;
    });
    this.abortRunning = run;
    return run;
  }

  private async runAbort(): Promise<number | null> {
    try {
      const count = await this.ledger.abortStaleRounds(this.now());
      if (count > 0) {
        this.log.warn({ type: 'rounds_aborted', count }, 'Runden ohne Lebenszeichen abgebrochen');
      }
      return count;
    } catch (error) {
      // Nur die Art des Fehlers: Meldungen des Treibers können die Datenbank-Adresse nennen.
      this.log.warn(
        { type: 'job_failed', job: 'abortStaleRounds', code: errorCode(error) },
        'Aufgabe fehlgeschlagen',
      );
      return null;
    }
  }

  /** Prüft das Ledger. Liefert ok, false bei einem Befund oder null bei Fehler oder Doppellauf. */
  verify(): Promise<boolean | null> {
    if (this.verifyRunning !== null) return Promise.resolve(null);
    const run = this.runVerify().finally(() => {
      this.verifyRunning = null;
    });
    this.verifyRunning = run;
    return run;
  }

  private async runVerify(): Promise<boolean | null> {
    try {
      const report = await this.ledger.verify();
      if (!report.ok) {
        this.log.error(
          { type: 'ledger_alarm', kind: 'verify', problems: report.problems.slice(0, 20) },
          'Ledger-Prüfung mit Befund',
        );
      } else {
        this.log.info({ type: 'ledger_verified', ...report.stats }, 'Ledger geprüft');
      }
      return report.ok;
    } catch (error) {
      this.log.warn(
        { type: 'job_failed', job: 'verify', code: errorCode(error) },
        'Aufgabe fehlgeschlagen',
      );
      return null;
    }
  }

  start(): void {
    if (this.handles.length > 0) return;
    this.handles.push(
      this.timers.setInterval(() => void this.abortStaleRounds(), JOB_INTERVALS.abortStaleRoundsMs),
      this.timers.setInterval(() => void this.verify(), JOB_INTERVALS.verifyMs),
    );
    // Gleich beim Start einmal aufräumen: Nach einem Neustart der API soll eine abgestürzte Runde
    // nicht 15 s länger auf ihre Entschädigung warten.
    void this.abortStaleRounds();
  }

  /** Hält die Zeitgeber an und wartet auf laufende Aufgaben. */
  async stop(): Promise<void> {
    for (const handle of this.handles.splice(0)) this.timers.clearInterval(handle);
    await Promise.all([this.abortRunning, this.verifyRunning]);
  }
}

function errorCode(error: unknown): string {
  const code = (error as { code?: unknown } | null)?.code;
  return typeof code === 'string' ? code.slice(0, 16) : 'unknown';
}
