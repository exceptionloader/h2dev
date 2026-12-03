/**
 * Schnittstellen aller Systeme, die mit M3, M4 und M5 dazukommen oder sich ändern
 * (docs/design/M3.md 4, docs/design/M4.md 4, docs/design/M5.md 4). Systeme sprechen einander nur
 * über diese Schnittstellen an: world.system<InterestSystem>('interest'). So lässt sich jedes
 * System einzeln bauen und testen.
 */
import type { DoorDef, HideSpotDef, Side } from '@heatrush/content';
import type {
  Activity,
  CharacterState,
  CrimeKind,
  GarageType,
  HidePhase,
  LootLostReason,
  ObjectState,
  PlayerStatus,
  RoundPhase,
  SoundKind,
} from '@heatrush/protocol';
import type { EnvState, Vec3, VehicleModelId, VehicleState } from '@heatrush/sim';
import type { CrimeTargetDef } from '../content/loop.server';
import type { ContainerDef } from '../content/types';
import type { InterestView } from '../net/interest';
import { Player } from '../world/player';
import type { EntityRef, Vehicle, VehicleOrigin } from '../world/vehicle';
import type { System } from './system';

export type { EntityRef, Vehicle, VehicleLoot, VehicleOrigin, VehicleTeam } from '../world/vehicle';
export type { EnvState } from '@heatrush/sim';

// ---------------------------------------------------------------------------
// Welt-Objekte
// ---------------------------------------------------------------------------

