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
   Verstoß, außer in einer Schonfrist (siehe „Fehlalarme vermeiden“). Fehlt für einen Tick die
   Eingabe, wiederholt der Server bis zu 3 Ticks lang die letzte und rechnet danach ohne Tasten weiter.

## Cheat, Gegenmaßnahme, Test

Die Testnamen stehen in Anführungszeichen (lange Namen sind gekürzt). `shard` meint
`apps/game-server/test/shard.test.ts`, `integration` meint `apps/game-server/test/integration.test.ts`,
`loopback` meint `apps/game-server/test/loopback.test.ts`.

| Cheat | Was passiert in M1 | Test |
|---|---|---|
| Teleport, Position setzen | Nicht möglich: Es gibt keine solche Nachricht. Erfundene Nachrichtentypen führen sofort zur Trennung. | `packages/protocol/test`: „lehnt unbekannte Nachrichtentypen ab“; `shard`: „trennt bei jeder kaputten oder erfundenen Nachricht“ |
| Noclip (durch Wände laufen) | Nicht möglich: Kollision rechnet der Server. Jede Bewegung wird am Ende geprüft, eine Figur kann einen Tick nie in Geometrie beenden. | `packages/sim/test`: „läuft nicht durch Wände“, „gerät auch mit vielen Figuren über lange Zeit nie in Geometrie“ |
| Fly, in der Luft stehen | Schwerkraft rechnet der Server. Hält ein Client seine Pakete zurück, rechnet der Server die Figur trotzdem jeden Tick weiter. Sie fällt und bleibt angreifbar. | `shard`: „lässt niemanden in der Luft stehen“, „wiederholt bei fehlenden Eingaben kurz die letzte“ |
| Speedhack (Client-Uhr läuft schneller) | Wirkungslos: Eine Eingabe wird erst in ihrem Tick simuliert, egal wann sie ankommt. Wer seiner Zeit mehr als 8 Ticks voraus ist, dessen Eingaben verfallen. Ein Client, der die Rückmeldung des Servers ignoriert, sammelt damit Verstöße und wird getrennt: bei doppelter Geschwindigkeit nach rund 2 Sekunden, bei 5 % nach rund 8 Sekunden (direkt nach der Anmeldung bis zu 3 Sekunden später, siehe Schonfrist). Der unveränderte Client mit verstellter Uhr regelt sich über die Rückmeldung selbst nach: Bis etwa 10 % sendet er am Ende nicht mehr Eingaben als ein ehrlicher Client, gewinnt nichts, wird nicht als Verstoß gezählt und nicht getrennt. Ab etwa 50 % wird auch er getrennt, bei doppelter Geschwindigkeit bewegt sich seine Figur gar nicht mehr. Eine Auswertung der Eingaberate über 60 Sekunden (Prompt 8.5) gibt es noch nicht. | `shard`: „macht Speedhacks wirkungslos“, „erkennt und trennt einen Client, dessen Uhr schneller läuft“, „trennt auch einen Client, dessen Uhr vom ersten Tick an zu schnell läuft“, „trennt auch bei nur 5 % zu schneller Uhr“; `integration`: „bewegt einen Speedhack-Client nicht schneller“; `loopback`: „bringt mit 5 % und 10 % schnellerer Uhr keinen Meter mehr Weg auf dem Server“, „bewegt die Figur bei doppelt so schneller Uhr gar nicht mehr“ |
| Lag-Switch (Pakete sammeln, dann auf einmal senden) | Wirkungslos: Zurückgehaltene Eingaben gelten für vergangene Ticks und verfallen. Es wird nichts nachgeholt. | `shard`: „macht den Lag-Switch wirkungslos“, „simuliert jede Eingabe genau in ihrem Tick“ |
| Schneller diagonal, Dauerhüpfen, Sprint rückwärts oder seitwärts | Bewegungsregeln liegen in der Server-Simulation. Sprinten geht nur, wenn „vorwärts“ überwiegt (höchstens 45° neben der Blickrichtung). | `packages/sim/test`: „ist diagonal nicht schneller“, „springt etwa einen Meter hoch und nur bei neuem Tastendruck“, „sprintet nur vorwärts“, „bleibt beim Sprinten immer höchstens 45° neben der Blickrichtung“ |
| Kaputte Nachrichten, unbekannte Felder oder Bits | Strikte Validierung, jeder Formatfehler trennt die Verbindung. Der Decoder wirft bei beliebigen Bytes nur kontrollierte Fehler (Fuzzing). | `packages/protocol/test` (Fuzzing), `shard`, `integration` |
| Menü-Cheats, die Server-Events auslösen (Ham-Mafia-Typ: „gib Geld“, „spawn Waffe“) | Es gibt kein Event-System, das der Client frei aufrufen kann. Aktionen stammen aus einer festen Liste (in M2 nur „Respawn“) und sind Wünsche, die der Server prüft. Unbekannte Aktionen, Text-Frames und JSON-Befehle trennen die Verbindung. | `shard`: „trennt bei Text-Frames“, „trennt bei einer unbekannten Aktion“, „ändert durch eine Aktion nichts am Zustand der Figur“; `integration`: „trennt bei Text-Frames und bei übergroßen Nachrichten“ |
| Wiederholte oder alte Nachrichten (Replay) | Tick-Nummern müssen streng aufsteigen. Wiederholungen werden verworfen und gezählt. | `shard`: „verwirft wiederholte Tick-Nummern“ |
| Flooding | Zeitbudget pro Verbindung. Die größte Client-Nachricht hat 966 Bytes (Vorgabe: höchstens 1.000). Alles Größere lehnt schon der Transport ab. | `shard`: „begrenzt die Nachrichtenrate (Flooding)“; `integration`: „lässt das größte echte Ticket durch den Transport und schneidet bei 966 Bytes ab“ |
| Event-Blocker (Server-Nachrichten unterdrücken) | Bestätigungen stecken in den Eingabe-Frames. Kommt 15 Ticks lang keine neuere Bestätigung, gibt es keine neuen Snapshots mehr, nach 5 Sekunden wird getrennt. Liegen mehr als 45 Ticks unbestätigt, pausiert der Server auch, wenn noch Bestätigungen eintreffen (Leitung, die langsamer abfließt, als er sendet). Mehr leistet das nicht: Eine Bestätigung ist ein Lebenszeichen, kein Beweis, dass der Client den Snapshot gelesen hat. Ein Client kann sie nach der Uhr erraten und fällt damit nicht auf. Als Verstoß zählt nur eine Bestätigung für einen Tick, den der Server noch gar nicht gesendet hat. In M1 hängt nichts davon ab, dass ein Client Server-Nachrichten wirklich sieht. | `shard`: „stoppt Snapshots ohne Bestätigungen“, „wertet Bestätigungen für nie gesendete Snapshots als Verstoß“, „wertet nur Bestätigungen für künftige Ticks als Verstoß“, „bremst eine Leitung, die langsamer abfließt, als der Server sendet“ |
| Fremde Identität annehmen | Die Identität kommt nur aus einem Ticket, das unser API-Server nach dem Discord-Login signiert. Die User-ID fragt der Server selbst bei Discord ab. Tickets gelten 30 Sekunden und genau einmal. In Produktion nimmt der Game-Server selbst nur Tickets mit Discord-Konto-ID und geprüfter Activity-Instanz an: Tickets des Entwickler-Logins (`dev:...`) und Tickets ohne Instanz lehnt er ab, auch wenn ein falsch konfigurierter API-Server sie mit dem richtigen Geheimnis signiert hat. | `packages/session/test`; `shard`: „lehnt gefälschte, abgelaufene und fremd signierte Tickets ab“, „lehnt ein Ticket ab, das älter als 30 Sekunden ist“, „lässt jedes Ticket nur einmal zu“, „nimmt in Produktion nur Discord-Tickets mit geprüfter Instanz an“; `integration`: „nimmt mit requireDiscordTickets keine Tickets der Entwickler-Anmeldung an“; `apps/api/test`: „nimmt die Identität nur von Discord“ |
| Produktionsschutz abschalten (`NODE_ENV` fehlt oder ist falsch geschrieben) | Gebaute Server sind immer Produktionsserver: Der Build setzt `NODE_ENV` fest auf `production`. Im Entwicklungsmodus wird `NODE_ENV` ohne Rücksicht auf Groß- und Kleinschreibung gelesen, unbekannte Werte („prod“) brechen den Start ab. | `apps/api/test`: „liest NODE_ENV unabhängig von Schreibweise und lehnt unbekannte Werte ab“, „lässt sich mit NODE_ENV=production gar nicht erst bauen“; `apps/game-server/test/config.test.ts`: „liest NODE_ENV unabhängig von Schreibweise und lehnt unbekannte Werte ab“ |
| Anmeldung für alle sperren (Anfragen an den API-Server fluten) | Jede Art von Anfrage hat ein eigenes Limit (600 pro Minute und Adresse): Anmeldungen, unbekannte Pfade. Health zählt nicht, Anmeldungen zählen erst mit gültigem Inhalt. Hinter Discords Proxy haben alle Spieler dieselbe Adresse: Mit billigen Anfragen lässt sich das Anmelde-Limit so nicht aufbrauchen. Grenze: Gültig geformte Anmeldungen mit erfundenem Code teilen sich das Limit weiter mit ehrlichen (siehe „Noch nicht abgedeckt“). | `apps/api/test`: „lässt sich das Anmelde-Limit nicht von anderen Anfragen aufbrauchen“, „dämpft Fluten von Anmeldungen“, „gibt auch der Entwickler-Anmeldung ein eigenes Limit“ |
| Anmeldung für alle sperren (stumme Verbindungen ohne Ticket) | Höchstens 64 Verbindungen dürfen auf ihr Hello warten, jede höchstens 5 Sekunden. Sind alle Plätze belegt, verdrängt eine neue Verbindung die, die am längsten wartet. Ein echter Client sendet sein Hello sofort, verdrängt werden also die stummen. Angemeldete Spieler sind nie betroffen. Grenze: Wer mehr als 64 Verbindungen in der Zeit öffnet, die ein ehrliches Hello unterwegs ist, verdrängt auch ehrliche Clients. Dagegen hilft erst das Gateway (Prompt Kapitel 4), das Tickets vor dem Shard prüft. | `shard`: „begrenzt die Zahl wartender Verbindungen und verdrängt dafür die älteste“, „lässt sich durch stumme Verbindungen nicht für neue Spieler sperren“; `integration`: „lässt ehrliche Spieler herein, während ein Angreifer alle Warteplätze besetzt hält“ |
| Shard zum Absturz bringen (kaputte WebSocket-Frames ohne Ticket) | Jede Verbindung bekommt ihren Fehler-Listener, bevor der Shard sie annimmt oder ablehnt. Ein kaputter Frame beendet nur diese Verbindung. Passiert trotzdem irgendwo ein unbehandelter Fehler, schreibt der Prozess eine Logzeile (`fatal`), trennt alle Spieler mit dem Grund „Shutdown“ und endet mit Code 1. Er läuft nie in unbekanntem Zustand weiter. Den Neustart übernimmt der Supervisor. | `integration`: „übersteht kaputte Frames auf einer Verbindung, die der Shard abgelehnt hat“, „übersteht kaputte Frames, wenn alle Warteplätze von stummen Verbindungen belegt sind“; `apps/game-server/test/main.test.ts`: „trennt bei einer unbehandelten Ausnahme alle Spieler, schreibt eine Zeile und endet mit Code 1“ |
| Außerhalb von Discord oder in einer fremden Party anmelden | Der API-Server prüft über die Discord-API (Bot-Token), dass die genannte Activity-Instanz existiert und der Spieler darin sitzt. In Produktion lässt sich das nicht abschalten. | `apps/api/test`: „lehnt ab, wenn es die Instanz nicht gibt“, „lehnt ab, wenn der Spieler nicht in der Instanz sitzt“ |
| Mehrfach-Login mit einem Konto | Ein Konto, eine Figur. Eine neue Anmeldung ersetzt die alte. | `shard`: „ersetzt die alte Verbindung“ |
| Daten über andere Spieler auslesen | Andere Clients bekommen nur eine Shard-interne ID, einen Spielnamen und das, was man einer Figur ansieht (Position, Blickrichtung, Status, Waffen-Slot, Uniform). Die Seite steht in keinem eigenen Datenfeld: Wer Polizist ist, zeigt nur das Uniform-Bit im Aussehen. Nie die Discord-ID, nie den Discord-Namen, nie Leben, Munition oder Heat. Welche Figuren ein Client überhaupt bekommt, entscheidet eine austauschbare Regel (in M1: alle, ab M3: Fog-of-War). | `shard`: „zeigt andere Spieler mit Namen, aber ohne Konto-ID“, „zeigt anderen die Seite nur am Aussehen, nie als Datenfeld in den Stammdaten“, „überträgt nur, was die Interest-Regel erlaubt“; `packages/protocol/test`: „überträgt in PlayerInfo nur ID und Namen, nie die Seite als Datenfeld“ |
| Server-Code oder Grenzwerte aus dem Client lesen (Dumper) | Server-Pakete dürfen nicht im Client landen: ESLint-Regel, Vite-Plugin und `pnpm check:bundle`. Source-Maps werden nicht ausgeliefert. | `tools/check-client-bundle.mjs` |

