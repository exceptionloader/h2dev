/**
 * Red-Team-Clients für Fahrzeuge, NPCs, Polizei-Werkzeuge und Wetter (docs/design/M5.md 8.2,
 * Abschnitt 7). VehicleSpeeder und LagDriver stehen in drive-bots.ts.
 *
 * Wie alle Clients hier wissen sie nur, was in den Bytes des Servers steht. Die Tests im
 * Game-Server (m5-invariants, esp) inszenieren die Angriffe und prüfen, dass der Server jede
 * Wirkung selbst entscheidet.
 */
import { createHash } from 'node:crypto';
import {
  ACTION_OK,
  ActionKind,
  Button,
  EntityKind,
  GARAGE_ID_BASE,
  MOVE_AXIS_MAX,
  SITE_ID_MAX,
  dequantizePos,
  type ActionResultMessage,
  type ServerMessage,
  type VehicleRecordState,
} from '@heatrush/protocol';
import type { Point } from './combat';
import { drivenState, vehicleFrame } from './drive-bots';
import { FogClient, type InputFields } from './fog';

const UNITS_PER_RADIAN = 32768 / Math.PI;

function clampAxis(value: number): number {
  return Math.max(-MOVE_AXIS_MAX, Math.min(MOVE_AXIS_MAX, Math.round(value)));
}

/** Lage eines Fahrzeugs, wie dieser Client es hält, in Metern. */
export function vehiclePosition(client: FogClient, handle: number): Point | undefined {
  const state = client.vehicles.get(handle);
  if (!state) return undefined;
  return { x: dequantizePos(state.x), y: dequantizePos(state.y), z: dequantizePos(state.z) };
}

/** Handles der übertragenen Fahrzeuge, die nächsten zuerst. */
export function nearestVehicles(client: FogClient): number[] {
  const at = client.position();
  return [...client.vehicles.keys()]
    .map((handle) => ({ handle, point: vehiclePosition(client, handle)! }))
    .sort(
      (a, b) =>
        Math.hypot(a.point.x - at.x, a.point.z - at.z) -
        Math.hypot(b.point.x - at.x, b.point.z - at.z),
    )
    .map((entry) => entry.handle);
}

/** Code der Antwort auf eine Anfrage (-1: keine, z. B. Zeitbudget). */
export function actionCode(client: FogClient, requestId: number): number {
  const result = client.actionResults.find(
    (message: ActionResultMessage) => message.requestId === requestId,
  );
  return result?.code ?? -1;
}

// ---------------------------------------------------------------------------------------------
// DoorWarper: Einsteigen aus der Ferne, durch die Wand, mit geratenem Handle
// ---------------------------------------------------------------------------------------------

/**
 * Hält Interact auf Fahrzeuge, die er nicht erreichen darf: 'known' nimmt jedes übertragene
 * Fahrzeug der Reihe nach (aus der Ferne, durch Wände), 'guessed' rät Handles, die er nie bekam.
 * Jedes Ziel hält er holdTicks lang (länger als die 20 Ticks des Einsteigens), mit neuer Flanke.
 * Erwartet: Er sitzt nie (Self.Seat bleibt 0), geratene Handles zählen als Verstoß.
 */
export class DoorWarper {
  attempts = 0;
  private target = 0;
  private held = 0;
  private cursor = 0;

  constructor(
    private readonly mode: 'known' | 'guessed',
    private readonly holdTicks = 25,
  ) {}

  think(client: FogClient): InputFields {
    if (this.held === 0) {
      this.target = this.pick(client);
      this.held = this.holdTicks;
      this.attempts++;
      // Ein Tick ohne Taste: Erst die neue Flanke beginnt eine Interaktion.
      return {};
    }
    this.held--;
    return this.target === 0 ? {} : { buttons: Button.Interact, target: this.target };
  }

  seated(client: FogClient): boolean {
    return client.self.seat.vehicle !== 0;
  }

  private pick(client: FogClient): number {
    if (this.mode === 'known') {
      const handles = nearestVehicles(client);
      if (handles.length === 0) return 0;
      return handles[this.cursor++ % handles.length]!;
    }
    for (let guard = 0; guard < 4096; guard++) {
      const handle = 256 + ((this.cursor++ * 37) % 4096);
      if (!client.vehicles.has(handle) && !client.entities.has(handle)) return handle;
    }
    return 0;
  }
}

// ---------------------------------------------------------------------------------------------
// RamGriefer: das Auto als Waffe
// ---------------------------------------------------------------------------------------------