interface WorldObjectBase {
  /**
   * Objekt-ID auf der Leitung (Türen ab 0xC000, Verstecke ab 0xD000, Container ab 0xE000,
   * Delikt-Ziele ab 0xF000, Taschen ab 0xF800).
   */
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

/**
 * Eine Garage (seit M5, docs/design/M5.md 4.2): Hier ruft man ein eigenes Fahrzeug oder den
 * Dienstwagen. Fest im Level, aber nur in den Server-Daten (ServerLevelDef.garages): Der Client
 * erfährt sie wie eine Tür erst aus Zellen mit Sicht (ObjectRecord 8).
 */
export interface GarageDef {
  /** 0xFC10..0xFC7F (isGarageId). */
  id: number;
  /** 1 Crew, 2 Polizei. */
  type: GarageType;
  /** Zielpunkt des Schalters (Reichweite und Sicht beim Rufen). */
  position: Vec3;
  /** Richtung der Garage in Protokoll-Einheiten (65536 = 360°). */
  yaw: number;
  /** Stellplatz: Bodenpunkt unter der Mitte und Richtung (rad) des bereitgestellten Fahrzeugs. */
  pad: { position: Vec3; yaw: number };
}

export interface GarageObject extends WorldObjectBase {
  readonly kind: 'garage';
  readonly def: GarageDef;
}

/** Ein Delikt-Ziel (M4): Kiosk-Kasse, Tankstellen-Kasse oder Geldautomat. Fest im Level. */
export interface CrimeTargetObject extends WorldObjectBase {
  readonly kind: 'crimeTarget';
  readonly def: CrimeTargetDef;
}

/**
 * Eine Tasche oder Kiste am Boden (M4). Entsteht und verschwindet zur Laufzeit, darum steht sie
 * nicht in World.objects: loot führt sie, interest löst ihre ID nur für Team und Polizei auf.
 */
export interface BagObject {
  readonly kind: 'bag';
  /** Zufällige ID aus 0xF800..0xFBFF (docs/design/M4.md 2.1). */
  readonly id: number;
  /** Zielpunkt am Boden. Eine Tasche bewegt sich nicht. */
  readonly position: Vec3;
  /** 1 Tasche, 2 Kiste (lootTier). */
  readonly tier: 1 | 2;
}

/**
 * Ein Nagelgurt (seit M5, 4.7). Entsteht und verschwindet zur Laufzeit wie eine Tasche: ptools
 * führt ihn, interest löst seine ID nur auf, solange er dem Betrachter übertragen wird.
 */
export interface SpikeObject {
  readonly kind: 'spike';
  /** Zufällige ID aus 0xFD00..0xFDFF (isSpikeId). */
  readonly id: number;
  /** Bodenpunkt unter der Mitte. */
  readonly position: Vec3;
  /** Richtung quer zur Spur in rad. */
  readonly yaw: number;
  /** Player.id des Polizisten, der ihn gelegt hat. */
  readonly owner: number;
  /** Scharf (30 Ticks nach dem Legen) und ausgelöst (erster Treffer). */
  armed: boolean;
  triggered: boolean;
}

/**
 * Ein Fahrzeug als Ziel einer Interaktion (seit M5): Einsteigen, Kurzschließen, Sicherstellen.
 * interest liefert es aus resolve, solange der Betrachter das Fahrzeug übertragen bekommt.
 * position ist der Bodenpunkt unter der Mitte des Fahrzeugs in diesem Tick (wie VehicleState in
 * packages/sim), den Zielpunkt (Tür) nennt der Handler.
 */
export interface VehicleTarget {
  readonly kind: 'vehicle';
  /**
   * Handle, unter dem der Betrachter das Fahrzeug kennt. interest liefert für dasselbe Handle
   * dasselbe Objekt, solange es gilt (interact vergleicht in jedem Tick mit resolve).
   */
  readonly id: number;
  readonly vehicle: Vehicle;
  readonly position: Vec3;
}

/**
 * Ein NPC als Ziel (seit M5): Taschendiebstahl an einem Passanten. index und generation zeigen in
 * World.npcs. position ist die Brust in diesem Tick.
 */
export interface NpcTarget {
  readonly kind: 'npc';
  /** Handle, unter dem der Betrachter den NPC kennt (wie VehicleTarget.id). */
  readonly id: number;
  readonly index: number;
  readonly generation: number;
  readonly position: Vec3;
}

/**
 * Ein festes Objekt der Welt, mit dem man interagieren kann. Die Liste steht in World.objects.
 * Kameras und der Hubschrauber sind keine Ziele: Sie gehören cameras und dispatch. Seit M5 auch
 * Garagen.
 */
export type WorldObject =
  DoorObject | HideSpotObject | ContainerObject | CrimeTargetObject | GarageObject;

/** Alles, was ein Client als Ziel nennen kann, außer Figuren. Seit M5 auch Fahrzeuge und NPCs. */
export type TargetObject = WorldObject | BagObject | SpikeObject | VehicleTarget | NpcTarget;

/** Ziel einer Interaktion: eine Figur, ein Welt-Objekt, eine Tasche, ein Fahrzeug, ein NPC. */
export type InteractTarget = Player | TargetObject;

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

/**
 * Was ein Betrachter von einem Fahrzeug sieht (seit M5), bevor net es auf Leitungs-Einheiten
 * rundet (VehicleRecord). net füllt Lage und Modell, danach trägt jedes System über writeVehicle
 * seinen Teil ein (vehicles: Schaden, Reifen, Licht, Sitze; street: seizable; ptools: Sirene).
 * Winkel für die Leitung rechnet net aus der Quaternion, nicht packages/sim.
 */
export interface VehicleEntity {
  model: number;
  /** Bodenpunkt unter der Mitte in Metern (wie VehicleState in packages/sim). */
  x: number;
  y: number;
  z: number;
  /** Lage als Quaternion (Länge 1). */
  qx: number;
  qy: number;
  qz: number;
  qw: number;
  /** Tempo längs der Fahrtrichtung in m/s (negativ rückwärts). */
  speed: number;
  /** Lenkeinschlag -1..1. */
  steer: number;
  /** Lack 0..15, platte Reifen (Bits 0..3), Schadensstufe 0..3. */
  paint: number;
  flat: number;
  damage: number;
  light: boolean;
  siren: boolean;
  /** Gehört dem Betrachter oder seinem Team oder ist Diebesgut seines Teams. */
  mine: boolean;
  /** Nur für einen Polizisten, der dieses gemeldete Diebesgut sicherstellen darf. */
  seizable: boolean;
  /**
   * Insassen je Sitz (Player.id, 0 = frei). net übersetzt sie in Handles des Betrachters und
   * zwingt jeden übertragenen Insassen in den Snapshot (4.9).
   */
  seats: [number, number, number, number];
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
  /**
   * Seit M5 (docs/design/M5.md 4.1): Die Figur steigt in ein Fahrzeug. Nur movement setzt
   * player.mount. Insassen werden nicht als Figur simuliert, ihre Lage ist der Sitz (vehicles
   * setzt sie in jedem Tick).
   */
  mount(player: Player, vehicle: Vehicle, seat: number): void;
  /** Die Figur steigt aus und steht bei at mit Blick yaw. Den Punkt sucht vehicles. */
  unmount(player: Player, at: Vec3, yaw: number): void;
  /**
   * Schiebt eine Figur waagerecht um (dx, dz) mit dem Controller, also nie in eine Wand
   * (collisions: Fahrzeug gegen Figur). Liefert die Strecke, die sie wirklich kam.
   */
  push(player: Player, dx: number, dz: number): number;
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
  /**
   * Welt-Ziele (M4, docs/design/M4.md 4.11): bewegliche Objekte mit eigener Sichtprüfung
   * (Taschen, Hubschrauber). Das System, dem das Objekt gehört, meldet es an, bewegt und
   * entfernt es. Eine ID ist höchstens einmal angemeldet.
   */
  addWorldTarget(id: number, position: Vec3): void;
  moveWorldTarget(id: number, position: Vec3): void;
  removeWorldTarget(id: number): void;
  /** Sieht der Betrachter dieses Welt-Ziel gerade? Falsch für unbekannte IDs. */
  seesObject(viewer: Player, id: number): boolean;
  /**
   * Seit M5 (4.9): Bekommt viewer dieses Fahrzeug gerade übertragen? Wird ein Insasse
   * übertragen, wird sein Fahrzeug erzwungen.
   */
  seesVehicle(viewer: Player, vehicle: Vehicle): boolean;
  /** Handle, unter dem viewer eine Figur, ein Fahrzeug oder einen NPC bekommt. 0 = gar nicht. */
  handleOfRef(viewer: Player, ref: EntityRef): number;
  /** Alle Beobachter bekommen das Fahrzeug neu als vollen Datensatz (Einsteigen, Spawn). */
  refreshVehicle(vehicle: Vehicle): void;
}

// ---------------------------------------------------------------------------
// interact (docs/design/M3.md 4.6)
// ---------------------------------------------------------------------------

export type InteractKind =
  | 'player'
  | 'door'
  | 'hideSpot'
  | 'container'
  | 'crimeTarget'
  | 'bag'
  // Seit M5 (4.1): Fahrzeuge (vehicles, street), Passanten (street), Garagen, Nagelgurte.
  | 'vehicle'
  | 'npc'
  | 'garage'
  | 'spike';

/** Warum eine laufende Interaktion endet, ohne abgeschlossen zu sein. */
export type CancelReason =
  'released' | 'moved' | 'range' | 'sight' | 'target' | 'damage' | 'status';

/** Warum eine Interaktion gar nicht erst beginnt. */
export type DenyReason = 'range' | 'sight' | 'state' | 'target' | 'busy' | 'handler';

export interface InteractDenied {
  denied: DenyReason;
}

/** Beschreibt eine Interaktion oder Aktion mit Dauer. */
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
  /**
   * Seit M5: Zielpunkt für Reichweite und Sicht, wenn er nicht target.position ist (Fahrzeug:
   * die Tür des Sitzes aus doorPosition, NPC: die Brust). Das gelieferte Objekt darf dem Handler
   * gehören und gilt bis zum nächsten Aufruf.
   */
  aimPoint?(player: Player, target: InteractTarget): Vec3;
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
  /**
   * Startet eine Aktion mit Dauer ohne gehaltene Taste (M4: Nehmen, Umziehen). Es gelten alle
   * Prüfungen aus M3 außer "Taste gehalten": handlungsfähig, keine andere laufende Interaktion,
   * mit Ziel zusätzlich Ziel übertragen, Reichweite, freie Sicht, höchstens 0,3 m Bewegung.
   * Schaden, Statuswechsel und eine eigene Wirkung brechen ab. onDone läuft im Tick des Ablaufs,
   * onCancel bei jedem Abbruch. Liefert null bei Start, sonst den Grund der Ablehnung.
   */
  startAction(
    player: Player,
    target: TargetObject | null,
    action: InteractStart,
    onDone: () => void,
    onCancel?: (reason: CancelReason) => void,
  ): DenyReason | null;
  /** Läuft gerade eine Interaktion oder Aktion? */
  busy(player: Player): boolean;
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
  /**
   * Inhalt eines geöffneten Containers an diesem Platz (M4, für loot): Gegenstand, 0 für einen
   * genommenen oder leeren Platz, undefined für unbekannte oder geschlossene Container.
   */
  itemAt(id: number, slot: number): number | undefined;
  /** Nimmt das Stück aus dem Platz (nach dem Commit von mintLoot). Liefert den Gegenstand. */
  takeFrom(id: number, slot: number): number | undefined;
}

