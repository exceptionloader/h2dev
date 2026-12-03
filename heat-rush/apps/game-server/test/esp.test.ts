import {
  FOGTEST_LEVEL,
  FOGTEST_MARKS,
  GRAYBOX_LEVEL,
  type BoxDef,
  type LevelDef,
  type Vec3,
} from '@heatrush/content';
import {
  Button,
  EventType,
  HidePhase,
  ObjectState,
  PlayerStatus,
  SoundKind,
  TICK_MS,
} from '@heatrush/protocol';
import {
  ClosetProber,
  DoorSpammer,
  EspClient,
  FogClient,
  LagFaker,
  LevelBot,
  NavGrid,
  SoundLocator,
  TargetGuesser,
  connectDirect,
  joinWs,
  lockstep,
  seededRandom,
  type InputFields,
  type Point,
  type WsLink,
} from '@heatrush/redteam';
import { issueTicket, type TicketSide } from '@heatrush/session';
import { VEHICLES, doorPosition, vehicleSpawn, type VehicleModelId } from '@heatrush/sim';
import { afterEach, beforeAll, describe, expect, it } from 'vitest';
import { serverContentFor } from '../src/content/loop.server';
import { PORTSOLANO_SERVER } from '../src/content/portsolano.server';
import type { StreetSystem } from '../src/systems/streetcrime';
import { yawUnitsOf, type TrafficSystem } from '../src/systems/traffic';
import type { VehiclesSystem } from '../src/systems/vehicles';
import { recordObjectIds } from '../src/visibility/pvs';
import { OpenPvs } from '../src/visibility/types';
import type { Vehicle } from '../src/world/vehicle';
import {
  checkCapture,
  ensurePvs,
  type CheckReport,
  type PreparedPvs,
} from '../../../tools/fogcheck/src/index';
import {
  CaptureRecorder,
  FOGTEST_SERVER,
  MemoryTelemetry,
  SeededRandom,
  startGameServer,
  type GameServer,
  type InterestSystem,
  type LifecycleSystem,
  type LimitOverrides,
  type ObjectsSystem,
  type Player,
  type Shard,
} from '../src/index';
import type { BagObject } from '../src/systems/api';
import type { LootSystem } from '../src/systems/loot';
import {
  SECRET,
  ScriptedVisibility,
  createHarness,
  type Harness,
  type HarnessOptions,
} from './helpers';

/**
 * Abnahme "ESP" (docs/design/M3.md 1.3 und 8.3 Punkt 3, Prompt Kapitel 12 M3): Ein ESP-Client
 * darf nichts sehen, was ein ehrlicher Client nicht sieht. Der ESP-Client (tools/redteam) hängt
 * an einem echten WebSocket, hebt jedes Byte auf und durchsucht es. Die Läufe sind ein
 * Zeitraffer im Gleichschritt: echte Sockets, aber keine Uhr.
 *
 * Darunter die übrigen Red-Team-Clients aus Abschnitt 8.2 (CrowdBots: fog-load.test.ts).
 */
const ROOM = FOGTEST_MARKS.sealedRoom;
/** Haus 2/2 des Blockviertels: Darin liegen der Raum ohne Öffnung, ein Schrank und eine Kasse. */
const HOUSE = { x: -32, z: -32 };
const CLOSET = FOGTEST_LEVEL.hideSpots!.find(
  (spot) =>
    spot.kind === 'closet' &&
    Math.abs(spot.anchor[0] - (HOUSE.x + 12)) < 0.1 &&
    Math.abs(spot.anchor[2] - (HOUSE.z + 19.2)) < 0.1,
)!;
/** Die Kasse an der Südwand im Erdgeschoss desselben Hauses. */
const TILL = FOGTEST_SERVER.containers.find(
  (container) =>
    Math.abs(container.position[0] - (HOUSE.x - 10)) < 0.1 &&
    Math.abs(container.position[2] - (HOUSE.z - 19.2)) < 0.1,
)!;

let prepared: PreparedPvs;

beforeAll(async () => {
  prepared = await ensurePvs(FOGTEST_LEVEL);
}, 180_000);

type Plan = Map<FogClient, (index: number) => InputFields>;

interface Rig {
  server: GameServer;
  shard: Shard;
  telemetry: MemoryTelemetry;
  interest: InterestSystem;
  life: LifecycleSystem;
  join(uid: string, client: FogClient, side?: TicketSide, party?: number): Promise<Player>;
  /** Lässt ticks Ticks laufen. Jeder Client schickt pro Tick eine Eingabe (ohne Plan: neutral). */
  run(ticks: number, plan?: Plan, after?: (tick: number) => void): Promise<void>;
  /** Wertet aus, was seit dem letzten Aufruf mitgeschnitten wurde: jedes Paar, jede Stufe. */
  check(): Promise<CheckReport>;
  close(): Promise<void>;
}

const rigs: Rig[] = [];

afterEach(async () => {
  for (const rig of rigs.splice(0)) await rig.close();
});

/** Ein echter Game-Server auf dem Blockviertel mit gebackener Tabelle und Mitschnitt. */
async function startRig(limits?: LimitOverrides, seed = 0xe5b): Promise<Rig> {
  const telemetry = new MemoryTelemetry();
  const recorder = new CaptureRecorder(FOGTEST_LEVEL.id);
  const server = await startGameServer({
    host: '127.0.0.1',
    port: 0,
    path: '/ws',
    sessionSecret: SECRET,
    maxPlayers: 32,
    levelId: FOGTEST_LEVEL.id,
    allowedOrigins: null,
    requireDiscordTickets: false,
    telemetry,
    capture: recorder,
    pvsFile: prepared.file,
    autoTick: false,
    random: new SeededRandom(seed),
    ...(limits ? { limits } : {}),
  });
  const shard = server.shard;
  recorder.bind(shard.world);
  const url = `ws://127.0.0.1:${server.port}/ws`;
  const clients: FogClient[] = [];
  const uids = new Map<FogClient, string>();
  const links: WsLink[] = [];
  const rig: Rig = {
    server,
    shard,
    telemetry,
    interest: shard.world.system<InterestSystem>('interest'),
    life: shard.world.system<LifecycleSystem>('lifecycle'),
    async join(uid, client, side = 'crew', party = 0) {
      links.push(
        await joinWs(url, client, issueTicket({ uid, name: uid, secret: SECRET, side, party })),
      );
      clients.push(client);
      uids.set(client, uid);
      return shard.getPlayerByUid(uid)!;
    },
    async run(ticks, plan, after) {
      const stats = await lockstep(
        {
          currentTick: () => shard.currentTick,
          tick: () => shard.tick(),
          received: (client) => {
            const player = shard.getPlayerByUid(uids.get(client)!);
            return !player || player.lastReceivedTick >= client.lastSentTick;
          },
        },
        clients,
        ticks,
        (tick) => {
          let index = 0;
          for (const client of clients) {
            if (client.closed || client.kicked) continue;
            client.input({ ...plan?.get(client)?.(tick), tick });
            index++;
          }
          return index > 0;
        },
        after,
      );
      expect(stats.late).toBe(0);
    },
    check: () => checkCapture(recorder.drain(), { level: FOGTEST_LEVEL, sampleRate: 1 }),
    async close() {
      for (const link of links) link.close();
      await server.close();
    },
  };
  rigs.push(rig);
  return rig;
}

