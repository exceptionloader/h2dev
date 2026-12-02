# Anti-Cheat: Stand nach M2

Dieses Dokument beschreibt, was der Code nach Meilenstein M2 tatsächlich leistet und womit es getestet
ist. Das Gesamtkonzept (Fog-of-War, Treffer, Economy, Verhaltensanalyse) steht in Kapitel 8 von
`GAME_DEV_PROMPT.md`. Fog-of-War, Economy und Verhaltensanalyse kommen in M3 bis M7.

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

Die Testnamen stehen in Anführungszeichen (lange Namen sind gekürzt). Kurznamen meinen Dateien in
`apps/game-server/test/`: `shard` = `shard.test.ts`, `integration` = `integration.test.ts`,
`loopback` = `loopback.test.ts`, `world` = `world.test.ts`, `reconnect` = `reconnect.test.ts`,
`lifecycle` = `lifecycle.test.ts`, `wanted` = `wanted.test.ts`, `combat` = `combat.test.ts`,
`combat-acceptance` = `combat-acceptance.test.ts`, `combat-loopback` = `combat-loopback.test.ts`
(echter Client über eine Leitung mit Laufzeit und Schwankung), `combat-load` = `combat-load.test.ts`,
`arrest` = `arrest.test.ts`, `m2-acceptance` = `m2-acceptance.test.ts` (echte WebSockets mit echten
Clients).

### Grundlagen (seit M1)

