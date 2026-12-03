/**
 * `pnpm bots:drive --url`: Bots über echte WebSockets an einem laufenden Server mit Port Solano
 * (LEVEL_ID=4), neben dem Browser des Auftraggebers (docs/design/M5.md 1.3). Jeder Bot ist ein
 * ehrlicher FogClient: Anmeldung mit Ticket über Hello wie jeder Client, eine Eingabe pro Tick,
 * nur Wissen aus den Bytes des Servers und aus öffentlichen Kartendaten. Der Server hat keinen
 * Zugang nur für Bots.
 *
 * Über die Leitung kann niemand Bots an einen Kurs setzen. Fahrer sind darum Polizisten: Sie gehen
 * vom Spawn zur nächsten Polizei-Garage, rufen dort den Dienstwagen (CallVehicle, Modell 5, wie
 * die Taste im Client), steigen über die Fahrertür ein und fahren über das Straßennetz in den
 * Bezirk --district, dort dessen Fahrspur-Kurse. Wer in 90 Sekunden keinen Wagen hat, geht zu Fuß.
 * Fußgänger gehen über die Gehwege in den Bezirk und dort im Kreis.
 *
 * Alle 10 Sekunden steht eine Zeile mit den Werten der Clients im Terminal: RTT (Eingabe bis
 * Snapshot desselben Ticks, wie die Anzeige im Client, mit dem Vorlauf der Eingabe), empfangene
 * Bytes und Snapshots pro Client.
 */
import { randomBytes } from 'node:crypto';
import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { PORT_SOLANO_MARKS, type GarageMark } from '@heatrush/content';
import {
  ACTION_OK,
  ActionError,
  ActionKind,
  Button,
  GARAGE_ID_BASE,
  GarageType,
  TICK_MS,
  TICK_RATE,
  dequantizePos,
  type VehicleRecordState,
} from '@heatrush/protocol';
import {
  FogClient,
  RouteDriver,
  connectWs,
  drivenState,
  waitUntil,
  type InputFields,
  type RoutePoint,
  type WsLink,
} from '@heatrush/redteam';
import { issueTicket, type TicketSide } from '@heatrush/session';
import { VEHICLES } from '@heatrush/sim';
import type { DriveArgs } from './drive-args';
import { RouteWalker, districtSidewalks, percentiles, type Brain } from './fleet';
import { writeMeasurement } from './load';
import { REPO_ROOT, circuitRoute, districtCircuits } from './portsolano';
import { DRIVE_OFFSET, WALK_OFFSET, streetRoute } from './streets';

const UNITS_PER_RADIAN = 32768 / Math.PI;
/** Dienstwagen der Polizei (packages/sim). */
const SERVICE_CAR = 5;
/** Vorlauf der Eingaben in Echtzeit (FogClientOptions.inputLead). */
const INPUT_LEAD = 3;
/** So lange darf der Weg zum eigenen Wagen dauern, dann geht der Bot zu Fuß. */
const CAR_DEADLINE_TICKS = 90 * TICK_RATE;
/** So lange wartet ein Fahrer vor der Säule darauf, dass der Server ihm die Garage überträgt. */
const GARAGE_SIGHT_TICKS = 10 * TICK_RATE;
/** Ab hier gilt die Anfahrt als geschafft, der Bot wechselt auf den Kurs des Bezirks. */
const ARRIVED_DISTANCE = 15;

type Phase =
  'start' | 'toGarage' | 'call' | 'callResult' | 'waitCar' | 'toDoor' | 'enter' | 'drive' | 'walk';

/** Phasen für die Zeile im Terminal. */
const PHASE_NAMES: Readonly<Record<Phase, string>> = {
  start: 'angemeldet',
  toGarage: 'zur Garage',
  call: 'an der Garage',
  callResult: 'an der Garage',
  waitCar: 'wartet auf den Wagen',
  toDoor: 'zur Tür',
  enter: 'steigt ein',
  drive: 'fährt',
  walk: 'geht',
};

