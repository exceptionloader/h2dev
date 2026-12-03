import { availableParallelism } from 'node:os';
import { LOOP_LEVEL } from '@heatrush/content';
import { CrimeTargetType } from '@heatrush/protocol';
import { describe, expect, it, vi } from 'vitest';
import { LOOP_SERVER } from '../../../apps/game-server/src/content/loop.server';
import { recordObjectIds } from '../../../apps/game-server/src/visibility/pvs';
import { bakePvs } from '../src/index';
import { bakeObjects } from '../src/objects';
import { decodePvs, isLoopContent, pvsGridFor, serverLevelFor } from '../src/server';

/**
 * Das Kioskviertel (Level 3, docs/design/M4.md 3.1) im Register der Server-Daten. Der Bake liest
 * es über serverLevelFor wie der Server: Kennt das Register Level 3 nicht, backt
 * "pnpm pvs:bake --level 3" eine Tabelle ohne Container und Delikt-Ziele, die der Server ablehnt.
 */
describe('Server-Daten des Kioskviertels', () => {
  it('serverLevelFor kennt das Kioskviertel', () => {
    const content = serverLevelFor(LOOP_LEVEL.id, LOOP_LEVEL.killY);
    expect(content).toBe(LOOP_SERVER);
    expect(isLoopContent(content)).toBe(true);
    if (!isLoopContent(content)) return;
    expect(content.crimeTargets).toHaveLength(5);
    expect(content.crimeTargets.map((target) => target.type).sort()).toEqual([
      CrimeTargetType.Kiosk,
      CrimeTargetType.Kiosk,
      CrimeTargetType.GasStation,
      CrimeTargetType.Atm,
      CrimeTargetType.Atm,
    ]);
    expect(content.cameras.length).toBeGreaterThan(0);
    expect(content.cameras).toEqual(LOOP_SERVER.cameras);
    expect(content.containers.length).toBeGreaterThan(0);
  });

  it('das Register gilt auch, wenn loop.server.ts vor content/index.ts geladen wird', async () => {
    // Der Import zwischen beiden Dateien ist zyklisch. Wer zuerst loop.server.ts lädt (wie
    // visibility/pvs.ts), darf im Register kein halb geladenes LOOP_SERVER finden.
    vi.resetModules();
    const loop = await import('../../../apps/game-server/src/content/loop.server');
    const index = await import('../../../apps/game-server/src/content/index');
    expect(index.serverLevelFor(LOOP_LEVEL.id)).toBe(loop.LOOP_SERVER);
    expect(loop.serverContentFor(LOOP_LEVEL.id)).toBe(loop.LOOP_SERVER);
    expect(index.LOOP_SERVER).toBe(loop.LOOP_SERVER);
  });

  it('bakeObjects folgt recordObjectIds auch im Kioskviertel', () => {
    const content = serverLevelFor(LOOP_LEVEL.id, LOOP_LEVEL.killY);
    const grid = pvsGridFor(LOOP_LEVEL, content);
    const ids = bakeObjects(LOOP_LEVEL, content, grid).map((object) => object.id);
    expect(ids).toEqual(recordObjectIds(LOOP_LEVEL, content));
    // Die Delikt-Ziele stehen am Ende, nach Türen und Containern.
    expect(ids.slice(-5)).toEqual(LOOP_SERVER.crimeTargets.map((target) => target.id));
  });

  it('gebackene Tabelle für Level 3 lädt im Server und nennt jedes Delikt-Ziel', async () => {
    const level = LOOP_LEVEL;
    const content = serverLevelFor(level.id, level.killY);
    if (!isLoopContent(content)) throw new Error('Level 3 ohne Delikt-Ziele');
    const threads = Math.max(0, Math.min(3, availableParallelism() - 1));
    const bake = await bakePvs({ level, content, threads });
    expect(bake.stats.objects).toBe(recordObjectIds(level, content).length);
    // So prüft der Server beim Start: Wirft decodePvs, startet ein Shard auf Level 3 nicht.
    const pvs = decodePvs(bake.file, level, content);
    for (const target of content.crimeTargets) {
      const cell = pvs.cellOf(...target.position);
      expect(cell, `Zelle von Ziel ${target.id}`).toBeGreaterThanOrEqual(0);
      expect(pvs.objectsFrom(cell), `Objekte der Zelle von Ziel ${target.id}`).toContain(target.id);
    }
    // Die Liste nennt ein Ziel nicht überall: Hinter den Häusern bleibt es unbekannt.
    const listing = new Map<number, number>();
    for (let cell = 0; cell < pvs.cellCount; cell++) {
      for (const id of pvs.objectsFrom(cell)) listing.set(id, (listing.get(id) ?? 0) + 1);
    }
    for (const target of content.crimeTargets) {
      expect(listing.get(target.id) ?? 0).toBeLessThan(pvs.validCells);
    }
  }, 180_000);
});
