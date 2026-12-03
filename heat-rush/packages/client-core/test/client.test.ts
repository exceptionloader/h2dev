import { DOOR_ID_BASE, GRAYBOX_LEVEL, type LevelDef } from '@heatrush/content';
import {
  ACTION_OK,
  ActionError,
  ActionKind,
  Activity,
  ArrestKind,
  BAG_ID_BASE,
  BUTTON_MASK,
  Button,
  EntityField,
  EntityFlag,
  EntityKind,
  EventType,
  ExtractPhase,
  Faction,
  FeedKind,
  HANDLE_MIN,
  HELICOPTER_ID,
  HIDE_SPOT_ID_BASE,
  CONTAINER_ID_BASE,
  HidePhase,
  HitZone,
  InputDevice,
  KickReason,
  LEAD_UNKNOWN,
  LootTier,
  ObjectKind,
  ObjectState,
  PITCH_LIMIT,
  PROTOCOL_VERSION,
  PlayerStatus,
  RoundPhase,
  SELF_FIELD_MASK,
  SelfField,
  SelfFlag,
  ShotImpact,
  SoundKind,
  SoundRange,
  TICK_MS,
  TICK_RATE,
  Weather,
  decodeClientMessage,
  diffEntityState,
  emptyCarry,
  emptyDrive,
  emptyExtract,
  emptyPolice,
  emptySeat,
  encodeServerMessage,
  fullEntityRecord,
  isPoliceOutfit,
  packEnv,
  packLook,
  packPose,
  packYaw8,
  quantizePos,
  unpackLook,
  type ActionCode,
  type ActionMessage,
  type CharacterState,
  type ClientMessage,
  type EntityRecord,
  type EntityState,
  type InputMessage,
  type ObjectRecord,
  type SelfState,
  type ServerEvent,
  type ServerMessage,
  type TeamMarker,
} from '@heatrush/protocol';
import { CARRY, DAY, SimWorld, loadSpeedScale, steadyEnv, type SimInput } from '@heatrush/sim';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  GameClient,
  SnapshotState,
  VIEW_DELAY_UNKNOWN,
  type GameClientOptions,
  type InputSample,
  type SocketLike,
} from '../src/index';

/** Server-Tick im Welcome. Die erste Eingabe des Clients gilt dann für Tick 104. */
const WELCOME_TICK = 100;
const FIRST_INPUT_TICK = WELCOME_TICK + 4;

const NEUTRAL: InputSample = {
  moveX: 0,
  moveZ: 0,
  yaw: 0,
  pitch: 0,
  buttons: 0,
  slot: 0,
  target: 0,
};
const FORWARD: InputSample = { ...NEUTRAL, moveZ: 127, buttons: Button.Sprint };

/**
 * Attrappe für den WebSocket. Alles, was der Client sendet, läuft durch den strengen Decoder
 * des Servers: Schickt der Client etwas Ungültiges, scheitert der Test sofort.
 */
class FakeSocket implements SocketLike {
  binaryType = '';
  readyState = 1;
  closed = false;
  readonly sent: ClientMessage[] = [];
  onopen: ((event: never) => void) | null = null;
  onmessage: ((event: never) => void) | null = null;
  onclose: ((event: never) => void) | null = null;
  onerror: ((event: never) => void) | null = null;

  send(data: Uint8Array): void {
    this.sent.push(decodeClientMessage(data));
  }

  close(): void {
    this.closed = true;
  }

  deliver(message: ServerMessage): void {
    this.deliverBytes(encodeServerMessage(message));
  }

  deliverBytes(bytes: Uint8Array): void {
    const handler = this.onmessage as ((event: { data: unknown }) => void) | null;
    handler?.({ data: bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) });
  }

  inputs(): InputMessage[] {
    return this.sent.filter((message): message is InputMessage => message.type === 'input');
  }

  actions(): ActionMessage[] {
    return this.sent.filter((message): message is ActionMessage => message.type === 'action');
  }
}

let world: SimWorld;

beforeAll(async () => {
  world = await SimWorld.create(GRAYBOX_LEVEL);
});

afterAll(() => {
  world.dispose();
});

/** Eine Figur, die schon auf dem Boden steht (damit Vorhersagen ohne Fallen beginnen). */
function standingState(): CharacterState {
  let state = world.spawnState(0);
  const idle: SimInput = { moveX: 0, moveZ: 0, yaw: 0, buttons: 0 };
  for (let i = 0; i < 30; i++) state = world.step(state, idle);
  return state;
}

function selfState(state: CharacterState, overrides: Partial<SelfState> = {}): SelfState {
  return {
    state,
    health: 100,
    status: PlayerStatus.Alive,
    statusTicks: 0,
    heat: 0,
    slot: 0,
    ammo: 0,
    reserve: 0,
    burst: 0,
    flags: 0,
    activity: Activity.None,
    activityLeft: 0,
    activityTarget: 0,
    hideSpot: 0,
    hidePhase: HidePhase.None,
    // Seit M4: keine Beute, keine Extraction, keine Ladungen.
    carry: emptyCarry(),
    extract: emptyExtract(),
    charges: 0,
    // Seit M5: zu Fuß, ohne Fahrzeug und ohne Polizei-Anzeige.
    seat: emptySeat(),
    drive: emptyDrive(),
    police: emptyPolice(),
    ...overrides,
  };
}

/**
 * Ganzer eigener Zustand einer Figur zu Fuß (seit M5, fullSelfMask im Protokoll): ohne Drive, das
 * nur der Fahrer bekommt, und ohne leeren Sitz und leere Polizei-Werkzeuge.
 */
const FOOT_SELF_MASK = SELF_FIELD_MASK & ~SelfField.Drive & ~SelfField.Seat & ~SelfField.Police;

/** Aussehen: Waffe in der Hand und Outfit (ab 32 Uniform der Polizei). */
const look = (weapon: number, outfit: number): number =>
  packLook({ weapon, outfit, loot: 0, hot: false, heat: 0 });

/** Eine fremde Figur, wie ein Test sie beschreibt: in Metern und Protokoll-Winkeln. */
interface TestEntity {
  id: number;
  x: number;
  y: number;
  z: number;
  yaw: number;
  pitch: number;
  flags: number;
  status: PlayerStatus;
  look: number;
}

/** Stand einer Figur aus einem Test in Leitungs-Einheiten. */
function wireState(entity: TestEntity): EntityState {
  return {
    kind: EntityKind.Character,
    x: quantizePos(entity.x),
    y: quantizePos(entity.y),
    z: quantizePos(entity.z),
    yaw: packYaw8(entity.yaw),
    pose: packPose(entity.pitch, entity.flags, 0),
    status: entity.status,
    look: entity.look,
    activity: Activity.None,
    left: 0,
  };
}

/** Voller Datensatz zu einer Figur aus einem Test. */
function fullRecord(entity: TestEntity): EntityRecord {
  return fullEntityRecord(entity.id, wireState(entity));
}

interface SnapshotExtras {
  removed?: number[];
  records?: EntityRecord[];
  objects?: ObjectRecord[];
  team?: TeamMarker[];
  selfMask?: number;
}

interface Rig {
  socket: FakeSocket;
  client: GameClient;
  clock: { now: number };
  start: CharacterState;
  welcome(overrides?: Partial<Extract<ServerMessage, { type: 'welcome' }>>): void;
  /**
   * Liefert einen Snapshot aus. Ohne `lead` meldet er keinen Vorlauf: Dann regelt der Client
   * sein Tempo nicht nach, und die Tests bleiben auf den Tick genau steuerbar.
   */
  /**
   * entities ist die vollständige Liste der Figuren, die der Client danach halten soll. Gesendet
   * wird wie vom Server nur der Unterschied: Eine neue Figur kommt als voller Datensatz, eine
   * geänderte als Delta, eine unveränderte gar nicht, und wer in der Liste des vorigen Aufrufs
   * stand und jetzt fehlt, wird entfernt.
   */
  snapshot(tick: number, self?: Partial<SelfState>, entities?: TestEntity[], lead?: number): void;
  /** Liefert einen Snapshot mit frei gewählten Abschnitten aus (Deltas, Objekte, Team). */
  raw(tick: number, extras: SnapshotExtras, self?: Partial<SelfState>): void;
  /** Lässt die Uhr des Clients laufen und führt genau `count` Simulations-Ticks aus. */
  ticks(count: number, sample?: InputSample): void;
}