function distance(a: RoutePoint, b: RoutePoint): number {
  return Math.hypot(a.x - b.x, a.z - b.z);
}

function yawTo(from: RoutePoint, to: RoutePoint): number {
  return Math.round(Math.atan2(to.x - from.x, to.z - from.z) * UNITS_PER_RADIAN) & 0xffff;
}

/** Nächster Punkt einer Strecke zu p. */
function nearestOf(route: readonly RoutePoint[], p: RoutePoint): RoutePoint {
  let best = route[0]!;
  for (const point of route) if (distance(point, p) < distance(best, p)) best = point;
  return best;
}

/** Richtung vorn und rechts eines Winkels in Einheiten (0 = +z, 16384 = +x). */
function axes(yawUnits: number): { fx: number; fz: number; rx: number; rz: number } {
  const angle = yawUnits / UNITS_PER_RADIAN;
  return { fx: Math.sin(angle), fz: Math.cos(angle), rx: Math.cos(angle), rz: -Math.sin(angle) };
}

/** Geht Punkte der Reihe nach ab (ohne Kreis). Leer heißt: angekommen. */
function follow(client: FogClient, legs: RoutePoint[], tolerance = 0.35): InputFields {
  const at = client.position();
  while (legs.length > 0 && distance(at, legs[0]!) < tolerance) legs.shift();
  const target = legs[0];
  if (!target) return {};
  return { moveZ: distance(at, target) < 1.2 ? 64 : 127, yaw: yawTo(at, target) };
}

/** Eine Anfahrt über das Straßennetz, danach ein Kurs im Kreis. */
class TransitDriver implements Brain {
  private transit: RouteDriver | null;
  private readonly end: RoutePoint | null;
  private readonly circuit: RouteDriver;

  constructor(transit: RoutePoint[], circuit: readonly RoutePoint[], cruise: number) {
    this.transit = transit.length >= 3 ? new RouteDriver({ route: transit, cruise }) : null;
    this.end = transit[transit.length - 1] ?? null;
    this.circuit = new RouteDriver({ route: circuit, cruise });
  }

  get onCircuit(): boolean {
    return this.transit === null;
  }

  think(client: FogClient): InputFields {
    const state = drivenState(client);
    if (this.transit && state && this.end && distance(state, this.end) < ARRIVED_DISTANCE) {
      this.transit = null;
    }
    return (this.transit ?? this.circuit).think(client);
  }
}

class TransitWalker implements Brain {
  private readonly walker: RouteWalker;

  constructor(
    private readonly legs: RoutePoint[],
    circuit: readonly RoutePoint[],
  ) {
    this.walker = new RouteWalker(circuit);
  }

  think(client: FogClient): InputFields {
    if (this.legs.length > 0) {
      const input = follow(client, this.legs, 1.5);
      if (this.legs.length > 0) return input;
    }
    return this.walker.think(client);
  }
}

export interface WsBotOptions {
  index: number;
  /** Laufende Nummer unter den Fahrern, sonst -1. */
  driverIndex: number;
  walkerIndex: number;
  district: DriveArgs['district'];
}

/** Ein Bot an einem laufenden Server. */
export class WsBot {
  readonly client = new FogClient({ inputLead: INPUT_LEAD });
  phase: Phase = 'start';
  /** Warum ein Fahrer aufgegeben hat und zu Fuß geht, sonst null. */
  gaveUp: string | null = null;
  link: WsLink | null = null;
  private readonly sent = new Map<number, number>();
  private readonly rtt: number[] = [];
  private steps = 0;
  private deadline = 0;
  private retryAt = 0;
  private request = -1;
  private requestAt = 0;
  private arrivedAt = 0;
  private legs: RoutePoint[] = [];
  private garage: { id: number; mark: GarageMark } | null = null;
  private car = 0;
  private brain: Brain | null = null;
  private lastAt: RoutePoint | null = null;
  private moved = 0;