## Fehlalarme vermeiden

Ein ehrlicher Spieler mit schlechter Verbindung, schwachem Rechner oder einem Tab im Hintergrund darf
nicht wie ein Cheater behandelt werden. In einer Discord Activity gibt es nur WebSocket (TCP). Nach
einem verlorenen Paket hält TCP den ganzen Datenstrom an und liefert danach alles auf einmal. Deshalb:

- **Verspätete Eingaben sind kein Verstoß.** Sie verfallen nur (Test: „bestraft keinen ehrlichen
  Client nach einem Netzwerkhänger“).
- **Der Client regelt seinen Vorlauf.** Er hält 2 Ticks Vorlauf (bei unruhiger Verbindung bis 4) und
  regelt sein Tempo um höchstens 2 % nach. Meldet der Server dreimal in Folge einen Vorlauf unter 0
  oder über 6, stellt der Client seine Tick-Uhr sofort neu. Unter 0 käme jede Eingabe zu spät, über 8
  nimmt der Server keine an. Vorgestellt wird dabei nur bis zum kleinsten Vorlauf von 2 Ticks, den
  Rest regelt das Tempo: Nach einer kurzen Latenzspitze landet der Client so nicht über 8. Gezählt
  werden nur Meldungen, bei denen wirklich neue Eingaben angekommen sind: Sinkt der Vorlauf nur, weil
  gerade nichts ankommt, sind die Eingaben schon unterwegs. Ist seit mehr als 5 Ticks keine neue
  Eingabe angekommen (Tab im Hintergrund), fließt die Meldung auch nicht in die Feinregelung ein.