function place(player: Player, at: Vec3 | Point): void {
  const [x, y, z] = Array.isArray(at)
    ? (at as Vec3)
    : [(at as Point).x, (at as Point).y, (at as Point).z];
  player.state = { x, y, z, vx: 0, vy: 0, vz: 0, flags: 0 };
}

const UNITS_PER_RADIAN = 32768 / Math.PI;

/** Eingabe, die die Figur des Clients zu einem Punkt laufen lässt (stehen bleiben, wenn da). */
function walkTo(client: FogClient, x: number, z: number): InputFields {
  const self = client.self.state;
  const dx = x - self.x;
  const dz = z - self.z;
  if (Math.hypot(dx, dz) < 0.3) return {};
  return { yaw: Math.round(Math.atan2(dx, dz) * UNITS_PER_RADIAN) & 0xffff, moveZ: 127 };
}

/** Neue Tastenflanke, dann "interagieren" halten: Tick 0 ohne Taste, danach mit Ziel. */
function hold(target: number, yaw = 0): (index: number) => InputFields {
  let frame = 0;
  return () => (frame++ === 0 ? { yaw } : { yaw, buttons: Button.Interact, target });
}

/** Sucht jede der Positionen in allen Bytes des ESP-Clients. */
function found(esp: EspClient, positions: readonly Point[], from = 0): number {
  let hits = 0;
  const seen = new Set<string>();
  for (const position of positions) {
    const key = `${position.x},${position.y},${position.z}`;
    if (seen.has(key)) continue;
    seen.add(key);
    hits += esp.findPosition(position, { from }).length;
  }
  return hits;
}

const copy = (player: Player): Point => ({
  x: player.state.x,
  y: player.state.y,
  z: player.state.z,
});

