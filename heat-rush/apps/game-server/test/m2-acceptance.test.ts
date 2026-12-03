/**
 * Abnahme M2 über echte WebSockets mit echten GameClient-Instanzen (Prompt Kapitel 12, M2.md
 * Abschnitt 6): Rückstoß, Lag Compensation mit verzögerter Leitung, Verhaftung mit Taser und mit
 * Ergeben, Reconnect. Die tick-genauen Varianten derselben Abläufe stehen in
 * combat-acceptance.test.ts und arrest.test.ts.
 */
import {
  JsonLinesShotSink,
  MemoryShotSink,
  parseJsonLine,
  type ShotRecord,
} from '@heatrush/anticheat';
import { GameClient, type InputSample, type SocketLike } from '@heatrush/client-core';
import { GRAYBOX_LEVEL, type Side } from '@heatrush/content';
import {
  ArrestKind,
  Button,
  EventType,
  HitZone,
  PlayerStatus,
  SelfFlag,
  isHandle,
  type ServerEvent,
} from '@heatrush/protocol';
import { anglesTo, type Angles } from '@heatrush/redteam';
import { issueTicket, type TicketSide } from '@heatrush/session';
import {
  CAMERA,
  LOADOUTS,
  SimWorld,
  WEAPONS,
  WeaponId,
  applyAngles,
  cameraPosition,
  recoilOffset,
  type Vec3,
} from '@heatrush/sim';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import WebSocket from 'ws';
import {
  JAIL_TICKS,
  MAX_REWIND_TICKS,
  MemoryTelemetry,
  startGameServer,
  type GameServer,
  type GameServerOptions,
  type InterestSystem,
  type RandomSource,
} from '../src/index';
import { SECRET } from './helpers';

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

const NEUTRAL: InputSample = {
  moveX: 0,
  moveZ: 0,
  yaw: 0,
  pitch: 0,
  buttons: 0,
  slot: 0,
  target: 0,
};
const NORTH = 0;
const SOUTH = 32768;
const CHEST = 1.2;

/**
 * Verzögert beide Richtungen einer echten WebSocket-Verbindung um delayMs (Umlaufzeit also
 * 2 × delayMs). Gleich lange Zeitgeber laufen in Node in der Reihenfolge ihres Anlegens: Die
 * Reihenfolge der Nachrichten bleibt, wie bei TCP.
 */
class DelayedSocket implements SocketLike {
  binaryType = 'arraybuffer';
  onopen: ((event: never) => void) | null = null;
  onmessage: ((event: never) => void) | null = null;
  onclose: ((event: never) => void) | null = null;
  onerror: ((event: never) => void) | null = null;

  constructor(
    private readonly socket: WebSocket,
    private readonly delayMs: number,
  ) {
    socket.binaryType = 'arraybuffer';
    socket.onopen = () => this.onopen?.(undefined as never);
    socket.onmessage = (event) => {
      const data = event.data;
      this.later(() => this.onmessage?.({ data } as never));
    };
    socket.onclose = () => this.later(() => this.onclose?.(undefined as never));
    socket.onerror = () => this.later(() => this.onerror?.(undefined as never));
  }

  get readyState(): number {
    return this.socket.readyState;
  }

  send(data: Uint8Array): void {
    const copy = data.slice();
    this.later(() => {
      if (this.socket.readyState === WebSocket.OPEN) this.socket.send(copy);
    });
  }

  close(): void {
    this.socket.terminate();
  }

  private later(callback: () => void): void {
    if (this.delayMs <= 0) callback();
    else setTimeout(callback, this.delayMs);
  }
}

/** Jeder Wurf liefert denselben Wert: Die Streuung hängt dann nur noch vom Feuerstoß ab. */
class ConstantRandom implements RandomSource {
  next(): number {
    return 0.73;
  }

  int(max: number): number {
    return Math.floor(0.73 * max);
  }
}

