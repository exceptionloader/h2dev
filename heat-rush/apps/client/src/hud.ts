import type { ClientStatus, GameClient } from '@heatrush/client-core';
import { byId } from './ui';

export interface HudStats {
  /** "idle", solange noch kein GameClient existiert. */
  status: ClientStatus | 'idle';
  playerId: number | null;
  rttMs: number;
  corrections: number;
  maxCorrection: number;
  pendingInputs: number;
  backlog: number;
  stalled: boolean;
  snapshotsReceived: number;
  inputsSent: number;
  fps: number;
  /** Vorhergesagte Fußposition der eigenen Figur. */
  x: number;
  y: number;
  z: number;
}

declare global {
  interface Window {
    /** Nur in Entwicklungs-Builds gesetzt, für automatisierte Smoke-Tests. */
    __heatrush?: { readonly client: GameClient | null; getStats(): HudStats };
  }
}

const STATUS_TEXT: Record<HudStats['status'], string> = {
  idle: 'nicht verbunden',
  connecting: 'verbinde',
  authenticating: 'Anmeldung',
  playing: 'im Spiel',
  closed: 'getrennt',
};
const REFRESH_MS = 250;

export function collectStats(client: GameClient | null, fps: number): HudStats {
  const stats = client?.stats;
  const state = client?.predictedState;
  return {
    status: client?.status ?? 'idle',
    playerId: client?.playerId ?? null,
    rttMs: stats?.rttMs ?? 0,
    corrections: stats?.corrections ?? 0,
    maxCorrection: stats?.maxCorrection ?? 0,
    pendingInputs: stats?.pendingInputs ?? 0,
    backlog: stats?.backlog ?? 0,
    stalled: stats?.stalled ?? false,
    snapshotsReceived: stats?.snapshotsReceived ?? 0,
    inputsSent: stats?.inputsSent ?? 0,
    // Vor dem ersten Frame meldet die Engine Infinity.
    fps: Number.isFinite(fps) ? fps : 0,
    x: state?.x ?? 0,
    y: state?.y ?? 0,
    z: state?.z ?? 0,
  };
}

/** Kleine Debug-Anzeige. Zeigt nur Werte, die der Client ohnehin kennt. */
export class Hud {
  private readonly element = byId('hud');
  private lastRefreshMs = -Infinity;

  constructor() {
    this.element.hidden = !import.meta.env.DEV;
    window.addEventListener('keydown', (event) => {
      if (event.code !== 'F3') return;
      // F3 öffnet sonst die Suche des Browsers.
      event.preventDefault();
      this.element.hidden = !this.element.hidden;
      this.lastRefreshMs = -Infinity;
    });
  }

  update(nowMs: number, read: () => HudStats): void {
    // Text nur ein paar Mal pro Sekunde erneuern: Jede Änderung kostet ein Layout.
    if (this.element.hidden || nowMs - this.lastRefreshMs < REFRESH_MS) return;
    this.lastRefreshMs = nowMs;
    const stats = read();
    this.element.textContent = [
      `Status           ${STATUS_TEXT[stats.status]}`,
      `Spieler-ID       ${stats.playerId ?? '-'}`,
      `RTT              ${stats.rttMs.toFixed(0)} ms`,
      `Korrekturen      ${stats.corrections} (max. ${stats.maxCorrection.toFixed(2)} m)`,
      `Offene Eingaben  ${stats.pendingInputs}`,
      `Rückstau         ${stats.backlog}`,
      `Hänger           ${stats.stalled ? 'ja' : 'nein'}`,
      `FPS              ${stats.fps.toFixed(0)}`,
      `Position         ${stats.x.toFixed(2)}  ${stats.y.toFixed(2)}  ${stats.z.toFixed(2)}`,
    ].join('\n');
  }
}
