# Anti-Cheat: Stand nach M1

Dieses Dokument beschreibt, was der Code nach Meilenstein M1 tatsächlich leistet und womit es getestet
ist. Das Gesamtkonzept (Fog-of-War, Treffer, Economy, Verhaltensanalyse) steht in Kapitel 8 von
`GAME_DEV_PROMPT.md` und kommt in M2 bis M7.

## Prinzip

1. **Clients senden nur Eingaben und Wünsche.** Das Protokoll (Version 2) kennt vom Client genau drei
   Nachrichten: `Hello` (Anmeldung), `Input` (Tasten, Blickrichtung, Waffen-Slot, Ziel für
   „interagieren“, Bestätigung) und `Action` (ein Wunsch aus einer festen Liste, den der Server prüft
   und mit `ActionResult` beantwortet). Es gibt keine Nachricht, mit der ein Client eine Position,
   Geschwindigkeit, Geld oder einen Treffer behaupten kann.
2. **Der Server simuliert alles selbst.** Die Bewegung rechnet `packages/sim` auf dem Server. Der Client
   benutzt denselben Code nur, um die eigene Figur ohne Verzögerung darzustellen (Vorhersage). Weicht
   die Vorhersage ab, gilt der Server.
3. **Zeit ist Sache des Servers.** Jede Eingabe nennt den Server-Tick, für den sie gilt, und wird genau
   in diesem Tick simuliert: ein Schritt pro Tick, nie mehr. Eingaben für bereits simulierte Ticks
   verfallen. Eingaben, die mehr als 8 Ticks in der Zukunft liegen, verfallen ebenfalls und zählen als
   Verstoß. Fehlt für einen Tick die Eingabe, wiederholt der Server bis zu 6 Ticks lang die letzte und
   rechnet danach ohne Tasten weiter.

## Cheat, Gegenmaßnahme, Test

Die Testnamen stehen in Anführungszeichen. `shard` meint `apps/game-server/test/shard.test.ts`,
`integration` meint `apps/game-server/test/integration.test.ts`.