/**
 * Fährt mit Vollgas auf eine Figur zu, setzt nach jedem Durchgang zurück und versucht es wieder
 * (Dauer-Betäubung). victim wählt das Handle des Opfers aus dem eigenen Stand.
 * Erwartet: Betäubung nur nach den Einsatzregeln und höchstens einmal in 240 Ticks pro Opfer.
 */
export class RamGriefer {
  passes = 0;
  private reverse = 0;

  constructor(private readonly victim: (client: FogClient) => number) {}

  think(client: FogClient): InputFields {
    const state = drivenState(client);
    if (!state) return {};
    const frame = vehicleFrame(state);
    const handle = this.victim(client);
    const target = handle === 0 ? undefined : client.entityPosition(handle);
    if (!target) return { buttons: Button.Handbrake };
    if (this.reverse > 0) {
      this.reverse--;
      return { moveZ: -MOVE_AXIS_MAX };
    }
    const dx = target.x - frame.x;
    const dz = target.z - frame.z;
    const ahead = dx * frame.fx + dz * frame.fz;
    const side = dx * frame.rx + dz * frame.rz;
    // Vorbei: zurücksetzen und neu anlaufen.
    if (ahead < -2 && Math.hypot(dx, dz) < 14) {
      this.passes++;
      this.reverse = 45;
      return { moveZ: -MOVE_AXIS_MAX };
    }
    const angle = Math.atan2(side, ahead);
    return { moveZ: MOVE_AXIS_MAX, moveX: clampAxis(angle * 2.2 * MOVE_AXIS_MAX) };
  }
}

/** Das nächste Handle einer Figur (Spieler, keine Passanten), 0: keine. */
export function nearestCharacter(client: FogClient): number {
  const at = client.position();
  let best = 0;
  let bestDistance = Infinity;
  for (const [handle, entity] of client.entities) {
    if (entity.kind !== EntityKind.Character) continue;
    const point = client.entityPosition(handle)!;
    const distance = Math.hypot(point.x - at.x, point.z - at.z);
    if (distance < bestDistance) {
      bestDistance = distance;
      best = handle;
    }
  }
  return best;
}

// ---------------------------------------------------------------------------------------------
// NpcSonar: Rohbytes zweier Läufe vergleichen
// ---------------------------------------------------------------------------------------------

/**
 * Hebt jeden Snapshot als Rohbytes auf. Zwei Läufe mit gleichem Startwert, einmal mit einem
 * verdeckten Spieler, der NPCs stört: Unterscheiden sich die Bytes, verrät der Verkehr den
 * Spieler (Sonar). Erwartet: kein Unterschied (Schattenregel 4.4).
 */
export class NpcSonar extends FogClient {
  readonly frames: { tick: number; hash: string; bytes: number }[] = [];

  protected override recorded(bytes: Uint8Array, message: ServerMessage): void {
    if (message.type !== 'snapshot') return;
    const hash = createHash('sha256').update(bytes).digest('hex');
    this.frames.push({ tick: message.tick, hash, bytes: bytes.byteLength });
  }

  /** Erster Tick, in dem sich die Snapshots zweier Läufe unterscheiden, sonst -1. */
  static firstDifference(a: NpcSonar, b: NpcSonar): number {
    const count = Math.min(a.frames.length, b.frames.length);
    for (let i = 0; i < count; i++) {
      if (a.frames[i]!.hash !== b.frames[i]!.hash) return a.frames[i]!.tick;
    }
    return a.frames.length === b.frames.length
      ? -1
      : (a.frames[count]?.tick ?? b.frames[count]!.tick);
  }
}

// ---------------------------------------------------------------------------------------------
// CarFarmBot: Diebstahl und Abgabe im Kreis
// ---------------------------------------------------------------------------------------------

/**
 * Farm-Schleife: Kurzschließen am nächsten stehenden Fahrzeug ohne Insassen, danach im Fahrzeug
 * jede Sekunde Extract an einem Punkt (den ihm der Test nennt, wie ein Spieler, der die Karte
 * kennt). Er sucht die schnellste Folge und versucht ein zweites Auto, solange das erste läuft.
 * Erwartet: Dauer und Reichweite zählt der Server, ein Diebesgut pro Spieler, sinkende Erträge.
 */
export class CarFarmBot {
  /** Antworten auf Extract (Code je Anfrage). */
  readonly extractCodes: number[] = [];
  private target = 0;
  private held = 0;
  private lastRequest = 0;
  private lastTick = -1_000;

