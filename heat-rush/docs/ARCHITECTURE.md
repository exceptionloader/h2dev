# Architektur

Dieses Dokument ist der Vertrag für alle Arbeitspakete ab M2. Die Spielregeln stehen in
`GAME_DEV_PROMPT.md` (im Folgenden „Prompt“, mit Kapitelnummer). Hier steht, **wie** der Code gegliedert
ist und welche Schnittstellen gelten. Wer etwas Neues baut, hält sich an diese Gliederung oder ändert
zuerst dieses Dokument.

Grundregel bleibt: **Der Client ist feindlich.** Der Client sendet Eingaben und Wünsche. Jede Wirkung
im Spiel entscheidet der Server.

## 1. Pakete

| Paket | Inhalt | Läuft wo |
|---|---|---|
| `packages/protocol` | Binäre Nachrichten, Konstanten, strikte Validierung | Client und Server |
| `packages/sim` | Reine, deterministische Regeln: Bewegung, Kamera, Waffenwerte, Trefferzonen, schaltbare Verdecker (Türen), Reichweiten der Interaktionen, Sichtweiten, seit M5 Fahrzeuge, Kacheln, Tageszeit und Wetter | Client und Server |
| `packages/content` | Level-Daten (Geometrie, Türen, Verstecke), Namen für Waffen, Items, Outfits und Container, Sprachdateien (`i18n/de.json`, `i18n/en.json`). Nichts Geheimes | Client und Server |
| `packages/session` | Signierte Tickets und Sitzungs-Token (API) | nur Server |
| `packages/anticheat` | Telemetrie-Schema, Schuss-Aufzeichnung, später Scoring | nur Server |
| `packages/ledger` | Seit M4: Ledger in PostgreSQL (Schema, Migrationen, Trigger), `LedgerClient` mit `PgLedger` und `MemoryLedger` (dieselben Regeln im Speicher), `verifyLedger`. Shard und API buchen beide darüber, mit getrennten Datenbank-Rollen | nur Server |
| `packages/client-core` | Netzwerk-Client ohne Grafik: Vorhersage, Abgleich, Entitäten, Ereignisse | Client und Tests |
| `apps/game-server` | Shard: Welt, Systeme, Netz | Server |
| `apps/api` | Anmeldung, später Matchmaking, Inventar, Economy, Reports | Server |
| `apps/client` | Darstellung, Eingabe, Oberfläche | Browser |
| `tools/redteam` | Feindliche Test-Clients | nur Tests |
| `tools/pgtest` | Seit M4: PostgreSQL 16 für Tests mit Datenbank (Vitest-Projekt `db`, `pnpm test:db`), in einem Temp-Verzeichnis oder über `HR_TEST_DATABASE_URL` | nur Tests |
| `tools/mapgen` | Seit M5: baut aus dem Code in `packages/content/src/portsolano/` die Kacheln, ihr `manifest.json` und die Darstellung (`pnpm map:build`). Der Hash des Manifests liegt im Repo, die Binärdateien nicht | Build |
| `tools/perf` | Seit M5: Messszene und Messläufe (`pnpm perf:scene`, `perf:size`, `perf:load`, `perf:csp`). Nie im Produktions-Build | nur Messung |
| `tools/bots` | Seit M5: Messlauf-Bots, die fahren (`pnpm bots:drive`). Nie im Produktions-Build | nur Messung |

Server-Pakete (`session`, `anticheat`, `ledger`, `game-server`, `api`) und `tools/pgtest` dürfen nie in
den Client gelangen. Dafür sorgen eine ESLint-Regel, das Vite-Plugin `forbid-server-imports` und
`pnpm check:bundle`. Wer ein neues Server-Paket anlegt, trägt es an allen drei Stellen ein. Seit M3 stehen
dort zusätzlich beim Namen: `apps/game-server/src/visibility/`, `apps/game-server/src/content/` und jede
Datei `*.pvs` (Sichtbarkeits-Tabellen, Container, Beute-Tabellen). Seit M4 kommen `packages/ledger/`,
`apps/game-server/src/ledger/` und `tools/pgtest/` dazu, `check:bundle` sucht außerdem nach Namen aus
dem Server-Teil des Kioskviertels und des Ledgers (`LOOP_SERVER`, `silentAlarmPct`, `restockTick`,
`factor_bp`, `city_round`, `hr_shard`). Seit M5 sperren sie außerdem `tools/mapgen/`, `tools/bots/`,
`apps/game-server/src/content/plan/` und jede Datei `*.server.ts` (Server-Inhalt eines
Levels: Fahrspuren, Startwert der Fahrpläne, Stellen für Sperren). `check:bundle` sucht zusätzlich nach
`portsolano.server`, `laneGraph`, `planSeed`, `roadblockSites` und Namen aus den Grenzwerten der neuen
Systeme.