function createRig(options: Partial<GameClientOptions> = {}): Rig {
  const held = new Map<number, EntityState>();
  const socket = new FakeSocket();
  const clock = { now: WELCOME_TICK * TICK_MS };
  const start = standingState();
  const client = new GameClient({
    socket,
    ticket: 'ticket',
    world,
    now: () => clock.now,
    ...options,
  });
  let confirmed = start;
  const rig: Rig = {
    socket,
    client,
    clock,
    start,
    welcome(overrides = {}) {
      socket.deliver({
        type: 'welcome',
        protocolVersion: PROTOCOL_VERSION,
        playerId: 7,
        tickRate: TICK_RATE,
        serverTick: WELCOME_TICK,
        levelId: GRAYBOX_LEVEL.id,
        yaw: 0,
        faction: Faction.Crew,
        resumed: false,
        levelHash: 0,
        state: start,
        ...overrides,
      });
      client.update(clock.now, () => NEUTRAL);
    },
    snapshot(tick, self = {}, entities = [], lead = LEAD_UNKNOWN) {
      if (self.state) confirmed = self.state;
      const present = entities.map((entity) => entity.id);
      const removed = [...held.keys()].filter((id) => !present.includes(id));
      for (const id of removed) held.delete(id);
      const records: EntityRecord[] = [];
      for (const entity of entities) {
        const next = wireState(entity);
        const record = diffEntityState(entity.id, held.get(entity.id), next);
        held.set(entity.id, next);
        if (record) records.push(record);
      }
      socket.deliver({
        type: 'snapshot',
        tick,
        lead,
        selfMask: FOOT_SELF_MASK,
        self: selfState(confirmed, self),
        removed,
        entities: records,
        vehicles: [],
        objects: [],
        team: [],
      });
    },
    raw(tick, extras, self = {}) {
      if (self.state) confirmed = self.state;
      socket.deliver({
        type: 'snapshot',
        tick,
        lead: LEAD_UNKNOWN,
        selfMask: extras.selfMask ?? FOOT_SELF_MASK,
        self: selfState(confirmed, self),
        removed: extras.removed ?? [],
        entities: extras.records ?? [],
        vehicles: [],
        objects: extras.objects ?? [],
        team: extras.team ?? [],
      });
    },
    ticks(count, sample = NEUTRAL) {
      for (let i = 0; i < count; i++) {
        const before = client.stats.inputsSent;
        clock.now += TICK_MS;
        client.update(clock.now, () => sample);
        if (client.stats.inputsSent === before) {
          // Rundungsfehler der Uhr: Es fehlte ein Hauch zu einem ganzen Tick.
          clock.now += 0.001;
          client.update(clock.now, () => sample);
        }
        expect(client.stats.inputsSent).toBe(before + 1);
      }
    },
  };
  return rig;
}

describe('Anmeldung', () => {
  it('meldet sich mit Protokoll Version 5 und Maus und Tastatur als Standardgerät an', () => {
    const { socket, client } = createRig();
    expect(PROTOCOL_VERSION).toBe(5);
    expect(socket.sent).toEqual([
      {
        type: 'hello',
        protocolVersion: PROTOCOL_VERSION,
        device: InputDevice.MouseKeyboard,
        ticket: 'ticket',
      },
    ]);
    expect(client.status).toBe('authenticating');
  });

  it('nennt das Eingabegerät aus den Optionen', () => {
    for (const device of Object.values(InputDevice)) {
      const { socket } = createRig({ device });
      expect(socket.sent[0]).toMatchObject({ type: 'hello', device });
    }
  });

  it('übernimmt Seite und Reconnect-Kennzeichen aus dem Welcome', () => {
    const fresh = createRig();
    expect(fresh.client.faction).toBeNull();
    expect(fresh.client.resumed).toBe(false);
    expect(fresh.client.self).toBeNull();
    fresh.welcome();
    expect(fresh.client.status).toBe('playing');
    expect(fresh.client.faction).toBe(Faction.Crew);
    expect(fresh.client.resumed).toBe(false);
    expect(fresh.client.playerId).toBe(7);

    const resumed = createRig();
    resumed.welcome({ faction: Faction.Police, resumed: true, yaw: 4096 });
    expect(resumed.client.faction).toBe(Faction.Police);
    expect(resumed.client.resumed).toBe(true);
    expect(resumed.client.spawnYaw).toBe(4096);
    // Nach einem Reconnect steht die Figur, wo der Server sie führt, nicht am Spawn.
    expect(resumed.client.predictedState).toEqual(resumed.start);
  });

  it('lehnt einen Server mit anderer Protokollversion ab', () => {
    const rig = createRig();
    rig.welcome({ protocolVersion: PROTOCOL_VERSION + 1 });
    expect(rig.client.status).toBe('closed');
    expect(rig.client.cause?.kind).toBe('incompatible');
  });

  it('lehnt einen Server mit anderen Kacheln ab (levelHash, seit M5)', () => {
    const rig = createRig();
    rig.welcome({ levelHash: 0x1234abcd });
    expect(rig.client.status).toBe('closed');
    expect(rig.client.cause).toEqual({ kind: 'incompatible', detail: 'level_hash' });
  });

  it('schickt Fahrzeug- und Polizei-Aktionen nur im eigenen Budget von 1 pro Sekunde', () => {
    const rig = createRig();
    rig.welcome();
    expect(rig.client.setSiren(true)).not.toBeNull();
    // Dieselbe Art gleich danach: abgelehnt, ohne etwas zu senden. Eine andere Art hat ihr Budget.
    expect(rig.client.setSiren(false)).toBeNull();
    expect(rig.client.requestRoadblock(1)).not.toBeNull();
    expect(rig.client.laySpikeStrip()).not.toBeNull();
    expect(rig.client.callVehicle(0xfc10, 1)).not.toBeNull();
    // Der Client rechnet mit etwas Abstand zum Budget des Servers: nach gut einer Sekunde wieder.
    rig.clock.now += 1500;
    expect(rig.client.setSiren(false)).not.toBeNull();
  });

  it('schließt die Verbindung, wenn der Server etwas Ungültiges schickt', () => {
    const rig = createRig();
    rig.welcome();
    const bytes = encodeServerMessage({
      type: 'snapshot',
      tick: WELCOME_TICK + 1,
      lead: LEAD_UNKNOWN,
      selfMask: FOOT_SELF_MASK,
      self: selfState(rig.start),
      removed: [],
      entities: [],
      vehicles: [],
      objects: [],
      team: [],
    });
    // Status 8 gibt es nicht (7 ist seit M4 Extracted). Er steht hinter Kopf (8 Byte),
    // Bewegungszustand (25) und Leben (1).
    bytes[34] = 8;
    rig.socket.deliverBytes(bytes);
    expect(rig.client.status).toBe('closed');
    expect(rig.client.cause?.kind).toBe('protocol_error');
    expect(rig.client.self).toBeNull();
    expect(rig.socket.closed).toBe(true);
  });

  it('meldet einen Rauswurf mit Grund', () => {
    const causes: unknown[] = [];
    const rig = createRig({ onClose: (cause) => causes.push(cause) });
    rig.welcome();
    rig.socket.deliver({ type: 'kick', reason: KickReason.BadVersion });
    expect(causes).toEqual([{ kind: 'kicked', reason: KickReason.BadVersion }]);
  });
});

describe('Eingabe-Frames', () => {
  it('sendet Tasten (16 Bit), Slot und Ziel aus der abgetasteten Eingabe', () => {
    const rig = createRig();
    rig.welcome();
    const sample: InputSample = {
      moveX: -127,
      moveZ: 127,
      yaw: 65535,
      pitch: -PITCH_LIMIT,
      buttons: BUTTON_MASK,
      slot: 3,
      target: 513,
    };
    rig.ticks(1, sample);
    rig.ticks(1, { ...NEUTRAL, buttons: Button.Handbrake, slot: 1 });
    expect(rig.socket.inputs()).toEqual([
      {
        type: 'input',
        tick: FIRST_INPUT_TICK,
        ackTick: 0,
        viewDelay: VIEW_DELAY_UNKNOWN,
        ...sample,
      },
      {
        type: 'input',
        tick: FIRST_INPUT_TICK + 1,
        ackTick: 0,
        viewDelay: VIEW_DELAY_UNKNOWN,
        ...NEUTRAL,
        buttons: Button.Handbrake,
        slot: 1,
      },
    ]);
  });

  it('nennt dem Abtaster den Tick, für den die Eingabe gilt, auch nach übersprungenen Ticks', () => {
    // Kosmetische Vorhersagen (eigener Schuss, Rückstoß) ordnen sich damit den Snapshots zu.
    const rig = createRig();
    rig.welcome();
    const asked: number[] = [];
    const sampler = (tick: number): InputSample => {
      asked.push(tick);
      return NEUTRAL;
    };
    rig.clock.now += TICK_MS * 3 + 0.01;
    rig.client.update(rig.clock.now, sampler);
    // Langer Frame: Die Tick-Nummern dazwischen werden übersprungen, nicht abgetastet.
    rig.snapshot(WELCOME_TICK + 2);
    rig.clock.now += TICK_MS * 12;
    rig.client.update(rig.clock.now, sampler);
    const sent = rig.socket.inputs().map((input) => input.tick);
    expect(asked).toEqual(sent);
    expect(asked.slice(0, 3)).toEqual([
      FIRST_INPUT_TICK,
      FIRST_INPUT_TICK + 1,
      FIRST_INPUT_TICK + 2,
    ]);
    expect(asked.at(-1)! - asked[2]!).toBeGreaterThan(asked.length - 3);
  });

  it('bestätigt den letzten Snapshot', () => {
    const rig = createRig();
    rig.welcome();
    rig.snapshot(WELCOME_TICK + 1);
    rig.ticks(1);
    rig.snapshot(WELCOME_TICK + 3);
    rig.ticks(1);
    expect(rig.socket.inputs().map((input) => input.ackTick)).toEqual([
      WELCOME_TICK + 1,
      WELCOME_TICK + 3,
    ]);
  });

  it('meldet als Darstellungsverzögerung 48 (3 Ticks), solange kein Snapshot da ist', () => {
    const rig = createRig();
    rig.welcome();
    rig.ticks(3);
    expect(VIEW_DELAY_UNKNOWN).toBe(48);
    expect(rig.socket.inputs().map((input) => input.viewDelay)).toEqual([48, 48, 48]);
  });

  it('meldet, wie weit hinter dem bestätigten Snapshot andere Spieler dargestellt werden', () => {
    const rig = createRig();
    rig.welcome();
    // Snapshots kommen ohne Laufzeit an: Tick t zum Zeitpunkt t * TICK_MS.
    let tick = WELCOME_TICK;
    const receive = (count: number): void => {
      for (let i = 0; i < count; i++) {
        tick++;
        rig.clock.now = tick * TICK_MS;
        rig.snapshot(tick);
      }
    };
    /** Verzögerung in den Eingaben, die `ticksLater` Ticks nach dem letzten Snapshot entstehen. */
    const delayAfter = (ticksLater: number): number => {
      const before = rig.socket.inputs().length;
      rig.clock.now = (tick + ticksLater) * TICK_MS;
      rig.client.update(rig.clock.now, () => NEUTRAL);
      const fresh = rig.socket.inputs().slice(before);
      // Seit dem letzten update() ist mehr als ein Tick vergangen: Es entsteht mindestens eine
      // Eingabe, und alle aus diesem Frame melden denselben Wert.
      expect(fresh.length).toBeGreaterThan(0);
      expect(new Set(fresh.map((input) => input.viewDelay)).size).toBe(1);
      expect(fresh[0]!.ackTick).toBe(tick);
      return fresh[0]!.viewDelay;
    };

    receive(12);
    // Dargestellt wird 100 ms (3 Ticks) hinter der geschätzten Server-Zeit. Ein halber Tick
    // nach dem letzten Snapshot liegt der Darstellungs-Tick also 2,5 Ticks hinter ihm.
    expect(delayAfter(0.5)).toBe(40);
    receive(1);
    expect(delayAfter(1)).toBe(32);
    receive(1);
    expect(delayAfter(2)).toBe(16);
    receive(1);
    // Bleiben Snapshots aus, zeigt der Client den neuesten, den er hat: Verzögerung 0.
    expect(delayAfter(3)).toBe(0);
    receive(1);
    expect(delayAfter(9)).toBe(0);
  });

  it('meldet nie mehr als den Abstand zum ältesten gepufferten Snapshot', () => {
    const rig = createRig();
    rig.welcome();
    // Der allererste Snapshot: Es gibt nichts Älteres, also wird genau er gezeigt.
    rig.snapshot(WELCOME_TICK + 1);
    rig.ticks(1);
    expect(rig.socket.inputs().at(-1)!.viewDelay).toBe(0);
    // Ein zweiter kommt sofort hinterher (Stau): gezeigt wird weiter der erste, 2 Ticks zurück.
    rig.snapshot(WELCOME_TICK + 3);
    rig.ticks(1);
    expect(rig.socket.inputs().at(-1)!.viewDelay).toBe(32);
  });
});

