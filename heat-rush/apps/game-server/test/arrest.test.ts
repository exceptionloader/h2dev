import { GRAYBOX_LEVEL, type Side } from '@heatrush/content';
import {
  ArrestKind,
  Button,
  EventType,
  PlayerStatus,
  SelfFlag,
  type ArrestedEvent,
  type InputMessage,
} from '@heatrush/protocol';
import { anglesTo, type Angles } from '@heatrush/redteam';
import { CAMERA, LOADOUTS, WEAPONS, WeaponId, cameraPosition } from '@heatrush/sim';
import { afterEach, describe, expect, it } from 'vitest';
import {
  JAIL_TICKS,
  MAX_HEALTH,
  type LifecycleSystem,
  type Player,
  type ShardOptions,
  type WantedSystem,
} from '../src/index';
import { DRAW_TICKS } from '../src/systems/combat';
import {
  AUTO_ARREST_TICKS,
  CUFF_HOLD_TICKS,
  CUFF_RANGE,
  CUFFED_TICKS,
  SURRENDER_HOLD_TICKS,
} from '../src/systems/arrest';
import { createHarness, type FakeConnection, type Harness } from './helpers';

type Fields = Partial<Omit<InputMessage, 'type' | 'tick'>>;

interface Actor {
  conn: FakeConnection;
  player: Player;
}

let h: Harness;
let life: LifecycleSystem;
let wanted: WantedSystem;

async function setup(options: Partial<ShardOptions> = {}): Promise<void> {
  h = await createHarness(options);
  life = h.system<LifecycleSystem>('lifecycle');
  wanted = h.system<WantedSystem>('wanted');
}

afterEach(() => h.dispose());

function join(uid: string, side: 'crew' | 'police'): Actor {
  const conn = h.join(uid, uid, { side });
  return { conn, player: h.player(uid) };
}

/** Stellt eine Figur auf den Boden (Testabkürzung statt hinlaufen). */
function place(actor: Actor, x: number, z: number): void {
  actor.player.state = { x, y: 0.05, z, vx: 0, vy: 0, vz: 0, flags: 0 };
}

/**
 * Lässt count Ticks laufen. Jeder Teilnehmer schickt pro Tick genau eine Eingabe für genau
 * diesen Tick, so zählen die Haltezeiten tick-genau.
 */
function run(count: number, ...plan: (readonly [Actor, Fields | ((i: number) => Fields)])[]): void {
  for (let i = 0; i < count; i++) {
    for (const [actor, fields] of plan) {
      const f = typeof fields === 'function' ? fields(i) : fields;
      h.input(actor.conn, { ...f, tick: h.shard.currentTick + 1 });
    }
    h.ticks(1);
  }
}

const SURRENDER: Fields = { buttons: Button.Surrender };
const IDLE: Fields = {};
const cuff = (suspect: Actor): Fields => ({ buttons: Button.Interact, target: suspect.player.id });

function statusOf(actor: Actor): PlayerStatus {
  return actor.player.comp.life.status;
}

function arrestedEvents(actor: Actor): ArrestedEvent[] {
  return actor.conn
    .events()
    .flatMap((message) => message.events)
    .filter((event): event is ArrestedEvent => event.type === EventType.Arrested);
}

function spawnsOf(side: Side): { x: number; z: number }[] {
  return GRAYBOX_LEVEL.spawns
    .filter((spawn) => spawn.side === side)
    .map((spawn) => ({ x: spawn.position[0], z: spawn.position[2] }));
}

function isNearSpawnOf(actor: Actor, side: Side): boolean {
  const { x, z } = actor.player.state;
  return spawnsOf(side).some((spawn) => Math.hypot(spawn.x - x, spawn.z - z) < 0.5);
}

/** Bringt einen Räuber per Ergeben in den Status Surrendered (Polizist muss in Sicht sein). */
function surrender(robber: Actor, ...others: Actor[]): void {
  run(SURRENDER_HOLD_TICKS, [robber, SURRENDER], ...others.map((o) => [o, IDLE] as const));
  expect(statusOf(robber)).toBe(PlayerStatus.Surrendered);
}

// ---------------------------------------------------------------------------

