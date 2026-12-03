import { describe, expect, it } from 'vitest';
import type { RoundInfo } from '@heatrush/client-core';
import {
  BAG_STATE_REACHABLE,
  BookingCode,
  BookingOp,
  CarryFlag,
  CrimeKind,
  CrimeTargetPhase,
  CrimeTargetType,
  EventType,
  ExtractPhase,
  ExtractPointFlag,
  IncidentState,
  LootLostReason,
  ObjectKind,
  PayoutFlag,
  PayoutReason,
  PlayerStatus,
  RoundPhase,
  SEEN_AGE_NONE,
  TICK_RATE,
  emptySelfState,
  packCrimeTargetState,
  quantizeMarker,
  type BagRecord,
  type CrimeTargetRecord,
  type IncidentEvent,
  type SelfState,
} from '@heatrush/protocol';
import { CARRY } from '@heatrush/sim';
import { tm, type Message } from '../src/i18n';
import {
  FenceSelection,
  INCIDENT_ENDED_MS,
  IncidentBoard,
  crimeKindName,
  OutfitTracker,
  PRYBAR_CHARGE_SKU,
  PRYBAR_SKU,
  RoundSummary,
  apiErrorKey,
  bagHint,
  bookingMessage,
  canDropLoot,
  carryView,
  crimeTargetHint,
  extractCandidate,
  extractMarks,
  extractProgress,
  heatText,
  lootLostMessages,
  needsLockerReload,
  payoutMessages,
  periodMinutes,
  roundBanner,
  roundClock,
  scoreboardLines,
  takeableSlots,
} from '../src/loop-model';

function self(overrides: Partial<SelfState> = {}): SelfState {
  return { ...emptySelfState(), status: PlayerStatus.Alive, ...overrides };
}

function round(overrides: Partial<RoundInfo> = {}): RoundInfo {
  return {
    phase: RoundPhase.Running,
    endTick: 0,
    joinOpen: true,
    crew: 3,
    police: 2,
    ...overrides,
  };
}

const keys = (messages: readonly Message[]): string[] => messages.map((line) => line.key);

/** Ein Punkt in der Liste aus Self.Extract, Mitte in Metern. */
function point(id: number, x: number, z: number, radius = 6, flags = 0) {
  return { id, x: quantizeMarker(x), z: quantizeMarker(z), radius, flags };
}

function carrying(items = 2, weight = 10, flags = 0) {
  return { items, weight, volume: 4, value: 900, flags };
}

describe('Runde', () => {
  it('zeigt die Restzeit als Uhr', () => {
    expect(roundClock(null)).toBeNull();
    expect(roundClock(TICK_RATE * 65)).toEqual({ minutes: 1, seconds: '05' });
    expect(roundClock(-5)).toEqual({ minutes: 0, seconds: '00' });
  });

  it('zeigt den Balken erst in der Schlussphase, die Beute-Warnung nur mit Beute', () => {
    expect(roundBanner(round(), TICK_RATE * 600, true)).toBeNull();
    const final = round({ phase: RoundPhase.Final });
    const empty = roundBanner(final, TICK_RATE * 270, false);
    expect(empty?.kind).toBe('final');
    expect(keys(empty?.lines ?? [])).toEqual(['round.final']);
    expect(empty?.lines[0]?.params).toEqual({ minutes: 5 });
    expect(keys(roundBanner(final, TICK_RATE * 270, true)?.lines ?? [])).toEqual([
      'round.final',
      'round.finalLoot',
    ]);
    expect(roundBanner(round({ phase: RoundPhase.Ended }), 0, false)?.kind).toBe('ended');
    expect(roundBanner(round({ phase: RoundPhase.Aborted }), 0, false)?.kind).toBe('aborted');
  });

  it('nennt auf der Punktetafel nur Zahlen, die eigene Seite zuerst', () => {
    const lines = scoreboardLines(round(), 'police');
    expect(keys(lines)).toEqual(['round.scorePolice', 'round.scoreCrew']);
    expect(lines[0]?.params).toEqual({ count: 2 });
    expect(scoreboardLines(null, 'crew')).toEqual([]);
  });

  it('zeigt die Heat-Stufe mit Zahl und ohne Grund', () => {
    expect(heatText(0).key).toBe('heat.none');
    expect(heatText(3)).toEqual({ key: 'heat.level', params: { level: 3 } });
    expect(heatText(99).params).toEqual({ level: 5 });
  });
});