interface Running {
  server: GameServer;
  telemetry: MemoryTelemetry;
  url: string;
}

interface Driven {
  readonly uid: string;
  /** Der Server, mit dem dieser Client verbunden ist. */
  readonly running: Running;
  client: GameClient;
  /** Eingabe für jeden Tick, solange sample nicht gesetzt ist. */
  input: InputSample;
  /** Eingabe pro Tick aus dem, was der Client gerade darstellt (nowMs von update()). */
  sample: ((tick: number, nowMs: number) => InputSample) | null;
  readonly events: ServerEvent[];
  stop(): void;
}

let world: SimWorld;
const servers: Running[] = [];
const drivenClients: Driven[] = [];

beforeAll(async () => {
  world = await SimWorld.create(GRAYBOX_LEVEL);
});

afterAll(() => {
  world.dispose();
});

afterEach(async () => {
  for (const entry of drivenClients.splice(0)) entry.stop();
  for (const running of servers.splice(0)) await running.server.close();
});

async function startServer(options: Partial<GameServerOptions> = {}): Promise<Running> {
  const telemetry = new MemoryTelemetry();
  const server = await startGameServer({
    host: '127.0.0.1',
    port: 0,
    path: '/ws',
    sessionSecret: SECRET,
    maxPlayers: 16,
    levelId: GRAYBOX_LEVEL.id,
    allowedOrigins: null,
    requireDiscordTickets: false,
    telemetry,
    ...options,
  });
  const running = { server, telemetry, url: `ws://127.0.0.1:${server.port}/ws` };
  servers.push(running);
  return running;
}

/** Startet einen echten GameClient und ruft update() alle 5 ms auf. */
function drive(
  running: Running,
  uid: string,
  options: { side?: TicketSide; delayMs?: number; party?: number } = {},
): Driven {
  const ws = new WebSocket(running.url);
  const socket = options.delayMs ? new DelayedSocket(ws, options.delayMs) : ws;
  const events: ServerEvent[] = [];
  const client = new GameClient({
    socket,
    ticket: issueTicket({
      uid,
      name: uid,
      secret: SECRET,
      side: options.side ?? 'crew',
      ...(options.party === undefined ? {} : { party: options.party }),
    }),
    world,
    onEvent: (event) => events.push(event),
  });
  const entry: Driven = {
    uid,
    running,
    client,
    input: { ...NEUTRAL },
    sample: null,
    events,
    stop: () => {
      clearInterval(timer);
      client.close();
    },
  };
  const timer = setInterval(() => {
    const now = performance.now();
    client.update(now, (tick) => (entry.sample ? entry.sample(tick, now) : entry.input));
  }, 5);
  drivenClients.push(entry);
  return entry;
}

async function waitUntil(condition: () => boolean, what: string, timeoutMs = 5000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!condition()) {
    if (Date.now() > deadline) throw new Error(`Zeitüberschreitung: ${what}`);
    await sleep(5);
  }
}

async function ready(...clients: Driven[]): Promise<void> {
  await waitUntil(
    () =>
      clients.every((d) => d.client.status === 'playing' && d.client.stats.snapshotsReceived > 10),
    'Clients spielen',
  );
}

function figure(running: Running, driven: Driven) {
  return running.server.shard.getPlayerByUid(driven.uid)!;
}

/**
 * Handle, unter dem viewer das Ziel gerade bekommt (0 = gar nicht). Ein Client kennt andere
 * Figuren nur so. Welche Figur hinter einem Handle steckt, weiß allein der Server: Der Test
 * fragt ihn, ein echter Client wählt sein Ziel aus dem, was er sieht.
 */
function handleFor(viewer: Driven, target: Driven): number {
  const shard = viewer.running.server.shard;
  return shard.world
    .system<InterestSystem>('interest')
    .handleOf(figure(viewer.running, viewer), figure(target.running, target));
}

