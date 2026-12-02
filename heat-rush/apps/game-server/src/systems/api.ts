/**
 * Schnittstellen aller Systeme, die mit M3 dazukommen oder sich ändern (docs/design/M3.md 4).
 * Systeme sprechen einander nur über diese Schnittstellen an:
 * world.system<InterestSystem>('interest'). So lässt sich jedes System einzeln bauen und testen.
 */
import type { DoorDef, HideSpotDef } from '@heatrush/content';
import type {
  Activity,
  CharacterState,
  Env,
  HidePhase,
  ObjectState,
  PlayerStatus,
  SoundKind,
} from '@heatrush/protocol';
import type { Vec3 } from '@heatrush/sim';
import type { ContainerDef } from '../content/types';
import type { InterestView } from '../net/interest';
import { Player } from '../world/player';
import type { System } from './system';

// ---------------------------------------------------------------------------
// Welt-Objekte
// ---------------------------------------------------------------------------

interface WorldObjectBase {
  /** Objekt-ID auf der Leitung (Türen ab 0xC000, Verstecke ab 0xD000, Container ab 0xE000). */
  readonly id: number;
  /** Zielpunkt für Reichweite und Sichtprüfung einer Interaktion. */
  readonly position: Vec3;
}

export interface DoorObject extends WorldObjectBase {
  readonly kind: 'door';
  readonly def: DoorDef;
}

export interface HideSpotObject extends WorldObjectBase {
  readonly kind: 'hideSpot';
  readonly def: HideSpotDef;
}

export interface ContainerObject extends WorldObjectBase {
  readonly kind: 'container';
  readonly def: ContainerDef;
}

/** Ein Objekt der Welt, mit dem man interagieren kann. Die Liste steht in World.objects. */
export type WorldObject = DoorObject | HideSpotObject | ContainerObject;

/** Ziel einer Interaktion: eine Figur oder ein Welt-Objekt. */
export type InteractTarget = Player | WorldObject;

export function isPlayerTarget(target: InteractTarget | undefined): target is Player {
  return target instanceof Player;
}

// ---------------------------------------------------------------------------
// Was andere von einer Figur sehen
// ---------------------------------------------------------------------------

/**
 * Was ein Betrachter von einer Figur sieht, bevor net es auf Leitungs-Einheiten rundet
 * (EntityRecord). net füllt die Grundwerte, danach trägt jedes System über writeEntity seinen
 * Teil ein. Hier steht nur, was man einer Figur ansieht (docs/design/M3.md 2.4): kein Leben,
 * keine Munition, keine Seite, kein Name.
 */
export interface EntityView {
  /** Fußpunkt in Metern. */
  x: number;
  y: number;
  z: number;
  /** Blickrichtung in Protokoll-Einheiten (uint16 und int16). Gesendet wird sie grob. */
  yaw: number;
  pitch: number;
  /** Bitmaske aus EntityFlag (am Boden, zielt). */
  flags: number;
  /** Nie Jailed: Wer in der Zelle sitzt, wird nicht übertragen. */
  status: PlayerStatus;
  /** Waffe in der Hand: 0 keine, sonst WeaponId. */
  weapon: number;
  /** Outfit 0 bis 63. An ihm, und nur an ihm, erkennt man die Seite. */
  outfit: number;
  /** Getragene Beute (LootTier) und heiße Ware, ab M4. */
  loot: number;
  hot: boolean;
  /** Fahndungsstufe. Nur für Polizisten als Betrachter, sonst 0. */
  heat: number;
  /** Was die Figur sichtbar tut, mit Restzeit in Ticks (net rechnet in 0,1 s um). */
  activity: Activity;
  activityTicks: number;
}

// ---------------------------------------------------------------------------
// movement (Erweiterung, docs/design/M3.md 4.1)
// ---------------------------------------------------------------------------

/**
 * Was movement seit M3 zusätzlich anbietet. Nur movement setzt Player.detached und versetzt
 * Figuren: Wer eine Figur aus der Welt nimmt oder teleportiert, ruft diese Methoden.
 */
export interface MovementApi extends System {
  /**
   * Nimmt die Figur aus der Welt (Versteck, Zelle, tot): keine Bewegung, kein Treffer, keine
   * Übertragung an Fremde. at ist der Ort, an dem sie solange geführt wird (Fußpunkt).
   */
  detach(player: Player, at: Vec3): void;
  /** Stellt die Figur wieder in die Welt, ohne Geschwindigkeit, mit dieser Blickrichtung. */
  attach(player: Player, at: Vec3, yaw: number): void;
  /**
   * Versetzt eine Figur, die in der Welt bleibt (z. B. zurück an die letzte gültige Position).
   * Schreibt einen Protokolleintrag (Prompt 8.4: Teleport nur mit Eintrag).
   */
  resetTo(player: Player, state: CharacterState, reason: string): void;
  /**
   * Figuren in der Welt im Umkreis (waagerecht) um einen Punkt, aus dem 32-m-Raster. Das
   * gelieferte Feld gehört movement und gilt nur bis zum nächsten Aufruf.
   */
  near(x: number, z: number, radius: number): readonly Player[];
}

// ---------------------------------------------------------------------------
// interest (docs/design/M3.md 4.4)
// ---------------------------------------------------------------------------

