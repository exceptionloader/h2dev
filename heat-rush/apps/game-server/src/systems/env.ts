import type { ZoneDef } from '@heatrush/content';
import { Weather, isWeather, type Env } from '@heatrush/protocol';
import { VIEW_RANGE, inZone, weatherRange } from '@heatrush/sim';
import type { Player } from '../world/player';
import type { World } from '../world/world';
import type { EnvSystem as EnvApi } from './api';
// Der Tick des letzten Schusses gehört wanted (M2), ab M4 heat. Der Typ wird hier mit Absicht
// eingebunden: Zieht das Feld um, fällt das beim Übersetzen auf und nicht erst nachts im Spiel.
import type { WantedState } from './wanted';

/**
 * Wetter, Tageszeit und Sichtweite (docs/design/M3.md 4.10, Prompt 8.2 Punkt 1). In M3 ist der
 * Zustand pro Shard fest (ShardOptions.env, Standard: klar und Tag). M5 ersetzt ihn durch
 * Tageszeit und Wetter als Ablauf, die Schnittstelle bleibt.
 *
 * Die Sichtweite gilt im Server: Jenseits davon wird eine Figur nicht übertragen. "Fullbright"
 * und "No Fog" im Client zeigen dort nichts, weil nichts ankommt. Der Client hat kein Feld, mit
 * dem er Wetter, Tageszeit oder Licht beeinflussen könnte.
 *
 * Das System hat keinen eigenen Zustand pro Figur: Licht (beleuchtete Zone) und Mündungsfeuer
 * werden bei jeder Frage aus dem Stand dieses Ticks gelesen. So gilt ein Schuss schon im Tick,
 * in dem er fällt, egal in welcher Reihenfolge die Systeme laufen.
 */
// TODO(HR) M5: Tageszeit und Wetter als Ablauf statt eines festen Zustands.
export class EnvSystem implements EnvApi {
  readonly name = 'env';
  private world!: World;
  /** Unveränderlich: Wer current() liest, kann den Zustand des Shards nicht verstellen. */
  private readonly env: Readonly<Env>;
  /** Sichtweite des Wetters und die Sichtweite im Dunkeln (nie weiter als das Wetter erlaubt). */
  private readonly litRange: number;
  private readonly darkRange: number;
  private zones: readonly ZoneDef[] = [];

  constructor(env: Env = { weather: Weather.Clear, night: false }) {
    // Ein ungültiger Zustand ist ein Fehler der Konfiguration und fällt beim Start auf, nicht
    // erst im Tick: Mit einem unbekannten Wetter gälte sonst stillschweigend die größte Sichtweite.
    if (!isWeather(env.weather) || typeof env.night !== 'boolean') {
      throw new RangeError(
        `Ungültiger Zustand der Umgebung: Wetter ${String(env.weather)}, Nacht ${String(env.night)}`,
      );
    }
    this.env = Object.freeze({ weather: env.weather, night: env.night });
    this.litRange = weatherRange(env.weather);
    this.darkRange = Math.min(this.litRange, VIEW_RANGE.nightUnlit);
  }

  init(world: World): void {
    this.world = world;
    this.zones = world.level.lightZones ?? [];
  }

  current(): Env {
    return this.env;
  }

  /**
   * So weit ist target zu sehen. Am Tag gilt die Sichtweite des Wetters. Nachts sind es nur
   * 60 m, außer die Figur hat Licht (isLit). Die Sichtweite hängt am Ziel, nicht am Betrachter:
   * Wer im Dunkeln steht, sieht eine beleuchtete Figur weit, sie ihn aber nicht.
   */
  viewRange(target: Player): number {
    if (!this.env.night || this.isLit(target)) return this.litRange;
    return this.darkRange;
  }

  /**
   * Hat die Figur nachts Licht? Ja, wenn sie in einer beleuchteten Zone steht oder gerade
   * geschossen hat (Mündungsfeuer): Wer aus dem Dunkeln schießt, wird für die nächsten Ticks so
   * weit übertragen wie am Tag (Prompt 8.4 Regel 1: Wer wirkt, bleibt sichtbar).
   */
  isLit(target: Player): boolean {
    const wanted = target.comp.wanted as WantedState | undefined;
    if (
      wanted !== undefined &&
      this.world.tick - wanted.lastShotTick <= this.world.limits.fog.muzzleFlashTicks
    ) {
      return true;
    }
    const zones = this.zones;
    for (let index = 0; index < zones.length; index++) {
      if (inZone(zones[index]!, target.state)) return true;
    }
    return false;
  }
}
