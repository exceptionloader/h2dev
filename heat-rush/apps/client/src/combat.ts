import {
  EventQueue,
  type GameClient,
  type InputSample,
  type RemoteEntity,
} from '@heatrush/client-core';
import {
  ActionKind,
  Button,
  EventType,
  PlayerStatus,
  ShotImpact,
  type ActionCode,
  type ServerEvent,
} from '@heatrush/protocol';
import { applyAngles, recoilOffset, type SimWorld, type Vec3, type WeaponDef } from '@heatrush/sim';
import { traceAim } from './aim-check';
import type { CombatHud } from './combat-hud';
import {
  CUFF_HOLD_TICKS,
  HoldTracker,
  SURRENDER_HOLD_TICKS,
  Shake,
  ShotPredictor,
  actionErrorKey,
  ammoWarning,
  cuffTarget,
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
import { msg } from './i18n';

/** Stärke des Wackelns beim eigenen Schuss: der erste Kick der Waffe, auf 0..1 gebracht. */
const SHOT_SHAKE_PER_UNIT = 1 / 1000;
const DAMAGE_SHAKE = 0.6;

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
  private readonly cuff = new HoldTracker(CUFF_HOLD_TICKS);
  private readonly shake = new Shake();
  private surrenderState: SurrenderHint = 'none';
  private pendingShots: PendingShot[] = [];
  private pendingClicks = 0;
  private remotes: readonly RemoteEntity[] = [];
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
  ) {}

  /** Neue Verbindung: Vorhersage, Anzeige und Effekte beginnen leer. */
  reset(): void {
    this.predictor.reset();
    this.surrender.reset();
    this.cuff.reset();
    this.shake.reset();
    this.events.clear();
    this.pendingShots = [];
    this.pendingClicks = 0;
    this.lastStatus = null;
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
   * nächsten Frame zu zeigen ist (Spur, Klick) und zählt das Halten von Ergeben und Handschellen.
   */
  onTick(tick: number, sample: InputSample, client: GameClient): void {
    const view = this.serverView(client);
    const prediction = this.predictor.sample(tick, sample.buttons, sample.slot, view);
    if (prediction.fired && prediction.weapon) {
      this.pendingShots.push({
        weapon: prediction.weapon,
        burst: prediction.burst,
        yaw: sample.yaw,
        pitch: sample.pitch,
        aiming: (sample.buttons & Button.Aim) !== 0,
      });
      this.stats.ownShots++;
    }
    if (prediction.dryFire) {
      this.pendingClicks++;
      this.stats.dryFires++;
    }
    this.surrenderState = surrenderHint(sample.buttons, view.side, view.self);
    this.surrender.update(this.surrenderState === 'holding');
    const target =
      sample.target === 0 ? undefined : this.remotes.find((entity) => entity.id === sample.target);
    const cuffing = cuffTarget(sample.buttons, view.side, view.self, target);
    this.cuff.update(cuffing !== 0, cuffing);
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
    const view = this.serverView(client);
    const self = view.self;
    const status = self?.status ?? null;
    if (status !== this.lastStatus) {
      // Zurück im Leben (Respawn, Zelle vorbei): alte Vorhersagen und Marken vergessen.
      if (status === PlayerStatus.Alive && this.lastStatus !== null) {
        this.predictor.reset();
        this.surrender.reset();
        this.cuff.reset();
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
        client.playerId,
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

    for (const { event } of this.events.drain()) {
      this.stats.events++;
      this.handleEvent(event, client, nowMs, input.shakeAllowed);
    }

    const offset = this.predictor.aimOffset(view);
    const alive = self?.status === PlayerStatus.Alive;
    let blocked = false;
    if (alive && offset.weapon) {
      const trace = traceAim(
        this.world,
        input.feet,
        input.yaw,
        input.pitch,
        offset,
        input.aiming,
        input.remotes,
        client.playerId,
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
      hold:
        this.cuff.progress > 0
          ? { kind: 'cuff', progress: this.cuff.progress }
          : this.surrender.progress > 0
            ? { kind: 'surrender', progress: this.surrender.progress }
            : null,
      surrenderNeedsHeat: this.surrenderState === 'needHeat',
      ammo: ammoWarning(offset.weapon, self, reload !== null),
      reload: alive ? reload : null,
      downed: downedScreen(self),
    });
    return {
      blocked,
      shake: input.shakeAllowed ? this.shake.offset(nowMs) : { roll: 0, x: 0, y: 0 },
    };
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
    const selfId = client.playerId;
    switch (event.type) {
      case EventType.Shot: {
        const segment = shotSegment(event);
        if (!segment) return;
        if (event.shooter !== selfId) {
          this.effects.tracer(segment.from, segment.to, 'other', nowMs);
          this.effects.flash(segment.from, nowMs);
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
        return;
      default: {
        const line = feedMessage(event, selfId, (id) => client.getName(id));
        if (line) this.hud.feedLine(line, nowMs);
      }
    }
  }
}
