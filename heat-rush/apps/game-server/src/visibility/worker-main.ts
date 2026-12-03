/**
 * Einstiegspunkt des Sichtbarkeits-Workers (worker_threads). Er baut sich eine eigene SimWorld
 * aus dem Level, liest Frames aus dem gemeinsamen Puffer und schreibt Zeilen zurück. Die World
 * des Spiels sieht er nie (docs/design/M3.md 4.2).
 *
 * Die Schleife blockiert den Thread mit Atomics.wait, bis ein neuer Frame da ist. Nachrichten
 * braucht sie nicht: Auch Anweisungen stehen im Puffer. Kommt der Worker nicht hinterher,
 * rechnet er nur den neuesten Frame, ältere fallen weg.
 *
 * Eine Ausnahme beendet den Worker. Der Haupt-Thread merkt das, überträgt solange großzügig
 * (Fehler heißen "sichtbar") und startet einen neuen.
 *
 * NUR SERVERSEITIG.
 */
import { performance } from 'node:perf_hooks';
import { parentPort, workerData } from 'node:worker_threads';
import type { BoxDef } from '@heatrush/content';
import type { SimWorld } from '@heatrush/sim';
import { loadLevelWorld } from '../world/tiles';
import { VisibilityPass } from './pass';
import { importPvs } from './pvs';
import { PvsMask, VIS_MASK_BYTES } from './pvs-mask';
import { SharedFrame, SharedResults, WorkerControl, type VisibilityWorkerData } from './shared';
import { VisFlag, createVisFrame, type Pvs } from './types';

/** So lange schläft die Schleife höchstens, bevor sie die Anweisungen neu liest. */
const IDLE_WAIT_MS = 250;
const WARM_UP_PASSES = 60;
const WARM_UP_FIGURES = 16;

/**
 * Rechnet vor dem ersten echten Frame einige Durchläufe mit erfundenen Figuren an den
 * Spawn-Punkten. Der erste Durchlauf eines frischen Workers ist um ein Vielfaches langsamer als
 * die späteren (der Code ist noch nicht übersetzt): Ohne Aufwärmen liefe er in die Abbruchzeit,
 * und die ersten Spieler sähen sich einige Ticks zu spät. Das Ergebnis wird verworfen.
 */
function warmUp(
  sim: SimWorld,
  data: VisibilityWorkerData,
  pvs: Pvs | null,
  tileBoxes: readonly BoxDef[] | null,
): void {
  // Kein Abbruch, keine Verdecker schalten: Die Welt bleibt, wie sie ist.
  const pass = new VisibilityPass({
    sim,
    fog: data.fog,
    ownsWorld: false,
    ...(tileBoxes ? { tileBoxes } : {}),
  });
  const mask = pvs ? new PvsMask(pvs, data.level) : null;
  const open = new Uint8Array(VIS_MASK_BYTES).fill(0xff);
  const frame = createVisFrame();
  const ids = sim.occluderIds();
  for (let index = 0; index < ids.length && index < frame.occluders.length * 8; index++) {
    if (sim.isOccluderActive(ids[index]!)) frame.occluders[index >> 3]! |= 1 << (index & 7);
  }
  frame.count = WARM_UP_FIGURES;
  for (let tick = 0; tick < WARM_UP_PASSES; tick++) {
    frame.tick = tick;
    for (let slot = 0; slot < WARM_UP_FIGURES; slot++) {
      const spawn = sim.spawnState(slot);
      frame.flags[slot] = VisFlag.Target | VisFlag.Viewer;
      // Die Figuren laufen auseinander, damit jeder Durchlauf etwas zu prüfen hat.
      frame.x[slot] = spawn.x + (slot % 4) * tick * 0.3;
      frame.y[slot] = spawn.y;
      frame.z[slot] = spawn.z + ((slot >> 2) % 4) * tick * 0.3;
      frame.yaw[slot] = (tick * 997 * (slot + 1)) & 0xffff;
      frame.reach[slot] = 2;
      frame.viewRange[slot] = 250;
    }
    if (mask) mask.update(frame);
    pass.run(frame, mask ? mask.bits : open);
  }
}

async function main(): Promise<void> {
  const port = parentPort;
  if (!port) throw new Error('worker-main.ts läuft nur als Worker');
  const data = workerData as VisibilityWorkerData;
  const shared = new SharedFrame(data.frame);
  const results = new SharedResults(data.result);
  // Seit M5 mit Kacheln, wie im Haupt-Thread: Passt das Manifest nicht, endet der Worker, und
  // der Server startet nicht (WorkerVisibility.ready()).
  const { sim, tileBoxes } = await loadLevelWorld(data.level, data.tilesDir);
  // Die Quader der Kacheln gehen an die Beweise ohne Strahl (PassOptions.tileBoxes).
  const boxes = tileBoxes ? { tileBoxes } : {};
  const pass = new VisibilityPass({
    sim,
    fog: data.fog,
    ownsWorld: true,
    clock: () => performance.now(),
    ...boxes,
  });
  const pvs = data.pvs ? importPvs(data.pvs, data.level) : null;
  const ownMask = pvs ? new PvsMask(pvs, data.level) : null;
  const sharedMask = new Uint8Array(VIS_MASK_BYTES);
  const frame = createVisFrame();
  warmUp(sim, data, pvs, tileBoxes);

  port.postMessage({ type: 'ready' });

  for (;;) {
    const control = shared.currentControl();
    if (control === WorkerControl.Quit) break;
    if (data.testHooks) {
      if (control === WorkerControl.Fail) throw new Error('Absichtlicher Absturz (Test)');
      if (control === WorkerControl.Stall) {
        shared.sleep(shared.wakeCount(), IDLE_WAIT_MS);
        continue;
      }
    }
    // Erst den Weck-Zähler lesen, dann nach einem neuen Frame sehen: Kommt dazwischen einer,
    // hat sich der Zähler bewegt, und sleep() kehrt sofort zurück.
    const wake = shared.wakeCount();
    if (shared.frameNumber() === shared.readNumber) {
      shared.sleep(wake, IDLE_WAIT_MS);
      continue;
    }
    const started = performance.now();
    const hasMask = shared.read(frame, sharedMask);
    let mask = sharedMask;
    if (ownMask) {
      ownMask.update(frame);
      mask = ownMask.bits;
    } else if (!hasMask) {
      // Weder eigene Tabelle noch mitgelieferte Vorauswahl: Das ist ein Fehler im Aufbau.
      throw new Error('Der Frame trägt keine PVS-Vorauswahl');
    }
    pass.run(frame, mask);
    results.publish(
      shared.readNumber,
      frame.tick,
      pass.rows,
      pass.rowTick,
      pass.counters,
      performance.now() - started,
    );
  }
  sim.dispose();
}

void main();