describe('Ergeben (Prompt Kapitel 6)', () => {
  /** Räuber mit Heat 1 auf freier Fläche, Polizist 20 m entfernt mit freier Sicht. */
  async function scene(): Promise<{ robber: Actor; cop: Actor }> {
    await setup();
    const robber = join('robber', 'crew');
    const cop = join('cop', 'police');
    place(robber, -30, -30);
    place(cop, -30, -10);
    wanted.setHeat(robber.player, 1);
    run(5, [robber, IDLE], [cop, IDLE]);
    return { robber, cop };
  }

  it('ergibt sich nach genau 2 Sekunden Halten, wenn ein Polizist in 30 m freie Sicht hat', async () => {
    const { robber, cop } = await scene();
    run(SURRENDER_HOLD_TICKS - 1, [robber, SURRENDER], [cop, IDLE]);
    expect(statusOf(robber)).toBe(PlayerStatus.Alive);
    run(1, [robber, SURRENDER], [cop, IDLE]);
    expect(robber.player.comp.life).toMatchObject({
      status: PlayerStatus.Surrendered,
      statusTicks: AUTO_ARREST_TICKS,
    });
    expect(robber.player.frozen).toBe(true);
    run(1, [robber, SURRENDER], [cop, IDLE]);
    expect(robber.conn.lastSnapshot()!.self.status).toBe(PlayerStatus.Surrendered);
  });

  it('beginnt nach dem Loslassen von vorn', async () => {
    const { robber, cop } = await scene();
    run(40, [robber, SURRENDER], [cop, IDLE]);
    run(1, [robber, IDLE], [cop, IDLE]);
    run(SURRENDER_HOLD_TICKS - 1, [robber, SURRENDER], [cop, IDLE]);
    expect(statusOf(robber)).toBe(PlayerStatus.Alive);
    run(1, [robber, SURRENDER], [cop, IDLE]);
    expect(statusOf(robber)).toBe(PlayerStatus.Surrendered);
  });

  it('ist danach nicht abbrechbar, unbeweglich und unverwundbar', async () => {
    const { robber, cop } = await scene();
    surrender(robber, cop);
    const position = { ...robber.player.state };
    // Loslassen, weglaufen, springen, schießen: nichts davon wirkt.
    const escape: Fields = {
      moveZ: 127,
      moveX: 60,
      buttons: Button.Sprint | Button.Jump | Button.Fire,
    };
    run(90, [robber, escape], [cop, IDLE]);
    expect(statusOf(robber)).toBe(PlayerStatus.Surrendered);
    expect(robber.player.state.x).toBeCloseTo(position.x, 5);
    expect(robber.player.state.z).toBeCloseTo(position.z, 5);
    expect(life.applyDamage(robber.player, MAX_HEALTH, cop.player)).toEqual({
      applied: 0,
      killed: false,
    });
    expect(life.stun(robber.player, 300)).toBe(false);
    expect(life.setStatus(robber.player, PlayerStatus.Alive)).toBe(false);
    expect(statusOf(robber)).toBe(PlayerStatus.Surrendered);
  });

  it('macht aus einem von außen gesetzten Surrendering nach dessen Restzeit ein Ergeben', async () => {
    const { robber, cop } = await scene();
    expect(life.setStatus(robber.player, PlayerStatus.Surrendering, 10)).toBe(true);
    run(9, [robber, IDLE], [cop, IDLE]);
    expect(statusOf(robber)).toBe(PlayerStatus.Surrendering);
    run(1, [robber, IDLE], [cop, IDLE]);
    expect(robber.player.comp.life).toMatchObject({
      status: PlayerStatus.Surrendered,
      statusTicks: AUTO_ARREST_TICKS,
    });
  });

  it('lehnt Ergeben bei Heat 0 ab, auch für Polizisten', async () => {
    const { robber, cop } = await scene();
    wanted.setHeat(robber.player, 0);
    run(SURRENDER_HOLD_TICKS * 3, [robber, SURRENDER], [cop, SURRENDER]);
    expect(statusOf(robber)).toBe(PlayerStatus.Alive);
    expect(statusOf(cop)).toBe(PlayerStatus.Alive);
  });

  it('lässt sich nicht nebenbei schießen', async () => {
    const { robber, cop } = await scene();
    run(
      SURRENDER_HOLD_TICKS * 3,
      [robber, { buttons: Button.Surrender | Button.Fire }],
      [cop, IDLE],
    );
    expect(statusOf(robber)).toBe(PlayerStatus.Alive);
  });

  it.each([
    ['ohne Polizist in der Nähe (Spawn der Polizei, gut 40 m)', 'far'],
    ['bei 31 m Abstand', '31m'],
    ['wenn eine Wand die Sicht verdeckt', 'wall'],
    ['wenn der Polizist tot ist', 'dead'],
    ['wenn der Polizist betäubt ist', 'stunned'],
    ['wenn die Verbindung des Polizisten weg ist', 'disconnected'],
    ['wenn nur ein Räuber zusieht', 'robber'],
  ] as const)('lehnt Ergeben ab %s', async (_name, variant) => {
    await setup();
    const robber = join('robber', 'crew');
    const witness = join('witness', variant === 'robber' ? 'crew' : 'police');
    wanted.setHeat(robber.player, 3);
    place(robber, -30, -30);
    switch (variant) {
      case 'far':
        place(witness, 28.5, -28.5);
        place(robber, 0, 12);
        break;
      case '31m':
        place(witness, -30, 1);
        break;
      case 'wall':
        // long-wall: x 8 bis 24, z 7,75 bis 8,25, 3 m hoch. 8 m Abstand, Wand dazwischen.
        place(robber, 16, 12);
        place(witness, 16, 4);
        break;
      case 'dead':
        place(witness, -30, -20);
        life.breakProtection(witness.player);
        life.applyDamage(witness.player, MAX_HEALTH, null);
        break;
      case 'stunned':
        place(witness, -30, -20);
        life.stun(witness.player, 600);
        break;
      case 'disconnected':
        place(witness, -30, -20);
        h.disconnect(witness.conn);
        break;
      case 'robber':
        place(witness, -30, -20);
        break;
    }
    const plan: [Actor, Fields][] = [[robber, SURRENDER]];
    if (variant !== 'disconnected') plan.push([witness, IDLE]);
    run(SURRENDER_HOLD_TICKS * 3, ...plan);
    expect(statusOf(robber)).toBe(PlayerStatus.Alive);
    expect(robber.player.frozen).toBe(false);
  });

  it('verrät beim Halten nicht, ob ein Polizist zusieht', async () => {
    const { robber, cop } = await scene();
    const lonely = join('lonely', 'crew');
    place(lonely, 16, 12);
    wanted.setHeat(lonely.player, 1);
    run(SURRENDER_HOLD_TICKS - 1, [robber, SURRENDER], [lonely, SURRENDER], [cop, IDLE]);
    // Gesehen oder nicht: Bis zum Ergeben sieht der eigene Snapshot gleich aus, ohne Ereignis.
    for (const actor of [robber, lonely]) {
      expect(actor.conn.lastSnapshot()!.self).toMatchObject({
        status: PlayerStatus.Alive,
        statusTicks: 0,
      });
      expect(arrestedEvents(actor)).toHaveLength(0);
    }
  });

  it('verhaftet nach 15 Sekunden ohne Handschellen selbst: 20 Sekunden Zelle, dann Respawn mit Heat 0', async () => {
    const { robber, cop } = await scene();
    surrender(robber, cop);
    run(AUTO_ARREST_TICKS - 1, [robber, IDLE], [cop, IDLE]);
    expect(statusOf(robber)).toBe(PlayerStatus.Surrendered);
    expect(arrestedEvents(cop)).toHaveLength(0);
    run(1, [robber, IDLE], [cop, IDLE]);
    expect(statusOf(robber)).toBe(PlayerStatus.Cuffed);
    // Die Prämie bekäme ab M4 der nächste Polizist mit Sichtkontakt.
    expect(robber.player.comp.arrest).toMatchObject({
      arrestKind: ArrestKind.Surrender,
      arrestedBy: cop.player.id,
    });
    run(CUFFED_TICKS, [robber, IDLE], [cop, IDLE]);
    expect(robber.player.comp.life).toMatchObject({
      status: PlayerStatus.Jailed,
      statusTicks: JAIL_TICKS[ArrestKind.Surrender],
      jailReason: ArrestKind.Surrender,
    });
    expect(isNearSpawnOf(robber, 'police')).toBe(true);
    expect(arrestedEvents(cop)).toEqual([
      { type: EventType.Arrested, suspect: robber.player.id, kind: ArrestKind.Surrender },
    ]);
    // Auch die Verhaftung durch den Server und ihr Teleport in die Zelle stehen in der
    // Telemetrie (Prompt 8.4), mit dem Polizisten, dem sie zählt.
    expect(h.telemetry.events.filter((e) => e.type === 'arrest' || e.type === 'jail')).toEqual([
      expect.objectContaining({
        type: 'arrest',
        uid: 'robber',
        playerId: robber.player.id,
        by: cop.player.id,
        kind: ArrestKind.Surrender,
      }),
      expect.objectContaining({
        type: 'jail',
        uid: 'robber',
        playerId: robber.player.id,
        kind: ArrestKind.Surrender,
        ticks: JAIL_TICKS[ArrestKind.Surrender],
      }),
    ]);
    // Eine Figur ist nie Zeuge ihrer selbst: Ihr Status steht im eigenen Snapshot.
    expect(arrestedEvents(robber)).toHaveLength(0);
    run(JAIL_TICKS[ArrestKind.Surrender] - 1, [robber, IDLE], [cop, IDLE]);
    expect(statusOf(robber)).toBe(PlayerStatus.Jailed);
    run(1, [robber, IDLE], [cop, IDLE]);
    expect(statusOf(robber)).toBe(PlayerStatus.Alive);
    expect(wanted.heatOf(robber.player)).toBe(0);
    expect(isNearSpawnOf(robber, 'crew')).toBe(true);
  });
});

