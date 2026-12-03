import {
  ACTION_OK,
  ActionError,
  ArrestKind,
  Button,
  EntityFlag,
  EventType,
  FeedKind,
  PlayerStatus,
  SelfField,
  SelfFlag,
  isHandle,
  type DiedEvent,
  type FeedEvent,
  type InputMessage,
  type ServerEvent,
} from '@heatrush/protocol';
import { anglesTo, type Angles } from '@heatrush/redteam';
import { CAMERA, LOADOUTS, WEAPONS, WeaponId, cameraPosition } from '@heatrush/sim';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import {
  AUTO_RESPAWN_DELAY_TICKS,
  COMBAT_MEMORY_TICKS,
  DRAW_TICKS,
  JAIL_TICKS,
  MAX_HEALTH,
  RESPAWN_WAIT_TICKS,
  SPAWN_PROTECTION_TICKS,
  canTransition,
  type LifecycleSystem,
  type Player,
  type HeatSystem,
} from '../src/index';
import { createHarness, type FakeConnection, type Harness } from './helpers';

const ALL_STATUSES = Object.values(PlayerStatus);
const NAMES: Record<PlayerStatus, string> = {
  [PlayerStatus.Alive]: 'Alive',
  [PlayerStatus.Dead]: 'Dead',
  [PlayerStatus.Stunned]: 'Stunned',
  [PlayerStatus.Surrendering]: 'Surrendering',
  [PlayerStatus.Surrendered]: 'Surrendered',
  [PlayerStatus.Cuffed]: 'Cuffed',
  [PlayerStatus.Jailed]: 'Jailed',
  [PlayerStatus.Extracted]: 'Extracted',
};
/** Seit M4 erreicht jede Figur jeden Status über erlaubte Übergänge (Extracted direkt aus Alive). */
const REACHABLE: readonly PlayerStatus[] = ALL_STATUSES;

/**
 * Restzeit des eigenen Status, wie der Client sie kennt: Seit Protokoll 3 sendet der Server sie
 * beim Wechsel, dazwischen zählt der Client selbst herunter.
 */
function statusTicksLeft(conn: FakeConnection): number {
  const snapshots = conn.snapshots();
  const now = snapshots.at(-1)!.tick;
  for (let i = snapshots.length - 1; i >= 0; i--) {
    const snapshot = snapshots[i]!;
    if ((snapshot.raw.selfMask & SelfField.Status) === 0) continue;
    return Math.max(0, snapshot.raw.self.statusTicks - (now - snapshot.tick));
  }
  throw new Error('Der Client hat nie einen Status bekommen');
}

/** Bringt eine Figur über erlaubte Übergänge in den gewünschten Status. */
function bringTo(life: LifecycleSystem, player: Player, status: PlayerStatus): void {
  const steps: Record<PlayerStatus, [PlayerStatus, number][]> = {
    [PlayerStatus.Alive]: [],
    [PlayerStatus.Dead]: [[PlayerStatus.Dead, 0]],
    [PlayerStatus.Stunned]: [[PlayerStatus.Stunned, 300]],
    [PlayerStatus.Surrendering]: [[PlayerStatus.Surrendering, 60]],
    [PlayerStatus.Surrendered]: [
      [PlayerStatus.Surrendering, 60],
      [PlayerStatus.Surrendered, 450],
    ],
    [PlayerStatus.Cuffed]: [
      [PlayerStatus.Stunned, 300],
      [PlayerStatus.Cuffed, 0],
    ],
    [PlayerStatus.Jailed]: [
      [PlayerStatus.Stunned, 300],
      [PlayerStatus.Cuffed, 0],
      [PlayerStatus.Jailed, 600],
    ],
    [PlayerStatus.Extracted]: [[PlayerStatus.Extracted, 1800]],
  };
  for (const [next, ticks] of steps[status]) {
    expect(life.setStatus(player, next, ticks, ArrestKind.Taser)).toBe(true);
  }
  expect(player.comp.life.status).toBe(status);
}

