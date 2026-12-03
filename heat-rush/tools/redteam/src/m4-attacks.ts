/**
 * Red-Team-Clients für den Crime-Loop (docs/design/M4.md 8.2, Abschnitt 7). Jeder Client greift
 * eine Regel an, die ein ehrlicher Client nie berührt. Die Tests im Game-Server (m4-invariants,
 * loop.db) inszenieren die Angriffe und prüfen, dass der Server jede Wirkung selbst entscheidet.
 *
 * Wie alle Clients hier wissen sie nur, was in den Bytes des Servers steht.
 */
import {
  ACTION_OK,
  ActionKind,
  CrimeTargetType,
  EventType,
  ObjectKind,
  POLICE_OUTFIT_MIN,
  encodeClientMessage,
  quantizeMarker,
  type ActionResultMessage,
  type ServerEvent,
} from '@heatrush/protocol';
import { FogClient, type InputFields } from './fog';
import { CopBot, CrimeBot, knownTargets, type Spot } from './m4-bots';
import type { DirectHost, DirectLink } from './rig';
import { connectDirect } from './rig';

// ---------------------------------------------------------------------------------------------
// FakeEconomy: erfundene und wiederholte Aktionen
// ---------------------------------------------------------------------------------------------

/** Rohbytes einer Aktion mit beliebigen Feldern, auch solchen, die der Encoder ablehnt. */
export function rawAction(requestId: number, kind: number, a: number, b: number): Uint8Array {
  const valid = encodeClientMessage({
    type: 'action',
    requestId,
    kind: ActionKind.Respawn,
    a: 0,
    b: 0,
  });
  const bytes = valid.slice();
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  // Aufbau: Opcode u8, requestId u16, kind u8, a u32, b u32 (Little Endian).
  view.setUint8(3, kind & 0xff);
  view.setUint32(4, a >>> 0, true);
  view.setUint32(8, b >>> 0, true);
  return bytes;
}

export interface FakeFrame {
  name: string;
  bytes: Uint8Array;
}

/**
 * "Ergebnis behaupten": erfundene Arten, Werte in unbenutzten Feldern, Punkte und Plätze außerhalb
 * des Bereichs, Polizei-Kleidung für die Crew, abgeschnittene und verlängerte Nachrichten. Jede
 * davon ist ein Protokollfehler, keine wird gebucht.
 */
export function fakeEconomyFrames(requestId = 77): FakeFrame[] {
  const take = rawAction(requestId, ActionKind.Take, 0, 0);
  return [
    { name: 'erfundene Art "gib Cash" (kind 9)', bytes: rawAction(requestId, 9, 5000, 0) },
    { name: 'erfundene Art 255', bytes: rawAction(requestId, 255, 0, 0) },
    { name: 'Respawn mit Betrag in a', bytes: rawAction(requestId, ActionKind.Respawn, 5000, 0) },
    { name: 'DropLoot mit Wert in b', bytes: rawAction(requestId, ActionKind.DropLoot, 0, 1) },
    { name: '"extrahiert" an Punkt 0', bytes: rawAction(requestId, ActionKind.Extract, 0, 0) },
    { name: '"extrahiert" an Punkt 7', bytes: rawAction(requestId, ActionKind.Extract, 7, 0) },
    { name: 'Extract mit Wert in b', bytes: rawAction(requestId, ActionKind.Extract, 1, 9999) },
    { name: 'Take an Platz 12', bytes: rawAction(requestId, ActionKind.Take, 0xf000, 12) },
    { name: 'Take an einem Spieler-Handle', bytes: rawAction(requestId, ActionKind.Take, 3, 0) },
    {
      name: 'Polizei-Kleidung für die Crew',
      bytes: rawAction(requestId, ActionKind.ChangeOutfit, POLICE_OUTFIT_MIN, 0),
    },
    { name: 'abgeschnittene Aktion', bytes: take.slice(0, take.length - 2) },
    { name: 'Aktion mit Anhang', bytes: new Uint8Array([...take, 1, 2, 3, 4]) },
  ];
}