**Schaltbare Verdecker (seit M3):** `SimWorld` kennt neben der festen Geometrie die Türen aus
`level.doors`. `setOccluder(id, active)` schaltet eine Tür: Aktiv blockiert sie Bewegung, Schüsse und
Sicht, sonst nichts. `raycast` und `castSphere` nehmen eine Lage (`'solid'` oder `'sight'`). Figuren,
Fahrzeuge und NPCs stehen nicht in der `SimWorld` und verdecken nie. Der Server schaltet nach seinen
Regeln, der Client stellt für seine Vorhersage den Zustand aus dem letzten `ObjectRecord` ein.

**Level in Kacheln (seit M5):** Ein Level mit `level.tiled` (Port Solano) hat keine `boxes`, sondern ein
Raster aus Kacheln zu 128 m (`TileRef`: `tx`, `tz`, Dateiname ohne Pfad, Länge in Byte). Eine Kachel ist
ein Binärformat aus `packages/content` (`encodeTile`, `decodeTile`, streng geprüft). `SimWorld.createTiled`
legt die Welt ohne feste Geometrie an, `loadTile(tx, tz, boxes)`, `unloadTile` und `hasTile` verwalten die
Kacheln. Der Server lädt beim Start alle Kacheln aus `TILES_DIR` (`createLevelWorld` in
`apps/game-server/src/world/tiles.ts`): SHA-256 über die Bytes von `manifest.json` muss gleich
`level.tiled.manifestHash` sein, jede Datei so lang wie im Level genannt, sonst startet der Shard nicht.
`Welcome` trägt `levelHash` (die ersten 32 Bit davon, `levelHashOf`), ein Client mit anderer Karte
trennt sich (`incompatible`). Der Client lädt mit `TileLoader` (`packages/client-core`) 5 × 5 Kacheln um
die eigene Figur und einen Ring im Voraus, vom eigenen Origin über relative URLs, nie von einem CDN.
Fehlt die Kachel unter der Figur, pausiert die Vorhersage.

## 2. Game-Server: Welt und Systeme

```
apps/game-server/src/
  shard.ts          Verbindungen, Anmeldung, Verstöße, Tick-Reihenfolge
  server.ts         WebSocket-Transport, Tick-Schleife, /healthz
  limits.ts         Grenzwerte (nur Server), seit M3 mit den Gruppen fog, interact, sound
  telemetry.ts      Ereignisse für Betrieb und Anti-Cheat, Zähler (StatCounters)
  world/
    world.ts        World: Tick, Level, SimWorld, Spieler, Objekte, Zufall, Ereignis-Ausgang
    player.ts       Player und seine Komponenten, sameTeam()
    random.ts       Zufallsquelle (kryptografisch, in Tests ersetzbar)
    visframe.ts     füllt den Frame für die Sichtbarkeitsberechnung
    vehicle.ts      seit M5: Vehicle, EntityRef, Sitze, Historie für das Zurückspulen
    npcs.ts         seit M5: NpcStore, Plätze für NPC-Fahrzeuge und Passanten (Struct of Arrays)
    tiles.ts        seit M5: createLevelWorld(), lädt und prüft die Kacheln beim Start
  systems/
    system.ts       Schnittstelle System
    api.ts          Schnittstellen der Systeme seit M3 (interest, interact, hide, objects, ...)
    movement.ts     Eingabe pro Tick, Bewegung (M1), seit M3 detach/attach/resetTo/near
    lifecycle.ts    Leben, Status, Tod, Respawn, Spawn-Schutz
    heat.ts         Heat (seit M4, vorher wanted.ts mit derselben Schnittstelle)
    round.ts        Runde: Phasen, Beitritt, feste Seite, Buchung enter (M4)
    cameras.ts, engagement.ts, crime.ts, loot.ts, extraction.ts, dispatch.ts, bounty.ts   (M4)
    interest.ts     wer bekommt wen: Handles, Team-Plätze, erzwungene Einträge (M3)
    interact.ts, hide.ts, objects.ts, sound.ts, env.ts   (M3)
    vehicles.ts, collisions.ts, traffic.ts, pedestrians.ts, streetcrime.ts, policetools.ts   (M5)
    <name>.ts       je ein System pro Spielmechanik (combat, arrest, heat, ...)
  net/
    connection.ts   Connection: was der Shard von einer Verbindung braucht
    snapshot.ts     baut pro Betrachter Snapshot und Ereignis-Paket
    events.ts       OutgoingEvent, Empfänger-Arten, Auswahl und Übersetzung pro Betrachter
    interest.ts     InterestView: was ein Betrachter in diesem Tick bekommt, mit Grund
  visibility/       Sichtbarkeitsberechnung (M3). Kein System, nur Server
    types.ts        VisibilityBackend, VisFrame, VisRow, Pvs, OpenPvs, OpenVisibility
    backend.ts      createVisibility(): im Haupt-Thread (Tests) oder im Worker (Produktion)
    pvs.ts          loadPvs(): gebackene Tabelle "welche Zelle kann welche sehen"
  content/          Server-Daten der Level (M3): Container, Beute-Tabellen, Höhenlagen,
                    seit M4 das Kioskviertel (loop.server.ts): Delikt-Ziele, Kameras, Extraction-Punkte
  ledger/           Ledger-Warteschlange des Shards (M4). Nur Server
    types.ts        LedgerQueue (für Systeme), ShardLedgerQueue (für Shard und server.ts), LedgerOutcome
    queue.ts        die Warteschlange zwischen Tick und LedgerClient
```