describe('Übergänge (M2.md 3.2)', () => {
  let h: Harness;
  let life: LifecycleSystem;
  let n = 0;
  const fresh = (): Player => {
    const uid = `t-${n++}`;
    h.join(uid);
    return h.player(uid);
  };

  beforeAll(async () => {
    h = await createHarness();
    life = h.system<LifecycleSystem>('lifecycle');
  });

  afterAll(() => h.dispose());

  const valid: [PlayerStatus, PlayerStatus][] = [
    [PlayerStatus.Alive, PlayerStatus.Dead],
    [PlayerStatus.Alive, PlayerStatus.Stunned],
    [PlayerStatus.Alive, PlayerStatus.Surrendering],
    [PlayerStatus.Stunned, PlayerStatus.Alive],
    [PlayerStatus.Stunned, PlayerStatus.Cuffed],
    [PlayerStatus.Stunned, PlayerStatus.Dead],
    [PlayerStatus.Surrendering, PlayerStatus.Surrendered],
    [PlayerStatus.Surrendering, PlayerStatus.Dead],
    [PlayerStatus.Surrendered, PlayerStatus.Cuffed],
    [PlayerStatus.Cuffed, PlayerStatus.Jailed],
    // M4: Die Extraction nimmt eine lebende Figur aus der Welt (extraction.ts).
    [PlayerStatus.Alive, PlayerStatus.Extracted],
  ];
  const isValid = (from: PlayerStatus, to: PlayerStatus): boolean =>
    valid.some(([a, b]) => a === from && b === to);
  const invalid = ALL_STATUSES.flatMap((from) =>
    ALL_STATUSES.filter((to) => !isValid(from, to)).map((to) => [from, to] as const),
  );

  it('kennt genau die Übergänge aus M2.md, dazu den Tod aus Stunned und Surrendering und die Extraction', () => {
    for (const from of ALL_STATUSES) {
      for (const to of ALL_STATUSES) {
        expect(canTransition(from, to), `${NAMES[from]} -> ${NAMES[to]}`).toBe(isValid(from, to));
      }
    }
    expect(invalid).toHaveLength(ALL_STATUSES.length ** 2 - valid.length);
  });

  it.each(valid.map(([from, to]) => [NAMES[from], NAMES[to], from, to] as const))(
    'erlaubt %s -> %s',
    (_a, _b, from, to) => {
      const player = fresh();
      bringTo(life, player, from);
      expect(life.setStatus(player, to, 90, ArrestKind.Surrender)).toBe(true);
      expect(player.comp.life.status).toBe(to);
      expect(player.frozen).toBe(to !== PlayerStatus.Alive);
    },
  );

  it.each(
    invalid
      .filter(([from]) => REACHABLE.includes(from))
      .map(([from, to]) => [NAMES[from], NAMES[to], from, to] as const),
  )('lehnt %s -> %s ab und ändert nichts', (_a, _b, from, to) => {
    const player = fresh();
    bringTo(life, player, from);
    const before = { ...player.comp.life };
    const frozen = player.frozen;
    const state = { ...player.state };
    expect(life.setStatus(player, to, 90, ArrestKind.Surrender)).toBe(false);
    expect(player.comp.life).toEqual(before);
    expect(player.frozen).toBe(frozen);
    expect(player.state).toEqual(state);
  });

  it('lehnt Betäubung und Zelle ohne Dauer und unsinnige Dauern ab', () => {
    const player = fresh();
    expect(life.setStatus(player, PlayerStatus.Stunned, 0)).toBe(false);
    expect(life.setStatus(player, PlayerStatus.Stunned, -5)).toBe(false);
    expect(life.setStatus(player, PlayerStatus.Stunned, 1.5)).toBe(false);
    expect(life.stun(player, 0)).toBe(false);
    expect(life.stun(player, Number.NaN)).toBe(false);
    bringTo(life, player, PlayerStatus.Cuffed);
    expect(life.setStatus(player, PlayerStatus.Jailed, 0)).toBe(false);
    expect(player.comp.life.status).toBe(PlayerStatus.Cuffed);
  });

  it('verlängert eine laufende Betäubung, verkürzt sie aber nie', () => {
    const player = fresh();
    expect(life.stun(player, 100)).toBe(true);
    expect(life.stun(player, 40)).toBe(true);
    expect(player.comp.life.statusTicks).toBe(100);
    expect(life.stun(player, 250)).toBe(true);
    expect(player.comp.life.statusTicks).toBe(250);
    // Tote, Gefesselte und Inhaftierte lassen sich nicht betäuben.
    const dead = fresh();
    bringTo(life, dead, PlayerStatus.Dead);
    expect(life.stun(dead, 100)).toBe(false);
    expect(dead.comp.life.status).toBe(PlayerStatus.Dead);
  });
});

