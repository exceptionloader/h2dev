import { FOGTEST_LEVEL, type LevelDef } from '@heatrush/content';
import {
  Button,
  WEATHER_RAMP_TICKS,
  Weather,
  packEnv,
  type Env,
  type InputMessage,
} from '@heatrush/protocol';
import { DAY, SimWorld, VIEW_RANGE, displayRange, steadyEnv, viewRangeAt } from '@heatrush/sim';
import { afterEach, describe, expect, it } from 'vitest';
import {
  DEFAULT_LIMITS,
  Shard,
  type EnvSystem as EnvApi,
  type Player,
  type HeatSystem,
} from '../src/index';
import { EnvSystem } from '../src/systems/env';
import {
  SECRET,
  createHarness,
  type FakeConnection,
  type Harness,
  type HarnessOptions,
} from './helpers';

type Fields = Partial<Omit<InputMessage, 'type' | 'tick'>>;

interface Actor {
  conn: FakeConnection;
  player: Player;
}

/**
 * Nachtstrecke: 600 m ebener Boden ohne Hindernis, 40 m breit. Nur das nördliche Ende
 * (z von 230 bis 290) ist beleuchtet. Hier entscheidet allein die Sichtweite, ob eine Figur
 * übertragen wird: Es gibt keine Wand, hinter der sie stehen könnte.
 */
const STRIP: LevelDef = {
  id: 78,
  name: 'Nachtstrecke',
  killY: -25,
  spawns: [
    { position: [-15, 0.05, -295], yaw: 0, side: 'crew' },
    { position: [15, 0.05, -295], yaw: 0, side: 'police' },
  ],
  boxes: [{ id: 'ground', kind: 'ground', center: [0, -0.5, 0], halfExtents: [20, 0.5, 300] }],
  bounds: { center: [0, 20, 0], halfExtents: [20, 40, 300] },
  lightZones: [{ center: [0, 3, 260], halfExtents: [20, 5, 30] }],
};

const CLEAR_DAY: Env = { weather: Weather.Clear, night: false };
const CLEAR_NIGHT: Env = { weather: Weather.Clear, night: true };
const FLASH = DEFAULT_LIMITS.fog.muzzleFlashTicks;

let h: Harness;
let actors: Actor[] = [];
let env: EnvApi;

/** Nachtstrecke mit der echten Sichtbarkeitsberechnung: Niemand schreibt vor, wer wen sieht. */
async function setup(state: Env, options: HarnessOptions = {}): Promise<void> {
  h = await createHarness({ level: STRIP, env: state, ...options });
  actors = [];
  env = h.system<EnvApi>('env');
}

afterEach(() => h?.dispose());

function join(uid: string, side: 'crew' | 'police' = 'crew'): Actor {
  const conn = h.join(uid, uid, { side });
  const actor = { conn, player: h.player(uid) };
  actors.push(actor);
  return actor;
}

/** Stellt eine Figur auf den Boden (Testabkürzung statt hinlaufen). */
function place(actor: Actor, z: number, x = 0): void {
  actor.player.state = { x, y: 0.05, z, vx: 0, vy: 0, vz: 0, flags: 0 };
}

/** Jede verbundene Figur schickt pro Tick genau eine Eingabe: die aus plan oder eine ohne Tasten. */
function run(count: number, ...plan: (readonly [Actor, Fields])[]): void {
  for (let i = 0; i < count; i++) {
    for (const actor of actors) {
      const fields = plan.find(([who]) => who === actor)?.[1] ?? {};
      h.input(actor.conn, { ...fields, tick: h.shard.currentTick + 1 });
    }
    h.ticks(1);
  }
}

/** Wird target gerade an viewer übertragen? */
const gets = (viewer: Actor, target: Actor): boolean =>
  h.handleOf(viewer.conn, target.player) !== 0;

// ---------------------------------------------------------------------------