export interface InterestSystem extends System {
  /** Entscheidet für diesen Tick, wer wen übertragen bekommt. net ruft das vor den Snapshots. */
  update(tick: number): void;
  /** Ergebnis des letzten update() für einen Betrachter. */
  view(viewer: Player): InterestView;
  /** Handle oder Team-Platz, unter dem viewer das Ziel gerade bekommt. 0 = wird nicht übertragen. */
  handleOf(viewer: Player, target: Player): number;
  /**
   * Löst eine ID aus einer Nachricht des Clients auf. Nur IDs, die genau diesem Client gerade
   * übertragen werden: Eine geratene ID ergibt undefined.
   */
  resolve(viewer: Player, id: number): InteractTarget | undefined;
  /**
   * Wurde diese ID dem Client in den letzten Limits.interact.unknownTargetTicks Ticks
   * übertragen? Unterscheidet ein gerade entferntes Ziel (ehrlich) von einem geratenen.
   */
  wasKnown(viewer: Player, id: number): boolean;
  /** Echter Sichtkontakt (VisBit.Los) im letzten update(). */
  hasLos(viewer: Player, target: Player): boolean;
  /**
   * Erzwingt die Übertragung von target an viewer für ticks Ticks, ab dem Snapshot dieses
   * Ticks (Prompt 8.4 Regel 1: Wer wirkt, bleibt sichtbar).
   */
  force(viewer: Player, target: Player, ticks: number): void;
  /** Alle Beobachter bekommen target neu als vollen Datensatz (Respawn, Reconnect, Versteck). */
  refresh(target: Player): void;
  /** Wächter invisible_damage_total: prüft, ob attacker dem Opfer zuletzt übertragen wurde. */
  auditDamage(attacker: Player, victim: Player): void;
}

// ---------------------------------------------------------------------------
// interact (docs/design/M3.md 4.6)
// ---------------------------------------------------------------------------

export type InteractKind = 'player' | 'door' | 'hideSpot' | 'container';

/** Warum eine laufende Interaktion endet, ohne abgeschlossen zu sein. */
export type CancelReason =
  'released' | 'moved' | 'range' | 'sight' | 'target' | 'damage' | 'status';

/** Warum eine Interaktion gar nicht erst beginnt. */
export type DenyReason = 'range' | 'sight' | 'state' | 'target' | 'busy' | 'handler';

export interface InteractDenied {
  denied: DenyReason;
}

export interface InteractStart {
  /** Dauer in Ticks (mindestens 1). Sie zählt nur der Server. */
  ticks: number;
  /** Was andere der Figur dabei ansehen. */
  activity: Activity;
  /** Größter waagerechter Abstand zum Ziel in Metern. */
  range: number;
}

/** Was ein System beisteuert, das eine Art von Ziel bedient (arrest, objects, hide). */
export interface InteractHandler {
  /** Darf player diese Interaktion jetzt beginnen? Ändert noch nichts. */
  begin(player: Player, target: InteractTarget): InteractStart | InteractDenied;
  /** Die Dauer ist abgelaufen, alle Prüfungen haben in jedem Tick gegolten: Wirkung ausführen. */
  complete(player: Player, target: InteractTarget): void;
  /** Die Interaktion wurde abgebrochen. */
  cancel?(player: Player, target: InteractTarget, reason: CancelReason): void;
}

export interface InteractSystem extends System {
  /** Meldet das zuständige System für eine Art von Ziel an. Pro Art genau eins. */
  register(kind: InteractKind, handler: InteractHandler): void;
  /**
   * Darf die Figur gerade irgendetwas bewirken (schießen, interagieren)? Falsch, solange sie
   * nicht Teil der Welt ist, ein Versteck verlässt oder keine gültige Position hat.
   */
  canAct(player: Player): boolean;
  /** Bricht die laufende Interaktion ab (Schaden, Statuswechsel). */
  cancel(player: Player, reason: CancelReason): void;
  /** Die Figur hat gerade gewirkt (Schuss, Taser, Handschellen): danach vorerst kein Versteck. */
  markEffect(player: Player): void;
  /** Tick der letzten Wirkung, -Infinity, wenn es keine gab. */
  lastEffectTick(player: Player): number;
}

// ---------------------------------------------------------------------------
// hide, objects, sound, env (docs/design/M3.md 4.7 bis 4.10)
// ---------------------------------------------------------------------------

export type HideLeaveReason = 'opened' | 'damage' | 'arrest' | 'disconnect' | 'roundEnd' | 'self';

export interface HideSystem extends System {
  /** Setzt die Figur aus ihrem Versteck. Ohne Versteck passiert nichts. */
  forceLeave(player: Player, reason: HideLeaveReason): void;
  /** Phase der Figur: nicht versteckt, versteckt oder beim Verlassen. */
  phaseOf(player: Player): HidePhase;
  /** Versteck der Figur (Objekt-ID), 0 = keins. */
  spotOf(player: Player): number;
}

export interface ObjectsSystem extends System {
  /** Zustand einer Tür oder eines Containers. undefined für eine unbekannte ID. */
  stateOf(id: number): ObjectState | undefined;
  isDoorClosed(id: number): boolean;
}

export interface SoundSystem extends System {
  /** Die Figur macht ein Geräusch. Hörer, denen sie nicht übertragen wird, bekommen ein Sound-Ereignis. */
  noise(source: Player, kind: SoundKind): void;
}

export interface EnvSystem extends System {
  /** Wetter und Tageszeit des Shards. */
  current(): Env;
  /** So weit (Meter) ist diese Figur gerade zu sehen: Wetter, Nacht, Licht, Mündungsfeuer. */
  viewRange(target: Player): number;
}
