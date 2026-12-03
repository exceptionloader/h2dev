# Lizenzen der Dateien im Client

Stand: M5. Diese Liste nennt jede Datei, die der Client zur Laufzeit lädt und nicht aus dem eigenen
Quelltext gebaut wird, mit Herkunft und Lizenz. Grafiken, Modelle, Animationen und Töne liefert der
Auftraggeber (Kapitel 14); bis dahin sind Stadt, Figuren und Fahrzeuge Quader aus dem eigenen Code
und die Töne Oszillatoren (keine fremden Dateien).

## Decoder und Laufzeit (im Build unter `apps/client/dist/assets`)

| Datei | Herkunft | Lizenz (laut Paket) |
|---|---|---|
| `draco_decoder_gltf-*.wasm`, `draco_decoder_gltf-*.js`, `draco_wasm_wrapper_gltf-*.js` | Draco-Decoder von Google, mitgeliefert in `@babylonjs/core` 9.38.1 | Apache-2.0 |
| `msc_basis_transcoder-*.wasm`, `msc_basis_transcoder-*.js`, `uastc_*.wasm` | Basis-Universal-Transcoder für KTX2, mitgeliefert in `@babylonjs/ktx2decoder` 9.38.1 | Apache-2.0 |
| `zstddec-*.wasm` | Zstandard-Decoder für KTX2 (Superkompression), mitgeliefert in `@babylonjs/ktx2decoder` 9.38.1 | Paket Apache-2.0; Zstandard selbst steht unter BSD-3-Clause oder GPL-2.0 (vor Veröffentlichung prüfen) |
| Meshopt-Decoder (im Haupt-Bundle) | `meshoptimizer` 1.3.0 | MIT |
| `rapier-*.js` (Physik, WASM als Base64) | `@dimforge/rapier3d-deterministic-compat` 0.21.0 | Apache-2.0 |
| Übriges JavaScript im Haupt-Bundle | `@babylonjs/core`, `@babylonjs/loaders` 9.38.1 und eigener Code | Apache-2.0 und eigener Code |

Die Decoder kommen nur vom eigenen Ursprung (`apps/client/src/assets.ts`, `configureDecoders`): Ein
Nachladen vom CDN ist abgeschaltet.

## Prüfdateien für KTX2, Draco und Meshopt

`pnpm perf:csp` soll je eine selbst erzeugte Datei der drei Formate laden (Entwurf 8.3). Diese Dateien
gibt es noch nicht (Platzhalter, [`OFFEN.md`](OFFEN.md), M5). Sie werden mit den Werkzeugen aus den
Entwicklungs-Abhängigkeiten aus eigenem Inhalt erzeugt (`ktx2-encoder`, `draco3dgltf`,
`meshoptimizer`, `@gltf-transform/*`) und stehen dann hier mit Lizenz „eigenes Werk“.

## Karte

Port Solano (Kacheln unter `tiles/4/`, Darstellungs-Kacheln unter `chunks/4/`) entsteht vollständig
aus dem eigenen Quelltext (`packages/content/src/portsolano`, `pnpm map:build`). Keine fremden Dateien.
