/**
 * Chaos-Lauf für economy-chaos und crash (docs/design/M4.md 8.3): viele ehrliche Räuber und
 * Polizisten (m4-bots.ts) spielen den Crime-Loop im Zeitraffer gegen einen Shard. Dazu brechen
 * Verbindungen ab und kommen mit frischem Ticket wieder, und manche Räuber senden jede Aktion
 * doppelt. Alles hängt nur am Startwert: Ein fehlgeschlagener Lauf lässt sich wiederholen.
 *
 * Der Lauf kennt den Server nicht. Der Gastgeber (ChaosHost) verbindet die Clients direkt
 * (connectDirect), rechnet einen Tick und stellt Tickets aus. So läuft derselbe Code im
 * Testprozess und im Kindprozess des Absturz-Tests.
 */
import { PlayerStatus } from '@heatrush/protocol';
import type { NavGrid } from './bots';
import { seededRandom } from './fog-attacks';
import { FogClient } from './fog';
import { CopBot, CrimeBot, type Spot } from './m4-bots';
import { connectDirect, type DirectHost, type DirectLink } from './rig';

export type ChaosSide = 'crew' | 'police';

export interface ChaosHost extends DirectHost {
  currentTick(): number;
  /** Genau ein Tick, danach Buchungen weitergeben und dem I/O eine Runde lassen. */
  step(): Promise<void>;
  /** Ein frisches Ticket für dieses Konto (jede Anmeldung braucht ein neues). */
  ticket(uid: string, side: ChaosSide): string;
  /** Nur Test-Aufbau: setzt eine Figur an einen Punkt (Polizei in die Nähe der Crew). */
  place?(uid: string, spot: Spot): void;
}

export interface ChaosMemberDef {
  uid: string;
  side: ChaosSide;
}

export interface ChaosOptions {
  seed: number;
  members: readonly ChaosMemberDef[];
  nav?: NavGrid | null;
  /** Wahrscheinlichkeit pro Mitglied und Tick, dass die Verbindung abbricht. Standard 0. */
  disconnectPerTick?: number;
  /** So viele Ticks bleibt ein Getrennter weg (gleich verteilt). Standard 20 bis 400. */
  offlineTicks?: readonly [number, number];
  /** Anteil der Räuber, die jede Aktion doppelt senden. Standard 0. */
  duplicateShare?: number;
  /** Wahrscheinlichkeit, nach dem Nehmen zu extrahieren statt abzulegen. Standard 0,5. */
  extractChance?: number;
  /** Wahrscheinlichkeit, sich mit Beute vor einem Polizisten zu ergeben. Standard 0,2. */
  surrenderChance?: number;
  /** Hierhin setzt der Gastgeber jeden Polizisten nach dem Welcome (place). */
  copSpots?: readonly Spot[];
}

export interface ChaosMember extends ChaosMemberDef {
  client: FogClient;
  bot: CrimeBot | CopBot;
  link: DirectLink | null;
  /** Bis zu diesem Tick getrennt. */
  offlineUntil: number;
  placed: boolean;
}

export class ChaosRunner {
  readonly members: ChaosMember[];
  readonly stats = { ticks: 0, disconnects: 0, reconnects: 0, welcomes: 0 };
  private readonly random: () => number;
  private readonly options: Required<Omit<ChaosOptions, 'nav' | 'copSpots'>> & {
    copSpots: readonly Spot[];
  };

  constructor(
    private readonly host: ChaosHost,
    options: ChaosOptions,
  ) {
    this.random = seededRandom(options.seed);
    this.options = {
      seed: options.seed,
      members: options.members,
      disconnectPerTick: options.disconnectPerTick ?? 0,
      offlineTicks: options.offlineTicks ?? [20, 400],
      duplicateShare: options.duplicateShare ?? 0,
      extractChance: options.extractChance ?? 0.5,
      surrenderChance: options.surrenderChance ?? 0.2,
      copSpots: options.copSpots ?? [],
    };
    const robbers = options.members.filter((member) => member.side === 'crew').length;
    const duplicates = Math.round(robbers * this.options.duplicateShare);
    let robber = 0;
    this.members = options.members.map((def, index) => {
      const seed = (options.seed + 0x9e3779b9 * (index + 1)) >>> 0;
      const bot =
        def.side === 'crew'
          ? new CrimeBot({
              seed,
              nav: options.nav ?? null,
              extractChance: this.options.extractChance,
              surrenderChance: this.options.surrenderChance,
              duplicateActions: robber++ < duplicates,
            })
          : new CopBot({ seed, nav: options.nav ?? null, reach: 40 });
      return {
        ...def,
        client: new FogClient(),
        bot,
        link: null,
        offlineUntil: 0,
        placed: false,
      };
    });
  }