export interface SoundSystem extends System {
  /** Die Figur macht ein Geräusch. Hörer, denen sie nicht übertragen wird, bekommen ein Sound-Ereignis. */
  noise(source: Player, kind: SoundKind): void;
  /**
   * Ein Geräusch an einem Ort ohne Figur (seit M4): Alarm eines Delikt-Ziels (Art 6),
   * Hubschrauber (Art 7). sourceId ist die Objekt-ID. Höchstens eins pro Sekunde und Ort,
   * häufigere Aufrufe verfallen; andere Arten gehören zu einer Figur und werden ignoriert.
   */
  noiseAt(sourceId: number, position: Vec3, kind: SoundKind): void;
  /**
   * Seit M5 (4.9): Dauergeräusch eines Fahrzeugs (Motor, Sirene), höchstens 2 Aktualisierungen
   * pro Sekunde und Paar, nur für Hörer ohne das Fahrzeug im Snapshot. Ein Aufruf pro Tick und
   * Fahrzeug, solange es läuft. NPC-Verkehr erzeugt keine Geräusche.
   */
  loop(vehicle: Vehicle, kind: SoundKind): void;
  /** Seit M5: ein Geräusch am Ort eines Fahrzeugs (Aufprall, Reifen). */
  vehicleNoise(vehicle: Vehicle, kind: SoundKind): void;
}

