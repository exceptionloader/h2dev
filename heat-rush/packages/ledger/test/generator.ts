// Zufällige Buchungsfolgen für den Vergleich MemoryLedger gegen PgLedger und den Chaos-Test
// (Entwurf M4, 1.3 (a)). Die Folge arbeitet mit Namen statt IDs: Jede Fassung vergibt eigene
// Konto-, Delikt-, Item- und Runden-IDs, ein Executor übersetzt in beide Richtungen.
import { randomUUID } from 'node:crypto';
import type { BuyOutcome, SellOutcome, ShardOp, ShardOutcome } from '../src/contract';
import { fencePeriod } from '../src/rules';
import { seeded, type FakeClock } from './fixture';

/** Was ein Executor von einer Fassung braucht. Der Chaos-Test schiebt hier Störungen dazwischen. */
export interface StepLedger {
  exec(idem: string, op: ShardOp): Promise<ShardOutcome>;
  openRound(shardId: string, build: string): Promise<string>;
  abortRound(roundId: string, nowMs: number, onlyIfStale: boolean): Promise<boolean>;
  sell(accountId: number, idem: string, period: number, itemIds: string[]): Promise<SellOutcome>;
  buy(accountId: number, idem: string, sku: string, qty: number): Promise<BuyOutcome>;
}

type Side = 'crew' | 'police';

/** Eine Buchung mit Namen: uid statt Konto, Etikett statt Item-, Delikt- oder Runden-ID. */
export type Step =
  | { t: 'enter'; uid: string; side: Side }
  | { t: 'crime'; uid: string; target: string; crime: number; charge: boolean; label: string }
  | { t: 'mint'; crime: string; baseValue: number; category: number; label: string }
  | { t: 'extract'; uid: string; items: string[] }
  | {
      t: 'seize';
      cop: string | null;
      suspect: string;
      items: string[];
      bounty: 'arrest' | 'kill' | 'bag';
      heat: number;
      eligible: boolean;
      afterKo: boolean;
    }
  | { t: 'void'; items: string[] }
  | { t: 'leave'; uid: string; minutes: number }
  | { t: 'close'; salaries: { uid: string; minutes: number }[] }
  | { t: 'sell'; uid: string; items: string[]; stalePeriod: boolean; idem: string }
  | { t: 'buy'; uid: string; sku: string; qty: number; idem: string }
  | { t: 'abort' }
  | { t: 'open' }
  | { t: 'advance'; ms: number };

/** Ergebnis in Namen, damit beide Fassungen vergleichbar sind. */
export type Normalized = unknown;

const UNKNOWN_ITEM = 'unbekannt';

/** Führt Schritte gegen eine Fassung aus und übersetzt Namen und IDs. */
export class Executor {
  readonly accounts = new Map<string, number>();
  private readonly accountNames = new Map<number, string>();
  readonly items = new Map<string, string>();
  private readonly itemNames = new Map<string, string>();
  private readonly crimes = new Map<string, number>();
  private readonly crimeNames = new Map<number, string>();
  roundId = '';
  private seq = 0;
  /** Gesendete Buchungen mit Schlüssel, Inhalt und Ergebnis (für Wiederholungen mit alten Schlüsseln). */
  readonly history: { idem: string; op: ShardOp; out: Normalized }[] = [];

  constructor(
    readonly ledger: StepLedger,
    readonly shardId: string,
  ) {}

  private account(uid: string): number {
    // Ein noch nie eingetretenes Konto gibt es in keiner Fassung: eine ID, die nie vergeben wird.
    return this.accounts.get(uid) ?? 9_000_000_000;
  }

  private item(label: string): string {
    let id = this.items.get(label);
    if (id === undefined) {
      id = randomUUID();
      this.items.set(label, id);
    }
    return id;
  }

  async run(step: Step): Promise<Normalized> {
    switch (step.t) {
      case 'open':
        this.roundId = await this.ledger.openRound(this.shardId, 'chaos');
        this.seq = 0;
        return 'open';
      case 'abort':
        return this.ledger.abortRound(this.roundId, this.clockNow(), false);
      case 'advance':
        return 'advance';
      case 'sell': {
        const acc = this.account(step.uid);
        const period = fencePeriod(this.clockNow()) - (step.stalePeriod ? 1 : 0);
        const out = await this.ledger.sell(
          acc,
          step.idem,
          period,
          step.items.map((l) => this.item(l)),
        );
        return out;
      }
      case 'buy':
        return this.ledger.buy(this.account(step.uid), step.idem, step.sku, step.qty);
      default: {
        const op = this.toOp(step);
        const idem = `${this.roundId}:${++this.seq}`;
        const out = this.normalize(await this.ledger.exec(idem, op), step);
        this.history.push({ idem, op, out });
        return out;
      }
    }
  }

