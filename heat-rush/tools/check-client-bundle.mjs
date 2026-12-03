#!/usr/bin/env node
/**
 * CI-Prüfung: Im ausgelieferten Client-Bundle darf kein serverseitiger Code stehen.
 * Sucht in apps/client/dist nach Merkmalen, die nur in Server-Paketen vorkommen
 * (Sitzungs-Geheimnis, Anti-Cheat-Grenzwerte, Entwickler-Login, Sichtbarkeits-Tabellen,
 * Server-Daten der Level, seit M4 Ledger und Crime-Loop) und nach Source-Maps.
 */
import { Buffer } from 'node:buffer';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { dirname, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const dist = join(root, 'apps', 'client', 'dist');

/** Zeichenketten, die nur in serverseitigem Code vorkommen. */
const FORBIDDEN = [
  'SESSION_SECRET',
  'DISCORD_CLIENT_SECRET',
  'createHmac',
  'heatrush-ticket-v',
  'violationKickScore',
  'inputBucketCapacity',
  'maxCredits',
  'dev-login',
  // packages/anticheat (Schuss-Aufzeichnung)
  'heatrush-shot-v',
  // apps/game-server (Grenzwerte für Reconnect und Aktionen)
  'reconnectHoldTicks',
  'actionBucketCapacity',
  // Fog-of-War (M3): Kennung der PVS-Datei, Zugriff auf die Tabelle, Budget der Sichtbarkeit.
  // Die Kennung nur als Zeichenkette mit Anführungszeichen: Die vier Buchstaben allein kommen
  // mit etwas Pech auch in eingebettetem Base64 vor (Rapier-WASM) und wären dann falscher Alarm.
  '"HRPV"',
  "'HRPV'",
  '`HRPV`',
  'objectsFrom',
  'raysPerPass',
  // apps/game-server/src/content (Beute-Tabellen und Container der Level)
  'LOOT_TABLES',
  'pvsLayers',
  // M4: packages/ledger (Tabellen, Rollen und Formeln der Buchführung) und die Server-Daten des
  // Crime-Loops (src/content/loop.server.ts: Alarm, Nachfüllzeit, Lage der Extraction-Punkte)
  'factor_bp',
  'city_round',
  'hr_shard',
  'restockTick',
  'silentAlarmPct',
  'LOOP_SERVER',
  // M5: Server-Inhalt von Port Solano (src/content/portsolano.server.ts, src/content/plan):
  // Fahrspuren, geheimer Startwert der Fahrpläne, Stellen für Sperren. Dazu die Grenzwerte der
  // neuen Systeme (limits.ts), die ein Client nie kennen darf.
  'portsolano.server',
  'laneGraph',
  'planSeed',
  'roadblockSites',
  'witnessRaysPerSecond',
  'pickNoticePct',
  'ramImmuneTicks',
];

/** Dateien, die gar nicht im Bundle liegen dürfen: gebackene Sichtbarkeits-Tabellen, Mitschnitte. */
const FORBIDDEN_FILES = /\.(pvs|hrcap)$/;
/** So beginnt jede PVS-Datei, egal unter welchem Namen sie im Bundle läge. */
const PVS_MAGIC = Buffer.from('HRPV', 'latin1');

function walk(dir) {
  const files = [];
  for (const entry of readdirSync(dir)) {
    const path = join(dir, entry);
    if (statSync(path).isDirectory()) files.push(...walk(path));
    else files.push(path);
  }
  return files;
}

let files;
try {
  files = walk(dist);
} catch {
  console.error(
    `Kein Build gefunden unter ${relative(root, dist)}. Zuerst "pnpm --filter @heatrush/client build" ausführen.`,
  );
  process.exit(2);
}

const problems = [];
for (const file of files) {
  const name = relative(root, file);
  if (file.endsWith('.map')) {
    problems.push(`${name}: Source-Maps dürfen nicht ausgeliefert werden`);
    continue;
  }
  if (FORBIDDEN_FILES.test(file)) {
    problems.push(`${name}: Sichtbarkeits-Tabellen und Mitschnitte bleiben auf dem Server`);
    continue;
  }
  const bytes = readFileSync(file);
  if (bytes.subarray(0, PVS_MAGIC.length).equals(PVS_MAGIC)) {
    problems.push(`${name}: ist eine Sichtbarkeits-Tabelle (PVS)`);
    continue;
  }
  if (!/\.(js|mjs|html|css|json)$/.test(file)) continue;
  const text = bytes.toString('utf8');
  for (const needle of FORBIDDEN) {
    if (text.includes(needle)) problems.push(`${name}: enthält "${needle}"`);
  }
  if (/sourceMappingURL=/.test(text)) problems.push(`${name}: verweist auf eine Source-Map`);
}

if (problems.length > 0) {
  console.error('Serverseitiger Code im Client-Bundle gefunden:');
  for (const problem of problems) console.error(`  - ${problem}`);
  process.exit(1);
}
console.log(`Client-Bundle sauber (${files.length} Dateien geprüft).`);