describe('Zustand des Shards (docs/design/M3.md 4.10)', () => {
  it('ist ohne Angabe klar und Tag, und der Client erfährt ihn mit Env nach Welcome', async () => {
    await setup(CLEAR_DAY, { env: undefined as unknown as Env });
    // Seit M5 ist der Zustand EnvState (docs/design/M5.md 2.3): Tageszeit ab Tick 0, festes Wetter.
    expect(env.current()).toEqual(steadyEnv(Weather.Clear, 0, 0));
    expect(env.isNight()).toBe(false);
    const first = join('a').conn;
    expect(first.welcome()!.levelHash).toBe(0);
    expect(first.envs()).toEqual([{ type: 'env', ...steadyEnv(Weather.Clear, 0, 0) }]);
    // Env kommt direkt nach Welcome und Round, vor dem ersten Snapshot.
    const types = first.sent.map((m) => m.type);
    expect(types.slice(0, 3)).toEqual(['welcome', 'round', 'env']);
    h.dispose();

    await setup({ weather: Weather.Fog, night: true });
    expect(env.current()).toEqual(steadyEnv(Weather.Fog, DAY.midnight, 0));
    expect(env.isNight()).toBe(true);
    const message = join('a').conn.env()!;
    expect(packEnv({ weather: message.weather, night: true })).toBe(
      packEnv({ weather: Weather.Fog, night: true }),
    );
    // Der Client blendet danach kurz vor der Übertragungsdistanz in Dunst aus.
    expect(displayRange(message, h.shard.currentTick, true)).toBeCloseTo(0.9 * VIEW_RANGE.fog);
  });

  it('schickt Env alle 900 Ticks an alle, mit dem Stand dieses Ticks', async () => {
    await setup(CLEAR_DAY);
    const a = join('a');
    const before = a.conn.envs().length;
    const start = h.shard.currentTick;
    const next = Math.ceil((start + 1) / 900) * 900;
    run(next - start + 1, [a, {}]);
    expect(a.conn.envs().length).toBe(before + 1);
    // Das nächste Wetter steht nie darin: nur Stand, Ausgangswetter und Restdauer.
    expect(Object.keys(a.conn.env()!).sort()).toEqual(
      ['dayPhase', 'from', 'rampLeft', 'tick', 'type', 'weather'].sort(),
    );
  });

  it('bleibt für die ganze Runde fest und lässt sich über current() nicht verstellen', async () => {
    await setup({ weather: Weather.Rain, night: true });
    const a = join('a');
    const current = env.current();
    expect(Object.isFrozen(current)).toBe(true);
    expect(() => {
      (current as { weather: number }).weather = Weather.Clear;
    }).toThrow(TypeError);
    place(a, 0);
    run(300, [a, { moveZ: 127, buttons: Button.Sprint | Button.Fire }]);
    // Dasselbe Objekt in jedem Tick: Die Abfrage legt im Tick nichts an.
    expect(env.current()).toBe(current);
    expect(env.current()).toEqual(steadyEnv(Weather.Rain, DAY.midnight, 0));
    expect(env.isNight()).toBe(true);
  });

  it('lehnt einen ungültigen Zustand beim Start ab, nicht erst im Tick', async () => {
    expect(() => new EnvSystem({ weather: 3 as Weather, night: false })).toThrow(RangeError);
    expect(() => new EnvSystem({ weather: -1 as Weather, night: false })).toThrow(RangeError);
    expect(() => new EnvSystem({ weather: Weather.Fog, night: 1 as unknown as boolean })).toThrow(
      RangeError,
    );
    // Eine Kopie: Wer das übergebene Objekt später ändert, ändert den Shard nicht.
    const given = { weather: Weather.Fog as Weather, night: true };
    const system = new EnvSystem(given);
    given.night = false;
    given.weather = Weather.Clear;
    expect(system.current()).toEqual(steadyEnv(Weather.Fog, DAY.midnight, 0));

    const sim = await SimWorld.create(STRIP);
    try {
      expect(
        () =>
          new Shard({
            sim,
            sessionSecret: SECRET,
            maxPlayers: 8,
            env: { weather: 9 as Weather, night: false },
          }),
      ).toThrow(RangeError);
    } finally {
      sim.dispose();
    }
    await setup(CLEAR_DAY);
  });
});

// ---------------------------------------------------------------------------

