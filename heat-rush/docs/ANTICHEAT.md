# Anti-Cheat: Stand nach M5

Dieses Dokument beschreibt, was der Code nach Meilenstein M5 tatsächlich leistet und womit es getestet
ist. Seit M5 gibt es Port Solano mit Fahrzeugen, NPC-Verkehr, Passanten, Tageszeit und Wetter
(Abnahme und Messwerte: [`M5.md`](M5.md), Zeilen unter „Fahrzeuge, NPCs, Wetter und Karte (M5)“). Das Gesamtkonzept (Fog-of-War, Treffer, Economy, Verhaltensanalyse) steht in Kapitel 8 von
`GAME_DEV_PROMPT.md`. Fog-of-War ist seit M3 gebaut (Abnahme und Messwerte: [`M3.md`](M3.md)).
Seit M4 gibt es die Economy mit Ledger (Abnahme und Messwerte: [`M4.md`](M4.md)). Die
Verhaltensanalyse kommt in M5 bis M7.

## Prinzip

1. **Clients senden nur Eingaben und Wünsche.** Das Protokoll (Version 3) kennt vom Client genau drei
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
4. **Ein Client bekommt nur, was seine Figur sehen kann (seit M3).** Der Server rechnet für jedes
   Paar aus Betrachter und Figur, ob Sicht möglich ist, und überträgt sonst nichts: keine Position,
   kein Ereignis, kein Geräusch mit Ort, keinen Namen. Was nicht in den Bytes steht, kann kein Cheat
   anzeigen, auch keiner, der den Speicher mit eigener Hardware ausliest (Prompt 8.2).

## Cheat, Gegenmaßnahme, Test