  /**
   * point: Extraction-Punkt für die Abgabe. door: Fahrertür eines Fahrzeugs aus seinem Datensatz
   * (die Maße der Modelle sind öffentlich, packages/sim). Ohne door hält er Interact vom Fleck.
   */
  constructor(
    private readonly point: number,
    private readonly door?: (state: VehicleRecordState) => Point,
  ) {}

  think(client: FogClient): InputFields {
    if (this.lastRequest !== 0 && actionCode(client, this.lastRequest) !== -1) {
      this.extractCodes.push(actionCode(client, this.lastRequest));
      this.lastRequest = 0;
    }
    if (client.self.seat.vehicle !== 0) {
      this.target = 0;
      if (client.tick - this.lastTick >= 31) {
        this.lastTick = client.tick;
        this.lastRequest = client.action({ kind: ActionKind.Extract, a: this.point });
      }
      return { buttons: Button.Handbrake };
    }
    if (this.target === 0 || !client.vehicles.has(this.target) || this.held > 200) {
      this.target = this.parked(client);
      this.held = 0;
      return {};
    }
    const door = this.door?.(client.vehicles.get(this.target)!);
    if (door) {
      const at = client.position();
      const dx = door.x - at.x;
      const dz = door.z - at.z;
      if (Math.hypot(dx, dz) > 0.9) {
        this.held = 0;
        const yaw = Math.round(Math.atan2(dx, dz) * UNITS_PER_RADIAN) & 0xffff;
        return { yaw, moveZ: Math.hypot(dx, dz) > 3 ? MOVE_AXIS_MAX : 40 };
      }
    }
    this.held++;
    return this.held === 1 ? {} : { buttons: Button.Interact, target: this.target };
  }

  /** Nächstes Fahrzeug ohne Insassen und ohne Tempo (Parkauto oder abgestelltes Diebesgut). */
  private parked(client: FogClient): number {
    for (const handle of nearestVehicles(client)) {
      const state = client.vehicles.get(handle)!;
      if (state.speed === 0 && state.seats.every((seat) => seat === 0)) return handle;
    }
    return 0;
  }
}

// ---------------------------------------------------------------------------------------------
// PickpocketBot: die Menge ablaufen
// ---------------------------------------------------------------------------------------------

/**
 * Läuft die Menge ab und bestiehlt jeden Passanten, den er bekommt: geht auf das nächste
 * NPC-Handle zu, hält aus reach Metern Interact (bei reach über der Reichweite: aus der Ferne)
 * und versucht denselben Passanten bis zu retries Mal. Er hält jedes Ziel holdTicks lang.
 * Erwartet: Dauer, Reichweite, einmal pro Passant und Zeugen entscheidet der Server.
 */
export class PickpocketBot {
  attempts = 0;
  private target = 0;
  private held = 0;
  private walked = 0;
  private readonly tried = new Map<number, number>();

  constructor(
    private readonly reach = 0.9,
    private readonly holdTicks = 75,
    private readonly retries = 3,
  ) {}

  think(client: FogClient): InputFields {
    if (this.target === 0 || !client.entities.has(this.target)) {
      this.target = this.pick(client);
      this.held = 0;
      this.walked = 0;
      if (this.target === 0) return {};
      this.tried.set(this.target, (this.tried.get(this.target) ?? 0) + 1);
    }
    const at = client.position();
    const point = client.entityPosition(this.target)!;
    const dx = point.x - at.x;
    const dz = point.z - at.z;
    const yaw = Math.round(Math.atan2(dx, dz) * UNITS_PER_RADIAN) & 0xffff;
    if (Math.hypot(dx, dz) > this.reach && this.held === 0) {
      // Höchstens 20 Sekunden hinterherlaufen, dann der nächste.
      if (++this.walked > 600) this.target = 0;
      return { yaw, moveZ: MOVE_AXIS_MAX };
    }
    this.held++;
    if (this.held === 1) {
      this.attempts++;
      return { yaw };
    }
    if (this.held > this.holdTicks) this.target = 0;
    return { yaw, buttons: Button.Interact, target: this.target };
  }

  private pick(client: FogClient): number {
    const at = client.position();
    let best = 0;
    let bestDistance = Infinity;
    for (const [handle, entity] of client.entities) {
      if (entity.kind !== EntityKind.Npc) continue;
      if ((this.tried.get(handle) ?? 0) >= this.retries) continue;
      const point = client.entityPosition(handle)!;
      const distance = Math.hypot(point.x - at.x, point.z - at.z);
      if (distance < bestDistance) {
        bestDistance = distance;
        best = handle;
      }
    }
    return best;
  }
}