- **Lange Frames kosten keine Tick-Zeit.** Vergeht in einem Frame mehr Zeit, als simuliert wird
  (mehr als 5 Ticks), überspringt der Client die übrigen Tick-Nummern. Seine Tick-Uhr fällt nicht
  zurück.
- **Der Client schweigt nie mit einem unbestätigten Snapshot.** Bleiben Snapshots länger als 500 ms
  aus, erzeugt er keine Eingaben mehr, aber erst, wenn er alles Empfangene bestätigt hat. Sonst
  warteten nach einer Pause beide Seiten aufeinander (der Server pausiert ohne Bestätigungen).
- **Schonfrist für zu frühe Eingaben (90 Ticks).** Zu frühe Eingaben verfallen immer, zählen aber in
  drei Fällen nicht als Verstoß: direkt nach der Anmeldung (die Tick-Uhr des Clients ist da nur
  geschätzt), nachdem der Server dem Client selbst einen Vorlauf von 0 oder weniger gemeldet hat (der
  Client stellt daraufhin seine Uhr vor, während ältere Eingaben noch unterwegs sind), und nachdem
  der Server selbst mindestens 2 Ticks im Rückstand war. Die Schonfrist bringt keine Bewegung: Was zu
  früh kommt, wird nie simuliert. Wer sie ausnutzt, entgeht nur den Punkten, und das Zeitbudget pro
  Verbindung gilt weiter.