Die Testnamen stehen in Anführungszeichen (lange Namen sind gekürzt). Kurznamen meinen Dateien in
`apps/game-server/test/`: `shard` = `shard.test.ts`, `integration` = `integration.test.ts`,
`loopback` = `loopback.test.ts`, `world` = `world.test.ts`, `reconnect` = `reconnect.test.ts`,
`lifecycle` = `lifecycle.test.ts`, `wanted` = `wanted.test.ts`, `combat` = `combat.test.ts`,
`combat-acceptance` = `combat-acceptance.test.ts`, `combat-loopback` = `combat-loopback.test.ts`
(echter Client über eine Leitung mit Laufzeit und Schwankung), `combat-load` = `combat-load.test.ts`,
`arrest` = `arrest.test.ts`, `m2-acceptance` = `m2-acceptance.test.ts` (echte WebSockets mit echten
Clients). Seit M3: `visibility`, `visibility-worker`, `interest`, `snapshot-delta`, `snapshot-budget`,
`events-filter`, `interact`, `hide`, `objects`, `m2-fog`, `sound`, `env`, `pvs` (jeweils
`<Name>.test.ts`), dazu die Abnahme: `esp` (ESP-Client über echte WebSockets und die übrigen
Red-Team-Clients), `capture` (Mitschnitt mit 80 Bots und seine Auswertung), `fog-load` (Budget der
Sichtbarkeit mit echtem Worker), `invariants` (Prompt 8.14).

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
| Daten über andere Spieler auslesen | Stand M2, seit M3 strenger (siehe „Fog-of-War und Interaktionen“): Andere Clients bekommen ein Handle, das der Server pro Betrachter vergibt, keinen Namen (außer im eigenen Team) und das, was man einer Figur ansieht (Position, Blickrichtung, Status, Waffe, Outfit). Die Seite steht in keinem eigenen Datenfeld: Wer Polizist ist, zeigt nur die Uniform (Outfit ab 32). Nie die Discord-ID, nie den Discord-Namen, nie Leben, Munition, Feuerstoß-Zähler oder Heat. Ereignisse verraten nicht mehr als der Snapshot: `Shot` geht nur an Zeugen des Schützen, `HitConfirm` nur an den Schützen, `Damage` nur an den Getroffenen und nennt nur die Richtung, nie die Position des Schützen. Welche Figuren ein Client überhaupt bekommt, entscheidet seit M3 das Interest-System. | `shard`: „zeigt andere Spieler mit Namen, aber ohne Konto-ID“, „zeigt anderen die Seite nur am Aussehen, nie als Datenfeld in den Stammdaten“, „überträgt nur, was die Interest-Regel erlaubt“; `packages/protocol/test`: „überträgt in PlayerInfo nur ID und Namen, nie die Seite als Datenfeld“; `combat`: „schickt Shot an Schützen und Zeugen, HitConfirm nur dem Schützen, Damage nur dem Opfer“; `wanted`: „beginnt bei 0 und steht nur im eigenen Snapshot“; `world`: „gibt Ereignisse an Zeugen nur, wem die Figur auch im Snapshot übertragen wird“ |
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
| Schaden an der eigenen Seite | Keine Wirkung auf die eigene Seite. Unter Räubern seit M4 nur gegen Träger heißer Beute und als Vergeltung (Zeilen unter „Crime-Loop“). | `combat`: „macht keinen Schaden an der eigenen Seite“, „erlaubt nur die Wirkungen aus Kapitel 6“ |
| Polizei schießt auf Unverdächtige | Polizei wirkt nur ab Heat 1, tödlich erst ab Heat 3 oder gegen jemanden, der in den letzten 30 Sekunden geschossen hat. Darunter wirkt nur der Taser. Ein Schuss ohne mögliche Wirkung fliegt durch die Figur. | `combat`: „lässt die Polizei bei Heat 0 mit keiner Waffe wirken“, „lässt tödliche Polizeischüsse bei Heat 1 und 2 nur wirken, wenn das Ziel geschossen hat“, „betäubt mit dem Taser ab Heat 1 ohne Schaden, auf höchstens 8 m“ |
| Schaden an Geschützten, Ergebenen, Gefesselten, Toten | lifecycle lehnt den Schaden ab. Der Spawn-Schutz endet beim ersten eigenen Schuss. | `lifecycle`: „schützt Ergebene, Gefesselte und Inhaftierte, nicht aber Betäubte“, „lässt eine geschützte Figur keinen Schaden nehmen, bis sie selbst schießt“; `combat`: „verletzt Ergebene, Gefesselte und Tote nicht und betäubt sie nicht“, „beendet den Spawn-Schutz beim Schießen, Geschützte nehmen keinen Schaden“ |
| Ergebenen als Kugelschild benutzen | Ergebene und Gefesselte haben keine Trefferzonen: Kugeln fliegen durch („blockiert niemanden“, Prompt Kapitel 6). | `combat`: „lässt einen Ergebenen nicht als Kugelschild für seine Crew dienen“ |
| Räuber mit Heat 0 als Kugelschild für einen Gesuchten (auch genau in ihm stehend oder direkt vor der Kamera des Polizisten) | Ein Polizeischuss fliegt durch jeden Räuber, dem er nach den Einsatzregeln nichts tun darf: Taser und tödliche Waffen bei Heat 0, tödliche Waffen auch unter Heat 3, solange der Räuber nicht geschossen hat. Dasselbe gilt für den Zielstrahl der Kamera, sonst bliebe der Zielpunkt auf dem Schild liegen und die Kugel flöge am Gesuchten vorbei. Figuren der eigenen Seite fangen Kugeln weiter ab. Maßgeblich ist der Stand zu Beginn des Ticks, nicht die Reihenfolge der Spieler. Folge: Die Schussbahn zeigt dem Polizisten, dass eine Figur Heat 0 hat. Das verriet vorher schon die ausbleibende Treffer-Bestätigung (siehe „Was M3 noch nicht kann“). | `combat`: „lässt einen Heat-0-Räuber nicht als Kugelschild für einen Gesuchten dienen (Pistole und Taser, auch überlappend und unabhängig von der Beitrittsreihenfolge)“, „lässt keinen Heat-0-Räuber direkt vor der Kamera des Polizisten jeden Schuss abfangen“, „lässt die Pistole der Polizei auch durch einen Räuber mit Heat 2 fliegen, der nicht geschossen hat (der Taser wirkt auf ihn und bleibt hängen)“, „lässt einen Kollegen weiter Polizeikugeln abfangen …“, „behandelt einen Räuber, der im selben Tick zum ersten Mal schießt, für jede Reihenfolge der Spieler gleich“ |
| Schießen und Handeln ohne Handlungsfähigkeit | Tote, Betäubte, Ergebene, Gefesselte und Inhaftierte schießen nicht, laden nicht nach, legen keine Handschellen an und bewegen sich nicht (neutrale Eingabe, Schwerkraft läuft weiter). | `combat`: „lässt Tote, Betäubte, Ergebene und Gefesselte nicht schießen“; `arrest`: „kann betäubt selbst keine Handschellen anlegen“; `lifecycle`: „bewegt eine betäubte Figur nicht, auch wenn der Client weiter sprintet und springt“ |
| Handschellen aus der Ferne oder durch Wände | Reichweite (2 m), freie Sicht und Zustand des Ziels gelten in jedem Tick der 2 Sekunden. Jede Lücke beginnt von vorn. | `arrest`: „legt Handschellen bis 2 m an, auf 2,01 m und aus 3 m nicht“, „legt keine Handschellen durch eine Wand an“, „beginnt neu, wenn der Polizist sich entfernt“, „beginnt neu, wenn der Polizist loslässt“ |
| Handschellen als Räuber, an Handlungsfähigen, an unbekannten Zielen | Die Rolle kommt aus dem Ticket. Nur Betäubte und Ergebene der Crew, nur Ziele, die dem Polizisten übertragen wurden. Zwei Polizisten verhaften nur einmal. | `arrest`: „lässt Räuber keine Handschellen anlegen und Polizisten keine Polizisten fesseln“, „legt einem handlungsfähigen Räuber keine Handschellen an, auch nicht nach Ende der Betäubung“, „legt keine Handschellen an Ziele an, die dem Polizisten nicht übertragen werden“, „ignoriert Ziele, die es nicht gibt, und den Polizisten selbst“, „verhaftet nur einmal, wenn zwei Polizisten gleichzeitig Handschellen anlegen“ |
| Ergeben als Unverwundbarkeit mitten im Gefecht | Nur mit Heat ab 1, nur wenn ein lebender, verbundener Polizist in höchstens 30 m freie Sicht hat, nicht während Feuer gedrückt ist. Danach nicht abbrechbar und unbeweglich. | `arrest`: „lässt sich nicht nebenbei schießen“, „lehnt Ergeben bei Heat 0 ab, auch für Polizisten“, „lehnt Ergeben ab …“ (ohne Polizist, 31 m, Wand, toter, betäubter oder getrennter Polizist, nur ein Räuber sieht zu), „ist danach nicht abbrechbar, unbeweglich und unverwundbar“ |
| Polizei per Ergeben orten | Während der 2 Sekunden Halten sendet der Server nichts: Kurzes Antippen verrät nicht, ob ein Polizist zusieht. | `arrest`: „verrät beim Halten nicht, ob ein Polizist zusieht“ |
| Tod oder Zelle abkürzen | Respawn per Aktion erst nach 60 Sekunden, aus der Zelle gar nicht. Neu anmelden ist kein Respawn. | `lifecycle`: „lehnt Respawn vor Ablauf der Wartezeit ab und lässt danach sofort einsteigen“, „lässt aus der Zelle keinen Respawn per Aktion zu, sondern erst nach der Zellenzeit“, „verkürzt die Wartezeit nach dem Tod nicht“; `reconnect`: „übergibt auch eine tote Figur tot: Neu anmelden ist kein Respawn“ |
| Flucht per Disconnect oder provoziertem Rauswurf | Nach einem Abbruch bleibt die Figur 60 Sekunden still und angreifbar in der Welt und kann in der Zeit verhaftet werden. Wer zurückkommt, übernimmt sie mit Status, Heat und Munition. Ein Rauswurf wegen Verstoß nimmt die Figur sofort heraus, behält aber die Strafe: Tod, Zelle, Verletzung, Ort im Gefecht. Wer gesucht ist (Heat ab 1), gilt als verhaftet (Prompt Kapitel 9). Wer mit Handschellen geht, sitzt die Zelle seiner Verhaftung ab (20 Sekunden nach Ergeben, 45 nach Taser). | `reconnect`: „lässt die Figur nach einem Abbruch 60 Sekunden still und angreifbar in der Welt“, „nimmt eine Figur nach einem Rauswurf wegen Verstoß sofort aus der Welt“; `lifecycle`: „wertet den Rauswurf eines gesuchten Räubers als Verhaftung (Prompt Kapitel 9)“, „bringt Gefesselte und Betäubte in die Zelle statt an den Spawn“, „bringt eine Figur aus dem Gefecht an dieselbe Stelle zurück, nicht an den Spawn“, „heilt eine Verletzung auch ohne Gefecht nicht durch einen Rauswurf“; `wanted`: „behält Heat über einen Reconnect: Neu anmelden wäscht niemanden rein“; `arrest`: „sitzt eine nach Rauswurf wiederhergestellte Zellenstrafe in der Zelle ab“, „stellt nach einem Rauswurf in der Sekunde mit Handschellen die Zelle der Verhaftungsart wieder her: 20 Sekunden nach Ergeben, 45 nach Taser“; `m2-acceptance`: „behält Figur, Status, Heat und Munition, wenn die Verbindung binnen 60 s zurückkommt“ |
| Dem sicheren Tod per provoziertem Rauswurf entgehen (ein Byte Müll, bevor die tödliche Kugel fällt) | Ein Rauswurf nimmt die Figur sofort aus der Welt, die Kugel trifft nichts mehr. Für einen gesuchten Räuber im Gefecht (in den letzten 30 Sekunden getroffen worden oder selbst geschossen) dauert die Zelle danach mindestens so lange wie die Wartezeit nach dem Tod: 60 statt 45 Sekunden. Das gilt in jedem Status, in dem die Figur noch sterben kann: handlungsfähig, vom Taser betäubt (Betäubte nehmen Schaden, auf den Taser kann die Pistole folgen) und mitten im Ergeben. Ohne Gefecht bleibt es bei der Zelle der Verhaftung, der die Figur entgeht (45 Sekunden nach Taser). Der Rauswurf ist damit nie kürzer als Stehenbleiben. Ein Abbruch der Verbindung ohne Verstoß lässt die Figur ohnehin stehen. Seit M4 legt ein Rauswurf mit Heat ≥ 1 die Beute als Tasche ab, ohne Abschuss- oder Verhaftungsprämie (Zeile „Beute per provoziertem Rauswurf retten“ unter „Crime-Loop“). | `lifecycle`: „macht einen provozierten Rauswurf unter Beschuss nicht kürzer als den Tod“, „macht auch den Rauswurf eines Betäubten unter Beschuss nicht kürzer als den Tod“, „lässt einen getaserten Räuber dem Abschuss nicht per Rauswurf entgehen (über Eingaben)“; ehrliche Seite: „lässt einen ehrlichen Spieler nichts absitzen, dessen Verbindung betäubt unter Beschuss abbricht“ |
| Ereignisse eines Systems als Flut | Höchstens 32 Ereignisse pro Client und Tick, ältere zuerst. Fremde Schuss-Spuren stehen hinten an und verfallen zuerst, eigener Treffer, Schaden und Tod nie wegen fremder Spuren. | `world`: „sendet höchstens 32 Ereignisse pro Client und Tick, ältere zuerst, und zählt den Rest“, „begrenzt den Ereignis-Ausgang der Welt gegen ein System, das in einer Schleife sendet“ |
| Protokoll fluten (ein großes Gefecht anzetteln, in dem jeder Client Ereignisse verliert) | Für verworfene Ereignisse schreibt der Shard höchstens eine Telemetrie-Zeile `events_dropped` pro Tick (betroffene Clients, verworfene Ereignisse zusammen), nicht eine pro Client. Im Gefecht mit 80 Spielern war das vorher rund 80 Zeilen pro Tick. Pro Spieler zählt weiter `droppedEvents`. | `world`: „schreibt für verworfene Ereignisse eine Telemetrie-Zeile pro Tick für den ganzen Shard, nicht eine pro Client“; `combat-load`: „simuliert 80 Spieler, die alle gleichzeitig feuern …“ |

### Fog-of-War und Interaktionen (M3)

Der Server rechnet die Sicht selbst (Prompt 8.2): Entfernung, Tabelle „welche Zelle kann welche
sehen“, dann Strahlen vom Kamera-Bereich des Betrachters auf Kopf, Brust, Füße und zwei Seitenpunkte
des Ziels. Der Kamera-Bereich ist um die Strecke vergrößert, die eine Figur läuft, bis ihr Bild
ankommt (Vorhalt, höchstens 400 ms oder 2,8 m). Das ist die einzige erlaubte Ausnahme: Kurz bevor
jemand um die Ecke kommt, steht er schon in den Daten. Wände begrenzen jeden dieser Punkte.

Die Red-Team-Clients liegen in `tools/redteam` und laufen nur gegen Server, die ein Test selbst
startet: `EspClient` (hebt jedes Byte auf und durchsucht es nach Positionen als `i24/i16/i24` und
als `f32`), `TargetGuesser`, `LagFaker`, `ClosetProber`, `DoorSpammer`, `SoundLocator`, `CrowdBot`.