```
tools/pgtest/       PostgreSQL 16 für Tests mit Datenbank (seit M4): globales Setup des Vitest-Projekts db
```

Der Worker der Sichtbarkeitsberechnung liest nie die `World`. Er bekommt pro Tick einen `VisFrame`
(Positionen, Blick, Vorhalt, Zustand der Verdecker, Sichtweiten) und liefert pro Betrachter eine Zeile
zurück. Der Haupt-Thread wartet nie auf ihn.

**Sichtbarkeits-Frame seit M5:** 384 Slots in festen Bereichen, damit ein Slot allein sagt, was er ist
(`visibility/types.ts`):

| Slots | Inhalt |
|---|---|
| 0 bis 79 | Figuren, nur sie sind Betrachter und haben eine Zeile |
| 80 bis 127 | Welt-Ziele: Taschen, Hubschrauber, seit M5 Nagelgurte |
| 128 bis 247 | Spielerfahrzeuge (`VEHICLE_SLOT_BASE`, höchstens 120), mit Quaternion, Modell und Tempo. Ein Insasse trägt in `vehicleSlot` den Slot seines Fahrzeugs |
| 248 bis 343 | gestörte NPCs, 48 Paare aus echter Lage und Plan-Lage (`NPC_SLOT_BASE`) |
| 344 bis 383 | frei für Wachleute (M6) |

**NPC-Filter:** Ein NPC auf seinem Fahrplan wird nur über Entfernung (höchstens min(Sichtweite, 200 m))
und `pvs.canSee` gefiltert, ohne Raycast und ohne Slot. **Schattenregel:** Stört ein Spieler einen NPC
(Bremsen, Flucht, Ausweichen), bekommt der NPC ein Paar Slots. Wer Sichtlinie zur echten Lage hat,
bekommt die echte Lage. Wer den NPC schon hatte und keine Sichtlinie zur Plan-Lage hat, bekommt weiter
die Plan-Lage. Wer die Plan-Lage sieht und die echte nicht, bekommt `Removed`. Wer neu in Reichweite
kommt, bekommt nur die echte Lage und nur mit Sichtlinie. Ohne freies Paar beginnt keine Störung. So
verrät die Reaktion eines NPCs nie einen verdeckten Spieler.

### 2.1 World

`World` hält den gesamten Zustand einer Runde. Es gibt genau eine Instanz pro Shard.

```ts
interface World {
  readonly tick: number;            // zuletzt begonnener Tick
  readonly level: LevelDef;
  readonly sim: SimWorld;
  readonly players: ReadonlyMap<number, Player>;   // nach Shard-ID
  readonly random: RandomSource;    // einziger erlaubter Zufall im Server
  readonly telemetry: TelemetrySink;
  readonly limits: Limits;
  now(): number;                    // Millisekunden, nur für Telemetrie und Latenzmessung
  emit(event: OutgoingEvent): void; // Ereignis an Clients, siehe 2.4
  system<T extends System>(name: string): T;       // Zugriff auf ein anderes System
  // seit M3:
  readonly content: ServerLevelDef; // Container und Höhenlagen, nie an Clients
  readonly objects: ReadonlyMap<number, WorldObject>;  // Türen, Verstecke, Container nach Objekt-ID
  readonly pvs: Pvs;
  readonly visibility: VisibilityBackend;
  readonly stats: StatCounters;     // Zähler, im Tick nur hochzählen
  violate(player, kind, weight, detail?): void;    // Verstoß aus einem System an den Shard melden
  // seit M4:
  readonly ledger: LedgerQueue;     // Buchungen einreihen, nie warten (siehe 2.3, Schritt 0)
  // seit M5:
  readonly vehicles: ReadonlyMap<number, Vehicle>; // Spieler-, Dienst-, Sperr- und voll simulierte NPC-Fahrzeuge
  readonly npcs: NpcStore;          // NPC-Fahrzeuge auf dem Fahrplan und Passanten, feste Kapazität
}
```

Seit M5 gilt außerdem:
- `vehicles` trägt nur das System `vehicles` ein und aus (`addVehicle`, `removeVehicle`). Jedes
  Fahrzeug hat einen festen Slot im `VisFrame` und eine Historie von 15 Ticks (500 ms) für das Zurückspulen.