| Cheat | Was passiert | Test |
|---|---|---|
| Teleport, Position setzen | Nicht möglich: Es gibt keine solche Nachricht. Erfundene Nachrichtentypen führen sofort zur Trennung. | `packages/protocol/test`: „lehnt unbekannte Nachrichtentypen ab“; `shard`: „trennt bei jeder kaputten oder erfundenen Nachricht“ |
| Noclip (durch Wände laufen) | Nicht möglich: Kollision rechnet der Server. Jede Bewegung wird am Ende geprüft, eine Figur kann einen Tick nie in Geometrie beenden. | `packages/sim/test`: „läuft nicht durch Wände“, „gerät auch mit vielen Figuren über lange Zeit nie in Geometrie“ |
| Fly, in der Luft stehen | Schwerkraft rechnet der Server. Hält ein Client seine Pakete zurück, rechnet der Server die Figur trotzdem jeden Tick weiter. Sie fällt und bleibt angreifbar. | `shard`: „lässt niemanden in der Luft stehen“, „wiederholt bei fehlenden Eingaben kurz die letzte“ |
| Speedhack (Client-Uhr läuft schneller) | Wirkungslos: Eine Eingabe wird erst in ihrem Tick simuliert, egal wann sie ankommt. Wer seiner Zeit mehr als 8 Ticks voraus ist, dessen Eingaben verfallen. Ein Client, der die Rückmeldung des Servers ignoriert, sammelt damit Verstöße und wird getrennt: bei doppelter Geschwindigkeit nach rund 2 Sekunden, bei 5 % nach rund 8 Sekunden (direkt nach der Anmeldung bis zu 3 Sekunden später, siehe Schonfrist). Der unveränderte Client mit verstellter Uhr regelt sich über die Rückmeldung selbst nach: Bis etwa 10 % sendet er am Ende nicht mehr Eingaben als ein ehrlicher Client, gewinnt nichts, wird nicht als Verstoß gezählt und nicht getrennt. Ab etwa 50 % wird auch er getrennt, bei doppelter Geschwindigkeit bewegt sich seine Figur gar nicht mehr. Eine Auswertung der Eingaberate über 60 Sekunden (Prompt 8.5) gibt es noch nicht. | `shard`: „macht Speedhacks wirkungslos“, „erkennt und trennt einen Client, dessen Uhr schneller läuft“, „trennt auch einen Client, dessen Uhr vom ersten Tick an zu schnell läuft“, „trennt auch bei nur 5 % zu schneller Uhr“; `integration`: „bewegt einen Speedhack-Client nicht schneller“; `loopback`: „bringt mit 5 % und 10 % schnellerer Uhr keinen Meter mehr Weg auf dem Server“, „bewegt die Figur bei doppelt so schneller Uhr gar nicht mehr“ |
| Lag-Switch (Pakete sammeln, dann auf einmal senden) | Wirkungslos: Zurückgehaltene Eingaben gelten für vergangene Ticks und verfallen. Es wird nichts nachgeholt. | `shard`: „macht den Lag-Switch wirkungslos“, „simuliert jede Eingabe genau in ihrem Tick“ |
| Schneller diagonal, Dauerhüpfen, Sprint rückwärts oder seitwärts | Bewegungsregeln liegen in der Server-Simulation. Sprinten geht nur, wenn „vorwärts“ überwiegt (höchstens 45° neben der Blickrichtung). | `packages/sim/test`: „ist diagonal nicht schneller“, „springt etwa einen Meter hoch und nur bei neuem Tastendruck“, „sprintet nur vorwärts“, „bleibt beim Sprinten immer höchstens 45° neben der Blickrichtung“ |
| Kaputte Nachrichten, unbekannte Felder oder Bits | Strikte Validierung, jeder Formatfehler trennt die Verbindung. Der Decoder wirft bei beliebigen Bytes nur kontrollierte Fehler (Fuzzing). | `packages/protocol/test` (Fuzzing), `shard`, `integration` |
| Menü-Cheats, die Server-Events auslösen (Ham-Mafia-Typ: „gib Geld“, „spawn Waffe“) | Es gibt kein Event-System, das der Client frei aufrufen kann. Aktionen stammen aus einer festen Liste (in M2 nur „Respawn“) und sind Wünsche, die genau ein System gegen seinen Zustandsautomaten prüft. Eine Aktion im falschen Zustand bekommt einen Fehlercode (`InvalidState`, `TooEarly`) und eine Telemetrie-Zeile `action_rejected`, ist aber kein Verstoß. Unbekannte Aktionen, Text-Frames und JSON-Befehle trennen die Verbindung. | `shard`: „trennt bei Text-Frames“, „trennt bei einer unbekannten Aktion“, „ändert durch eine Aktion nichts am Zustand der Figur“, „beantwortet eine gültige Aktion mit einem ActionResult und trennt nicht“; `lifecycle`: „lehnt Respawn vor Ablauf der Wartezeit ab und lässt danach sofort einsteigen“; `integration`: „trennt bei Text-Frames und bei übergroßen Nachrichten“, „beantwortet jede Aktion mit einem ActionResult“ |
| Wiederholte oder alte Nachrichten (Replay) | Tick-Nummern müssen streng aufsteigen. Wiederholungen werden verworfen und gezählt. | `shard`: „verwirft wiederholte Tick-Nummern“ |
| Flooding | Zeitbudget pro Verbindung. Aktionen haben zusätzlich ein eigenes, kleines Budget: 10 am Stück, danach 5 pro Sekunde. Was darüber liegt, wird verworfen und als Verstoß gezählt. Die größte Client-Nachricht hat 966 Bytes (Vorgabe: höchstens 1.000). Alles Größere lehnt schon der Transport ab. | `shard`: „begrenzt die Nachrichtenrate (Flooding)“, „zählt Aktionen gegen das Zeitbudget: Eine Flut wird verworfen und führt zur Trennung“; `world`: „beantwortet höchstens 10 Aktionen am Stück und danach 5 pro Sekunde“, „trennt bei einer Flut von Aktionen, auch wenn das gemeinsame Budget noch reicht“; `integration`: „lässt das größte echte Ticket durch den Transport und schneidet bei 966 Bytes ab“ |
| Event-Blocker (Server-Nachrichten unterdrücken) | Bestätigungen stecken in den Eingabe-Frames. Kommt 15 Ticks lang keine neuere Bestätigung, gibt es keine neuen Snapshots mehr, nach 5 Sekunden wird getrennt. Liegen mehr als 45 Ticks unbestätigt, pausiert der Server auch, wenn noch Bestätigungen eintreffen (Leitung, die langsamer abfließt, als er sendet). Mehr leistet das nicht: Eine Bestätigung ist ein Lebenszeichen, kein Beweis, dass der Client den Snapshot gelesen hat. Ein Client kann sie nach der Uhr erraten und fällt damit nicht auf. Als Verstoß zählt nur eine Bestätigung für einen Tick, den der Server noch gar nicht gesendet hat. In M1 hängt nichts davon ab, dass ein Client Server-Nachrichten wirklich sieht. | `shard`: „stoppt Snapshots ohne Bestätigungen“, „wertet Bestätigungen für nie gesendete Snapshots als Verstoß“, „wertet nur Bestätigungen für künftige Ticks als Verstoß“, „bremst eine Leitung, die langsamer abfließt, als der Server sendet“ |
| Fremde Identität annehmen | Die Identität kommt nur aus einem Ticket, das unser API-Server nach dem Discord-Login signiert. Die User-ID fragt der Server selbst bei Discord ab. Tickets gelten 30 Sekunden und genau einmal. In Produktion nimmt der Game-Server selbst nur Tickets mit Discord-Konto-ID und geprüfter Activity-Instanz an: Tickets des Entwickler-Logins (`dev:...`) und Tickets ohne Instanz lehnt er ab, auch wenn ein falsch konfigurierter API-Server sie mit dem richtigen Geheimnis signiert hat. | `packages/session/test`; `shard`: „lehnt gefälschte, abgelaufene und fremd signierte Tickets ab“, „lehnt ein Ticket ab, das älter als 30 Sekunden ist“, „lässt jedes Ticket nur einmal zu“, „nimmt in Produktion nur Discord-Tickets mit geprüfter Instanz an“; `integration`: „nimmt mit requireDiscordTickets keine Tickets der Entwickler-Anmeldung an“; `apps/api/test`: „nimmt die Identität nur von Discord“ |
| Produktionsschutz abschalten (`NODE_ENV` fehlt oder ist falsch geschrieben) | Gebaute Server sind immer Produktionsserver: Der Build setzt `NODE_ENV` fest auf `production`. Im Entwicklungsmodus wird `NODE_ENV` ohne Rücksicht auf Groß- und Kleinschreibung gelesen, unbekannte Werte („prod“) brechen den Start ab. | `apps/api/test`: „liest NODE_ENV unabhängig von Schreibweise und lehnt unbekannte Werte ab“, „lässt sich mit NODE_ENV=production gar nicht erst bauen“; `apps/game-server/test/config.test.ts`: „liest NODE_ENV unabhängig von Schreibweise und lehnt unbekannte Werte ab“ |
| Anmeldung für alle sperren (Anfragen an den API-Server fluten) | Jede Art von Anfrage hat ein eigenes Limit (600 pro Minute und Adresse): Anmeldungen, unbekannte Pfade. Health zählt nicht, Anmeldungen zählen erst mit gültigem Inhalt. Hinter Discords Proxy haben alle Spieler dieselbe Adresse: Mit billigen Anfragen lässt sich das Anmelde-Limit so nicht aufbrauchen. Grenze: Gültig geformte Anmeldungen mit erfundenem Code teilen sich das Limit weiter mit ehrlichen (siehe „Noch nicht abgedeckt“). | `apps/api/test`: „lässt sich das Anmelde-Limit nicht von anderen Anfragen aufbrauchen“, „dämpft Fluten von Anmeldungen“, „gibt auch der Entwickler-Anmeldung ein eigenes Limit“ |
| Anmeldung für alle sperren (stumme Verbindungen ohne Ticket) | Höchstens 64 Verbindungen dürfen auf ihr Hello warten, jede höchstens 5 Sekunden. Sind alle Plätze belegt, verdrängt eine neue Verbindung die, die am längsten wartet. Ein echter Client sendet sein Hello sofort, verdrängt werden also die stummen. Angemeldete Spieler sind nie betroffen. Grenze: Wer mehr als 64 Verbindungen in der Zeit öffnet, die ein ehrliches Hello unterwegs ist, verdrängt auch ehrliche Clients. Dagegen hilft erst das Gateway (Prompt Kapitel 4), das Tickets vor dem Shard prüft. | `shard`: „begrenzt die Zahl wartender Verbindungen und verdrängt dafür die älteste“, „lässt sich durch stumme Verbindungen nicht für neue Spieler sperren“; `integration`: „lässt ehrliche Spieler herein, während ein Angreifer alle Warteplätze besetzt hält“ |
| Shard zum Absturz bringen (kaputte WebSocket-Frames ohne Ticket) | Jede Verbindung bekommt ihren Fehler-Listener, bevor der Shard sie annimmt oder ablehnt. Ein kaputter Frame beendet nur diese Verbindung. Passiert trotzdem irgendwo ein unbehandelter Fehler, schreibt der Prozess eine Logzeile (`fatal`), trennt alle Spieler mit dem Grund „Shutdown“ und endet mit Code 1. Er läuft nie in unbekanntem Zustand weiter. Den Neustart übernimmt der Supervisor. | `integration`: „übersteht kaputte Frames auf einer Verbindung, die der Shard abgelehnt hat“, „übersteht kaputte Frames, wenn alle Warteplätze von stummen Verbindungen belegt sind“; `apps/game-server/test/main.test.ts`: „trennt bei einer unbehandelten Ausnahme alle Spieler, schreibt eine Zeile und endet mit Code 1“ |
| Außerhalb von Discord oder in einer fremden Party anmelden | Der API-Server prüft über die Discord-API (Bot-Token), dass die genannte Activity-Instanz existiert und der Spieler darin sitzt. In Produktion lässt sich das nicht abschalten. | `apps/api/test`: „lehnt ab, wenn es die Instanz nicht gibt“, „lehnt ab, wenn der Spieler nicht in der Instanz sitzt“ |
| Mehrfach-Login mit einem Konto | Ein Konto, eine Figur. Eine zweite Anmeldung trennt die alte Verbindung (`Replaced`) und übernimmt dieselbe Figur mit Leben, Status, Heat und Munition. Es entsteht nie eine zweite Figur, und die Seite bleibt die aus dem ersten Ticket. | `shard`: „ersetzt die alte Verbindung“; `reconnect`: „ersetzt bei einer zweiten Anmeldung die offene Verbindung und übernimmt die Figur“, „wechselt durch eine Neuanmeldung mit einem Ticket der anderen Seite nicht die Seite“; `integration`: „übergibt die Figur auch einer zweiten Anmeldung bei noch offener Verbindung“ |
| Daten über andere Spieler auslesen | Andere Clients bekommen nur eine Shard-interne ID, einen Spielnamen und das, was man einer Figur ansieht (Position, Blickrichtung, Status, Waffen-Slot, Uniform). Die Seite steht in keinem eigenen Datenfeld: Wer Polizist ist, zeigt nur das Uniform-Bit im Aussehen. Nie die Discord-ID, nie den Discord-Namen, nie Leben, Munition, Feuerstoß-Zähler oder Heat. Ereignisse verraten nicht mehr als der Snapshot: `Shot` geht nur an Zeugen des Schützen, `HitConfirm` nur an den Schützen, `Damage` nur an den Getroffenen und nennt nur die Richtung, nie die Position des Schützen. Welche Figuren ein Client überhaupt bekommt, entscheidet eine austauschbare Regel (in M2: alle, ab M3: Fog-of-War). | `shard`: „zeigt andere Spieler mit Namen, aber ohne Konto-ID“, „zeigt anderen die Seite nur am Aussehen, nie als Datenfeld in den Stammdaten“, „überträgt nur, was die Interest-Regel erlaubt“; `packages/protocol/test`: „überträgt in PlayerInfo nur ID und Namen, nie die Seite als Datenfeld“; `combat`: „schickt Shot an Schützen und Zeugen, HitConfirm nur dem Schützen, Damage nur dem Opfer“; `wanted`: „beginnt bei 0 und steht nur im eigenen Snapshot“; `world`: „gibt Ereignisse an Zeugen nur, wem die Figur auch im Snapshot übertragen wird“ |
| Server-Code oder Grenzwerte aus dem Client lesen (Dumper) | Server-Pakete dürfen nicht im Client landen: ESLint-Regel, Vite-Plugin und `pnpm check:bundle`. Source-Maps werden nicht ausgeliefert. | `tools/check-client-bundle.mjs` |