export interface EnvSystem extends System {
  /**
   * Wetter und Tageszeit des Shards (seit M5 wie die Nachricht Env, docs/design/M5.md 4.8).
   * Zwischen zwei Wechseln rechnet man mit dayPhaseAt, nightQ8, rainQ8 und viewRangeAt weiter.
   */
  current(): EnvState;
  /**
   * So weit (Meter) ist dieses Ziel gerade zu sehen: Wetter, Tageszeit, Licht, Mündungsfeuer
   * (viewRangeAt). Seit M5 auch für Fahrzeuge und NPCs (EntityRef), eine Figur geht direkt.
   */
  viewRange(target: Player | EntityRef): number;
  /** Nacht im Sinn der Sichtweite: nightQ8 ab der Hälfte (128). */
  isNight(): boolean;
  /** Regen in Q8 (256 = voller Regen) für vehicleMods. */
  rain(): number;
}

// ---------------------------------------------------------------------------
// M4: Runde, Heat, Kameras, Einsatz, Delikte, Beute, Extraction, Einsatzregeln, Prämien
// (docs/design/M4.md 4.2 bis 4.10)
// ---------------------------------------------------------------------------

/** Ergebnis von round.canJoin: Darf dieses Konto mit dieser Seite in die Runde? */
export type JoinCheck = 'ok' | 'closed' | 'sideLocked';

export interface RoundApi extends System {
  /** Phase der Runde (RoundPhase: läuft, Schlussphase, beendet, abgebrochen). */
  phase(): RoundPhase;
  /** ID der Runde im Ledger (UUID). */
  roundId(): string;
  /** Tick, an dem die Runde endet. */
  endTick(): number;
  /** Nimmt die Runde gerade neue Konten auf? */
  joinOpen(): boolean;
  /**
   * Darf uid mit side in die Runde? Neue Konten nur bis joinUntilTick. Wer schon dabei war
   * (Reconnect, Wiedereinstieg), darf immer, aber nur mit seiner ersten Seite (Kapitel 4).
   */
  canJoin(uid: string, side: Side): JoinCheck;
  /** Konto im Ledger, sobald enter gebucht ist. */
  accountOf(player: Player): number | undefined;
  /** Wiedereinstieg nach einer Extraction (Respawn im Status Extracted). */
  reenter(player: Player): boolean;
  /** Bricht die Runde als Server-Fehler ab (Phase 4, ohne Wertung). */
  abort(): void;
}