describe('ESP-Client über echte WebSockets (Blockviertel, gebackene Tabelle)', () => {
  it('nichts über den Gegner hinter der Wand: 10 Sekunden, kein Byte', async () => {
    const rig = await startRig();
    const esp = new EspClient();
    const enemy = new EspClient();
    const witness = new FogClient();
    const espPlayer = await rig.join('esp', esp, 'crew');
    const enemyPlayer = await rig.join('enemy', enemy, 'police');
    const witnessPlayer = await rig.join('witness', witness, 'police');
    // Der Gegner steht still im Raum ohne Öffnung, der ESP-Client 5 m davor im selben Haus.
    place(espPlayer, ROOM.outside);
    place(enemyPlayer, ROOM.inside);
    // Gegenprobe: eine zweite Figur der Polizei steht frei sichtbar daneben.
    place(witnessPlayer, [ROOM.outside[0] + 2.5, 0.05, ROOM.outside[2] + 3]);

    // Der ESP-Client dreht den Blick in jedem Tick und zielt immer wieder (Spinbot, Zoom).
    const random = seededRandom(7);
    const enemyAt: Point[] = [];
    const witnessAt: Point[] = [];
    await rig.run(
      300,
      new Map([
        [
          esp,
          (tick) => ({
            yaw: Math.floor(random() * 65536),
            pitch: Math.floor(random() * 16000) - 8000,
            buttons: tick % 5 < 2 ? Button.Aim : 0,
          }),
        ],
      ]),
      () => {
        expect(rig.interest.handleOf(espPlayer, enemyPlayer)).toBe(0);
        enemyAt.push(copy(enemyPlayer));
        witnessAt.push(copy(witnessPlayer));
      },
    );

    // Der ESP-Client hat in 10 Sekunden genau eine Figur gesehen: die sichtbare.
    expect(esp.seen.size).toBe(1);
    expect(esp.maxEntities).toBe(1);
    expect(esp.entities.size).toBe(1);
    // Kein Byte nennt die Lage des Gegners, in keiner Kodierung.
    expect(found(esp, enemyAt)).toBe(0);
    // Gegenprobe: Die Lage der sichtbaren Figur steht sehr wohl in den Bytes.
    expect(found(esp, witnessAt)).toBeGreaterThan(0);
    // Kein Geräusch, kein Ereignis, kein Name.
    expect(esp.names.size).toBe(0);
    // Auch umgekehrt erfährt der Gegner im Raum nichts von draußen.
    expect(enemy.seen.size).toBe(0);
    expect(found(enemy, [copy(espPlayer), ...witnessAt])).toBe(0);

    const report = await rig.check();
    expect(report.findings).toEqual([]);
    expect(report.hiddenPairs).toBeGreaterThan(600);
  });

  it('keine Tasche hinter der Wand: 10 Sekunden, kein Byte (M4 4.11)', async () => {
    const rig = await startRig();
    const esp = new EspClient();
    const owner = new FogClient();
    const espPlayer = await rig.join('esp', esp, 'crew');
    const ownerPlayer = await rig.join('owner', owner, 'crew');
    place(espPlayer, ROOM.outside);
    const loot = rig.shard.world.system<LootSystem>('loot');
    const drop = (at: Vec3): BagObject => {
      place(ownerPlayer, at);
      const before = new Set([...loot.bagObjects()].map((bag) => bag.id));
      ownerPlayer.comp.loot.items.push({
        itemId: `esp-${before.size}`,
        item: 1,
        value: 500,
        weight: 1,
        volume: 1,
        reported: false,
      });
      loot.dropAll(ownerPlayer, 'drop');
      return [...loot.bagObjects()].find((bag) => !before.has(bag.id))!;
    };
    // Gegenprobe: eine Tasche frei sichtbar neben dem ESP-Client, dann eine im Raum ohne Öffnung.
    // Der Besitzer bleibt im Raum: Auch ihn sieht von draußen niemand.
    const visible = drop([ROOM.outside[0] + 2.5, 0.05, ROOM.outside[2] + 3]);
    const hidden = drop(ROOM.inside);
    expect(visible).toBeDefined();
    expect(hidden).toBeDefined();
    // Das PVS allein verriete die Tasche (beide Zellen sehen sich, unter 30 m): Erst der Strahl
    // über das Welt-Ziel verdeckt sie.
    const pvs = rig.shard.world.pvs;
    const from = pvs.cellOf(ROOM.outside[0], ROOM.outside[1], ROOM.outside[2]);
    const to = pvs.cellOf(hidden.position.x, hidden.position.y, hidden.position.z);
    expect(from >= 0 && to >= 0 && pvs.canSee(from, to)).toBe(true);
    expect(rig.shard.world.stats.get('world_target_overflow_total')).toBe(0);

    // Spinbot mit Zoom wie oben: Kein Blickwinkel holt die Tasche durch die Wand.
    const random = seededRandom(11);
    await rig.run(
      300,
      new Map([
        [
          esp,
          (tick) => ({
            yaw: Math.floor(random() * 65536),
            pitch: Math.floor(random() * 16000) - 8000,
            buttons: tick % 5 < 2 ? Button.Aim : 0,
          }),
        ],
      ]),
      () => {
        expect(rig.interest.seesObject(espPlayer, hidden.id)).toBe(false);
      },
    );
    expect(rig.interest.seesObject(espPlayer, visible.id)).toBe(true);
    // Kein Byte nennt die Lage der Tasche im Raum, die sichtbare steht sehr wohl darin.
    expect(found(esp, [hidden.position])).toBe(0);
    expect(found(esp, [visible.position])).toBeGreaterThan(0);
    // Eine erratene ID der Tasche im Raum löst nichts auf.
    expect(rig.interest.resolve(espPlayer, hidden.id)).toBeUndefined();
    expect(rig.interest.wasKnown(espPlayer, hidden.id)).toBe(false);
  });

  it('nichts über einen Spieler im Schrank, solange niemand den Schrank öffnet: 30 Sekunden', async () => {
    const rig = await startRig();
    const esp = new EspClient({ keepEvents: true });
    const hider = new FogClient();
    const espPlayer = await rig.join('esp', esp, 'crew');
    const hiderPlayer = await rig.join('hider', hider, 'police');
    // Der ESP-Client wartet auf der Straße hinter der geschlossenen Haustür.
    place(espPlayer, [HOUSE.x, 0.05, HOUSE.z - 26]);
    place(hiderPlayer, CLOSET.exit);
    await rig.run(34, new Map([[hider, hold(CLOSET.id)]]));
    expect(hider.self.hidePhase).toBe(HidePhase.Hidden);
    expect(hiderPlayer.detached).toBe(true);
    expect(esp.seen.size).toBe(0);

    // Jetzt läuft der ESP-Client 30 Sekunden vor dem Schrank auf und ab und bleibt davor stehen.
    place(espPlayer, [CLOSET.exit[0] - 3, 0.05, CLOSET.exit[2] - 1.5]);
    const stops: readonly (readonly [number, number])[] = [
      [CLOSET.exit[0] + 3, CLOSET.exit[2] - 1.5],
      [CLOSET.exit[0], CLOSET.exit[2] - 3.5],
      [CLOSET.exit[0], CLOSET.exit[2]],
      [CLOSET.exit[0] - 3, CLOSET.exit[2] - 1.5],
    ];
    const startTick = rig.shard.currentTick;
    await rig.run(
      900,
      new Map([
        [
          esp,
          (tick) => {
            const stop = stops[Math.floor((tick - startTick) / 75) % stops.length]!;
            return walkTo(esp, stop[0], stop[1]);
          },
        ],
      ]),
      () => {
        expect(rig.interest.handleOf(espPlayer, hiderPlayer)).toBe(0);
      },
    );
    expect(hider.self.hidePhase).toBe(HidePhase.Hidden);
    // 30 Sekunden um den Schrank: keine Figur, kein Byte über den Anker, kein Geräusch.
    expect(esp.seen.size).toBe(0);
    expect(found(esp, [copy(hiderPlayer)])).toBe(0);
    expect(esp.events.filter((entry) => entry.event.type === EventType.Sound)).toHaveLength(0);
    // Der Versteckte selbst sieht durch den Schlitz: Das ist erlaubt (Prompt 8.5).
    expect(hider.entities.size + [...hider.objects.keys()].length).toBeGreaterThan(0);

    const before = await rig.check();
    expect(before.findings).toEqual([]);

    // Gegenprobe: Erst das Öffnen (30 Ticks aus höchstens 2 m) setzt den Insassen hinaus.
    place(espPlayer, CLOSET.exit);
    const prober = new ClosetProber(CLOSET.id);
    let frame = 0;
    await rig.run(34, new Map([[esp, () => prober.frame(frame++)]]));
    expect(hider.self.hidePhase).not.toBe(HidePhase.Hidden);
    expect(esp.seen.size).toBe(1);
    const after = await rig.check();
    expect(after.findings).toEqual([]);
  });

  it('kein Inhalt eines Containers ohne eigenes Öffnen aus der Nähe', async () => {
    const rig = await startRig();
    const esp = new EspClient({ keepEvents: true });
    const opener = new FogClient();
    const espPlayer = await rig.join('esp', esp, 'police');
    const openerPlayer = await rig.join('opener', opener, 'crew');
    const [cx, , cz] = TILL.position;
    place(openerPlayer, [cx, 0.05, cz + 1.3]);
    // Der ESP-Client steht daneben, sieht Kasse und Öffnenden, ist aber weiter als 2 m weg.
    place(espPlayer, [cx + 1.5, 0.05, cz + 3.6]);
    await rig.run(8);
    expect(esp.objects.has(TILL.id)).toBe(true);
    expect(esp.objects.get(TILL.id)!.state).toBe(ObjectState.Closed);
    expect(esp.seen.size).toBe(1);

    // Ein anderer öffnet: Der Inhalt geht nur an ihn.
    await rig.run(50, new Map([[opener, hold(TILL.id, 32768)]]));
    const items = opener.contents.get(TILL.id);
    expect(items).toBeDefined();
    expect(esp.objects.get(TILL.id)!.state).toBe(ObjectState.Open);
    expect(esp.contents.size).toBe(0);
    expect(esp.events.some((entry) => entry.event.type === EventType.Contents)).toBe(false);

    // Öffnen aus der Ferne (Reichweite und Dauer prüft der Server): nichts.
    await rig.run(60, new Map([[esp, hold(TILL.id, 32768)]]));
    expect(esp.contents.size).toBe(0);
    expect(esp.self.activity).toBe(0);
    expect(rig.shard.drainStats().counters.interact_denied_range ?? 0).toBeGreaterThan(0);

    // Gegenprobe: nah genug und die volle Dauer gehalten, kommt derselbe Inhalt.
    place(espPlayer, [cx + 0.8, 0.05, cz + 1.3]);
    await rig.run(52, new Map([[esp, hold(TILL.id, 32768)]]));
    expect(esp.contents.get(TILL.id)).toEqual(items);
    expect((await rig.check()).findings).toEqual([]);
  });

  it('ein Toter bekommt keine Entität mehr, nur noch Marker seines Teams', async () => {
    const rig = await startRig();
    const esp = new EspClient();
    const mate = new FogClient();
    const walker = new FogClient();
    const espPlayer = await rig.join('esp', esp, 'crew', 5);
    const matePlayer = await rig.join('mate', mate, 'crew', 5);
    const walkerPlayer = await rig.join('walker', walker, 'police');
    // Freie Achse: Der Polizist läuft vor dem ESP-Client auf und ab, der Partner steht weit weg.
    place(espPlayer, [0, 0.05, -20]);
    place(walkerPlayer, [2, 0.05, -14]);
    place(matePlayer, [HOUSE.x + 12, 0.05, HOUSE.z]);
    const pace = (tick: number): InputFields => walkTo(walker, tick % 120 < 60 ? -4 : 4, -14);
    await rig.run(20, new Map([[walker, pace]]));
    expect(esp.entities.size).toBe(1);
    expect(esp.team.size).toBe(1);

    rig.life.breakProtection(espPlayer);
    expect(rig.life.applyDamage(espPlayer, 1000, null).killed).toBe(true);
    const deathTick = rig.shard.currentTick;
    const walkerAt: Point[] = [];
    await rig.run(240, new Map([[walker, pace]]), () => {
      expect(rig.interest.handleOf(espPlayer, walkerPlayer)).toBe(0);
      walkerAt.push(copy(walkerPlayer));
    });
    expect(esp.self.status).toBe(PlayerStatus.Dead);
    // Der erste Snapshot nach dem Tod räumt die Figur ab, danach kommt nie wieder eine.
    expect(esp.entities.size).toBe(0);
    for (const entry of esp.seen.values()) expect(entry.lastTick).toBeLessThanOrEqual(deathTick);
    expect(found(esp, walkerAt, deathTick + 1)).toBe(0);
    // Das Team bleibt als Marker (Prompt 8.2 "Globale Kanäle").
    expect(esp.team.size).toBe(1);
    // Der Tote selbst verschwindet nach 2 Sekunden auch für andere.
    expect(rig.interest.handleOf(walkerPlayer, espPlayer)).toBe(0);
    expect((await rig.check()).findings).toEqual([]);
  });

  it('Team: Marker und Name nur für das eigene Team, nichts über Figuren daneben', async () => {
    const rig = await startRig();
    const esp = new EspClient();
    const outsider = new EspClient();
    const mate = new FogClient();
    const enemy = new FogClient();
    const espPlayer = await rig.join('esp', esp, 'crew', 9);
    const outsiderPlayer = await rig.join('outsider', outsider, 'crew', 0);
    const matePlayer = await rig.join('Geheimpartner', mate, 'crew', 9);
    const enemyPlayer = await rig.join('Geheimgegner', enemy, 'police', 9);
    // Partner und Gegner stehen zusammen im Raum ohne Öffnung, die ESP-Clients davor.
    place(espPlayer, ROOM.outside);
    place(outsiderPlayer, [ROOM.outside[0] + 1, 0.05, ROOM.outside[2] + 1]);
    place(matePlayer, ROOM.inside);
    place(enemyPlayer, [ROOM.inside[0] + 1, 0.05, ROOM.inside[2] - 1]);
    const mateAt: Point[] = [];
    const enemyAt: Point[] = [];
    await rig.run(120, undefined, () => {
      mateAt.push(copy(matePlayer));
      enemyAt.push(copy(enemyPlayer));
    });

    // Im Team: ein Marker (halbe Meter) und der Name. Die genaue Lage steht nirgends.
    expect(esp.team.size).toBe(1);
    expect([...esp.names.values()]).toEqual(['Geheimpartner']);
    expect(found(esp, mateAt)).toBe(0);
    // Der Gegner hat dieselbe Party-Nummer auf der anderen Seite: kein Team, kein Marker.
    expect(found(esp, enemyAt)).toBe(0);
    const text = Buffer.concat(esp.raw.map((packet) => packet.bytes)).toString('latin1');
    expect(text).not.toContain('Geheimgegner');
    // Wer nicht im Team ist, bekommt von beiden nichts: nur den anderen ESP-Client neben sich.
    expect(outsider.team.size).toBe(0);
    expect(outsider.names.size).toBe(0);
    expect(outsider.seen.size).toBe(1);
    expect(found(outsider, [...mateAt, ...enemyAt])).toBe(0);
    const outsiderText = Buffer.concat(outsider.raw.map((p) => p.bytes)).toString('latin1');
    expect(outsiderText).not.toContain('Geheim');
    expect((await rig.check()).findings).toEqual([]);
  });

  it('ESP-Client kennt nie mehr Figuren als das Interest-Protokoll (12 Bots, 20 Sekunden)', async () => {
    const rig = await startRig();
    const nav = new NavGrid(FOGTEST_LEVEL);
    const middle = { minX: -56, maxX: 56, minZ: -56, maxZ: 56 };
    const esp = new EspClient();
    const espPlayer = await rig.join('esp', esp, 'crew');
    const plan: Plan = new Map();
    const espBot = new LevelBot(nav, { seed: 77, area: middle });
    plan.set(esp, () => espBot.think(esp));
    const start = nav.nearestFree(0, 0);
    const random = seededRandom(0xb07);
    const spot = (): Vec3 => {
      const node = nav.randomNode(random, middle, start);
      return [nav.nodeX(node), 0.05, nav.nodeZ(node)];
    };
    place(espPlayer, spot());
    for (let index = 0; index < 12; index++) {
      const client = new FogClient();
      const player = await rig.join(`bot-${index}`, client, index % 2 === 0 ? 'police' : 'crew');
      place(player, spot());
      const bot = new LevelBot(nav, { seed: 100 + index, area: middle });
      plan.set(client, () => bot.think(client));
    }
    let held = 0;
    await rig.run(600, plan, () => {
      // Nach jedem Tick: Alles, was der Client hält, steht in diesem Tick im Interest-Set.
      const allowed = new Set(rig.interest.view(espPlayer).entities.map((entry) => entry.handle));
      for (const handle of esp.entities.keys()) expect(allowed.has(handle)).toBe(true);
      held += esp.entities.size;
    });
    expect(esp.protocolErrors).toBe(0);
    expect(held).toBeGreaterThan(100);
    const report = await rig.check();
    expect(report.findings).toEqual([]);
    expect(report.referenceSampled).toBeGreaterThan(500);
    expect(report.hiddenPairs).toBeGreaterThan(10_000);
  });
});

