# HEAT RUSH

Kostenlose Multiplayer-Crime-Sandbox (Räuber gegen Polizei, Extraction) als Discord Activity.
Das vollständige Konzept steht in [`GAME_DEV_PROMPT.md`](GAME_DEV_PROMPT.md).

**Stand: Meilenstein M3 (Fog-of-War).** Crew und Polizei spielen gegeneinander: Waffen mit
serverseitigen Treffern und Lag Compensation, K. o. und Wiedereinstieg, Taser, Ergeben, Handschellen
und Zelle, Reconnect innerhalb von 60 Sekunden, Touch- und Gamepad-Steuerung
([`docs/M2.md`](docs/M2.md)). Seit M3 bekommt ein Client nur noch, was seine Figur sehen kann: Der
Server rechnet die Sicht selbst und überträgt alles andere gar nicht. Dazu kommen Verstecke, Türen,
Container mit „Inhalt erst beim Öffnen“, Geräusche mit Richtung statt Ort und Schleichen. Es gibt zwei
Testgelände: das Graybox-Gelände und das „Blockviertel“ mit Häusern, Türen und Verstecken. Was genau
fertig ist, steht in [`docs/M3.md`](docs/M3.md). Der Beute-Kreislauf, die Stadt Port Solano und
Heists folgen in M4 bis M6.

## Schnellstart (lokal, ohne Discord)

Voraussetzungen: Node.js 22.9 oder neuer, pnpm 10.

```bash
pnpm install
cp .env.example .env
# In .env SESSION_SECRET setzen (mindestens 32 Zeichen), z. B. mit:
node -e "console.log(require('crypto').randomBytes(48).toString('base64url'))"
pnpm dev
```

`pnpm dev` startet drei Prozesse:

| Prozess       | Adresse                | Aufgabe                                       |
| ------------- | ---------------------- | --------------------------------------------- |
| Client (Vite) | http://127.0.0.1:5173  | Spiel im Browser (nur vom eigenen Rechner)    |
| API           | http://127.0.0.1:3001  | Anmeldung, stellt Sitzungs-Tickets aus        |
| Game-Server   | ws://127.0.0.1:3002/ws | Autoritative Spielwelt (30 Ticks pro Sekunde) |

Öffne zwei Browserfenster, eins pro Seite:

- http://127.0.0.1:5173/?name=Anna (Crew, Räuberin)
- http://127.0.0.1:5173/?name=Ben&side=police (Polizei)

Ohne `?side=` fragt das Spiel vor dem Verbinden nach der Seite. `?name=` und `?side=` gibt es nur im
Entwicklungsmodus außerhalb von Discord. In Discord wählt der Spieler die Seite im Spiel.

**Blockviertel (Türen, Verstecke, Container):** In `.env` `LEVEL_ID=2` setzen, `pnpm dev` neu starten
und die Fenster mit `&level=2` öffnen, zum Beispiel http://127.0.0.1:5173/?name=Anna&level=2. Client
und Server müssen dasselbe Level haben, sonst endet die Verbindung mit „nicht kompatibel“. Ein
gebauter Client bekommt das Level über `VITE_LEVEL_ID`. Mit `&party=7` (nur Entwicklungsmodus)
kommen zwei Fenster derselben Seite in ein Team: Teammitglieder haben einen Namen und einen Marker,
auch ohne Sicht.

### Steuerung

| Aktion | Maus und Tastatur | Gamepad | Touch (Querformat) |
| --- | --- | --- | --- |
| Laufen | WASD oder Pfeiltasten | linker Stick | virtueller Stick links |
| Umsehen | Maus (ins Bild klicken, Esc gibt sie frei) | rechter Stick | rechte Bildschirmhälfte wischen |
| Sprinten | Shift | linken Stick drücken | Stick bis in den äußeren Ring |
| Schleichen (halten, kein Schritt-Geräusch) | Strg links oder C | linken Stick nur leicht auslenken | Stick im inneren Ring halten |
| Springen | Leertaste | A | Knopf „Sprung“ |
| Feuern | linke Maustaste | rechter Trigger | Knopf „Feuer“ |
| Zielen (Kamera näher) | rechte Maustaste | linker Trigger | Knopf „Zielen“ |
| Nachladen | R | X | Knopf „Laden“ |
| Waffe wählen | 1 bis 4, Mausrad | Schultertasten | Knopf „Waffe“ |
| Interagieren: Tür, Container, Versteck, Handschellen (halten, bis der Ring voll ist) | E | Y | Knopf „Aktion“ |
| Versteck verlassen | E noch einmal drücken | Y | Knopf „Verlassen“ |
| Ergeben (2 Sekunden halten) | F | B | Knopf „Ergeben“ |
| Einstellungen (Tasten, Sprache, Schrift, Wackeln) | Esc | | Zahnrad |
| Debug-Anzeige | F3 | | |

