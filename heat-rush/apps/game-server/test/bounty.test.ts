/**
 * Prämien und Gehalt (docs/design/M4.md 4.10, Abschnitt 7 "Belagerung", "Prämie", "Gehalt"):
 * Anspruch nur mit Zuteilung und Heat ≥ 1, nach Ergeben nur mit Sichtkontakt oder Heat ≥ 2,
 * Belagerung, Paar-Grenze der Datenbank, K. o., Taschen, aktive Minuten.
 *
 * Zuteilung, Heat, Sichtkontakt und die Lage der Extraction-Punkte kommen aus anderen Systemen
 * (dispatch, heat, interest, extraction). Hier legt der Test sie fest, damit nur bounty geprüft
 * wird. Gebucht wird echt im MemoryLedger des Harness.
 */
import { bountyCash, rankForSeize, repForValue, ECONOMY, type ShardOp } from '@heatrush/ledger';
import {
  EventType,
  LootLostReason,
  PayoutReason,
  type LootLostEvent,
  type PayoutEvent,
} from '@heatrush/protocol';
import { afterEach, describe, expect, it, vi, type MockInstance } from 'vitest';
import type {
  DispatchApi,
  ExtractionApi,
  HeatApi,
  InterestSystem,
  LootApi,
} from '../src/systems/api';
import type { BagSeizeInfo, BountySystem } from '../src/systems/bounty';
import type { RoundSystem } from '../src/systems/round';
import type { StreetSystem, VehicleSeizeInfo } from '../src/systems/streetcrime';
import type { Player } from '../src/world/player';
import type { Vehicle } from '../src/world/vehicle';
import { createHarness, type FakeConnection, type Harness } from './helpers';

function eventsOf<T extends { type: number }>(conn: FakeConnection, type: T['type']): T[] {
  return conn
    .events()
    .flatMap((message) => message.events)
    .filter((event): event is never => event.type === type) as T[];
}

type SeizeOp = Extract<ShardOp, { kind: 'seize' }>;

interface Rig {
  h: Harness;
  copConn: FakeConnection;
  robConn: FakeConnection;
  /** Verbindungen der zusätzlichen Polizisten aus rig(extra), nach Konto. */
  extraConns: Map<string, FakeConnection>;
  cop: Player;
  robber: Player;
  bounty: BountySystem;
  /** Heat pro Figur (Shard-ID). */
  heat: Map<number, number>;
  /** Zuteilungen als `${cop.id}:${robber.id}`. */
  assigned: Set<string>;
  /** Figuren mit Einsatz (incidentOf ≠ 0). */
  onDuty: Set<number>;
  /** Sichtkontakt als `${viewer.id}:${target.id}`. */
  los: Set<string>;
  /** Steht der Abfragepunkt nahe einem der 6 Extraction-Punkte? */
  nearPoint: { value: boolean };
  submit: MockInstance;
  seizeOps(): SeizeOp[];
  /** Ticks mit Eingaben aller Verbindungen (sonst greift die Zeitüberschreitung). */
  run(count: number, perTick?: (i: number) => void): void;
  /** Gebuchte Beute im Ledger für den Räuber, getragen wie loot sie hält. */
  giveLoot(player: Player, values: number[]): Promise<string[]>;
  accountOf(player: Player): number;
}

let serial = 0;

async function rig(extra: string[] = []): Promise<Rig> {
  const h = await createHarness();
  const copConn = h.join('olga', 'Olga', { side: 'police' });
  const robConn = h.join('rudi', 'Rudi');
  const extraConns = new Map(extra.map((uid) => [uid, h.join(uid, uid, { side: 'police' })]));
  const conns = [copConn, robConn, ...extraConns.values()];
  const cop = h.playerOf(copConn);
  const robber = h.playerOf(robConn);
  const heat = new Map<number, number>();
  const assigned = new Set<string>();
  const onDuty = new Set<number>();
  const los = new Set<string>();
  const nearPoint = { value: false };
  vi.spyOn(h.system<HeatApi>('heat'), 'heatOf').mockImplementation((p) => heat.get(p.id) ?? 0);
  const dispatch = h.system<DispatchApi>('dispatch');
  vi.spyOn(dispatch, 'isAssigned').mockImplementation((c, s) => assigned.has(`${c.id}:${s.id}`));
  vi.spyOn(dispatch, 'incidentOf').mockImplementation((p) => (onDuty.has(p.id) ? 1 : 0));
  vi.spyOn(h.system<ExtractionApi>('extraction'), 'near').mockImplementation(() => nearPoint.value);
  vi.spyOn(h.system<InterestSystem>('interest'), 'hasLos').mockImplementation((a, b) =>
    los.has(`${a.id}:${b.id}`),
  );
  const submit = vi.spyOn(h.world.ledger, 'submit');
  const round = h.system<RoundSystem>('round');
  const accountOf = (player: Player): number => round.accountOf(player)!;
  return {
    h,
    copConn,
    robConn,
    extraConns,
    cop,
    robber,
    bounty: h.system<BountySystem>('bounty'),
    heat,
    assigned,
    onDuty,
    los,
    nearPoint,
    submit,
    seizeOps: () =>
      submit.mock.calls
        .map((call) => call[1] as ShardOp)
        .filter((op): op is SeizeOp => op.kind === 'seize'),
    run(count, perTick) {
      h.ticks(count, (i) => {
        for (const conn of conns) if (!conn.closed) h.input(conn);
        perTick?.(i);
      });
    },
    async giveLoot(player, values) {
      const ledger = h.ledger!;
      const crime = ledger.execSync(`test:${++serial}`, {
        kind: 'openCrime',
        roundId: h.roundId,
        accountId: accountOf(player),
        targetKey: `kiosk-${serial}`,
        crime: 1,
        tick: h.world.tick,
        reported: true,
        useCharge: false,
      });
      if (!crime.ok || crime.data.kind !== 'openCrime') throw new Error('openCrime');
      const ids: string[] = [];
      for (const value of values) {
        const minted = ledger.execSync(`test:${++serial}`, {
          kind: 'mintLoot',
          roundId: h.roundId,
          crimeEventId: crime.data.crimeEventId,
          itemType: 1,
          category: 1,
          baseValue: value,
        });
        if (!minted.ok || minted.data.kind !== 'mintLoot') throw new Error('mintLoot');
        ids.push(minted.data.itemId);
      }
      // So hält loot gebuchte Beute (CarriedItem mit Item-ID aus der Datenbank).
      const loot = player.comp.loot;
      loot.items = ids.map((itemId, i) => ({
        itemId,
        item: 1,
        value: values[i]!,
        weight: 5,
        volume: 5,
        reported: true,
      }));
      loot.value = values.reduce((sum, value) => sum + value, 0);
      await Promise.resolve();
      return ids;
    },
    accountOf,
  };
}

