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
| `packages/sim` | Reine, deterministische Regeln: Bewegung, Kamera, Waffenwerte, Trefferzonen, schaltbare Verdecker (Türen), Reichweiten der Interaktionen, Sichtweiten, später Fahrzeuge | Client und Server |
| `packages/content` | Level-Daten (Geometrie, Türen, Verstecke), Namen für Waffen, Items, Outfits und Container, Sprachdateien (`i18n/de.json`, `i18n/en.json`). Nichts Geheimes | Client und Server |
| `packages/session` | Signierte Tickets | nur Server |
| `packages/anticheat` | Telemetrie-Schema, Schuss-Aufzeichnung, später Scoring | nur Server |
| `packages/client-core` | Netzwerk-Client ohne Grafik: Vorhersage, Abgleich, Entitäten, Ereignisse | Client und Tests |
| `apps/game-server` | Shard: Welt, Systeme, Netz | Server |
| `apps/api` | Anmeldung, später Matchmaking, Inventar, Economy, Reports | Server |
| `apps/client` | Darstellung, Eingabe, Oberfläche | Browser |
| `tools/redteam` | Feindliche Test-Clients | nur Tests |

Server-Pakete (`session`, `anticheat`, `game-server`, `api`) dürfen nie in den Client gelangen. Dafür
sorgen eine ESLint-Regel, das Vite-Plugin `forbid-server-imports` und `pnpm check:bundle`. Wer ein neues
Server-Paket anlegt, trägt es an allen drei Stellen ein. Seit M3 stehen dort zusätzlich beim Namen:
`apps/game-server/src/visibility/`, `apps/game-server/src/content/` und jede Datei `*.pvs`
(Sichtbarkeits-Tabellen, Container, Beute-Tabellen).

**Schaltbare Verdecker (seit M3):** `SimWorld` kennt neben der festen Geometrie die Türen aus
`level.doors`. `setOccluder(id, active)` schaltet eine Tür: Aktiv blockiert sie Bewegung, Schüsse und
Sicht, sonst nichts. `raycast` und `castSphere` nehmen eine Lage (`'solid'` oder `'sight'`). Figuren,
Fahrzeuge und NPCs stehen nicht in der `SimWorld` und verdecken nie. Der Server schaltet nach seinen
Regeln, der Client stellt für seine Vorhersage den Zustand aus dem letzten `ObjectRecord` ein.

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
  systems/
    system.ts       Schnittstelle System
    api.ts          Schnittstellen der Systeme seit M3 (interest, interact, hide, objects, ...)
    movement.ts     Eingabe pro Tick, Bewegung (M1), seit M3 detach/attach/resetTo/near
    lifecycle.ts    Leben, Status, Tod, Respawn, Spawn-Schutz
    wanted.ts       Heat-Vorstufe (M2), ab M4 heat.ts mit gleicher Schnittstelle
    interest.ts     wer bekommt wen: Handles, Team-Plätze, erzwungene Einträge (M3)
    interact.ts, hide.ts, objects.ts, sound.ts, env.ts   (M3)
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
  content/          Server-Daten der Level (M3): Container, Beute-Tabellen, Höhenlagen
```

Der Worker der Sichtbarkeitsberechnung liest nie die `World`. Er bekommt pro Tick einen `VisFrame`
(Positionen, Blick, Vorhalt, Zustand der Verdecker, Sichtweiten) und liefert pro Betrachter eine Zeile
zurück. Der Haupt-Thread wartet nie auf ihn.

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
}
```

Regeln:
- Spielzeit wird **nur in Ticks** gerechnet (`TICK_RATE` = 30). Keine Timer, kein `Date.now()` in Systemen.
- Kein `Math.random()` im Server und in `packages/sim` (ESLint-Regel). Zufall kommt aus `world.random`.
- Kein Datenbank- oder Netzwerkzugriff innerhalb eines Ticks. Was gespeichert werden muss, geht in eine
  Warteschlange und wird außerhalb des Ticks verarbeitet (ab M4, Prompt Kapitel 10).

### 2.2 Player und Komponenten

`Player` trägt nur, was jedes System braucht: `id`, `uid`, `name`, `faction`, `instanceId`, Bewegungszustand
(`state`, `yaw`, `pitch`), die Eingabe des laufenden Ticks (`input`) und die Netz-Buchführung.