describe('Beute', () => {
  it('zeigt Stückzahl, Gewicht, Wert und Merkmale', () => {
    expect(carryView(undefined)).toBeNull();
    expect(carryView(carrying(0))).toBeNull();
    const view = carryView(carrying(3, 125, CarryFlag.Hot));
    expect(view).toMatchObject({ items: 3, kilograms: 12.5, value: 900, hot: true, locked: false });
    // Schwer: dieselbe Regel wie in der Vorhersage (packages/sim).
    expect(carryView(carrying(1, CARRY.slowFull))?.heavy).toBe(true);
    expect(carryView(carrying(1, 1))?.heavy).toBe(false);
  });

  it('bietet Ablegen nur an, wenn es etwas abzulegen gibt', () => {
    expect(canDropLoot(null)).toBe(false);
    expect(canDropLoot(self())).toBe(false);
    expect(canDropLoot(self({ carry: carrying() }))).toBe(true);
    expect(canDropLoot(self({ carry: carrying(), status: PlayerStatus.Dead }))).toBe(false);
    expect(canDropLoot(self({ carry: carrying(2, 10, CarryFlag.Locked) }))).toBe(false);
    const running = { point: 1, phase: ExtractPhase.Running, left: 40, points: [] };
    expect(canDropLoot(self({ carry: carrying(), extract: running }))).toBe(false);
  });

  it('kennt genommene Plätze (0) und lässt die übrigen an ihrer Stelle', () => {
    expect(takeableSlots(undefined)).toEqual([]);
    expect(takeableSlots([0, 9, 0, 10])).toEqual([1, 3]);
  });
});

describe('Extraction', () => {
  const known = {
    point: 0,
    phase: ExtractPhase.None,
    left: 0,
    points: [point(2, 10, 20), point(5, -40, 0, 4, ExtractPointFlag.SmallOnly)],
  };

  it('liest die Punkte aus Self.Extract, ohne Liste gibt es keine Marke', () => {
    expect(extractMarks(undefined)).toEqual([]);
    const marks = extractMarks(known);
    expect(marks.map((mark) => [mark.id, mark.x, mark.z, mark.smallOnly])).toEqual([
      [2, 10, 20, false],
      [5, -40, 0, true],
    ]);
    expect(marks[0]?.name).toBe('extract.pointBridge');
  });

  it('bietet den Start nur mit Beute in der Zone eines gemeldeten Punkts', () => {
    const feet = { x: 11, y: 0, z: 21 };
    expect(extractCandidate(self({ extract: known }), feet)).toBeNull();
    expect(extractCandidate(self({ extract: known, carry: carrying() }), feet)?.id).toBe(2);
    expect(
      extractCandidate(self({ extract: known, carry: carrying() }), { x: 30, y: 0, z: 30 }),
    ).toBeNull();
    const running = { ...known, phase: ExtractPhase.Running, point: 2, left: 30 };
    expect(extractCandidate(self({ extract: running, carry: carrying() }), feet)).toBeNull();
    const dead = self({ extract: known, carry: carrying(), status: PlayerStatus.Dead });
    expect(extractCandidate(dead, feet)).toBeNull();
  });

  it('zeigt Restzeit und danach "Wird gutgeschrieben"', () => {
    expect(extractProgress(known)).toBeNull();
    const running = { ...known, phase: ExtractPhase.Running, point: 2, left: TICK_RATE * 12 };
    expect(extractProgress(running)).toMatchObject({ seconds: 12, booking: false });
    const booking = { ...known, phase: ExtractPhase.Booking, point: 2 };
    expect(extractProgress(booking)?.text.key).toBe('extract.booking');
  });
});