describe('Prämie bei Verhaftung (docs/design/M4.md 4.10)', () => {
  let r: Rig | undefined;
  afterEach(() => {
    r?.h.dispose();
    r = undefined;
    vi.restoreAllMocks();
  });

  it('bucht mit Anspruch seize mit Prämie: Payout an den Polizisten, LootLost an den Räuber', async () => {
    r = await rig();
    const { h, cop, robber } = r;
    r.heat.set(robber.id, 2);
    r.assigned.add(`${cop.id}:${robber.id}`);
    const ids = await r.giveLoot(robber, [1000]);
    const removeAll = vi.spyOn(h.system<LootApi>('loot'), 'removeAll');
    r.bounty.onArrest(cop, robber, 'arrest');
    expect(r.seizeOps()).toEqual([
      {
        kind: 'seize',
        roundId: h.roundId,
        copId: r.accountOf(cop),
        suspectId: r.accountOf(robber),
        itemIds: ids,
        bounty: 'arrest',
        heat: 2,
        eligible: true,
        afterPoliceKo: false,
      },
    ]);
    // Erst nach dem Commit: keine Meldung im selben Tick.
    r.run(1);
    expect(eventsOf<PayoutEvent>(r.copConn, EventType.Payout)).toEqual([]);
    r.run(1);
    expect(eventsOf<PayoutEvent>(r.copConn, EventType.Payout)).toEqual([
      {
        type: EventType.Payout,
        reason: PayoutReason.Arrest,
        cash: bountyCash('arrest', 2, 1000, false),
        rep: ECONOMY.arrestRep + repForValue(1000),
        rank: rankForSeize(2, 1000),
        flags: 0,
      },
    ]);
    expect(eventsOf<LootLostEvent>(r.robConn, EventType.LootLost)).toEqual([
      { type: EventType.LootLost, reason: LootLostReason.Arrested, items: 1, value: 1000 },
    ]);
    // Nur der Empfänger erfährt den Betrag.
    expect(eventsOf<PayoutEvent>(r.robConn, EventType.Payout)).toEqual([]);
    expect(removeAll).toHaveBeenCalledWith(robber);
    expect(h.ledger!.inPlayIds(h.roundId)).toEqual([]);
    expect(await h.ledger!.balance(r.accountOf(cop))).toBe(800);
    const row = h.telemetry.events.find((e) => e.type === 'payout');
    expect(row).toMatchObject({
      cop: 'olga',
      suspect: 'rudi',
      kind: 'arrest',
      heat: 2,
      eligible: true,
    });
  });

  it('bucht ohne Zuteilung trotzdem (Beute wird sichergestellt), mit Betrag 0 und flags 2', async () => {
    r = await rig();
    const { h, cop, robber } = r;
    r.heat.set(robber.id, 3);
    await r.giveLoot(robber, [500, 700]);
    r.bounty.onArrest(cop, robber, 'arrest');
    expect(r.seizeOps()[0]).toMatchObject({ eligible: false, heat: 3 });
    r.run(2);
    expect(eventsOf<PayoutEvent>(r.copConn, EventType.Payout)).toEqual([
      { type: EventType.Payout, reason: PayoutReason.Arrest, cash: 0, rep: 0, rank: 0, flags: 2 },
    ]);
    expect(eventsOf<LootLostEvent>(r.robConn, EventType.LootLost)[0]).toMatchObject({
      items: 2,
      value: 1200,
    });
    expect(h.ledger!.inPlayIds(h.roundId)).toEqual([]);
    expect(await h.ledger!.balance(r.accountOf(cop))).toBe(0);
  });

  it('bucht ohne Anspruch und ohne Beute gar nichts, auch nicht bei Heat 0', async () => {
    r = await rig();
    const { cop, robber } = r;
    r.heat.set(robber.id, 2);
    r.bounty.onArrest(cop, robber, 'arrest');
    r.heat.set(robber.id, 0);
    r.assigned.add(`${cop.id}:${robber.id}`);
    r.bounty.onArrest(cop, robber, 'arrest');
    expect(r.seizeOps()).toEqual([]);
  });

  it('verlangt nach Ergeben 600 Ticks Sichtkontakt des Paars oder Heat ≥ 2', async () => {
    r = await rig();
    const { cop, robber, bounty } = r;
    r.assigned.add(`${cop.id}:${robber.id}`);
    r.los.add(`${cop.id}:${robber.id}`);
    r.heat.set(robber.id, 2);
    bounty.onArrest(cop, robber, 'surrender');
    expect(r.seizeOps()).toHaveLength(1);
    expect(r.seizeOps()[0]?.eligible).toBe(true);

    // Abgesprochene Verhaftung: Heat 1, sofort ergeben. Ohne Sichtkontakt keine Prämie.
    r.heat.set(robber.id, 1);
    bounty.onArrest(cop, robber, 'surrender');
    expect(r.seizeOps()).toHaveLength(1);
    r.run(540);
    expect(bounty.sightTicks(cop, robber)).toBeLessThan(600);
    bounty.onArrest(cop, robber, 'surrender');
    expect(r.seizeOps()).toHaveLength(1);
    r.run(66);
    expect(bounty.sightTicks(cop, robber)).toBeGreaterThanOrEqual(600);
    bounty.onArrest(cop, robber, 'surrender');
    expect(r.seizeOps()).toHaveLength(2);
    expect(r.seizeOps()[1]).toMatchObject({ eligible: true, heat: 1, bounty: 'arrest' });
  });

  it('gibt die Prämie bei der Verhaftung durch den Server dem nächsten zugeteilten Polizisten mit Sicht', async () => {
    r = await rig(['paul', 'quinn']);
    const { h, robber } = r;
    const near = r.cop;
    const far = h.player('paul');
    const stranger = h.player('quinn');
    const place = (p: Player, x: number): void => {
      p.state = { x, y: 0.05, z: -40, vx: 0, vy: 0, vz: 0, flags: 0 };
    };
    place(robber, -40);
    place(stranger, -39);
    place(near, -37);
    place(far, -20);
    r.heat.set(robber.id, 2);
    for (const cop of [near, far]) {
      r.assigned.add(`${cop.id}:${robber.id}`);
      r.los.add(`${cop.id}:${robber.id}`);
    }
    // quinn steht am nächsten, ist aber nicht zugeteilt.
    r.los.add(`${stranger.id}:${robber.id}`);
    r.bounty.onArrest(undefined, robber, 'surrender');
    expect(r.seizeOps()).toEqual([
      expect.objectContaining({ copId: r.accountOf(near), eligible: true }),
    ]);
    // Ohne Sichtkontakt zählt der Nähere nicht.
    r.los.delete(`${near.id}:${robber.id}`);
    r.bounty.onArrest(undefined, robber, 'surrender');
    expect(r.seizeOps()[1]).toMatchObject({ copId: r.accountOf(far), eligible: true });
  });

  it('zahlt bei der Verhaftung nach Verbindungsabbruch (Kapitel 9) keine Prämie', async () => {
    r = await rig();
    const { cop, robber } = r;
    r.heat.set(robber.id, 3);
    r.assigned.add(`${cop.id}:${robber.id}`);
    await r.giveLoot(robber, [400]);
    r.bounty.onArrest(cop, robber, 'auto');
    expect(r.seizeOps()).toEqual([
      expect.objectContaining({ copId: null, eligible: false, itemIds: expect.any(Array) }),
    ]);
    r.run(2);
    expect(eventsOf<PayoutEvent>(r.copConn, EventType.Payout)).toEqual([]);
  });

  it('begrenzt Prämien desselben Paars in 24 Stunden: 100 %, 50 %, dann 0', async () => {
    r = await rig();
    const { cop, robber } = r;
    r.heat.set(robber.id, 2);
    r.assigned.add(`${cop.id}:${robber.id}`);
    for (let i = 0; i < 3; i++) {
      r.bounty.onArrest(cop, robber, 'arrest');
      r.run(2);
    }
    const payouts = eventsOf<PayoutEvent>(r.copConn, EventType.Payout);
    expect(payouts.map((p) => [p.cash, p.flags])).toEqual([
      [600, 0],
      [300, 1],
      [0, 3],
    ]);
  });

  it('übernimmt bei einem Konflikt den Stand der Datenbank: Die Beute ist weg', async () => {
    r = await rig();
    const { h, cop, robber } = r;
    r.heat.set(robber.id, 2);
    r.assigned.add(`${cop.id}:${robber.id}`);
    const ids = await r.giveLoot(robber, [900]);
    // Ein anderer Ausgang war schneller (z. B. Verfall): Das Item ist nicht mehr im Umlauf.
    h.ledger!.execSync('test:void', {
      kind: 'voidItems',
      roundId: h.roundId,
      itemIds: ids,
      reason: 'other',
    });
    const loot = h.system<LootApi>('loot');
    const removeAll = vi.spyOn(loot, 'removeAll');
    const unlock = vi.spyOn(loot, 'unlock');
    r.bounty.onArrest(cop, robber, 'arrest');
    r.run(2);
    expect(removeAll).toHaveBeenCalledWith(robber);
    expect(unlock).not.toHaveBeenCalled();
    expect(eventsOf<PayoutEvent>(r.copConn, EventType.Payout)).toEqual([]);
    expect(h.telemetry.count('ledger_conflict')).toBe(1);
  });
});

