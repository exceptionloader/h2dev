import './style.css';
import type { DiscordSDK } from '@discord/embedded-app-sdk';
import {
  EventQueue,
  GameClient,
  pitchToRadians,
  quantizePitch,
  quantizeYaw,
  yawToRadians,
  type CloseCause,
  type InputSample,
  type RemoteEntity,
} from '@heatrush/client-core';
import {
  CONTAINER_KINDS,
  CRIME_TARGET_TYPES,
  GRAYBOX_LEVEL,
  getLevel,
  type LevelDef,
  type Side,
} from '@heatrush/content';
import {
  ACTION_OK,
  ActionError,
  ActionKind,
  Activity,
  BookingCode,
  CRASH_FORCE_MAX,
  BookingOp,
  EntityFlag,
  EventType,
  Faction,
  HidePhase,
  ID_SELF,
  KickReason,
  LootLostReason,
  NPC_MIN_TIER,
  ObjectKind,
  ObjectState,
  PlayerStatus,
  SeatFlag,
  SoundKind,
  StateFlag,
  unpackVehicleLook,
  VehicleDamageCause,
  dequantizeMarker,
  isDoorId,
  isGarageId,
  isSpikeId,
  isTeamSlot,
  type ActionCode,
  type ServerEvent,
} from '@heatrush/protocol';
import {
  BODY,
  INTERACT,
  LOADOUTS,
  SimWorld,
  WeaponId,
  bodyOverlapsBox,
  inReach,
  viewDirection,
  weaponInSlot,
  type Vec3,
} from '@heatrush/sim';
import { AccountApi } from './account';
import { configureDecoders } from './assets';
import { AudioOut } from './audio';
import { devSideFromUrl, signIn } from './auth';
import { codeLabel } from './bindings';
import { CameraRig, HIDE_SELF_DISTANCE, chaseCameraPose, type CameraPose } from './camera';
import { CombatController, type WorldEventSink } from './combat';
import { CombatHud } from './combat-hud';
import { DeviceTracker, hasCoarsePointer, watchFirstInput } from './device';
import {
  discordLocale,
  discordSdk,
  encourageHardware,
  lockLandscape,
  watchDevice,
} from './discord';
import { byId } from './dom';
import { CityHud, type CityHudFrame, type PoliceHud } from './drive-hud';
import {
  DebugPanel,
  Hud,
  SenseHud,
  collectStats,
  type HudFrame,
  type SenseFrame,
  type TeamMark,
} from './hud';
import { sideOf, statusSeconds } from './hud-model';
import {
  getLocale,
  msg,
  onLocaleChange,
  pickLocale,
  setLocale,
  t,
  tm,
  type Message,
  type TextKey,
} from './i18n';
import { InputController } from './input';
import { START_PITCH } from './input-state';
import {
  ActivityClock,
  InteractFeedback,
  LevelObjects,
  clampToSlit,
  cuffableFigures,
  describeTarget,
  pickpocketFigures,
  type FeedbackContext,
  type InteractHint,
  type TargetProbe,
} from './interact-model';
import { LoopHud, type LoopFrame } from './loop-hud';
import {
  IncidentBoard,
  OutfitTracker,
  RoundSummary,
  apiErrorKey,
  bookingMessage,
  canDropLoot,
  extractCandidate,
  extractMarks,
  lootLostMessages,
  payoutMessages,
  takeableSlots,
  type ExtractMark,
} from './loop-model';
import { CityMap } from './map';
import { Menu } from './menu';
import { UserError, browserSend, inDiscord, newIdem, webSocketUrl } from './net';
import { FrameStats, PerfRun, heapMb, type PerfDevice } from './perf';
import { PLAYABLE_TILE_RING, PlayableMark } from './playable';
import { QualityController } from './quality';
import { GameView, type WorldObjectsView } from './scene';
import {
  SoundMarks,
  StepCadence,
  gainOf,
  panOf,
  placeMarker,
  positionalSound,
  sectorBearing,
  type MovingFigure,
  type ViewCamera,
} from './sense-model';
import { SettingsStore, type Settings } from './settings';
import { SettingsPanel } from './settings-panel';
import { browserStore } from './storage';
import { TARGET_RANGE, findTarget, seesObject, type ObjectTarget, type Target } from './targeting';
import { TouchControls, type TouchInteract, type TouchTool } from './touch';
import { ContainerList, hideOverlay, overlayVisible, showError, showStatus } from './ui';
import {
  cooldownSeconds,
  driveHud,
  modelName,
  nearestDoor,
  nearestSite,
  vehicleFrames,
} from './vehicle-model';
import type { VehicleFrame } from './vehicles';
import { extraLevel } from './world/portsolano';
import { clockOf, daytimeKey, weatherKey } from './world/sky';
import { CityTiles, HttpTileSource } from './world/tiles';

const KICK_TEXT: Record<KickReason, TextKey> = {
  [KickReason.ProtocolError]: 'kick.protocolError',
  [KickReason.BadVersion]: 'kick.badVersion',
  [KickReason.AuthFailed]: 'kick.authFailed',
  [KickReason.ServerFull]: 'kick.serverFull',
  [KickReason.Replaced]: 'kick.replaced',
  [KickReason.Timeout]: 'kick.timeout',
  [KickReason.Violation]: 'kick.violation',
  [KickReason.Shutdown]: 'kick.shutdown',
  [KickReason.RoundOver]: 'round.kickOver',
  [KickReason.RoundClosed]: 'round.kickClosed',
  [KickReason.SideLocked]: 'round.kickSideLocked',
  [KickReason.ServerError]: 'round.kickServerError',
};

const BACKGROUND_TICK_MS = 250;
/** Längere Pausen zwischen zwei Frames (Tab im Hintergrund) zählen für Übergänge nicht voll. */
const MAX_FRAME_MS = 100;
/** So lange bleibt die Liste eines gerade geöffneten Containers stehen, wenn man davor bleibt. */
const CONTAINER_LIST_MS = 8000;
/** Weiter als so weit vom Ort des Öffnens entfernt schließt die Liste (Meter). */
const CONTAINER_LIST_RANGE = 1.5;
/** Mündungsfeuer: So lange gilt eine Figur nach ihrem Schuss als beleuchtet (30 Ticks). */
const MUZZLE_LIT_MS = 1000;
/**
 * Bis zu diesen Entfernungen macht der Client den Ton einer Figur, die er sieht (Meter). Das
 * sind Werte der Tonausgabe dieses Clients. Wer was hört, ohne es zu sehen, entscheidet der
 * Server mit seinen eigenen Hörweiten und schickt dafür das Ereignis Sound.
 */
