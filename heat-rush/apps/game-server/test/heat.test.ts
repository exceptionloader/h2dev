import { defaultOutfit, GRAYBOX_LEVEL, LOOP_LEVEL, type LevelDef } from '@heatrush/content';
import type { ShardOp } from '@heatrush/ledger';
import {
  ACTION_OK,
  ActionError,
  ActionKind,
  Activity,
  Button,
  CrimeKind,
  EventType,
  ExtractPhase,
  KickReason,
  MAX_HEAT,
  PayoutReason,
  PlayerStatus,
  type PayoutEvent,
} from '@heatrush/protocol';
import { afterEach, describe, expect, it, vi, type MockInstance } from 'vitest';
import { LOOP_SERVER, serverContentFor, type LoopServerLevelDef } from '../src/content/loop.server';
import { DEFAULT_LIMITS } from '../src/limits';
import type { HeatCause, LootApi, RoundApi } from '../src/systems/api';
import type { DispatchSystem } from '../src/systems/dispatch';
import type { ExtractionSystem } from '../src/systems/extraction';
import type { CarriedItem, LootSystem } from '../src/systems/loot';
import type { VehiclesSystem } from '../src/systems/vehicles';
import { recordObjectIds } from '../src/visibility/pvs';
import { OpenPvs } from '../src/visibility/types';
import type { Vehicle } from '../src/world/vehicle';
import { VisBit, type HeatSystem, type LifecycleSystem, type Player } from '../src/index';
import {
  createHarness,
  ScriptedVisibility,
  type FakeConnection,
  type Harness,
  type JoinOptions,
} from './helpers';

const harnesses: Harness[] = [];
afterEach(() => {
  for (const h of harnesses.splice(0)) h.dispose();
});

interface Rig {
  h: Harness;
  vis: ScriptedVisibility;
  heat: HeatSystem;
  conns: FakeConnection[];
  /** Läuft count Ticks, jede Verbindung schickt in jedem Tick eine Eingabe. */
  run(count: number, fields?: (conn: FakeConnection) => Parameters<Harness['input']>[1]): void;
  join(
    uid: string,
    side?: 'crew' | 'police',
    party?: number,
  ): { conn: FakeConnection; player: Player };
}

async function rig(options: Parameters<typeof createHarness>[0] = {}): Promise<Rig> {
  const vis = new ScriptedVisibility();
  const h = await createHarness({ visibility: vis, ...options });
  harnesses.push(h);
  const conns: FakeConnection[] = [];
  return {
    h,
    vis,
    heat: h.system<HeatSystem>('heat'),
    conns,
    run(count, fields) {
      h.ticks(count, () => {
        for (const conn of conns) if (!conn.closed) h.input(conn, fields?.(conn) ?? {});
      });
    },
    join(uid, side = 'crew', party) {
      const conn = enter(h, uid, { side, ...(party === undefined ? {} : { party }) });
      conns.push(conn);
      return { conn, player: h.player(uid) };
    },
  };
}

/**
 * Meldet an und wartet, bis die Figur in der Welt steht: Seit M4 entsteht sie erst nach dem
 * Commit der Buchung enter (docs/design/M4.md 4.1), also frühestens im nächsten Tick.
 */
function enter(h: Harness, uid: string, options: JoinOptions = {}): FakeConnection {
  const conn = h.join(uid, uid, options);
  for (let i = 0; i < 10 && conn.welcome() === undefined && !conn.closed; i++) h.ticks(1);
  if (conn.welcome() === undefined) throw new Error(`Beitritt von ${uid} kam nicht durch`);
  return conn;
}

function place(player: Player, x: number, z: number): void {
  player.state = { x, y: 0.05, z, vx: 0, vy: 0, vz: 0, flags: 0 };
}

/** Ticks bis zur nächsten Prüfung der Figur (die Prüfung läuft im Tick nextCheckTick). */
function toCheck(r: Rig, player: Player): number {
  return player.comp.heat.nextCheckTick - r.h.world.tick;
}

describe('Heat: Tabelle der Auslöser (docs/design/M4.md 4.3)', () => {
  it('hebt nach jeder Zeile der Tabelle und nie über die Grenzen der Zeile', async () => {
    const r = await rig();
    const { player: a } = r.join('a');
    const raise = (cause: HeatCause, times = 1): number => {
      for (let i = 0; i < times; i++) r.heat.raise(a, cause);
      return r.heat.heatOf(a);
    };
    // Kiosk und Geldautomat: mindestens 1, jedes weitere gemeldete Delikt +1 bis höchstens 4.
    expect(raise('kiosk')).toBe(1);
    expect(raise('atm')).toBe(2);
    expect(raise('kiosk', 5)).toBe(4);
    // Tankstelle: mindestens 2.
    r.heat.setHeat(a, 0);
    expect(raise('gasStation')).toBe(2);
    expect(raise('gasStation', 4)).toBe(4);
    // Kamera: +1, durch Kameras höchstens bis 3.
    r.heat.setHeat(a, 0);
    expect(raise('camera', 2)).toBe(2);
    expect(raise('camera', 5)).toBe(3);
    r.heat.setHeat(a, 4);
    expect(raise('camera')).toBe(4);
    // Tödlicher Schuss, Treffer auf Polizisten: mindestens 3. Höheres bleibt.
    r.heat.setHeat(a, 0);
    expect(raise('lethalShot')).toBe(3);
    r.heat.setHeat(a, 1);
    expect(raise('policeHit')).toBe(3);
    r.heat.setHeat(a, 5);
    expect(raise('lethalShot')).toBe(5);
    // Polizist K. o.: mindestens 4, war der Täter schon bei 4, dann 5.
    r.heat.setHeat(a, 2);
    expect(raise('policeKo')).toBe(4);
    expect(raise('policeKo')).toBe(MAX_HEAT);
    // Seit M5 (docs/design/M5.md 4.10): Polizisten rammen und Mitfahren mindestens 1.
    r.heat.setHeat(a, 0);
    expect(raise('ram')).toBe(1);
    expect(raise('ram', 3)).toBe(1);
    r.heat.setHeat(a, 0);
    expect(raise('passenger')).toBe(1);
    r.heat.setHeat(a, 3);
    expect(raise('ram')).toBe(3);
    expect(raise('passenger')).toBe(3);
    // Zeugen: +1, durch Zeugen höchstens 2 (Sperre und Grenze im eigenen Test unten).
    r.heat.setHeat(a, 1);
    expect(raise('witness')).toBe(2);
  });

  it('Zeugen: +1, höchstens bis 2, pro Täter einmal in 900 Ticks', async () => {
    const r = await rig();
    const { player: a } = r.join('a');
    const { player: b } = r.join('b');
    const ped = r.h.world.limits.ped;
    expect(ped.witnessMaxHeat).toBe(2);
    expect(ped.witnessCooldownTicks).toBe(900);
    r.heat.raise(a, 'witness');
    expect(r.heat.heatOf(a)).toBe(1);
    // Gesperrt: ein zweiter Zeuge im selben Fenster hebt nicht, auch nicht nach vielen Meldungen.
    for (let i = 0; i < 10; i++) r.heat.raise(a, 'witness');
    expect(r.heat.heatOf(a)).toBe(1);
    // Die Sperre gilt pro Täter.
    r.heat.raise(b, 'witness');
    expect(r.heat.heatOf(b)).toBe(1);
    r.run(ped.witnessCooldownTicks - 1);
    r.heat.setHeat(a, 1);
    r.heat.raise(a, 'witness');
    expect(r.heat.heatOf(a)).toBe(1);
    r.run(1);
    r.heat.raise(a, 'witness');
    expect(r.heat.heatOf(a)).toBe(2);
    // Höchstens 2 durch Zeugen, auch nach der Sperre. Höheres bleibt.
    r.run(ped.witnessCooldownTicks);
    r.heat.setHeat(a, 2);
    r.heat.raise(a, 'witness');
    expect(r.heat.heatOf(a)).toBe(2);
    r.heat.setHeat(a, 4);
    r.heat.raise(a, 'witness');
    expect(r.heat.heatOf(a)).toBe(4);
  });

  it('gibt Polizisten nie Heat, über keine Ursache und keine Untergrenze', async () => {
    const r = await rig();
    const { player: cop } = r.join('c', 'police');
    for (const cause of ['kiosk', 'gasStation', 'camera', 'lethalShot', 'policeKo'] as const) {
      r.heat.raise(cop, cause);
    }
    r.heat.setFloor(cop, 'reportedLoot', 1);
    expect(r.heat.heatOf(cop)).toBe(0);
  });

  it('schreibt jede Änderung mit Ursache in die Telemetrie, nie an den Client', async () => {
    const r = await rig();
    const { conn, player: a } = r.join('a');
    r.heat.raise(a, 'kiosk');
    r.heat.raise(a, 'camera');
    r.run(2);
    const changes = r.h.telemetry.events.filter((event) => event.type === 'heat_change');
    expect(changes.map((event) => (event.type === 'heat_change' ? event.cause : ''))).toEqual([
      'kiosk',
      'camera',
    ]);
    // Der Client bekommt nur die Stufe.
    expect(conn.lastSnapshot()!.self.heat).toBe(2);
    expect(JSON.stringify(conn.sent)).not.toContain('camera');
  });
});