- `npcs` ist ein Struct of Arrays mit fester Kapazität (`NPC_CAPACITY`). Ein Platz trägt eine
  `generation`, damit ein Verweis auf einen neu vergebenen Platz erkannt wird.
- Wo Figuren, Fahrzeuge und NPCs gleichermaßen gemeint sein können (Ereignis-Empfänger, `interest`,
  `interact`), steht ein `EntityRef` (`{ kind: 'player' | 'vehicle' | 'npc'; id }`, in
  `world/vehicle.ts`) statt einer Spieler-ID.

Regeln:
- Spielzeit wird **nur in Ticks** gerechnet (`TICK_RATE` = 30). Keine Timer, kein `Date.now()` in Systemen.
- Kein `Math.random()` im Server und in `packages/sim` (ESLint-Regel). Zufall kommt aus `world.random`.
- Kein Datenbank- oder Netzwerkzugriff innerhalb eines Ticks. Was gespeichert werden muss, geht in eine
  Warteschlange und wird außerhalb des Ticks verarbeitet (Prompt Kapitel 10). Seit M4 ist das
  `world.ledger`: `submit(owner, op, tag)` reiht eine Buchung ein und liefert ihre `opSeq`, `busy(player)`
  sagt, ob für den Spieler schon eine aussteht, `healthy()` meldet Rückstau. Eine Wirkung, die vom Ledger
  abhängt (Gutschrift, Extraction, Prämie), tritt erst ein, wenn das Ergebnis da ist (Prompt 8.6).

### 2.2 Player und Komponenten

`Player` trägt nur, was jedes System braucht: `id`, `uid`, `name`, `faction`, `instanceId`, Bewegungszustand
(`state`, `yaw`, `pitch`), die Eingabe des laufenden Ticks (`input`) und die Netz-Buchführung.

Seit M3 gehören drei Kernfelder dazu:
- `party` (aus dem Ticket, 0 = allein). Team heißt: gleiche Seite und gleiche Party ungleich 0
  (`sameTeam(a, b)` in `world/player.ts`). Ein Team sieht einander immer, deshalb kommt die Party nie
  aus einer Nachricht des Clients.
- `detached`: Die Figur ist absichtlich nicht Teil der Welt (Versteck, Zelle, tot): keine Bewegung,
  kein Treffer, keine Übertragung an Fremde. Nur `movement` setzt das Feld (`detach`, `attach`).
- `visSlot`: fester Platz der Figur in der Sichtbarkeitsberechnung (0 bis 127, seit M4 0 bis 79, siehe
  3.3). Ein Shard hat deshalb höchstens 128 Figuren, seit M4 höchstens 80.

Seit M5 kommt ein viertes Kernfeld dazu:
- `mount`: Fahrzeug und Sitz (`{ vehicle, seat }`, Sitz 0 ist der Fahrer), `null` zu Fuß. Nur
  `movement` setzt das Feld (`mount`, `unmount`), die Regeln zum Ein- und Aussteigen liegen in
  `vehicles` (`eject`). Ein Insasse wird nicht als Figur simuliert: `vehicles` setzt ihn jeden Tick an
  seinen Sitz. Er beginnt keine Interaktion mit einem Ziel, versteckt sich nicht und wird am Ende der
  Runde ausgesetzt.

Alles Weitere liegt in **Komponenten**. Jedes System erklärt seine Komponente per Typ-Erweiterung und legt
sie in `onJoin` an:

```ts
// systems/combat.ts
declare module '../world/player' {
  interface PlayerComponents {
    combat: CombatState;
  }
}
```

So können mehrere Arbeitspakete parallel Zustand hinzufügen, ohne dieselbe Datei zu ändern. Ein System liest
fremde Komponenten nur lesend. Ändern darf es sie über Methoden des zuständigen Systems
(`world.system<CombatSystem>('combat').applyDamage(...)`).

### 2.3 System

```ts
interface System {
  readonly name: string;
  readonly actions?: readonly ActionKind[];       // Aktionsarten, die dieses System beantwortet (je Art genau ein System)
  init?(world: World): void;                      // einmal nach dem Erzeugen aller Systeme
  onJoin?(player: Player, resumed: boolean): void; // Verbindung übernimmt eine Figur (Reconnect: resumed = true, Komponente bleibt)
  onLeave?(player: Player, reason: LeaveReason): void; // Figur verlässt die Welt endgültig ('kicked' | 'expired' | 'shutdown')
  onRespawn?(player: Player): void;               // Figur ist neu eingestiegen (ruft lifecycle), Zustand zurücksetzen
  onAction?(player: Player, action: ActionMessage): ActionCode | undefined;  // siehe 3.2, undefined = Unsupported
  tick?(tick: number): void;                      // einmal pro Tick, in fester Reihenfolge
  writeSelf?(player: Player, out: SelfState): void;            // eigener Zustand für den Snapshot
  writeEntity?(viewer: Player, target: Player, out: PlayerEntity): void;  // was andere von diesem Spieler sehen
  onLedger?(outcome: LedgerOutcome): void;         // seit M4: Ergebnis einer eigenen Buchung (Schritt 0)
  writeVehicle?(viewer: Player, vehicle: Vehicle, out: VehicleEntity): void;  // seit M5: was viewer von einem Fahrzeug sieht
}
```

