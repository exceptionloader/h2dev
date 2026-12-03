import {
  EventQueue,
  type GameClient,
  type InputSample,
  type RemoteEntity,
} from '@heatrush/client-core';
import {
  ActionKind,
  Activity,
  Button,
  EventType,
  FeedKind,
  HidePhase,
  ID_SELF,
  PlayerStatus,
  ShotImpact,
  type ActionCode,
  type ContentsEvent,
  type ServerEvent,
  type ShotEvent,
  type SoundEvent,
} from '@heatrush/protocol';
import { applyAngles, recoilOffset, type SimWorld, type Vec3, type WeaponDef } from '@heatrush/sim';
import { traceAim } from './aim-check';
import type { CombatHud, CombatHudFrame } from './combat-hud';
import {
  HoldTracker,
  SURRENDER_HOLD_TICKS,
  Shake,
  ShotPredictor,
  actionErrorKey,
  ammoWarning,
  downedScreen,
  feedMessage,
  hitMarkerKind,
  shotSegment,
  surrenderHint,
  type ServerView,
  type SurrenderHint,
} from './combat-model';
import type { CombatEffects } from './effects';
import { sideOf } from './hud-model';
import { msg, tm } from './i18n';
import { outfitName, type ActivityView } from './interact-model';

/** Stärke des Wackelns beim eigenen Schuss: der erste Kick der Waffe, auf 0..1 gebracht. */
const SHOT_SHAKE_PER_UNIT = 1 / 1000;
const DAMAGE_SHAKE = 0.6;
/**
 * So lange merkt sich der Client das Aussehen einer Figur, die er nicht mehr bekommt. Länger
 * gilt ein Handle ohnehin nicht weiter (Entwurf M3, 2.1: 5 Sekunden).
 */
const LOOK_MEMORY_MS = 3000;

interface PendingShot {
  weapon: WeaponDef;
  burst: number;
  yaw: number;
  pitch: number;
  aiming: boolean;
}

export interface CombatFrameInput {
  nowMs: number;
  client: GameClient;
  /** Geglättete Fußposition der eigenen Figur. */
  feet: Vec3;
  /** Blickrichtung aus der Eingabe, Protokoll-Einheiten, ohne Rückstoß. */
  yaw: number;
  pitch: number;
  aiming: boolean;
  remotes: readonly RemoteEntity[];
  /** Darf der Bildschirm wackeln (Einstellung)? */
  shakeAllowed: boolean;
  /** Eigene Interaktion mit Fortschritt, wie der Server sie meldet. null ohne. */
  activity: ActivityView | null;
  /** Ob der Spieler Teammitglieder hat (für den Text auf dem Bildschirm für K. o. und Zelle). */
  hasTeam: boolean;
}

/**
 * Ereignisse, die nicht zum Kampf gehören, gehen an den Rest des Clients weiter: Geräusche an
 * Ring und Ton, der Inhalt eines Containers an die Liste, fremde Schüsse an den Ton.
 */
export interface WorldEventSink {
  sound(event: SoundEvent, nowMs: number): void;
  contents(event: ContentsEvent, nowMs: number): void;
  /** Schuss einer anderen Figur, die dieser Client sieht (Mündung aus dem Ereignis). */
  otherShot(event: ShotEvent, nowMs: number): void;
  /** Eigener Schuss (vorhergesagt) im Tick `tick` mit dieser Waffe. */
  ownShot(tick: number, weapon: WeaponDef): void;
  /** Treffer an der eigenen Figur. */
  damaged(): void;
  /** Abzug bei leerem Magazin (vorhergesagt, einmal pro Tastendruck). */
  dryFire(): void;
}

export interface CombatView {
  /** Blickrichtung der Kamera mit Rückstoß, Protokoll-Einheiten. */
  yaw: number;
  pitch: number;
}

export interface CombatFrameResult {
  /** Schussbahn von der Mündung zum Zielpunkt blockiert. */
  blocked: boolean;
  /** Bildschirmwackeln für diesen Frame (0, wenn abgeschaltet). */
  shake: { roll: number; x: number; y: number };
}