describe('Hänger und lange Frames', () => {
  const update = (rig: Rig, afterMs: number, sample: InputSample = NEUTRAL): void => {
    rig.clock.now += afterMs;
    rig.client.update(rig.clock.now, () => sample);
  };

  it('schweigt nach 500 ms ohne Snapshot, aber nie mit einem unbestätigten Snapshot', () => {
    const rig = createRig();
    rig.welcome();
    rig.snapshot(WELCOME_TICK + 1);
    rig.ticks(3);
    // Es kommt nichts mehr an: Nach 500 ms erzeugt der Client keine Eingaben mehr.
    update(rig, 600);
    expect(rig.client.stats.stalled).toBe(true);
    const sent = rig.socket.inputs().length;
    update(rig, 100);
    expect(rig.socket.inputs()).toHaveLength(sent);

    // Ein Snapshot kommt an, aber update() läuft lange nicht (Tab im Hintergrund). Beim
    // nächsten Aufruf ist dieser Snapshot schon älter als 500 ms.
    rig.snapshot(WELCOME_TICK + 5);
    update(rig, 1100);
    // Er ist noch unbestätigt: Schwiege der Client jetzt, pausierte der Server seine Snapshots
    // mangels Bestätigung, und beide warteten für immer aufeinander.
    expect(rig.client.stats.stalled).toBe(false);
    expect(rig.socket.inputs().length).toBeGreaterThan(sent);
    expect(rig.socket.inputs().at(-1)!.ackTick).toBe(WELCOME_TICK + 5);

    // Jetzt ist alles bestätigt. Ohne neue Snapshots schweigt der Client wieder.
    const sentAfterAck = rig.socket.inputs().length;
    update(rig, 600);
    expect(rig.client.stats.stalled).toBe(true);
    expect(rig.socket.inputs()).toHaveLength(sentAfterAck);
  });

  it('überspringt nach einem langen Frame die Ticks, die es nicht mehr simuliert', () => {
    const rig = createRig();
    rig.welcome();
    rig.ticks(3, FORWARD);
    expect(rig.socket.inputs().at(-1)!.tick).toBe(FIRST_INPUT_TICK + 2);
    // Ein Frame dauert zehn Ticks. Simuliert werden höchstens fünf pro Frame.
    update(rig, 10 * TICK_MS + 0.01, FORWARD);
    const ticks = rig.socket.inputs().map((input) => input.tick);
    // Die fünf gesendeten Eingaben gelten für die jüngsten fünf Ticks. Die Tick-Uhr ist nicht
    // zurückgefallen: Die Nummern dazwischen wurden übersprungen.
    expect(ticks.slice(-5)).toEqual([8, 9, 10, 11, 12].map((offset) => FIRST_INPUT_TICK + offset));
    expect(ticks).toHaveLength(8);
    // Das ist kein Neustellen der Uhr: Sie lief richtig, nur der Frame war lang. Die Regelung
    // des Vorlaufs läuft deshalb unverändert weiter.
    expect(rig.client.stats.resyncs).toBe(0);

    // Für die übersprungenen Ticks rechnet die Vorhersage dieselbe Ersatzregel wie der Server:
    // dreimal die letzte Eingabe, danach ohne Tasten.
    const forward: SimInput = { moveX: 0, moveZ: 127, yaw: 0, buttons: Button.Sprint };
    const idle: SimInput = { moveX: 0, moveZ: 0, yaw: 0, buttons: 0 };
    let server = rig.start;
    for (const input of [
      ...Array<SimInput>(3).fill(forward), // echte Eingaben
      ...Array<SimInput>(3).fill(forward), // wiederholt
      ...Array<SimInput>(2).fill(idle), // ohne Tasten
      ...Array<SimInput>(5).fill(forward), // echte Eingaben nach dem langen Frame
    ]) {
      server = world.step(server, input);
    }
    expect(rig.client.predictedState).toEqual(server);
    rig.snapshot(FIRST_INPUT_TICK + 12, { state: server });
    expect(rig.client.stats.corrections).toBe(0);
  });

  it('wertet die Rückmeldungen des Servers auch dann aus, wenn jeder Frame Ticks überspringt', () => {
    const rig = createRig();
    rig.welcome();
    rig.ticks(1);
    // 5 FPS: Jeder Frame dauert sechs Ticks, einer davon wird übersprungen. Der Server meldet
    // dazu durchgehend, dass die Eingaben zwei Ticks zu spät ankommen.
    let serverTick = FIRST_INPUT_TICK + 2;
    const newestPerFrame: number[] = [];
    for (let frame = 0; frame < 5; frame++) {
      update(rig, 6 * TICK_MS + 0.01);
      const newest = rig.socket.inputs().at(-1)!.tick;
      newestPerFrame.push(newest);
      serverTick = Math.max(serverTick + 1, newest + 2);
      rig.snapshot(serverTick, {}, [], newest - serverTick);
    }
    // Nach der dritten Meldung in Folge wird die Uhr um 4 Ticks vorgestellt (bis zum kleinsten
    // Vorlauf 2, gemeldet -2). Würde jeder lange Frame die Regelung zurücksetzen, käme es nie
    // dazu, und bei niedriger Bildrate verfiele dauerhaft jede Eingabe.
    const steps = newestPerFrame.slice(1).map((tick, i) => tick - newestPerFrame[i]!);
    expect(steps).toEqual([6, 6, 6 + 4, 6]);
    expect(rig.client.stats.resyncs).toBe(1);
  });

  it('überspringt bei normalen Frames nichts', () => {
    const rig = createRig();
    rig.welcome();
    for (let i = 0; i < 20; i++) {
      rig.snapshot(WELCOME_TICK + 1 + i);
      update(rig, 5 * TICK_MS + 0.01);
    }
    const ticks = rig.socket.inputs().map((input) => input.tick);
    expect(ticks).toEqual(Array.from({ length: 100 }, (_, i) => FIRST_INPUT_TICK + i));
    expect(rig.client.stats.resyncs).toBe(0);
  });
});