const AUDIBLE = {
  stepWalk: 12,
  stepSprint: 22,
  shot: 160,
  taser: 30,
  crash: 80,
  // Seit M5: Hörweiten des Servers für Motor und Sirene (M5.md 4.9), hier für sichtbare Fahrzeuge.
  engine: 60,
  siren: 150,
} as const;
/** Darunter steht ein Fahrzeug für den Motorton still (m/s, Auflösung des Snapshots 0,5). */
const ENGINE_MIN_SPEED = 0.5;
/** Höhe des Markers über den Füßen eines Teammitglieds (über dem Kopf). */
const TEAM_MARKER_HEIGHT = BODY.halfHeight * 2 + 0.45;
const LEAVE_HINT = msg('interact.hintLeave');
const EXIT_HINT = msg('interact.hintExit');
const TOUCH_USE = msg('touch.interact');
/** So lange gilt ein Wunsch "Nehmen" ohne Antwort als laufend (Ring am Knopf). */
const TAKE_PENDING_MS = 8000;
/** Kicks, nach denen das Menü zwischen den Einsätzen kommt statt "Neu verbinden". */
const ROUND_KICKS: ReadonlySet<KickReason> = new Set([
  KickReason.RoundOver,
  KickReason.RoundClosed,
  KickReason.SideLocked,
  KickReason.ServerError,
]);
/** Ereignisse des Crime-Loops (M4). Alle übrigen gehen an den Kampf (combat.ts). */
const LOOP_EVENTS: ReadonlySet<number> = new Set([
  EventType.Incident,
  EventType.Payout,
  EventType.LootLost,
  EventType.Booking,
  // Seit M5: Aufprall und Schaden am eigenen Fahrzeug.
  EventType.Crash,
  EventType.VehicleDamage,
]);
/** Ursache eines Fahrzeugschadens als Text (Ereignis VehicleDamage). */
const DAMAGE_CAUSE_TEXT: Record<VehicleDamageCause, TextKey> = {
  [VehicleDamageCause.Shot]: 'vehicle.damageShot',
  [VehicleDamageCause.Impact]: 'vehicle.damageImpact',
  [VehicleDamageCause.Spike]: 'vehicle.damageSpike',
  [VehicleDamageCause.Water]: 'vehicle.damageWater',
};
/** Modelle, die die Crew an ihrer Garage rufen kann. Ob sie freigeschaltet sind, sagt der Server. */
const CREW_GARAGE_MODELS = [1, 2, 3, 4] as const;
/** Dienstwagen der Polizei. */
const POLICE_GARAGE_MODEL = 5;
/** Unter dieser Bildzeit gilt das Gerät als nicht beschleunigt (Hinweis nach dem Start). */
const HARDWARE_HINT_FPS = 20;

/**
 * Level dieses Builds. Der Client muss dasselbe Level laden wie der Server (er sagt die eigene
 * Bewegung darin vorher), erfährt dessen Nummer aber erst mit dem Welcome. Deshalb steht sie in
 * der Konfiguration (VITE_LEVEL_ID, öffentlich wie die Level-Daten selbst). In Entwicklungs-
 * Builds außerhalb von Discord geht auch "?level=2" in der Adresse. Passt das Level nicht zum
 * Server, endet die Verbindung mit der Meldung "nicht kompatibel".
 */
function configuredLevel(): LevelDef {
  let id = Number(import.meta.env.VITE_LEVEL_ID ?? '');
  if (import.meta.env.DEV && !inDiscord()) {
    const fromUrl = new URLSearchParams(location.search).get('level');
    if (fromUrl !== null) id = Number(fromUrl);
  }
  return getLevel(id) ?? extraLevel(id) ?? GRAYBOX_LEVEL;
}