describe('Heat: Prüfung mit geheimem Zeitpunkt (Prompt 8.2)', () => {
  it('prüft alle 450 bis 750 Ticks, mit wechselndem Abstand', async () => {
    const r = await rig();
    const { player: a } = r.join('a');
    const gaps: number[] = [];
    let last = a.comp.heat.nextCheckTick;
    for (let i = 0; i < 25; i++) {
      r.run(toCheck(r, a));
      gaps.push(a.comp.heat.nextCheckTick - last);
      last = a.comp.heat.nextCheckTick;
    }
    for (const gap of gaps) {
      expect(gap).toBeGreaterThanOrEqual(450);
      expect(gap).toBeLessThanOrEqual(750);
    }
    expect(new Set(gaps).size).toBeGreaterThan(5);
  });

  it('hält die Stufe, solange ein lebender Polizist echten Sichtkontakt hat', async () => {
    const r = await rig();
    const { player: robber } = r.join('r');
    const { player: cop } = r.join('c', 'police');
    r.heat.setHeat(robber, 3);
    // Erste Prüfung: gestiegen, also kein Absinken.
    r.run(toCheck(r, robber));
    expect(r.heat.heatOf(robber)).toBe(3);
    // Mit Sichtkontakt sinkt nichts.
    r.run(toCheck(r, robber));
    r.run(toCheck(r, robber));
    expect(r.heat.heatOf(robber)).toBe(3);
    // Übertragen, aber ohne echten Sichtkontakt (nur Vorhalt): zählt nicht als beobachtet.
    r.vis.set(cop, robber, VisBit.Potential);
    r.run(toCheck(r, robber));
    expect(r.heat.heatOf(robber)).toBe(2);
    // Ein K.-o.-Polizist beobachtet niemanden.
    r.vis.set(cop, robber, VisBit.Potential | VisBit.Los);
    const life = r.h.system<LifecycleSystem>('lifecycle');
    life.breakProtection(cop);
    expect(life.setStatus(cop, PlayerStatus.Dead)).toBe(true);
    r.run(toCheck(r, robber));
    expect(r.heat.heatOf(robber)).toBe(1);
  });

  it('Bytes mit und ohne Beobachter sind bis zur Prüfung gleich', async () => {
    // HeatOracle: Liest ein Client am eigenen Datenstrom ab, ob ihn gerade jemand sieht? Zwei
    // gleiche Läufe, im einen hat der Polizist echten Sichtkontakt, im anderen nur Vorhalt. Der
    // Räuber sieht den Polizisten in beiden nicht.
    const record = async (
      los: boolean,
    ): Promise<{ lines: string[]; check: number; after: number }> => {
      const r = await rig();
      const { conn, player: robber } = r.join('r');
      const { player: cop } = r.join('c', 'police');
      r.vis.set(robber, cop, 0);
      r.vis.set(cop, robber, los ? VisBit.Potential | VisBit.Los : VisBit.Potential);
      const lines: string[] = [];
      const send = conn.send.bind(conn);
      conn.send = (bytes: Uint8Array): void => {
        lines.push(`${r.h.world.tick}:${Buffer.from(bytes).toString('hex')}`);
        send(bytes);
      };
      r.heat.setHeat(robber, 3);
      r.run(toCheck(r, robber));
      const check = robber.comp.heat.nextCheckTick;
      r.run(toCheck(r, robber) + 5);
      return { lines, check, after: r.heat.heatOf(robber) };
    };
    const seen = await record(true);
    const unseen = await record(false);
    expect(seen.check).toBe(unseen.check);
    const before = (lines: string[]): string[] =>
      lines.filter((line) => Number(line.split(':')[0]) < seen.check);
    expect(before(seen.lines).length).toBeGreaterThan(500);
    expect(before(seen.lines)).toEqual(before(unseen.lines));
    // Erst die Prüfung unterscheidet die Läufe: beobachtet hält, unbeobachtet sinkt.
    expect(seen.after).toBe(3);
    expect(unseen.after).toBe(2);
    expect(seen.lines).not.toEqual(unseen.lines);
  });
});