### Kampf und Verhaftung (M2)

Der Client sendet für den Kampf nur Tasten (Feuer, Zielen, Nachladen, Interagieren, Ergeben),
Blickrichtung, gewählten Slot, ein Ziel für „interagieren“, seine Bestätigung und wie weit er
andere gerade verzögert darstellt. Ob ein Schuss fällt, wohin er geht, was er trifft und was er
bewirkt, rechnet nur der Server (Prompt 8.3, M2.md 3.4 und 3.5).

| Cheat | Was passiert | Test |
|---|---|---|
| Rapid Fire, Makro für Dauerfeuer | Feuerrate, Abklingzeit und das Ziehen der Waffe (12 Ticks nach einem Wechsel) zählt nur der Server. Halbautomatische Waffen brauchen einen neuen Tastendruck: Ein gehaltener Abzug schießt einmal. Ein Wechsel hin und zurück verkürzt weder die Abklingzeit noch den Rückstoß. | `combat`: „schießt nie schneller als die Waffe (Rapid-Fire-Makro, Dauerfeuer)“, „setzt den Rückstoß durch einen Slot-Wechsel nie schneller zurück als durch Warten“; `shard`: „schickt bei gehaltenem Abzug der Pistole genau einen Schuss an Schützen und Zeugen“ |
| Unendlich Munition, Nachladen überspringen | Magazin, Reserve und Nachladezeit zählt nur der Server. Ohne Patronen fällt kein Schuss. Ein provozierter Rauswurf mit Neuanmeldung füllt nichts auf. | `combat`: „zählt Magazin und Reserve nur auf dem Server und lädt in der Zeit der Waffe nach“, „schießt mit leerem Magazin und leerer Reserve nicht“, „bricht das Nachladen beim Slot-Wechsel ab und braucht Zeit zum Ziehen der Waffe“, „füllt das Magazin nicht durch einen provozierten Rauswurf mit Neuanmeldung auf“ |
| Abklingzeit, Feuerstoß oder Nachladen per Rauswurf zurücksetzen (ein Byte Müll, dann mit vorab geholtem Ticket sofort neu anmelden) | Nach einem Rauswurf wegen Verstoß merkt sich der Server zum Konto nicht nur die Munition, sondern den ganzen Stand der Waffe: Slot, Abklingzeit, Nachladen, Feuerstoß und letzten Schuss, als absolute Ticks. Die neue Figur setzt genau dort fort. Das Gewehr schießt weiter nur alle 36 Ticks (vorher mit Rauswurf alle 15), die Pistole nie schneller als alle 5, und ihr Feuerstoß (Rückstoß, Streuung) zählt weiter, statt bei jedem Schuss bei 0 zu beginnen. Ein laufendes Nachladen endet, wann es ohne Rauswurf geendet hätte. Wer mit einem Ticket der anderen Seite zurückkommt, behält nur die Abklingzeit. | `combat`: „verkürzt die Abklingzeit des Gewehrs nicht durch einen provozierten Rauswurf mit Neuanmeldung“, „setzt den Feuerstoß der Pistole nicht durch Rauswurf und Neuanmeldung zurück“, „lässt ein laufendes Nachladen über Rauswurf und Neuanmeldung weiterlaufen, statt es zu überspringen“ |
| Fremde Waffe wählen | Nur Slots der eigenen Ladung werden übernommen. Andere sehen die Waffe, die der Server führt. | `combat`: „übernimmt keinen Slot außerhalb der Ladung“; `shard`: „zeigt anderen Blickwinkel, Bodenkontakt, Status und Aussehen, aber keinen Slot außerhalb der Ladung“ |
| Silent Aim, Treffer behaupten | Es gibt keine Nachricht für Treffer. Der Zielpunkt kommt aus der Kamera, die der Server selbst rechnet, der Schuss geht von der Mündung der Server-Figur. | `combat`: „trifft die Zone, auf die das Fadenkreuz der Server-Kamera zeigt“, „schreibt pro Schuss einen gültigen Datensatz für die Anti-Cheat-Auswertung“ |
| Schuss durch Wände (Magic Bullet, Wallbang) | Jeder Strahl wird gegen die Geometrie geprüft, das erste Hindernis gewinnt. | `combat`: „lässt keinen Schuss durch eine Wand“ |
| Mündung in der Wand, über die Schulter aus voller Deckung | Liegt zwischen Brust und Mündung Geometrie, trifft der Schuss diese Wand. Figuren zwischen Kamera und eigener Figur zählen nicht. | `combat`: „lässt keinen Schuss aus einer Mündung, die in der Wand steckt“, „lässt keine Mündung über eine dünne Deckung greifen (Wand zwischen Brust und Mündung)“, „lässt Figuren zwischen Kamera und eigener Figur den Schuss nicht ablenken“ |
| Backtracking, Fake-Lag | Sicht-Tick = bestätigter Snapshot − 3 Ticks. Der gemeldete Wert gilt bis 1 Tick daneben. Was weiter abweicht, wird auf diese Grenze geklemmt. Gezählt wird als Signal nur die Richtung „älter“ (`viewTickBacktracks`, kein Einzel-Flag), zu neue Werte getrennt (`viewTickAhead`). Nie mehr als 12 Ticks (400 ms) zurück: Wer mehr Latenz hat oder vortäuscht, muss vorhalten. | `combat-acceptance`: „gibt einem Backtracking-Client höchstens 1 Tick mehr als den Server-Wert und zählt die Abweichung“, „deckelt vorgetäuschte Latenz bei 12 Ticks“, „trifft bei 400 ms RTT nicht mehr: höchstens 12 Ticks zurück, wer mehr Latenz hat, hält vor“; `m2-acceptance`: „spult bei 200 ms und 400 ms Verzögerung je Richtung nie weiter als 12 Ticks zurück und trifft nicht mehr“ |
| Backtracking pro Schuss (ehrlich bestätigen, nur im Frame des Schusses einen älteren Snapshot) | Für die Simulation gilt die höchste Bestätigung der Verbindung, nie die rohe Angabe eines Frames: Bestätigungen laufen nicht zurück. Der Sicht-Tick bleibt bei höchster Bestätigung − 3. Jede zurückfallende Bestätigung wird gezählt (`ackRegressions`, kein Verstoß, Signal für M7). Gezählt wird gegen die höchste Bestätigung, die die Verbindung selbst geschickt hat, beginnend bei 0: Die ersten Frames nach einem Reconnect zählen nicht. Jeder Schuss-Datensatz nennt die Bestätigung, mit der gerechnet wurde, die vom Server gemessene Umlaufzeit und den Zählerstand. Vorher wählte ein Cheat mit 0 ms gemessener Latenz für jeden Schuss frei eine bis zu 12 Ticks alte Position, ohne Spur. | `combat-acceptance`: „lässt keinen Client pro Schuss eine ältere Bestätigung wählen: Der Sicht-Tick bleibt bei der höchsten Bestätigung − 3“; `reconnect`: „zählt jede Bestätigung, die hinter eine frühere derselben Verbindung zurückfällt, ohne Verstoß und ohne Trennung“, „zählt bei einem ehrlichen Client keine rückwärts laufende Bestätigung, auch nicht nach Reconnect und zweiter Anmeldung“ |
| No Recoil (Kick nicht anzeigen) | Der Rückstoß ist Teil des Schusses auf dem Server. Ein Client, der den Kick nicht anzeigt, schießt genauso. Ausgleich über Eingaben (Makro) lässt sich nicht verhindern: Jeder Schuss-Datensatz enthält dafür die 8 Blickwinkel davor, ausgewertet ab M7. | `combat-acceptance`: „ergibt mit und ohne angezeigten Kick dieselbe Trefferverteilung (2.000 Schüsse)“; `m2-acceptance`: „trifft mit und ohne angezeigten Kick gleich: Wirkung hängt nur an den Eingaben“ |
| No Spread (Streuung vorausberechnen) | Die Streuung würfelt der Server mit kryptografischem Zufall. Der Client kennt weder Startwert noch Zähler. Öffentlich ist nur die Größe des Kegels (für das Fadenkreuz). | `combat`: „würfelt die Streuung mit dem Server-Zufall: gleicher Zufall, gleiche Einschläge“; `world`: „bleibt in [0, 1) und int in [0, max), auch kryptografisch“ |
| Schaden an der eigenen Seite | Keine Wirkung auf die eigene Seite, auch nicht unter Räubern (heiße Beute gibt es erst in M4). | `combat`: „macht keinen Schaden an der eigenen Seite“, „erlaubt nur die Wirkungen aus Kapitel 6“ |
| Polizei schießt auf Unverdächtige | Polizei wirkt nur ab Heat 1, tödlich erst ab Heat 3 oder gegen jemanden, der in den letzten 30 Sekunden geschossen hat. Darunter wirkt nur der Taser. Ein Schuss ohne mögliche Wirkung fliegt durch die Figur. | `combat`: „lässt die Polizei bei Heat 0 mit keiner Waffe wirken“, „lässt tödliche Polizeischüsse bei Heat 1 und 2 nur wirken, wenn das Ziel geschossen hat“, „betäubt mit dem Taser ab Heat 1 ohne Schaden, auf höchstens 8 m“ |
| Schaden an Geschützten, Ergebenen, Gefesselten, Toten | lifecycle lehnt den Schaden ab. Der Spawn-Schutz endet beim ersten eigenen Schuss. | `lifecycle`: „schützt Ergebene, Gefesselte und Inhaftierte, nicht aber Betäubte“, „lässt eine geschützte Figur keinen Schaden nehmen, bis sie selbst schießt“; `combat`: „verletzt Ergebene, Gefesselte und Tote nicht und betäubt sie nicht“, „beendet den Spawn-Schutz beim Schießen, Geschützte nehmen keinen Schaden“ |
| Ergebenen als Kugelschild benutzen | Ergebene und Gefesselte haben keine Trefferzonen: Kugeln fliegen durch („blockiert niemanden“, Prompt Kapitel 6). | `combat`: „lässt einen Ergebenen nicht als Kugelschild für seine Crew dienen“ |
| Räuber mit Heat 0 als Kugelschild für einen Gesuchten (auch genau in ihm stehend oder direkt vor der Kamera des Polizisten) | Ein Polizeischuss fliegt durch jeden Räuber, dem er nach den Einsatzregeln nichts tun darf: Taser und tödliche Waffen bei Heat 0, tödliche Waffen auch unter Heat 3, solange der Räuber nicht geschossen hat. Dasselbe gilt für den Zielstrahl der Kamera, sonst bliebe der Zielpunkt auf dem Schild liegen und die Kugel flöge am Gesuchten vorbei. Figuren der eigenen Seite fangen Kugeln weiter ab. Maßgeblich ist der Stand zu Beginn des Ticks, nicht die Reihenfolge der Spieler. Folge: Die Schussbahn zeigt dem Polizisten, dass eine Figur Heat 0 hat. Das verriet vorher schon die ausbleibende Treffer-Bestätigung (siehe „Was M2 noch nicht kann“). | `combat`: „lässt einen Heat-0-Räuber nicht als Kugelschild für einen Gesuchten dienen (Pistole und Taser, auch überlappend und unabhängig von der Beitrittsreihenfolge)“, „lässt keinen Heat-0-Räuber direkt vor der Kamera des Polizisten jeden Schuss abfangen“, „lässt die Pistole der Polizei auch durch einen Räuber mit Heat 2 fliegen, der nicht geschossen hat (der Taser wirkt auf ihn und bleibt hängen)“, „lässt einen Kollegen weiter Polizeikugeln abfangen …“, „behandelt einen Räuber, der im selben Tick zum ersten Mal schießt, für jede Reihenfolge der Spieler gleich“ |
| Schießen und Handeln ohne Handlungsfähigkeit | Tote, Betäubte, Ergebene, Gefesselte und Inhaftierte schießen nicht, laden nicht nach, legen keine Handschellen an und bewegen sich nicht (neutrale Eingabe, Schwerkraft läuft weiter). | `combat`: „lässt Tote, Betäubte, Ergebene und Gefesselte nicht schießen“; `arrest`: „kann betäubt selbst keine Handschellen anlegen“; `lifecycle`: „bewegt eine betäubte Figur nicht, auch wenn der Client weiter sprintet und springt“ |
| Handschellen aus der Ferne oder durch Wände | Reichweite (2 m), freie Sicht und Zustand des Ziels gelten in jedem Tick der 2 Sekunden. Jede Lücke beginnt von vorn. | `arrest`: „legt Handschellen bis 2 m an, auf 2,01 m und aus 3 m nicht“, „legt keine Handschellen durch eine Wand an“, „beginnt neu, wenn der Polizist sich entfernt“, „beginnt neu, wenn der Polizist loslässt“ |
| Handschellen als Räuber, an Handlungsfähigen, an unbekannten Zielen | Die Rolle kommt aus dem Ticket. Nur Betäubte und Ergebene der Crew, nur Ziele, die dem Polizisten übertragen wurden. Zwei Polizisten verhaften nur einmal. | `arrest`: „lässt Räuber keine Handschellen anlegen und Polizisten keine Polizisten fesseln“, „legt einem handlungsfähigen Räuber keine Handschellen an, auch nicht nach Ende der Betäubung“, „legt keine Handschellen an Ziele an, die dem Polizisten nicht übertragen werden“, „ignoriert Ziele, die es nicht gibt, und den Polizisten selbst“, „verhaftet nur einmal, wenn zwei Polizisten gleichzeitig Handschellen anlegen“ |
| Ergeben als Unverwundbarkeit mitten im Gefecht | Nur mit Heat ab 1, nur wenn ein lebender, verbundener Polizist in höchstens 30 m freie Sicht hat, nicht während Feuer gedrückt ist. Danach nicht abbrechbar und unbeweglich. | `arrest`: „lässt sich nicht nebenbei schießen“, „lehnt Ergeben bei Heat 0 ab, auch für Polizisten“, „lehnt Ergeben ab …“ (ohne Polizist, 31 m, Wand, toter, betäubter oder getrennter Polizist, nur ein Räuber sieht zu), „ist danach nicht abbrechbar, unbeweglich und unverwundbar“ |
| Polizei per Ergeben orten | Während der 2 Sekunden Halten sendet der Server nichts: Kurzes Antippen verrät nicht, ob ein Polizist zusieht. | `arrest`: „verrät beim Halten nicht, ob ein Polizist zusieht“ |
| Tod oder Zelle abkürzen | Respawn per Aktion erst nach 60 Sekunden, aus der Zelle gar nicht. Neu anmelden ist kein Respawn. | `lifecycle`: „lehnt Respawn vor Ablauf der Wartezeit ab und lässt danach sofort einsteigen“, „lässt aus der Zelle keinen Respawn per Aktion zu, sondern erst nach der Zellenzeit“, „verkürzt die Wartezeit nach dem Tod nicht“; `reconnect`: „übergibt auch eine tote Figur tot: Neu anmelden ist kein Respawn“ |
| Flucht per Disconnect oder provoziertem Rauswurf | Nach einem Abbruch bleibt die Figur 60 Sekunden still und angreifbar in der Welt und kann in der Zeit verhaftet werden. Wer zurückkommt, übernimmt sie mit Status, Heat und Munition. Ein Rauswurf wegen Verstoß nimmt die Figur sofort heraus, behält aber die Strafe: Tod, Zelle, Verletzung, Ort im Gefecht. Wer gesucht ist (Heat ab 1), gilt als verhaftet (Prompt Kapitel 9). Wer mit Handschellen geht, sitzt die Zelle seiner Verhaftung ab (20 Sekunden nach Ergeben, 45 nach Taser). | `reconnect`: „lässt die Figur nach einem Abbruch 60 Sekunden still und angreifbar in der Welt“, „nimmt eine Figur nach einem Rauswurf wegen Verstoß sofort aus der Welt“; `lifecycle`: „wertet den Rauswurf eines gesuchten Räubers als Verhaftung (Prompt Kapitel 9)“, „bringt Gefesselte und Betäubte in die Zelle statt an den Spawn“, „bringt eine Figur aus dem Gefecht an dieselbe Stelle zurück, nicht an den Spawn“, „heilt eine Verletzung auch ohne Gefecht nicht durch einen Rauswurf“; `wanted`: „behält Heat über einen Reconnect: Neu anmelden wäscht niemanden rein“; `arrest`: „sitzt eine nach Rauswurf wiederhergestellte Zellenstrafe in der Zelle ab“, „stellt nach einem Rauswurf in der Sekunde mit Handschellen die Zelle der Verhaftungsart wieder her: 20 Sekunden nach Ergeben, 45 nach Taser“; `m2-acceptance`: „behält Figur, Status, Heat und Munition, wenn die Verbindung binnen 60 s zurückkommt“ |
| Dem sicheren Tod per provoziertem Rauswurf entgehen (ein Byte Müll, bevor die tödliche Kugel fällt) | Ein Rauswurf nimmt die Figur sofort aus der Welt, die Kugel trifft nichts mehr. Für einen gesuchten Räuber im Gefecht (in den letzten 30 Sekunden getroffen worden oder selbst geschossen) dauert die Zelle danach mindestens so lange wie die Wartezeit nach dem Tod: 60 statt 45 Sekunden. Das gilt in jedem Status, in dem die Figur noch sterben kann: handlungsfähig, vom Taser betäubt (Betäubte nehmen Schaden, auf den Taser kann die Pistole folgen) und mitten im Ergeben. Ohne Gefecht bleibt es bei der Zelle der Verhaftung, der die Figur entgeht (45 Sekunden nach Taser). Der Rauswurf ist damit nie kürzer als Stehenbleiben. Ein Abbruch der Verbindung ohne Verstoß lässt die Figur ohnehin stehen. Offen für M4: ob die Polizei dafür die Abschuss-Prämie bekommt (siehe [`OFFEN.md`](OFFEN.md)). | `lifecycle`: „macht einen provozierten Rauswurf unter Beschuss nicht kürzer als den Tod“, „macht auch den Rauswurf eines Betäubten unter Beschuss nicht kürzer als den Tod“, „lässt einen getaserten Räuber dem Abschuss nicht per Rauswurf entgehen (über Eingaben)“; ehrliche Seite: „lässt einen ehrlichen Spieler nichts absitzen, dessen Verbindung betäubt unter Beschuss abbricht“ |
| Ereignisse eines Systems als Flut | Höchstens 32 Ereignisse pro Client und Tick, ältere zuerst. Fremde Schuss-Spuren stehen hinten an und verfallen zuerst, eigener Treffer, Schaden und Tod nie wegen fremder Spuren. | `world`: „sendet höchstens 32 Ereignisse pro Client und Tick, ältere zuerst, und zählt den Rest“, „begrenzt den Ereignis-Ausgang der Welt gegen ein System, das in einer Schleife sendet“ |
| Protokoll fluten (ein großes Gefecht anzetteln, in dem jeder Client Ereignisse verliert) | Für verworfene Ereignisse schreibt der Shard höchstens eine Telemetrie-Zeile `events_dropped` pro Tick (betroffene Clients, verworfene Ereignisse zusammen), nicht eine pro Client. Im Gefecht mit 80 Spielern war das vorher rund 80 Zeilen pro Tick. Pro Spieler zählt weiter `droppedEvents`. | `world`: „schreibt für verworfene Ereignisse eine Telemetrie-Zeile pro Tick für den ganzen Shard, nicht eine pro Client“; `combat-load`: „simuliert 80 Spieler, die alle gleichzeitig feuern …“ |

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
- **Ein abweichender Sicht-Tick ist kein Verstoß und kostet keinen Treffer.** Auf einer unruhigen
  Leitung stellt ein ehrlicher Client andere kurz mit weniger als 2 Ticks Verzögerung dar und meldet
  damit einen Sicht-Tick, der mehr als 1 Tick neuer ist als der Server-Wert (bei 0 bis 33 ms
  Schwankung in rund der Hälfte seiner Schüsse). Der Server klemmt den Wert auf 1 Tick neben dem
  Server-Wert, statt ihn durch den Server-Wert zu ersetzen: Vorher spulte er bis zu 1,5 Ticks zu
  weit zurück, und rund ein Viertel dieser Schüsse ging an einem Ziel vorbei, das der Spieler auf
  dem Bildschirm getroffen hatte. Als Signal für M7 zählt nur die Richtung „älter“
  (`viewTickBacktracks`). Zu neue Werte zählt `viewTickAhead` getrennt, sonst füllte ehrliche
  Schwankung das Signal. Im Schuss-Datensatz stehen beide Werte. Test `combat-loopback`: „trifft bei
  150 ms RTT und 0 bis 33 ms Schwankung ein quer laufendes Ziel, ohne Verstoß und ohne
  Backtracking-Signal“ (echter Client, sprintendes Ziel in 10 m: Trefferquote 97 bis 100 %, vorher
  80 bis 84 % bei 33 ms Schwankung).
