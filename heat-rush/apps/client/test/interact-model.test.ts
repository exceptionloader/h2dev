import type { RemoteEntity } from '@heatrush/client-core';
import { FOGTEST_LEVEL, type HideSpotDef, type LevelDef } from '@heatrush/content';
import {
  Activity,
  Button,
  CONTAINER_ID_BASE,
  DOOR_ID_BASE,
  HIDE_SPOT_ID_BASE,
  HidePhase,
  LootTier,
  ObjectKind,
  ObjectState,
  PlayerStatus,
  GARAGE_ID_BASE,
  GarageType,
  NPC_MIN_TIER,
  SPIKE_ID_BASE,
  TICK_MS,
  emptySelfState,
  packVehicleLook,
  packLook,
  quantizePos,
  type ObjectRecord,
  type SelfState,
} from '@heatrush/protocol';
import { INTERACT } from '@heatrush/sim';
import { describe, expect, it } from 'vitest';
import {
  ActivityClock,
  CUFF_TICKS,
  DENY_WAIT_TICKS,
  HIDE_AFTER_EFFECT_TICKS,
  InteractFeedback,
  LevelObjects,
  activityTicks,
  clampToSlit,
  pickpocketFigures,
  cuffableFigures,
  describeTarget,
  targetKindOf,
  type FeedbackContext,
  type TargetProbe,
} from '../src/interact-model';
import type { ObjectTarget } from '../src/targeting';

const DOOR = DOOR_ID_BASE;
const SPOT = HIDE_SPOT_ID_BASE;
const BOX = CONTAINER_ID_BASE;

const LEVEL: LevelDef = {
  id: 901,
  name: 'Objekte',
  killY: -20,
  spawns: [
    { position: [0, 0.05, 0], yaw: 0, side: 'crew' },
    { position: [0, 0.05, 10], yaw: 0, side: 'police' },
  ],
  boxes: [{ id: 'ground', kind: 'ground', center: [0, -0.5, 0], halfExtents: [50, 0.5, 50] }],
  doors: [
    { id: DOOR, center: [0, 1.1, 2], halfExtents: [0.7, 1.1, 0.1], closed: true },
    { id: DOOR + 1, center: [1.5, 1.1, 2], halfExtents: [0.7, 1.1, 0.1], closed: false },
    { id: DOOR + 2, center: [40, 1.1, 40], halfExtents: [0.7, 1.1, 0.1], closed: true },
  ],
  hideSpots: [
    {
      id: SPOT,
      kind: 'closet',
      anchor: [-1, 0.05, 2.5],
      exit: [-1, 0.05, 1.2],
      exitYaw: 32768,
      slit: { origin: [-1, 1.5, 2], yaw: 32768, halfAngle: 5461, halfPitch: 2731 },
    },
  ],
};

function door(id: number, state: ObjectState): ObjectRecord {
  return { id, kind: ObjectKind.Door, state };
}

function container(id: number, type: number, state: ObjectState, x = 1, z = 1): ObjectRecord {
  return {
    id,
    kind: ObjectKind.Container,
    state,
    containerType: type,
    x: quantizePos(x),
    y: quantizePos(0.5),
    z: quantizePos(z),
    yaw: 0,
  };
}

function records(...list: ObjectRecord[]): Map<number, ObjectRecord> {
  return new Map(list.map((record) => [record.id, record]));
}

function figure(id: number, status: PlayerStatus, outfit: number): RemoteEntity {
  return {
    id,
    x: 0,
    y: 0.05,
    z: 1,
    yaw: 0,
    pitch: 0,
    flags: 1,
    status,
    look: packLook({ weapon: 0, outfit, loot: LootTier.None, hot: false, heat: 0 }),
    activity: 0,
    left: 0,
    tier: 0,
  };
}

function self(overrides: Partial<SelfState> = {}): SelfState {
  return { ...emptySelfState(), health: 100, ...overrides };
}

const ORIGIN = { x: 0, y: 0.05, z: 0 };