describe('K. o. und Taschen (docs/design/M4.md 4.10, Abschnitt 7 "Prämie")', () => {
  let r: Rig | undefined;
  afterEach(() => {
    r?.h.dispose();
    r = undefined;
    vi.restoreAllMocks();
  });

  it('zahlt für einen K. o. durch einen zugeteilten Polizisten die halbe Grundprämie', async () => {
    r = await rig();
    const { cop, robber } = r;
    r.heat.set(robber.id, 3);
    r.bounty.onPoliceKo(cop, robber);
    expect(r.seizeOps()).toEqual([]);
    r.assigned.add(`${cop.id}:${robber.id}`);
    r.bounty.onPoliceKo(cop, robber);
    r.bounty.onPoliceKo(robber, cop);
    expect(r.seizeOps()).toEqual([
      expect.objectContaining({ bounty: 'kill', itemIds: [], heat: 3, eligible: true }),
    ]);
    r.run(2);
    expect(eventsOf<PayoutEvent>(r.copConn, EventType.Payout)).toEqual([
      {
        type: EventType.Payout,
        reason: PayoutReason.Knockout,
        cash: bountyCash('kill', 3, 0, false),
        rep: 0,
        rank: rankForSeize(3, 0),
        flags: 0,
      },
    ]);
    expect(bountyCash('kill', 3, 0, false)).toBe(450);
    expect(eventsOf<LootLostEvent>(r.robConn, EventType.LootLost)).toEqual([]);
  });

  function bag(id: number) {
    return { kind: 'bag', id, position: { x: -40, y: 0, z: -40 }, tier: 1 } as const;
  }

  it('bucht die Sicherstellung einer Tasche, mit Prämie nur für Zugeteilte', async () => {
    r = await rig();
    const { h, cop, robber } = r;
    r.heat.set(robber.id, 2);
    const ids = await r.giveLoot(robber, [1000]);
    robber.comp.loot.items = [];
    const info: BagSeizeInfo = {
      itemIds: ids,
      value: 1000,
      ownerUid: robber.uid,
      ownerAccount: r.accountOf(robber),
      heat: 2,
      afterPoliceKo: false,
    };
    const finish = vi.fn();
    Object.assign(h.system<LootApi>('loot'), { bagSeizeInfo: () => info, finishBagSeize: finish });
    // Eine abgelegte Tasche ohne Einsatz bringt 0 (Räuber füttert Polizisten mit Beute).
    r.bounty.onBagSeized(cop, bag(0xf801));
    expect(r.seizeOps()[0]).toMatchObject({ bounty: 'bag', eligible: false, itemIds: ids });
    r.run(2);
    expect(finish).toHaveBeenCalledWith(0xf801, true);
    expect(eventsOf<PayoutEvent>(r.copConn, EventType.Payout)).toEqual([
      { type: EventType.Payout, reason: PayoutReason.Seizure, cash: 0, rep: 0, rank: 0, flags: 2 },
    ]);
    expect(h.ledger!.inPlayIds(h.roundId)).toEqual([]);
  });

  it('zahlt für eine zugeteilte Sicherstellung 20 %, nach einem K. o. durch die Polizei 10 %', async () => {
    r = await rig();
    const { h, cop, robber } = r;
    r.heat.set(robber.id, 2);
    r.assigned.add(`${cop.id}:${robber.id}`);
    const loot = h.system<LootApi>('loot');
    const finish = vi.fn();
    let info: BagSeizeInfo | undefined;
    Object.assign(loot, { bagSeizeInfo: () => info, finishBagSeize: finish });
    for (const afterPoliceKo of [false, true]) {
      const ids = await r.giveLoot(robber, [1000]);
      robber.comp.loot.items = [];
      info = {
        itemIds: ids,
        value: 1000,
        ownerUid: robber.uid,
        ownerAccount: r.accountOf(robber),
        heat: 2,
        afterPoliceKo,
      };
      r.bounty.onBagSeized(cop, bag(0xf802));
      r.run(2);
    }
    const cash = eventsOf<PayoutEvent>(r.copConn, EventType.Payout).map((p) => p.cash);
    // Zweite Belohnung desselben Paars: Paar-Grenze 50 %.
    expect(cash).toEqual([
      bountyCash('bag', 2, 1000, false),
      Math.floor(bountyCash('bag', 2, 1000, true) / 2),
    ]);
    expect(bountyCash('bag', 2, 1000, false)).toBe(200);
    expect(bountyCash('bag', 2, 1000, true)).toBe(100);
  });

  it('bucht ohne die Taschen-Schnittstelle von loot nichts und meldet das einmal', async () => {
    r = await rig();
    const { h, cop } = r;
    // loot (M4-E) bietet die Schnittstelle inzwischen an. Den Fall ohne sie stellt der Test
    // selbst her: bounty prüft bei jedem Aufruf, ob beide Methoden Funktionen sind.
    const loot = h.system<LootApi>('loot');
    Object.assign(loot, { bagSeizeInfo: undefined, finishBagSeize: undefined });
    r.bounty.onBagSeized(cop, bag(0xf803));
    r.bounty.onBagSeized(cop, bag(0xf804));
    expect(r.seizeOps()).toEqual([]);
    const warnings = h.telemetry.events.filter(
      (e) => e.type === 'ledger_conflict' && e.detail === 'loot_without_bag_seizure',
    );
    expect(warnings).toHaveLength(1);
  });
});