// ---------------------------------------------------------------------------

describe('Handschellen (Prompt Kapitel 6 und 8.5)', () => {
  /** Betäubter Räuber, Polizist 1,5 m daneben. */
  async function scene(
    options: Partial<ShardOptions> = {},
  ): Promise<{ robber: Actor; cop: Actor }> {
    await setup(options);
    const robber = join('robber', 'crew');
    const cop = join('cop', 'police');
    place(robber, -30, -30);
    place(cop, -30, -28.5);
    wanted.setHeat(robber.player, 3);
    run(5, [robber, IDLE], [cop, IDLE]);
    expect(life.stun(robber.player, 600)).toBe(true);
    return { robber, cop };
  }

  it('legt einem Betäubten nach genau 2 Sekunden Handschellen an: 45 Sekunden Zelle', async () => {
    const { robber, cop } = await scene();
    run(CUFF_HOLD_TICKS - 1, [robber, IDLE], [cop, cuff(robber)]);
    expect(statusOf(robber)).toBe(PlayerStatus.Stunned);
    run(1, [robber, IDLE], [cop, cuff(robber)]);
    expect(statusOf(robber)).toBe(PlayerStatus.Cuffed);
    expect(robber.player.comp.arrest).toMatchObject({
      arrestKind: ArrestKind.Taser,
      arrestedBy: cop.player.id,
    });
    // Während der Fesselung unverwundbar und am Ort der Verhaftung.
    expect(life.applyDamage(robber.player, MAX_HEALTH, null).applied).toBe(0);
    expect(isNearSpawnOf(robber, 'police')).toBe(false);
    run(CUFFED_TICKS, [robber, IDLE], [cop, cuff(robber)]);
    expect(robber.player.comp.life).toMatchObject({
      status: PlayerStatus.Jailed,
      statusTicks: JAIL_TICKS[ArrestKind.Taser],
      jailReason: ArrestKind.Taser,
    });
    expect(arrestedEvents(cop)).toEqual([
      { type: EventType.Arrested, suspect: robber.player.id, kind: ArrestKind.Taser },
    ]);
  });

  it('beginnt neu, wenn der Polizist loslässt', async () => {
    const { robber, cop } = await scene();
    run(40, [robber, IDLE], [cop, cuff(robber)]);
    run(1, [robber, IDLE], [cop, IDLE]);
    run(CUFF_HOLD_TICKS - 1, [robber, IDLE], [cop, cuff(robber)]);
    expect(statusOf(robber)).toBe(PlayerStatus.Stunned);
    run(1, [robber, IDLE], [cop, cuff(robber)]);
    expect(statusOf(robber)).toBe(PlayerStatus.Cuffed);
  });

  it('beginnt neu, wenn der Polizist sich entfernt', async () => {
    const { robber, cop } = await scene();
    run(40, [robber, IDLE], [cop, cuff(robber)]);
    place(cop, -30, -27);
    run(1, [robber, IDLE], [cop, cuff(robber)]);
    place(cop, -30, -28.5);
    run(CUFF_HOLD_TICKS - 1, [robber, IDLE], [cop, cuff(robber)]);
    expect(statusOf(robber)).toBe(PlayerStatus.Stunned);
    run(1, [robber, IDLE], [cop, cuff(robber)]);
    expect(statusOf(robber)).toBe(PlayerStatus.Cuffed);
  });

  it('beginnt neu, wenn der Polizist das Ziel wechselt', async () => {
    const { robber, cop } = await scene();
    const other = join('other', 'crew');
    place(other, -31, -28.5);
    life.stun(other.player, 600);
    run(40, [robber, IDLE], [other, IDLE], [cop, cuff(robber)]);
    run(CUFF_HOLD_TICKS - 1, [robber, IDLE], [other, IDLE], [cop, cuff(other)]);
    expect(statusOf(robber)).toBe(PlayerStatus.Stunned);
    expect(statusOf(other)).toBe(PlayerStatus.Stunned);
    run(1, [robber, IDLE], [other, IDLE], [cop, cuff(other)]);
    expect(statusOf(other)).toBe(PlayerStatus.Cuffed);
    expect(statusOf(robber)).toBe(PlayerStatus.Stunned);
  });

  it('legt Handschellen bis 2 m an, auf 2,01 m und aus 3 m nicht', async () => {
    const { robber, cop } = await scene();
    for (const distance of [3, CUFF_RANGE + 0.01]) {
      place(cop, -30, -30 + distance);
      run(CUFF_HOLD_TICKS * 2, [robber, IDLE], [cop, cuff(robber)]);
      expect(statusOf(robber)).toBe(PlayerStatus.Stunned);
    }
    place(cop, -30, -30 + CUFF_RANGE - 0.01);
    // Erst landen lassen: Im Fallen ist der Abstand in der Höhe noch größer.
    run(5, [robber, IDLE], [cop, IDLE]);
    run(CUFF_HOLD_TICKS, [robber, IDLE], [cop, cuff(robber)]);
    expect(statusOf(robber)).toBe(PlayerStatus.Cuffed);
  });

  it('legt keine Handschellen durch eine Wand an', async () => {
    const { robber, cop } = await scene();
    // long-wall: z 7,75 bis 8,25, 3 m hoch. 1,9 m Abstand, die Wand dazwischen.
    place(robber, 16, 8.95);
    place(cop, 16, 7.05);
    run(CUFF_HOLD_TICKS * 2, [robber, IDLE], [cop, cuff(robber)]);
    expect(statusOf(robber)).toBe(PlayerStatus.Stunned);
    // Gegenprobe: Derselbe Abstand neben der Wand reicht.
    place(robber, 26, 8.95);
    place(cop, 26, 7.05);
    run(CUFF_HOLD_TICKS, [robber, IDLE], [cop, cuff(robber)]);
    expect(statusOf(robber)).toBe(PlayerStatus.Cuffed);
  });

  it('legt einem handlungsfähigen Räuber keine Handschellen an, auch nicht nach Ende der Betäubung', async () => {
    await setup();
    const robber = join('robber', 'crew');
    const cop = join('cop', 'police');
    place(robber, -30, -30);
    place(cop, -30, -28.5);
    wanted.setHeat(robber.player, 5);
    run(CUFF_HOLD_TICKS * 2, [robber, IDLE], [cop, cuff(robber)]);
    expect(statusOf(robber)).toBe(PlayerStatus.Alive);
    // Die Betäubung endet mitten im Anlegen: Danach zählt nichts mehr.
    life.stun(robber.player, 30);
    run(CUFF_HOLD_TICKS * 2, [robber, IDLE], [cop, cuff(robber)]);
    expect(statusOf(robber)).toBe(PlayerStatus.Alive);
    expect(cop.player.comp.arrest.cuffHeld).toBe(0);
  });

  it('lässt Räuber keine Handschellen anlegen und Polizisten keine Polizisten fesseln', async () => {
    const { robber, cop } = await scene();
    const fake = join('fake', 'crew');
    place(fake, -31, -30);
    life.stun(cop.player, 600);
    for (const target of [robber, cop]) {
      run(CUFF_HOLD_TICKS + 10, [robber, IDLE], [fake, cuff(target)], [cop, IDLE]);
      expect(statusOf(target)).toBe(PlayerStatus.Stunned);
    }
    const partner = join('partner', 'police');
    place(partner, -29, -28.5);
    run(CUFF_HOLD_TICKS + 10, [robber, IDLE], [fake, IDLE], [cop, IDLE], [partner, cuff(cop)]);
    expect(statusOf(cop)).toBe(PlayerStatus.Stunned);
  });

  it('kann betäubt selbst keine Handschellen anlegen', async () => {
    const { robber, cop } = await scene();
    life.stun(cop.player, 600);
    run(CUFF_HOLD_TICKS * 2, [robber, IDLE], [cop, cuff(robber)]);
    expect(statusOf(robber)).toBe(PlayerStatus.Stunned);
  });

  it('ignoriert Ziele, die es nicht gibt, und den Polizisten selbst', async () => {
    const { robber, cop } = await scene();
    for (const target of [0, 0xffff, cop.player.id, robber.player.id + 100]) {
      run(CUFF_HOLD_TICKS + 10, [robber, IDLE], [cop, { buttons: Button.Interact, target }]);
      expect(statusOf(robber)).toBe(PlayerStatus.Stunned);
      expect(statusOf(cop)).toBe(PlayerStatus.Alive);
      expect(cop.player.comp.arrest).toMatchObject({ cuffTarget: 0, cuffHeld: 0 });
    }
    // Ziel stimmt, aber ohne Interact passiert ebenfalls nichts.
    run(CUFF_HOLD_TICKS + 10, [robber, IDLE], [cop, { target: robber.player.id }]);
    expect(statusOf(robber)).toBe(PlayerStatus.Stunned);
  });

  it('verhaftet nur einmal, wenn zwei Polizisten gleichzeitig Handschellen anlegen', async () => {
    const { robber, cop } = await scene();
    const second = join('second', 'police');
    const bystander = join('bystander', 'crew');
    place(second, -31, -30);
    place(bystander, -40, -40);
    const plan = [
      [robber, IDLE],
      [cop, cuff(robber)],
      [second, cuff(robber)],
      [bystander, IDLE],
    ] as const;
    run(CUFF_HOLD_TICKS, ...plan);
    expect(statusOf(robber)).toBe(PlayerStatus.Cuffed);
    // Wer zuerst fertig ist, bekommt die Verhaftung. Gleichzeitig: der zuerst Angemeldete.
    expect(robber.player.comp.arrest.arrestedBy).toBe(cop.player.id);
    run(CUFFED_TICKS + CUFF_HOLD_TICKS * 2, ...plan);
    expect(robber.player.comp.life).toMatchObject({
      status: PlayerStatus.Jailed,
      statusTicks: JAIL_TICKS[ArrestKind.Taser] - CUFF_HOLD_TICKS * 2,
    });
    for (const witness of [cop, second, bystander]) {
      expect(arrestedEvents(witness)).toHaveLength(1);
    }
    expect(second.player.comp.arrest).toMatchObject({ cuffTarget: 0, cuffHeld: 0 });
  });

  it('legt keine Handschellen an Ziele an, die dem Polizisten nicht übertragen werden', async () => {
    const { robber, cop } = await scene({
      interest: {
        isRelevant: (viewer, target) => !(viewer.uid === 'cop' && target.uid === 'robber'),
      },
    });
    run(CUFF_HOLD_TICKS * 2, [robber, IDLE], [cop, cuff(robber)]);
    expect(statusOf(robber)).toBe(PlayerStatus.Stunned);
  });
});