describe('Objekte in der Nähe', () => {
  it('nennt Türen und Container nur, wenn der Server sie gemeldet hat', () => {
    const objects = new LevelObjects(LEVEL);
    const out: ObjectTarget[] = [];
    // Nichts gemeldet: Nur das Versteck ist anwählbar (es steht in den öffentlichen Level-Daten).
    objects.collect(ORIGIN, records(), out);
    expect(out.map((target) => target.id)).toEqual([SPOT]);
    // Eine geratene Tür-ID wäre beim Server der Verstoß target_unknown.
    objects.collect(ORIGIN, records(door(DOOR, ObjectState.Closed)), out);
    expect(out.map((target) => target.id).sort()).toEqual([DOOR, SPOT]);
    objects.collect(
      ORIGIN,
      records(door(DOOR, ObjectState.Closed), container(BOX, 1, ObjectState.Closed)),
      out,
    );
    expect(out.map((target) => target.kind).sort()).toEqual(['container', 'door', 'hideSpot']);
  });

  it('lässt weit entfernte Objekte und unbekannte IDs aus', () => {
    const objects = new LevelObjects(LEVEL);
    const out: ObjectTarget[] = [];
    objects.collect(
      ORIGIN,
      records(
        door(DOOR + 2, ObjectState.Closed),
        // Eine Tür, die dieses Level nicht kennt (falsche Daten vom Server).
        door(DOOR + 99, ObjectState.Closed),
        container(BOX + 1, 1, ObjectState.Closed, 30, 30),
      ),
      out,
    );
    expect(out.map((target) => target.id)).toEqual([SPOT]);
    expect(objects.find(DOOR + 99, records(door(DOOR + 99, ObjectState.Closed)))).toBeUndefined();
    expect(objects.find(DOOR, records())).toBeUndefined();
    expect(objects.find(SPOT, records())?.kind).toBe('hideSpot');
  });

  it('nimmt als Zielpunkt dieselben Punkte wie der Server', () => {
    const objects = new LevelObjects(LEVEL);
    const all = records(door(DOOR, ObjectState.Closed), container(BOX, 3, ObjectState.Closed));
    expect(objects.find(DOOR, all)).toMatchObject({
      point: { x: 0, y: 1.1, z: 2 },
      halfExtents: { x: 0.7, y: 1.1, z: 0.1 },
    });
    // Versteck: die Front auf Griffhöhe (der Sehschlitz), nicht der Anker im Quader.
    expect(objects.find(SPOT, all)?.point).toEqual({ x: -1, y: 1.5, z: 2 });
    expect(objects.find(BOX, all)?.point).toEqual({ x: 1, y: 0.5, z: 1 });
  });

  it('kennt jedes Versteck und jede Tür des Blockviertels', () => {
    const objects = new LevelObjects(FOGTEST_LEVEL);
    expect(objects.doors.size).toBe(40);
    expect(objects.hideSpots.size).toBe(24);
  });

  it('ordnet IDs ihrer Art zu', () => {
    expect(targetKindOf(DOOR)).toBe('door');
    expect(targetKindOf(SPOT)).toBe('hideSpot');
    expect(targetKindOf(BOX)).toBe('container');
    expect(targetKindOf(300)).toBe('player');
    expect(targetKindOf(3)).toBe('player');
    expect(targetKindOf(0)).toBeNull();
  });
});

describe('Handschellen: wen ein Polizist anwählen kann', () => {
  const remotes = [
    figure(300, PlayerStatus.Stunned, 0),
    figure(301, PlayerStatus.Surrendered, 1),
    figure(302, PlayerStatus.Alive, 0),
    figure(303, PlayerStatus.Stunned, 32),
    figure(304, PlayerStatus.Cuffed, 0),
  ];

  it('sind nur betäubte oder ergebene Figuren ohne Uniform', () => {
    const ids = cuffableFigures('police', self(), remotes).map((entity) => entity.id);
    expect(ids).toEqual([300, 301]);
  });

  it('ist für die Crew und für tote Polizisten niemand', () => {
    expect(cuffableFigures('crew', self(), remotes)).toEqual([]);
    expect(cuffableFigures('police', self({ status: PlayerStatus.Dead }), remotes)).toEqual([]);
    expect(cuffableFigures('police', null, remotes)).toEqual([]);
    expect(cuffableFigures(null, self(), remotes)).toEqual([]);
  });
});

