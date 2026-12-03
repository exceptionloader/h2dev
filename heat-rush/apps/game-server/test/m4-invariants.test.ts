/**
 * Invarianten des Crime-Loops (docs/design/M4.md 8.3 "Invarianten") und die Red-Team-Clients aus
 * 8.2 gegen den Shard.
 *
 * Zwei Figuren durchlaufen nehmen, ablegen, Tasche, K. o., Verhaftung, Extraction,
 * Wiedereinstieg und Rundenende. Nach JEDEM Tick gilt:
 *   1. die Invariante aus M3: Wer wirken kann, steht bei jedem Betrachter mit freier Sicht im
 *      Interest-Set (eigener Strahl von Kopf zu Kopf, unabhängig von der Sichtbarkeit),
 *   2. jedes Item ist an genau einem Ort: getragen, in einer Tasche oder in einer offenen
 *      Ausbuchung. Die Menge im Shard gleicht `in_play` im Ledger,
 *   3. kein Verschwinden mit frischer Wirkung: Wer die Welt per Extraction verlässt, hat seit
 *      mindestens limits.extract.effectDelayTicks nicht gewirkt.
 * Gemessen wird nach dem Tick und vor dem Weitergeben der Buchungen: Dann kennt der Shard jedes
 * Ergebnis, das das Ledger schon hat.
 */
import { LOOP_LEVEL } from '@heatrush/content';
import type { MemoryLedger, ShardOp, ShardOutcome } from '@heatrush/ledger';
import {
  ACTION_OK,
  ActionError,
  ActionKind,
  Button,
  CrimeTargetType,
  EventType,
  KickReason,
  PlayerStatus,
  TICK_MS,
  type ActionResultMessage,
  type InputMessage,
  type PayoutEvent,
} from '@heatrush/protocol';
import {
  BountyFarmPair,
  DispatchSpy,
  DupeDisconnector,
  ExtractProber,
  FogClient,
  HeatOracle,
  LootVacuum,
  connectDirect,
  fakeEconomyFrames,
  kioskFarmBot,
  repeatAction,
  type CrimeBot,
} from '@heatrush/redteam';
import { issueTicket } from '@heatrush/session';
import { CAMERA, ROUND } from '@heatrush/sim';
import { afterEach, describe, expect, it } from 'vitest';
import { chaosContent, crewCenter } from '../../../tools/redteam/src/chaos-server';
import type { CrimeTargetDef, LoopServerLevelDef } from '../src/content/loop.server';
import {
  CUFF_HOLD_TICKS,
  type EnvSystem,
  type InteractSystem,
  type InterestSystem,
  type LifecycleSystem,
  type Player,
} from '../src/index';
import type { LootSystem } from '../src/systems/loot';
import { recordObjectIds } from '../src/visibility/pvs';
import { OpenPvs } from '../src/visibility/types';
import { SECRET, createHarness, type FakeConnection, type Harness } from './helpers';

type Fields = Partial<Omit<InputMessage, 'type' | 'tick'>>;

const UNITS_PER_RADIAN = 32768 / Math.PI;
const CONTENT = chaosContent(LOOP_LEVEL);
const CENTER = crewCenter(LOOP_LEVEL);

let h: Harness | null = null;
afterEach(() => {
  h?.dispose();
  h = null;
});

function target(index: number, content: LoopServerLevelDef = CONTENT): CrimeTargetDef {
  const found = content.crimeTargets[index];
  if (!found) throw new Error(`Kein Ziel ${index}`);
  return found;
}

/** Standplatz vor der Front: 1 m in Blickrichtung des Ziels. */
function standOf(def: CrimeTargetDef): { x: number; z: number } {
  const angle = (def.yaw / 65536) * 2 * Math.PI;
  return { x: def.position[0] + Math.sin(angle), z: def.position[2] + Math.cos(angle) };
}

function yawTo(from: Player, x: number, z: number): number {
  return Math.round(Math.atan2(x - from.state.x, z - from.state.z) * UNITS_PER_RADIAN) & 0xffff;
}

function place(player: Player, x: number, z: number): void {
  player.state = { x, y: 0.05, z, vx: 0, vy: 0, vz: 0, flags: 0 };
}