- **Eine rückwärts laufende Bestätigung ist kein Verstoß.** Sie wird nur gezählt und für die
  Simulation durch die höchste Bestätigung der Verbindung ersetzt. Ein ehrlicher Client erzeugt sie
  nie, auch nicht nach einem Reconnect oder einer zweiten Anmeldung (Tests in `reconnect` und
  `combat-loopback`).
- **Eine Aktion im falschen Zustand ist kein Verstoß.** Ein Respawn-Klick eine Sekunde zu früh bekommt
  `TooEarly` und eine Telemetrie-Zeile, sonst nichts.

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

Der Shard schreibt jedes relevante Ereignis als JSON-Zeile: `join` (mit `resumed` bei einem
Reconnect), `disconnect` (Verbindung weg, Figur bleibt), `leave` (Figur verlässt die Welt), `kick`,
`violation` (mit Art und Punktestand), `auth_failed`, `audit_fail`, `tick_slow`, `tick_skip`, dazu
seit M2 `death`, `respawn` und `jail` (jeder serverseitige Teleport steht im Protokoll, Prompt 8.4),
`arrest` (jede Verhaftung, auch die durch den Server nach 15 Sekunden), `action_rejected` und
`events_dropped` (höchstens eine Zeile pro Tick für den ganzen Shard).

