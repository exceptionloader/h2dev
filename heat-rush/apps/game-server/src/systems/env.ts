import type { ZoneDef } from '@heatrush/content';
import { Weather, isWeather, type Env } from '@heatrush/protocol';
import {
  DAY,
  WEATHER,
  dayPhaseAt,
  inZone,
  nightQ8,
  rainQ8,
  steadyEnv,
  viewRangeAt,
  type EnvState,
  type Vec3,
} from '@heatrush/sim';
import { NpcFlag, NpcKind } from '../world/npcs';
import { Player } from '../world/player';
import type { EntityRef } from '../world/vehicle';
import type { World } from '../world/world';
import type { EnvSystem as EnvApi } from './api';
// Der Tick des letzten Schusses gehört heat (bis M4 wanted). Der Typ wird hier mit Absicht
// eingebunden: Zieht das Feld um, fällt das beim Übersetzen auf und nicht erst nachts im Spiel.
import type { HeatState } from './heat';

/** Ab dieser Dunkelheit (nightQ8) gilt es als Nacht: Scheinwerfer an, isNight(). */
const NIGHT_Q8 = 128;
/**
 * Kantenlänge der Zellen im Raster der beleuchteten Zonen. Port Solano hat rund 300 Zonen, und
 * inLight läuft pro Tick für jeden NPC: Ohne Raster prüfte jede Frage alle Zonen.
 */
const LIGHT_CELL = 32;
// Eigene Bindungen für Importe, die pro Ziel und Tick gelesen werden: Unter dem Test-Runner
// kostet jeder Zugriff auf einen Import ein Nachschlagen im Modulobjekt (wie in net/delta.ts).
const zoneHas = inZone;
const PlayerClass = Player;
const NPC_CAR = NpcKind.Car;
const NPC_PARKED = NpcFlag.Parked;

/**
 * Wetter, Tageszeit und Sichtweite (docs/design/M3.md 4.10, docs/design/M5.md 4.8, Prompt 8.2
 * Punkt 1). Seit Protokoll 5 ist der Zustand eine Umgebung wie in der Nachricht Env: Tageszeit
 * mit Startwert und Tick, Wetter mit Übergang. Server und Client rechnen mit denselben Funktionen
 * aus packages/sim weiter (dayPhaseAt, nightQ8, viewRangeAt).
 *
 * Ohne Angabe (Betrieb) folgt die Tageszeit dem Runden-Tick: Die Runde beginnt am Morgen (Tick 0,
 * dayPhase 0), Dämmerung ab Minute 22, Nacht von Minute 25 bis 38. Das Wetter läuft in Abschnitten
 * von sectionMinTicks bis sectionMaxTicks (Limits.env), gewürfelt mit world.random. Der erste
 * Abschnitt ist klar: Die Runde beginnt mit klarem Morgen (Abweichung vom Entwurf, docs/OFFEN.md).
 *
 * Gewürfelt wird erst, wenn es nötig ist (Angriff "Wetter vorhersagen", docs/design/M5.md 7): die
 * Restlänge eines Abschnitts nach sectionMinTicks, das nächste Wetter erst im Tick des Wechsels.
 * Die Verteilung ist dieselbe wie beim Würfeln der ganzen Folge am Rundenstart, aber vor dem
 * Wechsel steht das nächste Wetter nirgends im Speicher, also auch in keiner Nachricht.
 *
 * Mit Angabe (ShardOptions.env, Tests und feste Level) bleibt das Wetter fest, die Tageszeit
 * läuft ab Tick 0 (Nacht: ab der Mitte der Nacht).
 *
 * Die Sichtweite gilt im Server: Jenseits davon wird eine Figur nicht übertragen. "Fullbright"
 * und "No Fog" im Client zeigen dort nichts, weil nichts ankommt. Der Client hat kein Feld, mit
 * dem er Wetter, Tageszeit oder Licht beeinflussen könnte.
 *
 * Das System hat keinen eigenen Zustand pro Figur: Licht (beleuchtete Zone) und Mündungsfeuer
 * werden bei jeder Frage aus dem Stand dieses Ticks gelesen. So gilt ein Schuss schon im Tick,
 * in dem er fällt, egal in welcher Reihenfolge die Systeme laufen.
 */