/** Stellt eine Figur auf den Boden (Testabkürzung statt hinlaufen). */
function place(running: Running, driven: Driven, x: number, z: number): void {
  figure(running, driven).state = { x, y: 0.05, z, vx: 0, vy: 0, vz: 0, flags: 0 };
}

/** Winkel, mit denen das Fadenkreuz der Kamera aus packages/sim genau auf point zeigt. */
function aimAt(feet: Vec3, point: Vec3): Angles {
  let angles = anglesTo({ x: feet.x, y: feet.y + CAMERA.pivotHeight, z: feet.z }, point);
  for (let i = 0; i < 8; i++) {
    angles = anglesTo(cameraPosition(world, feet, angles.yaw, angles.pitch, false), point);
  }
  return angles;
}

/** Brust der Figur, wie dieser Client sie gerade darstellt. */
function seenChest(viewer: Driven, target: Driven, nowMs = performance.now()): Vec3 | null {
  const seen = viewer.client
    .getRemoteEntities(nowMs)
    .find((entity) => entity.id === handleFor(viewer, target));
  return seen ? { x: seen.x, y: seen.y + CHEST, z: seen.z } : null;
}

function nearSpawnOf(position: Vec3, side: Side): boolean {
  return GRAYBOX_LEVEL.spawns.some(
    (spawn) =>
      spawn.side === side &&
      Math.hypot(spawn.position[0] - position.x, spawn.position[2] - position.z) < 0.5,
  );
}

/** Drückt eine Taste für ms Millisekunden und lässt sie wieder los. */
async function press(driven: Driven, buttons: number, fields: Partial<InputSample> = {}) {
  driven.input = { ...driven.input, ...fields, buttons };
  await sleep(150);
  driven.input = { ...driven.input, buttons: 0 };
}