- **Steht der Server, sind die Clients nicht schuld.** Nach einem Stillstand des Prozesses (Garbage
  Collection, überlasteter Host) misst der Shard zu frühe Eingaben an der Uhr und nicht am stehen
  gebliebenen Tick-Zähler. Die Tick-Schleife holt einen Tick pro Runde der Ereignisschleife nach und
  liest dazwischen die wartenden Eingaben.
- **Hohe Latenz ist kein Hänger.** Die Snapshot-Pause greift, wenn 15 Ticks lang keine neuere
  Bestätigung kommt, nicht schon bei einem alten bestätigten Tick. Erst ab 45 unbestätigten Ticks
  (1,5 Sekunden) bremst der Server auch bei laufenden Bestätigungen. Auch bei 800 ms Umlaufzeit kommt
  jeder Snapshot an.
- Verstöße bauen sich mit der Zeit ab (Test: „baut Verstoß-Punkte mit der Zeit wieder ab“).

Der Langzeit-Test `apps/game-server/test/loopback.test.ts` spielt das alles im Zeitraffer durch,
jeweils über Minuten: 100 ms und 300 ms Umlaufzeit, 600 und 800 ms Umlaufzeit, ein Hänger von zwei
Sekunden, Aussetzer von 150 bis 640 ms alle 1,5 bis 20 Sekunden (in beiden Richtungen und nur zum
Server), ein Latenzsprung von 150 ms, 15 kurze Latenzspitzen von 130 bis 150 ms, eine um 1 bis 3 %
abweichende Client-Uhr, 10 und 5 FPS, einzelne Frames von 250 bis 300 ms, ein stehender Haupt-Thread,
ein Tab, der 3 Sekunden, 30 Sekunden oder zwei Minuten im Hintergrund liegt, eine Lücke von bis zu
3 Sekunden zwischen zwei Frames und ein Hello, das bis zu 3 Sekunden verspätet ankommt. In keinem Fall
wird der ehrliche Client getrennt oder als Verstoß gezählt. Nach den Latenzspitzen und dem Tab im
Hintergrund kommt auch keine einzige Eingabe zu früh an, also auch keine innerhalb der Schonfrist. Zwei
Tests in `integration` halten dazu den echten Server-Prozess an („Server im Rückstand“).

