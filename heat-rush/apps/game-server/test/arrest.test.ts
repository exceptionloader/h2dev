import { GRAYBOX_LEVEL, type Side } from '@heatrush/content';
import {
  Activity,
  ArrestKind,
  BAG_ID_BASE,
  Button,
  EventType,
  FeedKind,
  PlayerStatus,
  SelfField,
  SelfFlag,
  isHandle,
  type ArrestedEvent,
  type FeedEvent,
  type InputMessage,
} from '@heatrush/protocol';
import { anglesTo, type Angles } from '@heatrush/redteam';
import { CAMERA, LOADOUTS, WEAPONS, WeaponId, cameraPosition } from '@heatrush/sim';
import { afterEach, describe, expect, it } from 'vitest';
import {
  JAIL_TICKS,
  MAX_HEALTH,
  serverLevelFor,
  type LifecycleSystem,
  type Player,
  type HeatSystem,
} from '../src/index';
import { DRAW_TICKS } from '../src/systems/combat';
import {
  AUTO_ARREST_TICKS,
  CUFF_HOLD_TICKS,
  CUFF_RANGE,
  CUFFED_TICKS,
  SURRENDER_HOLD_TICKS,
  type JailCellDef,
} from '../src/systems/arrest';
import { createHarness, type FakeConnection, type Harness, type HarnessOptions } from './helpers';

type Fields = Partial<Omit<InputMessage, 'type' | 'tick'>>;

interface Actor {
  conn: FakeConnection;
  player: Player;
}

let h: Harness;
let life: LifecycleSystem;
let wanted: HeatSystem;