describe('Abnahme M2 (1): Rückstoß über echte WebSockets', () => {
  const smg = WEAPONS[WeaponId.Smg];
  const SHOTS = 60;

  /**
   * Dauerfeuer mit der Maschinenpistole auf ein stehendes Ziel in 10 m (zwei Magazine). Der
   * Client zielt mit der Maus immer auf dieselbe Stelle und gleicht nichts aus. showKick: Er
   * zeigt den Kick an (Kamera = Mausblick + recoilOffset), sonst ignoriert er ihn ("No Recoil").
   * Die Schuss-Datensätze laufen durch die JSON-Senke wie in Produktion (flush nach jedem Tick).
   */
  async function burstFire(showKick: boolean) {
    const lines: string[] = [];
    const running = await startServer({
      shots: new JsonLinesShotSink((chunk) => lines.push(chunk)),
      random: new ConstantRandom(),
    });
    // Dieselbe Crew: Das Ziel fängt die Kugeln ab, ohne Schaden zu nehmen (seit M4 nur die
    // eigene Crew, engagement).
    const shooter = drive(running, 'shooter', { party: 1 });
    const target = drive(running, 'target', { party: 1 });
    await ready(shooter, target);
    place(running, shooter, 40, 15);
    place(running, target, 40, 25);
    shooter.input = { ...NEUTRAL, slot: 1 };
    target.input = { ...NEUTRAL, yaw: SOUTH };
    await waitUntil(() => shooter.client.self?.slot === 1, 'Maschinenpistole gezogen');
    await sleep(600);
    const aim = aimAt(figure(running, shooter).state, {
      ...figure(running, target).state,
      y: figure(running, target).state.y + CHEST,
    });
    const records = (): ShotRecord[] =>
      lines
        .join('')
        .split('\n')
        .filter((line) => line.length > 0)
        .map((line) => parseJsonLine(line)!);
    let kicked = 0;
    shooter.sample = () => {
      if (showKick) {
        // Die Kamera zeigt Mausblick + Kick. Gesendet wird trotzdem nur, was die Maus sagt.
        const kick = recoilOffset(smg, shooter.client.self?.burst ?? 0);
        const camera = applyAngles(aim.yaw, aim.pitch, kick.yaw, kick.pitch);
        if (camera.pitch !== aim.pitch || camera.yaw !== aim.yaw) kicked++;
      }
      return { ...NEUTRAL, ...aim, slot: 1, buttons: Button.Fire };
    };
    await waitUntil(() => records().length >= SHOTS, `${SHOTS} Schüsse`, 20_000);
    shooter.sample = null;
    expect(running.telemetry.violations()).toHaveLength(0);
    return { records: records().slice(0, SHOTS), kicked, aim };
  }

  it('trifft mit und ohne angezeigten Kick gleich: Wirkung hängt nur an den Eingaben', async () => {
    const [withKick, withoutKick] = await Promise.all([burstFire(true), burstFire(false)]);
    expect(withKick.kicked).toBeGreaterThan(30);
    expect(withoutKick.kicked).toBe(0);
    // Der Server bekommt in beiden Fällen den Mausblick ohne Kick.
    for (const run of [withKick, withoutKick]) {
      expect(new Set(run.records.map((shot) => `${shot.yaw}:${shot.pitch}`))).toEqual(
        new Set([`${run.aim.yaw}:${run.aim.pitch}`]),
      );
    }
    expect(withKick.aim).toEqual(withoutKick.aim);

    // Ergebnis pro Feuerstoß-Zähler: Ein Ruckler der Testmaschine verschiebt so nichts zwischen
    // den beiden Läufen. Innerhalb eines Laufs ergibt derselbe Zähler immer dasselbe.
    const byBurst = (records: readonly ShotRecord[]) => {
      const outcome = new Map<number, string>();
      for (const shot of records) {
        const value = `${shot.zone}:${shot.distance.toFixed(4)}`;
        expect(outcome.get(shot.burst) ?? value).toBe(value);
        outcome.set(shot.burst, value);
      }
      return outcome;
    };
    const kickedOutcome = byBurst(withKick.records);
    expect(kickedOutcome.size).toBeGreaterThanOrEqual(25);
    expect(byBurst(withoutKick.records)).toEqual(kickedOutcome);
    // Der Rückstoß wirkt auf dem Server: Der erste Schuss trifft, späte Schüsse gehen drüber.
    expect(kickedOutcome.get(0)).not.toMatch(/^0:/);
    expect([...kickedOutcome].some(([burst, value]) => burst >= 15 && value.startsWith('0:'))).toBe(
      true,
    );
    const zones = [0, 0, 0, 0];
    for (const shot of withKick.records) zones[shot.zone]!++;
    console.log(
      `Rückstoß über WebSocket, ${SHOTS} Schüsse: Kopf ${zones[1]}, Rumpf ${zones[2]}, Beine ${zones[3]}, vorbei ${zones[0]}`,
    );
  }, 60_000);
});