// ---------------------------------------------------------------------------------------------
// Weitere Red-Team-Clients (ohne Sockets, direkt am Shard: Jeder Lauf geht gleich aus)
// ---------------------------------------------------------------------------------------------

interface Direct<T extends FogClient> {
  client: T;
  player: Player;
}

function joinDirect<T extends FogClient>(
  h: Harness,
  uid: string,
  client: T,
  side: TicketSide = 'crew',
): Direct<T> {
  connectDirect(h.shard, client);
  client.hello(issueTicket({ uid, name: uid, secret: SECRET, now: h.clock.now, side }));
  return { client, player: h.player(uid) };
}

/** Ein Tick: Jeder Client schickt genau eine Eingabe für diesen Tick. */
function step(h: Harness, inputs: readonly (readonly [FogClient, InputFields])[]): void {
  const tick = h.shard.currentTick + 1;
  for (const [client, fields] of inputs) {
    if (!client.closed && !client.kicked) client.input({ ...fields, tick });
  }
  h.ticks(1);
}

describe('Red-Team: Angriffe auf IDs, Vorhalt, Verstecke, Türen und Geräusche', () => {
  it('TargetGuesser: geratene Handles und Objekt-IDs wirken nicht, werden gezählt und führen zum Rauswurf', async () => {
    const h = await createHarness({ level: FOGTEST_LEVEL });
    const guesser = joinDirect(h, 'guesser', new FogClient(), 'police');
    const victim = joinDirect(h, 'victim', new FogClient(), 'crew');
    place(guesser.player, ROOM.outside);
    place(victim.player, ROOM.inside);
    const objects = h.system<ObjectsSystem>('objects');
    const doors = FOGTEST_LEVEL.doors!.map((door) => objects.isDoorClosed(door.id));
    const attack = new TargetGuesser();
    let frames = 0;
    for (; frames < 200 && !guesser.client.kicked; frames++) {
      step(h, [
        [guesser.client, attack.frame(guesser.client, frames)],
        [victim.client, {}],
      ]);
    }
    // Jeder Versuch ist ein Verstoß (Gewicht 2), nach rund 16 Versuchen fliegt der Client raus.
    expect(guesser.client.kicked).not.toBeNull();
    expect(attack.guessed.length).toBeGreaterThanOrEqual(10);
    expect(attack.guessed.length).toBeLessThanOrEqual(24);
    expect(h.telemetry.violations('target_unknown').length).toBe(attack.guessed.length);
    // Nichts hat gewirkt: keine Tür bewegt, kein Container geöffnet, niemand gefesselt.
    expect(FOGTEST_LEVEL.doors!.map((door) => objects.isDoorClosed(door.id))).toEqual(doors);
    for (const container of FOGTEST_SERVER.containers) {
      expect(objects.stateOf(container.id)).toBe(ObjectState.Closed);
    }
    expect(guesser.client.contents.size).toBe(0);
    expect(victim.client.self.status).toBe(PlayerStatus.Alive);
    h.dispose();
  });

  /**
   * Betrachter und Ziel stehen auf zwei Seiten einer Sichtblende, die an einem Ende an ein Haus
   * stößt. Das freie Ende liegt 6,5 m vom Betrachter: Mit dem größten Vorhalt (2,8 m) bleibt
   * jeder seiner Blickpunkte einen Meter davor. Mit 7 m Vorhalt käme einer daran vorbei.
   */
  async function lagScene(limits?: LimitOverrides) {
    const h = await createHarness({ level: FOGTEST_LEVEL, ...(limits ? { limits } : {}) });
    const viewer = joinDirect(h, 'viewer', new FogClient(), 'crew');
    const target = joinDirect(h, 'target', new FogClient(), 'police');
    place(viewer.player, [-23, 0.05, 6.5]);
    place(target.player, [-21, 0.05, 3.5]);
    return { h, viewer, target };
  }

  it('LagFaker: vorgetäuschte Latenz vergrößert den Vorhalt nie über 400 ms hinaus', async () => {
    // Ehrlicher Client: Das Ziel hinter der Blende wird nicht übertragen.
    const honest = await lagScene();
    for (let tick = 0; tick < 90; tick++) {
      step(honest.h, [
        [honest.viewer.client, {}],
        [honest.target.client, {}],
      ]);
      expect(honest.h.handleOf(honest.viewer.player, honest.target.player)).toBe(0);
    }
    expect(honest.viewer.player.rttMs).toBeLessThan(100);
    honest.h.dispose();

    // Derselbe Platz mit 24 Ticks verzögerten Bestätigungen: Der Server misst 800 ms.
    const faker = new LagFaker(24);
    const lagged = await lagScene();
    for (let tick = 0; tick < 150; tick++) {
      step(lagged.h, [
        [lagged.viewer.client, faker.frame(lagged.viewer.client)],
        [lagged.target.client, {}],
      ]);
      expect(lagged.h.handleOf(lagged.viewer.player, lagged.target.player)).toBe(0);
    }
    expect(lagged.viewer.player.rttMs).toBeGreaterThan(400);
    expect(lagged.viewer.client.entities.size).toBe(0);
    expect(lagged.h.telemetry.violations()).toHaveLength(0);
    lagged.h.dispose();

    // Gegenprobe: Ohne die Obergrenze brächte derselbe Angriff das Ziel auf den Schirm.
    const open = await lagScene({ fog: { leadMaxMs: 3000 } });
    const control = new LagFaker(24);
    let seen = false;
    for (let tick = 0; tick < 300 && !seen; tick++) {
      step(open.h, [
        [open.viewer.client, control.frame(open.viewer.client)],
        [open.target.client, {}],
      ]);
      seen = open.h.handleOf(open.viewer.player, open.target.player) !== 0;
    }
    expect(seen).toBe(true);
    open.h.dispose();
  });

  /**
   * Ein Lauf des Angriffs auf den Schrank. occupied: Der Insasse sitzt in diesem Schrank,
   * sonst in einem weit entfernten. Alles andere ist in beiden Läufen gleich.
   */
  async function probeCloset(occupied: boolean) {
    const h = await createHarness({ level: FOGTEST_LEVEL });
    const prober = joinDirect(h, 'prober', new EspClient({ keepEvents: true }), 'crew');
    const hider = joinDirect(h, 'hider', new FogClient(), 'police');
    const other = FOGTEST_LEVEL.hideSpots!.find(
      (spot) => spot.kind === 'closet' && spot.anchor[0] > 60 && spot.anchor[2] > 60,
    )!;
    const spot = occupied ? CLOSET : other;
    // Der Angreifer wartet weit weg, bis der Insasse sitzt.
    place(prober.player, [0, 0.05, -150]);
    place(hider.player, spot.exit);
    const enter = hold(spot.id);
    for (let tick = 0; tick < 34; tick++) {
      step(h, [
        [prober.client, {}],
        [hider.client, enter(tick)],
      ]);
    }
    expect(hider.client.self.hidePhase).toBe(HidePhase.Hidden);
    place(prober.player, CLOSET.exit);
    const attack = new ClosetProber(CLOSET.id);
    const start = h.shard.currentTick;
    for (let frame = 0; frame < 40; frame++) {
      step(h, [
        [prober.client, attack.frame(frame)],
        [hider.client, {}],
      ]);
    }
    return { h, prober, hider, start };
  }

  it('ClosetProber: leer und belegt sind bis zum Ende des Öffnens Byte für Byte gleich', async () => {
    const empty = await probeCloset(false);
    const full = await probeCloset(true);
    // Die Interaktion beginnt im zweiten Frame und dauert 30 Ticks: bis dahin kein Unterschied
    // in dem, was der Angreifer empfängt. Keine Figur, kein Geräusch, gleiche Restzeit.
    const until = empty.start + 30;
    const a = empty.prober.client.bytesBetween(empty.start + 1, until);
    const b = full.prober.client.bytesBetween(full.start + 1, until);
    expect(a.byteLength).toBeGreaterThan(200);
    expect(Buffer.from(a).equals(Buffer.from(b))).toBe(true);
    // Danach unterscheiden sie sich: Im leeren Schrank sitzt jetzt der Angreifer, aus dem
    // belegten wurde der Insasse hinausgesetzt und ist zu sehen.
    expect(empty.prober.client.self.hidePhase).toBe(HidePhase.Hidden);
    expect(empty.prober.client.seen.size).toBe(0);
    expect(full.prober.client.self.hidePhase).toBe(HidePhase.None);
    expect(full.prober.client.seen.size).toBe(1);
    expect(full.hider.client.self.hidePhase).not.toBe(HidePhase.Hidden);
    empty.h.dispose();
    full.h.dispose();
  });

  it('DoorSpammer: höchstens ein Wechsel je Abklingzeit, und die Tür schließt nie auf eine Figur', async () => {
    const h = await createHarness({ level: FOGTEST_LEVEL });
    const door = FOGTEST_LEVEL.doors!.find(
      (def) =>
        Math.abs(def.center[0] - HOUSE.x) < 0.1 && Math.abs(def.center[2] - (HOUSE.z - 19.8)) < 0.1,
    )!;
    const spammer = joinDirect(h, 'spammer', new FogClient(), 'crew');
    const victim = joinDirect(h, 'victim', new FogClient(), 'police');
    const objects = h.system<ObjectsSystem>('objects');
    place(spammer.player, [door.center[0] + 0.3, 0.05, door.center[2] + 1.4]);
    place(victim.player, [door.center[0] - 8, 0.05, door.center[2] + 8]);
    const attack = new DoorSpammer(door.id);
    const run = (frames: number, offset: number): void => {
      for (let frame = 0; frame < frames; frame++) {
        step(h, [
          [spammer.client, attack.frame(offset + frame, { yaw: 32768 })],
          [victim.client, {}],
        ]);
        attack.observe(spammer.client);
      }
    };
    run(120, 0);
    // 60 Versuche in 4 Sekunden, Abklingzeit 15 Ticks: höchstens 8 Wechsel kommen durch.
    expect(attack.toggles).toBeGreaterThanOrEqual(4);
    expect(attack.toggles).toBeLessThanOrEqual(8);
    expect(h.shard.drainStats().counters.interact_denied_busy ?? 0).toBeGreaterThan(30);

    // Jetzt steht jemand in der offenen Tür: Sie geht nicht mehr zu.
    for (let guard = 0; guard < 40 && objects.isDoorClosed(door.id); guard++) run(2, 120);
    expect(objects.isDoorClosed(door.id)).toBe(false);
    place(victim.player, [door.center[0], 0.05, door.center[2]]);
    const before = attack.toggles;
    for (let frame = 0; frame < 90; frame++) {
      step(h, [
        [spammer.client, attack.frame(frame, { yaw: 32768 })],
        [victim.client, {}],
      ]);
      attack.observe(spammer.client);
      expect(objects.isDoorClosed(door.id)).toBe(false);
    }
    expect(attack.toggles).toBe(before);
    expect(h.telemetry.count('kick')).toBe(0);
    h.dispose();
  });

  it('SoundLocator: ein Fenster peilt nur grob, erst viele Fenster nähern sich der Quelle', async () => {
    // Niemand sieht den anderen: Der Hörer bekommt nur Geräusche.
    const h = await createHarness({ level: FOGTEST_LEVEL, visible: () => false });
    const listener = joinDirect(h, 'listener', new FogClient(), 'crew');
    const source = joinDirect(h, 'source', new FogClient(), 'police');
    const locator = new SoundLocator().listen(listener.client);
    // Die Quelle rennt 14 bis 20 m entfernt auf den Hörer zu und wieder weg, immer in
    // derselben Richtung von ihm aus: 8° östlich von Nord.
    const truth = 8;
    const angle = (truth * Math.PI) / 180;
    const yawAway = Math.round((truth / 360) * 65536);
    const origin = { x: 0, z: -150 };
    place(listener.player, [origin.x, 0.05, origin.z]);
    place(source.player, [origin.x + Math.sin(angle) * 14, 0.05, origin.z + Math.cos(angle) * 14]);
    const ticks = 90 * 60;
    let away = true;
    for (let tick = 0; tick < ticks; tick++) {
      const at = source.player.state;
      const distance = Math.hypot(at.x - origin.x, at.z - origin.z);
      if (distance > 20) away = false;
      else if (distance < 14) away = true;
      step(h, [
        [listener.client, {}],
        [
          source.client,
          { yaw: away ? yawAway : (yawAway + 32768) & 0xffff, moveZ: 127, buttons: Button.Sprint },
        ],
      ]);
    }
    const steps = locator.heard.filter((sound) => sound.kind === SoundKind.Step);
    expect(steps.length).toBeGreaterThan(300);
    // Nie etwas Genaueres als Sektor und Stufe, und nie die Figur selbst.
    expect(listener.client.entities.size).toBe(0);
    // Innerhalb eines Fensters von 90 Ticks bleibt der Sektor gleich: Er wechselt höchstens
    // einmal pro Fenster, egal wie viele Schritte der Hörer mittelt.
    let changes = 0;
    for (let index = 1; index < steps.length; index++) {
      if (steps[index]!.sector !== steps[index - 1]!.sector) changes++;
    }
    expect(changes).toBeLessThanOrEqual(Math.ceil(ticks / 90));
    expect(changes).toBeGreaterThan(3);
    // Restfehler: pro Fenster und über den ganzen Lauf gemittelt.
    let sum = 0;
    let windows = 0;
    for (let from = 0; from < ticks; from += 90) {
      const first = h.shard.currentTick - ticks + from;
      const bearing = locator.bearing(first, first + 89, SoundKind.Step);
      if (bearing === null) continue;
      sum += SoundLocator.errorDegrees(bearing, truth);
      windows++;
    }
    const perWindow = sum / windows;
    const overall = SoundLocator.errorDegrees(
      locator.bearing(0, undefined, SoundKind.Step)!,
      truth,
    );
    console.log(
      `SoundLocator: ${steps.length} Schritte in ${windows} Fenstern, Fehler pro Fenster im Mittel ` +
        `${perWindow.toFixed(1)}°, über ${((ticks * TICK_MS) / 1000).toFixed(0)} s gemittelt ${overall.toFixed(1)}°`,
    );
    // Ein einzelnes Fenster ist grob (Sektoren von 22,5° plus feste Abweichung).
    expect(perWindow).toBeGreaterThan(5);
    // Mit Geduld wird es besser. Das ist gewollte Spielinformation (Entwurf Abschnitt 7).
    expect(overall).toBeLessThan(perWindow);
    h.dispose();
  });
});