/** Meldung für das Ende einer Verbindung. null: selbst beendet, nichts anzuzeigen. */
function closeMessage(cause: CloseCause, reachedGame: boolean): Message | null {
  switch (cause.kind) {
    case 'kicked':
      return msg(KICK_TEXT[cause.reason]);
    case 'incompatible':
      // Seit M5: Die Kacheln des Servers sind neuer als die des Clients.
      return msg(cause.detail === 'level_hash' ? 'error.newVersion' : 'error.incompatible');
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
  // Grafik-Profil (M5): Wahl aus den Einstellungen, Hitze und Bild-im-Bild aus Discord.
  const quality = new QualityController(settings.current.quality, hasCoarsePointer(window));
  settings.subscribe((current) => quality.setChoice(current.quality));
  // Decoder für Texturen und Modelle nur vom eigenen Ursprung (CSP, Kapitel 10).
  configureDecoders();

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
  let perfRun: PerfRun | null = null;
  /** Gerät für den Messlauf: 1 Maus, 2 Touch, 3 Gamepad (wie im Hello). */
  const perfDevice = (): PerfDevice => {
    const device = tracker.device;
    return device === 2 || device === 3 ? device : 1;
  };
  const panel = new SettingsPanel({
    settings,
    onToggle: (open) => {
      // Maus freigeben, sonst lässt sich in den Einstellungen nichts anklicken.
      if (open && document.pointerLockElement) document.exitPointerLock();
      input?.release();
    },
    onPerfRun: (minutes) => {
      perfRun = new PerfRun(minutes, quality.profile.name, perfDevice());
    },
    // Gesendet wird nur nach dem Klick auf "Ergebnis senden" (M5.md 6). Ohne PERF_REPORT lehnt die
    // API ab, die Einstellungen sagen das neutral.
    onPerfSend: async (report) => (await api.perfReport(report)).ok,
  });

  if (!inDiscord() && !import.meta.env.DEV) {
    showError(msg('error.discordOnly'));
    return;
  }
  showStatus(msg('ui.loading'));

  // Konto und Menü zwischen den Einsätzen (M4). Die Sitzung kommt aus signIn und steht in jeder
  // Anfrage an die API. Läuft sie ab, meldet sich AccountApi einmal neu an.
  let ownName = '';
  /** Brecheisen im Schließfach (für den Hinweis am Geldautomaten), null: noch unbekannt. */
  let prybar: boolean | null = null;
  const freshSession = async (): Promise<string> => {
    const result = await signIn();
    // Nicht abwarten: Die Antwort ändert nur Sprache und Ausrichtung.
    if (result.discord) void useDiscord(result.discord);
    ownName = result.name;
    return result.session;
  };
  const api = new AccountApi(browserSend, freshSession, newIdem);
  const menu = new Menu(api, {
    onPlay: (side) => void play(side),
    onReenter: () => reenter(),
    onPrybar: (owned) => {
      prybar = owned;
    },
  });

  const canvas = byId<HTMLCanvasElement>('game');
  const hint = byId('hint');

  const level = configuredLevel();
  let view: GameView;
  let world: SimWorld;
  try {
    view = new GameView(canvas, level);
    // Dieselbe Simulation wie auf dem Server, hier für die Vorhersage der eigenen Figur und
    // für die Kamera (Kollision mit Wänden).
    // Port Solano (M5) lädt in Kacheln: Kollision nur im Ring um die Figur (world/tiles.ts).
    world = level.tiled ? await SimWorld.createTiled(level) : await SimWorld.create(level);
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
    isBlocked: () => panel.open || overlayVisible() || menu.visible,
  });
  input = controls;
  const hud = new Hud();
  const debug = new DebugPanel();
  const rig = new CameraRig();
  // Stadt (M5): Kacheln vom eigenen Ursprung, Karte auf Tab, Anzeigen fürs Fahren.
  const cityTiles = level.tiled ? new CityTiles(world, level, new HttpTileSource(level.id)) : null;
  const cityMap = new CityMap(document.body, level);
  const cityHud = new CityHud();
  const frameStats = new FrameStats();
  let lastPerfShowMs = -Infinity;
  let lastDrawMs = -Infinity;
  let hardwareChecked = false;
  /** Modell, das die Crew an der Garage ruft (Q wechselt, solange eine Garage im Blick ist). */
  let garageModel = 0;
  let lastSeated = false;

  // Sinne und Interaktion (M3). Alles hier zeigt nur, was der Server geschickt hat: Geräusche
  // als Sektor, Teammitglieder als Marker, den Inhalt eines Containers erst nach dem Öffnen.
  const objects = new LevelObjects(level);
  const audio = new AudioOut(window);
  audio.setVolumes(settings.current.volume);
  settings.subscribe((current) => audio.setVolumes(current.volume));
  /** Ladezeit (perf:load): Marke "heatrush:playable", einmal pro Seitenaufruf. */
  const playable = new PlayableMark();
  const sounds = new SoundMarks();
  const steps = new StepCadence();
  const sense = new SenseHud();
  const containerList = new ContainerList((objectId, slot) => requestTake(objectId, slot));
  const clock = new ActivityClock();
  const feedback = new InteractFeedback();
  /** Wann welche Figur (Handle oder Team-Platz) zuletzt geschossen hat, für das Mündungsfeuer. */
  const firedAt = new Map<number, number>();
  const nearby: ObjectTarget[] = [];
  const moving: MovingFigure[] = [];
  let cameraYaw = 0;
  let listener: Vec3 = { x: 0, y: 0, z: 0 };
  let lastRemotes: readonly RemoteEntity[] = [];
  let lastVehicles: readonly VehicleFrame[] = [];
  let ownFeet: Vec3 = { x: 0, y: 0, z: 0 };
  let opened: { id: number; untilMs: number; x: number; y: number; z: number } | null = null;
  /** Tür, auf die zuletzt gedrückt wurde, mit ihrem Zustand davor (für den eigenen Tür-Ton). */
  let pressedDoor: { id: number; wasOpen: boolean; untilMs: number } | null = null;

  // Crime-Loop (M4): Anzeige, Ereignisse und Wünsche. Jeder Wunsch geht als Aktion an den
  // Server. Ob er wirkt (Reichweite, Zustand, Buchung), entscheidet allein der Server.
  const loopHud = new LoopHud({ onExtract: () => startExtract(), onDrop: () => requestDrop() });
  const loopEvents = new EventQueue(64);
  const incidents = new IncidentBoard();
  const summary = new RoundSummary();
  const outfits = new OutfitTracker();
  let pendingTake: { object: number; slot: number; untilMs: number } | null = null;
  let outfitRequest: number | null = null;
  let outfitRetried = false;
  let lastActivity: { activity: Activity; left: number } = { activity: Activity.None, left: 0 };
  let extractAt: ExtractMark | null = null;
  let wasInteractHeld = false;
  let scoreboard = false;
  let listedObject = 0;
  let listedItems: readonly number[] | undefined;

  const requestTake = (objectId: number, slot: number): void => {
    const active = client;
    if (!active || objectId === 0) return;
    if (active.take(objectId, slot) !== null) {
      pendingTake = { object: objectId, slot, untilMs: performance.now() + TAKE_PENDING_MS };
    }
  };
  const requestDrop = (): void => {
    const active = client;
    if (active && canDropLoot(active.self)) active.dropLoot();
  };
  const startExtract = (): void => {
    const active = client;
    if (active && extractAt) active.extract(extractAt.id);
  };
  const requestOutfit = (): void => {
    const active = client;
    if (!active || active.self?.status !== PlayerStatus.Alive) return;
    outfitRequest = active.changeOutfit(outfits.next());
    outfitRetried = false;
  };
  /** Wiedereinstieg nach der Extraction: nur der Wunsch, die Wartezeit prüft der Server. */
  const reenter = (): void => {
    const self = client?.self;
    if (self?.status !== PlayerStatus.Extracted || self.statusTicks > 0) return;
    client?.sendAction(ActionKind.Respawn);
  };
  const onActionResult = (requestId: number, code: ActionCode): void => {
    if (requestId === outfitRequest && code !== ACTION_OK) {
      outfitRequest = null;
      if (code === ActionError.InvalidState && !outfitRetried) {
        // Dieselbe Kleidung wie getragen: Der Client lag falsch. Einmal mit der nächsten.
        outfits.rejected();
        outfitRetried = true;
        outfitRequest = client?.changeOutfit(outfits.next()) ?? null;
        return;
      }
      outfits.cancelled();
    }
    combat.onActionResult(code, performance.now());
  };
  const onEvent = (event: ServerEvent, tick: number): void => {
    if (LOOP_EVENTS.has(event.type)) loopEvents.push(event, tick);
    else combat.events.push(event, tick);
  };
  const handleLoopEvent = (event: ServerEvent, nowMs: number): void => {
    switch (event.type) {
      case EventType.Incident: {
        const line = incidents.apply(event, nowMs, (key) => t(key));
        if (line) loopHud.notice([line], nowMs, 'info');
        return;
      }
      case EventType.Payout:
        summary.addPayout(event);
        loopHud.notice(payoutMessages(event), nowMs, 'good');
        // Nach der Extraction steht das Menü: Der Kontostand dort soll stimmen.
        if (menu.visible) void menu.refresh();
        return;
      case EventType.LootLost:
        summary.addLoss(event);
        loopHud.notice(
          lootLostMessages(event),
          nowMs,
          event.reason === LootLostReason.Dropped ? 'info' : 'bad',
        );
        return;
      case EventType.Booking: {
        if (event.op === BookingOp.Take && event.code !== BookingCode.Pending) pendingTake = null;
        const line = bookingMessage(event);
        if (!line) return;
        const tone =
          event.code === BookingCode.Rejected
            ? 'bad'
            : event.code === BookingCode.Booked
              ? 'good'
              : 'info';
        loopHud.notice([line], nowMs, tone);
        return;
      }
      case EventType.Crash: {
        // Der Ton kommt aus der Richtung des Fahrzeugs, wenn der Client es kennt.
        const frame = lastVehicles.find((vehicle) => vehicle.id === event.vehicle);
        const heard = frame
          ? positionalSound(listener, yawToRadians(cameraYaw), frame, AUDIBLE.crash)
          : { pan: 0, gain: 1 };
        const force = Math.max(1, Math.min(CRASH_FORCE_MAX, event.force)) / CRASH_FORCE_MAX;
        audio.play(SoundKind.Crash, heard.pan, heard.gain * (0.4 + 0.6 * force));
        return;
      }
      case EventType.VehicleDamage:
        loopHud.notice([msg(DAMAGE_CAUSE_TEXT[event.cause])], nowMs, 'bad');
        return;
      default:
        return;
    }
  };

  const sink: WorldEventSink = {
    sound: (event, nowMs) => {
      sounds.add(event, nowMs);
      // Der Ton kommt aus der Mitte des gemeldeten Sektors, nie genauer. Motor, Sirene,
      // Hubschrauber und Alarm halten eine Schleife, solange Meldungen kommen.
      const pan = panOf(sectorBearing(event.sector, cameraYaw));
      audio.heard(event.kind, event.sector, pan, gainOf(event.volume), nowMs);
    },
    contents: (event, nowMs) => {
      opened = { id: event.object, untilMs: nowMs + CONTAINER_LIST_MS, ...ownFeet };
    },
    otherShot: (event, nowMs) => {
      firedAt.set(event.shooter, nowMs);
      if (firedAt.size > 256) {
        for (const [id, at] of firedAt) if (nowMs - at > MUZZLE_LIT_MS) firedAt.delete(id);
      }
      const taser = event.weapon === WeaponId.Taser;
      const { pan, gain } = positionalSound(
        listener,
        yawToRadians(cameraYaw),
        { x: event.ox, y: event.oy, z: event.oz },
        taser ? AUDIBLE.taser : AUDIBLE.shot,
      );
      audio.play(taser ? SoundKind.Taser : SoundKind.Shot, pan, gain);
    },
    ownShot: (tick, weapon) => {
      feedback.noteShot(tick);
      audio.play(weapon.id === WeaponId.Taser ? SoundKind.Taser : SoundKind.Shot, 0, 1);
    },
    damaged: () => feedback.noteDamage(),
    // Abzug bei leerem Magazin: bisher nur sichtbar, seit M5 auch hörbar.
    dryFire: () => audio.click(),
  };

  /** Wie es um ein Ziel aus Sicht dieses Clients steht (für den geratenen Abbruchgrund). */
  const probe = (id: number): TargetProbe => {
    const active = client;
    if (!active) return 'gone';
    const object = objects.find(id, active.getObjects());
    if (object) {
      if (!inReach(ownFeet, object.point, INTERACT.range)) return 'range';
      return seesObject(world, ownFeet, object) ? 'ok' : 'sight';
    }
    const figure = lastRemotes.find((entity) => entity.id === id);
    if (!figure) return 'gone';
    const distance = Math.hypot(figure.x - ownFeet.x, figure.y - ownFeet.y, figure.z - ownFeet.z);
    return distance > TARGET_RANGE ? 'range' : 'ok';
  };
  const doorOpen = (id: number): boolean | undefined => {
    const record = client?.getObjects().get(id);
    return record ? record.state === ObjectState.Open : undefined;
  };
  const feedbackContext: FeedbackContext = {
    probe,
    doorOpen,
    doorBlocked: (id) => {
      const door = objects.find(id, client?.getObjects() ?? new Map());
      const half = door?.halfExtents;
      if (!door || !half) return false;
      return (
        bodyOverlapsBox(ownFeet, door.point, half) ||
        lastRemotes.some((entity) => bodyOverlapsBox(entity, door.point, half))
      );
    },
  };

  // Kampf: Vorhersage von Rückstoß und eigener Spur, Ereignisse des Servers, Anzeigen. Der
  // Knopf "Wieder einsteigen" schickt nur den Wunsch, die Wartezeit prüft der Server.
  const combatHud = new CombatHud(() => combat.requestRespawn(client));
  const combat = new CombatController(world, combatHud, view.effects, sink);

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
  let deviceWatched = false;
  const useDiscord = async (discord: DiscordSDK): Promise<void> => {
    if (discordTag === null) {
      discordTag = await discordLocale(discord);
      applyLocale();
    }
    if (!landscapeLocked) landscapeLocked = await lockLandscape(discord);
    if (!deviceWatched) {
      deviceWatched = true;
      // Nach ready(): Beschleunigung erbitten, Hitze und Bild-im-Bild beobachten (M5.md 6).
      void encourageHardware(discord);
      void watchDevice(discord, {
        thermal: (state) => quality.setThermal(state, performance.now()),
        pictureInPicture: (on) => quality.setPictureInPicture(on),
      });
    }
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
  let shownPhase: HidePhase = HidePhase.None;
  let shownSpot = 0;
  let hadTeam = false;
  let shownHint: InteractHint | null = null;
  let shownProgress: number | null = null;
  const sampleInput = (tick: number): InputSample => {
    const sample = controls.sample(target);
    const active = client;
    if (active) {
      // Genau die Eingabe, die an den Server geht: Daraus entstehen Spur und Rückstoß-Kick.
      combat.onTick(tick, sample, active);
      const notice = feedback.onTick(
        tick,
        sample.buttons,
        sample.target,
        active.self,
        active.predictedState,
        feedbackContext,
      );
      if (notice) combatHud.showNotice(notice, performance.now());
      if (isDoorId(sample.target) && pressedDoor?.id !== sample.target) {
        const wasOpen = doorOpen(sample.target);
        if (wasOpen !== undefined) {
          pressedDoor = { id: sample.target, wasOpen, untilMs: performance.now() + 1500 };
        }
      }
    }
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
  const connect = (ticket: string, side: Side): void => {
    showStatus(msg('ui.connecting'));
    let reachedGame = false;
    try {
      const created: GameClient = new GameClient({
        socket: new WebSocket(webSocketUrl()),
        ticket,
        world,
        // Ab hier steht das Gerät für diese Sitzung fest, auch nach einem Neuverbinden.
        device: tracker.decide(),
        onEvent,
        onActionResult,
        onStatus: (status) => {
          if (status !== 'playing') return;
          reachedGame = true;
          combat.reset();
          shownStatus = null;
          shownPhase = HidePhase.None;
          shownSpot = 0;
          hadTeam = false;
          opened = null;
          pressedDoor = null;
          objects.reset();
          clock.reset();
          feedback.reset();
          sounds.clear();
          steps.clear();
          firedAt.clear();
          containerList.hide();
          loopEvents.clear();
          loopHud.reset();
          incidents.reset();
          outfits.reset();
          pendingTake = null;
          outfitRequest = null;
          lastActivity = { activity: Activity.None, left: 0 };
          lastSeated = false;
          lastVehicles = [];
          audio.silence();
          controls.reset(yawToRadians(created.spawnYaw));
          const ownSide = sideOf(created.faction);
          if (ownSide) controls.state.setSlotCount(LOADOUTS[ownSide].length);
          rig.reset();
          menu.hide();
          hideOverlay();
        },
        onClose: (cause) => {
          const message = closeMessage(cause, reachedGame);
          if (message === null) return;
          // Maus freigeben, sonst lässt sich im Menü oder auf "Neu verbinden" nichts anklicken.
          if (document.pointerLockElement) document.exitPointerLock();
          if (cause.kind === 'kicked' && ROUND_KICKS.has(cause.reason)) {
            // Ende der Runde (oder kein Platz darin): Bilanz und Menü zwischen den Einsätzen.
            const lines = [message];
            if (!summary.empty) lines.push(msg('round.summary'), ...summary.lines());
            summary.reset();
            hideOverlay();
            menu.show({ kind: 'lobby', lines });
            return;
          }
          showError(message, () => void play(side));
        },
      });
      client = created;
    } catch (error) {
      const message = error instanceof UserError ? error.text : msg('error.connectFailed');
      showError(message, () => void play(side));
    }
  };

  /**
   * Einstieg auf einer Seite: frisches Ticket über POST /api/join (es gilt nur einmal und nur
   * kurz), dann die Verbindung. Ob der Beitritt wirklich klappt, entscheidet der Shard.
   */
  const play = async (side: Side): Promise<void> => {
    if (busy) return;
    busy = true;
    client?.close();
    client = null;
    showStatus(msg('ui.connecting'));
    try {
      const joined = await api.join(side);
      if (joined.ok) {
        connect(joined.value, side);
        return;
      }
      if (joined.error === 'network' || joined.error === 'unauthorized') {
        showError(msg(apiErrorKey(joined.error)), () => void play(side));
        return;
      }
      // Runde geschlossen, andere Seite gesperrt: Das Menü erklärt es und bleibt offen.
      hideOverlay();
      menu.show({ kind: 'lobby', lines: [msg(apiErrorKey(joined.error))] });
    } finally {
      busy = false;
    }
  };

  let lastFrameMs = performance.now();
  view.engine.runRenderLoop(() => {
    const now = performance.now();
    quality.update(now);
    // Bild-im-Bild (M5): 10 Bilder pro Sekunde reichen. Eingaben und Snapshots laufen weiter,
    // die Figur bleibt im Spiel.
    if (quality.frameIntervalMs > 0 && now - lastDrawMs < quality.frameIntervalMs) {
      client?.update(now, sampleInput);
      return;
    }
    lastDrawMs = now;
    view.setQuality(quality.profile);
    const elapsed = Math.max(0, Math.min(MAX_FRAME_MS, now - lastFrameMs));
    frameStats.add(now - lastFrameMs);
    lastFrameMs = now;
    touch.setVisible(tracker.touchLayout);
    controls.update(now);
    const active = client;
    active?.update(now, sampleInput);
    // Wünsche aus dem Crime-Loop (Tasten Q, G, T) und Ereignisse: in jedem Frame abholen.
    const loopRequests = controls.state.takeLoopRequests();
    for (const { event } of loopEvents.drain()) handleLoopEvent(event, now);
    let loopFrame: LoopFrame | null = null;

    let frame: HudFrame | null = null;
    let senseFrame: SenseFrame | null = null;
    let touchInteract: TouchInteract | null = null;
    let cityFrame: CityHudFrame | null = null;
    if (active?.status === 'playing') {
      const self = active.self;
      const status = self?.status ?? PlayerStatus.Alive;
      const alive = status === PlayerStatus.Alive;
      const faction = active.faction ?? Faction.Crew;
      const side = sideOf(faction);
      // Fahrzeuge (M5): fremde interpoliert, das eigene als Fahrer vorhergesagt. Sitzt die
      // Figur laut Server in einem Fahrzeug, ist ihr Ort der Sitz (kein State im Snapshot).
      const seat = self?.seat ?? null;
      const seated = seat !== null && seat.vehicle !== 0;
      const ownVehicle = active.getOwnVehicleRenderState(now);
      const remoteVehicles = active.getRemoteVehicles(now);
      const vehicles = vehicleFrames(remoteVehicles, ownVehicle, active.getVehicles());
      lastVehicles = vehicles;
      const mount = seated ? vehicles.find((vehicle) => vehicle.id === seat.vehicle) : undefined;
      controls.state.seated = seated;
      if (seated !== lastSeated) {
        // Ein- oder ausgestiegen: Die Kamera springt, der Übergang des Zielens gilt nicht mehr.
        rig.reset();
        lastSeated = seated;
      }
      // Die Kamera folgt in jedem Frame der vorhergesagten, geglätteten Position der Figur.
      const figure = active.getLocalRenderState(now);
      const local = mount ? { ...figure, x: mount.x, y: mount.y, z: mount.z } : figure;
      ownFeet = local;
      // Kacheln der Stadt um die Figur oder das Fahrzeug (Vorhersage braucht sie).
      cityTiles?.update(local.x, local.z, now);
      view.setEnv(active.envState, active.stats.lastSnapshotTick);
      // Punktetafel und Karte: Taste aus der Belegung halten (Standard Tab). Nur im Spiel, nie
      // bei offenem Menü oder offenen Einstellungen.
      const wantScoreboard = controls.state.scoreboard && !panel.open && !menu.visible;
      if (wantScoreboard !== scoreboard) {
        scoreboard = wantScoreboard;
        cityMap.setOpen(scoreboard);
      }
      // Ladezeit (perf:load): erster Snapshot, 3 × 3 Kacheln und Bezirk unter der Figur, Eingabe frei.
      playable.update({
        snapshot: active.stats.snapshotsReceived > 0 && self !== null,
        tiles: cityTiles?.readyAround(local.x, local.z, PLAYABLE_TILE_RING) ?? true,
        district: view.cityReady(local.x, local.z),
        input: !(panel.open || overlayVisible() || menu.visible),
      });

      // Nach der Extraction: Menü mit Countdown bis zum Wiedereinstieg (dieselbe Verbindung).
      if (status === PlayerStatus.Extracted) {
        const seconds = statusSeconds(self?.statusTicks ?? 0);
        if (!menu.visible) {
          if (document.pointerLockElement) {
            releasingForDowned = true;
            document.exitPointerLock();
          }
          menu.show({ kind: 'extracted', seconds });
        } else {
          menu.setMode({ kind: 'extracted', seconds });
        }
      } else if (menu.visible && menu.kind === 'extracted') {
        menu.hide();
      }

      // Kleidungswechsel: Endet die Aktivität ohne Restzeit, ist er durch (der Server nennt die
      // eigene Kleidung nicht im eigenen Zustand).
      const activityNow = self?.activity ?? Activity.None;
      if (lastActivity.activity === Activity.Outfit && activityNow !== Activity.Outfit) {
        if (lastActivity.left <= 2) outfits.finished();
        else outfits.cancelled();
      }
      lastActivity = { activity: activityNow, left: self?.activityLeft ?? 0 };

      // Versteck: Die Phase meldet der Server. Der Client stellt nur seine Kamera darauf ein.
      const phase = self?.hidePhase ?? HidePhase.None;
      if (phase === HidePhase.Hidden && self) shownSpot = self.hideSpot;
      if (phase !== shownPhase) {
        const spotDef = objects.hideSpots.get(shownSpot);
        if (phase === HidePhase.Hidden && spotDef) {
          // Hinein: Blick durch den Schlitz.
          controls.state.yaw = yawToRadians(spotDef.slit.yaw);
          controls.state.pitch = 0;
          audio.play(SoundKind.Hide, 0, 0.8);
        } else if (shownPhase === HidePhase.Hidden) {
          // Hinaus: Der Server stellt die Figur an den Ausgang, nennt aber keine Blickrichtung
          // (das Protokoll hat dafür kein Feld). Sie steht in den öffentlichen Level-Daten.
          if (spotDef) {
            controls.state.yaw = yawToRadians(spotDef.exitYaw);
            controls.state.pitch = START_PITCH;
          }
          rig.reset();
          audio.play(SoundKind.Hide, 0, 0.8);
        }
        shownPhase = phase;
      }
      const hiddenIn = phase === HidePhase.Hidden ? objects.hideSpots.get(shownSpot) : undefined;
      controls.state.hidden = phase === HidePhase.Hidden;
      if (hiddenIn) {
        const clamped = clampToSlit(controls.state.yaw, controls.state.pitch, hiddenIn.slit);
        controls.state.yaw = clamped.yaw;
        controls.state.pitch = clamped.pitch;
      }

      // Dieselben gerundeten Winkel wie im Eingabe-Frame: Damit rechnet auch der Server.
      const yaw = quantizeYaw(controls.yaw);
      const pitch = quantizePitch(controls.pitch);
      const aiming = alive && !hiddenIn && controls.state.aiming;
      // Die Kamera bekommt den Rückstoß dazu, wie beim Schuss auf dem Server. So zeigt das
      // Fadenkreuz dorthin, wohin der nächste Schuss geht.
      const aim = combat.view(active, yaw, pitch);
      let camera: CameraPose;
      let viewPitch = pitchToRadians(aim.pitch);
      if (hiddenIn) {
        // Im Versteck sieht man nur vom Schlitz aus. Von dort rechnet auch der Server die Sicht.
        const [x, y, z] = hiddenIn.slit.origin;
        camera = { x, y, z, pivotDistance: 0 };
      } else if (mount) {
        // Verfolgerkamera wie im Server (sim/camera.ts): yaw aus der Eingabe, Wände schieben sie vor.
        const chase = chaseCameraPose(world, mount, aim.yaw);
        camera = chase;
        viewPitch = chase.pitch;
      } else {
        camera = rig.update(world, local, aim.yaw, aim.pitch, aiming && !seated, elapsed);
      }
      pose = camera;
      selfVisible = seated || (!hiddenIn && camera.pivotDistance >= HIDE_SELF_DISTANCE);
      cameraYaw = aim.yaw;
      listener = camera;
      // Dauergeräusche der Fahrzeuge im Snapshot: Für sie schickt der Server kein Sound-Ereignis
      // (8.2), der Ton entsteht hier aus Lage, Tempo und Sirenen-Bit wie die Schritte aus der
      // Bewegung. NPC-Verkehr bleibt still, wie beim Server.
      const earYaw = yawToRadians(aim.yaw);
      for (const vehicle of remoteVehicles) {
        const key = `v${vehicle.id}`;
        if (unpackVehicleLook(vehicle.look).siren) {
          const heard = positionalSound(camera, earYaw, vehicle, AUDIBLE.siren);
          if (heard.gain > 0) audio.seen(key, SoundKind.Siren, heard.pan, heard.gain, now);
        }
        if (vehicle.tier < NPC_MIN_TIER && Math.abs(vehicle.speed) >= ENGINE_MIN_SPEED) {
          const heard = positionalSound(camera, earYaw, vehicle, AUDIBLE.engine);
          if (heard.gain > 0) audio.seen(key, SoundKind.Engine, heard.pan, heard.gain, now);
        }
      }
      if (ownVehicle) {
        // Am eigenen Steuer läuft der Motor immer, lauter mit dem Tempo.
        const load = Math.min(1, Math.abs(ownVehicle.speed) / 30);
        audio.seen('own', SoundKind.Engine, 0, 0.4 + 0.6 * load, now);
        if (seated && (seat.flags & SeatFlag.Siren) !== 0) {
          audio.seen('own', SoundKind.Siren, 0, 0.8, now);
        }
      }
      const remotes = active.getRemoteEntities(now);
      lastRemotes = remotes;
      const records = active.getObjects();

      // Ziel für "interagieren": nur Dinge, die der Server diesem Client gemeldet hat.
      let found: Target | null = null;
      let described: InteractHint | null = null;
      if (alive && phase === HidePhase.None && !seated) {
        objects.collect(local, records, nearby);
        // Seit M5: Fahrzeuge an ihrer nächsten Tür (2 m, wie der Server prüft).
        const vehicleLooks = new Map<number, number>();
        for (const vehicle of vehicles) {
          const door = nearestDoor(vehicle, local, INTERACT.range);
          if (!door) continue;
          vehicleLooks.set(vehicle.id, vehicle.look);
          nearby.push({ id: vehicle.id, kind: 'vehicle', point: door });
        }
        found = findTarget(
          world,
          camera,
          viewDirection(aim.yaw, aim.pitch),
          local,
          [...cuffableFigures(side, self, remotes), ...pickpocketFigures(side, self, remotes)],
          nearby,
        );
        if (found) {
          described = describeTarget(found, {
            objects,
            records,
            remotes,
            nameOf: (id) => active.getName(id),
            side,
            gear: { charges: self?.charges ?? 0, prybar },
            vehicleLooks,
          });
        }
      }
      target = found && described ? found.id : 0;
      shownHint = described;

      // Garage und eigener Nagelgurt (M5): Der Druck auf "interagieren" schickt die Aktion. Ob
      // sie wirkt (Seite, Freischaltung, Stellplatz, Abklingzeit), entscheidet der Server.
      const pressed = controls.state.interactHeld && !wasInteractHeld;
      if (pressed && isGarageId(target)) {
        const model =
          side === 'police'
            ? POLICE_GARAGE_MODEL
            : (CREW_GARAGE_MODELS[garageModel % CREW_GARAGE_MODELS.length] ?? 1);
        active.callVehicle(target, model);
      } else if (pressed && isSpikeId(target) && side === 'police') {
        active.sendAction(ActionKind.SpikeStrip, 1);
      }

      // Extraction: In der Zone eines gemeldeten Punkts startet "interagieren" ohne Ziel sie.
      extractAt = alive && phase === HidePhase.None ? extractCandidate(self, local) : null;
      const interactHeld = controls.state.interactHeld;
      if (interactHeld && !wasInteractHeld && target === 0 && extractAt && !seated) startExtract();
      wasInteractHeld = interactHeld;

      clock.update(self, records, now);
      const activity = clock.view(now);
      shownProgress = activity?.progress ?? null;
      hadTeam ||= active.getTeamMarkers().size > 0 || remotes.some((e) => isTeamSlot(e.id));
      const fight = combat.frame({
        nowMs: now,
        client: active,
        feet: local,
        yaw,
        pitch,
        aiming,
        remotes,
        shakeAllowed: settings.current.screenShake,
        activity,
        hasTeam: hadTeam,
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

      // Eigener Tür-Ton: Die Tür, auf die gerade gedrückt wurde, hat geschaltet.
      if (pressedDoor) {
        const openNow = doorOpen(pressedDoor.id);
        if (openNow !== undefined && openNow !== pressedDoor.wasOpen) {
          audio.play(SoundKind.Door, 0, 0.9);
          pressedDoor = null;
        } else if (now > pressedDoor.untilMs) {
          pressedDoor = null;
        }
      }

      // Schritte der Figuren, die dieser Client sieht, und die eigenen. Für sie schickt der
      // Server kein Geräusch: Der Ton entsteht aus der Bewegung der Entität.
      moving.length = 0;
      if (alive && phase === HidePhase.None && !seated) {
        moving.push({
          id: ID_SELF,
          x: local.x,
          y: local.y,
          z: local.z,
          grounded: (local.flags & StateFlag.Grounded) !== 0,
        });
      }
      for (const entity of remotes) {
        // Insassen machen keine Schritte: Ihr Fußpunkt steht still, bis sie aussteigen.
        if (entity.status !== PlayerStatus.Alive || entity.activity === Activity.InVehicle)
          continue;
        moving.push({
          id: entity.id,
          x: entity.x,
          y: entity.y,
          z: entity.z,
          grounded: (entity.flags & EntityFlag.Grounded) !== 0,
        });
      }
      const viewYaw = yawToRadians(aim.yaw);
      for (const step of steps.update(moving, elapsed)) {
        const audible = step.sprint ? AUDIBLE.stepSprint : AUDIBLE.stepWalk;
        const heard =
          step.id === ID_SELF
            ? { pan: 0, gain: 0.5 }
            : positionalSound(camera, viewYaw, step, audible);
        audio.play(SoundKind.Step, heard.pan, heard.gain * (step.sprint ? 1 : 0.6));
      }

      const ownWeapon = side ? weaponInSlot(side, self?.slot ?? controls.state.slot) : undefined;
      const worldView: WorldObjectsView = {
        doorClosed: (id) => world.isOccluderActive(id),
        records,
        recentlyFired: (id) => now - (firedAt.get(id) ?? -Infinity) < MUZZLE_LIT_MS,
        nowMs: now,
        zones: extractMarks(self?.extract),
      };
      view.update(
        {
          x: local.x,
          y: local.y,
          z: local.z,
          yaw: controls.yaw,
          pitch: controls.pitch,
          status,
          faction,
          weapon: ownWeapon?.id ?? 0,
          activity: self?.activity ?? Activity.None,
          grounded: (local.flags & StateFlag.Grounded) !== 0,
          visible: selfVisible,
        },
        {
          x: camera.x + fight.shake.x,
          y: camera.y + fight.shake.y,
          z: camera.z,
          yaw: viewYaw,
          pitch: viewPitch,
          roll: fight.shake.roll,
        },
        remotes,
        active,
        worldView,
        {
          vehicles,
          localSeat: seated ? { vehicle: seat.vehicle, seat: seat.seat } : null,
          nowMs: now,
        },
      );

      // Liste des Inhalts: nur für Container und Delikt-Ziele, die dieser Spieler selbst
      // geöffnet hat (den Inhalt schickt der Server nur dann).
      let listed = 0;
      if (alive && phase === HidePhase.None) {
        if (
          (found?.kind === 'container' || found?.kind === 'crimeTarget') &&
          active.getContents(found.id)
        ) {
          listed = found.id;
        } else if (
          opened &&
          now < opened.untilMs &&
          Math.hypot(local.x - opened.x, local.y - opened.y, local.z - opened.z) <=
            CONTAINER_LIST_RANGE
        ) {
          listed = opened.id;
        }
      }
      const listedRecord = listed === 0 ? undefined : records.get(listed);
      listedItems = listed === 0 ? undefined : active.getContents(listed);
      if (pendingTake && (now > pendingTake.untilMs || listedItems?.[pendingTake.slot] === 0)) {
        pendingTake = null;
      }
      const listState = {
        canTake: side === 'crew' && alive && phase === HidePhase.None,
        pendingSlot: pendingTake?.object === listed ? pendingTake.slot : null,
      };
      listedObject = 0;
      if (listedRecord?.kind === ObjectKind.Container && listedItems) {
        const type = listedRecord.containerType;
        const kind = Object.hasOwn(CONTAINER_KINDS, type) ? CONTAINER_KINDS[type] : undefined;
        containerList.show(listed, msg(kind?.nameKey ?? 'container.crate'), listedItems, listState);
        listedObject = listed;
      } else if (listedRecord?.kind === ObjectKind.CrimeTarget && listedItems) {
        const type = listedRecord.targetType;
        const def = Object.hasOwn(CRIME_TARGET_TYPES, type) ? CRIME_TARGET_TYPES[type] : undefined;
        containerList.show(
          listed,
          msg(def?.nameKey ?? 'crime.targetKiosk'),
          listedItems,
          listState,
        );
        listedObject = listed;
      } else {
        containerList.hide();
      }

      // Tasten des Crime-Loops: Q nimmt das nächste Stück der offenen Liste, G legt ab, T wechselt
      // die Kleidung. Alles nur Wünsche an den Server.
      // Seit M5 je nach Lage: Q schaltet am Steuer eines Dienstwagens die Sirene und wählt vor
      // einer Crew-Garage das Modell. T fordert als Polizist im Wagen eine Sperre an und legt zu
      // Fuß einen Nagelgurt.
      const driving = seated && seat.seat === 0;
      const sirenOn = seated && (seat.flags & SeatFlag.Siren) !== 0;
      const site = self?.police.sites.length
        ? nearestSite(self.police.sites, local.x, local.z)
        : null;
      for (const request of loopRequests) {
        if (request === 'take') {
          if (side === 'police' && driving) {
            active.setSiren(!sirenOn);
            continue;
          }
          if (side === 'crew' && isGarageId(target)) {
            garageModel = (garageModel + 1) % CREW_GARAGE_MODELS.length;
            continue;
          }
          const slot = takeableSlots(listedItems)[0];
          if (listedObject !== 0 && slot !== undefined && listState.canTake) {
            requestTake(listedObject, slot);
          }
        } else if (request === 'dropLoot') {
          requestDrop();
        } else if (side === 'police') {
          if (driving && site) active.requestRoadblock(site.site.id);
          else if (!seated) active.laySpikeStrip();
        } else if (!seated) {
          requestOutfit();
        }
      }

      // Teammitglieder: als Marker, wenn sie nicht ohnehin mit Namensschild im Bild stehen.
      const viewCamera: ViewCamera = {
        x: camera.x,
        y: camera.y,
        z: camera.z,
        yaw: viewYaw,
        pitch: pitchToRadians(aim.pitch),
      };
      const width = view.engine.getRenderWidth();
      const height = view.engine.getRenderHeight();
      const aspect = height > 0 ? width / height : 1;
      const team: TeamMark[] = [];
      const mark = (slot: number, x: number, y: number, z: number, state: PlayerStatus) => {
        const place = placeMarker(viewCamera, view.fovY, aspect, {
          x,
          y: y + TEAM_MARKER_HEIGHT,
          z,
        });
        return {
          slot,
          name: active.getName(slot),
          place,
          meters: Math.hypot(x - local.x, y - local.y, z - local.z),
          status: state,
        };
      };
      if (hadTeam) {
        for (const entity of remotes) {
          if (!isTeamSlot(entity.id)) continue;
          const entry = mark(entity.id, entity.x, entity.y, entity.z, entity.status);
          if (!entry.place.inside) team.push(entry);
        }
        for (const marker of active.getTeamMarkers().values()) {
          team.push(
            mark(
              marker.slot,
              dequantizeMarker(marker.x),
              dequantizeMarker(marker.y),
              dequantizeMarker(marker.z),
              marker.status,
            ),
          );
        }
      }
      senseFrame = {
        cameraYaw: aim.yaw,
        sounds: sounds.visible(now),
        team,
        hidden: hiddenIn !== undefined && alive,
      };

      const keyCode = settings.current.bindings.interact[0];
      const keyLabel = touch.visible || keyCode === undefined ? null : codeLabel(keyCode);
      const leaving = phase === HidePhase.Hidden && alive;
      // Läuft schon eine Interaktion, stehen an derselben Stelle Ring und Restzeit.
      const idle = activity === null;
      frame = {
        self,
        side,
        selectedSlot: controls.state.slot,
        targetName: described && idle ? described.name : null,
        hint: leaving
          ? { key: keyLabel, action: LEAVE_HINT }
          : described && idle
            ? { key: keyLabel, action: described.action }
            : null,
        hidden: hiddenIn !== undefined,
        blocked: fight.blocked,
        fovY: view.fovY,
        viewportHeight: window.innerHeight,
      };
      if (seated && alive) {
        // Im Fahrzeug heißt "interagieren" aussteigen (ohne Ziel, der Server prüft den Ausstieg).
        frame.hint = { key: keyLabel, action: EXIT_HINT };
        frame.targetName = null;
      } else if (isGarageId(target) && side === 'crew' && idle) {
        const name = modelName(CREW_GARAGE_MODELS[garageModel % CREW_GARAGE_MODELS.length] ?? 1);
        if (name) frame.targetName = msg(name);
      }
      touchInteract = {
        icon: seated ? 'car' : leaving ? 'leave' : (described?.icon ?? 'interact'),
        label: seated ? EXIT_HINT : leaving ? LEAVE_HINT : TOUCH_USE,
        available: seated || leaving || described !== null,
        progress: activity && activity.activity !== Activity.LeaveHide ? activity.progress : null,
      };

      // Anzeigen der Stadt: Fahrzeug, Polizei-Werkzeuge, Tageszeit, Hinweise.
      const sky = view.skyNow;
      const daytime = clockOf(sky.dayPhase);
      const police: PoliceHud | null =
        side === 'police' && self && alive
          ? {
              strips: self.police.strips,
              stripSeconds: cooldownSeconds(self.police.stripCd),
              blockSeconds: cooldownSeconds(self.police.blockCd),
              site: site?.site.id ?? null,
              block: self.police.block !== 0,
              driving,
            }
          : null;
      const bindingLabel = (code: string | undefined): string | null => {
        if (touch.visible || code === undefined) return null;
        const label = codeLabel(code);
        return typeof label === 'string' ? label : tm(label);
      };
      cityFrame = {
        drive:
          seated && self
            ? driveHud(seat, driving ? self.drive : null, ownVehicle?.speed ?? 0)
            : null,
        police,
        tile: cityTiles?.notice ?? 'none',
        reduced: quality.reduced,
        sky: {
          daytime: daytimeKey(sky.dayPhase),
          hours: daytime.hours,
          minutes: daytime.minutes,
          weather: weatherKey(active.envState?.weather ?? 0),
          night: sky.lights,
        },
        keys: {
          handbrake: bindingLabel(settings.current.bindings.jump[0]),
          siren: bindingLabel(settings.current.bindings.take[0]),
          tool: bindingLabel(settings.current.bindings.outfit[0]),
        },
      };
      // Touch (M5): im Fahrzeug Handbremse statt Sprung, Polizei-Knöpfe nur wenn möglich.
      touch.setDriving(seated);
      const tools = new Set<TouchTool>();
      if (police && driving) {
        tools.add('siren');
        if (police.site !== null && police.blockSeconds === 0 && !police.block) {
          tools.add('roadblock');
        }
      } else if (police && !seated && police.strips > 0 && police.stripSeconds === 0) {
        tools.add('spike');
      }
      touch.setTools(tools, (tool) => {
        if (tool === 'siren') active.setSiren(!sirenOn);
        else if (tool === 'roadblock' && site) active.requestRoadblock(site.site.id);
        else if (tool === 'spike') active.laySpikeStrip();
      });
      cityMap.update(
        {
          self: { x: local.x, z: local.z, yaw: yawToRadians(aim.yaw) },
          team: remotes.filter((entity) => isTeamSlot(entity.id)),
          extract: extractMarks(self?.extract),
          incident: incidents.view(now),
          sites: driving ? (self?.police.sites ?? []) : [],
        },
        now,
      );

      const dropCode = settings.current.bindings.dropLoot[0];
      const teamNames: string[] = ownName ? [ownName] : [];
      for (const slot of active.getTeamMarkers().keys()) {
        const name = active.getName(slot);
        if (name && !teamNames.includes(name)) teamNames.push(name);
      }
      for (const entity of remotes) {
        if (!isTeamSlot(entity.id)) continue;
        const name = active.getName(entity.id);
        if (name && !teamNames.includes(name)) teamNames.push(name);
      }
      loopFrame = {
        nowMs: now,
        round: active.round,
        ticksLeft: active.roundTicksLeft,
        self,
        side,
        feet: local,
        camera: viewCamera,
        fovY: view.fovY,
        aspect,
        extractAt: idle ? extractAt : null,
        canDrop: canDropLoot(self),
        keys: {
          interact: keyLabel,
          drop: touch.visible || dropCode === undefined ? null : codeLabel(dropCode),
        },
        scoreboard,
        team: teamNames,
        incident: incidents.view(now),
        touch: touch.visible,
      };
    } else {
      pose = null;
      target = 0;
      selfVisible = false;
      shownHint = null;
      shownProgress = null;
      lastRemotes = [];
      lastVehicles = [];
      scoreboard = false;
      cityMap.setOpen(false);
      touch.setDriving(false);
      touch.setTools(new Set(), () => undefined);
      view.update(null, null, [], null, null);
      combat.idle();
      containerList.hide();
      extractAt = null;
      wasInteractHeld = false;
    }
    loopHud.update(loopFrame);
    sense.update(senseFrame);
    cityHud.update(cityFrame);
    touch.setInteract(touchInteract);
    view.effects.update(now);
    audio.update(now);
    // Auf dem Bildschirm für K. o. und Zelle braucht es die Maus für den Knopf, nicht im Spiel.
    const downed = shownStatus === PlayerStatus.Dead || shownStatus === PlayerStatus.Jailed;
    const showHint =
      active?.status === 'playing' &&
      !controls.pointerLocked &&
      !touch.visible &&
      !panel.open &&
      !menu.visible &&
      !downed;
    if (hint.hidden === showHint) hint.hidden = !showHint;
    touch.render();
    view.render();
    hud.update(now, frame);
    debug.update(now, readStats);

    // Leistung (M5): Zählwerk für Einstellungen und Messlauf.
    const counters = view.counters();
    if (perfRun) {
      perfRun.frame(elapsed, counters, heapMb());
      if (perfRun.done) {
        // Ergebnisbild in den Einstellungen. Gesendet wird erst auf Klick (M5.md 6).
        panel.showPerfResult(perfRun.report(quality.thermalMax));
        perfRun = null;
        loopHud.notice([msg('perf.done')], now, 'info');
      }
    }
    if (panel.open && now - lastPerfShowMs >= 250) {
      lastPerfShowMs = now;
      panel.showPerf({
        fps: frameStats.fps,
        frameMs: frameStats.frameMs,
        drawCalls: counters.drawCalls,
        triangles: counters.triangles,
        thermal: quality.thermalMax,
        run: perfRun?.progress ?? null,
      });
    }
    if (!hardwareChecked && frameStats.size >= 120) {
      // Ohne Beschleunigung ein klarer Hinweis: dieselbe Meldung wie beim Herunterschalten.
      hardwareChecked = true;
      if (frameStats.fps < HARDWARE_HINT_FPS) loopHud.notice([msg('quality.reduced')], now, 'info');
    }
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
      getSense: () => ({
        ...sense.visible,
        hint: shownHint ? tm(shownHint.action) : null,
        progress: shownProgress,
        hidden: shownPhase === HidePhase.Hidden,
        sneaking: controls.state.sneak || touch.state.sneaking,
        container: containerList.lines,
        tones: { ...audio.counts },
        ...view.counts,
      }),
      getLoop: () => ({ ...loopHud.visible, menu: menu.debug }),
      take: (slot) => requestTake(containerList.objectId, slot),
      dropLoot: requestDrop,
      extract: (point) => client?.extract(point) ?? null,
      changeOutfit: requestOutfit,
      play: (side) => play(side),
      reenter,
      sellAll: () => menu.sellAll(),
      getCity: () => {
        const counters = view.counters();
        return {
          ...cityHud.visible,
          map: cityMap.visible,
          quality: quality.profile.name,
          seated: controls.state.seated,
          vehicles: lastVehicles.length,
          tilesLoaded: cityTiles?.loaded ?? 0,
          tileMisses: client?.vehicleStats.tileMisses ?? 0,
          drawCalls: counters.drawCalls,
          triangles: counters.triangles,
          fullFigures: counters.fullFigures,
          crowd: counters.crowd,
          rainDrops: counters.rainDrops,
        };
      },
    };
  }

  // Anmeldung, dann das Menü mit der Seitenwahl. Die Wahl geht mit /api/join ins Ticket. Das
  // Gelände ist dahinter schon zu sehen. "?side=" in Entwicklungs-Builds startet sofort.
  const start = async (): Promise<void> => {
    showStatus(msg('ui.loggingIn'));
    try {
      api.setSession(await freshSession());
    } catch (error) {
      const message = error instanceof UserError ? error.text : msg('error.connectFailed');
      showError(message, () => void start());
      return;
    }
    const devSide = devSideFromUrl();
    if (devSide) {
      await play(devSide);
      return;
    }
    hideOverlay();
    menu.show({ kind: 'lobby', lines: [] });
  };
  await start();
}

void boot();