| Cheat | Was passiert | Test |
|---|---|---|
| ESP, Radar, Wallhack, Speicher auslesen mit DMA-Hardware | Es kommt nur an, was sichtbar sein kann. Entfernung allein überträgt nie. Der ESP-Client hält nach jedem Tick höchstens die Figuren, die im Interest-Protokoll des Servers stehen. Der Mitschnitt mit 80 Bots wird Byte für Byte geprüft: jeder Datensatz gegen das Protokoll, 1 % der Einträge gegen eine unabhängige Referenz, alle Rohbytes gegen die Lage verborgener Figuren. | `esp`: „ESP-Client kennt nie mehr Figuren als das Interest-Protokoll (12 Bots, 20 Sekunden)“; `capture`: „enthält über 3600 Ticks keine Figur, die laut Server unsichtbar war“; `pnpm fog:capture` (10 Minuten Echtzeit) |
| Gegner steht still 5 m hinter einer geschlossenen Wand | Kein Blickpunkt und kein Seitenpunkt reicht durch eine Wand, kein Strahl ist frei. Der ESP-Client bekommt in 10 Sekunden kein Byte über ihn, auch nicht, wenn er den Blick in jedem Tick dreht und zielt. | `esp`: „nichts über den Gegner hinter der Wand: 10 Sekunden, kein Byte“; `visibility`: „überträgt nichts über den Gegner, der 5 m entfernt hinter einer geschlossenen Wand steht“ |
| Freie Kamera, Zoom, größeres Sichtfeld, Spinbot | Der Server rechnet die Kamera selbst, es gibt kein Feld für eine Kameraposition. Nur einer von sieben Blickpunkten hängt an der Blickrichtung. | `visibility`: „gibt einem Spinbot keine zusätzliche Figur: 64 Blickrichtungen, jedes Mal dieselbe Zeile“; `esp` (Wand-Test mit Spinbot) |
| Latenz vortäuschen, um den Vorhalt zu vergrößern | Der Vorhalt endet bei 400 ms. Mehr Ping bringt nur späteres Erscheinen. Gegenprobe im Test: Ohne die Obergrenze brächte derselbe Angriff das Ziel auf den Schirm. | `esp`: „LagFaker: vorgetäuschte Latenz vergrößert den Vorhalt nie über 400 ms hinaus“; `visibility`: „lässt keinen Blickpunkt durch eine Wand reichen, auch nicht mit dem größten Vorhalt“ |
| Fullbright, No Fog | Die Übertragungsdistanz gilt im Server: 250 m klar, 120 m bei Regen und Nebel, 60 m nachts ohne Licht. | `env`: „nachts unbeleuchtet endet die Übertragung bei 60 m, mit Mündungsfeuer nicht“; `m2-fog`: „keine Waffe reicht über 250 m: nie weiter, als Figuren übertragen werden“ |
| Viele Figuren eng zusammenstellen, damit die Berechnung überlastet und alle bis 60 m sichtbar werden | Stehende Paare kosten nichts, jeder Betrachter hat 40 Strahlen sicher. Jeder Rückfall wird gezählt (`vis_budget_exceeded_total`). 30 dicht gedrängte, rennende, sich drehende Bots erzeugen keinen. Restrisiko: siehe „Was M3 noch nicht kann“. | `fog-load`: „Red-Team CrowdBots: 30 Bots drängen sich im Labyrinth, kein Paar kippt in die Rückfallregel“; `visibility`: „kippt kein Paar in die Rückfallregel, wenn 40 Figuren dicht gedrängt stehen“ |
| Den Worker der Sichtbarkeit zum Absturz bringen, um 150 m Sicht zu bekommen | Der Worker liest nur geprüfte Zahlen, nie Bytes eines Clients. Ein Absturz ist ein Alarm und ein Neustart. | `visibility-worker`: „Fehler heißt sichtbar und wird gemeldet: Die Zeilen veralten, der Worker startet neu“, „übersteht Frames mit beliebigem Inhalt: kein Absturz, kein Neustart“ |
| Unter die Map oder in eine Wand gelangen, um unsichtbar zu sein | Ohne gültige Zelle: sichtbar für alle im Umkreis von 150 m, keine Wirkung, nach einer Sekunde zurückgesetzt. | `interest`: „Figur ohne Zelle ist für alle im Umkreis von 150 m sichtbar, auch ohne Sichtlinie“, „eine Figur ohne gültige Zelle kann nicht wirken (interact.canAct), danach wieder“ |
| Schießen und sofort verschwinden (Versteck, Zelle, Tod) | Wer wirkt, wird dem Betroffenen im selben Snapshot und für 3 Sekunden übertragen. Kein Versteck in den 3 Sekunden nach einer eigenen Wirkung. Wer nicht in der Welt ist, kann nicht wirken. Der Wächter `invisible_damage_total` zählt jeden Schaden von einem nicht übertragenen Schützen und blieb in allen Läufen 0. | `invariants`: „über verstecken, sterben, respawnen, Verhaftung und Reconnect, nach jedem Tick geprüft“; `hide`: „kein Versteck direkt nach dem Schuss: erst 90 Ticks nach der letzten Wirkung (Prompt 8.4 Regel 1)“; `m2-fog`: „kein Schaden ohne Übertragung: Der Schütze steht im selben Snapshot beim Getroffenen und bleibt 3 Sekunden“ |
| Spieler über Sichtabrisse, Verstecke und Respawns hinweg verfolgen | Jeder Betrachter hat für jede Figur ein eigenes, zufälliges Handle. Nach 5 Sekunden ohne Sichtkontakt gibt es ein neues. Kein Name, keine Shard-ID. | `interest`: „vergibt ein neues Handle nach 151 Ticks ohne Sichtkontakt und dasselbe nach 149“, „gibt zwei Betrachtern verschiedene Handles für dieselbe Figur, und nie deren Shard-ID“ |
| IDs raten und Ziele anwählen, die nie übertragen wurden | Der Server löst nur IDs auf, die er genau diesem Client gerade überträgt. Jeder Versuch mit einer ID, die dieser Client nie bekam, ist ein Verstoß (Gewicht 2), nach rund 16 Versuchen folgt der Rauswurf. Keine Tür bewegt sich, kein Container öffnet sich. Auch eine echte Tür am anderen Ende der Karte ist geraten, solange sie diesem Client nie gemeldet wurde. | `esp`: „TargetGuesser: geratene Handles und Objekt-IDs wirken nicht, werden gezählt und führen zum Rauswurf“; `interact`: „geratene Handles und Objekt-IDs wirken nicht und werden gezählt“, „trennt einen Client, der Ziele durchprobiert“, „zählt ein Handle, das der Client gerade noch hatte, nicht als Verstoß, nach 300 Ticks schon“ |
| Sich im ersten Augenblick nach dem Start des Servers anmelden, solange der Worker der Sichtbarkeit noch lädt (dann gälte die Regel für einen Ausfall: alles bis 150 m) | Der Server öffnet seinen Port erst, wenn der Worker rechnen kann. Fällt der Worker beim Hochfahren aus oder hängt er, startet der Server nicht. | `m3-core`: „wartet auf den Worker: Wenn der Server steht, kann der Worker schon rechnen“, „startet nicht, wenn der Worker beim Hochfahren ausfällt, und räumt ihn weg“, „startet nicht, wenn der Worker hängt: Nach der Frist endet der Start mit einer Meldung“; Rauchtest Phase 3 (Server mit Worker) |
| Mit einem zweiten Konto in dem Augenblick einsteigen, in dem eine andere Figur den Shard verlässt, um deren Platz in der Sichtbarkeitsberechnung und mit ihm ihre Ergebnisse („sichtbar für …“) zu erben | Der Shard vergibt einen frei gewordenen Platz erst nach einer Sekunde neu. In dieser Zeit sieht der Durchlauf den Platz leer und vergisst alles über die alte Figur. Die neue Figur bekommt dazu bei jedem Betrachter ein neues Handle und einen vollen Datensatz. | `m3-core`: „gibt jeder Figur einen eigenen Platz, vergibt freie neu und nimmt höchstens 128 Figuren an“; `interest`: „löst ein Handle nicht mehr auf, sobald das Ziel sich versteckt oder die Welt verlassen hat“ |
| Info-ESP: Leben, Munition, Seite, Name, Team, Heat | Diese Felder gibt es im Datensatz einer fremden Figur nicht. Namen und Marker nur im eigenen Team, Heat nur für Polizisten. | `esp`: „Team: Marker und Name nur für das eigene Team, nichts über Figuren daneben“; `interest`: „Crew-Betrachter bekommt Heat 0, ein Polizist mit Sicht die Stufe“; `packages/protocol/test/snapshot.test.ts` |
| Radar über Ereignisse (`Shot`, `HitConfirm`, `Died`, `Feed`) | Ereignisse gehen nur an Zeugen, mit dem Handle des Empfängers. Trifft ein Schuss eine Figur, die der Empfänger nicht bekommt, endet die Bahn für ihn an der Wand dahinter, und es gibt kein `HitConfirm`. `Feed` nennt keinen Ort. Ein Ereignis an alle darf keine Figur nennen. | `events-filter`: „Schuss auf verdecktes Opfer verrät dessen Ort nicht“, „emit an alle mit Entität schlägt fehl“; `m2-fog`: „kein HitConfirm für nicht übertragene Opfer, und die Schussbahn verrät ihren Ort nicht“ |
| Belegung eines Verstecks herausfinden (Datenfeld, Dauer, Vorbeilaufen, Geräusch) | Es gibt kein Feld. Öffnen dauert leer und belegt gleich lang und sieht bis zum Ende Byte für Byte gleich aus. Nähe überträgt nichts, Versteckte machen kein Geräusch. 30 Sekunden vor dem Schrank: kein Byte. | `esp`: „nichts über einen Spieler im Schrank, solange niemand den Schrank öffnet: 30 Sekunden“, „ClosetProber: leer und belegt sind bis zum Ende des Öffnens Byte für Byte gleich“; `hide`: „leer und belegt sind bis Tick 30 nicht unterscheidbar: Jedes Byte an den Öffnenden ist gleich“ |
| Aus dem Versteck schießen oder interagieren | Im Versteck und 18 Ticks nach dem Verlassen wirkt keine Eingabe. | `hide`: „keine Wirkung aus dem Versteck: kein Schuss, keine Interaktion, kein Ergeben“, „verlässt das Versteck mit neuem Tastendruck: sofort sichtbar am Ausgang, 18 Ticks wehrlos“ |
| Loot-ESP: Inhalt vorab lesen, aus der Ferne öffnen, Instant-Open | Der Inhalt entsteht erst beim Öffnen aus dem Zufall des Servers und geht nur an den, der öffnet. Reichweite, Sicht und Dauer prüft der Server in jedem Tick. | `esp`: „kein Inhalt eines Containers ohne eigenes Öffnen aus der Nähe“; `objects`: „kein Inhalt vor Ablauf der Dauer: Er entsteht erst beim Öffnen und geht nur an den Öffnenden“, „Öffnen aus 3 m oder durch die Wand scheitert“ |
| Tür-Spam für flackernde Sicht, Spieler in der Tür einklemmen | Pro Tür höchstens ein Wechsel je 15 Ticks, kein Schließen auf eine Figur. | `esp`: „DoorSpammer: höchstens ein Wechsel je Abklingzeit, und die Tür schließt nie auf eine Figur“; `objects`: „Abklingzeit: frühestens 15 Ticks nach dem letzten Schalten, pro Tür und nicht pro Spieler“ |
| Türzustand als Radar: am Öffnen und Schließen einer Tür, die man nicht sieht, ablesen, dass jemand dort ist | Den Zustand einer Tür (eines Containers) bekommt nur, wessen PVS-Zelle das Objekt in ihrer gebackenen Liste hat, und nur innerhalb der Sichtweite. Kein Raycast zur Laufzeit (Prompt 8.2 Punkt 2). **Noch grob (Red-Team M3-RT-1, bis M5):** Die Liste umfasst den Ring der Nachbarzellen, so erreichen Wechsel auch Zellen ohne eigene Sicht (siehe „Was M3 noch nicht kann“). | `objects`: „Türzustand als Radar, Aufbau: …“, „Aufbau Container: …“, „ein Beobachter ohne Sicht auf die Tür bekommt keinen der vier Wechsel mit“ und „ein Beobachter ohne Sicht auf den Tresor bekommt sein Öffnen nicht mit“ (beide bis M5 als erwarteter Fehlschlag, `it.fails`; verglichen wird mit dem Stand vor dem ersten Wechsel, nach jedem Tick), „die Forderung erkennt auch einen Beobachter, der nur den ersten Wechsel mitbekommt“ |
| Geräusche mitteln, um die Quelle zu orten | Ein Geräusch nennt nur Sektor (22,5°), Entfernungsstufe und Lautstärke. Die Abweichung pro Hörer und Quelle bleibt 90 Ticks gleich. Gemessen: Fehler pro Fenster im Mittel 8,7°, über 3 Minuten gemittelt 0,7°. Grobes Peilen mit Geduld ist gewollte Spielinformation. | `esp`: „SoundLocator: ein Fenster peilt nur grob, erst viele Fenster nähern sich der Quelle“; `sound`: „nie eine Koordinate: …“, „Abweichung bleibt 90 Ticks gleich: …“ |
| Bestätigungen fälschen, um volle Zustände zu erzwingen | Der gesendete Stand hängt nur am Gesendeten, nie an Bestätigungen. Es gibt keine Resync-Nachricht. | `snapshot-delta`: „gefälschte Acks ändern den Inhalt nicht“ |
| Das Paket des Opfers mit vielen Figuren füllen, damit der eigene Angriff zu spät ankommt | Erzwungene Einträge stehen vor allen anderen. | `snapshot-budget`: „stellt einen Angreifer bei 79 neuen Figuren in dasselbe Paket, ganz nach vorn“ |
| Als Toter oder Häftling weiter zusehen | Kein Interest-Set, nur Marker des eigenen Teams. | `esp`: „ein Toter bekommt keine Entität mehr, nur noch Marker seines Teams“; `interest`: „gibt einem toten Betrachter keine Entität und kein Objekt, …“ |
| Sich in ein fremdes Team eintragen | Die Party kommt nur aus dem Ticket. `/api/token` lehnt eine Anfrage mit `party` ab. | `apps/api/test/app.test.ts` |
| Sichtbarkeits-Tabelle, Container-Tabellen oder Grenzwerte aus dem Client lesen | Nur im Server. ESLint-Regel, Vite-Plugin und `pnpm check:bundle` (sucht `HRPV`, `objectsFrom`, `raysPerPass`). Auch die Werkzeuge `tools/pvs-bake` und `tools/fogcheck`, die Tabellen und Server-Daten einbinden, darf der Client nicht importieren. | `tools/check-client-bundle.mjs`; `packages/sim/test/lint-rules.test.ts`: „verbietet dem Client Sichtbarkeits-Tabellen und Server-Daten der Level, auch über relative Pfade“; `m3-core`: Prüfung von `isServerCode` |