describe('Hinweis am Ziel', () => {
  const objects = new LevelObjects(LEVEL);
  const context = (all: Map<number, ObjectRecord>, remotes: RemoteEntity[] = []) => ({
    objects,
    records: all,
    remotes,
    nameOf: (id: number) => (id === 2 ? 'Mara' : undefined),
  });

  it('nennt bei einer Tür, was die Taste tut: öffnen oder schließen', () => {
    const closed = describeTarget(
      { id: DOOR, kind: 'door', distance: 1 },
      context(records(door(DOOR, ObjectState.Closed))),
    );
    expect(closed).toMatchObject({ action: { key: 'interact.hintDoorOpen' }, icon: 'door' });
    const open = describeTarget(
      { id: DOOR, kind: 'door', distance: 1 },
      context(records(door(DOOR, ObjectState.Open))),
    );
    expect(open?.action.key).toBe('interact.hintDoorClose');
  });

  it('nennt die Art eines Containers, aber nie seinen Inhalt', () => {
    const hint = describeTarget(
      { id: BOX, kind: 'container', distance: 1 },
      context(records(container(BOX, 4, ObjectState.Closed))),
    );
    expect(hint).toEqual({
      action: { key: 'interact.hintContainer' },
      name: { key: 'container.safe' },
      icon: 'container',
    });
  });

  it('sagt bei einem Versteck nichts über seine Belegung', () => {
    const hint = describeTarget({ id: SPOT, kind: 'hideSpot', distance: 1 }, context(records()));
    expect(hint).toEqual({
      action: { key: 'interact.hintHide' },
      name: { key: 'hide.closet' },
      icon: 'hideSpot',
    });
  });

  it('nennt Teammitglieder beim Namen und Fremde nach ihrer Kleidung', () => {
    const remotes = [figure(2, PlayerStatus.Stunned, 0), figure(300, PlayerStatus.Stunned, 1)];
    const mate = describeTarget(
      { id: 2, kind: 'player', distance: 1 },
      context(records(), remotes),
    );
    expect(mate).toMatchObject({ name: 'Mara', action: { key: 'interact.hintCuff' } });
    const stranger = describeTarget(
      { id: 300, kind: 'player', distance: 1 },
      context(records(), remotes),
    );
    expect(stranger?.name).toEqual({ key: 'outfit.crewHoodie' });
  });

  it('gibt keinen Hinweis für ein Ziel, das der Client nicht kennt', () => {
    const empty = context(records());
    expect(describeTarget({ id: DOOR, kind: 'door', distance: 1 }, empty)).toBeNull();
    expect(describeTarget({ id: BOX, kind: 'container', distance: 1 }, empty)).toBeNull();
    expect(describeTarget({ id: SPOT + 7, kind: 'hideSpot', distance: 1 }, empty)).toBeNull();
    expect(describeTarget({ id: 300, kind: 'player', distance: 1 }, empty)).toBeNull();
  });
});