describe('viewRange: Wetter, Nacht, Licht (Prompt 8.2 Punkt 1)', () => {
  it.each([
    ['klar', 250, Weather.Clear],
    ['Regen', 120, Weather.Rain],
    ['Nebel', 120, Weather.Fog],
  ] as const)('%s: am Tag %d m, nachts ohne Licht 60 m', async (_name, range, weather) => {
    await setup({ weather, night: false });
    const a = join('a');
    place(a, 0);
    expect(env.viewRange(a.player)).toBe(range);
    // Am Tag spielt Licht keine Rolle.
    place(a, 260);
    expect(env.viewRange(a.player)).toBe(range);
    h.dispose();

    await setup({ weather, night: true });
    const b = join('b');
    place(b, 0);
    expect(env.viewRange(b.player)).toBe(60);
    // In der beleuchteten Zone so weit wie am Tag, aber nie weiter, als das Wetter erlaubt.
    place(b, 260);
    expect(env.viewRange(b.player)).toBe(range);
  });

  it('beleuchtet ist, wer in der Zone steht: Rand, Höhe und der Betrachter zählen nicht', async () => {
    await setup(CLEAR_NIGHT);
    const a = join('a');
    const rangeAt = (x: number, y: number, z: number): number => {
      a.player.state = { x, y, z, vx: 0, vy: 0, vz: 0, flags: 0 };
      return env.viewRange(a.player);
    };
    expect(rangeAt(0, 0.05, 229.9)).toBe(60);
    expect(rangeAt(0, 0.05, 230.1)).toBe(250);
    expect(rangeAt(19.9, 0.05, 289.9)).toBe(250);
    expect(rangeAt(0, 0.05, 290.1)).toBe(60);
    // Über der Zone (ein Dach, ein Sprung von weit oben) ist es dunkel.
    expect(rangeAt(0, 7.9, 260)).toBe(250);
    expect(rangeAt(0, 8.1, 260)).toBe(60);
    // Eine Position ohne Sinn ist nie beleuchtet.
    expect(rangeAt(Number.NaN, 0.05, 260)).toBe(60);
  });

  it('kennt die beleuchteten Zonen des Blockviertels: Hauptstraße hell, Seitenstraße dunkel', async () => {
    h = await createHarness({ level: FOGTEST_LEVEL, env: CLEAR_NIGHT, visible: () => true });
    actors = [];
    env = h.system<EnvApi>('env');
    const a = join('a');
    place(a, 150, 0);
    expect(env.viewRange(a.player)).toBe(VIEW_RANGE.clear);
    place(a, 150, 64);
    expect(env.viewRange(a.player)).toBe(VIEW_RANGE.nightUnlit);
  });

  it('Mündungsfeuer: Ein Schuss hellt die Figur für 30 Ticks auf, vom Tick des Schusses an', async () => {
    await setup(CLEAR_NIGHT);
    const wanted = h.system<HeatSystem>('heat');
    const a = join('a');
    const b = join('b');
    place(a, 0);
    place(b, 10);
    run(6);
    expect(env.viewRange(a.player)).toBe(60);

    run(1, [a, { buttons: Button.Fire }]);
    expect(a.player.comp.combat.shotsFired).toBe(1);
    const shotTick = h.world.tick;
    expect(env.viewRange(a.player)).toBe(250);
    // Nur der Schütze, nicht wer daneben steht.
    expect(env.viewRange(b.player)).toBe(60);
    run(FLASH);
    expect(h.world.tick).toBe(shotTick + FLASH);
    expect(env.viewRange(a.player)).toBe(250);
    run(1);
    expect(env.viewRange(a.player)).toBe(60);

    // Jede Waffe zählt, und jeder weitere Schuss verlängert.
    wanted.onShot(b.player, false);
    expect(env.viewRange(b.player)).toBe(250);
    run(FLASH - 5);
    wanted.onShot(b.player, false);
    run(FLASH);
    expect(env.viewRange(b.player)).toBe(250);
    run(1);
    expect(env.viewRange(b.player)).toBe(60);
  });

  it('nimmt die Dauer des Mündungsfeuers aus den Limits', async () => {
    await setup(CLEAR_NIGHT, { limits: { fog: { muzzleFlashTicks: 3 } } });
    const a = join('a');
    place(a, 0);
    run(6);
    run(1, [a, { buttons: Button.Fire }]);
    run(3);
    expect(env.viewRange(a.player)).toBe(250);
    run(1);
    expect(env.viewRange(a.player)).toBe(60);
  });
});