**Der Mitschnitt als Beweis.** `pnpm fog:capture` startet einen echten Server mit Worker und gebackener
Tabelle, lässt Bots 10 Minuten über echte WebSockets spielen und schreibt alles mit. `pnpm fog:check`
(`tools/fogcheck`) prüft danach: (a) jeder Datensatz, jedes Entfernen, jeder Marker, jedes Objekt und
jedes Handle in einem Ereignis gehört zu einem Eintrag im Interest-Protokoll desselben Ticks; (b) für
1 % der Einträge bestätigt eine unabhängige Referenz mit eigenem Code mögliche Sicht; (c) die Rohbytes
enthalten an keiner Stelle die Lage einer nicht übertragenen Figur. Ein Eintrag aus der
Rückfallregel macht den Lauf ungültig. Die Auswertung hat eigene Tests, die zeigen, dass sie anschlägt:
Ein Server, der eine Figur hinter der Wand überträgt, fällt in (b) auf, ein Datensatz ohne Eintrag in
(a) und (c).

### Crime-Loop, Ledger und Economy (M4)

Geld und Items entstehen und bewegen sich nur in einer Buchung des Ledgers (`packages/ledger`,
PostgreSQL). Der Shard reiht Wünsche ein, die Datenbank entscheidet, erst das Ergebnis ändert den
Spielzustand (Schritt 0 des nächsten Ticks). Jede Buchung hat einen Schlüssel (`<Runde>:<opSeq>`,
in der API die `idem` des Clients pro Konto) und einen Fingerabdruck ihres Inhalts: Eine
Wiederholung liefert das gespeicherte Ergebnis, derselbe Schlüssel mit anderem Inhalt `key_reuse`.

Die Red-Team-Clients aus Entwurf 8.2 liegen in `tools/redteam/src/m4-attacks.ts` (`FakeEconomy`,
`LootVacuum`, `HeatOracle`, `DispatchSpy`, `ExtractProber`, `DupeDisconnector`, `BountyFarmPair`,
`kioskFarmBot`, `sellRace`), ehrliche Bots in `m4-bots.ts`. Kurznamen: `m4-invariants` =
`m4-invariants.test.ts`, `loop` = `loop.db.test.ts`, `economy-chaos` = `economy-chaos.db.test.ts`,
`crash` = `crash.db.test.ts`, `api-economy` = `apps/api/test/economy.test.ts` und
`economy.db.test.ts`, `ledger-pg` = `packages/ledger/test/pg.test.ts`.