Alle Tasten lassen sich in den Einstellungen umbelegen.

**Kurz ausprobieren:** Anna schießt einmal (Heat 3). Ben wählt den Taser (Taste 2), trifft Anna,
geht bis auf 2 m an sie heran, zielt auf sie und hält E 2 Sekunden lang: Anna kommt für 45 Sekunden in
die Zelle. Oder Anna hält F 2 Sekunden, während Ben sie sieht: Sie ergibt sich, Ben legt ihr
Handschellen an, 20 Sekunden Zelle.

**Fog-of-War ausprobieren (Blockviertel):** Geh mit Anna zu einer Tür, sieh sie an und drück E: Sie
geht auf. Im Haus steht eine Kasse: E halten, bis der Ring voll ist, erst dann zeigt die Liste den
Inhalt. Stell dich vor eine Kiste oder einen Schrank und halte E eine Sekunde: Anna sitzt im Versteck
und sieht nur durch den Sehschlitz. Lass im zweiten Fenster jemanden vorbeirennen: Solange Anna ihn
nicht sehen kann, erscheint er nicht, der Ring um die Bildmitte zeigt nur die Richtung der Schritte.
Mit Strg oder C schleicht eine Figur lautlos. Fremde Figuren haben kein Namensschild.

Wie du das Spiel in Discord startest, steht in [`docs/M1.md`](docs/M1.md).

## Befehle

| Befehl              | Wirkung                                                                  |
| ------------------- | ------------------------------------------------------------------------ |
| `pnpm dev`          | Alle drei Prozesse im Entwicklungsmodus                                  |
| `pnpm test`         | Alle Tests (Vitest)                                                      |
| `pnpm typecheck`    | TypeScript-Prüfung aller Pakete                                          |
| `pnpm lint`         | ESLint                                                                   |
| `pnpm format:check` | Prettier-Prüfung                                                         |
| `pnpm build`        | Produktions-Builds (Client, API, Game-Server)                            |
| `pnpm check:bundle` | Prüft, dass kein Server-Code im Client-Bundle steckt                     |
| `pnpm smoke`        | Rauchtest im echten Browser, auch mit nachgebautem Discord und im Blockviertel (Playwright) |
| `pnpm determinism`  | Vergleicht die Simulation in Node und in Browsern (Playwright)           |
| `pnpm verify`       | Alles außer den Browser-Prüfungen: Format, Typen, Linter, Tests, Builds, Bundle-Prüfung |
| `pnpm pvs:bake`     | Backt die Sichtbarkeits-Tabellen der Level nach `apps/game-server/data` (mit `--verify` geprüft gegen die Physik) |
| `pnpm fog:capture`  | Abnahme des Fog-of-War: 80 Bots, 10 Minuten Echtzeit, Mitschnitt und Auswertung |
| `pnpm fog:check`    | Wertet einen vorhandenen Mitschnitt (`*.hrcap`) aus                      |

`pnpm smoke` und `pnpm determinism` brauchen Playwright. Es gehört nicht zu den
Projekt-Abhängigkeiten. Lokal installieren mit

```bash
pnpm add -Dw playwright && pnpm exec playwright install chromium   # für determinism auch: firefox webkit
```

Das ändert `package.json` und `pnpm-lock.yaml`. Diese Änderung nicht committen. Ist Playwright
schon global installiert (`npm install -g playwright`), geht es ohne diese Änderung: Beide Skripte
suchen Playwright auch in den globalen Modulen des laufenden Node.

Der Rauchtest belegt die Ports 3101, 3102 und 5273 und startet den Game-Server für Phase 3 neu mit
dem Blockviertel (`LEVEL_ID=2`) und dem Worker. `node tools/smoke/smoke.mjs --screenshot bild.png`
legt zusätzlich Bildschirmfotos ab, `SMOKE_VERBOSE=1` zeigt die Ausgaben der Server.
`pnpm determinism [ticks]` vergleicht Graybox und Blockviertel (mit schaltenden Türen).

## Betrieb

Der Game-Server schreibt jeden Schuss als JSON-Zeile (Typ `heatrush-shot-v1`, für die spätere
Anti-Cheat-Auswertung). Ohne weitere Angabe stehen sie mit der Telemetrie in stdout, mit
`SHOT_LOG=<Datei>` in einer eigenen Datei (wird angehängt).

