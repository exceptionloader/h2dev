import './style.css';
import type { DiscordSDK } from '@discord/embedded-app-sdk';
import {
  GameClient,
  pitchToRadians,
  quantizePitch,
  quantizeYaw,
  yawToRadians,
  type CloseCause,
  type InputSample,
} from '@heatrush/client-core';
import { GRAYBOX_LEVEL, type Side } from '@heatrush/content';
import { Faction, KickReason, PlayerStatus } from '@heatrush/protocol';
import { LOADOUTS, SimWorld, viewDirection } from '@heatrush/sim';
import { devSideFromUrl, login } from './auth';
import { CameraRig, HIDE_SELF_DISTANCE, type CameraPose } from './camera';
import { CombatController } from './combat';
import { CombatHud } from './combat-hud';
import { DeviceTracker, hasCoarsePointer, watchFirstInput } from './device';
import { discordLocale, discordSdk, lockLandscape } from './discord';
import { byId } from './dom';
import { DebugPanel, Hud, collectStats, type HudFrame } from './hud';
import { sideOf } from './hud-model';
import {
  getLocale,
  msg,
  onLocaleChange,
  pickLocale,
  setLocale,
  type Message,
  type TextKey,
} from './i18n';
import { InputController } from './input';
import { UserError, inDiscord, webSocketUrl } from './net';
import { GameView } from './scene';
import { SettingsStore, type Settings } from './settings';
import { SettingsPanel } from './settings-panel';
import { browserStore } from './storage';
import { findTarget } from './targeting';
import { TouchControls } from './touch';
import { askSide, hideOverlay, overlayVisible, showError, showStatus } from './ui';

const KICK_TEXT: Record<KickReason, TextKey> = {
  [KickReason.ProtocolError]: 'kick.protocolError',
  [KickReason.BadVersion]: 'kick.badVersion',
  [KickReason.AuthFailed]: 'kick.authFailed',
  [KickReason.ServerFull]: 'kick.serverFull',
  [KickReason.Replaced]: 'kick.replaced',
  [KickReason.Timeout]: 'kick.timeout',
  [KickReason.Violation]: 'kick.violation',
  [KickReason.Shutdown]: 'kick.shutdown',
};

const BACKGROUND_TICK_MS = 250;
/** Längere Pausen zwischen zwei Frames (Tab im Hintergrund) zählen für Übergänge nicht voll. */
const MAX_FRAME_MS = 100;

/** Meldung für das Ende einer Verbindung. null: selbst beendet, nichts anzuzeigen. */
function closeMessage(cause: CloseCause, reachedGame: boolean): Message | null {
  switch (cause.kind) {
    case 'kicked':
      return msg(KICK_TEXT[cause.reason]);
    case 'incompatible':
      return msg('error.incompatible');
    case 'protocol_error':
      return msg('error.unexpectedResponse');
    case 'connection_lost':
      return msg(reachedGame ? 'error.connectionLost' : 'error.gameUnreachable');
    case 'closed_by_client':
      return null;
  }
}