| Cheat | Was passiert | Test |
|---|---|---|
| Geld, Items oder Preise behaupten (GiveMoney, SetCash, erfundene Aktionsarten, Beträge im Wunsch) | Protokoll 4 kennt vom Client nur `Respawn`, `Take`, `DropLoot`, `Extract` und `ChangeOutfit` mit zwei Zahlen. Alles andere ist ein Protokollfehler mit Rauswurf. Werte, Preise und Beträge rechnet nur das Ledger. | `m4-invariants`: „FakeEconomy: erfundene Aktionen sind Protokollfehler und buchen nichts, Wiederholungen wirken einmal“; `api-economy`: „lehnt jede Anfrage außerhalb des Schemas ab, auch mit Preis oder Betrag“, „nennt Preise und Höchstmengen nur aus dem Server“ |
| Denselben Wunsch mehrfach senden (gleiche requestId, Doppelklick, Makro) | Eine Aktion pro Zeitbudget der Art, eine Buchung pro Konto und Item zur selben Zeit. Zehnmal `DropLoot` ergibt eine Antwort und eine Tasche. | `m4-invariants`: „FakeEconomy: …“ |
| Loot-Vacuum: aus der Ferne, im Laufen oder alle Plätze auf einmal nehmen | Reichweite 2 m, Sicht und Stillstand prüft der Server in jedem Tick, jedes Stück dauert `takeTicks`, höchstens 4 `Take` pro Sekunde. Darüber zählt `rate_limit`, Spam endet mit Rauswurf. | `m4-invariants`: „LootVacuum: aus der Ferne und im Laufen nichts, aus der Nähe höchstens ein Stück pro takeTicks“ |
| Beute verdoppeln durch Trennen mitten in Take, Ablegen oder Extraction | Das Ergebnis einer Buchung gilt, auch wenn die Figur fehlt (dann entsteht die Tasche am Ort). Ein Item ist in jedem Tick an genau einem Ort: getragen, in einer Tasche oder ausgebucht, und das Ledger sagt dasselbe. | `m4-invariants`: „DupeDisconnector: Trennen mitten in Buchungen verdoppelt und verliert kein Stück“, „nehmen, ablegen, Tasche, K. o., Verhaftung, Extraction, Wiedereinstieg, Rundenende“; `economy-chaos` |
| Doppelbuchung über eine gerissene Verbindung zur Datenbank (Antwort verloren, Wiederholung) | Die Warteschlange wiederholt mit demselben Schlüssel ohne Aufgeben, das Ledger liefert das gespeicherte Ergebnis. Über 13.000 Buchungen mit 2 % Abbrüchen vor und nach dem Commit: jede Wiederholung gleich, Kontostände wie im Referenzmodell. | `economy-chaos`: „bucht 10.000-mal über Shard und API ohne Verlust und ohne Doppelbuchung“; `ledger-pg`: „Wiederholung mit demselben Schlüssel liefert dasselbe Ergebnis und bucht einmal“, „alter Schlüssel mit neuem Inhalt: key_reuse und Alarm“ |
| Den Shard abstürzen lassen (oder auf einen Absturz warten), um Beute zu behalten und entschädigt zu werden | Bleibt das Lebenszeichen 60 s aus, bricht die Datenbank die Runde ab: Jedes Item in `in_play` verfällt, jeder Spieler der Runde bekommt genau eine Entschädigung, höchstens 3 in 24 h. Gestorben wird mit SIGKILL vor dem Senden, nach dem Commit, vor dem Zustellen und zu 20 zufälligen Zeitpunkten. | `crash`: „verliert und verdoppelt nach 26 SIGKILL nichts und entschädigt jeden Teilnehmer genau einmal“; `ledger-pg`: „vierte Entschädigung in 24 Stunden ist 0“, „gleichzeitige Abbrüche derselben Runde entschädigen einmal“ |
| Mit der Beute im selben Tick verschwinden, in dem man wirkt (Extraction als Fluchtknopf) | Die Extraction bucht erst 90 Ticks nach der letzten eigenen Wirkung. Die Invariante prüft das in jedem Tick. | `m4-invariants`: „nehmen, ablegen, … Extraction …“ (Invariante „keine Wirkung im selben Tick wie das Verschwinden“) |
| Heat-Orakel: die nächste Prüfung der Polizei vorhersagen | Prüfzeitpunkte mit Streuung (600 ± 150 Ticks), ob beobachtet oder nicht. | `m4-invariants`: „HeatOracle: Die Stufe springt nie schneller als die Prüfung, ob beobachtet oder nicht“ |
| Einsatz-Spionage: als Räuber oder nicht zugeteilter Polizist Alarm-Ort und Punkte lesen | Incidents gehen nur an zugeteilte Polizisten. In den Bytes der übrigen steht kein Paar mit dem Ort (Suche nach i16-Paaren). | `m4-invariants`: „DispatchSpy: Nicht Zugeteilte bekommen kein Byte über Alarm-Ort und Punkte“ |
| Aktive Extraction-Punkte ohne Beute erfragen, aus der Ferne extrahieren | Punkte kennt nur, wer Beute trägt. Die Zone prüft der Server. | `m4-invariants`: „ExtractProber: ohne Beute sechsmal InvalidState, außerhalb der Zone sechsmal Denied“ |
| Prämien mit einem Partner farmen (sich immer wieder demselben Polizisten ergeben) | Paar-Grenze im Ledger: Ab der dritten Verhaftung desselben Paars am selben Tag keine Prämie. | `m4-invariants`: „BountyFarmPair: Dasselbe Paar bekommt am selben Tag ab der dritten Verhaftung keine Prämie“ |
| Dieselbe Kasse immer wieder ausräumen | Wertfaktor sinkt pro Wiederholung auf 84, 68, 52, 36, 20 %. | `m4-invariants`: „KioskFarmBot: dasselbe Ziel bringt pro Wiederholung weniger, bis 20 %“ |
| Hehler: dieselben Items parallel mit vielen Schlüsseln verkaufen, denselben Schlüssel mehrfach | Eine Transaktion pro Verkauf, Konto gesperrt. Genau ein Verkauf bucht, Antworten mit demselben Schlüssel sind gleich, der Rest `conflict` (409). | `loop`: „Lauf 1: … Verkauf zum Hehler-Preis“ (SellRacer, 18 gleichzeitig); `api-economy`: „50 parallele Verkäufe desselben Items buchen einmal“, „dasselbe Item zweimal: der zweite Verkauf ist conflict, das Konto wächst einmal“ |
| Hehler: fremde oder noch getragene Beute verkaufen, zum alten Preis verkaufen | Nur Items im Schließfach des eigenen Kontos, Periode muss passen. | `api-economy`: „fremde und noch getragene Beute lässt sich nicht verkaufen, auch nicht gemischt“, „nach dem Periodenwechsel gilt der alte Preis nicht mehr: price_changed“ |
| Verkaufen oder kaufen, während die eigene Figur in der Stadt ist (Beute doppelt nutzen) | `in_city` (409), solange das Konto in einer laufenden Runde steht. | `api-economy`: „in der Stadt sind Verkaufen und Kaufen gesperrt (in_city)“ |
| Schlüssel eines anderen Kontos benutzen, um dessen Ergebnis abzuholen | Schlüssel gelten pro Konto. | `api-economy`: „Schlüssel gelten pro Konto: dieselbe idem eines anderen Kontos ist ein neuer Verkauf“ |
| Kaufen ohne Guthaben oder über die Höchstmenge, viele Käufe parallel | Ein Kauf sperrt das Konto. Parallel mit Guthaben für einen: genau einer. | `api-economy`: „kauft nur mit Guthaben und nur bis zur Höchstmenge“, „20 parallele Käufe mit Guthaben für genau einen“, „dieselbe idem parallel: ein Kauf, alle Antworten gleich“ |
| Die API fluten | 20 Schreib- und 60 Leseanfragen pro Minute und Konto (429). Erfundene Sitzungen sperren ehrliche Spieler derselben Adresse nicht aus. | `api-economy`: „20 Schreib- und 60 Leseanfragen pro Minute, getrennt pro Konto“, „eine Flut erfundener Sitzungen sperrt ehrliche Spieler hinter derselben Adresse nicht aus“ |
| Sitzung stehlen oder alt weiterbenutzen | Eine neue Anmeldung beendet die alte, nach 30 Minuten abgelaufen. | `apps/api/test/session.test.ts`: „eine neue Anmeldung beendet die alte Sitzung (Kapitel 4)“, „nach 30 Minuten ist die Sitzung abgelaufen“, „lehnen fehlende, gefälschte und fremde Sitzungen ab, ohne die Datenbank zu fragen“ |
| Beute per provoziertem Rauswurf retten oder verfallen lassen (ein Byte Müll mit heißer Beute) | Ein Rauswurf mit Heat ≥ 1 legt die Beute als Tasche an die letzte Position, wie ein Verbindungsabbruch (Kapitel 9). Die Polizei kann sie sicherstellen. Keine Prämie für Abschuss oder Verhaftung, keine automatische Verhaftung: Die Zelle setzt `lifecycle` beim Wiederkommen. Mit Heat 0 verfällt die Beute (`voidItems`). Gesperrte Beute (Buchung `extract` oder `seize` läuft) bleibt unberührt. | `heat.test.ts`: „Rauswurf mit Heat 2 lässt die Beute als Tasche liegen“, „Rauswurf mit Heat 0 bucht voidItems wie bisher“, „Rauswurf während der Buchung der Extraction ändert nichts“ |
| Verbindung trennen, um Heat und Verhaftung zu entgehen | Abbruch mit Heat ≥ 1: offline sinkt die Stufe nicht, nach der Frist folgt die Verhaftung ohne Prämie, die Beute bleibt als Tasche. Reconnect innerhalb der Frist lässt alles, wie es war. | `heat.test.ts`: „Abbruch mit Heat 2: Verhaftung ohne Prämie, die Beute bleibt als Tasche“, „Abbruch mit Heat 1: offline sinkt die Stufe nicht, die Verhaftung kommt trotzdem“, „Reconnect nach ausgefallener Prüfung: neu gewürfelt, nicht sofort, nichts weggewaschen“ |
| Heat mit Kleidungswechsel unter den Augen der Polizei waschen | Ein Wechsel wirkt erst bei der nächsten Prüfung und nur, wenn kein Polizist zusah. Die Antwort verrät nicht, ob jemand zusah. | `heat.test.ts`: „beobachtet beim Umziehen: keine Wirkung, auch nicht später“, „Bewegung bricht ab, Abklingzeit, nur Crew, gleiches Outfit, Antwort verrät keine Beobachtung“ |
| Heat anderer Spieler lesen (wer ist Freiwild?) | Die Heat-Bits im Aussehen bekommen nur Polizisten mit echtem Sichtkontakt oder Zuteilung zum Einsatz, alle anderen 0. | `heat.test.ts`: „Polizisten sehen die Stufe nur mit Sichtkontakt oder Zuteilung“ |
| Aus der Schutzzone schießen, im Spawn-Schutz Beute holen | Aus einer Schutzzone heraus wirkt nichts. Spawn-Schutz nur in der eigenen Zone, mit Heat 0 und ohne Beute, er endet für immer. | `engagement.test.ts`: „lässt aus einer Schutzzone heraus nichts wirken, auch nicht aus der Zone der anderen Seite“, „gibt Spawn-Schutz nur in der eigenen Zone, mit Heat 0 und ohne Beute, und nie zurück“, „beendet den Spawn-Schutz, sobald die Figur Beute trägt“ |
| Räuber anderer Crews ohne Grund abschießen, Vergeltung durch Neuanmeldung abschütteln | Räuber fremder Crews verletzen einander nur gegen heiße Ware oder als Vergeltung (60 s, ab dem nächsten Tick, ganzes Team des Trägers), nie im Umkreis von 80 m um die 6 Extraction-Punkte. Ein Rauswurf löscht die Vergeltung nicht. | `engagement.test.ts`: „lässt Räuber fremder Crews einander nur gegen heiße Ware verletzen, nie in der eigenen Crew“, „schützt im Umkreis von 80 m um jeden der 6 Extraction-Punkte, aktiv oder nicht“, „lässt sich nicht durch einen provozierten Rauswurf mit Neuanmeldung abschütteln“ |
| Den Geldautomaten ohne Brecheisen oder Ladung aufbrechen | Der Shard kennt Brecheisen und Ladungen aus dem Commit von `enter` (Beitritt und Wiedereinstieg). Ohne sie beginnt kein Aufbrechen und keine Buchung. Ist die Kopie im Shard veraltet, lehnt das Ledger mit `no_charge` ab. | `join.test.ts`: „Ohne Brecheisen startet am Geldautomaten kein Aufbrechen und keine Buchung“, „Einstieg übernimmt Brecheisen und Ladungen aus enter“; `crime.test.ts`: „Geldautomat ohne Ladung: Die Buchung lehnt ab, das Ziel ist wieder bereit“; `round.test.ts`: „Wiedereinstieg erneuert die Ladungen“ |
| Seite wechseln, um als Polizist die eigene Beute zu kassieren, nach Minute 25 neu beitreten | Die erste Seite gilt für die ganze Runde (Datenbank und Shard), Beitritt neuer Konten bis Tick 45.000. | `join.test.ts`: „lässt einen Teilnehmer nur mit seiner ersten Seite zurück“, „folgt der Seiten-Sperre der Datenbank, auch wenn der Shard das Konto nicht kennt“, „nimmt neue Konten bis Tick joinUntilTick, danach nur Teilnehmer der Runde“ |
| Eine alte gebackene Sichtbarkeits-Tabelle unterschieben, in der Delikt-Ziele fehlen | Der Hash des Levels umfasst seit M4 die Delikt-Ziele. Eine Tabelle ohne sie lädt der Server nicht. | `pvs.test.ts`: „der Hash des Kioskviertels hängt an den Delikt-Zielen“; `tools/pvs-bake/test/loop.test.ts`: „gebackene Tabelle für Level 3 lädt im Server und nennt jedes Delikt-Ziel“ |
| Über die Datenbank-Verbindung mehr Rechte bekommen, als die Rolle erlaubt | Game-Server und API setzen die Rolle (`hr_shard`, `hr_api`) als Startparameter der Verbindung: Sie gilt ab der ersten Abfrage. Ohne Mitgliedschaft scheitert die Verbindung (42501), statt mit den Rechten des Logins zu laufen. | `ledger-pg`: „Rolle gilt ab der ersten Abfrage, ohne parallele Abfrage“, „hr_api legt keine Items an, hr_shard schreibt keine Salden und ändert keine Einträge“; im Browser: `pnpm smoke` Phase 4 |
| Taschen und Hubschrauber am Mitschnitt vorbei verraten | Der Mitschnitt nennt die Welt-Ziele jedes Betrachters, `tools/fogcheck` prüft Objekte und `Removed` dagegen. | `capture.test.ts`: „(a) prüft Taschen gegen die Welt-Ziele des Betrachters, auch beim Verschwinden“ |
| Gemeldete Beute über ein Teammitglied waschen: Der Täter lässt sich hinauswerfen oder trennt sich, ein Mitspieler hebt die Tasche auf (Red-Team M4-RT2) | `dispatch` merkt sich den letzten Einsatz jedes Teams (Party, ohne Party das Konto) für die ganze Runde, nicht nur an der Figur. Wer gemeldete Beute übernimmt und im Team keinen laufenden Einsatz findet, wird Täter eines neuen Einsatzes mit Art und Ort dieses Einsatzes, auch wenn der frühere Täter nicht mehr in der Welt ist. Der nächste Polizist wird zugeteilt, Handschellen bringen die Prämie, die Extraction wird gemeldet. Die Tasche selbst bleibt ohne Anspruch (Integration G1). | `dispatch.test.ts`: „Mitspieler hebt nach Rauswurf mit Heat die Tasche auf und wird Täter eines Einsatzes, ein Polizist wird zugeteilt“, „Mitspieler hebt nach Abbruch und 1.800 Ticks die Tasche auf und wird Täter eines Einsatzes, Zugeteilter bekommt Prämie“ (Prämie mit `flags` 0) |
| Unbemerkt extrahieren: jede Sichtung meiden, bis der Einsatz ruht (90 s), dann die Extraction starten (Red-Team M4-RT4) | Der Start einer Extraction mit Heat ≥ 1 ist eine Meldung und weckt einen ruhenden Einsatz, auch am selben Punkt wie vor der Ruhe: Die Ruhezeit beginnt neu, die nächsten freien Polizisten werden zugeteilt und bekommen `New` mit dem Punkt. Schon Zugeteilte bekommen `Changed` nur, wenn sich der Punkt ändert. Jede Meldung eines Punkts beginnt die Ruhezeit neu: `extraction` meldet denselben Punkt höchstens alle 60 s, kürzer als die Ruhezeit von 90 s, also ruht ein Einsatz nie zwischen zwei Starts, von denen der zweite ungemeldet bliebe. Variante mit Verdrängung (Nachprüfung): Ist der ruhende Einsatz für einen neuen verdrängt (alle Plätze belegt), wird der Räuber mit Heat ≥ 1 beim Start wieder Täter: im laufenden Einsatz seines Teams, sonst in einem neuen mit Art und Ort seines letzten Einsatzes oder des letzten seines Teams. Gibt es keinen freien Platz, meldet die nächste Heat-Änderung während der Extraction den Punkt nach. | `dispatch.test.ts`: „Start der Extraction mit Heat ≥ 1 weckt einen ruhenden Einsatz und nennt den Punkt“, „derselbe Punkt wie vor der Ruhe weckt ebenfalls“, „jede Meldung eines Punkts zählt als Nachricht: Der Einsatz ruht frühestens quietTicks danach“, „echte Aktion Extract mit Standard-Ruhezeit: der verdrängte Täter mit Heat ≥ 1 wird wieder Täter, die Nächsten bekommen New mit dem Punkt“, „ohne eigene Erinnerung gilt der letzte Einsatz des Teams, auch wenn der Täter die Welt verlassen hat“, „läuft ein Einsatz gegen sein Team, gehört der Räuber mit Heat ≥ 1 beim Start dazu“, „kein Platz beim Start: Die nächste Heat-Änderung während der Extraction meldet den Punkt nach“ |
| Gehalt mit einem Kreis-Makro farmen und jede Minute per Rauswurf und Neubeitritt das Zellen-Gedächtnis leeren (Red-Team M4-RT5) | Das Gedächtnis der Streife (besuchte Rasterzellen der letzten 5 Minuten, laufende Minute) gilt pro Konto für die ganze Runde: `bounty` legt es beim Verlassen ab und gibt es beim Neubeitritt zurück. Die Minuten davor hat `leave` bezahlt, die laufende Minute zählt nach dem Neubeitritt nicht noch einmal. Neue aktive Minuten zählen weiter. | `bounty.test.ts`: „Kreis-Makro mit Rauswurf und Neubeitritt jede Minute bekommt nicht mehr aktive Minuten als ohne“ (8 Rauswürfe: 1 Minute wie die Kontrollfigur, vorher 9), „Neubeitritt: die mit leave bezahlte Minute zählt nicht doppelt, neue aktive Minuten zählen weiter“ |
| Mit Bewegung aus dem Vorlauf eine Aktion mitten im Laufen beginnen (Folge der Korrektur M4-RT6) | Die Startposition von `Take` und `ChangeOutfit` läuft höchstens 5 Ticks nach dem Eintreffen mit (bis zum Tick nach der neuesten Eingabe des Clients). Wer mehr Bewegung vorausschickt, bricht ab. Reichweite und Sicht gelten in jedem Tick. | `heat.test.ts`: „mehr Vorlauf verlängert das Fenster nicht: mit 8 Ticks Vorlauf bricht der Wechsel ab“, „wer nach dem Start weiterläuft, bricht ab, auch mit 4 Ticks Vorlauf“; `m4-invariants`: „LootVacuum: …“ |