/** Zähler und Zustand für die Entwickler-Schnittstelle (Browser-Test). */
export interface CombatStats {
  ownShots: number;
  dryFires: number;
  burst: number;
  blocked: boolean;
  events: number;
  respawnRequests: number;
  actionErrors: number;
}

/**
 * Verbindet Eingabe, Server-Ereignisse und Anzeige im Kampf. Hier wird nichts entschieden: Der
 * Client sendet nur Eingaben und den Wunsch "Respawn". Treffer, Schaden, Munition und Status
 * kommen vom Server. Vorhergesagt werden nur der Rückstoß-Kick und die eigene Schuss-Spur.
 */
export class CombatController {
  /** Passt als onEvent in die GameClientOptions. */
  readonly events = new EventQueue();
  private readonly predictor = new ShotPredictor();
  private readonly surrender = new HoldTracker(SURRENDER_HOLD_TICKS);
  private readonly shake = new Shake();
  private surrenderState: SurrenderHint = 'none';
  private pendingShots: PendingShot[] = [];
  private pendingClicks = 0;
  private remotes: readonly RemoteEntity[] = [];
  /** Aussehen der zuletzt gesehenen Figuren: Eine Meldung nennt auch, wer gerade verschwand. */
  private readonly looks = new Map<number, { look: number; seenMs: number }>();
  private lastStatus: PlayerStatus | null = null;
  private lastBlocked = false;
  private lastBurst = 0;

  readonly stats: CombatStats = {
    ownShots: 0,
    dryFires: 0,
    burst: 0,
    blocked: false,
    events: 0,
    respawnRequests: 0,
    actionErrors: 0,
  };

  constructor(
    private readonly world: SimWorld,
    private readonly hud: CombatHud,
    private readonly effects: CombatEffects,
    private readonly sink: WorldEventSink,
  ) {}

  /** Neue Verbindung: Vorhersage, Anzeige und Effekte beginnen leer. */
  reset(): void {
    this.predictor.reset();
    this.surrender.reset();
    this.shake.reset();
    this.events.clear();
    this.pendingShots = [];
    this.pendingClicks = 0;
    this.lastStatus = null;
    this.looks.clear();
    this.hud.reset();
    this.effects.clear();
  }

  private serverView(client: GameClient): ServerView {
    return {
      self: client.self,
      selfTick: client.stats.lastSnapshotTick,
      side: sideOf(client.faction),
    };
  }

  /**
   * Einmal pro Eingabe-Tick mit genau der Eingabe, die an den Server geht. Merkt sich, was im
   * nächsten Frame zu zeigen ist (Spur, Klick) und zählt das Halten von Ergeben. Handschellen
   * und alle anderen Interaktionen zählt der Server, ihr Fortschritt steht im Snapshot.
   */
  onTick(tick: number, sample: InputSample, client: GameClient): void {
    const view = this.serverView(client);
    // Im Versteck und beim Verlassen fällt kein Schuss (der Server lässt dort nichts wirken):
    // Dann gibt es auch keine vorhergesagte Spur.
    const hidden = (view.self?.hidePhase ?? HidePhase.None) !== HidePhase.None;
    const buttons = hidden ? sample.buttons & ~Button.Fire : sample.buttons;
    const prediction = this.predictor.sample(tick, buttons, sample.slot, view);
    if (prediction.fired && prediction.weapon) {
      this.pendingShots.push({
        weapon: prediction.weapon,
        burst: prediction.burst,
        yaw: sample.yaw,
        pitch: sample.pitch,
        aiming: (sample.buttons & Button.Aim) !== 0,
      });
      this.stats.ownShots++;
      this.sink.ownShot(tick, prediction.weapon);
    }
    if (prediction.dryFire) {
      this.pendingClicks++;
      this.stats.dryFires++;
      this.sink.dryFire();
    }
    this.surrenderState = surrenderHint(sample.buttons, view.side, view.self);
    this.surrender.update(this.surrenderState === 'holding');
  }