Bekannte Grenze: Liegt ein Tab länger als fünf Minuten im Hintergrund, weckt Chrome seine Zeitgeber
nur noch einmal pro Minute. Dann greifen die Fristen des Servers (5 Sekunden ohne Bestätigung,
10 Sekunden ohne Eingabe), und die Verbindung wird getrennt.

## Telemetrie

Der Shard schreibt jedes relevante Ereignis als JSON-Zeile: `join`, `leave`, `kick`, `violation`
(mit Art und Punktestand), `auth_failed`, `audit_fail`, `tick_slow`, `tick_skip`. In M7 kommt eine
zweite Senke dazu, die dieselben Ereignisse nach ClickHouse schreibt. Eine verdrängte wartende
Verbindung erscheint als `kick` mit dem Detail `pending_evicted`. Endet der Prozess wegen eines
unbehandelten Fehlers, schreibt er vorher eine Zeile vom Typ `fatal` (Art, Meldung, Stack, Tick).

`audit_fail` ist ein Stolperdraht: Der Server prüft nach jedem Simulationsschritt, ob die Bewegung
physikalisch möglich war. Schlägt das an, liegt ein Fehler im Server vor, kein Cheat. Die Figur bleibt
dann stehen.

## Was M1 noch nicht kann

- **ESP, Radar, Wallhack:** In M1 bekommt jeder Client alle Spieler. Fog-of-War kommt in M3.
- **Aimbot, Triggerbot, No Recoil:** Es gibt noch keine Waffen (M2) und keine Verhaltensanalyse (M7).
- **Ban-System, Reports, Replays:** M7. In M1 gibt es nur die sofortige Trennung der Verbindung. Wer
  getrennt wurde, kann sich sofort neu anmelden.