### Fahrzeuge, NPCs, Wetter und Karte (M5)

Ein Fahrzeug gehört nie einem Client: Der Server rechnet `stepVehicle` aus den Eingaben des Fahrers,
prüft jeden Zustand und ersetzt ungültige. Fahrzeuge und NPCs folgen derselben Sichtbarkeit wie
Figuren (Spielerfahrzeuge mit Raycast, NPCs mit der Schattenregel). Die Red-Team-Clients aus
Entwurf 8.2 stehen in `tools/redteam/src/m5-bots.ts` und laufen in
`apps/game-server/test/m5-invariants.test.ts` (Block „Red-Team“), der Fahrzeug-ESP in
`esp.test.ts`.

| Cheat | Was passiert | Test |
|---|---|---|
| Speedhack im Fahrzeug (`VehicleSpeeder`: Vollgas, Turbo-Tasten, erfundene Felder) | Es gibt keine Nachricht mit Fahrzeugzustand. Das Tempo kommt aus der Simulation des Servers und bleibt unter der Höchstgeschwindigkeit des Modells. | `m5-invariants`: „VehicleSpeeder: …“ (Spitze ≤ Höchstgeschwindigkeit + 0,5 m/s) |
| Lag-Switch am Steuer (`LagDriver`: Eingaben zurückhalten und gesammelt nachschicken) | Wie zu Fuß: drei Ticks Wiederholung, dann neutral, nichts wird nachgeholt. Der Lagger kommt weniger weit als ein ehrlicher Fahrer. | `m5-invariants`: „LagDriver: …“ |
| Durch Wände oder aus der Ferne einsteigen, Handles raten (`DoorWarper`) | Ziel nur über ein Handle aus dem eigenen Snapshot, Reichweite und Tür prüft der Server. Geratene Handles werden abgelehnt und gezählt. | `m5-invariants`: „DoorWarper: …“ (nie eingestiegen, Ablehnungen > 0) |
| Dauer-Betäubung durch Rammen, Polizei rammt Unbeteiligte (`RamGriefer`) | Rammen macht nie Schaden an Figuren, betäubt nur nach den Einsatzregeln und höchstens einmal in 240 Ticks pro Opfer. Eine Streife betäubt keinen Unbeteiligten (Zähler `police_ram_innocent`). | `m5-invariants`: „RamGriefer: …“, „Rammer ist beim Opfer im Snapshot, auch ohne Sichtlinie (force)“ |
| NPCs als Sonar (`NpcSonar`: Rohbytes zweier Läufe mit und ohne verdeckten Spieler vergleichen) | Schattenregel: Was ein NPC sichtbar tut, sieht nur, wer Sichtlinie hat. **Befund offen:** Im Tick nach einer Störung kommt ein neuer Fahrzeug-Datensatz ohne Sichtlinie an ([`OFFEN.md`](OFFEN.md), M5). | `m5-invariants`: „NpcSonar …“ (`it.fails` als Stolperdraht) |
| Autos farmen (`CarFarmBot`: kurzschließen, abgeben, wiederholen) | Kurzschließen dauert die volle Zeit, ein Dieb hat höchstens ein Diebesgut-Fahrzeug, die Abgabe gilt nur am Extraction-Punkt. | `m5-invariants`: „CarFarmBot: …“ |
| Taschendiebstahl als Bot (`PickpocketBot`: Menge ablaufen, aus der Ferne, mehrfach) | Interaktion mit Server-Dauer und Reichweite, jeder Passant nur einmal. | `m5-invariants`: „PickpocketBot: …“ |
| Garage als Fahrzeug-Spender (`GarageSpammer`) | Ein Garagen-Fahrzeug pro Spieler, Abklingzeit, Anfragen über die Rate begrenzt. | `m5-invariants`: „GarageSpammer: …“ (höchstens ein eigenes Fahrzeug) |
| Sperren spammen, als Räuber oder an nicht angebotenen Stellen (`RoadblockSpammer`) | Rolle aus der Sitzung, Stellen nur aus `Self.Police`. Die Crew bekommt nie `Ok`, die Polizei nur für angebotene Stellen. | `m5-invariants`: „RoadblockSpammer: …“ |
| Wetter vorhersagen (`WeatherOracle`) | Die Folge kommt aus `world.random` und erst im Tick des Wechsels in `Env`. Zwei Läufe mit anderem Wetter sind bis zum Wechsel byte-gleich. | `m5-invariants`: „WeatherOracle: …“ |
| Heat-Orakel über Fahrzeugwechsel (`HeatOracle` erweitert) | Ein Wechsel des Sitzes verrät keine Heat-Änderung. | `m5-invariants`: „HeatOracle: …“ |
| Fahrzeug-ESP (`EspClient` sucht seit M5 auch Fahrzeug-Positionen in den Rohbytes) | Spielerfahrzeuge nur mit Sichtlinie. `Seats` nennt nur Handles, die der Betrachter kennt. Gestohlene und gekaufte Fahrzeuge sind im Datensatz nicht zu unterscheiden. | `esp.test.ts`: „Fahrzeug-ESP (docs/design/M5.md Abschnitt 7)“ (drei Tests) |
| Invarianten über alle Übergänge (einsteigen, fahren, rammen, aussteigen, K. o. im Fahrzeug, Verhaftung aus dem Fahrzeug, Abgabe) | Nach jedem Tick: jede Figur an genau einem Ort (Welt oder Sitz), jedes Item an genau einem Ort, M3-Invariante. **Befund offen:** Nach einer Verhaftung nur mit Diebesgut-Fahrzeug bleibt die Beute gesperrt ([`OFFEN.md`](OFFEN.md), M5). | `m5-invariants`: Haupttest, „die Prüfung ist nicht leer …“, Befund als `it.fails` |
| Unsichtbares im Mitschnitt mit Fahrzeugen und NPCs | Kein Byte über eine Figur oder ein Fahrzeug, das der Server dem Betrachter nicht zeigen durfte. | `capture.test.ts`: „Mitschnitt auf Port Solano mit Fahrzeugen und NPCs“ ((a) und (c) ohne Befund) |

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