Gebaute Server (`pnpm build`, dann `pnpm --filter @heatrush/api start` und
`pnpm --filter @heatrush/game-server start`) sind immer Produktionsserver, auch ohne `NODE_ENV`: Die
Entwickler-Anmeldung startet nicht, die Instanzprüfung lässt sich nicht abschalten,
`ALLOWED_ORIGINS` ist Pflicht, und der Game-Server nimmt nur Tickets aus der Discord-Anmeldung an.
Für die Entwicklung gibt es `pnpm dev`. Benutze lokal ein anderes `SESSION_SECRET` als auf dem
öffentlichen Server.

**Fog-of-War im Betrieb (seit M3).** Ein Produktionsserver startet nur mit der gebackenen
Sichtbarkeits-Tabelle seines Levels und mit dem Worker, der die Sicht rechnet:

1. `pnpm pvs:bake` erzeugt `apps/game-server/data/<LEVEL_ID>.pvs` (Blockviertel: rund 15 Sekunden,
   0,7 MB). Die Datei ist ein Build-Ergebnis, sie liegt nicht im Repository und gehört in das Image.
   Der Server liest sie relativ zu seinem Arbeitsverzeichnis `apps/game-server` oder von dem Pfad in
   `PVS`. Passt sie nicht zum Level (Hash der Geometrie), startet der Server nicht.
2. `pnpm build` legt neben `dist/main.js` die Datei `dist/visibility-worker.js` ab. Beide gehören
   zusammen in das Image. Der Server wartet beim Start, bis der Worker rechnen kann, und öffnet
   erst dann seinen Port.

| Variable | Bedeutung | Entwicklung | Produktion |
| --- | --- | --- | --- |
| `PVS` | Pfad der Tabelle oder `off` („alles möglich“, die Strahlen entscheiden allein) | Standard `off` | Pflicht, Standard `data/<LEVEL_ID>.pvs`, `off` verboten |
| `VIS_WORKER` | Sicht im eigenen Worker rechnen (`on`/`off`) | Standard `off` (im Haupt-Thread) | immer `on` |
| `ENV_WEATHER` | Wetter des Shards: `clear` (250 m Sicht), `rain`, `fog` (je 120 m) | Standard `clear` | wie Entwicklung |
| `ENV_NIGHT` | Nacht (`on`/`off`): unbeleuchtete Figuren nur bis 60 m | Standard `off` | wie Entwicklung |
| `MAX_PLAYERS` | Spieler pro Shard, höchstens 128 | Standard 48 | Standard 48 |
| `LEVEL_ID` | 1 = Graybox, 2 = Blockviertel | Standard 1 | Standard 1 |

48 Spieler pro Shard ist das Ergebnis der Messung in [`docs/M3.md`](docs/M3.md): Mit 80 Spielern im
dichtesten Bereich reicht die Rechenzeit der Sichtbarkeit auf der Build-Maschine nicht.

## Aufbau

```
apps/
  client/        Discord Activity: Babylon.js-Darstellung, Eingabe, Discord-Login
  game-server/   Autoritativer Shard: Simulation, Eingabe-Prüfung, Sichtbarkeit, Snapshots
  api/           Anmeldung über Discord OAuth2, Sitzungs-Tickets
packages/
  protocol/      Binäres Nachrichtenformat mit strikter Validierung
  sim/           Bewegung, Kamera, Waffen, Trefferzonen (identisch auf Server und Client)
  content/       Level-Daten und Sprachdateien (nichts Geheimes)
  session/       Signierte Sitzungs-Tickets (nur Server)
  anticheat/     Schuss-Datensätze für die Auswertung (nur Server)
  client-core/   Netzwerk-Client: Vorhersage, Abgleich, Interpolation, Ereignisse (ohne Grafik)
tools/
  redteam/       Feindliche Test-Clients (ESP und andere) und Bots, nur für die Testumgebung
  pvs-bake/      Backt die Sichtbarkeits-Tabellen der Level (nur Server)
  fogcheck/      Mitschnitt des Netzwerkverkehrs und seine Auswertung (Abnahme Fog-of-War)
  smoke/         Rauchtest im echten Browser
  determinism/   Vergleich der Simulation zwischen Node und Browsern
docs/            Anleitungen und Anti-Cheat-Dokumentation
```

## Grundregel

**Der Client ist feindlich.** Clients senden nur Eingaben. Position, Geschwindigkeit und jeder andere
Spielzustand entstehen ausschließlich auf dem Server, auch jeder Treffer. Und ein Client bekommt nur,
was seine Figur sehen kann: Was nicht in den Daten steht, kann kein Cheat anzeigen. Was das konkret
abdeckt und wie es getestet ist, steht in [`docs/ANTICHEAT.md`](docs/ANTICHEAT.md).