**Schuss-Datensätze (M2):** Jeder Schuss erzeugt einen Datensatz aus `packages/anticheat` (Tick,
Konto, Waffe, Feuerstoß-Zähler, Blickwinkel und die 8 davor, benutzter und gemeldeter Sicht-Tick,
die Bestätigung, mit der der Server gerechnet hat (`ackTick`), die von ihm gemessene Umlaufzeit
(`rttMs`), der Zähler rückwärts laufender Bestätigungen (`ackRegressions`), Trefferzone, Distanz,
Eingabegerät). Der Game-Server schreibt sie als JSON-Zeilen mit dem Typ
`heatrush-shot-v1`, gesammelt im Tick und geschrieben erst danach: nach stdout oder, mit
`SHOT_LOG=<Datei>`, in eine eigene Datei. Ausgewertet werden sie ab M7 (Rückstoß-Ausgleich,
Zielwinkel-Sprünge, Sicht-Tick-Abweichungen und das Alter der Bestätigung in Gefechten). In M7 kommt eine
zweite Senke dazu, die dieselben Ereignisse nach ClickHouse schreibt. Eine verdrängte wartende
Verbindung erscheint als `kick` mit dem Detail `pending_evicted`. Endet der Prozess wegen eines
unbehandelten Fehlers, schreibt er vorher eine Zeile vom Typ `fatal` (Art, Meldung, Stack, Tick).