  constructor(private readonly options: WsBotOptions) {
    this.client.onSnapshot = (snapshot) => {
      const sentAt = this.sent.get(snapshot.tick);
      if (sentAt !== undefined) this.rtt.push(performance.now() - sentAt);
      for (const tick of this.sent.keys()) if (tick <= snapshot.tick) this.sent.delete(tick);
    };
  }

  get driver(): boolean {
    return this.options.driverIndex >= 0;
  }

  /** Sitzt am Steuer seines Wagens. */
  get driving(): boolean {
    return drivenState(this.client) !== null;
  }

  /** Seit dem letzten Aufruf zurückgelegte Meter laut Server (zu Fuß oder im Wagen). */
  drainMoved(): number {
    const moved = this.moved;
    this.moved = 0;
    return moved;
  }

  /** RTT-Messungen seit dem letzten Aufruf. */
  drainRtt(): number[] {
    return this.rtt.splice(0, this.rtt.length);
  }

  /** Ein Tick: Eingabe aus dem Zustand des Clients senden. */
  step(): void {
    const client = this.client;
    if (client.closed || client.kicked || !client.welcome || client.tick === 0) return;
    this.steps++;
    const at = drivenState(client) ?? client.position();
    if (this.lastAt) this.moved += distance(this.lastAt, at);
    this.lastAt = { x: at.x, z: at.z };
    const tick = client.input(this.think());
    this.sent.set(tick, performance.now());
  }

  private think(): InputFields {
    const client = this.client;
    switch (this.phase) {
      case 'start':
        if (this.driver) this.toGarage();
        else this.walk();
        return {};
      case 'toGarage': {
        if (this.late()) return {};
        const input = follow(client, this.legs);
        if (this.legs.length === 0) {
          this.phase = 'call';
          this.arrivedAt = this.steps;
        }
        return input;
      }
      case 'call': {
        if (this.late() || this.steps < this.retryAt) return {};
        const garage = this.garage!;
        // Nur eine Garage, die der Server diesem Client überträgt, nimmt den Ruf an.
        if (!client.objects.has(garage.id)) {
          // Steht der Bot davor und bekommt sie trotzdem nicht, wird das nichts mehr.
          if (this.steps - this.arrivedAt > GARAGE_SIGHT_TICKS)
            this.giveUp('Garage nie übertragen');
          else this.retryAt = this.steps + TICK_RATE / 2;
          return {};
        }
        this.request = client.action({
          kind: ActionKind.CallVehicle,
          a: garage.id,
          b: SERVICE_CAR,
        });
        this.requestAt = this.steps;
        this.phase = 'callResult';
        return {};
      }
      case 'callResult': {
        if (this.late()) return {};
        const result = client.actionResults.find((message) => message.requestId === this.request);
        if (result === undefined) {
          if (this.steps - this.requestAt > 3 * TICK_RATE) this.phase = 'call';
          return {};
        }
        if (result.code === ACTION_OK) {
          this.phase = 'waitCar';
          this.retryAt = this.steps + 4 * TICK_RATE;
        } else {
          // Stellplatz belegt (ein anderer Fahrer steht noch dort), Abklingzeit, beschäftigt:
          // später noch einmal. Abgelehnt heißt hier meist: Garage noch nicht übertragen.
          this.phase = 'call';
          this.retryAt = this.steps + (result.code === ActionError.Unavailable ? 2 : 1) * TICK_RATE;
        }
        return {};
      }
      case 'waitCar': {
        if (this.late()) return {};
        const found = this.carAtBay();
        if (found !== null) {
          this.car = found.handle;
          this.legs = this.doorLegs(found.record);
          this.phase = 'toDoor';
        } else if (this.steps > this.retryAt) {
          this.phase = 'call';
        }
        return {};
      }
      case 'toDoor': {
        if (this.late()) return {};
        if (!client.vehicles.has(this.car)) {
          this.phase = 'call';
          return {};
        }
        const input = follow(client, this.legs, 0.3);
        if (this.legs.length === 0) {
          this.phase = 'enter';
          this.retryAt = this.steps + 2 * TICK_RATE;
        }
        return input;
      }
      case 'enter': {
        if (this.late()) return {};
        if (this.driving) {
          this.drive();
          return {};
        }
        const record = client.vehicles.get(this.car);
        if (record === undefined || this.steps > this.retryAt) {
          this.phase = record === undefined ? 'call' : 'toDoor';
          if (record !== undefined) this.legs = this.doorLegs(record);
          return {};
        }
        return { buttons: Button.Interact, target: this.car };
      }
      case 'drive':
      case 'walk':
        return this.brain!.think(client);
    }
  }