| Cheat | Was passiert in M1 | Test |
|---|---|---|
| Teleport, Position setzen | Nicht möglich: Es gibt keine solche Nachricht. Erfundene Nachrichtentypen führen sofort zur Trennung. | `packages/protocol/test`: „lehnt unbekannte Nachrichtentypen ab“; `shard`: „trennt bei jeder kaputten oder erfundenen Nachricht“ |
| Noclip (durch Wände laufen) | Nicht möglich: Kollision rechnet der Server. Jede Bewegung wird am Ende geprüft, eine Figur kann einen Tick nie in Geometrie beenden. | `packages/sim/test`: „läuft nicht durch Wände“, „gerät auch mit vielen Figuren über lange Zeit nie in Geometrie“ |
| Fly, in der Luft stehen | Schwerkraft rechnet der Server. Hält ein Client seine Pakete zurück, rechnet der Server die Figur trotzdem jeden Tick weiter. Sie fällt und bleibt angreifbar. | `shard`: „lässt niemanden in der Luft stehen“, „wiederholt bei fehlenden Eingaben kurz die letzte“ |
| Speedhack (Client-Uhr läuft schneller) | Wirkungslos: Eine Eingabe wird erst in ihrem Tick simuliert, egal wann sie ankommt. Wer seiner Zeit voraus ist, dessen Eingaben verfallen. Das wird gezählt und führt nach wenigen Sekunden zur Trennung, auch bei nur 5 % Abweichung. | `shard`: „macht Speedhacks wirkungslos“, „erkennt und trennt einen Client, dessen Uhr schneller läuft“, „trennt auch bei nur 5 % zu schneller Uhr“; `integration`: „bewegt einen Speedhack-Client nicht schneller“ |
| Lag-Switch (Pakete sammeln, dann auf einmal senden) | Wirkungslos: Zurückgehaltene Eingaben gelten für vergangene Ticks und verfallen. Es wird nichts nachgeholt. | `shard`: „macht den Lag-Switch wirkungslos“, „simuliert jede Eingabe genau in ihrem Tick“ |
| Schneller diagonal, Dauerhüpfen, Sprint rückwärts | Bewegungsregeln liegen in der Server-Simulation. | `packages/sim/test`: „ist diagonal nicht schneller“, „springt etwa einen Meter hoch und nur bei neuem Tastendruck“, „sprintet nur vorwärts“ |
| Kaputte Nachrichten, unbekannte Felder oder Bits | Strikte Validierung, jeder Formatfehler trennt die Verbindung. Der Decoder wirft bei beliebigen Bytes nur kontrollierte Fehler (Fuzzing). | `packages/protocol/test` (Fuzzing), `shard`, `integration` |
| Menü-Cheats, die Server-Events auslösen (Ham-Mafia-Typ: „gib Geld“, „spawn Waffe“) | Es gibt kein Event-System, das der Client frei aufrufen kann. Aktionen stammen aus einer festen Liste (in M2 nur „Respawn“) und sind Wünsche, die der Server prüft. Unbekannte Aktionen, Text-Frames und JSON-Befehle trennen die Verbindung. | `shard`: „trennt bei Text-Frames“, „trennt bei einer unbekannten Aktion“, „ändert durch eine Aktion nichts am Zustand der Figur“; `integration`: „trennt bei Text-Frames und bei übergroßen Nachrichten“ |
| Wiederholte oder alte Nachrichten (Replay) | Tick-Nummern müssen streng aufsteigen. Wiederholungen werden verworfen und gezählt. | `shard`: „verwirft wiederholte Tick-Nummern“ |
| Flooding | Zeitbudget pro Verbindung. Nachrichten über 1030 Bytes lehnt schon der Transport ab. | `shard`: „begrenzt die Nachrichtenrate (Flooding)“ |
| Event-Blocker (Server-Nachrichten unterdrücken) | Bestätigungen stecken in den Eingabe-Frames. Ohne Bestätigungen gibt es keine neuen Snapshots (Pause ab 15 unbestätigten Ticks), nach 5 Sekunden wird getrennt. Bestätigungen für nie gesendete Snapshots zählen als Verstoß. | `shard`: „stoppt Snapshots ohne Bestätigungen“, „wertet Bestätigungen für nie gesendete Snapshots als Verstoß“ |
| Fremde Identität annehmen | Die Identität kommt nur aus einem Ticket, das unser API-Server nach dem Discord-Login signiert. Die User-ID fragt der Server selbst bei Discord ab. Tickets gelten 60 Sekunden und genau einmal. | `packages/session/test`; `shard`: „lehnt gefälschte, abgelaufene und fremd signierte Tickets ab“, „lässt jedes Ticket nur einmal zu“; `apps/api/test`: „nimmt die Identität nur von Discord“ |
| Außerhalb von Discord oder in einer fremden Party anmelden | Der API-Server prüft über die Discord-API (Bot-Token), dass die genannte Activity-Instanz existiert und der Spieler darin sitzt. In Produktion lässt sich das nicht abschalten. | `apps/api/test`: „lehnt ab, wenn es die Instanz nicht gibt“, „lehnt ab, wenn der Spieler nicht in der Instanz sitzt“ |
| Mehrfach-Login mit einem Konto | Ein Konto, eine Figur. Eine neue Anmeldung ersetzt die alte. | `shard`: „ersetzt die alte Verbindung“ |
| Daten über andere Spieler auslesen | Andere Clients bekommen nur eine Shard-interne ID, einen Spielnamen, die Seite und das, was man einer Figur ansieht (Position, Blickrichtung, Status, Waffen-Slot). Nie die Discord-ID, nie den Discord-Namen, nie Leben, Munition oder Heat. Welche Figuren ein Client überhaupt bekommt, entscheidet eine austauschbare Regel (in M1: alle, ab M3: Fog-of-War). | `shard`: „zeigt andere Spieler mit Namen, aber ohne Konto-ID“, „überträgt nur, was die Interest-Regel erlaubt“ |
| Server-Code oder Grenzwerte aus dem Client lesen (Dumper) | Server-Pakete dürfen nicht im Client landen: ESLint-Regel, Vite-Plugin und `pnpm check:bundle`. Source-Maps werden nicht ausgeliefert. | `tools/check-client-bundle.mjs` |