describe('Regelung des Vorlaufs', () => {
  /** Meldet dem Client, dass der Server zum Tick `tick` Eingaben bis `receivedTick` hat. */
  const report = (rig: Rig, tick: number, receivedTick: number): void =>
    rig.snapshot(tick, {}, [], receivedTick - tick);

  const playing = (): Rig => {
    const rig = createRig();
    rig.welcome();
    rig.ticks(6);
    expect(rig.socket.inputs().at(-1)!.tick).toBe(FIRST_INPUT_TICK + 5);
    return rig;
  };
  const LAST_SENT = FIRST_INPUT_TICK + 5;

  it('stellt die Uhr nicht vor, wenn der Vorlauf nur sinkt, weil gerade nichts ankommt', () => {
    const rig = playing();
    // Die Leitung hängt (oder der eigene Frame dauert lange): Der Server hat weiter nur die
    // Eingaben bis LAST_SENT und meldet deshalb einen immer kleineren Vorlauf.
    for (let tick = LAST_SENT + 1; tick <= LAST_SENT + 10; tick++) report(rig, tick, LAST_SENT);
    expect(rig.client.stats.lead).toBe(-10);
    // Diese Meldungen sagen nichts über die Tick-Uhr: Die fehlenden Eingaben sind unterwegs.
    expect(rig.client.stats.resyncs).toBe(0);
    rig.ticks(1);
    expect(rig.socket.inputs().at(-1)!.tick).toBe(LAST_SENT + 1);
  });

  it('stellt die Uhr vor, wenn neue Eingaben dreimal in Folge zu spät ankommen', () => {
    const rig = playing();
    // Jede Meldung zeigt eine neu angekommene Eingabe, aber immer zwei Ticks zu spät.
    report(rig, LAST_SENT - 1, LAST_SENT - 3);
    report(rig, LAST_SENT, LAST_SENT - 2);
    expect(rig.client.stats.resyncs).toBe(0);
    report(rig, LAST_SENT + 1, LAST_SENT - 1);
    // Mit Vorlauf -2 verfällt jede Eingabe. Nachregeln um 2 % dauerte Sekunden.
    expect(rig.client.stats.resyncs).toBe(1);
    // Der angestrebte Vorlauf ist wegen der Verspätung auf 3 gestiegen. Vorgestellt wird aber
    // nur bis zum kleinsten Vorlauf von 2: 2 - (-2) = 4 Ticks vor. Den Rest regelt das Tempo.
    expect(rig.client.stats.leadTarget).toBe(3);
    rig.ticks(1);
    expect(rig.socket.inputs().at(-1)!.tick).toBe(LAST_SENT + 4 + 1);
  });

  it('hält die Uhr an, wenn der Vorlauf über 6 liegt, also bevor der Server Eingaben ablehnt', () => {
    const rig = playing();
    // Vorlauf 7: noch innerhalb der 8 Ticks, die der Server annimmt, aber nah an der Grenze.
    report(rig, LAST_SENT - 9, LAST_SENT - 2);
    report(rig, LAST_SENT - 8, LAST_SENT - 1);
    expect(rig.client.stats.resyncs).toBe(0);
    report(rig, LAST_SENT - 7, LAST_SENT);
    expect(rig.client.stats.resyncs).toBe(1);
    // Zurückstellen geht nicht (Tick-Nummern steigen nur): Der Client wartet 7 - 2 = 5 Ticks.
    const sent = rig.socket.inputs().length;
    for (let i = 0; i < 5; i++) {
      rig.clock.now += TICK_MS;
      rig.client.update(rig.clock.now, () => NEUTRAL);
    }
    expect(rig.socket.inputs()).toHaveLength(sent);
    rig.ticks(1);
    expect(rig.socket.inputs().at(-1)!.tick).toBe(LAST_SENT + 1);
  });

  it('regelt bei einem Vorlauf von 0 bis 6 nur das Tempo nach', () => {
    for (const lead of [0, 1, 4, 6]) {
      const rig = playing();
      for (let i = 0; i < 6; i++) report(rig, LAST_SENT - 5 + i - lead, LAST_SENT - 5 + i);
      expect(rig.client.stats.lead, String(lead)).toBe(lead);
      expect(rig.client.stats.resyncs, String(lead)).toBe(0);
    }
  });

  it('zählt einen einzelnen Ausreißer nicht', () => {
    const rig = playing();
    report(rig, LAST_SENT - 3, LAST_SENT - 5);
    report(rig, LAST_SENT - 2, LAST_SENT - 4);
    // Dazwischen eine Meldung im grünen Bereich: Die Zählung beginnt von vorn.
    report(rig, LAST_SENT - 1, LAST_SENT);
    rig.ticks(3);
    report(rig, LAST_SENT + 3, LAST_SENT + 1);
    report(rig, LAST_SENT + 4, LAST_SENT + 2);
    expect(rig.client.stats.lead).toBe(-2);
    expect(rig.client.stats.resyncs).toBe(0);
    // Die dritte verspätete Meldung in Folge stellt die Uhr dann doch.
    report(rig, LAST_SENT + 5, LAST_SENT + 3);
    expect(rig.client.stats.resyncs).toBe(1);
  });
});

describe('Eigener Zustand', () => {
  it('liefert den eigenen Zustand aus dem letzten Snapshot', () => {
    const rig = createRig();
    rig.welcome();
    expect(rig.client.self).toBeNull();
    const first = {
      health: 64,
      status: PlayerStatus.Alive,
      heat: 3,
      slot: 2,
      ammo: 17,
      reserve: 120,
      burst: 4,
      flags: SelfFlag.Protected | SelfFlag.Reloading,
    };
    rig.snapshot(WELCOME_TICK + 1, first);
    expect(rig.client.self).toEqual(selfState(rig.start, first));
    rig.snapshot(WELCOME_TICK + 2, { health: 0, status: PlayerStatus.Dead, statusTicks: 1800 });
    expect(rig.client.self).toEqual(
      selfState(rig.start, { health: 0, status: PlayerStatus.Dead, statusTicks: 1800 }),
    );
    // Ein veralteter Snapshot überschreibt nichts.
    rig.snapshot(WELCOME_TICK + 1, { health: 99 });
    expect(rig.client.self!.health).toBe(0);
  });

  it('sagt mit neutraler Eingabe vorher, solange die Figur nicht lebt, und sendet trotzdem die echte', () => {
    for (const status of Object.values(PlayerStatus)) {
      if (status === PlayerStatus.Alive) continue;
      const rig = createRig();
      rig.welcome();
      rig.snapshot(WELCOME_TICK + 1, { status });
      rig.ticks(10, FORWARD);
      const predicted = rig.client.predictedState;
      expect(predicted.x, String(status)).toBe(rig.start.x);
      expect(predicted.z, String(status)).toBe(rig.start.z);
      expect(predicted.vx, String(status)).toBe(0);
      expect(predicted.vz, String(status)).toBe(0);
      // Der Server bekommt die echten Tasten: Was sie in diesem Status bewirken, entscheidet er.
      expect(rig.socket.inputs().at(-1)).toMatchObject({ moveZ: 127, buttons: Button.Sprint });
    }
  });

  it('sagt die Bewegung normal vorher, solange die Figur lebt', () => {
    const rig = createRig();
    rig.welcome();
    rig.snapshot(WELCOME_TICK + 1, { status: PlayerStatus.Alive });
    rig.ticks(10, FORWARD);
    // Yaw 0 blickt nach +Z.
    expect(rig.client.predictedState.z).toBeGreaterThan(rig.start.z + 1);
  });

  it('bleibt beim neutralen Rechnen im Einklang mit dem Server (keine Korrekturen)', () => {
    const rig = createRig();
    rig.welcome();
    rig.snapshot(WELCOME_TICK + 1, { status: PlayerStatus.Cuffed });
    rig.ticks(6, FORWARD);
    // Der Server rechnet eine gefesselte Figur ohne Tasten: Sie steht.
    const idle: SimInput = { moveX: 0, moveZ: 0, yaw: 0, buttons: 0 };
    let server = rig.start;
    // Der Snapshot oben galt für Tick 101. Bis Tick 107 folgen sechs weitere Schritte.
    for (let tick = WELCOME_TICK + 2; tick <= FIRST_INPUT_TICK + 3; tick++) {
      server = world.step(server, idle);
    }
    rig.snapshot(FIRST_INPUT_TICK + 3, { status: PlayerStatus.Cuffed, state: server });
    expect(rig.client.stats.corrections).toBe(0);
    expect(rig.client.stats.pendingInputs).toBe(2);
  });

  it('rechnet die offenen Ticks neu, wenn der Status wechselt', () => {
    const rig = createRig();
    rig.welcome();
    rig.ticks(6, FORWARD);
    const moving = rig.client.predictedState;
    expect(moving.z).toBeGreaterThan(rig.start.z + 0.3);

    // Der Server bestätigt den ersten Tick genau wie vorhergesagt, meldet aber: betäubt.
    const forward: SimInput = { moveX: 0, moveZ: 127, yaw: 0, buttons: Button.Sprint };
    const confirmed = world.step(rig.start, forward);
    rig.snapshot(FIRST_INPUT_TICK, { status: PlayerStatus.Stunned, state: confirmed });

    // Die fünf offenen Ticks gelten jetzt als Ticks ohne Tasten.
    let expected = confirmed;
    for (let i = 0; i < 5; i++) {
      expected = world.step(expected, { moveX: 0, moveZ: 0, yaw: 0, buttons: 0 });
    }
    expect(rig.client.predictedState).toEqual(expected);
    expect(rig.client.predictedState.z).toBeLessThan(moving.z);
    // Der bestätigte Tick stimmte: Das zählt nicht als Korrektur der Bewegung.
    expect(rig.client.stats.corrections).toBe(0);

    // Zurück auf "lebt": Die offenen Ticks zählen wieder mit ihren echten Tasten.
    rig.ticks(1, FORWARD);
    const stunnedStep = world.step(confirmed, { moveX: 0, moveZ: 0, yaw: 0, buttons: 0 });
    rig.snapshot(FIRST_INPUT_TICK + 1, { status: PlayerStatus.Alive, state: stunnedStep });
    let replayed = stunnedStep;
    for (let i = 0; i < 5; i++) replayed = world.step(replayed, forward);
    expect(rig.client.predictedState).toEqual(replayed);
    expect(rig.client.stats.corrections).toBe(0);
  });
});