/** Ursache einer Heat-Erhöhung (Tabelle in docs/design/M4.md 4.3). M5-Ursachen sind schon da. */
export type HeatCause =
  | 'kiosk'
  | 'gasStation'
  | 'atm'
  | 'camera'
  | 'lethalShot'
  | 'policeHit'
  | 'policeKo'
  | 'witness'
  | 'passenger'
  | 'ram';

/**
 * Quelle einer Untergrenze für Heat. Seit M5: gemeldetes Diebesgut auf Rädern (4.6) und Mitfahrer
 * eines Gesuchten (4.10, heat.onSeat).
 */
export type HeatFloorSource = 'reportedLoot' | 'reportedVehicle' | 'passenger';

export interface HeatApi extends System {
  /** Fahndungsstufe 0 bis MAX_HEAT. */
  heatOf(player: Player): number;
  /** Hat in den letzten 30 Sekunden selbst geschossen (wie M2). */
  shotRecently(player: Player): boolean;
  /** Erhöht nach der Tabelle in 4.3. Polizisten bekommen keine Heat. */
  raise(player: Player, cause: HeatCause): void;
  /** Hebt auf mindestens level (wie M2). Senkt nie. */
  raiseTo(player: Player, level: number): void;
  /** Setzt oder löscht (level 0) eine Untergrenze aus dieser Quelle. */
  setFloor(player: Player, source: HeatFloorSource, level: number): void;
  /** Die Figur wurde in diesem Tick beobachtet (Kamera, Hubschrauber, Sichtkontakt). */
  markObserved(player: Player): void;
  /** Heat 0 ohne Untergrenzen: nach Zelle, Respawn und Extraction (Kapitel 6). */
  clear(player: Player): void;
  /** Setzt Heat direkt (Tests, später Admin-Werkzeuge). Polizisten bleiben bei 0. */
  setHeat(player: Player, level: number): void;
  /** Schuss des Spielers (combat). */
  onShot(shooter: Player, lethal: boolean): void;
  /** Treffer des Schützen auf victim (combat). */
  onHit(shooter: Player, victim: Player): void;
  /**
   * Seit M5 (4.10): Die Figur hat einen Sitz eingenommen oder verlassen (vehicle null). Setzt
   * die Untergrenze 1 für jeden, der mit einem Insassen ab Heat 1 im selben Fahrzeug sitzt.
   */
  onSeat(player: Player, vehicle: Vehicle | null): void;
}

export interface CamerasApi extends System {
  /** Hat eine Kamera die Figur bei ihrer letzten Prüfung erfasst? */
  sees(player: Player): boolean;
}

/**
 * Erlaubte Quellen für die letzte Sichtung eines Einsatzes (docs/design/M4.md 4.5). Seit M5
 * auch Zeugen (Passanten, 4.5).
 */
export type SightingSource = 'police' | 'camera' | 'helicopter' | 'witness';

export interface DispatchApi extends System {
  /** Ein Delikt wird gemeldet. pos ist der Ort des Alarms, nie die Position eines Täters. */
  report(crime: CrimeKind, pos: Vec3, suspects: readonly Player[]): void;
  /** Ein Täter wurde aus einer erlaubten Quelle gesehen. */
  sighting(suspect: Player, source: SightingSource): void;
  /** Ein Täter mit Heat ≥ 1 beginnt eine Extraction an diesem Punkt. */
  reportExtraction(suspect: Player, point: number): void;
  /** Heat eines Täters hat sich geändert (heat ruft das). */
  onHeat(player: Player, level: number): void;
  /** Ist cop dem Einsatz von suspect zugeteilt? */
  isAssigned(cop: Player, suspect: Player): boolean;
  /** Einsatz der Figur (Täter oder Zugeteilter), 0 = keiner. */
  incidentOf(player: Player): number;
}