describe('Fortschritt der eigenen Interaktion', () => {
  const all = records(
    container(BOX, 1, ObjectState.Closed),
    container(BOX + 1, 4, ObjectState.Closed),
  );

  it('kennt die Dauer aus den öffentlichen Regeln', () => {
    expect(activityTicks(Activity.Cuff, 300, all)).toBe(CUFF_TICKS);
    expect(activityTicks(Activity.Open, SPOT, all)).toBe(INTERACT.hideOpenTicks);
    expect(activityTicks(Activity.Open, DOOR, all)).toBe(1);
    expect(activityTicks(Activity.Open, BOX, all)).toBe(INTERACT.containerTicks.small);
    expect(activityTicks(Activity.Open, BOX + 1, all)).toBe(INTERACT.containerTicks.large);
    expect(activityTicks(Activity.LeaveHide, SPOT, all)).toBe(INTERACT.hideLeaveTicks);
    expect(activityTicks(Activity.Open, BOX + 9, all)).toBe(0);
    expect(activityTicks(Activity.None, 0, all)).toBe(0);
  });

  it('füllt den Ring nach der Restzeit des Servers und läuft dazwischen nur kurz weiter', () => {
    const clock = new ActivityClock();
    expect(clock.view(0)).toBeNull();
    // Versteck öffnen: 30 Ticks, der Server meldet 1,0 s Restzeit.
    const busy = (left: number) =>
      self({ activity: Activity.Open, activityLeft: left, activityTarget: SPOT });
    clock.update(busy(10), all, 1000);
    expect(clock.view(1000)).toMatchObject({ seconds: 1, target: SPOT });
    expect(clock.view(1000)?.progress).toBeCloseTo(0, 5);
    // Zwischen zwei Meldungen läuft höchstens eine Zehntelsekunde ab.
    expect(clock.view(1050)?.progress).toBeCloseTo(0.05, 5);
    expect(clock.view(5000)?.progress).toBeCloseTo(0.1, 5);
    clock.update(busy(5), all, 1500);
    expect(clock.view(1500)?.progress).toBeCloseTo(0.5, 5);
    clock.update(busy(1), all, 1900);
    expect(clock.view(2500)).toMatchObject({ progress: 1, seconds: 0 });
    // Vorbei: Der Ring verschwindet, sobald der Server keine Aktivität mehr meldet.
    clock.update(self(), all, 2000);
    expect(clock.view(2000)).toBeNull();
  });

  it('kommt nie über "voll" hinaus und zeigt das eigene Nachladen nicht als Interaktion', () => {
    const clock = new ActivityClock();
    clock.update(self({ activity: Activity.Cuff, activityLeft: 255, activityTarget: 300 }), all, 0);
    const view = clock.view(10)!;
    expect(view.progress).toBeGreaterThanOrEqual(0);
    expect(view.progress).toBeLessThanOrEqual(1);
    clock.update(self({ activity: Activity.Reload, activityLeft: 12 }), all, 20);
    expect(clock.view(20)).toBeNull();
    expect(CUFF_TICKS * TICK_MS).toBeCloseTo(2000, 6);
  });
});