describe('Andere Spieler', () => {
  const STRANGER = HANDLE_MIN + 9;
  const entity = (overrides: Partial<TestEntity> = {}): TestEntity => ({
    id: STRANGER,
    x: 0,
    y: 0,
    z: 0,
    yaw: 0,
    pitch: 0,
    flags: EntityFlag.Grounded,
    status: PlayerStatus.Alive,
    look: look(1, 0),
    ...overrides,
  });

  it('liefert Blickwinkel, Flags, Status und Aussehen', () => {
    const rig = createRig();
    rig.welcome();
    const t0 = WELCOME_TICK + 1;
    rig.clock.now = t0 * TICK_MS;
    rig.snapshot(t0, {}, [entity()]);
    rig.clock.now = (t0 + 2) * TICK_MS;
    rig.snapshot(t0 + 2, {}, [
      entity({
        x: 4,
        pitch: PITCH_LIMIT,
        flags: EntityFlag.Aiming,
        status: PlayerStatus.Surrendering,
        look: look(4, 32),
      }),
    ]);

    // Dargestellt wird 3 Ticks hinter der Server-Zeit: bei t0 + 3,5 also ein Viertel des Wegs.
    const seen = rig.client.getRemoteEntities((t0 + 3.5) * TICK_MS)[0]!;
    expect(Object.keys(seen).sort()).toEqual(
      [
        'activity',
        'flags',
        'id',
        'left',
        'look',
        'pitch',
        'status',
        'tier',
        'x',
        'y',
        'yaw',
        'z',
      ].sort(),
    );
    expect(seen.x).toBeCloseTo(1, 6);
    expect(seen).toMatchObject({
      id: STRANGER,
      y: 0,
      z: 0,
      yaw: 0,
      // Ein Viertel von PITCH_LIMIT, in Protokoll-Einheiten und ganzzahlig
      pitch: Math.round(PITCH_LIMIT / 4),
      // Flags, Status und Aussehen springen, sie werden nicht interpoliert.
      flags: EntityFlag.Aiming,
      status: PlayerStatus.Surrendering,
      look: look(4, 32),
    });
    // Am Ende des Abschnitts gilt der volle Blickwinkel in Protokoll-Einheiten.
    expect(rig.client.getRemoteEntities((t0 + 5) * TICK_MS)[0]!.pitch).toBe(PITCH_LIMIT);
    expect(rig.client.getRemoteEntities((t0 + 3) * TICK_MS)[0]!.pitch).toBe(0);
  });

  it('merkt sich die Namen der Teammitglieder nach Team-Platz, Fremde haben keinen Namen', () => {
    const rig = createRig();
    rig.welcome();
    rig.socket.deliver({ type: 'playerInfo', id: 9, name: 'Paul' });
    rig.socket.deliver({ type: 'playerInfo', id: 10, name: 'Rita' });
    rig.snapshot(WELCOME_TICK + 1, {}, [entity({ id: 9 }), entity({ id: 10 }), entity()]);
    expect(rig.client.getName(9)).toBe('Paul');
    expect(rig.client.getPlayerInfo(9)).toEqual({ name: 'Paul' });
    expect(rig.client.getPlayerInfo(10)).toEqual({ name: 'Rita' });
    expect(rig.client.getPlayerInfo(11)).toBeUndefined();
    // Ein Fremder hat nur ein Handle.
    expect(rig.client.getName(STRANGER)).toBeUndefined();

    // Team-Plätze gelten für die ganze Sitzung: Der Name bleibt, auch ohne Sichtkontakt.
    rig.snapshot(WELCOME_TICK + 2, {}, [entity({ id: 10 })]);
    expect(rig.client.getName(9)).toBe('Paul');
    expect(rig.client.getName(10)).toBe('Rita');
  });

  it('nimmt keinen Namen für ein Handle an: Ein solches Paket ist ein Protokollfehler', () => {
    const rig = createRig();
    rig.welcome();
    const bytes = encodeServerMessage({ type: 'playerInfo', id: 9, name: 'Paul' });
    new DataView(bytes.buffer).setUint16(1, STRANGER, true);
    rig.socket.deliverBytes(bytes);
    expect(rig.client.status).toBe('closed');
    expect(rig.client.cause?.kind).toBe('protocol_error');
  });

  it('kennt die Seite anderer nur aus dem, was man sieht (Uniform), nicht aus den Stammdaten', () => {
    const rig = createRig();
    rig.welcome();
    rig.socket.deliver({ type: 'playerInfo', id: 9, name: 'Paul' });
    const t0 = WELCOME_TICK + 1;
    rig.clock.now = t0 * TICK_MS;
    rig.snapshot(t0, {}, [entity({ id: 9, look: look(5, 33) })]);
    expect(Object.keys(rig.client.getPlayerInfo(9)!)).toEqual(['name']);
    const seen = rig.client.getRemoteEntities(t0 * TICK_MS)[0]!;
    expect(unpackLook(seen.look)).toMatchObject({ weapon: 5, outfit: 33 });
    expect(isPoliceOutfit(unpackLook(seen.look).outfit)).toBe(true);
    expect(seen).not.toHaveProperty('faction');
  });

  it('hält den Stand jeder Figur, bis ein Datensatz ihn ändert oder der Server sie entfernt', () => {
    const rig = createRig();
    rig.welcome();
    const t0 = WELCOME_TICK + 1;
    const other = STRANGER + 1;
    rig.clock.now = t0 * TICK_MS;
    rig.raw(t0, {
      records: [fullRecord(entity({ x: 2 })), fullRecord(entity({ id: other, z: 5 }))],
    });
    // Ein Snapshot ohne Datensatz für eine Figur lässt sie stehen, wo sie war.
    rig.clock.now = (t0 + 1) * TICK_MS;
    rig.raw(t0 + 1, {});
    const at = (id: number, nowTick: number) =>
      rig.client.getRemoteEntities(nowTick * TICK_MS).find((seen) => seen.id === id);
    expect(at(STRANGER, t0 + 10)).toMatchObject({ x: 2, z: 0 });
    expect(at(other, t0 + 10)).toMatchObject({ x: 0, z: 5 });

    // Deltas ändern nur die genannten Felder.
    const delta: EntityRecord = {
      ...fullRecord(entity()),
      mask: EntityField.Pos8 | EntityField.Yaw | EntityField.Status,
      dx: 64,
      dy: 0,
      dz: -32,
      yaw: 64,
      status: PlayerStatus.Stunned,
    };
    rig.clock.now = (t0 + 2) * TICK_MS;
    rig.raw(t0 + 2, { records: [delta] });
    // (Drei Ticks später ist die Darstellung genau bei diesem Stand angekommen.)
    expect(at(STRANGER, t0 + 5)).toMatchObject({
      x: 3,
      z: -0.5,
      yaw: 16384,
      status: PlayerStatus.Stunned,
      look: look(1, 0),
    });

    // Entfernt heißt: sofort weg, ohne Nachbild.
    rig.clock.now = (t0 + 3) * TICK_MS;
    rig.raw(t0 + 3, { removed: [STRANGER] });
    expect(at(STRANGER, t0 + 3)).toBeUndefined();
    expect(at(other, t0 + 10)).toMatchObject({ z: 5 });
  });

  it('trennt bei einem Delta für eine Figur, die es nicht hält: Der Stand wäre kaputt', () => {
    const rig = createRig();
    rig.welcome();
    const delta: EntityRecord = { ...fullRecord(entity()), mask: EntityField.Yaw, yaw: 3 };
    rig.raw(WELCOME_TICK + 1, { records: [delta] });
    expect(rig.client.status).toBe('closed');
    expect(rig.client.cause?.kind).toBe('protocol_error');
  });

  it('führt den eigenen Zustand aus Deltas zusammen', () => {
    const rig = createRig();
    rig.welcome();
    rig.snapshot(WELCOME_TICK + 1, { health: 80, heat: 2, ammo: 7, reserve: 30 });
    // Nur Leben und Flags stehen im nächsten Snapshot. Alles andere bleibt, wie es war.
    rig.raw(
      WELCOME_TICK + 2,
      { selfMask: SelfField.Health | SelfField.Flags },
      { health: 55, flags: SelfFlag.Reloading, heat: 5, ammo: 0 },
    );
    expect(rig.client.self).toMatchObject({
      health: 55,
      flags: SelfFlag.Reloading,
      heat: 2,
      ammo: 7,
      reserve: 30,
    });
    expect(rig.client.self!.state).toEqual(rig.start);
  });

  it('merkt sich Türen, Container und Team-Marker', () => {
    const rig = createRig();
    rig.welcome();
    // Seit M5 kommen Wetter und Tageszeit mit der Nachricht Env statt im Welcome.
    expect(rig.client.env).toBe(0);
    rig.socket.deliver({ type: 'env', ...steadyEnv(Weather.Fog, DAY.midnight, WELCOME_TICK) });
    expect(rig.client.env).toBe(packEnv({ weather: Weather.Fog, night: true }));
    expect(rig.client.env).toBe(6);
    expect(rig.client.envState?.weather).toBe(Weather.Fog);
    const doorRecord: ObjectRecord = {
      id: DOOR_ID_BASE + 3,
      kind: ObjectKind.Door,
      state: ObjectState.Open,
    };
    const marker: TeamMarker = { slot: 2, x: 10, y: 0, z: -20, status: PlayerStatus.Dead };
    rig.raw(WELCOME_TICK + 1, { objects: [doorRecord], team: [marker] });
    expect(rig.client.getObjects().get(DOOR_ID_BASE + 3)).toEqual(doorRecord);
    expect(rig.client.getTeamMarkers().get(2)).toEqual(marker);
    // Sieht er das Teammitglied wieder, ersetzt die Entität den Marker.
    rig.raw(WELCOME_TICK + 2, { records: [fullRecord(entity({ id: 2 }))] });
    expect(rig.client.getTeamMarkers().has(2)).toBe(false);
    // Der Zustand der Tür bleibt bekannt, auch wenn kein neuer Datensatz kommt.
    expect(rig.client.getObjects().get(DOOR_ID_BASE + 3)?.state).toBe(ObjectState.Open);
  });

  it('sagt die eigene Bewegung mit dem Türzustand aus dem letzten Datensatz vorher', async () => {
    const level: LevelDef = {
      ...GRAYBOX_LEVEL,
      id: 77,
      doors: [{ id: DOOR_ID_BASE, center: [0, 1.1, 8], halfExtents: [3, 1.1, 0.1], closed: true }],
    };
    const doorWorld = await SimWorld.create(level);
    try {
      const rig = createRig({ world: doorWorld });
      rig.welcome({ levelId: 77 });
      expect(doorWorld.isOccluderActive(DOOR_ID_BASE)).toBe(true);
      const open: ObjectRecord = {
        id: DOOR_ID_BASE,
        kind: ObjectKind.Door,
        state: ObjectState.Open,
      };
      rig.raw(WELCOME_TICK + 1, { objects: [open] });
      expect(doorWorld.isOccluderActive(DOOR_ID_BASE)).toBe(false);
      rig.raw(WELCOME_TICK + 2, { objects: [{ ...open, state: ObjectState.Closed }] });
      expect(doorWorld.isOccluderActive(DOOR_ID_BASE)).toBe(true);
      // Eine Tür, die dieses Level nicht kennt, ändert nichts und wirft nicht.
      rig.raw(WELCOME_TICK + 3, { objects: [{ ...open, id: DOOR_ID_BASE + 99 }] });
      expect(rig.client.status).toBe('playing');
    } finally {
      doorWorld.dispose();
    }
  });
});