export class EnvSystem implements EnvApi {
  readonly name = 'env';
  private world!: World;
  /**
   * Unveränderlich: Wer current() liest, kann den Zustand des Shards nicht verstellen. Ein
   * Wechsel ersetzt das ganze Objekt.
   */
  private state: Readonly<EnvState>;
  /** Fest vorgegeben (ShardOptions.env): kein Wetterwechsel. */
  private readonly fixed: boolean;
  /** Tick, an dem der laufende Wetter-Abschnitt begann. */
  private sectionStart = 0;
  /** Tick, an dem er endet. -1: noch nicht gewürfelt (erst nach sectionMinTicks). */
  private sectionEnd = -1;
  private zones: readonly ZoneDef[] = [];
  private readonly point = { x: 0, y: 0, z: 0 };
  // Raster der Zonen in der Ebene (x, z): Zelle -> Indizes der Zonen, die sie berühren. Es
  // beschleunigt nur die Suche, die Prüfung bleibt inZone. Das Ergebnis ist dasselbe.
  private gridMinX = 0;
  private gridMinZ = 0;
  private gridMaxX = -1;
  private gridMaxZ = -1;
  private gridCols = 0;
  private gridRows = 0;
  private gridStart = new Int32Array(1);
  private gridZones = new Int32Array(0);
  // Sichtweite mit und ohne Licht für einen Tick und einen Zustand: Pro Tick fragen Hunderte
  // Ziele, die Antwort hängt aber nur an diesen beiden Werten.
  private rangeTick = -1;
  private rangeState: Readonly<EnvState> | null = null;
  private rangeLit = 0;
  private rangeDark = 0;

  constructor(start?: Env) {
    if (start === undefined) {
      this.fixed = false;
      this.state = Object.freeze(steadyEnv(Weather.Clear, 0, 0));
      return;
    }
    // Ein ungültiger Zustand ist ein Fehler der Konfiguration und fällt beim Start auf, nicht
    // erst im Tick: Mit einem unbekannten Wetter gälte sonst stillschweigend die größte Sichtweite.
    if (!isWeather(start.weather) || typeof start.night !== 'boolean') {
      throw new RangeError(
        `Ungültiger Zustand der Umgebung: Wetter ${String(start.weather)}, Nacht ${String(start.night)}`,
      );
    }
    this.fixed = true;
    this.state = Object.freeze(steadyEnv(start.weather, start.night ? DAY.midnight : 0, 0));
  }

  init(world: World): void {
    this.world = world;
    this.zones = world.level.lightZones ?? [];
    this.buildGrid();
  }

  current(): EnvState {
    return this.state;
  }

  /**
   * Wetterfolge (4.8). Der Zustand wechselt nur im Tick, in dem ein Übergang beginnt: Der Shard
   * schickt dann Env an alle, vorher erfährt niemand etwas über das nächste Wetter.
   */
  tick(tick: number): void {
    if (this.fixed) return;
    const limits = this.world.limits.env;
    // Ein Abschnitt ist nie kürzer als der Übergang: Sonst begänne ein Wechsel mitten im vorigen.
    const min = Math.max(WEATHER.rampTicks, Math.floor(limits.sectionMinTicks) || 0);
    const max = Math.max(min, Math.floor(limits.sectionMaxTicks) || 0);
    if (this.sectionEnd < 0) {
      if (tick - this.sectionStart < min) return;
      this.sectionEnd = this.sectionStart + min + this.world.random.int(max - min + 1);
    }
    if (tick < this.sectionEnd) return;
    const next = this.drawWeather();
    this.sectionStart = tick;
    this.sectionEnd = -1;
    // Gleiches Wetter: ein neuer Abschnitt ohne Übergang und ohne Nachricht.
    if (next === this.state.weather) return;
    this.state = Object.freeze({
      tick,
      dayPhase: dayPhaseAt(this.state, tick),
      weather: next,
      from: this.state.weather,
      rampLeft: WEATHER.rampTicks,
    });
  }