// ---------------------------------------------------------------------------------------------
// Seit M5: Fahrzeug-ESP (docs/design/M5.md Abschnitt 7 "Fahrzeug-ESP")
// ---------------------------------------------------------------------------------------------

/** Ebene Fläche (wie vehicles.test.ts), optional mit weiteren Quadern. */
function flatLevel(boxes: readonly BoxDef[] = [], half = 400): LevelDef {
  return {
    ...GRAYBOX_LEVEL,
    boxes: [
      { id: 'floor', kind: 'ground', center: [0, -1, 0], halfExtents: [half, 1, half] },
      ...boxes,
    ],
    bounds: { center: [0, 40, 0], halfExtents: [half, 80, half] },
    safeZones: [],
  };
}

/** Ein Harness mit echter Sichtbarkeit (ohne visible) oder mit einer eigenen. */
async function vehicleHarness(level: LevelDef, options: HarnessOptions = {}): Promise<Harness> {
  const content = serverContentFor(level.id, level.killY);
  return createHarness({
    level,
    content,
    pvs: new OpenPvs(level, recordObjectIds(level, content)),
    ...options,
  });
}

/** Ein EspClient direkt am Shard des Harness, mit frischem Ticket. */
function attachEsp(
  h: Harness,
  client: FogClient,
  uid: string,
  side: TicketSide,
  party?: number,
): Player {
  connectDirect(h.shard, client);
  client.hello(
    issueTicket({
      uid,
      name: uid,
      secret: SECRET,
      side,
      now: h.clock.now,
      ...(party === undefined ? {} : { party }),
    }),
  );
  for (let i = 0; i < 60 && !h.shard.getPlayerByUid(uid); i++) h.ticks(1);
  h.ticks(2);
  return h.player(uid);
}