describe('Delta-Stand (docs/design/M3.md 2.3)', () => {
  const STRANGER = HANDLE_MIN + 40;
  const stranger = (overrides: Partial<TestEntity> = {}): TestEntity => ({
    id: STRANGER,
    x: 0,
    y: 0,
    z: 0,
    yaw: 0,
    pitch: 0,
    flags: EntityFlag.Grounded,
    status: PlayerStatus.Alive,
    look: look(1, 0),
    ...overrides,
  });

  it('zählt die Restzeit des Status selbst herunter, bis der Server sie neu sendet', () => {
    const rig = createRig();
    rig.welcome();
    rig.snapshot(WELCOME_TICK + 1, { status: PlayerStatus.Dead, statusTicks: 1800, health: 0 });
    expect(rig.client.self!.statusTicks).toBe(1800);
    // Der Server sendet das Feld Status nur bei einem Wechsel. Dazwischen rechnet der Client.
    const withoutStatus = FOOT_SELF_MASK & ~SelfField.Status;
    rig.raw(WELCOME_TICK + 2, { selfMask: withoutStatus }, { statusTicks: 7 });
    expect(rig.client.self).toMatchObject({ status: PlayerStatus.Dead, statusTicks: 1799 });
    // Auch über ausgelassene Snapshots hinweg zählen die Ticks des Servers, nicht die Pakete.
    rig.raw(WELCOME_TICK + 41, { selfMask: SelfField.Health }, { health: 0 });
    expect(rig.client.self!.statusTicks).toBe(1760);
    // Ein neuer Wert vom Server gilt sofort, und von ihm aus wird weitergezählt.
    rig.raw(
      WELCOME_TICK + 42,
      { selfMask: SelfField.Status },
      { status: PlayerStatus.Jailed, statusTicks: 5 },
    );
    expect(rig.client.self).toMatchObject({ status: PlayerStatus.Jailed, statusTicks: 5 });
    rig.raw(WELCOME_TICK + 50, { selfMask: 0 });
    // Nie unter 0.
    expect(rig.client.self!.statusTicks).toBe(0);
  });

  it('lehnt einen ersten Snapshot ab, der nicht den ganzen eigenen Zustand trägt', () => {
    const rig = createRig();
    rig.welcome();
    rig.raw(WELCOME_TICK + 1, { selfMask: SelfField.State | SelfField.Health });
    expect(rig.client.status).toBe('closed');
    expect(rig.client.cause?.kind).toBe('protocol_error');
  });

  it('lässt den Stand unberührt, wenn ein Snapshot nicht zu ihm passt', () => {
    const state = new SnapshotState();
    const base = {
      type: 'snapshot' as const,
      lead: LEAD_UNKNOWN,
      selfMask: FOOT_SELF_MASK,
      self: selfState(standingState()),
      removed: [],
      entities: [],
      vehicles: [],
      objects: [],
      team: [],
    };
    const first = state.apply({ ...base, tick: 5, entities: [fullRecord(stranger({ x: 2 }))] });
    expect(first.updated).toEqual([
      { handle: STRANGER, state: wireState(stranger({ x: 2 })), full: true },
    ]);
    const delta: EntityRecord = {
      ...fullRecord(stranger()),
      mask: EntityField.Pos8,
      dx: 64,
      dy: 0,
      dz: 0,
    };
    // Ein Delta für eine Figur, die derselbe Snapshot entfernt, und eins für eine unbekannte.
    for (const bad of [
      { ...base, tick: 6, selfMask: 0, removed: [STRANGER], entities: [delta] },
      {
        ...base,
        tick: 6,
        selfMask: 0,
        entities: [fullRecord(stranger({ id: STRANGER + 1 })), { ...delta, handle: STRANGER + 2 }],
      },
    ]) {
      expect(() => state.apply(bad)).toThrow(/unbekannte Entität/);
      expect(state.tick).toBe(5);
      expect([...state.entities.keys()]).toEqual([STRANGER]);
      expect(state.entities.get(STRANGER)).toEqual(wireState(stranger({ x: 2 })));
    }
    // Ein passendes Delta danach: Der Stand war nicht beschädigt.
    const next = state.apply({ ...base, tick: 6, selfMask: 0, entities: [delta] });
    expect(next.updated).toEqual([
      { handle: STRANGER, state: wireState(stranger({ x: 3 })), full: false },
    ]);
    state.clear();
    expect(state.self).toBeNull();
    expect(state.entities.size).toBe(0);
  });

  it('entfernt mit einem Team-Platz auch dessen Marker', () => {
    const rig = createRig();
    rig.welcome();
    const marker: TeamMarker = { slot: 3, x: 10, y: 0, z: -20, status: PlayerStatus.Alive };
    rig.raw(WELCOME_TICK + 1, { team: [marker, { ...marker, slot: 4 }] });
    expect([...rig.client.getTeamMarkers().keys()]).toEqual([3, 4]);
    // Das Mitglied auf Platz 3 hat die Welt verlassen: Der Server entfernt den Platz.
    rig.raw(WELCOME_TICK + 2, { removed: [3], selfMask: 0 });
    expect([...rig.client.getTeamMarkers().keys()]).toEqual([4]);
    // Entfernt und im selben Snapshot als Marker neu: aus der Figur wird ein Marker.
    rig.raw(WELCOME_TICK + 3, { records: [fullRecord(stranger({ id: 4 }))], selfMask: 0 });
    expect(rig.client.getTeamMarkers().has(4)).toBe(false);
    rig.raw(WELCOME_TICK + 4, { removed: [4], team: [{ ...marker, slot: 4 }], selfMask: 0 });
    expect(rig.client.getTeamMarkers().get(4)).toEqual({ ...marker, slot: 4 });
    expect(rig.client.getRemoteEntities((WELCOME_TICK + 4) * TICK_MS)).toEqual([]);
  });

  it('Removed löscht Taschen und den Hubschrauber', () => {
    const rig = createRig();
    rig.welcome();
    const bag: ObjectRecord = {
      id: BAG_ID_BASE + 17,
      kind: ObjectKind.Bag,
      state: 1,
      tier: LootTier.Bag,
      x: 4,
      y: 0,
      z: -6,
    };
    const heli: ObjectRecord = {
      id: HELICOPTER_ID,
      kind: ObjectKind.Helicopter,
      state: 0,
      x: 0,
      y: 60,
      z: 0,
      yaw: 0,
    };
    const door: ObjectRecord = { id: DOOR_ID_BASE, kind: ObjectKind.Door, state: ObjectState.Open };
    rig.raw(WELCOME_TICK + 1, { objects: [bag, heli, door] });
    expect([...rig.client.getObjects().keys()].sort()).toEqual([bag.id, heli.id, door.id].sort());
    // Die Tasche ist sichergestellt oder aufgehoben: Wer sie weiter zeichnet, zielt ins Leere.
    rig.raw(WELCOME_TICK + 2, { removed: [bag.id], selfMask: 0 });
    expect(rig.client.getObjects().has(bag.id)).toBe(false);
    expect(rig.client.getObjects().get(HELICOPTER_ID)).toEqual(heli);
    // Der Hubschrauber fliegt ab. Feste Objekte wie die Tür bleiben.
    rig.raw(WELCOME_TICK + 3, { removed: [HELICOPTER_ID], selfMask: 0 });
    expect(rig.client.getObjects().has(HELICOPTER_ID)).toBe(false);
    expect(rig.client.getObjects().get(DOOR_ID_BASE)).toEqual(door);
    // Eine neue Tasche mit derselben ID (der Server vergibt sie zufällig) erscheint wieder.
    rig.raw(WELCOME_TICK + 4, { objects: [{ ...bag, x: 9 }], selfMask: 0 });
    expect(rig.client.getObjects().get(bag.id)).toEqual({ ...bag, x: 9 });
  });

  it('stellt die Türen beim Anmelden auf den Stand der Level-Daten zurück', async () => {
    const level: LevelDef = {
      ...GRAYBOX_LEVEL,
      id: 78,
      doors: [
        { id: DOOR_ID_BASE, center: [0, 1.1, 8], halfExtents: [3, 1.1, 0.1], closed: true },
        { id: DOOR_ID_BASE + 1, center: [9, 1.1, 8], halfExtents: [3, 1.1, 0.1], closed: false },
      ],
    };
    const doorWorld = await SimWorld.create(level);
    try {
      // Eine frühere Verbindung hat beide Türen umgeschaltet.
      doorWorld.setOccluder(DOOR_ID_BASE, false);
      doorWorld.setOccluder(DOOR_ID_BASE + 1, true);
      const rig = createRig({ world: doorWorld });
      rig.welcome({ levelId: 78 });
      expect(doorWorld.isOccluderActive(DOOR_ID_BASE)).toBe(true);
      expect(doorWorld.isOccluderActive(DOOR_ID_BASE + 1)).toBe(false);
    } finally {
      doorWorld.dispose();
    }
  });
});