describe('Heat: Untergrenzen (Kapitel 6: Heat 0 ist kein Schutzschild)', () => {
  it('Übernahme setzt Untergrenze: sofort Heat 1, Prüfungen sinken nie darunter', async () => {
    const r = await rig();
    const { conn, player: carrier } = r.join('k');
    expect(r.heat.heatOf(carrier)).toBe(0);
    // loot setzt die Grenze, sobald gemeldete Beute getragen wird, auch bei Übernahme.
    r.heat.setFloor(carrier, 'reportedLoot', 1);
    expect(r.heat.heatOf(carrier)).toBe(1);
    r.run(1);
    expect(conn.lastSnapshot()!.self.heat).toBe(1);
    for (let i = 0; i < 4; i++) r.run(toCheck(r, carrier));
    expect(r.heat.heatOf(carrier)).toBe(1);
    // Über der Grenze sinkt es bis zur Grenze, nicht darunter.
    r.heat.setHeat(carrier, 3);
    for (let i = 0; i < 6; i++) r.run(toCheck(r, carrier));
    expect(r.heat.heatOf(carrier)).toBe(1);
    // Ablegen löscht nur die Grenze und senkt die Stufe nicht sofort.
    r.heat.setFloor(carrier, 'reportedLoot', 0);
    expect(r.heat.heatOf(carrier)).toBe(1);
    r.run(toCheck(r, carrier));
    expect(r.heat.heatOf(carrier)).toBe(0);
  });

  it('nach Zelle, Respawn und clear immer 0 ohne Untergrenzen', async () => {
    const r = await rig();
    const { player: a } = r.join('a');
    r.heat.setFloor(a, 'reportedLoot', 1);
    r.heat.raise(a, 'policeKo');
    r.heat.clear(a);
    expect(r.heat.heatOf(a)).toBe(0);
    expect(a.comp.heat.floors.reportedLoot).toBe(0);
  });
});

describe('Heat: Sichtbarkeit für andere (Prompt 8.2, docs/design/M4.md 2.4)', () => {
  it('Polizisten sehen die Stufe nur mit Sichtkontakt oder Zuteilung', async () => {
    const r = await rig();
    const { player: robber } = r.join('r');
    const { conn: copConn, player: cop } = r.join('c', 'police');
    const { conn: crewConn } = r.join('k');
    r.heat.setHeat(robber, 4);
    r.run(3);
    expect(r.h.seen(copConn, robber)!.heat).toBe(4);
    expect(r.h.seen(crewConn, robber)!.heat).toBe(0);
    // Nur im Vorhaltepuffer übertragen: kein Heat.
    r.vis.set(cop, robber, VisBit.Potential);
    r.run(3);
    expect(r.h.seen(copConn, robber)).toBeDefined();
    expect(r.h.seen(copConn, robber)!.heat).toBe(0);
    // Zugeteilt zum Einsatz des Räubers: wieder die Stufe, auch ohne Sichtkontakt.
    place(cop, 5, 5);
    r.h.system<DispatchSystem>('dispatch').report(CrimeKind.Kiosk, { x: 0, y: 0, z: 0 }, [robber]);
    expect(r.h.system<DispatchSystem>('dispatch').isAssigned(cop, robber)).toBe(true);
    r.run(3);
    expect(r.h.seen(copConn, robber)!.heat).toBe(4);
  });
});

describe('Heat: Kleidungswechsel (docs/design/M4.md 4.3, ENTSCHEIDUNGEN M4-2)', () => {
  const OUTFIT = 7;

  async function changing(): Promise<{
    r: Rig;
    robber: Player;
    conn: FakeConnection;
    copConn: FakeConnection;
    cop: Player;
  }> {
    const r = await rig();
    const { conn, player: robber } = r.join('r');
    const { conn: copConn, player: cop } = r.join('c', 'police');
    r.heat.setHeat(robber, 4);
    // Die erste Prüfung hält (gestiegen). Danach beginnt ein Intervall ohne Anstieg.
    r.run(toCheck(r, robber));
    return { r, robber, conn, copConn, cop };
  }

  function result(conn: FakeConnection, requestId: number): number | undefined {
    return conn.actionResults().find((message) => message.requestId === requestId)?.code;
  }

  it('Wechsel ändert die Stufe nie sofort, unbeobachtet sinkt sie bei der Prüfung um 2', async () => {
    const { r, robber, conn, copConn, cop } = await changing();
    // Der Polizist sieht nichts mehr: Das Umziehen bleibt unbeobachtet.
    r.vis.set(cop, robber, VisBit.Potential);
    const before = toCheck(r, robber);
    expect(before).toBeGreaterThan(200);
    const id = r.h.action(conn, { kind: ActionKind.ChangeOutfit, a: OUTFIT });
    r.run(2);
    expect(result(conn, id)).toBe(ACTION_OK);
    expect(r.h.seen(copConn, robber)!.activity).toBe(Activity.Outfit);
    r.run(r.h.world.limits.heat.outfitTicks);
    // Das Outfit ist gewechselt, die Stufe noch nicht.
    expect(r.h.seen(copConn, robber)!.outfit).toBe(OUTFIT);
    expect(r.heat.heatOf(robber)).toBe(4);
    expect(conn.lastSnapshot()!.self.heat).toBe(4);
    r.run(toCheck(r, robber) - 1);
    expect(r.heat.heatOf(robber)).toBe(4);
    r.run(1);
    expect(r.heat.heatOf(robber)).toBe(2);
    expect(
      r.h.telemetry.events.some(
        (event) => event.type === 'heat_change' && event.cause === 'outfit',
      ),
    ).toBe(true);
  });

  it('beobachtet beim Umziehen: keine Wirkung, auch nicht später', async () => {
    const { r, robber, conn } = await changing();
    // Der Polizist hat die ganze Zeit Sichtkontakt.
    r.h.action(conn, { kind: ActionKind.ChangeOutfit, a: OUTFIT });
    r.run(r.h.world.limits.heat.outfitTicks + 2);
    expect(robber.comp.heat.outfit).toBe(OUTFIT);
    expect(robber.comp.heat.disguise).toBe(false);
    r.run(toCheck(r, robber));
    expect(r.heat.heatOf(robber)).toBe(4);
  });

  it('ein Anstieg nach dem Wechsel hebt die Wirkung auf', async () => {
    const { r, robber, conn, cop } = await changing();
    r.vis.set(cop, robber, VisBit.Potential);
    r.h.action(conn, { kind: ActionKind.ChangeOutfit, a: OUTFIT });
    r.run(r.h.world.limits.heat.outfitTicks + 2);
    expect(robber.comp.heat.disguise).toBe(true);
    r.heat.raise(robber, 'policeKo');
    expect(r.heat.heatOf(robber)).toBe(5);
    r.run(toCheck(r, robber));
    expect(r.heat.heatOf(robber)).toBe(5);
  });

  it('Bewegung bricht ab, Abklingzeit, nur Crew, gleiches Outfit, Antwort verrät keine Beobachtung', async () => {
    const { r, robber, conn, copConn, cop } = await changing();
    // Laufen bricht den Wechsel ab: kein Outfit, keine Wirkung.
    const first = r.h.action(conn, { kind: ActionKind.ChangeOutfit, a: OUTFIT });
    r.run(30, (c) => (c === conn ? { moveZ: 127 } : {}));
    expect(result(conn, first)).toBe(ACTION_OK);
    expect(robber.comp.heat.changing).toBe(false);
    expect(robber.comp.heat.outfit).toBe(-1);
    expect(r.h.seen(copConn, robber)!.outfit).toBe(defaultOutfit('crew'));
    // Das Standard-Outfit gilt als "kein Wechsel".
    r.run(40);
    const same = r.h.action(conn, { kind: ActionKind.ChangeOutfit, a: defaultOutfit('crew') });
    r.run(40);
    expect(result(conn, same)).toBe(ActionError.InvalidState);
    // Ein vollständiger Wechsel, danach läuft die Abklingzeit, beobachtet oder nicht gleich.
    const done = r.h.action(conn, { kind: ActionKind.ChangeOutfit, a: OUTFIT });
    r.run(r.h.world.limits.heat.outfitTicks + 40);
    expect(result(conn, done)).toBe(ACTION_OK);
    const codes: number[] = [];
    for (const los of [true, false]) {
      r.vis.set(cop, robber, los ? VisBit.Potential | VisBit.Los : VisBit.Potential);
      const again = r.h.action(conn, { kind: ActionKind.ChangeOutfit, a: OUTFIT + 1 });
      r.run(40);
      codes.push(result(conn, again)!);
    }
    expect(codes).toEqual([ActionError.TooEarly, ActionError.TooEarly]);
    // Polizisten ziehen sich nicht um (der Decoder lässt nur Crew-Outfits zu).
    const copId = r.h.action(copConn, { kind: ActionKind.ChangeOutfit, a: 3 });
    r.run(40);
    expect(result(copConn, copId)).toBe(ActionError.InvalidState);
  });
});