/** Ein Platz eines offenen Delikt-Ziels, wie loot ihn zum Nehmen braucht. */
export interface CrimeSlot {
  item: number;
  category: number;
  /** Grundwert vor den sinkenden Erträgen (die rechnet die Datenbank). */
  baseValue: number;
  /** In 0,1 kg und 0,1 l wie Self.Carry. */
  weight: number;
  volume: number;
  /** Delikt-Eintrag im Ledger, zu dem das Stück gehört. */
  crimeEventId: number;
  /** Das Ziel hat Alarm ausgelöst: Das Stück ist gemeldet (Heat-Untergrenze beim Tragen). */
  reported: boolean;
}

export interface CrimeApi extends System {
  /** Das Delikt-Ziel mit dieser Objekt-ID. */
  targetOf(id: number): CrimeTargetObject | undefined;
  /**
   * Reserviert einen belegten Platz eines offenen Ziels für player (loot ruft das bei Ablauf
   * von Take). undefined, wenn der Platz leer, reserviert oder das Ziel nicht offen ist.
   */
  takeSlot(player: Player, id: number, slot: number): CrimeSlot | undefined;
  /** Gibt eine Reservierung frei (Buchung abgelehnt). */
  releaseSlot(id: number, slot: number): void;
  /** Das Stück ist gebucht: Der Platz ist leer (Contents zeigt item 0). */
  confirmSlot(id: number, slot: number): void;
}

/** Was ein Spieler gerade trägt, zusammengefasst. */
export interface CarrySummary {
  items: number;
  /** In 0,1 kg und 0,1 l wie Self.Carry. */
  weight: number;
  volume: number;
  value: number;
  hot: boolean;
  reported: boolean;
  locked: boolean;
}

/** Warum eine Figur ihre Beute als Tasche ablegt. */
export type DropCause = 'knockout' | 'drop' | 'disconnect' | 'lateCommit';

export interface LootApi extends System {
  carried(player: Player): CarrySummary;
  /** Trägt heiße Ware (Wert über loot.hotValue). */
  isHot(player: Player): boolean;
  /** Legt alles als Tasche an der Position der Figur ab. */
  dropAll(player: Player, cause: DropCause): void;
  /** Sperrt die Beute (Buchung extract oder seize steht aus). */
  lock(player: Player): void;
  unlock(player: Player): void;
  /** Gebuchte Beute ist weg (nach Extraction oder Sicherstellung). */
  removeAll(player: Player): void;
  /** Die Beute verfällt (LootLost an den Träger, Buchung voidItems). */
  forfeit(player: Player, reason: LootLostReason): void;
  /** Rundenende: alle Träger und Taschen. Gesperrte Beute bleibt unberührt. */
  forfeitAll(): void;
  /** Gewicht der Beute in 0,1 kg (movement setzt daraus StepMods). */
  weightOf(player: Player): number;
}

export interface ExtractionApi extends System {
  /** Ist der Punkt (1..6) in dieser Runde aktiv? */
  isActive(point: number): boolean;
  /** Läuft für die Figur eine Extraction oder ihre Buchung? */
  inProgress(player: Player): boolean;
  /** Liegt einer der 6 Punkte (nicht nur die aktiven) waagerecht im Umkreis? */
  near(x: number, z: number, radius: number): boolean;
}

/** Ergebnis der Einsatzregeln: voller Schaden, nur nicht tödlich oder gar keiner. */
export type DamageRule = 'full' | 'nonlethal' | 'none';

/**
 * Seit M5: Waffe im Sinn der Einsatzregeln. Eine WeaponId oder ein Mittel ohne Waffe: Rammen und
 * Nagelgurt zählen als nicht tödlich (Kapitel 6).
 */
export type EngagementWeapon = number | 'ram' | 'spike';

export interface EngagementApi extends System {
  /** Darf attacker victim mit dieser Waffe schaden? (Tabelle in docs/design/M4.md 4.9) */
  mayDamage(attacker: Player, victim: Player, weapon: number): DamageRule;
  /**
   * Seit M5 (4.10): Darf attacker diesem Fahrzeug schaden? none bei leerem Fahrzeug, Modell 7,
   * NPC und in Rundenphase 3 oder 4. Sonst das stärkste Ergebnis von mayDamage über die Insassen.
   */
  mayDamageVehicle(attacker: Player, vehicle: Vehicle, weapon: EngagementWeapon): DamageRule;
  /** Steht die Figur in einer Schutzzone? */
  inSafeZone(player: Player): boolean;
}