// ---------------------------------------------------------------------------

describe('Zelle', () => {
  it('sitzt eine nach Rauswurf wiederhergestellte Zellenstrafe in der Zelle ab', async () => {
    await setup();
    const robber = join('robber', 'crew');
    place(robber, -30, -30);
    life.stun(robber.player, 600);
    // Rauswurf wegen Protokollfehler (Text-Frame), dann sofort neu anmelden.
    h.shard.onMessage(robber.conn, new TextEncoder().encode('{}'), false);
    expect(robber.conn.closed).toBe(true);
    const again = join('robber', 'crew');
    expect(statusOf(again)).toBe(PlayerStatus.Jailed);
    expect(isNearSpawnOf(again, 'police')).toBe(true);
    expect(again.player.frozen).toBe(true);
  });

  it('stellt nach einem Rauswurf in der Sekunde mit Handschellen die Zelle der Verhaftungsart wieder her: 20 Sekunden nach Ergeben, 45 nach Taser', async () => {
    for (const kind of [ArrestKind.Surrender, ArrestKind.Taser]) {
      await setup();
      const robber = join('robber', 'crew');
      const cop = join('cop', 'police');
      place(robber, -30, -30);
      place(cop, -30, -28.5);
      wanted.setHeat(robber.player, 1);
      run(5, [robber, IDLE], [cop, IDLE]);
      if (kind === ArrestKind.Surrender) surrender(robber, cop);
      else expect(life.stun(robber.player, 600)).toBe(true);
      run(CUFF_HOLD_TICKS, [robber, IDLE], [cop, cuff(robber)]);
      expect(statusOf(robber)).toBe(PlayerStatus.Cuffed);
      expect(robber.player.comp.arrest.arrestKind).toBe(kind);
      // Mitten in der Sekunde mit Handschellen: Rauswurf wegen Protokollfehler, sofort zurück.
      run(CUFFED_TICKS / 2, [robber, IDLE], [cop, IDLE]);
      h.shard.onMessage(robber.conn, new TextEncoder().encode('{}'), false);
      expect(robber.conn.closed).toBe(true);
      const again = join('robber', 'crew');
      expect(again.player.comp.life).toMatchObject({
        status: PlayerStatus.Jailed,
        statusTicks: JAIL_TICKS[kind],
        jailReason: kind,
      });
      expect(isNearSpawnOf(again, 'police')).toBe(true);
      // Auch dieser Teleport in die Zelle steht in der Telemetrie.
      expect(h.telemetry.events.filter((e) => e.type === 'jail')).toEqual([
        expect.objectContaining({ uid: 'robber', kind, ticks: JAIL_TICKS[kind] }),
      ]);
      // Die Strafe läuft ab wie jede andere Zelle.
      run(JAIL_TICKS[kind], [again, IDLE], [cop, IDLE]);
      expect(statusOf(again)).toBe(PlayerStatus.Alive);
      h.dispose();
    }
    // afterEach räumt die letzte Welt noch einmal ab: dafür eine frische.
    await setup();
  });
});