describe('Diebesgut auf Rädern (docs/design/M5.md 4.6, 4.10, Abschnitt 7 "Wertübertragung")', () => {
  let r: Rig | undefined;
  afterEach(() => {
    r?.h.dispose();
    r = undefined;
    vi.restoreAllMocks();
  });

  /** Fahrzeug-Item im Ledger (Kategorie vehicle, Modell 2). Die Delikt-Art zählt hier nicht. */
  function mintVehicle(rig: Rig, owner: Player, value = 3000): string {
    const ledger = rig.h.ledger!;
    const crime = ledger.execSync(`car:${++serial}`, {
      kind: 'openCrime',
      roundId: rig.h.roundId,
      accountId: rig.accountOf(owner),
      targetKey: `car-${serial}`,
      crime: 1,
      tick: rig.h.world.tick,
      reported: true,
      useCharge: false,
    });
    if (!crime.ok || crime.data.kind !== 'openCrime') throw new Error('openCrime');
    const minted = ledger.execSync(`car:${++serial}`, {
      kind: 'mintLoot',
      roundId: rig.h.roundId,
      crimeEventId: crime.data.crimeEventId,
      itemType: 0x102,
      category: 6,
      baseValue: value,
    });
    if (!minted.ok || minted.data.kind !== 'mintLoot') throw new Error('mintLoot');
    return minted.data.itemId;
  }

  /** street liefert das Diebesgut, wie claimForSeize es täte (gesperrt bis finishSeize). */
  function stubStreet(rig: Rig, info: () => VehicleSeizeInfo | undefined) {
    const finish = vi.fn();
    const street = rig.h.system<StreetSystem>('street');
    vi.spyOn(street, 'claimForSeize').mockImplementation(() => info());
    vi.spyOn(street, 'finishSeize').mockImplementation(finish);
    return finish;
  }

  const CAR = { id: 77 } as unknown as Vehicle;

  function seizeInfo(rig: Rig, owner: Player, itemId: string, heat = 2): VehicleSeizeInfo {
    return {
      itemId,
      ownerUid: owner.uid,
      ownerAccount: rig.accountOf(owner),
      heat,
      afterPoliceKo: false,
      position: { x: 0, y: 0, z: 0 },
    };
  }

  it('zugeteilt: 20 % des Fahrzeugwerts, das zweite Mal im selben Paar 50 % davon', async () => {
    r = await rig();
    const { cop, robber } = r;
    r.assigned.add(`${cop.id}:${robber.id}`);
    let info: VehicleSeizeInfo | undefined;
    const finish = stubStreet(r, () => info);
    for (let i = 0; i < 2; i++) {
      info = seizeInfo(r, robber, mintVehicle(r, robber));
      r.bounty.onVehicleSeized(cop, CAR);
      r.run(2);
    }
    expect(r.seizeOps()).toEqual([
      expect.objectContaining({
        bounty: 'bag',
        eligible: true,
        heat: 2,
        suspectId: r.accountOf(robber),
      }),
      expect.objectContaining({ bounty: 'bag', eligible: true, heat: 2 }),
    ]);
    expect(finish.mock.calls).toEqual([
      [77, true],
      [77, true],
    ]);
    const cash = eventsOf<PayoutEvent>(r.copConn, EventType.Payout).map((p) => p.cash);
    expect(cash).toEqual([
      bountyCash('bag', 2, 3000, false),
      Math.floor(bountyCash('bag', 2, 3000, false) / 2),
    ]);
    expect(bountyCash('bag', 2, 3000, false)).toBe(600);
    expect(r.h.ledger!.inPlayIds(r.h.roundId)).toEqual([]);
  });

  it('Angriff: Ein Polizist-Freund ohne Zuteilung stellt sicher, bekommt aber 0 (flags 2)', async () => {
    r = await rig();
    const { cop, robber } = r;
    const itemId = mintVehicle(r, robber);
    const finish = stubStreet(r, () => seizeInfo(r!, robber, itemId));
    r.bounty.onVehicleSeized(cop, CAR);
    expect(r.seizeOps()).toEqual([
      expect.objectContaining({ bounty: 'bag', eligible: false, itemIds: [itemId] }),
    ]);
    r.run(2);
    expect(finish).toHaveBeenCalledWith(77, true);
    expect(eventsOf<PayoutEvent>(r.copConn, EventType.Payout)).toEqual([
      { type: EventType.Payout, reason: PayoutReason.Seizure, cash: 0, rep: 0, rank: 0, flags: 2 },
    ]);
  });

  it('Heat 0 beim letzten Fahrer: kein Anspruch, auch mit Zuteilung', async () => {
    r = await rig();
    const { cop, robber } = r;
    r.assigned.add(`${cop.id}:${robber.id}`);
    const itemId = mintVehicle(r, robber);
    stubStreet(r, () => seizeInfo(r!, robber, itemId, 0));
    r.bounty.onVehicleSeized(cop, CAR);
    expect(r.seizeOps()).toEqual([expect.objectContaining({ eligible: false, heat: 0 })]);
  });

  it('nichts zu buchen: kein Diebesgut, Item noch nicht geprägt oder das eigene Konto', async () => {
    r = await rig();
    const { cop, robber } = r;
    let info: VehicleSeizeInfo | undefined;
    const finish = stubStreet(r, () => info);
    r.bounty.onVehicleSeized(cop, CAR);
    expect(finish).not.toHaveBeenCalled();
    info = seizeInfo(r, robber, '');
    r.bounty.onVehicleSeized(cop, CAR);
    info = { ...seizeInfo(r, robber, 'x'), ownerAccount: r.accountOf(cop) };
    r.bounty.onVehicleSeized(cop, CAR);
    expect(r.seizeOps()).toEqual([]);
    // Jedes Mal wieder frei: Das Fahrzeug bleibt nicht gesperrt stehen.
    expect(finish.mock.calls).toEqual([
      [77, false],
      [77, false],
    ]);
  });

  it('Konflikt (schon extrahiert oder verfallen): Der Stand der Datenbank gilt, das Fahrzeug ist weg', async () => {
    r = await rig();
    const { cop, robber } = r;
    r.assigned.add(`${cop.id}:${robber.id}`);
    const itemId = mintVehicle(r, robber);
    const voided = r.h.ledger!.execSync(`void:${++serial}`, {
      kind: 'voidItems',
      roundId: r.h.roundId,
      itemIds: [itemId],
      reason: 'other',
    });
    expect(voided.ok).toBe(true);
    const finish = stubStreet(r, () => seizeInfo(r!, robber, itemId));
    r.bounty.onVehicleSeized(cop, CAR);
    r.run(2);
    expect(finish).toHaveBeenCalledWith(77, true);
    expect(eventsOf<PayoutEvent>(r.copConn, EventType.Payout)).toEqual([]);
  });

  it('Verhaftung im Diebesgut: Das Item geht in dieselbe Buchung arrest', async () => {
    r = await rig();
    const { h, cop, robber } = r;
    r.heat.set(robber.id, 2);
    r.assigned.add(`${cop.id}:${robber.id}`);
    const carried = await r.giveLoot(robber, [500]);
    const itemId = mintVehicle(r, robber);
    const finish = stubStreet(r, () => undefined);
    const street = h.system<StreetSystem>('street');
    vi.spyOn(street, 'claimForArrest').mockImplementation(() => ({
      ...seizeInfo(r!, robber, itemId),
      vehicle: CAR,
    }));
    r.bounty.onArrest(cop, robber, 'arrest');
    expect(r.seizeOps()).toEqual([
      expect.objectContaining({ bounty: 'arrest', itemIds: [...carried, itemId], eligible: true }),
    ]);
    r.run(2);
    expect(finish).toHaveBeenCalledWith(77, true);
    // LootLost Arrested nennt nur die getragene Beute, das Fahrzeug meldet street (LootLost 6).
    expect(eventsOf<LootLostEvent>(r.robConn, EventType.LootLost)).toEqual([
      expect.objectContaining({ reason: LootLostReason.Arrested, items: 1 }),
    ]);
    expect(h.ledger!.inPlayIds(h.roundId)).toEqual([]);
  });

  it('Verhaftung nur mit Diebesgut auf Rädern: Die Sperre aus arrest fällt nach der Buchung', async () => {
    r = await rig();
    const { h, cop, robber } = r;
    r.heat.set(robber.id, 2);
    r.assigned.add(`${cop.id}:${robber.id}`);
    const itemId = mintVehicle(r, robber);
    stubStreet(r, () => undefined);
    vi.spyOn(h.system<StreetSystem>('street'), 'claimForArrest').mockImplementation(() => ({
      ...seizeInfo(r!, robber, itemId),
      vehicle: CAR,
    }));
    // arrest sperrt vor bounty.onArrest (arrest.ts); ohne getragene Items blieb die Sperre stehen.
    const loot = h.system<LootApi>('loot');
    loot.lock(robber);
    r.bounty.onArrest(cop, robber, 'arrest');
    expect(r.seizeOps()).toEqual([expect.objectContaining({ itemIds: [itemId] })]);
    r.run(2);
    expect(robber.comp.loot.locked).toBe(false);
  });

  it('Verhaftung ohne Beute und ohne Anspruch: keine Buchung, die Sperre fällt sofort', async () => {
    r = await rig();
    const { h, cop, robber } = r;
    stubStreet(r, () => undefined);
    h.system<LootApi>('loot').lock(robber);
    r.bounty.onArrest(cop, robber, 'arrest');
    expect(r.seizeOps()).toEqual([]);
    expect(robber.comp.loot.locked).toBe(false);
  });

  it('K. o. durch die Polizei meldet das Diebesgut des Opfers, ein K. o. unter Räubern nicht', async () => {
    r = await rig();
    const { h, cop, robber } = r;
    const report = vi.spyOn(h.system<StreetSystem>('street'), 'reportByKnockout');
    r.bounty.onPoliceKo(robber, cop);
    expect(report).not.toHaveBeenCalled();
    r.bounty.onPoliceKo(cop, robber);
    expect(report).toHaveBeenCalledWith(robber);
  });
});