  /** Frist für den eigenen Wagen abgelaufen: zu Fuß weiter. */
  private late(): boolean {
    if (this.steps <= this.deadline) return false;
    this.giveUp('Frist abgelaufen');
    return true;
  }

  private giveUp(reason: string): void {
    this.gaveUp = reason;
    this.walk();
  }

  /** Nächste Polizei-Garage vom Spawn aus, Fahrer verteilen sich auf die nahen. */
  private toGarage(): void {
    const at = this.client.position();
    const police = PORT_SOLANO_MARKS.garages
      .map((mark, index) => ({ id: GARAGE_ID_BASE + index, mark }))
      .filter((garage) => garage.mark.type === GarageType.Police)
      .map((garage) => ({
        ...garage,
        distance: distance(at, { x: garage.mark.terminal[0], z: garage.mark.terminal[2] }),
      }))
      .sort((a, b) => a.distance - b.distance);
    const nearest = police[0]!.distance;
    const near = police.filter((garage) => garage.distance < nearest + 60);
    const garage = near[this.options.driverIndex % near.length]!;
    this.garage = garage;
    const { fx, fz } = axes(garage.mark.bayYaw);
    const [tx, , tz] = garage.mark.terminal;
    // Vor die Säule mit dem Bedienfeld (1 m davor), von vorn kommend.
    this.legs = [
      { x: tx + fx * 5, z: tz + fz * 5 },
      { x: tx + fx, z: tz + fz },
    ];
    this.deadline = this.steps + CAR_DEADLINE_TICKS;
    this.phase = 'toGarage';
  }

  /** Der gerufene Wagen: Modell 5 auf dem Stellplatz der Garage, noch leer. */
  private carAtBay(): { handle: number; record: VehicleRecordState } | null {
    const bay = this.garage!.mark.bay;
    for (const [handle, record] of this.client.vehicles) {
      if (record.model !== SERVICE_CAR || record.seats.some((seat) => seat !== 0)) continue;
      const x = dequantizePos(record.x);
      const z = dequantizePos(record.z);
      if (Math.hypot(x - bay[0], z - bay[2]) < 1) return { handle, record };
    }
    return null;
  }

  /**
   * Weg zur Fahrertür (Türpunkt aus packages/sim, 0,5 m weiter außen): Steht der Bot auf der
   * anderen Seite, geht er vorn um den Wagen herum (hinten steht die Garage).
   */
  private doorLegs(record: VehicleRecordState): RoutePoint[] {
    const def = VEHICLES[SERVICE_CAR];
    const position = { x: dequantizePos(record.x), z: dequantizePos(record.z) };
    const { fx, fz, rx, rz } = axes(record.yaw);
    const local = def.doorPos[0]!;
    const side = Math.sign(local.x) || 1;
    const toWorld = (u: number, v: number): RoutePoint => ({
      x: position.x + rx * u + fx * v,
      z: position.z + rz * u + fz * v,
    });
    const at = this.client.position();
    const u = (at.x - position.x) * rx + (at.z - position.z) * rz;
    const stand = toWorld(local.x + side * 0.5, local.z);
    if (Math.sign(u) === side && Math.abs(u) > def.half.x) return [stand];
    const front = def.half.z + 1.2;
    const wide = def.half.x + 1;
    return [toWorld(-side * wide, front), toWorld(side * wide, front), stand];
  }