async function setup(options: HarnessOptions = {}): Promise<void> {
  h = await createHarness(options);
  life = h.system<LifecycleSystem>('lifecycle');
  wanted = h.system<HeatSystem>('heat');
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
/**
 * Handschellen anlegen: Interact halten und als Ziel das Handle nennen, unter dem der Polizist
 * den Verdächtigen gerade bekommt. Pro Tick neu gelesen, wie ein Client es aus dem Snapshot nimmt.
 *
 * Seit M3 laufen Handschellen über das System interact: Sie beginnen nur mit einem neuen
 * Tastendruck. Nach einem Abbruch oder einem abgelehnten Versuch zählt Weiterhalten nicht.
 */
const cuff =
  (officer: Actor, suspect: Actor): (() => Fields) =>
  () => ({ buttons: Button.Interact, target: h.handleOf(officer.conn, suspect.player) });

function statusOf(actor: Actor): PlayerStatus {
  return actor.player.comp.life.status;
}

/**
 * Restzeit des eigenen Status, wie der Client sie kennt: Seit Protokoll 3 sendet der Server sie
 * beim Wechsel, dazwischen zählt der Client selbst herunter.
 */
function statusTicksLeft(actor: Actor): number {
  const snapshots = actor.conn.snapshots();
  const now = snapshots.at(-1)!.tick;
  for (let i = snapshots.length - 1; i >= 0; i--) {
    const snapshot = snapshots[i]!;
    if ((snapshot.raw.selfMask & SelfField.Status) === 0) continue;
    return Math.max(0, snapshot.raw.self.statusTicks - (now - snapshot.tick));
  }
  throw new Error('Der Client hat nie einen Status bekommen');
}

/** Keine laufende Interaktion (Handschellen laufen seit M3 über interact). */
const NOT_INTERACTING = { target: null, targetId: 0, ticksLeft: 0 };

/**
 * Verhaftungen, die dieser Client gemeldet bekam. Auf der Leitung steht der Verdächtige als
 * Handle des Empfängers. Für die Vergleiche unten wird es der Figur zugeordnet (suspect ist
 * hier wieder ihre Shard-ID), das kann nur der Server.
 */
function arrestedEvents(actor: Actor): ArrestedEvent[] {
  return actor.conn
    .events()
    .flatMap((message) => message.events)
    .filter((event): event is ArrestedEvent => event.type === EventType.Arrested)
    .map((event) => {
      // Nie die Shard-ID eines Fremden: immer ein Handle dieses Empfängers.
      expect(isHandle(event.suspect)).toBe(true);
      return { ...event, suspect: h.playerByHandle(actor.conn, event.suspect)?.id ?? -1 };
    });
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
  async function scene(options: HarnessOptions = {}): Promise<{ robber: Actor; cop: Actor }> {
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
    run(CUFF_HOLD_TICKS - 1, [robber, IDLE], [cop, cuff(cop, robber)]);
    expect(statusOf(robber)).toBe(PlayerStatus.Stunned);
    run(1, [robber, IDLE], [cop, cuff(cop, robber)]);
    expect(statusOf(robber)).toBe(PlayerStatus.Cuffed);
    expect(robber.player.comp.arrest).toMatchObject({
      arrestKind: ArrestKind.Taser,
      arrestedBy: cop.player.id,
    });
    // Während der Fesselung unverwundbar und am Ort der Verhaftung.
    expect(life.applyDamage(robber.player, MAX_HEALTH, null).applied).toBe(0);
    expect(isNearSpawnOf(robber, 'police')).toBe(false);
    run(CUFFED_TICKS, [robber, IDLE], [cop, cuff(cop, robber)]);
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
    run(40, [robber, IDLE], [cop, cuff(cop, robber)]);
    run(1, [robber, IDLE], [cop, IDLE]);
    run(CUFF_HOLD_TICKS - 1, [robber, IDLE], [cop, cuff(cop, robber)]);
    expect(statusOf(robber)).toBe(PlayerStatus.Stunned);
    run(1, [robber, IDLE], [cop, cuff(cop, robber)]);
    expect(statusOf(robber)).toBe(PlayerStatus.Cuffed);
  });

  it('bricht ab, wenn der Polizist sich entfernt, und beginnt erst mit neuem Tastendruck von vorn', async () => {
    const { robber, cop } = await scene();
    run(40, [robber, IDLE], [cop, cuff(cop, robber)]);
    place(cop, -30, -27);
    run(1, [robber, IDLE], [cop, cuff(cop, robber)]);
    expect(cop.player.comp.interact).toMatchObject(NOT_INTERACTING);
    place(cop, -30, -28.5);
    // Weiterhalten nimmt die abgebrochene Interaktion nicht wieder auf.
    run(CUFF_HOLD_TICKS * 2, [robber, IDLE], [cop, cuff(cop, robber)]);
    expect(statusOf(robber)).toBe(PlayerStatus.Stunned);
    // Loslassen und neu drücken: Die 2 Sekunden beginnen von vorn.
    run(1, [robber, IDLE], [cop, IDLE]);
    run(CUFF_HOLD_TICKS - 1, [robber, IDLE], [cop, cuff(cop, robber)]);
    expect(statusOf(robber)).toBe(PlayerStatus.Stunned);
    run(1, [robber, IDLE], [cop, cuff(cop, robber)]);
    expect(statusOf(robber)).toBe(PlayerStatus.Cuffed);
  });

  it('bricht ab, wenn der Polizist schon 0,31 m von der Stelle rückt, auch in Reichweite', async () => {
    const { robber, cop } = await scene();
    run(40, [robber, IDLE], [cop, cuff(cop, robber)]);
    expect(cop.player.comp.interact).toMatchObject({ target: robber.player });
    // Näher heran: Reichweite und Sicht bleiben gültig, aber Bewegung bricht ab (Prompt 8.5).
    place(cop, -30, -28.5 - 0.31);
    run(1, [robber, IDLE], [cop, cuff(cop, robber)]);
    expect(cop.player.comp.interact).toMatchObject(NOT_INTERACTING);
    run(CUFF_HOLD_TICKS, [robber, IDLE], [cop, cuff(cop, robber)]);
    expect(statusOf(robber)).toBe(PlayerStatus.Stunned);
  });

  it('bricht ab, wenn der Polizist das Ziel wechselt, und beginnt erst mit neuem Tastendruck von vorn', async () => {
    const { robber, cop } = await scene();
    const other = join('other', 'crew');
    place(other, -31, -28.5);
    life.stun(other.player, 600);
    run(40, [robber, IDLE], [other, IDLE], [cop, cuff(cop, robber)]);
    // Bei gehaltener Taste das Ziel zu tauschen, überträgt die gezählte Zeit nicht und beginnt
    // auch nichts Neues.
    run(CUFF_HOLD_TICKS * 2, [robber, IDLE], [other, IDLE], [cop, cuff(cop, other)]);
    expect(statusOf(robber)).toBe(PlayerStatus.Stunned);
    expect(statusOf(other)).toBe(PlayerStatus.Stunned);
    run(1, [robber, IDLE], [other, IDLE], [cop, IDLE]);
    run(CUFF_HOLD_TICKS - 1, [robber, IDLE], [other, IDLE], [cop, cuff(cop, other)]);
    expect(statusOf(robber)).toBe(PlayerStatus.Stunned);
    expect(statusOf(other)).toBe(PlayerStatus.Stunned);
    run(1, [robber, IDLE], [other, IDLE], [cop, cuff(cop, other)]);
    expect(statusOf(other)).toBe(PlayerStatus.Cuffed);
    expect(statusOf(robber)).toBe(PlayerStatus.Stunned);
  });

  it('legt Handschellen bis 2 m an, auf 2,01 m und aus 3 m nicht', async () => {
    const { robber, cop } = await scene();
    for (const distance of [3, CUFF_RANGE + 0.01]) {
      place(cop, -30, -30 + distance);
      // Loslassen und landen, damit jeder Abstand ein eigener Versuch mit neuem Tastendruck ist.
      run(5, [robber, IDLE], [cop, IDLE]);
      run(CUFF_HOLD_TICKS * 2, [robber, IDLE], [cop, cuff(cop, robber)]);
      expect(statusOf(robber)).toBe(PlayerStatus.Stunned);
      expect(cop.player.comp.interact).toMatchObject(NOT_INTERACTING);
    }
    expect(h.world.stats.get('interact_denied_range')).toBe(2);
    place(cop, -30, -30 + CUFF_RANGE - 0.01);
    // Erst landen lassen: Im Fallen ist der Abstand in der Höhe noch größer.
    run(5, [robber, IDLE], [cop, IDLE]);
    run(CUFF_HOLD_TICKS, [robber, IDLE], [cop, cuff(cop, robber)]);
    expect(statusOf(robber)).toBe(PlayerStatus.Cuffed);
  });

  it('legt keine Handschellen durch eine Wand an', async () => {
    // Der Polizist bekommt den Räuber hier immer übertragen (etwa über den Vorhaltepuffer an
    // einer Ecke): Die Wand muss die Handschellen trotzdem verhindern.
    const { robber, cop } = await scene({ visible: () => true });
    // long-wall: z 7,75 bis 8,25, 3 m hoch. 1,9 m Abstand, die Wand dazwischen.
    place(robber, 16, 8.95);
    place(cop, 16, 7.05);
    run(5, [robber, IDLE], [cop, IDLE]);
    expect(isHandle(h.handleOf(cop.conn, robber.player))).toBe(true);
    run(CUFF_HOLD_TICKS * 2, [robber, IDLE], [cop, cuff(cop, robber)]);
    expect(statusOf(robber)).toBe(PlayerStatus.Stunned);
    expect(h.world.stats.get('interact_denied_sight')).toBe(1);
    // Gegenprobe: Derselbe Abstand neben der Wand reicht.
    place(robber, 26, 8.95);
    place(cop, 26, 7.05);
    run(5, [robber, IDLE], [cop, IDLE]);
    run(CUFF_HOLD_TICKS, [robber, IDLE], [cop, cuff(cop, robber)]);
    expect(statusOf(robber)).toBe(PlayerStatus.Cuffed);
  });

  it('legt einem handlungsfähigen Räuber keine Handschellen an, auch nicht nach Ende der Betäubung', async () => {
    await setup();
    const robber = join('robber', 'crew');
    const cop = join('cop', 'police');
    place(robber, -30, -30);
    place(cop, -30, -28.5);
    wanted.setHeat(robber.player, 5);
    // Erst sehen lassen: Der Polizist braucht ein Handle für sein Ziel.
    run(5, [robber, IDLE], [cop, IDLE]);
    run(CUFF_HOLD_TICKS * 2, [robber, IDLE], [cop, cuff(cop, robber)]);
    expect(statusOf(robber)).toBe(PlayerStatus.Alive);
    expect(h.world.stats.get('interact_denied_state')).toBe(1);
    // Die Betäubung endet mitten im Anlegen: Danach zählt nichts mehr.
    run(1, [robber, IDLE], [cop, IDLE]);
    life.stun(robber.player, 30);
    run(20, [robber, IDLE], [cop, cuff(cop, robber)]);
    expect(cop.player.comp.interact).toMatchObject({ target: robber.player });
    run(CUFF_HOLD_TICKS * 2, [robber, IDLE], [cop, cuff(cop, robber)]);
    expect(statusOf(robber)).toBe(PlayerStatus.Alive);
    expect(cop.player.comp.interact).toMatchObject(NOT_INTERACTING);
  });

  it('lässt Räuber keine Handschellen anlegen und Polizisten keine Polizisten fesseln', async () => {
    const { robber, cop } = await scene();
    const fake = join('fake', 'crew');
    place(fake, -31, -30);
    life.stun(cop.player, 600);
    for (const target of [robber, cop]) {
      run(1, [robber, IDLE], [fake, IDLE], [cop, IDLE]);
      run(CUFF_HOLD_TICKS + 10, [robber, IDLE], [fake, cuff(fake, target)], [cop, IDLE]);
      expect(statusOf(target)).toBe(PlayerStatus.Stunned);
      expect(fake.player.comp.interact).toMatchObject(NOT_INTERACTING);
    }
    const partner = join('partner', 'police');
    place(partner, -29, -28.5);
    run(
      CUFF_HOLD_TICKS + 10,
      [robber, IDLE],
      [fake, IDLE],
      [cop, IDLE],
      [partner, cuff(partner, cop)],
    );
    expect(statusOf(cop)).toBe(PlayerStatus.Stunned);
  });

  it('kann betäubt selbst keine Handschellen anlegen', async () => {
    const { robber, cop } = await scene();
    life.stun(cop.player, 600);
    run(CUFF_HOLD_TICKS * 2, [robber, IDLE], [cop, cuff(cop, robber)]);
    expect(statusOf(robber)).toBe(PlayerStatus.Stunned);
  });

  it('ignoriert Ziele, die es nicht gibt, und den Polizisten selbst', async () => {
    const { robber, cop } = await scene();
    const handle = h.handleOf(cop.conn, robber.player);
    expect(isHandle(handle)).toBe(true);
    // Nichts, eine Objekt-ID, die Shard-IDs beider Figuren (sie sehen aus wie Team-Plätze, aber
    // die beiden sind kein Team) und geratene Handles knapp neben dem echten. Seit Protokoll 4
    // ist 0xFFFF reserviert (Protokollfehler): Die geratene Objekt-ID ist die letzte Taschen-ID.
    const guesses = [
      0,
      BAG_ID_BASE + 1023,
      cop.player.id,
      robber.player.id,
      handle + 1,
      handle - 1,
      300,
    ];
    for (const target of guesses) {
      // Jeder Versuch mit neuem Tastendruck, sonst zählte nur der erste.
      run(1, [robber, IDLE], [cop, IDLE]);
      run(CUFF_HOLD_TICKS + 10, [robber, IDLE], [cop, { buttons: Button.Interact, target }]);
      expect(statusOf(robber), String(target)).toBe(PlayerStatus.Stunned);
      expect(statusOf(cop)).toBe(PlayerStatus.Alive);
      expect(cop.player.comp.interact).toMatchObject(NOT_INTERACTING);
    }
    // Jede geratene ID ist ein Verstoß, einmal pro Tastendruck gezählt. Kein Ziel (0) ist keiner.
    expect(h.telemetry.violations('target_unknown')).toHaveLength(guesses.length - 1);
    // Ziel stimmt, aber ohne Interact passiert ebenfalls nichts.
    run(CUFF_HOLD_TICKS + 10, [robber, IDLE], [cop, { target: handle }]);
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
      [cop, cuff(cop, robber)],
      [second, cuff(second, robber)],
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
    expect(second.player.comp.interact).toMatchObject(NOT_INTERACTING);
    expect(h.telemetry.count('arrest')).toBe(1);
  });

  it('legt keine Handschellen an Ziele an, die dem Polizisten nicht übertragen werden', async () => {
    // Zuerst sieht der Polizist den Räuber und merkt sich dessen Handle. Dann reißt die Sicht ab.
    let blind = false;
    const { robber, cop } = await scene({
      visible: (viewer, target) => !(blind && viewer.uid === 'cop' && target.uid === 'robber'),
    });
    const remembered = h.handleOf(cop.conn, robber.player);
    expect(isHandle(remembered)).toBe(true);
    blind = true;
    // Der Nachlauf hält die Figur noch 9 Ticks im Interest-Set (Prompt 8.2 Punkt 4).
    run(h.world.limits.fog.lingerTicks + 2, [robber, IDLE], [cop, IDLE]);
    expect(h.handleOf(cop.conn, robber.player)).toBe(0);
    // Weder das gemerkte Handle noch die Shard-ID des Räubers wirken jetzt noch.
    for (const target of [remembered, robber.player.id]) {
      run(1, [robber, IDLE], [cop, IDLE]);
      run(CUFF_HOLD_TICKS * 2, [robber, IDLE], [cop, { buttons: Button.Interact, target }]);
      expect(statusOf(robber)).toBe(PlayerStatus.Stunned);
      expect(cop.player.comp.interact).toMatchObject(NOT_INTERACTING);
    }
    // Das gerade entfernte Handle ist ehrlich (die Eingabe war unterwegs), die Shard-ID geraten.
    expect(h.world.stats.get('target_stale')).toBe(1);
    expect(h.telemetry.violations('target_unknown')).toHaveLength(1);
  });

  it('bricht ab, sobald das Ziel dem Polizisten nicht mehr übertragen wird', async () => {
    let blind = false;
    const { robber, cop } = await scene({
      visible: (viewer, target) => !(blind && viewer.uid === 'cop' && target.uid === 'robber'),
    });
    run(20, [robber, IDLE], [cop, cuff(cop, robber)]);
    expect(cop.player.comp.interact).toMatchObject({ target: robber.player });
    blind = true;
    // Der Polizist hält weiter das letzte Handle, das er kannte.
    const remembered = h.handleOf(cop.conn, robber.player);
    const hold: Fields = { buttons: Button.Interact, target: remembered };
    run(h.world.limits.fog.lingerTicks + 2, [robber, IDLE], [cop, hold]);
    expect(cop.player.comp.interact).toMatchObject(NOT_INTERACTING);
    run(CUFF_HOLD_TICKS, [robber, IDLE], [cop, hold]);
    expect(statusOf(robber)).toBe(PlayerStatus.Stunned);
  });

  it('bricht ab, wenn der Polizist beim Anlegen schießt (eine zweite Aktion)', async () => {
    const { robber, cop } = await scene();
    run(40, [robber, IDLE], [cop, cuff(cop, robber)]);
    const firing = (): Fields => ({
      ...cuff(cop, robber)(),
      buttons: Button.Interact | Button.Fire,
    });
    run(1, [robber, IDLE], [cop, firing]);
    expect(cop.player.comp.combat.shotsFired).toBe(1);
    expect(cop.player.comp.interact).toMatchObject(NOT_INTERACTING);
    run(CUFF_HOLD_TICKS, [robber, IDLE], [cop, cuff(cop, robber)]);
    expect(statusOf(robber)).toBe(PlayerStatus.Stunned);
  });

  it('macht den Polizisten beim Verdächtigen für 3 Sekunden sichtbar und zeigt anderen die Aktivität', async () => {
    // Der Räuber sieht den Polizisten nie von selbst (etwa: von hinten, um die Ecke).
    const { robber, cop } = await scene({
      visible: (viewer, target) => !(viewer.uid === 'robber' && target.uid === 'cop'),
    });
    const watcher = join('watcher', 'crew');
    place(watcher, -35, -30);
    run(5, [robber, IDLE], [cop, IDLE], [watcher, IDLE]);
    expect(h.handleOf(robber.conn, cop.player)).toBe(0);
    run(30, [robber, IDLE], [cop, cuff(cop, robber)], [watcher, IDLE]);
    // Wer zusieht, sieht nur, dass der Polizist Handschellen anlegt, und die Restzeit.
    expect(h.seen(watcher.conn, cop.player)).toMatchObject({ activity: Activity.Cuff, left: 10 });
    expect(cop.conn.lastSnapshot()!.self).toMatchObject({
      activity: Activity.Cuff,
      activityLeft: 10,
      activityTarget: h.handleOf(cop.conn, robber.player),
    });
    run(CUFF_HOLD_TICKS - 30, [robber, IDLE], [cop, cuff(cop, robber)], [watcher, IDLE]);
    expect(statusOf(robber)).toBe(PlayerStatus.Cuffed);
    // Im selben Snapshot wie die Verhaftung bekommt der Verdächtige den Polizisten (Prompt 8.4).
    expect(isHandle(h.handleOf(robber.conn, cop.player))).toBe(true);
    expect(h.seen(robber.conn, cop.player)).toBeDefined();
    expect(cop.conn.lastSnapshot()!.self.activity).toBe(Activity.None);
    // Handschellen sind eine Wirkung: Der Polizist kommt danach 3 Sekunden in kein Versteck.
    expect(cop.player.comp.interact.lastEffectTick).toBe(h.world.tick);
  });

  it('gibt die Verhaftung dem Polizisten, dessen Handschellen im selben Tick fertig werden, in dem die 15 Sekunden ablaufen', async () => {
    for (const late of [0, 1]) {
      await setup();
      const robber = join('robber', 'crew');
      const cop = join('cop', 'police');
      // Ein zweiter Polizist steht näher: Ihm zählte die Verhaftung durch den Server.
      const near = join('near', 'police');
      place(robber, -30, -30);
      place(cop, -30, -28.2);
      place(near, -29, -30);
      wanted.setHeat(robber.player, 1);
      run(5, [robber, IDLE], [cop, IDLE], [near, IDLE]);
      surrender(robber, cop, near);
      const wait = AUTO_ARREST_TICKS - CUFF_HOLD_TICKS + late;
      run(wait, [robber, IDLE], [cop, IDLE], [near, IDLE]);
      run(CUFF_HOLD_TICKS - late, [robber, IDLE], [cop, cuff(cop, robber)], [near, IDLE]);
      expect(statusOf(robber)).toBe(PlayerStatus.Cuffed);
      // Einen Tick zu spät: Der Server war schneller und rechnet sie dem Nächststehenden an.
      const credited = late === 0 ? cop : near;
      expect(robber.player.comp.arrest.arrestedBy, `late=${late}`).toBe(credited.player.id);
      expect(h.telemetry.count('arrest')).toBe(1);
      if (late === 0) h.dispose();
    }
  });

  it('meldet die Verhaftung mit Namen nur den Beteiligten und ihrem Team, ohne Ort', async () => {
    await setup();
    const robber = {
      conn: h.join('robber', 'Rita', { side: 'crew', party: 4 }),
      player: h.player('robber'),
    };
    const mate = {
      conn: h.join('mate', 'Mo', { side: 'crew', party: 4 }),
      player: h.player('mate'),
    };
    const cop = { conn: h.join('cop', 'Carla', { side: 'police' }), player: h.player('cop') };
    const stranger = join('stranger', 'crew');
    place(robber, -30, -30);
    place(cop, -30, -28.5);
    place(mate, 30, 30);
    place(stranger, -32, -30);
    wanted.setHeat(robber.player, 3);
    const idle = [
      [robber, IDLE],
      [mate, IDLE],
      [stranger, IDLE],
    ] as const;
    run(5, ...idle, [cop, IDLE]);
    life.stun(robber.player, 600);
    run(CUFF_HOLD_TICKS, ...idle, [cop, cuff(cop, robber)]);
    expect(statusOf(robber)).toBe(PlayerStatus.Cuffed);
    const feedOf = (actor: Actor): FeedEvent[] =>
      actor.conn
        .events()
        .flatMap((message) => message.events)
        .filter((event): event is FeedEvent => event.type === EventType.Feed);
    const line = { type: EventType.Feed, kind: FeedKind.Arrested, actor: 'Carla', subject: 'Rita' };
    expect(feedOf(robber)).toEqual([line]);
    expect(feedOf(cop)).toEqual([line]);
    // Das Team des Verhafteten erfährt es auch ohne Sichtkontakt, ein Fremder daneben nicht.
    expect(feedOf(mate)).toEqual([line]);
    expect(feedOf(stranger)).toEqual([]);
  });
});

