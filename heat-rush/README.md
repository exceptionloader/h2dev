# HEAT RUSH

Kostenlose Multiplayer-Crime-Sandbox (Räuber gegen Polizei, Extraction) als Discord Activity.
Das vollständige Konzept steht in [`GAME_DEV_PROMPT.md`](GAME_DEV_PROMPT.md).

**Stand: Meilenstein M2 (Kampf).** Auf einem Graybox-Testgelände spielen Crew und Polizei
gegeneinander: Waffen mit serverseitigen Treffern und Lag Compensation, K. o. und Wiedereinstieg,
Taser, Ergeben, Handschellen und Zelle, Reconnect innerhalb von 60 Sekunden, Touch- und
Gamepad-Steuerung. Was genau fertig ist, steht in [`docs/M2.md`](docs/M2.md). Fog-of-War, der
Beute-Kreislauf, Heists und die Stadt Port Solano folgen in M3 bis M6.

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

### Steuerung

| Aktion | Maus und Tastatur | Gamepad | Touch (Querformat) |
| --- | --- | --- | --- |
| Laufen | WASD oder Pfeiltasten | linker Stick | virtueller Stick links |
| Umsehen | Maus (ins Bild klicken, Esc gibt sie frei) | rechter Stick | rechte Bildschirmhälfte wischen |
| Sprinten | Shift | linken Stick drücken | Stick bis in den äußeren Ring |
| Springen | Leertaste | A | Knopf „Sprung“ |
| Feuern | linke Maustaste | rechter Trigger | Knopf „Feuer“ |
| Zielen (Kamera näher) | rechte Maustaste | linker Trigger | Knopf „Zielen“ |
| Nachladen | R | X | Knopf „Laden“ |
| Waffe wählen | 1 bis 4, Mausrad | Schultertasten | Knopf „Waffe“ |
| Interagieren, Handschellen (halten) | E | Y | Knopf „Aktion“ |
| Ergeben (2 Sekunden halten) | F | B | Knopf „Ergeben“ |
| Einstellungen (Tasten, Sprache, Schrift, Wackeln) | Esc | | Zahnrad |
| Debug-Anzeige | F3 | | |

Alle Tasten lassen sich in den Einstellungen umbelegen.

**Kurz ausprobieren:** Anna schießt einmal (Heat 3). Ben wählt den Taser (Taste 2), trifft Anna,
geht bis auf 2 m an sie heran, zielt auf sie und hält E 2 Sekunden lang: Anna kommt für 45 Sekunden in
die Zelle. Oder Anna hält F 2 Sekunden, während Ben sie sieht: Sie ergibt sich, Ben legt ihr
Handschellen an, 20 Sekunden Zelle.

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
| `pnpm smoke`        | Rauchtest im echten Browser, auch mit nachgebautem Discord (Playwright)  |
| `pnpm determinism`  | Vergleicht die Simulation in Node und in Browsern (Playwright)           |
| `pnpm verify`       | Alles außer den Browser-Prüfungen: Format, Typen, Linter, Tests, Builds, Bundle-Prüfung |

`pnpm smoke` und `pnpm determinism` brauchen Playwright. Es gehört nicht zu den
Projekt-Abhängigkeiten. Lokal installieren mit

```bash
pnpm add -Dw playwright && pnpm exec playwright install chromium   # für determinism auch: firefox webkit
```

Das ändert `package.json` und `pnpm-lock.yaml`. Diese Änderung nicht committen.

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

## Aufbau

```
apps/
  client/        Discord Activity: Babylon.js-Darstellung, Eingabe, Discord-Login
  game-server/   Autoritativer Shard: Simulation, Eingabe-Prüfung, Snapshots
  api/           Anmeldung über Discord OAuth2, Sitzungs-Tickets
packages/
  protocol/      Binäres Nachrichtenformat mit strikter Validierung
  sim/           Bewegung, Kamera, Waffen, Trefferzonen (identisch auf Server und Client)
  content/       Level-Daten und Sprachdateien (nichts Geheimes)
  session/       Signierte Sitzungs-Tickets (nur Server)
  anticheat/     Schuss-Datensätze für die Auswertung (nur Server)
  client-core/   Netzwerk-Client: Vorhersage, Abgleich, Interpolation, Ereignisse (ohne Grafik)
tools/
  redteam/       Feindliche Test-Clients, nur für die Testumgebung
  smoke/         Rauchtest im echten Browser
  determinism/   Vergleich der Simulation zwischen Node und Browsern
docs/            Anleitungen und Anti-Cheat-Dokumentation
```

## Grundregel

**Der Client ist feindlich.** Clients senden nur Eingaben. Position, Geschwindigkeit und jeder andere
Spielzustand entstehen ausschließlich auf dem Server, auch jeder Treffer. Was das konkret abdeckt und
wie es getestet ist, steht in [`docs/ANTICHEAT.md`](docs/ANTICHEAT.md).
