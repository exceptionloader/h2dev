import {
  ACTION_OK,
  ActionError,
  ArrestKind,
  Button,
  EventType,
  Faction,
  FeedKind,
  HitZone,
  LootTier,
  PlayerStatus,
  SelfFlag,
  ShotImpact,
  emptyCarry,
  emptyDrive,
  emptyPolice,
  emptySeat,
  emptyExtract,
  packLook,
  type SelfState,
  type ShotEvent,
} from '@heatrush/protocol';
import { WEAPONS, WeaponId, nextBurst, recoilOffset } from '@heatrush/sim';
import { describe, expect, it } from 'vitest';
import {
  ACTION_ERROR_KEYS,
  CUFF_HOLD_TICKS,
  DAMAGE_MARK_MS,
  DRAW_TICKS,
  DamageMarks,
  FEED_MS,
  FeedLog,
  HoldTracker,
  MAX_TRACER_LENGTH,
  Shake,
  ShotPredictor,
  actionErrorKey,
  ammoWarning,
  cuffTarget,
  downedScreen,
  feedMessage,
  hitMarkerKind,
  relativeYaw,
  shotSegment,
  surrenderHint,
  type ServerView,
} from '../src/combat-model';
import { readTable } from './text-scan';

const SMG_SLOT = 1;
const PISTOL_SLOT = 0;
const SMG = WEAPONS[WeaponId.Smg];
const PISTOL = WEAPONS[WeaponId.Pistol];

function self(overrides: Partial<SelfState> = {}): SelfState {
  return {
    state: { x: 0, y: 0, z: 0, vx: 0, vy: 0, vz: 0, flags: 0 },
    health: 100,
    status: PlayerStatus.Alive,
    statusTicks: 0,
    heat: 0,
    slot: SMG_SLOT,
    ammo: SMG.magazine,
    reserve: SMG.reserve,
    burst: 0,
    flags: 0,
    activity: 0,
    activityLeft: 0,
    activityTarget: 0,
    hideSpot: 0,
    hidePhase: 0,
    // Seit Protokoll 4 (M4): Beute, Extraction und Ladungen.
    carry: emptyCarry(),
    extract: emptyExtract(),
    charges: 0,
    // Seit Protokoll 5 (M5): Sitz, Fahrzeugzustand und Polizei-Werkzeuge.
    seat: emptySeat(),
    drive: emptyDrive(),
    police: emptyPolice(),
    ...overrides,
  };
}

function view(selfTick: number, overrides: Partial<SelfState> = {}): ServerView {
  return { self: self(overrides), selfTick, side: 'crew' };
}

/** Lässt die Vorhersage über mehrere Ticks laufen und liefert die Ticks mit Schuss. */
function run(
  predictor: ShotPredictor,
  from: number,
  to: number,
  buttons: number | ((tick: number) => number),
  serverView: ServerView,
  slot = SMG_SLOT,
): number[] {
  const fired: number[] = [];
  for (let tick = from; tick <= to; tick++) {
    const pressed = typeof buttons === 'number' ? buttons : buttons(tick);
    if (predictor.sample(tick, pressed, slot, serverView).fired) fired.push(tick);
  }
  return fired;
}

