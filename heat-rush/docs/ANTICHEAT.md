# Anti-Cheat: Stand nach M1

Dieses Dokument beschreibt, was der Code nach Meilenstein M1 tatsächlich leistet und womit es getestet
ist. Das Gesamtkonzept (Fog-of-War, Treffer, Economy, Verhaltensanalyse) steht in Kapitel 8 von
`GAME_DEV_PROMPT.md` und kommt in M2 bis M7.

## Prinzip

1. **Clients senden nur Eingaben.** Das Protokoll kennt vom Client genau zwei Nachrichten: `Hello`
   (Anmeldung) und `Input` (Tasten, Blickrichtung, Bestätigung). Es gibt keine Nachricht, mit der ein
   Client eine Position, Geschwindigkeit, Geld oder einen Treffer behaupten kann.
2. **Der Server simuliert alles selbst.** Die Bewegung rechnet `packages/sim` auf dem Server. Der Client
   benutzt denselben Code nur, um die eigene Figur ohne Verzögerung darzustellen (Vorhersage). Weicht
   die Vorhersage ab, gilt der Server.
3. **Zeit ist Sache des Servers.** Pro Server-Tick wird pro Spieler höchstens ein Simulationsschritt
   gutgeschrieben. Mehr Eingaben zu schicken, als Zeit vergangen ist, bringt keinen Vorteil.

## Cheat → Gegenmaßnahme → Test

