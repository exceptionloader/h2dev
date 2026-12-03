import { FOGTEST_LEVEL } from './fogtest';
import type { BoxDef, LevelDef, Vec3 } from './level';

/**
 * Testlevel "Kioskviertel" (M4): das Blockviertel aus M3 mit den Gebäudeteilen für die kleinen
 * Delikte (Prompt Kapitel 5): zwei Kiosk-Theken, eine Tankstelle mit Kasse und Zapfsäulen und
 * zwei Geldautomaten an Hauswänden. Bis die Südstadt von Port Solano in M5 kommt.
 *
 * Hier steht nur sichtbare Geometrie. Welche Theke ein Delikt-Ziel ist, wo Kameras hängen und wo
 * die 6 Extraction-Punkte liegen, steht nur im Server (apps/game-server/src/content/
 * loop.server.ts): Lage der Punkte ist Event-Daten und gehört nicht ins Client-Paket (Prompt 8.2).
 */
// Testlevel: Das Spiel läuft auf Port Solano (Level 4) mit eigenen, erzeugten Daten. Das
// Kioskviertel bleibt für Tests der Regeln aus M4, die eine kleine, feste Karte brauchen.

/** Mitte des Blocks mit dieser Nummer (0 bis 5), wie im Blockviertel. */
function blockCenter(index: number): number {
  return -160 + 64 * index;
}

/** Halbe Kantenlänge eines Hauses im Blockviertel. */
const HOUSE = 20;

const extra: BoxDef[] = [];

/** Theke im Erdgeschoss eines Hauses, 8 m westlich und 15 m südlich der Hausmitte. */
function counter(id: string, i: number, j: number): Vec3 {
  const x = blockCenter(i) - 8;
  const z = blockCenter(j) - 15;
  extra.push({ id, kind: 'block', center: [x, 0.5, z], halfExtents: [1.5, 0.5, 0.4] });
  return [x, 0, z];
}

const kioskA = counter('kiosk-a', 1, 1);
const kioskB = counter('kiosk-b', 4, 4);
const gasCounter = counter('gas-counter', 5, 0);

/** Zapfsäule in der Straße westlich der Tankstelle (zwischen Block 4 und 5). */
function pump(id: string, z: number): Vec3 {
  extra.push({ id, kind: 'block', center: [122, 0.7, z], halfExtents: [0.4, 0.7, 0.6] });
  return [122, 0, z];
}

const pumpA = pump('gas-pump-1', -172);
const pumpB = pump('gas-pump-2', -164);

/**
 * Geldautomat an einer Außenwand im Erdgeschoss. side = +1: an der Westwand (Front nach Westen),
 * -1: an der Ostwand (Front nach Osten).
 */
function atm(id: string, i: number, j: number, side: 1 | -1, dz: number): Vec3 {
  const wall = blockCenter(i) - side * HOUSE;
  const x = wall - side * 0.3;
  const z = blockCenter(j) + dz;
  extra.push({ id, kind: 'block', center: [x, 1, z], halfExtents: [0.3, 1, 0.4] });
  return [x, 0, z];
}

const atmA = atm('atm-a', 3, 2, 1, -4);
const atmB = atm('atm-b', 2, 3, -1, 4);

/** Schutzzonen wie im Blockviertel: je eine Kreuzung um die Spawns. */
const safeZones = FOGTEST_LEVEL.safeZones ?? [];

export const LOOP_LEVEL: LevelDef = {
  id: 3,
  name: 'Kioskviertel',
  killY: FOGTEST_LEVEL.killY,
  spawns: FOGTEST_LEVEL.spawns,
  boxes: [...FOGTEST_LEVEL.boxes, ...extra],
  ...(FOGTEST_LEVEL.bounds ? { bounds: FOGTEST_LEVEL.bounds } : {}),
  doors: FOGTEST_LEVEL.doors ?? [],
  hideSpots: FOGTEST_LEVEL.hideSpots ?? [],
  lightZones: FOGTEST_LEVEL.lightZones ?? [],
  safeZones,
};

/**
 * Feste Punkte im Kioskviertel, auf die sich Server-Daten und Tests beziehen: Mitte jeder Theke
 * und jedes Automaten auf Bodenhöhe. Nichts davon ist geheim, es ist sichtbare Geometrie.
 */
export const LOOP_MARKS = Object.freeze({
  kiosks: Object.freeze([kioskA, kioskB]),
  gasStation: gasCounter,
  gasPumps: Object.freeze([pumpA, pumpB]),
  atms: Object.freeze([atmA, atmB]),
});