**Seit M3 (Fog-of-War und Interaktionen):**

- **Ziele, die es eben noch gab.** Nennt ein Client beim Interagieren ein Handle, das ihm in den
  letzten 10 Sekunden übertragen wurde, zählt das nur als `target_stale`, nicht als Verstoß: Die Figur
  ist gerade um die Ecke gegangen. Ein Verstoß (`target_unknown`, Gewicht 2) ist nur eine ID, die
  dieser Client nie bekam, oder ein Handle, das längst verfallen ist. Für Türen und Container gilt
  keine Frist: Der Client behält ihre Datensätze für die ganze Verbindung, und kein Paket nimmt ihm
  ein Objekt wieder weg. Eine Tür, die er je gemeldet bekam, nennt er deshalb auch viel später
  ehrlich (`interact`: „zählt eine Tür, die der Client je gemeldet bekam, nie als Verstoß …“). Der
  Fall trat in der Abnahme wirklich auf: Mit der früheren Frist von 10 Sekunden auch für Objekte
  nannten 80 ehrliche Bots in 288.000 Eingaben zweimal eine Tür und bekamen dafür Verstoßpunkte.
  Die Ursache war eine Eingabe, die beim Wiedereinstieg noch unterwegs war: Der Client stand in
  seinem Bild noch vor der Tür, der Server hatte die Figur schon an den Spawn gesetzt (`interact`:
  „macht aus einer Eingabe, die beim Wiedereinstieg noch unterwegs war, keinen Verstoß“). Tote und
  Häftlinge bekommen keine Objekte mehr, ihre alten Ziele zählen als „falscher Zustand“ und nicht
  als geraten (`interact`: „macht Tote und Häftlinge nicht zu Verdächtigen, wenn ihr Client alte
  Ziele nennt“). In keinem dieser Fälle wirkt die Eingabe: Aufgelöst wird nur, was dem Client in
  genau diesem Tick übertragen wird.