export type BountyArrestKind = 'arrest' | 'surrender' | 'auto';

export interface BountyApi extends System {
  /** Verhaftung. cop ist undefined, wenn der Server selbst verhaftet (Kapitel 9). */
  onArrest(cop: Player | undefined, suspect: Player, kind: BountyArrestKind): void;
  /** Ein Polizist hat einen Räuber K. o. gesetzt. */
  onPoliceKo(cop: Player, victim: Player): void;
  /** Ein Polizist hat eine Tasche sichergestellt. */
  onBagSeized(cop: Player, bag: BagObject): void;
  /** Seit M5 (4.6): Ein Polizist hat Diebesgut auf Rädern sichergestellt (Buchung seize). */
  onVehicleSeized(cop: Player, vehicle: Vehicle): void;
}

// ---------------------------------------------------------------------------
// M5: Fahrzeuge, Kollisionen, NPC-Verkehr, Passanten, Straßendelikte, Polizei-Werkzeuge
// (docs/design/M5.md 4.2 bis 4.7)
// ---------------------------------------------------------------------------

/** Warum eine Figur ein Fahrzeug unfreiwillig verlässt (4.2 Hinauswurf). */
export type EjectReason = 'knockout' | 'cuffed' | 'water' | 'despawn' | 'roundEnd' | 'leave';

/** Ursache von Schaden an einem Fahrzeug (VehicleDamage.cause auf der Leitung). */
export type VehicleDamageCause = 'shot' | 'crash' | 'spike' | 'water';

/** Zusätze beim Anlegen eines Fahrzeugs (vehicles.spawn). */
export interface VehicleSpawnExtras {
  /** Lack 0 bis 15 (größere Werte werden auf 4 Bit gekürzt). */
  paint?: number;
  /** Index des NPCs in world.npcs, nur für origin 'npc' (traffic). */
  npc?: number;
}

export interface VehiclesApi extends System {
  /** Fahrzeug, in dem die Figur sitzt, sonst undefined. */
  vehicleOf(player: Player): Vehicle | undefined;
  /** Insassen nach Sitz (Fahrer zuerst). Das Feld gehört vehicles und gilt bis zum nächsten Aufruf. */
  occupants(vehicle: Vehicle): readonly Player[];
  /**
   * Setzt ein neues Fahrzeug in die Welt (Garage, Sperre, gestörtes NPC-Fahrzeug). undefined,
   * wenn die Obergrenze erreicht ist und nichts weichen kann.
   */
  spawn(
    model: VehicleModelId,
    pos: Vec3,
    yaw: number,
    origin: VehicleOrigin,
    extras?: VehicleSpawnExtras,
  ): Vehicle | undefined;
  /** Nimmt ein Fahrzeug aus der Welt. Insassen steigen vorher aus (eject mit 'despawn'). */
  despawn(vehicle: Vehicle): void;
  /** Setzt die Figur aus dem Fahrzeug (Punktsuche wie beim Aussteigen, notfalls letzte Lage). */
  eject(player: Player, reason: EjectReason): void;
  /** Schaden an der Karosserie (nach engagement.mayDamageVehicle). Insassen nehmen keinen. */
  applyDamage(vehicle: Vehicle, amount: number, cause: VehicleDamageCause): void;
  /** Ein Reifen wird platt (Treffer am Rad, Nagelgurt). wheel 0..3. */
  burstTire(vehicle: Vehicle, wheel: number): void;
  /** Zustand zum Sicht-Tick viewTick aus der Historie (combat). undefined: zu alt oder unbekannt. */
  rewind(vehicle: Vehicle, viewTick: number): VehicleState | undefined;
  /** Fahrzeuge im Umkreis (waagerecht). Das Feld gehört vehicles und gilt bis zum nächsten Aufruf. */
  near(x: number, z: number, radius: number): readonly Vehicle[];
  /** Ein NPC-Fahrzeug wird Spielerfahrzeug (Kurzschließen, 4.6). undefined: kein Platz frei. */
  adopt(npc: number): Vehicle | undefined;
  /**
   * Setzt die Figur auf einen freien Sitz, ohne Interact (street nach dem Kurzschließen, 4.6).
   * Dieselben Folgen wie beim Einsteigen. false, wenn Figur, Sitz oder Fahrzeug nicht passen.
   */
  board(player: Player, vehicle: Vehicle, seat: number): boolean;
}