describe('Leben, Tod und Respawn', () => {
  let h: Harness;
  let life: LifecycleSystem;

  beforeEach(async () => {
    h = await createHarness();
    life = h.system<LifecycleSystem>('lifecycle');
  });

  afterEach(() => h.dispose());

  /** Mehrere Spieler, die jeden Tick eine Eingabe schicken (wie ehrliche Clients). */
  const play = (count: number, conns: FakeConnection[], fields = {}): void =>
    h.ticks(count, () => conns.forEach((conn) => h.input(conn, fields)));

  it('legt jede neue Figur mit vollem Leben, Status Alive und 8 Sekunden Spawn-Schutz an', () => {
    const conn = h.join('1');
    const player = h.player('1');
    expect(player.comp.life).toMatchObject({
      health: MAX_HEALTH,
      status: PlayerStatus.Alive,
      statusTicks: 0,
    });
    play(SPAWN_PROTECTION_TICKS - 2, [conn]);
    expect(conn.lastSnapshot()!.self.flags & SelfFlag.Protected).toBe(SelfFlag.Protected);
    expect(life.canTakeDamage(player)).toBe(false);
    play(2, [conn]);
    expect(conn.lastSnapshot()!.self.flags & SelfFlag.Protected).toBe(0);
    expect(life.canTakeDamage(player)).toBe(true);
  });

  it('lässt eine geschützte Figur keinen Schaden nehmen, bis sie selbst schießt', () => {
    h.join('1');
    const player = h.player('1');
    expect(life.applyDamage(player, 50, null)).toEqual({ applied: 0, killed: false });
    expect(player.comp.life.health).toBe(MAX_HEALTH);
    // combat ruft breakProtection beim ersten Schuss: Danach ist die Figur verwundbar.
    life.breakProtection(player);
    expect(life.isProtected(player)).toBe(false);
    expect(life.applyDamage(player, 50, null)).toEqual({ applied: 50, killed: false });
    expect(player.comp.life.health).toBe(50);
  });

  it('nimmt unsinnige Schadenswerte nicht an', () => {
    h.join('1');
    const player = h.player('1');
    life.breakProtection(player);
    for (const amount of [0, -20, Number.NaN, Number.POSITIVE_INFINITY, 0.4]) {
      expect(life.applyDamage(player, amount, null).applied, String(amount)).toBe(0);
    }
    expect(life.applyDamage(player, 12.9, null).applied).toBe(12);
    expect(player.comp.life.health).toBe(88);
  });

  it('tötet bei 0 Lebenspunkten und meldet den Tod den Zeugen, nicht dem Opfer', () => {
    const victimConn = h.join('opfer');
    const witness = h.join('zeuge');
    const attacker = h.join('schuetze');
    const victim = h.player('opfer');
    life.breakProtection(victim);
    expect(life.applyDamage(victim, 60, h.player('schuetze')).killed).toBe(false);
    const result = life.applyDamage(victim, 60, h.player('schuetze'));
    expect(result).toEqual({ applied: 40, killed: true });
    expect(victim.comp.life).toMatchObject({
      health: 0,
      status: PlayerStatus.Dead,
      statusTicks: RESPAWN_WAIT_TICKS,
      lastDamageFrom: h.player('schuetze').id,
    });
    expect(victim.frozen).toBe(true);
    play(1, [victimConn, witness, attacker]);
    const eventsOf = (conn: FakeConnection): ServerEvent[] =>
      conn.events().flatMap((message) => message.events);
    // Seit M3 bekommen die Beteiligten (und ihr Team) dazu eine Meldung mit Namen, ohne Ort.
    // Wer nur zusah, bekommt sie nicht: Der Name eines Fremden steht nur in Ereignissen, an
    // denen man beteiligt ist (Prompt 8.2).
    const line: FeedEvent = {
      type: EventType.Feed,
      kind: FeedKind.Knockout,
      actor: 'schuetze',
      subject: 'opfer',
    };
    // Jeder Zeuge bekommt das Opfer unter seinem eigenen Handle, nie mit der Shard-ID.
    for (const conn of [witness, attacker]) {
      const died: DiedEvent = { type: EventType.Died, victim: h.handleOf(conn, victim) };
      expect(isHandle(died.victim)).toBe(true);
      expect(eventsOf(conn)).toEqual(conn === attacker ? [died, line] : [died]);
    }
    // Das Opfer erfährt den Tod aus dem eigenen Zustand, nicht als Zeuge seiner selbst.
    expect(eventsOf(victimConn)).toEqual([line]);
    expect(victimConn.lastSnapshot()!.self).toMatchObject({
      health: 0,
      status: PlayerStatus.Dead,
    });
    expect(h.telemetry.events).toContainEqual(
      expect.objectContaining({ type: 'death', playerId: victim.id, by: h.player('schuetze').id }),
    );
    // Wer tot ist, nimmt keinen weiteren Schaden.
    expect(life.applyDamage(victim, 10, null).applied).toBe(0);
  });

  it('schützt Ergebene, Gefesselte und Inhaftierte, nicht aber Betäubte', () => {
    const cases: [PlayerStatus, boolean][] = [
      [PlayerStatus.Surrendered, false],
      [PlayerStatus.Cuffed, false],
      [PlayerStatus.Jailed, false],
      [PlayerStatus.Dead, false],
      [PlayerStatus.Stunned, true],
      [PlayerStatus.Surrendering, true],
    ];
    for (const [status, damageable] of cases) {
      const uid = `s-${status}`;
      h.join(uid);
      const player = h.player(uid);
      life.breakProtection(player);
      bringTo(life, player, status);
      const health = player.comp.life.health;
      const result = life.applyDamage(player, 500, null);
      expect(result.killed, NAMES[status]).toBe(damageable);
      if (!damageable) expect(player.comp.life.health, NAMES[status]).toBe(health);
      if (damageable) expect(player.comp.life.status).toBe(PlayerStatus.Dead);
    }
  });

  it('lehnt Respawn vor Ablauf der Wartezeit ab und lässt danach sofort einsteigen', () => {
    const conn = h.join('1');
    const player = h.player('1');
    life.breakProtection(player);
    life.applyDamage(player, MAX_HEALTH, null);
    play(100, [conn]);
    // Angriff: Respawn-Aktion während der Wartezeit.
    const early = h.action(conn);
    expect(conn.actionResults().at(-1)).toEqual({
      type: 'actionResult',
      requestId: early,
      code: ActionError.TooEarly,
    });
    expect(player.comp.life.status).toBe(PlayerStatus.Dead);
    expect(player.rejectedActions).toBe(1);
    expect(h.telemetry.events).toContainEqual(
      expect.objectContaining({ type: 'action_rejected', code: ActionError.TooEarly }),
    );
    // Die Wartezeit zählt im eigenen Zustand herunter.
    const remaining = statusTicksLeft(conn);
    expect(remaining).toBe(RESPAWN_WAIT_TICKS - 100);
    play(remaining - 1, [conn]);
    h.action(conn);
    expect(conn.actionResults().at(-1)!.code).toBe(ActionError.TooEarly);
    play(1, [conn]);
    expect(statusTicksLeft(conn)).toBe(0);
    h.action(conn);
    expect(conn.actionResults().at(-1)!.code).toBe(ACTION_OK);
    expect(player.comp.life).toMatchObject({ health: MAX_HEALTH, status: PlayerStatus.Alive });
    expect(player.frozen).toBe(false);
    expect(life.isProtected(player)).toBe(true);
    // Lebend gibt es keinen Respawn.
    h.action(conn);
    expect(conn.actionResults().at(-1)!.code).toBe(ActionError.InvalidState);
  });

  it('steigt 10 Sekunden nach Ablauf der Wartezeit von selbst ein', () => {
    const conn = h.join('1');
    const player = h.player('1');
    life.breakProtection(player);
    life.applyDamage(player, MAX_HEALTH, null);
    play(RESPAWN_WAIT_TICKS + AUTO_RESPAWN_DELAY_TICKS - 1, [conn]);
    expect(player.comp.life.status).toBe(PlayerStatus.Dead);
    play(1, [conn]);
    expect(player.comp.life.status).toBe(PlayerStatus.Alive);
    expect(h.telemetry.events).toContainEqual(
      expect.objectContaining({ type: 'respawn', playerId: player.id, from: PlayerStatus.Dead }),
    );
  });

  it('lässt aus der Zelle keinen Respawn per Aktion zu, sondern erst nach der Zellenzeit', () => {
    const conn = h.join('1');
    const player = h.player('1');
    bringTo(life, player, PlayerStatus.Jailed);
    expect(player.comp.life.jailReason).toBe(ArrestKind.Taser);
    h.action(conn);
    expect(conn.actionResults().at(-1)!.code).toBe(ActionError.InvalidState);
    play(599, [conn]);
    expect(player.comp.life.status).toBe(PlayerStatus.Jailed);
    play(1, [conn]);
    expect(player.comp.life).toMatchObject({ status: PlayerStatus.Alive, jailReason: 0 });
  });

  it('beendet die Betäubung nach ihrer Dauer von selbst', () => {
    const conn = h.join('1');
    const player = h.player('1');
    life.stun(player, 45);
    play(44, [conn]);
    expect(player.comp.life.status).toBe(PlayerStatus.Stunned);
    play(1, [conn]);
    expect(player.comp.life.status).toBe(PlayerStatus.Alive);
    expect(player.frozen).toBe(false);
  });

  it('steigt an einem Spawn der eigenen Seite ein, mit Heat 0', () => {
    const conn = h.join('p', 'Paula', { side: 'police' });
    const robber = h.join('r');
    const cop = h.player('p');
    const crew = h.player('r');
    const wanted = h.system<HeatSystem>('heat');
    wanted.setHeat(crew, 4);
    for (const player of [cop, crew]) {
      life.breakProtection(player);
      life.applyDamage(player, MAX_HEALTH, null);
    }
    play(RESPAWN_WAIT_TICKS + AUTO_RESPAWN_DELAY_TICKS, [conn, robber]);
    expect(cop.comp.life.status).toBe(PlayerStatus.Alive);
    // Polizei-Spawns liegen über 35 m von der Mitte entfernt, Crew-Spawns in der Mitte.
    expect(Math.hypot(cop.state.x, cop.state.z)).toBeGreaterThan(35);
    expect(Math.hypot(crew.state.x, crew.state.z)).toBeLessThan(5);
    expect(wanted.heatOf(crew)).toBe(0);
  });
});