`writeVehicle` kam mit M5 dazu (Erweiterung per `declare module` in `systems/api.ts`): `net` füllt Lage
und Modell, danach trägt jedes System seinen Teil ein (`vehicles`: Schaden, Reifen, Licht, Sitze;
`street`: sicherzustellen; `ptools`: Sirene). Aufgerufen wird es nur für Fahrzeuge, die `viewer` laut
`interest` bekommt.

`onRespawn` kam mit M2 dazu: Nach Tod und Zelle müssen mehrere Systeme ihren Zustand zurücksetzen (Heat 0,
volle Munition). Ohne den Aufruf müsste jedes System Statuswechsel selbst beobachten.

Reihenfolge pro Tick (in `shard.ts` festgelegt, neue Systeme werden dort eingetragen):

0. Seit M4: Ledger-Ergebnisse – alle Buchungen, die seit dem letzten Tick fertig sind, gehen nach `opSeq`
   sortiert an `onLedger` des Systems, das sie eingereiht hat (`owner`). Erst hier ändert sich der
   Zustand, der von einer Buchung abhängt.
1. Bewegungsblock in fester, **zugesicherter** Reihenfolge (seit M5): `movement` (Eingabe dieses Ticks
   bestimmen, echt oder Ersatz, Figuren zu Fuß bewegen), `vehicles` (Fahrzeuge mit `sim.stepVehicle`,
   Insassen an ihre Sitze), `collisions` (Fahrzeug gegen Fahrzeug, Figur und Sperre), `traffic`
   (NPC-Verkehr), `pedestrians` (Passanten). Bis M4 stand hier nur `movement`.
2. Spielsysteme in fester Reihenfolge, eingetragen in `createSystems()` in `shard.ts`. Seit M4:
   `round`, `lifecycle`, `heat`, `cameras`, `engagement`, `combat`, `arrest`, `env`, `interact`, `hide`,
   `objects`, `crime`, `loot`, `extraction`, `dispatch`, `bounty`, `sound`. Seit M5 stehen `street` und
   `ptools` vor `sound`
3. `net` – zuerst geht der Frame mit dem Stand nach allen Systemen an die Sichtbarkeitsberechnung
   (`visibility.submit`), dann entscheidet `interest.update(tick)`, wer in diesem Tick wen bekommt, dann
   gehen Snapshots und Ereignisse an die Clients. `interest` steht als letztes System in der Liste und hat
   keinen eigenen Tick.

Ein System darf in `tick` nichts über die Reihenfolge anderer Systeme annehmen, außer dass der
Bewegungsblock schon gelaufen ist. Innerhalb des Bewegungsblocks gilt die Reihenfolge oben: `collisions`
sieht die Fahrzeuge nach ihrem Schritt, `traffic` und `pedestrians` sehen Fahrzeuge und Figuren nach
den Kollisionen.

Zwischen zwei Ticks ruft `server.ts` (in Tests `ticks()` aus `test/helpers.ts`) `shard.pumpLedger()`: Die
Warteschlange gibt neue Buchungen an den `LedgerClient` und sammelt Antworten, ohne zu warten. Jede
Buchung hat den Schlüssel `<roundId>:<opSeq>` und wird nach einer Zeitüberschreitung mit demselben
Schlüssel wiederholt, nie aufgegeben. Eine Antwort kommt deshalb frühestens im nächsten Tick an.
`createHarness()` und die Entwicklung benutzen `MemoryLedger` (`LEDGER=memory`) mit denselben Regeln.

**Anmeldung seit M4:** Vor `Welcome` prüft `round`, ob die Figur beitreten darf (bis Minute 25, feste
Seite für die ganze Runde, sonst Kick `RoundClosed` oder `SideLocked`). `Welcome` kommt erst, wenn die
Buchung `enter` bestätigt ist, direkt danach die Nachricht `Round` (Phase, Ende, Punktetafel). Ohne
Bestätigung nach 300 Ticks folgt Kick `ServerError`. Seit M5 folgt auf `Round` die Nachricht `Env`
(Tageszeit und Wetter, siehe 3.3).

### 2.4 Ereignisse an Clients

Systeme senden nie selbst. Sie rufen `world.emit(...)`:

```ts
interface OutgoingEvent {
  event: ServerEvent;        // Typ aus packages/protocol, Entitäts-Felder tragen Shard-IDs
  to:
    | { kind: 'player'; id: number }          // genau ein Spieler
    | { kind: 'witnesses'; of: number[] }     // alle, denen mindestens eine dieser Entitäten gerade übertragen wird
    | { kind: 'faction'; faction: Faction }   // alle einer Seite
    | { kind: 'all' };
  needs?: number[];          // seit M3: weitere Figuren, die das Ereignis verrät (z. B. das Opfer eines Schusses)
  veiled?: ServerEvent;      // seit M3: verhüllte Fassung für Empfänger, die eine genannte Figur nicht bekommen
}
```

Seit M3 gilt zusätzlich:
- `net` übersetzt die Entitäts-Felder (`shooter`, `victim`, `suspect`) pro Empfänger in dessen Handle oder
  Team-Platz. Die Shard-ID eines Fremden verlässt den Server nie. Die eigene Figur des Empfängers steht
  als `ID_SELF` (0) im Ereignis.
- Kennt ein Empfänger eine genannte oder in `needs` stehende Figur nicht, bekommt er `veiled` oder nichts.
- Ein Ereignis mit Entität oder Ort an `all` oder `faction` ist ein Fehler im System: `world.emit` wirft.
- Ein Events-Paket hat höchstens 320 Byte, Snapshot und Events-Paket eines Ticks zusammen höchstens 1.000.

Seit M5 ersetzt `EntityRef` (2.1) die Spieler-ID in `witnesses.of`: `{ kind: 'witnesses'; of: readonly
EntityRef[] }`. Zeugen eines Fahrzeugs oder NPCs (z. B. `Crash`) sind alle, denen dieses Fahrzeug oder
dieser NPC gerade übertragen wird. Ein Verweis auf etwas, das es nicht mehr gibt, macht niemanden zum
Zeugen. Die Entitäts-Felder neuer Ereignisse (`Crash.vehicle`) übersetzt `net` wie Figuren in das
Handle des Empfängers.

Die Netzschicht entscheidet, wer ein Ereignis bekommt. `witnesses` benutzt dieselbe `InterestPolicy` wie die
Snapshots. Eine Figur ist nie Zeuge ihrer selbst: Was sie selbst erfahren soll, geht als eigenes Ereignis an
`player`. Verteilt wird am Ende des Ticks, höchstens ein `Events`-Paket mit 32 Ereignissen pro Client (ältere
zuerst, der Rest verfällt und wird gezählt), nach dem Snapshot desselben Ticks. Damit gilt Fog-of-War (M3) automatisch auch für Ereignisse: Wer einen Spieler nicht übertragen
bekommt, erfährt auch nicht, dass er schießt. Ein Ereignis darf nie mehr verraten als der Snapshot.

## 3. Protokoll

### 3.1 Eingabe-Frame

Alles, was tick-genau sein muss, steckt im Eingabe-Frame: Bewegung, Blickrichtung, Tasten (springen,
sprinten, feuern, zielen, nachladen, interagieren, ergeben), gewählter Waffen-Slot, Ziel-Entität für
„interagieren“. Der Server simuliert den Frame genau in seinem Tick. Tasten sind Zustände („gedrückt“),
Flanken erkennt der Server selbst.

**Im Fahrzeug (seit Protokoll 5, M5):** Der Frame bleibt Byte für Byte gleich, der Client meldet nie, dass
er fährt. Der Server deutet die Felder nach `player.mount`:

| Feld | Als Fahrer | Als Mitfahrer |
|---|---|---|
| `moveZ` | Gas (positiv), Bremse und Rückwärtsgang (negativ) | ohne Wirkung |
| `moveX` | Lenkung, positiv = rechts | ohne Wirkung |
| `Handbrake` (Taste 128, neu) | Handbremse. Zu Fuß ohne Wirkung | ohne Wirkung |
| `yaw` | Richtung der Verfolgerkamera. `pitch` wird geprüft, aber nicht benutzt | wie Fahrer |
| `Interact` | neue Flanke: aussteigen | wie Fahrer |
| `Jump`, `Sprint`, `Fire`, `Aim`, `Reload`, `Surrender`, `slot` | ohne Wirkung, werden nicht nachgeholt | ohne Wirkung |

`vehicleInput(input)` in `packages/sim` macht daraus `{ throttle, steer, handbrake }`, für Server und
Vorhersage gleich. `target` darf auch das Handle eines Fahrzeugs oder NPCs, eine Garage oder ein
Nagelgurt sein (Einsteigen, Kurzschließen, Taschendiebstahl, Sicherstellen laufen über `Interact`).

### 3.2 Aktionen

