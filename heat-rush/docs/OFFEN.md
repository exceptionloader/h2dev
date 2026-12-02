# Offene Punkte und Platzhalter

Jeder Platzhalter im Code ist mit `TODO(HR)` markiert und steht hier (siehe
[`ARCHITECTURE.md`](ARCHITECTURE.md), Abschnitt 6). Dazu kommen Lücken ohne Platzhalter im Code, die
bewusst auf einen späteren Meilenstein warten.

## Platzhalter im Code

| Stelle | Was fehlt | Kommt mit |
|---|---|---|
| `apps/game-server/src/systems/arrest.ts`, `arrest()` | Beute des Verhafteten sperren und sicherstellen (`loot.lock`), Prämie buchen (`bounty.onArrest(officer, suspect, kind)`) mit dem Heat zum Zeitpunkt der Verhaftung | M4 |
| `apps/game-server/src/systems/arrest.ts`, `moveToJail()` | Die Zelle ist ein Spawn der Polizei. Die Figur steht dort eingefroren und unverwundbar. Eine echte Zelle in der Polizeiwache fehlt. | M5 |

## Lücken ohne Platzhalter

| Was | Warum noch nicht | Kommt mit |
|---|---|---|
| Ton (Musik, Effekte, Stimmen getrennt regelbar, Prompt 6a). Das Klicken eines leeren Magazins ist bisher nur sichtbar. | Der Client hat noch kein Audio-System | offen, spätestens M5 |
| Countdown bis zum automatischen Wiedereinstieg nach Ablauf der Wartezeit | `SelfState.statusTicks` zählt nur bis „Respawn erlaubt“. Der Bildschirm sagt „sonst steigst du gleich automatisch ein“. | bei Bedarf, Protokoll unverändert |
| Heat-System nach Prompt Kapitel 6 (Zeugen, Kameras, Einsatzzuteilung) | M2 hat nur die Vorstufe `wanted`. In M2 entsteht Heat nur durch Schießen, und das beendet den Spawn-Schutz. Kann eine Figur ab M4 gesucht sein und trotzdem geschützt (Beute, Fahrzeug, Schutzzone), bliebe ein Polizeischuss wieder ohne Wirkung an ihr hängen: Der Durchschuss-Filter in combat (`collectBodies`) muss dann auch den Schutz kennen. | M4 |
| Angriffe unter Räubern auf Träger heißer Beute (Prompt Kapitel 3) | Beute gibt es erst ab M4. Bis dahin wirkt kein Treffer auf die eigene Seite. | M4 |
| Abschuss-Prämie für einen Räuber, der sich unter Beschuss per provoziertem Rauswurf aus der Welt nimmt (handlungsfähig oder vom Taser betäubt) | Die Zelle dauert dann schon so lange wie die Wartezeit nach dem Tod (60 Sekunden). Ob die Polizei zusätzlich die Prämie für den Abschuss bekommt (`lastDamageFrom` steht in lifecycle bereit) und was mit der Beute geschieht, entscheidet das Prämien-System. | M4 |
| Wächter gegen unsichtbaren Schaden (Prompt 8.4) | In M2 sieht jeder jeden | M3 |
| Auswertung der Schuss-Datensätze (Rückstoß-Ausgleich, Zielwinkel-Sprünge, zu alt gemeldete Sicht-Ticks, rückwärts laufende Bestätigungen) | Verhaltensanalyse | M7 |
| Vorgetäuschte Latenz pro Schuss erkennen: Bestätigungen zurückhalten und für einzelne Schüsse nach vorn springen lassen | Wirkungslos machen lässt sich das nicht (höchstens 12 Ticks, Prompt 8.3). Der Schuss-Datensatz liefert dafür das Alter der Bestätigung (`tick − ackTick`) und die gemessene Umlaufzeit (`rttMs`), die Auswertung fehlt | M7 |
| Viele verworfene Ereignisse in großen Gefechten (rund 11 fremde Schuss-Spuren pro Client und Tick bei 80 Feuernden) | In M2 ist jeder Zeuge jedes Schusses. Die Telemetrie fasst das seit der Prüfung in einer Zeile pro Tick zusammen, die Ursache behebt erst das Interest Management | M3 |
| Eigene Spur nach einem Waffenwechsel bei sehr hoher Latenz | Die kosmetische Vorhersage wartet auf den vom Server bestätigten Slot | bei Bedarf |