describe('Heat: Kleidungswechsel direkt nach dem Stehenbleiben (Red-Team M4-RT6)', () => {
  const OUTFIT = 7;

  /**
   * Ein ehrlicher Client mit lead Ticks Vorlauf läuft oder rennt 20 Ticks, lässt die Taste los
   * und drückt im selben Frame T. Seine Eingaben für die nächsten lead - 1 Ticks waren schon
   * unterwegs und bewegen die Figur nach dem Eintreffen der Aktion noch, dazu das Abbremsen.
   * keepWalking: Er läuft einfach weiter (das muss abbrechen).
   */
  async function stopAndChange(
    lead: number,
    sprint: boolean,
    keepWalking = false,
  ): Promise<{ walked: number; moved: number; code: number | undefined; changed: boolean }> {
    const r = await rig();
    const { conn, player: robber } = r.join('r');
    place(robber, -30, -30);
    const send = (moveZ: number): void => {
      r.h.input(conn, {
        tick: Math.max(conn.lastTick + 1, r.h.world.tick + lead),
        moveZ,
        buttons: moveZ !== 0 && sprint ? Button.Sprint : 0,
      });
    };
    for (let i = 0; i < 20; i++) {
      send(127);
      r.h.ticks(1);
    }
    const walked = Math.hypot(robber.state.x + 30, robber.state.z + 30);
    send(keepWalking ? 127 : 0);
    const id = r.h.action(conn, { kind: ActionKind.ChangeOutfit, a: OUTFIT });
    const start = { x: robber.state.x, z: robber.state.z };
    for (let i = 0; i < r.h.world.limits.heat.outfitTicks + 10; i++) {
      send(keepWalking ? 127 : 0);
      r.h.ticks(1);
    }
    return {
      walked,
      moved: Math.hypot(robber.state.x - start.x, robber.state.z - start.z),
      code: conn.actionResults().find((message) => message.requestId === id)?.code,
      changed: robber.comp.heat.outfit === OUTFIT,
    };
  }

  it('Stehenbleiben und sofort Kleidung wechseln mit 3 Ticks Vorlauf bricht nicht ab', async () => {
    for (const sprint of [false, true]) {
      const outcome = await stopAndChange(3, sprint);
      expect(outcome.walked).toBeGreaterThan(2);
      // Nach dem Eintreffen der Aktion bewegt sich die Figur mehr als 0,3 m (moveCancel).
      expect(outcome.moved).toBeGreaterThan(0.3);
      expect(outcome).toMatchObject({ code: ACTION_OK, changed: true });
    }
  });

  it('mit 2 und 4 Ticks Vorlauf, gegangen oder gerannt, bricht nicht ab', async () => {
    for (const lead of [2, 4]) {
      for (const sprint of [false, true]) {
        const outcome = await stopAndChange(lead, sprint);
        expect(outcome, `Vorlauf ${lead}, rennen ${sprint}`).toMatchObject({
          code: ACTION_OK,
          changed: true,
        });
      }
    }
  });

  it('wer nach dem Start weiterläuft, bricht ab, auch mit 4 Ticks Vorlauf', async () => {
    for (const lead of [2, 4]) {
      const outcome = await stopAndChange(lead, false, true);
      expect(outcome.moved).toBeGreaterThan(1);
      expect(outcome).toMatchObject({ code: ACTION_OK, changed: false });
    }
  });

  it('mehr Vorlauf verlängert das Fenster nicht: mit 8 Ticks Vorlauf bricht der Wechsel ab', async () => {
    // Ein Cheat schickt 8 Ticks Bewegung voraus (mehr nimmt der Server nicht an) und hofft, dass
    // alle in die mitlaufende Startposition fallen. Höchstens 5 Ticks tun es.
    const outcome = await stopAndChange(8, false);
    expect(outcome).toMatchObject({ code: ACTION_OK, changed: false });
  });
});