describe('Rückmeldung zu abgelehnten und abgebrochenen Interaktionen', () => {
  interface Scene {
    probe: TargetProbe;
    doors: Map<number, boolean>;
    blocked: boolean;
  }
  function setup(scene: Partial<Scene> = {}) {
    const state: Scene = { probe: 'ok', doors: new Map([[DOOR, false]]), blocked: false, ...scene };
    const context: FeedbackContext = {
      probe: () => state.probe,
      doorOpen: (id) => state.doors.get(id),
      doorBlocked: () => state.blocked,
    };
    const feedback = new InteractFeedback();
    let tick = 100;
    let feet = { x: 0, y: 0.05, z: 0 };
    const step = (pressed: boolean, target: number, own: SelfState = self()) =>
      feedback.onTick(++tick, pressed ? Button.Interact : 0, target, own, feet, context);
    /** Lässt Ticks laufen und liefert den ersten Hinweis. */
    const run = (ticks: number, pressed: boolean, target: number, own: SelfState = self()) => {
      for (let i = 0; i < ticks; i++) {
        const notice = step(pressed, target, own);
        if (notice) return notice.key;
      }
      return null;
    };
    return {
      feedback,
      state,
      step,
      run,
      move: (x: number) => (feet = { ...feet, x }),
      tick: () => tick,
    };
  }
  const opening = (left: number, target = BOX) =>
    self({ activity: Activity.Open, activityLeft: left, activityTarget: target });

  it('meldet nichts, wenn die Tür schaltet', () => {
    const { step, run, state } = setup();
    expect(step(true, DOOR)).toBeNull();
    state.doors.set(DOOR, true);
    expect(run(DENY_WAIT_TICKS + 10, false, 0)).toBeNull();
  });

  it('nennt die Abklingzeit, wenn die Tür nach dem Druck nicht schaltet', () => {
    const { step, run } = setup();
    step(true, DOOR);
    // Antippen genügt bei einer Tür: Das Loslassen ändert nichts am Versuch.
    expect(run(DENY_WAIT_TICKS - 2, false, 0)).toBeNull();
    expect(run(5, false, 0)).toBe('door.busy');
    // Nur einmal pro Versuch.
    expect(run(60, false, 0)).toBeNull();
  });

  it('nennt die Figur in der Tür, wenn das Schließen scheitert', () => {
    const { step, run } = setup({ doors: new Map([[DOOR, true]]), blocked: true });
    step(true, DOOR);
    expect(run(DENY_WAIT_TICKS + 5, true, DOOR)).toBe('door.blocked');
    // Beim Öffnen steht nie jemand im Weg: Dann bleibt nur die Abklingzeit.
    const other = setup({ blocked: true });
    other.step(true, DOOR);
    expect(other.run(DENY_WAIT_TICKS + 5, true, DOOR)).toBe('door.busy');
  });

  it('erklärt, warum direkt nach einem Schuss kein Versteck aufgeht', () => {
    const { feedback, step, run, tick } = setup();
    feedback.noteShot(tick());
    step(true, SPOT);
    expect(run(DENY_WAIT_TICKS + 5, true, SPOT)).toBe('hide.cooldown');
    // Ohne Schuss in den letzten 3 Sekunden bleibt nur die allgemeine Meldung.
    const later = setup();
    later.feedback.noteShot(later.tick() - HIDE_AFTER_EFFECT_TICKS - 1);
    later.step(true, SPOT);
    expect(later.run(DENY_WAIT_TICKS + 5, true, SPOT)).toBe('interact.denied');
  });

  it('meldet nichts, wenn ein Container nur angetippt wird', () => {
    const { step, run } = setup();
    step(true, BOX);
    expect(run(DENY_WAIT_TICKS + 30, false, 0)).toBeNull();
  });

  it('meldet nichts, wenn die Interaktion zu Ende läuft', () => {
    const { step, run } = setup();
    step(true, BOX);
    for (const left of [15, 12, 9, 6, 3, 1]) expect(step(true, BOX, opening(left))).toBeNull();
    expect(run(DENY_WAIT_TICKS + 10, true, BOX)).toBeNull();
  });

  it('nennt beim Abbruch den wahrscheinlichsten Grund', () => {
    const released = setup();
    released.step(true, BOX);
    released.step(true, BOX, opening(15));
    expect(released.step(false, 0)?.key).toBe('interact.cancelReleased');

    const hit = setup();
    hit.step(true, BOX);
    hit.step(true, BOX, opening(15));
    hit.feedback.noteDamage();
    expect(hit.step(true, BOX)?.key).toBe('interact.cancelDamage');

    const moved = setup();
    moved.step(true, BOX);
    moved.step(true, BOX, opening(15));
    moved.move(INTERACT.moveCancel + 0.1);
    expect(moved.step(true, BOX)?.key).toBe('interact.cancelMoved');

    for (const [probe, key] of [
      ['gone', 'interact.cancelTarget'],
      ['range', 'interact.cancelRange'],
      ['sight', 'interact.cancelSight'],
      ['ok', 'interact.cancelStatus'],
    ] as const) {
      const scene = setup({ probe });
      scene.step(true, BOX);
      scene.step(true, BOX, opening(15));
      expect(scene.step(true, BOX)?.key, probe).toBe(key);
    }

    const stunned = setup();
    stunned.step(true, BOX);
    stunned.step(true, BOX, opening(15));
    expect(stunned.step(true, BOX, self({ status: PlayerStatus.Stunned }))?.key).toBe(
      'interact.cancelStatus',
    );
  });

  it('unterscheidet "hinausgeworfen" vom eigenen Verlassen', () => {
    const hidden = self({ hidePhase: HidePhase.Hidden, hideSpot: SPOT });
    const leaving = self({
      hidePhase: HidePhase.Leaving,
      hideSpot: SPOT,
      activity: Activity.LeaveHide,
      activityLeft: 6,
      activityTarget: SPOT,
    });
    const thrown = setup();
    thrown.run(40, false, 0, hidden);
    expect(thrown.step(false, 0, leaving)?.key).toBe('hide.thrownOut');

    const own = setup();
    own.run(40, false, 0, hidden);
    own.step(true, 0, hidden);
    expect(own.step(true, 0, leaving)).toBeNull();
    // Das Verlassen läuft immer zu Ende: kein "abgebrochen" danach.
    expect(own.run(40, false, 0)).toBeNull();
  });

  it('beginnt nach einer neuen Verbindung ohne alte Versuche', () => {
    const { feedback, step, run } = setup();
    step(true, DOOR);
    feedback.reset();
    expect(run(DENY_WAIT_TICKS + 10, false, 0)).toBeNull();
  });
});