  /** Nächstes Wetter nach den Anteilen aus Limits.env (klar 60 %, Regen 25 %, Nebel 15 %). */
  private drawWeather(): Weather {
    const limits = this.world.limits.env;
    const clear = Math.max(0, Math.floor(limits.clearPct) || 0);
    const rain = Math.max(0, Math.floor(limits.rainPct) || 0);
    const fog = Math.max(0, Math.floor(limits.fogPct) || 0);
    const total = clear + rain + fog;
    if (total <= 0) return Weather.Clear;
    const roll = this.world.random.int(total);
    if (roll < clear) return Weather.Clear;
    return roll < clear + rain ? Weather.Rain : Weather.Fog;
  }

  isNight(): boolean {
    return nightQ8(dayPhaseAt(this.state, this.world.tick)) >= NIGHT_Q8;
  }

  rain(): number {
    return rainQ8(this.state, this.world.tick);
  }

  /**
   * So weit ist das Ziel zu sehen (viewRangeAt). Am Tag gilt die Sichtweite des Wetters, nachts
   * schrumpft sie für Ziele ohne Licht bis auf 60 m. Die Sichtweite hängt am Ziel, nicht am
   * Betrachter: Wer im Dunkeln steht, sieht eine beleuchtete Figur weit, sie ihn aber nicht.
   */
  viewRange(target: Player | EntityRef): number {
    const lit = target instanceof PlayerClass ? this.isLit(target) : this.isRefLit(target);
    const tick = this.world.tick;
    if (this.rangeTick !== tick || this.rangeState !== this.state) {
      this.rangeTick = tick;
      this.rangeState = this.state;
      this.rangeLit = viewRangeAt(this.state, tick, true);
      this.rangeDark = viewRangeAt(this.state, tick, false);
    }
    return lit ? this.rangeLit : this.rangeDark;
  }

  /**
   * Hat die Figur Licht? Ja, wenn sie in einer beleuchteten Zone steht, gerade geschossen hat
   * (Mündungsfeuer: Wer aus dem Dunkeln schießt, wird für die nächsten Ticks so weit übertragen
   * wie am Tag, Prompt 8.4 Regel 1) oder in einem Fahrzeug mit laufendem Motor sitzt.
   */
  isLit(target: Player): boolean {
    return this.carriesLight(target) || this.inLight(target.state);
  }

  /**
   * Licht, das die Figur mit sich trägt und das nicht an ihrem Ort hängt: Mündungsfeuer oder
   * Scheinwerfer. Der Mitschnitt führt es pro Figur und Tick (net/capture.ts), die Lichtzonen
   * rechnet tools/fogcheck aus dem Level selbst nach.
   */
  carriesLight(target: Player): boolean {
    const heat = target.comp.heat as HeatState | undefined;
    if (
      heat !== undefined &&
      this.world.tick - heat.lastShotTick <= this.world.limits.fog.muzzleFlashTicks
    ) {
      return true;
    }
    return target.mount !== null && this.vehicleLit(target.mount.vehicle);
  }

  /** Scheinwerfer gibt es ohne Schalter: Sie brennen, solange ein Fahrer den Motor laufen lässt. */
  private vehicleLit(id: number): boolean {
    const vehicle = this.world.vehicles.get(id);
    return vehicle !== undefined && vehicle.seats[0] !== 0 && vehicle.health > 0;
  }