describe('Heat: Verbindungsabbruch (Kapitel 9)', () => {
  it('Abbruch mit Heat 2: Verhaftung ohne Prämie, die Beute bleibt als Tasche', async () => {
    // DupeDisconnector: Trennen, um Heat loszuwerden oder der Verhaftung zu entgehen.
    const r = await rig();
    const { conn, player: robber } = r.join('r');
    r.join('c', 'police');
    const loot = r.h.system<LootApi>('loot');
    const drop = vi.spyOn(loot, 'dropAll');
    const arrest = r.h.system('arrest') as { autoArrest?: (player: Player) => void };
    const autoArrest = vi.fn();
    arrest.autoArrest = autoArrest;
    r.heat.setHeat(robber, 2);
    r.h.disconnect(conn);
    const hold = r.h.world.limits.heat.disconnectArrestTicks;
    // Die Figur bleibt angreifbar in der Welt, die Stufe sinkt dabei nicht unter die Regel.
    r.run(hold - 1);
    expect(r.h.world.players.has(robber.id)).toBe(true);
    expect(r.heat.heatOf(robber)).toBe(2);
    expect(drop).not.toHaveBeenCalled();
    r.run(2);
    expect(drop).toHaveBeenCalledWith(robber, 'disconnect');
    expect(autoArrest).toHaveBeenCalledWith(robber);
    expect(drop).toHaveBeenCalledTimes(1);
    expect(autoArrest).toHaveBeenCalledTimes(1);
  });

  it('Abbruch mit Heat 1: offline sinkt die Stufe nicht, die Verhaftung kommt trotzdem', async () => {
    // Wartet ein Getrennter die Prüfungen ab, wäre er bei Fristende auf Heat 0 und frei.
    const r = await rig();
    const { conn, player: robber } = r.join('r');
    const arrest = r.h.system('arrest') as { autoArrest?: (player: Player) => void };
    const autoArrest = vi.fn();
    arrest.autoArrest = autoArrest;
    r.heat.setHeat(robber, 1);
    // Die erste Prüfung nach dem Anstieg hält, danach sänke die Stufe bei der nächsten auf 0.
    r.run(toCheck(r, robber));
    expect(r.heat.heatOf(robber)).toBe(1);
    r.h.disconnect(conn);
    const hold = r.h.world.limits.heat.disconnectArrestTicks;
    r.run(hold - 1);
    expect(r.heat.heatOf(robber)).toBe(1);
    r.run(2);
    expect(autoArrest).toHaveBeenCalledWith(robber);
  });

  it('Reconnect nach ausgefallener Prüfung: neu gewürfelt, nicht sofort, nichts weggewaschen', async () => {
    const r = await rig();
    const { conn, player: robber } = r.join('r');
    r.heat.setHeat(robber, 3);
    r.run(toCheck(r, robber));
    r.h.disconnect(conn);
    r.run(r.h.world.limits.heat.checkTicks * 2);
    expect(r.heat.heatOf(robber)).toBe(3);
    const again = enter(r.h, 'r');
    r.conns.push(again);
    const gap = toCheck(r, robber);
    expect(gap).toBeGreaterThanOrEqual(
      r.h.world.limits.heat.checkTicks - r.h.world.limits.heat.checkJitterTicks - 1,
    );
    r.run(gap);
    expect(r.heat.heatOf(robber)).toBe(2);
  });

  it('Abbruch mit Heat 0: die Figur verschwindet ohne Verhaftung und ohne Tasche', async () => {
    const r = await rig();
    const { conn, player: robber } = r.join('r');
    const drop = vi.spyOn(r.h.system<LootApi>('loot'), 'dropAll');
    const arrest = r.h.system('arrest') as { autoArrest?: (player: Player) => void };
    arrest.autoArrest = vi.fn();
    r.h.disconnect(conn);
    r.run(r.h.world.limits.heat.disconnectArrestTicks + 2);
    expect(r.h.world.players.has(robber.id)).toBe(false);
    expect(drop).not.toHaveBeenCalled();
    expect(arrest.autoArrest).not.toHaveBeenCalled();
  });

  it('Reconnect innerhalb der Frist: keine Verhaftung, Heat bleibt', async () => {
    const r = await rig();
    const { conn, player: robber } = r.join('r');
    const arrest = r.h.system('arrest') as { autoArrest?: (player: Player) => void };
    arrest.autoArrest = vi.fn();
    r.heat.setHeat(robber, 2);
    r.h.disconnect(conn);
    r.run(300);
    const again = enter(r.h, 'r');
    r.conns.push(again);
    r.run(r.h.world.limits.heat.disconnectArrestTicks);
    expect(arrest.autoArrest).not.toHaveBeenCalled();
    expect(r.h.world.players.has(robber.id)).toBe(true);
  });
});

let serial = 0;

/**
 * Gebuchte Beute wie nach einem Delikt: openCrime und mintLoot im MemoryLedger, die Stücke landen
 * über loot im Inventar (gemeldete Beute setzt dort die Untergrenze Heat 1).
 */
function carry(h: Harness, player: Player, count: number, reported: boolean): string[] {
  const ledger = h.ledger!;
  const accountId = h.system<RoundApi>('round').accountOf(player)!;
  const crime = ledger.execSync(`heat-test:${++serial}`, {
    kind: 'openCrime',
    roundId: h.roundId,
    accountId,
    targetKey: `kiosk-${serial}`,
    crime: 1,
    tick: h.world.tick,
    reported,
    useCharge: false,
  });
  if (!crime.ok || crime.data.kind !== 'openCrime') throw new Error('openCrime');
  const items: CarriedItem[] = [];
  for (let i = 0; i < count; i++) {
    const minted = ledger.execSync(`heat-test:${++serial}`, {
      kind: 'mintLoot',
      roundId: h.roundId,
      crimeEventId: crime.data.crimeEventId,
      itemType: 12,
      category: 1,
      baseValue: 600,
    });
    if (!minted.ok || minted.data.kind !== 'mintLoot') throw new Error('mintLoot');
    const { itemId, value } = minted.data;
    items.push({ itemId, item: 12, value, weight: 5, volume: 5, reported });
  }
  const loot = h.system<LootSystem>('loot') as unknown as {
    add(player: Player, items: CarriedItem[]): void;
  };
  loot.add(player, items);
  return items.map((item) => item.itemId);
}

/** Ein kaputtes Byte: Protokollfehler, Rauswurf, die Figur verlässt die Welt sofort. */
function sendGarbage(h: Harness, conn: FakeConnection): void {
  h.shard.onMessage(conn, new Uint8Array([0xff]), true);
  expect(conn.kick()?.reason).toBe(KickReason.ProtocolError);
}

function submittedOps(submit: MockInstance, kind: ShardOp['kind']): ShardOp[] {
  return submit.mock.calls.map((call) => call[1] as ShardOp).filter((op) => op.kind === kind);
}

function payouts(conn: FakeConnection): PayoutEvent[] {
  return conn
    .events()
    .flatMap((message) => message.events)
    .filter((event): event is PayoutEvent => event.type === EventType.Payout);
}