// ---------------------------------------------------------------------------

describe('Verhaftung im Ablauf (Abnahme M2.md 6.3)', () => {
  /**
   * Polizist läuft vorwärts (Blick nach +z) auf den Räuber zu, bis er in Reichweite ist. Gibt
   * die Zahl der gelaufenen Ticks zurück.
   */
  function walkTo(cop: Actor, robber: Actor, ...others: Actor[]): number {
    const distance = (): number =>
      Math.hypot(
        robber.player.state.x - cop.player.state.x,
        robber.player.state.z - cop.player.state.z,
      );
    let ticks = 0;
    while (distance() > CUFF_RANGE - 0.5) {
      run(1, [cop, { moveZ: 127 }], ...others.map((o) => [o, IDLE] as const));
      ticks++;
      expect(ticks).toBeLessThan(90);
    }
    run(10, [cop, IDLE], ...others.map((o) => [o, IDLE] as const));
    expect(distance()).toBeLessThanOrEqual(CUFF_RANGE);
    return ticks;
  }

  async function scene(): Promise<{ robber: Actor; cop: Actor; bystander: Actor }> {
    await setup();
    const robber = join('robber', 'crew');
    const cop = join('cop', 'police');
    const bystander = join('bystander', 'crew');
    place(robber, -30, -30);
    place(cop, -30, -36);
    place(bystander, -45, -45);
    run(5, [robber, IDLE], [cop, IDLE], [bystander, IDLE]);
    return { robber, cop, bystander };
  }

  /** Winkel, mit denen das Fadenkreuz der Server-Kamera des Schützen auf die Brust zeigt. */
  function aimAt(shooter: Actor, target: Actor): Angles {
    const feet = shooter.player.state;
    const t = target.player.state;
    const chest = { x: t.x, y: t.y + 1.2, z: t.z };
    let angles = anglesTo({ x: feet.x, y: feet.y + CAMERA.pivotHeight, z: feet.z }, chest);
    for (let i = 0; i < 8; i++) {
      angles = anglesTo(cameraPosition(h.sim, feet, angles.yaw, angles.pitch, false), chest);
    }
    return angles;
  }

  it('Räuber schießt, Polizist tasert, legt Handschellen an, Zelle, Respawn', async () => {
    const { robber, cop, bystander } = await scene();
    // Alles über Eingaben, wie ein echter Client: Der Räuber schießt mit der Pistole (Heat 3),
    // der Polizist zieht den Taser und trifft. Die Wirkung bestimmt combat.
    run(1, [robber, { buttons: Button.Fire }], [cop, IDLE], [bystander, IDLE]);
    expect(wanted.heatOf(robber.player)).toBe(3);
    const taser = LOADOUTS.police.indexOf(WeaponId.Taser);
    run(DRAW_TICKS + 1, [robber, IDLE], [cop, { slot: taser }], [bystander, IDLE]);
    const aim = aimAt(cop, robber);
    run(1, [robber, IDLE], [cop, { ...aim, slot: taser, buttons: Button.Fire }], [bystander, IDLE]);
    expect(statusOf(robber)).toBe(PlayerStatus.Stunned);
    expect(robber.player.comp.life.statusTicks).toBe(WEAPONS[WeaponId.Taser].stunTicks);

    walkTo(cop, robber, robber, bystander);
    run(CUFF_HOLD_TICKS, [robber, IDLE], [cop, cuff(robber)], [bystander, IDLE]);
    expect(statusOf(robber)).toBe(PlayerStatus.Cuffed);
    for (const witness of [cop, bystander]) {
      expect(arrestedEvents(witness)).toEqual([
        { type: EventType.Arrested, suspect: robber.player.id, kind: ArrestKind.Taser },
      ]);
    }
    expect(robber.conn.lastSnapshot()!.self.status).toBe(PlayerStatus.Cuffed);

    run(CUFFED_TICKS, [robber, IDLE], [cop, IDLE], [bystander, IDLE]);
    expect(statusOf(robber)).toBe(PlayerStatus.Jailed);
    expect(isNearSpawnOf(robber, 'police')).toBe(true);
    // Verhaftung und Teleport in die Zelle stehen in der Telemetrie (Prompt 8.4).
    expect(h.telemetry.events.filter((e) => e.type === 'arrest' || e.type === 'jail')).toEqual([
      expect.objectContaining({
        type: 'arrest',
        uid: 'robber',
        by: cop.player.id,
        kind: ArrestKind.Taser,
      }),
      expect.objectContaining({
        type: 'jail',
        uid: 'robber',
        kind: ArrestKind.Taser,
        ticks: JAIL_TICKS[ArrestKind.Taser],
      }),
    ]);
    const cell = { ...robber.player.state };
    run(
      JAIL_TICKS[ArrestKind.Taser] - 1,
      [robber, { moveZ: 127, buttons: Button.Sprint }],
      [cop, IDLE],
      [bystander, IDLE],
    );
    // In der Zelle: eingefroren, unverwundbar, Restzeit im eigenen Snapshot.
    expect(statusOf(robber)).toBe(PlayerStatus.Jailed);
    expect(robber.player.state.x).toBeCloseTo(cell.x, 5);
    expect(robber.player.state.z).toBeCloseTo(cell.z, 5);
    expect(life.applyDamage(robber.player, MAX_HEALTH, cop.player).applied).toBe(0);
    expect(robber.conn.lastSnapshot()!.self).toMatchObject({
      status: PlayerStatus.Jailed,
      statusTicks: 1,
    });

    run(1, [robber, IDLE], [cop, IDLE], [bystander, IDLE]);
    expect(robber.player.comp.life).toMatchObject({
      status: PlayerStatus.Alive,
      health: MAX_HEALTH,
    });
    expect(robber.player.frozen).toBe(false);
    expect(wanted.heatOf(robber.player)).toBe(0);
    expect(isNearSpawnOf(robber, 'crew')).toBe(true);
    expect(robber.player.comp.arrest).toMatchObject({ arrestKind: 0, arrestedBy: 0 });
    run(1, [robber, IDLE], [cop, IDLE], [bystander, IDLE]);
    expect(robber.conn.lastSnapshot()!.self).toMatchObject({
      status: PlayerStatus.Alive,
      heat: 0,
    });
    expect(robber.conn.lastSnapshot()!.self.flags & SelfFlag.Protected).toBe(SelfFlag.Protected);
  });

  it('Räuber schießt, ergibt sich, Polizist legt Handschellen an, Zelle, Respawn', async () => {
    const { robber, cop, bystander } = await scene();
    run(1, [robber, { buttons: Button.Fire }], [cop, IDLE], [bystander, IDLE]);
    expect(wanted.heatOf(robber.player)).toBe(3);
    surrender(robber, cop, bystander);

    walkTo(cop, robber, robber, bystander);
    run(CUFF_HOLD_TICKS, [robber, IDLE], [cop, cuff(robber)], [bystander, IDLE]);
    expect(statusOf(robber)).toBe(PlayerStatus.Cuffed);
    expect(robber.player.comp.arrest).toMatchObject({
      arrestKind: ArrestKind.Surrender,
      arrestedBy: cop.player.id,
    });
    run(CUFFED_TICKS, [robber, IDLE], [cop, IDLE], [bystander, IDLE]);
    expect(robber.player.comp.life).toMatchObject({
      status: PlayerStatus.Jailed,
      statusTicks: JAIL_TICKS[ArrestKind.Surrender],
    });
    for (const witness of [cop, bystander]) {
      expect(arrestedEvents(witness)).toEqual([
        { type: EventType.Arrested, suspect: robber.player.id, kind: ArrestKind.Surrender },
      ]);
    }
    run(JAIL_TICKS[ArrestKind.Surrender], [robber, IDLE], [cop, IDLE], [bystander, IDLE]);
    expect(statusOf(robber)).toBe(PlayerStatus.Alive);
    expect(wanted.heatOf(robber.player)).toBe(0);
    expect(isNearSpawnOf(robber, 'crew')).toBe(true);
  });
});