export interface CollisionsApi extends System {
  /** Steht die Figur unter der Ramm-Sperrfrist (4.3)? */
  isRamImmune(player: Player): boolean;
}

/** Ein NPC-Fahrzeug laut Fahrplan bei einem Tick: Lage, Richtung (rad), Tempo (m/s). */
export interface PlanPose {
  x: number;
  y: number;
  z: number;
  yaw: number;
  speed: number;
}

export interface TrafficApi extends System {
  /**
   * Lage des NPCs laut Fahrplan bei tick, reine Funktion aus Rundenzeit und geheimem Startwert.
   * Schreibt in out und liefert false für einen unbekannten NPC.
   */
  planAt(npc: number, tick: number, out: PlanPose): boolean;
  /** Ist der NPC gestört (nicht auf dem Plan)? */
  isDisturbed(npc: number): boolean;
  /** Ein Fahrzeug hat den NPC getroffen. Beginnt eine Störung, wenn Plätze frei sind (4.4). */
  onHit(npc: number, vehicle: Vehicle, impulse: number): void;
  /** NPC-Index des geparkten Fahrzeugs auf diesem Parkplatz, -1: keins instanziiert. */
  parkedAt(spot: number): number;
  /** Gibt den NPC frei, ohne ihn zu entfernen (Kurzschließen, danach vehicles.adopt). */
  release(npc: number): void;
}

/** Tat, die ein Passant bezeugen kann (4.5). */
export type WitnessActKind = 'crime' | 'pickpocket' | 'carTheft' | 'lethalShot' | 'ram';

export interface PedestriansApi extends System {
  /**
   * Eine Tat am Ort pos. Passanten bis 20 m mit freier Sicht werden Zeugen. witness: ein
   * bestimmter Passant (bemerkter Taschendiebstahl), sonst -1.
   */
  witnessAct(actor: Player, kind: WitnessActKind, pos: Vec3, witness?: number): void;
  /** Ein Fahrzeug kommt auf den Passanten zu: Er weicht aus (Störung nach der Schattenregel). */
  dodge(npc: number, vehicle: Vehicle): void;
  /** Zustand des Passanten (NpcState), -1 für einen unbekannten Index. */
  stateOf(npc: number): number;
  /** Der Passant wurde bestohlen (nur einmal pro Runde). */
  markPicked(npc: number): void;
}

export interface StreetApi extends System {
  /** Diebesgut auf Rädern, das player gerade fährt oder zuletzt verließ, sonst undefined. */
  lootVehicleOf(player: Player): Vehicle | undefined;
  /** Darf dieser Polizist das Fahrzeug sicherstellen (leer, gemeldet, Diebesgut)? */
  seizable(cop: Player, vehicle: Vehicle): boolean;
  /** Verhaftung (arrest): Diebesgut im oder nahe beim Verhafteten geht in die Buchung seize. */
  onArrest(suspect: Player): void;
  /** Extraction mit dem Fahrzeug ist gebucht: Das Fahrzeug verschwindet. */
  onExtracted(vehicle: Vehicle): void;
}

export interface PtoolsApi extends System {
  /** Wirkt dieser scharfe Nagelgurt auf das Fahrzeug (Insasse ab Heat 1, kein Dienstwagen, kein NPC)? */
  affects(strip: SpikeObject, vehicle: Vehicle): boolean;
  /** Alle Nagelgurte, die gerade liegen. Das Feld gehört ptools. */
  strips(): readonly SpikeObject[];
}

// ---------------------------------------------------------------------------
// M5: Fahrzeuge im Snapshot (System.writeVehicle, docs/design/M5.md 4.1)
// ---------------------------------------------------------------------------

declare module './system' {
  interface System {
    /**
     * Seit M5: Was viewer von einem Fahrzeug sieht. net ruft das nur für Fahrzeuge, die viewer
     * laut interest bekommt, nach den Grundwerten aus dem Zustand.
     */
    writeVehicle?(viewer: Player, vehicle: Vehicle, out: VehicleEntity): void;
  }
}