  /** Blickrichtung der Kamera: Eingabe plus Rückstoß, genau wie der Server den Schuss rechnet. */
  view(client: GameClient, yaw: number, pitch: number): CombatView {
    const offset = this.predictor.aimOffset(this.serverView(client));
    this.lastBurst = offset.burst;
    return applyAngles(yaw, pitch, offset.yaw, offset.pitch);
  }

  /** Wunsch "Wiedereinstieg". Der Server prüft die Wartezeit selbst. */
  requestRespawn(client: GameClient | null): void {
    if (!client || !downedScreen(client.self)?.canRespawn) return;
    if (client.sendAction(ActionKind.Respawn) !== null) this.stats.respawnRequests++;
  }

  /** Antwort auf eine Aktion: Fehler bekommen einen Text, Erfolg zeigt der nächste Snapshot. */
  onActionResult(code: ActionCode, nowMs: number): void {
    const key = actionErrorKey(code);
    if (key === null) return;
    this.stats.actionErrors++;
    this.hud.showNotice(msg(key), nowMs);
  }

  /** Einmal pro Frame, nachdem die Kamera steht. */
  frame(input: CombatFrameInput): CombatFrameResult {
    const { nowMs, client } = input;
    this.remotes = input.remotes;
    for (const entity of input.remotes) {
      const known = this.looks.get(entity.id);
      if (known) {
        known.look = entity.look;
        known.seenMs = nowMs;
      } else {
        this.looks.set(entity.id, { look: entity.look, seenMs: nowMs });
      }
    }
    for (const [id, known] of this.looks) {
      if (nowMs - known.seenMs > LOOK_MEMORY_MS) this.looks.delete(id);
    }
    const view = this.serverView(client);
    const self = view.self;
    const status = self?.status ?? null;
    if (status !== this.lastStatus) {
      // Zurück im Leben (Respawn, Zelle vorbei): alte Vorhersagen und Marken vergessen.
      if (status === PlayerStatus.Alive && this.lastStatus !== null) {
        this.predictor.reset();
        this.surrender.reset();
      }
      this.lastStatus = status;
    }

    for (const shot of this.pendingShots) {
      const trace = traceAim(
        this.world,
        input.feet,
        shot.yaw,
        shot.pitch,
        recoilOffset(shot.weapon, shot.burst),
        shot.aiming,
        input.remotes,
        ID_SELF,
      );
      // Rein kosmetisch: Die Spur zeigt den Weg ohne die geheime Streuung.
      this.effects.tracer(trace.muzzle, trace.blockPoint ?? trace.aimPoint, 'own', nowMs);
      this.effects.flash(trace.muzzle, nowMs);
      if (input.shakeAllowed) {
        const kick = shot.weapon.recoilPattern[0]?.[1] ?? 0;
        this.shake.kick(kick * SHOT_SHAKE_PER_UNIT, nowMs);
      }
    }
    this.pendingShots = [];
    if (this.pendingClicks > 0) this.hud.click(nowMs);
    this.pendingClicks = 0;

    const events = this.events.drain();
    // Wer beteiligt ist, bekommt zu einem K. o. oder einer Verhaftung zwei Ereignisse: das für
    // Zeugen (mit Handle) und die Meldung mit Namen. Dann zählt nur die Meldung mit Namen.
    const named = new Set<string>();
    for (const { event, tick } of events) {
      if (event.type === EventType.Feed) named.add(`${tick}:${event.kind}`);
    }
    for (const { event, tick } of events) {
      this.stats.events++;
      const covered =
        (event.type === EventType.Died && named.has(`${tick}:${FeedKind.Knockout}`)) ||
        (event.type === EventType.Arrested && named.has(`${tick}:${FeedKind.Arrested}`));
      if (!covered) this.handleEvent(event, client, nowMs, input.shakeAllowed);
    }

    const offset = this.predictor.aimOffset(view);
    const alive = self?.status === PlayerStatus.Alive;
    // Im Versteck gibt es kein Fadenkreuz und nichts, was eine Schussbahn blockieren könnte.
    const hidden = (self?.hidePhase ?? HidePhase.None) === HidePhase.Hidden;
    let blocked = false;
    if (alive && !hidden && offset.weapon) {
      const trace = traceAim(
        this.world,
        input.feet,
        input.yaw,
        input.pitch,
        offset,
        input.aiming,
        input.remotes,
        ID_SELF,
      );
      blocked = trace.blocked;
    }
    this.lastBlocked = blocked;
    this.stats.blocked = blocked;
    this.stats.burst = this.lastBurst;

    const reload = this.predictor.reloadProgress(view);
    const camera = applyAngles(input.yaw, input.pitch, offset.yaw, offset.pitch);
    this.hud.update({
      nowMs,
      cameraYaw: camera.yaw,
      hold: this.holdOf(input.activity),
      surrenderNeedsHeat: this.surrenderState === 'needHeat',
      ammo: ammoWarning(offset.weapon, self, reload !== null),
      reload: alive ? reload : null,
      downed: downedScreen(self),
      hasTeam: input.hasTeam,
    });
    return {
      blocked,
      shake: input.shakeAllowed ? this.shake.offset(nowMs) : { roll: 0, x: 0, y: 0 },
    };
  }

