import './style.css';
import { GameClient, yawToRadians, type CloseCause } from '@heatrush/client-core';
import { GRAYBOX_LEVEL } from '@heatrush/content';
import { KickReason } from '@heatrush/protocol';
import { SimWorld } from '@heatrush/sim';
import { DISCORD_ONLY_TEXT, login } from './auth';
import { Hud, collectStats } from './hud';
import { InputController } from './input';
import { UserError, inDiscord, webSocketUrl } from './net';
import { GameView } from './scene';
import { byId, hideOverlay, showError, showStatus } from './ui';

const KICK_TEXT: Record<KickReason, string> = {
  [KickReason.ProtocolError]: 'Verbindung wegen eines Protokollfehlers getrennt.',
  [KickReason.BadVersion]: 'Deine Spielversion ist veraltet. Bitte lade die Seite neu.',
  [KickReason.AuthFailed]: 'Die Anmeldung wurde abgelehnt. Bitte verbinde dich neu.',
  [KickReason.ServerFull]: 'Der Server ist voll.',
  [KickReason.Replaced]: 'Du hast dich an anderer Stelle angemeldet.',
  [KickReason.Timeout]: 'Zeitüberschreitung: Der Server hat zu lange nichts von dir gehört.',
  [KickReason.Violation]: 'Verbindung wegen Regelverstoß getrennt.',
  [KickReason.Shutdown]: 'Der Server wird neu gestartet. Bitte versuche es gleich noch einmal.',
};

const BACKGROUND_TICK_MS = 250;

/** Text für das Ende einer Verbindung. null: selbst beendet, nichts anzuzeigen. */
function closeText(cause: CloseCause, reachedGame: boolean): string | null {
  switch (cause.kind) {
    case 'kicked':
      return KICK_TEXT[cause.reason];
    case 'incompatible':
      return `Dein Spiel passt nicht zum Server (${cause.detail}). Bitte lade die Seite neu.`;
    case 'protocol_error':
      return 'Unerwartete Antwort vom Server.';
    case 'connection_lost':
      return reachedGame
        ? 'Verbindung zum Server verloren.'
        : 'Der Spielserver ist nicht erreichbar.';
    case 'closed_by_client':
      return null;
  }
}

async function boot(): Promise<void> {
  if (!inDiscord() && !import.meta.env.DEV) {
    showError(DISCORD_ONLY_TEXT);
    return;
  }
  showStatus('Verbinde ...');
  const canvas = byId<HTMLCanvasElement>('game');
  const hint = byId('hint');

  let view: GameView;
  let world: SimWorld;
  try {
    view = new GameView(canvas, GRAYBOX_LEVEL);
    // Dieselbe Simulation wie auf dem Server, hier nur für die Vorhersage der eigenen Figur.
    world = await SimWorld.create(GRAYBOX_LEVEL);
  } catch {
    showError('Das Spiel kann nicht starten. Dein Gerät braucht WebGL2 und WebAssembly.');
    return;
  }
  const input = new InputController(canvas);
  const hud = new Hud();
  const sampleInput = () => input.sample();
  let client: GameClient | null = null;
  let busy = false;
  const readStats = () => collectStats(client, view.engine.getFps());

  const connect = async (): Promise<void> => {
    if (busy) return;
    busy = true;
    client?.close();
    client = null;
    showStatus('Anmeldung läuft ...');
    try {
      // Tickets gelten nur einmal und nur kurz: vor jedem Verbindungsaufbau ein frisches holen.
      const { ticket } = await login();
      showStatus('Verbinde ...');
      let reachedGame = false;
      const created: GameClient = new GameClient({
        socket: new WebSocket(webSocketUrl()),
        ticket,
        world,
        device: input.device,
        onStatus: (status) => {
          if (status !== 'playing') return;
          reachedGame = true;
          input.reset(yawToRadians(created.spawnYaw));
          hideOverlay();
        },
        onClose: (cause) => {
          const message = closeText(cause, reachedGame);
          if (message === null) return;
          // Maus freigeben, sonst lässt sich "Neu verbinden" nicht anklicken.
          if (document.pointerLockElement) document.exitPointerLock();
          showError(message, () => void connect());
        },
      });
      client = created;
    } catch (error) {
      const message = error instanceof UserError ? error.message : 'Verbindung fehlgeschlagen.';
      showError(message, () => void connect());
    } finally {
      busy = false;
    }
  };

  view.engine.runRenderLoop(() => {
    const now = performance.now();
    input.update(now);
    const active = client;
    active?.update(now, sampleInput);
    if (active?.status === 'playing') {
      const local = active.getLocalRenderState(now);
      view.update(local, input.yaw, input.pitch, active.getRemoteEntities(now), active);
    } else {
      view.update(null, 0, 0, [], null);
    }
    const hideHint = active?.status !== 'playing' || input.pointerLocked;
    if (hint.hidden !== hideHint) hint.hidden = hideHint;
    view.render();
    hud.update(now, readStats);
  });

  // Im Hintergrund hält der Browser die Render-Schleife an. Eingaben tragen aber auch die
  // Bestätigung der Snapshots, ohne sie trennt der Server nach wenigen Sekunden. Deshalb läuft
  // der Client dort über einen Timer weiter. Tasten sind dann schon losgelassen (input.ts).
  setInterval(() => {
    if (document.hidden) client?.update(performance.now(), sampleInput);
  }, BACKGROUND_TICK_MS);

  if (import.meta.env.DEV) {
    // Nur für automatisierte Smoke-Tests. Im Produktions-Build existiert dieser Zugang nicht.
    window.__heatrush = {
      get client() {
        return client;
      },
      getStats: readStats,
    };
  }

  await connect();
}

void boot();