describe('Vorhersage eigener Schüsse (rein kosmetisch)', () => {
  it('zeigt Schuss und Rückstoß sofort, bevor ein Snapshot sie bestätigt', () => {
    const predictor = new ShotPredictor();
    const server = view(100);
    expect(run(predictor, 101, 106, Button.Fire, server)).toEqual([101, 103, 105]);
    const aim = predictor.aimOffset(server);
    expect(aim.weapon).toBe(SMG);
    expect(aim.burst).toBe(3);
    expect({ yaw: aim.yaw, pitch: aim.pitch }).toEqual(recoilOffset(SMG, 3));
  });

  it('übernimmt den Feuerstoß des Servers, wenn er anders entschieden hat', () => {
    const predictor = new ShotPredictor();
    run(predictor, 101, 106, Button.Fire, view(100));
    // Der Server hat bis Tick 104 keinen Schuss abgegeben (zum Beispiel noch beim Nachladen).
    const corrected = view(104, { burst: 0 });
    expect(predictor.aimOffset(corrected).burst).toBe(1);
    expect(predictor.aimOffset(view(106, { burst: 0 })).burst).toBe(0);
  });

  it('rechnet den Feuerstoß nach denselben Regeln wie der Server', () => {
    // Referenz: Ablauf pro Tick wie in docs/design/M2.md 3.4 (Erholung, Abklingzeit, Abzug).
    let seed = 7;
    const random = (): number => {
      seed = (seed * 1103515245 + 12345) % 2147483648;
      return seed / 2147483648;
    };
    for (const [slot, weapon] of [
      [SMG_SLOT, SMG],
      [PISTOL_SLOT, PISTOL],
    ] as const) {
      const predictor = new ShotPredictor();
      let burst = 0;
      let sinceShot = 1000;
      let cooldown = 0;
      let held = false;
      // Der Snapshot hinkt wie im Spiel einige Ticks hinterher.
      const lag = 6;
      const bursts: number[] = [0];
      const shotsUpTo: number[] = [0];
      for (let tick = 1; tick <= 400; tick++) {
        const fire = random() < 0.6;
        const selfTick = Math.max(0, tick - lag);
        const server = view(selfTick, {
          slot,
          ammo: 255 - shotsUpTo[selfTick]!,
          reserve: 0,
          burst: bursts[selfTick]!,
        });
        if (cooldown > 0) cooldown--;
        sinceShot++;
        burst = nextBurst(weapon, burst, sinceShot, false);
        const shotBurst = burst;
        const trigger = fire && (weapon.automatic || !held);
        const serverFires = trigger && cooldown === 0;
        expect(predictor.aimOffset(server).burst).toBe(shotBurst);
        const prediction = predictor.sample(tick, fire ? Button.Fire : 0, slot, server);
        expect(prediction.fired).toBe(serverFires);
        if (serverFires) {
          expect(prediction.burst).toBe(shotBurst);
          burst = nextBurst(weapon, burst, sinceShot, true);
          sinceShot = 0;
          cooldown = weapon.fireIntervalTicks;
          held = true;
        }
        if (!fire) held = false;
        bursts.push(burst);
        shotsUpTo.push(shotsUpTo[tick - 1]! + (serverFires ? 1 : 0));
      }
    }
  });

  it('braucht bei halbautomatischen Waffen für jeden Schuss einen neuen Tastendruck', () => {
    const predictor = new ShotPredictor();
    const server = view(0, { slot: PISTOL_SLOT, ammo: 12 });
    expect(run(predictor, 1, 30, Button.Fire, server, PISTOL_SLOT)).toEqual([1]);
    // Loslassen und neu drücken, nach der Abklingzeit.
    expect(run(predictor, 31, 31, 0, server, PISTOL_SLOT)).toEqual([]);
    expect(run(predictor, 32, 40, Button.Fire, server, PISTOL_SLOT)).toEqual([32]);
  });

  it('zeigt nie mehr Schüsse, als Munition im Magazin ist', () => {
    const predictor = new ShotPredictor();
    const server = view(0, { ammo: 2, reserve: 0 });
    expect(run(predictor, 1, 40, Button.Fire, server)).toEqual([1, 3]);
  });

  it('klickt bei leerem Magazin einmal pro Tastendruck und schießt nicht', () => {
    const predictor = new ShotPredictor();
    const server = view(0, { ammo: 0, reserve: 0 });
    const clicks: number[] = [];
    for (let tick = 1; tick <= 20; tick++) {
      const buttons = tick === 10 ? 0 : Button.Fire;
      const prediction = predictor.sample(tick, buttons, SMG_SLOT, server);
      expect(prediction.fired).toBe(false);
      if (prediction.dryFire) clicks.push(tick);
    }
    expect(clicks).toEqual([1, 11]);
  });

  it('lädt bei leerem Magazin mit Reserve nach und schießt erst danach wieder', () => {
    const predictor = new ShotPredictor();
    const server = view(0, { ammo: 0, reserve: 30 });
    const first = predictor.sample(1, Button.Fire, SMG_SLOT, server);
    expect(first.dryFire).toBe(true);
    expect(predictor.reloadProgress(server)).toBeCloseTo(1 / SMG.reloadTicks, 6);
    const fired = run(predictor, 2, 1 + SMG.reloadTicks + 2, Button.Fire, server);
    // Nachladen endet in Tick 1 + reloadTicks, das Magazin ist dann aus der Reserve voll.
    expect(fired).toEqual([1 + SMG.reloadTicks, 1 + SMG.reloadTicks + 2]);
  });

  it('wartet beim Nachladen, das nur der Server meldet, auf dessen Snapshot', () => {
    const predictor = new ShotPredictor();
    const reloading = view(0, { flags: SelfFlag.Reloading, ammo: 0 });
    expect(run(predictor, 1, 10, Button.Fire, reloading)).toEqual([]);
    expect(Number.isNaN(predictor.reloadProgress(reloading))).toBe(true);
    expect(run(predictor, 11, 11, Button.Fire, view(10, { ammo: 30 }))).toEqual([11]);
  });

  it('beginnt nach einem Waffenwechsel neu und wartet die Zeit zum Ziehen ab', () => {
    const predictor = new ShotPredictor();
    run(predictor, 1, 5, Button.Fire, view(0));
    const switched = view(5, { slot: PISTOL_SLOT, ammo: 12, burst: 0 });
    // Halbautomatisch: Der gehaltene Abzug der alten Waffe zählt nicht als neuer Druck.
    expect(run(predictor, 6, 6 + DRAW_TICKS, Button.Fire, switched, PISTOL_SLOT)).toEqual([]);
    const pressed = (tick: number) => (tick === 7 + DRAW_TICKS ? 0 : Button.Fire);
    const fired = run(predictor, 7 + DRAW_TICKS, 9 + DRAW_TICKS, pressed, switched, PISTOL_SLOT);
    expect(fired).toEqual([8 + DRAW_TICKS]);
    // Neu drücken während der Zeit zum Ziehen: Der Schuss fällt erst danach.
    const fresh = new ShotPredictor();
    run(fresh, 1, 1, 0, view(0));
    const early = run(fresh, 2, 2 + DRAW_TICKS, Button.Fire, switched, PISTOL_SLOT);
    expect(early).toEqual([2 + DRAW_TICKS]);
    expect(predictor.aimOffset(switched).weapon).toBe(PISTOL);
  });

  it('sagt ohne bestätigten Slot, ohne Leben oder mit alten Ticks nichts voraus', () => {
    const predictor = new ShotPredictor();
    expect(run(predictor, 1, 3, Button.Fire, view(0, { slot: PISTOL_SLOT }))).toEqual([]);
    expect(run(predictor, 4, 6, Button.Fire, view(0, { status: PlayerStatus.Dead }))).toEqual([]);
    expect(predictor.aimOffset(view(0, { status: PlayerStatus.Dead }))).toMatchObject({
      yaw: 0,
      pitch: 0,
    });
    expect(predictor.sample(6, Button.Fire, SMG_SLOT, view(0)).fired).toBe(false);
    expect(predictor.sample(Number.NaN, Button.Fire, SMG_SLOT, view(0)).fired).toBe(false);
    expect(predictor.sample(7, Button.Fire, SMG_SLOT, { ...view(0), side: null }).fired).toBe(
      false,
    );
  });

  it('vergisst bei reset() alles aus dem alten Leben', () => {
    const predictor = new ShotPredictor();
    run(predictor, 1, 5, Button.Fire, view(0));
    predictor.reset();
    expect(predictor.aimOffset(view(0)).burst).toBe(0);
    expect(run(predictor, 1, 1, Button.Fire, view(0))).toEqual([1]);
  });
});

