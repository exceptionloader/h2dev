import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { GRAYBOX_LEVEL, encodeTile, type BoxDef, type LevelDef } from '@heatrush/content';
import { ACTION_OK, ActionError, ActionKind, Button, Faction } from '@heatrush/protocol';
import { afterEach, describe, expect, it } from 'vitest';
import type { InteractSystem, MovementApi, PtoolsApi, VehiclesApi } from '../src/systems/api';
import { NPC_CAPACITY, NpcKind, NpcStore } from '../src/world/npcs';
import { createLevelWorld } from '../src/world/tiles';
import { createHarness, type Harness } from './helpers';

/*
 * Kern von M5 (docs/design/M5.md 4.1, 4.7, 7): gemeinsame Regeln, die schon das Gerüst aus
 * Stufe 1 einhält. Jede Regel, die man missbrauchen könnte, hat hier einen Angriff.
 */

let h: Harness;

afterEach(() => {
  h?.dispose();
});

describe('Aktionen seit Protokoll 5 (Budget, Rolle)', () => {
  it('nimmt jede Fahrzeug- und Polizei-Aktion höchstens einmal pro Sekunde, jede mit eigenem Budget', async () => {
    h = await createHarness();
    const cop = h.join('p', 'Paula', { side: 'police' });
    h.ticks(2, () => h.input(cop));
    // Angriff: dieselbe Aktion zweimal im selben Tick. Die zweite kostet einen Verstoß.
    h.action(cop, { kind: ActionKind.Siren, a: 1 });
    h.action(cop, { kind: ActionKind.Siren, a: 1 });
    expect(cop.actionResults()).toHaveLength(1);
    expect(h.playerOf(cop).droppedActions).toBe(1);
    // Eine andere Art hat ihr eigenes Budget.
    h.action(cop, { kind: ActionKind.Roadblock, a: 1 });
    h.action(cop, { kind: ActionKind.SpikeStrip });
    h.action(cop, { kind: ActionKind.CallVehicle, a: 0xfc10, b: 5 });
    expect(cop.actionResults()).toHaveLength(4);
    expect(h.playerOf(cop).droppedActions).toBe(1);
    // Nach einer Sekunde wieder erlaubt.
    h.ticks(30, () => h.input(cop));
    h.action(cop, { kind: ActionKind.Siren, a: 0 });
    expect(cop.actionResults()).toHaveLength(5);
  });

  it('lässt die Sirene nur den Fahrer eines Dienstwagens schalten, nie eine Figur der Crew', async () => {
    h = await createHarness();
    const crew = h.join('c', 'Carl');
    const cop = h.join('p', 'Paula', { side: 'police' });
    h.ticks(2, () => {
      h.input(crew);
      h.input(cop);
    });
    // Zu Fuß: kein Fahrzeug, also nichts zu schalten.
    h.action(cop, { kind: ActionKind.Siren, a: 1 });
    expect(cop.actionResults().at(-1)!.code).toBe(ActionError.InvalidState);
    // Angriff: Crew schickt die Polizei-Aktionen.
    h.action(crew, { kind: ActionKind.Siren, a: 1 });
    h.action(crew, { kind: ActionKind.Roadblock, a: 1 });
    h.action(crew, { kind: ActionKind.SpikeStrip });
    for (const result of crew.actionResults()) expect(result.code).toBe(ActionError.Denied);

    // Im Dienstwagen am Steuer: erlaubt, und nur dann.
    const vehicles = h.system<VehiclesApi>('vehicles');
    const police = h.playerOf(cop);
    const car = vehicles.spawn(5, { x: 6, y: 0, z: 6 }, 0, 'service')!;
    car.seats[0] = police.id;
    h.system<MovementApi>('movement').mount(police, car, 0);
    h.ticks(31, () => h.input(cop));
    h.action(cop, { kind: ActionKind.Siren, a: 1 });
    expect(cop.actionResults().at(-1)!.code).toBe(ACTION_OK);
    expect(car.siren).toBe(true);
    // Ein Wert außer 0 und 1 ist ungültig, nicht "an".
    h.ticks(31, () => h.input(cop));
    h.action(cop, { kind: ActionKind.Siren, a: 7 });
    expect(car.siren).toBe(true);
    expect(police.faction).toBe(Faction.Police);
  });

  it('lehnt Straßensperre ohne Dienstwagen und Nagelgurt neben der Fahrspur ab, ohne etwas in die Welt zu setzen', async () => {
    h = await createHarness();
    const cop = h.join('p', 'Paula', { side: 'police' });
    h.ticks(2, () => h.input(cop));
    h.action(cop, { kind: ActionKind.Roadblock, a: 1 });
    h.action(cop, { kind: ActionKind.SpikeStrip });
    // Seit dem echten System ptools (M5-G): Eine Sperre ohne Dienstwagen oder laufende Runde ist
    // ein falscher Zustand, ein Gurt abseits einer Fahrspur ist verboten.
    expect(cop.actionResults().map((r) => r.code)).toEqual([
      ActionError.InvalidState,
      ActionError.Denied,
    ]);
    expect(h.system<PtoolsApi>('ptools').strips()).toHaveLength(0);
    expect(h.world.vehicles.size).toBe(0);
  });
});

