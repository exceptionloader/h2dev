# HEAT RUSH

Kostenlose Multiplayer-Crime-Sandbox (Räuber gegen Polizei, Extraction) als Discord Activity.
Das vollständige Konzept steht in [`GAME_DEV_PROMPT.md`](GAME_DEV_PROMPT.md).

**Stand: Meilenstein M4 (Crime-Loop).** Crew und Polizei spielen gegeneinander: Waffen mit
serverseitigen Treffern und Lag Compensation, K. o. und Wiedereinstieg, Taser, Ergeben, Handschellen
und Zelle, Reconnect innerhalb von 60 Sekunden, Touch- und Gamepad-Steuerung
([`docs/M2.md`](docs/M2.md)). Seit M3 bekommt ein Client nur noch, was seine Figur sehen kann: Der
Server rechnet die Sicht selbst und überträgt alles andere gar nicht. Dazu kommen Verstecke, Türen,
Container mit „Inhalt erst beim Öffnen“, Geräusche mit Richtung statt Ort und Schleichen. Es gibt drei
Testgelände: das Graybox-Gelände, das „Blockviertel“ mit Häusern, Türen und Verstecken
([`docs/M3.md`](docs/M3.md)) und das „Kioskviertel“ für den Crime-Loop. Seit M4 gibt es den Beute-Kreislauf: Runden zu 40 Minuten, Kiosk,
Tankstelle und Geldautomat aufbrechen, Beute tragen, Heat mit Kameras und Einsatzzuteilung der
Polizei, Extraction, Schließfach, Hehler, Laden und Prämien. Jede Buchung steht in PostgreSQL, der
Server entscheidet jede Wirkung. Gespielt wird das im Kioskviertel (Level 3). Was genau fertig ist,
steht in [`docs/M4.md`](docs/M4.md). Die Stadt Port Solano und Heists folgen in M5 und M6.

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

**Kioskviertel (Crime-Loop, seit M4):** In `.env` `LEVEL_ID=3` setzen und die Fenster mit `&level=3`
öffnen. Mit `LEDGER=memory` (Standard der Entwicklung) laufen Delikte, Heat, Einsatz und Extraction,
aber Game-Server und API haben je ein eigenes Ledger im Speicher: Das Schließfach bleibt leer, Verkauf
und Laden lassen sich nicht spielen. Für den ganzen Loop braucht es PostgreSQL 16:

```bash
createdb heatrush                                    # leere Datenbank
# in .env: MIGRATE_DATABASE_URL=postgres://postgres@127.0.0.1:5432/heatrush
pnpm db:migrate                                      # Tabellen, Trigger, Rollen hr_shard und hr_api
# in .env: LEDGER=pg und DATABASE_URL=postgres://postgres@127.0.0.1:5432/heatrush, LEVEL_ID=3
pnpm dev
```

Lokal darf überall dieselbe Superuser-Adresse stehen. Game-Server und API wechseln beim Verbinden
selbst in ihre Rolle (`hr_shard`, `hr_api`) und haben nur deren Rechte. Die Fenster:
http://127.0.0.1:5173/?name=Anna&side=crew&level=3 und
http://127.0.0.1:5173/?name=Ben&side=police&level=3. Ohne `?side=` zeigt das Spiel das Menü mit
Kontostand, Schließfach, Hehler und Laden und tritt von dort der Runde bei.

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
| Interagieren: Tür, Container, Versteck, Handschellen, Kasse oder Geldautomat aufbrechen, Tasche aufheben oder sicherstellen (halten, bis der Ring voll ist) | E | Y | Knopf „Aktion“ |
| Beute nehmen (nächstes Stück der offenen Liste) | Q oder „Nehmen“ in der Liste | | „Nehmen“ in der Liste |
| Beute als Tasche ablegen | G oder Knopf im HUD | | Knopf „Ablegen“ |
| Kleidung wechseln (danach 4 Sekunden stillstehen, Bewegung und Schaden brechen ab) | T | | |
| Extraction starten (in der Zone eines Punkts, ohne Ziel im Blick) | E oder Knopf im HUD | Y | Knopf „Extraction starten“ |
| Punktetafel (halten) | Tab | | |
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

