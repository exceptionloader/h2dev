/**
 * `pnpm perf:load`: Ladezeit bis "spielbar" unter 15 s (docs/design/M5.md 1.3 Zeile 2):
 * Playwright, Chromium, kalter Cache, über das Chrome-DevTools-Protokoll auf 50 Mbit/s und 20 ms
 * gedrosselt; "spielbar" heißt erster Snapshot verarbeitet, 3 × 3 Kollisions-Kacheln und die
 * Bezirks-Kachel des Spawns geladen, Eingabe frei.
 *
 * TODO(HR) M5-I: Platzhalter. Die Messung braucht einen Game-Server auf Port Solano (LEVEL_ID=4)
 * und ein Signal "spielbar" im Client. Beides fehlt noch (docs/OFFEN.md unter M5). Bis dahin
 * misst `pnpm perf:size` die Bytes bis "spielbar" und `pnpm perf:scene` die Zeit, bis die Stadt
 * in der Messszene steht.
 */
console.error(
  'perf:load ist noch nicht messbar: Der Server startet Port Solano nicht (LEVEL_ID=4), und der ' +
    'Client meldet "spielbar" nicht (docs/OFFEN.md, M5). Ersatz: pnpm perf:size und pnpm perf:scene.',
);
process.exitCode = 2;