describe('Ziele: Kassen, Geldautomaten und Taschen', () => {
  function target(type: CrimeTargetType, phase: CrimeTargetPhase): CrimeTargetRecord {
    return {
      id: 0xf800,
      kind: ObjectKind.CrimeTarget,
      state: packCrimeTargetState(phase, false),
      targetType: type,
      x: 0,
      y: 0,
      z: 0,
      yaw: 0,
    };
  }
  const ready = target(CrimeTargetType.Atm, CrimeTargetPhase.Ready);

  it('erklärt am Geldautomaten, was fehlt', () => {
    expect(crimeTargetHint(ready, 'crew', { charges: 0, prybar: false })?.action.key).toBe(
      'crime.needPrybar',
    );
    expect(crimeTargetHint(ready, 'crew', { charges: 0, prybar: true })?.action.key).toBe(
      'crime.needCharge',
    );
    expect(crimeTargetHint(ready, 'crew', { charges: 2, prybar: null })?.action.key).toBe(
      'interact.hintBreak',
    );
    expect(crimeTargetHint(ready, 'crew', { charges: 1, prybar: true })?.icon).toBe('atm');
  });

  it('bietet Polizisten kein Aufbrechen an', () => {
    const kiosk = target(CrimeTargetType.Kiosk, CrimeTargetPhase.Ready);
    expect(crimeTargetHint(kiosk, 'police', { charges: 0, prybar: null })).toBeNull();
    expect(crimeTargetHint(kiosk, 'crew', { charges: 0, prybar: null })?.icon).toBe('register');
  });

  it('nennt offene und leere Ziele', () => {
    const gear = { charges: 0, prybar: null };
    const open = target(CrimeTargetType.GasStation, CrimeTargetPhase.Open);
    expect(crimeTargetHint(open, 'crew', gear)?.action.key).toBe('interact.hintTake');
    const empty = target(CrimeTargetType.Kiosk, CrimeTargetPhase.Empty);
    expect(crimeTargetHint(empty, 'crew', gear)?.action.key).toBe('crime.empty');
  });

  it('macht eine Tasche nur zum Ziel, wenn der Server Bit 0 setzt', () => {
    const bag: BagRecord = {
      id: 0xf000,
      kind: ObjectKind.Bag,
      state: 0,
      tier: 1,
      x: 0,
      y: 0,
      z: 0,
    };
    expect(bagHint(bag, 'crew')).toBeNull();
    expect(bagHint(bag, 'police')).toBeNull();
    const reachable = { ...bag, state: BAG_STATE_REACHABLE };
    expect(bagHint(reachable, 'crew')?.action.key).toBe('interact.hintBag');
    expect(bagHint(reachable, 'police')?.action.key).toBe('interact.hintSeize');
    expect(bagHint({ ...reachable, tier: 2 }, 'crew')?.name).toEqual({ key: 'bag.crate' });
    expect(bagHint(reachable, null)).toBeNull();
  });
});

describe('Kleidung', () => {
  it('wünscht reihum die nächste Kleidung der Crew', () => {
    const outfits = new OutfitTracker();
    const first = outfits.next();
    outfits.finished();
    const second = outfits.next();
    expect(second).not.toBe(first);
    outfits.finished();
    expect(outfits.next()).toBe(first);
  });

  it('zählt nach einer Ablehnung (gleiche Kleidung) weiter und vergisst Abgebrochenes', () => {
    const outfits = new OutfitTracker();
    const first = outfits.next();
    outfits.rejected();
    expect(outfits.next()).not.toBe(first);
    outfits.cancelled();
    expect(outfits.next()).not.toBe(first);
  });
});

