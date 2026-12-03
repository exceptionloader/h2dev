/**
 * `pnpm perf:csp`: Der Client unter einer CSP nur für den eigenen Ursprung lädt je eine KTX2-,
 * Draco- und Meshopt-Datei, jede fremde Anfrage ist ein Fehler (docs/design/M5.md 8.3, Kapitel 10).
 *
 * TODO(HR) M5-I: Platzhalter. Es fehlt eine Seite im Client, die je eine Datei jedes Formats über
 * die Decoder aus assets.ts lädt und das Ergebnis meldet (wie window.__heatrushBench für die
 * Messszene), und Beispieldateien der drei Formate unter einer freien Lizenz (docs/OFFEN.md, M5).
 */
console.error(
  'perf:csp ist noch nicht messbar: Es fehlen eine Prüfseite im Client und Beispieldateien für ' +
    'KTX2, Draco und Meshopt (docs/OFFEN.md, M5).',
);
process.exitCode = 2;