  clockNow: () => number = () => Date.now();

  toOp(step: Step): ShardOp {
    const roundId = this.roundId;
    switch (step.t) {
      case 'enter':
        return { kind: 'enter', roundId, uid: step.uid, side: step.side };
      case 'crime':
        return {
          kind: 'openCrime',
          roundId,
          accountId: this.account(step.uid),
          targetKey: step.target,
          crime: step.crime,
          tick: 1,
          reported: step.crime !== 3,
          useCharge: step.charge,
        };
      case 'mint':
        return {
          kind: 'mintLoot',
          roundId,
          crimeEventId: this.crimes.get(step.crime) ?? 9_000_000_000,
          itemType: 1 + step.category,
          category: step.category,
          baseValue: step.baseValue,
        };
      case 'extract':
        return {
          kind: 'extract',
          roundId,
          accountId: this.account(step.uid),
          itemIds: step.items.map((l) => this.item(l)),
        };
      case 'seize':
        return {
          kind: 'seize',
          roundId,
          copId: step.cop === null ? null : this.account(step.cop),
          suspectId: this.account(step.suspect),
          itemIds: step.items.map((l) => this.item(l)),
          bounty: step.bounty,
          heat: step.heat,
          eligible: step.eligible,
          afterPoliceKo: step.afterKo,
        };
      case 'void':
        return {
          kind: 'voidItems',
          roundId,
          itemIds: step.items.map((l) => this.item(l)),
          reason: 'other',
        };
      case 'leave':
        return {
          kind: 'leave',
          roundId,
          accountId: this.account(step.uid),
          activeMinutes: step.minutes,
        };
      case 'close':
        return {
          kind: 'closeRound',
          roundId,
          salaries: step.salaries
            .filter((s) => this.accounts.has(s.uid))
            .map((s) => ({ accountId: this.account(s.uid), activeMinutes: s.minutes })),
        };
      default:
        throw new Error(`kein Shard-Schritt: ${step.t}`);
    }
  }

  /** Ersetzt IDs im Ergebnis durch Namen und merkt sich neue Zuordnungen. */
  normalize(out: ShardOutcome, step: Step): Normalized {
    if (!out.ok) return out;
    const d = out.data;
    switch (d.kind) {
      case 'enter':
        if (step.t === 'enter') {
          this.accounts.set(step.uid, d.accountId);
          this.accountNames.set(d.accountId, step.uid);
        }
        return { ...d, accountId: this.accountNames.get(d.accountId) ?? '?' };
      case 'openCrime':
        if (step.t === 'crime') {
          this.crimes.set(step.label, d.crimeEventId);
          this.crimeNames.set(d.crimeEventId, step.label);
        }
        return { ...d, crimeEventId: this.crimeNames.get(d.crimeEventId) ?? '?' };
      case 'mintLoot':
        if (step.t === 'mint') {
          this.items.set(step.label, d.itemId);
          this.itemNames.set(d.itemId, step.label);
        }
        return { ...d, itemId: this.itemNames.get(d.itemId) ?? '?' };
      case 'closeRound':
        return {
          ...d,
          salaries: d.salaries.map((s) => ({
            ...s,
            accountId: this.accountNames.get(s.accountId),
          })),
        };
      default:
        return d;
    }
  }

  /** Name eines Items aus seiner ID (Vergleich der Endzustände). */
  itemName(id: string): string {
    return this.itemNames.get(id) ?? UNKNOWN_ITEM;
  }
}

interface PlayerModel {
  uid: string;
  side: Side | undefined;
  inCity: boolean;
  carried: string[];
  locker: string[];
}

/**
 * Erzeugt eine Folge, die meistens gültig ist und regelmäßig angreift: falsche Seite, fremde und
 * schon verbuchte Items, Werte über der Grenze, alte Perioden, Kauf ohne Guthaben.
 */
export class Generator {
  private readonly rnd: ReturnType<typeof seeded>;
  private readonly players: PlayerModel[] = [];
  private crimes: { label: string; uid: string; minted: number }[] = [];
  /** Items, die nicht mehr im Umlauf sind (sichergestellt, ausgebucht, extrahiert). */
  private spent: string[] = [];
  private nextLabel = 0;
  private needOpen = true;
  /** Wie viele Schritte eine Buchung im Ledger erzeugen (alle außer open und advance). */
  bookings = 0;

