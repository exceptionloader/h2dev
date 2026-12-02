import { GRAYBOX_LEVEL } from '@heatrush/content';
import {
  ACTION_OK,
  ActionError,
  ActionKind,
  ArrestKind,
  BUTTON_MASK,
  Button,
  EntityFlag,
  EventType,
  Faction,
  HitZone,
  InputDevice,
  KickReason,
  LEAD_UNKNOWN,
  PITCH_LIMIT,
  PROTOCOL_VERSION,
  PlayerStatus,
  SelfFlag,
  ShotImpact,
  TICK_MS,
  TICK_RATE,
  decodeClientMessage,
  encodeServerMessage,
  packLook,
  unpackLook,
  type ActionCode,
  type ActionMessage,
  type CharacterState,
  type ClientMessage,
  type InputMessage,
  type PlayerEntity,
  type SelfState,
  type ServerEvent,
  type ServerMessage,
} from '@heatrush/protocol';
import { SimWorld, type SimInput } from '@heatrush/sim';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  GameClient,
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
    ...overrides,
  };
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
  snapshot(tick: number, self?: Partial<SelfState>, entities?: PlayerEntity[], lead?: number): void;
  /** Lässt die Uhr des Clients laufen und führt genau `count` Simulations-Ticks aus. */
  ticks(count: number, sample?: InputSample): void;
}

function createRig(options: Partial<GameClientOptions> = {}): Rig {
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
        state: start,
        ...overrides,
      });
      client.update(clock.now, () => NEUTRAL);
    },
    snapshot(tick, self = {}, entities = [], lead = LEAD_UNKNOWN) {
      if (self.state) confirmed = self.state;
      socket.deliver({ type: 'snapshot', tick, lead, self: selfState(confirmed, self), entities });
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
  it('meldet sich mit Protokoll Version 2 und Maus und Tastatur als Standardgerät an', () => {
    const { socket, client } = createRig();
    expect(PROTOCOL_VERSION).toBe(2);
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

  it('schließt die Verbindung, wenn der Server etwas Ungültiges schickt', () => {
    const rig = createRig();
    rig.welcome();
    const bytes = encodeServerMessage({
      type: 'snapshot',
      tick: WELCOME_TICK + 1,
      lead: LEAD_UNKNOWN,
      self: selfState(rig.start),
      entities: [],
    });
    // Status 7 gibt es nicht.
    bytes[32] = 7;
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
  const entity = (overrides: Partial<PlayerEntity> = {}): PlayerEntity => ({
    id: 9,
    x: 0,
    y: 0,
    z: 0,
    yaw: 0,
    pitch: 0,
    flags: EntityFlag.Grounded,
    status: PlayerStatus.Alive,
    look: packLook(0, Faction.Crew),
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
        pitch: 127,
        flags: EntityFlag.Aiming,
        status: PlayerStatus.Surrendering,
        look: packLook(2, Faction.Police),
      }),
    ]);

    // Dargestellt wird 3 Ticks hinter der Server-Zeit: bei t0 + 3,5 also ein Viertel des Wegs.
    const seen = rig.client.getRemoteEntities((t0 + 3.5) * TICK_MS)[0]!;
    expect(Object.keys(seen).sort()).toEqual(
      ['flags', 'id', 'look', 'pitch', 'status', 'x', 'y', 'yaw', 'z'].sort(),
    );
    expect(seen.x).toBeCloseTo(1, 6);
    expect(seen).toMatchObject({
      id: 9,
      y: 0,
      z: 0,
      yaw: 0,
      // Ein Viertel von PITCH_LIMIT, in Protokoll-Einheiten und ganzzahlig
      pitch: Math.round(PITCH_LIMIT / 4),
      // Flags, Status und Aussehen springen, sie werden nicht interpoliert.
      flags: EntityFlag.Aiming,
      status: PlayerStatus.Surrendering,
      look: packLook(2, Faction.Police),
    });
    // Am Ende des Abschnitts gilt der volle Blickwinkel in Protokoll-Einheiten.
    expect(rig.client.getRemoteEntities((t0 + 5) * TICK_MS)[0]!.pitch).toBe(PITCH_LIMIT);
    expect(rig.client.getRemoteEntities((t0 + 3) * TICK_MS)[0]!.pitch).toBe(0);
  });

  it('merkt sich Namen und vergisst sie, wenn jemand nicht mehr übertragen wird', () => {
    const rig = createRig();
    rig.welcome();
    rig.socket.deliver({ type: 'playerInfo', id: 9, name: 'Paul' });
    rig.socket.deliver({ type: 'playerInfo', id: 10, name: 'Rita' });
    rig.snapshot(WELCOME_TICK + 1, {}, [entity({ id: 9 }), entity({ id: 10 })]);
    expect(rig.client.getName(9)).toBe('Paul');
    expect(rig.client.getPlayerInfo(9)).toEqual({ name: 'Paul' });
    expect(rig.client.getPlayerInfo(10)).toEqual({ name: 'Rita' });
    expect(rig.client.getPlayerInfo(11)).toBeUndefined();

    rig.snapshot(WELCOME_TICK + 2, {}, [entity({ id: 10 })]);
    expect(rig.client.getPlayerInfo(9)).toBeUndefined();
    expect(rig.client.getName(9)).toBeUndefined();
    expect(rig.client.getName(10)).toBe('Rita');
  });

  it('kennt die Seite anderer nur aus dem, was man sieht (Uniform), nicht aus den Stammdaten', () => {
    const rig = createRig();
    rig.welcome();
    rig.socket.deliver({ type: 'playerInfo', id: 9, name: 'Paul' });
    const t0 = WELCOME_TICK + 1;
    rig.clock.now = t0 * TICK_MS;
    rig.snapshot(t0, {}, [entity({ id: 9, look: packLook(1, Faction.Police) })]);
    expect(Object.keys(rig.client.getPlayerInfo(9)!)).toEqual(['name']);
    const seen = rig.client.getRemoteEntities(t0 * TICK_MS)[0]!;
    expect(unpackLook(seen.look)).toEqual({ slot: 1, faction: Faction.Police });
  });
});

describe('Ereignisse', () => {
  const events: ServerEvent[] = [
    {
      type: EventType.Shot,
      shooter: 9,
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
    { type: EventType.Died, victim: 9 },
    { type: EventType.Arrested, suspect: 9, kind: ArrestKind.Surrender },
    { type: EventType.Stunned, victim: 9 },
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
    expect(rig.client.sendAction(ActionKind.Respawn, 0xffffffff, 5)).toBe(2);
    expect(rig.socket.actions()).toEqual([
      { type: 'action', requestId: 1, kind: ActionKind.Respawn, a: 0, b: 0 },
      { type: 'action', requestId: 2, kind: ActionKind.Respawn, a: 0xffffffff, b: 5 },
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