`audit_fail` ist ein Stolperdraht: Der Server prüft nach jedem Simulationsschritt, ob die Bewegung
physikalisch möglich war. Schlägt das an, liegt ein Fehler im Server vor, kein Cheat. Die Figur bleibt
dann stehen.

## Was M2 noch nicht kann

- **ESP, Radar, Wallhack:** In M2 bekommt jeder Client alle Spieler. Fog-of-War kommt in M3. Damit
  ist in M2 auch jeder Zeuge jedes Schusses, und der „Wächter gegen unsichtbaren Schaden“
  (Prompt 8.4) hat noch nichts zu bewachen.
- **Aimbot, Triggerbot, Rückstoß-Ausgleich per Makro, Spinbot:** Nicht zu verhindern, nur zu
  erkennen. Die Schuss-Datensätze dafür werden seit M2 geschrieben, die Auswertung (Suspicion
  Score) kommt in M7. Zielwinkel-Sprünge, zu alt gemeldete Sicht-Ticks und rückwärts laufende
  Bestätigungen werden bisher nur gezählt und aufgezeichnet, nicht geflaggt.
- **Vorgetäuschte Latenz pro Schuss:** Bestätigungen laufen nicht mehr zurück, ein Cheat kann sie
  aber zurückhalten: gleichmäßig alt bestätigen und für einzelne Schüsse nach vorn springen, oder
  kurz vor einem Schuss nicht mehr weiterzählen. Er wählt damit weiter die Rückspulzeit, höchstens
  12 Ticks, und zahlt dafür mit sichtbarer Latenz: Im Schuss-Datensatz steht das Alter der
  Bestätigung (`tick − ackTick`) neben der gemessenen Umlaufzeit (`rttMs`). Die Auswertung („wessen
  Bestätigungen werden genau in Gefechten älter“, Prompt 8.3) kommt in M7.
- **Heat aus der Schussbahn ablesen (entschieden, bleibt so):** Ein Polizeischuss fliegt durch einen
  Räuber, dem er nichts tun darf. Der Einschlag hinter der Figur zeigt dem Polizisten damit, dass
  sie Heat 0 hat (beim Taser) oder unter 3 liegt und nicht geschossen hat (bei tödlichen Waffen).
  Dasselbe verriet vorher die ausbleibende Bestätigung nach einem sichtbaren Treffer. `HitConfirm`
  bleibt auf Treffer mit Wirkung beschränkt (Entscheidung der Leitung, siehe [`M2.md`](M2.md)):
  Eine Bestätigung ohne Wirkung führte bei Treffern auf die eigene Seite in die Irre, und der
  Kugelschild aus Heat-0-Räubern wäre die schlechtere Wahl.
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