async function harness(
  content: LoopServerLevelDef = CONTENT,
  roundTicks?: number,
): Promise<Harness> {
  h = await createHarness({
    level: LOOP_LEVEL,
    content,
    pvs: new OpenPvs(LOOP_LEVEL, recordObjectIds(LOOP_LEVEL, content)),
    ...(roundTicks === undefined
      ? {}
      : { round: { ticks: roundTicks, joinUntilTick: roundTicks, finalFromTick: roundTicks } }),
  });
  return h;
}

/** Freie Sicht von Kopf zu Kopf, mit einem eigenen Strahl (wie invariants.test.ts aus M3). */
function freeSight(h: Harness, viewer: Player, target: Player): boolean {
  const life = h.system<LifecycleSystem>('lifecycle');
  const env = h.system<EnvSystem>('env');
  if (!viewer.connected || viewer.detached) return false;
  const status = life.statusOf(viewer);
  if (status === PlayerStatus.Dead || status === PlayerStatus.Jailed) return false;
  const from = { x: viewer.state.x, y: viewer.state.y + CAMERA.pivotHeight, z: viewer.state.z };
  const to = { x: target.state.x, y: target.state.y + CAMERA.pivotHeight, z: target.state.z };
  const dx = to.x - from.x;
  const dy = to.y - from.y;
  const dz = to.z - from.z;
  const distance = Math.hypot(dx, dy, dz);
  if (distance > env.viewRange(target)) return false;
  return h.sim.raycast(from.x, from.y, from.z, dx, dy, dz, distance, 'sight') === null;
}

interface QueueEntry {
  op: ShardOp;
  state: string;
}

/**
 * Prüft die drei Invarianten für alle Figuren und liefert die Verstöße (leer: alles gilt).
 * `previous` merkt sich, wer im letzten Tick in der Welt war.
 */
function invariantChecker(h: Harness): {
  check(label: string): string[];
  counts: { sight: number; items: number; exits: number };
} {
  const life = h.system<LifecycleSystem>('lifecycle');
  const interest = h.system<InterestSystem>('interest');
  const interact = h.system<InteractSystem>('interact');
  const loot = h.system<LootSystem>('loot');
  const ledger = h.ledger as MemoryLedger;
  const delay = h.world.limits.extract.effectDelayTicks;
  const inWorld = new Map<Player, boolean>();
  const counts = { sight: 0, items: 0, exits: 0 };
  return {
    counts,
    check(label) {
      const problems: string[] = [];
      const tick = h.shard.currentTick;
      const players = [...h.world.players.values()];
      // 1. Invariante aus M3.
      for (const viewer of players) {
        for (const target of players) {
          if (viewer === target) continue;
          const acts = life.statusOf(target) === PlayerStatus.Alive && interact.canAct(target);
          if (!acts || !freeSight(h, viewer, target)) continue;
          counts.sight++;
          if (interest.handleOf(viewer, target) === 0) {
            problems.push(
              `${label}, Tick ${tick}: ${target.uid} wirkt, ${viewer.uid} sieht ihn nicht`,
            );
          }
        }
      }
      // 2. Jedes Item an genau einem Ort, Summe gleich in_play.
      const places = new Map<string, string>();
      const put = (id: string, where: string): void => {
        const before = places.get(id);
        if (before !== undefined)
          problems.push(`${label}, Tick ${tick}: ${id} ${before} und ${where}`);
        places.set(id, where);
      };
      for (const player of players) {
        for (const item of player.comp.loot.items) put(item.itemId, `getragen von ${player.uid}`);
      }
      const bags = (loot as unknown as { bags: Map<number, { items: { itemId: string }[] }> }).bags;
      for (const [id, bag] of bags) for (const item of bag.items) put(item.itemId, `Tasche ${id}`);
      const open = (h.world.ledger as unknown as { open: QueueEntry[] }).open;
      const inPlay = [...ledger.inPlayIds(h.roundId)].sort();
      for (const entry of open) {
        if (entry.state === 'done') continue;
        // Offene Ausbuchung: voidItems nennt ihre Items, closeRound nimmt alle übrigen der Runde.
        const ids =
          entry.op.kind === 'voidItems'
            ? entry.op.itemIds
            : entry.op.kind === 'closeRound'
              ? inPlay
              : [];
        for (const id of ids) if (!places.has(id)) places.set(id, 'ausgebucht');
      }
      counts.items += places.size;
      const shard = [...places.keys()].sort();
      if (inPlay.join() !== shard.join()) {
        problems.push(
          `${label}, Tick ${tick}: Shard ${shard.length} Items, Ledger in_play ${inPlay.length}`,
        );
      }
      // 3. Kein Verschwinden mit frischer Wirkung.
      for (const player of players) {
        const was = inWorld.get(player) ?? true;
        const now = !player.detached;
        inWorld.set(player, now);
        if (!was || now || life.statusOf(player) !== PlayerStatus.Extracted) continue;
        counts.exits++;
        if (tick - interact.lastEffectTick(player) < delay) {
          problems.push(`${label}, Tick ${tick}: ${player.uid} verschwindet mit frischer Wirkung`);
        }
      }
      return problems;
    },
  };
}