  constructor(
    seed: number,
    readonly lane: string,
    players: number,
  ) {
    this.rnd = seeded(seed);
    for (let i = 0; i < players; i++) {
      this.players.push({
        uid: `${lane}-p${i}`,
        side: undefined,
        inCity: false,
        carried: [],
        locker: [],
      });
    }
  }

  private label(prefix: string): string {
    return `${this.lane}-${prefix}${++this.nextLabel}`;
  }

  private chance(p: number): boolean {
    return this.rnd.next() < p;
  }

  next(): Step {
    if (this.needOpen) {
      this.needOpen = false;
      return { t: 'open' };
    }
    if (this.chance(0.15)) {
      const big = this.chance(0.02);
      return {
        t: 'advance',
        ms: big ? this.rnd.pick([3_600_000, 86_400_000]) : this.rnd.int(500, 30_000),
      };
    }
    const r = this.rnd;
    const inCity = this.players.filter((p) => p.inCity);
    const crewIn = inCity.filter((p) => p.side === 'crew');
    const copsIn = inCity.filter((p) => p.side === 'police');
    const carriers = crewIn.filter((p) => p.carried.length > 0);
    const outside = this.players.filter((p) => !p.inCity);
    const sellers = outside.filter((p) => p.locker.length > 0);
    const roll = r.next() * 100;

    if (roll < 0.4) return { t: 'abort' };
    if (roll < 0.9) {
      return {
        t: 'close',
        salaries: copsIn.map((p) => ({ uid: p.uid, minutes: r.int(0, 50) })),
      };
    }
    if (roll < 14 && outside.length > 0) {
      const p = r.pick(outside);
      // Selten die andere Seite versuchen: side_locked.
      const side: Side = p.side ?? (this.chance(0.6) ? 'crew' : 'police');
      const flipped: Side = side === 'crew' ? 'police' : 'crew';
      return { t: 'enter', uid: p.uid, side: this.chance(0.05) ? flipped : side };
    }
    if (roll < 26 && crewIn.length > 0) {
      const p = r.pick(crewIn);
      // Seit M5 auch Taschen- und Autodiebstahl (7, 8).
      const crime = r.pick([1, 1, 2, 3, 6, 7, 8]);
      return {
        t: 'crime',
        uid: p.uid,
        target: `${this.lane}-t${r.int(0, 4)}`,
        crime,
        charge: crime === 3 || this.chance(0.05),
        label: this.label('c'),
      };
    }
    if (roll < 50 && this.crimes.length > 0) {
      const c = r.pick(this.crimes.slice(-6));
      const baseValue = this.chance(0.02) ? 50_001 + r.int(0, 1000) : r.int(0, 2000);
      return {
        t: 'mint',
        crime: c.label,
        baseValue,
        // Seit M5 auch die Kategorie vehicle (6) mit eigenem Hehler-Faktor.
        category: r.pick([1, 2, 3, 6]),
        label: this.label('i'),
      };
    }
    if (roll < 58 && carriers.length > 0) {
      const p = r.pick(carriers);
      const items = this.someItems(p.carried);
      // Doppelt verbuchen: ein schon sichergestelltes oder extrahiertes Item untermischen.
      const stale = this.spent[r.int(0, Math.max(1, this.spent.length))] ?? p.locker[0];
      if (this.chance(0.15) && stale !== undefined && !items.includes(stale)) items.push(stale);
      return { t: 'extract', uid: p.uid, items };
    }
    if (roll < 66 && crewIn.length > 0) {
      const suspect = r.pick(crewIn);
      const cop = copsIn.length > 0 && this.chance(0.9) ? r.pick(copsIn).uid : null;
      return {
        t: 'seize',
        cop,
        suspect: suspect.uid,
        items:
          suspect.carried.length > 0 && this.chance(0.7) ? this.someItems(suspect.carried) : [],
        bounty: r.pick(['arrest', 'kill', 'bag'] as const),
        heat: r.int(0, 6),
        eligible: this.chance(0.7),
        afterKo: this.chance(0.3),
      };
    }
    if (roll < 70 && carriers.length > 0) {
      return { t: 'void', items: this.someItems(r.pick(carriers).carried) };
    }
    if (roll < 77 && inCity.length > 0) {
      return { t: 'leave', uid: r.pick(inCity).uid, minutes: r.int(0, 50) };
    }
    if (roll < 90 && sellers.length > 0) {
      const p = r.pick(sellers);
      let items = this.someItems(p.locker).slice(0, 50);
      // Angriffe: fremdes, getragenes oder schon verkauftes Item untermischen.
      if (this.chance(0.08)) {
        const other = r.pick(this.players);
        const foreign = other.locker[0] ?? other.carried[0] ?? `${this.lane}-ghost`;
        if (!items.includes(foreign)) items = [...items, foreign];
      }
      return { t: 'sell', uid: p.uid, items, stalePeriod: this.chance(0.04), idem: randomUUID() };
    }
    if (roll < 94) {
      const p = r.pick(this.players);
      const sku = this.chance(0.03)
        ? 'cash.gift'
        : this.chance(0.2)
          ? r.pick(['tool.prybar', 'vehicle.compact', 'vehicle.sedan'])
          : 'tool.prybar.charge';
      return {
        t: 'buy',
        uid: p.uid,
        sku,
        qty: r.int(1, sku === 'tool.prybar.charge' ? 4 : 2),
        idem: randomUUID(),
      };
    }
    if (carriers.length > 0) {
      // Doppelt verbuchen: ein Item, das schon im Schließfach liegt, erneut extrahieren.
      const p = r.pick(carriers);
      const stale = p.locker[0];
      return {
        t: 'extract',
        uid: p.uid,
        items: stale === undefined ? p.carried.slice(0, 1) : [stale],
      };
    }
    return { t: 'advance', ms: 1000 };
  }