describe('Blick durch den Sehschlitz', () => {
  const slit: HideSpotDef['slit'] = {
    origin: [0, 1.5, 0],
    yaw: 32768,
    halfAngle: 5461,
    halfPitch: 2731,
  };
  const HALF_ANGLE = (5461 / 65536) * Math.PI * 2;
  const HALF_PITCH = (2731 / 65536) * Math.PI * 2;

  it('lässt den Blick innerhalb des Kegels, wie er ist', () => {
    const view = clampToSlit(Math.PI + 0.2, -0.1, slit);
    expect(view.yaw).toBeCloseTo(Math.PI + 0.2, 6);
    expect(view.pitch).toBeCloseTo(-0.1, 6);
  });

  it('hält den Blick im Kegel, egal wohin die Maus dreht', () => {
    for (let yaw = -20; yaw <= 20; yaw += 0.37) {
      for (const pitch of [-2, -0.3, 0, 0.3, 2]) {
        const view = clampToSlit(yaw, pitch, slit);
        let diff = view.yaw - Math.PI;
        diff -= Math.round(diff / (Math.PI * 2)) * Math.PI * 2;
        expect(Math.abs(diff)).toBeLessThanOrEqual(HALF_ANGLE + 1e-9);
        expect(Math.abs(view.pitch)).toBeLessThanOrEqual(HALF_PITCH + 1e-9);
        expect(view.yaw).toBeGreaterThanOrEqual(0);
        expect(view.yaw).toBeLessThan(Math.PI * 2 + 1e-9);
      }
    }
  });

  it('bleibt am nächsten Rand stehen und übersteht ungültige Werte', () => {
    expect(clampToSlit(Math.PI + 1, 0, slit).yaw).toBeCloseTo(Math.PI + HALF_ANGLE, 6);
    expect(clampToSlit(Math.PI - 1, 0, slit).yaw).toBeCloseTo(Math.PI - HALF_ANGLE, 6);
    // Ein Schlitz nach Norden (Yaw 0): Der Kegel liegt um den Sprung von 2π auf 0.
    const north = { ...slit, yaw: 0 };
    expect(clampToSlit(Math.PI * 2 - 0.1, 0, north).yaw).toBeCloseTo(Math.PI * 2 - 0.1, 6);
    expect(clampToSlit(0.1, 0, north).yaw).toBeCloseTo(0.1, 6);
    expect(clampToSlit(Number.NaN, Number.NaN, slit)).toEqual({ yaw: Math.PI, pitch: 0 });
  });
});