**Crime-Loop ausprobieren (Kioskviertel, `LEDGER=pg`):** Anna läuft vom Crew-Spawn im Südwesten zum
Haus bei x = -96, z = -96 und stellt sich innen nördlich an die Theke im Südwesten des Hauses
(Kiosk A bei x = -104, z = -111, F3 zeigt die eigene Position). E halten, bis die Kasse offen ist
(8 Sekunden, nach 3 Sekunden geht der Alarm). Die Liste zeigt den Inhalt, Q nimmt Stück für Stück. Anna ist jetzt gesucht, Ben
bekommt den Einsatz mit dem Ort des Alarms. Mit Beute sieht Anna am Bildrand die aktiven
Extraction-Punkte. In der Zone eines Punkts E drücken und 20 Sekunden darin bleiben: Danach zeigt das
Menü das Schließfach mit den Stücken und den Preisen des Hehlers. „Verkaufen“ hebt das Cash um genau
diese Summe. Den ganzen Ablauf spielt der Rauchtest (`pnpm smoke`, Phase 4) im Browser nach.

Wie du das Spiel in Discord startest, steht in [`docs/M1.md`](docs/M1.md).

## Befehle

| Befehl              | Wirkung                                                                  |
| ------------------- | ------------------------------------------------------------------------ |
| `pnpm dev`          | Alle drei Prozesse im Entwicklungsmodus                                  |
| `pnpm test`         | Alle Tests ohne Datenbank (Vitest), die beiden Lasttests zum Schluss allein |
| `pnpm test:db`      | Tests mit PostgreSQL 16 (Ledger, API, Loop, Chaos, Absturz): Wegwerf-Server aus `HR_PG_BIN` oder Datenbank aus `HR_TEST_DATABASE_URL` |
| `pnpm db:migrate`   | Legt das Ledger in der Datenbank aus `MIGRATE_DATABASE_URL` (sonst `DATABASE_URL`) an oder bringt es auf den neuesten Stand |
| `pnpm typecheck`    | TypeScript-Prüfung aller Pakete                                          |
| `pnpm lint`         | ESLint                                                                   |
| `pnpm format:check` | Prettier-Prüfung                                                         |
| `pnpm build`        | Produktions-Builds (Client, API, Game-Server)                            |
| `pnpm check:bundle` | Prüft, dass kein Server-Code im Client-Bundle steckt                     |
| `pnpm smoke`        | Rauchtest im echten Browser: Login, Kampf, nachgebautes Discord, Blockviertel und seit M4 der Crime-Loop im Kioskviertel mit PostgreSQL (Playwright) |
| `pnpm determinism`  | Vergleicht die Simulation in Node und in Browsern (Playwright)           |
| `pnpm verify`       | Alles außer den Browser-Prüfungen: Format, Typen, Linter, Tests, Tests mit Datenbank, Builds, Bundle-Prüfung |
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
dem Blockviertel (`LEVEL_ID=2`) und dem Worker. Für Phase 4 startet er einen Wegwerf-PostgreSQL aus
`tools/pgtest` (Temp-Verzeichnis, freier Port, braucht PostgreSQL 16 unter `HR_PG_BIN` oder
`/usr/lib/postgresql/16/bin`), migriert mit `pnpm db:migrate` und startet Game-Server (`LEVEL_ID=3`)
und API mit `LEDGER=pg` neu. `node tools/smoke/smoke.mjs --only-loop` spielt nur Phase 4 (rund
1,5 Minuten). `node tools/smoke/smoke.mjs --screenshot bild.png` legt zusätzlich Bildschirmfotos ab,
`SMOKE_VERBOSE=1` zeigt die Ausgaben der Server.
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
| `LEVEL_ID` | 1 = Graybox, 2 = Blockviertel, 3 = Kioskviertel (Crime-Loop) | Standard 1 | Standard 1 |
| `LEDGER` | Wo gebucht wird: `memory` (nur Entwicklung, je Prozess ein eigenes Ledger) oder `pg` | Standard `memory` | Pflicht `pg` |
| `DATABASE_URL` | PostgreSQL des Game-Servers (Login, Mitglied von `hr_shard`), ohne `API_DATABASE_URL` auch der API | bei `LEDGER=pg` | Pflicht |
| `API_DATABASE_URL` | PostgreSQL der API (Login, Mitglied von `hr_api`) | wie `DATABASE_URL` | eigener Login |
| `SHARD_ID` | Kennung des Shards im Ledger, für Game-Server und API gleich | Hostname | Pflicht, über Neustarts gleich |
| `MIGRATE_DATABASE_URL` | nur für `pnpm db:migrate`: Eigentümer der Datenbank | wie `DATABASE_URL` | eigener Login |