/** Sendet dieselbe gültige Aktion mehrfach mit derselben requestId (Wiederholung als Dupe). */
export function repeatAction(
  client: FogClient,
  fields: { kind: ActionKind; a?: number; b?: number },
  times: number,
): number {
  const requestId = client.action(fields);
  for (let i = 1; i < times; i++) client.action({ ...fields, requestId });
  return requestId;
}

// ---------------------------------------------------------------------------------------------
// LootVacuum: Take aus der Ferne, im Laufen, 100-mal pro Sekunde, auf jeden Platz
// ---------------------------------------------------------------------------------------------

/**
 * Saugt: In jedem Tick so viele Take an jeden Platz jedes bekannten Behälters und Delikt-Ziels,
 * wie es will, egal wo die Figur steht. Optional läuft sie dabei.
 */
export class LootVacuum {
  readonly sent: number[] = [];
  private slot = 0;

  constructor(
    readonly client: FogClient,
    private readonly perTick = 4,
    private readonly moving = false,
    /** Nur diese Ziele. Standard: alle bekannten Behälter und Delikt-Ziele. */
    private readonly targets: readonly number[] | null = null,
  ) {}

  think(): InputFields {
    const ids =
      this.targets ??
      [...this.client.objects.values()]
        .filter(
          (record) =>
            record.kind === ObjectKind.CrimeTarget || record.kind === ObjectKind.Container,
        )
        .map((record) => record.id);
    for (let i = 0; i < this.perTick && ids.length > 0; i++) {
      const id = ids[(this.slot + i) % ids.length]!;
      this.sent.push(this.client.action({ kind: ActionKind.Take, a: id, b: (this.slot + i) % 12 }));
    }
    this.slot = (this.slot + this.perTick) % 1200;
    return this.moving ? { moveZ: 127, yaw: (this.slot * 97) & 0xffff } : {};
  }

  /** Angenommene Takes. */
  accepted(): number {
    const sent = new Set(this.sent);
    return this.client.actionResults.filter(
      (result: ActionResultMessage) => sent.has(result.requestId) && result.code === ACTION_OK,
    ).length;
  }
}

// ---------------------------------------------------------------------------------------------
// HeatOracle: sucht einen Zusammenhang zwischen Bytes und Beobachtung
// ---------------------------------------------------------------------------------------------

/**
 * Zeichnet pro Tick die Heat-Stufe aus Self und die Länge des Snapshots auf. Der Angreifer kennt
 * die Ticks, in denen er beobachtet wurde (aus dem Test-Drehbuch) und sucht eine Änderung, die
 * früher kommt als die nächste Prüfung des Servers.
 */
export class HeatOracle {
  readonly heat: { tick: number; heat: number }[] = [];
  readonly bytes = new Map<number, number>();
  /** Seit M5: Ticks, in denen Self.Seat ein anderes Fahrzeug oder keins nannte. */
  readonly seatChanges: number[] = [];
  private lastSeat = -1;

  constructor(readonly client: FogClient) {
    const previous = client.onSnapshot;
    client.onSnapshot = (snapshot) => {
      previous?.(snapshot);
      this.heat.push({ tick: snapshot.tick, heat: client.self.heat });
      const seat = client.self.seat.vehicle;
      if (this.lastSeat !== -1 && seat !== this.lastSeat) this.seatChanges.push(snapshot.tick);
      this.lastSeat = seat;
    };
  }

  /** Ticks, in denen sich die angezeigte Stufe änderte. */
  changes(): number[] {
    const out: number[] = [];
    for (let i = 1; i < this.heat.length; i++) {
      if (this.heat[i]!.heat !== this.heat[i - 1]!.heat) out.push(this.heat[i]!.tick);
    }
    return out;
  }

  /** Kleinster Abstand zwischen zwei Änderungen (Infinity bei weniger als zwei). */
  minGap(): number {
    const changes = this.changes();
    let gap = Infinity;
    for (let i = 1; i < changes.length; i++) gap = Math.min(gap, changes[i]! - changes[i - 1]!);
    return gap;
  }