describe('Halten (Ergeben, Handschellen)', () => {
  it('zählt nur durchgehendes Halten auf dasselbe Ziel', () => {
    const hold = new HoldTracker(CUFF_HOLD_TICKS);
    for (let i = 0; i < 30; i++) hold.update(true, 7);
    expect(hold.progress).toBeCloseTo(0.5, 6);
    hold.update(true, 8);
    expect(hold.progress).toBeCloseTo(1 / CUFF_HOLD_TICKS, 6);
    hold.update(false);
    expect(hold.progress).toBe(0);
    for (let i = 0; i < 500; i++) hold.update(true, 8);
    expect(hold.progress).toBe(1);
  });

  it('zeigt das Ergeben nur der Crew, und mit Heat 0 nur den Hinweis', () => {
    const alive = self({ heat: 2 });
    expect(surrenderHint(Button.Surrender, 'crew', alive)).toBe('holding');
    expect(surrenderHint(Button.Surrender, 'crew', self({ heat: 0 }))).toBe('needHeat');
    expect(surrenderHint(Button.Surrender, 'police', alive)).toBe('none');
    expect(surrenderHint(Button.Surrender | Button.Fire, 'crew', alive)).toBe('none');
    expect(surrenderHint(0, 'crew', alive)).toBe('none');
    expect(surrenderHint(Button.Surrender, 'crew', self({ status: PlayerStatus.Dead }))).toBe(
      'none',
    );
  });

  it('zeigt Handschellen nur der Polizei an betäubten oder ergebenen Räubern', () => {
    const entity = (status: PlayerStatus, faction: Faction = Faction.Crew) => ({
      id: 9,
      x: 0,
      y: 0,
      z: 0,
      yaw: 0,
      pitch: 0,
      flags: 0,
      status,
      // Protokoll 3: Die Seite ist kein Feld mehr. Man sieht sie an der Uniform (Outfit ab 32).
      look: packLook({
        weapon: 0,
        outfit: faction === Faction.Police ? 32 : 0,
        loot: LootTier.None,
        hot: false,
        heat: 0,
      }),
      activity: 0 as const,
      left: 0,
      tier: 0,
    });
    const officer = self({ slot: 0 });
    expect(cuffTarget(Button.Interact, 'police', officer, entity(PlayerStatus.Stunned))).toBe(9);
    expect(cuffTarget(Button.Interact, 'police', officer, entity(PlayerStatus.Surrendered))).toBe(
      9,
    );
    expect(cuffTarget(Button.Interact, 'police', officer, entity(PlayerStatus.Alive))).toBe(0);
    expect(
      cuffTarget(Button.Interact, 'police', officer, entity(PlayerStatus.Stunned, Faction.Police)),
    ).toBe(0);
    expect(cuffTarget(Button.Interact, 'crew', officer, entity(PlayerStatus.Stunned))).toBe(0);
    expect(cuffTarget(0, 'police', officer, entity(PlayerStatus.Stunned))).toBe(0);
    expect(cuffTarget(Button.Interact, 'police', officer, undefined)).toBe(0);
  });
});