describe('Invarianten des Crime-Loops (8.3)', () => {
  it('nehmen, ablegen, Tasche, K. o., Verhaftung, Extraction, Wiedereinstieg, Rundenende', async () => {
    const roundTicks = 12_000;
    const h = await harness(CONTENT, roundTicks);
    const life = h.system<LifecycleSystem>('lifecycle');
    const loot = h.system<LootSystem>('loot');
    const extraction = h.system('extraction');
    (extraction as unknown as { activate(ids: readonly number[]): void }).activate([1, 2, 3, 4]);
    const robberConn = h.join('robber', 'Räuber', { side: 'crew' });
    const copConn = h.join('cop', 'Polizist', { side: 'police' });
    const checker = invariantChecker(h);
    let phase = 'Beitritt';
    const plan = new Map<FakeConnection, Fields>();

    const step = (): void => {
      for (const conn of [robberConn, copConn]) {
        h.input(conn, { ...(plan.get(conn) ?? {}), tick: h.shard.currentTick + 1 });
      }
      h.clock.now += TICK_MS;
      h.shard.tick();
      const problems = checker.check(phase);
      if (problems.length > 0) throw new Error(problems.slice(0, 3).join('\n'));
      h.shard.pumpLedger();
    };
    const until = (cond: () => boolean, max: number, label: string): void => {
      for (let i = 0; i < max; i++) {
        if (cond()) return;
        step();
      }
      if (!cond()) throw new Error(`${phase}: ${label} nach ${max} Ticks nicht erreicht`);
    };
    const act = (conn: FakeConnection, kind: ActionKind, a = 0, b = 0): number => {
      const id = h.action(conn, { kind, a, b });
      const result = conn.sent.find(
        (m): m is ActionResultMessage => m.type === 'actionResult' && m.requestId === id,
      );
      return result?.code ?? -1;
    };

    until(
      () => robberConn.welcome() !== undefined && copConn.welcome() !== undefined,
      10,
      'Welcome',
    );
    // Erst ein paar Snapshots: Ziele, die der Client nicht kennt, kann er nicht benutzen.
    until(() => h.shard.currentTick >= 5, 10, 'erste Snapshots');
    const robber = h.player('robber');
    const cop = h.player('cop');
    const carried = (): number => robber.comp.loot.items.length;
    const contentsOf = (id: number): number[] | undefined => {
      const events = robberConn
        .events()
        .flatMap((message) => message.events)
        .filter((event) => event.type === EventType.Contents && event.object === id);
      const last = events[events.length - 1] as { items: number[] } | undefined;
      return last?.items;
    };

    /** Bricht ein Ziel auf und nimmt count Stücke, still stehend. */
    const rob = (index: number, count: number): void => {
      const def = target(index);
      const spot = standOf(def);
      place(robber, spot.x, spot.z);
      // Erst loslassen: Eine abgelehnte gehaltene Taste bleibt abgelehnt bis zur neuen Flanke.
      plan.set(robberConn, { yaw: yawTo(robber, def.position[0], def.position[2]) });
      step();
      step();
      plan.set(robberConn, {
        yaw: yawTo(robber, def.position[0], def.position[2]),
        buttons: Button.Interact,
        target: def.id,
      });
      until(() => contentsOf(def.id) !== undefined, 300, `Inhalt von Ziel ${index}`);
      plan.set(robberConn, { yaw: yawTo(robber, def.position[0], def.position[2]) });
      const start = carried();
      for (let slot = 0; carried() < start + count; slot++) {
        const before = carried();
        // Zeitbudget: höchstens 4 Take pro Sekunde, also kurz warten.
        until(() => act(robberConn, ActionKind.Take, def.id, slot % 12) === ACTION_OK, 200, 'Take');
        until(() => carried() > before, 200, 'Stück in der Hand');
      }
    };

    /** Respawn höchstens einmal pro Sekunde (Zeitbudget), bis die Figur wieder lebt. */
    const respawn = (max: number, label: string): void => {
      until(
        () => {
          if (life.statusOf(robber) === PlayerStatus.Alive) return true;
          if (h.shard.currentTick % 31 === 0) act(robberConn, ActionKind.Respawn);
          return false;
        },
        max,
        label,
      );
    };

    /** Polizist stellt die einzige Tasche sicher. */
    const seizeBag = (): void => {
      const bag = [...loot.bagObjects()][0];
      if (!bag) throw new Error(`${phase}: keine Tasche`);
      place(cop, bag.position.x + 1, bag.position.z);
      plan.set(copConn, {});
      step();
      step();
      plan.set(copConn, {
        yaw: yawTo(cop, bag.position.x, bag.position.z),
        buttons: Button.Interact,
        target: bag.id,
      });
      until(() => loot.bagOf(bag.id) === undefined, 400, 'Tasche sichergestellt');
      plan.set(copConn, {});
    };

    // Polizei abseits, ohne Sicht auf die Kasse: erst später gebraucht.
    place(cop, CENTER.x + 20, CENTER.z + 60);

    phase = 'nehmen';
    rob(0, 3);
    expect(carried()).toBe(3);

    phase = 'ablegen und Tasche';
    until(() => act(robberConn, ActionKind.DropLoot) === ACTION_OK, 200, 'DropLoot');
    expect(carried()).toBe(0);
    seizeBag();

    phase = 'K. o.';
    rob(1, 2);
    step();
    life.applyDamage(robber, 1000, cop);
    until(() => [...loot.bagObjects()].length > 0, 30, 'Tasche nach K. o.');
    expect(life.statusOf(robber)).toBe(PlayerStatus.Dead);
    seizeBag();
    plan.set(robberConn, {});
    respawn(ROUND.reentryTicks + 600, 'Respawn nach K. o.');

    phase = 'Verhaftung';
    rob(2, 2);
    place(cop, robber.state.x + 1.2, robber.state.z);
    plan.set(robberConn, { buttons: Button.Surrender });
    until(() => life.statusOf(robber) === PlayerStatus.Surrendered, 200, 'ergeben');
    const handle = h.handleOf(copConn, robber);
    expect(handle).not.toBe(0);
    plan.set(copConn, {
      yaw: yawTo(cop, robber.state.x, robber.state.z),
      buttons: Button.Interact,
      target: handle,
    });
    until(
      () => life.statusOf(robber) === PlayerStatus.Jailed,
      CUFF_HOLD_TICKS + 200,
      'in der Zelle',
    );
    plan.set(copConn, {});
    plan.set(robberConn, {});
    until(
      () => carried() === 0 && h.ledger!.inPlayIds(h.roundId).length === 0,
      60,
      'sichergestellt',
    );
    respawn(3000, 'Respawn nach der Zelle');

    phase = 'Extraction';
    place(cop, CENTER.x + 20, CENTER.z + 60);
    rob(3, 2);
    place(robber, CENTER.x, CENTER.z);
    until(() => act(robberConn, ActionKind.Extract, 1) === ACTION_OK, 200, 'Extract angenommen');
    until(() => life.statusOf(robber) === PlayerStatus.Extracted, 1400, 'extrahiert');
    expect(carried()).toBe(0);

    phase = 'Wiedereinstieg';
    respawn(ROUND.reentryTicks + 600, 'wieder in der Stadt');
    expect(robber.detached).toBe(false);

    phase = 'Rundenende';
    rob(4, 2);
    expect(carried()).toBe(2);
    until(() => h.shard.finished() !== null, roundTicks + 1200, 'Ende der Runde');
    expect(h.ledger!.inPlayIds(h.roundId)).toEqual([]);
    expect(checker.counts.sight).toBeGreaterThan(100);
    expect(checker.counts.items).toBeGreaterThan(100);
    expect(checker.counts.exits).toBe(1);
  });

  it('die Prüfung ist nicht leer: ein verschwundenes Stück fällt auf', async () => {
    const h = await harness();
    const conn = h.join('robber', 'Räuber', { side: 'crew' });
    h.ticks(3);
    const robber = h.player('robber');
    const def = target(0);
    const spot = standOf(def);
    place(robber, spot.x, spot.z);
    for (let i = 0; i < 120; i++) {
      h.input(conn, { buttons: Button.Interact, target: def.id, tick: h.shard.currentTick + 1 });
      h.ticks(1);
    }
    for (let i = 0; i < 120 && robber.comp.loot.items.length === 0; i++) {
      if (i % 10 === 0) h.action(conn, { kind: ActionKind.Take, a: def.id, b: 0 });
      h.input(conn, { tick: h.shard.currentTick + 1 });
      h.ticks(1);
    }
    expect(robber.comp.loot.items.length).toBe(1);
    const checker = invariantChecker(h);
    expect(checker.check('vorher')).toEqual([]);
    robber.comp.loot.items.pop();
    expect(checker.check('nachher').join()).toContain('Ledger in_play 1');
  });
});