describe('Status und Bewegung', () => {
  let h: Harness;
  let life: LifecycleSystem;

  beforeEach(async () => {
    h = await createHarness();
    life = h.system<LifecycleSystem>('lifecycle');
  });

  afterEach(() => h.dispose());

  it('bewegt eine betäubte Figur nicht, auch wenn der Client weiter sprintet und springt', () => {
    const conn = h.join('1');
    const sprint = { moveZ: 127, yaw: 16384, buttons: Button.Sprint };
    h.ticks(10, () => h.input(conn, sprint));
    const player = h.player('1');
    life.stun(player, 120);
    h.ticks(10, () => h.input(conn, { ...sprint, buttons: Button.Sprint | Button.Jump }));
    const stopped = { ...player.state };
    // Nur der Bremsweg aus dem laufenden Sprint, dann steht die Figur.
    h.ticks(60, (tick) =>
      h.input(conn, { ...sprint, buttons: tick % 2 === 0 ? Button.Sprint | Button.Jump : 0 }),
    );
    expect(Math.hypot(player.state.x - stopped.x, player.state.z - stopped.z)).toBeLessThan(0.01);
    expect(player.state.y).toBeLessThan(0.1);
    // Die Blickrichtung der Figur bleibt stehen, auch wenn der Client dreht.
    const yaw = player.yaw;
    h.ticks(5, () => h.input(conn, { ...sprint, yaw: 1000 }));
    expect(player.yaw).toBe(yaw);
    // Nach der Betäubung läuft sie wieder.
    h.ticks(60, () => h.input(conn, sprint));
    expect(player.comp.life.status).toBe(PlayerStatus.Alive);
    expect(Math.hypot(player.state.x - stopped.x, player.state.z - stopped.z)).toBeGreaterThan(3);
  });

  it('lässt eine eingefrorene Figur in der Luft nicht stehen: Die Schwerkraft läuft weiter', () => {
    const conn = h.join('1');
    h.ticks(5, () => h.input(conn));
    h.input(conn, { buttons: Button.Jump });
    h.ticks(5, () => h.input(conn, { buttons: Button.Jump }));
    const player = h.player('1');
    expect(player.state.y).toBeGreaterThan(0.3);
    life.breakProtection(player);
    life.applyDamage(player, MAX_HEALTH, null);
    h.ticks(60, () => h.input(conn, { buttons: Button.Jump }));
    expect(player.state.y).toBeLessThan(0.1);
  });

  it('zeigt anderen den Status und das Zielen nur bei einer handlungsfähigen Figur', () => {
    const viewer = h.join('v');
    const target = h.join('t');
    const seen = () => viewer.lastSnapshot()!.entities[0]!;
    h.ticks(3, () => {
      h.input(viewer);
      h.input(target, { buttons: Button.Aim });
    });
    expect(seen().status).toBe(PlayerStatus.Alive);
    expect(seen().flags & EntityFlag.Aiming).toBe(EntityFlag.Aiming);
    life.stun(h.player('t'), 100);
    h.ticks(3, () => {
      h.input(viewer);
      h.input(target, { buttons: Button.Aim });
    });
    expect(seen().status).toBe(PlayerStatus.Stunned);
    expect(seen().flags & EntityFlag.Aiming).toBe(0);
    // Lebenspunkte anderer stehen nirgends im Snapshot.
    expect(Object.keys(seen())).not.toContain('health');
  });
});