// ---------------------------------------------------------------------------

describe('Zelle', () => {
  it('setzt Verhaftete der Reihe nach in die Zellen des Levels, nicht an einen Spawn der Polizei (M5 4.10)', async () => {
    const cells: JailCellDef[] = [
      { position: [-20, 0.05, 20], yaw: 16384 },
      { position: [-24, 0.05, 20], yaw: 49152 },
    ];
    await setup({
      content: { ...serverLevelFor(GRAYBOX_LEVEL.id, GRAYBOX_LEVEL.killY), jailCells: cells },
    });
    const cop = join('cop', 'police');
    place(cop, -30, -28.5);
    const jailed: Actor[] = [];
    for (const uid of ['r1', 'r2', 'r3']) {
      // Jeder Räuber kommt erst, wenn der vorige in der Zelle sitzt: Die Zelle ist nicht Teil der
      // Welt, an der Stelle der Festnahme steht dann niemand mehr.
      const robber = join(uid, 'crew');
      place(robber, -30, -30);
      wanted.setHeat(robber.player, 1);
      run(5, [robber, IDLE], [cop, IDLE]);
      expect(life.stun(robber.player, 600)).toBe(true);
      run(CUFF_HOLD_TICKS, [robber, IDLE], [cop, cuff(cop, robber)]);
      expect(statusOf(robber)).toBe(PlayerStatus.Cuffed);
      run(CUFFED_TICKS, [robber, IDLE], [cop, IDLE]);
      expect(statusOf(robber)).toBe(PlayerStatus.Jailed);
      jailed.push(robber);
    }
    // Zwei Zellen, drei Verhaftete: Der dritte teilt sich erst die erste, als alle belegt sind.
    jailed.forEach((robber, n) => {
      const cell = cells[n % cells.length]!;
      // Der Zustand einer Figur ist float32 (wie auf der Leitung).
      expect(robber.player.state).toMatchObject({
        x: Math.fround(cell.position[0]),
        y: Math.fround(cell.position[1]),
        z: Math.fround(cell.position[2]),
        vx: 0,
        vy: 0,
        vz: 0,
      });
      expect(robber.player.yaw).toBe(cell.yaw);
      expect(robber.player.detached).toBe(true);
      expect(isNearSpawnOf(robber, 'police')).toBe(false);
    });
    // Die Strafe läuft ab wie an einem Spawn der Polizei: danach Respawn bei der Crew.
    run(JAIL_TICKS[ArrestKind.Taser], [cop, IDLE], ...jailed.map((r) => [r, IDLE] as const));
    for (const robber of jailed) {
      expect(statusOf(robber)).toBe(PlayerStatus.Alive);
      expect(robber.player.detached).toBe(false);
      expect(isNearSpawnOf(robber, 'crew')).toBe(true);
    }
  });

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
      run(CUFF_HOLD_TICKS, [robber, IDLE], [cop, cuff(cop, robber)]);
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
    run(CUFF_HOLD_TICKS, [robber, IDLE], [cop, cuff(cop, robber)], [bystander, IDLE]);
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
    expect(robber.conn.lastSnapshot()!.self.status).toBe(PlayerStatus.Jailed);
    expect(statusTicksLeft(robber)).toBe(1);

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
    run(CUFF_HOLD_TICKS, [robber, IDLE], [cop, cuff(cop, robber)], [bystander, IDLE]);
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
