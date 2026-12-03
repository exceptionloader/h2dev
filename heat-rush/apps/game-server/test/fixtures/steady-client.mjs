/**
 * Ehrlicher Client mit fester Uhr für Tests, die den Server anhalten. Er läuft als
 * Worker-Thread: Nur so sendet er weiter, während die Ereignisschleife des Servers steht.
 *
 * Er sendet eine Eingabe pro Tick seiner eigenen Uhr, jeweils `lead` Ticks vor dem Server,
 * und regelt absichtlich nichts nach. Was er falsch macht, zeigt sich also nicht hier.
 *
 * Die Nachrichten baut der Test mit dem echten Encoder. Hier werden nur zwei Zahlen an festen
 * Stellen eingesetzt (Aufbau siehe docs/design/M2.md, Abschnitt 1).
 */
import { parentPort, workerData } from 'node:worker_threads';
import WebSocket from 'ws';

const TICK_MS = 1000 / 30;
/** Wie der echte Client: ohne Snapshots keine neuen Eingaben. */
const STALL_TIMEOUT_MS = 500;
const OP_WELCOME = 0x81;
const OP_SNAPSHOT = 0x82;
const OP_KICK = 0x84;
/** Welcome: Opcode, Version u16, Spieler-ID u16, Tickrate u8, dann der Server-Tick u32. */
const WELCOME_TICK_OFFSET = 6;
const SNAPSHOT_TICK_OFFSET = 1;
const INPUT_TICK_OFFSET = 1;
const INPUT_ACK_OFFSET = 5;

const { url, hello, input, lead } = workerData;
const socket = new WebSocket(url);
socket.binaryType = 'arraybuffer';

let startTick = 0;
let startedAt = 0;
let lastSent = 0;
let lastSnapshotTick = 0;
let lastSnapshotAt = 0;
let sent = 0;

function pump() {
  if (socket.readyState !== WebSocket.OPEN) return;
  setTimeout(pump, 4);
  const now = performance.now();
  if (now - lastSnapshotAt > STALL_TIMEOUT_MS) return;
  const target = startTick + Math.floor((now - startedAt) / TICK_MS) + lead;
  while (lastSent < target) {
    lastSent++;
    const bytes = new Uint8Array(input);
    const view = new DataView(bytes.buffer);
    view.setUint32(INPUT_TICK_OFFSET, lastSent, true);
    view.setUint32(INPUT_ACK_OFFSET, lastSnapshotTick, true);
    socket.send(bytes);
    sent++;
  }
}

socket.on('open', () => socket.send(new Uint8Array(hello)));
socket.on('message', (data) => {
  const view = new DataView(data);
  const op = view.getUint8(0);
  if (op === OP_WELCOME) {
    startTick = view.getUint32(WELCOME_TICK_OFFSET, true);
    startedAt = performance.now();
    lastSnapshotAt = startedAt;
    lastSent = startTick + lead;
    pump();
    parentPort.postMessage({ type: 'playing' });
  } else if (op === OP_SNAPSHOT) {
    lastSnapshotTick = view.getUint32(SNAPSHOT_TICK_OFFSET, true);
    lastSnapshotAt = performance.now();
  } else if (op === OP_KICK) {
    parentPort.postMessage({ type: 'kick', reason: view.getUint8(1) });
  }
});
socket.on('close', () => parentPort.postMessage({ type: 'closed', sent }));
socket.on('error', () => parentPort.postMessage({ type: 'closed', sent }));
parentPort.on('message', (message) => {
  if (message === 'stop') socket.terminate();
});