describe('Ziele in der Stadt (M5)', () => {
  const objects = new LevelObjects(LEVEL);
  const pedestrian = (id: number, activity: Activity = Activity.None): RemoteEntity => ({
    ...figure(id, PlayerStatus.Alive, 3),
    tier: NPC_MIN_TIER,
    activity,
  });
  const garage: ObjectRecord = {
    id: GARAGE_ID_BASE,
    kind: ObjectKind.Garage,
    state: 0,
    garageType: GarageType.Police,
    x: quantizePos(1),
    y: quantizePos(0),
    z: quantizePos(1),
    yaw: 0,
  };
  const spike: ObjectRecord = {
    id: SPIKE_ID_BASE + 5,
    kind: ObjectKind.SpikeStrip,
    state: 1,
    x: quantizePos(1),
    y: quantizePos(0),
    z: quantizePos(0),
    yaw: 0,
  };

  it('nimmt Garage und Nagelgurt nur mit Datensatz des Servers', () => {
    const out: ObjectTarget[] = [];
    objects.collect(
      ORIGIN,
      new Map<number, ObjectRecord>([
        [garage.id, garage],
        [spike.id, spike],
      ]),
      out,
    );
    expect(out.map((target) => target.kind).sort()).toEqual(['garage', 'hideSpot', 'spike']);
    objects.collect(ORIGIN, new Map(), out);
    expect(out.map((target) => target.kind)).toEqual(['hideSpot']);
    expect(targetKindOf(GARAGE_ID_BASE)).toBe('garage');
    expect(targetKindOf(SPIKE_ID_BASE)).toBe('spike');
  });

  it('bietet Taschendiebstahl nur der Crew an und nur an Passanten, die nicht fliehen', () => {
    const remotes = [
      pedestrian(500),
      pedestrian(501, Activity.Flee),
      // Ein Spieler mit Waffe sieht nie wie ein Passant aus.
      {
        ...figure(502, PlayerStatus.Alive, 3),
        look: packLook({ weapon: 1, outfit: 3, loot: LootTier.None, hot: false, heat: 0 }),
        tier: NPC_MIN_TIER,
      },
      // Stufe 0 heißt: nah und wichtig, also kein Passant.
      figure(503, PlayerStatus.Alive, 3),
    ];
    expect(pickpocketFigures('crew', self(), remotes).map((entity) => entity.id)).toEqual([500]);
    expect(pickpocketFigures('police', self(), remotes)).toEqual([]);
    expect(pickpocketFigures('crew', self({ status: PlayerStatus.Stunned }), remotes)).toEqual([]);
    const seated = self({ seat: { vehicle: 300, seat: 0, model: 2, flags: 0 } });
    expect(pickpocketFigures('crew', seated, remotes)).toEqual([]);
    const hint = describeTarget(
      { id: 500, kind: 'player', distance: 1 },
      { objects, records: new Map(), remotes, nameOf: () => undefined, side: 'crew' },
    );
    expect(hint?.action.key).toBe('interact.hintPickpocket');
  });

  it('zeigt am Nagelgurt nur der Polizei einen Hinweis und am Fahrzeug nur mit bekanntem Aussehen', () => {
    const context = (side: 'crew' | 'police') => ({
      objects,
      records: new Map<number, ObjectRecord>([
        [spike.id, spike],
        [garage.id, garage],
      ]),
      remotes: [],
      nameOf: () => undefined,
      side,
      vehicleLooks: new Map([
        [
          700,
          packVehicleLook({
            paint: 0,
            siren: false,
            light: false,
            flat: 0,
            damage: 0,
            tier: 0,
            mine: true,
            seizable: false,
          }),
        ],
      ]),
    });
    const spikeTarget = { id: spike.id, kind: 'spike' as const, distance: 1 };
    expect(describeTarget(spikeTarget, context('crew'))).toBeNull();
    expect(describeTarget(spikeTarget, context('police'))?.action.key).toBe('interact.hintSpike');
    const garageHint = describeTarget(
      { id: garage.id, kind: 'garage', distance: 1 },
      context('police'),
    );
    expect(garageHint?.name).toEqual({ key: 'garage.police' });
    expect(
      describeTarget({ id: 700, kind: 'vehicle', distance: 1 }, context('crew'))?.action.key,
    ).toBe('interact.hintEnter');
    // Ein Handle ohne Datensatz ist kein Ziel: Der Client nennt nie eine ID, die er nicht kennt.
    expect(describeTarget({ id: 701, kind: 'vehicle', distance: 1 }, context('crew'))).toBeNull();
  });

  it('kennt die Dauer von Kurzschließen, Taschendiebstahl und Nagelgurt', () => {
    expect(activityTicks(Activity.Hotwire, 0, new Map())).toBe(150);
    expect(activityTicks(Activity.Pickpocket, 0, new Map())).toBe(60);
    expect(activityTicks(Activity.SpikeStrip, 0, new Map())).toBe(60);
  });
});