describe('Abnahme M2 (2): Lag Compensation über verzögerte Leitung', () => {
  /**
   * Das Ziel läuft quer (4,5 m/s). Der Schütze sieht es über eine Leitung mit delayMs in jede
   * Richtung und zielt in jedem Schuss genau auf die Position, die sein Client gerade darstellt.
   * Drei Schüsse mit der Pistole im Abstand von 8 Ticks.
   */
  async function strafe(delayMs: number) {
    const shots = new MemoryShotSink();
    const running = await startServer({ shots });
    const shooter = drive(running, 'shooter', { delayMs, party: 1 });
    const target = drive(running, 'target', { party: 1 });
    await ready(shooter, target);
    place(running, shooter, 40, 15);
    place(running, target, 47, 25);
    target.input = { ...NEUTRAL, yaw: SOUTH };
    let aim: Angles = { yaw: NORTH, pitch: 0 };
    shooter.input = { ...NEUTRAL, ...aim };
    await waitUntil(
      () => (seenChest(shooter, target)?.x ?? 0) > 46.9,
      'Schütze sieht das Ziel am Startpunkt',
    );
    await sleep(300);

    const fired: { tick: number; seenX: number }[] = [];
    shooter.sample = (tick, nowMs) => {
      const chest = seenChest(shooter, target, nowMs);
      let buttons = 0;
      const last = fired[fired.length - 1];
      if (chest && chest.x <= 42 && fired.length < 3 && (!last || tick - last.tick >= 8)) {
        aim = aimAt(shooter.client.predictedState, chest);
        buttons = Button.Fire;
        fired.push({ tick, seenX: chest.x });
      }
      return { ...NEUTRAL, ...aim, buttons };
    };
    target.input = { ...NEUTRAL, yaw: SOUTH, moveX: 127 };
    await waitUntil(() => shots.shots.length === 3, 'drei Schüsse auf dem Server', 8000);
    shooter.sample = null;
    expect(shots.shots.map((shot) => shot.tick)).toEqual(fired.map((shot) => shot.tick));
    expect(running.telemetry.violations()).toHaveLength(0);
    return shots.shots.map((shot) => ({
      hit: shot.zone !== 0,
      // So weit hat der Client zurückgeschaut (Schuss-Tick bis zur dargestellten Position).
      wanted: shot.tick - shot.reportedViewTick,
      used: shot.tick - shot.viewTick,
    }));
  }

  it.each([0, 100])(
    'trifft bei %i ms Verzögerung je Richtung die dargestellte Position',
    async (delayMs) => {
      const results = await strafe(delayMs);
      console.log(`Lag Compensation ${delayMs} ms je Richtung: ${JSON.stringify(results)}`);
      for (const result of results) {
        expect(result.hit).toBe(true);
        // Bei 200 ms Umlaufzeit braucht der Client gemessen 11,9 bis 12,3 Ticks: Die Grenze von
        // 12 Ticks (400 ms) kappt höchstens einen Bruchteil eines Ticks (unter 5 cm bei
        // 4,5 m/s). Der Rest kommt von den Zeitgebern des Tests (5 ms pro update()).
        expect(result.wanted).toBeLessThan(MAX_REWIND_TICKS + 0.5);
        expect(result.used).toBeLessThanOrEqual(MAX_REWIND_TICKS);
      }
    },
    20_000,
  );

  it.each([200, 400])(
    'spult bei %i ms Verzögerung je Richtung nie weiter als 12 Ticks zurück und trifft nicht mehr',
    async (delayMs) => {
      const results = await strafe(delayMs);
      console.log(`Lag Compensation ${delayMs} ms je Richtung: ${JSON.stringify(results)}`);
      for (const result of results) {
        expect(result.wanted).toBeGreaterThan(MAX_REWIND_TICKS);
        expect(result.used).toBe(MAX_REWIND_TICKS);
        // Wer mehr Latenz hat, muss vorhalten (Prompt 8.3).
        expect(result.hit).toBe(false);
      }
    },
    20_000,
  );
});