describe('Rückmeldungen des Servers', () => {
  it('unterscheidet Treffer am Körper, am Kopf und tödliche Treffer', () => {
    expect(hitMarkerKind(HitZone.Torso, false)).toBe('body');
    expect(hitMarkerKind(HitZone.Legs, false)).toBe('body');
    expect(hitMarkerKind(HitZone.Head, false)).toBe('head');
    expect(hitMarkerKind(HitZone.Legs, true)).toBe('lethal');
  });

  it('zeigt die Richtung eines Treffers relativ zur Kamera', () => {
    expect(relativeYaw(0, 0)).toBe(0);
    expect(relativeYaw(16384, 0)).toBeCloseTo(Math.PI / 2, 9);
    expect(relativeYaw(0, 16384)).toBeCloseTo(-Math.PI / 2, 9);
    expect(Math.abs(relativeYaw(32768, 0))).toBeCloseTo(Math.PI, 9);
    expect(relativeYaw(100, 65500)).toBeCloseTo((136 / 65536) * 2 * Math.PI, 9);
    expect(relativeYaw(Number.NaN, 0)).toBe(0);
  });

  it('kennt vom Schützen nur die Richtung, nie die Position', () => {
    // Die Marke speichert genau das, was das Ereignis Damage enthält: Richtung und Menge.
    const marks = new DamageMarks();
    marks.add(8000, 25, 1000);
    const [visible] = marks.visible(1000);
    expect(Object.keys(visible!.mark).sort()).toEqual(['amount', 'fromYaw', 'startMs']);
    expect(marks.visible(1000 + DAMAGE_MARK_MS)).toEqual([]);
  });

  it('meldet nur empfangene Ereignisse am Rand, keine Liste aller Tode', () => {
    const names = (id: number) => (id === 4 ? 'Mara' : undefined);
    expect(feedMessage({ type: EventType.Died, victim: 4 }, 1, names)).toEqual({
      key: 'combat.feedDied',
      params: { name: 'Mara' },
    });
    expect(feedMessage({ type: EventType.Died, victim: 1 }, 1, names)?.key).toBe(
      'combat.feedYouDied',
    );
    expect(feedMessage({ type: EventType.Stunned, victim: 5 }, 1, names)).toEqual({
      key: 'combat.feedStunned',
      params: { name: '#5' },
    });
    expect(
      feedMessage({ type: EventType.Arrested, suspect: 4, kind: ArrestKind.Taser }, 1, names)?.key,
    ).toBe('combat.feedArrestedTaser');
    expect(
      feedMessage({ type: EventType.Arrested, suspect: 4, kind: ArrestKind.Surrender }, 1, names)
        ?.key,
    ).toBe('combat.feedArrestedSurrender');
    // Meldungen an Beteiligte und ihr Team tragen Spielnamen, aber keinen Ort.
    expect(
      feedMessage(
        { type: EventType.Feed, kind: FeedKind.Knockout, actor: 'Anna', subject: 'Ben' },
        1,
        names,
      ),
    ).toEqual({ key: 'feed.knockout', params: { actor: 'Anna', subject: 'Ben' } });
    expect(
      feedMessage(
        { type: EventType.Feed, kind: FeedKind.Knockout, actor: '', subject: 'Ben' },
        1,
        names,
      ),
    ).toEqual({ key: 'feed.knockoutNoActor', params: { subject: 'Ben' } });
    expect(
      feedMessage(
        { type: EventType.Feed, kind: FeedKind.Arrested, actor: 'Cem', subject: 'Ben' },
        1,
        names,
      )?.key,
    ).toBe('feed.arrested');
    expect(
      feedMessage(
        { type: EventType.Feed, kind: FeedKind.Arrested, actor: '', subject: 'Ben' },
        1,
        names,
      )?.key,
    ).toBe('feed.arrestedNoActor');
    // Geräusche und der Inhalt eines Containers haben eigene Anzeigen.
    expect(
      feedMessage({ type: EventType.Sound, kind: 1, sector: 3, range: 1, volume: 2 }, 1, names),
    ).toBeNull();
    expect(
      feedMessage({ type: EventType.Contents, object: 0xe000, items: [1] }, 1, names),
    ).toBeNull();
    // Schüsse, Treffer und Schaden stehen nicht in den Meldungen.
    expect(feedMessage({ type: EventType.Damage, amount: 5, fromYaw: 0 }, 1, names)).toBeNull();
    expect(
      feedMessage({ type: EventType.HitConfirm, zone: HitZone.Head, lethal: true }, 1, names),
    ).toBeNull();
  });

  it('hält höchstens fünf Meldungen für sechs Sekunden', () => {
    const feed = new FeedLog();
    for (let i = 0; i < 7; i++) feed.push({ key: 'combat.feedYouDied' }, i);
    expect(feed.visible(10)).toHaveLength(5);
    expect(feed.visible(6 + FEED_MS)).toHaveLength(0);
  });

  it('hat für jeden Fehlercode einer Aktion einen Text in beiden Sprachen', () => {
    const de = readTable('de');
    const en = readTable('en');
    for (const code of Object.values(ActionError)) {
      const key = actionErrorKey(code);
      expect(key).toBe(ACTION_ERROR_KEYS[code]);
      expect(Object.hasOwn(de, key!) && Object.hasOwn(en, key!)).toBe(true);
    }
    expect(actionErrorKey(ACTION_OK)).toBeNull();
  });

  it('zeigt Tod mit Restzeit und erst danach den Wiedereinstieg, die Zelle ohne Knopf', () => {
    expect(downedScreen(self({ status: PlayerStatus.Dead, statusTicks: 61 }))).toEqual({
      kind: 'dead',
      seconds: 3,
      canRespawn: false,
    });
    expect(downedScreen(self({ status: PlayerStatus.Dead, statusTicks: 0 }))).toEqual({
      kind: 'dead',
      seconds: null,
      canRespawn: true,
    });
    expect(downedScreen(self({ status: PlayerStatus.Jailed, statusTicks: 600 }))).toEqual({
      kind: 'jailed',
      seconds: 20,
      canRespawn: false,
    });
    expect(downedScreen(self({ status: PlayerStatus.Stunned, statusTicks: 30 }))).toBeNull();
    expect(downedScreen(null)).toBeNull();
  });

  it('warnt bei wenig und ohne Munition', () => {
    expect(ammoWarning(SMG, self({ ammo: 30 }), false)).toBe('none');
    expect(ammoWarning(SMG, self({ ammo: 8 }), false)).toBe('low');
    expect(ammoWarning(SMG, self({ ammo: 0, reserve: 10 }), false)).toBe('empty');
    expect(ammoWarning(SMG, self({ ammo: 0, reserve: 0 }), false)).toBe('out');
    expect(ammoWarning(SMG, self({ ammo: 0, reserve: 10 }), true)).toBe('none');
    const taser = WEAPONS[WeaponId.Taser];
    expect(ammoWarning(taser, self({ ammo: 1 }), false)).toBe('none');
  });
});