describe('Heat: provozierter Rauswurf (Kapitel 9, Abschnitt 7 "Heat")', () => {
  it('Rauswurf mit Heat 2 lässt die Beute als Tasche liegen', async () => {
    // Ein Räuber kurz vor den Handschellen schickt ein kaputtes Byte: Seine gemeldete Beute soll
    // verfallen, statt dass die Polizei sie sicherstellt. Wie nach einem Verbindungsabbruch bleibt
    // sie als Tasche liegen. Verhaftung und Prämie dafür gibt es nicht (Kapitel 9 "ohne Prämie").
    const r = await rig();
    const { conn, player: robber } = r.join('r');
    const { conn: copConn, player: cop } = r.join('c', 'police');
    place(robber, 0, 0);
    place(cop, 1, 0);
    const ids = carry(r.h, robber, 2, true);
    r.heat.setHeat(robber, 2);
    const dispatch = r.h.system<DispatchSystem>('dispatch');
    dispatch.report(CrimeKind.Kiosk, { x: 0, y: 0, z: 0 }, [robber]);
    expect(dispatch.isAssigned(cop, robber)).toBe(true);
    const account = r.h.system<RoundApi>('round').accountOf(robber)!;
    const submit = vi.spyOn(r.h.world.ledger, 'submit');
    r.run(2);

    sendGarbage(r.h, conn);
    expect(r.h.world.players.has(robber.id)).toBe(false);
    const drops = r.h.telemetry.events.filter((e) => e.type === 'bag_drop');
    expect(drops).toEqual([expect.objectContaining({ uid: 'r', items: 2, cause: 'disconnect' })]);
    const bag = drops[0]!.type === 'bag_drop' ? drops[0]!.bag : 0;
    const loot = r.h.system<LootSystem>('loot');
    expect(loot.bagOf(bag)?.position).toMatchObject({ x: 0, z: 0 });
    expect(loot.bagSeizeInfo(bag)).toMatchObject({ itemIds: ids, ownerUid: 'r', heat: 2 });
    // Die Items bleiben im Umlauf: kein voidItems, keine Verhaftung, keine Prämie.
    r.run(2);
    for (const id of ids) expect(r.h.ledger!.itemState(id)?.state).toBe('in_play');
    expect(submittedOps(submit, 'voidItems')).toEqual([]);
    expect(submittedOps(submit, 'seize')).toEqual([]);
    expect(payouts(copConn)).toEqual([]);

    // Der Polizist stellt die Tasche nach 90 Ticks sicher, die Beute ist danach aus dem Umlauf.
    const use = (c: FakeConnection) =>
      c === copConn ? { buttons: Button.Interact, target: bag } : {};
    // Die Eingaben gelten zwei Ticks nach dem aktuellen (Vorlauf), dann 90 Ticks halten.
    r.run(91, use);
    expect(submittedOps(submit, 'seize')).toEqual([]);
    r.run(1, use);
    expect(submittedOps(submit, 'seize')).toEqual([
      expect.objectContaining({ bounty: 'bag', suspectId: account, itemIds: ids, heat: 2 }),
    ]);
    r.run(2);
    for (const id of ids) expect(r.h.ledger!.itemState(id)?.state).toBe('seized');
    expect(loot.bagOf(bag)).toBeUndefined();
    // Der Räuber ist aus der Welt: Seinen Einsatz gibt es nicht mehr, also bucht seize ohne
    // Anspruch (bounty.ts, Abschnitt 7 "Räuber füttert Polizisten mit Beute").
    expect(payouts(copConn)).toEqual([
      {
        type: EventType.Payout,
        reason: PayoutReason.Seizure,
        cash: 0,
        rep: 0,
        rank: 0,
        flags: 2,
      },
    ]);
    // Kommt er zurück, sitzt er in der Zelle (lifecycle, Kapitel 9).
    const again = enter(r.h, 'r');
    r.conns.push(again);
    expect(r.h.system<LifecycleSystem>('lifecycle').statusOf(r.h.player('r'))).toBe(
      PlayerStatus.Jailed,
    );
  });

  it('Rauswurf mit Heat 0 bucht voidItems wie bisher', async () => {
    const r = await rig();
    const { conn, player: robber } = r.join('r');
    place(robber, 0, 0);
    const ids = carry(r.h, robber, 2, false);
    expect(r.heat.heatOf(robber)).toBe(0);
    const submit = vi.spyOn(r.h.world.ledger, 'submit');
    r.run(2);
    sendGarbage(r.h, conn);
    expect(r.h.telemetry.events.filter((e) => e.type === 'bag_drop')).toEqual([]);
    expect(submittedOps(submit, 'voidItems')).toEqual([expect.objectContaining({ itemIds: ids })]);
    r.run(2);
    for (const id of ids) expect(r.h.ledger!.itemState(id)?.state).toBe('void');
  });

  it('Rauswurf während der Buchung der Extraction ändert nichts', async () => {
    // Die Beute ist für die Buchung extract gesperrt: Sie gehört der Buchung, keine Tasche.
    // Ohne Kameras: Sie höben die Heat selbst (M4-D), hier geht es um anderes.
    const quiet: LoopServerLevelDef = { ...LOOP_SERVER, cameras: [] };
    const ids = [
      ...recordObjectIds(LOOP_LEVEL, LOOP_SERVER),
      ...LOOP_SERVER.crimeTargets.map((target) => target.id),
    ];
    const r = await rig({
      level: LOOP_LEVEL,
      pvs: new OpenPvs(LOOP_LEVEL, ids),
      content: quiet,
    });
    const extraction = r.h.system<ExtractionSystem>('extraction');
    (extraction as unknown as { activate(ids: readonly number[]): void }).activate([1, 2, 3, 4]);
    const point = LOOP_SERVER.extractionPoints.find((p) => p.id === 1)!;
    const { conn, player: robber } = r.join('r');
    r.run(2);
    const items = carry(r.h, robber, 2, true);
    r.heat.setHeat(robber, 2);
    robber.state = {
      x: point.center[0],
      y: point.center[1] + 0.05,
      z: point.center[2],
      vx: 0,
      vy: 0,
      vz: 0,
      flags: 0,
    };
    r.run(30);
    const id = r.h.action(conn, { kind: ActionKind.Extract, a: 1 });
    const answer = conn.actionResults().find((m) => m.requestId === id);
    expect(answer?.code).toBe(ACTION_OK);
    // Langsame Datenbank: Die Buchung extract bleibt offen, bis der Test sie freigibt.
    const pump = vi.spyOn(r.h.shard, 'pumpLedger').mockImplementation(() => undefined);
    for (let i = 0; i < 1300 && robber.comp.extract.phase !== ExtractPhase.Booking; i++) r.run(1);
    expect(robber.comp.extract.phase).toBe(ExtractPhase.Booking);
    const submit = vi.spyOn(r.h.world.ledger, 'submit');

    sendGarbage(r.h, conn);
    expect(r.h.world.players.has(robber.id)).toBe(false);
    pump.mockRestore();
    r.run(3);
    expect(r.h.telemetry.events.filter((e) => e.type === 'bag_drop')).toEqual([]);
    expect(submittedOps(submit, 'voidItems')).toEqual([]);
    for (const item of items) expect(r.h.ledger!.itemState(item)?.state).toBe('locker');
  });
});