  private isRefLit(ref: EntityRef): boolean {
    switch (ref.kind) {
      case 'player': {
        const player = this.world.players.get(ref.id);
        return player !== undefined && this.isLit(player);
      }
      case 'vehicle': {
        if (this.vehicleLit(ref.id)) return true;
        const vehicle = this.world.vehicles.get(ref.id);
        return vehicle !== undefined && this.inLight(vehicle.state);
      }
      case 'npc': {
        const npcs = this.world.npcs;
        if (!npcs.isLive(ref.id)) return false;
        // Fahrender NPC-Verkehr hat Licht, geparkte Fahrzeuge und Passanten nur in einer Zone.
        if (npcs.kind[ref.id] === NPC_CAR && (npcs.flags[ref.id]! & NPC_PARKED) === 0) {
          return true;
        }
        this.point.x = npcs.x[ref.id]!;
        this.point.y = npcs.y[ref.id]!;
        this.point.z = npcs.z[ref.id]!;
        return this.inLight(this.point);
      }
    }
  }

  private inLight(at: Vec3): boolean {
    const x = at.x;
    const z = at.z;
    // Auch NaN landet hier: Eine ungültige Lage ist nie beleuchtet (wie inZone).
    if (!(x >= this.gridMinX && x <= this.gridMaxX && z >= this.gridMinZ && z <= this.gridMaxZ)) {
      return false;
    }
    const cell = this.gridRow(z) * this.gridCols + this.gridCol(x);
    const zones = this.zones;
    const list = this.gridZones;
    const end = this.gridStart[cell + 1]!;
    for (let index = this.gridStart[cell]!; index < end; index++) {
      if (zoneHas(zones[list[index]!]!, at)) return true;
    }
    return false;
  }

  private gridCol(x: number): number {
    return Math.min(this.gridCols - 1, Math.floor((x - this.gridMinX) / LIGHT_CELL));
  }

  private gridRow(z: number): number {
    return Math.min(this.gridRows - 1, Math.floor((z - this.gridMinZ) / LIGHT_CELL));
  }

  /**
   * Raster über alle Zonen. Eine Zone steht in jeder Zelle, die ihr Rechteck in (x, z) berührt,
   * Ränder eingeschlossen: Ein Punkt in der Zone liegt so immer in einer Zelle, die sie führt.
   */
  private buildGrid(): void {
    const zones = this.zones;
    if (zones.length === 0) return;
    let minX = Infinity;
    let minZ = Infinity;
    let maxX = -Infinity;
    let maxZ = -Infinity;
    for (const zone of zones) {
      minX = Math.min(minX, zone.center[0] - zone.halfExtents[0]);
      maxX = Math.max(maxX, zone.center[0] + zone.halfExtents[0]);
      minZ = Math.min(minZ, zone.center[2] - zone.halfExtents[2]);
      maxZ = Math.max(maxZ, zone.center[2] + zone.halfExtents[2]);
    }
    this.gridMinX = minX;
    this.gridMinZ = minZ;
    this.gridMaxX = maxX;
    this.gridMaxZ = maxZ;
    this.gridCols = Math.max(1, Math.floor((maxX - minX) / LIGHT_CELL) + 1);
    this.gridRows = Math.max(1, Math.floor((maxZ - minZ) / LIGHT_CELL) + 1);
    const cells: number[][] = [];
    for (let cell = 0; cell < this.gridCols * this.gridRows; cell++) cells.push([]);
    zones.forEach((zone, index) => {
      const col0 = this.gridCol(zone.center[0] - zone.halfExtents[0]);
      const col1 = this.gridCol(zone.center[0] + zone.halfExtents[0]);
      const row0 = this.gridRow(zone.center[2] - zone.halfExtents[2]);
      const row1 = this.gridRow(zone.center[2] + zone.halfExtents[2]);
      for (let row = row0; row <= row1; row++) {
        for (let col = col0; col <= col1; col++) cells[row * this.gridCols + col]!.push(index);
      }
    });
    this.gridStart = new Int32Array(cells.length + 1);
    let total = 0;
    cells.forEach((list, cell) => {
      this.gridStart[cell] = total;
      total += list.length;
    });
    this.gridStart[cells.length] = total;
    this.gridZones = new Int32Array(total);
    cells.forEach((list, cell) => this.gridZones.set(list, this.gridStart[cell]!));
  }
}