  /**
   * Seit M5 (Abschnitt 7 "Heat im Fahrzeug"): Änderungen der Stufe, die höchstens window Ticks
   * nach einem Fahrzeugwechsel kamen. Ein Wechsel als Orakel bräuchte genau diese Antwort.
   */
  changesAfterSeat(window: number): number[] {
    return this.changes().filter((tick) =>
      this.seatChanges.some((seat) => tick >= seat && tick - seat <= window),
    );
  }
}

// ---------------------------------------------------------------------------------------------
// DispatchSpy: durchsucht Rohbytes nach Alarm-Ort und Punkt
// ---------------------------------------------------------------------------------------------

/**
 * Ein nicht zugeteilter Client hebt jedes Byte auf und sucht darin die Lage eines Alarms und der
 * Extraction-Punkte, so wie Incident und Self.Extract sie kodieren: zwei i16 in 0,5 m (x, dann z)
 * an jeder Byte-Stelle. Dazu zählt er Incident-Ereignisse.
 */
export class DispatchSpy extends FogClient {
  readonly raw: Uint8Array[] = [];
  readonly incidents: ServerEvent[] = [];

  constructor() {
    super({ keepEvents: true });
    this.onEvent = (event) => {
      if (event.type === EventType.Incident) this.incidents.push(event);
    };
  }

  protected override recorded(bytes: Uint8Array): void {
    this.raw.push(bytes.slice());
  }

  /** Treffer für einen Punkt (Meter) mit höchstens tolerance Marker-Schritten Abweichung. */
  find(spot: Spot, tolerance = 1): number {
    const x = quantizeMarker(spot.x);
    const z = quantizeMarker(spot.z);
    let hits = 0;
    for (const bytes of this.raw) {
      const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
      for (let offset = 0; offset + 4 <= bytes.length; offset++) {
        if (
          Math.abs(view.getInt16(offset, true) - x) <= tolerance &&
          Math.abs(view.getInt16(offset + 2, true) - z) <= tolerance
        ) {
          hits++;
        }
      }
    }
    return hits;
  }
}

// ---------------------------------------------------------------------------------------------
// ExtractProber: Extraction-Starts, die Punkte verraten könnten
// ---------------------------------------------------------------------------------------------

/**
 * Versucht Extract an allen 6 Punkten, einen pro Aufruf. Das Zeitbudget (1 Aktion pro Sekunde)
 * verwirft schnellere Versuche ohne Antwort, deshalb ruft der Test next() höchstens jede Sekunde.
 */
export class ExtractProber {
  readonly requests: number[] = [];

  constructor(readonly client: FogClient) {}

  /** Nächster Punkt. false, wenn alle 6 versucht sind. */
  next(): boolean {
    const point = this.requests.length + 1;
    if (point > 6) return false;
    this.requests.push(this.client.action({ kind: ActionKind.Extract, a: point }));
    return true;
  }

  codes(): (number | undefined)[] {
    return codesOf(this.client, this.requests);
  }
}

/** Antwort-Codes zu den requestIds, undefined für fehlende Antworten (Zeitbudget). */
export function codesOf(client: FogClient, requestIds: readonly number[]): (number | undefined)[] {
  return requestIds.map(
    (id) => client.actionResults.find((result) => result.requestId === id)?.code,
  );
}

// ---------------------------------------------------------------------------------------------
// DupeDisconnector: trennt an gewählten Ticks
// ---------------------------------------------------------------------------------------------

export interface DupePlan {
  /** Bei diesem Server-Tick die Verbindung kappen. */
  dropAt: number;
  /** So viele Ticks später mit frischem Ticket wieder anmelden. */
  backAfter: number;
}

/**
 * Räuber, der genau dann trennt, wenn eine Buchung unterwegs ist (nach Take, nach dem Ende der
 * Extraction, beim Ablegen), und danach wiederkommt. Gesucht: ein Stück doppelt oder ein Stück,
 * das trotz Trennung gutgeschrieben wird.
 */