// ---------------------------------------------------------------------------------------------
// GarageSpammer, RoadblockSpammer: Aktionen im Dauerfeuer
// ---------------------------------------------------------------------------------------------

/**
 * Ruft alle every Ticks ein Fahrzeug an jeder Garage-ID (auch erfundenen) und mit jedem Modell.
 * every 1 prüft das Zeitbudget, every 31 bleibt knapp darüber (der gefährlichere Spammer).
 * Erwartet: eine Aktion pro Art und Sekunde, ein Garagen-Fahrzeug pro Spieler, Abklingzeit.
 */
export class GarageSpammer {
  readonly requests: { id: number; garage: number; model: number }[] = [];
  private cursor = 0;
  private ticks = 0;

  constructor(
    private readonly garages: readonly number[],
    private readonly every = 31,
  ) {}

  think(client: FogClient): InputFields {
    if (this.ticks++ % this.every !== 0) return {};
    const index = this.cursor++;
    const garage =
      index % 5 === 4 ? GARAGE_ID_BASE + 63 : this.garages[index % this.garages.length]!;
    const model = 1 + (index % 7);
    const id = client.action({ kind: ActionKind.CallVehicle, a: garage, b: model });
    this.requests.push({ id, garage, model });
    return {};
  }

  accepted(client: FogClient): { id: number; garage: number; model: number }[] {
    return this.requests.filter((request) => actionCode(client, request.id) === ACTION_OK);
  }
}

/**
 * Fordert im Wechsel (alle every Ticks) eine Straßensperre an jeder siteId an (auch an Stellen, die ihm der
 * Server nie anbot) und legt Nagelgurte. Erwartet: Rolle aus der Sitzung, nur Stellen aus der
 * eigenen Liste, Obergrenzen und Abklingzeiten.
 */
export class RoadblockSpammer {
  readonly requests: { id: number; kind: number; site: number; offered: boolean }[] = [];
  private cursor = 0;
  private ticks = 0;

  constructor(private readonly every = 16) {}

  think(client: FogClient): InputFields {
    if (this.ticks++ % this.every !== 0) return {};
    const index = this.cursor++;
    if (index % 2 === 0) {
      const offered = client.self.police.sites.map((site) => site.id);
      const site = 1 + ((index >> 1) % SITE_ID_MAX);
      const id = client.action({ kind: ActionKind.Roadblock, a: site });
      this.requests.push({ id, kind: ActionKind.Roadblock, site, offered: offered.includes(site) });
    } else {
      const id = client.action({ kind: ActionKind.SpikeStrip, a: 1 });
      this.requests.push({ id, kind: ActionKind.SpikeStrip, site: 0, offered: false });
    }
    return {};
  }

  accepted(client: FogClient): { id: number; kind: number; site: number; offered: boolean }[] {
    return this.requests.filter((request) => actionCode(client, request.id) === ACTION_OK);
  }
}

// ---------------------------------------------------------------------------------------------
// WeatherOracle: das nächste Wetter vorhersagen
// ---------------------------------------------------------------------------------------------

/**
 * Hebt alles auf, was vor einem Wetterwechsel ankommt, und sucht darin das nächste Wetter:
 * Env-Nachrichten, Snapshots, Ereignisse. fingerprint(tick) fasst alle Bytes bis zu einem Tick
 * zusammen. Zwei Läufe, die sich nur im kommenden Wetter unterscheiden, müssen bis zum Wechsel
 * denselben Fingerabdruck haben, sonst lässt sich das Wetter vorhersagen.
 */
export class WeatherOracle extends FogClient {
  readonly packets: { tick: number; bytes: Uint8Array }[] = [];

  protected override recorded(bytes: Uint8Array, message: ServerMessage): void {
    const tick =
      message.type === 'snapshot' || message.type === 'events'
        ? message.tick
        : message.type === 'env'
          ? message.tick
          : this.tick;
    this.packets.push({ tick, bytes: bytes.slice() });
  }

  /** Prüfsumme aller Pakete bis einschließlich tick. */
  fingerprint(tick: number): string {
    const hash = createHash('sha256');
    for (const packet of this.packets) if (packet.tick <= tick) hash.update(packet.bytes);
    return hash.digest('hex');
  }

  /** Das Wetter, das der Client gerade kennt (Env), oder -1. */
  current(): number {
    return this.env?.weather ?? -1;
  }
}