// ---------------------------------------------------------------------------

describe('Die Sichtweite gilt im Server: Angriff Fullbright und No Fog (docs/design/M3.md 7)', () => {
  it.each([
    ['klar am Tag', 250, CLEAR_DAY],
    ['Regen am Tag', 120, { weather: Weather.Rain, night: false }],
    ['Nebel am Tag', 120, { weather: Weather.Fog, night: false }],
    ['klar bei Nacht ohne Licht', 60, CLEAR_NIGHT],
    ['Nebel bei Nacht ohne Licht', 60, { weather: Weather.Fog, night: true }],
  ] as const)(
    '%s: Bei %d m endet die Übertragung, auf freier Fläche und ohne jede Deckung',
    async (_name, range, state) => {
      await setup(state);
      const viewer = join('v');
      const inside = join('in', 'police');
      const outside = join('out', 'police');
      place(viewer, -140);
      place(inside, -140 + range - 1);
      place(outside, -140 + range + 1, 3);
      // Der Client des Betrachters behauptet, was er will: Es gibt kein Feld für Helligkeit,
      // Nebel oder Sichtweite. Er dreht sich und zielt, mehr kann er nicht.
      for (let i = 0; i < 30; i++) {
        run(1, [viewer, { yaw: (i * 2000) & 0xffff, buttons: i % 2 === 0 ? Button.Aim : 0 }]);
        expect(gets(viewer, outside)).toBe(false);
        expect(viewer.conn.lastSnapshot()!.entities.length).toBeLessThanOrEqual(1);
      }
      expect(gets(viewer, inside)).toBe(true);
      expect(h.seen(viewer.conn, inside.player)!.z).toBeCloseTo(-140 + range - 1, 1);
      // In der Gegenrichtung genauso: Beide stehen im selben Licht.
      expect(gets(inside, viewer)).toBe(true);
      expect(gets(outside, viewer)).toBe(false);
      // Nichts davon kam als Rückfall zustande.
      expect(h.world.stats.get('vis_budget_exceeded_total')).toBe(0);
    },
  );

  it('nachts unbeleuchtet endet die Übertragung bei 60 m, mit Mündungsfeuer nicht', async () => {
    await setup(CLEAR_NIGHT);
    const viewer = join('v');
    const shooter = join('s', 'police');
    place(viewer, -140);
    place(shooter, -40);
    run(12);
    // 100 m Abstand im Dunkeln: Keiner bekommt den anderen.
    expect(gets(viewer, shooter)).toBe(false);
    expect(gets(shooter, viewer)).toBe(false);
    expect(viewer.conn.lastSnapshot()!.entities).toEqual([]);

    // Der Schütze feuert vom Betrachter weg ins Leere: kein Treffer, keine erzwungene Übertragung.
    run(1, [shooter, { yaw: 0, buttons: Button.Fire }]);
    expect(shooter.player.comp.combat.shotsFired).toBe(1);
    const shotTick = h.world.tick;
    // Spätestens nach einem Durchlauf der Berechnung (3 Ticks) steht er beim Betrachter.
    run(3);
    expect(gets(viewer, shooter)).toBe(true);
    expect(h.seen(viewer.conn, shooter.player)!.z).toBeCloseTo(-40, 1);
    // Der Betrachter hat nicht geschossen und bleibt für den Schützen im Dunkeln.
    expect(gets(shooter, viewer)).toBe(false);
    // Solange das Mündungsfeuer gilt, bleibt der Schütze übertragen.
    while (h.world.tick < shotTick + FLASH) {
      run(1);
      expect(gets(viewer, shooter)).toBe(true);
    }
    // Danach verschwindet er wieder: Nachlauf und ein Durchlauf der Berechnung, dann ist Schluss.
    run(h.world.limits.fog.lingerTicks + h.world.limits.fog.viewerPhases + 2);
    expect(gets(viewer, shooter)).toBe(false);
    expect(viewer.conn.lastSnapshot()!.entities).toEqual([]);
    // Kein Fehler der Berechnung, sondern die Regel.
    expect(h.world.stats.get('vis_budget_exceeded_total')).toBe(0);
  });

  it('Licht hängt am Ziel: Aus dem Dunkeln sieht man die beleuchtete Figur, sie den Dunklen nicht', async () => {
    await setup(CLEAR_NIGHT);
    const lit = join('lit');
    const dark = join('dark', 'police');
    place(lit, 250);
    place(dark, 150);
    run(12);
    expect(gets(dark, lit)).toBe(true);
    expect(gets(lit, dark)).toBe(false);

    // Tritt der Dunkle näher als 60 m heran, sehen sich beide.
    place(dark, 195);
    run(8);
    expect(gets(lit, dark)).toBe(true);
    expect(gets(dark, lit)).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// Seit M5: Wetterfolge und Übergänge (docs/design/M5.md 4.8)
// ---------------------------------------------------------------------------

describe('Wetterfolge (docs/design/M5.md 4.8)', () => {
  const RAINY = {
    env: {
      sectionMinTicks: 900,
      sectionMaxTicks: 900,
      clearPct: 0,
      rainPct: 100,
      fogPct: 0,
      // Ohne den regelmäßigen Versand: Env kommt nur, weil das Wetter wechselt.
      broadcastTicks: 1_000_000,
    },
  };

  it('beginnt klar und wechselt nach dem ersten Abschnitt, Env geht im Tick des Wechsels an alle', async () => {
    await setup(CLEAR_DAY, { env: undefined as unknown as Env, limits: RAINY });
    expect(env.current().weather).toBe(Weather.Clear);
    const a = join('a');
    const before = a.conn.envs().length;
    while (h.shard.currentTick < 899) run(1, [a, {}]);
    expect(env.current().weather).toBe(Weather.Clear);
    expect(a.conn.envs().length).toBe(before);
    run(1, [a, {}]);
    expect(h.shard.currentTick).toBe(900);
    expect(env.current()).toEqual({
      tick: 900,
      dayPhase: env.current().dayPhase,
      weather: Weather.Rain,
      from: Weather.Clear,
      rampLeft: WEATHER_RAMP_TICKS,
    });
    expect(a.conn.envs().length).toBe(before + 1);
    expect(a.conn.env()).toEqual({ type: 'env', ...env.current() });
  });

  it('die Sichtweite folgt im Übergang viewRangeAt und endet bei der Sichtweite im Regen', async () => {
    await setup(CLEAR_DAY, { env: undefined as unknown as Env, limits: RAINY });
    const a = join('a');
    place(a, -280);
    while (h.shard.currentTick < 900 + WEATHER_RAMP_TICKS / 2) run(1, [a, {}]);
    const tick = h.shard.currentTick;
    const range = env.viewRange(a.player);
    expect(range).toBeCloseTo(viewRangeAt(env.current(), tick, false), 6);
    expect(range).toBeLessThan(VIEW_RANGE.clear);
    expect(range).toBeGreaterThan(VIEW_RANGE.rain);
    while (h.shard.currentTick < 900 + WEATHER_RAMP_TICKS) run(1, [a, {}]);
    expect(env.viewRange(a.player)).toBeCloseTo(VIEW_RANGE.rain, 6);
  });

  it('Angriff Wetter vorhersagen: Vor dem Wechsel steht das nächste Wetter in keiner Nachricht', async () => {
    await setup(CLEAR_DAY, { env: undefined as unknown as Env, limits: RAINY });
    const a = join('a');
    while (h.shard.currentTick < 899) run(1, [a, {}]);
    // Alles, was der Client bis hierher bekam, nennt nur klares Wetter.
    for (const message of a.conn.envs()) {
      expect(message.weather).toBe(Weather.Clear);
      expect(message.from).toBe(Weather.Clear);
    }
  });
});