  private someItems(list: string[]): string[] {
    if (list.length === 0) return [];
    const n = 1 + this.rnd.int(0, list.length);
    return list.slice(0, n);
  }

  private player(uid: string | null): PlayerModel | undefined {
    return this.players.find((p) => p.uid === uid);
  }

  private dropItems(labels: string[]): void {
    const gone = new Set(labels);
    this.spent.push(...labels);
    if (this.spent.length > 200) this.spent = this.spent.slice(-100);
    for (const p of this.players) p.carried = p.carried.filter((l) => !gone.has(l));
  }

  /** Nimmt das Ergebnis der Referenz (MemoryLedger) in das Modell auf. */
  observe(step: Step, out: Normalized): void {
    if (step.t !== 'open' && step.t !== 'advance') this.bookings++;
    const ok =
      typeof out === 'object' &&
      out !== null &&
      ('kind' in out || (out as { ok?: unknown }).ok === true);
    switch (step.t) {
      case 'enter': {
        const p = this.player(step.uid);
        if (p !== undefined && ok) {
          p.inCity = true;
          p.side = step.side;
        }
        return;
      }
      case 'crime':
        if (ok) this.crimes.push({ label: step.label, uid: step.uid, minted: 0 });
        return;
      case 'mint': {
        const c = this.crimes.find((x) => x.label === step.crime);
        const p = this.player(c?.uid ?? null);
        if (ok && c !== undefined && p !== undefined) {
          c.minted++;
          p.carried.push(step.label);
        }
        return;
      }
      case 'extract': {
        const p = this.player(step.uid);
        if (ok && p !== undefined) {
          this.dropItems(step.items);
          p.locker.push(...step.items);
          p.inCity = false;
        }
        return;
      }
      case 'seize':
      case 'void':
        if (ok) this.dropItems(step.items);
        return;
      case 'leave': {
        const p = this.player(step.uid);
        if (ok && p !== undefined) {
          p.inCity = false;
          // Beim Verlassen verfällt getragene Beute für den Shard: Er bucht sie aus (Kapitel 9).
          p.carried = [];
        }
        return;
      }
      case 'sell': {
        const p = this.player(step.uid);
        if (ok && p !== undefined) {
          const sold = new Set(step.items);
          p.locker = p.locker.filter((l) => !sold.has(l));
        }
        return;
      }
      case 'close':
      case 'abort':
        if (step.t === 'close' && !ok) return;
        if (step.t === 'abort' && out !== true) return;
        for (const p of this.players) {
          p.inCity = false;
          p.carried = [];
          p.side = undefined;
        }
        this.crimes = [];
        this.needOpen = true;
        return;
      default:
        return;
    }
  }
}

/** Wendet einen Schritt auf die Uhr an (vor der Ausführung, für beide Fassungen gleich). */
export function applyClock(step: Step, clock: FakeClock): void {
  if (step.t === 'advance') clock.advance(step.ms);
}
