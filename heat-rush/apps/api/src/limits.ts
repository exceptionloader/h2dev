/**
 * Grenzen der Routen mit Sitzung (docs/design/M4.md 5.1): pro Konto, nie pro Adresse. In Discord
 * kommen alle Spieler über wenige Proxy-Adressen, ein Limit pro Adresse träfe Unbeteiligte.
 * In M4 im Prozess-Speicher, weil es genau eine API-Instanz gibt (Redis ab M6).
 */
export const API_LIMITS = {
  /** Lesende Anfragen (`/api/me`, `/api/locker`, `/api/shop`) pro Konto und Minute. */
  readPerMinute: 60,
  /** Schreibende Anfragen (`/api/join`, Verkauf, Kauf) pro Konto und Minute. */
  writePerMinute: 20,
  /**
   * Anfragen mit ungültiger oder abgelaufener Sitzung pro Adresse und Minute. Dieser Zähler sieht
   * nur gescheiterte Anfragen: Wer mit erfundenen Tokens flutet, sperrt damit keinen ehrlichen
   * Spieler hinter derselben Adresse aus.
   */
  failedAuthPerMinute: 600,
  windowMs: 60_000,
  /** Messberichte (`POST /api/perf-report`, docs/design/M5.md 5.1) pro Konto und Stunde. */
  perfReportsPerHour: 6,
  perfWindowMs: 3_600_000,
} as const;

export type LimitResult = { ok: true } | { ok: false; retryInS: number };

/**
 * Festes Zeitfenster pro Schlüssel. Der Speicher ist begrenzt: Abgelaufene Fenster fallen beim
 * Aufräumen weg, und ist die Tabelle danach noch voll, wird abgelehnt statt unbegrenzt zu wachsen.
 */
export class WindowLimiter {
  private readonly windows = new Map<string, { start: number; count: number }>();

  constructor(
    private readonly max: number,
    private readonly windowMs: number,
    private readonly maxKeys = 100_000,
  ) {}

  take(key: string, now: number): LimitResult {
    let window = this.windows.get(key);
    if (window === undefined || now - window.start >= this.windowMs) {
      if (window === undefined && this.windows.size >= this.maxKeys) {
        this.prune(now);
        if (this.windows.size >= this.maxKeys) return { ok: false, retryInS: 1 };
      }
      window = { start: now, count: 0 };
      this.windows.set(key, window);
    }
    if (window.count >= this.max) {
      return {
        ok: false,
        retryInS: Math.max(1, Math.ceil((window.start + this.windowMs - now) / 1000)),
      };
    }
    window.count += 1;
    return { ok: true };
  }

  private prune(now: number): void {
    for (const [key, window] of this.windows) {
      if (now - window.start >= this.windowMs) this.windows.delete(key);
    }
  }

  get size(): number {
    return this.windows.size;
  }
}