Alles andere (Menüs, Kaufen, Seite wählen, Melden) ist eine `Action`-Nachricht:
`{ requestId: u16, kind: u8, a: u32, b: u32 }`. Die Liste der `kind`-Werte ist fest. Jede Aktion läuft
durch das Zeitbudget, wird vom zuständigen System gegen dessen Zustandsautomaten geprüft und mit
`ActionResult { requestId, code }` beantwortet. Unbekannte `kind`-Werte sind ein Protokollfehler. Eine
Aktion, die im aktuellen Zustand nicht erlaubt ist, ist kein Protokollfehler, sondern wird mit einem
Fehlercode beantwortet und gezählt.

Seit Protokoll 4 (M4) gilt zusätzlich:
- `a` und `b` werden pro Art im Decoder geprüft (`isValidActionParams`). Eine Art ohne Parameter
  (`Respawn`, `DropLoot`) braucht `a = b = 0`, sonst ist es ein Protokollfehler.
- Neben dem allgemeinen Zeitbudget hat jede Figur ein Budget pro Art: `Take` 4 pro Sekunde, `DropLoot`,
  `Extract` und `ChangeOutfit` zusammen 1 pro Sekunde. Was darüber liegt, bekommt keine Antwort und zählt
  als Verstoß `rate_limit`. Ein Reconnect füllt das Budget nicht auf.
- Aktionen mit Dauer, aber ohne gehaltene Taste (Extraction, Kleidungswechsel, Aufbrechen nach dem
  Start), laufen über `interact.startAction(player, target, { ticks, activity, range }, onDone, onCancel)`.
  Es gelten alle Prüfungen aus M3 außer „Taste gehalten“: Reichweite, Sichtlinie, Status, Abbruch durch
  Statuswechsel. Der Server zählt die Dauer in Ticks, der Client zeigt nur den Fortschritt.

Seit Protokoll 5 (M5) kommen `CallVehicle` (6), `Siren` (7), `Roadblock` (8) und `SpikeStrip` (9) dazu,
jede mit eigenem Budget von 1 pro Sekunde, und der Fehlercode `Cooldown` (8). Keine Aktion nennt
Position, Tempo oder Ergebnis.

### 3.3 Snapshot

Seit Protokoll 3 (M3) ist jeder Snapshot ein Delta gegen den zuletzt gesendeten Stand dieses Clients:
Kopf (`tick`, `lead`), eigener Zustand als Maske mit den geänderten Feldern (`selfMask`, `SelfState`) und
vier Abschnitte: `Removed` (Entitäten, die er ab sofort nicht mehr bekommt), `Entities` (`EntityRecord`,
voll oder als Delta einzelner Felder), `Objects` (Türen und Container) und `Team` (Marker für
Teammitglieder ohne Sichtkontakt). Der Stand hängt nur am Gesendeten, nie an Bestätigungen des Clients.

Seit Protokoll 4 (M4) stehen in `Objects` auch Delikt-Ziele, Kameras und die beweglichen Objekte: Taschen
(zufällige IDs ab `BAG_ID_BASE`, nie Besitzer, Inhalt, Wert oder Restzeit) und der Hubschrauber
(`HELICOPTER_ID`). Bewegliche Objekte tragen ihre Lage in jedem Datensatz und verschwinden über `Removed`
wie Entitäten. Ob ein Betrachter eine Tasche oder den Hubschrauber bekommt, entscheidet die
Sichtbarkeitsberechnung: Die Slots 0 bis 79 des `VisFrame` gehören den Figuren, die Slots 80 bis 127 sind
Welt-Ziele mit einem Zielpunkt (`interest.addWorldTarget`, `moveWorldTarget`, `removeWorldTarget`,
`seesObject`). Ohne freien Slot gilt für eine Tasche das PVS bis 30 m (Zähler
`world_target_overflow_total`). Ein Shard hat deshalb seit M4 höchstens 80 Figuren.

Andere Spieler bekommen nur, was für die Darstellung nötig ist, und unter einem Handle, das nur für
diesen Betrachter gilt: 1 bis 15 sind feste Plätze des eigenen Teams, 256 bis 49151 zufällige Handles
für Fremde, ab 0xC000 liegen die festen IDs der Welt-Objekte. Lebenspunkte, Munition, Inventar, Seite,
Team und Name anderer Spieler werden nie übertragen, Heat nur an Polizisten. `PlayerInfo` (Name) gibt es
nur für Teammitglieder. Die Seite ist kein Datenfeld: Polizei erkennt man am Outfit (32 bis 63).

