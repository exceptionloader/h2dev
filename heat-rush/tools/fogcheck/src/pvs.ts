/**
 * Besorgt die gebackene Sichtbarkeits-Tabelle eines Levels für Abnahme und Lasttest. Die Datei
 * ist ein Build-Ergebnis (pnpm pvs:bake) und liegt nicht im Repository. Fehlt sie, wird hier
 * einmal gebacken und unter node_modules/.cache abgelegt: Der nächste Lauf findet sie wieder.
 */
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { availableParallelism } from 'node:os';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { LevelDef } from '@heatrush/content';
import { decodePvs, pvsLevelHash, serverLevelFor, type BakedPvs } from '@heatrush/game-server';
import { bakePvs } from '@heatrush/pvs-bake';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../../..');

export interface PreparedPvs {
  pvs: BakedPvs;
  /** Datei, aus der die Tabelle stammt oder in die sie eben gebacken wurde. */
  file: string;
  /** true: Die Tabelle wurde in diesem Aufruf gebacken. */
  baked: boolean;
  bakeMs: number;
}

/**
 * Liefert die Tabelle zum Level: zuerst die Datei des Servers (apps/game-server/data), dann
 * die aus dem Zwischenspeicher, sonst wird gebacken. Eine Datei, die nicht zum Level passt
 * (anderer Hash der Geometrie), wird übergangen.
 */
export async function ensurePvs(
  level: LevelDef,
  options: { threads?: number } = {},
): Promise<PreparedPvs> {
  const content = serverLevelFor(level.id, level.killY);
  const hash = Buffer.from(pvsLevelHash(level, content)).toString('hex').slice(0, 16);
  const cached = resolve(ROOT, 'node_modules/.cache/heatrush', `${level.id}-${hash}.pvs`);
  for (const file of [resolve(ROOT, 'apps/game-server/data', `${level.id}.pvs`), cached]) {
    if (!existsSync(file)) continue;
    try {
      return { pvs: decodePvs(readFileSync(file), level, content), file, baked: false, bakeMs: 0 };
    } catch {
      // Veraltet oder beschädigt: weiter zur nächsten Quelle.
    }
  }
  const started = performance.now();
  const threads = options.threads ?? Math.max(0, Math.min(3, availableParallelism() - 1));
  const result = await bakePvs({ level, content, threads });
  mkdirSync(dirname(cached), { recursive: true });
  // Erst unter anderem Namen schreiben: Zwei Läufe zugleich sehen nie eine halbe Datei.
  const temporary = `${cached}.${process.pid}.tmp`;
  writeFileSync(temporary, result.file);
  renameSync(temporary, cached);
  return {
    pvs: decodePvs(result.file, level, content),
    file: cached,
    baked: true,
    bakeMs: performance.now() - started,
  };
}