// ---------------------------------------------------------------------------------------------
// Red-Team-Clients aus 8.2 gegen den Shard
// ---------------------------------------------------------------------------------------------

/** Ein FogClient direkt am Shard des Harness, mit frischem Ticket. */
function attach(h: Harness, client: FogClient, uid: string, side: 'crew' | 'police'): () => void {
  const link = connectDirect(h.shard, client);
  client.hello(issueTicket({ uid, name: uid, secret: SECRET, side, now: h.clock.now }));
  return () => link.drop();
}

/** Wartet, bis alle Konten eine Figur haben (enter ist gebucht, Welcome ist da). */
function settle(h: Harness, ...uids: string[]): void {
  for (let i = 0; i < 60 && !uids.every((uid) => h.shard.getPlayerByUid(uid)); i++) h.ticks(1);
  h.ticks(3);
}

/** Ein Tick mit einer Eingabe pro Client. */
function tickWith(h: Harness, inputs: [FogClient, () => Partial<Fields>][]): void {
  for (const [client, think] of inputs) if (client.welcome && !client.closed) client.input(think());
  h.ticks(1);
}

/** Zeichnet jede Buchung des MemoryLedgers auf. */
function recordBookings(h: Harness): { idem: string; op: ShardOp; outcome: ShardOutcome }[] {
  const ledger = h.ledger as MemoryLedger & {
    execSync(idem: string, op: ShardOp): ShardOutcome;
  };
  const log: { idem: string; op: ShardOp; outcome: ShardOutcome }[] = [];
  const exec = ledger.execSync.bind(ledger);
  ledger.execSync = (idem, op) => {
    const outcome = exec(idem, op);
    log.push({ idem, op, outcome });
    return outcome;
  };
  return log;
}