describe('Abnahme M2 (3): Verhaftung über echte WebSockets', () => {
  const TASER_SLOT = LOADOUTS.police.indexOf(WeaponId.Taser);

  /** Räuberin Anna und Polizist Ben, 4 m auseinander mit freier Sicht. */
  async function scene() {
    const running = await startServer();
    const anna = drive(running, 'anna');
    const ben = drive(running, 'ben', { side: 'police' });
    await ready(anna, ben);
    place(running, anna, -30, -30);
    place(running, ben, -30, -34);
    await sleep(300);
    // Anna schießt einmal mit der Pistole in die Luft (Blick weg von Ben): Heat 3.
    await press(anna, Button.Fire, { yaw: NORTH, pitch: 4000 });
    await waitUntil(() => (anna.client.self?.heat ?? 0) >= 3, 'Anna hat Heat 3');
    return { running, anna, ben };
  }

  /** Ben tasert Anna: Taser ziehen, auf die dargestellte Brust zielen, einmal abdrücken. */
  async function taser(anna: Driven, ben: Driven): Promise<void> {
    ben.input = { ...NEUTRAL, slot: TASER_SLOT };
    await waitUntil(() => ben.client.self?.slot === TASER_SLOT, 'Ben hat den Taser gezogen');
    await sleep(600);
    const aim = aimAt(ben.client.predictedState, seenChest(ben, anna)!);
    await press(ben, Button.Fire, { ...aim, slot: TASER_SLOT });
    await waitUntil(() => anna.client.self?.status === PlayerStatus.Stunned, 'Anna ist betäubt');
  }

  /**
   * Ben geht zu Anna und hält Interact auf sie, bis sie gefesselt ist. Liefert das Handle, unter
   * dem Ben sie dabei kennt.
   */
  async function cuff(running: Running, anna: Driven, ben: Driven): Promise<number> {
    ben.input = { ...NEUTRAL, yaw: NORTH, moveZ: 127 };
    const gap = () => {
      const a = figure(running, anna).state;
      const b = figure(running, ben).state;
      return Math.hypot(a.x - b.x, a.z - b.z);
    };
    await waitUntil(() => gap() < 1.6, 'Ben steht bei Anna');
    // Das Ziel ist Bens Handle für Anna. Ihre Shard-ID kennt sein Client nicht.
    const handle = handleFor(ben, anna);
    expect(isHandle(handle)).toBe(true);
    expect(ben.client.getRemoteEntities(performance.now()).map((entity) => entity.id)).toContain(
      handle,
    );
    ben.input = { ...NEUTRAL, yaw: NORTH, buttons: Button.Interact, target: handle };
    await waitUntil(() => anna.client.self?.status === PlayerStatus.Cuffed, 'Anna ist gefesselt');
    ben.input = { ...NEUTRAL, yaw: NORTH };
    return handle;
  }

  /** Zelle prüfen, die Zellenzeit verkürzen und den Wiedereinstieg prüfen. */
  async function jailAndRespawn(running: Running, anna: Driven, kind: ArrestKind): Promise<void> {
    await waitUntil(() => anna.client.self?.status === PlayerStatus.Jailed, 'Anna sitzt', 3000);
    expect(anna.client.self!.statusTicks).toBeGreaterThan(JAIL_TICKS[kind] - 30);
    expect(anna.client.self!.statusTicks).toBeLessThanOrEqual(JAIL_TICKS[kind]);
    expect(nearSpawnOf(figure(running, anna).state, 'police')).toBe(true);
    // Die volle Zellenzeit (20 oder 45 s) prüft arrest.test.ts tick-genau. Hier wird sie auf dem
    // Server verkürzt, damit der Test nicht eine Minute wartet.
    figure(running, anna).comp.life.statusTicks = 15;
    await waitUntil(
      () => anna.client.self?.status === PlayerStatus.Alive,
      'Anna steigt wieder ein',
    );
    expect(anna.client.self).toMatchObject({ health: 100, heat: 0 });
    expect(anna.client.self!.flags & SelfFlag.Protected).toBe(SelfFlag.Protected);
    expect(nearSpawnOf(figure(running, anna).state, 'crew')).toBe(true);
    expect(running.telemetry.violations()).toHaveLength(0);
    expect(running.telemetry.count('arrest')).toBe(1);
    expect(running.telemetry.count('jail')).toBe(1);
  }

  it('Anna schießt, Ben tasert, legt Handschellen an, Zelle, Respawn', async () => {
    const { running, anna, ben } = await scene();
    await taser(anna, ben);
    expect(ben.events).toContainEqual({
      type: EventType.HitConfirm,
      zone: HitZone.Torso,
      lethal: false,
    });
    expect(anna.events).toContainEqual(
      expect.objectContaining({ type: EventType.Damage, amount: 0 }),
    );
    const suspect = await cuff(running, anna, ben);
    await waitUntil(
      () => ben.events.some((event) => event.type === EventType.Arrested),
      'Ben sieht die Verhaftung',
    );
    expect(ben.events.filter((event) => event.type === EventType.Arrested)).toEqual([
      { type: EventType.Arrested, suspect, kind: ArrestKind.Taser },
    ]);
    await jailAndRespawn(running, anna, ArrestKind.Taser);
  }, 30_000);

  it('Anna schießt, ergibt sich, Ben legt Handschellen an, Zelle, Respawn', async () => {
    const { running, anna, ben } = await scene();
    anna.input = { ...NEUTRAL, buttons: Button.Surrender };
    await waitUntil(
      () => anna.client.self?.status === PlayerStatus.Surrendered,
      'Anna hat sich ergeben',
    );
    anna.input = { ...NEUTRAL };
    const suspect = await cuff(running, anna, ben);
    await waitUntil(
      () => ben.events.some((event) => event.type === EventType.Arrested),
      'Ben sieht die Verhaftung',
    );
    expect(ben.events.filter((event) => event.type === EventType.Arrested)).toEqual([
      { type: EventType.Arrested, suspect, kind: ArrestKind.Surrender },
    ]);
    await jailAndRespawn(running, anna, ArrestKind.Surrender);
  }, 30_000);
});