describe('Insassen (docs/design/M5.md 4.1, 4.10)', () => {
  it('beginnt aus dem Fahrzeug heraus keine Interaktion mit einem Ziel', async () => {
    h = await createHarness();
    const a = h.join('a');
    const b = h.join('b');
    h.ticks(3, () => {
      h.input(a);
      h.input(b);
    });
    const vehicles = h.system<VehiclesApi>('vehicles');
    const player = h.playerOf(a);
    const car = vehicles.spawn(1, { x: player.state.x + 3, y: 0, z: player.state.z }, 0, 'owned')!;
    car.seats[1] = player.id;
    h.system<MovementApi>('movement').mount(player, car, 1);
    expect(vehicles.vehicleOf(player)).toBe(car);
    // Angriff: Interact mit dem Handle einer Figur, die er übertragen bekommt. Die Taste heißt im
    // Fahrzeug "aussteigen": interact prüft das Ziel gar nicht erst (kein Zähler, kein Verstoß).
    const target = h.handleOf(a, h.playerOf(b));
    expect(target).not.toBe(0);
    const interact = h.system<InteractSystem>('interact');
    const denied = player.comp.interact.denied;
    h.ticks(3, () => {
      h.input(a, { buttons: Button.Interact, target });
      h.input(b);
    });
    expect(interact.busy(player)).toBe(false);
    expect(player.comp.interact.denied).toBe(denied);
    // Zu Fuß prüft interact dasselbe Ziel (ohne Handler für Figur gegen Figur: abgelehnt).
    h.system<MovementApi>('movement').unmount(player, { ...player.state }, player.yaw);
    car.seats[1] = 0;
    // Erst loslassen: interact reagiert auf eine neue Flanke der Taste.
    h.ticks(2, () => {
      h.input(a);
      h.input(b);
    });
    h.ticks(3, () => {
      h.input(a, { buttons: Button.Interact, target });
      h.input(b);
    });
    expect(player.comp.interact.denied).toBeGreaterThan(denied);
    car.seats[1] = player.id;
    h.system<MovementApi>('movement').mount(player, car, 1);
    // Wer aussteigt, sitzt nirgends mehr.
    vehicles.eject(player, 'leave');
    expect(player.mount).toBeNull();
    expect(car.seats[1]).toBe(0);
  });

  it('hält beim Ende der Runde alle Fahrzeuge an und setzt Insassen aus', async () => {
    h = await createHarness({ round: { ticks: 40, joinUntilTick: 20, finalFromTick: 30 } });
    const a = h.join('a');
    h.ticks(2, () => h.input(a));
    const vehicles = h.system<VehiclesApi>('vehicles');
    const player = h.playerOf(a);
    const car = vehicles.spawn(1, { x: 0, y: 0, z: 20 }, 0, 'owned')!;
    car.seats[0] = player.id;
    h.system<MovementApi>('movement').mount(player, car, 0);
    h.ticks(60, () => h.input(a, { moveZ: 127 }));
    expect(player.mount).toBeNull();
    expect(car.awake).toBe(false);
    expect(car.state.vx).toBe(0);
    expect(car.state.vz).toBe(0);
  });
});