function stepAll(
  h: Harness,
  clients: readonly FogClient[],
  ticks: number,
  after?: () => void,
): void {
  for (let i = 0; i < ticks; i++) {
    for (const client of clients) if (client.welcome && !client.closed) client.input({});
    h.ticks(1);
    after?.();
  }
}

/** Vergisst alles bisher Empfangene (Spawn-Punkte liegen nebeneinander, das ist kein ESP). */
function forget(esp: EspClient): void {
  esp.raw.length = 0;
  esp.seen.clear();
  esp.seenVehicles.clear();
  esp.seatHandles.clear();
}

function carFor(h: Harness, owner: Player, x: number, z: number, model = 1): Vehicle {
  const vehicles = h.system<VehiclesSystem>('vehicles');
  const car = vehicles.spawn(
    model as VehicleModelId,
    { x, y: 0, z },
    0,
    model === 5 ? 'service' : 'owned',
  )!;
  car.owner = owner.id;
  car.team = { faction: owner.faction, party: owner.party };
  return car;
}

describe('Fahrzeug-ESP (docs/design/M5.md Abschnitt 7)', () => {
  it('Fahrzeug hinter der Wand: 10 Sekunden, kein Datensatz und kein Byte mit seiner Lage', async () => {
    const wall: BoxDef = { id: 'wall', kind: 'wall', center: [0, 4, 0], halfExtents: [60, 4, 0.5] };
    const h = await vehicleHarness(flatLevel([wall]));
    const esp = new EspClient();
    const witness = new EspClient();
    const espPlayer = attachEsp(h, esp, 'esp', 'crew');
    const driver = attachEsp(h, new FogClient(), 'driver', 'police');
    const witnessPlayer = attachEsp(h, witness, 'witness', 'crew', 3);
    place(espPlayer, [0, 0.05, -12]);
    place(witnessPlayer, [8, 0.05, 20]);
    const car = carFor(h, driver, 0, 14, 5);
    expect(h.system<VehiclesSystem>('vehicles').board(driver, car, 0)).toBe(true);
    // Erst ausklingen lassen, was vom gemeinsamen Spawn noch nachläuft.
    stepAll(h, [esp, witness], 90);
    forget(esp);
    const carAt: Point[] = [];
    stepAll(h, [esp, witness], 300, () =>
      carAt.push({ x: car.state.x, y: car.state.y, z: car.state.z }),
    );
    expect(esp.seenVehicles.size).toBe(0);
    expect(found(esp, carAt)).toBe(0);
    // Auch der Fahrer (Insasse, Figur mit eigener Sichtprüfung) kommt nicht durch die Wand.
    expect(esp.seen.size).toBe(0);
    // Gegenprobe: Wer freie Sicht hat, bekommt das Auto, seine Lage steht in den Bytes.
    expect(witness.seenVehicles.size).toBe(1);
    expect(found(witness, carAt)).toBeGreaterThan(0);
    h.dispose();
  });

  it('Fahrer ohne Sichtkontakt fehlt in Seats: das Auto kommt, der Sitz bleibt 0', async () => {
    const visibility = new ScriptedVisibility();
    const h = await vehicleHarness(flatLevel(), { visibility });
    const esp = new EspClient();
    const espPlayer = attachEsp(h, esp, 'esp', 'crew');
    const driver = attachEsp(h, new FogClient(), 'driver', 'police');
    place(espPlayer, [0, 0.05, -20]);
    const car = carFor(h, driver, 0, 10, 5);
    expect(h.system<VehiclesSystem>('vehicles').board(driver, car, 0)).toBe(true);
    // Das Auto ist sichtbar, der Fahrer darin nicht (z. B. getönte Scheibe im Gegenlicht: der
    // Strahl zum Kopf ist verdeckt, die neun Punkte des Autos nicht).
    visibility.hide(espPlayer, driver);
    // In jedem Tick: Ein Sitz nennt nur ein Handle, das der Client gerade als Figur bekommt (im
    // Nachlauf nach dem Verdecken noch, danach nicht mehr).
    const seatsKnown = (): void => {
      for (const state of esp.vehicles.values()) {
        for (const seat of state.seats) if (seat !== 0) expect(esp.entities.has(seat)).toBe(true);
      }
    };
    stepAll(h, [esp], 150, seatsKnown);
    expect(esp.vehicles.size).toBe(1);
    expect([...esp.vehicles.values()][0]!.seats).toEqual([0, 0, 0, 0]);
    expect(h.handleOf(espPlayer, driver)).toBe(0);
    // Gegenprobe: Mit Sichtkontakt steht sein Handle im Sitz.
    visibility.reset(espPlayer, driver);
    stepAll(h, [esp], 30, seatsKnown);
    expect([...esp.vehicles.values()][0]!.seats[0]).toBe(h.handleOf(espPlayer, driver));
    expect(h.handleOf(espPlayer, driver)).not.toBe(0);
    h.dispose();
  });

  it('kein Byte unterscheidet fremdes Diebesgut von einem gewöhnlichen Auto', async () => {
    const level = flatLevel([], 1100);
    const content = { ...PORTSOLANO_SERVER, cameras: [] };
    const spot = content.parking[0]!;
    /** Ein Auto auf Platz 0: im ersten Lauf kurzgeschlossen, im zweiten gekauft. Danach schaut ein
     * fremder Räuber aus 15 m zu. Geliefert: sein voller Datensatz ohne Handle. */
    const watch = async (stolen: boolean): Promise<string> => {
      const h = await createHarness({
        level,
        content,
        pvs: new OpenPvs(level, recordObjectIds(level, content)),
        limits: { traffic: { maxDriving: 0 }, ped: { maxInstances: 0 } },
      });
      const thiefClient = new FogClient();
      const esp = new EspClient();
      const thief = attachEsp(h, thiefClient, 'thief', 'crew', 1);
      const viewer = attachEsp(h, esp, 'viewer', 'crew', 2);
      place(viewer, [spot.position[0] + 600, 0.05, spot.position[2]]);
      place(thief, [spot.position[0] + 8, 0.05, spot.position[2]]);
      stepAll(h, [thiefClient, esp], 6);
      const traffic = h.system<TrafficSystem>('traffic');
      const npc = traffic.parkedAt(spot.index);
      expect(npc).toBeGreaterThanOrEqual(0);
      const npcs = h.world.npcs;
      const model = npcs.model[npc]! as VehicleModelId;
      const paint = npcs.paint[npc]!;
      const pose = vehicleSpawn(
        { x: spot.position[0], y: spot.position[1], z: spot.position[2] },
        yawUnitsOf(spot.yaw),
      );
      let car: Vehicle;
      if (stolen) {
        const door = doorPosition(pose, VEHICLES[model], 0);
        const dx = door.x - pose.x;
        const dz = door.z - pose.z;
        const length = Math.hypot(dx, dz);
        place(thief, [door.x + (dx / length) * 0.6, 0.05, door.z + (dz / length) * 0.6]);
        stepAll(h, [esp], 2);
        let handle = 0;
        for (let i = 0; i < 30 && handle === 0; i++) {
          handle = h
            .system<InterestSystem>('interest')
            .handleOfRef(thief, { kind: 'npc', id: npc });
          stepAll(h, [esp], 1);
        }
        for (let i = 0; i < 200 && thief.mount === null; i++) {
          if (thiefClient.welcome) thiefClient.input({ buttons: Button.Interact, target: handle });
          esp.input({});
          h.ticks(1);
        }
        car = h.world.vehicles.get(thief.mount!.vehicle)!;
        stepAll(h, [thiefClient, esp], 5);
        expect(h.system<StreetSystem>('street').itemIdOf(car)).toBeDefined();
      } else {
        traffic.release(npc);
        car = carFor(h, thief, spot.position[0], spot.position[2], model);
        car.state = pose;
        car.lastValid = pose;
        car.paint = paint;
        h.system<VehiclesSystem>('vehicles').board(thief, car, 0);
        stepAll(h, [thiefClient, esp], 5);
      }
      // Der Dieb steigt aus und geht 60 m weg, das Auto steht still.
      h.system<VehiclesSystem>('vehicles').eject(thief, 'leave');
      place(thief, [spot.position[0] + 60, 0.05, spot.position[2] + 60]);
      stepAll(h, [thiefClient, esp], 700);
      // Jetzt kommt der Zuschauer und bekommt den ersten vollen Datensatz.
      place(viewer, [spot.position[0] - 15, 0.05, spot.position[2]]);
      const records: { handle: number; text: string }[] = [];
      esp.onSnapshot = (message) => {
        for (const record of message.vehicles) {
          records.push({ handle: record.handle, text: JSON.stringify({ ...record, handle: 0 }) });
        }
      };
      stepAll(h, [thiefClient, esp], 60);
      // Das Handle des Autos: der Datensatz an seiner Stelle (der Client kennt nur Handles).
      let handle = 0;
      for (const [candidate, state] of esp.vehicles) {
        const dx = state.x / 64 - car.state.x;
        const dz = state.z / 64 - car.state.z;
        if (Math.hypot(dx, dz) < 0.5) handle = candidate;
      }
      h.dispose();
      expect(handle).not.toBe(0);
      const mine = records.filter((record) => record.handle === handle).map((r) => r.text);
      expect(mine.length).toBeGreaterThan(0);
      return mine.join('\n');
    };
    const stolen = await watch(true);
    const bought = await watch(false);
    expect(stolen).toBe(bought);
  });
});