  /** Am Steuer: über die Straßen in den Bezirk, dann einer seiner Kurse. */
  private drive(): void {
    const state = drivenState(this.client)!;
    const circuits = districtCircuits(this.options.district);
    const circuit = circuitRoute(circuits[this.options.driverIndex % circuits.length]!);
    const frame = { x: state.x, z: state.z };
    const forward = this.garage ? axes(this.garage.mark.bayYaw) : { fx: 0, fz: 0 };
    const exit = { x: frame.x + forward.fx * 8, z: frame.z + forward.fz * 8 };
    const transit = [exit, ...streetRoute(exit, nearestOf(circuit, frame), DRIVE_OFFSET)];
    this.brain = new TransitDriver(transit, circuit, 9 + (this.options.index % 5));
    this.phase = 'drive';
  }

  /** Zu Fuß: über die Gehwege in den Bezirk, dann einer seiner Gehweg-Kurse. */
  private walk(): void {
    const at = this.client.position();
    const sidewalks = districtSidewalks(this.options.district);
    const k =
      Math.max(0, this.options.walkerIndex) + (this.gaveUp !== null ? this.options.index : 0);
    const circuit = circuitRoute(sidewalks[k % sidewalks.length]!, 3);
    const legs = streetRoute(at, nearestOf(circuit, at), WALK_OFFSET);
    this.brain = new TransitWalker(legs, circuit);
    this.phase = 'walk';
  }
}

/** Geheimnis des Servers: SESSION_SECRET aus der Umgebung, sonst aus der .env im Repo. */
function sessionSecret(): string {
  const file = resolve(REPO_ROOT, '.env');
  if (!process.env.SESSION_SECRET && existsSync(file)) process.loadEnvFile(file);
  const secret = process.env.SESSION_SECRET ?? '';
  if (secret.length < 32) {
    throw new Error(
      'SESSION_SECRET fehlt: bots:drive --url braucht dasselbe Geheimnis wie der Server ' +
        '(Umgebung oder .env im Repo, mindestens 32 Zeichen)',
    );
  }
  return secret;
}

async function joinBot(
  bot: WsBot,
  url: string,
  origin: string | null,
  ticket: string,
): Promise<void> {
  const link = await connectWs(url, bot.client, origin ?? undefined);
  bot.link = link;
  bot.client.hello(ticket);
  await waitUntil(() => bot.client.welcome !== null || bot.client.closed, 10_000);
  if (!bot.client.welcome) {
    link.close();
    const reason = bot.client.kicked ? ` (Kick ${bot.client.kicked.reason})` : '';
    throw new Error(`Der Server hat die Anmeldung abgelehnt${reason}`);
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, Math.max(0, ms)));
}