  /** Ring um das Fadenkreuz: die Interaktion, die der Server meldet, sonst das Ergeben. */
  private holdOf(activity: ActivityView | null): CombatHudFrame['hold'] {
    if (activity !== null) {
      const { progress, seconds } = activity;
      if (activity.activity === Activity.Cuff) return { kind: 'cuff', progress, seconds };
      if (activity.activity === Activity.LeaveHide) return { kind: 'leave', progress, seconds };
      if (activity.activity === Activity.Open) return { kind: 'open', progress, seconds };
    }
    if (this.surrender.progress > 0) {
      return { kind: 'surrender', progress: this.surrender.progress, seconds: 0 };
    }
    return null;
  }

  /** Nicht im Spiel: Anzeigen ausblenden. */
  idle(): void {
    this.hud.update(null);
  }

  get blocked(): boolean {
    return this.lastBlocked;
  }

  private handleEvent(
    event: ServerEvent,
    client: GameClient,
    nowMs: number,
    shakeAllowed: boolean,
  ): void {
    // In Ereignissen steht die eigene Figur als ID_SELF. Alle anderen IDs sind Handles oder
    // Team-Plätze dieses Clients, nie die Shard-ID aus dem Welcome.
    const selfId = ID_SELF;
    switch (event.type) {
      case EventType.Shot: {
        const segment = shotSegment(event);
        if (!segment) return;
        if (event.shooter !== selfId) {
          this.effects.tracer(segment.from, segment.to, 'other', nowMs);
          this.effects.flash(segment.from, nowMs);
          this.sink.otherShot(event, nowMs);
        }
        // Für den eigenen Schuss ist der Endpunkt der echte Einschlag des Servers.
        if (event.impact !== ShotImpact.None) {
          this.effects.impact(segment.to, event.impact === ShotImpact.Character, nowMs);
        }
        return;
      }
      case EventType.HitConfirm:
        this.hud.hitMarker(hitMarkerKind(event.zone, event.lethal), nowMs);
        return;
      case EventType.Damage:
        this.hud.damage(event.fromYaw, event.amount, nowMs);
        if (shakeAllowed) this.shake.kick(DAMAGE_SHAKE, nowMs);
        this.sink.damaged();
        return;
      case EventType.Sound:
        this.sink.sound(event, nowMs);
        return;
      case EventType.Contents:
        this.sink.contents(event, nowMs);
        return;
      default: {
        const line = feedMessage(event, selfId, (id) => this.nameOf(client, id));
        if (line) this.hud.feedLine(line, nowMs);
      }
    }
  }

  /**
   * Name für eine Meldung: Teammitglieder haben ihren Spielnamen. Fremde haben auf der Leitung
   * keinen, für sie steht da, was man sieht (ihre Kleidung).
   */
  private nameOf(client: GameClient, id: number): string | undefined {
    const name = client.getName(id);
    if (name !== undefined) return name;
    const known = this.looks.get(id);
    return known ? tm(outfitName(known.look)) : undefined;
  }
}