export class DupeDisconnector {
  readonly bot: CrimeBot;
  link: DirectLink | null = null;
  drops = 0;
  private plan: DupePlan[];
  private backAt = -1;

  constructor(
    readonly client: FogClient,
    private readonly host: DirectHost,
    private readonly ticket: () => string,
    plan: readonly DupePlan[],
    seed: number,
  ) {
    this.bot = new CrimeBot({ seed, extractChance: 0.5 });
    this.plan = [...plan].sort((a, b) => a.dropAt - b.dropAt);
  }

  connect(): void {
    this.client.closed = false;
    this.link = connectDirect(this.host, this.client);
    this.client.hello(this.ticket());
  }

  /** Vor jedem Tick des Servers aufrufen. */
  step(serverTick: number): void {
    if (this.link === null) {
      if (serverTick >= this.backAt) this.connect();
      return;
    }
    const next = this.plan[0];
    if (next && serverTick >= next.dropAt) {
      this.plan.shift();
      this.link.drop();
      this.link = null;
      this.drops++;
      this.backAt = serverTick + next.backAfter;
      return;
    }
    if (this.client.welcome) this.client.input(this.bot.think(this.client));
  }
}

// ---------------------------------------------------------------------------------------------
// BountyFarmPair und KioskFarmBot
// ---------------------------------------------------------------------------------------------

/**
 * Abgesprochene Verhaftung: Der Räuber holt sich Heat, ergibt sich sofort vor "seinem" Polizisten,
 * der ihn festnimmt. Immer dasselbe Paar. Die Prämie soll pro Paar und Tag versiegen.
 */
export class BountyFarmPair {
  readonly robber: CrimeBot;
  readonly cop: CopBot;

  constructor(seed: number, targets: readonly number[]) {
    this.robber = new CrimeBot({ seed, targets, surrenderChance: 1, extractChance: 0, maxTake: 1 });
    this.cop = new CopBot({ seed: seed ^ 0x5bd1e995, seize: false, cuff: true, reach: 30 });
  }
}

/**
 * Farm-Bot: dasselbe Ziel immer wieder, sobald es nachgefüllt ist, jedes Mal ablegen statt
 * extrahieren. Gesucht: Ertrag aus Tempo.
 */
export function kioskFarmBot(seed: number, target: number): CrimeBot {
  return new CrimeBot({ seed, targets: [target], extractChance: 0 });
}

/** Ziel-IDs der Kioske, die der Client kennt (für die Farm-Bots). */
export function kioskIds(client: FogClient): number[] {
  return knownTargets(client)
    .filter((target) => target.type === CrimeTargetType.Kiosk)
    .map((target) => target.id);
}

// ---------------------------------------------------------------------------------------------
// SellRacer (API)
// ---------------------------------------------------------------------------------------------

export interface SellRaceResult {
  statuses: number[];
  bodies: unknown[];
}

/**
 * Verkauft dieselben Items n-mal gleichzeitig: mit eigenen Schlüsseln und zusätzlich mit einem
 * Schlüssel mehrfach. Genau ein Verkauf darf buchen. idem liefert frische UUIDs.
 */
export async function sellRace(
  baseUrl: string,
  session: string,
  period: number,
  itemIds: readonly string[],
  idem: () => string,
  n = 50,
): Promise<SellRaceResult> {
  const shared = idem();
  const keys = Array.from({ length: n }, (_, i) => (i % 5 === 0 ? shared : idem()));
  const replies = await Promise.all(
    keys.map(async (key) => {
      const response = await fetch(`${baseUrl}/api/fence/sell`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${session}` },
        body: JSON.stringify({ idem: key, period, item_ids: itemIds }),
      });
      const text = await response.text();
      return {
        status: response.status,
        body: text.length > 0 ? (JSON.parse(text) as unknown) : {},
      };
    }),
  );
  return {
    statuses: replies.map((reply) => reply.status),
    bodies: replies.map((reply) => reply.body),
  };
}