describe('Belagerung (Kapitel 5, Abschnitt 7 "Belagerung")', () => {
  let r: Rig | undefined;
  afterEach(() => {
    r?.h.dispose();
    r = undefined;
    vi.restoreAllMocks();
  });

  it('gibt keine Prämie nach 1.801 Ticks ohne Einsatz nahe einem Extraction-Punkt', async () => {
    r = await rig();
    const { cop, robber, bounty } = r;
    r.heat.set(robber.id, 2);
    r.nearPoint.value = true;
    r.run(1800);
    expect(cop.comp.bounty.siegeTicks).toBe(1800);
    r.assigned.add(`${cop.id}:${robber.id}`);
    bounty.onArrest(cop, robber, 'arrest');
    expect(r.seizeOps()[0]?.eligible).toBe(true);
    r.run(1);
    expect(cop.comp.bounty.siegeTicks).toBe(1801);
    bounty.onArrest(cop, robber, 'arrest');
    // Ohne Anspruch und ohne Beute gibt es nichts zu buchen.
    expect(r.seizeOps()).toHaveLength(1);
    // Mit Einsatz zählt die Zeit nicht weiter, der Zähler fällt aber erst außerhalb auf 0.
    r.onDuty.add(cop.id);
    r.run(5);
    expect(cop.comp.bounty.siegeTicks).toBe(1801);
    r.nearPoint.value = false;
    r.run(1);
    expect(cop.comp.bounty.siegeTicks).toBe(0);
    r.nearPoint.value = true;
    bounty.onArrest(cop, robber, 'arrest');
    expect(r.seizeOps()[1]?.eligible).toBe(true);
  });
});