Seit Protokoll 5 (M5):
- Neuer Abschnitt `Vehicles` (Bit 16, nach `Team`): `VehicleRecord` mit Handle aus 256 bis 49151 (pro
  Betrachter zufällig wie bei fremden Figuren, auch das eigene Fahrzeug) und Maske aus `VehicleField`:
  `Full` (Modell, Lage, Drehung, Tempo, Lenkung, `look`, Sitze, allein), `Pos8`/`Pos16`, `Rot`, `Drive`
  (Tempo, Lenkung grob), `Look` (Lack, Sirene, Licht, platte Reifen, Schaden in 4 Stufen, Stufe, `Mine`,
  `Seizable`) und `Seats` (Handles der Insassen, nur wenn der Betrachter sie selbst übertragen bekommt).
  Fahrzeuge verschwinden über `Removed`. `EntityRecord` `kind 3` ist ein Passant, `kind 2` bleibt ein
  Fehler. In `Objects` stehen Nagelgurte (`kind 7`, IDs 0xFD00 bis 0xFDFF) und Garagen (`kind 8`, 0xFC10
  bis 0xFC7F).
- Neue Felder im eigenen Zustand: `Seat` (Handle des Fahrzeugs, Sitz, Modell, Flags), `Drive` (nur der
  Fahrer: voller `VehicleState` als `f32` für die Vorhersage, Gesundheit, Reifen) und `Police` (nur
  Polizei: eigene Nagelgurte, Sperre, Abklingzeiten, Stellen für Sperren). Solange die Figur sitzt, kommt
  kein `State`. Welche Felder gelten, sagt `selfFieldsFor(self)`. Der erste Snapshot einer Verbindung
  trägt genau `fullSelfMask(self)`: dieselben Felder ohne leeren `Seat` und leeres `Police` (beide
  Seiten beginnen mit `emptySelfState()`), zu Fuß also so viel wie in Protokoll 4.
- `Welcome` trägt `levelHash` statt `env`. Neue Nachricht `Env` (0x88): `tick`, `dayPhase` (65536 = ein
  Tag von 72.000 Ticks), `weather`, `from`, `rampLeft`. Sie geht an jeden nach `Welcome` und `Round`, an
  alle beim Beginn eines Wetterwechsels und alle 900 Ticks. Das nächste Wetter steht nie darin. Der
  Client rechnet daraus mit `packages/sim` (`displayRange`, `viewRangeAt`) Licht, Dunst und Sichtweite.
- Neue Ereignisse `Crash` (14, an Zeugen des Fahrzeugs) und `VehicleDamage` (15, nur an die Insassen).

### 3.4 Änderungen am Protokoll

`PROTOCOL_VERSION` steigt bei jeder inkompatiblen Änderung. Jede neue Nachricht und jedes neue Feld
bekommt: strikte Validierung im Decoder, einen Round-Trip-Test, einen Test für ungültige Werte, und der
Fuzzing-Test muss weiter durchlaufen.

## 4. Client

```
packages/client-core/src/
  client.ts          GameClient: Verbindung, Vorhersage, Abgleich, Vorlauf-Regelung, Stand aus Deltas
  interpolation.ts   andere Entitäten
  quantize.ts        Umrechnung in Protokoll-Einheiten
  tiles.ts           seit M5: TileLoader, Kollisions-Kacheln um die eigene Figur

apps/client/src/
  main.ts            Ablauf: Anmeldung, Verbinden, Schleife
  auth.ts, net.ts    Anmeldung und Anfragen
  input.ts           Tastatur, Maus, Gamepad, Touch
  scene.ts           Welt und Figuren
  world/             seit M5: Darstellung von Port Solano (Kacheln, Fahrzeuge, NPCs, Himmel und Wetter)
  hud.ts, ui.ts      Anzeigen
  i18n.ts            Texte aus packages/content/i18n
```

Seit M5 sagt `GameClient.getVehicles()`, was der Client von Fahrzeugen weiß, `envState` und `onEnv` den
Stand aus `Env`. Im Fahrzeug sagt der Client nur die Bewegung des eigenen Fahrzeugs als Fahrer voraus
(aus `Self.Drive`), sonst zeigt er den Server-Zustand.

Regeln:
- Vorhergesagt wird nur, was der Spieler sofort sehen muss: eigene Bewegung, eigener Rückstoß-Kick, eigene
  Schuss-Anzeige (rein kosmetisch). Treffer, Schaden, Munition und Status kommen vom Server.
- Kein Text steht fest im Code. Alle Texte kommen über `t('schlüssel')` aus den Sprachdateien.
- Der Client lädt nichts von fremden Servern (Discord-CSP).

## 5. Tests

- Jede Regel, die ein Cheater ausnutzen könnte, bekommt einen Test, der den Angriff nachstellt
  (`tools/redteam` oder das Test-Gerüst in `apps/game-server/test/helpers.ts`).
- Systeme werden über `createHarness()` mit festen Ticks getestet, ohne Sockets und ohne Uhr.
- `apps/game-server/test/loopback.test.ts` prüft Client und Server zusammen im Zeitraffer.
- `pnpm verify` muss vor jedem Commit grün sein.

## 6. Platzhalter

Ein Platzhalter ist erlaubt, wenn er im Code mit `TODO(HR)` markiert und in `docs/OFFEN.md` eingetragen ist.
