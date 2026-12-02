/**
 * Ein Worker des Bakes: eigener Rechenkern mit eigener SimWorld. Er bekommt Päckchen von
 * Zellen und liefert deren Ergebnisse. Gestartet über worker-entry.mjs.
 */
import { parentPort, workerData } from 'node:worker_threads';
import { BakeCore, type BakeContext } from './core';

const port = parentPort;
if (port === null) throw new Error('worker.ts läuft nur als Worker des Bakes');

const core = await BakeCore.create(workerData as BakeContext);
port.on('message', (message: { cells?: number[]; stop?: boolean }) => {
  if (message.stop === true || message.cells === undefined) {
    core.dispose();
    port.close();
    return;
  }
  const results = message.cells.map((cell) => core.bakeCell(cell));
  port.postMessage({ results, stats: core.stats });
});
port.postMessage({ ready: true });