async function boot(): Promise<void> {
  const settings = new SettingsStore(browserStore());
  // Von Anfang an mithören: Die erste Eingabe der Sitzung bestimmt das gemeldete Eingabegerät.
  const tracker = new DeviceTracker(hasCoarsePointer(window));
  watchFirstInput(tracker, window);

  // Sprache: eigene Wahl, sonst Discord, sonst Browser. Discord antwortet erst später.
  let discordTag: string | null = null;
  const applyLocale = (): void => {
    setLocale(pickLocale(settings.current.locale, discordTag, navigator.language));
  };
  const applySettings = (current: Settings): void => {
    document.documentElement.dataset.textSize = String(current.textSize);
    applyLocale();
  };
  onLocaleChange((locale) => {
    document.documentElement.lang = locale;
  });
  settings.subscribe(applySettings);
  applySettings(settings.current);
  document.documentElement.lang = getLocale();

  let client: GameClient | null = null;
  let input: InputController | null = null;
  const panel = new SettingsPanel({
    settings,
    onToggle: (open) => {
      // Maus freigeben, sonst lässt sich in den Einstellungen nichts anklicken.
      if (open && document.pointerLockElement) document.exitPointerLock();
      input?.release();
    },
  });

  if (!inDiscord() && !import.meta.env.DEV) {
    showError(msg('error.discordOnly'));
    return;
  }
  showStatus(msg('ui.loading'));
  const canvas = byId<HTMLCanvasElement>('game');
  const hint = byId('hint');

  let view: GameView;
  let world: SimWorld;
  try {
    view = new GameView(canvas, GRAYBOX_LEVEL);
    // Dieselbe Simulation wie auf dem Server, hier für die Vorhersage der eigenen Figur und
    // für die Kamera (Kollision mit Wänden).
    world = await SimWorld.create(GRAYBOX_LEVEL);
  } catch {
    showError(msg('error.noWebgl'));
    return;
  }
  const touch = new TouchControls(tracker);
  const controls = new InputController({
    canvas,
    settings,
    tracker,
    touch,
    isBlocked: () => panel.open || overlayVisible(),
  });
  input = controls;
  const hud = new Hud();
  const debug = new DebugPanel();
  const rig = new CameraRig();

  // Kampf: Vorhersage von Rückstoß und eigener Spur, Ereignisse des Servers, Anzeigen. Der
  // Knopf "Wieder einsteigen" schickt nur den Wunsch, die Wartezeit prüft der Server.
  const combatHud = new CombatHud(() => combat.requestRespawn(client));
  const combat = new CombatController(world, combatHud, view.effects);

  // Esc gibt die gefangene Maus frei, ohne dass die Seite den Tastendruck sieht. Damit Esc
  // trotzdem die Einstellungen öffnet, öffnen sie sich, wenn die Maus im Spiel freikommt.
  // Gibt das Spiel die Maus selbst frei (K. o.: der Knopf soll klickbar sein), bleiben sie zu.
  let wasLocked = false;
  let releasingForDowned = false;
  document.addEventListener('pointerlockchange', () => {
    const locked = controls.pointerLocked;
    const released = wasLocked && !locked;
    wasLocked = locked;
    if (released && releasingForDowned) {
      releasingForDowned = false;
      return;
    }
    if (released && document.hasFocus() && !document.hidden && client?.status === 'playing') {
      panel.openAfterPointerRelease();
    }
  });

  // Discord: Sprache des Clients übernehmen und das Handy im Querformat halten. Beides kann
  // vor der Anmeldung noch abgelehnt werden und wird danach noch einmal versucht.
  let landscapeLocked = false;
  const useDiscord = async (discord: DiscordSDK): Promise<void> => {
    if (discordTag === null) {
      discordTag = await discordLocale(discord);
      applyLocale();
    }
    if (!landscapeLocked) landscapeLocked = await lockLandscape(discord);
  };
  if (inDiscord()) {
    const clientId = import.meta.env.VITE_DISCORD_CLIENT_ID;
    try {
      if (clientId) await useDiscord(await discordSdk(clientId));
    } catch {
      // Antwortet Discord nicht, meldet die Anmeldung gleich den Fehler.
    }
  }

  let target = 0;
  let pose: CameraPose | null = null;
  let selfVisible = false;
  let shownStatus: PlayerStatus | null = null;
  const sampleInput = (tick: number): InputSample => {
    const sample = controls.sample(target);
    // Genau die Eingabe, die an den Server geht: Daraus entstehen Spur und Rückstoß-Kick.
    if (client) combat.onTick(tick, sample, client);
    return sample;
  };
  const readStats = () =>
    collectStats(client, view.engine.getFps(), {
      device: tracker.device,
      yaw: controls.yaw,
      pitch: controls.pitch,
      slot: controls.state.slot,
      target,
      camera: pose,
      selfVisible,
      touchLayout: touch.visible,
    });

  let busy = false;
  const connect = async (side: Side): Promise<void> => {
    if (busy) return;
    busy = true;
    client?.close();
    client = null;
    showStatus(msg('ui.loggingIn'));
    try {
      // Tickets gelten nur einmal und nur kurz: vor jedem Verbindungsaufbau ein frisches holen.
      const { ticket, discord } = await login(side);
      // Nicht abwarten: Das Ticket läuft, und die Antwort ändert nur Sprache und Ausrichtung.
      if (discord) void useDiscord(discord);
      showStatus(msg('ui.connecting'));
      let reachedGame = false;
      const created: GameClient = new GameClient({
        socket: new WebSocket(webSocketUrl()),
        ticket,
        world,
        // Ab hier steht das Gerät für diese Sitzung fest, auch nach einem Neuverbinden.
        device: tracker.decide(),
        onEvent: combat.events.push,
        onActionResult: (_requestId, code) => combat.onActionResult(code, performance.now()),
        onStatus: (status) => {
          if (status !== 'playing') return;
          reachedGame = true;
          combat.reset();
          shownStatus = null;
          controls.reset(yawToRadians(created.spawnYaw));
          const ownSide = sideOf(created.faction);
          if (ownSide) controls.state.setSlotCount(LOADOUTS[ownSide].length);
          rig.reset();
          hideOverlay();
        },
        onClose: (cause) => {
          const message = closeMessage(cause, reachedGame);
          if (message === null) return;
          // Maus freigeben, sonst lässt sich "Neu verbinden" nicht anklicken.
          if (document.pointerLockElement) document.exitPointerLock();
          showError(message, () => void connect(side));
        },
      });
      client = created;
    } catch (error) {
      const message = error instanceof UserError ? error.text : msg('error.connectFailed');
      showError(message, () => void connect(side));
    } finally {
      busy = false;
    }
  };

  let lastFrameMs = performance.now();
  view.engine.runRenderLoop(() => {
    const now = performance.now();
    const elapsed = Math.max(0, Math.min(MAX_FRAME_MS, now - lastFrameMs));
    lastFrameMs = now;
    touch.setVisible(tracker.touchLayout);
    controls.update(now);
    const active = client;
    active?.update(now, sampleInput);

    let frame: HudFrame | null = null;
    if (active?.status === 'playing') {
      // Die Kamera folgt in jedem Frame der vorhergesagten, geglätteten Position der Figur.
      const local = active.getLocalRenderState(now);
      const self = active.self;
      const status = self?.status ?? PlayerStatus.Alive;
      const alive = status === PlayerStatus.Alive;
      const faction = active.faction ?? Faction.Crew;
      // Dieselben gerundeten Winkel wie im Eingabe-Frame: Damit rechnet auch der Server.
      const yaw = quantizeYaw(controls.yaw);
      const pitch = quantizePitch(controls.pitch);
      const aiming = alive && controls.state.aiming;
      // Die Kamera bekommt den Rückstoß dazu, wie beim Schuss auf dem Server. So zeigt das
      // Fadenkreuz dorthin, wohin der nächste Schuss geht.
      const aim = combat.view(active, yaw, pitch);
      const camera = rig.update(world, local, aim.yaw, aim.pitch, aiming, elapsed);
      pose = camera;
      selfVisible = camera.pivotDistance >= HIDE_SELF_DISTANCE;
      const remotes = active.getRemoteEntities(now);
      target = alive
        ? findTarget(
            world,
            camera,
            viewDirection(aim.yaw, aim.pitch),
            local,
            remotes,
            active.playerId,
          )
        : 0;
      const fight = combat.frame({
        nowMs: now,
        client: active,
        feet: local,
        yaw,
        pitch,
        aiming,
        remotes,
        shakeAllowed: settings.current.screenShake,
      });
      if (status !== shownStatus) {
        // K. o.: Maus freigeben, damit sich "Wieder einsteigen" anklicken lässt. Zielen per
        // Touch-Schalter endet mit dem Leben.
        if (status === PlayerStatus.Dead && document.pointerLockElement) {
          releasingForDowned = true;
          document.exitPointerLock();
        }
        if (status !== PlayerStatus.Alive) touch.state.releaseAim();
        shownStatus = status;
      }
      view.update(
        {
          x: local.x,
          y: local.y,
          z: local.z,
          yaw: controls.yaw,
          pitch: controls.pitch,
          status,
          faction,
          slot: controls.state.slot,
          visible: selfVisible,
        },
        {
          x: camera.x + fight.shake.x,
          y: camera.y + fight.shake.y,
          z: camera.z,
          yaw: yawToRadians(aim.yaw),
          pitch: pitchToRadians(aim.pitch),
          roll: fight.shake.roll,
        },
        remotes,
        active,
      );
      frame = {
        self,
        side: sideOf(faction),
        selectedSlot: controls.state.slot,
        targetName: target === 0 ? null : (active.getName(target) ?? ''),
        blocked: fight.blocked,
        fovY: view.fovY,
        viewportHeight: window.innerHeight,
      };
    } else {
      pose = null;
      target = 0;
      selfVisible = false;
      view.update(null, null, [], null);
      combat.idle();
    }
    view.effects.update(now);
    // Auf dem Bildschirm für K. o. und Zelle braucht es die Maus für den Knopf, nicht im Spiel.
    const downed = shownStatus === PlayerStatus.Dead || shownStatus === PlayerStatus.Jailed;
    const showHint =
      active?.status === 'playing' &&
      !controls.pointerLocked &&
      !touch.visible &&
      !panel.open &&
      !downed;
    if (hint.hidden === showHint) hint.hidden = !showHint;
    touch.render();
    view.render();
    hud.update(now, frame);
    debug.update(now, readStats);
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
      getCombat: () => ({
        ...combat.stats,
        ...view.effects.counts,
        ...combatHud.counts,
        visible: combatHud.visible,
      }),
      aim: (yaw, pitch) => {
        controls.state.yaw = yaw;
        controls.state.pitch = pitch;
      },
      hold: (action, down) => controls.state.setHeld(action, down),
      selectSlot: (slot) => controls.state.selectSlot(slot),
      respawn: () => combat.requestRespawn(client),
    };
  }

  // Seitenwahl vor dem Verbinden. Die Wahl geht in die Anmeldung und von dort ins Ticket. Das
  // Gelände ist dahinter schon zu sehen.
  const side: Side = devSideFromUrl() ?? (await askSide());
  await connect(side);
}

void boot();