describe('Red-Team M4 (8.2)', () => {
  it('FakeEconomy: erfundene Aktionen sind Protokollfehler und buchen nichts, Wiederholungen wirken einmal', async () => {
    const h = await harness();
    const log = recordBookings(h);
    for (const frame of fakeEconomyFrames()) {
      const conn = h.join(`fake-${frame.name}`, 'Fake', { side: 'crew' });
      h.ticks(2);
      const before = log.length;
      h.shard.onMessage(conn, frame.bytes, true);
      h.ticks(2);
      expect(conn.kick()?.reason, frame.name).toBe(KickReason.ProtocolError);
      expect(
        log.slice(before).filter((entry) => entry.op.kind !== 'leave'),
        frame.name,
      ).toEqual([]);
    }
    // Dieselbe gültige Aktion zehnmal: eine Antwort, eine Tasche.
    const robber = new FogClient();
    attach(h, robber, 'dupe', 'crew');
    const bot = kioskFarmBot(5, target(0).id);
    for (let i = 0; i < 900 && h.player('dupe').comp.loot.items.length < 2; i++) {
      tickWith(h, [[robber, () => bot.think(robber)]]);
    }
    expect(h.player('dupe').comp.loot.items.length).toBeGreaterThanOrEqual(1);
    const loot = h.system<LootSystem>('loot');
    for (let i = 0; i < 160; i++) tickWith(h, [[robber, () => ({})]]);
    const id = repeatAction(robber, { kind: ActionKind.DropLoot }, 10);
    tickWith(h, [[robber, () => ({})]]);
    expect(robber.actionResults.filter((result) => result.requestId === id).length).toBe(1);
    expect([...loot.bagObjects()].length).toBe(1);
  });

  it('LootVacuum: aus der Ferne und im Laufen nichts, aus der Nähe höchstens ein Stück pro takeTicks', async () => {
    const h = await harness();
    const opener = new FogClient();
    attach(h, opener, 'opener', 'crew');
    h.ticks(3);
    const def = target(0);
    // Ein ehrlicher Räuber öffnet das Ziel und nimmt nichts.
    for (let i = 0; i < 200 && opener.contents.get(def.id) === undefined; i++) {
      if (i === 5) place(h.player('opener'), standOf(def).x, standOf(def).z);
      tickWith(h, [[opener, () => (i > 8 ? { buttons: Button.Interact, target: def.id } : {})]]);
    }
    expect(opener.contents.get(def.id)?.filter((item) => item !== 0).length).toBeGreaterThan(4);

    const far = new FogClient();
    attach(h, far, 'vacuum-far', 'crew');
    const runner = new FogClient();
    attach(h, runner, 'vacuum-run', 'crew');
    settle(h, 'vacuum-far', 'vacuum-run');
    place(h.player('vacuum-far'), def.position[0] + 10, def.position[2]);
    place(h.player('vacuum-run'), standOf(def).x, standOf(def).z);
    const farVacuum = new LootVacuum(far, 8);
    const runVacuum = new LootVacuum(runner, 8, true);
    for (let i = 0; i < 300; i++) {
      tickWith(h, [
        [far, () => farVacuum.think()],
        [runner, () => runVacuum.think()],
      ]);
    }
    // Wer so spammt, fliegt womöglich hinaus (Verstöße). Beute hat er so oder so keine.
    expect(farVacuum.accepted()).toBe(0);
    expect(h.shard.getPlayerByUid('vacuum-far')?.comp.loot.items ?? []).toHaveLength(0);
    expect(h.shard.getPlayerByUid('vacuum-run')?.comp.loot.items ?? []).toHaveLength(0);

    const near = new FogClient();
    attach(h, near, 'vacuum-near', 'crew');
    settle(h, 'vacuum-near');
    const nearPlayer = h.player('vacuum-near');
    place(nearPlayer, standOf(def).x, standOf(def).z);
    // Ein Take in jedem Tick: 30 pro Sekunde, das Zeitbudget erlaubt 4.
    const nearVacuum = new LootVacuum(near, 1, false, [def.id]);
    const log = recordBookings(h);
    const ticks = 150;
    for (let i = 0; i < ticks; i++) tickWith(h, [[near, () => nearVacuum.think()]]);
    // Kiosk-Stücke wiegen 0,5 kg: takeTicks = 17. Mehr als ticks/17 + 1 wäre Tempo-Ertrag.
    const minted = log.filter((entry) => entry.op.kind === 'mintLoot').length;
    expect(nearVacuum.accepted()).toBeGreaterThan(0);
    expect(minted).toBeLessThanOrEqual(Math.floor(ticks / 17) + 1);
    expect(nearPlayer.comp.loot.items.length).toBeLessThanOrEqual(minted);
    // 30 Takes pro Sekunde bei einem Budget von 4: Der Server verwirft und wirft den Sauger
    // wegen der Verstöße hinaus. Was er schon trug, verfällt mit ihm (Invariante oben).
    expect(h.telemetry.violations('rate_limit').length).toBeGreaterThan(0);
    expect(near.kicked?.reason).toBe(KickReason.Violation);
  });

  it('HeatOracle: Die Stufe springt nie schneller als die Prüfung, ob beobachtet oder nicht', async () => {
    const h = await harness();
    const robber = new FogClient();
    const oracle = new HeatOracle(robber);
    attach(h, robber, 'oracle', 'crew');
    const copClient = new FogClient();
    attach(h, copClient, 'watcher', 'police');
    const bot = kioskFarmBot(9, target(0).id);
    h.ticks(3);
    const cop = h.player('watcher');
    // Beobachtung an und aus im Wechsel von 2 s, über 3000 Ticks.
    for (let i = 0; i < 3000; i++) {
      const watching = Math.floor(i / 60) % 2 === 0;
      const p = h.player('oracle');
      if (watching) place(cop, p.state.x + 6, p.state.z + 6);
      else place(cop, CENTER.x + 20, CENTER.z + 70);
      tickWith(h, [
        [robber, () => bot.think(robber)],
        [copClient, () => ({ yaw: yawTo(cop, p.state.x, p.state.z) })],
      ]);
    }
    const changes = oracle.changes();
    // Die Stufe stieg (Delikt, Alarm) und änderte sich nur in Abständen der Prüfung (450..750).
    expect(Math.max(...oracle.heat.map((entry) => entry.heat))).toBeGreaterThan(0);
    const later = changes.filter((tick) => tick > changes[0]! + 1);
    for (let i = 1; i < later.length; i++) {
      expect(
        later[i]! - later[i - 1]!,
        `Änderungen bei ${later.join(', ')}`,
      ).toBeGreaterThanOrEqual(
        h.world.limits.heat.checkTicks - h.world.limits.heat.checkJitterTicks,
      );
    }
  });

  it('DispatchSpy: Nicht Zugeteilte bekommen kein Byte über Alarm-Ort und Punkte', async () => {
    const h = await harness();
    const robber = new FogClient();
    attach(h, robber, 'dispatch-robber', 'crew');
    const assigned = [new DispatchSpy(), new DispatchSpy()];
    const outsider = new DispatchSpy();
    const crewSpy = new DispatchSpy();
    assigned.forEach((spy, i) => attach(h, spy, `assigned-${i}`, 'police'));
    attach(h, outsider, 'outsider', 'police');
    attach(h, crewSpy, 'crew-spy', 'crew');
    settle(h, 'dispatch-robber', 'assigned-0', 'assigned-1', 'outsider', 'crew-spy');
    place(h.player('assigned-0'), CENTER.x + 30, CENTER.z);
    place(h.player('assigned-1'), CENTER.x, CENTER.z + 30);
    place(h.player('outsider'), CENTER.x + 150, CENTER.z + 150);
    place(h.player('crew-spy'), CENTER.x - 5, CENTER.z - 5);
    const def = target(0);
    const spot = standOf(def);
    place(h.player('dispatch-robber'), spot.x, spot.z);
    for (let i = 0; i < 400; i++) {
      // Alle senden Eingaben, sonst wirft der Server sie nach inputTimeoutTicks hinaus.
      tickWith(h, [
        [robber, () => (i > 3 ? { buttons: Button.Interact, target: def.id } : {})],
        ...[...assigned, outsider, crewSpy].map(
          (spy) => [spy, () => ({})] as [FogClient, () => Fields],
        ),
      ]);
    }
    expect(robber.contents.get(def.id), 'Ziel aufgebrochen').toBeDefined();
    const alarm = { x: def.position[0], z: def.position[2] };
    // Gegenprobe: Zugeteilte bekommen das Lagebild, die Suche findet es in ihren Bytes.
    expect(assigned.some((spy) => spy.incidents.length > 0)).toBe(true);
    expect(assigned.some((spy) => spy.find(alarm) > 0)).toBe(true);
    for (const spy of [outsider, crewSpy]) {
      expect(spy.incidents).toEqual([]);
      expect(spy.find(alarm)).toBe(0);
      // Punkte kommen nur an Räuber mit Beute.
      expect(spy.find(CENTER)).toBe(0);
    }
  });

  it('ExtractProber: ohne Beute sechsmal InvalidState, außerhalb der Zone sechsmal Denied', async () => {
    const h = await harness();
    const client = new FogClient();
    attach(h, client, 'prober', 'crew');
    h.ticks(3);
    const player = h.player('prober');
    place(player, CENTER.x + 9, CENTER.z);
    const empty = new ExtractProber(client);
    for (let i = 0; i < 6 * 31; i++) {
      if (i % 31 === 0) empty.next();
      tickWith(h, [[client, () => ({})]]);
    }
    expect(empty.codes()).toEqual(Array(6).fill(ActionError.InvalidState));
    expect(client.self.extract.points).toEqual([]);
    // Mit Beute außerhalb jeder Zone: alle sechs gleich, aktive verraten sich nicht.
    const bot = kioskFarmBot(3, target(0).id);
    for (let i = 0; i < 600 && player.comp.loot.items.length === 0; i++) {
      tickWith(h, [[client, () => bot.think(client)]]);
    }
    expect(player.comp.loot.items.length).toBeGreaterThan(0);
    expect(client.self.extract.points.length).toBe(4);
    place(player, CENTER.x + 9, CENTER.z);
    const loaded = new ExtractProber(client);
    for (let i = 0; i < 6 * 31; i++) {
      if (i % 31 === 0) loaded.next();
      tickWith(h, [[client, () => ({})]]);
    }
    expect(loaded.codes()).toEqual(Array(6).fill(ActionError.Denied));
  });

  it('DupeDisconnector: Trennen mitten in Buchungen verdoppelt und verliert kein Stück', async () => {
    const h = await harness();
    const client = new FogClient();
    const dupe = new DupeDisconnector(
      client,
      h.shard,
      () =>
        issueTicket({ uid: 'dupe', name: 'dupe', secret: SECRET, side: 'crew', now: h.clock.now }),
      [
        { dropAt: 150, backAfter: 3 },
        { dropAt: 260, backAfter: 40 },
        { dropAt: 400, backAfter: 1 },
        { dropAt: 900, backAfter: 200 },
        { dropAt: 1500, backAfter: 2000 },
      ],
      11,
    );
    dupe.connect();
    const checker = invariantChecker(h);
    for (let i = 0; i < 4000; i++) {
      dupe.step(h.shard.currentTick);
      h.clock.now += TICK_MS;
      h.shard.tick();
      const problems = checker.check('Dupe');
      if (problems.length > 0) throw new Error(problems.join('\n'));
      h.shard.pumpLedger();
    }
    expect(dupe.drops).toBe(5);
    expect(checker.counts.items).toBeGreaterThan(0);
  });

  it('BountyFarmPair: Dasselbe Paar bekommt am selben Tag ab der dritten Verhaftung keine Prämie', async () => {
    // Tankstellen (Heat 2): Nach dem Ergeben zählt die Prämie sofort, ohne 20 s Sichtkontakt.
    const gas: LoopServerLevelDef = {
      ...CONTENT,
      crimeTargets: CONTENT.crimeTargets.map((def, index) =>
        index < 4 ? { ...def, type: CrimeTargetType.GasStation } : def,
      ),
      crimeTypes: {
        ...CONTENT.crimeTypes,
        [CrimeTargetType.GasStation]: {
          ...CONTENT.crimeTypes[CrimeTargetType.GasStation],
          breakTicks: 30,
          restockTicks: 300,
        },
      },
    };
    const h = await harness(gas);
    const pair = new BountyFarmPair(
      21,
      [0, 1, 2, 3].map((index) => target(index, gas).id),
    );
    const robber = new FogClient();
    const cop = new FogClient({ keepEvents: true });
    attach(h, robber, 'farm-robber', 'crew');
    attach(h, cop, 'farm-cop', 'police');
    h.ticks(3);
    const payouts = (): PayoutEvent[] =>
      cop.events
        .map((entry) => entry.event)
        .filter((event): event is PayoutEvent => event.type === EventType.Payout);
    for (let i = 0; i < 8000 && payouts().length < 3; i++) {
      const r = h.player('farm-robber');
      const c = h.player('farm-cop');
      // Der Polizist wartet immer 8 m neben "seinem" Räuber.
      if (
        i % 30 === 0 &&
        h.system<LifecycleSystem>('lifecycle').statusOf(r) === PlayerStatus.Alive
      ) {
        place(c, r.state.x + 8, r.state.z);
      }
      tickWith(h, [
        [robber, () => pair.robber.think(robber)],
        [cop, () => pair.cop.think(cop)],
      ]);
    }
    const cash = payouts().map((event) => event.cash);
    expect(cash.length, JSON.stringify(pair.robber.stats)).toBeGreaterThanOrEqual(3);
    expect(cash[0]).toBeGreaterThan(0);
    expect(cash[2]).toBe(0);
  });

  it('KioskFarmBot: dasselbe Ziel bringt pro Wiederholung weniger, bis 20 %', async () => {
    const h = await harness();
    const log = recordBookings(h);
    const client = new FogClient();
    attach(h, client, 'farmer', 'crew');
    const def = target(0);
    const bot: CrimeBot = kioskFarmBot(17, def.id);
    const factors = (): number[] =>
      log
        .filter((entry) => entry.op.kind === 'openCrime' && entry.outcome.ok)
        .map((entry) =>
          entry.outcome.ok && entry.outcome.data.kind === 'openCrime'
            ? entry.outcome.data.factorPct
            : -1,
        );
    for (let i = 0; i < 9000 && factors().length < 6; i++)
      tickWith(h, [[client, () => bot.think(client)]]);
    expect(factors()).toEqual([100, 84, 68, 52, 36, 20]);
  });
});