48 Spieler pro Shard ist das Ergebnis der Messung in [`docs/M3.md`](docs/M3.md): Mit 80 Spielern im
dichtesten Bereich reicht die Rechenzeit der Sichtbarkeit auf der Build-Maschine nicht.

**Ledger im Betrieb (seit M4).** Game-Server und API migrieren die Datenbank nie selbst, ihre Rollen
haben keine Rechte dafür. Vor dem Start eines neuen Builds läuft `pnpm db:migrate` mit einem Eigentümer
der Datenbank. Die Rollen `hr_shard` und `hr_api` können sich nicht anmelden: Für jeden Prozess gehört
ein eigener Login als Mitglied der Rolle angelegt. Ein Shard spielt genau eine Runde und endet danach.
Stirbt er mitten in der Runde, bricht die API die Runde nach 60 Sekunden ab und entschädigt jeden
Teilnehmer genau einmal.

## Aufbau

```
apps/
  client/        Discord Activity: Babylon.js-Darstellung, Eingabe, Discord-Login
  game-server/   Autoritativer Shard: Simulation, Eingabe-Prüfung, Sichtbarkeit, Snapshots
  api/           Anmeldung über Discord OAuth2, Sitzungs-Tickets, Schließfach, Hehler, Laden
packages/
  protocol/      Binäres Nachrichtenformat mit strikter Validierung
  sim/           Bewegung, Kamera, Waffen, Trefferzonen (identisch auf Server und Client)
  content/       Level-Daten und Sprachdateien (nichts Geheimes)
  session/       Signierte Sitzungs-Tickets und Sitzungs-Token der API (nur Server)
  ledger/        Ledger in PostgreSQL: Schema, Buchungen, Prüfung der Summen (nur Server)
  anticheat/     Schuss-Datensätze für die Auswertung (nur Server)
  client-core/   Netzwerk-Client: Vorhersage, Abgleich, Interpolation, Ereignisse (ohne Grafik)
tools/
  redteam/       Feindliche Test-Clients (ESP und andere) und Bots, nur für die Testumgebung
  pvs-bake/      Backt die Sichtbarkeits-Tabellen der Level (nur Server)
  fogcheck/      Mitschnitt des Netzwerkverkehrs und seine Auswertung (Abnahme Fog-of-War)
  smoke/         Rauchtest im echten Browser
  determinism/   Vergleich der Simulation zwischen Node und Browsern
  pgtest/        PostgreSQL 16 zum Wegwerfen für Tests mit Datenbank und den Rauchtest
docs/            Anleitungen und Anti-Cheat-Dokumentation
```

## Grundregel

**Der Client ist feindlich.** Clients senden nur Eingaben. Position, Geschwindigkeit und jeder andere
Spielzustand entstehen ausschließlich auf dem Server, auch jeder Treffer. Und ein Client bekommt nur,
was seine Figur sehen kann: Was nicht in den Daten steht, kann kein Cheat anzeigen. Was das konkret
abdeckt und wie es getestet ist, steht in [`docs/ANTICHEAT.md`](docs/ANTICHEAT.md).