describe('Versteck', () => {
  // Der Anker eines Verstecks liegt im Quader des Schranks, hier sogar mitten in der Luft: Der
  // Server simuliert die Figur dort nicht.
  const anchor: CharacterState = { x: 12, y: 5, z: -7, vx: 0, vy: 0, vz: 0, flags: 0 };
  const hidden = { hideSpot: HIDE_SPOT_ID_BASE + 2, hidePhase: HidePhase.Hidden };

  it('rechnet im Versteck keine Bewegung vor und bleibt im Einklang mit dem Server', () => {
    const rig = createRig();
    rig.welcome();
    rig.snapshot(WELCOME_TICK + 1, { ...hidden, state: anchor });
    expect(rig.client.self).toMatchObject(hidden);
    rig.ticks(10, FORWARD);
    expect(rig.client.predictedState).toEqual(anchor);
    // Der Server bekommt trotzdem die echten Eingaben: Was sie bewirken, entscheidet er.
    expect(rig.socket.inputs().at(-1)).toMatchObject({ moveZ: 127, buttons: Button.Sprint });
    rig.snapshot(FIRST_INPUT_TICK + 5, { ...hidden, state: anchor });
    expect(rig.client.predictedState).toEqual(anchor);
    expect(rig.client.stats.corrections).toBe(0);
  });

  it('rechnet auch für eine Figur nicht weiter, die tot oder in der Zelle aus der Welt genommen ist', () => {
    for (const status of [PlayerStatus.Dead, PlayerStatus.Jailed]) {
      const rig = createRig();
      rig.welcome();
      // So führt der Server eine Figur, die nicht mehr Teil der Welt ist: reglos, ohne
      // Bodenkontakt. Ein Feld dafür gibt es nicht, der Zustand zeigt es.
      rig.snapshot(WELCOME_TICK + 1, { status, statusTicks: 900, state: anchor });
      rig.ticks(10, FORWARD);
      expect(rig.client.predictedState, String(status)).toEqual(anchor);
      rig.snapshot(FIRST_INPUT_TICK + 5, { status, statusTicks: 890, state: anchor });
      expect(rig.client.predictedState, String(status)).toEqual(anchor);
      expect(rig.client.stats.corrections, String(status)).toBe(0);

      // Respawn: Der Server stellt sie an einen Spawn. Ab dort wird wieder vorhergesagt.
      rig.ticks(1, FORWARD);
      rig.snapshot(FIRST_INPUT_TICK + 6, { status: PlayerStatus.Alive, state: rig.start });
      expect(rig.client.predictedState.z, String(status)).toBeGreaterThan(rig.start.z);
      expect(rig.client.stats.corrections, String(status)).toBe(0);
    }
    // Gegenprobe: Eine tote Figur, die noch fällt oder am Boden liegt, rechnet der Server
    // weiter, und die Vorhersage auch (ohne Tasten).
    const rig = createRig();
    rig.welcome();
    const falling: CharacterState = { ...anchor, vy: -3 };
    rig.snapshot(WELCOME_TICK + 1, { status: PlayerStatus.Dead, state: falling });
    rig.ticks(5, FORWARD);
    expect(rig.client.predictedState.y).toBeLessThan(anchor.y - 0.3);
  });

  it('rechnet die offenen Ticks neu, sobald die Figur das Versteck betritt oder verlässt', () => {
    const rig = createRig();
    rig.welcome();
    rig.ticks(6, FORWARD);
    expect(rig.client.predictedState.z).toBeGreaterThan(rig.start.z + 0.3);
    // Betreten: Der Server setzt die Figur an den Anker. Die offenen Ticks bewegen sie nicht.
    rig.snapshot(FIRST_INPUT_TICK, { ...hidden, state: anchor });
    expect(rig.client.predictedState).toEqual(anchor);

    // Verlassen: Der Server stellt sie an den Ausgang. Von dort zählen die offenen Ticks wieder.
    rig.ticks(1, FORWARD);
    rig.snapshot(FIRST_INPUT_TICK + 1, {
      hideSpot: hidden.hideSpot,
      hidePhase: HidePhase.Leaving,
      state: rig.start,
    });
    const forward: SimInput = { moveX: 0, moveZ: 127, yaw: 0, buttons: Button.Sprint };
    let replayed = rig.start;
    for (let i = 0; i < 5; i++) replayed = world.step(replayed, forward);
    expect(rig.client.predictedState).toEqual(replayed);
    // Versetzt hat der Server, nicht die Vorhersage geirrt.
    expect(rig.client.stats.corrections).toBe(0);
  });
});

describe('Ereignisse', () => {
  const events: ServerEvent[] = [
    {
      type: EventType.Shot,
      shooter: 265,
      weapon: 1,
      ox: 1,
      oy: 1.5,
      oz: 2,
      ex: 10,
      ey: 1.25,
      ez: 20,
      impact: ShotImpact.World,
    },
    { type: EventType.HitConfirm, zone: HitZone.Torso, lethal: false },
    { type: EventType.Damage, amount: 34, fromYaw: 16384 },
    { type: EventType.Died, victim: 265 },
    { type: EventType.Arrested, suspect: 265, kind: ArrestKind.Surrender },
    { type: EventType.Stunned, victim: 265 },
  ];

  it('meldet jedes Ereignis mit seinem Tick, in der Reihenfolge des Servers', () => {
    const seen: [ServerEvent, number][] = [];
    const rig = createRig({ onEvent: (event, tick) => seen.push([event, tick]) });
    rig.welcome();
    rig.socket.deliver({ type: 'events', tick: 150, events });
    rig.socket.deliver({ type: 'events', tick: 151, events: [events[3]!] });
    expect(seen).toEqual([...events.map((event) => [event, 150]), [events[3], 151]]);
  });

  it('kommt ohne Callback aus und meldet nichts vor der Anmeldung oder nach dem Ende', () => {
    const silent = createRig();
    silent.welcome();
    expect(() => silent.socket.deliver({ type: 'events', tick: 150, events })).not.toThrow();
    expect(silent.client.status).toBe('playing');

    const seen: ServerEvent[] = [];
    const rig = createRig({ onEvent: (event) => seen.push(event) });
    rig.socket.deliver({ type: 'events', tick: 150, events });
    expect(seen).toHaveLength(0);
    rig.welcome();
    rig.client.close();
    rig.socket.deliver({ type: 'events', tick: 151, events });
    expect(seen).toHaveLength(0);
  });

  it('reicht Geräusch, Inhalt und Feed durch und merkt sich den Inhalt geöffneter Container', () => {
    const seen: ServerEvent[] = [];
    const rig = createRig({ onEvent: (event) => seen.push(event) });
    rig.welcome();
    const container = CONTAINER_ID_BASE + 7;
    const fresh: ServerEvent[] = [
      {
        type: EventType.Sound,
        kind: SoundKind.Step,
        sector: 13,
        range: SoundRange.Near,
        volume: 2,
      },
      { type: EventType.Contents, object: container, items: [3, 3, 9] },
      { type: EventType.Feed, kind: FeedKind.Arrested, actor: 'Jörg', subject: 'Zoë' },
    ];
    expect(rig.client.getContents(container)).toBeUndefined();
    rig.socket.deliver({ type: 'events', tick: 150, events: fresh });
    expect(seen).toEqual(fresh);
    expect(rig.client.getContents(container)).toEqual([3, 3, 9]);
    // Einen Container, den dieser Spieler nie geöffnet hat, kennt der Client nicht.
    expect(rig.client.getContents(container + 1)).toBeUndefined();
    // Ein Geräusch nennt nie eine Koordinate und nie die Quelle.
    expect(Object.keys(seen[0]!).sort()).toEqual(['kind', 'range', 'sector', 'type', 'volume']);
  });

  it('meldet nach dem Schließen aus einem Callback heraus nichts mehr', () => {
    const seen: ServerEvent[] = [];
    const rig: Rig = createRig({
      onEvent: (event) => {
        seen.push(event);
        if (event.type === EventType.HitConfirm) rig.client.close();
      },
    });
    rig.welcome();
    rig.socket.deliver({ type: 'events', tick: 150, events });
    expect(seen).toEqual(events.slice(0, 2));
  });
});