- **Schaden aus der Dunkelheit.** Nachts endet die Übertragung unbeleuchteter Figuren bei 60 m,
  Waffen reichen weiter. Solcher Schaden zählt in einem eigenen Zähler (`invisible_damage_env_total`)
  ohne Alarm (Entscheidung M3-5). Wer schießt, ist durch das Mündungsfeuer eine Sekunde lang sichtbar.
- **Pop-in ist kein Cheat-Signal.** Erscheint eine Figur erst, wenn schon echte Sicht besteht, zählt
  der Server `late_reveal`. Das misst die Qualität der Vorhersage, nicht das Verhalten eines Spielers.

**Seit M4 (Crime-Loop):**

- **Stehen bleiben und im selben Frame T drücken bricht den Kleidungswechsel nicht ab (Red-Team
  M4-RT6).** `Take` und `ChangeOutfit` kommen als Aktion zwischen zwei Ticks an. Die Eingaben des
  Clients für die nächsten 2 bis 4 Ticks (Vorlauf) waren da schon unterwegs und bewegten die Figur
  noch, dazu das Abbremsen: Beim Gehen mit 3 Ticks Vorlauf 0,40 m, beim Rennen mit 2 Ticks bis
  0,53 m, mehr als die erlaubten 0,3 m. Der Server brach den Wechsel ab, obwohl der Spieler stand.
  Seitdem läuft die Startposition einer Aktion mit, bis der Tick nach der neuesten Eingabe des
  Clients simuliert ist (höchstens 5 Ticks nach dem Eintreffen), erst danach gilt „höchstens 0,3 m
  bewegt“. Interaktionen mit gehaltener Taste (M3) hatten das Problem nie: Ihr Start reitet auf dem
  Eingabestrom. Tests in `heat.test.ts`: „Stehenbleiben und sofort Kleidung wechseln mit 3 Ticks
  Vorlauf bricht nicht ab“, „mit 2 und 4 Ticks Vorlauf, gegangen oder gerannt, bricht nicht ab“.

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

**Seit M3:** `position_invalid` (Figur ohne gültige Zelle oder in Geometrie), `teleport` (jedes
Zurücksetzen durch den Server, mit Grund und Ort), `vis_worker_down` (die Sichtbarkeitsberechnung
liefert nicht), `invisible_damage` (Schaden von einem nicht übertragenen Schützen, Prompt 8.4) und alle
10 Sekunden eine Zeile `stats` mit den Zählern des Shards: Durchläufe, Strahlen, Dauer p50 und p99,
verschobene Paare und Rückfälle der Sichtbarkeit, `vis_budget_exceeded_total`, `late_reveal`,
`invisible_damage_total`, `invisible_damage_env_total`, Snapshots und ihre Bytes,
`snapshot_deferred_total`, `events_dropped_total`, Ablehnungen von Interaktionen nach Grund,
`target_unknown` und `target_stale`. Der Mitschnitt (`CaptureRecorder`, „wer bekam wen, und warum“)
läuft nur in Abnahme und Tests. Ab M7 ist er die Grundlage für Replays und die Auswertung von
Pre-Aim.

`audit_fail` ist ein Stolperdraht: Der Server prüft nach jedem Simulationsschritt, ob die Bewegung
physikalisch möglich war. Schlägt das an, liegt ein Fehler im Server vor, kein Cheat. Die Figur bleibt
dann stehen.

## Was M4 noch nicht kann

- **Budget der Sichtbarkeit bei 80 Spielern:** Mit 80 Bots, die im dichtesten Bereich des
  Blockviertels Türen schalten und in die Obergeschosse gehen, reicht die Rechenzeit eines Durchlaufs
  auf der Build-Maschine nicht für alle Paare. Dann greift die Rückfallregel aus Prompt 8.2: Ein Paar
  ohne Ergebnis gilt nach 9 Ticks bis 60 m als sichtbar. Das ist für Sekundenbruchteile ein
  ESP-Fenster in der Nähe. Es wird gezählt und gemeldet, nie verschwiegen. Nach Entscheidung M3-7
  gilt deshalb 48 Spieler pro Shard (Voreinstellung von `MAX_PLAYERS`), bis die Messung mit der
  echten Map (M5) und auf Produktions-Hardware etwas anderes zeigt. Messwerte in [`M3.md`](M3.md).
- **Türzustand als Radar über den Ring des PVS (Red-Team M3-RT-1):** Der Bake erweitert die
  Objektliste jeder Zelle um einen Ring Nachbarzellen und rechnet mit allen Türen offen (Entwurf
  4.3). Zustand und Zustandswechsel von Türen und Containern erreichen so auch Betrachter, deren
  eigene Zelle keine Sicht auf das Objekt hat. Gemessen im Blockviertel: Ein Beobachter in einem
  geschlossenen Haus 126 m von der Tür entfernt folgt jedem Öffnen und Schließen, ohne Tür oder
  Öffnenden je zu sehen. Ebenso hält er Art und Lage eines Tresors 53,6 m entfernt und bekommt
  sein Öffnen mit. Das verrät „jemand benutzt Tür X“, keinen Ort einer Figur, und dieselbe
  Auskunft bekäme er durch einen Schritt in die Nachbarzelle. Behoben wird es mit der Abstimmung des
  Rings in M5, weiter ohne Raycasts zur Laufzeit: Zustandswechsel nur noch aus den Zellen, in denen
  die Blickpunkte des Betrachters liegen, mit den Listen ohne Ring (Plan in
  [`OFFEN.md`](OFFEN.md)).
- **Der Vorhalt als kleines ESP an Ecken:** Wer an einer Ecke steht, bekommt eine Figur dahinter bis
  zu 2,8 m früher, als er sie sieht. Das ist die erlaubte Ausnahme aus Prompt 8.2. Ohne sie erschienen
  Gegner bei jedem Ping sichtbar zu spät.
- **Peilen mit Geduld und über Voice:** Ein Hörer nähert sich über Minuten der Richtung einer Quelle
  (siehe Tabelle), zwei Hörer im Voice können grob kreuzpeilen. Das ist gewollte Spielinformation.
- **Absprachen über die Seiten hinweg (Ghosting):** Ein Polizist, der im Voice eines Räubers sitzt,
  kennt dessen Position. Das begrenzt erst der Matchmaker (M6). Die Auswertung „zielt auf Figuren, die
  er nicht übertragen bekam“ (Pre-Aim) kommt in M7 und nutzt den Mitschnitt aus M3.
- **Rauch, Fahrzeuge, NPCs, Wetter und Nacht als Ablauf:** Die Sichtregeln dafür sind vorbereitet, die
  Inhalte kommen in M5 und M6. Wetter und Tageszeit sind pro Shard fest.
- **`late_reveal` pro Zelle:** Gezählt wird nur die Summe pro Shard. Die Aufschlüsselung, an welchen
  Stellen der Map Figuren zu spät erscheinen, kommt mit der Auswertung in M7.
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
- **Geld- und Item-Exploits:** Seit M4 gebaut, siehe „Crime-Loop, Ledger und Economy (M4)“ oben.
  Offen bis M7: Anomalie-Erkennung im Ledger (Paar-Statistik, Sperren nach Alarm), Erstattung an
  Opfer. Die Grenzen der API pro Konto liegen im Prozess-Speicher, mit mehreren Instanzen gehören
  sie nach Redis (M6).
- **Kameras im Mitschnitt:** `tools/fogcheck` prüft Kamera-Datensätze nicht gegen eine eigene
  Regel, weil der Mitschnitt nicht festhält, welche Kameras der Snapshot gesendet hat. Kameras gibt
  es bisher nur im Kioskviertel, und `pnpm fog:capture` läuft im Blockviertel. Kommt mit der Stadt
  in M5.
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
