# HEAT RUSH

Kostenlose Multiplayer-Crime-Sandbox (Räuber gegen Polizei, Extraction) als Discord Activity.
Das vollständige Konzept steht in [`GAME_DEV_PROMPT.md`](GAME_DEV_PROMPT.md).

**Stand: Meilenstein M1 (Fundament).** Es gibt ein Graybox-Testgelände, auf dem sich mehrere Spieler
bewegen und einander sehen. Waffen, Heists und die Stadt Port Solano folgen in M2 bis M6.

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

Öffne http://127.0.0.1:5173/?name=Mara in zwei Browserfenstern (zweites Fenster mit anderem Namen).
Steuerung: WASD laufen, Shift sprinten, Leertaste springen, Maus umsehen (ins Bild klicken), F3 Debug-Anzeige.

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
  sim/           Bewegungssimulation (läuft identisch auf Server und Client)
  content/       Level-Daten (nur Geometrie und Spawns, nichts Geheimes)
  session/       Signierte Sitzungs-Tickets (nur Server)
  client-core/   Netzwerk-Client: Vorhersage, Abgleich, Interpolation (ohne Grafik)
tools/
  redteam/       Feindliche Test-Clients, nur für die Testumgebung
  smoke/         Rauchtest im echten Browser
  determinism/   Vergleich der Simulation zwischen Node und Browsern
docs/            Anleitungen und Anti-Cheat-Dokumentation
```

## Grundregel

**Der Client ist feindlich.** Clients senden nur Eingaben. Position, Geschwindigkeit und jeder andere
Spielzustand entstehen ausschließlich auf dem Server. Was das in M1 konkret abdeckt und wie es getestet
ist, steht in [`docs/ANTICHEAT.md`](docs/ANTICHEAT.md).