describe('Aktionen', () => {
  it('sendet eine Aktion und liefert fortlaufende requestIds', () => {
    const rig = createRig();
    // Ohne Verbindung zum Spiel geht nichts raus.
    expect(rig.client.sendAction(ActionKind.Respawn)).toBeNull();
    rig.welcome();
    expect(rig.client.sendAction(ActionKind.Respawn)).toBe(1);
    // Seit Protokoll 4 sind a und b je Art geprüft: Ein Wert außerhalb wäre beim Server ein
    // Protokollfehler. Der Client sendet ihn gar nicht erst.
    expect(rig.client.sendAction(ActionKind.Respawn, 0xffffffff, 5)).toBeNull();
    expect(rig.client.sendAction(ActionKind.Extract, 3)).toBe(2);
    expect(rig.socket.actions()).toEqual([
      { type: 'action', requestId: 1, kind: ActionKind.Respawn, a: 0, b: 0 },
      { type: 'action', requestId: 2, kind: ActionKind.Extract, a: 3, b: 0 },
    ]);
    rig.client.close();
    expect(rig.client.sendAction(ActionKind.Respawn)).toBeNull();
    expect(rig.socket.actions()).toHaveLength(2);
  });

  it('beginnt nach 65535 wieder bei 1', () => {
    const rig = createRig();
    rig.welcome();
    let last: number | null = 0;
    for (let i = 0; i < 65535; i++) last = rig.client.sendAction(ActionKind.Respawn);
    expect(last).toBe(65535);
    expect(rig.client.sendAction(ActionKind.Respawn)).toBe(1);
    expect(rig.socket.actions().at(-1)!.requestId).toBe(1);
  });

  it('meldet die Antwort des Servers', () => {
    const results: [number, ActionCode][] = [];
    const rig = createRig({ onActionResult: (requestId, code) => results.push([requestId, code]) });
    // Vor der Anmeldung wird nichts gemeldet.
    rig.socket.deliver({ type: 'actionResult', requestId: 9, code: ACTION_OK });
    rig.welcome();
    const first = rig.client.sendAction(ActionKind.Respawn)!;
    const second = rig.client.sendAction(ActionKind.Respawn)!;
    rig.socket.deliver({ type: 'actionResult', requestId: second, code: ActionError.TooEarly });
    rig.socket.deliver({ type: 'actionResult', requestId: first, code: ACTION_OK });
    expect(results).toEqual([
      [second, ActionError.TooEarly],
      [first, ACTION_OK],
    ]);
  });
});

describe('Runde (seit M4)', () => {
  const running = {
    phase: RoundPhase.Running,
    endTick: 72_000,
    joinOpen: true,
    crew: 3,
    police: 2,
  };

  it('übernimmt Round nach Welcome und rechnet die Restzeit in Server-Ticks', () => {
    const rounds: unknown[] = [];
    const rig = createRig({ onRound: (round) => rounds.push({ ...round }) });
    // Vor der Anmeldung gilt nichts davon.
    rig.socket.deliver({ type: 'round', ...running });
    expect(rig.client.round).toBeNull();
    expect(rig.client.roundTicksLeft).toBeNull();
    rig.welcome();
    rig.socket.deliver({ type: 'round', ...running });
    expect(rig.client.round).toEqual(running);
    rig.snapshot(WELCOME_TICK + 1);
    expect(rig.client.roundTicksLeft).toBe(72_000 - (WELCOME_TICK + 1));
    rig.socket.deliver({ type: 'round', ...running, phase: RoundPhase.Final, joinOpen: false });
    expect(rounds).toEqual([running, { ...running, phase: RoundPhase.Final, joinOpen: false }]);
  });

  it('sagt nach dem Ende der Runde keine Bewegung mehr vorher', () => {
    const rig = createRig();
    rig.welcome();
    rig.snapshot(WELCOME_TICK + 1);
    rig.ticks(4, FORWARD);
    expect(rig.client.predictedState.z).toBeGreaterThan(rig.start.z);
    // Die offenen Ticks waren mit Bewegung vorhergesagt: Mit dem Ende steht die Figur am
    // bestätigten Ort.
    rig.socket.deliver({ type: 'round', ...running, phase: RoundPhase.Ended, joinOpen: false });
    expect(rig.client.predictedState).toEqual(rig.start);
    rig.ticks(10, FORWARD);
    expect(rig.client.predictedState).toEqual(rig.start);
    expect(rig.client.stats.corrections).toBe(0);
  });
});

describe('Aktionen aus M4', () => {
  it('sendet keine Aktion, deren a und b nicht zur Art passen', () => {
    const rig = createRig();
    rig.welcome();
    // Take nur auf Container und Delikt-Ziele, Platz 0 bis 11. Extract nur Punkt 1 bis 6.
    // ChangeOutfit nur Outfits der Crew. DropLoot ohne Werte.
    expect(rig.client.take(DOOR_ID_BASE, 0)).toBeNull();
    expect(rig.client.take(CONTAINER_ID_BASE, 12)).toBeNull();
    expect(rig.client.extract(0)).toBeNull();
    expect(rig.client.extract(7)).toBeNull();
    expect(rig.client.changeOutfit(32)).toBeNull();
    expect(rig.client.sendAction(ActionKind.DropLoot, 1)).toBeNull();
    expect(rig.socket.actions()).toEqual([]);
  });

  it('bleibt unter dem Zeitbudget des Servers: Take 4, jede andere neue Aktion 1 pro Sekunde', () => {
    const rig = createRig();
    rig.welcome();
    // Take: drei am Stück (ein Platz Abstand zum Server), dann erst nach etwas über 250 ms.
    expect(rig.client.take(CONTAINER_ID_BASE, 0)).toBe(1);
    expect(rig.client.take(CONTAINER_ID_BASE, 1)).toBe(2);
    expect(rig.client.take(CONTAINER_ID_BASE, 2)).toBe(3);
    expect(rig.client.take(CONTAINER_ID_BASE, 3)).toBeNull();
    rig.clock.now += 250;
    expect(rig.client.take(CONTAINER_ID_BASE, 3)).toBeNull();
    rig.clock.now += 70;
    expect(rig.client.take(CONTAINER_ID_BASE, 3)).toBe(4);
    // Ablegen, Extraction und Umziehen teilen sich ein Budget mit Abstand zu 1 pro Sekunde.
    expect(rig.client.dropLoot()).toBe(5);
    expect(rig.client.extract(2)).toBeNull();
    rig.clock.now += 1000;
    expect(rig.client.changeOutfit(3)).toBeNull();
    rig.clock.now += 260;
    expect(rig.client.changeOutfit(3)).toBe(6);
    // Respawn hat kein eigenes Budget (wie im Server).
    expect(rig.client.sendAction(ActionKind.Respawn)).toBe(7);
    expect(rig.client.sendAction(ActionKind.Respawn)).toBe(8);
    expect(rig.socket.actions().map((action) => action.kind)).toEqual([
      ActionKind.Take,
      ActionKind.Take,
      ActionKind.Take,
      ActionKind.Take,
      ActionKind.DropLoot,
      ActionKind.ChangeOutfit,
      ActionKind.Respawn,
      ActionKind.Respawn,
    ]);
  });
});

describe('Vorhersage mit Beute (seit M4)', () => {
  const heavy = {
    carry: { ...emptyCarry(), items: 12, weight: CARRY.slowFull, volume: 240, value: 4000 },
  };
  const forward: SimInput = { moveX: 0, moveZ: 127, yaw: 0, buttons: Button.Sprint };

  it('läuft mit schwerer Beute langsamer, genau wie der Server rechnet', () => {
    const rig = createRig();
    rig.welcome();
    rig.snapshot(WELCOME_TICK + 1, heavy);
    rig.ticks(10, FORWARD);
    const mods = { speedScale: loadSpeedScale(CARRY.slowFull) };
    expect(mods.speedScale).toBe(CARRY.minScale);
    let slow = rig.start;
    let fast = rig.start;
    for (let i = 0; i < 10; i++) {
      slow = world.step(slow, forward, mods);
      fast = world.step(fast, forward);
    }
    expect(rig.client.predictedState).toEqual(slow);
    expect(slow.z - rig.start.z).toBeLessThan(fast.z - rig.start.z);
    // Bestätigt der Server dasselbe, gibt es keine Korrektur.
    rig.snapshot(FIRST_INPUT_TICK + 9, { ...heavy, state: slow });
    expect(rig.client.stats.corrections).toBe(0);
  });

  it('rechnet die offenen Ticks neu, wenn sich die Last ändert, ohne das als Fehler zu zählen', () => {
    const rig = createRig();
    rig.welcome();
    rig.snapshot(WELCOME_TICK + 1);
    rig.ticks(6, FORWARD);
    // Der Server meldet für den ersten Tick dieselbe Lage, aber ab jetzt schwere Beute.
    let confirmed = rig.start;
    confirmed = world.step(confirmed, forward);
    rig.snapshot(FIRST_INPUT_TICK, { ...heavy, state: confirmed });
    const mods = { speedScale: CARRY.minScale };
    let replayed = confirmed;
    for (let i = 0; i < 5; i++) replayed = world.step(replayed, forward, mods);
    expect(rig.client.predictedState).toEqual(replayed);
    expect(rig.client.stats.corrections).toBe(0);
  });

  it('steht still, solange die Buchung der Extraction aussteht, und nach der Extraction', () => {
    const anchor = standingState();
    const booking = {
      ...heavy,
      extract: { ...emptyExtract(), point: 2, phase: ExtractPhase.Booking },
    };
    const rig = createRig();
    rig.welcome();
    rig.snapshot(WELCOME_TICK + 1, { ...booking, state: anchor });
    rig.ticks(8, FORWARD);
    expect(rig.client.predictedState).toEqual(anchor);
    // Nach dem Commit ist die Figur aus der Welt (Status Extracted) und rechnet ebenso nicht.
    rig.snapshot(FIRST_INPUT_TICK + 4, {
      status: PlayerStatus.Extracted,
      statusTicks: 1800,
      state: anchor,
    });
    rig.ticks(8, FORWARD);
    expect(rig.client.predictedState).toEqual(anchor);
    expect(rig.client.stats.corrections).toBe(0);
  });
});