Seit M3 gehören drei Kernfelder dazu:
- `party` (aus dem Ticket, 0 = allein). Team heißt: gleiche Seite und gleiche Party ungleich 0
  (`sameTeam(a, b)` in `world/player.ts`). Ein Team sieht einander immer, deshalb kommt die Party nie
  aus einer Nachricht des Clients.
- `detached`: Die Figur ist absichtlich nicht Teil der Welt (Versteck, Zelle, tot): keine Bewegung,
  kein Treffer, keine Übertragung an Fremde. Nur `movement` setzt das Feld (`detach`, `attach`).
- `visSlot`: fester Platz der Figur in der Sichtbarkeitsberechnung (0 bis 127). Ein Shard hat deshalb
  höchstens 128 Figuren.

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
}
```

`onRespawn` kam mit M2 dazu: Nach Tod und Zelle müssen mehrere Systeme ihren Zustand zurücksetzen (Heat 0,
volle Munition). Ohne den Aufruf müsste jedes System Statuswechsel selbst beobachten.

Reihenfolge pro Tick (in `shard.ts` festgelegt, neue Systeme werden dort eingetragen):

1. `movement` – Eingabe dieses Ticks bestimmen (echt oder Ersatz), Bewegung simulieren
2. Spielsysteme in fester Reihenfolge (`lifecycle`, `wanted`, `combat`, `arrest`, seit M3 `env`, `interact`,
   `hide`, `objects`, `sound`, später `heat`, `loot`, ...), eingetragen in `createSystems()` in `shard.ts`
3. `net` – zuerst geht der Frame mit dem Stand nach allen Systemen an die Sichtbarkeitsberechnung
   (`visibility.submit`), dann entscheidet `interest.update(tick)`, wer in diesem Tick wen bekommt, dann
   gehen Snapshots und Ereignisse an die Clients. `interest` steht als letztes System in der Liste und hat
   keinen eigenen Tick.

Ein System darf in `tick` nichts über die Reihenfolge anderer Systeme annehmen, außer dass `movement` schon
gelaufen ist.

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

### 3.2 Aktionen

Alles andere (Menüs, Kaufen, Seite wählen, Melden) ist eine `Action`-Nachricht:
`{ requestId: u16, kind: u8, a: u32, b: u32 }`. Die Liste der `kind`-Werte ist fest. Jede Aktion läuft
durch das Zeitbudget, wird vom zuständigen System gegen dessen Zustandsautomaten geprüft und mit
`ActionResult { requestId, code }` beantwortet. Unbekannte `kind`-Werte sind ein Protokollfehler. Eine
Aktion, die im aktuellen Zustand nicht erlaubt ist, ist kein Protokollfehler, sondern wird mit einem
Fehlercode beantwortet und gezählt.

### 3.3 Snapshot

Seit Protokoll 3 (M3) ist jeder Snapshot ein Delta gegen den zuletzt gesendeten Stand dieses Clients:
Kopf (`tick`, `lead`), eigener Zustand als Maske mit den geänderten Feldern (`selfMask`, `SelfState`) und
vier Abschnitte: `Removed` (Entitäten, die er ab sofort nicht mehr bekommt), `Entities` (`EntityRecord`,
voll oder als Delta einzelner Felder), `Objects` (Türen und Container) und `Team` (Marker für
Teammitglieder ohne Sichtkontakt). Der Stand hängt nur am Gesendeten, nie an Bestätigungen des Clients.

Andere Spieler bekommen nur, was für die Darstellung nötig ist, und unter einem Handle, das nur für
diesen Betrachter gilt: 1 bis 15 sind feste Plätze des eigenen Teams, 256 bis 49151 zufällige Handles
für Fremde, ab 0xC000 liegen die festen IDs der Welt-Objekte. Lebenspunkte, Munition, Inventar, Seite,
Team und Name anderer Spieler werden nie übertragen, Heat nur an Polizisten. `PlayerInfo` (Name) gibt es
nur für Teammitglieder. Die Seite ist kein Datenfeld: Polizei erkennt man am Outfit (32 bis 63).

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

apps/client/src/
  main.ts            Ablauf: Anmeldung, Verbinden, Schleife
  auth.ts, net.ts    Anmeldung und Anfragen
  input.ts           Tastatur, Maus, Gamepad, Touch
  scene.ts           Welt und Figuren
  hud.ts, ui.ts      Anzeigen
  i18n.ts            Texte aus packages/content/i18n
```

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