## Fehlalarme vermeiden

Ein ehrlicher Spieler mit schlechter Verbindung darf nicht wie ein Cheater behandelt werden. In einer
Discord Activity gibt es nur WebSocket (TCP). Nach einem verlorenen Paket hält TCP den ganzen Datenstrom
an und liefert danach alles auf einmal. Deshalb:

- Verspätete Eingaben sind kein Verstoß. Sie verfallen nur (Test: „bestraft keinen ehrlichen Client nach
  einem Netzwerkhänger“).
- Der Client hält einen Vorlauf von 2 Ticks (bei unruhiger Verbindung bis 4), regelt sein Tempo um
  höchstens 2 % nach und stellt seine Tick-Uhr nach einem Hänger einmalig neu. Bleiben Snapshots länger
  als 500 ms aus, erzeugt er keine neuen Eingaben.
- Verstöße bauen sich mit der Zeit ab (Test: „baut Verstoß-Punkte mit der Zeit wieder ab“).
- Der Langzeit-Test `apps/game-server/test/loopback.test.ts` spielt fünf Minuten mit 100 ms Umlaufzeit,
  zwei Minuten mit 300 ms, einen Hänger von zwei Sekunden, eine um 1 % abweichende Client-Uhr und eine
  Bildrate von 10 FPS durch. In keinem Fall wird der ehrliche Client getrennt oder als Verstoß gezählt.

## Telemetrie

Der Shard schreibt jedes relevante Ereignis als JSON-Zeile: `join`, `leave`, `kick`, `violation`
(mit Art und Punktestand), `auth_failed`, `audit_fail`, `tick_slow`, `tick_skip`. In M7 kommt eine
zweite Senke dazu, die dieselben Ereignisse nach ClickHouse schreibt.

`audit_fail` ist ein Stolperdraht: Der Server prüft nach jedem Simulationsschritt, ob die Bewegung
physikalisch möglich war. Schlägt das an, liegt ein Fehler im Server vor, kein Cheat. Die Figur bleibt
dann stehen.

## Was M1 noch nicht kann

- **ESP, Radar, Wallhack:** In M1 bekommt jeder Client alle Spieler. Fog-of-War kommt in M3.
- **Aimbot, Triggerbot, No Recoil:** Es gibt noch keine Waffen (M2) und keine Verhaltensanalyse (M7).
- **Ban-System, Reports, Replays:** M7. In M1 gibt es nur die sofortige Trennung der Verbindung. Wer
  getrennt wurde, kann sich sofort neu anmelden.
- **Geld- und Item-Exploits:** Es gibt noch keine Economy (M4).
- **Reconnect ohne Verlust:** Bei Verbindungsabbruch verschwindet die Figur sofort. Die Regel „Figur
  bleibt 60 Sekunden stehen und ist angreifbar“ kommt mit dem Kampf in M2.
- **Signierte Proxy-Anfragen:** Discords Proxy kann Anfragen signieren (`X-Signature-Ed25519`). Die
  Prüfung ist noch nicht eingebaut, weil sich nur mit einer echten Discord-Anwendung klären lässt, ob
  die Header auch beim WebSocket-Aufbau ankommen und was genau signiert wird.
- **Determinismus in Firefox und WebKit:** `pnpm determinism` vergleicht Node mit allen installierten
  Browsern. Bisher lief es nur gegen Chromium (gleiche JavaScript-Engine wie Node).
- **Echtes Discord:** Der Discord-Login und die Instanzprüfung sind nur mit nachgebautem Discord
  getestet, nicht mit einer echten Anwendung im Discord-Client.

## Grenzwerte

Alle Schwellen stehen in `apps/game-server/src/limits.ts`. Diese Datei liegt nur im Server.