| Cheat                                                                              | Was passiert in M1                                                                                                                                                                                              | Test                                                                                                                                                 |
| ---------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------- |
| Teleport, Position setzen                                                          | Nicht möglich: Es gibt keine solche Nachricht. Erfundene Nachrichtentypen führen sofort zur Trennung.                                                                                                           | `protocol/test`: „lehnt unbekannte Nachrichtentypen ab“; `game-server/test/shard`: „trennt bei jeder kaputten oder erfundenen Nachricht“             |
| Noclip (durch Wände laufen)                                                        | Nicht möglich: Kollision rechnet der Server. Jede Bewegung wird am Ende geprüft, eine Figur kann einen Tick nie in Geometrie beenden.                                                                           | `sim/test`: „läuft nicht durch Wände“, „gerät auch mit vielen Figuren über lange Zeit nie in Geometrie“                                              |
| Fly, in der Luft stehen                                                            | Schwerkraft rechnet der Server. Hält ein Client seine Pakete zurück, simuliert der Server die Figur nach 200 ms ohne Tasten weiter.                                                                             | `shard`: „lässt niemanden in der Luft stehen“                                                                                                        |
| Speedhack                                                                          | Wirkungslos: ein Schritt pro Tick, überzählige Eingaben werden nie simuliert. Wer dauerhaft mehr Eingaben schickt, als Zeit vergangen ist, wird erkannt und getrennt.                                           | `shard`: „macht Speedhacks wirkungslos“, „erkennt und trennt einen Speedhack-Client“; `integration`: „bewegt einen Speedhack-Client nicht schneller“ |
| Lag-Switch (Pakete sammeln, dann auf einmal senden)                                | Nachholen ist auf 6 Ticks (200 ms, etwa 1,4 m) begrenzt.                                                                                                                                                        | `shard`: „begrenzt den Lag-Switch“                                                                                                                   |
| Schneller diagonal, Dauerhüpfen, Sprint rückwärts                                  | Bewegungsregeln liegen in der Server-Simulation.                                                                                                                                                                | `sim/test`: „ist diagonal nicht schneller“, „springt nur bei neuem Tastendruck“, „sprintet nur vorwärts“                                             |
| Kaputte Nachrichten, unbekannte Felder oder Bits                                   | Strikte Validierung, jeder Formatfehler trennt die Verbindung. Der Decoder wirft bei beliebigen Bytes nur kontrollierte Fehler (Fuzzing).                                                                       | `protocol/test` (Fuzzing), `shard`, `integration`                                                                                                    |
| Menü-Cheats, die Server-Events auslösen (Ham-Mafia-Typ: „gib Geld“, „spawn Waffe“) | Es gibt kein Event-System, das der Client aufrufen kann. Text-Frames und JSON-Befehle trennen die Verbindung.                                                                                                   | `shard`: „trennt bei Text-Frames“; `integration`: „trennt bei Text-Frames und bei übergroßen Nachrichten“                                            |
| Wiederholte oder alte Nachrichten (Replay)                                         | Eingaben müssen streng aufsteigend nummeriert sein. Wiederholungen werden verworfen und gezählt.                                                                                                                | `shard`: „verwirft wiederholte Sequenznummern“                                                                                                       |
| Flooding                                                                           | Zeitbudget pro Verbindung, Nachrichten über 1029 Bytes lehnt schon der Transport ab.                                                                                                                            | `shard`: „begrenzt die Nachrichtenrate“                                                                                                              |
| Event-Blocker (Server-Nachrichten unterdrücken)                                    | Bestätigungen stecken in den Eingabe-Frames. Ohne Bestätigungen gibt es keine neuen Snapshots, nach 5 Sekunden wird getrennt. Bestätigungen für nie gesendete Snapshots zählen als Verstoß.                     | `shard`: „stoppt Snapshots ohne Bestätigungen“, „wertet Bestätigungen für nie gesendete Snapshots als Verstoß“                                       |
| Fremde Identität annehmen                                                          | Die Identität kommt nur aus einem Ticket, das unser API-Server nach dem Discord-Login signiert. Tickets gelten 60 Sekunden und genau einmal.                                                                    | `session/test`, `shard`: „lehnt gefälschte, abgelaufene und fremd signierte Tickets ab“, „lässt jedes Ticket nur einmal zu“                          |
| Mehrfach-Login mit einem Konto                                                     | Ein Konto, eine Figur. Eine neue Anmeldung ersetzt die alte.                                                                                                                                                    | `shard`: „ersetzt die alte Verbindung“                                                                                                               |
| Daten über andere Spieler auslesen                                                 | Andere Clients bekommen nur eine Shard-interne ID und einen Spielnamen, nie die Discord-ID. Welche Figuren ein Client überhaupt bekommt, entscheidet eine austauschbare Regel (in M1: alle, ab M3: Fog-of-War). | `shard`: „zeigt andere Spieler mit Namen, aber ohne Konto-ID“, „überträgt nur, was die Interest-Regel erlaubt“                                       |
| Server-Code oder Grenzwerte aus dem Client lesen (Dumper)                          | Server-Pakete dürfen nicht im Client landen: ESLint-Regel, Vite-Plugin und `pnpm check:bundle`. Source-Maps werden nicht ausgeliefert.                                                                          | `tools/check-client-bundle.mjs`                                                                                                                      |

## Fehlalarme vermeiden

Ein ehrlicher Spieler mit schlechter Verbindung darf nicht wie ein Cheater behandelt werden. Deshalb:

- Verspätete Eingaben nach einem Netzwerkhänger sind kein Verstoß. Das Zeitbudget deckt die volle
  Eingabe-Frist ab (Test: „bestraft keinen ehrlichen Client nach einem Netzwerkhänger“).
- Verstöße bauen sich mit der Zeit ab (Test: „baut Verstoß-Punkte mit der Zeit wieder ab“).
- Der Client hört bei ausbleibenden Snapshots nach 500 ms auf, Eingaben zu erzeugen. So stauen sich gar
  nicht erst viele auf.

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
- **Ban-System, Reports, Replays:** M7. In M1 gibt es nur die sofortige Trennung der Verbindung.
- **Geld- und Item-Exploits:** Es gibt noch keine Economy (M4).
- **Reconnect ohne Verlust:** Bei Verbindungsabbruch verschwindet die Figur sofort. Die Regel „Figur
  bleibt 60 Sekunden stehen und ist angreifbar“ kommt mit dem Kampf in M2.

## Grenzwerte

Alle Schwellen stehen in `apps/game-server/src/limits.ts`. Diese Datei liegt nur im Server.