describe('Gehalt: aktive Minuten (Kapitel 3, docs/design/M4.md 4.10)', () => {
  let r: Rig | undefined;
  afterEach(() => {
    r?.h.dispose();
    r = undefined;
    vi.restoreAllMocks();
  });

  function place(player: Player, x: number, z: number): void {
    player.state = { x, y: 0.05, z, vx: 0, vy: 0, vz: 0, flags: 0 };
  }

  it('zählt eine Minute mit Einsatz als aktiv', async () => {
    r = await rig();
    const { cop, bounty } = r;
    expect(bounty.activeMinutes(cop)).toBe(0);
    r.onDuty.add(cop.id);
    r.run(10);
    r.onDuty.delete(cop.id);
    expect(bounty.activeMinutes(cop)).toBe(1);
    r.run(1800);
    expect(bounty.activeMinutes(cop)).toBe(1);
  });

  it('zählt eine Minute mit 3 neuen Rasterzellen als aktiv, 2 reichen nicht', async () => {
    r = await rig();
    const { cop, bounty } = r;
    const cells: [number, number][] = [
      [-45, -45],
      [-45, 45],
      [45, 45],
    ];
    for (const [x, z] of cells.slice(0, 2)) r.run(5, () => place(cop, x, z));
    expect(bounty.activeMinutes(cop)).toBe(0);
    r.run(5, () => place(cop, cells[2]![0], cells[2]![1]));
    expect(bounty.activeMinutes(cop)).toBe(1);
  });

  it('Kreis-Makro: im kleinen Kreis keine aktive Minute, im großen nur die erste', async () => {
    r = await rig(['paul']);
    const { h, cop, bounty } = r;
    const big = h.player('paul');
    // 6 Minuten im Kreis: klein über 2 Zellen, groß über 4 Zellen.
    r.run(6 * 1800, (i) => {
      const angle = (i / 90) * Math.PI * 2;
      place(cop, Math.cos(angle) * 5, -40 + Math.sin(angle) * 5);
      place(big, -32 + Math.cos(angle) * 14, -32 + Math.sin(angle) * 14);
    });
    expect(bounty.activeMinutes(cop)).toBe(0);
    expect(bounty.activeMinutes(big)).toBe(1);
  });

  it('Kreis-Makro mit Rauswurf und Neubeitritt jede Minute bekommt nicht mehr aktive Minuten als ohne', async () => {
    // Red-Team M4-RT5: Ein Rauswurf ist für eine gesunde Figur außerhalb des Kampfs straffrei, und
    // round bucht beim Verlassen die aktiven Minuten. Käme der Neubeitritt mit leerem Zellen-
    // Gedächtnis zurück, wäre jede Minute im selben Kreis "neu" und bezahlt.
    r = await rig(['paul', 'mac']);
    const { h, bounty } = r;
    const control = h.player('paul');
    let macConn = r.extraConns.get('mac')!;
    let mac = h.player('mac');
    const accountId = r.accountOf(mac);
    const circle = (player: Player, i: number): void => {
      const angle = (i / 90) * Math.PI * 2;
      place(player, -32 + Math.cos(angle) * 14, -32 + Math.sin(angle) * 14);
    };
    const minutes = 8;
    let tick = 0;
    const step = (count: number): void => {
      r!.run(count, () => {
        // Die Verbindungen aus rig() bedient run, die neuen bedient der Test.
        if (macConn !== r!.extraConns.get('mac') && !macConn.closed) h.input(macConn);
        circle(control, tick);
        if (h.world.players.get(mac.id) === mac) circle(mac, tick);
        tick++;
      });
    };
    // Rauswurf jeweils mitten in der Minute: der erste in Minute 0, nachdem sie aktiv wurde.
    step(900);
    for (let minute = 0; minute < minutes; minute++) {
      // Ein Byte Müll: Protokollfehler, die Figur geht sofort, round bucht leave.
      h.shard.onMessage(macConn, new Uint8Array([0xff]), true);
      expect(h.world.players.get(mac.id)).toBeUndefined();
      macConn = h.join('mac', 'mac', { side: 'police' });
      for (let i = 0; i < 10 && macConn.welcome() === undefined; i++) step(1);
      mac = h.player('mac');
      step(1800 - 10);
    }
    const leaves = r.submit.mock.calls
      .map((call) => call[1] as ShardOp)
      .filter(
        (op): op is Extract<ShardOp, { kind: 'leave' }> =>
          op.kind === 'leave' && op.accountId === accountId,
      );
    expect(leaves).toHaveLength(minutes);
    const paid = leaves.reduce((sum, op) => sum + op.activeMinutes, 0) + bounty.activeMinutes(mac);
    expect(bounty.activeMinutes(control)).toBe(1);
    expect(paid).toBeLessThanOrEqual(bounty.activeMinutes(control));
  });

  it('Neubeitritt: die mit leave bezahlte Minute zählt nicht doppelt, neue aktive Minuten zählen weiter', async () => {
    r = await rig(['mac']);
    const { h, bounty } = r;
    let conn = r.extraConns.get('mac')!;
    const first = h.player('mac');
    const accountId = r.accountOf(first);
    r.onDuty.add(first.id);
    r.run(600);
    expect(bounty.activeMinutes(first)).toBe(1);
    h.shard.onMessage(conn, new Uint8Array([0xff]), true);
    conn = h.join('mac', 'mac', { side: 'police' });
    const own = (): void => {
      if (!conn.closed) h.input(conn);
    };
    for (let i = 0; i < 10 && conn.welcome() === undefined; i++) r.run(1, own);
    const again = h.player('mac');
    r.onDuty.add(again.id);
    // Noch dieselbe Minute: Sie ist mit leave bezahlt.
    expect(bounty.activeMinutes(again)).toBe(0);
    const toNextMinute = 1800 - (h.world.tick % 1800) + 5;
    r.run(toNextMinute, own);
    expect(bounty.activeMinutes(again)).toBe(1);
    r.run(1800, own);
    expect(bounty.activeMinutes(again)).toBe(2);
    const leaves = r.submit.mock.calls
      .map((call) => call[1] as ShardOp)
      .filter((op) => op.kind === 'leave' && op.accountId === accountId);
    expect(leaves).toEqual([expect.objectContaining({ activeMinutes: 1 })]);
  });

  it('Angriff Rundkurs: Eine Runde unter 5 Minuten zählt nur beim ersten Mal (4.10)', async () => {
    // Zwölf Zellen am Rand des Geländes, drei pro Minute. Dieselbe Strecke mit 3 Minuten Pause
    // in einer Zelle abseits (Runde 7 Minuten) zählt jede Runde neu. Die Zelle, in der eine Minute
    // endet, gilt noch in der nächsten als besucht: Erst ab 7 Minuten ist die ganze Runde neu.
    const ring: [number, number][] = [
      [-48, -48],
      [-16, -48],
      [16, -48],
      [48, -48],
      [48, -16],
      [48, 16],
      [48, 48],
      [16, 48],
      [-16, 48],
      [-48, 48],
      [-48, 16],
      [-48, -16],
    ];
    const minutesFor = async (lapMinutes: number, laps: number): Promise<number> => {
      r?.h.dispose();
      r = await rig();
      const { h, cop, bounty } = r;
      // Bis zur vollen Minute in einer Zelle abseits der Strecke warten.
      r.run(1800 - (h.world.tick % 1800), () => place(cop, 16, 16));
      const start = bounty.activeMinutes(cop);
      let i = 0;
      r.run(laps * lapMinutes * 1800 + 5, () => {
        const inLap = i++ % (lapMinutes * 1800);
        const cell = Math.floor(inLap / 600);
        if (cell < ring.length) place(cop, ring[cell]![0], ring[cell]![1]);
        else place(cop, -16, -16);
      });
      return bounty.activeMinutes(cop) - start;
    };
    expect(await minutesFor(4, 2)).toBe(4);
    expect(await minutesFor(7, 2)).toBe(8);
  });

  it('zahlt höchstens 40 Minuten pro Runde', async () => {
    r = await rig();
    const { cop, bounty } = r;
    cop.comp.bounty.activeMinutes = 40;
    r.onDuty.add(cop.id);
    r.run(1800);
    expect(bounty.activeMinutes(cop)).toBe(40);
  });
});