describe('Einsatz-Karte', () => {
  const incident: IncidentEvent = {
    type: EventType.Incident,
    state: IncidentState.New,
    crime: CrimeKind.Atm,
    heat: 3,
    x: quantizeMarker(40),
    z: quantizeMarker(-12),
    seenX: quantizeMarker(44),
    seenZ: quantizeMarker(-10),
    seenAge: 5,
    extract: 3,
    exX: quantizeMarker(100),
    exZ: quantizeMarker(0),
    // Seit Protokoll 5 (M5): Fahrzeug der Sichtung, hier zu Fuß.
    seenModel: 0,
    seenPaint: 0,
  };
  const tr = (key: string) => key;

  it('meldet einen neuen Einsatz und zeigt nur Alarm-Ort, Sichtung und gemeldeten Punkt', () => {
    const board = new IncidentBoard();
    const line = board.apply(incident, 1000, tr);
    expect(line).toEqual({ key: 'dispatch.new', params: { crime: 'crime.kindAtm' } });
    const card = board.view(4000);
    expect(card).toMatchObject({
      heat: 3,
      alarm: { x: 40, z: -12 },
      seen: { x: 44, z: -10, seconds: 8 },
      extract: { id: 3, x: 100, z: 0 },
      ended: false,
    });
    // Mehr steht nicht darin: keine Zahl und keine Position der Täter. Seit M5 dazu das
    // Fahrzeug der Sichtung (hier zu Fuß).
    expect(Object.keys(card ?? {}).sort()).toEqual(
      ['alarm', 'crime', 'ended', 'extract', 'heat', 'seen', 'vehicle'].sort(),
    );
    expect(card?.vehicle).toBe('foot');
  });

  it('nennt Modell und Lack der letzten Sichtung, ohne Sichtung nichts', () => {
    const board = new IncidentBoard();
    board.apply({ ...incident, seenModel: 2, seenPaint: 4 }, 0, tr);
    expect(board.view(10)?.vehicle).toEqual({
      model: 'vehicle.sedan',
      paint: 'vehicle.paintRed',
      color: '#c4282d',
    });
    // Ein Wert außerhalb des Bereichs (der Decoder lässt ihn nicht durch) wird nie zu einem Text.
    board.apply({ ...incident, seenModel: 9, seenPaint: 4 }, 0, tr);
    expect(board.view(10)?.vehicle).toBeNull();
    board.apply({ ...incident, seenModel: 2, seenAge: SEEN_AGE_NONE }, 0, tr);
    expect(board.view(10)?.vehicle).toBeNull();
  });

  it('kennt die Straßendelikte aus M5', () => {
    expect(crimeKindName(7)).toBe('crime.kindPickpocket');
    expect(crimeKindName(8)).toBe('crime.kindCarTheft');
    expect(crimeKindName(99)).toBe('crime.kindShots');
  });

  it('zeigt "noch keine Sichtung" und räumt beendete Einsätze ab', () => {
    const board = new IncidentBoard();
    board.apply({ ...incident, seenAge: SEEN_AGE_NONE, extract: 0 }, 0, tr);
    expect(board.view(10)).toMatchObject({ seen: null, extract: null });
    expect(board.apply({ ...incident, state: IncidentState.Ended }, 100, tr)?.key).toBe(
      'dispatch.ended',
    );
    expect(board.view(200)?.ended).toBe(true);
    expect(board.view(100 + INCIDENT_ENDED_MS + 1)).toBeNull();
  });
});