// ---------------------------------------------------------------------------
// Heat im Fahrzeug (docs/design/M5.md 4.10, Abschnitt 7 „Heat im Fahrzeug“)

/** Ebene Fläche: Fahrzeuge brauchen Platz, hier zählen nur die Regeln von heat. */
const FLAT: LevelDef = {
  ...GRAYBOX_LEVEL,
  boxes: [{ id: 'floor', kind: 'ground', center: [0, -1, 0], halfExtents: [200, 1, 200] }],
  bounds: { center: [0, 40, 0], halfExtents: [200, 80, 200] },
  safeZones: [],
};

async function carRig(): Promise<Rig & { vehicles: VehiclesSystem; car(x: number): Vehicle }> {
  const r = await rig({
    level: FLAT,
    content: serverContentFor(FLAT.id, FLAT.killY),
    pvs: new OpenPvs(FLAT, recordObjectIds(FLAT, serverContentFor(FLAT.id, FLAT.killY))),
  });
  const vehicles = r.h.system<VehiclesSystem>('vehicles');
  return Object.assign(r, {
    vehicles,
    car(x: number): Vehicle {
      const vehicle = vehicles.spawn(2, { x, y: 0, z: 30 }, 0, 'owned');
      if (!vehicle) throw new Error('Kein Platz für das Fahrzeug');
      return vehicle;
    },
  });
}

describe('Heat im Fahrzeug: Mitfahrer-Untergrenze (Kapitel 6)', () => {
  it('der Fahrer eines Gesuchten hat sofort Heat 1 und behält es, bis er selbst aussteigt', async () => {
    const r = await carRig();
    const { conn: driverConn, player: driver } = r.join('d');
    const { player: wanted } = r.join('w');
    const car = r.car(0);
    expect(r.vehicles.board(driver, car, 0)).toBe(true);
    expect(r.heat.heatOf(driver)).toBe(0);
    r.heat.setHeat(wanted, 3);
    expect(r.vehicles.board(wanted, car, 1)).toBe(true);
    // Sofort, nicht erst bei der Prüfung: Heat 0 ist im Auto eines Gesuchten kein Schutz.
    expect(r.heat.heatOf(driver)).toBe(1);
    expect(driver.comp.heat.floors.passenger).toBe(1);
    r.run(1);
    expect(driverConn.lastSnapshot()!.self.heat).toBe(1);
    // Steigt der Gesuchte aus, bleibt die Grenze: Kurz aussteigen wäscht niemanden rein.
    r.vehicles.eject(wanted, 'leave');
    expect(wanted.mount).toBeNull();
    for (let i = 0; i < 3; i++) r.run(toCheck(r, driver));
    expect(r.heat.heatOf(driver)).toBe(1);
    // Erst das eigene Aussteigen löscht sie. Die Stufe sinkt danach wie immer bei der Prüfung.
    r.vehicles.eject(driver, 'leave');
    expect(driver.comp.heat.floors.passenger).toBe(0);
    expect(r.heat.heatOf(driver)).toBe(1);
    r.run(toCheck(r, driver));
    expect(r.heat.heatOf(driver)).toBe(0);
  });

  it('steigt die Stufe eines Insassen während der Fahrt über 0, gilt die Grenze sofort für alle', async () => {
    const r = await carRig();
    const { player: driver } = r.join('d');
    const { player: mate } = r.join('m');
    const { player: other } = r.join('o');
    const car = r.car(0);
    const elsewhere = r.car(20);
    expect(r.vehicles.board(driver, car, 0)).toBe(true);
    expect(r.vehicles.board(mate, car, 2)).toBe(true);
    expect(r.vehicles.board(other, elsewhere, 0)).toBe(true);
    expect([r.heat.heatOf(driver), r.heat.heatOf(mate)]).toEqual([0, 0]);
    r.heat.raise(mate, 'kiosk');
    expect(r.heat.heatOf(mate)).toBe(1);
    expect(r.heat.heatOf(driver)).toBe(1);
    expect(driver.comp.heat.floors.passenger).toBe(1);
    // Nur dasselbe Fahrzeug zählt.
    expect(r.heat.heatOf(other)).toBe(0);
  });

  it('Polizisten bekommen nie eine Untergrenze, auch nicht neben einem Gesuchten', async () => {
    const r = await carRig();
    const { player: cop } = r.join('c', 'police');
    const { player: wanted } = r.join('w');
    const car = r.car(0);
    r.heat.setHeat(wanted, 4);
    expect(r.vehicles.board(cop, car, 0)).toBe(true);
    expect(r.vehicles.board(wanted, car, 1)).toBe(true);
    expect(r.heat.heatOf(cop)).toBe(0);
    expect(cop.comp.heat.floors.passenger).toBe(0);
  });

  it('allein im Fahrzeug gibt es keine Untergrenze, Heat sinkt wie zu Fuß', async () => {
    const r = await carRig();
    const { player: robber } = r.join('r');
    const car = r.car(0);
    r.heat.setHeat(robber, 2);
    expect(r.vehicles.board(robber, car, 0)).toBe(true);
    expect(robber.comp.heat.floors.passenger).toBe(0);
    r.run(toCheck(r, robber));
    r.run(toCheck(r, robber));
    r.run(toCheck(r, robber));
    expect(r.heat.heatOf(robber)).toBe(0);
  });
});