describe('Kein Ausweg über einen absichtlichen Rauswurf', () => {
  let h: Harness;
  let life: LifecycleSystem;

  beforeEach(async () => {
    h = await createHarness();
    life = h.system<LifecycleSystem>('lifecycle');
  });

  afterEach(() => h.dispose());

  /** Provoziert einen Rauswurf wegen Protokollfehler (Text-Frame). */
  const provokeKick = (conn: FakeConnection): void => {
    h.shard.onMessage(conn, new TextEncoder().encode('{}'), false);
    expect(conn.closed).toBe(true);
  };

  it('verkürzt die Wartezeit nach dem Tod nicht', () => {
    const conn = h.join('1');
    const player = h.player('1');
    life.breakProtection(player);
    life.applyDamage(player, MAX_HEALTH, null);
    h.ticks(300, () => h.input(conn));
    provokeKick(conn);
    // Der Rauswurf wegen Verstoß entfernt die Figur sofort ...
    expect(h.shard.playerCount).toBe(0);
    // ... aber die neue Figur ist weiter tot, mit der restlichen Wartezeit.
    h.join('1');
    const again = h.player('1');
    expect(again).not.toBe(player);
    expect(again.comp.life).toMatchObject({
      status: PlayerStatus.Dead,
      statusTicks: RESPAWN_WAIT_TICKS - 300,
    });
    expect(again.frozen).toBe(true);
  });

  it('bringt Gefesselte und Betäubte in die Zelle statt an den Spawn', () => {
    for (const [status, jail] of [
      [PlayerStatus.Cuffed, JAIL_TICKS[ArrestKind.Taser]],
      [PlayerStatus.Stunned, JAIL_TICKS[ArrestKind.Taser]],
      [PlayerStatus.Surrendered, JAIL_TICKS[ArrestKind.Surrender]],
    ] as const) {
      const uid = `u-${status}`;
      const conn = h.join(uid);
      bringTo(life, h.player(uid), status);
      provokeKick(conn);
      h.join(uid);
      expect(h.player(uid).comp.life, NAMES[status]).toMatchObject({
        status: PlayerStatus.Jailed,
        statusTicks: jail,
      });
    }
  });

  it('wertet den Rauswurf eines gesuchten Räubers als Verhaftung (Prompt Kapitel 9)', () => {
    const wanted = h.system<HeatSystem>('heat');
    const conn = h.join('1');
    wanted.setHeat(h.player('1'), 3);
    provokeKick(conn);
    h.join('1');
    expect(h.player('1').comp.life.status).toBe(PlayerStatus.Jailed);
    // Ohne Heat und lebend gibt es nichts zu verbüßen.
    const clean = h.join('2');
    provokeKick(clean);
    h.join('2');
    expect(h.player('2').comp.life.status).toBe(PlayerStatus.Alive);
  });

  it('macht einen provozierten Rauswurf unter Beschuss nicht kürzer als den Tod', () => {
    // Angriff: Ein gesuchter Räuber mit 20 Lebenspunkten schickt ein Byte Müll, bevor die
    // nächste Kugel ihn tötet. Die Figur ist sofort weg. Wäre die Strafe dafür nur die Zelle
    // nach Taser (45 s), käme er 15 s früher zurück als nach dem sicheren Tod (60 s).
    const wanted = h.system<HeatSystem>('heat');
    h.join('cop', 'Cop', { side: 'police' });
    const atLeast = Math.max(JAIL_TICKS[ArrestKind.Taser], RESPAWN_WAIT_TICKS);
    expect(atLeast).toBeGreaterThan(JAIL_TICKS[ArrestKind.Taser]);

    const shotAt = h.join('1');
    const robber = h.player('1');
    life.breakProtection(robber);
    wanted.setHeat(robber, 3);
    expect(life.applyDamage(robber, 80, h.player('cop')).applied).toBe(80);
    provokeKick(shotAt);
    h.join('1');
    expect(h.player('1').comp.life).toMatchObject({
      status: PlayerStatus.Jailed,
      statusTicks: atLeast,
      jailReason: ArrestKind.Taser,
    });
    // Am Tod gemessen: nie kürzer als die Wartezeit, die ihm der nächste Treffer gebracht hätte.
    expect(h.player('1').comp.life.statusTicks).toBeGreaterThanOrEqual(RESPAWN_WAIT_TICKS);

    // Auch wer selbst gerade geschossen hat, steht im Gefecht.
    const shooter = h.join('2');
    wanted.onShot(h.player('2'), true);
    expect(wanted.heatOf(h.player('2'))).toBe(3);
    provokeKick(shooter);
    h.join('2');
    expect(h.player('2').comp.life).toMatchObject({
      status: PlayerStatus.Jailed,
      statusTicks: atLeast,
    });

    // Gesucht, aber seit über 30 Sekunden ohne Schuss und ohne Treffer: wie bisher 45 Sekunden.
    const calm = h.join('3');
    life.breakProtection(h.player('3'));
    life.applyDamage(h.player('3'), 10, h.player('cop'));
    wanted.onShot(h.player('3'), true);
    h.ticks(COMBAT_MEMORY_TICKS + 1, () => h.input(calm));
    wanted.setHeat(h.player('3'), 2);
    provokeKick(calm);
    h.join('3');
    expect(h.player('3').comp.life).toMatchObject({
      status: PlayerStatus.Jailed,
      statusTicks: JAIL_TICKS[ArrestKind.Taser],
    });
  });

  it('macht auch den Rauswurf eines Betäubten unter Beschuss nicht kürzer als den Tod', () => {
    // Angriff: Der Taser hat einen gesuchten Räuber betäubt, der Polizist wechselt zur Pistole.
    // Betäubte nehmen Schaden. Ein Byte Müll vor der letzten Kugel brächte sonst nur die Zelle
    // nach Taser (45 s) statt der Wartezeit nach dem Tod (60 s), und die Polizei hätte keinen
    // Abschuss.
    const wanted = h.system<HeatSystem>('heat');
    h.join('cop', 'Cop', { side: 'police' });
    const atLeast = Math.max(JAIL_TICKS[ArrestKind.Taser], RESPAWN_WAIT_TICKS);

    const shotAt = h.join('1');
    const robber = h.player('1');
    life.breakProtection(robber);
    wanted.setHeat(robber, 4);
    expect(life.stun(robber, 150)).toBe(true);
    expect(life.applyDamage(robber, 50, h.player('cop')).applied).toBe(50);
    expect(robber.comp.life.status).toBe(PlayerStatus.Stunned);
    provokeKick(shotAt);
    h.join('1');
    expect(h.player('1').comp.life).toMatchObject({
      status: PlayerStatus.Jailed,
      statusTicks: atLeast,
      jailReason: ArrestKind.Taser,
    });
    expect(h.player('1').comp.life.statusTicks).toBeGreaterThanOrEqual(RESPAWN_WAIT_TICKS);

    // Betäubt kurz nach dem eigenen Schuss: Die Polizei darf tödlich schießen, also Gefecht.
    const shooter = h.join('2');
    wanted.onShot(h.player('2'), true);
    expect(life.stun(h.player('2'), 150)).toBe(true);
    provokeKick(shooter);
    h.join('2');
    expect(h.player('2').comp.life).toMatchObject({
      status: PlayerStatus.Jailed,
      statusTicks: atLeast,
      jailReason: ArrestKind.Taser,
    });

    // Mitten im Ergeben ist die Figur noch verwundbar: dieselbe Regel statt 20 Sekunden.
    const yielding = h.join('3');
    life.breakProtection(h.player('3'));
    wanted.setHeat(h.player('3'), 3);
    expect(life.applyDamage(h.player('3'), 80, h.player('cop')).applied).toBe(80);
    bringTo(life, h.player('3'), PlayerStatus.Surrendering);
    provokeKick(yielding);
    h.join('3');
    expect(h.player('3').comp.life).toMatchObject({
      status: PlayerStatus.Jailed,
      statusTicks: Math.max(JAIL_TICKS[ArrestKind.Surrender], RESPAWN_WAIT_TICKS),
      jailReason: ArrestKind.Surrender,
    });

    // Betäubt, aber seit über 30 Sekunden ohne Schuss und ohne Treffer: wie bisher 45 Sekunden,
    // so lange wie nach den Handschellen, die der Taser sonst gebracht hätte.
    const calm = h.join('4');
    life.breakProtection(h.player('4'));
    life.applyDamage(h.player('4'), 10, h.player('cop'));
    wanted.onShot(h.player('4'), true);
    h.ticks(COMBAT_MEMORY_TICKS + 1, () => h.input(calm));
    wanted.setHeat(h.player('4'), 2);
    expect(life.stun(h.player('4'), 150)).toBe(true);
    provokeKick(calm);
    h.join('4');
    expect(h.player('4').comp.life).toMatchObject({
      status: PlayerStatus.Jailed,
      statusTicks: JAIL_TICKS[ArrestKind.Taser],
      jailReason: ArrestKind.Taser,
    });
  });

  it('lässt einen getaserten Räuber dem Abschuss nicht per Rauswurf entgehen (über Eingaben)', () => {
    // Derselbe Angriff über echte Eingaben: Der Polizist tasert, zieht die Pistole und schießt
    // auf den Betäubten. Der Räuber hat nie geschossen, sein Gefecht besteht nur aus Treffern.
    const wanted = h.system<HeatSystem>('heat');
    const robberConn = h.join('robber');
    const copConn = h.join('cop', 'Cop', { side: 'police' });
    const robber = h.player('robber');
    const cop = h.player('cop');
    robber.state = { x: -30, y: 0.05, z: -30, vx: 0, vy: 0, vz: 0, flags: 0 };
    cop.state = { x: -30, y: 0.05, z: -36, vx: 0, vy: 0, vz: 0, flags: 0 };
    type Fields = Partial<Omit<InputMessage, 'type' | 'tick'>>;
    /** Jeder schickt pro Tick genau eine Eingabe für genau diesen Tick. */
    const run = (count: number, copFields: Fields = {}): void => {
      for (let i = 0; i < count; i++) {
        const tick = h.shard.currentTick + 1;
        if (!robberConn.closed) h.input(robberConn, { tick });
        h.input(copConn, { ...copFields, tick });
        h.ticks(1);
      }
    };
    /** Winkel, mit denen das Fadenkreuz der Server-Kamera des Polizisten auf die Brust zeigt. */
    const aim = (): Angles => {
      const feet = cop.state;
      const chest = { x: robber.state.x, y: robber.state.y + 1.2, z: robber.state.z };
      let angles = anglesTo({ x: feet.x, y: feet.y + CAMERA.pivotHeight, z: feet.z }, chest);
      for (let i = 0; i < 8; i++) {
        angles = anglesTo(cameraPosition(h.sim, feet, angles.yaw, angles.pitch, false), chest);
      }
      return angles;
    };
    const taser = LOADOUTS.police.indexOf(WeaponId.Taser);
    const pistol = LOADOUTS.police.indexOf(WeaponId.Pistol);

    run(SPAWN_PROTECTION_TICKS);
    wanted.setHeat(robber, 4);
    run(DRAW_TICKS + 1, { slot: taser });
    run(1, { ...aim(), slot: taser, buttons: Button.Fire });
    expect(robber.comp.life.status).toBe(PlayerStatus.Stunned);
    // Pistole ziehen (die Abklingzeit des Tasers läuft weiter), dann zwei Treffer mit Pause, bis
    // der Rückstoß abgeklungen ist.
    run(WEAPONS[WeaponId.Taser].fireIntervalTicks, { slot: pistol });
    for (let shot = 0; shot < 2; shot++) {
      run(1, { ...aim(), slot: pistol, buttons: Button.Fire });
      run(WEAPONS[WeaponId.Pistol].recoilRecoveryTicks + 1, { slot: pistol });
    }
    const hurt = robber.comp.life.health;
    expect(hurt).toBeGreaterThan(0);
    expect(hurt).toBeLessThanOrEqual(MAX_HEALTH - 2 * 18);
    expect(robber.comp.life.status).toBe(PlayerStatus.Stunned);

    // Ein Byte Müll: Rauswurf wegen Protokollfehler, die Figur ist sofort weg.
    h.shard.onMessage(robberConn, new Uint8Array([0x7f]), true);
    expect(robberConn.closed).toBe(true);
    expect(h.shard.getPlayerByUid('robber')).toBeUndefined();
    run(15, { slot: pistol });
    h.join('robber');
    expect(h.player('robber').comp.life).toMatchObject({
      status: PlayerStatus.Jailed,
      jailReason: ArrestKind.Taser,
    });
    expect(h.player('robber').comp.life.statusTicks).toBeGreaterThanOrEqual(RESPAWN_WAIT_TICKS);
  });

  it('lässt einen ehrlichen Spieler nichts absitzen, dessen Verbindung betäubt unter Beschuss abbricht', () => {
    // Die strengere Regel greift nur, wenn die Figur die Welt verlässt. Nach einem Abbruch ohne
    // Verstoß bleibt sie stehen, und wer zurückkommt, übernimmt sie, wie sie ist.
    const wanted = h.system<HeatSystem>('heat');
    h.join('cop', 'Cop', { side: 'police' });
    const conn = h.join('1');
    const robber = h.player('1');
    life.breakProtection(robber);
    wanted.setHeat(robber, 4);
    expect(life.stun(robber, 150)).toBe(true);
    expect(life.applyDamage(robber, 50, h.player('cop')).applied).toBe(50);
    h.disconnect(conn);
    h.ticks(60);
    const again = h.join('1');
    expect(again.welcome()!.resumed).toBe(true);
    expect(h.player('1')).toBe(robber);
    expect(robber.comp.life).toMatchObject({
      status: PlayerStatus.Stunned,
      statusTicks: 150 - 60,
      health: MAX_HEALTH - 50,
    });
  });

  it('bringt eine Figur aus dem Gefecht an dieselbe Stelle zurück, nicht an den Spawn', () => {
    // Angriff: Ein Polizist unter Beschuss provoziert einen Rauswurf, um sich an den eigenen
    // Spawn zu retten (mit frischem Spawn-Schutz und vollem Leben).
    const conn = h.join('p', 'Paul', { side: 'police' });
    const sprint = { moveZ: 127, yaw: 0, buttons: Button.Sprint };
    h.ticks(60, () => h.input(conn, sprint));
    const cop = h.player('p');
    life.breakProtection(cop);
    life.applyDamage(cop, 70, null);
    const place = { ...cop.state };
    provokeKick(conn);
    h.ticks(30);
    const again = h.join('p', 'Paul', { side: 'police' });
    const welcome = again.welcome()!;
    expect(welcome.resumed).toBe(false);
    expect(welcome.state.x).toBeCloseTo(place.x, 6);
    expect(welcome.state.z).toBeCloseTo(place.z, 6);
    expect(h.player('p').comp.life.health).toBe(MAX_HEALTH - 70);
    expect(life.isProtected(h.player('p'))).toBe(false);
  });

  it('heilt eine Verletzung auch ohne Gefecht nicht durch einen Rauswurf', () => {
    const conn = h.join('1');
    const player = h.player('1');
    life.breakProtection(player);
    life.applyDamage(player, 40, null);
    // Lange nach dem Treffer: Die Figur steigt am Spawn ein, aber verletzt.
    h.ticks(1000, () => h.input(conn));
    provokeKick(conn);
    h.join('1');
    const again = h.player('1');
    expect(again.comp.life.health).toBe(MAX_HEALTH - 40);
    expect(Math.hypot(again.state.x, again.state.z)).toBeLessThan(5);
    // Ohne offene Rechnung ist nichts zu merken: volle Gesundheit, Spawn-Schutz.
    const clean = h.join('2');
    provokeKick(clean);
    h.join('2');
    expect(h.player('2').comp.life.health).toBe(MAX_HEALTH);
    expect(life.isProtected(h.player('2'))).toBe(true);
  });

  it('lässt eine verbüßte Strafe verfallen', () => {
    const conn = h.join('1');
    bringTo(life, h.player('1'), PlayerStatus.Jailed);
    h.ticks(100, () => h.input(conn));
    provokeKick(conn);
    h.ticks(500);
    h.join('1');
    expect(h.player('1').comp.life.status).toBe(PlayerStatus.Alive);
  });
});