  /** Meldet alle an. */
  start(): void {
    for (const member of this.members) this.connect(member);
  }

  private connect(member: ChaosMember): void {
    const client = member.client;
    client.closed = false;
    client.kicked = null;
    member.link = connectDirect(this.host, client);
    client.hello(this.host.ticket(member.uid, member.side));
    member.placed = false;
  }

  /** Ein Tick: Abbrüche würfeln, Eingaben senden, Tick rechnen. */
  async step(): Promise<void> {
    const tick = this.host.currentTick();
    for (const member of this.members) {
      const client = member.client;
      if (member.link === null || client.closed) {
        if (member.link !== null) {
          // Der Server hat getrennt (Rauswurf, Ende der Runde): nicht in jedem Tick neu anmelden.
          member.link = null;
          member.offlineUntil = tick + 60 + Math.floor(this.random() * 60);
          continue;
        }
        if (tick >= member.offlineUntil) {
          this.connect(member);
          this.stats.reconnects++;
        }
        continue;
      }
      if (!client.welcome) continue;
      if (!member.placed && client.tick > 0) {
        member.placed = true;
        this.stats.welcomes++;
        const spots = this.options.copSpots;
        if (member.side === 'police' && spots.length > 0 && this.host.place) {
          const spot = spots[Math.floor(this.random() * spots.length)]!;
          this.host.place(member.uid, spot);
        }
      }
      if (this.options.disconnectPerTick > 0 && this.random() < this.options.disconnectPerTick) {
        // Abbruch ohne Rauswurf: Die Figur bleibt für die Reconnect-Frist stehen.
        member.link.drop();
        member.link = null;
        const [min, max] = this.options.offlineTicks;
        member.offlineUntil = tick + min + Math.floor(this.random() * (max - min + 1));
        this.stats.disconnects++;
        continue;
      }
      client.input(member.bot.think(client));
    }
    await this.host.step();
    this.stats.ticks++;
  }

  /** Bis zu ticks Ticks oder bis done() wahr ist. Liefert die Zahl der gerechneten Ticks. */
  async run(ticks: number, done?: () => boolean): Promise<number> {
    let count = 0;
    while (count < ticks && !(done?.() ?? false)) {
      await this.step();
      count++;
    }
    return count;
  }

  /** Alle verbundenen Clients mit Welcome. */
  connected(): number {
    return this.members.filter((member) => member.link !== null && member.client.welcome !== null)
      .length;
  }

  /** Summe der Zähler aller Räuber. */
  crimeStats(): CrimeBot['stats'] {
    const sum = {
      breaks: 0,
      opened: 0,
      takes: 0,
      extracts: 0,
      extracted: 0,
      drops: 0,
      respawns: 0,
      surrenders: 0,
    };
    for (const member of this.members) {
      if (!(member.bot instanceof CrimeBot)) continue;
      for (const key of Object.keys(sum) as (keyof typeof sum)[]) sum[key] += member.bot.stats[key];
    }
    return sum;
  }

  /** Summe der Zähler aller Polizisten. */
  copStats(): CopBot['stats'] {
    const sum = { cuffs: 0, seizes: 0, respawns: 0 };
    for (const member of this.members) {
      if (!(member.bot instanceof CopBot)) continue;
      for (const key of Object.keys(sum) as (keyof typeof sum)[]) sum[key] += member.bot.stats[key];
    }
    return sum;
  }

  /** Lebende Räuber mit Beute (laut eigenem Self). */
  carriers(): number {
    return this.members.filter(
      (member) =>
        member.side === 'crew' &&
        member.client.self.status === PlayerStatus.Alive &&
        member.client.self.carry.items > 0,
    ).length;
  }

  /** Trennt alle (Ende des Laufs). */
  close(): void {
    for (const member of this.members) {
      member.link?.drop();
      member.link = null;
    }
  }
}