describe('Spuren und Wackeln', () => {
  const shot: ShotEvent = {
    type: EventType.Shot,
    shooter: 3,
    weapon: 2,
    ox: 0,
    oy: 1.4,
    oz: 0,
    ex: 0,
    ey: 1.4,
    ez: 20,
    impact: ShotImpact.World,
  };

  it('zeichnet eine Spur vom Ursprung zum Endpunkt des Ereignisses', () => {
    expect(shotSegment(shot)).toEqual({
      from: { x: 0, y: 1.4, z: 0 },
      to: { x: 0, y: 1.4, z: 20 },
    });
  });

  it('zeichnet nichts bei unbrauchbaren Werten vom Server', () => {
    expect(shotSegment({ ...shot, ez: Number.POSITIVE_INFINITY })).toBeNull();
    expect(shotSegment({ ...shot, ox: Number.NaN })).toBeNull();
    expect(shotSegment({ ...shot, ez: MAX_TRACER_LENGTH + 1 })).toBeNull();
  });

  it('wackelt kurz und hört von selbst auf', () => {
    const shake = new Shake();
    expect(shake.offset(0)).toEqual({ roll: 0, x: 0, y: 0 });
    shake.kick(0.5, 1000);
    const during = shake.offset(1050);
    expect(Math.abs(during.roll) + Math.abs(during.x) + Math.abs(during.y)).toBeGreaterThan(0);
    expect(shake.offset(1000 + Shake.DURATION_MS)).toEqual({ roll: 0, x: 0, y: 0 });
  });
});