/** Der Lauf über WebSocket bis --minutes oder Ctrl+C. */
export async function runDriveWs(args: DriveArgs): Promise<void> {
  const url = args.url!;
  const secret = sessionSecret();
  const run = randomBytes(3).toString('hex');
  const bots: WsBot[] = [];
  let stopped = false;
  const stop = (): void => {
    stopped = true;
  };
  process.once('SIGINT', stop);
  process.once('SIGTERM', stop);
  try {
    for (let index = 0; index < args.bots && !stopped; index++) {
      const driver = index < args.drivers;
      const bot = new WsBot({
        index,
        driverIndex: driver ? index : -1,
        walkerIndex: driver ? -1 : index - args.drivers,
        district: args.district,
      });
      // Fahrer sind Polizisten (Dienstwagen ohne Kauf), Fußgänger im Wechsel Crew und Polizei.
      const side: TicketSide = driver || index % 2 === 1 ? 'police' : 'crew';
      const uid = `bot-drive-${run}-${index}`;
      await joinBot(
        bot,
        url,
        args.origin,
        issueTicket({ uid, name: `Bot ${index}`, secret, side }),
      );
      bots.push(bot);
    }
    console.log(
      `${bots.length} Bots an ${url} (${args.drivers} sollen fahren), Ziel Bezirk ` +
        `${args.district}, ${args.minutes} min. Ctrl+C beendet.`,
    );
    const total = Math.round(args.minutes * 60 * TICK_RATE);
    const started = performance.now();
    let windowStart = started;
    let lastBytes = 0;
    let lastSnapshots = 0;
    const allRtt: number[] = [];
    const lines: object[] = [];
    for (let step = 0; step < total && !stopped; step++) {
      const wait = started + step * TICK_MS - performance.now();
      // Auch ohne Wartezeit einmal an die Ereignisschleife: Dort kommen die Snapshots an.
      await sleep(wait);
      for (const bot of bots) bot.step();
      const now = performance.now();
      if (now - windowStart < 10_000 && step + 1 < total) continue;
      const seconds = (now - windowStart) / 1000;
      windowStart = now;
      const rtt = bots.flatMap((bot) => bot.drainRtt());
      allRtt.push(...rtt);
      const p = percentiles(rtt);
      const bytes = bots.reduce((sum, bot) => sum + bot.client.bytesReceived, 0);
      const snapshots = bots.reduce((sum, bot) => sum + bot.client.snapshots, 0);
      const open = bots.filter((bot) => !bot.client.closed && !bot.client.kicked).length;
      const phases: Record<string, number> = {};
      for (const bot of bots) {
        const name = PHASE_NAMES[bot.phase];
        phases[name] = (phases[name] ?? 0) + 1;
      }
      const line = {
        seconds: Math.round((now - started) / 1000),
        open,
        driving: bots.filter((bot) => bot.driving).length,
        phases,
        metersPerBot: bots.reduce((sum, bot) => sum + bot.drainMoved(), 0) / bots.length,
        rttP50: p.p50,
        rttP99: p.p99,
        kBps: (bytes - lastBytes) / seconds / Math.max(1, open) / 1000,
        snapshotsPerSecond: (snapshots - lastSnapshots) / seconds / Math.max(1, open),
        protocolErrors: bots.reduce((sum, bot) => sum + bot.client.protocolErrors, 0),
      };
      lastBytes = bytes;
      lastSnapshots = snapshots;
      lines.push(line);
      console.log(
        `${String(line.seconds).padStart(5)} s: ${open}/${bots.length} verbunden, ` +
          `${line.driving} am Steuer, im Mittel ${line.metersPerBot.toFixed(0)} m bewegt; RTT p50 ${p.p50.toFixed(0)} ms, p99 ${p.p99.toFixed(0)} ms; ` +
          `${line.kBps.toFixed(1)} kB/s und ${line.snapshotsPerSecond.toFixed(1)} Snapshots/s ` +
          `pro Client; Protokollfehler ${line.protocolErrors}; ` +
          Object.entries(phases)
            .map(([name, n]) => `${n} ${name}`)
            .join(', '),
      );
    }
    const p = percentiles(allRtt);
    const result = {
      url,
      bots: bots.length,
      drivers: args.drivers,
      district: args.district,
      driving: bots.filter((bot) => bot.driving).length,
      gaveUp: Object.fromEntries(
        [...new Set(bots.map((bot) => bot.gaveUp).filter((reason) => reason !== null))].map(
          (reason) => [reason, bots.filter((bot) => bot.gaveUp === reason).length],
        ),
      ),
      rtt: p,
      kicked: bots.filter((bot) => bot.client.kicked).length,
      closed: bots.filter((bot) => bot.client.closed).length,
      protocolErrors: bots.reduce((sum, bot) => sum + bot.client.protocolErrors, 0),
      lines,
    };
    writeMeasurement('bots-drive-ws', result);
    console.log(
      `Ende: ${result.driving} am Steuer, ohne Wagen ${JSON.stringify(result.gaveUp)}, RTT p50 ` +
        `${p.p50.toFixed(0)} ms, p99 ${p.p99.toFixed(0)} ms, ${result.kicked} Rauswürfe, ` +
        `${result.protocolErrors} Protokollfehler. Messung: ` +
        'node_modules/.cache/heatrush/bots-drive-ws.json',
    );
  } finally {
    process.off('SIGINT', stop);
    process.off('SIGTERM', stop);
    for (const bot of bots) bot.link?.close();
  }
}