- **Geld- und Item-Exploits:** Es gibt noch keine Economy (M4).
- **Speedhack-Erkennung über die Rate:** Der Prompt (8.5) will flaggen, wer über 60 Sekunden mehr
  als 2 % zu viele Tick-Nummern liefert. Das kommt mit der Verhaltensanalyse (M7). In M1 fällt nur
  auf, wer mehr als 8 Ticks voraus ist.
- **Empfangsbeweis für Snapshots:** Bestätigungen lassen sich erraten (siehe Zeile „Event-Blocker“).
  Sobald etwas davon abhängt, dass ein Client Server-Nachrichten wirklich gelesen hat, braucht die
  Bestätigung einen Wert, den nur der Snapshot kennt.
- **Verbindungsfluten:** Der Shard begrenzt wartende Verbindungen, aber nicht die Zahl neuer
  Verbindungen pro Sekunde. Das gehört ins Gateway vor dem Shard (Prompt Kapitel 4).
- **Anmelde-Limit pro Spieler:** Hinter Discords Proxy sieht der API-Server keine Adressen der
  Spieler. Gültig geformte Anmeldungen mit erfundenem Code teilen sich deshalb das Limit mit allen
  anderen. Abhilfe bringt erst die Prüfung der signierten Proxy-Header (nächster Punkt): Dann zählt
  das Limit pro signierter Discord-ID.
- **Zu frühe Eingaben nach langen Latenzspitzen:** Fällt die Laufzeit nach einer Spitze von mehreren
  Sekunden um mehr als rund 130 ms, kommen einige Eingaben zu früh an, bis die Rückmeldung den Client
  erreicht. Sie verfallen, in der Schonfrist ohne Verstoß, sonst mit wenigen Punkten (weit unter der
  Grenze zur Trennung).
- **Reconnect ohne Verlust:** Bei Verbindungsabbruch verschwindet die Figur sofort. Die Regel „Figur
  bleibt 60 Sekunden stehen und ist angreifbar“ kommt mit dem Kampf in M2.
- **Signierte Proxy-Anfragen:** Discords Proxy kann Anfragen signieren (`X-Signature-Ed25519`). Die
  Prüfung ist noch nicht eingebaut, weil sich nur mit einer echten Discord-Anwendung klären lässt, ob
  die Header auch beim WebSocket-Aufbau ankommen und was genau signiert wird.
- **Determinismus in Firefox und WebKit:** `pnpm determinism` vergleicht Node mit allen installierten
  Browsern. Bisher lief es nur gegen Chromium (gleiche JavaScript-Engine wie Node).
- **Echtes Discord:** Der Discord-Login und die Instanzprüfung sind nur mit nachgebautem Discord
  getestet (`apps/api/test` und Phase 2 von `pnpm smoke`, siehe [`M1.md`](M1.md)), nicht mit einer
  echten Anwendung im Discord-Client.

## Grenzwerte

Alle Schwellen stehen in `apps/game-server/src/limits.ts`. Diese Datei liegt nur im Server.