describe('Meldungen', () => {
  it('nennt bei einer Gutschrift Grund, Betrag und warum gekürzt', () => {
    const lines = payoutMessages({
      type: EventType.Payout,
      reason: PayoutReason.Arrest,
      cash: 120,
      rep: 4,
      rank: 0,
      flags: PayoutFlag.Reduced | PayoutFlag.NoBounty,
    });
    expect(keys(lines)).toEqual([
      'payout.arrest',
      'payout.amount',
      'payout.reduced',
      'payout.noBounty',
    ]);
    expect(lines[1]?.params).toEqual({ cash: 120, rep: 4 });
  });

  it('nennt bei verlorener Beute den Grund', () => {
    const lines = lootLostMessages({
      type: EventType.LootLost,
      reason: LootLostReason.Arrested,
      items: 3,
      value: 700,
    });
    expect(keys(lines)).toEqual(['lootlost.arrested', 'lootlost.summary']);
  });

  it('meldet Buchungen: offen, abgelehnt je Art, Extraction geschafft', () => {
    const booking = (op: BookingOp, code: BookingCode) =>
      bookingMessage({ type: EventType.Booking, op, code })?.key ?? null;
    expect(booking(BookingOp.Take, BookingCode.Pending)).toBe('booking.pending');
    expect(booking(BookingOp.Take, BookingCode.Rejected)).toBe('booking.takeRejected');
    expect(booking(BookingOp.Extract, BookingCode.Rejected)).toBe('booking.extractRejected');
    expect(booking(BookingOp.Extract, BookingCode.Booked)).toBe('extract.done');
    expect(booking(BookingOp.Take, BookingCode.Booked)).toBeNull();
  });

  it('zählt in der Bilanz Gutschriften und Verluste, abgelegte Beute nicht', () => {
    const summary = new RoundSummary();
    expect(summary.empty).toBe(true);
    summary.addPayout({
      type: EventType.Payout,
      reason: PayoutReason.Extraction,
      cash: 500,
      rep: 10,
      rank: 0,
      flags: 0,
    });
    summary.addLoss({
      type: EventType.LootLost,
      reason: LootLostReason.Dropped,
      items: 2,
      value: 50,
    });
    expect(keys(summary.lines())).toEqual(['payout.amount']);
    summary.addLoss({
      type: EventType.LootLost,
      reason: LootLostReason.RoundEnd,
      items: 1,
      value: 80,
    });
    expect(summary.lines()[1]).toEqual({
      key: 'lootlost.summary',
      params: { items: 1, value: 80 },
    });
    summary.reset();
    expect(summary.empty).toBe(true);
  });
});

describe('Menü zwischen den Einsätzen', () => {
  it('übersetzt jeden Fehler der API in einen Text für den Spieler', () => {
    expect(apiErrorKey('in_city')).toBe('menu.inCity');
    expect(apiErrorKey('price_changed')).toBe('menu.errorPriceChanged');
    expect(apiErrorKey('network')).toBe('error.serverUnreachable');
    // Betriebs-Alarme bekommen keinen eigenen Text.
    expect(apiErrorKey('key_reuse')).toBe('menu.errorUnknown');
    for (const error of ['round_closed', 'side_locked', 'unknown'] as const) {
      expect(tm({ key: apiErrorKey(error) }).length).toBeGreaterThan(0);
    }
  });

  it('lädt das Schließfach neu, wenn Preis oder Bestand nicht mehr stimmen', () => {
    expect(needsLockerReload('price_changed')).toBe(true);
    expect(needsLockerReload('conflict')).toBe(true);
    expect(needsLockerReload('network')).toBe(false);
  });

  it('zählt die Restzeit der Periode herunter', () => {
    expect(periodMinutes(600, 0)).toBe(10);
    expect(periodMinutes(600, 61_000)).toBe(9);
    expect(periodMinutes(30, 60_000)).toBe(0);
  });

  it('wählt höchstens so viele Items, wie eine Anfrage verkaufen darf, und nur vorhandene', () => {
    const selection = new FenceSelection();
    selection.toggle('c', true);
    selection.toggle('a', true);
    selection.toggle('b', true);
    selection.toggle('b', false);
    expect(selection.list(10)).toEqual(['a', 'c']);
    expect(selection.list(1)).toEqual(['a']);
    selection.retain(['c', 'd']);
    expect(selection.list(10)).toEqual(['c']);
    expect(selection.size).toBe(1);
  });

  it('findet Brecheisen und Ladung über die Daten des Ladens', () => {
    expect(PRYBAR_SKU).not.toBeNull();
    expect(PRYBAR_CHARGE_SKU).not.toBeNull();
    expect(PRYBAR_SKU).not.toBe(PRYBAR_CHARGE_SKU);
  });
});