describe('Abnahme M2: Reconnect über echte WebSockets (Prompt Kapitel 9)', () => {
  it('behält Figur, Status, Heat und Munition, wenn die Verbindung binnen 60 s zurückkommt', async () => {
    const running = await startServer();
    const anna = drive(running, 'anna');
    const ben = drive(running, 'ben', { side: 'police' });
    await ready(anna, ben);
    place(running, anna, -30, -30);
    place(running, ben, -30, -34);
    await sleep(300);
    // Zwei Schüsse: Heat 3 und zwei Patronen weniger.
    await press(anna, Button.Fire, { yaw: NORTH, pitch: 4000 });
    await sleep(300);
    await press(anna, Button.Fire, { yaw: NORTH, pitch: 4000 });
    await waitUntil(() => anna.client.self?.ammo === 10, 'Anna hat 10 Patronen');
    // Ben tasert sie, dann reißt ihre Leitung ab.
    ben.input = { ...NEUTRAL, slot: 1 };
    await waitUntil(() => ben.client.self?.slot === 1, 'Ben hat den Taser gezogen');
    await sleep(600);
    const aim = aimAt(ben.client.predictedState, seenChest(ben, anna)!);
    await press(ben, Button.Fire, { ...aim, slot: 1 });
    await waitUntil(() => anna.client.self?.status === PlayerStatus.Stunned, 'Anna ist betäubt');
    const playerId = anna.client.playerId;
    const handle = handleFor(ben, anna);
    anna.stop();
    await waitUntil(() => !figure(running, anna).connected, 'Annas Verbindung ist weg');
    const held = { ...figure(running, anna).state };
    // Die Figur bleibt stehen und Ben sieht sie weiter, betäubt: Niemand flieht per Disconnect.
    await sleep(500);
    const seen = ben.client
      .getRemoteEntities(performance.now())
      .find((entity) => entity.id === handle);
    expect(seen?.status).toBe(PlayerStatus.Stunned);

    const again = drive(running, 'anna');
    await waitUntil(
      () => again.client.status === 'playing' && again.client.self !== null,
      'zurück',
    );
    expect(again.client.resumed).toBe(true);
    expect(again.client.playerId).toBe(playerId);
    expect(again.client.self).toMatchObject({
      status: PlayerStatus.Stunned,
      heat: 3,
      ammo: 10,
      health: 100,
    });
    expect(again.client.predictedState.x).toBeCloseTo(held.x, 3);
    expect(again.client.predictedState.z).toBeCloseTo(held.z, 3);
    expect(running.server.shard.playerCount).toBe(2);
    expect(running.telemetry.violations()).toHaveLength(0);
  }, 30_000);
});