describe('Heat im Fahrzeug: Fahrzeugwechsel (4.10: nie sofort, nur unbeobachtet)', () => {
  // Seit M5 in HeatLimits statt als Konstanten in heat.ts: Die Tests lesen dieselben Werte.
  const VEHICLE_SWAP_UNSEEN_TICKS = DEFAULT_LIMITS.heat.vehicleSwapUnseenTicks;
  const VEHICLE_SWAP_COOLDOWN_TICKS = DEFAULT_LIMITS.heat.vehicleSwapCooldownTicks;

  /**
   * Gesuchter mit Stufe level, zuletzt im Fahrzeug first beobachtet. Die Prüfung danach hält
   * (beobachtet), ein neues Intervall ohne Beobachtung beginnt.
   */
  async function seenIn(level: number): Promise<{
    r: Awaited<ReturnType<typeof carRig>>;
    robber: Player;
    conn: FakeConnection;
    first: Vehicle;
    second: Vehicle;
  }> {
    const r = await carRig();
    const { conn, player: robber } = r.join('r');
    const first = r.car(0);
    const second = r.car(20);
    r.heat.setHeat(robber, level);
    expect(r.vehicles.board(robber, first, 0)).toBe(true);
    r.heat.markObserved(robber);
    r.run(toCheck(r, robber));
    expect(r.heat.heatOf(robber)).toBe(level);
    return { r, robber, conn, first, second };
  }

  function swap(r: Awaited<ReturnType<typeof carRig>>, robber: Player, to: Vehicle): void {
    r.vehicles.eject(robber, 'leave');
    expect(r.vehicles.board(robber, to, 0)).toBe(true);
  }

  it('Wechsel ändert die Stufe nie sofort: unbeobachtet erst bei der Prüfung 2 statt 1', async () => {
    const { r, robber, conn, second } = await seenIn(3);
    swap(r, robber, second);
    expect(toCheck(r, robber)).toBeGreaterThanOrEqual(VEHICLE_SWAP_UNSEEN_TICKS);
    r.run(toCheck(r, robber) - 1);
    expect(r.heat.heatOf(robber)).toBe(3);
    expect(conn.lastSnapshot()!.self.heat).toBe(3);
    r.run(1);
    expect(r.heat.heatOf(robber)).toBe(1);
    // Eigene Ursache für die Auswertung (4.11), nicht 'decay'.
    const causes = r.h.telemetry.events.flatMap((event) =>
      event.type === 'heat_change' ? [`${event.from}>${event.to}:${event.cause}`] : [],
    );
    expect(causes.at(-1)).toBe('3>1:vehicleSwap');
  });

  it('weniger als 150 Ticks im neuen Fahrzeug: nur 1, bei der nächsten Prüfung dann 2', async () => {
    const { r, robber, second } = await seenIn(4);
    r.run(toCheck(r, robber) - (VEHICLE_SWAP_UNSEEN_TICKS - 50));
    swap(r, robber, second);
    r.run(toCheck(r, robber));
    expect(r.heat.heatOf(robber)).toBe(3);
    r.run(toCheck(r, robber));
    expect(r.heat.heatOf(robber)).toBe(1);
  });

  it('beobachtet im neuen Fahrzeug: kein Absinken; zuletzt zu Fuß gesehen: kein Wechsel', async () => {
    const { r, robber, second } = await seenIn(3);
    swap(r, robber, second);
    r.run(200);
    r.heat.markObserved(robber);
    r.run(toCheck(r, robber));
    expect(r.heat.heatOf(robber)).toBe(3);
    // Zu Fuß gesehen, danach eingestiegen: Es gibt kein Fahrzeug, nach dem jemand sucht.
    const { r: r2, robber: walker, first } = await seenIn(3);
    r2.vehicles.eject(walker, 'leave');
    r2.run(toCheck(r2, walker) - 400);
    r2.heat.markObserved(walker);
    r2.run(1);
    expect(r2.vehicles.board(walker, first, 0)).toBe(true);
    r2.run(toCheck(r2, walker));
    expect(r2.heat.heatOf(walker)).toBe(3);
    r2.run(toCheck(r2, walker));
    expect(r2.heat.heatOf(walker)).toBe(2);
  });

  it(`einmal in ${VEHICLE_SWAP_COOLDOWN_TICKS} Ticks, mit dem Kleidungswechsel zusammen höchstens 2`, async () => {
    const { r, robber, first, second } = await seenIn(5);
    swap(r, robber, second);
    r.run(toCheck(r, robber));
    expect(r.heat.heatOf(robber)).toBe(3);
    // Im zweiten Fahrzeug gesehen, zurück ins erste: Die Abklingzeit läuft noch.
    r.heat.markObserved(robber);
    r.run(toCheck(r, robber));
    expect(r.heat.heatOf(robber)).toBe(3);
    swap(r, robber, first);
    r.run(toCheck(r, robber));
    expect(r.heat.heatOf(robber)).toBe(2);
    expect(robber.comp.heat.swapReadyTick).toBeGreaterThan(r.h.world.tick);

    // Kleidungs- und Fahrzeugwechsel in derselben Prüfung: 2, nicht 3.
    const { r: r2, robber: other, second: car2 } = await seenIn(5);
    swap(r2, other, car2);
    r2.run(toCheck(r2, other) - 1);
    other.comp.heat.disguise = true;
    r2.run(1);
    expect(r2.heat.heatOf(other)).toBe(3);
  });

  it('nie unter die Untergrenze: Mitfahrer eines Gesuchten bleiben bei 1', async () => {
    const { r, robber, second } = await seenIn(3);
    const { player: mate } = r.join('m');
    r.heat.setHeat(mate, 2);
    swap(r, robber, second);
    expect(r.vehicles.board(mate, second, 1)).toBe(true);
    expect(robber.comp.heat.floors.passenger).toBe(1);
    r.run(toCheck(r, robber));
    expect(r.heat.heatOf(robber)).toBe(1);
    r.run(toCheck(r, robber));
    expect(r.heat.heatOf(robber)).toBe(1);
  });

  it('Bytes mit und ohne Beobachtung im neuen Fahrzeug sind bis zur Prüfung gleich', async () => {
    // HeatOracle (Abschnitt 7): Ein Client erfährt am eigenen Datenstrom nicht vor der Prüfung,
    // ob der Wechsel zählt.
    const record = async (
      watched: boolean,
    ): Promise<{ lines: string[]; check: number; after: number }> => {
      const { r, robber, conn, second } = await seenIn(3);
      const lines: string[] = [];
      const send = conn.send.bind(conn);
      conn.send = (bytes: Uint8Array): void => {
        lines.push(`${r.h.world.tick}:${Buffer.from(bytes).toString('hex')}`);
        send(bytes);
      };
      swap(r, robber, second);
      const check = robber.comp.heat.nextCheckTick;
      r.run(200);
      if (watched) r.heat.markObserved(robber);
      r.run(toCheck(r, robber) + 5);
      return { lines, check, after: r.heat.heatOf(robber) };
    };
    const watched = await record(true);
    const unseen = await record(false);
    expect(watched.check).toBe(unseen.check);
    const before = (lines: string[]): string[] =>
      lines.filter((line) => Number(line.split(':')[0]) < watched.check);
    expect(before(watched.lines).length).toBeGreaterThan(100);
    expect(before(watched.lines)).toEqual(before(unseen.lines));
    expect(watched.after).toBe(3);
    expect(unseen.after).toBe(1);
  });
});