describe('NpcStore', () => {
  it('vergibt Plätze ohne Suche, zählt je Art und erkennt einen neu vergebenen Index', () => {
    const store = new NpcStore();
    const first = store.alloc(NpcKind.Car);
    const second = store.alloc(NpcKind.Pedestrian);
    expect([first, second]).toEqual([0, 1]);
    expect(store.count(NpcKind.Car)).toBe(1);
    expect(store.count(NpcKind.Pedestrian)).toBe(1);
    const generation = store.generation[first]!;
    store.free(first);
    expect(store.isLive(first)).toBe(false);
    // Doppelt freigeben ändert nichts an den Zählern.
    store.free(first);
    expect(store.count(NpcKind.Car)).toBe(0);
    expect(store.alloc(NpcKind.Car)).toBe(first);
    expect(store.generation[first]).not.toBe(generation);
    // Werte außerhalb sind nie lebendig.
    for (const bad of [-1, NPC_CAPACITY, 1.5, Number.NaN]) expect(store.isLive(bad)).toBe(false);
  });

  it('liefert -1, wenn alle Plätze belegt sind', () => {
    const store = new NpcStore();
    for (let i = 0; i < NPC_CAPACITY; i++) expect(store.alloc(NpcKind.Pedestrian)).toBe(i);
    expect(store.alloc(NpcKind.Car)).toBe(-1);
  });
});

describe('Kacheln beim Start des Servers (docs/design/M5.md 4.1)', () => {
  const box: BoxDef = {
    id: 'boden',
    kind: 'ground',
    center: [0, -0.5, 0],
    halfExtents: [20, 0.5, 20],
  };

  function tiledLevel(dir: string, file: string, manifest: string): LevelDef {
    const bytes = encodeTile([box]);
    writeFileSync(join(dir, 'manifest.json'), manifest);
    if (!file.includes('/')) writeFileSync(join(dir, file), bytes);
    return {
      ...GRAYBOX_LEVEL,
      boxes: [],
      tiled: {
        tilesX: 16,
        tilesZ: 16,
        originX: -1024,
        originZ: -1024,
        manifestHash: createHash('sha256').update(manifest).digest('hex'),
        tiles: [{ tx: 8, tz: 8, file, bytes: bytes.byteLength }],
      },
    };
  }

  it('lädt alle Kacheln, wenn der Manifest-Hash passt, und startet sonst nicht', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'hr-tiles-'));
    try {
      const level = tiledLevel(dir, '8_8.test.bin', '{"v":1}');
      const world = await createLevelWorld(level, dir);
      expect(world.hasTile(8, 8)).toBe(true);
      world.dispose();
      // Angriff: ein anderes Manifest (andere Version der Karte).
      writeFileSync(join(dir, 'manifest.json'), '{"v":2}');
      await expect(createLevelWorld(level, dir)).rejects.toThrow(/Manifest/);
      // Ohne Verzeichnis startet ein Level mit Kacheln nicht.
      await expect(createLevelWorld(level, null)).rejects.toThrow(/TILES_DIR/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('liest nie eine Datei außerhalb des Verzeichnisses der Kacheln', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'hr-tiles-'));
    try {
      const level = tiledLevel(dir, '../manifest.json', '{"v":1}');
      await expect(createLevelWorld(level, dir)).rejects.toThrow(/Dateiname/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('lehnt eine Kachel mit falscher Größe ab', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'hr-tiles-'));
    try {
      const level = tiledLevel(dir, '8_8.test.bin', '{"v":1}');
      writeFileSync(join(dir, '8_8.test.bin'), new Uint8Array(7));
      await expect(createLevelWorld(level, dir)).rejects.toThrow(/Größe/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
