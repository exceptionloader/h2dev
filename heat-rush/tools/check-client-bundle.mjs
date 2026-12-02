#!/usr/bin/env node
/**
 * CI-Prüfung: Im ausgelieferten Client-Bundle darf kein serverseitiger Code stehen.
 * Sucht in apps/client/dist nach Merkmalen, die nur in Server-Paketen vorkommen
 * (Sitzungs-Geheimnis, Anti-Cheat-Grenzwerte, Entwickler-Login) und nach Source-Maps.
 */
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
];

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
  if (!/\.(js|mjs|html|css|json)$/.test(file)) continue;
  const text = readFileSync(file, 'utf8');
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
